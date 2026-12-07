const { contextBridge, ipcRenderer } = require('electron');

const PROGRESS_CHANNEL = 'harness:models:progress';

async function invoke(action, ...args) {
  const response = await ipcRenderer.invoke(`harness:models:${action}`, ...args);
  if (response.error) throw new Error(response.error);
  return response.value;
}

if (process.isMainFrame) {
  contextBridge.exposeInMainWorld('harnessModels', {
    selectFile: () => invoke('select'),
    importModel(name) {
      if (typeof name !== 'string' || name.length > 256) return Promise.reject(new Error('Укажите имя модели.'));
      return invoke('import', name);
    },
    cancelImport: () => invoke('cancel'),
    onImportProgress(callback) {
      if (typeof callback !== 'function') throw new TypeError('Ожидается функция обработки прогресса.');
      const listener = (_event, progress) => callback(progress);
      ipcRenderer.on(PROGRESS_CHANNEL, listener);
      return () => ipcRenderer.removeListener(PROGRESS_CHANNEL, listener);
    },
  });
}
