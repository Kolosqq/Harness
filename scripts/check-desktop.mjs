import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const host = '127.0.0.1';
const executable = resolve(process.argv[2] ?? 'dist/win-unpacked/Harness.exe');
const args = basename(executable).toLowerCase() === 'electron.exe' ? [resolve('.')] : [];
const artifacts = await mkdtemp(join(tmpdir(), 'harness-desktop-'));
const realModel = process.env.HARNESS_DESKTOP_TEST_MODEL;
const model = realModel || 'desktop-test:latest';
const prompt = realModel ? 'Ответь одним словом: готово.' : 'Проверка окна Harness';
let resident = false;
const engine = createServer(async (request, response) => {
  if (request.url === '/api/tags') {
    response.end(JSON.stringify({ models: [{ name: model, size: 419430400 }] }));
    return;
  }
  if (request.url === '/api/ps') {
    response.end(JSON.stringify({ models: resident ? [{ name: model, size_vram: 578813952 }] : [] }));
    return;
  }
  if (request.url === '/api/generate') {
    request.resume();
    resident = false;
    response.end(JSON.stringify({ done: true, done_reason: 'unload' }));
    return;
  }
  if (request.url !== '/api/chat') {
    response.writeHead(404).end();
    return;
  }
  for await (const _ of request) {
    // Drain the incoming chat payload.
  }
  response.setHeader('Content-Type', 'application/x-ndjson');
  resident = true;
  response.write(JSON.stringify({ message: { content: 'Связь ' }, done: false }) + '\n');
  await delay(200);
  response.end(JSON.stringify({ message: { content: 'подтверждена.' }, done: true }) + '\n');
});

async function listen(server) {
  server.listen(0, host);
  await once(server, 'listening');
  return server.address().port;
}

async function until(operation, label, attempts = 160) {
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    const value = await operation();
    if (value) return value;
    await delay(80);
  }
  throw new Error(label);
}

function connectToPage(url) {
  const socket = new WebSocket(url);
  const pending = new Map();
  let sequence = 0;
  socket.addEventListener('message', ({ data }) => {
    const message = JSON.parse(data);
    pending.get(message.id)?.(message);
  });
  return {
    socket,
    async call(method, params = {}) {
      const id = ++sequence;
      const timeout = AbortSignal.timeout(5000);
      try {
        return await new Promise((done, fail) => {
          timeout.addEventListener('abort', () => fail(new Error(method + ' timed out')), { once: true });
          pending.set(id, ({ error, result }) => error ? fail(new Error(error.message)) : done(result));
          socket.send(JSON.stringify({ id, method, params }));
        });
      } finally {
        pending.delete(id);
      }
    },
  };
}

const enginePort = realModel ? (process.env.HARNESS_OLLAMA_PORT || '11434') : await listen(engine);
async function openWindow() {
  const reserve = createServer();
  const port = await listen(reserve);
  await new Promise((done) => reserve.close(done));
  const app = spawn(executable, args, {
    windowsHide: true,
    stdio: 'ignore',
    env: {
      ...process.env,
      HARNESS_DATA_DIR: join(artifacts, 'history'),
      HARNESS_DESKTOP_USER_DATA_DIR: join(artifacts, 'electron'),
      HARNESS_OLLAMA_PORT: String(enginePort),
      HARNESS_DESKTOP_DEBUG_PORT: String(port),
      HARNESS_DESKTOP_TEST_HIDDEN: '0',
    },
  });
  let startupError;
  app.once('error', (error) => { startupError = error; });
  try {
    const page = await until(async () => {
      if (startupError) throw startupError;
      if (app.exitCode !== null) throw new Error('Harness exited during startup, code ' + app.exitCode);
      try {
        const response = await fetch(`http://${host}:${port}/json/list`, { signal: AbortSignal.timeout(400) });
        return (await response.json()).find((target) => target.type === 'page' && target.url.startsWith(`http://${host}:`));
      } catch {
        return null;
      }
    }, 'Could not connect to the Harness window');
    const { socket, call } = connectToPage(page.webSocketDebuggerUrl);
    await once(socket, 'open', { signal: AbortSignal.timeout(5000) });
    const evaluate = async (expression) => {
      const result = await call('Runtime.evaluate', { expression, returnByValue: true });
      if (result.exceptionDetails) throw new Error(result.exceptionDetails.text);
      return result.result.value;
    };
    return {
      call,
      evaluate,
      async close() {
        try {
          await evaluate('setTimeout(() => window.close(), 50)');
          await once(app, 'exit', { signal: AbortSignal.timeout(7000) });
          assert.equal(app.exitCode, 0);
        } finally {
          socket.close();
          if (app.exitCode === null) app.kill();
        }
      },
    };
  } catch (error) {
    if (app.exitCode === null) app.kill();
    throw error;
  }
}

let desktop;
try {
  desktop = await openWindow();
  await until(() => desktop.evaluate(`Array.from(document.querySelector('#model')?.options || [])
    .some((option) => option.value === ${JSON.stringify(model)})`), 'The desktop window did not load the model list');
  assert.equal(await desktop.evaluate("typeof require"), 'undefined');
  const origin = await desktop.evaluate('location.origin');
  assert.equal((await fetch(origin + '/api/chats')).status, 403);
  await desktop.evaluate(`
    document.querySelector('#model').value = ${JSON.stringify(model)};
    const input = document.querySelector('#prompt');
    input.value = ${JSON.stringify(prompt)};
    input.dispatchEvent(new Event('input'));
    document.querySelector('#composer').requestSubmit();
  `);
  await until(() => desktop.evaluate("document.querySelector('#notice').textContent === 'Ответ сохранён.'"),
    'The desktop window did not complete a chat', realModel ? 900 : 160);
  const answer = await desktop.evaluate("document.querySelector('#messages li:last-child p')?.textContent");
  assert.ok(answer.trim());
  if (!realModel) assert.equal(answer, 'Связь подтверждена.');
  const screenshot = await desktop.call('Page.captureScreenshot', { format: 'png' });
  const image = Buffer.from(screenshot.data, 'base64');
  assert.ok(image.readUInt32BE(16) >= 640 && image.readUInt32BE(20) >= 480);
  await writeFile(join(artifacts, 'desktop.png'), image);
  await desktop.evaluate("document.querySelector('#open-library').click()");
  await until(() => desktop.evaluate("document.querySelector('#library-list').textContent.includes('VRAM')"),
    'The window did not show the loaded model');
  const catalogImage = await desktop.call('Page.captureScreenshot', { format: 'png' });
  await writeFile(join(artifacts, 'library.png'), Buffer.from(catalogImage.data, 'base64'));
  await desktop.evaluate("document.querySelector('#library-list button').click()");
  await until(() => desktop.evaluate("document.querySelector('#library-notice').textContent === 'Модель выгружена.'"),
    'The window did not confirm model unload');
  await desktop.evaluate("document.querySelector('#library form button').click()");
  await desktop.close();
  desktop = undefined;

  desktop = await openWindow();
  await until(() => desktop.evaluate(`document.querySelector('#chat-list button')?.textContent === ${JSON.stringify(prompt)}`),
    'The app did not restore the chat history after exit');
  await desktop.evaluate("document.querySelector('#chat-list button').click()");
  await until(() => desktop.evaluate(`document.querySelector('#messages li:last-child p')?.textContent === ${JSON.stringify(answer)}`),
    'The app did not restore the response');
  console.log('Desktop window, authenticated session, model unload, saved history and screenshots: PASS');
  console.log(artifacts);
} finally {
  try {
    await desktop?.close();
  } finally {
    if (engine.listening) {
      engine.close();
      engine.closeAllConnections();
    }
  }
}
