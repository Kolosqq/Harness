import { BrowserWindow, dialog, nativeImage, shell } from 'electron';
import { randomUUID } from 'node:crypto';
import { copyFile, lstat, mkdir, open, readFile, readdir, rename, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { basename, extname, isAbsolute, join } from 'node:path';

export async function startLocalMain(ctx, contract) {
  const profile = process.env.HARNESS_OPENCODE_PROFILE;
  const plugin = process.env.HARNESS_OPENCODE_PLUGIN;
  if (!profile || !plugin) return;
  const requireNative = createRequire(join(plugin, 'package.json'));
  const { createProjectStore, projectContextText, PROJECT_FILE_EXTENSIONS } = requireNative('./project-context.mjs');
  const projects = createProjectStore(profile);
  const { createOllamaRuntime, OLLAMA_MODEL_CATALOG } = requireNative('../lib/ollama-runtime.mjs');
  const { createGpuGate, startInferenceGateway } = requireNative('../lib/ollama-gateway.mjs');
  const { createComfyUiAdapter } = requireNative('../lib/comfyui.mjs');
  const { COMFYUI_RELEASE } = requireNative('../lib/comfyui-install.mjs');
  const { discoverReferences, rankReferences, referencePage, writeImagePrompt } = requireNative('../lib/image-references.mjs');
  const { editImage, prepareLama } = requireNative('../lib/image-editor.mjs');
  const { createLlamaRuntime } = requireNative('../lib/llama-runtime.mjs');
  const { localModelName, openGguf, versionedImportName } = requireNative('../lib/gguf.mjs');
  const ollama = createOllamaRuntime({ directory: join(profile, 'ollama'), port: Number(process.env.HARNESS_OLLAMA_PORT ?? 11436) });
  const llama = createLlamaRuntime({ root: join(profile, 'llama'), port: Number(process.env.HARNESS_LLAMA_PORT ?? 11438) });
  const comfy = createComfyUiAdapter({ root: join(profile, 'comfyui') });
  const comfyPython = join(profile, 'comfyui', `runtime-${COMFYUI_RELEASE}`, 'python_embeded', 'python.exe');
  const editorRoot = join(profile, 'comfyui', 'editor');
  const token = (await readFile(join(profile, 'ollama-token'), 'utf8')).trim();
  const configPath = join(profile, 'config', 'opencode', 'opencode.json');
  const readSettings = () => readFile(configPath, 'utf8').then(JSON.parse);
  const configuration = await readSettings();
  let pendingChange = Promise.resolve();
  function gatewayPort(id) {
    const url = new URL(configuration.providers[id].settings.baseURL);
    if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || !url.port) throw new Error('Шлюз должен использовать локальный HTTP-порт.');
    return Number(url.port);
  }
  if (ctx.signal.aborted) return;
  await syncLimit(65536);
  if (ctx.signal.aborted) return;
  const gate = createGpuGate();
  const gateway = await startInferenceGateway({
    port: gatewayPort('ollama'), token, runtime: ollama, gate,
    kind: 'ollama',
    beforeText: async (signal) => { await comfy.stop(); signal.throwIfAborted(); await stopLlama(); },
    async ensureReady(requestSignal) {
      const signal = AbortSignal.any([ctx.signal, requestSignal]);
      const status = await ollama.status(signal);
      if (status.state === 'stopped' && await ollama.start({ signal }).then((value) => value.state) === 'managed') return;
      if (status.state === 'unavailable') throw new Error('Скачайте локальную модель в каталоге Harness.');
      if (status.state !== 'managed') throw new Error('Порт управляемого Ollama занят другой программой.');
    },
  });
  let llamaGateway;
  ctx.onCleanup(async () => {
    await Promise.allSettled([gateway.close(), llamaGateway?.close()]);
    await Promise.allSettled([ollama.stop(), stopLlama(), comfy.stop()]);
  });
  llamaGateway = await startInferenceGateway({
    port: gatewayPort('harness-llama'), token, runtime: { ...llama, stop: stopLlama }, gate,
    kind: 'llama', idleMs: 5 * 60_000, allowDiscovery: false,
    beforeText: async (signal) => { await comfy.stop(); await ollama.unloadOwnedModels(AbortSignal.any([ctx.signal, signal])); },
    async ensureReady(requestSignal) {
      const signal = AbortSignal.any([ctx.signal, requestSignal]);
      const status = await llama.status(signal);
      if (status.state === 'unavailable') throw new Error('Скачайте Qwen 3.8 в каталоге Harness.');
      if (status.state === 'external') throw new Error('Порт llama.cpp занят другой программой.');
      const started = status.state === 'managed' ? status : await llama.start({ signal });
      await syncLimit(started.activeContext);
    },
  });
  const sources = new Map();
  const limits = new Map([['.jpg', 'image/jpeg'], ['.jpeg', 'image/jpeg'], ['.png', 'image/png'], ['.webp', 'image/webp']]);
  function changeSettings(change) {
    const pending = pendingChange.then(async () => {
      const settings = await readSettings();
      if (!change(settings)) return;
      const staging = `${configPath}.${randomUUID()}.tmp`;
      await writeFile(staging, JSON.stringify(settings, null, 2), { flag: 'wx' });
      await rename(staging, configPath);
    });
    pendingChange = pending.catch(() => {});
    return pending;
  }
  let task;
  function update(progress) {
    if (!task) return;
    const phase = progress.stage ?? progress.phase;
    const completed = progress.completed ?? progress.receivedBytes;
    const total = progress.total ?? progress.totalBytes;
    const percent = Number.isFinite(completed) && Number.isFinite(total) && total > 0
      ? Math.max(0, Math.min(100, Math.floor(completed / total * 100))) : undefined;
    task.progress = { phase, percent };
    provider.changed();
  }

  async function run(kind, caller, fn) {
    if (task) throw new Error('Дождитесь завершения текущей операции.');
    const release = gate.acquire(kind === 'models' ? 'ollama' : kind, true);
    if (!release) throw new Error('Видеокарта занята. Дождитесь завершения текущего запроса.');
    const cancel = new AbortController();
    const signal = AbortSignal.any([cancel.signal, caller.signal, ctx.signal]);
    task = { kind, cancel, window: caller.window };
    update({ phase: 'prepare' });
    try { return await fn(signal); }
    finally { task = undefined; release(); provider.changed(); }
  }

  async function start(signal) {
    const status = await ollama.start({ signal, onProgress: update });
    if (status.state !== 'managed') throw new Error('Порт управляемого Ollama занят другой программой.');
  }

  async function syncLimit(context) {
    if (context !== 65536 && context !== 131072) return;
    await changeSettings((settings) => {
      const config = settings.providers['harness-llama'].models[llama.model.name];
      if (config.limit.context === context && config.limit.input === context) return false;
      config.limit = { ...config.limit, input: context, context };
      return true;
    });
  }

  async function stopLlama() {
    await llama.stop();
    await syncLimit(65536);
  }

  function gallery(session) {
    if (!/^ses_[a-zA-Z0-9]+$/u.test(session)) throw new Error('Откройте локальный диалог.');
    return join(profile, 'images', session);
  }

  function imagePath(session, id) {
    if (!/^[a-f0-9-]{36}$/u.test(id)) throw new Error('Изображение не найдено.');
    return join(gallery(session), `${id}.png`);
  }

  async function loadLocalSource(selected, signal) {
    const file = await open(selected.path, 'r');
    try {
      const stat = await file.stat();
      if (!stat.isFile() || ['dev', 'ino', 'mtimeMs', 'size'].some((key) => stat[key] !== selected.identity[key])) {
        throw new Error('Исходное изображение изменилось. Выберите его снова.');
      }
      const bytes = await file.readFile({ signal });
      if (bytes.length !== stat.size || (await file.stat()).mtimeMs !== stat.mtimeMs) throw new Error('Исходное изображение изменилось.');
      return { bytes, mimeType: selected.mimeType };
    } finally { await file.close(); }
  }

  async function completeImagePrompt(system, user, signal) {
    await comfy.stop();
    await ollama.unloadOwnedModels(signal);
    const status = await llama.status(signal);
    if (status.state === 'unavailable') throw new Error('Скачайте Qwen 3.8 в каталоге Harness для подготовки промпта.');
    if (status.state === 'external') throw new Error('Порт llama.cpp занят другой программой.');
    try {
      if (status.state !== 'managed') await llama.start({ signal });
      const response = await fetch(`http://127.0.0.1:${llama.port}/v1/chat/completions`, {
        method: 'POST', signal, headers: { Authorization: `Bearer ${llama.apiKey}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model: llama.model.name, max_tokens: 700, temperature: 0.2, chat_template_kwargs: { enable_thinking: false },
          response_format: { type: 'json_object' },
          messages: [{ role: 'system', content: system }, { role: 'user', content: user }],
        }),
      });
      if (!response.ok) throw new Error(`Ошибка подготовки промпта Qwen (HTTP ${response.status}).`);
      return (await response.json()).choices?.[0]?.message?.content;
    } finally {
      await stopLlama();
    }
  }

  function referencePath(session, id, index) {
    if (!Number.isInteger(index) || index < 0 || index > 1) throw new Error('Референс не найден.');
    return imagePath(session, id).replace(/\.png$/u, `.ref-${index}.jpg`);
  }

  async function storeImage(session, { prompt, model, parent, bytes, references = [], notice }) {
    const directory = gallery(session);
    const id = randomUUID();
    await mkdir(directory, { recursive: true });
    await writeFile(imagePath(session, id), bytes, { flag: 'wx' });
    await Promise.all(references.map((ref, index) => writeFile(referencePath(session, id, index), ref.bytes, { flag: 'wx' })));
    const note = join(directory, `${id}.json`);
    await writeFile(`${note}.tmp`, JSON.stringify({
      id, prompt, model, parent, date: Date.now(), references: references.map(({ title, url }) => ({ title, url })), notice,
    }), { flag: 'wx' });
    await rename(`${note}.tmp`, note);
    return id;
  }

  function pixels(values, count) {
    if (!Array.isArray(values) || values.length !== count || values.some((value) => !Number.isInteger(value) || value < 0 || value > 8192)) {
      throw new Error('Укажите размеры в целых пикселях.');
    }
    return values;
  }

  async function segmentImage(source, subject, signal) {
    if (typeof subject !== 'string' || !subject.trim() || subject.length > 260) throw new Error('Укажите объект для выделения.');
    await stopLlama();
    await ollama.unloadOwnedModels(signal);
    update({ phase: 'image-segment' });
    try {
      return (await comfy.segment({
        source: { bytes: source, mimeType: 'image/png' }, subject: subject.trim(), allowDownload: false, signal, onProgress: update,
      })).bytes;
    } finally { await comfy.stop(); }
  }

  async function applyImageEdit(source, options, mask, signal) {
    await stopLlama();
    await ollama.unloadOwnedModels(signal);
    try {
      return await editImage({ source, mask, options, python: comfyPython, root: editorRoot, comfy, signal, onProgress: update });
    } finally { await comfy.stop(); }
  }

  async function applyImageCommand({ command, prompt, source, model, signal }) {
    const diffusion = model === 'dev' ? 'dev' : 'flux';
    switch (command?.operation) {
      case 'erase':
      case 'replace':
        return applyImageEdit(source, { model: command.operation === 'erase' ? 'lama' : diffusion, prompt },
          await segmentImage(source, command.subject, signal), signal);
      case 'extend': {
        const margins = pixels(command.margins, 4);
        if (!margins.some(Boolean)) throw new Error('Укажите стороны расширения.');
        return applyImageEdit(source, { model: diffusion, margins, prompt: extensionPrompt(prompt) }, undefined, signal);
      }
      case 'crop':
        return applyImageEdit(source, { crop: pixels(command.crop, 4) }, undefined, signal);
      case 'resize':
        return applyImageEdit(source, { resize: pixels(command.resize, 2) }, undefined, signal);
    }
  }

  function extensionPrompt(description = '') {
    return `Continue the scene naturally beyond the original edges. Use matching colors, lighting, perspective and texture. Fill the expanded canvas without any visible border. ${description}`;
  }

  const provider = ctx.provide(contract, {
    state: () => ({ ...(task ? { kind: task.kind, progress: task.progress } : {}) }),
    projects: () => projects.list(),
    saveProject: (input) => projects.save(input),
    assignProject: (input) => projects.assign(input),
    removeProject: (id) => projects.remove(id),
    removeProjectFile: (input) => projects.removeFile(input),
    async attachProjectFile(id, caller) {
      const owner = BrowserWindow.fromId(caller.window);
      if (!owner) return;
      const selected = await dialog.showOpenDialog(owner, {
        title: 'Добавить файл в контекст проекта',
        filters: [{ name: 'Текстовые файлы', extensions: [...PROJECT_FILE_EXTENSIONS] }],
        properties: ['openFile'],
      });
      if (!selected.canceled && selected.filePaths[0]) await projects.attach(id, selected.filePaths[0]);
    },
    async models(_input, caller) {
      const { state } = await ollama.status(caller.signal);
      const installed = state === 'managed' ? (await ollama.client.library(caller.signal)).models : [];
      const llamaStatus = await llama.status(caller.signal);
      const primary = { ...llama.model, description: 'Основная модель · llama.cpp CUDA' };
      if (llamaStatus.state === 'managed' || llamaStatus.state === 'stopped') {
        installed.unshift({ name: primary.name, loaded: llamaStatus.state === 'managed', sizeBytes: primary.sizeBytes });
      }
      return {
        catalogue: [primary, ...OLLAMA_MODEL_CATALOG].map(({ name, label, description, sizeBytes }) => ({ name, label, description, sizeBytes })),
        installed: installed.map(({ name, loaded, sizeBytes }) => ({ name, loaded, sizeBytes })),
      };
    },
    install(name, caller) {
      if (name === llama.model.name) return run('llama', caller, (signal) => llama.prepare({ signal, onProgress: update }));
      if (!OLLAMA_MODEL_CATALOG.some((model) => model.name === name)) throw new Error('Модель отсутствует в каталоге.');
      return run('models', caller, async (signal) => {
        await start(signal);
        await ollama.client.pull(name, { signal, onProgress: update });
      });
    },
    async deleteModel(name, caller) {
      const owner = BrowserWindow.fromId(caller.window);
      if (!owner) return;
      const confirmation = await dialog.showMessageBox(owner, {
        type: 'warning', title: 'Локальные модели', message: `Удалить модель ${name}?`,
        buttons: ['Отмена', 'Удалить'], cancelId: 0, defaultId: 0,
      });
      if (confirmation.response !== 1) return;
      if (name === llama.model.name) {
        await run('llama', caller, async (signal) => { await llama.deleteModel({ signal }); await syncLimit(65536); });
        return;
      }
      await run('models', caller, async (signal) => {
        await start(signal);
        await ollama.client.deleteModel(name, signal);
      });
    },
    async importModel(_input, caller) {
      const owner = BrowserWindow.fromId(caller.window);
      if (!owner) return;
      const selected = await dialog.showOpenDialog(owner, {
        title: 'Импорт локальной модели', filters: [{ name: 'Модель GGUF', extensions: ['gguf'] }], properties: ['openFile'],
      });
      const path = selected.filePaths[0];
      if (selected.canceled || !path || !isAbsolute(path) || path.startsWith('\\\\')) return;
      const identity = await lstat(path, { bigint: true });
      if (!identity.isFile()) throw new Error('Выберите обычный локальный файл GGUF.');
      const base = basename(path, extname(path)).toLowerCase().replace(/[^a-z0-9._-]+/gu, '-').replace(/^[^a-z0-9]+/u, '').slice(0, 52);
      const name = versionedImportName(localModelName(base || 'local-model'));
      await run('models', caller, async (signal) => {
        await start(signal);
        const file = await openGguf(path, signal, update, identity);
        try { await ollama.client.importGguf(name, file, signal, update); }
        finally { await file.close(); }
      });
    },
    cancel(_input, caller) {
      if (task?.window === caller.window) task.cancel.abort(new Error('Операция отменена.'));
    },
    async context(_input, caller) {
      const { requestedContext, activeContext, warning } = await llama.status(caller.signal);
      return { requested: requestedContext, active: activeContext ?? undefined, warning: warning ?? undefined };
    },
    changeContext(context, caller) {
      return run('llama', caller, async (signal) => {
        if ((await llama.status(signal)).state === 'unavailable') throw new Error('Сначала скачайте Qwen 3.8.');
        await llama.setContext(context, signal);
        await comfy.stop();
        await ollama.unloadOwnedModels(signal);
        const { activeContext } = await llama.start({ signal, onProgress: update });
        await syncLimit(activeContext);
        llamaGateway.scheduleIdle();
      });
    },
    async searchProvider() {
      const { websearch } = await readSettings();
      return websearch === false ? 'offline' : websearch?.provider ?? 'tinyfish';
    },
    changeSearchProvider(value) {
      if (!['exa', 'tinyfish', 'tavily', 'firecrawl', 'parallel', 'offline'].includes(value)) throw new Error('Неизвестный провайдер поиска.');
      return changeSettings((settings) => {
        settings.websearch = value === 'offline' ? false : { provider: value };
        settings.permissions = settings.permissions.filter(({ action, resource, effect }) =>
          !(action === 'webfetch' || action === 'browser') || resource !== '*' || effect !== 'deny');
        if (value === 'offline') settings.permissions.push(
          { action: 'webfetch', resource: '*', effect: 'deny' },
          { action: 'browser', resource: '*', effect: 'deny' },
        );
        return true;
      });
    },
    async pickImages(session, caller) {
      gallery(session);
      const owner = BrowserWindow.fromId(caller.window);
      if (!owner) return [];
      const selected = await dialog.showOpenDialog(owner, {
        title: 'Выбрать изображения', filters: [{ name: 'Изображения', extensions: ['png', 'jpg', 'jpeg', 'webp'] }],
        properties: ['openFile', 'multiSelections'],
      });
      if (selected.canceled) return [];
      const available = sources.get(caller.window) ?? new Map();
      const chosen = [...available.values()].filter((item) => item.session === session).length;
      if (chosen + selected.filePaths.length > 4) throw new Error('Можно выбрать до четырёх изображений.');
      const items = await Promise.all(selected.filePaths.map(async (path) => {
        if (!isAbsolute(path) || path.startsWith('\\\\')) throw new Error('Выберите локальный файл.');
        const identity = await lstat(path);
        const mimeType = limits.get(extname(path).toLowerCase());
        if (!mimeType || !identity.isFile() || identity.size > 24 * 1024 ** 2) throw new Error('Выберите локальный PNG, JPEG или WebP до 24 МиБ.');
        return { id: randomUUID(), session, title: basename(path), path, mimeType, identity };
      }));
      if (!sources.has(caller.window)) owner.once('closed', () => sources.delete(caller.window));
      sources.set(caller.window, available);
      for (const item of items) available.set(item.id, item);
      return items.map(({ id, title }) => ({ id, title }));
    },
    forgetImage(id, caller) {
      sources.get(caller.window)?.delete(id);
    },
    prepareImage(model, caller) {
      return run('image', caller, async (signal) => { await comfy.prepare({ model, signal, onProgress: update }); });
    },
    prepareLama(_input, caller) {
      return run('image', caller, async (signal) => {
        await comfy.prepareRuntime({ signal, onProgress: update });
        await prepareLama(editorRoot, signal, update);
      });
    },
    prepareSegment(_input, caller) {
      return run('image', caller, async (signal) => { await comfy.prepareSegment({ signal, onProgress: update }); });
    },
    async importImage({ session, source }, caller) {
      gallery(session);
      const selected = sources.get(caller.window)?.get(source);
      if (selected?.session !== session) throw new Error('Выберите исходное изображение снова.');
      return run('image', caller, async (signal) => {
        const input = await loadLocalSource(selected, signal);
        const png = input.bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'));
        let bytes = input.bytes;
        if (png) {
          if (bytes[24] === 16) throw new Error('Редактор поддерживает PNG с 8 битами на канал.');
          const width = bytes.length >= 24 ? bytes.readUInt32BE(16) : 0;
          const height = bytes.length >= 24 ? bytes.readUInt32BE(20) : 0;
          if (!width || !height) throw new Error('Повреждённый PNG.');
          if (width > 8192 || height > 8192 || width * height > 24_000_000) throw new Error('Изображение превышает 24 мегапикселя.');
          if (nativeImage.createFromBuffer(bytes).isEmpty()) throw new Error('Повреждённый PNG.');
        } else {
          bytes = await editImage({
            source: bytes, options: { normalize: true }, python: comfyPython, root: editorRoot, comfy, signal, onProgress: update,
          });
        }
        sources.get(caller.window)?.delete(source);
        return storeImage(session, { prompt: selected.title, bytes });
      });
    },
    async editImage({ session, id, model, prompt, mask, margins, crop, resize }, caller) {
      if (prompt.length > 4000) throw new Error('Введите описание до 4000 символов.');
      if (margins && !pixels(margins, 4).some(Boolean)) throw new Error('Укажите стороны расширения.');
      if (crop) pixels(crop, 4);
      if (resize) pixels(resize, 2);
      let maskBytes;
      if (mask) {
        if (mask.length > 16 * 1024 ** 2 || !/^data:image\/png;base64,/u.test(mask)) throw new Error('Неподдерживаемая маска.');
        maskBytes = Buffer.from(mask.slice('data:image/png;base64,'.length), 'base64');
      }
      if (!crop && !resize && !margins && !maskBytes) throw new Error('Выделите область для редактирования.');
      if (model === 'auto') model = prompt.trim() || margins ? 'flux' : 'lama';
      if (model === 'lama' && (prompt.trim() || margins)) throw new Error('Для замены по описанию и расширения выберите FLUX.2.');
      return run('image', caller, async (signal) => {
        const source = await readFile(imagePath(session, id), { signal });
        let instruction = extensionPrompt();
        if ((model === 'flux' || model === 'dev') && prompt.trim() && !crop && !resize) {
          update({ phase: 'image-prompt' });
          instruction = (await writeImagePrompt({ prompt, referenceCount: 1, search: 'off', complete: completeImagePrompt, signal })).prompt;
          if (margins) instruction = extensionPrompt(instruction);
        }
        const bytes = await applyImageEdit(source, { model, margins, crop, resize, prompt: instruction }, maskBytes, signal);
        return storeImage(session, { prompt: prompt.trim() || (crop ? 'Обрезка' : resize ? 'Изменение разрешения' : margins ? 'Расширение' : 'Удаление'), parent: id, bytes });
      });
    },
    selectImageObject({ session, id, subject }, caller) {
      return run('image', caller, async (signal) => {
        const source = await readFile(imagePath(session, id), { signal });
        if (/\p{Script=Cyrillic}/u.test(subject) && subject.length <= 256) {
          update({ phase: 'image-prompt' });
          const translated = JSON.parse(await completeImagePrompt(
            'Translate the object name to a short English noun phrase for SAM 3. Return only JSON with the string key subject.',
            JSON.stringify({ subject }), signal,
          ));
          if (typeof translated.subject === 'string') subject = translated.subject;
        }
        const mask = await segmentImage(source, subject, signal);
        return `data:image/png;base64,${mask.toString('base64')}`;
      });
    },
    async makeImage({ session, prompt, sources: ids, parent, model, search }, caller) {
      gallery(session);
      prompt = prompt.trim();
      if (!prompt || prompt.length > 4000) throw new Error('Введите описание до 4000 символов.');
      if (ids.length + Number(Boolean(parent)) > 4 || new Set(ids).size !== ids.length) throw new Error('Можно использовать до четырёх исходников.');
      const selected = ids.map((id) => sources.get(caller.window)?.get(id));
      if (selected.some((item) => item?.session !== session)) throw new Error('Выберите исходные изображения снова.');
      return run('image', caller, async (signal) => {
        if ((await readSettings()).websearch === false) search = 'off';
        const inputs = await Promise.all(selected.map((item) => loadLocalSource(item, signal)));
        if (parent) inputs.unshift({ bytes: await readFile(imagePath(session, parent), { signal }), mimeType: 'image/png' });
        update({ phase: 'image-prompt' });
        const plan = await writeImagePrompt({
          prompt, referenceCount: inputs.length, search, allowCommands: Boolean(parent && inputs.length === 1),
          projectContext: projectContextText(await projects.context(session)),
          complete: completeImagePrompt, signal,
        });
        if (parent && plan.command?.operation) {
          const bytes = await applyImageCommand({ command: plan.command, prompt: plan.prompt, source: inputs[0].bytes, model, signal });
          if (bytes) return storeImage(session, { prompt, parent, bytes });
        }
        let references = [];
        let notice;
        if (plan.query && inputs.length < 4) {
          try {
            update({ phase: 'image-search' });
            const candidates = await discoverReferences(plan.query, { signal });
            if (candidates.length) {
              update({ phase: 'image-rank' });
              if (!(await lstat(comfyPython).catch((error) => { if (error.code !== 'ENOENT') throw error; }))) {
                await comfy.prepareRuntime({ signal, onProgress: update });
              }
              references = (await rankReferences({ candidates, query: plan.query, python: comfyPython, signal })).slice(0, 4 - inputs.length);
            }
            if (!references.length) notice = 'В поиске не нашлось подходящих референсов.';
          } catch {
            signal.throwIfAborted();
            notice = 'Поиск или визуальная проверка референсов недоступны.';
          }
        }
        try {
          const conditioned = inputs.map((input) => {
            if (input.bytes.length <= 24 * 1024 ** 2) return input;
            const bitmap = nativeImage.createFromBuffer(input.bytes);
            const { width, height } = bitmap.getSize();
            if (!width || !height) throw new Error('Исходное изображение повреждено.');
            const scale = Math.min(1, 1536 / Math.max(width, height));
            return {
              bytes: bitmap.resize({ width: Math.max(1, Math.round(width * scale)), height: Math.max(1, Math.round(height * scale)) }).toPNG(),
              mimeType: 'image/png',
            };
          });
          const image = await comfy.generate({
            prompt: plan.prompt, sources: [...conditioned, ...references], model, allowDownload: search !== 'off', signal, onProgress: update,
          });
          return await storeImage(session, { prompt, model, parent, bytes: image.bytes, references, notice });
        } finally { await comfy.stop(); }
      });
    },
    async referencePreview({ session, id, index }) {
      return `data:image/jpeg;base64,${await readFile(referencePath(session, id, index), 'base64')}`;
    },
    async openReference(value) {
      const url = referencePage(value);
      if (url) await shell.openExternal(url);
    },
    async images(session) {
      const directory = gallery(session);
      const files = await readdir(directory).catch((error) => { if (error.code === 'ENOENT') return []; throw error; });
      const entries = await Promise.all(files.filter((name) => /^[a-f0-9-]{36}\.json$/u.test(name))
        .map((name) => readFile(join(directory, name), 'utf8').then(JSON.parse)));
      return entries.sort((left, right) => right.date - left.date);
    },
    async preview({ session, id }) {
      const path = imagePath(session, id);
      if ((await lstat(path)).size > 100 * 1024 ** 2) throw new Error('Превышен размер изображения.');
      return `data:image/png;base64,${await readFile(path, 'base64')}`;
    },
    async chatPreview({ session, id }) {
      const image = nativeImage.createFromBuffer(await readFile(imagePath(session, id)));
      const { width, height } = image.getSize();
      if (!width || !height) throw new Error('Результат редактирования повреждён.');
      const scale = Math.min(1, 1024 / Math.max(width, height));
      const fitted = image.resize({ width: Math.max(1, Math.round(width * scale)), height: Math.max(1, Math.round(height * scale)) });
      return `data:image/png;base64,${fitted.toPNG().toString('base64')}`;
    },
    async saveImage({ session, id }, caller) {
      const owner = BrowserWindow.fromId(caller.window);
      if (!owner) return;
      const path = imagePath(session, id);
      const result = await dialog.showSaveDialog(owner, {
        title: 'Сохранить изображение', defaultPath: `Harness-${id.slice(0, 8)}.png`, filters: [{ name: 'PNG', extensions: ['png'] }],
      });
      if (!result.canceled && result.filePath) await copyFile(path, result.filePath);
    },
  });
}
