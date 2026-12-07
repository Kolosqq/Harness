import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { startHarness } from '../server.mjs';

test('desktop core requires its session token and releases the shared data profile on exit', async () => {
  const dataDirectory = await mkdtemp(join(tmpdir(), 'harness-desktop-core-'));
  const accessToken = 'test-desktop-session';
  const headers = { 'X-Harness-Token': accessToken, 'Content-Type': 'application/json' };
  let core;
  try {
    core = await startHarness({ port: 0, dataDirectory, accessToken });
    assert.equal((await fetch(core.origin)).status, 403);
    assert.equal((await fetch(core.origin + '/api/chats', {
      headers: { 'X-Harness-Token': 'other-session' },
    })).status, 403);
    assert.equal((await fetch(core.origin + '/', { headers })).status, 200);
    const response = await fetch(core.origin + '/api/chats', {
      method: 'POST', headers, body: '{}',
    });
    assert.equal(response.status, 201);
    const { chat } = await response.json();
    await assert.rejects(
      () => startHarness({ port: 0, dataDirectory }),
      /профиль Harness уже открыт/u,
    );
    await core.close();
    await core.close();
    core = await startHarness({ port: 0, dataDirectory });
    const saved = await fetch(core.origin + '/api/chats');
    assert.deepEqual((await saved.json()).chats.map(({ id }) => id), [chat.id]);
  } finally {
    await core?.close();
    await rm(dataDirectory, { recursive: true, force: true });
  }
});

test('closing the desktop core cancels an active model request and saves the partial answer', async () => {
  const dataDirectory = await mkdtemp(join(tmpdir(), 'harness-exit-'));
  const model = 'local:latest';
  let markDisconnected;
  const disconnected = new Promise((done) => { markDisconnected = done; });
  const engine = createServer((request, response) => {
    if (request.url === '/api/tags') {
      response.end(JSON.stringify({ models: [{ name: model }] }));
      return;
    }
    request.resume();
    response.once('close', markDisconnected);
    response.write('{"message":{"content":"Частичный ответ"},"done":false}\n');
  });
  engine.listen(0, '127.0.0.1');
  await once(engine, 'listening');
  const ollamaPort = engine.address().port;
  const headers = { 'Content-Type': 'application/json' };
  let core;
  try {
    core = await startHarness({ port: 0, dataDirectory, ollamaPort });
    const response = await fetch(core.origin + '/api/chats', { method: 'POST', headers, body: '{}' });
    const { chat } = await response.json();
    const route = '/api/chats/' + chat.id;
    const stream = await fetch(core.origin + route + '/generate', {
      method: 'POST', headers, body: JSON.stringify({ model, content: 'Длинный ответ' }),
    });
    const reader = stream.body.getReader();
    const first = await reader.read();
    assert.equal(JSON.parse(new TextDecoder().decode(first.value)).content, 'Частичный ответ');
    await core.close();
    await disconnected;
    reader.releaseLock();
    core = await startHarness({ port: 0, dataDirectory, ollamaPort });
    const saved = await fetch(core.origin + route);
    assert.deepEqual((await saved.json()).chat.messages.at(-1), {
      role: 'assistant', content: 'Частичный ответ', status: 'interrupted',
    });
  } finally {
    await core?.close();
    engine.close();
    engine.closeAllConnections();
    await rm(dataDirectory, { recursive: true, force: true });
  }
});

test('closing the desktop core cancels a stalled model list before the shell timeout', async () => {
  const dataDirectory = await mkdtemp(join(tmpdir(), 'harness-stalled-engine-'));
  const engine = createServer();
  engine.listen(0, '127.0.0.1');
  await once(engine, 'listening');
  const core = await startHarness({ port: 0, dataDirectory, ollamaPort: engine.address().port });
  try {
    const accepted = once(engine, 'request');
    const request = fetch(core.origin + '/api/models').catch(() => {});
    const [, response] = await accepted;
    const disconnected = once(response, 'close');
    const started = performance.now();
    await core.close();
    await disconnected;
    assert.ok(performance.now() - started < 3000);
    await request;
  } finally {
    await core.close();
    engine.close();
    engine.closeAllConnections();
    await rm(dataDirectory, { recursive: true, force: true });
  }
});
