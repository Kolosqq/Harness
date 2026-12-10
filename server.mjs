import { createHash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { GgufError, localModelName, openGguf, versionedImportName } from './lib/gguf.mjs';
import { isWorkspaceWrite, runWorkspaceAgent } from './lib/agent.mjs';
import { createOllama, OllamaError } from './lib/ollama.mjs';
import { openStore } from './lib/store.mjs';

const HOST = '127.0.0.1';
const MAX_BODY_BYTES = 256 * 1024;
const MAX_INPUT_LENGTH = 32_000;
const MAX_OUTPUT_LENGTH = 512 * 1024;
const MAX_ATTACHMENT_BYTES = 16 * 1024;
const GRANT_LIFETIME = 30_000;
const STATIC_FILES = new Map([
  ['/', ['index.html', 'text/html; charset=utf-8']],
  ['/app.js', ['app.js', 'text/javascript; charset=utf-8']],
  ['/styles.css', ['styles.css', 'text/css; charset=utf-8']],
  ['/workspace-ui.js', ['workspace-ui.js', 'text/javascript; charset=utf-8']],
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

function readAttachment(value) {
  if (value === undefined) return undefined;
  const { path, text } = value ?? {};
  if (typeof path !== 'string' || path.length > 1024 || /[:\\\u0000-\u001f]/u.test(path)
      || path.split('/').some((part) => !part || part === '.' || part === '..') || typeof text !== 'string') {
    throw new HttpError(400, 'Вложение должно содержать относительный путь и текст файла.');
  }
  if (Buffer.byteLength(text, 'utf8') > MAX_ATTACHMENT_BYTES) {
    throw new HttpError(413, 'Размер вложения превышает 16 КиБ.');
  }
  return { path, text };
}

function taskInput(value) {
  const model = value?.model;
  const content = typeof value?.content === 'string' ? value.content.trim() : '';
  const attachment = readAttachment(value?.attachment);
  if (typeof model !== 'string' || !model.trim() || model.length > 256) {
    throw new HttpError(400, 'Выберите модель.');
  }
  if (!content) throw new HttpError(400, 'Введите сообщение.');
  if (content.length > MAX_INPUT_LENGTH) throw new HttpError(413, 'Сообщение слишком длинное.');
  return { model, content, attachment };
}

function taskFingerprint({ model, content, attachment }) {
  return createHash('sha256').update(JSON.stringify([model, content, attachment ?? null])).digest('hex');
}

async function generate(req, res, id, state, signal) {
  const { ollama, store } = state;
  const value = await readJson(req);
  const task = taskInput(value);
  const { model, content, attachment } = task;
  if (!store.hasChat(id)) throw new HttpError(404, 'Чат не найден.');
  if (state.generating) throw new HttpError(409, 'Уже выполняется другой запрос.');
  if (res.destroyed) return;
  let workspace;
  if (value.workspaceGrant !== undefined) {
    const grant = state.grants.get(value.workspaceGrant);
    if (!grant || grant.id !== id || grant.expires <= Date.now() || grant.fingerprint !== taskFingerprint(task)) {
      throw new HttpError(403, 'Дайте разрешение на чтение рабочей папки для этой задачи.');
    }
    state.grants.delete(value.workspaceGrant);
    workspace = grant.workspace;
  }

  state.generating = true;
  let turn;
  try {
    const models = await ollama.models(signal);
    signal.throwIfAborted();
    if (!models.some(({ name }) => name === model)) throw new HttpError(400, 'Выбранная модель недоступна локально.');

    turn = store.beginTurn(id, content, attachment);
    res.writeHead(200, { 'Content-Type': 'application/x-ndjson; charset=utf-8' });
    res.flushHeaders();

    let length = 0;
    const output = workspace
      ? runWorkspaceAgent({ ollama, model, messages: turn.context, workspace, signal })
      : plainResponse(ollama, model, turn.context, signal);
    for await (const event of output) {
      const committedEdit = event.type === 'tool' && isWorkspaceWrite(event.name)
        && (event.status === 'complete' || event.status === 'complete_cleanup_pending');
      if (event.type === 'tool' && (committedEdit || !signal.aborted)) store.recordTool(turn.assistant, event);
      signal.throwIfAborted();
      if (event.type === 'delta') {
        length += event.content.length;
        if (length > MAX_OUTPUT_LENGTH) throw new OllamaError('Ответ модели превысил допустимый размер.');
        store.append(turn.assistant, event.content);
      }
      if (!res.write(line(event))) await once(res, 'drain', { signal });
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
    state.generating = false;
  }
}

async function* plainResponse(ollama, model, messages, signal) {
  for await (const content of ollama.generate(model, messages, signal)) yield { type: 'delta', content };
}

async function route(req, res, state, signal) {
  verifyOrigin(req);
  if (state.accessToken && req.headers['x-harness-token'] !== state.accessToken) {
    throw new HttpError(403, 'Откройте Harness в его настольном окне.');
  }
  const { ollama, store } = state;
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
      sendJson(res, 200, { models: await ollama.models(signal) });
    } catch (error) {
      if (signal.aborted) return;
      const { status, message } = errorDetails(error);
      sendJson(res, status, { models: [], error: message });
    }
    return;
  }
  if (path === '/api/models/library' && method === 'GET') {
    sendJson(res, 200, await ollama.library(signal));
    return;
  }
  if (path === '/api/models/unload' && method === 'POST') {
    const { model } = await readJson(req);
    if (typeof model !== 'string' || !model.trim() || model.length > 256) {
      throw new HttpError(400, 'Выберите модель.');
    }
    if (state.generating) throw new HttpError(409, 'Дождитесь завершения текущего запроса.');
    state.generating = true;
    try {
      if (!await ollama.unload(model, signal)) throw new HttpError(404, 'Локальная модель не найдена.');
      sendJson(res, 200, { requested: true });
    } finally {
      state.generating = false;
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
      await generate(req, res, id, state, signal);
      return;
    }
  }
  throw new HttpError(404, 'Страница не найдена.');
}

export async function startHarness({
  port = portFromEnv('HARNESS_PORT', 3210, 0),
  dataDirectory = profileDirectory(),
  ollamaPort = portFromEnv('HARNESS_OLLAMA_PORT', 11434, 1),
  accessToken,
} = {}) {
  const store = openStore(dataDirectory);
  const state = { store, ollama: createOllama(ollamaPort), accessToken, generating: false, grants: new Map() };
  const lifetime = new AbortController();
  const requests = new Set();
  const server = createServer({ headersTimeout: 10_000, requestTimeout: 15_000 }, (req, res) => {
    const controller = new AbortController();
    res.once('close', () => {
      if (!res.writableEnded) controller.abort();
    });
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Content-Security-Policy', "default-src 'self'; img-src 'self' data:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'");
    const request = route(req, res, state, controller.signal).catch((error) => {
      req.resume();
      if (res.destroyed) return;
      const { status, message } = errorDetails(error);
      if (res.headersSent) res.end(line({ type: 'error', error: message }));
      else sendJson(res, status, { error: message });
    }).finally(() => requests.delete(request));
    requests.add(request);
  });
  try {
    server.listen(port, HOST);
    await once(server, 'listening');
  } catch (error) {
    store.close();
    throw error;
  }
  const origin = `http://${HOST}:${server.address().port}`;
  let shutdown;
  let pendingImport;
  return {
    origin,
    grantWorkspace(chatId, workspace, task) {
      lifetime.signal.throwIfAborted();
      const fingerprint = taskFingerprint(taskInput(task));
      const now = Date.now();
      for (const [token, grant] of state.grants) {
        if (grant.expires <= now || grant.id === chatId) state.grants.delete(token);
      }
      const chat = chatId === null ? store.createChat() : undefined;
      const id = chat?.id ?? chatId;
      if (!store.hasChat(id)) throw new Error('Чат не найден.');
      const token = randomBytes(32).toString('base64url');
      state.grants.set(token, { id, expires: now + GRANT_LIFETIME, workspace, fingerprint });
      return { chat, token };
    },
    revokeWorkspaceGrant(token) {
      state.grants.delete(token);
    },
    async importModel({ filePath, fileIdentity, name, signal, onProgress = () => {} }) {
      const operation = signal ? AbortSignal.any([signal, lifetime.signal]) : lifetime.signal;
      let registering = false;
      try {
        operation.throwIfAborted();
        if (state.generating) throw new GgufError('Дождитесь завершения текущего запроса к модели.');
        const fullName = localModelName(name);
        const versionedName = versionedImportName(fullName);
        state.generating = true;
        pendingImport = (async () => {
          if (await state.ollama.hasModel(fullName, operation)) {
            throw new GgufError('Модель с таким именем уже существует. Выберите другое имя.');
          }
          const file = await openGguf(filePath, operation, onProgress, fileIdentity);
          try {
            await state.ollama.importGguf(versionedName, file, operation, (progress) => {
              if (progress.stage === 'create') registering = true;
              onProgress(progress);
            });
            return versionedName;
          } finally {
            await file.close();
          }
        })();
        try {
          return await pendingImport;
        } finally {
          pendingImport = undefined;
          state.generating = false;
        }
      } catch (error) {
        const knownError = error instanceof GgufError || error instanceof OllamaError;
        let message = knownError ? error.message : 'Не удалось импортировать модель.';
        if (operation.aborted) {
          message = registering ? 'Ollama мог завершить регистрацию. Проверьте список моделей.' : 'Импорт остановлен.';
        }
        throw Object.assign(new Error(message), { code: 'HARNESS_IMPORT' });
      }
    },
    close() {
      shutdown ??= (async () => {
        lifetime.abort();
        state.grants.clear();
        const closed = new Promise((done) => server.close(done));
        server.closeAllConnections();
        await closed;
        await Promise.allSettled([...requests, pendingImport]);
        store.close();
      })();
      return shutdown;
    },
  };
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  try {
    const harness = await startHarness();
    console.log(`Harness: ${harness.origin}`);
    for (const signal of ['SIGINT', 'SIGTERM']) {
      process.once(signal, () => { void harness.close(); });
    }
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
