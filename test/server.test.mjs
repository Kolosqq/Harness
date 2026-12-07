import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer, request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const model = 'test-model:latest';
const timeout = 8_000;

function ollamaDelta(response, content) {
  response.write(JSON.stringify({ message: { role: 'assistant', content }, done: false }) + '\n');
}

async function fakeOllama(t) {
  const generations = [];
  const unloads = [];
  let loaded = true;
  let statsAvailable = true;
  const server = createServer(async (incoming, response) => {
    if (incoming.url === '/api/tags') {
      response.writeHead(200, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify({
        models: [
          { name: model, size: 2000, details: { quantization_level: 'Q4_K_M' } },
          { name: model, size: 2000, details: { quantization_level: 'Q4_K_M' } },
          { name: 'remote-only:latest', remote_host: 'https://other.example' },
          { name: 'example:cloud' },
        ],
      }));
      return;
    }
    if (incoming.url === '/api/ps') {
      if (!statsAvailable) return response.writeHead(503).end();
      response.end(JSON.stringify({ models: loaded ? [{ name: model, size_vram: 1800 }] : [] }));
      return;
    }
    if (incoming.method === 'POST' && incoming.url === '/api/generate') {
      const parts = [];
      for await (const part of incoming) parts.push(part);
      unloads.push(JSON.parse(Buffer.concat(parts).toString('utf8')));
      loaded = false;
      response.end(JSON.stringify({ done: true, done_reason: 'unload' }));
      return;
    }
    if (incoming.method !== 'POST' || incoming.url !== '/api/chat') {
      response.writeHead(404).end();
      return;
    }

    try {
      incoming.setEncoding('utf8');
      let body = '';
      for await (const chunk of incoming) body += chunk;
      const generation = JSON.parse(body);
      const completed = once(response, 'close');
      generations.push({ ...generation, completed });
      const { content } = generation.messages.at(-1);

      if (content === 'Ошибка движка') {
        response.writeHead(500, { 'Content-Type': 'application/json' });
        response.end(JSON.stringify({ error: 'fake engine failure' }));
        return;
      }

      response.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
      if (content === 'Останови ответ') {
        ollamaDelta(response, 'Частичный ответ');
        return;
      }
      if (content === 'Сбой в потоке') {
        ollamaDelta(response, 'Оборванный ответ');
        response.end(JSON.stringify({ error: 'fake stream failure' }) + '\n');
        return;
      }
      ollamaDelta(response, 'Привет, ');
      const delta = Buffer.from(JSON.stringify({
        message: { role: 'assistant', content: 'мир 🌍' },
        done: false,
      }) + '\n');
      const middleOfEmoji = delta.indexOf('🌍') + 1;
      response.write(delta.subarray(0, middleOfEmoji));
      await delay(5);
      response.write(delta.subarray(middleOfEmoji));
      response.end(JSON.stringify({ done: true, message: { role: 'assistant', content: '' } }) + '\n');
    } catch {
      response.destroy();
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  async function stop() {
    if (!server.listening) return;
    server.close();
    server.closeAllConnections();
    await once(server, 'close');
  }
  t.after(stop);
  return { generations, unloads, disableStats() { statsAvailable = false; }, port: server.address().port, stop };
}

async function harness(t, environment = {}) {
  const engine = await fakeOllama(t);
  const dataDir = await mkdtemp(join(tmpdir(), 'harness-test-'));
  let child;
  let baseUrl;

  async function stop() {
    if (!child || child.exitCode !== null || child.signalCode !== null) return;
    const closed = once(child, 'close');
    child.kill('SIGKILL');
    await closed;
  }

  t.after(async () => {
    await stop();
    await rm(dataDir, { recursive: true, force: true, maxRetries: 3 });
  });

  async function start() {
    child = spawn(process.execPath, ['server.mjs'], {
      cwd: root,
      env: {
        ...process.env,
        ...environment,
        HARNESS_PORT: '0',
        HARNESS_OLLAMA_PORT: String(engine.port),
        HARNESS_DATA_DIR: dataDir,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    baseUrl = await new Promise((resolve, reject) => {
      let stdout = '';
      let stderr = '';
      const timer = setTimeout(() => {
        reject(new Error(`Harness did not announce its address.\n${stdout}\n${stderr}`));
      }, timeout);
      child.stdout.on('data', (chunk) => {
        stdout += chunk;
        const address = stdout.match(/(http:\/\/127\.0\.0\.1:\d+)\r?\n/)?.[1];
        if (address) {
          clearTimeout(timer);
          resolve(address);
        }
      });
      child.stderr.on('data', (chunk) => { stderr += chunk; });
      child.once('error', (error) => {
        clearTimeout(timer);
        reject(error);
      });
      child.once('close', (code) => {
        clearTimeout(timer);
        reject(new Error(`Harness exited with code ${code}.\n${stdout}\n${stderr}`));
      });
    });
  }

  async function api(path, { body, signal, ...options } = {}) {
    const requestTimeout = AbortSignal.timeout(timeout);
    return fetch(new URL(path, baseUrl), {
      ...(body === undefined ? {} : {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      }),
      ...options,
      signal: signal ? AbortSignal.any([signal, requestTimeout]) : requestTimeout,
    });
  }

  await start();
  return {
    api,
    engine,
    get baseUrl() { return baseUrl; },
    async restart() {
      await stop();
      await start();
    },
  };
}

async function createChat(api) {
  const result = await api('/api/chats', { body: {} });
  assert.ok(result.ok, `creating a chat returned ${result.status}`);
  const { chat } = await result.json();
  assert.ok(chat.id);
  assert.equal(typeof chat.title, 'string');
  assert.ok(Number.isFinite(Date.parse(chat.updatedAt)));
  assert.deepEqual(chat.messages, []);
  return `/api/chats/${encodeURIComponent(chat.id)}`;
}

async function getChat(api, path) {
  const result = await api(path);
  assert.equal(result.status, 200);
  return (await result.json()).chat;
}

function generate(api, path, content, signal) {
  return api(`${path}/generate`, { body: { model, content }, signal });
}

async function* events(response) {
  assert.equal(response.status, 200);
  let buffer = '';
  for await (const chunk of response.body.pipeThrough(new TextDecoderStream())) {
    buffer += chunk;
    let end;
    while ((end = buffer.indexOf('\n')) !== -1) {
      const line = buffer.slice(0, end).trim();
      buffer = buffer.slice(end + 1);
      if (line) yield JSON.parse(line);
    }
  }
  assert.equal(buffer.trim(), '', 'stream ended with an unterminated line');
}

async function collect(response) {
  return Array.fromAsync(events(response));
}

async function closeHeldStream(stream, controller) {
  controller.abort();
  try {
    await stream.return();
  } catch (error) {
    if (error.name !== 'AbortError' && !['ECONNRESET', 'UND_ERR_SOCKET'].includes(error.cause?.code)) {
      throw error;
    }
  }
}

function messageContents(chat) {
  return chat.messages.map(({ role, content }) => ({ role, content }));
}

function rawRequest(baseUrl, path, headers) {
  return new Promise((resolve, reject) => {
    const outgoing = request(new URL(path, baseUrl), { headers, timeout }, (response) => {
      response.resume();
      response.once('end', () => resolve(response.statusCode));
      response.once('error', reject);
    });
    outgoing.once('timeout', () => outgoing.destroy(new Error('request timed out')));
    outgoing.once('error', reject);
    outgoing.end();
  });
}

test('lists local models and persists streamed messages across a restart', async (t) => {
  const app = await harness(t);
  const models = await app.api('/api/models');
  assert.equal(models.status, 200);
  assert.deepEqual((await models.json()).models.map(({ name }) => name), [model]);
  assert.deepEqual(await (await app.api('/api/chats')).json(), { chats: [] });

  const path = await createChat(app.api);
  const content = 'Первое сообщение';
  const stream = await collect(await generate(app.api, path, content));
  assert.equal(stream.at(-1).type, 'done');
  assert.ok(stream.slice(0, -1).every(({ type }) => type === 'delta'));
  assert.equal(stream.slice(0, -1).map(({ content }) => content).join(''), 'Привет, мир 🌍');

  const firstRequest = app.engine.generations[0];
  assert.equal(firstRequest.model, model);
  assert.equal(firstRequest.stream, true);
  assert.deepEqual(firstRequest.messages, [{ role: 'user', content }]);
  const chat = await getChat(app.api, path);
  assert.deepEqual(messageContents(chat), [
    { role: 'user', content },
    { role: 'assistant', content: 'Привет, мир 🌍' },
  ]);
  assert.deepEqual(chat.messages.map(({ status }) => status), ['complete', 'complete']);

  await app.restart();
  assert.deepEqual(await getChat(app.api, path), chat);
  const list = await (await app.api('/api/chats')).json();
  assert.deepEqual(list.chats.map(({ id, title, updatedAt }) => ({ id, title, updatedAt })), [
    { id: chat.id, title: chat.title, updatedAt: chat.updatedAt },
  ]);

  const next = 'Второе сообщение';
  assert.equal((await collect(await generate(app.api, path, next))).at(-1).type, 'done');
  assert.deepEqual(app.engine.generations[1].messages, [
    ...messageContents(chat),
    { role: 'user', content: next },
  ]);
});

test('rejects parallel generation, cancels upstream and excludes a partial answer from context', async (t) => {
  const app = await harness(t);
  const first = await createChat(app.api);
  const second = await createChat(app.api);
  const controller = new AbortController();
  const stream = events(await generate(app.api, first, 'Останови ответ', controller.signal));
  try {
    const event = await stream.next();
    assert.equal(event.value.type, 'delta');
    assert.equal(event.value.content, 'Частичный ответ');

    for (const path of [first, second]) {
      const duplicate = await generate(app.api, path, 'Параллельный запрос');
      assert.equal(duplicate.status, 409);
      await duplicate.body.cancel();
    }

    controller.abort();
    await Promise.race([
      app.engine.generations[0].completed,
      delay(timeout, undefined, { ref: false }).then(() => assert.fail('Ollama connection stayed open')),
    ]);
  } finally {
    await closeHeldStream(stream, controller);
  }

  const retryContent = 'Продолжи';
  const response = await generate(app.api, first, retryContent);
  assert.equal((await collect(response)).at(-1).type, 'done');
  assert.deepEqual(app.engine.generations[1].messages, [
    { role: 'user', content: 'Останови ответ' },
    { role: 'user', content: retryContent },
  ]);
  assert.deepEqual((await getChat(app.api, second)).messages, []);
  const chat = await getChat(app.api, first);
  assert.deepEqual(chat.messages[1], {
    role: 'assistant',
    content: 'Частичный ответ',
    status: 'interrupted',
  });
  await app.restart();
  assert.deepEqual(await getChat(app.api, first), chat);
});

test('recovers a pending answer after forced process termination', async (t) => {
  const app = await harness(t);
  const path = await createChat(app.api);
  const controller = new AbortController();
  const stream = events(await generate(app.api, path, 'Останови ответ', controller.signal));
  try {
    assert.equal((await stream.next()).value.content, 'Частичный ответ');
    assert.equal((await getChat(app.api, path)).messages[1].status, 'pending');
    await app.restart();
  } finally {
    await closeHeldStream(stream, controller);
  }

  const recovered = await getChat(app.api, path);
  assert.deepEqual(recovered.messages[1], {
    role: 'assistant',
    content: 'Частичный ответ',
    status: 'interrupted',
  });
  assert.equal((await collect(await generate(app.api, path, 'Продолжи'))).at(-1).type, 'done');
  assert.deepEqual(app.engine.generations[1].messages, [
    { role: 'user', content: 'Останови ответ' },
    { role: 'user', content: 'Продолжи' },
  ]);
});

test('reports Ollama generation errors and accepts a subsequent generation', async (t) => {
  const app = await harness(t);
  const path = await createChat(app.api);
  for (const content of ['Ошибка движка', 'Сбой в потоке']) {
    const stream = await collect(await generate(app.api, path, content));
    const result = stream.at(-1);
    assert.equal(result.type, 'error');
    assert.ok(typeof result.error === 'string' && result.error.length > 0);
    assert.ok(stream.every(({ type }) => type !== 'done'));
  }
  const chat = await getChat(app.api, path);
  assert.deepEqual(chat.messages.map(({ status }) => status), ['complete', 'error', 'complete', 'error']);
  assert.equal((await collect(await generate(app.api, path, 'Повтори'))).at(-1).type, 'done');
  assert.ok(app.engine.generations[2].messages.every(({ role }) => role === 'user'));
});

test('routes model discovery and chat directly even when an environment proxy is enabled', async (t) => {
  let proxyRequests = 0;
  const proxy = createServer((_request, response) => {
    proxyRequests++;
    response.writeHead(502).end();
  });
  proxy.on('connect', (_request, socket) => {
    proxyRequests++;
    socket.end('HTTP/1.1 502 Bad Gateway\r\n\r\n');
  });
  proxy.listen(0, '127.0.0.1');
  await once(proxy, 'listening');
  t.after(() => {
    proxy.close();
    proxy.closeAllConnections();
  });
  const proxyUrl = 'http://127.0.0.1:' + proxy.address().port;
  const app = await harness(t, {
    NODE_USE_ENV_PROXY: '1',
    HTTP_PROXY: proxyUrl,
    HTTPS_PROXY: proxyUrl,
    NO_PROXY: '',
  });
  assert.deepEqual((await (await app.api('/api/models')).json()).models, [{ name: model }]);
  const path = await createChat(app.api);
  assert.equal((await collect(await generate(app.api, path, 'Локальный запрос'))).at(-1).type, 'done');
  assert.equal(proxyRequests, 0);
});

test('reports unavailable models and keeps saved chats readable', async (t) => {
  const app = await harness(t);
  const path = await createChat(app.api);
  assert.equal((await collect(await generate(app.api, path, 'Сохрани ответ'))).at(-1).type, 'done');
  const saved = await getChat(app.api, path);
  await app.engine.stop();
  const models = await app.api('/api/models');
  assert.equal(models.status, 503);
  const unavailable = await models.json();
  assert.deepEqual(unavailable.models, []);
  assert.ok(typeof unavailable.error === 'string' && unavailable.error.length > 0);
  assert.deepEqual(await getChat(app.api, path), saved);
});

test('saves a text attachment as an immutable user snapshot and reuses it after restart', async (t) => {
  const app = await harness(t);
  const route = await createChat(app.api);
  const attachment = { path: 'notes/файл.txt', text: 'Исходная строка\n"в кавычках".' };
  assert.equal((await app.api(route + '/generate', {
    body: { model, content: 'Проверка', attachment: { ...attachment, path: 'C:/private/file.txt' } },
  })).status, 400);
  assert.equal((await app.api(route + '/generate', {
    body: { model, content: 'Проверка', attachment: { ...attachment, text: 'я'.repeat(8193) } },
  })).status, 413);
  assert.equal((await collect(await app.api(route + '/generate', {
    body: { model, content: 'Прочитай вложение', attachment },
  }))).at(-1).type, 'done');
  const original = app.engine.generations.at(-1).messages.at(-1);
  assert.deepEqual(original.role, 'user');
  assert.match(original.content, /Прочитай вложение/u);
  assert.ok(original.content.includes(JSON.stringify(attachment)));
  await app.restart();
  const saved = (await (await app.api(route)).json()).chat;
  assert.deepEqual(saved.messages[0], {
    role: 'user', content: 'Прочитай вложение', status: 'complete', attachment,
  });
  assert.equal((await collect(await generate(app.api, route, 'Продолжи'))).at(-1).type, 'done');
  assert.deepEqual(app.engine.generations.at(-1).messages[0], original);
});

test('model library reports disk and GPU state, unloads local models explicitly and tolerates missing stats', async (t) => {
  const app = await harness(t);
  const catalog = async () => (await (await app.api('/api/models/library')).json()).models;
  assert.deepEqual(await catalog(), [{
    name: model, sizeBytes: 2000, quantization: 'Q4_K_M', loaded: true, vramBytes: 1800,
  }]);
  assert.equal((await app.api('/api/models/unload', { body: { model: 'example:cloud' } })).status, 404);
  assert.equal(app.engine.unloads.length, 0);

  const controller = new AbortController();
  const chat = await createChat(app.api);
  const stream = events(await generate(app.api, chat, 'Останови ответ', controller.signal));
  await stream.next();
  try {
    assert.equal((await app.api('/api/models/unload', { body: { model } })).status, 409);
    assert.equal(app.engine.unloads.length, 0);
  } finally {
    controller.abort();
    await stream.return().catch((error) => { if (error.name !== 'AbortError') throw error; });
  }
  await app.engine.generations.at(-1).completed;
  assert.equal((await app.api('/api/models/unload', { body: { model } })).status, 200);
  assert.deepEqual(app.engine.unloads, [{ model, keep_alive: 0, stream: false }]);
  assert.equal((await catalog())[0].loaded, false);
  assert.equal((await app.api('/api/models/unload', { body: { model } })).status, 200);
  assert.equal(app.engine.unloads.length, 1);
  app.engine.disableStats();
  assert.equal((await catalog())[0].loaded, null);
});

test('rejects invalid requests and restricts access to the loopback app origin', async (t) => {
  const app = await harness(t);
  const path = await createChat(app.api);
  assert.equal((await app.api('/api/chats/does-not-exist')).status, 404);
  assert.equal((await app.api(`${path}/generate`, { body: { model, content: '  ' } })).status, 400);
  assert.equal((await app.api(`${path}/generate`, { body: { content: 'Нет модели' } })).status, 400);
  assert.equal((await app.api(`${path}/generate`, {
    body: { model: 'example:cloud', content: 'Облачная модель' },
  })).status, 400);
  assert.equal((await app.api(`${path}/generate`, {
    body: { model, content: 'a'.repeat(32_001) },
  })).status, 413);
  assert.equal((await app.api('/api/chats', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: '{',
  })).status, 400);

  const status = await rawRequest(app.baseUrl, '/api/chats', { Origin: app.baseUrl });
  assert.equal(status, 200);
  for (const headers of [{ Origin: 'https://other.example' }, { Host: 'other.example' }]) {
    const blocked = await rawRequest(app.baseUrl, '/api/chats', headers);
    assert.ok([400, 403, 421].includes(blocked), `untrusted request returned ${blocked}`);
  }
  assert.equal(app.engine.generations.length, 0);
  assert.deepEqual((await getChat(app.api, path)).messages, []);
});
