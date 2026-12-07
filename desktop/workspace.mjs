import { dialog, ipcMain } from 'electron';
import { openWorkspace, WorkspaceError } from '../lib/workspace.mjs';

export function installWorkspaceBridge(window, origin, debug) {
  const contents = window.webContents;
  const override = debug ? process.env.HARNESS_DESKTOP_TEST_WORKSPACE : undefined;
  let workspace;
  let revision = 0;
  let choosing = false;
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
