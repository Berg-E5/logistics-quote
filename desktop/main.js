'use strict';

const {
  app, BrowserWindow, Menu, clipboard, dialog, ipcMain, nativeTheme, screen, session, shell,
} = require('electron');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const {
  normalizeServerUrl,
  verifyRemoteServer,
  versionParts,
  isPrereleaseVersion,
  compareVersions,
  isValidReleaseUrl,
  safeReleaseUrl,
  isBundledPage: checkBundledPage,
  isAppUrl: checkAppUrl,
  externalUrl: checkExternalUrl,
  sanitizeWindowBounds,
} = require('./helpers');

const APP_NAME = '物流报价';
const APP_ID = 'com.berg.logisticsquote';
const DEFAULT_SERVER = 'https://quote.byberg.store';
const RELEASES_API = 'https://api.github.com/repos/Berg-E5/logistics-quote/releases/latest';
const UPDATE_CHECK_MS = 6 * 60 * 60 * 1000;

let mainWindow = null;
let baseUrl = '';
let settings = null;
let logStream = null;
let setupWindow = null;
let setupResolver = null;
let updateCheckPromise = null;
let updateManualPending = false;
let transitioningWindow = false;
let retryingConnection = false;
let loadingConnectionError = false;

app.setName(process.env.QUOTE_DESKTOP_USER_DATA ? `${APP_NAME} Dev` : APP_NAME);
if (process.platform === 'win32') {
  app.setAppUserModelId(APP_ID);
  app.setPath('userData', process.env.QUOTE_DESKTOP_USER_DATA
    ? path.resolve(process.env.QUOTE_DESKTOP_USER_DATA)
    : path.join(app.getPath('appData'), APP_NAME));
}

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
}

function logDir() {
  return path.join(app.getPath('userData'), 'logs');
}

function settingsPath() {
  return path.join(app.getPath('userData'), 'settings.json');
}

function writeLog(text) {
  if (!logStream) return;
  logStream.write(`[${new Date().toISOString()}] ${String(text).trimEnd()}\n`);
}

function initLogging() {
  fs.mkdirSync(logDir(), { recursive: true });
  logStream = fs.createWriteStream(path.join(logDir(), 'client.log'), { flags: 'a' });
}

function readSettingsFile() {
  fs.mkdirSync(path.dirname(settingsPath()), { recursive: true });
  let saved = {};
  try { saved = JSON.parse(fs.readFileSync(settingsPath(), 'utf8')); }
  catch (e) { saved = {}; }
  return saved;
}

function loadSettings() {
  const saved = readSettingsFile();
  return { saved };
}

function persistSettings(saved) {
  saved.version = 1;
  const target = settingsPath();
  const tmp = `${target}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(saved, null, 2), { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmp, target);
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch (e2) { /* ignore */ }
    throw e;
  }
}

function markRemoteConnection(serverUrl) {
  settings.saved.connectionMode = 'remote';
  settings.saved.serverUrl = serverUrl;
  settings.saved.connectionConfiguredAt = new Date().toISOString();
  delete settings.saved.encryptedPassword;
  persistSettings(settings.saved);
}

function isBundledPage(rawUrl, filename) {
  return checkBundledPage(rawUrl, __dirname, filename);
}

function isAppUrl(url) {
  return checkAppUrl(url, baseUrl);
}

function isConnectionPage(url) {
  return isBundledPage(url, 'connection.html');
}

function isLoadingPage(url) {
  return isBundledPage(url, 'loading.html');
}

function themeBgColor() {
  return nativeTheme.shouldUseDarkColors ? '#07080b' : '#eef1f6';
}

function externalUrl(url) {
  return checkExternalUrl(url, baseUrl);
}

function openExternalSafe(url) {
  if (!externalUrl(url) && !isValidReleaseUrl(url)) return;
  shell.openExternal(url).catch(err => writeLog(`openExternal failed: ${err.message}`));
}

function showMessageBox(options) {
  return mainWindow && !mainWindow.isDestroyed()
    ? dialog.showMessageBox(mainWindow, options)
    : dialog.showMessageBox(options);
}

async function fetchLatestRelease() {
  let res;
  try {
    res = await fetch(RELEASES_API, {
      cache: 'no-store',
      headers: {
        Accept: 'application/vnd.github+json',
        'User-Agent': 'LogisticsQuote-Desktop/' + app.getVersion(),
      },
      signal: AbortSignal.timeout(12000),
    });
  } catch (e) {
    throw new Error(`无法检查更新：${e.message}`);
  }
  if (!res.ok) throw new Error(`GitHub 更新服务返回 HTTP ${res.status}`);
  const body = await res.json();
  const version = String(body.tag_name || '').replace(/^v/i, '');
  if (!versionParts(version)) throw new Error('GitHub 返回的版本号格式不正确');
  const assets = Array.isArray(body.assets) ? body.assets : [];
  const setup = assets.find(a => a && /^LogisticsQuote-Setup-.+-x64\.exe$/i.test(String(a.name || '')));
  const setupUrl = setup && isValidReleaseUrl(setup.browser_download_url)
    ? safeReleaseUrl(setup.browser_download_url)
    : null;
  return {
    version,
    prerelease: body.prerelease === true || isPrereleaseVersion(version),
    htmlUrl: safeReleaseUrl(body.html_url),
    setupUrl,
    checkedAt: new Date().toISOString(),
  };
}

async function checkForUpdates(options) {
  const opts = options || {};
  if (opts.manual) updateManualPending = true;
  if (updateCheckPromise) return updateCheckPromise;
  updateCheckPromise = (async () => {
    const cached = settings?.saved?.lastUpdateRelease;
    const cacheAge = Date.now() - Date.parse(settings?.saved?.lastUpdateCheckAt || '');
    let latest = cached;
    const isManual = () => !!(opts.manual || updateManualPending);
    if (isManual() || !latest || !Number.isFinite(cacheAge) || cacheAge >= UPDATE_CHECK_MS) {
      latest = await fetchLatestRelease();
      settings.saved.lastUpdateCheckAt = latest.checkedAt;
      settings.saved.lastUpdateRelease = latest;
      persistSettings(settings.saved);
    }
    const current = app.getVersion();
    const skipPrerelease = latest.prerelease && !isPrereleaseVersion(current);
    if (skipPrerelease || compareVersions(latest.version, current) <= 0) {
      if (isManual()) {
        await showMessageBox({
          type: 'info', title: '检查更新',
          message: '当前已经是最新版本',
          detail: `当前版本：${current}\n最新版本：${latest.version}`,
        });
      }
      return { available: false, current, latest: latest.version };
    }
    if (!isManual() && settings.saved.lastUpdatePromptVersion === latest.version) {
      return { available: true, suppressed: true, current, latest: latest.version };
    }
    // 始终重新校验目标 URL（包括来自 settings.json 的缓存值），并优先打开 Release 页面便于核对 SHA256SUMS.txt
    const releasePageUrl = safeReleaseUrl(latest.htmlUrl);
    const result = await showMessageBox({
      type: 'info',
      title: '发现新版本',
      message: `${APP_NAME} ${latest.version} 已发布`,
      detail: `当前版本：${current}\n最新版本：${latest.version}\n\n将打开 GitHub 发布页；安装前请核对文件来源与 SHA256SUMS.txt。`,
      buttons: ['打开下载页', '稍后'],
      defaultId: 0,
      cancelId: 1,
      noLink: true,
    });
    settings.saved.lastUpdatePromptVersion = latest.version;
    persistSettings(settings.saved);
    if (result.response === 0) await shell.openExternal(releasePageUrl);
    return {
      available: true, opened: result.response === 0,
      current, latest: latest.version, url: releasePageUrl,
    };
  })().catch(async error => {
    writeLog(`update check failed: ${error.stack || error.message}`);
    if (opts.manual || updateManualPending) {
      await showMessageBox({
        type: 'warning', title: '检查更新失败', message: error.message,
      });
    }
    return { available: false, error: error.message };
  }).finally(() => {
    updateCheckPromise = null;
    updateManualPending = false;
  });
  return updateCheckPromise;
}

function scheduleUpdateCheck() {
  setTimeout(() => { checkForUpdates({ manual: false }); }, 5000).unref?.();
}

function saveWindowBounds(win) {
  if (!settings || !win || win.isDestroyed()) return;
  // getNormalBounds() 在最小化/最大化时返回还原后的正常窗口坐标，不会保存 Windows -32000 坐标
  const bounds = typeof win.getNormalBounds === 'function' ? win.getNormalBounds() : win.getBounds();
  if (bounds && Number.isFinite(bounds.x) && Number.isFinite(bounds.y) && bounds.x > -10000 && bounds.y > -10000) {
    settings.saved.window = bounds;
    persistSettings(settings.saved);
  }
}

function showServerSetup(options) {
  return new Promise((resolve, reject) => {
    const opts = options || {};
    if (setupWindow && !setupWindow.isDestroyed()) {
      if (setupWindow.isMinimized()) setupWindow.restore();
      setupWindow.show();
      setupWindow.focus();
      resolve(null);
      return;
    }
    const win = new BrowserWindow({
      width: 600,
      height: 620,
      resizable: false,
      maximizable: false,
      minimizable: true,
      show: false,
      title: opts.purpose === 'switch' ? '连接设置' : '连接中央服务器',
      icon: path.join(__dirname, 'assets', 'icon.ico'),
      backgroundColor: themeBgColor(),
      webPreferences: {
        preload: path.join(__dirname, 'preload.js'),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        devTools: !app.isPackaged,
      },
    });
    setupWindow = win;
    setupResolver = { resolve, reject };
    win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    win.webContents.on('will-navigate', (event, url) => {
      if (!isBundledPage(url, 'setup.html')) event.preventDefault();
    });
    win.webContents.on('will-redirect', (event, url) => {
      if (!isBundledPage(url, 'setup.html')) event.preventDefault();
    });
    win.once('ready-to-show', () => win.show());
    win.on('closed', () => {
      setupWindow = null;
      if (setupResolver) {
        const pending = setupResolver;
        setupResolver = null;
        pending.resolve(null);
      }
    });
    win.loadFile(path.join(__dirname, 'setup.html'), {
      query: {
        forced: '1',
        purpose: opts.purpose || 'setup',
        serverUrl: opts.serverUrl || DEFAULT_SERVER,
      },
    }).catch(err => {
      writeLog(`setup loadFile failed: ${err.message}`);
      if (setupResolver) {
        const pending = setupResolver;
        setupResolver = null;
        pending.reject(err);
      }
    });
  });
}

ipcMain.handle('admin-setup:submit', async (event, payload) => {
  if (!setupWindow || setupWindow.isDestroyed()
      || event.senderFrame !== setupWindow.webContents.mainFrame
      || !isBundledPage(event.senderFrame?.url, 'setup.html')) {
    return { ok: false, error: '非法请求来源' };
  }
  if (!setupResolver) return { ok: false, error: '设置窗口已经关闭' };
  if (payload?.mode !== 'remote') {
    return { ok: false, error: '此客户端只允许连接中央服务器' };
  }
  try {
    const serverUrl = normalizeServerUrl(payload.serverUrl);
    await verifyRemoteServer(serverUrl);
    transitioningWindow = true;
    const pending = setupResolver;
    setupResolver = null;
    pending.resolve({ mode: 'remote', serverUrl, verified: true });
    if (setupWindow && !setupWindow.isDestroyed()) setupWindow.close();
    return { ok: true };
  } catch (e) {
    return { ok: false, error: e.message };
  }
});

ipcMain.on('admin-setup:cancel', event => {
  if (setupWindow && !setupWindow.isDestroyed()
      && event.senderFrame === setupWindow.webContents.mainFrame
      && isBundledPage(event.senderFrame?.url, 'setup.html')) {
    setupWindow.close();
  }
});

async function loadConnectionError(win, message) {
  if (!win || win.isDestroyed() || loadingConnectionError) return;
  loadingConnectionError = true;
  try {
    await win.loadFile(path.join(__dirname, 'connection.html'), {
      query: {
        server: baseUrl || settings?.saved?.serverUrl || '',
        error: String(message || '连接失败'),
      },
    });
    if (!win.isDestroyed() && !win.isVisible()) win.show();
  } catch (e) {
    writeLog(`loadConnectionError failed: ${e.message}`);
  } finally {
    loadingConnectionError = false;
  }
}

async function retryRemoteConnection() {
  if (retryingConnection || !mainWindow || mainWindow.isDestroyed()
      || settings.saved.connectionMode !== 'remote' || !baseUrl) {
    return;
  }
  retryingConnection = true;
  try {
    await verifyRemoteServer(baseUrl);
    await mainWindow.loadURL(baseUrl + '/');
  } catch (e) {
    await loadConnectionError(mainWindow, e.message);
  } finally {
    retryingConnection = false;
  }
}

ipcMain.on('connection:retry', event => {
  if (!mainWindow || mainWindow.isDestroyed()
      || event.senderFrame !== mainWindow.webContents.mainFrame
      || !isBundledPage(event.senderFrame?.url, 'connection.html')) {
    return;
  }
  retryRemoteConnection().catch(err => writeLog(`retryRemoteConnection failed: ${err.message}`));
});

ipcMain.on('connection:settings', event => {
  if (!mainWindow || mainWindow.isDestroyed()
      || event.senderFrame !== mainWindow.webContents.mainFrame
      || !isBundledPage(event.senderFrame?.url, 'connection.html')) {
    return;
  }
  changeConnection().catch(err => writeLog(`changeConnection failed: ${err.message}`));
});

ipcMain.on('connection:copy', (event, text) => {
  if (!mainWindow || mainWindow.isDestroyed()
      || event.senderFrame !== mainWindow.webContents.mainFrame
      || !isBundledPage(event.senderFrame?.url, 'connection.html')) {
    return;
  }
  clipboard.writeText(String(text || '').slice(0, 512));
});

async function ensureCentralConnection() {
  if (settings.saved.connectionMode === 'remote' && settings.saved.serverUrl) {
    try {
      return {
        mode: 'remote',
        serverUrl: normalizeServerUrl(settings.saved.serverUrl),
        existing: true,
        verified: false,
      };
    } catch (e) {
      writeLog(`invalid saved server URL: ${e.message}`);
    }
  }
  const value = await showServerSetup({
    purpose: 'setup',
    serverUrl: settings.saved.serverUrl || DEFAULT_SERVER,
  });
  if (!value) {
    transitioningWindow = false;
    app.quit();
    return null;
  }
  markRemoteConnection(value.serverUrl);
  return value;
}

async function clearSessionForServerSwitch() {
  try {
    await session.defaultSession.clearStorageData();
    await session.defaultSession.clearCache();
  } catch (e) {
    writeLog(`clearSessionForServerSwitch failed: ${e.message}`);
  }
}

async function changeConnection() {
  const value = await showServerSetup({
    purpose: 'switch',
    serverUrl: settings.saved.serverUrl || DEFAULT_SERVER,
  });
  if (!value) return;
  const switchedServer = value.serverUrl !== baseUrl;
  markRemoteConnection(value.serverUrl);
  if (switchedServer) {
    await clearSessionForServerSwitch();
  }
  if (mainWindow && !mainWindow.isDestroyed()) saveWindowBounds(mainWindow);
  transitioningWindow = false;
  app.relaunch();
  app.quit();
}

function createWindow() {
  const bounds = sanitizeWindowBounds(settings.saved.window, screen.getAllDisplays(), {
    width: 1440, height: 900, minWidth: 1100, minHeight: 700,
  });
  const win = new BrowserWindow({
    width: bounds.width,
    height: bounds.height,
    ...(bounds.x !== undefined && bounds.y !== undefined ? { x: bounds.x, y: bounds.y } : {}),
    minWidth: 1100,
    minHeight: 700,
    show: false,
    title: APP_NAME,
    icon: path.join(__dirname, 'assets', 'icon.ico'),
    backgroundColor: themeBgColor(),
    autoHideMenuBar: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      devTools: !app.isPackaged,
    },
  });
  mainWindow = win;
  transitioningWindow = false;
  win.setMenuBarVisibility(true);

  win.webContents.setWindowOpenHandler(({ url }) => {
    if (isAppUrl(url)) {
      win.loadURL(url).catch(err => loadConnectionError(win, err.message));
    } else if (externalUrl(url)) {
      openExternalSafe(url);
    }
    return { action: 'deny' };
  });
  win.webContents.on('will-navigate', (event, url) => {
    if (isAppUrl(url) || isConnectionPage(url) || isLoadingPage(url)) return;
    event.preventDefault();
    if (externalUrl(url)) openExternalSafe(url);
  });
  win.webContents.on('will-redirect', (event, url) => {
    if (isAppUrl(url) || isConnectionPage(url) || isLoadingPage(url)) return;
    event.preventDefault();
    writeLog(`blocked redirect outside app origin: ${url}`);
    if (externalUrl(url)) openExternalSafe(url);
  });
  win.webContents.on('did-fail-load', (event, errorCode, errorDescription,
    validatedURL, isMainFrame) => {
    if (!isMainFrame || errorCode === -3 || !/^https?:\/\//i.test(validatedURL)) return;
    if (settings?.saved?.connectionMode === 'remote') {
      loadConnectionError(win, `${errorDescription} (${errorCode})`);
    }
  });
  win.webContents.on('did-finish-load', () => {
    if (settings?.saved?.connectionMode === 'remote' && isAppUrl(win.webContents.getURL())) {
      win.setTitle(`${APP_NAME} · 中央服务器已连接`);
    } else if (settings?.saved?.connectionMode === 'remote'
        && isConnectionPage(win.webContents.getURL())) {
      win.setTitle(`${APP_NAME} · 服务器未连接`);
    } else {
      win.setTitle(APP_NAME);
    }
  });

  win.once('ready-to-show', () => win.show());
  win.on('close', () => {
    if (mainWindow) saveWindowBounds(mainWindow);
  });
  win.on('closed', () => { mainWindow = null; });
  return win;
}

function navigateMain(pathname) {
  if (!mainWindow || mainWindow.isDestroyed() || !baseUrl) return;
  mainWindow.loadURL(baseUrl + pathname).catch(err => loadConnectionError(mainWindow, err.message));
}

function installMenu() {
  const template = [
    {
      label: '文件',
      submenu: [
        {
          label: '前台报价',
          accelerator: 'CmdOrCtrl+1',
          click: () => navigateMain('/'),
        },
        {
          label: '管理工作台',
          accelerator: 'CmdOrCtrl+2',
          click: () => navigateMain('/admin/overview'),
        },
        { type: 'separator' },
        {
          label: '打开日志目录',
          click: () => { shell.openPath(logDir()).catch(err => writeLog(`openPath failed: ${err.message}`)); },
        },
        {
          label: '服务器设置…',
          click: () => { changeConnection().catch(err => writeLog(`changeConnection failed: ${err.message}`)); },
        },
        { type: 'separator' },
        { label: '退出', role: 'quit' },
      ],
    },
    {
      label: '视图',
      submenu: [
        { label: '刷新', role: 'reload' },
        { label: '实际大小', role: 'resetZoom' },
        { label: '放大', role: 'zoomIn' },
        { label: '缩小', role: 'zoomOut' },
        ...(app.isPackaged ? [] : [{ label: '开发者工具', role: 'toggleDevTools' }]),
      ],
    },
    {
      label: '帮助',
      submenu: [
        {
          label: '关于',
          click: () => showMessageBox({
            type: 'info',
            title: `关于${APP_NAME}`,
            message: APP_NAME,
            detail: `版本 ${app.getVersion()}\n服务器: ${settings?.saved?.serverUrl || '未设置'}`,
          }).catch(() => {}),
        },
        {
          label: '检查更新…',
          click: () => { checkForUpdates({ manual: true }); },
        },
      ],
    },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

async function bootstrap() {
  session.defaultSession.setPermissionRequestHandler((_webContents, _permission, callback) => {
    callback(false);
  });
  settings = loadSettings();
  initLogging();
  installMenu();
  const connection = await ensureCentralConnection();
  if (!connection) return;
  baseUrl = connection.serverUrl;
  const win = createWindow();
  // 先渲染轻量连接态，避免首次校验等待期间黑屏/白屏无反馈
  if (!connection.verified) {
    win.loadFile(path.join(__dirname, 'loading.html'), {
      query: { server: baseUrl },
    }).catch(() => {});
  }
  const revealTimer = setTimeout(() => {
    if (!win.isDestroyed() && !win.isVisible()) win.show();
  }, 600);
  try {
    if (!connection.verified) {
      await verifyRemoteServer(baseUrl);
    }
    await win.loadURL(baseUrl + '/');
  } catch (e) {
    await loadConnectionError(win, e.message);
  } finally {
    clearTimeout(revealTimer);
  }
  scheduleUpdateCheck();
}

if (gotLock) {
  app.whenReady().then(bootstrap).catch(async error => {
    transitioningWindow = false;
    writeLog(error.stack || error.message);
    dialog.showErrorBox(APP_NAME, `${error.message}\n\n日志: ${path.join(logDir(), 'client.log')}`);
    app.quit();
  });

  app.on('second-instance', () => {
    const target = (mainWindow && !mainWindow.isDestroyed())
      ? mainWindow
      : ((setupWindow && !setupWindow.isDestroyed()) ? setupWindow : null);
    if (!target) return;
    if (target.isMinimized()) target.restore();
    if (!target.isVisible()) target.show();
    target.focus();
  });

  app.on('will-quit', () => {
    if (logStream) {
      logStream.end();
      logStream = null;
    }
  });

  app.on('window-all-closed', () => {
    if (transitioningWindow) return;
    app.quit();
  });
}
