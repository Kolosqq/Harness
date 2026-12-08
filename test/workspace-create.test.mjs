import assert from 'node:assert/strict';
import { readdirSync, renameSync, symlinkSync, writeFileSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, readdir, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { createRequire, syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { openWorkspace, WorkspaceError } from '../lib/workspace.mjs';

const filesystem = createRequire(import.meta.url)('node:fs');
const LINK_TYPE = process.platform === 'win32' ? 'junction' : 'dir';
const OCCUPIED = { name: 'WorkspaceError', message: /уже существует/u };

async function fixture(t) {
  const temp = resolve(tmpdir());
  const directory = await mkdtemp(join(temp, 'harness-workspace-create-'));
  t.after(async () => {
    assert.equal(dirname(directory), temp);
    assert.match(basename(directory), /^harness-workspace-create-/u);
    await rm(directory, { recursive: true, force: true });
  });
  const root = join(directory, 'workspace');
  await mkdir(root);
  return { directory, root, workspace: await openWorkspace(root) };
}

test('plans without writing and creates exact UTF-8 bytes in an existing directory', async (t) => {
  const { root, workspace } = await fixture(t);
  const notes = join(root, 'notes');
  await mkdir(notes);
  const name = 'дневник [1] & $args.txt';
  const path = 'notes/' + name;
  const text = '\ufeffНачало\r\nснег\n🎄\t';
  const plan = await workspace.planCreate(path, text);
  assert.deepEqual({ path: plan.path, text: plan.text }, { path, text });
  assert.deepEqual(await readdir(notes), []);
  let checked = 0;
  assert.deepEqual(await plan.apply({ beforeCommit() { checked += 1; } }), { path });
  assert.equal(checked, 1);
  assert.deepEqual(await readFile(join(notes, name)), Buffer.from(text));
  assert.deepEqual(await readdir(notes), [name]);
  await assert.rejects(plan.apply(), OCCUPIED);
});

test('validates the whole path and the text byte limit and permits empty text', async (t) => {
  const { root, workspace } = await fixture(t);
  await writeFile(join(root, 'existing.txt'), 'existing');
  await mkdir(join(root, 'directory'));
  for (const path of ['existing.txt', 'directory']) await assert.rejects(workspace.planCreate(path, ''), OCCUPIED);
  for (const path of ['', 'missing/new.txt', 'existing.txt/new.txt', '../outside.txt', 'C:/new.txt',
    'directory\\new.txt', 'directory/../new.txt', 'directory//new.txt', 'new.txt:stream', 'NUL.txt', 'name.',
    'new\ud800.txt', 'directory/\udc00.txt']) {
    await assert.rejects(workspace.planCreate(path, ''), (error) =>
      error instanceof WorkspaceError && !error.message.includes(root), path);
  }
  for (const text of [null, '\u001b', '\ud800', 'я'.repeat(32769)]) {
    await assert.rejects(workspace.planCreate('new.txt', text), WorkspaceError);
  }
  const empty = await workspace.planCreate('empty.txt', '');
  await empty.apply();
  assert.equal((await readFile(join(root, 'empty.txt'))).length, 0);
  const maximum = await workspace.planCreate('maximum.txt', 'я'.repeat(32768));
  await maximum.apply();
  assert.equal((await readFile(join(root, 'maximum.txt'))).length, 64 * 1024);
  assert.deepEqual(await readdir(root), ['directory', 'empty.txt', 'existing.txt', 'maximum.txt']);
});

test('leaves a stale or concurrently created target intact', async (t) => {
  const { root, workspace } = await fixture(t);
  const target = join(root, 'target.txt');
  const stale = await workspace.planCreate('target.txt', 'proposed');
  await writeFile(target, 'first writer');
  await assert.rejects(stale.apply(), OCCUPIED);
  assert.equal(await readFile(target, 'utf8'), 'first writer');

  const next = join(root, 'race.txt');
  const concurrent = await workspace.planCreate('race.txt', 'proposed');
  await assert.rejects(concurrent.apply({ beforeCommit() { writeFileSync(next, 'concurrent writer'); } }), OCCUPIED);
  assert.equal(await readFile(next, 'utf8'), 'concurrent writer');
  assert.deepEqual(await readdir(root), ['race.txt', 'target.txt']);
});

test('publishes exactly one of two plans for the same target', async (t) => {
  const { root, workspace } = await fixture(t);
  const another = await openWorkspace(root);
  const [one, two] = await Promise.all([
    workspace.planCreate('same.txt', 'one'),
    another.planCreate('same.txt', 'two'),
  ]);
  const results = await Promise.allSettled([one.apply(), two.apply()]);
  const winner = results.findIndex(({ status }) => status === 'fulfilled');
  assert.notEqual(winner, -1);
  assert.deepEqual(results[winner].value, { path: 'same.txt' });
  const loser = results[1 - winner];
  assert.equal(loser.status, 'rejected');
  assert(loser.reason instanceof WorkspaceError);
  assert.match(loser.reason.message, OCCUPIED.message);
  assert.equal(await readFile(join(root, 'same.txt'), 'utf8'), [one, two][winner].text);
  assert.deepEqual(await readdir(root), ['same.txt']);
});

test('honors cancellation and a revoked grant before publication and cleans staging', async (t) => {
  const { root, workspace } = await fixture(t);
  const plan = await workspace.planCreate('note.txt', 'new');
  const reason = new Error('cancelled');
  await assert.rejects(plan.apply({ signal: AbortSignal.abort(reason) }), (error) => error === reason);
  const controller = new AbortController();
  await assert.rejects(plan.apply({
    signal: controller.signal,
    beforeCommit() { controller.abort(reason); },
  }), (error) => error === reason);
  const revoked = new WorkspaceError('Разрешение отозвано.', { revoked: true });
  await assert.rejects(plan.apply({ beforeCommit() { throw revoked; } }), (error) => error === revoked);
  assert.deepEqual(await readdir(root), []);
  await plan.apply();
  assert.equal(await readFile(join(root, 'note.txt'), 'utf8'), 'new');
});

test('refuses external junctions and a directory replaced immediately before publication', async (t) => {
  const { directory, root, workspace } = await fixture(t);
  const outside = join(directory, 'outside');
  const inside = join(root, 'inside');
  await mkdir(outside);
  await mkdir(inside);
  await writeFile(join(outside, 'keep.txt'), 'original');
  await symlink(outside, join(root, 'bridge'), LINK_TYPE);
  await assert.rejects(workspace.planCreate('bridge/new.txt', 'new'), { name: 'WorkspaceError', message: /ссылку/u });

  const moved = join(root, 'moved');
  const plan = await workspace.planCreate('inside/new.txt', 'new');
  await assert.rejects(plan.apply({ beforeCommit() {
    renameSync(inside, moved);
    symlinkSync(outside, inside, LINK_TYPE);
  } }), { name: 'WorkspaceError', message: /ссылку/u });
  assert.deepEqual(await readdir(outside), ['keep.txt']);
  assert.equal(await readFile(join(outside, 'keep.txt'), 'utf8'), 'original');
  assert.equal((await readdir(moved)).includes('new.txt'), false);
});

test('revokes access when the workspace root is replaced after planning', async (t) => {
  const { directory, root, workspace } = await fixture(t);
  const plan = await workspace.planCreate('new.txt', 'new');
  const moved = join(directory, 'moved');
  await rename(root, moved);
  await mkdir(root);
  await assert.rejects(plan.apply(), { name: 'WorkspaceError', revoked: true });
  assert.deepEqual(await readdir(root), []);
  assert.deepEqual(await readdir(moved), []);
});

test('only cleans its own staging file', async (t) => {
  const { root, workspace } = await fixture(t);
  const plan = await workspace.planCreate('new.txt', 'new');
  let staged;
  await assert.rejects(plan.apply({ beforeCommit() {
    const [name] = readdirSync(root);
    assert.match(name, /^\.harness-create-.*\.tmp$/u);
    staged = join(root, name);
    renameSync(staged, join(root, 'moved.txt'));
    writeFileSync(staged, 'other file');
  } }), { name: 'WorkspaceError', message: /изменилось/u });
  assert.equal(await readFile(staged, 'utf8'), 'other file');
  assert.equal(await readFile(join(root, 'moved.txt'), 'utf8'), 'new');
  assert.equal((await readdir(root)).includes('new.txt'), false);
});

test('fails safely when hard links are unavailable and reports success despite cleanup failure', async (t) => {
  const { root, workspace } = await fixture(t);
  const plan = await workspace.planCreate('new.txt', 'new');
  const publish = t.mock.method(filesystem, 'linkSync', () => { throw Object.assign(new Error('unsupported'), { code: 'ENOTSUP' }); });
  syncBuiltinESMExports();
  try {
    await assert.rejects(plan.apply(), { name: 'WorkspaceError', message: /безопасно создать/u });
    assert.deepEqual(await readdir(root), []);
  } finally {
    publish.mock.restore();
    syncBuiltinESMExports();
  }

  const cleanup = t.mock.method(filesystem, 'unlinkSync', () => { throw Object.assign(new Error('file busy'), { code: 'EPERM' }); });
  syncBuiltinESMExports();
  try {
    assert.deepEqual(await plan.apply(), { path: 'new.txt', cleanupPending: true });
    assert.equal(cleanup.mock.callCount(), 3);
  } finally {
    cleanup.mock.restore();
    syncBuiltinESMExports();
  }
  assert.equal(await readFile(join(root, 'new.txt'), 'utf8'), 'new');
});

test('retries transient cleanup without cancelling a published result', async (t) => {
  const { root, workspace } = await fixture(t);
  const plan = await workspace.planCreate('new.txt', 'new');
  const controller = new AbortController();
  const unlink = filesystem.unlinkSync;
  const cleanup = t.mock.method(filesystem, 'unlinkSync', (path) => {
    if (!controller.signal.aborted) {
      controller.abort();
      throw Object.assign(new Error('file busy'), { code: 'EBUSY' });
    }
    unlink(path);
  });
  syncBuiltinESMExports();
  try {
    assert.deepEqual(await plan.apply({ signal: controller.signal }), { path: 'new.txt' });
    assert.equal(cleanup.mock.callCount(), 2);
  } finally {
    cleanup.mock.restore();
    syncBuiltinESMExports();
  }
  assert.equal(await readFile(join(root, 'new.txt'), 'utf8'), 'new');
  assert.deepEqual(await readdir(root), ['new.txt']);
});
