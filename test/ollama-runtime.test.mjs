import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createOllamaRuntime, OLLAMA_MODEL_CATALOG } from '../lib/ollama-runtime.mjs';

const data = Buffer.from('Ollama ZIP fixture');
const release = {
  version: '0.0.10', filename: 'fixture.zip', url: 'https://example.test/fixture.zip',
  sizeBytes: data.length, sha256: createHash('sha256').update(data).digest('hex'),
};
const modelName = 'qwen2.5:0.5b';
const importedName = 'imported:gguf-0dd1d3704adbb507';

async function listen(server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return server.address().port;
}

function close(server) {
  server.closeAllConnections();
  return new Promise((resolve) => server.close(resolve));
}

async function fixture(t, dependencies) {
  const directory = await mkdtemp(join(tmpdir(), 'harness-ollama-runtime-test-'));
  const reserve = createServer();
  const port = await listen(reserve);
  await close(reserve);
  const runtime = createOllamaRuntime({ directory, port, keepAlive: '90s' }, { release, ...dependencies });
  t.after(async () => {
    await runtime.stop();
    await rm(directory, { recursive: true, force: true });
  });
  return { runtime, directory };
}

async function preparePartial(directory, bytes) {
  const versionDirectory = join(directory, 'v' + release.version);
  await mkdir(versionDirectory, { recursive: true });
  const part = join(versionDirectory, release.filename + '.part');
  await writeFile(part, bytes);
  return part;
}

const simulatedOllama = String.raw`
  import { createServer } from 'node:http';
  const [ host, port ] = process.env.OLLAMA_HOST.split(':');
  const models = ['model:latest', 'imported:gguf-0dd1d3704adbb507'];
  const running = new Set(models);
  createServer(async (request, response) => {
    const send = (body) => response.end(JSON.stringify(body));
    if (request.url === '/api/version') return send({ version: '0.0.10' });
    if (request.url === '/api/tags') return send({ models: models.map(name => ({ name })) });
    if (request.url === '/api/ps') return send({ models: [...running].map(name => ({ name })) });
    if (request.url === '/api/generate') {
      let body = '';
      for await (const chunk of request) body += chunk;
      const payload = JSON.parse(body);
      if (payload.keep_alive !== 0) throw new Error('missing keep_alive');
      setTimeout(() => running.delete(payload.model), 160);
      return send({ done: true, done_reason: 'unload' });
    }
    response.writeHead(404).end();
  }).listen(Number(port), host, () => console.error('Listening on ' + host + ':' + port + ' (version 0.0.10)'));
`;

test('resumes the pinned download, verifies before extraction, starts and stops only its process', async (t) => {
  const split = 6;
  const stages = new Set();
  let child;
  let attempts = 0;
  const { runtime, directory } = await fixture(t, {
    async fetchAsset(url, { headers }) {
      attempts++;
      assert.equal(url, release.url);
      assert.deepEqual(headers, { Range: `bytes=${split}-` });
      return new Response(data.subarray(split), {
        status: 206, headers: { 'Content-Range': `bytes ${split}-${data.length - 1}/${data.length}` },
      });
    },
    async extract(path, into) {
      assert.deepEqual(await readFile(path), data);
      await writeFile(join(into, 'ollama.exe'), 'executable fixture');
    },
    launch(path, env) {
      assert.equal(path, join(directory, 'v' + release.version, 'engine', 'ollama.exe'));
      assert.equal(env.OLLAMA_HOST, '127.0.0.1:' + runtime.port);
      assert.equal(env.OLLAMA_MODELS, join(directory, 'models'));
      assert.equal(env.OLLAMA_KEEP_ALIVE, '90s');
      assert.equal(env.OLLAMA_NO_CLOUD, 'true');
      child = spawn(process.execPath, ['--input-type=module', '-e', simulatedOllama], { env, windowsHide: true });
      return child;
    },
  });
  const part = await preparePartial(directory, data.subarray(0, split));
  assert.equal((await runtime.status()).state, 'unavailable');
  const start = () => runtime.start({ onProgress: ({ stage }) => stages.add(stage) });
  assert.deepEqual(await start(), { state: 'managed', version: release.version, port: runtime.port });
  assert.deepEqual([...stages], ['download', 'verify', 'extract', 'start']);
  await assert.rejects(readFile(part), { code: 'ENOENT' });
  assert.equal((await runtime.status()).state, 'managed');
  assert.equal(await runtime.unloadOwnedModels(), 2);
  assert.equal(await runtime.unloadOwnedModels(), 0);
  assert.deepEqual((await runtime.client.library()).models.map(({ loaded }) => loaded), [false, false]);
  await runtime.stop();
  assert.notEqual(child.exitCode ?? child.signalCode, null);
  assert.equal((await runtime.status()).state, 'stopped');
  assert.equal((await start()).state, 'managed');
  assert.equal(attempts, 1);
});

test('rejects a complete corrupt archive before launching and allows a fresh retry', async (t) => {
  const { runtime, directory } = await fixture(t, {
    async fetchAsset() {
      return new Response(data);
    },
    async extract() {
      throw new Error('extraction failed');
    },
    launch() {
      assert.fail('ran before a successful verified extraction');
    },
  });
  const archive = await preparePartial(directory, Buffer.alloc(data.length, 42));
  await assert.rejects(runtime.start(), /Проверка SHA-256/u);
  await assert.rejects(readFile(archive), { code: 'ENOENT' });
  await assert.rejects(runtime.start(), /Не удалось подготовить или запустить/u);
  assert.deepEqual(await readFile(archive), data);
  assert.equal((await runtime.status()).state, 'unavailable');
});

test('refuses an invalid range without discarding bytes and supports servers that restart a transfer', async (t) => {
  let attempts = 0;
  const { runtime, directory } = await fixture(t, {
    async fetchAsset() {
      if (++attempts === 1) return new Response('incorrect range', { status: 206 });
      return new Response(data);
    },
    async extract(path, into) {
      assert.deepEqual(await readFile(path), data);
      await writeFile(join(into, 'ollama.exe'), 'executable fixture');
    },
    launch() {
      throw new Error('launch prevented after validating the archive');
    },
  });
  const prefix = data.subarray(0, 3);
  const archive = await preparePartial(directory, prefix);
  await assert.rejects(runtime.start(), /неожиданный ответ/u);
  assert.deepEqual(await readFile(archive), prefix);
  await assert.rejects(runtime.start(), /Не удалось подготовить или запустить/u);
  assert.equal((await runtime.status()).state, 'stopped');
});

test('stop cancels managed installation in progress and keeps the incomplete archive for retry', async (t) => {
  const transfer = Promise.withResolvers();
  const { runtime, directory } = await fixture(t, {
    async fetchAsset(_url, { signal }) {
      transfer.resolve();
      return await new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason)));
    },
    launch() {
      assert.fail('started a process before the archive was ready');
    },
  });
  const prefix = data.subarray(0, 7);
  const archive = await preparePartial(directory, prefix);
  const started = assert.rejects(runtime.start(), { name: 'AbortError' });
  await transfer.promise;
  await assert.rejects(runtime.start(), /уже выполняется/u);
  await runtime.stop();
  await started;
  assert.deepEqual(await readFile(archive), prefix);
});

test('attaches to an external Ollama and limits pulls to official local catalog models', async (t) => {
  const layers = ['a', 'b'].map((c) => 'sha256:' + c.repeat(64));
  let pulls = 0;
  const deleted = [];
  const engine = createServer(async (request, response) => {
    if (request.url === '/api/version') return response.end('{"version":"0.0.9"}');
    if (request.url === '/api/tags') return response.end(JSON.stringify({
      models: [{ name: importedName }, { name: 'test:cloud' }, { name: 'remote:latest', remote_host: 'ollama.com' }],
    }));
    if (request.url === '/api/ps') throw new Error('external model memory must be left alone');
    let body = '';
    for await (const chunk of request) body += chunk;
    const payload = JSON.parse(body);
    if (request.url === '/api/pull') {
      pulls++;
      assert.equal(request.method, 'POST');
      assert.deepEqual(payload, { model: modelName, stream: true });
      return response.end([
        { status: 'pulling manifest' },
        { status: 'pulling a', digest: layers[0], completed: 100, total: 120 },
        { status: 'pulling b', digest: layers[1], completed: 10, total: 40 },
        { status: 'pulling a', digest: layers[0], completed: 120, total: 120 },
        { status: 'success' },
      ].map((event) => JSON.stringify(event) + '\n').join(''));
    }
    if (request.url === '/api/delete') {
      assert.equal(request.method, 'DELETE');
      deleted.push(payload.model);
      return response.end();
    }
    response.writeHead(404).end();
  });
  const port = await listen(engine);
  t.after(() => close(engine));
  const runtime = createOllamaRuntime({ port }, {
    fetchAsset() { assert.fail('downloaded an engine while externally connected'); },
  });
  assert.deepEqual(await runtime.start(), { state: 'external', version: '0.0.9', port });
  await assert.rejects(runtime.client.pull('registry.test/custom:latest'), /отсутствует в каталоге/u);
  const updates = [];
  await runtime.client.pull(modelName, { onProgress: (progress) => updates.push(progress) });
  const { sizeBytes } = OLLAMA_MODEL_CATALOG.find(({ name }) => name === modelName);
  assert.equal(pulls, 1);
  assert.deepEqual(updates.map(({ completed }) => completed), [0, 100, 110, 130, sizeBytes]);
  assert.ok(updates.every(({ stage, total }) => stage === 'pull' && total === sizeBytes));
  assert.equal(await runtime.client.deleteModel('test:cloud'), false);
  assert.equal(await runtime.client.deleteModel('remote:latest'), false);
  assert.equal(await runtime.client.deleteModel(importedName), true);
  assert.deepEqual(deleted, [importedName]);
  assert.equal(await runtime.unloadOwnedModels(), 0);
  await runtime.stop();
  assert.equal((await runtime.status()).state, 'external');
});

test('a different local listener blocks managed start without a download', async (t) => {
  const service = createServer((_request, response) => response.end('{"version":"not Ollama"}'));
  const port = await listen(service);
  t.after(() => close(service));
  const runtime = createOllamaRuntime({ port }, {
    fetchAsset() { assert.fail('downloaded while the port was already occupied'); },
  });
  await assert.rejects(runtime.start(), /порт Ollama уже занят/u);
  await runtime.stop();
  assert.equal(service.listening, true);
});

test('cancelled or interrupted pulls do not appear successful and can be retried', async (t) => {
  let attempts = 0;
  const closed = Promise.withResolvers();
  const service = createServer((request, response) => {
    request.resume();
    assert.equal(request.url, '/api/pull');
    attempts++;
    if (attempts === 1) {
      response.once('close', () => closed.resolve());
      response.write('{"status":"pulling manifest"}\n');
      return;
    }
    if (attempts === 2) return response.end('{"status":"verifying sha256 digest"}\n');
    response.end('{"status":"success"}\n');
  });
  const port = await listen(service);
  t.after(() => close(service));
  const { client } = createOllamaRuntime({ port });
  const controller = new AbortController();
  await assert.rejects(client.pull(modelName, {
    signal: controller.signal, onProgress: () => controller.abort(),
  }), { name: 'AbortError' });
  await closed.promise;
  await assert.rejects(client.pull(modelName), /не подтвердил установку/u);
  await client.pull(modelName);
  assert.equal(attempts, 3);
});
