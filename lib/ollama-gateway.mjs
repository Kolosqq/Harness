import { createServer, request } from 'node:http';
import { timingSafeEqual } from 'node:crypto';
import { pipeline } from 'node:stream/promises';

const discovery = new Map([['/api/tags', 'GET'], ['/api/show', 'POST'], ['/v1/models', 'GET']]);
const inference = new Map([['/v1/chat/completions', 'POST'], ['/v1/embeddings', 'POST']]);
const host = '127.0.0.1';

function sharedStage(run) {
  let pending;
  return async (signal) => {
    if (pending?.controller.signal.aborted) await pending.promise.catch(() => {});
    signal.throwIfAborted();
    if (!pending) {
      const controller = new AbortController();
      const stage = { controller, waiters: 0 };
      stage.promise = Promise.resolve().then(() => run(controller.signal)).finally(() => {
        if (pending === stage) pending = undefined;
      });
      pending = stage;
    }
    const stage = pending;
    stage.waiters++;
    let onAbort;
    try {
      const aborted = new Promise((_resolve, reject) => {
        onAbort = () => reject(signal.reason);
        signal.addEventListener('abort', onAbort, { once: true });
      });
      await Promise.race([stage.promise, aborted]);
    } finally {
      signal.removeEventListener('abort', onAbort);
      if (--stage.waiters === 0 && stage === pending) {
        stage.controller.abort();
        await stage.promise.catch(() => {});
      }
    }
  };
}

export function createGpuGate() {
  let owner;
  let count = 0;
  return {
    active(kind) { return owner?.kind === kind; },
    acquire(kind, exclusive = false) {
      if (owner && (owner.kind !== kind || owner.exclusive || exclusive)) return undefined;
      owner = { kind, exclusive };
      count++;
      let active = true;
      return () => {
        if (!active) return;
        active = false;
        if (--count === 0) owner = undefined;
      };
    },
  };
}

export async function startInferenceGateway({ port, token, runtime, gate, kind, beforeText, ensureReady, idleMs, allowDiscovery = true }) {
  if (!/^[a-f0-9]{64}$/u.test(token)) throw new Error('Не задан ключ локального шлюза моделей.');
  const expected = Buffer.from(`Bearer ${token}`);
  const prepare = sharedStage(ensureReady);
  const switchModel = sharedStage(beforeText);
  let idle;
  let closing = false;

  function stopWhenIdle(ms) {
    if (closing) return;
    idle = setTimeout(() => {
      const release = gate.acquire(kind, true);
      if (!release) return stopWhenIdle(Math.max(500, Math.min(ms, 5000)));
      void runtime.stop().catch(() => {}).finally(release);
    }, ms);
    idle.unref();
  }

  const server = createServer({ headersTimeout: 10000, requestTimeout: 30000 }, async (incoming, outgoing) => {
    const fail = (status, message) => {
      if (outgoing.destroyed) return;
      if (outgoing.headersSent) { outgoing.destroy(); return; }
      outgoing.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      outgoing.end(JSON.stringify({ error: { message } }));
    };
    const auth = Buffer.from(incoming.headers.authorization ?? '');
    if (incoming.headers.host !== `${host}:${server.address().port}` || incoming.headers.origin
        || auth.length !== expected.length || !timingSafeEqual(auth, expected)) {
      fail(401, 'Требуется ключ локального шлюза моделей.');
      return;
    }
    const isText = inference.get(incoming.url) === incoming.method;
    if (!isText && (!allowDiscovery || discovery.get(incoming.url) !== incoming.method)) {
      fail(404, 'Маршрут недоступен.');
      return;
    }
    const release = isText ? gate.acquire(kind) : undefined;
    if (isText && !release) { fail(409, 'Видеокарта занята другой моделью.'); return; }
    if (isText) clearTimeout(idle);

    const controller = new AbortController();
    outgoing.once('close', () => controller.abort());
    try {
      if (isText) await switchModel(controller.signal);
      await prepare(controller.signal);
      controller.signal.throwIfAborted();
      const { ['content-type']: contentType, ['content-length']: contentLength } = incoming.headers;
      const upstream = await new Promise((resolve, reject) => {
        const forwarded = request({
          host, port: runtime.port, path: incoming.url, method: incoming.method,
          signal: controller.signal,
          headers: {
            ...(runtime.apiKey ? { Authorization: `Bearer ${runtime.apiKey}` } : {}),
            ...(contentType ? { 'Content-Type': contentType } : {}),
            ...(contentLength ? { 'Content-Length': contentLength } : {}),
          },
        }, resolve);
        forwarded.on('error', reject);
        incoming.on('aborted', () => forwarded.destroy());
        incoming.pipe(forwarded);
      });
      outgoing.writeHead(upstream.statusCode, {
        'Content-Type': upstream.headers['content-type'] ?? 'application/octet-stream', 'Cache-Control': 'no-store',
      });
      await pipeline(upstream, outgoing, { signal: controller.signal });
    } catch (error) {
      if (!controller.signal.aborted) fail(503, error.message);
    } finally {
      release?.();
      if (isText && idleMs && !gate.active(kind)) {
        stopWhenIdle(idleMs);
      }
    }
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, resolve);
  });
  return {
    port: server.address().port,
    scheduleIdle() {
      if (!idleMs) return;
      clearTimeout(idle);
      stopWhenIdle(idleMs);
    },
    close() {
      closing = true;
      clearTimeout(idle);
      const closed = new Promise((resolve) => server.close(resolve));
      server.closeAllConnections();
      return closed;
    },
  };
}
