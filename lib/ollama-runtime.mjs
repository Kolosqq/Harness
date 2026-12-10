import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { lstat, mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { createConnection } from 'node:net';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { createOllama, OllamaError } from './ollama.mjs';

export { OLLAMA_MODEL_CATALOG } from './ollama.mjs';

export class OllamaRuntimeError extends OllamaError {}

// https://github.com/ollama/ollama/releases/download/v0.40.21/sha256sum.txt
export const OLLAMA_WINDOWS_RELEASE = Object.freeze({
  version: '0.40.21',
  filename: 'ollama-windows-amd64.zip',
  url: 'https://github.com/ollama/ollama/releases/download/v0.40.21/ollama-windows-amd64.zip',
  sizeBytes: 1742541101,
  sha256: 'fa72024c5efea1161a595d09838e045f2a100feb8ab0c01f4d5b3c9d92c64130',
});

const execWindows = promisify(execFile);
const loopback = '127.0.0.1';
const systemTool = (name) => join(process.env.SystemRoot || 'C:\\Windows', 'System32', name);
const defaultDirectory = () => join(process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local'), 'Harness', 'ollama');

async function info(path) {
  return lstat(path).catch((error) => {
    if (error.code !== 'ENOENT') throw error;
  });
}

async function downloadArchive(path, release, fetchAsset, signal, onProgress) {
  const existing = await info(path);
  if (existing && !existing.isFile()) throw new OllamaRuntimeError('Путь архива Ollama занят.');
  let completed = existing?.size ?? 0;
  const total = release.sizeBytes;
  if (completed === total) return;
  if (completed > total) {
    await rm(path);
    completed = 0;
  }

  const idle = new AbortController();
  const transfer = AbortSignal.any([signal, idle.signal]);
  const timer = setTimeout(() => idle.abort(), 120000);
  timer.unref();
  try {
    const response = await fetchAsset(release.url, {
      signal: transfer,
      headers: completed ? { Range: `bytes=${completed}-` } : {},
    });
    if (response.status === 200) {
      completed = 0;
    } else if (!completed || response.status !== 206
      || response.headers.get('content-range') !== `bytes ${completed}-${total - 1}/${total}`) {
      await response.body?.cancel();
      throw new OllamaRuntimeError('Сервер загрузки Ollama вернул неожиданный ответ.');
    }
    onProgress({ stage: 'download', completed, total });
    let updateAt = 0;
    await pipeline(Readable.fromWeb(response.body), async function* (source) {
      for await (const chunk of source) {
        timer.refresh();
        completed += chunk.length;
        if (completed > total) throw new OllamaRuntimeError('Размер архива Ollama отличается от опубликованного.');
        const now = Date.now();
        if (now >= updateAt || completed === total) {
          onProgress({ stage: 'download', completed, total });
          updateAt = now + 150;
        }
        yield chunk;
      }
    }, createWriteStream(path, { flags: completed ? 'a' : 'w' }), { signal: transfer });
    if (completed !== total) throw new OllamaRuntimeError('Загрузка архива Ollama прервалась. Её можно продолжить.');
  } finally {
    clearTimeout(timer);
  }
}

async function extractWindows(archive, staging, signal) {
  await execWindows(systemTool('tar.exe'), ['-xf', archive, '-C', staging], { windowsHide: true, signal });
}

async function stopProcess(child) {
  if (process.platform === 'win32' && child.pid) {
    try {
      await execWindows(systemTool('taskkill.exe'), ['/PID', String(child.pid), '/T', '/F'], {
        windowsHide: true, timeout: 4000,
      });
      return;
    } catch {
      // Fall back to the process handle if taskkill could not start or find the process.
    }
  }
  child.kill('SIGKILL');
}

async function loopbackOccupied(port, signal) {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const socket = createConnection({ host: loopback, port, signal });
    socket.setTimeout(1000, () => socket.destroy(new OllamaRuntimeError('Локальный порт Ollama не отвечает.')));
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

function launchOllama(executable, environment) {
  return spawn(executable, ['serve'], {
    cwd: environment.OLLAMA_MODELS,
    env: environment,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
}

export function createOllamaRuntime({
  directory = defaultDirectory(), port = 11434, modelsDirectory = join(directory, 'models'), keepAlive = '5m',
} = {}, {
  release = OLLAMA_WINDOWS_RELEASE, fetchAsset = globalThis.fetch, extract = extractWindows, launch = launchOllama,
} = {}) {
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new RangeError('Недопустимый порт Ollama.');
  const client = createOllama(port);
  const root = resolve(directory, `v${release.version}`);
  const install = join(root, 'engine');
  const executable = join(install, 'ollama.exe');
  const marker = 'archive.sha256';
  let owned;
  let starting;
  let stopping;

  async function isInstalled(path = install) {
    if (!(await info(path))?.isDirectory() || !(await info(join(path, 'ollama.exe')))?.isFile()
      || !(await info(join(path, marker)))?.isFile()) return false;
    return (await readFile(join(path, marker), 'utf8')).trim() === release.sha256;
  }

  async function prepare(signal, onProgress) {
    if (await isInstalled()) return;
    if (release === OLLAMA_WINDOWS_RELEASE && (process.platform !== 'win32' || process.arch !== 'x64')) {
      throw new OllamaRuntimeError('Управляемый Ollama доступен для 64-разрядной Windows на x86-64.');
    }
    if (await info(install)) throw new OllamaRuntimeError('Папка Ollama уже существует без подтверждённой установки.');
    await mkdir(root, { recursive: true });
    const archive = join(root, release.filename + '.part');
    await downloadArchive(archive, release, fetchAsset, signal, onProgress);
    onProgress({ stage: 'verify' });
    const hash = createHash('sha256');
    for await (const chunk of createReadStream(archive, { signal })) hash.update(chunk);
    if (hash.digest('hex') !== release.sha256) {
      await rm(archive);
      throw new OllamaRuntimeError('Проверка SHA-256 архива Ollama не прошла. Повторите загрузку.');
    }
    const staging = await mkdtemp(join(root, 'extract-'));
    try {
      onProgress({ stage: 'extract' });
      await extract(archive, staging, signal);
      if (!(await info(join(staging, 'ollama.exe')))?.isFile()) {
        throw new OllamaRuntimeError('В архиве отсутствует исполняемый файл Ollama.');
      }
      signal.throwIfAborted();
      await writeFile(join(staging, marker), release.sha256, { flag: 'wx', signal });
      await rename(staging, install);
      await rm(archive, { force: true }).catch(() => {});
    } finally {
      await rm(staging, { recursive: true, force: true });
    }
  }

  async function version(signal) {
    return client.version(signal).catch(() => {
      signal?.throwIfAborted();
      return null;
    });
  }

  async function detect(signal) {
    const found = await version(signal);
    if (!found) return null;
    return { state: owned?.listening && found === release.version ? 'managed' : 'external', version: found, port };
  }

  async function terminate(handle) {
    if (!handle || handle.finished) return;
    await stopProcess(handle.child);
    await Promise.race([
      handle.exited,
      delay(5000, undefined, { ref: false }).then(() => {
        throw new OllamaRuntimeError('Не удалось завершить запущенный Harness процесс Ollama.');
      }),
    ]);
  }

  function run() {
    const environment = Object.fromEntries(Object.entries(process.env).filter(([key]) => ![
      'OLLAMA_HOST', 'OLLAMA_MODELS', 'OLLAMA_KEEP_ALIVE', 'OLLAMA_ORIGINS', 'OLLAMA_NO_CLOUD',
    ].includes(key.toUpperCase())));
    Object.assign(environment, {
      OLLAMA_HOST: `${loopback}:${port}`, OLLAMA_MODELS: resolve(modelsDirectory),
      OLLAMA_KEEP_ALIVE: String(keepAlive), OLLAMA_NO_CLOUD: 'true',
    });
    const child = launch(executable, environment);
    const handle = { child, listening: false, finished: false };
    const ready = `Listening on ${loopback}:${port} (version ${release.version})`;
    for (const stream of [child.stdout, child.stderr]) {
      let output = '';
      stream?.setEncoding('utf8').on('data', (chunk) => {
        output += chunk;
        handle.listening ||= output.includes(ready);
        output = output.slice(-1024);
      });
    }
    handle.exited = new Promise((resolveExit) => {
      const finish = () => {
        handle.finished = true;
        if (owned === handle) owned = undefined;
        resolveExit();
      };
      child.once('exit', finish);
      child.once('error', finish);
    });
    owned = handle;
    return handle;
  }

  async function startOnce(signal, onProgress) {
    try {
      const attached = await detect(signal);
      if (attached) return attached;
      await terminate(owned);
      if (await loopbackOccupied(port, signal)) {
        throw new OllamaRuntimeError('Локальный порт Ollama уже занят другим сервисом.');
      }
      await prepare(signal, onProgress);
      await mkdir(resolve(modelsDirectory), { recursive: true });
      const connected = await detect(signal);
      if (connected) return connected;
      if (await loopbackOccupied(port, signal)) {
        throw new OllamaRuntimeError('Локальный порт Ollama уже занят другим сервисом.');
      }
      onProgress({ stage: 'start' });
      signal.throwIfAborted();
      const handle = run();
      try {
        const deadline = Date.now() + 20000;
        while (!handle.finished && Date.now() < deadline) {
          signal.throwIfAborted();
          if (handle.listening && await version(signal) === release.version && !handle.finished) {
            return { state: 'managed', version: release.version, port };
          }
          await Promise.race([handle.exited, delay(100, undefined, { signal })]);
        }
        await terminate(handle);
        const replacement = await detect(signal);
        if (replacement) return replacement;
        throw new OllamaRuntimeError('Управляемый Ollama не запустился на локальном порту.');
      } catch (error) {
        await terminate(handle);
        throw error;
      }
    } catch (error) {
      signal.throwIfAborted();
      if (error instanceof OllamaError) throw error;
      throw new OllamaRuntimeError('Не удалось подготовить или запустить Ollama.', { cause: error });
    }
  }

  return {
    port,
    client,
    async status(signal) {
      return await detect(signal) ?? { state: await isInstalled() ? 'stopped' : 'unavailable', port };
    },
    async start({ signal, onProgress = () => {} } = {}) {
      if (stopping) await stopping;
      signal?.throwIfAborted();
      if (starting) throw new OllamaRuntimeError('Подготовка Ollama уже выполняется.');
      const controller = new AbortController();
      const operation = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
      starting = { controller, promise: startOnce(operation, onProgress) };
      try {
        return await starting.promise;
      } finally {
        starting = undefined;
      }
    },
    async stop() {
      if (!stopping) {
        starting?.controller.abort();
        stopping = (async () => {
          await starting?.promise.catch(() => {});
          await terminate(owned);
        })().finally(() => { stopping = undefined; });
      }
      await stopping;
    },
    async unloadOwnedModels(signal) {
      const handle = owned;
      if (!handle?.listening || stopping) return 0;
      const assertOwner = () => {
        if (owned !== handle || stopping) throw new OllamaRuntimeError('Управляемый Ollama завершил работу.');
      };
      const unloading = await client.unloadAll(signal, assertOwner);
      const deadline = Date.now() + 5000;
      while (unloading.size) {
        assertOwner();
        const running = await client.runningModelNames(signal);
        if (!running.some((name) => unloading.has(name))) break;
        if (Date.now() >= deadline) throw new OllamaRuntimeError('Ollama ещё удерживает модели в памяти.');
        await delay(100, undefined, { signal });
      }
      return unloading.size;
    },
  };
}
