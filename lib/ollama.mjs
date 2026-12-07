import { Agent, request as httpRequest } from 'node:http';
import { Readable } from 'node:stream';

export class OllamaError extends Error {}

const MAX_EVENT_LENGTH = 256 * 1024;
const MAX_MODEL_LIST_BYTES = 4 * 1024 * 1024;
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

export function createOllama(port) {
  async function request(path, { method = 'GET', headers, body, signal }) {
    try {
      const response = await new Promise((done, reject) => {
        const incoming = httpRequest({
          hostname: '127.0.0.1', port, path, method, headers, signal, agent: directAgent,
        }, done);
        incoming.once('error', reject);
        incoming.end(body);
      });
      if (response.statusCode < 200 || response.statusCode >= 300) {
        response.destroy();
        throw new OllamaError(`Ollama вернул ошибку HTTP ${response.statusCode}.`);
      }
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

  return {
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
      const response = await request('/api/chat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ model, messages, stream: true }),
        signal,
      });
      try {
        for await (const line of lines(Readable.toWeb(response))) {
          const event = JSON.parse(line);
          if (!event || typeof event !== 'object') throw new SyntaxError();
          if (typeof event.error === 'string' && event.error.trim()) {
            throw new OllamaError(event.error.trim().slice(0, 512));
          }
          const content = event.message?.content;
          if (typeof content === 'string' && content) yield content;
          if (event.done === true) return;
        }
        throw new OllamaError('Ollama завершил поток без подтверждения.');
      } catch (error) {
        if (error instanceof SyntaxError) throw new OllamaError('Ollama прислал некорректное событие.');
        throw failure(error, signal);
      }
    },
  };
}
