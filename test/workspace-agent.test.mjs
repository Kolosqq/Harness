import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { openWorkspace, WorkspaceError } from '../lib/workspace.mjs';
import { startHarness } from '../server.mjs';

const model = 'fixture:latest';
const headers = { 'Content-Type': 'application/json' };
const task = { model, content: 'Look up the marker.' };

async function fixture(t, plan) {
  const directory = await mkdtemp(join(tmpdir(), 'harness-agent-'));
  const files = join(directory, 'files');
  await mkdir(files);
  await writeFile(join(files, 'note.txt'), 'The marker is ember-hill-298.');
  await writeFile(join(directory, 'outside.txt'), 'This file is outside the permission.');
  const workspace = await openWorkspace(files);
  const rounds = [];
  const engine = createServer(async (req, res) => {
    if (req.url === '/api/tags') return res.end(JSON.stringify({ models: [{ name: model }] }));
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const request = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    rounds.push(request);
    const message = plan(request);
    res.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
    res.end(JSON.stringify({ message: { role: 'assistant', ...message }, done: true }) + '\n');
  });
  engine.listen(0, '127.0.0.1');
  await once(engine, 'listening');
  const core = await startHarness({ port: 0, dataDirectory: join(directory, 'history'), ollamaPort: engine.address().port });
  t.after(async () => {
    await core.close();
    engine.closeAllConnections();
    await new Promise((done) => engine.close(done));
    await rm(directory, { recursive: true, force: true, maxRetries: 3 });
  });
  const post = (path, body) => fetch(core.origin + path, { method: 'POST', headers, body: JSON.stringify(body) });
  const createChat = async () => (await (await post('/api/chats', {})).json()).chat.id;
  const generate = (id, token, override) => post(`/api/chats/${id}/generate`, {
    ...task, ...override, workspaceGrant: token,
  });
  return { core, workspace, rounds, createChat, generate, filePath: join(files, 'note.txt') };
}

function call(name, path) {
  return { content: '', tool_calls: [{ function: { name, arguments: { path } } }] };
}

async function events(response) {
  return (await response.text()).trim().split('\n').map(JSON.parse);
}

test('uses a one-task grant bound to its chat and records the reads without storing result bytes in the log', async (t) => {
  const { core, workspace, rounds, createChat, generate } = await fixture(t, (request) => {
    const prior = request.messages.filter((message) => message.role === 'tool').at(-1);
    return prior ? { content: 'Found ember-hill-298.' } : call('read_workspace', 'note.txt');
  });
  const main = await createChat();
  const other = await createChat();
  const { token } = core.grantWorkspace(main, workspace, task);
  assert.equal((await generate(other, token)).status, 403);
  assert.equal((await generate(main, token, { content: 'A different request.' })).status, 403);
  assert.equal((await generate(main, token, { model: 'other:latest' })).status, 403);
  assert.equal((await generate(main, token, { attachment: { path: 'note.txt', text: 'Different context.' } })).status, 403);
  assert.equal(rounds.length, 0);
  const output = await events(await generate(main, token));
  assert.ok(output.some((entry) => entry.type === 'tool' && entry.path === 'note.txt' && entry.status === 'complete'));
  assert.ok(output.some((entry) => entry.type === 'delta' && entry.content.includes('ember-hill-298')));
  assert.equal(output.at(-1).type, 'done');
  assert.equal((await generate(main, token)).status, 403);
  const revoked = core.grantWorkspace(main, workspace, task);
  core.revokeWorkspaceGrant(revoked.token);
  assert.equal((await generate(main, revoked.token)).status, 403);
  assert.deepEqual(rounds[0].tools.map((tool) => tool.function.name), ['list_workspace', 'read_workspace']);
  const delivered = rounds[1].messages.at(-1);
  assert.equal(delivered.tool_name, 'read_workspace');
  assert.match(delivered.content, /ember-hill-298/);
  const saved = (await (await fetch(core.origin + '/api/chats/' + main)).json()).chat;
  assert.ok(saved.messages[1].tools.some((entry) => entry.name === 'read_workspace' && entry.status === 'complete'));
  assert.ok(saved.messages[1].tools.every((entry) => !Object.hasOwn(entry, 'content')));
});

test('refuses a model path outside the workspace and preserves ordinary chat without tools', async (t) => {
  const { core, workspace, rounds, createChat, generate } = await fixture(t, (request) => {
    if (!request.tools?.length) return { content: 'Normal response.' };
    if (request.messages.at(-1).role === 'tool') return { content: 'Access was refused.' };
    return call('read_workspace', '../outside.txt');
  });
  const id = await createChat();
  const { token } = core.grantWorkspace(id, workspace, task);
  const output = await events(await generate(id, token));
  assert.ok(output.some((entry) => entry.type === 'tool' && entry.status === 'error'));
  assert.ok(!JSON.stringify(rounds).includes('This file is outside the permission.'));
  await events(await generate(id));
  assert.equal(rounds.at(-1).tools, undefined);
});

test('bounds repeated tool calls to the task budget', async (t) => {
  const { core, workspace, rounds, createChat, generate } = await fixture(t, (request) => request.tools?.length
    ? call('list_workspace', '') : { content: 'I reached the task limit.' });
  const id = await createChat();
  const { token } = core.grantWorkspace(id, workspace, task);
  const output = await events(await generate(id, token));
  assert.ok(rounds.length <= 4);
  assert.ok(rounds.at(-1).tools === undefined || rounds.at(-1).tools.length === 0);
  assert.equal(output.at(-1).type, 'done');
});

test('does not persist an unverified path returned by the model', async (t) => {
  const secret = 'sensitive-missing-file-token';
  const { core, workspace, createChat, generate } = await fixture(t, ({ messages }) =>
    messages.at(-1).role === 'tool' ? { content: 'File not found.' } : call('read_workspace', secret));
  const id = await createChat();
  const { token } = core.grantWorkspace(id, workspace, task);
  const output = await events(await generate(id, token));
  assert.ok(output.some((event) => event.type === 'tool' && event.status === 'error'));
  assert.ok(!JSON.stringify(output).includes(secret));
  assert.ok(!(await (await fetch(core.origin + '/api/chats/' + id)).text()).includes(secret));
});

test('stopping a stalled file read releases the task and ignores its late result', async (t) => {
  const { core, workspace, createChat, generate } = await fixture(t, ({ tools }) =>
    tools?.length ? call('read_workspace', 'note.txt') : { content: 'Ordinary chat.' });
  let started, finishRead;
  const began = new Promise((resolve) => { started = resolve; });
  const pending = new Promise((resolve) => { finishRead = resolve; });
  const id = await createChat();
  const { token } = core.grantWorkspace(id, { ...workspace, read() { started(); return pending; } }, task);
  const stream = await generate(id, token);
  await began;
  try {
    await stream.body.cancel();
    let next;
    for (let i = 0; i < 50; i += 1) {
      next = await generate(id);
      if (next.status !== 409) break;
      await next.arrayBuffer();
      await delay(20);
    }
    assert.equal(next.status, 200);
    assert.equal((await events(next)).at(-1).type, 'done');
  } finally {
    finishRead({ path: 'note.txt', text: 'late result' });
  }
  const history = (await (await fetch(core.origin + '/api/chats/' + id)).json()).chat;
  assert.equal(history.messages[1].tools[0].status, 'interrupted');
  assert.ok(!JSON.stringify(history).includes('late result'));
});

test('records a confirmed edit and leaves the file intact after a refusal', async (t) => {
  const replacement = { path: 'note.txt', before: 'ember-hill-298', after: 'cedar-lake-517' };
  const { core, workspace, createChat, generate, filePath, rounds } = await fixture(t, ({ messages }) =>
    messages.at(-1).role === 'tool' ? { content: 'Reported.' } : {
      tool_calls: [{ function: { name: 'edit_workspace', arguments: replacement } }],
    });
  const id = await createChat();
  let decisions = 0;
  const edit = async (path, before, after, signal) => {
    decisions++;
    if (decisions === 1) throw Object.assign(new WorkspaceError('Пользователь отклонил правку.'), { writeDeclined: true });
    const plan = await workspace.planEdit(path, before, after);
    await plan.apply({ signal });
  };
  const grant = () => core.grantWorkspace(id, { ...workspace, edit }, task).token;
  const declined = await events(await generate(id, grant()));
  assert.ok(declined.some((event) => event.name === 'edit_workspace' && event.status === 'error'));
  assert.ok(!rounds.at(-1).tools.some((tool) => tool.function.name === 'edit_workspace'));
  assert.equal(await readFile(filePath, 'utf8'), 'The marker is ember-hill-298.');
  const applied = await events(await generate(id, grant()));
  assert.ok(applied.some((event) => event.name === 'edit_workspace' && event.path === 'note.txt' && event.status === 'complete'));
  assert.equal(await readFile(filePath, 'utf8'), 'The marker is cedar-lake-517.');
});

test('creates only with a write capability and cannot use creation to replace an existing file', async (t) => {
  const request = { path: 'new.txt', text: 'New note\n' };
  const { core, workspace, createChat, generate } = await fixture(t, ({ messages }) =>
    messages.at(-1).role === 'tool' ? { content: 'Reported.' } : {
      tool_calls: [{ function: { name: 'create_workspace_file', arguments: request } }],
    });
  const id = await createChat();
  const readOnly = core.grantWorkspace(id, workspace, task).token;
  const denied = await events(await generate(id, readOnly));
  assert.ok(denied.some((event) => event.type === 'tool' && event.status === 'error'));
  await assert.rejects(() => workspace.read('new.txt'));
  const create = async (path, text, signal) => {
    const plan = await workspace.planCreate(path, text);
    await plan.apply({ signal });
  };
  const grant = () => core.grantWorkspace(id, { ...workspace, create }, task).token;
  const applied = await events(await generate(id, grant()));
  assert.ok(applied.some((event) => event.name === 'create_workspace_file' && event.path === 'new.txt' && event.status === 'complete'));
  assert.equal((await workspace.read('new.txt')).text, request.text);
  request.text = 'Do not replace the first version.';
  const conflict = await events(await generate(id, grant()));
  assert.ok(conflict.some((event) => event.name === 'create_workspace_file' && event.status === 'error'));
  assert.equal((await workspace.read('new.txt')).text, 'New note\n');
});

test('runs a project check by the registered ID and records a failed check result', async (t) => {
  let requested = 'arbitrary-check';
  let runs = 0;
  const { core, workspace, createChat, generate } = await fixture(t, ({ messages }) =>
    messages.at(-1).role === 'tool' ? { content: 'Reported.' } : {
      tool_calls: [{ function: { name: 'run_project_check', arguments: { id: requested } } }],
    });
  const projectChecks = {
    available: true,
    list() { return [{ id: 'syntax', kind: 'javascript_syntax', path: 'note.txt' }]; },
    async run() { runs++; return { ok: false, diagnostics: [{ line: 1, column: 7 }] }; },
  };
  const id = await createChat();
  const grant = () => core.grantWorkspace(id, { ...workspace, projectChecks }, task).token;
  const denied = await events(await generate(id, grant()));
  assert.ok(denied.some((event) => event.name === 'run_project_check' && event.status === 'error'));
  assert.equal(runs, 0);
  requested = 'syntax';
  const checked = await events(await generate(id, grant()));
  assert.ok(checked.some((event) => event.name === 'run_project_check' && event.path === 'note.txt' && event.status === 'check_failed'));
  assert.equal(runs, 1);
});
