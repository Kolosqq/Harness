import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const host = '127.0.0.1';
const executable = resolve(process.argv[2] ?? 'dist/win-unpacked/Harness.exe');
const args = basename(executable).toLowerCase() === 'electron.exe' ? [resolve('.')] : [];
const artifacts = await mkdtemp(join(tmpdir(), 'harness-desktop-'));
const workspace = join(artifacts, 'workspace');
const originalText = 'Local test note. The calibration code is 42719.';
const agentMarker = 'bronze meadow 92361';
const declineEdit = process.env.HARNESS_DESKTOP_TEST_DECLINE === '1';
const editFile = join(workspace, 'notes', 'edit.txt');
const oldFragment = 'release = "draft"';
const newFragment = 'release = "ready"';
const createdPath = 'notes/new.txt';
const createdText = 'Created by the local agent.';
await mkdir(join(workspace, 'notes'), { recursive: true });
await writeFile(join(workspace, 'notes', 'fixture.txt'), originalText);
await writeFile(join(workspace, 'syntax-fixture.cjs'), 'throw new Error("This code must never run.");\n');
await writeFile(join(workspace, '.harness-checks.json'), JSON.stringify({
  checks: [{ id: 'fixture-syntax', kind: 'javascript_syntax', path: 'syntax-fixture.cjs' }],
}));
const realModel = process.env.HARNESS_DESKTOP_TEST_MODEL;
const model = realModel || 'desktop-test';
let actualModel = model;
const prompt = realModel ? 'What is the calibration code from the attached file? Answer with digits only.' : 'Проверка окна Harness';
const suppliedGguf = process.env.HARNESS_DESKTOP_TEST_GGUF;
const importPath = suppliedGguf || (realModel ? undefined : join(artifacts, 'desktop-demo.gguf'));
if (importPath && !suppliedGguf) {
  const fixture = Buffer.alloc(8192, 9);
  fixture.write('GGUF');
  fixture.writeUInt32LE(3, 4);
  await writeFile(importPath, fixture);
}
let installed = false;
let receivedBlob = false;
let resident = false;
const engine = createServer(async (request, response) => {
  if (request.url === '/api/tags') {
    response.end(JSON.stringify({ models: installed ? [{ name: actualModel, size: 419430400 }] : [] }));
    return;
  }
  if (request.url?.startsWith('/api/blobs/sha256:')) {
    if (request.method === 'HEAD') {
      response.writeHead(receivedBlob ? 200 : 404).end();
      return;
    }
    for await (const _ of request) {
      // The integration tests verify the transferred bytes.
    }
    receivedBlob = true;
    response.writeHead(201).end();
    return;
  }
  if (request.url === '/api/create') {
    const parts = [];
    for await (const part of request) parts.push(part);
    const data = JSON.parse(Buffer.concat(parts).toString('utf8'));
    installed = receivedBlob && data.model.startsWith(model + ':gguf-');
    actualModel = data.model;
    response.end(installed ? '{"status":"success"}\n' : '{"error":"bad fixture model"}\n');
    return;
  }
  if (request.url === '/api/ps') {
    response.end(JSON.stringify({ models: resident ? [{ name: actualModel, size_vram: 578813952 }] : [] }));
    return;
  }
  if (request.url === '/api/generate') {
    request.resume();
    resident = false;
    response.end(JSON.stringify({ done: true, done_reason: 'unload' }));
    return;
  }
  if (request.url !== '/api/chat') {
    response.writeHead(404).end();
    return;
  }
  const parts = [];
  for await (const part of request) parts.push(part);
  const body = JSON.parse(Buffer.concat(parts).toString('utf8'));
  response.setHeader('Content-Type', 'application/x-ndjson');
  resident = true;
  if (body.tools?.length) {
    const previousTool = body.messages.at(-1);
    const userTask = body.messages.filter(({ role }) => role === 'user').at(-1)?.content ?? '';
    const tool = userTask.startsWith('Call edit_workspace')
      ? { name: 'edit_workspace', arguments: { path: 'notes/edit.txt', before: oldFragment, after: newFragment } }
      : userTask.startsWith('Call create_workspace_file')
        ? { name: 'create_workspace_file', arguments: { path: createdPath, text: createdText } }
        : userTask.startsWith('Call run_project_check')
          ? { name: 'run_project_check', arguments: { id: 'fixture-syntax' } }
          : { name: 'read_workspace', arguments: { path: 'notes/agent.txt' } };
    let message = { content: '', tool_calls: [{ function: tool }] };
    if (previousTool.role === 'tool') {
      const result = JSON.parse(previousTool.content);
      if (tool.name === 'read_workspace') message = { content: result.text?.includes(agentMarker) ? agentMarker : 'Missing source' };
      else if (tool.name === 'run_project_check') message = { content: result.ok ? 'Syntax passed.' : 'Syntax failed.' };
      else message = { content: result.applied || result.created ? 'Write confirmed.' : 'Write declined.' };
    }
    response.end(JSON.stringify({ message: { role: 'assistant', ...message }, done: true }) + '\n');
    return;
  }
  response.write(JSON.stringify({ message: { content: 'Связь ' }, done: false }) + '\n');
  await delay(200);
  response.end(JSON.stringify({ message: { content: 'подтверждена.' }, done: true }) + '\n');
});

async function listen(server) {
  server.listen(0, host);
  await once(server, 'listening');
  return server.address().port;
}

async function until(operation, label, attempts = 160) {
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    const value = await operation();
    if (value) return value;
    await delay(80);
  }
  throw new Error(label);
}

function connectToPage(url) {
  const socket = new WebSocket(url);
  const pending = new Map();
  let sequence = 0;
  socket.addEventListener('message', ({ data }) => {
    const message = JSON.parse(data);
    pending.get(message.id)?.(message);
  });
  return {
    socket,
    async call(method, params = {}) {
      const id = ++sequence;
      const timeout = AbortSignal.timeout(5000);
      try {
        return await new Promise((done, fail) => {
          timeout.addEventListener('abort', () => fail(new Error(method + ' timed out')), { once: true });
          pending.set(id, ({ error, result }) => error ? fail(new Error(error.message)) : done(result));
          socket.send(JSON.stringify({ id, method, params }));
        });
      } finally {
        pending.delete(id);
      }
    },
  };
}

const enginePort = realModel ? (process.env.HARNESS_OLLAMA_PORT || '11434') : await listen(engine);
async function openWindow() {
  const reserve = createServer();
  const port = await listen(reserve);
  await new Promise((done) => reserve.close(done));
  const app = spawn(executable, args, {
    windowsHide: true,
    stdio: 'ignore',
    env: {
      ...process.env,
      HARNESS_DATA_DIR: join(artifacts, 'history'),
      HARNESS_DESKTOP_USER_DATA_DIR: join(artifacts, 'electron'),
      HARNESS_OLLAMA_PORT: String(enginePort),
      HARNESS_DESKTOP_DEBUG_PORT: String(port),
      HARNESS_DESKTOP_TEST_HIDDEN: '0',
      HARNESS_DESKTOP_TEST_WORKSPACE: workspace,
      HARNESS_DESKTOP_APPROVE_TEST_AGENT: '1',
      HARNESS_DESKTOP_APPROVE_TEST_EDIT: declineEdit ? '0' : '1',
      ...(importPath ? { HARNESS_DESKTOP_TEST_GGUF: importPath } : {}),
    },
  });
  let startupError;
  app.once('error', (error) => { startupError = error; });
  try {
    const page = await until(async () => {
      if (startupError) throw startupError;
      if (app.exitCode !== null) throw new Error('Harness exited during startup, code ' + app.exitCode);
      try {
        const response = await fetch(`http://${host}:${port}/json/list`, { signal: AbortSignal.timeout(400) });
        return (await response.json()).find((target) => target.type === 'page' && target.url.startsWith(`http://${host}:`));
      } catch {
        return null;
      }
    }, 'Could not connect to the Harness window');
    const { socket, call } = connectToPage(page.webSocketDebuggerUrl);
    await once(socket, 'open', { signal: AbortSignal.timeout(5000) });
    const evaluate = async (expression) => {
      const result = await call('Runtime.evaluate', { expression, returnByValue: true });
      if (result.exceptionDetails) throw new Error(result.exceptionDetails.text);
      return result.result.value;
    };
    return {
      call,
      evaluate,
      async close() {
        try {
          await evaluate('setTimeout(() => window.close(), 50)');
          await once(app, 'exit', { signal: AbortSignal.timeout(7000) });
          assert.equal(app.exitCode, 0);
        } finally {
          socket.close();
          if (app.exitCode === null) app.kill();
        }
      },
    };
  } catch (error) {
    if (app.exitCode === null) app.kill();
    throw error;
  }
}

let desktop;
try {
  desktop = await openWindow();
  if (importPath) {
    await until(() => desktop.evaluate("document.querySelector('#open-library') && !document.querySelector('#open-library').disabled"),
      'The model library did not open');
    await desktop.evaluate(`
      document.querySelector('#open-library').click();
      document.querySelector('#import-panel').open = true;
      document.querySelector('#choose-gguf').click();
    `);
    await until(() => desktop.evaluate(`document.querySelector('#gguf-name').textContent === ${JSON.stringify(basename(importPath))}`),
      'The selected GGUF name was not displayed');
    await desktop.evaluate(`
      const name = document.querySelector('#import-name');
      name.value = ${JSON.stringify(model)};
      name.dispatchEvent(new Event('input'));
      document.querySelector('#import-form').requestSubmit();
    `);
    await until(() => desktop.evaluate("document.querySelector('#import-status').textContent.startsWith('Импортирована модель ')"),
      'The selected GGUF did not import', realModel ? 420 : 160);
    const importImage = await desktop.call('Page.captureScreenshot', { format: 'png' });
    await writeFile(join(artifacts, 'import.png'), Buffer.from(importImage.data, 'base64'));
    await until(() => desktop.evaluate("!document.querySelector('#refresh-models').disabled"),
      'The library did not refresh after import');
    actualModel = await desktop.evaluate("document.querySelector('#model').value");
    assert.ok(actualModel.startsWith(model.split(':')[0] + ':'), 'The newly imported model was not selected');
    await desktop.evaluate("document.querySelector('#close-library').click()");
  }
  await until(() => desktop.evaluate(`Array.from(document.querySelector('#model')?.options || [])
    .some((option) => option.value === ${JSON.stringify(actualModel)})`), 'The desktop window did not load the model list');
  assert.equal(await desktop.evaluate("typeof require"), 'undefined');
  const origin = await desktop.evaluate('location.origin');
  assert.equal((await fetch(origin + '/api/chats')).status, 403);
  await desktop.evaluate(`
    document.querySelector('#open-workspace').click();
    document.querySelector('#choose-workspace').click();
  `);
  await until(() => desktop.evaluate("document.querySelector('#workspace-entries button')?.textContent === 'notes/'"),
    'The workspace did not open');
  await desktop.evaluate("document.querySelector('#workspace-entries button').click()");
  await until(() => desktop.evaluate("document.querySelector('#workspace-entries button')?.textContent === 'fixture.txt'"),
    'The nested folder did not open');
  await desktop.evaluate("document.querySelector('#workspace-entries button').click()");
  await until(() => desktop.evaluate(`document.querySelector('#workspace-preview-text').textContent === ${JSON.stringify(originalText)}`),
    'The file preview did not show the text');
  const workspaceImage = await desktop.call('Page.captureScreenshot', { format: 'png' });
  await writeFile(join(artifacts, 'workspace.png'), Buffer.from(workspaceImage.data, 'base64'));
  await desktop.evaluate("document.querySelector('#attach-workspace-file').click()");
  assert.equal(await desktop.evaluate("document.querySelector('#attachment-name').textContent"), 'notes/fixture.txt');
  await desktop.evaluate("document.querySelector('#open-workspace').click()");
  await until(() => desktop.evaluate("!document.querySelector('#disconnect-workspace').disabled"),
    'Workspace actions did not settle');
  await desktop.evaluate("document.querySelector('#disconnect-workspace').click()");
  await until(() => desktop.evaluate("document.querySelector('#attachment-draft').hidden"),
    'Disconnecting the workspace left an attached draft');
  await desktop.evaluate("document.querySelector('#choose-workspace').click()");
  await until(() => desktop.evaluate("document.querySelector('#workspace-entries button')?.textContent === 'notes/'"),
    'The workspace did not reopen');
  await desktop.evaluate("document.querySelector('#workspace-entries button').click()");
  await until(() => desktop.evaluate("document.querySelector('#workspace-entries button')?.textContent === 'fixture.txt'"),
    'The nested folder did not reopen');
  await desktop.evaluate("document.querySelector('#workspace-entries button').click()");
  await until(() => desktop.evaluate("!document.querySelector('#attach-workspace-file').disabled"),
    'The attachment did not become available');
  await desktop.evaluate("document.querySelector('#attach-workspace-file').click()");
  await desktop.evaluate(`
    document.querySelector('#model').value = ${JSON.stringify(actualModel)};
    const input = document.querySelector('#prompt');
    input.value = ${JSON.stringify(prompt)};
    input.dispatchEvent(new Event('input'));
    document.querySelector('#composer').requestSubmit();
  `);
  await until(() => desktop.evaluate("document.querySelector('#notice').textContent === 'Ответ сохранён.'"),
    'The desktop window did not complete a chat', realModel ? 900 : 160);
  const answer = await desktop.evaluate("document.querySelector('#messages li:last-child p')?.textContent");
  assert.ok(answer.trim());
  if (realModel) assert.match(answer, /\b42719\b/u);
  else assert.equal(answer, 'Связь подтверждена.');
  const screenshot = await desktop.call('Page.captureScreenshot', { format: 'png' });
  const image = Buffer.from(screenshot.data, 'base64');
  assert.ok(image.readUInt32BE(16) >= 640 && image.readUInt32BE(20) >= 480);
  await writeFile(join(artifacts, 'desktop.png'), image);
  await writeFile(join(workspace, 'notes', 'agent.txt'), 'The marker phrase is ' + agentMarker + '.');
  const agentPrompt = 'Call read_workspace with the JSON arguments {"path":"notes/agent.txt"}. After the tool responds, return the marker phrase from its text.';
  await desktop.evaluate(`
    document.querySelector('#new-chat').click();
    const field = document.querySelector('#prompt');
    field.value = ${JSON.stringify(agentPrompt)};
    field.dispatchEvent(new Event('input'));
    document.querySelector('#run-agent').click();
  `);
  await until(() => desktop.evaluate(`document.querySelector('#messages li.turn:last-child > p')?.textContent.includes(${JSON.stringify(agentMarker)})`),
    'The agent did not read and use the marker', realModel ? 1200 : 160);
  await until(() => desktop.evaluate("document.querySelector('#notice').textContent === 'Ответ сохранён.'"),
    'The agent task did not finish', realModel ? 1200 : 160);
  assert.ok(await desktop.evaluate("document.querySelector('.agent-events')?.textContent.includes('notes/agent.txt')"));
  const agentImage = await desktop.call('Page.captureScreenshot', { format: 'png' });
  await writeFile(join(artifacts, 'agent.png'), Buffer.from(agentImage.data, 'base64'));
  const checkEdit = !realModel || process.env.HARNESS_DESKTOP_TEST_REAL_EDIT === '1';
  const checkCreate = !realModel || process.env.HARNESS_DESKTOP_TEST_REAL_CREATE === '1';
  const checkProject = !realModel || process.env.HARNESS_DESKTOP_TEST_REAL_CHECK === '1';
  if (checkEdit) {
    await writeFile(editFile, oldFragment + '\n');
    const editPrompt = 'Call edit_workspace with the JSON arguments '
      + JSON.stringify({ path: 'notes/edit.txt', before: oldFragment, after: newFragment })
      + '. Report whether the edit was applied.';
    await desktop.evaluate(`
      document.querySelector('#new-chat').click();
      const editField = document.querySelector('#prompt');
      editField.value = ${JSON.stringify(editPrompt)};
      editField.dispatchEvent(new Event('input'));
      document.querySelector('#run-agent').click();
    `);
    await until(() => desktop.evaluate(declineEdit
      ? "document.querySelector('.agent-events')?.textContent.includes('отклонено')"
      : "document.querySelector('.agent-events')?.textContent.includes('notes/edit.txt')"),
    'The expected edit outcome was not shown');
    await until(() => desktop.evaluate("document.querySelector('#notice').textContent === 'Ответ сохранён.'"),
      'The edit task did not finish');
    assert.equal(await readFile(editFile, 'utf8'), (declineEdit ? oldFragment : newFragment) + '\n');
    const editImage = await desktop.call('Page.captureScreenshot', { format: 'png' });
    await writeFile(join(artifacts, 'edit.png'), Buffer.from(editImage.data, 'base64'));
  }
  if (checkCreate) {
    const createPrompt = 'Call create_workspace_file with the JSON arguments '
      + JSON.stringify({ path: createdPath, text: createdText })
      + '. Report whether the file was created.';
    await desktop.evaluate(`
      document.querySelector('#new-chat').click();
      const creationField = document.querySelector('#prompt');
      creationField.value = ${JSON.stringify(createPrompt)};
      creationField.dispatchEvent(new Event('input'));
      document.querySelector('#run-agent').click();
    `);
    await until(() => desktop.evaluate(declineEdit
      ? "document.querySelector('.agent-events')?.textContent.includes('отклонено')"
      : "document.querySelector('.agent-events')?.textContent.includes('notes/new.txt')"),
    'The expected creation outcome was not shown');
    await until(() => desktop.evaluate("document.querySelector('#notice').textContent === 'Ответ сохранён.'"),
      'The creation task did not finish');
    if (declineEdit) await assert.rejects(() => readFile(join(workspace, createdPath)), { code: 'ENOENT' });
    else assert.equal(await readFile(join(workspace, createdPath), 'utf8'), createdText);
    const creationImage = await desktop.call('Page.captureScreenshot', { format: 'png' });
    await writeFile(join(artifacts, 'create.png'), Buffer.from(creationImage.data, 'base64'));
  }
  if (checkProject) {
    await desktop.evaluate(`
      document.querySelector('#new-chat').click();
      const checkField = document.querySelector('#prompt');
      checkField.value = 'Call run_project_check with the JSON arguments {"id":"fixture-syntax"}. Report whether syntax passed.';
      checkField.dispatchEvent(new Event('input'));
      document.querySelector('#run-agent').click();
    `);
    await until(() => desktop.evaluate("document.querySelector('.agent-events')?.textContent.includes('syntax-fixture.cjs · готово')"),
      'The registered syntax check did not run');
    await until(() => desktop.evaluate("document.querySelector('#notice').textContent === 'Ответ сохранён.'"),
      'The check task did not finish');
    const checkImage = await desktop.call('Page.captureScreenshot', { format: 'png' });
    await writeFile(join(artifacts, 'check.png'), Buffer.from(checkImage.data, 'base64'));
  }
  await desktop.evaluate("document.querySelector('#open-library').click()");
  await until(() => desktop.evaluate("document.querySelector('#library-list').textContent.includes('VRAM')"),
    'The window did not show the loaded model');
  const catalogImage = await desktop.call('Page.captureScreenshot', { format: 'png' });
  await writeFile(join(artifacts, 'library.png'), Buffer.from(catalogImage.data, 'base64'));
  await desktop.evaluate("document.querySelector('#library-list button').click()");
  await until(() => desktop.evaluate("document.querySelector('#library-notice').textContent === 'Модель выгружена.'"),
    'The window did not confirm model unload');
  await desktop.evaluate("document.querySelector('#library form button').click()");
  await desktop.close();
  desktop = undefined;

  await writeFile(join(workspace, 'notes', 'fixture.txt'), 'Изменено после отправки.');
  desktop = await openWindow();
  await until(() => desktop.evaluate(`document.querySelectorAll('#chat-list button').length === ${2 + Number(checkEdit) + Number(checkCreate) + Number(checkProject)}`),
    'The app did not restore the chat history after exit');
  await desktop.evaluate("[...document.querySelectorAll('#chat-list button')].find(b => b.textContent.startsWith('Call read_workspace')).click()");
  await until(() => desktop.evaluate(`document.querySelector('#messages li.turn:last-child > p')?.textContent.includes(${JSON.stringify(agentMarker)})`),
    'The app did not restore the agent response');
  assert.ok(await desktop.evaluate("document.querySelector('.agent-events')?.textContent.includes('notes/agent.txt')"));
  await desktop.evaluate("[...document.querySelectorAll('#chat-list button')].find(b => !b.textContent.startsWith('Call ')).click()");
  await until(() => desktop.evaluate("document.querySelector('.attachment-snapshot summary')?.textContent === 'notes/fixture.txt'"),
    'The app did not restore the attachment history');
  assert.equal(await desktop.evaluate("document.querySelector('.attachment-snapshot summary')?.textContent"), 'notes/fixture.txt');
  assert.equal(await desktop.evaluate("document.querySelector('.attachment-snapshot pre')?.textContent"), originalText);
  console.log('Desktop window, authenticated session, model library, saved history and screenshots: PASS');
  console.log(artifacts);
} catch (error) {
  const status = await desktop?.evaluate(`[...document.querySelectorAll('#import-status, #workspace-notice, #notice')]
    .map((node) => node.textContent).filter(Boolean).join(' | ')`).catch(() => '');
  if (status) console.error(status);
  throw error;
} finally {
  try {
    await desktop?.close();
  } finally {
    if (engine.listening) {
      engine.close();
      engine.closeAllConnections();
    }
  }
}
