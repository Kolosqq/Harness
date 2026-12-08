const bytes = new TextEncoder();
const draftLimit = 16 * 1024;
const byId = (id) => document.getElementById(id);

export function setupWorkspace(onAttachment, onAvailability) {
  const native = window.harnessWorkspace;
  if (!native) return null;

  const dialog = byId("workspace-picker");
  const picker = byId("open-workspace");
  const entries = byId("workspace-entries");
  const location = byId("workspace-location");
  const notice = byId("workspace-notice");
  const parent = byId("parent-directory");
  const disconnect = byId("disconnect-workspace");
  const choose = byId("choose-workspace");
  const attach = byId("attach-workspace-file");
  const previewArea = byId("workspace-preview");
  const draft = byId("attachment-draft");
  let root;
  let directory = "";
  let preview;
  let operating = false;
  let busy = false;
  let draftFile;
  picker.hidden = false;

  function setAttachment(file) {
    draftFile = file;
    draft.hidden = !file;
    byId("attachment-name").textContent = file?.path || "";
    onAttachment(file);
  }

  function controls() {
    picker.disabled = busy || operating;
    byId("run-agent").hidden = !root;
    byId("remove-attachment").disabled = busy || operating;
    byId("close-workspace").disabled = operating;
    choose.disabled = operating;
    disconnect.disabled = operating;
    parent.disabled = operating;
    attach.disabled = operating || !preview || bytes.encode(preview.text).byteLength > draftLimit;
    for (const button of entries.querySelectorAll("button")) button.disabled = operating;
  }

  function showPreview(file) {
    preview = file;
    previewArea.hidden = !file;
    byId("workspace-preview-title").textContent = file?.path || "";
    byId("workspace-preview-text").textContent = file?.text || "";
  }

  function reset() {
    root = null;
    directory = "";
    disconnect.hidden = true;
    parent.hidden = true;
    location.hidden = true;
    entries.replaceChildren();
    showPreview(null);
    setAttachment(null);
  }

  async function call(action, ...params) {
    const result = await native[action](...params);
    if (result.revoked) reset();
    if (result.error) throw new Error(result.error);
    return result.value;
  }

  async function run(action) {
    if (operating) return;
    operating = true;
    notice.textContent = "";
    controls();
    onAvailability();
    try {
      await action();
    } catch (error) {
      notice.textContent = error.message;
    } finally {
      operating = false;
      controls();
      onAvailability();
    }
  }

  async function list(path = "") {
    showPreview(null);
    const result = await call("list", path);
    if (!result) return;
    directory = result.path;
    location.textContent = root.name + (directory ? " / " + directory : "");
    location.hidden = false;
    parent.hidden = !directory;
    disconnect.hidden = false;
    entries.replaceChildren();
    for (const item of result.entries) {
      const row = document.createElement("li");
      const button = document.createElement("button");
      button.type = "button";
      button.textContent = item.kind === "directory" ? item.name + "/" : item.name;
      button.addEventListener("click", () => run(async () => {
        if (item.kind === "directory") {
          await list(item.path);
          return;
        }
        showPreview(null);
        const file = await call("read", item.path);
        if (!file) return;
        showPreview(file);
        if (bytes.encode(file.text).byteLength > draftLimit) {
          notice.textContent = "Файл доступен для просмотра. Для вложения выберите текст до 16 КиБ.";
        }
      }));
      row.append(button);
      entries.append(row);
    }
    if (result.truncated) notice.textContent = "Показаны первые 150 записей папки.";
    else if (!result.entries.length) notice.textContent = "В этой папке нет доступных файлов.";
  }

  picker.addEventListener("click", () => {
    dialog.showModal();
    if (root) void run(() => list(directory));
  });
  dialog.addEventListener("cancel", (event) => {
    if (operating) event.preventDefault();
  });
  choose.addEventListener("click", () => run(async () => {
    const picked = await call("choose");
    if (!picked) return;
    reset();
    root = picked;
    await list();
  }));
  disconnect.addEventListener("click", () => run(async () => {
    await call("disconnect");
    reset();
  }));
  parent.addEventListener("click", () => run(() => list(directory.split("/").slice(0, -1).join("/"))));
  attach.addEventListener("click", () => {
    if (!preview || attach.disabled) return;
    setAttachment(preview);
    dialog.close();
    byId("prompt").focus();
  });
  byId("remove-attachment").addEventListener("click", () => setAttachment(null));

  return {
    clear() {
      if (draftFile) setAttachment(null);
    },
    setBusy(value) {
      busy = value;
      controls();
    },
    isOperating: () => operating,
    canGrant: () => Boolean(root) && !operating,
    grant: (chatId, task) => call("grant", chatId, task),
    revoke: (token) => call("revoke", token),
    async validate(file) {
      if (operating || !root || draftFile !== file) throw new Error("Выберите файл для вложения снова.");
      const result = await call("list", "");
      if (!result || draftFile !== file) throw new Error("Выберите файл для вложения снова.");
    },
  };
}
