import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rename, rm, symlink, utimes, writeFile } from 'node:fs/promises';
import { createRequire, syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { openWorkspace, WorkspaceError } from '../lib/workspace.mjs';

const filesystem = createRequire(import.meta.url)('node:fs/promises');

async function fixture(t) {
  const temp = resolve(tmpdir());
  const directory = await mkdtemp(join(temp, 'harness-workspace-test-'));
  t.after(async () => {
    assert.equal(dirname(directory), temp);
    assert.match(basename(directory), /^harness-workspace-test-/u);
    await rm(directory, { recursive: true, force: true });
  });
  const root = join(directory, 'workspace');
  await mkdir(root);
  return { root, directory };
}

function workspaceError({ revoked = false, hiddenPath = '', message } = {}) {
  return (error) => {
    assert(error instanceof WorkspaceError);
    assert.equal(error.code, 'HARNESS_WORKSPACE');
    assert.equal(error.revoked, revoked);
    if (hiddenPath) assert(!error.message.includes(hiddenPath));
    if (message) assert.match(error.message, message);
    return true;
  };
}

test('lists regular files and directories and reads UTF-8 text under relative paths', async (t) => {
  const { root } = await fixture(t);
  await mkdir(join(root, 'notes'));
  await writeFile(join(root, 'notes', 'дневник.txt'), '\ufeffПривет\tмир\r\n');
  await writeFile(join(root, 'index.txt'), '');
  const workspace = await openWorkspace(root);
  assert.equal(workspace.name, 'workspace');
  assert.deepEqual(await workspace.list(), {
    path: '', truncated: false,
    entries: [
      { name: 'notes', path: 'notes', kind: 'directory' },
      { name: 'index.txt', path: 'index.txt', kind: 'file' },
    ],
  });
  assert.deepEqual(await workspace.list('notes'), {
    path: 'notes', truncated: false,
    entries: [{ name: 'дневник.txt', path: 'notes/дневник.txt', kind: 'file' }],
  });
  assert.deepEqual(await workspace.read('notes/дневник.txt'), { path: 'notes/дневник.txt', text: 'Привет\tмир\r\n' });
  assert.deepEqual(await workspace.read('index.txt'), { path: 'index.txt', text: '' });
  await assert.rejects(workspace.read('missing.txt'), workspaceError({ hiddenPath: root }));
  await assert.rejects(workspace.read('notes'), workspaceError());
  assert.equal((await workspace.list()).entries.length, 2);
});

test('rejects traversal, Windows aliases and oversized relative paths', async (t) => {
  const { root } = await fixture(t);
  const workspace = await openWorkspace(root);
  for (const path of [
    '/absolute', '\\absolute', '\\\\host\\share', 'C:absolute', 'C:/absolute',
    '..', '../secret.txt', 'folder/../secret.txt', './file.txt', 'dir\\file.txt', 'dir//file.txt',
    'file.txt:stream', 'NUL.txt', 'COM¹.log', 'lpt9.backup', 'folder/CONIN$.log', 'AUX .txt',
    'file.txt ', 'file.txt.', 'bad\u0000name', 'a'.repeat(256), Array(6).fill('a'.repeat(200)).join('/'),
  ]) {
    const invalidPath = workspaceError({ hiddenPath: root, message: /относительный путь/iu });
    await assert.rejects(workspace.list(path), invalidPath, JSON.stringify(path));
    await assert.rejects(workspace.read(path), invalidPath, JSON.stringify(path));
  }
  await assert.rejects(openWorkspace('C:workspace'), workspaceError());
  await assert.rejects(openWorkspace('\\\\server\\share'), workspaceError());
});

test('omits and rejects junctions or directory symlinks including ancestors of a chosen root', async (t) => {
  const { directory, root } = await fixture(t);
  const outside = join(directory, 'outside');
  const inside = join(root, 'inside');
  const linkType = process.platform === 'win32' ? 'junction' : 'dir';
  await mkdir(outside);
  await mkdir(inside);
  await mkdir(join(outside, 'nested'));
  await writeFile(join(outside, 'secret.txt'), 'secret');
  await writeFile(join(inside, 'text.txt'), 'inside');
  await symlink(outside, join(root, 'escape'), linkType);
  await symlink(inside, join(root, 'alias'), linkType);

  const workspace = await openWorkspace(root);
  assert.deepEqual((await workspace.list()).entries, [{ name: 'inside', path: 'inside', kind: 'directory' }]);
  await assert.rejects(workspace.list('escape'), workspaceError({ hiddenPath: directory }));
  await assert.rejects(workspace.read('escape/secret.txt'), workspaceError({ hiddenPath: directory }));
  await assert.rejects(workspace.read('alias/text.txt'), workspaceError({ hiddenPath: directory }));
  await assert.rejects(openWorkspace(join(root, 'escape', 'nested')), workspaceError({ hiddenPath: directory }));
});

test('applies the 64 KiB text limit and rejects invalid UTF-8 and control bytes', async (t) => {
  const { root } = await fixture(t);
  await writeFile(join(root, 'bad-encoding.txt'), Buffer.from([0xc3, 0x28]));
  await writeFile(join(root, 'binary.txt'), Buffer.from([0x61, 0x00, 0x62]));
  await writeFile(join(root, 'control.txt'), 'escaped\u001b');
  await writeFile(join(root, 'at-limit.txt'), 'a'.repeat(64 * 1024));
  await writeFile(join(root, 'over-limit.txt'), 'a'.repeat(64 * 1024 + 1));
  const workspace = await openWorkspace(root);
  for (const path of ['bad-encoding.txt', 'binary.txt', 'control.txt', 'over-limit.txt']) {
    await assert.rejects(workspace.read(path), workspaceError({ hiddenPath: root }));
  }
  assert.equal((await workspace.read('at-limit.txt')).text.length, 64 * 1024);
});

test('limits directory results to 150 entries and reports truncation', async (t) => {
  const { root } = await fixture(t);
  await Promise.all(Array.from({ length: 151 }, (_, index) => writeFile(join(root, `${index}.txt`), '')));
  const workspace = await openWorkspace(root);
  const listing = await workspace.list();
  assert.equal(listing.entries.length, 150);
  assert.equal(listing.truncated, true);
  assert.equal(new Set(listing.entries.map(({ path }) => path)).size, 150);
});

test('discards a listing if an ancestor changes during enumeration and retries with fresh data', async (t) => {
  const { directory, root } = await fixture(t);
  await writeFile(join(root, 'note.txt'), 'workspace');
  const workspace = await openWorkspace(root);
  const original = filesystem.opendir;
  let sampled = false;
  const instrumented = t.mock.method(filesystem, 'opendir', async (path) => {
    const handle = await original(path);
    if (sampled) return handle;
    return {
      async read() {
        const entry = await handle.read();
        if (!entry || sampled) return entry;
        sampled = true;
        const older = new Date(Date.now() - 60_000);
        await utimes(directory, older, older);
        return { name: 'discarded.txt', isDirectory: () => false, isFile: () => true };
      },
      close: () => handle.close(),
    };
  });
  syncBuiltinESMExports();
  try {
    assert.deepEqual((await workspace.list()).entries, [{ name: 'note.txt', path: 'note.txt', kind: 'file' }]);
    assert(sampled);
    assert(instrumented.mock.callCount() >= 2);
  } finally {
    instrumented.mock.restore();
    syncBuiltinESMExports();
  }
});

test('bounds retries during repeated ancestor changes without persistently revoking the root', async (t) => {
  const { directory, root } = await fixture(t);
  await writeFile(join(root, 'note.txt'), 'workspace');
  const workspace = await openWorkspace(root);
  const original = filesystem.opendir;
  let revision = 0;
  const instrumented = t.mock.method(filesystem, 'opendir', async (path) => {
    revision += 1;
    const older = new Date(Date.now() - revision * 60_000);
    await utimes(directory, older, older);
    return original(path);
  });
  syncBuiltinESMExports();
  try {
    await assert.rejects(workspace.list(), workspaceError({ message: /изменилась|изменилось/iu }));
    assert.equal(instrumented.mock.callCount(), 4);
  } finally {
    instrumented.mock.restore();
    syncBuiltinESMExports();
  }
  assert.deepEqual((await workspace.list()).entries, [{ name: 'note.txt', path: 'note.txt', kind: 'file' }]);
});

test('revokes a selected root that is missing or replaced and requires a new selection', async (t) => {
  const { directory, root } = await fixture(t);
  await writeFile(join(root, 'note.txt'), 'original');
  const first = await openWorkspace(root);
  const second = await openWorkspace(root);
  const moved = join(directory, 'moved');
  await rename(root, moved);
  await assert.rejects(first.list(), workspaceError({ revoked: true, hiddenPath: root }));
  await mkdir(root);
  await writeFile(join(root, 'note.txt'), 'replacement');
  await assert.rejects(second.read('note.txt'), workspaceError({ revoked: true, hiddenPath: root }));
  const replacement = await openWorkspace(root);
  assert.equal((await replacement.read('note.txt')).text, 'replacement');

  await rename(root, join(directory, 'replacement'));
  await rename(moved, root);
  await assert.rejects(first.list(), workspaceError({ revoked: true }));
  await assert.rejects(second.list(), workspaceError({ revoked: true }));
  assert.equal((await (await openWorkspace(root)).read('note.txt')).text, 'original');
});
