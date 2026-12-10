import { For, Show, createEffect, createResource, createSignal, onCleanup } from 'solid-js';
import { ImageEditor } from './image-editor';

const status = {
  prepare: 'Подготовка…', download: 'Скачивание движка…', pull: 'Скачивание модели…',
  verify: 'Проверка файлов…', extract: 'Установка движка…', start: 'Запуск…',
  hash: 'Проверка GGUF…', upload: 'Копирование модели…', create: 'Добавление модели…',
  'verify-installation': 'Проверка установки…', 'download-runtime': 'Скачивание движка…',
  'download-model': 'Скачивание модели…', 'verify-runtime': 'Проверка движка…',
  'verify-model': 'Проверка модели…', 'extract-runtime': 'Установка движка…',
  'prepare-image': 'Подготовка исходника…', generate: 'Создание изображения…', edit: 'Редактирование изображения…',
  'image-prompt': 'Qwen готовит описание…', 'image-search': 'Поиск референсов…', 'image-rank': 'Проверка изображений…',
  'image-segment': 'Выделение объекта…', segment: 'Выделение объекта…',
};

const size = (bytes: number) => (bytes / 1024 ** 3).toLocaleString('ru', { maximumFractionDigits: 1 }) + ' ГиБ';
const message = (error: unknown) => error instanceof Error ? error.message : String(error);

function TaskProgress(props) {
  const progress = () => props.api.state()?.progress;
  return <div class="harness-progress" role="status">
    <Show when={progress()}>{(value) => <>
      <span>{status[value().phase] ?? 'Выполняется…'}</span>
      <progress aria-label="Ход операции" max="100" attr:value={value().percent} />
      <props.ui.Button variant="ghost" onClick={() => props.api.cancel().catch(() => {})}>Отменить</props.ui.Button>
    </>}</Show>
  </div>;
}

export function Models(props) {
  const api = props.api;
  const ui = props.ui;
  const [models, modelActions] = createResource(() => api.models());
  const [context, contextActions] = createResource(() => api.context());
  const [searchProvider, searchActions] = createResource(() => api.searchProvider());
  const [error, setError] = createSignal('');
  const [busy, setBusy] = createSignal(false);
  const disabled = () => busy() || Boolean(api.state()?.kind);
  const currentModels = () => models.error ? undefined : models.latest;
  const currentContext = () => context.error ? undefined : context.latest;
  const currentSearch = () => searchProvider.error ? undefined : searchProvider.latest;
  const failure = () => error() || [models.error, context.error, searchProvider.error].find(Boolean);
  async function operation(run: () => Promise<unknown>) {
    if (disabled()) return;
    setBusy(true);
    setError('');
    try {
      await run();
      await Promise.all([modelActions.refetch(), contextActions.refetch(), searchActions.refetch()]);
    } catch (failure) { setError(message(failure)); }
    finally { setBusy(false); }
  }
  const library = () => {
    const current = currentModels();
    if (!current) return [];
    const extras = current.installed.filter((item) => !current.catalogue.some((entry) => entry.name === item.name));
    return [...current.catalogue, ...extras.map((item) => ({ ...item, label: item.name, description: 'Импорт GGUF' }))];
  };
  return <ui.SettingsLayout title="Локальные модели" actions={
    <ui.Button disabled={disabled()} onClick={() => void operation(() => api.importModel())}>Импорт GGUF</ui.Button>
  }>
    <TaskProgress api={api} ui={ui} />
    <Show when={failure()}>
      {(failure) => <div class="harness-image-actions">
        <p role="alert">{message(failure())}</p>
        <ui.Button disabled={disabled()} onClick={() => void operation(async () => {})}>Обновить</ui.Button>
      </div>}
    </Show>
    <ui.SettingsSection title="Контекст Qwen 3.8">
      <ui.SettingsRow title="Размер контекста" description={currentContext()?.warning ?? (currentContext()?.active
        ? `Активный контекст: ${currentContext().active / 1024}K.` : '128K доступно при достаточной видеопамяти.')}>
        <select aria-label="Размер контекста Qwen 3.8" disabled={disabled() || !currentContext()}
          value={currentContext()?.requested ?? 65536}
          onChange={(event) => { const value = Number(event.currentTarget.value); void operation(() => api.changeContext(value)); }}>
          <option value="65536">64K</option>
          <option value="131072">128K</option>
        </select>
      </ui.SettingsRow>
    </ui.SettingsSection>
    <ui.SettingsSection title="Интернет">
      <ui.SettingsRow title="Провайдер поиска" description="Для подключения дополнительных провайдеров используйте настройки OpenCode.">
        <select aria-label="Провайдер поиска" disabled={disabled() || !currentSearch()} value={currentSearch()}
          onChange={(event) => { const value = event.currentTarget.value; void operation(() => api.changeSearchProvider(value)); }}>
          <option value="exa">Exa</option>
          <option value="tinyfish">TinyFish</option>
          <option value="tavily">Tavily</option>
          <option value="firecrawl">Firecrawl</option>
          <option value="parallel">Parallel</option>
          <option value="offline">Поиск отключён</option>
        </select>
      </ui.SettingsRow>
    </ui.SettingsSection>
    <ui.SettingsSection title="Каталог">
      <Show when={models.loading && !currentModels()}><p role="status">Загрузка…</p></Show>
      <For each={library()}>{(item) => {
        const installed = () => currentModels()?.installed.find((entry) => entry.name === item.name);
        return <ui.SettingsRow title={item.label} description={
          [item.description, item.sizeBytes ? size(item.sizeBytes) : '', installed()?.loaded ? 'В памяти' : ''].filter(Boolean).join(' · ')
        }>
          <Show when={installed()} fallback={
            <ui.Button disabled={disabled()} onClick={() => void operation(() => api.install(item.name))}>Скачать</ui.Button>
          }>
            <ui.Button variant="ghost" disabled={disabled()} onClick={() => void operation(() => api.deleteModel(item.name))}>Удалить</ui.Button>
          </Show>
        </ui.SettingsRow>;
      }}</For>
    </ui.SettingsSection>
  </ui.SettingsLayout>;
}

export function Images(props) {
  const api = props.api;
  const ui = props.ui;
  const [prompt, setPrompt] = createSignal('');
  const [sources, setSources] = createSignal<{ id: string; title: string }[]>([]);
  onCleanup(() => { void Promise.allSettled(sources().map(({ id }) => api.forgetImage(id))); });
  const [parent, setParent] = createSignal('');
  const savedSearch = localStorage.getItem('harness.image.search');
  const [search, setSearch] = createSignal<'auto' | 'always' | 'off'>(savedSearch === 'off' || savedSearch === 'always' ? savedSearch : 'auto');
  const [model, setModel] = createSignal<'klein' | 'dev'>(localStorage.getItem('harness.image.model') === 'dev' ? 'dev' : 'klein');
  createEffect(() => localStorage.setItem('harness.image.search', search()));
  createEffect(() => localStorage.setItem('harness.image.model', model()));
  const [error, setError] = createSignal('');
  const [busy, setBusy] = createSignal(false);
  const [selected, setSelected] = createSignal('');
  const session = () => props.session.pending ? undefined : props.session.id;
  const [images, { refetch }] = createResource(session, (id) => api.images(id));
  const currentImages = () => images.error ? [] : images.latest ?? [];
  const selectedEntry = () => currentImages().find((entry) => entry.id === selected());
  const [preview, previewActions] = createResource(() => {
    const id = selected();
    const chat = session();
    return id && chat ? { session: chat, id } : undefined;
  }, async (key) => ({ key, url: await api.preview(key) }));
  const currentPreview = () => {
    if (preview.error) return undefined;
    const item = preview.latest;
    return item?.key?.session === session() && item?.key?.id === selected() ? item : undefined;
  };
  createEffect(() => {
    const rows = currentImages();
    if (rows?.length && !rows.some((row) => row.id === selected())) setSelected(rows[0].id);
  });
  createEffect(() => {
    session();
    setParent('');
  });
  function openEditor(key) {
    props.dialogs.open((dialog) => <ImageEditor image={key} api={api} ui={ui} Progress={TaskProgress} close={dialog.close}
      onResult={(id) => { void Promise.resolve(refetch()).then(() => setSelected(id)); }}
      onReturn={async (image) => {
        const uri = await api.chatPreview(image);
        await props.session.server.client.session.prompt({
          sessionID: image.session, text: 'Результат редактирования', resume: false,
          files: [{ uri, name: 'Изображение.png', source: { type: 'inline' } }],
        });
        props.onReturn();
      }} />);
  }
  async function action(fn: () => Promise<unknown>) {
    if (busy()) return;
    setBusy(true);
    setError('');
    try { await fn(); }
    catch (failure) { setError(message(failure)); }
    finally { setBusy(false); }
  }
  return <section class="harness-images" aria-label="Изображения">
    <label for="harness-image-prompt">{parent() ? 'Что изменить?' : 'Что создать?'}</label>
    <textarea id="harness-image-prompt" rows="3" maxLength={4000} value={prompt()}
      onInput={(event) => setPrompt(event.currentTarget.value)} />
    <div class="harness-image-actions">
      <ui.Button variant="ghost" disabled={busy() || !session()} onClick={() => void action(async () => {
        const files = await api.pickImages(session());
        setSources((current) => [...current, ...files]);
      })}>Добавить изображения</ui.Button>
      <label class="harness-image-search">Поиск референсов
        <select value={search()} disabled={busy()} onChange={(event) => setSearch(event.currentTarget.value as ReturnType<typeof search>)}>
          <option value="auto">Авто</option>
          <option value="always">Всегда</option>
          <option value="off">Выключен</option>
        </select>
      </label>
      <ui.Button variant="contrast" disabled={!session() || !prompt().trim() || busy() || Boolean(api.state()?.kind)}
        onClick={() => void action(async () => {
          const key = session();
          if (!key) return;
          const id = await api.makeImage({ session: key, prompt: prompt(), sources: sources().map((file) => file.id),
            parent: parent() || undefined, model: model(), search: search(),
          });
          await refetch();
          setSelected(id);
        })}>{parent() || sources().length ? 'Применить' : 'Создать'}</ui.Button>
    </div>
    <Show when={parent()}><div class="harness-image-actions"><span>Из истории · {parent().slice(0, 8)}</span>
      <ui.Button variant="ghost" disabled={busy()} onClick={() => setParent('')}>Убрать</ui.Button>
    </div></Show>
    <For each={sources()}>{(file) => <div class="harness-image-actions"><span>{file.title}</span>
      <ui.Button variant="ghost" disabled={busy() || !session()} onClick={() => void action(async () => {
        const chat = session();
        const id = await api.importImage({ session: chat, source: file.id });
        setSources((items) => items.filter((item) => item.id !== file.id));
        await refetch();
        setSelected(id);
        openEditor({ session: chat, id });
      })}>Редактировать</ui.Button>
      <ui.Button variant="ghost" disabled={busy()} onClick={() => void action(async () => {
        await api.forgetImage(file.id);
        setSources((items) => items.filter(({ id }) => id !== file.id));
      })}>Убрать</ui.Button>
    </div>}</For>
    <details>
      <summary>Расширенные настройки</summary>
      <div class="harness-image-actions">
        <label class="harness-image-search">Модель ComfyUI
          <select value={model()} disabled={busy()} onChange={(event) => setModel(event.currentTarget.value as ReturnType<typeof model>)}>
            <option value="klein">FLUX.2 Klein 9B FP8 · быстрая</option>
            <option value="dev">FLUX.2 Dev Q4 · качество</option>
          </select>
        </label>
        <ui.Button variant="ghost" disabled={busy() || Boolean(api.state()?.kind)}
          onClick={() => void action(() => api.prepareImage(model()))}>Установить модель</ui.Button>
        <ui.Button variant="ghost" disabled={busy() || Boolean(api.state()?.kind)}
          onClick={() => void action(() => api.prepareLama())}>Подготовить редактор</ui.Button>
      </div>
    </details>
    <Show when={api.state()?.kind === 'image'}><TaskProgress api={api} ui={ui} /></Show>
    <Show when={error() || (images.error && message(images.error)) || (preview.error && message(preview.error))}>
      {(text) => <div class="harness-image-actions">
        <p role="alert">{text()}</p>
        <ui.Button disabled={busy()} onClick={() => void action(async () => {
          await refetch();
          if (selected()) await previewActions.refetch();
        })}>Обновить</ui.Button>
      </div>}
    </Show>
    <Show when={currentPreview()}>{(item) => <>
      <img src={item().url} alt={selectedEntry()?.prompt ?? 'Созданное изображение'} />
      <div class="harness-image-actions">
        <ui.Button variant="ghost" disabled={busy()} onClick={() => { setParent(item().key.id); setPrompt(''); document.getElementById('harness-image-prompt')?.focus(); }}>Продолжить по описанию</ui.Button>
        <ui.Button variant="ghost" disabled={busy()} onClick={() => openEditor(item().key)}>Редактировать</ui.Button>
        <ui.Button variant="ghost" onClick={() => void action(() => api.saveImage(item().key))}>Сохранить PNG</ui.Button>
      </div>
      <Show when={selectedEntry()?.notice}>{(notice) => <p role="status">{notice()}</p>}</Show>
      <Show when={selectedEntry()?.references?.length}>
        <div class="harness-reference-list" aria-label="Использованные референсы">
          <For each={selectedEntry()?.references}>{(ref, index) => <Reference api={api} image={item().key} reference={ref} index={index()} />}</For>
        </div>
      </Show>
    </>}</Show>
    <Show when={currentImages().length > 1}>
      <label for="harness-image-history">Изображения в диалоге</label>
      <select id="harness-image-history" value={selected()} onChange={(event) => setSelected(event.currentTarget.value)}>
        <For each={currentImages()}>{(entry) => <option value={entry.id}>{entry.prompt.slice(0, 110)}</option>}</For>
      </select>
    </Show>
  </section>;
}

function Reference(props) {
  const [image] = createResource(() => ({ ...props.image, index: props.index }), (key) => props.api.referencePreview(key));
  return <button type="button" class="harness-reference" onClick={() => void props.api.openReference(props.reference.url)}>
    <Show when={!image.error && image.latest}>{(url) => <img src={url()} alt="" />}</Show>
    <span>{props.reference.title}</span>
  </button>;
}
