const byId = (id) => document.getElementById(id);
const panel = byId("conversation");
const list = byId("chat-list");
const messages = byId("messages");
const model = byId("model");
const prompt = byId("prompt");
const notice = byId("notice");
let chats = [];
let selected = null;
let generation = null;
let loadingChat = false;
let loadingModels = false;
let modelNotice = "";

function showNotice(message = "", error = false) {
  notice.textContent = message || modelNotice;
  notice.dataset.error = String(error || (!message && Boolean(modelNotice)));
}

function updateControls() {
  const generating = Boolean(generation);
  const unavailable = generating || loadingChat;
  model.disabled = unavailable || loadingModels || !model.value;
  byId("refresh-models").disabled = unavailable || loadingModels;
  byId("new-chat").disabled = unavailable;
  byId("send").hidden = generating;
  byId("send").disabled = unavailable || loadingModels || !model.value || !prompt.value.trim();
  byId("stop").hidden = !generating;
  byId("stop").disabled = generation?.signal.aborted ?? false;
  for (const button of list.querySelectorAll("button")) button.disabled = unavailable;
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

function renderMessage(role, content, status) {
  const item = document.createElement("li");
  item.className = role === "user" ? "turn user" : "turn";
  const author = document.createElement("strong");
  author.textContent = role === "user" ? "Вы" : "Модель";
  const text = document.createElement("p");
  text.textContent = content;
  item.append(author, text);
  const label = { pending: "Генерация", interrupted: "Прервано", error: "Ошибка генерации" }[status];
  if (label) {
    const state = document.createElement("small");
    state.textContent = label;
    item.append(state);
  }
  messages.append(item);
  byId("welcome").hidden = true;
  return text;
}

function showChat(chat) {
  selected = chat?.id ?? null;
  byId("chat-title").textContent = chat?.title ?? "Новый чат";
  messages.replaceChildren();
  byId("welcome").hidden = Boolean(chat?.messages.length);
  for (const message of chat?.messages ?? []) renderMessage(message.role, message.content, message.status);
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
    showChat(await fetchChat(id));
    showNotice();
  } catch (error) {
    showNotice(error.message, true);
  } finally {
    loadingChat = false;
    renderHistory();
  }
}

async function refreshModels() {
  loadingModels = true;
  updateControls();
  const previous = model.value;
  let models = [];
  try {
    const response = await request("/api/models");
    ({ models } = await response.json());
    modelNotice = models.length ? "" : "В Ollama пока нет установленных локальных моделей.";
  } catch (error) {
    modelNotice = "Модели недоступны. Запустите Ollama и обновите список.";
  } finally {
    model.replaceChildren(...(models.length
      ? models.map(({ name }) => new Option(name, name))
      : [new Option("Нет доступных моделей", "")]));
    if (models.some(({ name }) => name === previous)) model.value = previous;
    loadingModels = false;
    updateControls();
    showNotice();
  }
}

async function readStream(response, onDelta) {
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
        if (event.type === "error") throw new Error(event.error);
        if (event.type === "done") return;
      }
    }
  } finally {
    await lines.cancel().catch(() => {});
  }
}

byId("new-chat").addEventListener("click", () => {
  showChat(null);
  renderHistory();
  showNotice();
  prompt.focus();
});
byId("refresh-models").addEventListener("click", refreshModels);
prompt.addEventListener("input", updateControls);
byId("stop").addEventListener("click", () => {
  generation?.abort();
  updateControls();
});

byId("composer").addEventListener("submit", async (event) => {
  event.preventDefault();
  const content = prompt.value.trim();
  if (!content || !model.value || generation || loadingChat || loadingModels) return;
  const engineModel = model.value;
  const controller = new AbortController();
  generation = controller;
  updateControls();
  showNotice("Модель отвечает…");
  byId("stop").focus();
  let submitted = false;
  let result = "";
  let failed = false;
  try {
    if (!selected) {
      const created = await request("/api/chats", post({}));
      showChat((await created.json()).chat);
    }
    controller.signal.throwIfAborted();
    const response = await request("/api/chats/" + encodeURIComponent(selected) + "/generate",
      post({ model: engineModel, content }, controller.signal));
    submitted = true;
    if (prompt.value.trim() === content) prompt.value = "";
    renderMessage("user", content);
    const output = renderMessage("assistant", "");
    panel.scrollTop = panel.scrollHeight;
    await readStream(response, (delta) => {
      const follow = panel.scrollHeight - panel.scrollTop - panel.clientHeight < 48;
      output.textContent += delta;
      if (follow) panel.scrollTop = panel.scrollHeight;
    });
    result = "Ответ сохранён.";
  } catch (error) {
    failed = !controller.signal.aborted;
    result = failed ? error.message : "Генерация остановлена.";
  } finally {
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
