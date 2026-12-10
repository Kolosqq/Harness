import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { createServer, request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  createLlamaRuntime, LLAMA_CONTEXT, LLAMA_EXTENDED_MIN_FREE_BYTES, LLAMA_MODEL, LLAMA_RELEASE, parseLlamaGpu,
} from '../lib/llama-runtime.mjs';

const cudaFiles = ['ggml-cuda.dll', 'cudart64_13.dll', 'cublas64_13.dll', 'cublasLt64_13.dll'];
const payloads = { engine: 'llama-server zip', cuda: 'libraries zip', model: 'GGUF fixture' };
const assets = Object.fromEntries(Object.entries(payloads).map(([key, value]) => [
  key, {
    filename: key === 'model' ? 'test.gguf' : key + '.zip',
    url: 'https://example.test/' + key,
    sizeBytes: Buffer.byteLength(value),
    sha256: createHash('sha256').update(value).digest('hex'),
  },
]));
const gpu = {
  uuid: 'GPU-c5f7d426-e3f0-a4de-e698-57f33fa615da',
  name: 'NVIDIA GeForce RTX 5090', totalBytes: 32 * 1024 ** 3,
  freeBytes: LLAMA_EXTENDED_MIN_FREE_BYTES, usedBytes: 32 * 1024 ** 3 - LLAMA_EXTENDED_MIN_FREE_BYTES,
};

async function listen(server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return server.address().port;
}

async function close(server) {
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
}

const simulatedEngine = String.raw`
  import { createServer } from 'node:http';
  if (process.env.TEST_OOM === '1') {
    console.error('CUDA error: out of memory');
    process.exitCode = 1;
  } else {
    const context = Number(process.env.TEST_CTX);
    createServer((req, res) => {
      if (req.headers.authorization !== 'Bearer ' + process.env.LLAMA_API_KEY) {
        res.writeHead(401).end();
      } else if (req.url === '/props') {
        res.end(JSON.stringify({ default_generation_settings: { n_ctx: context } }));
      } else {
        res.writeHead(404).end();
      }
    }).listen(Number(process.env.TEST_PORT), '127.0.0.1', () => {
      console.error('load_tensors: offloaded 65/65 layers to GPU');
    });
  }
`;

function propsStatus(port, apiKey) {
  return new Promise((resolve, reject) => {
    const req = request({
      host: '127.0.0.1', port, path: '/props', agent: false,
      headers: apiKey ? { Authorization: 'Bearer ' + apiKey } : {},
    }, (response) => {
      response.resume();
      resolve(response.statusCode);
    });
    req.once('error', reject);
    req.end();
  });
}

async function fixture(t, overrides = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'harness-llama-test-'));
  const reserve = createServer();
  const port = await listen(reserve);
  await close(reserve);
  const engineChildren = [];
  const transfers = [];
  const runtime = createLlamaRuntime({ root: directory, port }, {
    assets,
    async fetchAsset(url, { headers } = {}) {
      const asset = url.split('/').at(-1);
      const body = payloads[asset];
      transfers.push({ asset, headers });
      if (!headers?.Range) return new Response(body);
      const offset = Number(headers.Range.slice(6, -1));
      return new Response(body.slice(offset), {
        status: 206, headers: { 'Content-Range': `bytes ${offset}-${body.length - 1}/${body.length}` },
      });
    },
    async extract(path, into) {
      const data = await readFile(path, 'utf8');
      if (data === payloads.engine) await writeFile(join(into, 'llama-server.exe'), 'engine executable');
      else if (data === payloads.cuda) {
        for (const name of cudaFiles) await writeFile(join(into, name), 'cuda library');
      } else throw new Error('wrong archive');
    },
    readGpu: async () => gpu,
    launch(executable, args, environment) {
      const ctx = args[args.indexOf('--ctx-size') + 1];
      const env = { ...environment, TEST_CTX: ctx, TEST_PORT: String(port) };
      if (ctx === '131072' && overrides.failExtended) env.TEST_OOM = '1';
      const child = spawn(process.execPath, ['--input-type=module', '-e', simulatedEngine], { env, windowsHide: true });
      engineChildren.push({ child, args, executable, env });
      return child;
    },
    startupTimeout: 4000,
    ...overrides,
  });
  t.after(async () => {
    await runtime.stop();
    await rm(directory, { recursive: true, force: true });
  });
  return { directory, port, engineChildren, transfers, runtime };
}

test('prepares the three pinned assets, resumes exact partial bytes and caches their verified installation', async (t) => {
  const { runtime, directory, transfers, engineChildren } = await fixture(t);
  assert.equal((await runtime.status()).state, 'unavailable');
  await assert.rejects(runtime.start(), /Установите модель/u);
  await mkdir(join(directory, 'models'));
  await writeFile(join(directory, 'models', assets.model.filename + '.part'), 'GGUF');
  const progress = [];
  assert.equal((await runtime.prepare({ onProgress: (update) => progress.push(update) })).state, 'stopped');
  assert.deepEqual(transfers, [
    { asset: 'engine', headers: undefined }, { asset: 'cuda', headers: undefined },
    { asset: 'model', headers: { Range: 'bytes=4-' } },
  ]);
  assert.ok(progress.some(({ stage, asset, completed }) => stage === 'download' && asset === 'model' && completed === 4));
  assert.deepEqual(await readdir(join(directory, 'archives')), []);
  assert.equal(await readFile(join(directory, 'models', assets.model.filename), 'utf8'), payloads.model);
  await runtime.prepare();
  assert.equal(transfers.length, 3);
  const running = await runtime.start();
  assert.equal(running.state, 'managed');
  assert.equal(running.activeContext, LLAMA_CONTEXT.standard);
  assert.equal(running.model.name, 'qwen3.8-27b-q6_k');
  assert.equal(await propsStatus(runtime.port), 401);
  assert.equal(await propsStatus(runtime.port, runtime.apiKey), 200);
  const [{ args, env }] = engineChildren;
  const arg = (name) => args[args.indexOf(name) + 1];
  assert.deepEqual(
    ['--ctx-size', '--cache-type-k', '--cache-type-v', '--flash-attn', '--n-gpu-layers', '--parallel', '--fit']
      .map(arg),
    ['65536', 'q8_0', 'q8_0', 'on', 'all', '1', 'off'],
  );
  assert.ok(args.includes('--jinja'));
  assert.equal(arg('--host'), '127.0.0.1');
  assert.equal(arg('--alias'), 'qwen3.8-27b-q6_k');
  assert.equal(env.CUDA_VISIBLE_DEVICES, gpu.uuid);
  assert.ok(!args.includes(runtime.apiKey));
  await runtime.stop();
  assert.equal((await runtime.status()).state, 'stopped');
});

test('keeps a persistent 128K preference while using 64K when live VRAM is insufficient', async (t) => {
  const { runtime, directory, port, engineChildren } = await fixture(t, {
    readGpu: async () => ({ ...gpu, freeBytes: LLAMA_EXTENDED_MIN_FREE_BYTES - 1 }),
  });
  await runtime.prepare();
  await runtime.setContext(LLAMA_CONTEXT.extended);
  await assert.rejects(runtime.setContext(128), /Выберите контекст/u);
  const recreated = createLlamaRuntime({ root: directory, port }, { assets, readGpu: async () => gpu });
  assert.equal((await recreated.status()).requestedContext, LLAMA_CONTEXT.extended);
  const result = await runtime.start();
  assert.equal(result.requestedContext, LLAMA_CONTEXT.extended);
  assert.equal(result.activeContext, LLAMA_CONTEXT.standard);
  assert.match(result.warning, /недостаточно свободной видеопамяти/u);
  assert.equal(engineChildren.length, 1);
});

test('starts 128K when available and stops the owned server when the context changes', async (t) => {
  const { runtime, engineChildren } = await fixture(t);
  await runtime.prepare();
  await runtime.setContext(LLAMA_CONTEXT.extended);
  const result = await runtime.start();
  assert.equal(result.activeContext, LLAMA_CONTEXT.extended);
  assert.equal(result.warning, null);
  const stopped = await runtime.setContext(LLAMA_CONTEXT.standard);
  assert.equal(stopped.state, 'stopped');
  assert.equal(stopped.requestedContext, LLAMA_CONTEXT.standard);
  assert.ok(engineChildren[0].child.exitCode !== null || engineChildren[0].child.signalCode !== null);
});

test('recovers to 64K when the 128K server exits while creating its CUDA context', async (t) => {
  const { runtime, engineChildren } = await fixture(t, { failExtended: true });
  await runtime.prepare();
  await runtime.setContext(LLAMA_CONTEXT.extended);
  const attempts = [];
  const result = await runtime.start({ onProgress: ({ contextTokens }) => attempts.push(contextTokens) });
  assert.deepEqual(attempts, [LLAMA_CONTEXT.extended, LLAMA_CONTEXT.standard]);
  assert.equal(engineChildren[0].child.exitCode, 1);
  assert.equal(result.requestedContext, LLAMA_CONTEXT.extended);
  assert.equal(result.activeContext, LLAMA_CONTEXT.standard);
  assert.match(result.warning, /не смог запустить контекст 128K/u);
});

test('deletes only the exact model and its incomplete transfer after stopping its process', async (t) => {
  const { runtime, directory } = await fixture(t);
  await runtime.prepare();
  await runtime.start();
  const models = join(directory, 'models');
  await writeFile(join(models, 'different.gguf'), 'keep this');
  await writeFile(join(models, assets.model.filename + '.part'), 'old prefix');
  assert.equal(await runtime.deleteModel(), true);
  assert.equal(await runtime.deleteModel(), false);
  assert.deepEqual(await readdir(models), ['different.gguf']);
  assert.equal(await readFile(join(models, 'different.gguf'), 'utf8'), 'keep this');
  assert.equal((await runtime.status()).engineReady, true);
  assert.equal((await runtime.status()).modelReady, false);
  assert.ok((await readdir(join(directory, 'engine-' + LLAMA_RELEASE))).includes('llama-server.exe'));
});

test('detects altered weights, rejects corrupt replacement data and never publishes it', async (t) => {
  let replacements = 0;
  const { runtime, directory } = await fixture(t, {
    async fetchAsset(url) {
      const asset = url.split('/').at(-1);
      if (asset === 'model' && replacements++ > 0) return new Response('x'.repeat(assets.model.sizeBytes));
      return new Response(payloads[asset]);
    },
  });
  await runtime.prepare();
  const model = join(directory, 'models', assets.model.filename);
  const tampered = 'x'.repeat(assets.model.sizeBytes);
  await writeFile(model, tampered);
  assert.equal((await runtime.status()).modelReady, false);
  await assert.rejects(runtime.start(), /Установите модель/u);
  await assert.rejects(runtime.prepare(), /Контрольная сумма/u);
  assert.equal(await readFile(model, 'utf8'), tampered);
  await assert.rejects(readFile(model + '.part'), { code: 'ENOENT' });
});

test('does not adopt a foreign loopback listener and leaves it running', async (t) => {
  const foreign = createServer((_request, response) => response.end('foreign'));
  const port = await listen(foreign);
  t.after(() => close(foreign));
  const { directory, runtime: installer } = await fixture(t);
  await installer.prepare();
  const runtime = createLlamaRuntime({ root: directory, port }, {
    assets, readGpu: async () => gpu,
    launch() { assert.fail('started on an occupied port'); },
  });
  assert.equal((await runtime.status()).state, 'external');
  await assert.rejects(runtime.start(), /Порт llama.cpp занят/u);
  await runtime.stop();
  assert.equal(foreign.listening, true);
});

test('stop aborts a pending preparation, keeps the partial and allows a new attempt', async (t) => {
  const transfer = Promise.withResolvers();
  let blocked = true;
  const { runtime, directory } = await fixture(t, {
    async fetchAsset(url, { signal }) {
      if (blocked) {
        transfer.resolve();
        return new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
      }
      return new Response(payloads[url.split('/').at(-1)]);
    },
  });
  const archiveDirectory = join(directory, 'archives');
  await mkdir(archiveDirectory);
  const partial = join(archiveDirectory, assets.engine.filename + '.part');
  await writeFile(partial, 'llama');
  const started = assert.rejects(runtime.prepare(), { name: 'AbortError' });
  await transfer.promise;
  await runtime.stop();
  await started;
  assert.equal(await readFile(partial, 'utf8'), 'llama');
  blocked = false;
  assert.equal((await runtime.prepare()).state, 'stopped');
});

test('selects a valid live NVIDIA GPU by free memory and reports exact bytes', () => {
  const another = 'GPU-c5f7d426-e3f0-a4de-e698-57f33fa615db';
  assert.deepEqual(parseLlamaGpu([
    'invalid',
    `${another}, Small GPU, 12000, 9000`,
    `${gpu.uuid}, NVIDIA GeForce RTX 5090, 32607, 28000`,
    `${another}, Out of bounds, 12000, 35000`,
  ].join('\n')), {
    uuid: gpu.uuid, name: gpu.name, totalBytes: 32607 * 1024 ** 2,
    freeBytes: 28000 * 1024 ** 2, usedBytes: 4607 * 1024 ** 2,
  });
  assert.equal(parseLlamaGpu('no NVIDIA device'), null);
  assert.equal(LLAMA_MODEL.filename, 'Qwen3.8-27B-UD-Q6_K.gguf');
});
