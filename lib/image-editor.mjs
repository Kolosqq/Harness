import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, mkdtemp, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { removeComfyDirectory } from './comfyui-install.mjs';

const execute = promisify(execFile);
const script = fileURLToPath(new URL('./image-edit.py', import.meta.url));
const lamaSize = 205669692;
const lamaSha = '344c77bbcb158f17dd143070d1e789f38a66c04202311ae3a258ef66667a9ea9';
const lamaUrl = 'https://github.com/Sanster/models/releases/download/add_big_lama/big-lama.pt';
const verified = new Map();

async function correctLama(path, signal) {
  const info = await stat(path).catch((error) => { if (error.code !== 'ENOENT') throw error; });
  if (!info?.isFile() || info.size !== lamaSize) return false;
  const identity = `${info.ino}:${info.mtimeMs}:${info.ctimeMs}`;
  if (verified.get(path) === identity) return true;
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path, { signal })) hash.update(chunk);
  if (hash.digest('hex') !== lamaSha) return false;
  verified.set(path, identity);
  return true;
}

async function localLama(root, signal) {
  const paths = [join(root, 'big-lama.pt'), join(process.env.HARNESS_HOST_HOME ?? homedir(), '.cache', 'torch', 'hub', 'checkpoints', 'big-lama.pt')];
  if (process.env.TORCH_HOME) paths.push(join(process.env.TORCH_HOME, 'hub', 'checkpoints', 'big-lama.pt'));
  for (const path of paths) if (await correctLama(path, signal)) return path;
}

export async function prepareLama(root, signal, update) {
  if (await localLama(root, signal)) return;
  await mkdir(root, { recursive: true });
  const path = join(root, 'big-lama.pt');
  const staging = `${path}.partial`;
  try {
    const response = await fetch(lamaUrl, { signal: AbortSignal.any([signal, AbortSignal.timeout(600_000)]) });
    if (!response.ok || !response.body) throw new Error(`Не удалось загрузить LaMa (HTTP ${response.status}).`);
    let bytes = 0;
    await pipeline(response.body, new Transform({
      transform(chunk, _encoding, done) {
        bytes += chunk.length;
        if (bytes > lamaSize) return done(new Error('Размер весов LaMa отличается от ожидаемого.'));
        update({ phase: 'download-model', completed: bytes, total: lamaSize });
        done(null, chunk);
      },
    }), createWriteStream(staging, { flags: 'wx' }), { signal });
    if (!(await correctLama(staging, signal))) throw new Error('Контрольная сумма весов LaMa отличается от ожидаемой.');
    await rename(staging, path);
  } finally {
    await rm(staging, { force: true });
  }
}

export async function editImage({ source, mask, options, python, root, comfy, signal, onProgress }) {
  const temp = tmpdir();
  const directory = await mkdtemp(join(temp, 'harness-image-edit-'));
  const run = async (stage, ...args) => {
    try {
      return (await execute(python, ['-X', 'utf8', script, stage, directory, ...args], {
        signal, windowsHide: true, maxBuffer: 512 * 1024, timeout: 300_000,
      })).stdout;
    } catch (error) {
      signal.throwIfAborted();
      if (error.code === 'ENOENT') throw new Error('Установите локальный движок из расширенных настроек изображений.');
      const detail = error.code === 2 ? error.stderr.trim() : '';
      throw new Error(detail || 'Локальный редактор не смог обработать изображение.', { cause: error });
    }
  };
  try {
    await writeFile(join(directory, 'source'), source);
    await writeFile(join(directory, 'options.json'), JSON.stringify(options));
    if (options.crop || options.resize || options.normalize) await run('geometry');
    else {
      if (mask) await writeFile(join(directory, 'mask.png'), mask);
      onProgress({ phase: 'prepare-image' });
      const region = JSON.parse(await run('prepare'));
      if (options.model === 'lama') {
        const weights = await localLama(root, signal);
        if (!weights) throw new Error('Установите LaMa в расширенных настройках редактора.');
        onProgress({ phase: 'edit' });
        await run('lama', weights);
      } else {
        const reference = await readFile(join(directory, 'reference.png'), { signal });
        const scale = 768 / Math.max(region.width, region.height);
        const fit = (side) => Math.max(256, Math.round(side * scale / 16) * 16);
        const result = await comfy.generate({
          model: options.model === 'dev' ? 'dev' : 'klein', allowDownload: false, prompt: options.prompt, signal, onProgress,
          width: fit(region.width), height: fit(region.height),
          sources: [{ bytes: reference, mimeType: 'image/png' }],
        });
        await writeFile(join(directory, 'patch.png'), result.bytes, { signal });
      }
      await run('composite');
    }
    return await readFile(join(directory, 'output.png'), { signal });
  } finally {
    await removeComfyDirectory(temp, directory);
  }
}
