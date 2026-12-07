import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { startHarness } from '../server.mjs';

async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), 'harness-import-test-'));
  const filePath = join(directory, 'test.gguf');
  const content = Buffer.alloc(32768, 9);
  content.write('GGUF');
  content.writeUInt32LE(3, 4);
  await writeFile(filePath, content);
  const digest = 'sha256:' + createHash('sha256').update(content).digest('hex');
  const names = [];
  const received = [];
  let blob = false;
  let createFails = false;
  let confirmCreate;
  const engine = createServer(async (request, response) => {
    received.push([request.method, request.url]);
    if (request.url === '/api/tags') {
      response.end(JSON.stringify({ models: names.map((name) => ({ name })) }));
      return;
    }
    if (request.method === 'HEAD' && request.url === '/api/blobs/' + digest) {
      response.writeHead(blob ? 200 : 404).end();
      return;
    }
    const parts = [];
    for await (const part of request) parts.push(part);
    if (request.method === 'POST' && request.url === '/api/blobs/' + digest) {
      if (Buffer.concat(parts).equals(content)) blob = true;
      response.writeHead(blob ? 201 : 400).end();
      return;
    }
    if (request.method === 'POST' && request.url === '/api/create') {
      const body = JSON.parse(Buffer.concat(parts).toString('utf8'));
      if (createFails || !blob || body.files?.['model.gguf'] !== digest || !body.stream) {
        response.end('{"error":"arbitrary Ollama error details"}\n');
        return;
      }
      names.push(body.model);
      if (confirmCreate) {
        confirmCreate();
        return;
      }
      response.write('{"status":"wri');
      response.end('ting"}\n{"status":"success"}\n');
      return;
    }
    response.writeHead(404).end();
  });
  engine.listen(0, '127.0.0.1');
  await once(engine, 'listening');
  const core = await startHarness({ port: 0, dataDirectory: join(directory, 'history'), ollamaPort: engine.address().port });
  t.after(async () => {
    await core.close();
    engine.closeAllConnections();
    await new Promise((done) => engine.close(done));
    await rm(directory, { recursive: true, force: true, maxRetries: 3 });
  });
  return {
    core, directory, filePath, names, received,
    failCreate() { createFails = true; },
    registerWithoutConfirmation() {
      return new Promise((done) => { confirmCreate = done; });
    },
  };
}

test('hashes and uploads a GGUF, registers it without overwriting a name and reuses its blob', async (t) => {
  const { core, filePath, names, received } = await fixture(t);
  const stages = new Set();
  const first = await core.importModel({ filePath, name: 'example', onProgress: ({ stage }) => stages.add(stage) });
  assert.deepEqual([...stages], ['hash', 'upload', 'create']);
  assert.match(first, /^example:gguf-[a-f0-9]{16}$/u);
  assert.deepEqual(names, [first]);
  assert.equal(received.filter(([method, url]) => method === 'POST' && url.startsWith('/api/blobs')).length, 1);
  const calls = received.length;
  await assert.rejects(() => core.importModel({ filePath, name: first }), /уже существует/u);
  assert.deepEqual(received.slice(calls), [['GET', '/api/tags']]);
  const second = await core.importModel({ filePath, name: 'another:v2' });
  assert.match(second, /^another:v2-[a-f0-9]{16}$/u);
  assert.deepEqual(names, [first, second]);
  assert.equal(received.filter(([method, url]) => method === 'POST' && url.startsWith('/api/blobs')).length, 1);
  assert.equal((await fetch(core.origin + '/api/models/import', { method: 'POST' })).status, 404);
});

test('rejects cloud names, invalid file headers and split GGUF before creating a model', async (t) => {
  const { core, filePath, directory, received } = await fixture(t);
  const malformed = join(directory, 'bad.gguf');
  await writeFile(malformed, 'not a valid GGUF file and no tensor metadata');
  for (const name of ['server/example', 'example:cloud', 'bad-cloud', '../name']) {
    await assert.rejects(() => core.importModel({ filePath, name }), { code: 'HARNESS_IMPORT' });
  }
  await assert.rejects(() => core.importModel({ filePath: malformed, name: 'example' }), /не похож/u);
  await assert.rejects(() => core.importModel({
    filePath: join(directory, 'split-00001-of-00002.gguf'), name: 'example',
  }), /частью модели/u);
  assert.ok(received.every(([method]) => method === 'GET'));
});

test('cancels import before registration and releases the model operation for a retry', async (t) => {
  const { core, filePath, names, received } = await fixture(t);
  const controller = new AbortController();
  let conflict;
  await assert.rejects(() => core.importModel({
    filePath, name: 'example', signal: controller.signal,
    onProgress: ({ stage }) => {
      if (stage === 'upload') {
        conflict = assert.rejects(() => core.importModel({ filePath, name: 'other' }), /дождитесь/iu);
        controller.abort();
      }
    },
  }), /остановлен/u);
  await conflict;
  assert.deepEqual(names, []);
  assert.ok(!received.some(([, url]) => url === '/api/create'));
  const model = await core.importModel({ filePath, name: 'example' });
  assert.deepEqual(names, [model]);
});

test('rejects a replacement between native selection and opening the file', async (t) => {
  const { core, filePath, names, received } = await fixture(t);
  const fileIdentity = await stat(filePath, { bigint: true });
  await writeFile(filePath, Buffer.alloc(65536, 7));
  await assert.rejects(() => core.importModel({ filePath, fileIdentity, name: 'replacement' }), /после выбора/u);
  assert.deepEqual(names, []);
  assert.deepEqual(received, [['GET', '/api/tags']]);
});

test('reports a rejected creation without exposing upstream details or phantom entries', async (t) => {
  const { core, filePath, names, failCreate } = await fixture(t);
  failCreate();
  await assert.rejects(() => core.importModel({ filePath, name: 'example' }), {
    message: 'Ollama не смог зарегистрировать этот GGUF.',
    code: 'HARNESS_IMPORT',
  });
  assert.deepEqual(names, []);
});

test('reports an uncertain result if the connection closes after starting registration', async (t) => {
  const { core, filePath, names, registerWithoutConfirmation } = await fixture(t);
  const committed = registerWithoutConfirmation();
  const controller = new AbortController();
  const importing = assert.rejects(() => core.importModel({
    filePath, name: 'registered', signal: controller.signal,
  }), /мог завершить регистрацию/u);
  await committed;
  controller.abort();
  await importing;
  assert.match(names[0], /^registered:gguf-/u);
});
