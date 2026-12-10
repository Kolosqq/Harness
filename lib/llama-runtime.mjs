import { execFile, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdir, readFile } from 'node:fs/promises';
import { request } from 'node:http';
import { createConnection } from 'node:net';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import {
  createLlamaAssets, llamaFile, LLAMA_ASSETS, LLAMA_RELEASE, LlamaRuntimeError, writeLlamaSetting,
} from './llama-assets.mjs';

export { LLAMA_ASSETS, LLAMA_RELEASE, LlamaRuntimeError };

export const LLAMA_CONTEXT = Object.freeze({ standard: 65536, extended: 131072 });
export const LLAMA_MODEL = Object.freeze({
  name: 'qwen3.8-27b-q6_k',
  label: 'Qwen3.8-27B UD-Q6_K',
  filename: LLAMA_ASSETS.model.filename,
  sizeBytes: LLAMA_ASSETS.model.sizeBytes,
  capabilities: Object.freeze(['text', 'tools', 'thinking']),
  contextTokens: LLAMA_CONTEXT.standard,
});

const mib = 1024 ** 2;
// 16 full attention layers, 4 KV heads of 256 values, K plus V, q8_0 uses 34 bytes per 32 values.
const extendedKvBytes = LLAMA_CONTEXT.extended * 16 * 4 * 256 * 2 * (34 / 32);
export const LLAMA_EXTENDED_MIN_FREE_BYTES = LLAMA_MODEL.sizeBytes + extendedKvBytes + 1792 * mib;
const host = '127.0.0.1';
const execute = promisify(execFile);
const defaultRoot = () => join(process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local'), 'Harness', 'OpenCode', 'llama');

export function parseLlamaGpu(output) {
  let selected = null;
  for (const row of output.split(/\r?\n/u)) {
    const [uuid, name, total, free, extra] = row.split(',').map((field) => field.trim());
    if (extra !== undefined || !/^GPU-[a-f0-9-]{36}$/iu.test(uuid) || !name
      || !/^\d+$/u.test(total) || !/^\d+$/u.test(free)) continue;
    const totalBytes = Number(total) * mib;
    const freeBytes = Number(free) * mib;
    if (!Number.isSafeInteger(totalBytes) || !Number.isSafeInteger(freeBytes) || freeBytes > totalBytes
      || !totalBytes) continue;
    if (!selected || freeBytes > selected.freeBytes) {
      selected = { uuid, name, totalBytes, freeBytes, usedBytes: totalBytes - freeBytes };
    }
  }
  return selected;
}

async function queryGpu(signal) {
  if (process.platform !== 'win32') return null;
  const path = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'nvidia-smi.exe');
  try {
    const { stdout } = await execute(path, [
      '--query-gpu=uuid,name,memory.total,memory.free', '--format=csv,noheader,nounits',
    ], { signal, timeout: 2000, windowsHide: true, maxBuffer: 8192 });
    return parseLlamaGpu(stdout);
  } catch {
    signal?.throwIfAborted();
    return null;
  }
}

function occupied(port, signal) {
  signal?.throwIfAborted();
  return new Promise((resolve, reject) => {
    const socket = createConnection({ host, port, signal });
    socket.setTimeout(700, () => socket.destroy(new LlamaRuntimeError('Локальный порт llama.cpp не отвечает.')));
    socket.once('connect', () => {
      socket.destroy();
      resolve(true);
    });
    socket.once('error', (error) => {
      if (error.code === 'ECONNREFUSED') resolve(false);
      else reject(error);
    });
  });
}

function liveContext(port, apiKey, signal) {
  const timeout = AbortSignal.timeout(1200);
  const operation = AbortSignal.any([signal, timeout]);
  return new Promise((resolve) => {
    const connection = request({
      host, port, path: '/props', agent: false, signal: operation,
      headers: { Authorization: `Bearer ${apiKey}` },
    }, async (response) => {
      if (response.statusCode !== 200) {
        response.destroy();
        resolve(null);
        return;
      }
      try {
        const chunks = [];
        let size = 0;
        for await (const chunk of response) {
          size += chunk.length;
          if (size > 1024 ** 2) throw new Error('Unexpected llama.cpp response size');
          chunks.push(chunk);
        }
        const props = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        resolve(props.default_generation_settings?.n_ctx ?? null);
      } catch {
        resolve(null);
      }
    });
    connection.once('error', () => resolve(null));
    connection.end();
  });
}

function spawnServer(executable, args, env) {
  return spawn(executable, args, {
    cwd: dirname(executable), env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
  });
}

export function createLlamaRuntime({ root = defaultRoot(), port = 11438 } = {}, {
  assets = LLAMA_ASSETS, fetchAsset, extract, launch = spawnServer, readGpu = queryGpu,
  startupTimeout = 180000,
} = {}) {
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new RangeError('Недопустимый порт llama.cpp.');
  const directory = resolve(root);
  const config = join(directory, 'context.json');
  const installation = createLlamaAssets({ root: directory, assets, fetchAsset, extract });
  const apiKey = randomBytes(32).toString('hex');
  let operation;
  let stopping;
  let owned;
  let warning = null;

  async function requestedContext() {
    const entry = await llamaFile(config);
    if (!entry || !entry.isFile() || entry.size > 1024n) return LLAMA_CONTEXT.standard;
    const value = await readFile(config, 'utf8');
    try {
      return JSON.parse(value)?.contextTokens === LLAMA_CONTEXT.extended ? LLAMA_CONTEXT.extended : LLAMA_CONTEXT.standard;
    } catch {
      return LLAMA_CONTEXT.standard;
    }
  }

  async function status(signal) {
    const [engineReady, modelReady, preferred, available, gpu] = await Promise.all([
      installation.engineReady(), installation.modelReady(), requestedContext(),
      owned ? false : occupied(port, signal), readGpu(signal),
    ]);
    signal?.throwIfAborted();
    const activeContext = owned?.activeContext ?? null;
    return {
      state: activeContext ? 'managed' : available ? 'external' : engineReady && modelReady ? 'stopped' : 'unavailable',
      port, version: LLAMA_RELEASE, model: LLAMA_MODEL, engineReady, modelReady,
      requestedContext: preferred, activeContext, busy: operation?.kind ?? null,
      gpu: gpu && { name: gpu.name, totalBytes: gpu.totalBytes, freeBytes: gpu.freeBytes, usedBytes: gpu.usedBytes },
      warning,
    };
  }

  function exclusive(kind, signal, perform) {
    signal?.throwIfAborted();
    if (operation || stopping) throw new LlamaRuntimeError('Дождитесь завершения операции с llama.cpp.');
    const controller = new AbortController();
    const activeSignal = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
    const pending = Promise.resolve().then(() => {
      activeSignal.throwIfAborted();
      return perform(activeSignal);
    }).finally(() => { operation = undefined; });
    operation = { kind, controller, pending };
    return pending;
  }

  async function terminate(handle = owned) {
    if (!handle || handle.finished) return;
    handle.child.kill('SIGKILL');
    await Promise.race([
      handle.exited,
      delay(7500, undefined, { ref: false }).then(() => {
        throw new LlamaRuntimeError('Не удалось завершить свой процесс llama.cpp.');
      }),
    ]);
  }

  function spawnOwned(context, gpu) {
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => {
      const normalized = key.toUpperCase();
      return !normalized.startsWith('LLAMA_') && !normalized.startsWith('GGML_') && normalized !== 'CUDA_VISIBLE_DEVICES';
    }));
    env.CUDA_VISIBLE_DEVICES = gpu.uuid;
    env.LLAMA_API_KEY = apiKey;
    const child = launch(installation.executable, [
      '--host', host, '--port', String(port),
      '--model', installation.modelPath, '--alias', LLAMA_MODEL.name,
      '--ctx-size', String(context), '--cache-type-k', 'q8_0', '--cache-type-v', 'q8_0',
      '--flash-attn', 'on', '--jinja', '--n-gpu-layers', 'all', '--device', 'CUDA0', '--fit', 'off',
      '--parallel', '1', '--batch-size', '512', '--ubatch-size', '256',
      '--no-ui', '--offline', '--no-context-shift',
    ], env);
    const handle = { child, finished: false, partialOffload: false, memoryError: false, activeContext: null };
    for (const stream of [child.stdout, child.stderr]) {
      let recent = '';
      stream?.setEncoding('utf8').on('data', (chunk) => {
        recent = (recent + chunk).slice(-16384);
        const layers = /offloaded (\d+)\/(\d+) layers to GPU/u.exec(recent);
        if (layers && Number(layers[1]) < Number(layers[2])) handle.partialOffload = true;
        if (/out of memory|failed to allocate|unable to allocate/iu.test(recent)) handle.memoryError = true;
      });
    }
    handle.exited = new Promise((resolveExit) => {
      const exited = () => {
        handle.finished = true;
        if (owned === handle) owned = undefined;
        resolveExit();
      };
      child.once('exit', exited);
      child.once('error', exited);
    });
    owned = handle;
    return handle;
  }

  async function startServer(context, gpu, signal, onProgress) {
    if (await occupied(port, signal)) throw new LlamaRuntimeError('Порт llama.cpp занят другой программой.');
    onProgress({ stage: 'start', contextTokens: context });
    signal.throwIfAborted();
    const handle = spawnOwned(context, gpu);
    const deadline = Date.now() + startupTimeout;
    try {
      while (!handle.finished && Date.now() < deadline) {
        signal.throwIfAborted();
        if (handle.partialOffload) throw new LlamaRuntimeError('llama.cpp загрузил только часть слоёв на GPU.');
        if (await liveContext(port, apiKey, signal) === context && !handle.finished) {
          signal.throwIfAborted();
          handle.activeContext = context;
          return;
        }
        await Promise.race([delay(200, undefined, { signal }), handle.exited]);
      }
      if (handle.memoryError) throw new LlamaRuntimeError('Недостаточно видеопамяти для запуска llama.cpp.');
      throw new LlamaRuntimeError('llama.cpp не подтвердил размер контекста.');
    } catch (error) {
      await terminate(handle);
      signal.throwIfAborted();
      throw error;
    }
  }

  return {
    port,
    apiKey,
    model: LLAMA_MODEL,
    status,
    async prepare({ signal, onProgress = () => {} } = {}) {
      await exclusive('prepare', signal, async (activeSignal) => {
        if (assets === LLAMA_ASSETS && (process.platform !== 'win32' || process.arch !== 'x64')) {
          throw new LlamaRuntimeError('Эта сборка llama.cpp предназначена для Windows x64 с NVIDIA CUDA.');
        }
        if (owned && (!await installation.engineReady() || !await installation.modelReady())) {
          throw new LlamaRuntimeError('Завершите работу llama.cpp перед восстановлением файлов.');
        }
        try {
          await installation.prepare(activeSignal, onProgress);
        } catch (error) {
          activeSignal.throwIfAborted();
          if (error instanceof LlamaRuntimeError) throw error;
          throw new LlamaRuntimeError('Не удалось подготовить llama.cpp и модель.', { cause: error });
        }
      });
      return status(signal);
    },
    async start({ signal, onProgress = () => {} } = {}) {
      await exclusive('start', signal, async (activeSignal) => {
        if (owned?.activeContext) return;
        warning = null;
        if (!await installation.engineReady() || !await installation.modelReady()) {
          throw new LlamaRuntimeError('Установите модель и llama.cpp в настройках Harness.');
        }
        const gpu = await readGpu(activeSignal);
        if (!gpu) throw new LlamaRuntimeError('Не удалось определить доступную видеопамять NVIDIA CUDA.');
        const context = await requestedContext();
        if (context === LLAMA_CONTEXT.extended && gpu.freeBytes >= LLAMA_EXTENDED_MIN_FREE_BYTES) {
          try {
            await startServer(context, gpu, activeSignal, onProgress);
            return;
          } catch {
            activeSignal.throwIfAborted();
            if (owned) throw new LlamaRuntimeError('Не удалось безопасно завершить запуск llama.cpp в режиме 128K.');
            warning = 'llama.cpp не смог запустить контекст 128K. Используется 64K.';
          }
        } else if (context === LLAMA_CONTEXT.extended) {
          warning = 'Для контекста 128K недостаточно свободной видеопамяти. Используется 64K.';
        }
        await startServer(LLAMA_CONTEXT.standard, gpu, activeSignal, onProgress);
      });
      return status(signal);
    },
    async setContext(contextTokens, signal) {
      if (contextTokens !== LLAMA_CONTEXT.standard && contextTokens !== LLAMA_CONTEXT.extended) {
        throw new LlamaRuntimeError('Выберите контекст 64K или 128K.');
      }
      await exclusive('context', signal, async (activeSignal) => {
        if (contextTokens === await requestedContext() && !warning) return;
        await terminate();
        activeSignal.throwIfAborted();
        await mkdir(directory, { recursive: true });
        if (!(await llamaFile(directory))?.isDirectory()) throw new LlamaRuntimeError('Папка llama.cpp недоступна.');
        await writeLlamaSetting(config, JSON.stringify({ contextTokens }), activeSignal);
        warning = null;
      });
      return status(signal);
    },
    async deleteModel({ signal } = {}) {
      return exclusive('delete', signal, async (activeSignal) => {
        await terminate();
        const removed = await installation.deleteModel(activeSignal);
        warning = null;
        return removed;
      });
    },
    async stop() {
      if (!stopping) {
        const pending = operation;
        pending?.controller.abort();
        stopping = (async () => {
          await pending?.pending.catch(() => {});
          await terminate();
          warning = null;
        })().finally(() => { stopping = undefined; });
      }
      await stopping;
    },
  };
}
