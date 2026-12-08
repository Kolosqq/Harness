const { contextBridge, ipcRenderer } = require('electron');

const PROGRESS_CHANNEL = 'harness:models:progress';

async function invoke(scope, action, ...args) {
  const response = await ipcRenderer.invoke(`harness:${scope}:${action}`, ...args);
  if (response.error) throw new Error(response.error);
  return response.value;
}

if (process.isMainFrame) {
  contextBridge.exposeInMainWorld('harnessModels', {
    selectFile: () => invoke('models', 'select'),
    importModel(name) {
      if (typeof name !== 'string' || name.length > 256) return Promise.reject(new Error('Укажите имя модели.'));
      return invoke('models', 'import', name);
    },
    cancelImport: () => invoke('models', 'cancel'),
    onImportProgress(callback) {
      if (typeof callback !== 'function') throw new TypeError('Ожидается функция обработки прогресса.');
      const listener = (_event, progress) => callback(progress);
      ipcRenderer.on(PROGRESS_CHANNEL, listener);
      return () => ipcRenderer.removeListener(PROGRESS_CHANNEL, listener);
    },
  });
  contextBridge.exposeInMainWorld('harnessWorkspace', {
    choose: () => ipcRenderer.invoke('harness:workspace:choose'),
    list: (path) => ipcRenderer.invoke('harness:workspace:list', path),
    read: (path) => ipcRenderer.invoke('harness:workspace:read', path),
    grant: (chatId, task) => ipcRenderer.invoke('harness:workspace:grant', chatId, task),
    revoke: (token) => ipcRenderer.invoke('harness:workspace:revoke-grant', token),
    disconnect: () => ipcRenderer.invoke('harness:workspace:disconnect'),
  });
}
