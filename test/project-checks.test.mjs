import assert from 'node:assert/strict';
import { access, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { loadProjectChecks } from '../lib/project-checks.mjs';
import { openWorkspace, WorkspaceError } from '../lib/workspace.mjs';

const CONFIG_PATH = '.harness-checks.json';
const javascript = { id: 'app', kind: 'javascript_syntax', path: 'source.mjs' };
const json = { id: 'data-json', kind: 'json_syntax', path: 'data.json' };

async function fixture(t) {
  const temp = resolve(tmpdir());
  const directory = await mkdtemp(join(temp, 'harness-project-checks-test-'));
  t.after(async () => {
    assert.equal(dirname(directory), temp);
    assert.match(basename(directory), /^harness-project-checks-test-/u);
    await rm(directory, { recursive: true, force: true });
  });
  const root = join(directory, 'workspace');
  await mkdir(root);
  async function write(path, content) {
    await writeFile(join(root, path), content);
  }
  return { directory, root, write, workspace: await openWorkspace(root) };
}

test('parses valid JavaScript and JSON without executing project code or resolving imports', async (t) => {
  const { root, workspace, write } = await fixture(t);
  const output = join(root, 'execution-marker');
  await write(CONFIG_PATH, JSON.stringify({ checks: [javascript, json] }));
  await write(javascript.path, '#!/usr/bin/env node\n'
    + `import { writeFileSync } from 'node:fs';\nwriteFileSync(${JSON.stringify(output)}, 'executed');\n`
    + `await import('./unavailable.js');\nthrow new Error('executed');\n`);
  await write(json.path, '{"value":"текст","flags":[true,null]}\n');

  const checks = await loadProjectChecks(workspace);
  assert.deepEqual(checks.checks, [javascript, json]);
  assert.deepEqual(await checks.run(javascript.id), { ok: true });
  assert.deepEqual(await checks.run(json.id), { ok: true });
  await assert.rejects(access(output), { code: 'ENOENT' });
});

test('returns bounded syntax diagnostics without quoting source and reads updated files', async (t) => {
  const { workspace, write } = await fixture(t);
  await write(CONFIG_PATH, JSON.stringify({ checks: [javascript, json] }));
  await write(javascript.path, '\nconst evidencePrivateSecret = ;\n');
  await write(json.path, '{"evidencePrivateSecret":"hidden",}');

  const checks = await loadProjectChecks(workspace);
  assert.deepEqual(await checks.run(javascript.id), {
    ok: false, diagnostics: [{ line: 2, column: 31 }], truncated: false,
  });
  assert.deepEqual(await checks.run(json.id), { ok: false, diagnostics: [], truncated: false });

  await write(javascript.path, 'const token: string = "typescript";');
  assert.equal((await checks.run(javascript.id)).ok, false);
  await write(javascript.path, 'const token = "javascript";');
  assert.deepEqual(await checks.run(javascript.id), { ok: true });
  await write(json.path, '"primitive"');
  assert.deepEqual(await checks.run(json.id), { ok: true });
});

test('uses module grammar for .mjs, a CommonJS wrapper for .cjs, and accepts either for .js', async (t) => {
  const { workspace, write } = await fixture(t);
  const script = { ...javascript, id: 'script', path: 'source.cjs' };
  const either = { ...javascript, id: 'either', path: 'source.js' };
  await write(CONFIG_PATH, JSON.stringify({ checks: [javascript, script, either] }));
  const checks = await loadProjectChecks(workspace);
  const moduleSource = 'export const value = await Promise.resolve(1);';
  const scriptSource = 'var private = 1;';

  await write(javascript.path, scriptSource);
  await write(script.path, moduleSource);
  await write(either.path, moduleSource);
  assert.equal((await checks.run(javascript.id)).ok, false);
  assert.equal((await checks.run(script.id)).ok, false);
  assert.deepEqual(await checks.run(either.id), { ok: true });

  await write(either.path, scriptSource);
  await write(script.path, scriptSource);
  assert.deepEqual(await checks.run(either.id), { ok: true });
  assert.deepEqual(await checks.run(script.id), { ok: true });
  await write(script.path, '#!/usr/bin/env node\nvoid new.target; return;');
  assert.deepEqual(await checks.run(script.id), { ok: true });
  await write(script.path, 'const module = 1;');
  assert.deepEqual((await checks.run(script.id)).diagnostics, [{ line: 1, column: 7 }]);
});

test('captures an immutable allowlist and does not resolve unlisted identifiers as paths', async (t) => {
  const { workspace, write } = await fixture(t);
  await write(CONFIG_PATH, JSON.stringify({ checks: [javascript] }));
  await write(javascript.path, 'const allowed = true;');
  await write(json.path, '{"ignored":true}');
  const read = t.mock.method(workspace, 'read');
  const checks = await loadProjectChecks(workspace);
  assert(Object.isFrozen(checks));
  assert(Object.isFrozen(checks.checks));
  assert(Object.isFrozen(checks.checks[0]));
  await write(CONFIG_PATH, JSON.stringify({ checks: [{ ...json, id: javascript.id }, json] }));

  await assert.rejects(checks.run(json.id), WorkspaceError);
  await assert.rejects(checks.run(javascript.path), WorkspaceError);
  await assert.rejects(checks.run('constructor'), WorkspaceError);
  assert.deepEqual(read.mock.calls.map(({ arguments: args }) => args), [[CONFIG_PATH]]);
  assert.deepEqual(await checks.run(javascript.id), { ok: true });
  assert.deepEqual(read.mock.calls.map(({ arguments: args }) => args), [[CONFIG_PATH], [javascript.path]]);
  assert.deepEqual((await loadProjectChecks(workspace)).checks, [{ ...json, id: javascript.id }, json]);
});

test('rejects invalid configuration and accepts up to twelve unique identifiers', async (t) => {
  const { workspace, write } = await fixture(t);
  const twelve = Array.from({ length: 12 }, (_, index) => ({ ...json, id: `check_${index}` }));
  for (const invalid of [
    null, [], {}, { checks: null }, { checks: [], commands: [] }, { checks: [javascript, javascript] },
    { checks: [...twelve, { ...json, id: 'extra' }] }, { checks: [null] },
    { checks: [{ ...javascript, id: 'UPPERCASE' }] }, { checks: [{ ...javascript, id: 'check\n' }] },
    { checks: [{ ...javascript, id: '' }] }, { checks: [{ ...javascript, id: 'a'.repeat(41) }] },
    { checks: [{ ...javascript, id: 123 }] }, { checks: [{ ...javascript, kind: 'shell' }] },
    { checks: [{ id: 'app', kind: javascript.kind }] }, { checks: [{ ...javascript, path: '/absolute' }] },
    { checks: [{ ...javascript, path: '../outside.js' }] }, { checks: [{ ...javascript, path: 'in/../source.js' }] },
    { checks: [{ ...javascript, path: 'file.js:stream' }] }, { checks: [{ ...javascript, path: 'CON.js' }] },
    { checks: [{ ...javascript, command: 'node' }] },
  ]) {
    await write(CONFIG_PATH, JSON.stringify(invalid));
    await assert.rejects(loadProjectChecks(workspace), { name: 'WorkspaceError', message: /недопустимый формат/u });
  }
  await write(CONFIG_PATH, JSON.stringify({ checks: twelve }));
  assert.deepEqual((await loadProjectChecks(workspace)).checks, twelve);
});

test('fails closed for absent, malformed, non-UTF-8, or oversized configuration and refuses unsafe file reads', async (t) => {
  const { directory, root, workspace, write } = await fixture(t);
  await assert.rejects(loadProjectChecks(workspace), WorkspaceError);
  for (const invalid of ['{"checks":[],}', Buffer.from([0xff]), ' '.repeat(64 * 1024 + 1)]) {
    await write(CONFIG_PATH, invalid);
    await assert.rejects(loadProjectChecks(workspace), WorkspaceError);
  }
  await write(CONFIG_PATH, JSON.stringify({ checks: [{ ...javascript, path: 'outside/source.mjs' }, json] }));
  const outside = join(directory, 'outside');
  await mkdir(outside);
  await writeFile(join(outside, 'source.mjs'), 'export const outside = true;');
  await symlink(outside, join(root, 'outside'), process.platform === 'win32' ? 'junction' : 'dir');
  await write(json.path, Buffer.from([0xff]));
  const checks = await loadProjectChecks(workspace);
  await assert.rejects(checks.run(javascript.id), WorkspaceError);
  await assert.rejects(checks.run(json.id), WorkspaceError);
});

test('observes cancellation before reading and after a pending read', async (t) => {
  const controller = new AbortController();
  const stop = new Error('cancelled');
  const read = t.mock.fn(async (path) => {
    if (path === CONFIG_PATH) return { path, text: JSON.stringify({ checks: [javascript] }) };
    controller.abort(stop);
    return { path, text: 'const check = true;' };
  });
  const checks = await loadProjectChecks({ read });
  await assert.rejects(checks.run(javascript.id, controller.signal), (error) => error === stop);
  await assert.rejects(checks.run(javascript.id, controller.signal), (error) => error === stop);
  assert.equal(read.mock.callCount(), 2);
});
