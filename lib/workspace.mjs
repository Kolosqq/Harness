import { constants } from 'node:fs';
import { lstat, open, opendir, realpath } from 'node:fs/promises';
import { basename, isAbsolute, join, normalize, parse } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const WINDOWS = process.platform === 'win32';
const MAX_ENTRIES = 150;
const MAX_TEXT_BYTES = 64 * 1024;
const MAX_PATH_LENGTH = 1024;
const MAX_ATTEMPTS = 4;
const STAT_OPTIONS = { bigint: true };
const READ_FLAGS = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
const DEVICE_NAME = /^(?:con|prn|aux|nul|clock\$|conin\$|conout\$|(?:com|lpt)[0-9¹²³])$/iu;
const UNREADABLE = 'Папка или файл недоступны в рабочей папке.';
const REVOKED = 'Рабочая папка стала недоступна. Выберите её снова.';
const UNSAFE = 'Путь содержит ссылку или выходит за пределы рабочей папки.';
const CHANGED = 'Содержимое рабочей папки изменилось. Повторите действие.';

export class WorkspaceError extends Error {
  constructor(message, { revoked = false } = {}) {
    super(message);
    this.name = 'WorkspaceError';
    this.code = 'HARNESS_WORKSPACE';
    this.revoked = revoked;
  }
}

class WorkspaceVersionChanged extends WorkspaceError {
  constructor() {
    super(CHANGED);
  }
}

function safeSegment(value) {
  if (!value || value.length > 255 || /[<>:"/\\|?*\u0000-\u001f\u007f-\u009f]/u.test(value) || /[ .]$/u.test(value)) return false;
  return !DEVICE_NAME.test(value.split('.', 1)[0].trimEnd());
}

function relativeSegments(path, allowRoot) {
  if (typeof path !== 'string' || path.length > MAX_PATH_LENGTH) {
    throw new WorkspaceError('Относительный путь имеет недопустимый формат или длину.');
  }
  if (path === '' && allowRoot) return [];
  const segments = path.split('/');
  if (!segments.every(safeSegment)) throw new WorkspaceError('Укажите относительный путь внутри рабочей папки.');
  return segments;
}

export function isWorkspacePath(path, { allowRoot = false } = {}) {
  try {
    relativeSegments(path, allowRoot);
    return true;
  } catch (error) {
    if (error instanceof WorkspaceError) return false;
    throw error;
  }
}

function rootSegments(path) {
  if (typeof path !== 'string' || !isAbsolute(path) || (WINDOWS ? !/^[a-z]:[/\\]/iu.test(path) : path.startsWith('//'))) {
    throw new WorkspaceError('Выберите локальную рабочую папку.');
  }
  const volume = parse(path).root;
  const segments = path.slice(volume.length).split(WINDOWS ? /[/\\]/u : '/').filter(Boolean);
  if (!segments.every(safeSegment)) throw new WorkspaceError('Путь к рабочей папке имеет недопустимый формат.');
  return { volume: normalize(volume), segments };
}

function sameIdentity(one, other) {
  return one.dev === other.dev && one.ino === other.ino && one.birthtimeNs === other.birthtimeNs;
}

function sameVersion(one, other) {
  return one.size === other.size && one.mtimeNs === other.mtimeNs && one.ctimeNs === other.ctimeNs;
}

async function inspect(source) {
  const stats = await lstat(source, STAT_OPTIONS);
  if (stats.isSymbolicLink() || stats.ino === 0n) throw new WorkspaceError(UNSAFE);
  const path = await realpath(source);
  const expected = normalize(source);
  if (WINDOWS ? path.toLowerCase() !== expected.toLowerCase() : path !== expected) throw new WorkspaceError(UNSAFE);
  return { source, path, stats };
}

async function walk(start, segments) {
  const chain = [];
  for (const segment of segments) {
    if (!start.stats.isDirectory()) throw new WorkspaceError(UNREADABLE);
    start = await inspect(join(start.path, segment));
    chain.push(start);
  }
  return chain;
}

async function recheckIdentities(chain) {
  const snapshot = [];
  for (const previous of chain) {
    const current = await inspect(previous.source);
    if (current.path !== previous.path || !sameIdentity(previous.stats, current.stats)) throw new WorkspaceError(CHANGED);
    snapshot.push(current);
  }
  return snapshot;
}

function checkVersions(previous, current) {
  if (!previous.every((entry, index) => sameVersion(entry.stats, current[index].stats))) {
    throw new WorkspaceVersionChanged();
  }
}

function checkOpenFile(expected, actual) {
  if (!actual.isFile() || !sameIdentity(expected, actual)) throw new WorkspaceError(CHANGED);
  if (!sameVersion(expected, actual)) throw new WorkspaceVersionChanged();
}

async function readBytes(file) {
  const buffer = Buffer.alloc(MAX_TEXT_BYTES + 1);
  let length = 0;
  while (length < buffer.length) {
    const { bytesRead } = await file.read(buffer, length, buffer.length - length, length);
    if (!bytesRead) break;
    length += bytesRead;
  }
  return buffer.subarray(0, length);
}

function decodeText(bytes) {
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    if (!/[\u0000-\u0008\u000b-\u000c\u000e-\u001f\u007f-\u009f]/u.test(text)) return text;
  } catch {
    // Invalid UTF-8 also falls through to the same user-facing error.
  }
  throw new WorkspaceError('Можно открыть только текстовый файл в UTF-8.');
}

async function safeOperation(run, message = UNREADABLE) {
  try {
    return await run();
  } catch (error) {
    if (error instanceof WorkspaceError) throw error;
    throw new WorkspaceError(message);
  }
}

export async function openWorkspace(absoluteRoot) {
  const { volume, segments } = rootSegments(absoluteRoot);
  const rootChain = await safeOperation(async () => {
    const base = await inspect(volume);
    const chain = [base, ...await walk(base, segments)];
    if (!chain.at(-1).stats.isDirectory()) throw new WorkspaceError('Выберите рабочую папку.');
    return chain;
  }, 'Не удалось открыть выбранную рабочую папку.');
  let revoked = false;

  async function checkRoot() {
    if (!revoked) {
      try {
        return await recheckIdentities(rootChain);
      } catch {
        revoked = true;
      }
    }
    throw new WorkspaceError(REVOKED, { revoked: true });
  }

  async function recheckOperation(ancestors, chain) {
    checkVersions(ancestors, await checkRoot());
    checkVersions(chain, await recheckIdentities(chain));
  }

  async function operate(path, allowRoot, action) {
    const segments = relativeSegments(path, allowRoot);
    return safeOperation(async () => {
      for (let attempt = 1; ; attempt += 1) {
        const ancestors = await checkRoot();
        try {
          return await action(ancestors, await walk(ancestors.at(-1), segments));
        } catch (error) {
          await checkRoot();
          if (!(error instanceof WorkspaceVersionChanged) || attempt >= MAX_ATTEMPTS) throw error;
          await delay(attempt * 10);
        }
      }
    });
  }

  return {
    name: basename(rootChain.at(-1).path) || 'Рабочая папка',

    async list(path = '') {
      return operate(path, true, async (ancestors, chain) => {
        const directory = chain.at(-1) ?? ancestors.at(-1);
        if (!directory.stats.isDirectory()) throw new WorkspaceError('Выберите папку для просмотра.');
        const entries = [];
        let truncated = false;
        const handle = await opendir(directory.path);
        try {
          await recheckOperation(ancestors, chain);
          for (let index = 0; index <= MAX_ENTRIES; index += 1) {
            const entry = await handle.read();
            if (!entry) break;
            if (index === MAX_ENTRIES) {
              truncated = true;
              break;
            }
            if (!safeSegment(entry.name) || (!entry.isDirectory() && !entry.isFile())) continue;
            const entryPath = path ? `${path}/${entry.name}` : entry.name;
            if (entryPath.length > MAX_PATH_LENGTH) continue;
            entries.push({ name: entry.name, path: entryPath, kind: entry.isDirectory() ? 'directory' : 'file' });
          }
          await recheckOperation(ancestors, chain);
        } finally {
          await handle.close();
        }
        entries.sort((one, other) => one.kind.localeCompare(other.kind) || one.name.localeCompare(other.name));
        return { path, entries, truncated };
      });
    },

    async read(path) {
      return operate(path, false, async (ancestors, chain) => {
        const target = chain.at(-1);
        if (!target.stats.isFile()) throw new WorkspaceError('Можно открыть только обычный текстовый файл.');
        if (target.stats.size > BigInt(MAX_TEXT_BYTES)) throw new WorkspaceError('Размер текстового файла превышает 64 КиБ.');
        const file = await open(target.path, READ_FLAGS);
        try {
          const opened = await file.stat(STAT_OPTIONS);
          checkOpenFile(target.stats, opened);
          await recheckOperation(ancestors, chain);
          const bytes = await readBytes(file);
          const after = await file.stat(STAT_OPTIONS);
          await recheckOperation(ancestors, chain);
          checkOpenFile(opened, after);
          if (BigInt(bytes.length) !== opened.size) throw new WorkspaceError(CHANGED);
          return { path, text: decodeText(bytes) };
        } finally {
          await file.close();
        }
      });
    },
  };
}
