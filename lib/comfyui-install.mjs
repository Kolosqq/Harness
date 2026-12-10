import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { copyFile, lstat, mkdir, mkdtemp, readFile, realpath, rename, rm, stat, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, sep } from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { COMFYUI_ASSETS, COMFYUI_RELEASE, DEFAULT_COMFYUI_MODEL } from './comfyui-assets.mjs';
import { COMFYUI_SEGMENT_ASSET, COMFYUI_SEGMENT_MODEL } from './comfyui-segment.mjs';

export { COMFYUI_ASSETS, COMFYUI_RELEASE, DEFAULT_COMFYUI_MODEL };

const PORTABLE_DIR = 'ComfyUI_windows_portable';
const DOWNLOAD_IDLE_MS = 120_000;

export class ComfyUiError extends Error {}

function missingAsset(asset) {
  return Object.assign(new ComfyUiError(
    `Файл ${asset.name} отсутствует или повреждён. Установите выбранную модель в настройках изображений.`,
  ), { code: 'COMFYUI_INSTALL_REQUIRED' });
}

function modelAccess(asset) {
  return Object.assign(new ComfyUiError(
    `Примите условия на https://huggingface.co/${asset.repository} и настройте токен Hugging Face (` +
    `HF_TOKEN или hf auth login), либо сохраните файл ${asset.name} в папку «Загрузки».`,
  ), { code: 'COMFYUI_HF_ACCESS_REQUIRED' });
}

function huggingFaceHome() {
  const hostHome = process.env.HARNESS_HOST_HOME || homedir();
  return process.env.HF_HOME || join(process.env.XDG_CACHE_HOME || join(hostHome, '.cache'), 'huggingface');
}

async function huggingFaceToken() {
  const configured = process.env.HF_TOKEN?.trim();
  if (configured) return configured;
  try {
    return (await readFile(process.env.HF_TOKEN_PATH || join(huggingFaceHome(), 'token'), 'utf8')).trim();
  } catch (error) {
    if (error.code === 'ENOENT') return '';
    throw error;
  }
}

async function info(path) {
  try {
    return await lstat(path);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return null;
  }
}

async function file(path) {
  const entry = await info(path);
  if (entry && !entry.isFile()) throw new ComfyUiError('В папке ComfyUI обнаружен файл неподдерживаемого типа.');
  return entry;
}

async function directory(path) {
  await mkdir(path, { recursive: true });
  if (!(await lstat(path)).isDirectory()) throw new ComfyUiError('В папке ComfyUI обнаружена ссылка на каталог.');
}

export async function removeComfyDirectory(root, target) {
  const parent = await realpath(dirname(target));
  const inside = relative(await realpath(root), join(parent, basename(target)));
  if (!inside || inside === '..' || inside.startsWith(`..${sep}`) || isAbsolute(inside)) {
    throw new ComfyUiError('Каталог ComfyUI находится за пределами папки движка.');
  }
  if (await info(target)) await rm(target, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
}

async function digest(path, signal) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path, { signal })) hash.update(chunk);
  return hash.digest('hex');
}

function windowsExtractor(archive, location, signal) {
  const exe = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe');
  return new Promise((resolve, reject) => {
    const child = spawn(exe, ['-xf', archive, '-C', location], {
      stdio: 'ignore', windowsHide: true,
    });
    const abort = () => child.kill();
    signal.addEventListener('abort', abort, { once: true });
    if (signal.aborted) abort();
    let startError;
    child.once('error', (error) => { startError = error; });
    child.once('close', (code) => {
      signal.removeEventListener('abort', abort);
      if (signal.aborted) reject(signal.reason);
      else if (startError || code !== 0) {
        reject(new ComfyUiError('Windows не удалось распаковать ComfyUI с помощью tar.exe.', { cause: startError }));
      } else resolve();
    });
  });
}

async function download(fetchImpl, filepath, asset, partialBytes, signal, report) {
  const idle = new AbortController();
  const downloadSignal = AbortSignal.any([signal, idle.signal]);
  const stalled = () => idle.abort(new ComfyUiError('Сервер загрузки ComfyUI перестал передавать данные.'));
  let timer = setTimeout(stalled, DOWNLOAD_IDLE_MS);
  let response;
  let received = partialBytes;
  let reportedAt = 0;
  try {
    const headers = {};
    if (partialBytes > 0) headers.Range = `bytes=${partialBytes}-`;
    if (asset.gated) {
      const token = await huggingFaceToken();
      if (token) headers.Authorization = `Bearer ${token}`;
    }
    response = await fetchImpl(asset.url, { signal: downloadSignal, headers });
    if (asset.gated && (response.status === 401 || response.status === 403)) throw modelAccess(asset);
    if (response.status === 200) received = 0;
    else if (!partialBytes || response.status !== 206
      || response.headers.get('content-range') !== `bytes ${partialBytes}-${asset.size - 1}/${asset.size}`) {
      throw new ComfyUiError(`Сервер загрузки ComfyUI вернул неожиданный ответ HTTP ${response.status}.`);
    }
    if (!response.body) throw new ComfyUiError('Сервер загрузки ComfyUI вернул пустой ответ.');
    const meter = new Transform({
      transform(chunk, _encoding, done) {
        timer.refresh();
        received += chunk.length;
        if (received > asset.size) return done(new ComfyUiError('Файл ComfyUI превышает ожидаемый размер.'));
        if (received === asset.size || Date.now() - reportedAt >= 250) {
          report(received, asset.size);
          reportedAt = Date.now();
        }
        done(null, chunk);
      },
    });
    report(received, asset.size);
    await pipeline(response.body, meter, createWriteStream(filepath, { flags: received ? 'a' : 'w' }), {
      signal: downloadSignal,
    });
    if (received !== asset.size) throw new ComfyUiError('Загрузка файла ComfyUI прервалась.');
  } catch (error) {
    downloadSignal.throwIfAborted();
    if (error.code === 'ENOSPC') throw new ComfyUiError('Недостаточно места на диске для установки ComfyUI.');
    throw error instanceof ComfyUiError ? error
      : new ComfyUiError(`Не удалось загрузить ${asset.name}.`, { cause: error });
  } finally {
    clearTimeout(timer);
    if (response?.body && !response.body.locked) await response.body.cancel().catch(() => {});
  }
}

export function createComfyInstallation({
  root, assets = COMFYUI_ASSETS, fetchImpl = fetch, extract = windowsExtractor, localModelDirs = [],
}) {
  const runtime = join(root, `runtime-${COMFYUI_RELEASE}`);
  const models = join(root, 'models');
  const dependencies = join(root, 'dependencies');
  const archive = join(root, assets.runtime.name);
  const python = join(runtime, 'python_embeded', 'python.exe');
  const main = join(runtime, 'ComfyUI', 'main.py');
  const marker = join(runtime, '.harness-verified');
  const verified = new Map();

  function modelConfig(model) {
    if (model === COMFYUI_SEGMENT_MODEL) return assets.segment || { label: 'SAM 3.1', checkpoint: COMFYUI_SEGMENT_ASSET };
    if (typeof model !== 'string' || !Object.hasOwn(assets.models, model)) {
      throw new ComfyUiError('Выберите поддерживаемую модель изображений.');
    }
    return assets.models[model];
  }

  function modelAssets(model) {
    const { checkpoint, diffusion, textEncoder, vae } = modelConfig(model);
    return checkpoint
      ? [['checkpoint', checkpoint]]
      : [['diffusion', diffusion], ['textEncoder', textEncoder], ['vae', vae]];
  }

  function plugins(model) {
    return model === 'dev' ? Object.entries(assets.gguf) : [];
  }

  function ggufPaths(model) {
    if (model === 'dev') {
      return Object.fromEntries(plugins(model).map(([name, asset]) => [name, join(dependencies, asset.name)]));
    }
  }

  function candidates(asset) {
    if (!asset.directory) return [];
    const hostHome = process.env.HARNESS_HOST_HOME || homedir();
    const result = [join(hostHome, 'Downloads', asset.name)];
    const modelDirs = [
      join(runtime, 'ComfyUI', 'models'),
      join(hostHome, 'Documents', 'ComfyUI', 'models'),
      join(hostHome, 'Downloads', 'ComfyUI_windows_portable', 'ComfyUI', 'models'),
      ...localModelDirs,
    ];
    for (const directory of modelDirs) {
      result.push(join(directory, asset.directory, asset.name));
      if (asset.directory === 'diffusion_models') result.push(join(directory, 'unet', asset.name));
      if (asset.directory === 'text_encoders') result.push(join(directory, 'clip', asset.name));
    }
    if (asset.repository) {
      const hub = process.env.HF_HUB_CACHE || join(huggingFaceHome(), 'hub');
      const repo = `models--${asset.repository.replaceAll('/', '--')}`;
      result.push(join(hub, repo, 'blobs', asset.sha256));
    }
    return result;
  }

  async function runtimeReady() {
    const rootInfo = await info(runtime);
    if (!rootInfo) return false;
    if (!rootInfo.isDirectory()) throw new ComfyUiError('В папке ComfyUI обнаружена ссылка на установленный движок.');
    const checksum = await file(marker);
    return checksum?.size === 64 && await readFile(marker, 'utf8') === assets.runtime.sha256
      && Boolean(await file(python) && await file(main));
  }

  async function ready(model = DEFAULT_COMFYUI_MODEL) {
    if (!await runtimeReady()) return false;
    for (const [, asset] of [...modelAssets(model), ...plugins(model)]) {
      const destination = asset.directory ? join(models, asset.directory, asset.name) : join(dependencies, asset.name);
      if ((await file(destination))?.size !== asset.size) return false;
    }
    return true;
  }

  async function installAsset(destination, asset, signal, report, { force, beforeReplace, allowDownload }) {
    const current = await file(destination);
    const identity = current && [current.ino, current.size, current.mtimeMs, current.ctimeMs].join(':');
    if (current?.size === asset.size) {
      if (!force && verified.get(destination) === identity) return;
      report('verify');
      if (await digest(destination, signal) === asset.sha256) {
        verified.set(destination, identity);
        return;
      }
    }

    const partial = destination + '.part';
    let entry = await file(partial);
    if (entry?.size !== asset.size) {
      for (const candidate of candidates(asset)) {
        if (candidate === destination) continue;
        const candidateInfo = await info(candidate);
        if (!candidateInfo?.isFile() || candidateInfo.size !== asset.size) continue;
        report('verify');
        if (await digest(candidate, signal) !== asset.sha256) continue;
        signal.throwIfAborted();
        await copyFile(candidate, partial);
        entry = await file(partial);
        break;
      }
    }
    if (entry?.size > asset.size) await rm(partial);
    if (entry?.size !== asset.size) {
      if (!allowDownload) throw missingAsset(asset);
      await download(fetchImpl, partial, asset, entry?.size < asset.size ? entry.size : 0, signal,
        (receivedBytes, totalBytes) => report('download', { receivedBytes, totalBytes }));
    }
    signal.throwIfAborted();
    report('verify');
    if (await digest(partial, signal) !== asset.sha256) {
      await rm(partial);
      throw new ComfyUiError(`Контрольная сумма файла ${asset.name} не совпала.`);
    }
    signal.throwIfAborted();
    await beforeReplace?.();
    signal.throwIfAborted();
    await rename(partial, destination);
    const installed = await stat(destination);
    verified.set(destination, [installed.ino, installed.size, installed.mtimeMs, installed.ctimeMs].join(':'));
  }

  async function prepareRuntime({ signal, report, repair, beforeChange, allowDownload }) {
    await directory(root);
    await directory(models);
    const runtimeValid = !repair && await runtimeReady();
    if (!runtimeValid) {
      await installAsset(archive, assets.runtime, signal,
        (action, details) => report(`${action}-runtime`, details), { allowDownload, force: repair });
      const staging = await mkdtemp(join(root, '.extract-'));
      const extracted = join(staging, PORTABLE_DIR);
      try {
        report('extract-runtime');
        await extract(archive, staging, signal);
        signal.throwIfAborted();
        if (!(await info(extracted))?.isDirectory()
          || relative(await realpath(staging), await realpath(extracted)) !== PORTABLE_DIR) {
          throw new ComfyUiError('В архиве отсутствует корневой каталог ComfyUI.');
        }
        if (!(await file(join(extracted, 'python_embeded', 'python.exe')))
          || !(await file(join(extracted, 'ComfyUI', 'main.py')))) {
          throw new ComfyUiError('В архиве отсутствуют файлы запуска ComfyUI.');
        }
        await writeFile(join(extracted, '.harness-verified'), assets.runtime.sha256, { flag: 'wx' });
        await beforeChange();
        signal.throwIfAborted();
        await removeComfyDirectory(root, runtime);
        await rename(extracted, runtime);
      } finally {
        await removeComfyDirectory(root, staging);
      }
    }
  }

  async function prepare({ model, signal, report, repair, beforeChange, allowDownload }) {
    const selected = modelAssets(model);
    await prepareRuntime({ signal, report, repair, beforeChange, allowDownload });
    for (const [role, asset] of [...selected, ...plugins(model)]) {
      const assetFolder = asset.directory ? join(models, asset.directory) : dependencies;
      await directory(assetFolder);
      await installAsset(join(assetFolder, asset.name), asset, signal,
        (action, details) => report(`${action}-model`, { asset: asset.name, role, ...details }),
        { allowDownload, force: repair, beforeReplace: beforeChange });
    }
  }

  return { prepare, prepareRuntime, ready, modelConfig, ggufPaths, models, runtime, python, main };
}
