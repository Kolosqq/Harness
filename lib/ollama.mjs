import { Agent, request as httpRequest } from 'node:http';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

export class OllamaError extends Error {}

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
  async function request(path, { method = 'GET', headers, body, signal, allowMissing = false, idleTimeout }) {
    try {
      let sent;
      const response = await new Promise((done, reject) => {
        const incoming = httpRequest({
          hostname: '127.0.0.1', port, path, method, headers, signal, agent: directAgent,
        }, done);
        incoming.once('error', reject);
        if (idleTimeout) incoming.setTimeout(idleTimeout, () => incoming.destroy(
          new OllamaError('Ollama перестал отвечать во время импорта.')));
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

  async function json(path, { signal, ...options }) {
    const deadline = AbortSignal.timeout(4000);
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
      await json('/api/generate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ model, keep_alive: 0, stream: false }),
        signal,
      });
      return true;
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
