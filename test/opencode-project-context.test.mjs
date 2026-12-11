import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createProjectStore, installProjectContext, projectContextText, PROJECT_LIMITS } from '../opencode/project-context.mjs';

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'harness-project-context-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return { root, store: createProjectStore(root) };
}

test('project edits and concurrent assignments persist without changing chat history', async (t) => {
  const { root, store } = await fixture(t);
  assert.deepEqual(await store.list(), { projects: [], assignments: [] });
  const secondWriter = createProjectStore(root);
  const [blue, green] = await Promise.all([
    store.save({ name: '  Синий  ', instructions: 'Отвечай по-русски.' }),
    secondWriter.save({ name: 'Зелёный' }),
  ]);
  await assert.rejects(store.assign({ session: 'ses_A', project: 'invalid' }), /Проект не найден/u);
  await assert.rejects(store.assign({ session: '../else', project: blue.id }), /локальный чат/u);
  await Promise.all([
    store.assign({ session: 'ses_A', project: blue.id }),
    secondWriter.assign({ session: 'ses_B', project: green.id }),
  ]);
  assert.equal(await store.context('ses_Ungrouped'), undefined);
  assert.deepEqual(await createProjectStore(join(root, 'another-profile')).list(), { projects: [], assignments: [] });

  await store.save({ id: blue.id, name: 'Синий 2', instructions: 'Используй новые правила.' });
  const restarted = createProjectStore(root);
  assert.equal((await restarted.context('ses_A')).name, 'Синий 2');
  assert.equal((await restarted.context('ses_A')).instructions, 'Используй новые правила.');
  assert.equal((await restarted.context('ses_B')).id, green.id);

  await restarted.assign({ session: 'ses_A', project: green.id });
  assert.equal((await store.context('ses_A')).id, green.id);
  await restarted.assign({ session: 'ses_A', project: null });
  assert.equal(await store.context('ses_A'), undefined);
  await store.remove(green.id);
  assert.equal(await restarted.context('ses_B'), undefined);
  assert.deepEqual((await restarted.list()).assignments, []);
});

test('an attachment is a bounded UTF-8 snapshot, private to its project', async (t) => {
  const { root, store } = await fixture(t);
  const first = await store.save({ name: 'Справка', instructions: 'Соблюдай формат проекта.' });
  const second = await store.save({ name: 'Личное' });
  await store.assign({ session: 'ses_First', project: first.id });
  await store.assign({ session: 'ses_Second', project: second.id });
  const source = join(root, 'справка.md');
  await writeFile(source, '\uFEFFПервая строка.\n');
  const item = await store.attach(first.id, source);
  await writeFile(source, 'Другая версия');
  assert.deepEqual((await store.list()).projects[0].files, [item]);
  assert.deepEqual(Object.keys(item), ['id', 'name', 'size']);
  assert.equal((await store.context('ses_First')).files[0].text, 'Первая строка.\n');
  assert.deepEqual((await store.context('ses_Second')).files, []);
  assert.match(projectContextText(await store.context('ses_First')), /Соблюдай формат проекта.*Первая строка/su);
  await assert.rejects(store.removeFile({ project: second.id, file: item.id }), /Файл проекта не найден/u);
  await store.removeFile({ project: first.id, file: item.id });
  assert.deepEqual((await store.context('ses_First')).files, []);

  await writeFile(source, Buffer.from([0x70, 0, 0xff]));
  await assert.rejects(store.attach(first.id, source), /UTF-8/u);
  await writeFile(source, Buffer.alloc(PROJECT_LIMITS.fileBytes + 1, 0x61));
  await assert.rejects(store.attach(first.id, source), /16 КиБ/u);
  await writeFile(source, Buffer.alloc(PROJECT_LIMITS.fileBytes, 0x61));
  await store.attach(first.id, source);
  await store.attach(first.id, source);
  await assert.rejects(store.attach(first.id, source), /32 КиБ/u);
  await assert.rejects(store.attach(first.id, 'relative.md'), /локальный текстовый файл/u);
});

test('model hooks apply live instructions to an assigned session and its descendants only', async (t) => {
  const { root, store } = await fixture(t);
  const alpha = await store.save({ name: 'Альфа', instructions: 'ALPHA 971' });
  const beta = await store.save({ name: 'Бета', instructions: 'BETA 914' });
  await store.assign({ session: 'ses_Alpha', project: alpha.id });
  await store.assign({ session: 'ses_Beta', project: beta.id });
  const parents = new Map([['ses_Child', 'ses_Alpha'], ['ses_Grandchild', 'ses_Child'], ['ses_Cyclic', 'ses_Cyclic']]);
  const handlers = new Map();
  await installProjectContext({
    session: {
      async get({ sessionID }) { return { id: sessionID, parentID: parents.get(sessionID) }; },
      async hook(name, callback) { handlers.set(name, callback); },
    },
  }, root);
  assert.deepEqual([...handlers.keys()], ['context', 'generate', 'compaction']);
  for (const name of handlers.keys()) {
    for (const sessionID of ['ses_Alpha', 'ses_Child', 'ses_Grandchild']) {
      const event = { sessionID, system: [{ type: 'text', text: 'Исходная инструкция OpenCode' }] };
      await handlers.get(name)(event);
      await handlers.get(name)(event);
      assert.equal(event.system.length, 2);
      assert.match(event.system[1].text, /ALPHA 971/u);
      assert.doesNotMatch(event.system[1].text, /BETA 914/u);
    }
    for (const sessionID of ['ses_Unknown', 'ses_Cyclic']) {
      const event = { sessionID, system: [] };
      await handlers.get(name)(event);
      assert.deepEqual(event.system, []);
    }
  }
  const event = { sessionID: 'ses_Beta', system: [] };
  await handlers.get('context')(event);
  assert.match(event.system[0].text, /BETA 914/u);
  await store.assign({ session: 'ses_Beta', project: alpha.id });
  await store.save({ id: alpha.id, name: 'Альфа', instructions: 'UPDATED' });
  await handlers.get('context')(event);
  assert.equal(event.system.length, 1);
  assert.match(event.system[0].text, /UPDATED/u);
  await store.assign({ session: 'ses_Beta' });
  await handlers.get('context')(event);
  assert.deepEqual(event.system, []);
});

test('a damaged project store is reported without overwriting its contents', async (t) => {
  const { root, store } = await fixture(t);
  const file = join(root, 'harness-projects.json');
  const damaged = '{"version":1,"projects":[null],"assignments":[]}';
  await writeFile(file, damaged);
  await assert.rejects(store.list(), /Некорректная запись/u);
  await assert.rejects(store.save({ name: 'Новый' }), /Некорректная запись/u);
  assert.equal(await readFile(file, 'utf8'), damaged);
});
