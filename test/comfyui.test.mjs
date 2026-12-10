import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { COMFYUI_RELEASE } from '../lib/comfyui-install.mjs';
import { createComfyUiAdapter } from '../lib/comfyui.mjs';

const RUNTIME = Buffer.from('runtime archive fixture');
const MODEL = Buffer.from('diffusion fixture');
const ENCODER = Buffer.from('text encoder fixture');
const VAE = Buffer.from('vae fixture');
const DEV_MODEL = Buffer.from('dev diffusion fixture');
const DEV_ENCODER = Buffer.from('dev text encoder fixture');
const DEV_VAE = Buffer.from('dev vae fixture');
const GGUF_NODES = Buffer.from('gguf node package');
const GGUF_WHEEL = Buffer.from('gguf wheel package');
const SAM_MODEL = Buffer.from('sam checkpoint package');
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jUYoAAAAASUVORK5CYII=', 'base64');
const IMAGE_NAME = 'ComfyUI_temp_abcde_00001_.png';

// A separate loopback server exercises the same stdin lifetime and port handshake as the portable runtime.
const SERVER = `
import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createInterface } from 'node:readline';

const [input, capture] = process.argv.slice(2);
const [token] = await new Promise((resolve) => {
  const lines = createInterface({ input: process.stdin });
  lines.once('line', (line) => resolve([line]));
});
process.stdin.on('end', () => process.exit(0));
const session = join(input, '..');
await mkdir(input);
await mkdir(join(session, 'temp'));
const jobs = new Map();
const server = createServer(async (req, res) => {
  const json = (value) => res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(value));
  if (req.headers['x-harness-comfy-token'] !== token) return res.writeHead(403).end();
  const path = new URL(req.url, 'http://local');
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const data = Buffer.concat(chunks);
  if (path.pathname === '/system_stats') return json({ system: { comfyui_version: '${COMFYUI_RELEASE.slice(1)}' } });
  if (path.pathname === '/harness/input') {
    const name = randomUUID() + '.png';
    await writeFile(join(input, name), data);
    await writeFile(join(capture, name + '.mode'), path.searchParams.get('full') ?? '');
    return json({ name });
  }
  if (path.pathname === '/prompt') {
    const { prompt_id: id, prompt } = JSON.parse(data);
    const label = prompt['2']?.inputs.text ?? prompt.subject.inputs.text;
    await writeFile(join(capture, label + '.json'), JSON.stringify(prompt));
    jobs.set(id, { label, output: prompt.subject ? 'result' : '7' });
    return json({ prompt_id: id });
  }
  if (path.pathname === '/history') {
    for (const id of JSON.parse(data).delete) jobs.delete(id);
    return json({});
  }
  if (path.pathname.startsWith('/history/')) {
    const id = path.pathname.split('/').at(-1);
    const { label, output } = jobs.get(id);
    if (label === 'waiting') return json({});
    if (label === 'failed') return json({ [id]: { status: {
      status_str: 'error', completed: false,
      messages: [['execution_error', { exception_message: 'fixture CUDA error' }]],
    } } });
    const filename = label === 'invalid-output' ? '../private.png' : ${JSON.stringify(IMAGE_NAME)};
    const entry = {
      status: { status_str: 'success', completed: true },
      outputs: { [output]: { images: [{ filename, subfolder: '', type: 'temp' }] } },
    };
    return json({ [id]: entry });
  }
  if (path.pathname === '/view' && path.searchParams.get('filename') === ${JSON.stringify(IMAGE_NAME)}
    && path.searchParams.get('type') === 'temp') {
    return res.writeHead(200, { 'Content-Type': 'image/png' }).end(Buffer.from('${PNG.toString('base64')}', 'base64'));
  }
  res.writeHead(404).end();
});
server.listen(0, '127.0.0.1', () => {
  console.log('HARNESS_COMFY_PORT=' + server.address().port);
});
`;

function asset(name, data) {
  return {
    name, url: `https://example.test/${name}`, size: data.length,
    sha256: createHash('sha256').update(data).digest('hex'),
  };
}

async function fixture(t, { fetchImpl, spawnProcess, gated = false, localModelDirs = [] } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'harness-comfy-test-'));
  const command = join(root, 'fake-comfy.mjs');
  await writeFile(command, SERVER);
  const diffusionName = 'klein.safetensors';
  const modelAsset = (name, directory, bytes) => ({ ...asset(name, bytes), directory });
  const klein = {
    label: 'FLUX.2 Klein fixture',
    diffusion: { ...modelAsset(diffusionName, 'diffusion_models', MODEL), gated, repository: 'source/klein' },
    textEncoder: modelAsset('qwen.safetensors', 'text_encoders', ENCODER),
    vae: modelAsset('klein-vae.safetensors', 'vae', VAE),
  };
  const dev = {
    label: 'FLUX.2 Dev fixture',
    diffusion: modelAsset('dev.gguf', 'diffusion_models', DEV_MODEL),
    textEncoder: modelAsset('mistral.gguf', 'text_encoders', DEV_ENCODER),
    vae: modelAsset('dev-vae.safetensors', 'vae', DEV_VAE),
  };
  const assets = {
    runtime: asset('fixture.7z', RUNTIME), models: { klein, dev },
    gguf: { nodes: asset('gguf-nodes.zip', GGUF_NODES), wheel: asset('gguf.whl', GGUF_WHEEL) },
    segment: { label: 'SAM fixture', checkpoint: modelAsset('sam.safetensors', 'checkpoints', SAM_MODEL) },
  };
  const byUrl = new Map([
    [assets.runtime, RUNTIME], [klein.diffusion, MODEL], [klein.textEncoder, ENCODER], [klein.vae, VAE],
    [dev.diffusion, DEV_MODEL], [dev.textEncoder, DEV_ENCODER], [dev.vae, DEV_VAE],
    [assets.gguf.nodes, GGUF_NODES], [assets.gguf.wheel, GGUF_WHEEL], [assets.segment.checkpoint, SAM_MODEL],
  ].map(([asset, bytes]) => [asset.url, bytes]));
  const calls = { fetch: [], children: [], extracts: 0 };
  const adapter = createComfyUiAdapter({
    root, platform: 'win32', arch: 'x64', assets, localModelDirs,
    fetchImpl(url, options) {
      calls.fetch.push({ url, range: options.headers?.Range });
      const bytes = byUrl.get(url);
      assert.ok(bytes, `unexpected asset: ${url}`);
      return fetchImpl ? fetchImpl(bytes, options) : new Response(bytes);
    },
    async extract(_archive, target) {
      calls.extracts += 1;
      const portable = join(target, 'ComfyUI_windows_portable');
      await mkdir(join(portable, 'ComfyUI'), { recursive: true });
      await mkdir(join(portable, 'python_embeded'));
      await writeFile(join(portable, 'python_embeded', 'python.exe'), 'placeholder');
      await writeFile(join(portable, 'ComfyUI', 'main.py'), 'placeholder');
    },
    spawnProcess(exe, args, options) {
      assert.equal(exe, join(root, `runtime-${COMFYUI_RELEASE}`, 'python_embeded', 'python.exe'));
      assert.deepEqual(args.slice(args.indexOf('--listen'), args.indexOf('--listen') + 4),
        ['--listen', '127.0.0.1', '--port', '0']);
      assert.ok(args.includes('--disable-all-custom-nodes'));
      assert.ok(args.includes('--offline'));
      if (args[5]) {
        assert.equal(args[5], join(root, 'dependencies', assets.gguf.nodes.name));
        assert.equal(args[6], join(root, 'dependencies', assets.gguf.wheel.name));
        assert.equal(args[args.indexOf('--whitelist-custom-nodes') + 1], 'gguf-nodes');
      } else {
        assert.ok(!args.includes('--whitelist-custom-nodes'));
      }
      const child = spawnProcess ? spawnProcess(options) : spawn(process.execPath, [command, args[4], root], options);
      calls.children.push(child);
      return child;
    },
  });
  t.after(async () => {
    await adapter.stop();
    await rm(root, { force: true, recursive: true });
  });
  return { adapter, calls, diffusionName, root };
}

test('streams pinned assets, checks hashes, resumes a truncated download and repairs from the local cache', async (t) => {
  let first = true;
  const { adapter, calls, diffusionName, root } = await fixture(t, {
    fetchImpl(bytes, options) {
      if (bytes === MODEL && first) {
        first = false;
        return new Response(bytes.subarray(0, 3));
      }
      if (options.headers?.Range) {
        assert.equal(options.headers.Range, 'bytes=3-');
        return new Response(bytes.subarray(3), {
          status: 206, headers: { 'Content-Range': `bytes 3-${bytes.length - 1}/${bytes.length}` },
        });
      }
      return new Response(bytes);
    },
  });
  const updates = [];
  assert.equal((await adapter.status()).state, 'missing');
  await assert.rejects(adapter.ensure(), /Загрузка файла ComfyUI прервалась/u);
  assert.equal((await adapter.status()).state, 'error');
  assert.equal((await adapter.ensure({ onProgress: (event) => updates.push(event) })).state, 'ready');
  assert.ok(updates.some(({ phase, receivedBytes }) => phase === 'download-model' && receivedBytes === MODEL.length));
  assert.equal(calls.extracts, 1);
  assert.equal(calls.fetch.length, 5);

  const runtimeMain = join(root, `runtime-${COMFYUI_RELEASE}`, 'ComfyUI', 'main.py');
  await writeFile(runtimeMain, 'modified');
  assert.equal((await adapter.ensure({ repair: true })).state, 'ready');
  assert.equal(await readFile(runtimeMain, 'utf8'), 'placeholder');
  assert.equal(calls.extracts, 2);
  assert.equal(calls.fetch.length, 5);

  const diffusion = join(root, 'models', 'diffusion_models', diffusionName);
  await writeFile(diffusion, Buffer.alloc(MODEL.length));
  await adapter.ensure();
  assert.deepEqual(await readFile(diffusion), MODEL);
  assert.equal(calls.fetch.length, 6);
});

test('rejects corrupted model bytes and never publishes a checkpoint with a bad hash', async (t) => {
  let corrupt = true;
  const { adapter, root, diffusionName } = await fixture(t, {
    fetchImpl: (bytes) => new Response(bytes === MODEL && corrupt ? Buffer.alloc(bytes.length) : bytes),
  });
  await assert.rejects(adapter.ensure(), /Контрольная сумма.*не совпала/u);
  const diffusionModels = join(root, 'models', 'diffusion_models');
  assert.deepEqual(await readdir(diffusionModels), []);
  corrupt = false;
  await adapter.ensure();
  assert.deepEqual(await readFile(join(diffusionModels, diffusionName)), MODEL);
});

test('cancels preparation during a download and permits a later prepare', async (t) => {
  let paused = true;
  const { adapter, root, diffusionName } = await fixture(t, {
    fetchImpl(bytes) {
      if (bytes !== MODEL || !paused) return new Response(bytes);
      return new Response(new ReadableStream({
        start(stream) { stream.enqueue(bytes.subarray(0, 3)); },
      }));
    },
  });
  const controller = new AbortController();
  const first = adapter.ensure({
    signal: controller.signal,
    onProgress({ phase, receivedBytes }) {
      if (phase === 'download-model' && receivedBytes > 0) controller.abort();
    },
  });
  await assert.rejects(first, { name: 'AbortError' });
  assert.equal((await adapter.status()).state, 'missing');
  assert.ok(!(await readdir(join(root, 'models', 'diffusion_models'))).includes(diffusionName));
  paused = false;
  assert.equal((await adapter.ensure()).state, 'ready');
});

test('runs FLUX.2 text and multi-reference workflows using one owned process and returns PNG bytes', async (t) => {
  const { adapter, calls, root, diffusionName } = await fixture(t);
  const updates = [];
  await adapter.prepare();
  const textResult = await adapter.generate({ prompt: 'text', onProgress: ({ phase }) => updates.push(phase) });
  assert.deepEqual(textResult, { bytes: PNG, mimeType: 'image/png' });
  const textGraph = JSON.parse(await readFile(join(root, 'text.json'), 'utf8'));
  assert.equal(textGraph['1'].inputs.unet_name, diffusionName);
  assert.equal(textGraph['12'].class_type, 'EmptyFlux2LatentImage');
  assert.deepEqual(textGraph['12'].inputs, { width: 1024, height: 1024, batch_size: 1 });
  assert.equal(textGraph['11'].inputs.steps, 4);
  assert.equal(textGraph['14'].inputs.cfg, 1);
  assert.ok(!Object.values(textGraph).some((node) => node.class_type === 'LoadImage'));

  const editResult = await adapter.generate({ prompt: 'changed', sources: Array(3).fill({ bytes: PNG, mimeType: 'image/png' }),
    onProgress: ({ phase }) => updates.push(phase) });
  assert.deepEqual(editResult, { bytes: PNG, mimeType: 'image/png' });
  const editGraph = JSON.parse(await readFile(join(root, 'changed.json'), 'utf8'));
  assert.deepEqual(editGraph['1'], textGraph['1']);
  assert.equal(editGraph['12'].class_type, 'EmptyFlux2LatentImage');
  assert.deepEqual(editGraph['12'].inputs, { width: ['13', 0], height: ['13', 1], batch_size: 1 });
  assert.deepEqual(editGraph['13'].inputs.image, ['reference-0-scaled', 0]);
  assert.deepEqual(editGraph['14'].inputs.positive, ['reference-2-positive', 0]);
  assert.deepEqual(editGraph['14'].inputs.negative, ['reference-2-negative', 0]);
  const loadedNames = new Set();
  for (let index = 0; index < 3; index += 1) {
    const reference = `reference-${index}`;
    loadedNames.add(editGraph[`${reference}-image`].inputs.image);
    assert.deepEqual(editGraph[`${reference}-latent`].inputs, { pixels: [`${reference}-scaled`, 0], vae: ['4', 0] });
    for (const polarity of ['positive', 'negative']) {
      const entry = editGraph[`${reference}-${polarity}`];
      assert.equal(entry.class_type, 'ReferenceLatent');
      assert.deepEqual(entry.inputs.latent, [`${reference}-latent`, 0]);
      const previous = index > 0 ? `reference-${index - 1}-${polarity}` : polarity === 'positive' ? '2' : '5';
      assert.deepEqual(entry.inputs.conditioning, [previous, 0]);
    }
  }
  assert.equal(loadedNames.size, 3);
  assert.ok(updates.includes('generate') && updates.includes('edit'));
  assert.ok(updates.includes('start') && updates.includes('prepare-image'));
  assert.equal(calls.children.length, 1);
  assert.equal((await adapter.status()).state, 'running');
  await adapter.stop();
  assert.ok(calls.children[0].exitCode !== null);
  assert.equal((await adapter.status()).state, 'ready');
  assert.ok(!(await readdir(root)).some((entry) => entry.startsWith('.run-')));
});

test('requires explicit download, selects only Dev assets and activates only pinned GGUF loaders', async (t) => {
  const { adapter, calls, root } = await fixture(t);
  await assert.rejects(adapter.generate({ prompt: 'offline' }), { code: 'COMFYUI_INSTALL_REQUIRED' });
  assert.deepEqual(calls.fetch, []);
  assert.equal((await adapter.status()).state, 'missing');
  assert.equal((await adapter.status('dev')).state, 'missing');
  await adapter.prepare({ model: 'dev' });
  assert.equal((await adapter.status()).state, 'missing');
  assert.equal((await adapter.status('dev')).state, 'ready');
  assert.deepEqual(calls.fetch.map(({ url }) => url.split('/').at(-1)), [
    'fixture.7z', 'dev.gguf', 'mistral.gguf', 'dev-vae.safetensors', 'gguf-nodes.zip', 'gguf.whl',
  ]);
  const result = await adapter.generate({
    model: 'dev', prompt: 'dev', width: 768, height: 512, sources: [{ bytes: PNG, mimeType: 'image/png' }],
  });
  assert.deepEqual(result.bytes, PNG);
  const graph = JSON.parse(await readFile(join(root, 'dev.json'), 'utf8'));
  assert.deepEqual(graph[1], { class_type: 'UnetLoaderGGUF', inputs: { unet_name: 'dev.gguf' } });
  assert.equal(graph[3].class_type, 'CLIPLoaderGGUF');
  assert.equal(graph[11].inputs.steps, 20);
  assert.deepEqual(graph[12].inputs, { width: 768, height: 512, batch_size: 1 });
  assert.deepEqual(graph[14], {
    class_type: 'BasicGuider', inputs: { model: ['1', 0], conditioning: ['reference-0-positive', 0] },
  });
  assert.deepEqual(graph['reference-0-positive'].inputs.conditioning, ['5', 0]);
  await adapter.prepare();
  await adapter.generate({ prompt: 'klein' });
  assert.equal(calls.children.length, 2);
  assert.notEqual(calls.children[0].exitCode, null);
});

test('prepares Python independently of generators and preserves original dimensions for SAM inputs', async (t) => {
  const { adapter, calls, root } = await fixture(t);
  const engine = await adapter.prepareRuntime();
  assert.equal(engine.state, 'ready');
  assert.equal(await readFile(engine.python, 'utf8'), 'placeholder');
  assert.equal(calls.fetch.length, 1);
  assert.equal((await adapter.status()).state, 'missing');
  assert.equal((await adapter.segmentStatus()).state, 'missing');
  const source = { bytes: PNG, mimeType: 'image/png' };
  await assert.rejects(adapter.segment({ source, subject: '  ' }), /название объекта/u);
  await assert.rejects(adapter.segment({ source, subject: 'backpack' }), { code: 'COMFYUI_INSTALL_REQUIRED' });
  assert.equal(calls.fetch.length, 1);
  await adapter.prepareSegment();
  assert.equal(calls.fetch.length, 2);
  assert.equal((await adapter.segmentStatus()).state, 'ready');
  const mask = await adapter.segment({ source, subject: '  backpack ' });
  assert.deepEqual(mask, { bytes: PNG, mimeType: 'image/png' });
  const graph = JSON.parse(await readFile(join(root, 'backpack.json'), 'utf8'));
  assert.equal(graph.checkpoint.inputs.ckpt_name, 'sam.safetensors');
  assert.equal(graph.detect.class_type, 'SAM3_Detect');
  assert.equal(await readFile(join(root, graph.source.inputs.image + '.mode'), 'utf8'), '1');
  assert.equal((await adapter.status()).state, 'missing');
});

test('reuses SHA-256-verified local model assets and reports the gated model action separately', async (t) => {
  const cache = await mkdtemp(join(tmpdir(), 'harness-comfy-model-cache-'));
  t.after(() => rm(cache, { recursive: true, force: true }));
  const { adapter, calls, root, diffusionName } = await fixture(t, {
    gated: true, localModelDirs: [cache],
    fetchImpl: (bytes) => (bytes === MODEL ? new Response(null, { status: 401 }) : new Response(bytes)),
  });
  await assert.rejects(adapter.prepare(), { code: 'COMFYUI_HF_ACCESS_REQUIRED' });
  assert.equal(calls.fetch.length, 2);
  await mkdir(join(cache, 'unet'));
  await writeFile(join(cache, 'unet', diffusionName), MODEL);
  await adapter.prepare();
  assert.deepEqual(await readFile(join(root, 'models', 'diffusion_models', diffusionName)), MODEL);
  assert.equal(calls.fetch.length, 4);
  assert.deepEqual(await readFile(join(cache, 'unet', diffusionName)), MODEL);
});

test('passes the Hugging Face credential only to the gated asset request', async (t) => {
  const original = process.env.HF_TOKEN;
  process.env.HF_TOKEN = 'test-token';
  t.after(() => {
    if (original === undefined) delete process.env.HF_TOKEN;
    else process.env.HF_TOKEN = original;
  });
  const { adapter } = await fixture(t, {
    gated: true,
    fetchImpl(bytes, { headers }) {
      assert.equal(headers.Authorization, bytes === MODEL ? 'Bearer test-token' : undefined);
      return new Response(bytes);
    },
  });
  await adapter.prepare();
});

test('rejects invalid reference inputs and output dimensions before initialization', async (t) => {
  const { adapter, calls } = await fixture(t);
  const source = { bytes: PNG, mimeType: 'image/png' };
  await assert.rejects(adapter.generate({ prompt: 'source', sources: Array(5).fill(source) }), /не более 4/u);
  await assert.rejects(adapter.generate({ prompt: 'source', sources: [null] }), /Выберите PNG/u);
  await assert.rejects(adapter.generate({ prompt: 'source', width: 1025, height: 1024 }), /кратные 16/u);
  await assert.rejects(adapter.generate({ prompt: 'source', width: 1024 }), /ширину и высоту/u);
  assert.deepEqual(calls.fetch, []);
  assert.deepEqual(calls.children, []);
});

test('rejects unsafe outputs and ComfyUI execution errors, then restarts on retry', async (t) => {
  const { adapter, calls } = await fixture(t);
  await adapter.prepare();
  await assert.rejects(adapter.generate({ prompt: 'invalid-output' }), /не вернул PNG-результат/u);
  await assert.rejects(adapter.generate({ prompt: 'failed' }), /fixture CUDA error/u);
  assert.equal((await adapter.status()).state, 'error');
  assert.equal(calls.children.length, 2);
  assert.ok(calls.children.every((child) => child.exitCode !== null));
  assert.deepEqual((await adapter.generate({ prompt: 'retry' })).bytes, PNG);
  assert.equal(calls.children.length, 3);
});

test('aborts an active workflow, closes its process and permits a new request', { timeout: 8000 }, async (t) => {
  const { adapter, calls, root } = await fixture(t);
  await adapter.prepare();
  const controller = new AbortController();
  const stopped = assert.rejects(adapter.generate({ prompt: 'waiting', signal: controller.signal }),
    { name: 'AbortError' });
  let queued = false;
  for (let attempt = 0; attempt < 200 && !queued; attempt += 1) {
    queued = (await readdir(root)).includes('waiting.json');
    if (!queued) await delay(10);
  }
  assert.ok(queued);
  await assert.rejects(adapter.generate({ prompt: 'conflict' }), /занят другой операцией/u);
  controller.abort();
  await stopped;
  assert.ok(calls.children[0].exitCode !== null);
  assert.equal((await adapter.status()).state, 'ready');
  assert.deepEqual((await adapter.generate({ prompt: 'after-abort' })).bytes, PNG);
});

test('stop cancels startup and handles a second call', { timeout: 8000 }, async (t) => {
  let started;
  const starting = new Promise((resolve) => { started = resolve; });
  const { adapter, calls } = await fixture(t, {
    spawnProcess(options) {
      const child = spawn(process.execPath, ['-e', 'process.stdin.resume()'], options);
      started();
      return child;
    },
  });
  const cancelled = assert.rejects(adapter.generate({ prompt: 'startup', allowDownload: true }), { name: 'AbortError' });
  await starting;
  await Promise.all([adapter.stop(), adapter.stop()]);
  await cancelled;
  assert.ok(calls.children[0].exitCode !== null);
  assert.equal((await adapter.status()).state, 'ready');
});
