import { randomBytes } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { app, BrowserWindow, dialog, Menu, nativeTheme, session } from 'electron';
import { startHarness } from '../server.mjs';

const APP_ID = 'com.harness.desktop';
const EXIT_TIMEOUT = 3000;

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
    let closing = false;
    window.on('close', () => { closing = true; });
    window.on('closed', () => { window = undefined; });
    window.webContents.on('render-process-gone', (_event, details) => {
      if (quitting || closing) return;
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
