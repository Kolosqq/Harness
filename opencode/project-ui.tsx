import { For, Show, createEffect, createResource, createSignal, onCleanup } from 'solid-js';

const empty = { projects: [], assignments: [] };
const failureText = (error) => error instanceof Error ? error.message : String(error);

export function createProjects(ctx, api) {
  const server = () => ctx.servers.get('sidecar');
  const [metadata, projects] = createResource(() => api.projects());
  const [history, chats] = createResource(() => server()?.connected ? server() : undefined, (sidecar) =>
    sidecar.client.session.list({ archived: false, parentID: null, limit: 100, order: 'desc' }, { signal: ctx.signal }));
  const [older, setOlder] = createSignal([]);
  const [deleted, setDeleted] = createSignal(new Set<string>());
  const [cursor, setCursor] = createSignal<string | null | undefined>();
  const [adding, setAdding] = createSignal(false);
  const [assigning, setAssigning] = createSignal(false);
  const [error, setError] = createSignal('');
  const info = () => metadata.error ? empty : metadata.latest ?? empty;
  const projectFor = (session: string) => info().assignments.find((item) => item.session === session)?.project;
  const items = () => {
    const current = server()?.data.session.list() ?? [];
    const combined = new Map([...(history.error ? [] : history.latest?.data ?? []), ...older(), ...current].map((chat) => [chat.id, chat]));
    return [...combined.values()].filter((chat) => !chat.parentID && !chat.time?.archived && !deleted().has(chat.id))
      .sort((a, b) => (b.time?.updated ?? 0) - (a.time?.updated ?? 0));
  };
  const more = () => cursor() === undefined ? (!history.error && history.latest?.cursor.next) : cursor();
  async function loadMore() {
    if (adding() || !more()) return;
    setAdding(true);
    try {
      const page = await server().client.session.list({ archived: false, parentID: null, limit: 100, order: 'desc', cursor: more() }, { signal: ctx.signal });
      setOlder((previous) => [...previous, ...page.data]);
      setCursor(page.cursor.next ?? null);
    } catch (failure) { setError(failureText(failure)); }
    finally { setAdding(false); }
  }
  async function create(project?: string, title?: string) {
    const sidecar = server();
    if (!sidecar?.connected) throw new Error('Локальный сервер ещё подключается.');
    const chat = await sidecar.client.session.create({ ...(title ? { title } : {}) }, { signal: ctx.signal });
    if (project) {
      await api.assignProject({ session: chat.id, project });
      await projects.refetch();
    }
    sidecar.data.session.remember(chat);
    ctx.tabs.open({ server: sidecar.id, id: chat.id }, { focus: true });
    return { chat, sidecar };
  }
  async function assign(session: string, project?: string) {
    await api.assignProject({ session, project });
    await projects.refetch();
  }
  function open(chat) {
    const sidecar = server();
    if (sidecar) ctx.tabs.open({ server: sidecar.id, id: chat.id }, { focus: true });
  }
  function showError(error) {
    ctx.toast.show({ title: 'Не удалось выполнить действие', description: failureText(error), variant: 'error' });
  }
  createEffect(() => {
    const sidecar = server();
    if (!sidecar?.connected) return;
    const unsubscribe = sidecar.data.on('session.deleted', (event) => {
      setDeleted((ids) => new Set([...ids, event.data.sessionID]));
      void chats.refetch();
    });
    onCleanup(unsubscribe);
  });
  return { info, server, projectFor, items, more, loadMore, adding, assigning, setAssigning, error, create, assign, open, showError,
    failed: () => metadata.error || history.error, refresh: projects.refetch, ctx, api };
}

export function ProjectNavigation(props) {
  const state = props.state;
  const ctx = state.ctx;
  const [expanded, setExpanded] = createSignal(new Set<string>());
  const [collapsed, setCollapsed] = createSignal(new Set<string>());
  const [busy, setBusy] = createSignal(false);
  const current = () => ctx.sessions.current()?.id;
  const selectedProject = () => state.projectFor(current());
  const isExpanded = (id) => !collapsed().has(id) && (expanded().has(id) || selectedProject() === id);
  function toggle(id) {
    if (isExpanded(id)) setCollapsed((items) => new Set([...items, id]));
    else {
      setCollapsed((items) => new Set([...items].filter((item) => item !== id)));
      setExpanded((items) => new Set([...items, id]));
    }
  }
  async function newChat(project?: string) {
    if (busy()) return;
    setBusy(true);
    try {
      if (project) {
        setCollapsed((items) => new Set([...items].filter((item) => item !== project)));
        setExpanded((items) => new Set([...items, project]));
      }
      await state.create(project);
    } catch (error) { state.showError(error); }
    finally { setBusy(false); }
  }
  const rows = (project?: string) => state.items().filter((chat) => state.projectFor(chat.id) === project);
  const openSettings = (project?) => showProjectDialog(state, project);
  const renderChat = (chat) => <button type="button" class="harness-nav-chat"
    aria-current={current() === chat.id ? 'page' : undefined} title={chat.title || 'Новый чат'}
    onClick={() => state.open(chat)}>{chat.title || 'Новый чат'}</button>;
  return <nav class="harness-project-nav" aria-label="Проекты и чаты">
    <button type="button" class="harness-nav-new" disabled={busy() || !state.server()?.connected} onClick={() => void newChat()}>Новый чат</button>
    <div class="harness-nav-scroll">
      <div class="harness-nav-heading"><span>Проекты</span><button type="button" aria-label="Новый проект"
        title="Новый проект" onClick={() => openSettings()}>＋</button></div>
      <For each={state.info().projects}>{(project) => <div class="harness-nav-project">
        <div class="harness-nav-project-row">
          <button type="button" class="harness-nav-project-name" aria-expanded={isExpanded(project.id)} title={project.name}
            onClick={() => toggle(project.id)}><span aria-hidden="true">{isExpanded(project.id) ? '▾' : '▸'}</span> {project.name}</button>
          <button type="button" aria-label={`Настройки проекта ${project.name}`} title="Настройки проекта"
            onClick={() => openSettings(project)}>···</button>
        </div>
        <Show when={isExpanded(project.id)}>
          <div class="harness-nav-project-chats">
            <button type="button" class="harness-nav-chat harness-nav-inner-new" disabled={busy()} onClick={() => void newChat(project.id)}>＋ Новый чат</button>
            <For each={rows(project.id)}>{renderChat}</For>
          </div>
        </Show>
      </div>}</For>
      <div class="harness-nav-heading"><span>Чаты без проекта</span></div>
      <For each={rows()}>{renderChat}</For>
      <Show when={state.more()}><button type="button" class="harness-nav-chat" disabled={state.adding()} onClick={() => void state.loadMore()}>Показать ещё</button></Show>
      <Show when={state.failed() || state.error()}>{(error) => <p role="alert">{failureText(error())}</p>}</Show>
    </div>
  </nav>;
}

export function ProjectPicker(props) {
  const state = props.state;
  const current = () => props.session();
  const project = () => state.projectFor(current()?.id) ?? '';
  async function select(event) {
    const select = event.currentTarget;
    const value = select.value;
    if (state.assigning() || (!current() && !value)) return;
    const chat = current();
    if (!chat && props.form()?.querySelector('[data-component="composer-attachments"], [data-mention]')) {
      select.value = project();
      state.showError(new Error('Выберите проект перед добавлением вложений или упоминаний. Черновик открыт и сохранён.'));
      return;
    }
    const draft = props.draft();
    const imageDraft = props.imageDraft();
    state.setAssigning(true);
    try {
      if (chat) await state.assign(chat.id, value || undefined);
      else {
        const created = await state.create(value);
        props.restoreDraft(created.chat.id, draft, imageDraft);
      }
    } catch (error) {
      select.value = project();
      state.showError(error);
    } finally { state.setAssigning(false); }
  }
  return <div class="harness-project-picker">
    <label><span>Проект</span><select value={project()} aria-label="Проект чата"
      disabled={state.assigning() || !state.server()?.connected} onChange={(event) => void select(event)}>
      <option value="">Без проекта</option>
      <For each={state.info().projects}>{(item) => <option value={item.id}>{item.name}</option>}</For>
    </select></label>
    <Show when={state.info().projects.find((item) => item.id === project())}>{(item) =>
      <button type="button" onClick={() => showProjectDialog(state, item())}>Контекст</button>}
    </Show>
  </div>;
}

function showProjectDialog(state, project?) {
  state.ctx.dialogs.open((dialog) => <ProjectDialog state={state} project={project} close={dialog.close} />);
}

function ProjectDialog(props) {
  const { ctx, api } = props.state;
  const ui = ctx.ui;
  const [id, setId] = createSignal(props.project?.id);
  const [name, setName] = createSignal(props.project?.name ?? '');
  const [instructions, setInstructions] = createSignal(props.project?.instructions ?? '');
  const [busy, setBusy] = createSignal(false);
  const [error, setError] = createSignal('');
  const files = () => props.state.info().projects.find((item) => item.id === id())?.files ?? [];
  async function action(action) {
    if (busy()) return;
    setBusy(true);
    setError('');
    try { await action(); await props.state.refresh(); }
    catch (failure) { setError(failureText(failure)); }
    finally { setBusy(false); }
  }
  async function save() {
    const project = await api.saveProject({ id: id(), name: name().trim(), instructions: instructions() });
    setId(project.id);
    return project.id;
  }
  return <ui.Dialog title={props.project ? 'Контекст проекта' : 'Новый проект'} size="large" footer={
    <div class="harness-image-actions">
      <Show when={id()}>
        <ui.Button variant="ghost" disabled={busy()} onClick={() => void action(async () => {
          if (await ctx.dialogs.confirm({ title: 'Удалить проект?', description: 'Его чаты переместятся в раздел «Чаты без проекта».', confirm: 'Удалить', danger: true })) {
            await api.removeProject(id()); props.close();
          }
        })}>Удалить проект</ui.Button>
      </Show>
      <ui.Button variant="contrast" disabled={busy() || !name().trim()} onClick={() => void action(async () => {
        await save(); props.close();
      })}>Сохранить</ui.Button>
    </div>
  }>
    <div class="harness-project-form">
      <label>Название<input value={name()} maxLength={80} onInput={(event) => setName(event.currentTarget.value)} /></label>
      <label>Инструкции для всех чатов проекта<textarea rows="5" maxLength={8192} value={instructions()}
        onInput={(event) => setInstructions(event.currentTarget.value)} /></label>
      <For each={files()}>{(file) => <div class="harness-image-actions"><span>{file.name}</span>
        <ui.Button variant="ghost" disabled={busy()} onClick={() => void action(() => api.removeProjectFile({ project: id(), file: file.id }))}>Убрать</ui.Button>
      </div>}</For>
      <ui.Button variant="ghost" disabled={busy() || !name().trim()} onClick={() => void action(async () => {
        const project = await save(); await api.attachProjectFile(project);
      })}>Добавить текстовый файл</ui.Button>
      <Show when={error()}><p role="alert">{error()}</p></Show>
    </div>
  </ui.Dialog>;
}
