import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { installChatPolicy } from '../opencode/chat-policy.mjs';

const execute = promisify(execFile);

async function temporary(t) {
  const profile = await mkdtemp(join(tmpdir(), 'harness-chat-'));
  t.after(() => rm(profile, { recursive: true, force: true }));
  return profile;
}

test('chat allows exactly the network tools even when a session has broader approvals', async (t) => {
  const profile = await temporary(t);
  const config = join(profile, 'config', 'opencode');
  await mkdir(config, { recursive: true });
  const settings = join(config, 'opencode.json');
  await writeFile(settings, JSON.stringify({ websearch: { provider: 'tinyfish' } }));

  const hooks = {};
  await installChatPolicy({
    session: { hook: async (name, callback) => { hooks[name] = callback; } },
    tool: { hook: async (name, callback) => { hooks[name] = callback; } },
    permission: { hook: async (name, callback) => { hooks[name] = callback; } },
  }, profile);
  const inventory = { websearch: {}, webfetch: {}, skill: {}, browser_tabs_open: {}, read: {}, search: {} };
  for (const name of ['context', 'compaction', 'generate']) {
    const tools = { ...inventory };
    await hooks[name]({ agent: 'Чат', tools, messages: [] });
    assert.deepEqual(Object.keys(tools), ['websearch', 'webfetch']);
  }
  const tools = { ...inventory };
  await hooks.context({ agent: 'Агент', tools });
  assert.deepEqual(tools, inventory);

  const browser = { agent: 'Чат', action: 'browser', effect: 'allow' };
  await hooks.evaluate(browser);
  assert.equal(browser.effect, 'deny');
  const existingDeny = { agent: 'Чат', action: 'webfetch', effect: 'deny' };
  await hooks.evaluate(existingDeny);
  assert.equal(existingDeny.effect, 'deny');
  await assert.rejects(hooks['execute.before']({ agent: 'Чат', tool: 'skill' }), /режиме «Чат»/u);
  await hooks['execute.before']({ agent: 'Чат', tool: 'websearch' });
  await hooks['execute.before']({ agent: 'Агент', tool: 'browser_tabs_open' });

  const original = 'какая сегодня ночью будет погода в тлт';
  const messages = [
    { role: 'user', content: [{ type: 'text', text: 'Информация о ТЛТ' }] },
    { role: 'user', content: [{ type: 'text', text: original }, { type: 'text', text: 'Погода на сайте tlt.ru' }] },
  ];
  const weather = { agent: 'Чат', tools: { ...inventory }, messages };
  await hooks.context(weather);
  assert.equal(weather.messages[1].content[0].text, 'какая сегодня ночью будет погода в Тольятти (Самарская область)');
  assert.equal(messages[1].content[0].text, original);
  assert.equal(weather.messages[0], messages[0]);
  assert.equal(weather.messages[1].content[1], messages[1].content[1]);
  const title = { messages };
  await hooks.title(title);
  assert.equal(title.result, 'Погода в Тольятти');
  const ordinaryTitle = { messages: [messages[0]] };
  await hooks.title(ordinaryTitle);
  assert.equal(ordinaryTitle.result, undefined);

  await writeFile(settings, JSON.stringify({ websearch: false }));
  const offlineTools = { ...inventory };
  await hooks.context({ agent: 'Чат', tools: offlineTools, messages: [] });
  assert.deepEqual(offlineTools, {});
  const offlineFetch = { agent: 'Чат', action: 'webfetch', effect: 'allow' };
  await hooks.evaluate(offlineFetch);
  assert.equal(offlineFetch.effect, 'deny');
  await assert.rejects(hooks['execute.before']({ agent: 'Чат', tool: 'webfetch' }), /включённом поиске/u);
});

test('launcher updates existing chat preferences and hides Plan while preserving other settings', { skip: process.platform !== 'win32' }, async (t) => {
  const root = await temporary(t);
  const profile = join(root, 'profile');
  const desktop = join(root, 'desktop', 'OpenCode.exe');
  const resources = join(root, 'desktop', 'resources');
  const plugin = join(root, 'plugin');
  const script = join(root, 'start-opencode.ps1');
  const source = fileURLToPath(new URL('../scripts/start-opencode.ps1', import.meta.url));
  await mkdir(resources, { recursive: true });
  await mkdir(join(plugin, 'dist'), { recursive: true });
  await writeFile(desktop, '');
  await writeFile(join(resources, 'opencode-cli.version'), '2.5.0');
  await writeFile(join(plugin, 'dist', 'gui-experimental.cjs'), '');
  await writeFile(join(plugin, 'upstream.psd1'), "@{ Version = '2.5.0' }");
  // The installer writes a UTF-8 BOM for Windows PowerShell 5.1.
  await writeFile(script, '\uFEFF' + (await readFile(source, 'utf8')).replace(/^\uFEFF/u, ''));

  const launch = async () => {
    const code = `
      $ErrorActionPreference = 'Stop'
      $env:PSModulePath = (Join-Path $PSHOME 'Modules') + ';' + $env:PSModulePath
      function Start-Process { param([string]$FilePath, [switch]$PassThru) [pscustomobject]@{ Id = 123 } }
      & $env:HARNESS_CHAT_TEST_SCRIPT -Profile $env:HARNESS_CHAT_TEST_PROFILE -DesktopExe $env:HARNESS_CHAT_TEST_DESKTOP -PluginDirectory $env:HARNESS_CHAT_TEST_PLUGIN
    `;
    await execute('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', Buffer.from(code, 'utf16le').toString('base64')], {
      windowsHide: true,
      env: { ...process.env, HARNESS_CHAT_TEST_SCRIPT: script, HARNESS_CHAT_TEST_PROFILE: profile, HARNESS_CHAT_TEST_DESKTOP: desktop, HARNESS_CHAT_TEST_PLUGIN: plugin },
    });
  };
  const config = join(profile, 'config', 'opencode', 'opencode.json');
  const read = async () => JSON.parse(await readFile(config, 'utf8'));
  const model = (config) => config.providers['harness-llama'].models['qwen3.8-27b-q6_k'];
  const chatActions = [['*', 'deny'], ['websearch', 'allow'], ['webfetch', 'allow']];

  await launch();
  const fresh = await read();
  assert.equal(fresh.agents.plan.hidden, true);
  assert.deepEqual(fresh.agents['Чат'].permissions.map(({ action, effect }) => [action, effect]), chatActions);
  assert.equal(model(fresh).body.chat_template_kwargs.enable_thinking, false);
  assert.deepEqual(model(fresh).variants, [{ id: 'thinking', body: { chat_template_kwargs: { enable_thinking: true } } }]);

  const existing = structuredClone(fresh);
  existing.agents.plan = { hidden: false, color: '#123456' };
  existing.agents['Чат'].system = 'Пользовательская инструкция';
  existing.agents['Чат'].permissions = [{ action: '*', resource: '*', effect: 'deny' }];
  existing.websearch = false;
  existing.default_agent = 'Агент';
  existing.compaction.keep.tokens = 19000;
  model(existing).body = { cache_prompt: true, chat_template_kwargs: { other: 7 } };
  model(existing).variants = [{ id: 'custom', settings: { temperature: 0.5 } }];
  await writeFile(config, JSON.stringify(existing));

  await launch();
  const migrated = await read();
  assert.deepEqual(migrated.agents.plan, { hidden: true, color: '#123456' });
  assert.equal(migrated.agents['Чат'].system, 'Пользовательская инструкция');
  assert.deepEqual(migrated.agents['Чат'].permissions.map(({ action, effect }) => [action, effect]), chatActions);
  assert.equal(migrated.websearch, false);
  assert.equal(migrated.default_agent, 'Агент');
  assert.equal(migrated.compaction.keep.tokens, 19000);
  assert.deepEqual(model(migrated).body, { cache_prompt: true, chat_template_kwargs: { other: 7, enable_thinking: false } });
  assert.deepEqual(model(migrated).variants, [...model(existing).variants, ...model(fresh).variants]);
  const before = await readFile(config, 'utf8');
  await launch();
  assert.equal(await readFile(config, 'utf8'), before);
});
