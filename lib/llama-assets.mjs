import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { lstat, mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { pipeline } from 'node:stream/promises';

// GitHub REST asset digests for the exact b13075 release.
export const LLAMA_RELEASE = 'b13075';
const downloadBase = `https://github.com/ggml-org/llama.cpp/releases/download/${LLAMA_RELEASE}`;
const modelFile = 'Qwen3.8-27B-UD-Q6_K.gguf';
const revision = '313447f257f7ebde0b968e4778feef774546ed81';

export const LLAMA_ASSETS = Object.freeze({
  engine: Object.freeze({
    filename: `llama-${LLAMA_RELEASE}-bin-win-cuda-13.5-x64.zip`,
    url: `${downloadBase}/llama-${LLAMA_RELEASE}-bin-win-cuda-13.5-x64.zip`,
    sizeBytes: 235323749,
    sha256: 'febb7f6384b2a13353f832e218e303d3152bce8e986b44520f29bdb3b2333dd4',
  }),
  cuda: Object.freeze({
    filename: 'cudart-llama-bin-win-cuda-13.5-x64.zip',
    url: `${downloadBase}/cudart-llama-bin-win-cuda-13.5-x64.zip`,
    sizeBytes: 426314199,
    sha256: 'c2bf4cc202bfbaaa7a0b75f5082457c3811326947bb216059b72839d844e9cba',
  }),
  model: Object.freeze({
    filename: modelFile,
    url: `https://huggingface.co/unsloth/Qwen3.8-27B-GGUF/resolve/${revision}/${modelFile}?download=true`,
    sizeBytes: 21983677344,
    sha256: 'c9c206812fbe4ac7b76a729e25928b63f2ae89d37f69da7a71c20aec763cd436',
  }),
});

export class LlamaRuntimeError extends Error {}

export async function llamaFile(path) {
  try {
    return await lstat(path, { bigint: true });
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return null;
  }
}

async function directory(path) {
  await mkdir(path, { recursive: true });
  if (!(await llamaFile(path))?.isDirectory()) {
    throw new LlamaRuntimeError('Папка llama.cpp недоступна.');
  }
}

export async function writeLlamaSetting(path, value, signal) {
  const temporary = path + '.' + randomUUID() + '.tmp';
  try {
    await writeFile(temporary, value, { flag: 'wx', signal });
    signal?.throwIfAborted();
    await rename(temporary, path);
  } finally {
    await rm(temporary, { force: true });
  }
}

async function sha256(path, signal) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path, { signal })) hash.update(chunk);
  return hash.digest('hex');
}

function identity(entry) {
  return [entry.dev, entry.ino, entry.size, entry.mtimeNs, entry.ctimeNs].join(':');
}

async function regularFile(path) {
  const entry = await llamaFile(path);
  if (entry && !entry.isFile()) throw new LlamaRuntimeError('В хранилище llama.cpp найден файл неподдерживаемого типа.');
  return entry;
}

async function openVerifiedFile(path, asset, signal) {
  const before = await regularFile(path);
  if (before?.size !== BigInt(asset.sizeBytes) || await sha256(path, signal) !== asset.sha256) return null;
  const after = await regularFile(path);
  if (!after || identity(before) !== identity(after)) {
    throw new LlamaRuntimeError(`Файл ${asset.filename} изменился во время проверки SHA-256.`);
  }
  return after;
}

async function download(fetchAsset, path, asset, completed, signal, progress) {
  const total = asset.sizeBytes;
  const idle = new AbortController();
  const transfer = AbortSignal.any([signal, idle.signal]);
  const timer = setTimeout(() => idle.abort(new LlamaRuntimeError('Сервер перестал передавать данные.')), 120000);
  timer.unref();
  let response;
  try {
    response = await fetchAsset(asset.url, {
      signal: transfer,
      ...(completed && { headers: { Range: `bytes=${completed}-` } }),
    });
    if (response.status === 200) completed = 0;
    else if (!completed || response.status !== 206
      || response.headers.get('content-range') !== `bytes ${completed}-${total - 1}/${total}`) {
      throw new LlamaRuntimeError(`Неожиданный ответ HTTP ${response.status} при загрузке ${asset.filename}.`);
    }
    if (!response.body) throw new LlamaRuntimeError(`Получен пустой ответ для ${asset.filename}.`);
    progress(completed, total);
    let lastUpdate = 0;
    await pipeline(response.body, async function* (source) {
      for await (const chunk of source) {
        timer.refresh();
        completed += chunk.length;
        if (completed > total) throw new LlamaRuntimeError(`Размер ${asset.filename} больше опубликованного.`);
        if (completed === total || Date.now() - lastUpdate >= 250) {
          progress(completed, total);
          lastUpdate = Date.now();
        }
        yield chunk;
      }
    }, createWriteStream(path, { flags: completed ? 'a' : 'w' }), { signal: transfer });
    if (completed !== total) throw new LlamaRuntimeError(`Загрузка ${asset.filename} прервалась. Её можно продолжить.`);
  } catch (error) {
    transfer.throwIfAborted();
    if (error.code === 'ENOSPC') throw new LlamaRuntimeError('Недостаточно места для загрузки llama.cpp или модели.');
    if (error instanceof LlamaRuntimeError) throw error;
    throw new LlamaRuntimeError(`Не удалось загрузить ${asset.filename}.`, { cause: error });
  } finally {
    clearTimeout(timer);
    if (response?.body && !response.body.locked) await response.body.cancel().catch(() => {});
  }
}

function windowsExtract(archive, staging, signal) {
  const tar = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe');
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const child = spawn(tar, ['-xf', archive, '-C', staging], { stdio: 'ignore', windowsHide: true, signal });
    let failed;
    child.on('error', (error) => { failed = error; });
    child.once('close', (code) => {
      if (signal.aborted) reject(signal.reason);
      else if (failed || code !== 0) reject(new LlamaRuntimeError('Windows не удалось распаковать llama.cpp.', { cause: failed }));
      else resolve();
    });
  });
}

export function createLlamaAssets({ root, assets = LLAMA_ASSETS, fetchAsset = fetch, extract = windowsExtract }) {
  const engine = join(root, `engine-${LLAMA_RELEASE}`);
  const modelDirectory = join(root, 'models');
  const archives = join(root, 'archives');
  const executable = join(engine, 'llama-server.exe');
  const modelPath = join(modelDirectory, assets.model.filename);
  const modelRecord = modelPath + '.verified';
  const archiveRecord = '.archive-sha256';
  const archiveDigests = [assets.engine.sha256, assets.cuda.sha256].join('\n');
  // Check the DLLs loaded by the pinned CUDA build as well as the executable.
  const engineFiles = ['llama-server.exe', 'ggml-cuda.dll', 'cudart64_13.dll', 'cublas64_13.dll', 'cublasLt64_13.dll'];

  async function hasEngineFiles(location) {
    if (!(await llamaFile(location))?.isDirectory()) return false;
    const files = await Promise.all(engineFiles.map((name) => regularFile(join(location, name))));
    return files.every((entry) => entry?.size > 0n);
  }

  async function readRecord(path) {
    const entry = await regularFile(path);
    return entry && entry.size <= 1024n ? await readFile(path, 'utf8') : null;
  }

  async function engineReady() {
    return await hasEngineFiles(engine) && await readRecord(join(engine, archiveRecord)) === archiveDigests;
  }

  function modelMarker(entry) {
    return assets.model.sha256 + '\n' + identity(entry);
  }

  async function modelReady() {
    if (!(await llamaFile(modelDirectory))?.isDirectory()) return false;
    const model = await regularFile(modelPath);
    return model?.size === BigInt(assets.model.sizeBytes) && await readRecord(modelRecord) === modelMarker(model);
  }

  async function ensureFile(path, asset, key, signal, report) {
    let entry = await regularFile(path);
    if (entry?.size > BigInt(asset.sizeBytes)) {
      await rm(path);
      entry = null;
    }
    if (entry?.size !== BigInt(asset.sizeBytes)) {
      await download(fetchAsset, path, asset, Number(entry?.size ?? 0n), signal, (completed, total) => {
        report({ stage: 'download', asset: key, completed, total, receivedBytes: completed, totalBytes: total });
      });
    }
    report({ stage: 'verify', asset: key });
    const verified = await openVerifiedFile(path, asset, signal);
    if (!verified) {
      await rm(path);
      throw new LlamaRuntimeError(`Контрольная сумма ${asset.filename} не совпала. Повторите загрузку.`);
    }
  }

  async function setupEngine(signal, report) {
    if (await engineReady()) return;
    if (await llamaFile(engine)) throw new LlamaRuntimeError('Папка движка llama.cpp занята непроверенной установкой.');
    await directory(archives);
    const payloads = [];
    for (const key of ['engine', 'cuda']) {
      const asset = assets[key];
      const archive = join(archives, asset.filename + '.part');
      await ensureFile(archive, asset, key, signal, report);
      payloads.push({ key, archive });
    }
    const staging = await mkdtemp(join(root, '.extract-'));
    try {
      for (const { key, archive } of payloads) {
        report({ stage: 'extract', asset: key });
        await extract(archive, staging, signal);
      }
      if (!await hasEngineFiles(staging)) throw new LlamaRuntimeError('В архивах отсутствуют файлы llama.cpp или CUDA.');
      signal.throwIfAborted();
      await writeFile(join(staging, archiveRecord), archiveDigests, { flag: 'wx', signal });
      await rename(staging, engine);
      for (const { archive } of payloads) await rm(archive, { force: true }).catch(() => {});
    } finally {
      if (await llamaFile(staging) && dirname(await realpath(staging)) === await realpath(root)) {
        await rm(staging, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
      }
    }
  }

  async function setupModel(signal, report) {
    if (await modelReady()) return;
    const current = await regularFile(modelPath);
    if (current?.size === BigInt(assets.model.sizeBytes)) {
      report({ stage: 'verify', asset: 'model' });
      const verified = await openVerifiedFile(modelPath, assets.model, signal);
      if (verified) {
        await writeLlamaSetting(modelRecord, modelMarker(verified), signal);
        return;
      }
    }
    const partial = modelPath + '.part';
    await ensureFile(partial, assets.model, 'model', signal, report);
    signal.throwIfAborted();
    await rename(partial, modelPath);
    await writeLlamaSetting(modelRecord, modelMarker(await regularFile(modelPath)), signal);
  }

  return {
    modelPath,
    executable,
    engineReady,
    modelReady,
    async prepare(signal, report) {
      await directory(root);
      await directory(modelDirectory);
      await setupEngine(signal, report);
      await setupModel(signal, report);
    },
    async deleteModel(signal) {
      const paths = [modelPath, modelPath + '.part', modelRecord];
      for (const path of [root, modelDirectory]) {
        const entry = await llamaFile(path);
        if (!entry) return false;
        if (!entry.isDirectory()) throw new LlamaRuntimeError('Папка модели llama.cpp недоступна.');
      }
      const present = await Promise.all(paths.map(regularFile));
      signal.throwIfAborted();
      for (const [index, path] of paths.entries()) {
        if (present[index]) await rm(path, { force: true });
      }
      return Boolean(present[0] || present[1]);
    },
  };
}
