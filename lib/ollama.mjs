export class OllamaError extends Error {}

const MAX_EVENT_LENGTH = 256 * 1024;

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
  async function request(path, options) {
    try {
      const response = await fetch(`http://127.0.0.1:${port}${path}`, { ...options, redirect: 'error' });
      if (!response.ok) {
        await response.body?.cancel();
        throw new OllamaError(`Ollama вернул ошибку HTTP ${response.status}.`);
      }
      return response;
    } catch (error) {
      throw failure(error, options.signal);
    }
  }

  return {
    async models(signal) {
      const deadline = AbortSignal.timeout(4000);
      const requestSignal = signal ? AbortSignal.any([signal, deadline]) : deadline;
      try {
        const response = await request('/api/tags', { signal: requestSignal });
        const result = await response.json();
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
        for await (const line of lines(response.body)) {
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
