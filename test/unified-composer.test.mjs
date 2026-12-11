import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import test from 'node:test';

const bundle = new URL('../opencode/dist/gui-experimental.cjs', import.meta.url);
const hostDom = process.env.HARNESS_TEST_DOM;

async function until(probe, description) {
  for (let attempt = 0; attempt < 60; attempt++) {
    const value = probe();
    if (value) return value;
    await delay(15);
  }
  assert.fail(description);
}

test('unified OpenCode renderer keeps the composer, routes images and groups project chats',
  { skip: hostDom ? false : 'Set HARNESS_TEST_DOM and run under --conditions=browser after building the GUI.' }, async (t) => {
    const { Window } = await import(pathToFileURL(hostDom).href);
    const window = new Window({ url: 'http://localhost/' });
    const names = ['window', 'document', 'Element', 'HTMLHeadElement', 'MutationObserver', 'localStorage',
      'requestAnimationFrame', 'cancelAnimationFrame'];
    const before = new Map(names.map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)]));
    for (const name of names) Object.defineProperty(globalThis, name, {
      configurable: true, value: ['requestAnimationFrame', 'cancelAnimationFrame'].includes(name) ? window[name].bind(window)
        : window[name],
    });
    const doc = window.document;
    doc.body.innerHTML = `<div><main><form data-component="composer"><div data-component="composer-editor" contenteditable="true"></div>
      <button type="button" data-action="composer-submit" aria-label="Отправить">Send</button>
      <button type="button" data-action="composer-alternate-delivery">Queue</button></form></main></div>
      <div data-slot="composer-touch-bar-mount"></div>
      <footer></footer>`;
    const form = doc.querySelector('form');
    const editor = form.querySelector('[contenteditable]');
    const send = form.querySelector('[data-action="composer-submit"]');
    const alternate = form.querySelector('[data-action="composer-alternate-delivery"]');
    form.getClientRects = () => [{ width: 600 }];

    const require = createRequire(bundle);
    const Solid = require('solid-js');
    const web = require('solid-js/web');
    const symbols = Object.fromEntries(['Slot', 'Panel', 'SettingsPage', 'Command', 'MenuItem'].map((key) => [key, Symbol(key)]));
    const sdk = { ...symbols, Plugin: { define: (value) => value }, Ipc: { define: (value) => value } };
    const mod = { exports: {} };
    const load = (id) => id === '@opencode/plugin/gui' ? sdk : id === 'electron' ? {} : require(id);
    const source = await readFile(bundle, 'utf8');
    new Function('require', 'exports', 'module', source)(load, mod.exports, mod);

    let text = '';
    let nativeSends = 0;
    let requestFails = false;
    let publicationFails = false;
    let editorDialog = 0;
    const operations = [];
    const saved = [{ id: 'project-one', name: 'Марс', instructions: 'Tone', files: [] }];
    const [assignments, setAssignments] = Solid.createSignal([{ project: 'project-one', session: 'ses_project' }]);
    const [rows, setRows] = Solid.createSignal([
      { id: 'ses_project', title: 'Проектный чат', time: { updated: 200 } },
      { id: 'ses_unfiled', title: 'Личный чат', time: { updated: 100 } },
    ]);
    const events = new Map();
    const local = {
      state: () => ({}), projects: async () => ({ projects: saved, assignments: assignments() }),
      assignProject: async ({ session, project }) => {
        operations.push(['assign', session, project]);
        setAssignments((members) => members.filter((member) => member.session !== session)
          .concat(project ? [{ project, session }] : []));
      },
      pickImages: async (id) => { operations.push(['pick', id]); return [{ id: 'pick-a', title: 'sample.png' }]; },
      importImage: async ({ session, source }) => { operations.push(['import', session, source]); return 'image-base'; },
      makeImage: async (input) => {
        operations.push(['make', input]);
        if (requestFails) throw new Error('Generator fixture failure');
        return 'image-result';
      },
      chatPreview: async ({ session, id }) => { operations.push(['preview', session, id]); return 'data:image/png;base64,AA=='; },
      images: async () => [],
      forgetImage: async (id) => operations.push(['forget', id]),
    };
    const sidecar = {
      id: 'sidecar', connected: true, data: { on: (event, handler) => {
        events.set(event, handler);
        return () => events.delete(event);
      }, session: { list: rows, remember: (chat) => setRows((previous) => [...previous, chat]) } },
      client: { session: { list: async () => ({ data: rows(), cursor: {} }),
        create: async ({ title }) => ({ id: 'ses_new', title: title ?? 'Новый сеанс', time: { updated: 300 } }),
        prompt: async (input) => {
          operations.push(['publish', input]);
          if (publicationFails) throw new Error('Publication fixture failure');
        } } },
    };
    const [current, setCurrent] = Solid.createSignal({ id: 'ses_project', server: sidecar, pending: false });
    const composer = { text: () => text, setText: (value) => { text = value; editor.textContent = value; }, focus() {} };
    send.addEventListener('click', () => nativeSends++);
    alternate.addEventListener('click', () => nativeSends++);
    editor.addEventListener('keydown', () => nativeSends++);
    const ui = {
      Button(props) {
        const button = doc.createElement('button');
        button.type = 'button';
        web.insert(button, () => props.children);
        if (props.onClick) button.addEventListener('click', props.onClick);
        return button;
      },
    };
    let slot;
    const ctx = {
      id: 'harness-local', signal: new AbortController().signal, ui,
      main: ({ id }) => id.includes('resource') ? { sample: async () => undefined } : local,
      add: (kind, value) => { if (kind === symbols.Slot && value.at === 'window.bottom') slot = value; },
      servers: { get: () => sidecar }, sessions: { current }, screen: { current: () => current() && { composer } },
      layout: { narrow: () => false, settings() {}, toggle() {} }, tabs: {
        list: () => [{ key: 'fixture-tab', active: true }],
        open: ({ id }) => { composer.setText(''); setCurrent({ id, server: sidecar, pending: false }); },
      },
      dialogs: { open: () => { editorDialog++; } }, toast: { show() {} },
    };
    let cleanup;
    const dispose = Solid.createRoot((stop) => {
      cleanup = mod.exports.default.setup(ctx);
      return stop;
    });
    const unmount = web.render(() => slot.render(), doc.querySelector('footer'));
    t.after(async () => {
      unmount();
      cleanup();
      dispose();
      await window.close();
      for (const [name, desc] of before) {
        if (desc) Object.defineProperty(globalThis, name, desc);
        else delete globalThis[name];
      }
    });

    const toggle = await until(() => doc.querySelector('[aria-controls="harness-project-dock"]'),
      'Horizontal tabs did not expose the projects toggle');
    if (toggle.getAttribute('aria-expanded') === 'false') toggle.click();
    await until(() => doc.querySelector('#harness-project-dock .harness-nav-project-chats'), 'Sidebar project chats did not mount');
    const nav = doc.querySelector('.harness-project-nav');
    assert.match(nav.querySelector('.harness-nav-project-chats').textContent, /Проектный чат/u);
    assert.doesNotMatch(nav.querySelector('.harness-nav-project-chats').textContent, /Личный чат/u);
    assert.match(nav.textContent, /Чаты без проектаЛичный чат/u);
    await until(() => form.querySelector('select'), 'Project picker did not mount in the native form');
    const picker = form.querySelector('select');
    assert.equal(picker.value, 'project-one');
    picker.value = '';
    picker.dispatchEvent(new window.Event('change', { bubbles: true }));
    send.click();
    assert.equal(nativeSends, 0, 'A prompt could be sent while its project was still changing');
    await until(() => operations.find(([type]) => type === 'assign'), 'Project unassignment was not sent');
    await until(() => !nav.querySelector('.harness-nav-project-chats'), 'Sidebar did not react when the chat moved');
    assert.match(nav.textContent, /Чаты без проектаПроектный чат/u);

    let nativeMode = 'Чат';
    const wrapped = window.hMode({
      current: () => nativeMode, options: () => ['Чат', 'Агент', 'plan'].map((id) => ({ id })),
      onSelect: (id) => { nativeMode = id; },
    });
    assert.deepEqual(wrapped.options().map(({ id }) => id), ['Чат', 'Агент', 'harness:generate', 'harness:edit']);
    composer.setText('Нарисуй дом');
    wrapped.onSelect('harness:generate');
    assert.equal(doc.querySelector('[contenteditable]'), editor);
    assert.equal(editor.textContent, 'Нарисуй дом');
    assert.equal(form.querySelectorAll('textarea').length, 0);
    requestFails = true;
    alternate.click();
    await until(() => form.querySelector('[role="alert"]')?.textContent.includes('Generator fixture failure'), 'Generator error did not surface');
    assert.equal(nativeSends, 0);
    assert.equal(editor.textContent, 'Нарисуй дом');

    requestFails = false;
    editor.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    const first = await until(() => operations.find(([type]) => type === 'publish'), 'Enter did not publish image to the session');
    assert.equal(first[1].sessionID, 'ses_project');
    assert.equal(first[1].text, 'Нарисуй дом');
    assert.equal(first[1].resume, false);
    await until(() => editor.textContent === '', 'Successful send did not clear the native draft');

    wrapped.onSelect('harness:edit');
    assert.equal(doc.querySelector('[contenteditable]'), editor);
    const chooseImage = await until(() => [...form.querySelectorAll('button')].find((button) => button.textContent === 'Выбрать изображение'),
      'Edit did not expose file selection');
    chooseImage.click();
    await until(() => operations.find(([type]) => type === 'import'), 'Selected image was not imported');
    const openEditor = await until(() => [...form.querySelectorAll('button')].find((button) => button.textContent === 'Открыть редактор'),
      'Selected image did not expose the editor');
    await until(() => !openEditor.disabled, 'Editor did not become available after import');
    openEditor.click();
    assert.equal(editorDialog, 1);
    composer.setText('Сделай ярче');
    send.click();
    const edit = await until(() => operations.find(([type, input]) => type === 'make' && input.prompt === 'Сделай ярче'), 'Native send did not route the edit');
    assert.equal(edit[1].parent, 'image-base');
    assert.equal(nativeSends, 0);

    await until(() => operations.filter(([type]) => type === 'publish').length === 2, 'Edit did not publish');
    wrapped.onSelect('Агент');
    send.click();
    assert.equal(nativeSends, 1);

    events.get('session.deleted')({ data: { sessionID: 'ses_unfiled' } });
    await until(() => !nav.textContent.includes('Личный чат'), 'Deleted chat remained in cached history');

    setCurrent(undefined);
    composer.setText('Черновик нового проекта');
    wrapped.onSelect('harness:generate');
    const mention = doc.createElement('span');
    mention.dataset.mention = 'file';
    editor.append(mention);
    picker.value = 'project-one';
    picker.dispatchEvent(new window.Event('change', { bubbles: true }));
    assert.equal(picker.value, '');
    assert.equal(editor.querySelector('[data-mention="file"]'), mention);
    mention.remove();
    picker.value = 'project-one';
    picker.dispatchEvent(new window.Event('change', { bubbles: true }));
    await until(() => current()?.id === 'ses_new' && editor.textContent === 'Черновик нового проекта',
      'Selecting a project did not preserve the draft in the newly created chat');
    assert.equal(wrapped.current(), 'harness:generate');
    assert.equal(picker.value, 'project-one');

    publicationFails = true;
    send.click();
    await until(() => form.querySelector('[role="alert"]')?.textContent.includes('Publication fixture failure'),
      'Publication failure did not surface');
    assert.equal(editor.textContent, 'Черновик нового проекта');
    publicationFails = false;
    send.click();
    await until(() => editor.textContent === '', 'Publication retry did not clear the preserved draft');
    assert.equal(operations.filter(([type, input]) => type === 'publish' && input.sessionID === 'ses_new').length, 2);
    assert.equal(operations.filter(([type, input]) => type === 'make' && input.session === 'ses_new').length, 1);

    toggle.click();
    assert.equal(doc.querySelector('#harness-project-dock .harness-project-nav'), null);
  });
