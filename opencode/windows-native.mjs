import { execFile } from 'node:child_process';
import { mkdtemp, rm, rmdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const SOURCE = fileURLToPath(new URL('./windows-helper.cs', import.meta.url));
const EXEC_OPTIONS = { shell: false, windowsHide: true, encoding: 'utf8', maxBuffer: 128 * 1024 };

export function createWindowsNative() {
  const lifetime = new AbortController();
  const pending = new Set();
  let build;

  async function compile() {
    const system = process.env.SystemRoot;
    if (!system || !isAbsolute(system)) throw new Error('Не удалось определить каталог Windows.');
    const compiler = join(system, 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe');
    const directory = await mkdtemp(join(tmpdir(), 'harness-window-tools-'));
    const binary = join(directory, 'windows.exe');
    try {
      await exec(compiler, ['/nologo', '/noconfig', '/target:exe', '/platform:anycpu', '/optimize+',
        '/reference:System.Web.Extensions.dll', `/out:${binary}`, SOURCE], {
        ...EXEC_OPTIONS, signal: lifetime.signal, timeout: 20_000,
      });
      return { directory, binary };
    } catch (error) {
      await remove(directory, binary);
      lifetime.signal.throwIfAborted();
      throw new Error('Не удалось собрать помощник Windows. Проверьте наличие .NET Framework 4.x.', { cause: error });
    }
  }

  async function remove(directory, binary) {
    await rm(binary, { force: true, maxRetries: 2 }).catch(() => {});
    await rmdir(directory).catch(() => {});
  }

  async function invoke(args, signal) {
    const combined = AbortSignal.any([lifetime.signal, signal]);
    combined.throwIfAborted();
    build ??= compile().catch((error) => {
      build = undefined;
      throw error;
    });
    const { binary } = await build;
    combined.throwIfAborted();
    const run = exec(binary, args, { ...EXEC_OPTIONS, signal: combined, timeout: 5000 });
    pending.add(run);
    try {
      const { stdout } = await run;
      return JSON.parse(stdout);
    } catch (error) {
      combined.throwIfAborted();
      throw new Error('Помощник Windows не смог выполнить операцию с окном.', { cause: error });
    } finally {
      pending.delete(run);
    }
  }

  return {
    list: (signal) => invoke(['list'], signal),
    activate: (target, signal) => invoke(['activate', target.hwnd, String(target.pid), target.identity], signal),
    async close() {
      lifetime.abort();
      await Promise.allSettled(pending);
      const files = await build?.catch(() => null);
      if (files) await remove(files.directory, files.binary);
    },
  };
}
