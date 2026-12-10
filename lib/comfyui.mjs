import { randomUUID } from 'node:crypto';
import { rm } from 'node:fs/promises';
import { Agent, request as httpRequest } from 'node:http';
import { isAbsolute, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { COMFYUI_RELEASE, DEFAULT_COMFYUI_MODEL, ComfyUiError, createComfyInstallation } from './comfyui-install.mjs';
import { startComfyRuntime } from './comfyui-runner.mjs';
import { COMFYUI_SEGMENT_MODEL, COMFYUI_SEGMENT_OUTPUT, comfySegmentWorkflow } from './comfyui-segment.mjs';
import { COMFYUI_OUTPUT, comfyWorkflow } from './comfyui-workflow.mjs';

const MAX_IMAGE_BYTES = 24 * 1024 * 1024;
const MAX_SOURCES = 4;
const MAX_JSON_BYTES = 2 * 1024 * 1024;
const LOCAL_REQUEST_TIMEOUT_MS = 30_000;
const GENERATION_TIMEOUT_MS = 15 * 60_000;
const HISTORY_POLL_MS = 500;
const PNG_MAGIC = Buffer.from('89504e470d0a1a0a', 'hex');
const SUPPORTED_SOURCES = new Set(['image/png', 'image/jpeg', 'image/webp']);
const UPLOAD_NAME = /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}\.png$/u;
const PREVIEW_NAME = /^ComfyUI_temp_[a-z]{5}_\d{5,}_\.png$/u;
const localAgent = new Agent({ keepAlive: false });

export { ComfyUiError };

function sourceBytes(source, limit = MAX_IMAGE_BYTES) {
  if (!(source?.bytes instanceof Uint8Array) || source.bytes.length === 0
    || source.bytes.length > limit || !SUPPORTED_SOURCES.has(source.mimeType)) {
    throw new ComfyUiError(`Выберите PNG, JPEG или WebP размером до ${limit / 1024 ** 2} МиБ.`);
  }
  return Buffer.from(source.bytes);
}

function promptValidationDetail(data) {
  try {
    const validation = JSON.parse(data.toString('utf8'));
    const nodeError = Object.values(validation?.node_errors || {}).flatMap((node) => node.errors || [])[0];
    const details = nodeError?.details || validation?.error?.details || validation?.error?.message;
    return typeof details === 'string' ? details.replace(/\s+/gu, ' ').slice(0, 300) : '';
  } catch {
    return '';
  }
}

async function request(runtime, path, { signal, body, bytes, image = false, timeout = LOCAL_REQUEST_TIMEOUT_MS } = {}) {
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(timeout)]);
  const maxBytes = image ? MAX_IMAGE_BYTES : MAX_JSON_BYTES;
  const headers = { 'X-Harness-Comfy-Token': runtime.token };
  const payload = bytes ?? (body === undefined ? undefined : JSON.stringify(body));
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  if (bytes) headers['Content-Type'] = 'application/octet-stream';
  if (payload) headers['Content-Length'] = Buffer.byteLength(payload);
  try {
    const response = await new Promise((resolve, reject) => {
      const outgoing = httpRequest(runtime.origin + path, {
        agent: localAgent, signal: deadline, headers, method: payload ? 'POST' : 'GET',
      }, resolve);
      outgoing.once('error', reject);
      outgoing.end(payload);
    });
    const chunks = [];
    let size = 0;
    for await (const chunk of response) {
      size += chunk.length;
      if (size > maxBytes) throw new ComfyUiError('ComfyUI вернул слишком большой ответ.');
      chunks.push(chunk);
    }
    const data = Buffer.concat(chunks, size);
    if (response.statusCode < 200 || response.statusCode >= 300) {
      const detail = path === '/prompt' && response.statusCode === 400 ? promptValidationDetail(data) : '';
      const message = bytes && response.statusCode === 400
        ? 'ComfyUI не удалось прочитать исходное изображение. Проверьте его формат и размеры.'
        : `ComfyUI вернул ошибку HTTP ${response.statusCode}.${detail ? ` ${detail}` : ''}`;
      throw new ComfyUiError(message);
    }
    return image ? data : JSON.parse(data.toString('utf8'));
  } catch (error) {
    signal.throwIfAborted();
    if (error instanceof ComfyUiError) throw error;
    throw new ComfyUiError('Не удалось получить корректный ответ от локального ComfyUI.', { cause: error });
  }
}

function failedExecution(entry) {
  const errors = entry?.status?.messages;
  const message = Array.isArray(errors) && errors.find((event) => event?.[0] === 'execution_error')?.[1];
  const detail = typeof message?.exception_message === 'string'
    ? message.exception_message.replace(/\s+/gu, ' ').slice(0, 300) : '';
  return new ComfyUiError(detail ? `ComfyUI не завершил задачу. ${detail}` : 'ComfyUI не завершил задачу.');
}

export function createComfyUiAdapter({
  root, platform = process.platform, arch = process.arch, assets, extract, spawnProcess, fetchImpl = fetch, localModelDirs,
} = {}) {
  if (typeof root !== 'string' || !isAbsolute(root)) throw new TypeError('ComfyUI requires an absolute root path.');
  root = resolve(root);
  const installation = createComfyInstallation({ root, assets, extract, fetchImpl, localModelDirs });
  const supported = platform === 'win32' && arch === 'x64';
  let runtime;
  let runtimeModel;
  let active;
  let stopping;
  let progress;
  const lastErrors = new Map();

  async function status(model = DEFAULT_COMFYUI_MODEL) {
    const { label } = installation.modelConfig(model);
    const statusWith = (state, details = {}) => ({ state, model: label, modelId: model, version: COMFYUI_RELEASE, ...details });
    if (!supported) return statusWith('unsupported', { message: 'ComfyUI поддерживает Windows x64 с GPU NVIDIA.' });
    if (active?.model === model && progress) {
      const { phase, ...details } = progress;
      return statusWith(active.preparing ? 'preparing' : 'running', { phase, ...details });
    }
    const lastError = lastErrors.get(model);
    if (lastError) return statusWith('error', { message: lastError });
    if (runtimeModel === model && runtime?.alive()) return statusWith('running');
    try {
      return statusWith((await installation.ready(model)) ? 'ready' : 'missing');
    } catch (error) {
      return statusWith('error', { message: error.message });
    }
  }

  async function stopRuntime() {
    if (!runtime) return;
    await runtime.stop();
    runtime = undefined;
    runtimeModel = undefined;
  }

  async function perform(action, { signal, onProgress, model }) {
    if (!supported) throw new ComfyUiError('ComfyUI поддерживает Windows x64 с GPU NVIDIA.');
    signal?.throwIfAborted();
    if (active || stopping) throw new ComfyUiError('ComfyUI занят другой операцией.');
    const controller = new AbortController();
    const task = { controller, preparing: true, model };
    const taskSignal = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
    lastErrors.delete(model);
    progress = { phase: 'verify-installation' };
    active = task;
    const report = (phase, details = {}) => {
      progress = { phase, ...details };
      try {
        onProgress?.({ ...progress });
      } catch {
        // A progress subscriber does not control the lifetime of the task.
      }
    };
    task.promise = (async () => {
      try {
        const result = await action(task, { model, signal: taskSignal, report, beforeChange: stopRuntime });
        taskSignal.throwIfAborted();
        return result;
      } catch (error) {
        taskSignal.throwIfAborted();
        if (error.code !== 'COMFYUI_INSTALL_REQUIRED') lastErrors.set(model, error.message);
        throw error;
      } finally {
        active = undefined;
        progress = undefined;
      }
    })();
    return task.promise;
  }

  async function prepare({ model = DEFAULT_COMFYUI_MODEL, signal, onProgress, repair = false } = {}) {
    installation.modelConfig(model);
    await perform(async (_task, options) => {
      if (repair) await stopRuntime();
      await installation.prepare({ ...options, repair, allowDownload: true });
      options.signal.throwIfAborted();
    }, { signal, onProgress, model });
    return status(model);
  }

  function prepareRuntime({ signal, onProgress, repair = false } = {}) {
    return perform(async (_task, options) => {
      if (repair) await stopRuntime();
      await installation.prepareRuntime({ ...options, repair, allowDownload: true });
      return { state: 'ready', version: COMFYUI_RELEASE, python: installation.python, runtime: installation.runtime };
    }, { signal, onProgress });
  }

  async function generate({
    prompt, source, sources = source ? [source] : [],
    model = DEFAULT_COMFYUI_MODEL, allowDownload = false, width, height, signal, onProgress,
  } = {}) {
    if (model === COMFYUI_SEGMENT_MODEL) throw new ComfyUiError('Выберите поддерживаемую модель изображений.');
    const selected = installation.modelConfig(model);
    if (typeof prompt !== 'string' || !prompt.trim()) throw new ComfyUiError('Введите описание изображения.');
    if (prompt.length > 16_000) throw new ComfyUiError('Описание изображения должно содержать до 16 000 символов.');
    if (!Array.isArray(sources) || sources.length > MAX_SOURCES) {
      throw new ComfyUiError(`Выберите не более ${MAX_SOURCES} исходных изображений.`);
    }
    if ((width !== undefined || height !== undefined) && (
      [width, height].some((value) => !Number.isInteger(value) || value < 256 || value > 2048 || value % 16 !== 0)
    )) {
      throw new ComfyUiError('Укажите ширину и высоту от 256 до 2048 пикселей, кратные 16.');
    }
    return runWorkflow({
      model, signal, onProgress, allowDownload, inputBytes: sources.map((source) => sourceBytes(source)),
      phase: sources.length ? 'edit' : 'generate', outputNode: COMFYUI_OUTPUT,
      workflow(images) {
        return comfyWorkflow({ model, assets: selected, prompt: prompt.trim(), images, width, height });
      },
    });
  }

  async function segment({ source, subject, signal, onProgress, allowDownload = false } = {}) {
    const target = typeof subject === 'string' ? subject.trim() : '';
    if (!target || target.length > 256) throw new ComfyUiError('Введите название объекта длиной до 256 символов.');
    const { checkpoint } = installation.modelConfig(COMFYUI_SEGMENT_MODEL);
    return runWorkflow({
      model: COMFYUI_SEGMENT_MODEL, signal, onProgress, allowDownload, inputBytes: [sourceBytes(source, 100 * 1024 ** 2)],
      phase: 'segment', outputNode: COMFYUI_SEGMENT_OUTPUT, fullInput: true,
      workflow([image]) {
        return comfySegmentWorkflow({ image, subject: target, asset: checkpoint });
      },
    });
  }

  async function runWorkflow({
    model, signal, onProgress, allowDownload, inputBytes, phase, outputNode, workflow, fullInput = false,
  }) {
    return perform(async (task, options) => {
      const { signal, report } = options;
      const inputNames = [];
      let previewName;
      let promptId;
      let succeeded = false;
      try {
        await installation.prepare({ ...options, allowDownload: allowDownload === true });
        signal.throwIfAborted();
        task.preparing = false;
        if (runtimeModel !== model || !runtime?.alive()) {
          await stopRuntime();
          report('start');
          runtime = await startComfyRuntime({ root, installation, model, signal, spawnProcess });
          runtimeModel = model;
          const stats = await request(runtime, '/system_stats', { signal });
          if (stats?.system?.comfyui_version !== COMFYUI_RELEASE.slice(1)) {
            throw new ComfyUiError('Запущена другая версия ComfyUI. Восстановите установку.');
          }
        }

        const localRequest = (path, extras) => request(runtime, path, { signal, ...extras });
        for (const [index, bytes] of inputBytes.entries()) {
          report('prepare-image', { sourceIndex: index, sourceCount: inputBytes.length });
          const uploaded = await localRequest(fullInput ? '/harness/input?full=1' : '/harness/input', { bytes });
          if (!UPLOAD_NAME.test(uploaded?.name)) throw new ComfyUiError('ComfyUI вернул некорректное имя исходного изображения.');
          inputNames.push(uploaded.name);
        }
        report(phase);
        promptId = randomUUID();
        const queued = await localRequest('/prompt', { body: { prompt: workflow(inputNames), prompt_id: promptId } });
        if (queued?.prompt_id !== promptId) throw new ComfyUiError('ComfyUI вернул некорректный идентификатор задачи.');

        const deadline = AbortSignal.timeout(GENERATION_TIMEOUT_MS);
        const pending = AbortSignal.any([signal, deadline]);
        let entry;
        try {
          while (!entry) {
            const history = await localRequest(`/history/${promptId}`, { signal: pending });
            entry = history?.[promptId];
            if (!entry) await delay(HISTORY_POLL_MS, undefined, { signal: pending });
          }
        } catch (error) {
          signal.throwIfAborted();
          if (deadline.aborted) throw new ComfyUiError('ComfyUI не завершил задачу за 15 минут.');
          throw error;
        }
        if (entry.status?.status_str !== 'success' || entry.status?.completed !== true) throw failedExecution(entry);
        const output = entry.outputs?.[outputNode]?.images?.[0];
        if (output?.type !== 'temp' || output.subfolder !== '' || !PREVIEW_NAME.test(output.filename)) {
          throw new ComfyUiError('ComfyUI не вернул PNG-результат.');
        }
        previewName = output.filename;
        const query = new URLSearchParams({ filename: previewName, type: 'temp' });
        const bytes = await localRequest(`/view?${query}`, { image: true });
        if (!bytes.subarray(0, PNG_MAGIC.length).equals(PNG_MAGIC)) {
          throw new ComfyUiError('ComfyUI вернул повреждённое PNG-изображение.');
        }
        signal.throwIfAborted();
        succeeded = true;
        return { bytes, mimeType: 'image/png' };
      } finally {
        if (runtime && (!succeeded || signal.aborted)) {
          // The dedicated process owns one job. Termination covers queued, running and unacknowledged jobs.
          await stopRuntime();
        } else if (runtime) {
          await Promise.allSettled([
            ...inputNames.map((name) => rm(join(runtime.input, name), { force: true })),
            previewName && rm(join(runtime.session, 'temp', previewName), { force: true }),
            request(runtime, '/history', { signal, body: { delete: [promptId] }, timeout: 2000 }),
          ]);
          if (signal.aborted) await stopRuntime();
        }
      }
    }, { signal, onProgress, model });
  }

  async function stop() {
    if (!stopping) {
      stopping = (async () => {
        active?.controller.abort();
        await active?.promise?.catch(() => {});
        await stopRuntime();
      })().finally(() => { stopping = undefined; });
    }
    return stopping;
  }

  return {
    status, prepare, prepareRuntime, ensure: prepare, generate, segment, stop,
    prepareSegment: (options) => prepare({ ...options, model: COMFYUI_SEGMENT_MODEL }),
    segmentStatus: () => status(COMFYUI_SEGMENT_MODEL),
  };
}
