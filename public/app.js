import { setupWorkspace } from "./workspace-ui.js";

const byId = (id) => document.getElementById(id);
const panel = byId("conversation");
const list = byId("chat-list");
const messages = byId("messages");
const model = byId("model");
const prompt = byId("prompt");
const notice = byId("notice");
const library = byId("library");
const libraryList = byId("library-list");
const libraryNotice = byId("library-notice");
let chats = [];
let selected = null;
let generation = null;
let loadingChat = false;
let loadingModels = false;
let loadingLibrary = false;
let modelNotice = "";
let choosingFile = false;
let selectedGguf = null;
let importing = false;
let importStage = null;
let cancelRequested = false;
let attachedFile = null;
const workspaceUi = setupWorkspace((file) => {
  attachedFile = file;
  updateControls();
}, updateControls);

function showNotice(message = "", error = false) {
  notice.textContent = message || modelNotice;
  notice.dataset.error = String(error || (!message && Boolean(modelNotice)));
}

function updateControls() {
  const generating = Boolean(generation);
  const unavailable = generating || loadingChat;
  const working = generating || loadingLibrary || importing;
  model.disabled = unavailable || loadingModels || !model.value;
  byId("open-library").disabled = loadingModels;
  byId("refresh-models").disabled = loadingLibrary || importing;
  byId("new-chat").disabled = unavailable;
  byId("send").hidden = generating;
  byId("send").disabled = unavailable || loadingModels || workspaceUi?.isOperating() || !model.value || !prompt.value.trim();
  byId("run-agent").disabled = byId("send").disabled || !workspaceUi?.canGrant();
  byId("stop").hidden = !generating;
  byId("stop").disabled = generation?.signal.aborted ?? false;
  for (const button of list.querySelectorAll("button")) button.disabled = unavailable;
  for (const button of libraryList.querySelectorAll("button")) button.disabled = working;
  byId("close-library").disabled = importing;
  byId("choose-gguf").disabled = choosingFile || importing;
  byId("import-name").disabled = importing;
  byId("start-import").disabled = working || choosingFile || !selectedGguf || !byId("import-name").value.trim();
  byId("cancel-import").hidden = !importing;
  byId("cancel-import").disabled = importStage === "create" || cancelRequested;
  workspaceUi?.setBusy(unavailable);
}

async function request(path, options) {
  const response = await fetch(path, options);
  if (!response.ok) {
    const details = await response.json().catch(() => ({}));
    throw new Error(details.error || "Локальный сервер не ответил. Повторите попытку.");
  }
  return response;
}

function post(body, signal) {
  return { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body), signal };
}

function renderHistory() {
  list.replaceChildren();
  if (!chats.length) {
    const empty = document.createElement("li");
    empty.className = "empty";
    empty.textContent = "История пока пуста";
    list.append(empty);
  }
  for (const chat of chats) {
    const item = document.createElement("li");
    const button = document.createElement("button");
    button.type = "button";
    button.textContent = chat.title;
    button.title = chat.title;
    if (chat.id === selected) button.setAttribute("aria-current", "true");
    button.addEventListener("click", () => openChat(chat.id));
    item.append(button);
    list.append(item);
  }
  updateControls();
}

function renderTool(item, event) {
  let steps = item.querySelector(".agent-events");
  if (!steps) {
    steps = document.createElement("details");
    steps.className = "agent-events";
    const title = document.createElement("summary");
    title.textContent = "Действия агента";
    steps.append(title, document.createElement("ul"));
    steps.open = true;
    item.append(steps);
  }
  const list = steps.querySelector("ul");
  const name = { list_workspace: "Список папки", read_workspace: "Чтение файла", edit_workspace: "Правка файла",
    create_workspace_file: "Создание файла", list_project_checks: "Список проверок", run_project_check: "Проверка файла" }[event.name] || "Инструмент";
  const status = { started: "начато", complete: "готово", error: "отклонено", interrupted: "прервано",
    check_failed: "найдены ошибки", complete_cleanup_pending: "создано, временная копия осталась" }[event.status] || event.status;
  const key = event.name;
  const previous = list.lastElementChild;
  const update = event.status !== "started" && previous?.dataset.state === "started" && previous.dataset.key === key;
  const entry = update ? previous : document.createElement("li");
  entry.dataset.state = event.status;
  entry.dataset.key = key;
  entry.textContent = name + (event.path ? " · " + event.path : "") + " · " + status;
  if (!update) list.append(entry);
}

function renderMessage(role, content, status, attachment, tools) {
  const item = document.createElement("li");
  item.className = role === "user" ? "turn user" : "turn";
  const author = document.createElement("strong");
  author.textContent = role === "user" ? "Вы" : "Модель";
  const text = document.createElement("p");
  text.textContent = content;
  item.append(author, text);
  if (attachment) {
    const snapshot = document.createElement("details");
    snapshot.className = "attachment-snapshot";
    const label = document.createElement("summary");
    label.textContent = attachment.path;
    const fileText = document.createElement("pre");
    fileText.textContent = attachment.text;
    snapshot.append(label, fileText);
    item.append(snapshot);
  }
  const label = { pending: "Генерация", interrupted: "Прервано", error: "Ошибка генерации" }[status];
  if (label) {
    const state = document.createElement("small");
    state.textContent = label;
    item.append(state);
  }
  for (const tool of tools || []) renderTool(item, tool);
  messages.append(item);
  byId("welcome").hidden = true;
  return text;
}

function showChat(chat) {
  selected = chat?.id ?? null;
  byId("chat-title").textContent = chat?.title ?? "Новый чат";
  messages.replaceChildren();
  byId("welcome").hidden = Boolean(chat?.messages.length);
  for (const message of chat?.messages ?? []) {
    renderMessage(message.role, message.content, message.status, message.attachment, message.tools);
  }
  panel.scrollTop = panel.scrollHeight;
  for (const button of list.querySelectorAll("button")) button.removeAttribute("aria-current");
}

async function refreshHistory() {
  const response = await request("/api/chats");
  ({ chats } = await response.json());
  renderHistory();
}

async function fetchChat(id, waitForStop = false) {
  const path = "/api/chats/" + encodeURIComponent(id);
  for (let attempt = 0; attempt < 9; attempt += 1) {
    const response = await request(path, { signal: AbortSignal.timeout(3000) });
    const { chat } = await response.json();
    const pending = chat.messages.at(-1)?.status === "pending";
    if (!waitForStop || !pending) return chat;
    await new Promise((resolve) => setTimeout(resolve, 125));
  }
  throw new Error("Сервер ещё не подтвердил остановку. Чтобы проверить состояние, откройте чат снова.");
}

async function openChat(id) {
  if (generation || loadingChat) return;
  loadingChat = true;
  updateControls();
  try {
    const chat = await fetchChat(id);
    if (id !== selected) workspaceUi?.clear();
    showChat(chat);
    showNotice();
  } catch (error) {
    showNotice(error.message, true);
  } finally {
    loadingChat = false;
    renderHistory();
  }
}

function applyModels(models) {
  const previous = model.value;
  model.replaceChildren(...(models.length
    ? models.map(({ name }) => new Option(name, name))
    : [new Option("Нет доступных моделей", "")]));
  if (models.some(({ name }) => name === previous)) model.value = previous;
}

async function refreshModels() {
  loadingModels = true;
  updateControls();
  let models = [];
  try {
    const response = await request("/api/models");
    ({ models } = await response.json());
    modelNotice = models.length ? "" : "В Ollama пока нет установленных локальных моделей.";
  } catch (error) {
    modelNotice = "Модели недоступны. Запустите Ollama и обновите список.";
  } finally {
    applyModels(models);
    loadingModels = false;
    updateControls();
    showNotice();
  }
}

async function readStream(response, onDelta, onTool) {
  const lines = response.body.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = "";
  try {
    while (true) {
      const { done, value } = await lines.read();
      if (done) throw new Error("Ответ модели прервался.");
      buffer += value;
      const entries = buffer.split("\n");
      buffer = entries.pop();
      for (const line of entries) {
        if (!line.trim()) continue;
        const event = JSON.parse(line);
        if (event.type === "delta") onDelta(event.content);
        if (event.type === "tool") onTool(event);
        if (event.type === "error") throw new Error(event.error);
        if (event.type === "done") return;
      }
    }
  } finally {
    await lines.cancel().catch(() => {});
  }
}

function displaySize(bytes) {
  if (bytes === 0) return "0 МиБ";
  return new Intl.NumberFormat("ru-RU", { maximumFractionDigits: 1 }).format(bytes / (1024 ** 2)) + " МиБ";
}

function renderLibrary(entries) {
  libraryList.replaceChildren();
  for (const entry of entries) {
    const item = document.createElement("li");
    const details = document.createElement("div");
    const name = document.createElement("strong");
    name.textContent = entry.name;
    const state = document.createElement("small");
    const status = entry.loaded === null ? "Состояние памяти неизвестно"
      : entry.loaded ? "Загружена" : "Выгружена";
    state.textContent = [
      status,
      entry.sizeBytes === null ? null : displaySize(entry.sizeBytes) + " на диске",
      entry.quantization,
      entry.vramBytes === null ? null : displaySize(entry.vramBytes) + " VRAM",
    ].filter(Boolean).join(" · ");
    details.append(name, state);
    item.append(details);
    if (entry.loaded) {
      const unload = document.createElement("button");
      unload.type = "button";
      unload.className = "quiet-button";
      unload.textContent = "Выгрузить";
      unload.setAttribute("aria-label", "Выгрузить " + entry.name);
      unload.addEventListener("click", () => refreshLibrary(entry.name));
      item.append(unload);
    }
    libraryList.append(item);
  }
}

async function refreshLibrary(unload) {
  if (loadingLibrary || importing || (unload && generation)) return;
  loadingLibrary = true;
  updateControls();
  libraryNotice.textContent = unload ? "Ollama освобождает память…" : "Получаем список…";
  let requested = false;
  try {
    if (unload) {
      await request("/api/models/unload", post({ model: unload }));
      requested = true;
    }
    const response = await request("/api/models/library");
    const { models } = await response.json();
    renderLibrary(models);
    if (!models.length) libraryNotice.textContent = "Локальные модели не установлены.";
    else if (unload) libraryNotice.textContent = models.find((entry) => entry.name === unload)?.loaded === false
      ? "Модель выгружена." : "Запрос на выгрузку принят. Обновите список для проверки.";
    else libraryNotice.textContent = "";
    applyModels(models);
    modelNotice = models.length ? "" : "В Ollama пока нет установленных локальных моделей.";
    if (!generation) showNotice();
  } catch (error) {
    if (!unload || requested) libraryList.replaceChildren();
    if (!unload) {
      applyModels([]);
      modelNotice = "Модели недоступны. Запустите Ollama и обновите список.";
      if (!generation) showNotice();
    }
    libraryNotice.textContent = requested
      ? "Запрос на выгрузку принят. Состояние памяти пока неизвестно."
      : error.message;
  } finally {
    loadingLibrary = false;
    updateControls();
    if (unload && library.open) byId("refresh-models").focus();
  }
}

const nativeModels = window.harnessModels;
if (nativeModels) {
  const fileLabel = byId("gguf-name");
  const nameInput = byId("import-name");
  const importStatus = byId("import-status");
  const progress = byId("import-progress");
  const messages = {
    hash: "Проверяем файл GGUF…",
    upload: "Копируем модель в локальное хранилище Ollama…",
    create: "Ollama регистрирует модель…",
  };
  byId("import-panel").hidden = false;
  library.addEventListener("cancel", (event) => {
    if (importing) event.preventDefault();
  });
  nativeModels.onImportProgress(({ stage, completed, total }) => {
    if (!importing || !Object.hasOwn(messages, stage)) return;
    if (stage !== importStage) {
      importStage = stage;
      importStatus.textContent = messages[stage];
      updateControls();
    }
    if (total > 0) progress.value = Math.floor(100 * completed / total);
    else progress.removeAttribute("value");
  });
  byId("choose-gguf").addEventListener("click", async () => {
    if (choosingFile || importing) return;
    choosingFile = true;
    importStatus.textContent = "";
    updateControls();
    try {
      const fileName = await nativeModels.selectFile();
      if (!fileName) return;
      selectedGguf = fileName;
      fileLabel.textContent = fileName;
      nameInput.value = fileName.replace(/\.gguf$/i, "").toLowerCase()
        .replace(/[^a-z0-9._-]+/g, "-").replace(/^[^a-z0-9]+/, "").slice(0, 64);
      nameInput.focus();
    } catch (error) {
      importStatus.textContent = error.message;
    } finally {
      choosingFile = false;
      updateControls();
    }
  });
  nameInput.addEventListener("input", updateControls);
  byId("cancel-import").addEventListener("click", async () => {
    if (!importing || importStage === "create" || cancelRequested) return;
    cancelRequested = true;
    updateControls();
    importStatus.textContent = "Останавливаем импорт…";
    try {
      await nativeModels.cancelImport();
    } catch (error) {
      cancelRequested = false;
      importStatus.textContent = error.message;
      updateControls();
    }
  });
  byId("import-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    if (byId("start-import").disabled) return;
    importing = true;
    cancelRequested = false;
    importStage = null;
    progress.hidden = false;
    progress.removeAttribute("value");
    importStatus.textContent = "Подготавливаем импорт…";
    updateControls();
    let importedName;
    try {
      importedName = await nativeModels.importModel(nameInput.value);
      selectedGguf = null;
      fileLabel.textContent = "Файл не выбран";
      nameInput.value = "";
      importStatus.textContent = "Импортирована модель " + importedName + ".";
    } catch (error) {
      importStatus.textContent = error.message;
    } finally {
      importing = false;
      progress.hidden = true;
      updateControls();
    }
    if (importedName) {
      await refreshLibrary();
      if ([...model.options].some((option) => option.value === importedName)) model.value = importedName;
    }
  });
}

byId("new-chat").addEventListener("click", () => {
  workspaceUi?.clear();
  showChat(null);
  renderHistory();
  showNotice();
  prompt.focus();
});
byId("open-library").addEventListener("click", () => {
  if (loadingModels) return;
  library.showModal();
  void refreshLibrary();
});
byId("refresh-models").addEventListener("click", () => refreshLibrary());
prompt.addEventListener("input", updateControls);
byId("stop").addEventListener("click", () => {
  generation?.abort();
  updateControls();
});

byId("composer").addEventListener("submit", async (event) => {
  event.preventDefault();
  const content = prompt.value.trim();
  if (!content || !model.value || generation || loadingChat || loadingModels || workspaceUi?.isOperating()) return;
  const agent = event.submitter === byId("run-agent");
  if (agent && !workspaceUi?.canGrant()) return;
  const engineModel = model.value;
  const attachment = attachedFile;
  const controller = new AbortController();
  generation = controller;
  updateControls();
  showNotice(agent ? "Запрашиваем разрешение на чтение…" : "Модель отвечает…");
  byId("stop").focus();
  let submitted = false;
  let result = "";
  let failed = false;
  let workspaceGrant;
  try {
    if (attachment) await workspaceUi.validate(attachment);
    const task = { model: engineModel, content, attachment: attachment || undefined };
    if (agent) {
      const grant = await workspaceUi.grant(selected, task);
      if (!grant) {
        result = "Агентная задача отменена.";
        return;
      }
      if (grant.chat) showChat(grant.chat);
      workspaceGrant = grant.token;
      showNotice("Агент выполняет задачу…");
    } else if (!selected) {
      const created = await request("/api/chats", post({}));
      showChat((await created.json()).chat);
    }
    controller.signal.throwIfAborted();
    if (attachment && attachedFile !== attachment) throw new Error("Выберите файл для вложения снова.");
    const response = await request("/api/chats/" + encodeURIComponent(selected) + "/generate",
      post({ ...task, workspaceGrant }, controller.signal));
    submitted = true;
    if (prompt.value.trim() === content) prompt.value = "";
    workspaceUi?.clear();
    renderMessage("user", content, undefined, attachment);
    const output = renderMessage("assistant", "");
    panel.scrollTop = panel.scrollHeight;
    await readStream(response, (delta) => {
      const follow = panel.scrollHeight - panel.scrollTop - panel.clientHeight < 48;
      output.textContent += delta;
      if (follow) panel.scrollTop = panel.scrollHeight;
    }, (tool) => renderTool(output.parentElement, tool));
    result = "Ответ сохранён.";
  } catch (error) {
    failed = !controller.signal.aborted;
    result = failed ? error.message : "Генерация остановлена.";
  } finally {
    if (workspaceGrant && !submitted) await workspaceUi.revoke(workspaceGrant).catch(() => {});
    try {
      if (selected && (submitted || controller.signal.aborted)) {
        showChat(await fetchChat(selected, controller.signal.aborted));
      }
      await refreshHistory();
    } catch (error) {
      if (!failed) {
        failed = true;
        result = "Не удалось обновить историю. " + error.message;
      }
    }
    generation = null;
    updateControls();
    showNotice(result, failed);
    if (document.activeElement === byId("stop") || document.activeElement === document.body) prompt.focus();
  }
});

await refreshModels();
try {
  await refreshHistory();
} catch (error) {
  showNotice(error.message, true);
}
