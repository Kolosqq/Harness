import { Command, Ipc, MenuItem, Panel, Plugin, SettingsPage, Slot } from '@opencode/plugin/gui';
import { Schema } from 'effect';
import { For, createEffect, createSignal, onCleanup, onMount } from 'solid-js';
import { createResourceSampler } from '../lib/pc-resources.mjs';
import { join } from 'node:path';
import { Local } from './contract';
import { Images, Models } from './local-ui';
import { startLocalMain } from './local-main.mjs';
import { createModeControl } from './mode-control.mjs';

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
.harness-image-mode [data-component="composer-scroll"],
.harness-image-mode [data-action="composer-attach"],
.harness-image-mode [data-action="composer-model"],
.harness-image-mode [data-slot="composer-actions"] { display: none; }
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
      return current?.server.id === 'sidecar' ? current : undefined;
    };
    const imageKey = `${ctx.id}:images`;
    const [openingImageSession, setOpeningImageSession] = createSignal(false);
    const [requestedImageSession, setRequestedImageSession] = createSignal('');
    const openImages = async () => {
      const current = session();
      if (current && !current.pending) { ctx.layout.open(imageKey, current); return; }
      const server = ctx.servers.get('sidecar');
      if (!server?.connected || openingImageSession()) return;
      setOpeningImageSession(true);
      try {
        const created = await server.client.session.create({ title: 'Изображения' }, { signal: ctx.signal });
        setRequestedImageSession(created.id);
        ctx.tabs.open({ server: server.id, id: created.id }, { focus: true });
      } catch (error) {
        if (!ctx.signal.aborted) ctx.toast.show({ variant: 'error', title: 'Не удалось открыть изображения', description: error.message });
      } finally { setOpeningImageSession(false); }
    };
    createEffect(() => {
      const current = session();
      if (current && current.id === requestedImageSession() && !current.pending) {
        setRequestedImageSession('');
        ctx.layout.open(imageKey, current);
      }
    });
    const isAvailable = () => !!ctx.servers.get('sidecar')?.connected && !openingImageSession();
    const isImageMode = () => {
      const current = session();
      return !!current && ctx.layout.state(imageKey, current) === 'visible';
    };
    const modeControl = createModeControl({
      isAvailable, isImageMode, openImages,
      closeImages() {
        const current = session();
        if (current && isImageMode()) ctx.layout.close(imageKey, current);
      },
    });
    Object.assign(window, { hMode: modeControl });
    createEffect(() => document.documentElement.classList.toggle('harness-image-mode', isImageMode()));
    ctx.add(Slot, { at: 'window.bottom', render: () => <div class="harness-bottom">
      <Resources read={api.sample} />
      <ui.Button size="small" variant="ghost" onClick={openModels}>Модели</ui.Button>
    </div> });
    ctx.add(SettingsPage, { id: 'harness-models', title: 'Локальные модели', render: () => <Models api={local} ui={ui} /> });
    ctx.add(Command, () => ({
      id: 'images', title: 'Изображения', slash: { name: 'image' }, enabled: !!ctx.servers.get('sidecar')?.connected, run: openImages,
    }));
    ctx.add(Panel, {
      id: 'images', region: 'side',
      mobile: { title: 'Изображения', order: 50, kind: 'menu' },
      list: ({ open }) => open.includes('images') ? [{ id: 'images', title: 'Изображения', closable: 'compact' }] : [],
      render: (input) => <Images session={input.session} api={local} ui={ui} dialogs={ctx.dialogs}
        onReturn={() => ctx.layout.close(imageKey, input.session)} />,
    });
    ctx.add(MenuItem, () => ({ menu: 'session.panel', id: 'images', title: 'Изображения', run: () => void openImages() }));
    return () => {
      if (Reflect.get(window, 'hMode') === modeControl) Reflect.deleteProperty(window, 'hMode');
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
