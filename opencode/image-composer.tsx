import { For, Show, createEffect, createResource, createSignal } from 'solid-js';
import { ImageEditor } from './image-editor';
import { TaskProgress } from './local-ui';

const blank = { mode: '', parent: '', sources: [] };
const formatError = (error) => error instanceof Error ? error.message : String(error);
const generation = 'harness:generate';
const editing = 'harness:edit';

export function createImageComposer(ctx, api, projects, session, form) {
  const [drafts, setDrafts] = createSignal(new Map());
  const [busy, setBusy] = createSignal(false);
  const [revision, setRevision] = createSignal(0);
  const [error, setError] = createSignal('');
  const [notice, setNotice] = createSignal('');
  const preferredSearch = localStorage.getItem('harness.image.search');
  const [search, setSearch] = createSignal(preferredSearch === 'off' || preferredSearch === 'always' ? preferredSearch : 'auto');
  const [model, setModel] = createSignal(localStorage.getItem('harness.image.model') === 'dev' ? 'dev' : 'klein');
  const unpublished = new Map();
  const draftKey = () => session()?.id ?? `draft:${ctx.tabs.list().find((tab) => tab.active)?.key ?? 'home'}`;
  const state = () => drafts().get(draftKey()) ?? blank;
  const mode = () => state().mode;
  const imageKey = `${ctx.id}:images`;
  const currentForm = () => form();
  function patch(id, values) {
    setDrafts((previous) => {
      const next = new Map(previous);
      next.set(id, { ...(previous.get(id) ?? blank), ...values });
      return next;
    });
  }
  function setMode(value) {
    patch(draftKey(), { mode: value });
    setError('');
    ctx.screen.current()?.composer.focus();
  }
  function draft() {
    return ctx.screen.current()?.composer.text() ?? currentForm()?.querySelector('[data-component="composer-editor"]')?.innerText ?? '';
  }
  const [restore, setRestore] = createSignal<{ id: string; text: string }>();
  function restoreDraft(id, text, imageDraft?) {
    if (imageDraft) patch(id, imageDraft);
    if (text) setRestore({ id, text });
  }
  createEffect(() => {
    const current = session();
    const pending = restore();
    const screen = ctx.screen.current();
    if (pending && current?.id === pending.id && screen) {
      screen.composer.setText(pending.text);
      setRestore(undefined);
    }
  });
  createEffect(() => localStorage.setItem('harness.image.search', search()));
  createEffect(() => localStorage.setItem('harness.image.model', model()));
  async function ensureChat() {
    if (session()) return { id: session().id, server: session().server };
    const saved = state();
    const text = draft();
    const { chat, sidecar } = await projects.create(undefined, saved.mode === editing ? 'Редактирование изображения' : 'Генерация изображения');
    restoreDraft(chat.id, text, saved);
    return { id: chat.id, server: sidecar };
  }
  async function action(operation) {
    if (busy()) return;
    setBusy(true);
    setError('');
    try { return await operation(); }
    catch (failure) { setError(formatError(failure)); }
    finally { setBusy(false); }
  }
  async function publish(server, id, key, label) {
    const uri = await api.chatPreview({ session: id, id: key });
    await server.client.session.prompt({
      sessionID: id, text: label, resume: false,
      files: [{ uri, name: 'Изображение.png', source: { type: 'inline' } }],
    }, { signal: ctx.signal });
  }
  function chooseBase(key) {
    patch(key.session, { mode: editing, parent: key.id });
    setError('');
    ctx.screen.current()?.composer.focus();
  }
  function openEditor(key, server = session()?.server) {
    if (!server) return;
    ctx.dialogs.open((dialog) => <ImageEditor image={key} api={api} ui={ctx.ui} Progress={TaskProgress}
      close={dialog.close} onResult={() => setRevision((value) => value + 1)}
      onReturn={async (result) => {
        await publish(server, result.session, result.id, 'Результат редактирования');
        chooseBase(result);
      }} />);
  }
  function attach() {
    if (projects.assigning()) return;
    return action(async () => {
      const chat = await ensureChat();
      const files = await api.pickImages(chat.id);
      if (!files.length) return;
      const own = drafts().get(chat.id) ?? state();
      if (own.mode === editing && !own.parent) {
        const [base, ...refs] = files;
        const id = await api.importImage({ session: chat.id, source: base.id });
        patch(chat.id, { parent: id, sources: [...own.sources, ...refs] });
        setRevision((value) => value + 1);
        return;
      }
      patch(chat.id, { sources: [...own.sources, ...files] });
    });
  }
  function submit() {
    const prompt = draft().trim();
    if (!prompt) return;
    return action(async () => {
      const own = state();
      if (own.mode === editing && !own.parent) {
        throw new Error('Выберите изображение для редактирования.');
      }
      const chat = await ensureChat();
      setNotice('');
      const input = {
        session: chat.id, prompt, sources: own.sources.map((source) => source.id),
        parent: own.mode === editing ? own.parent || undefined : undefined, model: model(), search: search(),
      };
      const request = JSON.stringify(input);
      const previous = unpublished.get(chat.id);
      const key = previous?.request === request ? previous.key : await api.makeImage(input);
      unpublished.set(chat.id, { key, request });
      if (previous?.key !== key) setRevision((value) => value + 1);
      await publish(chat.server, chat.id, key, prompt);
      unpublished.delete(chat.id);
      if (session()?.id === chat.id && draft().trim() === prompt) ctx.screen.current()?.composer.setText('');
      if (own.mode === editing) patch(chat.id, { parent: key });
      await Promise.allSettled(own.sources.map((item) => api.forgetImage(item.id)));
      patch(chat.id, { sources: [] });
      const record = (await api.images(chat.id).catch(() => [])).find((item) => item.id === key);
      if (record?.notice) setNotice(record.notice);
    });
  }
  function history() {
    const current = session();
    if (current) ctx.layout.toggle(imageKey, current);
  }
  function owns(element) {
    const host = element instanceof Element ? element.closest('[data-component="composer"]') : undefined;
    const routed = ctx.sessions.current();
    return Boolean(host && host === currentForm() && (!routed || routed.server.id === 'sidecar'));
  }
  function intercept(event) {
    if (!owns(event.target)) return;
    const target = event.target as Element;
    if (event.type === 'keydown') {
      const key = event as KeyboardEvent;
      if (key.key !== 'Enter' || key.shiftKey || key.altKey || key.isComposing || key.keyCode === 229 || key.repeat ||
          !target.closest('[data-component="composer-editor"]') || currentForm()?.querySelector('[data-component="composer-suggestions"]')) return;
    } else if (event.type === 'click') {
      const button = target.closest('[data-action="composer-submit"], [data-action="composer-alternate-delivery"]');
      if (!button || /stop|останов/i.test(button.getAttribute('aria-label') ?? '')) return;
    }
    if (!projects.assigning() && !mode()) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    if (!projects.assigning() && !api.state()?.kind) void submit();
  }
  function mount() {
    for (const event of ['keydown', 'click', 'submit']) document.addEventListener(event, intercept, true);
    return () => {
      for (const event of ['keydown', 'click', 'submit']) document.removeEventListener(event, intercept, true);
    };
  }
  return { ctx, api, state, mode, setMode, draft, restoreDraft, attach, busy, revision, error, notice, history, imageKey,
    patch, draftKey, mount, search, setSearch, model, setModel, chooseBase, openEditor, action, session };
}

export function ImageControls(props) {
  const images = props.images;
  const api = images.api;
  const ui = images.ctx.ui;
  const blocked = () => images.busy() || Boolean(api.state()?.kind);
  const isEdit = () => images.mode() === editing;
  return <div class="harness-image-controls">
    <button type="button" disabled={blocked()} onClick={() => void images.attach()}>
      {isEdit() && !images.state().parent ? 'Выбрать изображение' : 'Референсы'}
    </button>
    <Show when={isEdit() && images.state().parent}>
      <button type="button" disabled={blocked()} onClick={() => images.openEditor({ session: images.draftKey(), id: images.state().parent })}>Открыть редактор</button>
      <button type="button" disabled={blocked()} onClick={() => images.patch(images.draftKey(), { parent: '' })}>Сменить исходник</button>
    </Show>
    <Show when={images.session()}><button type="button" onClick={images.history}>История изображений</button></Show>
    <details class="harness-composer-settings">
      <summary>Настройки изображений</summary>
      <div class="harness-image-actions">
        <label>Поиск референсов <select value={images.search()} disabled={blocked()} onChange={(event) => images.setSearch(event.currentTarget.value)}>
          <option value="auto">Авто</option><option value="always">Всегда</option><option value="off">Выключен</option>
        </select></label>
        <label>Модель <select value={images.model()} disabled={blocked()} onChange={(event) => images.setModel(event.currentTarget.value)}>
          <option value="klein">FLUX.2 Klein 9B FP8</option><option value="dev">FLUX.2 Dev Q4</option>
        </select></label>
        <button type="button" disabled={blocked()} onClick={() => void images.action(() => api.prepareImage(images.model()))}>Установить модель</button>
        <button type="button" disabled={blocked()} onClick={() => void images.action(() => api.prepareLama())}>Подготовить редактор</button>
      </div>
    </details>
    <For each={images.state().sources}>{(file) => <button type="button" disabled={blocked()} aria-label={`Убрать ${file.title}`} title={file.title}
      onClick={() => void images.action(async () => {
        const id = images.draftKey();
        await api.forgetImage(file.id);
        if (images.draftKey() === id) images.patch(id, { sources: images.state().sources.filter((item) => item.id !== file.id) });
      })}>{file.title} ×</button>}</For>
    <Show when={api.state()?.kind === 'image'}><TaskProgress api={api} ui={ui} /></Show>
    <Show when={images.error()}>{(error) => <p role="alert">{error()}</p>}</Show>
    <Show when={images.notice()}>{(notice) => <p role="status">{notice()}</p>}</Show>
  </div>;
}

export function ImageHistory(props) {
  const { images } = props;
  const api = images.api;
  const [entries] = createResource(() => ({ session: props.session.id, revision: images.revision() }),
    async ({ session }) => ({ session, rows: await api.images(session) }));
  const [selection, setSelection] = createSignal('');
  const rows = () => !entries.error && entries.latest?.session === props.session.id ? entries.latest.rows : [];
  const selected = () => {
    return rows().find((entry) => entry.id === selection()) ?? rows()[0];
  };
  const key = () => selected() ? { session: props.session.id, id: selected().id } : undefined;
  const [preview] = createResource(key, async (image) => ({ ...image, uri: await api.preview(image) }));
  const uri = () => {
    const image = key();
    const result = preview.error ? undefined : preview.latest;
    return result && result.session === image?.session && result.id === image.id ? result.uri : undefined;
  };
  return <section class="harness-images" aria-label="История изображений">
    <Show when={!entries.loading && !selected()}><p>В этом чате пока нет изображений.</p></Show>
    <Show when={rows().length > 1}>
      <select aria-label="Изображение из истории" value={selected()?.id} onChange={(event) => setSelection(event.currentTarget.value)}>
        <For each={rows()}>{(entry) => <option value={entry.id}>{entry.prompt.slice(0, 100)}</option>}</For>
      </select>
    </Show>
    <Show when={uri()}>{(src) => <img src={src()} alt={selected()?.prompt ?? 'Изображение'} />}</Show>
    <Show when={key()}>{(image) => <div class="harness-image-actions">
      <button type="button" onClick={() => images.chooseBase(image())}>Продолжить в чате</button>
      <button type="button" onClick={() => images.openEditor(image(), props.session.server)}>Редактировать</button>
      <button type="button" onClick={() => void api.saveImage(image()).catch((error) => images.ctx.toast.show({ title: 'Не удалось сохранить', description: formatError(error), variant: 'error' }))}>Сохранить PNG</button>
    </div>}</Show>
    <Show when={selected()?.references?.length && selected()} keyed>{(entry) =>
      <div class="harness-reference-list" aria-label="Использованные референсы">
        <For each={entry.references}>{(ref, index) => <Reference api={api} image={{ session: props.session.id, id: entry.id }} reference={ref} index={index()} />}</For>
      </div>
    }</Show>
    <Show when={entries.error || preview.error}>{(error) => <p role="alert">{formatError(error())}</p>}</Show>
  </section>;
}

function Reference(props) {
  const [image] = createResource(() => ({ ...props.image, index: props.index }),
    async (key) => ({ ...key, uri: await props.api.referencePreview(key) }));
  const uri = () => {
    const latest = image.error ? undefined : image.latest;
    return latest?.session === props.image.session && latest.id === props.image.id && latest.index === props.index
      ? latest.uri : undefined;
  };
  return <button type="button" class="harness-reference" onClick={() => void props.api.openReference(props.reference.url)}>
    <Show when={uri()}>{(url) => <img src={url()} alt="" />}</Show>
    <span>{props.reference.title}</span>
  </button>;
}
