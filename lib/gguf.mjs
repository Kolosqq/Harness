import { createHash, randomBytes } from 'node:crypto';
import { open } from 'node:fs/promises';
import { basename } from 'node:path';
import { Readable } from 'node:stream';

export class GgufError extends Error {}

export function localModelName(input) {
  const name = typeof input === 'string' ? input.trim() : '';
  if (!/^[a-z0-9][a-z0-9._-]{0,63}(?::[a-z0-9][a-z0-9._-]{0,31})?$/u.test(name)
      || /[:-]cloud(?::latest)?$/u.test(name)) {
    throw new GgufError('Введите имя из строчных латинских букв, цифр, дефисов, точек или подчёркиваний.');
  }
  return name.includes(':') ? name : name + ':latest';
}

export function versionedImportName(name) {
  const [model, version] = name.split(':');
  const prefix = version === 'latest' ? 'gguf' : version.slice(0, 15);
  return model + ':' + prefix + '-' + randomBytes(8).toString('hex');
}

export async function openGguf(filePath, signal, onProgress, identity) {
  if (typeof filePath !== 'string' || !/\.gguf$/iu.test(basename(filePath))) {
    throw new GgufError('Выберите файл GGUF.');
  }
  if (/-\d{5}-of-\d{5}\.gguf$/iu.test(basename(filePath))) {
    throw new GgufError('Эта версия импортирует GGUF одним файлом. Выбранный файл является частью модели.');
  }
  signal.throwIfAborted();
  let file;
  try {
    file = await open(filePath, 'r');
    const stat = await file.stat({ bigint: true });
    if (!stat.isFile() || stat.size < 24n || stat.size > BigInt(Number.MAX_SAFE_INTEGER)) {
      throw new GgufError('Выбранный файл не похож на поддерживаемый GGUF.');
    }
    function sameFile(previous, current) {
      return ['dev', 'ino', 'size', 'mtimeNs', 'ctimeNs'].every((field) => previous[field] === current[field]);
    }
    if (identity && !sameFile(identity, stat)) {
      throw new GgufError('Файл изменился после выбора. Выберите его снова.');
    }
    const size = Number(stat.size);
    const head = Buffer.alloc(8);
    const { bytesRead } = await file.read(head, 0, head.length, 0);
    if (bytesRead !== head.length || head.toString('ascii', 0, 4) !== 'GGUF' || ![2, 3].includes(head.readUInt32LE(4))) {
      throw new GgufError('Выбранный файл не похож на поддерживаемый GGUF.');
    }

    function stream(stage) {
      return Readable.from((async function* () {
        let completed = 0;
        let updateAt = 0;
        onProgress({ stage, completed, total: size });
        signal.throwIfAborted();
        const source = file.createReadStream({ start: 0, end: size - 1, autoClose: false, signal });
        for await (const part of source) {
          completed += part.length;
          const now = Date.now();
          if (now >= updateAt || completed === size) {
            onProgress({ stage, completed, total: size });
            updateAt = now + 150;
          }
          yield part;
        }
        if (completed !== size || !sameFile(stat, await file.stat({ bigint: true }))) {
          throw new GgufError('Файл изменился во время импорта. Выберите его снова.');
        }
      })());
    }

    const hash = createHash('sha256');
    for await (const chunk of stream('hash')) hash.update(chunk);
    return {
      digest: 'sha256:' + hash.digest('hex'),
      size,
      upload: () => stream('upload'),
      close: () => file.close(),
    };
  } catch (error) {
    await file?.close();
    if (error.code && !signal.aborted) {
      throw new GgufError('Не удалось прочитать выбранный файл GGUF.', { cause: error });
    }
    throw error;
  }
}
