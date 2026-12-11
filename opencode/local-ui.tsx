import { For, Show, createEffect, createResource, createSignal } from 'solid-js';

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

export function TaskProgress(props) {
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
