import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  closeSync, constants, fstatSync, fsync, linkSync, lstatSync, openSync, realpathSync, renameSync, unlinkSync, writeFile,
} from 'node:fs';
import { lstat, open, opendir, realpath } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, normalize, parse } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';

const WINDOWS = process.platform === 'win32';
const MAX_ENTRIES = 150;
const MAX_TEXT_BYTES = 64 * 1024;
const MAX_PATH_LENGTH = 1024;
const MAX_ATTEMPTS = 4;
const CLEANUP_RETRY_CODES = new Set(['EACCES', 'EAGAIN', 'EBUSY', 'EINTR', 'EPERM']);
const STAT_OPTIONS = { bigint: true };
const READ_FLAGS = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
const DEVICE_NAME = /^(?:con|prn|aux|nul|clock\$|conin\$|conout\$|(?:com|lpt)[0-9¹²³])$/iu;
const UNSUPPORTED_TEXT = /[\u0000-\u0008\u000b-\u000c\u000e-\u001f\u007f-\u009f]/u;
const UNREADABLE = 'Папка или файл недоступны в рабочей папке.';
const UNWRITABLE = 'Не удалось сохранить изменение файла в рабочей папке.';
const UNCREATABLE = 'Не удалось безопасно создать файл в рабочей папке.';
const OCCUPIED = 'По указанному пути уже существует файл или папка.';
const UNSAFE_METADATA = 'Не удалось подтвердить сохранность атрибутов, прав доступа и потоков файла.';
const REVOKED = 'Рабочая папка стала недоступна. Выберите её снова.';
const UNSAFE = 'Путь содержит ссылку или выходит за пределы рабочей папки.';
const CHANGED = 'Содержимое рабочей папки изменилось. Повторите действие.';
const TEXT_LIMIT = 'Размер текстового файла превышает 64 КиБ.';
const BOM = Buffer.from([0xef, 0xbb, 0xbf]);
const activeEdits = new Set();
const run = promisify(execFile);
const writeStagedFile = promisify(writeFile);
const syncStagedFile = promisify(fsync);
const AUDIT_WINDOWS_METADATA = Buffer.from(String.raw`
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
Import-Module -Name (Join-Path $PSHOME 'Modules\Microsoft.PowerShell.Security\Microsoft.PowerShell.Security.psd1')
$original = $env:HARNESS_WORKSPACE_AUDIT_ORIGINAL
$staged = $env:HARNESS_WORKSPACE_AUDIT_STAGED
foreach ($file in @($original, $staged)) {
  $streams = @(Microsoft.PowerShell.Management\Get-Item -LiteralPath $file -Force -Stream *)
  if ($streams.Count -ne 1 -or $streams[0].Stream -cne ':$DATA') { exit 1 }
}
$originalItem = Microsoft.PowerShell.Management\Get-Item -LiteralPath $original -Force
$stagedItem = Microsoft.PowerShell.Management\Get-Item -LiteralPath $staged -Force
if ($originalItem.Attributes -ne $stagedItem.Attributes) { exit 1 }
$originalAcl = Microsoft.PowerShell.Security\Get-Acl -LiteralPath $original
$stagedAcl = Microsoft.PowerShell.Security\Get-Acl -LiteralPath $staged
if (!$originalAcl.Sddl -or $originalAcl.Sddl -cne $stagedAcl.Sddl) { exit 1 }
`, 'utf16le').toString('base64');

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
  if (!value || value.length > 255 || !value.isWellFormed() || /[<>:"/\\|?*\u0000-\u001f\u007f-\u009f]/u.test(value) || /[ .]$/u.test(value)) return false;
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

function checkPathStats(stats) {
  if (stats.isSymbolicLink() || stats.ino === 0n) throw new WorkspaceError(UNSAFE);
}

function checkedPath(source, path, stats) {
  const expected = normalize(source);
  if (WINDOWS ? path.toLowerCase() !== expected.toLowerCase() : path !== expected) throw new WorkspaceError(UNSAFE);
  return { source, path, stats };
}

async function inspect(source) {
  const stats = await lstat(source, STAT_OPTIONS);
  checkPathStats(stats);
  return checkedPath(source, await realpath(source), stats);
}

function inspectSync(source) {
  const stats = lstatSync(source, STAT_OPTIONS);
  checkPathStats(stats);
  return checkedPath(source, realpathSync(source), stats);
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
    checkIdentity(previous, current);
    snapshot.push(current);
  }
  return snapshot;
}

function checkIdentity(previous, current) {
  if (current.path !== previous.path || !sameIdentity(previous.stats, current.stats)) throw new WorkspaceError(CHANGED);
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

function checkSingleLink(stats) {
  if (stats.nlink !== 1n) throw new WorkspaceError(UNSAFE);
}

function checkStagedFile(temporary, current) {
  checkOpenFile(temporary.stats, current.stats);
  checkSingleLink(current.stats);
}

function requireAbsent(path) {
  if (lstatSync(path, { throwIfNoEntry: false })) throw new WorkspaceError(OCCUPIED);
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
    if (!UNSUPPORTED_TEXT.test(text)) return text;
  } catch {
    // Invalid UTF-8 also falls through to the same user-facing error.
  }
  throw new WorkspaceError('Можно открыть только текстовый файл в UTF-8.');
}

function editBytes(bytes, before, after) {
  const text = decodeText(bytes);
  const offset = text.indexOf(before);
  if (offset === -1) throw new WorkspaceError('Исходный фрагмент отсутствует в файле.');
  if (text.indexOf(before, offset + 1) !== -1) {
    throw new WorkspaceError('Исходный фрагмент встречается в файле больше одного раза.');
  }
  const updated = text.slice(0, offset) + after + text.slice(offset + before.length);
  const hasBOM = bytes.subarray(0, BOM.length).equals(BOM);
  if (!hasBOM && updated.startsWith('\ufeff')) {
    throw new WorkspaceError('Изменение добавляет метку кодировки в начало файла.');
  }
  if (Buffer.byteLength(updated) + (hasBOM ? BOM.length : 0) > MAX_TEXT_BYTES) throw new WorkspaceError(TEXT_LIMIT);
  return Buffer.from(hasBOM ? '\ufeff' + updated : updated, 'utf8');
}

async function auditWindowsMetadata(original, staged, signal) {
  const systemRoot = process.env.SystemRoot;
  if (!systemRoot || !/^[a-z]:[/\\]/iu.test(systemRoot)) throw new WorkspaceError(UNSAFE_METADATA);
  const executable = join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  try {
    await run(executable, ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', AUDIT_WINDOWS_METADATA], {
      cwd: dirname(executable),
      env: { ...process.env, HARNESS_WORKSPACE_AUDIT_ORIGINAL: original, HARNESS_WORKSPACE_AUDIT_STAGED: staged },
      windowsHide: true,
      timeout: 10_000,
      maxBuffer: 16 * 1024,
      signal,
    });
  } catch {
    signal?.throwIfAborted();
    throw new WorkspaceError(UNSAFE_METADATA);
  }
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

  async function readFileSnapshot(target, recheck, editable = false) {
    if (!target.stats.isFile()) throw new WorkspaceError('Можно открыть только обычный текстовый файл.');
    if (target.stats.size > BigInt(MAX_TEXT_BYTES)) throw new WorkspaceError(TEXT_LIMIT);
    if (editable) checkSingleLink(target.stats);
    const file = await open(target.path, READ_FLAGS);
    try {
      const opened = await file.stat(STAT_OPTIONS);
      checkOpenFile(target.stats, opened);
      if (editable) checkSingleLink(opened);
      await recheck();
      const bytes = await readBytes(file);
      const after = await file.stat(STAT_OPTIONS);
      await recheck();
      checkOpenFile(opened, after);
      if (editable) checkSingleLink(after);
      if (BigInt(bytes.length) !== opened.size) throw new WorkspaceError(CHANGED);
      return bytes;
    } finally {
      await file.close();
    }
  }

  async function checkEditableTarget(chain) {
    await checkRoot();
    const current = await recheckIdentities(chain);
    checkOpenFile(chain.at(-1).stats, current.at(-1).stats);
    checkSingleLink(current.at(-1).stats);
    return current.at(-1);
  }

  async function checkEditSnapshot(chain, bytes) {
    try {
      const current = await checkEditableTarget(chain);
      const actual = await readFileSnapshot(current, () => checkEditableTarget(chain), true);
      if (!actual.equals(bytes)) throw new WorkspaceError(CHANGED);
    } catch (error) {
      await checkRoot();
      if (error.code === 'ENOENT' || error.code === 'ENOTDIR') throw new WorkspaceError(CHANGED);
      throw error;
    }
  }

  async function checkTemporary(temporary) {
    checkStagedFile(temporary, await inspect(temporary.path));
  }

  function checkRootSync() {
    if (revoked) throw new WorkspaceError(REVOKED, { revoked: true });
    try {
      for (const entry of rootChain) checkIdentity(entry, inspectSync(entry.source));
    } catch {
      revoked = true;
      throw new WorkspaceError(REVOKED, { revoked: true });
    }
  }

  function checkDirectoriesSync(directories) {
    checkRootSync();
    for (const entry of directories) checkIdentity(entry, inspectSync(entry.source));
  }

  function validateCommit(chain, temporary) {
    checkRootSync();
    try {
      checkStagedFile(temporary, inspectSync(temporary.path));
      for (const entry of chain) {
        const current = inspectSync(entry.source);
        checkIdentity(entry, current);
        if (entry === chain.at(-1)) {
          checkOpenFile(entry.stats, current.stats);
          checkSingleLink(current.stats);
        }
      }
    } catch (error) {
      if (error instanceof WorkspaceError) throw error;
      throw new WorkspaceError(CHANGED);
    }
  }

  function ownsTemporary(temporary, directories) {
    try {
      checkDirectoriesSync(directories);
      const current = inspectSync(temporary.path);
      return current.stats.isFile() && sameIdentity(temporary.stats, current.stats);
    } catch {
      // A vanished or redirected path cannot be cleaned up safely.
      return false;
    }
  }

  async function removeTemporary(temporary, directories, maxAttempts = 1) {
    for (let attempt = 1; ownsTemporary(temporary, directories); attempt += 1) {
      try {
        unlinkSync(temporary.path);
        return false;
      } catch (error) {
        if (attempt >= maxAttempts || !CLEANUP_RETRY_CODES.has(error.code)) return ownsTemporary(temporary, directories);
      }
      await delay(attempt * 10);
    }
    return false;
  }

  async function applyEdit(chain, bytes, replacement, { signal, beforeCommit } = {}) {
    signal?.throwIfAborted();
    const target = chain.at(-1);
    const key = WINDOWS ? target.path.toLowerCase() : target.path;
    if (activeEdits.has(key)) throw new WorkspaceError(CHANGED);
    activeEdits.add(key);
    const directories = chain.slice(0, -1);
    let temporary;
    try {
      await safeOperation(async () => {
        await checkEditSnapshot(chain, bytes);
        signal?.throwIfAborted();
        const path = join(dirname(target.path), `.harness-edit-${randomUUID()}.tmp`);
        const file = await open(path, 'wx', 0o600);
        try {
          temporary = { path, stats: await file.stat(STAT_OPTIONS) };
          await checkRoot();
          await recheckIdentities(directories);
          await checkTemporary(temporary);
          if (WINDOWS) {
            await auditWindowsMetadata(target.path, temporary.path, signal);
            await checkEditableTarget(chain);
            await checkTemporary(temporary);
          }
          signal?.throwIfAborted();
          await file.writeFile(replacement, { signal });
          if (!WINDOWS) await file.chmod(Number(target.stats.mode & 0o777n));
          await file.sync();
          temporary.stats = await file.stat(STAT_OPTIONS);
        } finally {
          await file.close();
        }
        await checkEditSnapshot(chain, bytes);
      }, UNWRITABLE);
      signal?.throwIfAborted();
      validateCommit(chain, temporary);
      beforeCommit?.();
      signal?.throwIfAborted();
      try {
        renameSync(temporary.path, target.path);
      } catch {
        await checkRoot();
        throw new WorkspaceError(UNWRITABLE);
      }
      temporary = undefined;
    } catch (error) {
      signal?.throwIfAborted();
      throw error;
    } finally {
      try {
        if (temporary) await removeTemporary(temporary, directories);
      } finally {
        activeEdits.delete(key);
      }
    }
  }

  async function applyCreate(directories, target, bytes, { signal, beforeCommit } = {}) {
    signal?.throwIfAborted();
    let temporary;
    let cleanupPending = false;
    try {
      await safeOperation(async () => {
        const path = join(dirname(target), `.harness-create-${randomUUID()}.tmp`);
        checkDirectoriesSync(directories);
        requireAbsent(target);
        signal?.throwIfAborted();
        const descriptor = openSync(path, 'wx', 0o600);
        try {
          temporary = { path, stats: fstatSync(descriptor, STAT_OPTIONS) };
          checkDirectoriesSync(directories);
          checkStagedFile(temporary, inspectSync(temporary.path));
          signal?.throwIfAborted();
          await writeStagedFile(descriptor, bytes, { signal });
          await syncStagedFile(descriptor);
          temporary.stats = fstatSync(descriptor, STAT_OPTIONS);
        } finally {
          closeSync(descriptor);
        }
      }, UNCREATABLE);
      signal?.throwIfAborted();
      beforeCommit?.();
      signal?.throwIfAborted();
      try {
        checkDirectoriesSync(directories);
        checkStagedFile(temporary, inspectSync(temporary.path));
        signal?.throwIfAborted();
        // A hard link publishes the staged bytes only if the destination is absent.
        linkSync(temporary.path, target);
      } catch (error) {
        if (error instanceof WorkspaceError) throw error;
        if (error.code === 'EEXIST') throw new WorkspaceError(OCCUPIED);
        throw new WorkspaceError(UNCREATABLE);
      }
    } catch (error) {
      signal?.throwIfAborted();
      throw error;
    } finally {
      if (temporary) cleanupPending = await removeTemporary(temporary, directories, 3);
    }
    return cleanupPending;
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
        const bytes = await readFileSnapshot(chain.at(-1), () => recheckOperation(ancestors, chain));
        return { path, text: decodeText(bytes) };
      });
    },

    async planEdit(path, before, after) {
      if (typeof before !== 'string' || !before || typeof after !== 'string' || before === after
        || [before, after].some((text) => text.length > MAX_TEXT_BYTES || Buffer.byteLength(text) > MAX_TEXT_BYTES
          || !text.isWellFormed() || UNSUPPORTED_TEXT.test(text))) {
        throw new WorkspaceError('Укажите исходный фрагмент и допустимый текст замены.');
      }
      return operate(path, false, async (_ancestors, chain) => {
        const bytes = await readFileSnapshot(chain.at(-1), () => checkEditableTarget(chain), true);
        const replacement = editBytes(bytes, before, after);
        return {
          path, before, after,
          async apply(options) {
            await applyEdit(chain, bytes, replacement, options);
            return { path };
          },
        };
      });
    },

    async planCreate(path, text) {
      if (typeof text === 'string' && (text.length > MAX_TEXT_BYTES || Buffer.byteLength(text) > MAX_TEXT_BYTES)) {
        throw new WorkspaceError(TEXT_LIMIT);
      }
      if (typeof text !== 'string' || !text.isWellFormed() || UNSUPPORTED_TEXT.test(text)) {
        throw new WorkspaceError('Укажите допустимый текст файла в UTF-8.');
      }
      const bytes = Buffer.from(text, 'utf8');
      const segments = relativeSegments(path, false);
      const name = segments.pop();
      return operate(segments.join('/'), true, async (ancestors, directories) => {
        const directory = directories.at(-1) ?? ancestors.at(-1);
        if (!directory.stats.isDirectory()) throw new WorkspaceError('Выберите существующую папку для нового файла.');
        const target = join(directory.path, name);
        requireAbsent(target);
        await recheckOperation(ancestors, directories);
        return {
          path, text,
          async apply(options) {
            const cleanupPending = await applyCreate(directories, target, bytes, options);
            return cleanupPending ? { path, cleanupPending } : { path };
          },
        };
      });
    },
  };
}
