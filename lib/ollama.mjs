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

  return {
    async models(signal) {
      const deadline = AbortSignal.timeout(4000);
      const requestSignal = signal ? AbortSignal.any([signal, deadline]) : deadline;
      try {
        const response = await request('/api/tags', { signal: requestSignal });
        const chunks = [];
        let bytes = 0;
        for await (const chunk of response) {
          bytes += chunk.length;
          if (bytes > MAX_MODEL_LIST_BYTES) throw new OllamaError('Ollama прислал слишком большой список моделей.');
          chunks.push(chunk);
        }
        const result = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        if (!Array.isArray(result?.models)) throw new OllamaError('Ollama вернул некорректный список моделей.');
        const names = new Set();
        for (const model of result.models) {
          if (typeof model?.name !== 'string' || !model.name || model.name.length > 256) continue;
          if (model.remote_host || model.remote_model || /[:-]cloud(?::latest)?$/iu.test(model.name)) continue;
          names.add(model.name);
        }
        return Array.from(names, (name) => ({ name }));
      } catch (error) {
        throw failure(error, signal);
      }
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
