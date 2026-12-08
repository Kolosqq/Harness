import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { link, mkdir, mkdtemp, readFile, readdir, rename, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import { createRequire, syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { openWorkspace, WorkspaceError } from '../lib/workspace.mjs';

const filesystem = createRequire(import.meta.url)('node:fs/promises');
const filesystemSync = createRequire(import.meta.url)('node:fs');
const WINDOWS = process.platform === 'win32';

async function fixture(t) {
  const temp = resolve(tmpdir());
  const directory = await mkdtemp(join(temp, 'harness-workspace-write-'));
  t.after(async () => {
    assert.equal(dirname(directory), temp);
    assert.match(basename(directory), /^harness-workspace-write-/u);
    await rm(directory, { recursive: true, force: true });
  });
  const root = join(directory, 'workspace');
  await mkdir(root);
  return { directory, root, workspace: await openWorkspace(root) };
}

test('plans without writing and applies the exact fragment with BOM and mixed newlines intact', async (t) => {
  const { root, workspace } = await fixture(t);
  const notes = join(root, 'notes');
  await mkdir(notes);
  const name = 'дневник [1] & $args.txt';
  const path = 'notes/' + name;
  const file = join(notes, name);
  const before = 'снег\r\nвчера';
  const after = 'дождь\r\nсегодня';
  const original = '\ufeffНачало\n' + before + '\r\nКонец\n';
  const updated = '\ufeffНачало\n' + after + '\r\nКонец\n';
  await writeFile(file, original);

  const plan = await workspace.planEdit(path, before, after);
  assert.deepEqual({ path: plan.path, before: plan.before, after: plan.after }, { path, before, after });
  assert.deepEqual(await readFile(file), Buffer.from(original));
  assert.deepEqual(await readdir(notes), [name]);
  let validated = 0;
  assert.deepEqual(await plan.apply({ beforeCommit() { validated += 1; } }), { path });
  assert.equal(validated, 1);
  assert.deepEqual(await readFile(file), Buffer.from(updated));
  assert.deepEqual(await readdir(notes), [name]);
  await assert.rejects(plan.apply(), { name: 'WorkspaceError', message: /изменилось/u });
});

test('rejects missing, ambiguous and unsafe fragments and keeps size limits in UTF-8 bytes', async (t) => {
  const { root, workspace } = await fixture(t);
  await writeFile(join(root, 'note.txt'), 'aaa\r\nпоследняя строка');
  await writeFile(join(root, 'full.txt'), 'x' + 'я'.repeat(32767) + 'q');
  await writeFile(join(root, 'large.txt'), 'x'.repeat(64 * 1024 + 1));
  await writeFile(join(root, 'bad.txt'), Buffer.from([0xc3, 0x28]));
  for (const [path, before, after] of [
    ['note.txt', 'aa', 'b'],
    ['note.txt', 'aaa\n', 'b'],
    ['note.txt', '', 'b'],
    ['note.txt', 'aaa', 'aaa'],
    ['note.txt', 'aaa', '\ufeffновый файл'],
    ['note.txt', 'aaa', '\u001b'],
    ['note.txt', 'aaa', '\ud800'],
    ['note.txt', 'aaa', 'я'.repeat(32769)],
    ['full.txt', 'x', 'xx'],
    ['large.txt', 'x', 'a'],
    ['bad.txt', '(', 'a'],
    ['missing.txt', 'x', 'a'],
    ['../outside.txt', 'x', 'a'],
    ['note.txt:stream', 'x', 'a'],
  ]) {
    await assert.rejects(workspace.planEdit(path, before, after), (error) =>
      error instanceof WorkspaceError && !error.message.includes(root), `${path}: ${before}`);
  }
  assert.deepEqual(await readdir(root), ['bad.txt', 'full.txt', 'large.txt', 'note.txt']);
  assert.equal(await readFile(join(root, 'note.txt'), 'utf8'), 'aaa\r\nпоследняя строка');
});

test('refuses a changed file, a new file at the same path, and a removed target', async (t) => {
  const { root, workspace } = await fixture(t);
  const file = join(root, 'note.txt');
  await writeFile(file, 'old');
  const changed = await workspace.planEdit('note.txt', 'old', 'new');
  await writeFile(file, 'changed');
  await assert.rejects(changed.apply(), { name: 'WorkspaceError', message: /изменилось/u });
  assert.equal(await readFile(file, 'utf8'), 'changed');

  const replaced = await workspace.planEdit('note.txt', 'changed', 'new');
  await rename(file, join(root, 'backup.txt'));
  await writeFile(file, 'changed');
  await assert.rejects(replaced.apply(), { name: 'WorkspaceError', message: /изменилось/u });
  assert.equal(await readFile(file, 'utf8'), 'changed');
  const removed = await workspace.planEdit('note.txt', 'changed', 'new');
  await unlink(file);
  await assert.rejects(removed.apply(), { name: 'WorkspaceError', message: /изменилось/u });
  assert.deepEqual(await readdir(root), ['backup.txt']);
});

test('rejects hard links and paths through junctions, including a directory replaced after planning', async (t) => {
  const { directory, root, workspace } = await fixture(t);
  const outside = join(directory, 'outside');
  const inside = join(root, 'inside');
  const linkType = process.platform === 'win32' ? 'junction' : 'dir';
  await mkdir(outside);
  await mkdir(inside);
  await writeFile(join(outside, 'note.txt'), 'original');
  await writeFile(join(inside, 'note.txt'), 'original');
  await link(join(outside, 'note.txt'), join(root, 'hard.txt'));
  await symlink(outside, join(root, 'bridge'), linkType);

  for (const path of ['bridge/note.txt', 'hard.txt']) {
    await assert.rejects(workspace.planEdit(path, 'original', 'changed'), { name: 'WorkspaceError', message: /ссылку/u });
  }
  const replaced = await workspace.planEdit('inside/note.txt', 'original', 'changed');
  const moved = join(root, 'moved');
  await rename(inside, moved);
  await symlink(outside, inside, linkType);
  await assert.rejects(replaced.apply(), { name: 'WorkspaceError', message: /ссылку/u });
  assert.equal(await readFile(join(outside, 'note.txt'), 'utf8'), 'original');
  assert.equal(await readFile(join(moved, 'note.txt'), 'utf8'), 'original');
});

test('cancels before staging or at the commit guard and cleans a rejected edit', async (t) => {
  const { root, workspace } = await fixture(t);
  const file = join(root, 'note.txt');
  await writeFile(file, 'old');
  const plan = await workspace.planEdit('note.txt', 'old', 'new');
  const reason = new Error('cancelled');
  await assert.rejects(plan.apply({ signal: AbortSignal.abort(reason) }), (error) => error === reason);
  const controller = new AbortController();
  await assert.rejects(plan.apply({
    signal: controller.signal,
    beforeCommit() { controller.abort(reason); },
  }), (error) => error === reason);
  const revoked = new WorkspaceError('Сеанс закончился.', { revoked: true });
  await assert.rejects(plan.apply({ beforeCommit() { throw revoked; } }), (error) => error === revoked);
  assert.equal(await readFile(file, 'utf8'), 'old');
  assert.deepEqual(await readdir(root), ['note.txt']);
  await plan.apply();
  assert.equal(await readFile(file, 'utf8'), 'new');
});

test('refuses to replace files with additional NTFS streams or custom ACLs', { skip: !WINDOWS }, async (t) => {
  const { root, workspace } = await fixture(t);
  const withStream = join(root, 'stream.txt');
  const withAcl = join(root, 'acl.txt');
  const stream = withStream + ':harness-test';
  await writeFile(withStream, 'old');
  await writeFile(stream, 'keep this stream');
  await writeFile(withAcl, 'old');
  execFileSync(join(process.env.SystemRoot, 'System32', 'icacls.exe'), [withAcl, '/inheritance:d']);

  for (const path of ['stream.txt', 'acl.txt']) {
    const plan = await workspace.planEdit(path, 'old', 'new');
    await assert.rejects(plan.apply(), { name: 'WorkspaceError', message: /сохранность атрибутов/u });
    assert.equal(await readFile(join(root, path), 'utf8'), 'old');
  }
  assert.equal(await readFile(stream, 'utf8'), 'keep this stream');
  assert.deepEqual(await readdir(root), ['acl.txt', 'stream.txt']);
});

test('rechecks content after staging and prevents concurrent commits to the same file', async (t) => {
  const { root, workspace } = await fixture(t);
  const file = join(root, 'note.txt');
  await writeFile(file, 'old');
  const first = await workspace.planEdit('note.txt', 'old', 'new');
  const secondWorkspace = await openWorkspace(root);
  const second = await secondWorkspace.planEdit('note.txt', 'old', 'other');
  const staged = Promise.withResolvers();
  const proceed = Promise.withResolvers();
  const open = filesystem.open;
  const instrumented = t.mock.method(filesystem, 'open', async (path, flags, mode) => {
    const handle = await open(path, flags, mode);
    if (flags === 'wx') {
      const close = handle.close.bind(handle);
      t.mock.method(handle, 'close', async () => {
        await close();
        staged.resolve();
        await proceed.promise;
      });
    }
    return handle;
  });
  syncBuiltinESMExports();
  const result = assert.rejects(first.apply(), { name: 'WorkspaceError', message: /изменилось/u });
  try {
    await Promise.race([staged.promise, result]);
    await assert.rejects(second.apply(), { name: 'WorkspaceError', message: /изменилось/u });
    await writeFile(file, 'other process changed the file');
  } finally {
    proceed.resolve();
    instrumented.mock.restore();
    syncBuiltinESMExports();
    await result;
  }
  assert.equal(await readFile(file, 'utf8'), 'other process changed the file');
  assert.deepEqual(await readdir(root), ['note.txt']);
});

test('detects a save immediately before the synchronous commit checks', async (t) => {
  const { root, workspace } = await fixture(t);
  const file = join(root, 'note.txt');
  await writeFile(file, 'old');
  const plan = await workspace.planEdit('note.txt', 'old', 'new');
  const stat = filesystemSync.lstatSync;
  let changed = false;
  const instrumented = t.mock.method(filesystemSync, 'lstatSync', (path, options) => {
    if (path === file && !changed) {
      changed = true;
      writeFileSync(file, 'saved between checks');
    }
    return stat(path, options);
  });
  syncBuiltinESMExports();
  try {
    await assert.rejects(plan.apply({ beforeCommit() { assert.fail('stale edit reached the commit guard'); } }),
      { name: 'WorkspaceError', message: /изменилось/u });
    assert(changed);
  } finally {
    instrumented.mock.restore();
    syncBuiltinESMExports();
  }
  assert.equal(await readFile(file, 'utf8'), 'saved between checks');
  assert.deepEqual(await readdir(root), ['note.txt']);
});
