import { randomBytes } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { realpath, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, extname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { app, BrowserWindow, dialog, ipcMain, Menu, nativeTheme, session } from 'electron';
import { startHarness } from '../server.mjs';
import { installWorkspaceBridge } from './workspace.mjs';

const APP_ID = 'com.harness.desktop';
const EXIT_TIMEOUT = 3000;
const MODEL_SELECT = 'harness:models:select';
const MODEL_IMPORT = 'harness:models:import';
const MODEL_CANCEL = 'harness:models:cancel';
const MODEL_PROGRESS = 'harness:models:progress';
const IMPORT_STAGES = new Set(['hash', 'upload', 'create']);

class ModelActionError extends Error {}

function configureDebugging() {
  app.commandLine.removeSwitch('remote-debugging-port');
  app.commandLine.removeSwitch('remote-debugging-pipe');

  const port = process.env.HARNESS_DESKTOP_DEBUG_PORT;
  if (port === undefined) return false;
  if (!/^\d{1,5}$/u.test(port) || Number(port) < 1 || Number(port) > 65535) {
    throw new Error('HARNESS_DESKTOP_DEBUG_PORT должен содержать порт с 1 по 65535.');
  }
  app.commandLine.appendSwitch('remote-debugging-address', '127.0.0.1');
  app.commandLine.appendSwitch('remote-debugging-port', port);
  return true;
}

function setDesktopProfile(debug) {
  const localProfile = process.env.LOCALAPPDATA || (process.platform === 'win32'
    ? join(homedir(), 'AppData', 'Local')
    : app.getPath('appData'));
  const root = process.env.HARNESS_DATA_DIR || join(localProfile, 'Harness');
  const override = debug ? process.env.HARNESS_DESKTOP_USER_DATA_DIR : undefined;
  const profile = resolve(override || join(root, 'desktop'));
  mkdirSync(profile, { recursive: true });
  app.setPath('userData', profile);
}

function isLocal(url, origin) {
  return URL.parse(url)?.origin === origin;
}

async function createSession(origin, token) {
  const isolated = session.fromPartition('harness-desktop');
  await isolated.setProxy({ mode: 'direct' });
  isolated.setPermissionCheckHandler(() => false);
  isolated.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
  isolated.on('will-download', (event) => event.preventDefault());
  isolated.webRequest.onBeforeRequest(({ url }, callback) => callback({ cancel: !isLocal(url, origin) }));
  isolated.webRequest.onBeforeSendHeaders(({ url, requestHeaders }, callback) => {
    if (!isLocal(url, origin)) {
      callback({ cancel: true });
      return;
    }
    for (const header of Object.keys(requestHeaders)) {
      if (header.toLowerCase() === 'x-harness-token') delete requestHeaders[header];
    }
    requestHeaders['X-Harness-Token'] = token;
    callback({ requestHeaders });
  });
  return isolated;
}

function isLocalGguf(filePath) {
  if (!isAbsolute(filePath) || extname(filePath).toLowerCase() !== '.gguf') return false;
  return process.platform !== 'win32' || (/^[a-z]:[/\\]/iu.test(filePath) && !filePath.slice(2).includes(':'));
}

async function checkedFile(filePath) {
  if (!isLocalGguf(filePath)) throw new ModelActionError('Выберите локальный файл с расширением .gguf.');
  try {
    const resolved = await realpath(filePath);
    if (isLocalGguf(resolved)) {
      const identity = await stat(resolved, { bigint: true });
      if (identity.isFile()) return { path: resolved, identity };
    }
  } catch {
    throw new ModelActionError('Не удалось открыть выбранный файл GGUF.');
  }
  throw new ModelActionError('Выберите локальный файл с расширением .gguf.');
}

function installModelBridge(window, harness, debug) {
  const contents = window.webContents;
  const debugFile = debug ? process.env.HARNESS_DESKTOP_TEST_GGUF : undefined;
  let disposed = false;
  let documentVersion = 0;
  let selectedFile;
  let picking = false;
  let importing;
  let registering = false;

  function isSender({ sender, senderFrame }) {
    if (disposed || contents.isDestroyed() || sender !== contents || !senderFrame || senderFrame.detached || senderFrame !== contents.mainFrame) return false;
    const url = URL.parse(senderFrame.url);
    return senderFrame.origin === harness.origin && url?.protocol === 'http:' && url.origin === harness.origin;
  }

  function invalidate() {
    documentVersion += 1;
    selectedFile = undefined;
    importing?.abort();
  }

  function handle(channel, action) {
    ipcMain.handle(channel, async (event, ...args) => {
      if (!isSender(event)) return { error: 'Действие доступно только в окне Harness.' };
      try {
        return { value: await action(event, ...args) };
      } catch (error) {
        if (error instanceof ModelActionError) return { error: error.message };
        console.error(error);
        return { error: 'Не удалось выполнить действие с моделью.' };
      }
    });
  }

  handle(MODEL_SELECT, async (event) => {
    if (picking || importing) throw new ModelActionError('Дождитесь завершения операции с моделью.');
    picking = true;
    const version = documentVersion;
    try {
      const filePaths = debugFile !== undefined ? [debugFile] : (await dialog.showOpenDialog(window, {
        title: 'Выберите файл GGUF',
        filters: [{ name: 'Модели GGUF', extensions: ['gguf'] }],
        properties: ['openFile', 'dontAddToRecent'],
      })).filePaths;
      if (filePaths.length !== 1 || version !== documentVersion || !isSender(event)) return null;
      const file = await checkedFile(filePaths[0]);
      if (version !== documentVersion || !isSender(event)) return null;
      selectedFile = file;
      return basename(filePaths[0]);
    } finally {
      picking = false;
    }
  });

  handle(MODEL_IMPORT, async (event, name) => {
    if (picking || importing) throw new ModelActionError('Дождитесь завершения операции с моделью.');
    if (!selectedFile) throw new ModelActionError('Сначала выберите файл GGUF.');
    if (typeof name !== 'string' || !name.trim() || name.length > 256) {
      throw new ModelActionError('Укажите имя модели.');
    }
    const controller = new AbortController();
    const version = documentVersion;
    importing = controller;
    registering = false;
    try {
      const importedName = await harness.importModel({
        filePath: selectedFile.path,
        fileIdentity: selectedFile.identity,
        name,
        signal: controller.signal,
        onProgress(progress) {
          if (progress?.stage === 'create') registering = true;
          if (controller.signal.aborted || version !== documentVersion || !isSender(event) || !IMPORT_STAGES.has(progress?.stage)) return;
          const update = { stage: progress.stage };
          for (const field of ['completed', 'total']) {
            if (Number.isSafeInteger(progress[field]) && progress[field] >= 0) update[field] = progress[field];
          }
          try {
            event.senderFrame.send(MODEL_PROGRESS, update);
          } catch {
            controller.abort();
          }
        },
      });
      selectedFile = undefined;
      return importedName;
    } catch (error) {
      if (error?.code === 'HARNESS_IMPORT' && typeof error.message === 'string') throw new ModelActionError(error.message);
      if (controller.signal.aborted || error?.name === 'AbortError') throw new ModelActionError('Импорт остановлен.');
      console.error(error);
      throw new ModelActionError('Не удалось импортировать модель.');
    } finally {
      importing = undefined;
      registering = false;
    }
  });

  handle(MODEL_CANCEL, () => {
    if (registering) throw new ModelActionError('Ollama регистрирует модель. Дождитесь завершения.');
    importing?.abort();
  });
  contents.on('did-start-navigation', (event) => {
    if (event.isMainFrame && !event.isSameDocument) invalidate();
  });

  return () => {
    if (disposed) return;
    disposed = true;
    invalidate();
    for (const channel of [MODEL_SELECT, MODEL_IMPORT, MODEL_CANCEL]) ipcMain.removeHandler(channel);
  };
}

function createWindow(origin, isolated, { debug, hidden }) {
  const window = new BrowserWindow({
    title: 'Harness',
    icon: fileURLToPath(new URL('../assets/harness.ico', import.meta.url)),
    width: 1160,
    height: 780,
    minWidth: 620,
    minHeight: 480,
    show: false,
    backgroundColor: nativeTheme.shouldUseDarkColors ? '#141d18' : '#fcfdfb',
    webPreferences: {
      session: isolated,
      preload: fileURLToPath(new URL('./preload.cjs', import.meta.url)),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      webviewTag: false,
      devTools: debug,
    },
  });
  const contents = window.webContents;
  const guardNavigation = (event) => {
    if (!event.isMainFrame || !isLocal(event.url, origin)) event.preventDefault();
  };
  contents.on('will-frame-navigate', guardNavigation);
  contents.on('will-redirect', guardNavigation);
  contents.setWindowOpenHandler(() => ({ action: 'deny' }));
  if (!hidden) {
    window.once('ready-to-show', () => {
      if (debug) window.showInactive();
      else window.show();
    });
  }
  return window;
}

function launch() {
  app.commandLine.appendSwitch('disable-background-networking');
  const debug = configureDebugging();
  const hidden = debug && process.env.HARNESS_DESKTOP_TEST_HIDDEN === '1';
  if (process.platform === 'win32') app.setAppUserModelId(APP_ID);
  setDesktopProfile(debug);
  if (!app.requestSingleInstanceLock()) {
    app.quit();
    return;
  }

  let harness;
  let window;
  let disposeModelBridge;
  let disposeWorkspaceBridge;
  let quitting = false;
  let exitCode = 0;

  app.on('second-instance', () => {
    if (!window || hidden || quitting) return;
    if (window.isMinimized()) window.restore();
    window.show();
    window.focus();
  });
  app.on('window-all-closed', () => app.quit());

  const startup = app.whenReady().then(async () => {
    if (quitting) return;
    Menu.setApplicationMenu(null);
    const token = randomBytes(32).toString('base64url');
    harness = await startHarness({ port: 0, accessToken: token });
    if (quitting) return;
    const isolated = await createSession(harness.origin, token);
    if (quitting) return;
    window = createWindow(harness.origin, isolated, { debug, hidden });
    disposeModelBridge = installModelBridge(window, harness, debug);
    disposeWorkspaceBridge = installWorkspaceBridge(window, harness.origin, debug);
    let closing = false;
    window.on('close', () => {
      closing = true;
      disposeModelBridge();
      disposeWorkspaceBridge();
    });
    window.on('closed', () => { window = undefined; });
    window.webContents.on('render-process-gone', (_event, details) => {
      if (quitting || closing) return;
      disposeModelBridge();
      disposeWorkspaceBridge();
      exitCode = 1;
      console.error(`Процесс окна Harness завершился: ${details.reason} (${details.exitCode}).`);
      if (!hidden) dialog.showErrorBox('Harness', 'Окно Harness перестало работать. Запустите приложение снова.');
      app.quit();
    });
    await window.loadURL(harness.origin);
  }).catch((error) => {
    if (quitting) return;
    exitCode = 1;
    console.error(error);
    if (!hidden) dialog.showErrorBox('Harness', `Не удалось запустить Harness.\n${error.message}`);
    app.quit();
  });

  app.on('before-quit', (event) => {
    event.preventDefault();
    if (quitting) return;
    quitting = true;
    disposeModelBridge?.();
    disposeWorkspaceBridge?.();
    const deadline = setTimeout(() => app.exit(1), EXIT_TIMEOUT);
    deadline.unref();
    startup.then(() => harness?.close()).catch((error) => {
      console.error(error);
      exitCode = 1;
    }).finally(() => {
      clearTimeout(deadline);
      app.exit(exitCode);
    });
  });
}

launch();
