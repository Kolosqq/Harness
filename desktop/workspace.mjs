import { dialog, ipcMain } from 'electron';
import { MAX_NEW_FILE_CHARACTERS } from '../lib/agent.mjs';
import { loadProjectChecks } from '../lib/project-checks.mjs';
import { openWorkspace, WorkspaceError } from '../lib/workspace.mjs';

function visibleFragment(value) {
  return JSON.stringify(value).replace(/[\p{Default_Ignorable_Code_Point}\u2028\u2029]/gu,
    (character) => character.split('').map((unit) => '\\u' + unit.charCodeAt(0).toString(16).padStart(4, '0')).join(''));
}

export function installWorkspaceBridge(window, harness, debug) {
  const { origin } = harness;
  const contents = window.webContents;
  const override = debug ? process.env.HARNESS_DESKTOP_TEST_WORKSPACE : undefined;
  let workspace;
  let workspacePath;
  let revision = 0;
  let choosing = false;
  let confirming = false;
  let unspentToken;
  let disposed = false;
  const channels = [];

  function trusted(event) {
    const frame = event.senderFrame;
    return !disposed && !contents.isDestroyed() && event.sender === contents
      && frame && !frame.detached && frame === contents.mainFrame
      && frame.origin === origin && URL.parse(frame.url)?.origin === origin;
  }

  function disconnect() {
    revision += 1;
    workspace = undefined;
    workspacePath = undefined;
    if (unspentToken) {
      harness.revokeWorkspaceGrant(unspentToken);
      unspentToken = undefined;
    }
  }

  function register(action, operation) {
    const channel = 'harness:workspace:' + action;
    channels.push(channel);
    ipcMain.handle(channel, async (event, ...args) => {
      if (!trusted(event)) return { error: 'Рабочая папка доступна только в окне Harness.' };
      const startedAt = revision;
      try {
        return { value: await operation(event, ...args) };
      } catch (error) {
        if (startedAt !== revision) return { value: null };
        if (error instanceof WorkspaceError) {
          if (error.revoked) disconnect();
          return { error: error.message, revoked: Boolean(error.revoked) };
        }
        console.error(error);
        return { error: 'Не удалось прочитать рабочую папку.' };
      }
    });
  }

  register('choose', async (event) => {
    if (choosing) return null;
    choosing = true;
    const selectedAt = revision;
    try {
      const paths = override !== undefined ? [override] : (await dialog.showOpenDialog(window, {
        title: 'Выберите рабочую папку для чтения',
        properties: ['openDirectory', 'dontAddToRecent'],
      })).filePaths;
      if (paths.length !== 1 || selectedAt !== revision || !trusted(event)) return null;
      const next = await openWorkspace(paths[0]);
      if (selectedAt !== revision || !trusted(event)) return null;
      revision += 1;
      workspace = next;
      workspacePath = paths[0];
      return { name: next.name };
    } finally {
      choosing = false;
    }
  });

  function readSelected(operation) {
    return async (event, path) => {
      if (!workspace) throw new WorkspaceError('Сначала выберите рабочую папку.');
      const selectedAt = revision;
      const result = await workspace[operation](path);
      if (selectedAt !== revision || !trusted(event)) return null;
      return result;
    };
  }

  register('list', readSelected('list'));
  register('read', readSelected('read'));
  register('disconnect', disconnect);
  register('grant', async (event, chatId, task) => {
    if (chatId !== null && (typeof chatId !== 'string' || !/^[a-f0-9-]{36}$/u.test(chatId))) {
      throw new WorkspaceError('Не удалось определить чат для этой задачи.');
    }
    if (!workspace) throw new WorkspaceError('Сначала выберите рабочую папку.');
    if (typeof task?.content !== 'string' || !task.content.trim() || task.content.length > 32_000
        || typeof task.model !== 'string' || !task.model.trim() || task.model.length > 256) {
      throw new WorkspaceError('Проверьте текст запроса и выбранную модель.');
    }
    if (confirming || choosing) return null;
    confirming = true;
    const selectedAt = revision;
    const selected = workspace;
    const selectedPath = workspacePath;
    const attachment = typeof task.attachment?.path === 'string' ? task.attachment.path.slice(0, 200) : '';
    try {
      const response = debug && process.env.HARNESS_DESKTOP_APPROVE_TEST_AGENT === '1' ? 0
        : (await dialog.showMessageBox(window, {
          type: 'question',
          title: 'Чтение рабочей папки',
          message: `Разрешить агенту читать файлы в папке «${selected.name}» для этой задачи?`,
          detail: `Папка: ${selectedPath}\nМодель: ${task.model}\nЗапрос: ${task.content.slice(0, 400)}${task.content.length > 400 ? '…' : ''}${attachment ? '\nВложение: ' + attachment : ''}\n\nРазрешение закончится вместе с задачей. Каждая запись требует отдельного подтверждения.`,
          buttons: ['Разрешить чтение', 'Отмена'],
          defaultId: 1,
          cancelId: 1,
        })).response;
      if (response !== 0 || selectedAt !== revision || !trusted(event)) return null;
      const validate = () => {
        if (disposed || selectedAt !== revision) throw new WorkspaceError('Разрешение на чтение отозвано.', { revoked: true });
      };
      const run = (action) => async (path) => {
        validate();
        const result = await selected[action](path);
        validate();
        return result;
      };
      const confirmWrite = async (plan, { title, message, details, button }, signal) => {
        validate();
        signal?.throwIfAborted();
        const testDecision = debug ? process.env.HARNESS_DESKTOP_APPROVE_TEST_EDIT : undefined;
        const approved = testDecision === '1' || testDecision === '0'
          ? testDecision === '1'
          : (await dialog.showMessageBox(window, {
            type: 'question',
            title,
            message,
            detail: `Папка: ${visibleFragment(selectedPath)}\nФайл: ${visibleFragment(plan.path)}\n\n${details}`,
            buttons: [button, 'Отклонить'],
            defaultId: 1,
            cancelId: 1,
            noLink: true,
            signal,
          })).response === 0;
        if (!approved) throw Object.assign(new WorkspaceError('Пользователь отклонил запись.'), { writeDeclined: true });
        validate();
        signal?.throwIfAborted();
        return plan.apply({ signal, beforeCommit: validate });
      };
      const edit = async (path, before, after, signal) => {
        validate();
        signal?.throwIfAborted();
        if (typeof before !== 'string' || typeof after !== 'string'
          || before.length > 240 || after.length > 240) {
          throw new WorkspaceError('Предложите замену длиной до 240 символов на фрагмент.');
        }
        const plan = await selected.planEdit(path, before, after);
        return confirmWrite(plan, {
          title: 'Применение правки',
          message: 'Применить замену в выбранном файле?',
          details: `Было: ${visibleFragment(plan.before)}\n\nСтанет: ${visibleFragment(plan.after)}`,
          button: 'Применить правку',
        }, signal);
      };
      const create = async (path, text, signal) => {
        validate();
        signal?.throwIfAborted();
        if (typeof text !== 'string' || text.length > MAX_NEW_FILE_CHARACTERS) {
          throw new WorkspaceError(`Содержимое нового файла должно быть не длиннее ${MAX_NEW_FILE_CHARACTERS} символов.`);
        }
        const plan = await selected.planCreate(path, text);
        return confirmWrite(plan, {
          title: 'Создание файла',
          message: 'Создать новый файл с этим содержимым?',
          details: `Содержимое: ${visibleFragment(plan.text)}`,
          button: 'Создать файл',
        }, signal);
      };
      let projectChecks;
      try {
        const configured = await loadProjectChecks(selected);
        projectChecks = {
          available: configured.checks.length > 0,
          list() {
            validate();
            return configured.checks;
          },
          async run(id, signal) {
            validate();
            try {
              return await configured.run(id, signal);
            } finally {
              validate();
            }
          },
        };
      } catch (error) {
        if (!(error instanceof WorkspaceError) || error.revoked) throw error;
      }
      validate();
      if (!trusted(event)) return null;
      if (unspentToken) harness.revokeWorkspaceGrant(unspentToken);
      const grant = harness.grantWorkspace(chatId, { list: run('list'), read: run('read'), edit, create, projectChecks }, task);
      unspentToken = grant.token;
      return grant;
    } finally {
      confirming = false;
    }
  });
  register('revoke-grant', (_event, token) => {
    if (token === unspentToken && unspentToken) {
      harness.revokeWorkspaceGrant(unspentToken);
      unspentToken = undefined;
    }
  });

  contents.on('did-start-navigation', (event) => {
    if (event.isMainFrame && !event.isSameDocument) disconnect();
  });
  return () => {
    if (disposed) return;
    disposed = true;
    disconnect();
    for (const channel of channels) ipcMain.removeHandler(channel);
  };
}
