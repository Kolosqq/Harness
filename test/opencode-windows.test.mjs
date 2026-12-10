import assert from 'node:assert/strict';
import test from 'node:test';
import { createWindowsNative } from '../opencode/windows-native.mjs';
import { createWindowsPlugin } from '../opencode/windows.mjs';

const WINDOW = {
  pid: 577, hwnd: '0x12ab', title: 'Блокнот', active: false, minimized: false, identity: 'a'.repeat(64),
};
const TARGET = { pid: WINDOW.pid, hwnd: WINDOW.hwnd };
const TOOL_SOURCE = { type: 'tool', id: 'tool-1', messageID: 'message-1' };

function context(signal = new AbortController().signal, sessionID = 'session-1') {
  return { id: TOOL_SOURCE.id, messageID: TOOL_SOURCE.messageID, sessionID, agent: 'build', signal };
}

async function fixture(t, { env = { HARNESS_OPENCODE_WINDOWS: '1' }, platform = 'win32', assertPermission, now } = {}) {
  const tools = new Map();
  const events = [];
  const plugin = createWindowsPlugin({
    env, platform, arch: 'x64', now,
    native() {
      events.push({ type: 'construct' });
      return {
        async list(signal) {
          signal.throwIfAborted();
          events.push({ type: 'list' });
          return { windows: [WINDOW], truncated: false };
        },
        async activate(window, signal) {
          signal.throwIfAborted();
          events.push({ type: 'activate', window });
          return { status: 'activated' };
        },
        async close() { events.push({ type: 'close' }); },
      };
    },
  });
  const cleanup = await plugin.setup({
    tool: {
      async transform(fn) {
        fn({ add: (tool) => tools.set(tool.name, tool) });
      },
    },
    permission: {
      async assert(request) {
        events.push({ type: 'permission', request });
        await assertPermission?.(request);
      },
    },
  });
  t.after(() => cleanup?.());
  return { tools, events };
}

test('opt-in and Windows platform gate tool registration', async (t) => {
  const disabled = await fixture(t, { env: {} });
  const unsupported = await fixture(t, { platform: 'linux' });
  assert.equal(disabled.tools.size, 0);
  assert.deepEqual(disabled.events, []);
  assert.equal(unsupported.tools.size, 0);
  assert.deepEqual(unsupported.events, []);
});

test('native list requires OpenCode permission and propagates denial', async (t) => {
  const denial = new Error('OpenCode denied');
  const { tools, events } = await fixture(t, { assertPermission: () => { throw denial; } });
  await assert.rejects(tools.get('windows_list').execute({}, context()), (error) => error === denial);
  assert.deepEqual(events.map(({ type }) => type), ['construct', 'permission']);
  assert.deepEqual(events[1].request, {
    sessionID: 'session-1', agent: 'build', source: TOOL_SOURCE,
    action: 'windows_list', resources: ['*'], save: [],
    metadata: { description: 'Показать заголовки и идентификаторы видимых окон Windows.' },
  });
});

test('returns titles without native identities and authorizes activation for the selected PID and HWND', async (t) => {
  const { tools, events } = await fixture(t);
  const targetContext = context();
  const { content: listed } = await tools.get('windows_list').execute({}, targetContext);
  const { identity, ...publicWindow } = WINDOW;
  assert.deepEqual(JSON.parse(listed), { windows: [publicWindow], truncated: false });
  const { content: activation } = await tools.get('windows_activate').execute(TARGET, targetContext);
  assert.deepEqual(JSON.parse(activation), { status: 'activated', message: 'Окно активировано.', ...TARGET });
  assert.deepEqual(events.map(({ type }) => type), ['construct', 'permission', 'list', 'permission', 'activate']);
  assert.deepEqual(events[3].request, {
    sessionID: 'session-1', agent: 'build', source: TOOL_SOURCE,
    action: 'windows_activate', resources: ['pid:577/hwnd:0x12ab'], save: [],
    metadata: { description: 'Вывести выбранное окно Windows на передний план.', title: WINDOW.title },
  });
  assert.equal(events[4].window.identity, identity);
});

test('rejects targets absent from the same session snapshot and malformed input', async (t) => {
  const { tools, events } = await fixture(t);
  const activation = tools.get('windows_activate');
  await tools.get('windows_list').execute({}, context());
  await assert.rejects(activation.execute(TARGET, context(undefined, 'session-2')), /Запросите список/u);
  await assert.rejects(activation.execute({ ...TARGET, pid: WINDOW.pid + 1 }, context()), /Запросите список/u);
  await assert.rejects(activation.execute({ ...TARGET, hwnd: '0x12ab & ignored' }, context()), /Укажите PID/u);
  await assert.rejects(activation.execute({ ...TARGET, command: 'ignored' }, context()), /Укажите PID/u);
  assert.deepEqual(events.map(({ type }) => type), ['construct', 'permission', 'list']);
});

test('denial, cancellation and expiration while awaiting permission prevent native activation', async (t) => {
  let clock = 0;
  let resolveApproval;
  let rejectApproval;
  const { tools, events } = await fixture(t, {
    now: () => clock,
    assertPermission: ({ action }) => action === 'windows_activate' && new Promise((resolve, reject) => {
      resolveApproval = resolve;
      rejectApproval = reject;
    }),
  });
  await tools.get('windows_list').execute({}, context());
  const activation = tools.get('windows_activate');
  const denial = new Error('OpenCode denied activation');
  const denied = activation.execute(TARGET, context());
  rejectApproval(denial);
  await assert.rejects(denied, (error) => error === denial);

  const controller = new AbortController();
  const cancelled = activation.execute(TARGET, context(controller.signal));
  controller.abort();
  resolveApproval();
  await assert.rejects(cancelled, { name: 'AbortError' });
  const expiring = activation.execute(TARGET, context());
  clock += 6 * 60_000;
  resolveApproval();
  await assert.rejects(expiring, /Запросите список/u);
  assert.ok(!events.some((event) => event.type === 'activate'));
});

test('Win32 helper enumerates windows and rejects mismatched identities without shifting focus', {
  skip: process.platform !== 'win32' || process.arch !== 'x64', timeout: 30_000,
}, async (t) => {
  const desktop = createWindowsNative();
  t.after(() => desktop.close());
  const signal = new AbortController().signal;
  const result = await desktop.list(signal);
  assert.ok(Array.isArray(result.windows));
  assert.equal(typeof result.truncated, 'boolean');
  assert.ok(result.windows.length <= 64);
  for (const window of result.windows) {
    assert.match(window.hwnd, /^0x[1-9a-f][0-9a-f]{0,15}$/u);
    assert.match(window.identity, /^[0-9a-f]{64}$/u);
    assert.ok(window.pid > 0 && window.title.length > 0);
  }
  const target = result.windows[0] ?? TARGET;
  assert.deepEqual(await desktop.activate({ ...target, identity: '0'.repeat(64) }, signal), { status: 'stale' });
});
