import { Command, Ipc, MenuItem, Panel, Plugin, SettingsPage, Slot } from '@opencode/plugin/gui';
import { Schema } from 'effect';
import { For, Show, createEffect, createSignal, onCleanup, onMount } from 'solid-js';
import { Portal } from 'solid-js/web';
import { createResourceSampler } from '../lib/pc-resources.mjs';
import { join } from 'node:path';
import { Local } from './contract';
import { Models } from './local-ui';
import { startLocalMain } from './local-main.mjs';
import { createModeControl } from './mode-control.mjs';
import { createImageComposer, ImageControls, ImageHistory } from './image-composer';
import { createProjects, ProjectNavigation, ProjectPicker } from './project-ui';

const bytes = { usedBytes: Schema.Number, totalBytes: Schema.Number };
const temperature = Schema.optional(Schema.Number);
const ResourceStatus = Ipc.define({
  id: 'harness-local.resources',
  methods: {
    sample: { output: Schema.Struct({
      cpu: Schema.optional(Schema.Number),
      cpuTemperature: temperature,
      ram: Schema.Struct({ ...bytes, temperature }),
      gpu: Schema.optional(Schema.Struct({ ...bytes, percent: Schema.Number, temperature, memoryTemperature: temperature })),
    }) },
  },
});

const percent = (memory?: { usedBytes: number; totalBytes: number }) =>
  memory?.totalBytes ? Math.round(memory.usedBytes / memory.totalBytes * 100) : undefined;
const gib = (bytes: number) => (bytes / 1024 ** 3).toLocaleString(undefined, { maximumFractionDigits: 1 });
const memoryText = (memory?: { usedBytes: number; totalBytes: number }) =>
  memory && `${gib(memory.usedBytes)} / ${gib(memory.totalBytes)} ГиБ`;

function Resources(props) {
  const [sample, setSample] = createSignal<Awaited<ReturnType<typeof props.read>>>();
  const controller = new AbortController();
  let timer;
  async function refresh() {
    if (controller.signal.aborted) return;
    try {
      if (!document.hidden) setSample(await props.read({ signal: controller.signal }));
    } catch {
      setSample(undefined);
    } finally {
      if (!controller.signal.aborted) timer = setTimeout(refresh, 2500);
    }
  }
  onMount(refresh);
  onCleanup(() => {
    controller.abort();
    clearTimeout(timer);
  });

  const entries = () => {
    const value = sample();
    return [
      { label: 'CPU', value: value?.cpu, temperature: value?.cpuTemperature },
      { label: 'GPU', value: value?.gpu?.percent, temperature: value?.gpu?.temperature },
      { label: 'RAM', value: percent(value?.ram), detail: memoryText(value?.ram), temperature: value?.ram?.temperature },
      { label: 'VRAM', value: percent(value?.gpu), detail: memoryText(value?.gpu), temperature: value?.gpu?.memoryTemperature },
    ];
  };
  return <dl class="harness-resources" aria-label="Ресурсы компьютера" tabIndex={0}>
    <For each={entries()}>{(entry) => <div class="harness-resource" title={entry.detail ?? (entry.value === undefined ? 'Нет данных' : undefined)}>
      <dt>{entry.label}</dt>
      <dd aria-label={[entry.detail ?? (entry.value === undefined ? 'Нет данных' : `${entry.value}%`),
        entry.temperature === undefined ? undefined : `${entry.temperature} °C`].filter(Boolean).join(', ')}>
        <span class="harness-meter" aria-hidden="true">
          <span style={{ width: `${entry.value ?? 0}%` }} />
        </span>
        <span>{entry.value === undefined ? '—' : `${entry.value}%`}</span>
        <span class="harness-temperature">{entry.temperature === undefined ? '' : `${entry.temperature} °C`}</span>
      </dd>
    </div>}</For>
  </dl>;
}

const style = `
.harness-resources { width: 194px; margin: 3px 12px 6px; padding: 3px 8px;
  display: grid; gap: 2px; font: 12px/14px system-ui, sans-serif;
  color: var(--text-base, CanvasText); }
.harness-resources:focus-visible { outline: 2px solid var(--text-base, CanvasText); border-radius: 4px; outline-offset: 2px; }
.harness-resource, .harness-resource dd { display: grid; align-items: center; }
.harness-resource { grid-template-columns: 34px minmax(0, 1fr); }
.harness-resource dd { grid-template-columns: minmax(0, 1fr) 32px 36px; gap: 6px;
  margin: 0; text-align: right; font-variant-numeric: tabular-nums; }
.harness-temperature { color: var(--text-weak, currentColor); white-space: nowrap; }
.harness-meter { display: block; overflow: hidden; height: 3px; border-radius: 8px;
  background: color-mix(in srgb, currentColor 20%, transparent); }
.harness-meter > span { display: block; height: 100%; border-radius: 8px;
  background: var(--text-base, CanvasText); }
.harness-bottom { display: flex; align-items: center; flex-wrap: wrap; }
.harness-images { display: grid; align-content: start; gap: 10px; height: 100%; overflow: auto; padding: 16px; }
.harness-images textarea, .harness-images select { width: 100%; padding: 8px; border-radius: 6px;
  background: var(--surface-base, Canvas); color: var(--text-base, CanvasText);
  border: 1px solid var(--border-base, GrayText); }
.harness-images textarea { resize: vertical; min-height: 68px; }
.harness-images img { width: 100%; max-height: min(55vh, 520px); object-fit: contain; border-radius: 6px; }
.harness-image-actions, .harness-progress { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.harness-image-actions span { overflow-wrap: anywhere; }
.harness-image-search { display: inline-flex; align-items: center; gap: 6px; }
.harness-image-search select { width: auto; min-width: 0; }
.harness-reference-list { display: flex; flex-wrap: wrap; gap: 8px; }
.harness-reference { display: grid; gap: 4px; width: 100px; text-align: left; font-size: 11px; }
.harness-reference img { height: 64px; object-fit: cover; }
.harness-reference span { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.harness-editor { display: grid; gap: 12px; }
.harness-editor-viewport { display: grid; min-height: 220px; place-items: center; overflow: hidden; touch-action: none;
  border-radius: 8px; background-color: var(--surface-base, Canvas); }
.harness-editor-viewport[data-tool="hand"] { cursor: grab; }
.harness-editor-viewport[data-tool="hand"]:active { cursor: grabbing; }
.harness-editor-viewport:not([data-tool="hand"]) { cursor: crosshair; }
.harness-editor-layer { position: relative; width: fit-content; }
.harness-editor-layer img { display: block; max-width: min(75vw, 840px); max-height: 38vh; object-fit: contain; user-select: none; }
.harness-editor-layer canvas { position: absolute; width: 100%; height: 100%; inset: 0; opacity: .52; pointer-events: none; }
.harness-editor :is(input:not([type="range"]), select, button[aria-pressed]) {
  border: 1px solid var(--border-base, GrayText); border-radius: 5px; padding: 4px 8px;
  background: var(--surface-base, Canvas); color: var(--text-base, CanvasText); }
.harness-editor input[type="number"] { width: 78px; }
.harness-editor button[aria-pressed="true"] { background: var(--surface-raised-base-active, ButtonFace); outline: 1px solid currentColor; }
.harness-progress progress { max-width: 100%; }
.harness-image-mode [data-action="composer-model"],
.harness-image-mode [data-action="composer-attach"],
.harness-image-mode [data-action="composer-alternate-delivery"],
.harness-image-mode :is([data-action="composer-variant"], .composer-variant-default,
  [aria-label="Выбрать вариант модели"], [aria-label="Choose model variant"]) { display: none; }
form[data-harness-image-mode] [data-component="composer-editor"] + div.pointer-events-none { font-size: 0; }
form[data-harness-image-mode] [data-component="composer-editor"] + div.pointer-events-none::after {
  content: 'Опишите изображение'; font-size: 13px; }
form[data-harness-image-mode="harness:edit"] [data-component="composer-editor"] + div.pointer-events-none::after {
  content: 'Что изменить на изображении?'; }
[data-slot="vertical-tabs-mount"]:has(> [data-harness-project-portal]) > :not([data-harness-project-portal]) { display: none; }
[data-harness-project-portal] { display: flex; flex: 1; min-height: 0; }
.harness-project-dock { display: flex; flex: 0 0 clamp(180px, 20vw, 264px); min-height: 0; }
.harness-project-dock:empty { display: none; }
@media (max-width: 767px) {
  .harness-project-dock { position: absolute; z-index: 30; inset-block: 0; inset-inline-start: 0; width: min(280px, 84vw);
    background: var(--v2-background-bg-deep, Canvas); box-shadow: 4px 0 16px #0002; }
}
.harness-project-nav { display: flex; flex: 1; min-width: 0; flex-direction: column; padding: 8px; gap: 8px; }
.harness-nav-scroll { overflow-y: auto; min-height: 0; }
.harness-nav-new, .harness-nav-chat, .harness-nav-project-row button, .harness-nav-heading button {
  border-radius: 7px; font: inherit; text-align: left; min-width: 0; min-height: 30px; padding: 4px 8px;
}
.harness-nav-new { width: 100%; border: 1px solid var(--border-base, transparent); }
.harness-nav-heading { display: flex; align-items: center; justify-content: space-between; min-height: 32px;
  padding: 2px 8px; font-size: 12px; color: var(--text-weak, CanvasText); margin-top: 8px; }
.harness-nav-chat { display: block; width: 100%; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.harness-nav-project-row { display: flex; align-items: center; }
.harness-nav-project-name { flex: 1; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.harness-nav-project-chats { margin-inline-start: 12px; }
.harness-project-nav button:hover, .harness-nav-chat[aria-current="page"], .harness-composer-extra button:hover {
  background: var(--surface-base-hover, color-mix(in srgb, currentColor 8%, transparent)); }
.harness-composer-extra { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between;
  padding: 0 12px 8px; column-gap: 12px; row-gap: 4px; font-size: 12px; }
.harness-composer-extra label, .harness-project-picker, .harness-image-controls { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; }
.harness-composer-extra :is(button, select, summary) { border-radius: 6px; padding: 3px 7px; cursor: pointer; min-height: 26px; }
.harness-composer-extra select { max-width: 168px; }
.harness-composer-settings[open], .harness-image-controls :is(p, .harness-progress) { flex-basis: 100%; }
.harness-project-form { display: grid; gap: 12px; }
.harness-project-form label { display: grid; gap: 6px; }
.harness-project-form :is(input, textarea) { border: 1px solid var(--border-base, GrayText); border-radius: 7px; padding: 7px 9px; }
.harness-project-nav button:focus-visible, .harness-composer-extra :is(button, input, select, summary):focus-visible {
  outline: 2px solid currentColor; outline-offset: -2px; }
`;

export default Plugin.define({
  setup(ctx) {
    const api = ctx.main(ResourceStatus);
    const local = ctx.main(Local);
    const ui = ctx.ui;
    const css = document.createElement('style');
    css.textContent = style;
    document.head.append(css);
    const openModels = () => ctx.layout.settings('harness-models');
    const session = () => {
      const current = ctx.sessions.current();
      return current?.server.id === 'sidecar' && !current.pending ? current : undefined;
    };
    const [form, setForm] = createSignal<HTMLElement>();
    const [sidebar, setSidebar] = createSignal<HTMLElement>();
    const [dock, setDock] = createSignal<HTMLElement>();
    const storedDock = localStorage.getItem('harness.projects.dock');
    const [dockOpen, setDockOpen] = createSignal(storedDock === null
      ? window.innerWidth > 767 : storedDock === 'open');
    function toggleDock() {
      const open = !dockOpen();
      setDockOpen(open);
      localStorage.setItem('harness.projects.dock', open ? 'open' : 'closed');
    }
    let frame = 0;
    function findAnchors() {
      const composers = [...document.querySelectorAll<HTMLElement>('form[data-component="composer"]')];
      setForm(composers.find((element) => !!element.getClientRects().length));
      const nativeSidebar = document.querySelector<HTMLElement>('[data-slot="vertical-tabs-mount"]');
      setSidebar(nativeSidebar ?? undefined);
      const shell = document.querySelector('[data-slot="composer-touch-bar-mount"]')?.previousElementSibling;
      const main = shell?.querySelector(':scope > main') ?? form()?.closest('main');
      if (nativeSidebar || !main?.parentElement) {
        dock()?.remove();
        setDock(undefined);
      } else if (dock()?.nextElementSibling !== main) {
        const target = dock() ?? document.createElement('aside');
        target.id = 'harness-project-dock';
        target.className = 'harness-project-dock';
        main.before(target);
        setDock(target);
      }
      if (!localStorage.getItem('harness.projects.sidebar-initialized')) {
        const toggle = document.querySelector<HTMLElement>('[aria-controls="vertical-tabs-sidebar"]');
        if (toggle) {
          localStorage.setItem('harness.projects.sidebar-initialized', '1');
          if (toggle.getAttribute('aria-expanded') === 'false' && !ctx.layout.narrow()) toggle.click();
        }
      }
    }
    const scheduleAnchors = () => { cancelAnimationFrame(frame); frame = requestAnimationFrame(findAnchors); };
    const observer = new MutationObserver(scheduleAnchors);
    observer.observe(document.body, { subtree: true, childList: true, attributes: true, attributeFilter: ['hidden', 'data-state'] });
    scheduleAnchors();
    const projects = createProjects(ctx, local);
    const images = createImageComposer(ctx, local, projects, session, form);
    const isAvailable = () => !!ctx.servers.get('sidecar')?.connected
      && (!ctx.sessions.current() || ctx.sessions.current()?.server.id === 'sidecar');
    const modeControl = createModeControl({
      isAvailable, mode: () => isAvailable() ? images.mode() : '', setMode: images.setMode,
    });
    Object.assign(window, { hMode: modeControl });
    const unbindComposer = images.mount();
    createEffect(() => document.documentElement.classList.toggle('harness-image-mode', isAvailable() && !!images.mode()));
    createEffect(() => {
      const composer = form();
      const mode = images.mode();
      if (!composer || !isAvailable() || !mode) return;
      composer.dataset.harnessImageMode = mode;
      onCleanup(() => { delete composer.dataset.harnessImageMode; });
    });
    ctx.add(Slot, { at: 'window.bottom', render: () => <>
      <Show when={projects.server()?.connected && (sidebar() ?? (dockOpen() && dock()))} keyed>{(mount) => <Portal mount={mount} ref={(element) => { element.dataset.harnessProjectPortal = ''; }}>
        <ProjectNavigation state={projects} />
      </Portal>}</Show>
      <Show when={isAvailable() && form()} keyed>{(mount) => <Portal mount={mount}>
        <div class="harness-composer-extra">
          <ProjectPicker state={projects} session={session} form={form} draft={images.draft} imageDraft={images.state} restoreDraft={images.restoreDraft} />
          <Show when={images.mode()}><ImageControls images={images} /></Show>
        </div>
      </Portal>}</Show>
      <div class="harness-bottom">
        <Resources read={api.sample} />
        <Show when={projects.server()?.connected && dock() && !sidebar()}>
          <button type="button" class="harness-project-toggle" aria-controls="harness-project-dock"
            aria-expanded={dockOpen()} onClick={toggleDock}>Проекты</button>
        </Show>
        <ui.Button size="small" variant="ghost" onClick={openModels}>Модели</ui.Button>
      </div>
    </> });
    ctx.add(SettingsPage, { id: 'harness-models', title: 'Локальные модели', render: () => <Models api={local} ui={ui} /> });
    ctx.add(Command, () => ({
      id: 'images', title: 'Генерация изображений', slash: { name: 'image' }, enabled: isAvailable(), run: () => images.setMode('harness:generate'),
    }));
    ctx.add(Panel, {
      id: 'images', region: 'side',
      mobile: { title: 'Изображения', order: 50, kind: 'menu' },
      list: ({ open }) => open.includes('images') ? [{ id: 'images', title: 'Изображения', closable: 'compact' }] : [],
      render: (input) => <ImageHistory session={input.session} images={images} />,
    });
    ctx.add(MenuItem, () => ({ menu: 'session.panel', id: 'images', title: 'История изображений', run: images.history }));
    return () => {
      if (Reflect.get(window, 'hMode') === modeControl) Reflect.deleteProperty(window, 'hMode');
      observer.disconnect();
      cancelAnimationFrame(frame);
      unbindComposer();
      dock()?.remove();
      document.documentElement.classList.remove('harness-image-mode');
      css.remove();
    };
  },
  async main(ctx) {
    const sample = createResourceSampler({
      temperaturePath: process.env.HARNESS_OPENCODE_PLUGIN
        ? join(process.env.HARNESS_OPENCODE_PLUGIN, '..', 'lib', 'pc-temperatures.ps1') : undefined,
    });
    ctx.provide(ResourceStatus, { sample });
    await startLocalMain(ctx, Local);
  },
});
