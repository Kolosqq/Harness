import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { createOllama, OllamaError } from './lib/ollama.mjs';
import { openStore } from './lib/store.mjs';

const HOST = '127.0.0.1';
const MAX_BODY_BYTES = 256 * 1024;
const MAX_INPUT_LENGTH = 32_000;
const MAX_OUTPUT_LENGTH = 512 * 1024;
const STATIC_FILES = new Map([
  ['/', ['index.html', 'text/html; charset=utf-8']],
  ['/app.js', ['app.js', 'text/javascript; charset=utf-8']],
  ['/styles.css', ['styles.css', 'text/css; charset=utf-8']],
]);
const CHAT_PATH = /^\/api\/chats\/([a-f0-9-]{36})(\/generate)?$/u;

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function portFromEnv(name, fallback, minimum) {
  const value = process.env[name];
  if (value === undefined) return fallback;
  const port = Number(value);
  if (!/^\d+$/u.test(value) || !Number.isInteger(port) || port < minimum || port > 65535) {
    throw new Error(`Некорректное значение ${name}. Допустимые порты с ${minimum} по 65535.`);
  }
  return port;
}

function profileDirectory() {
  if (process.env.HARNESS_DATA_DIR) return process.env.HARNESS_DATA_DIR;
  const profile = process.env.LOCALAPPDATA || (process.platform === 'win32'
    ? join(homedir(), 'AppData', 'Local')
    : process.env.XDG_DATA_HOME || join(homedir(), '.local', 'share'));
  return join(profile, 'Harness');
}

function sendJson(res, status, data) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(data));
}

function errorDetails(error) {
  if (error instanceof HttpError) return error;
  if (error instanceof OllamaError) return { status: 503, message: error.message };
  console.error(error);
  return { status: 500, message: 'Внутренняя ошибка Harness.' };
}

async function readJson(req) {
  const contentType = req.headers['content-type']?.split(';', 1)[0].trim().toLowerCase();
  if (contentType !== 'application/json') throw new HttpError(415, 'Ожидается JSON.');
  if (Number(req.headers['content-length']) > MAX_BODY_BYTES) throw new HttpError(413, 'Запрос слишком большой.');

  const chunks = [];
  let size = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) throw new HttpError(413, 'Запрос слишком большой.');
    chunks.push(chunk);
  }
  try {
    const value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)));
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new SyntaxError();
    return value;
  } catch {
    throw new HttpError(400, 'Ожидается корректный объект JSON.');
  }
}

function verifyOrigin(req) {
  const host = req.headers.host?.toLowerCase();
  const port = req.socket.localPort;
  const validHosts = [`${HOST}:${port}`, `localhost:${port}`];
  if (port === 80) validHosts.push(HOST, 'localhost');
  if (!validHosts.includes(host) || req.headers['sec-fetch-site'] === 'cross-site') {
    throw new HttpError(403, 'Доступ разрешён только с локального адреса Harness.');
  }
  if (req.headers.origin !== undefined && req.headers.origin !== new URL(`http://${host}`).origin) {
    throw new HttpError(403, 'Источник запроса не совпадает с адресом Harness.');
  }
}

function line(event) {
  return `${JSON.stringify(event)}\n`;
}

const ollama = createOllama(portFromEnv('HARNESS_OLLAMA_PORT', 11434, 1));
let store;
let generating = false;

async function generate(req, res, id) {
  const value = await readJson(req);
  const model = value.model;
  const content = typeof value.content === 'string' ? value.content.trim() : '';
  if (typeof model !== 'string' || !model.trim() || model.length > 256) {
    throw new HttpError(400, 'Выберите модель.');
  }
  if (!content) throw new HttpError(400, 'Введите сообщение.');
  if (content.length > MAX_INPUT_LENGTH) throw new HttpError(413, 'Сообщение слишком длинное.');
  if (!store.hasChat(id)) throw new HttpError(404, 'Чат не найден.');
  if (generating) throw new HttpError(409, 'Уже выполняется другой запрос.');
  if (res.destroyed) return;

  const controller = new AbortController();
  const signal = controller.signal;
  function disconnect() {
    if (!res.writableEnded) controller.abort();
  }
  res.once('close', disconnect);
  generating = true;
  let turn;
  try {
    const models = await ollama.models(signal);
    signal.throwIfAborted();
    if (!models.some(({ name }) => name === model)) throw new HttpError(400, 'Выбранная модель недоступна локально.');

    turn = store.beginTurn(id, content);
    res.writeHead(200, { 'Content-Type': 'application/x-ndjson; charset=utf-8' });
    res.flushHeaders();

    let length = 0;
    for await (const delta of ollama.generate(model, turn.context, signal)) {
      signal.throwIfAborted();
      length += delta.length;
      if (length > MAX_OUTPUT_LENGTH) throw new OllamaError('Ответ модели превысил допустимый размер.');
      store.append(turn.assistant, delta);
      if (!res.write(line({ type: 'delta', content: delta }))) await once(res, 'drain', { signal });
    }
    signal.throwIfAborted();
    store.finishTurn(id, turn.assistant, 'complete');
    res.end(line({ type: 'done' }));
  } catch (error) {
    if (turn) store.finishTurn(id, turn.assistant, signal.aborted ? 'interrupted' : 'error');
    if (signal.aborted || res.destroyed) return;
    if (!res.headersSent) throw error;
    res.end(line({ type: 'error', error: errorDetails(error).message }));
  } finally {
    generating = false;
    res.off('close', disconnect);
  }
}

async function route(req, res) {
  verifyOrigin(req);
  const path = req.url.split('?', 1)[0];
  const method = req.method;
  const asset = STATIC_FILES.get(path);
  if (asset && (method === 'GET' || method === 'HEAD')) {
    const [file, contentType] = asset;
    const content = await readFile(new URL(`./public/${file}`, import.meta.url));
    res.writeHead(200, { 'Content-Type': contentType, 'Content-Length': content.length });
    res.end(method === 'HEAD' ? undefined : content);
    return;
  }

  if (path === '/api/models' && method === 'GET') {
    try {
      sendJson(res, 200, { models: await ollama.models() });
    } catch (error) {
      const { status, message } = errorDetails(error);
      sendJson(res, status, { models: [], error: message });
    }
    return;
  }
  if (path === '/api/chats' && method === 'GET') {
    sendJson(res, 200, { chats: store.listChats() });
    return;
  }
  if (path === '/api/chats' && method === 'POST') {
    await readJson(req);
    sendJson(res, 201, { chat: store.createChat() });
    return;
  }
  const match = CHAT_PATH.exec(path);
  if (match) {
    const [, id, action] = match;
    if (!action && method === 'GET') {
      const chat = store.getChat(id);
      if (!chat) throw new HttpError(404, 'Чат не найден.');
      sendJson(res, 200, { chat });
      return;
    }
    if (action && method === 'POST') {
      await generate(req, res, id);
      return;
    }
  }
  throw new HttpError(404, 'Страница не найдена.');
}

const server = createServer({ headersTimeout: 10_000, requestTimeout: 15_000 }, (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Content-Security-Policy', "default-src 'self'; img-src 'self' data:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'");
  route(req, res).catch((error) => {
    req.resume();
    const { status, message } = errorDetails(error);
    if (res.destroyed) return;
    if (res.headersSent) res.end(line({ type: 'error', error: message }));
    else sendJson(res, status, { error: message });
  });
});

server.listen(portFromEnv('HARNESS_PORT', 3210, 0), HOST, () => {
  store = openStore(profileDirectory());
  console.log(`Harness: http://${HOST}:${server.address().port}`);
});
