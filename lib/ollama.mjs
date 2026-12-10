import { Agent, request as httpRequest } from 'node:http';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

export class OllamaError extends Error {}

// Sizes are the sum of the config and layer sizes advertised by the Ollama registry.
export const OLLAMA_MODEL_CATALOG = Object.freeze([
  {
    name: 'qwen2.5:0.5b', label: 'Qwen 2.5 0.5B', sizeBytes: 397821319,
    description: 'Компактная текстовая модель для проверки установки и простых ответов.',
    capabilities: ['text'], contextTokens: 32768,
  },
  {
    name: 'qwen3.5:0.8b', label: 'Qwen 3.5 0.8B', sizeBytes: 1322069277,
    description: 'Младшая модель Qwen 3.5 с поддержкой текста и изображений.',
    capabilities: ['text', 'vision', 'tools', 'thinking'], contextTokens: 262144,
  },
  {
    name: 'qwen3.5:2b', label: 'Qwen 3.5 2B', sizeBytes: 2683396812,
    description: 'Компактная модель для чата, изображений и вызова инструментов.',
    capabilities: ['text', 'vision', 'tools', 'thinking'], contextTokens: 262144,
  },
  {
    name: 'qwen3.5:4b', label: 'Qwen 3.5 4B', sizeBytes: 3324173934,
    description: 'Универсальная модель среднего размера для диалога и работы с текстом.',
    capabilities: ['text', 'vision', 'tools', 'thinking'], contextTokens: 262144,
  },
  {
    name: 'qwen3.5:9b', label: 'Qwen 3.5 9B', sizeBytes: 6550825550,
    description: 'Универсальная модель для задач с рассуждениями и инструментами.',
    capabilities: ['text', 'vision', 'tools', 'thinking'], contextTokens: 262144,
  },
  {
    name: 'qwen3.6:27b-coding', label: 'Qwen 3.6 27B Coding', sizeBytes: 17769076935,
    description: 'Версия Qwen 3.6 для программирования и работы с инструментами.',
    capabilities: ['text', 'vision', 'tools', 'thinking'], contextTokens: 262144,
  },
  {
    name: 'qwen3-coder:30b', label: 'Qwen3-Coder 30B', sizeBytes: 18556700761,
    description: 'Текстовая модель для программирования и многошаговой работы с кодом.',
    capabilities: ['text', 'tools'], contextTokens: 262144,
  },
  {
    name: 'qwen3.6:35b', label: 'Qwen 3.6 35B', sizeBytes: 22621314381,
    description: 'Модель Qwen 3.6 для программирования, диалога и изображений.',
    capabilities: ['text', 'vision', 'tools', 'thinking'], contextTokens: 262144,
  },
].map(({ capabilities, ...model }) => Object.freeze({ ...model, capabilities: Object.freeze(capabilities) })));

const MAX_EVENT_LENGTH = 256 * 1024;
const MAX_MODEL_LIST_BYTES = 4 * 1024 * 1024;
const MAX_AGENT_CALLS = 8;
const MAX_ARGUMENT_BYTES = 8 * 1024;
const MAX_THINKING_LENGTH = 32 * 1024;
const directAgent = new Agent({ keepAlive: false });

async function* lines(stream) {
  let pending = '';
  for await (const chunk of stream.pipeThrough(new TextDecoderStream('utf-8', { fatal: true }))) {
    pending += chunk;
    let newline = pending.indexOf('\n');
    while (newline !== -1) {
      if (newline > MAX_EVENT_LENGTH) throw new OllamaError('Ollama прислал слишком большое событие.');
      const line = pending.slice(0, newline).trim();
      pending = pending.slice(newline + 1);
      if (line) yield line;
      newline = pending.indexOf('\n');
    }
    if (pending.length > MAX_EVENT_LENGTH) throw new OllamaError('Ollama прислал слишком большое событие.');
  }
  if (pending.trim()) yield pending.trim();
}

function failure(error, signal) {
  signal?.throwIfAborted();
  return error instanceof OllamaError ? error : new OllamaError('Нет соединения с локальным Ollama.');
}

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function invalidAgentEvent() {
  return new OllamaError('Ollama прислал некорректное событие вызова инструмента.');
}

function toolCall(value) {
  const invocation = value?.function;
  if (!isObject(value) || !isObject(invocation) || !isObject(invocation.arguments)
    || typeof invocation.name !== 'string' || !/^[a-z_][a-z0-9_.-]{0,63}$/iu.test(invocation.name)) {
    throw invalidAgentEvent();
  }
  const { index, name, arguments: args } = invocation;
  const { id, type } = value;
  if ((index !== undefined && (!Number.isSafeInteger(index) || index < 0))
    || (id !== undefined && (typeof id !== 'string' || !/^[a-z0-9_-]{1,128}$/iu.test(id)))
    || (type !== undefined && type !== 'function')) throw invalidAgentEvent();
  let size;
  try {
    size = Buffer.byteLength(JSON.stringify(args));
  } catch {
    throw invalidAgentEvent();
  }
  if (size > MAX_ARGUMENT_BYTES) throw new OllamaError('Вызов инструмента превысил допустимый размер.');
  return {
    ...(id !== undefined && { id }),
    ...(type !== undefined && { type }),
    function: { ...(index !== undefined && { index }), name, arguments: args },
  };
}

export function createOllama(port) {
  async function request(path, {
    method = 'GET', headers, body, signal, allowMissing = false, idleTimeout,
    idleMessage = 'Ollama перестал отвечать во время импорта.',
  }) {
    try {
      let sent;
      const response = await new Promise((done, reject) => {
        const incoming = httpRequest({
          hostname: '127.0.0.1', port, path, method, headers, signal, agent: directAgent,
        }, done);
        incoming.once('error', reject);
        if (idleTimeout) incoming.setTimeout(idleTimeout, () => incoming.destroy(
          new OllamaError(idleMessage)));
        if (body instanceof Readable) {
          sent = pipeline(body, incoming, { signal });
          sent.catch(reject);
        } else {
          incoming.end(body);
        }
      });
      if (allowMissing && response.statusCode === 404) {
        response.resume();
        return null;
      }
      if (response.statusCode < 200 || response.statusCode >= 300) {
        response.destroy();
        throw new OllamaError(`Ollama вернул ошибку HTTP ${response.statusCode}.`);
      }
      await sent;
      return response;
    } catch (error) {
      throw failure(error, signal);
    }
  }

  async function json(path, { signal, timeout = 4000, ...options }) {
    const deadline = AbortSignal.timeout(timeout);
    try {
      const response = await request(path, {
        ...options,
        signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
      });
      const chunks = [];
      let bytes = 0;
      for await (const chunk of response) {
        bytes += chunk.length;
        if (bytes > MAX_MODEL_LIST_BYTES) throw new OllamaError('Ollama прислал слишком большой ответ.');
        chunks.push(chunk);
      }
      return JSON.parse(Buffer.concat(chunks).toString('utf8'));
    } catch (error) {
      if (error instanceof SyntaxError) throw new OllamaError('Ollama прислал некорректный ответ.');
      throw failure(error, signal);
    }
  }

  async function modelList(path, signal) {
    const result = await json(path, { signal });
    if (!Array.isArray(result?.models)) throw new OllamaError('Ollama вернул некорректный список моделей.');
    return result.models;
  }

  async function installed(signal) {
    const models = new Map();
    for (const model of await modelList('/api/tags', signal)) {
      if (typeof model?.name !== 'string' || !model.name || model.name.length > 256) continue;
      if (model.remote_host || model.remote_model || /[:-]cloud(?::latest)?$/iu.test(model.name)) continue;
      models.set(model.name, {
        name: model.name,
        sizeBytes: finiteBytes(model.size),
        quantization: typeof model.details?.quantization_level === 'string'
          ? model.details.quantization_level : null,
      });
    }
    return [...models.values()];
  }

  function finiteBytes(value) {
    return Number.isSafeInteger(value) && value >= 0 ? value : null;
  }

  async function hasModel(name, signal) {
    const models = await modelList('/api/tags', signal);
    return models.some((item) => typeof item?.name === 'string'
      && (item.name.includes(':') ? item.name : item.name + ':latest').toLowerCase() === name);
  }

  async function unloadRunning(model, signal) {
    await json('/api/generate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model, keep_alive: 0, stream: false }),
      signal,
    });
  }

  async function* chatEvents(model, messages, signal, tools) {
    const response = await request('/api/chat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model, messages, stream: true, tools,
        ...(tools !== undefined && { options: { temperature: 0, seed: 42 } }) }),
      signal,
    });
    try {
      for await (const line of lines(Readable.toWeb(response))) {
        const event = JSON.parse(line);
        if (!isObject(event)) throw new SyntaxError();
        if (typeof event.error === 'string' && event.error.trim()) {
          const message = tools === undefined ? event.error.trim().slice(0, 512) : 'Ollama не смог продолжить работу с инструментами.';
          throw new OllamaError(message);
        }
        yield event;
        if (event.done === true) return;
      }
      throw new OllamaError('Ollama завершил поток без подтверждения.');
    } catch (error) {
      if (error instanceof SyntaxError) throw new OllamaError('Ollama прислал некорректное событие.');
      throw failure(error, signal);
    }
  }

  return {
    hasModel,
    async version(signal) {
      const result = await json('/api/version', { signal, timeout: 1000 });
      if (typeof result?.version !== 'string' || !/^\d+\.\d+\.\d+(?:[-+][a-z0-9.-]+)?$/iu.test(result.version)) {
        throw new OllamaError('Локальный сервис вернул некорректную версию Ollama.');
      }
      return result.version;
    },

    async pull(name, { signal, onProgress = () => {} } = {}) {
      const model = OLLAMA_MODEL_CATALOG.find((entry) => entry.name === name);
      if (!model) throw new OllamaError('Эта модель отсутствует в каталоге Ollama.');
      const response = await request('/api/pull', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: name, stream: true }),
        signal, idleTimeout: 120000, idleMessage: 'Ollama перестал отвечать во время загрузки модели.',
      });
      const layers = new Map();
      try {
        for await (const line of lines(Readable.toWeb(response))) {
          signal?.throwIfAborted();
          const event = JSON.parse(line);
          if (event?.error) throw new OllamaError('Ollama не смог скачать модель.');
          if (typeof event?.status !== 'string' || !event.status) throw new SyntaxError();
          const status = event.status.slice(0, 128);
          const completed = finiteBytes(event.completed);
          if (typeof event.digest === 'string' && /^sha256:[a-f0-9]{64}$/u.test(event.digest)
            && completed !== null) {
            layers.set(event.digest, Math.max(completed, layers.get(event.digest) ?? 0));
          }
          const downloaded = status === 'success' ? model.sizeBytes
            : Math.min(model.sizeBytes, [...layers.values()].reduce((sum, bytes) => sum + bytes, 0));
          onProgress({ stage: 'pull', status, completed: downloaded, total: model.sizeBytes });
          if (status === 'success') return;
        }
        throw new OllamaError('Ollama не подтвердил установку модели. Проверьте список моделей.');
      } catch (error) {
        if (error instanceof SyntaxError) throw new OllamaError('Ollama прислал некорректный ответ при загрузке модели.');
        throw failure(error, signal);
      }
    },

    async deleteModel(name, signal) {
      if (!(await installed(signal)).some((model) => model.name === name)) return false;
      const body = JSON.stringify({ model: name });
      const response = await request('/api/delete', {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) },
        body,
        allowMissing: true, signal, idleTimeout: 10000,
        idleMessage: 'Ollama перестал отвечать во время удаления модели.',
      });
      response?.resume();
      return Boolean(response);
    },

    async importGguf(name, file, signal, onProgress) {
      const blobPath = '/api/blobs/' + file.digest;
      const existing = await request(blobPath, {
        method: 'HEAD', allowMissing: true, signal, idleTimeout: 15000,
      });
      existing?.resume();
      if (!existing) {
        const uploaded = await request(blobPath, {
          method: 'POST',
          headers: { 'Content-Type': 'application/octet-stream', 'Content-Length': file.size },
          body: file.upload(), signal, idleTimeout: 60000,
        });
        uploaded.resume();
      }
      if (await hasModel(name, signal)) {
        throw new OllamaError('Модель с таким именем уже существует. Выберите другое имя.');
      }
      signal.throwIfAborted();
      onProgress({ stage: 'create' });
      const response = await request('/api/create', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: name, files: { 'model.gguf': file.digest }, stream: true }),
        signal, idleTimeout: 60000,
      });
      try {
        for await (const line of lines(Readable.toWeb(response))) {
          const event = JSON.parse(line);
          if (event?.error) throw new OllamaError('Ollama не смог зарегистрировать этот GGUF.');
          if (event?.status === 'success') return;
        }
        throw new OllamaError('Ollama не подтвердил регистрацию модели. Проверьте список моделей.');
      } catch (error) {
        if (error instanceof SyntaxError) throw new OllamaError('Ollama прислал некорректный ответ при импорте.');
        throw failure(error, signal);
      }
    },

    async models(signal) {
      return (await installed(signal)).map(({ name }) => ({ name }));
    },

    async library(signal) {
      const models = await installed(signal);
      let running;
      try {
        const rows = await modelList('/api/ps', signal);
        running = new Map(rows.filter((row) => typeof row?.name === 'string').map((row) => [row.name, row]));
      } catch {
        signal?.throwIfAborted();
      }
      return {
        models: models.map((model) => ({
          ...model,
          loaded: running ? running.has(model.name) : null,
          vramBytes: finiteBytes(running?.get(model.name)?.size_vram),
        })),
      };
    },

    async unload(model, signal) {
      const installedModels = await installed(signal);
      if (!installedModels.some(({ name }) => name === model)) return false;
      const running = await modelList('/api/ps', signal);
      if (!running.some((row) => row?.name === model)) return true;
      await unloadRunning(model, signal);
      return true;
    },

    async unloadAll(signal, assertOwner) {
      const running = await modelList('/api/ps', signal);
      const names = new Set(running.map((model) => model?.name).filter((name) => typeof name === 'string' && name.length));
      for (const name of names) {
        assertOwner();
        await unloadRunning(name, signal);
      }
      return names;
    },

    async runningModelNames(signal) {
      return (await modelList('/api/ps', signal)).map((model) => model?.name);
    },

    async *generate(model, messages, signal) {
      for await (const { message } of chatEvents(model, messages, signal)) {
        if (typeof message?.content === 'string' && message.content) yield message.content;
      }
    },

    async *agentStep(model, messages, tools = [], signal) {
      const calls = [];
      let thinking = '';
      for await (const { message, done } of chatEvents(model, messages, signal, tools)) {
        if (done !== undefined && typeof done !== 'boolean') throw invalidAgentEvent();
        if (message === undefined && done === true) continue;
        if (!isObject(message) || (message.role !== undefined && message.role !== 'assistant')
          || (message.content !== undefined && typeof message.content !== 'string')
          || (message.thinking !== undefined && typeof message.thinking !== 'string')) throw invalidAgentEvent();

        if (message.tool_calls !== undefined) {
          if (!Array.isArray(message.tool_calls)) throw invalidAgentEvent();
          if (calls.length + message.tool_calls.length > MAX_AGENT_CALLS) {
            throw new OllamaError('Ollama запросил слишком много вызовов инструментов.');
          }
          for (const call of message.tool_calls) calls.push(toolCall(call));
        }
        if (message.thinking) thinking += message.thinking.slice(0, MAX_THINKING_LENGTH - thinking.length);
        if (message.content) yield { type: 'delta', content: message.content };
      }
      if (calls.length) yield { type: 'calls', calls, ...(thinking && { thinking }) };
    },
  };
}
