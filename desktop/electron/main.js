const { app, BrowserWindow, shell, ipcMain, utilityProcess, Notification, Tray, Menu, nativeImage, nativeTheme, safeStorage } = require('electron');
const path = require('path');
const fs   = require('fs');
const http = require('http');
const crypto = require('crypto');

let mainWindow;
let backendProcess;
let tray;
let quitting = false;
let backendRestarts = 0;
let unreadTotal = 0;
const BACKEND_PORT = 3001;

// Resolve icon path (works both in dev and after packaging)
function getIconPath() {
  const candidates = [
    path.join(__dirname, '../build/icons/icon.ico'),
    path.join(process.resourcesPath || '', 'build/icons/icon.ico'),
  ];
  return candidates.find(p => fs.existsSync(p));
}

function getTrayIconPath() {
  const candidates = [
    path.join(__dirname, '../build/icons/256x256.png'),
    path.join(process.resourcesPath || '', 'build/icons/256x256.png'),
    getIconPath(),
  ].filter(Boolean);
  return candidates.find(p => p && fs.existsSync(p));
}

// ─── Credential key ─────────────────────────────────────────────────────────
// The backend runs in a utilityProcess, which has no safeStorage. So the main
// process owns the master key: it is generated once, sealed with the OS
// keychain (DPAPI / Keychain / libsecret), and handed to the backend in memory
// at spawn. The key never touches disk unencrypted.

// The file records how the key was stored, so a launch where the keychain is
// temporarily unavailable can tell "sealed key I cannot open" apart from
// "plaintext key" instead of treating ciphertext as the key.
const KEY_PLAIN_PREFIX = 'plain:';

class MasterKeyError extends Error {}

function loadOrCreateMasterKey() {
  const keyFile = path.join(app.getPath('userData'), 'master.key');

  if (fs.existsSync(keyFile)) {
    const stored = fs.readFileSync(keyFile);
    const asText = stored.toString('utf8');
    if (asText.startsWith(KEY_PLAIN_PREFIX)) return asText.slice(KEY_PLAIN_PREFIX.length).trim();
    // A key written by an older build without a keychain: 64 hex characters.
    if (/^[0-9a-f]{64}$/i.test(asText.trim())) return asText.trim();

    // Otherwise it is sealed with the OS keychain. If that fails, STOP. This
    // used to generate a fresh key and write it over the file, which made every
    // stored password and OAuth token permanently unrecoverable — on Linux a
    // keyring that simply had not unlocked yet was enough to trigger it.
    if (!safeStorage.isEncryptionAvailable()) {
      throw new MasterKeyError('The OS keychain is unavailable, so the stored credential key cannot be unlocked.');
    }
    try {
      return safeStorage.decryptString(stored);
    } catch (err) {
      // Keep a copy aside in case the user wants to restore it later, but never
      // overwrite it.
      try { fs.copyFileSync(keyFile, `${keyFile}.backup-${Date.now()}`); } catch { /* best effort */ }
      throw new MasterKeyError(`The stored credential key could not be decrypted (${err.message}).`);
    }
  }

  const key = crypto.randomBytes(32).toString('hex');
  const payload = safeStorage.isEncryptionAvailable()
    ? safeStorage.encryptString(key)
    // No keychain on this system — the file holds the key in the clear and
    // is the best we can do. Still better than credentials in accounts.json.
    : Buffer.from(KEY_PLAIN_PREFIX + key, 'utf8');
  // 'wx' refuses to replace a file that appeared since the check above.
  fs.writeFileSync(keyFile, payload, { mode: 0o600, flag: 'wx' });
  return key;
}

// Identifies the backend this process started. Without it, anything already
// listening on port 3001 — a dev backend, another program — answered the
// health check, and the window loaded a server this app did not start.
const INSTANCE_ID = crypto.randomBytes(16).toString('hex');

// Wait for the backend Express server to be ready
function waitForBackend(maxRetries = 60) {
  return new Promise((resolve, reject) => {
    let attempts = 0;
    let foreign = false;
    const check = () => {
      http.get(`http://127.0.0.1:${BACKEND_PORT}/api/health`, (res) => {
        let body = '';
        res.on('data', chunk => { body += chunk; });
        res.on('end', () => {
          let instance = null;
          try { instance = JSON.parse(body).instance; } catch { /* not ours */ }
          if (res.statusCode === 200 && instance === INSTANCE_ID) return resolve();
          if (res.statusCode === 200) foreign = true;
          retry();
        });
      }).on('error', retry);
    };
    const retry = () => {
      attempts++;
      if (attempts >= maxRetries) {
        reject(new Error(foreign
          ? `Port ${BACKEND_PORT} is already in use by another program. Close it and start Hermes again.`
          : 'Backend did not start in time'));
      } else setTimeout(check, 500);
    };
    check();
  });
}

// ─── Links ──────────────────────────────────────────────────────────────────
// Links in mail are the sender's choice. shell.openExternal hands a URL to the
// OS, which will launch whatever handles its scheme — file:, ms-msdt:, and
// custom protocol handlers have all been routes to code execution. Only the
// schemes a mail link legitimately needs go through.
const EXTERNAL_SCHEMES = new Set(['http:', 'https:', 'mailto:']);

function isAppUrl(url) {
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'http:'
      && (parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost')
      && Number(parsed.port) === BACKEND_PORT;
  } catch {
    return false;
  }
}

function openExternalSafely(url) {
  let parsed;
  try { parsed = new URL(url); } catch { return; }
  if (!EXTERNAL_SCHEMES.has(parsed.protocol)) {
    console.warn(`Blocked opening a ${parsed.protocol} link`);
    return;
  }
  shell.openExternal(parsed.toString()).catch(() => {});
}

// ─── Updates ────────────────────────────────────────────────────────────────
// A mail client renders untrusted HTML all day; running a months-old Chromium
// is the risk. Updates are checked for in packaged builds that know where to
// look: a `publish` block in the build config, or HERMES_UPDATE_URL pointing
// at a generic update server (the folder electron-builder's output is copied
// to).
function startAutoUpdates() {
  if (!app.isPackaged) return;
  let autoUpdater;
  try {
    ({ autoUpdater } = require('electron-updater'));
  } catch {
    return; // not bundled in this build
  }
  const feedUrl = process.env.HERMES_UPDATE_URL;
  const hasBuiltInFeed = fs.existsSync(path.join(process.resourcesPath || '', 'app-update.yml'));
  if (!feedUrl && !hasBuiltInFeed) return;
  if (feedUrl) autoUpdater.setFeedURL({ provider: 'generic', url: feedUrl });

  autoUpdater.autoDownload = true;
  autoUpdater.autoInstallOnAppQuit = true;
  autoUpdater.on('error', err => console.warn('[update]', err?.message || err));
  autoUpdater.on('update-downloaded', (info) => {
    if (!Notification.isSupported()) return;
    const note = new Notification({
      title: 'Hermes update ready',
      body: `Version ${info?.version || ''} will be installed when Hermes restarts. Click to restart now.`,
      icon: getTrayIconPath(),
    });
    note.on('click', () => { quitting = true; autoUpdater.quitAndInstall(); });
    note.show();
  });

  const check = () => autoUpdater.checkForUpdates().catch(err => console.warn('[update]', err?.message || err));
  check();
  setInterval(check, 6 * 60 * 60 * 1000).unref?.();
}

// ─── Backend process ────────────────────────────────────────────────────────
// Running the backend in its own process means a crash, an unhandled rejection,
// or a slow MIME parse can't take down or freeze the window.

// Loopback is not an authorisation boundary. Every other process on this
// machine can reach 127.0.0.1:3001, and so can any web page the user visits:
// CORS stops a page reading the *response*, but a simple no-preflight POST
// still executes, which is enough to delete mail or report a sender as spam.
// Without API_TOKEN, apiAuth waves all of it through.
//
// So the desktop gets a token too. It is generated fresh on every launch,
// never touches disk, and reaches the renderer through the bootstrap in
// server.js — which hands it out only to a caller on this machine.
const SESSION_API_TOKEN = crypto.randomBytes(32).toString('hex');

function startBackend(masterKey) {
  const backendEntry = path.join(__dirname, '../backend/server.js');

  backendProcess = utilityProcess.fork(backendEntry, [], {
    cwd: path.join(__dirname, '../backend'),
    stdio: 'inherit',
    env: {
      ...process.env,
      HERMES_DATA_DIR: app.getPath('userData'),
      HERMES_SECRET_KEY: masterKey,
      API_TOKEN: SESSION_API_TOKEN,
      BIND_HOST: '127.0.0.1',
      PORT: String(BACKEND_PORT),
      HERMES_INSTANCE_ID: INSTANCE_ID,
      // Only a backend started by this shell hands its window the token (see
      // backend/middleware/tokenBootstrap.js). A server never sets this.
      HERMES_DESKTOP_SHELL: '1',
    },
  });

  backendProcess.on('message', handleBackendMessage);

  // The restart budget is for a crash loop, not a lifetime: a backend that has
  // stayed up for a while earns its full budget back. Without this, five
  // unrelated crashes over a week-long session left no restarts at all.
  const healthyTimer = setTimeout(() => { backendRestarts = 0; }, 2 * 60 * 1000);
  healthyTimer.unref?.();

  backendProcess.on('exit', (code) => {
    clearTimeout(healthyTimer);
    if (quitting) return;
    console.error(`Backend exited with code ${code}`);
    // Restart, but give up rather than spinning if it dies immediately.
    if (backendRestarts++ < 5) {
      setTimeout(() => startBackend(masterKey), 1000 * backendRestarts);
    } else if (mainWindow) {
      mainWindow.webContents.send('hermes:backend-down');
    }
  });

  return backendProcess;
}

// ─── Notifications & tray ───────────────────────────────────────────────────

function focusWindow() {
  if (!mainWindow) return createWindow();
  if (mainWindow.isMinimized()) mainWindow.restore();
  if (!mainWindow.isVisible()) mainWindow.show();
  mainWindow.focus();
}

function handleBackendMessage(message) {
  if (!message || typeof message !== 'object') return;

  if (message.type === 'notify') {
    if (!Notification.isSupported()) return;
    const notification = new Notification({
      title: String(message.title || 'Hermes').slice(0, 120),
      body: String(message.body || '').slice(0, 300),
      subtitle: message.subtitle ? String(message.subtitle).slice(0, 120) : undefined,
      silent: false,
      icon: getTrayIconPath(),
    });
    notification.on('click', () => {
      focusWindow();
      // Let the renderer open the exact message the toast referred to.
      mainWindow?.webContents.send('hermes:open', message.payload || {});
    });
    notification.show();
    return;
  }

  if (message.type === 'badge') {
    const count = Number(message.count) || 0;
    unreadTotal = count;
    updateTray(count);
    if (process.platform === 'darwin') {
      app.dock?.setBadge(count > 0 ? String(count) : '');
    } else if (process.platform === 'linux') {
      app.setBadgeCount?.(count);
    } else {
      // Windows draws a small image over the taskbar button. There is nothing
      // in the main process that can rasterise "12" into a bitmap, so the
      // renderer — which has a canvas — draws it and hands the PNG back
      // through the bridge below. Passing null here, as this once did, simply
      // cleared the overlay and the count was never visible anywhere but the
      // tray tooltip.
      if (count > 0) mainWindow?.webContents.send('hermes:badge', { count });
      else mainWindow?.setOverlayIcon?.(null, '');
    }
  }
}

function updateTray(unread = 0) {
  if (!tray) return;
  tray.setToolTip(unread > 0 ? `Hermes — ${unread} unread` : 'Hermes');
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: unread > 0 ? `${unread} unread` : 'No unread mail', enabled: false },
    { type: 'separator' },
    { label: 'Open Hermes', click: focusWindow },
    {
      label: 'Compose',
      click: () => { focusWindow(); mainWindow?.webContents.send('hermes:compose'); },
    },
    { type: 'separator' },
    { label: 'Quit', click: () => { quitting = true; app.quit(); } },
  ]));
}

function createTray() {
  const iconPath = getTrayIconPath();
  if (!iconPath) return;
  const icon = nativeImage.createFromPath(iconPath).resize({ width: 16, height: 16 });
  tray = new Tray(icon);
  tray.on('click', focusWindow);
  updateTray(0);
}

// --- Window state -----------------------------------------------------------
// Size, position, maximised-ness, and the last theme the renderer was showing.
// The theme is here so the very first paint can use the right background: the
// renderer's choice lives in localStorage, which the main process cannot read,
// and a fixed dark colour flashed black for every light-mode user.

function windowStateFile() {
  return path.join(app.getPath('userData'), 'window-state.json');
}

function readWindowState() {
  try {
    const raw = JSON.parse(fs.readFileSync(windowStateFile(), 'utf8'));
    return {
      width: Number(raw.width) > 0 ? Math.round(raw.width) : 1400,
      height: Number(raw.height) > 0 ? Math.round(raw.height) : 900,
      x: Number.isFinite(raw.x) ? Math.round(raw.x) : undefined,
      y: Number.isFinite(raw.y) ? Math.round(raw.y) : undefined,
      maximized: raw.maximized === true,
      theme: raw.theme === 'light' || raw.theme === 'dark' ? raw.theme : null,
    };
  } catch {
    return { width: 1400, height: 900, maximized: false, theme: null };
  }
}

let savedTheme = null;

function writeWindowState() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  try {
    // getNormalBounds is the un-maximised geometry, which is what a restore
    // needs - getBounds while maximised records the whole screen.
    const bounds = mainWindow.getNormalBounds();
    fs.writeFileSync(windowStateFile(), JSON.stringify({
      ...bounds,
      maximized: mainWindow.isMaximized(),
      theme: savedTheme,
    }), { mode: 0o600 });
  } catch { /* losing the window position is not worth surfacing */ }
}

/** The ground colour to paint before the renderer's first frame. */
function launchBackground(theme) {
  const dark = theme ? theme === 'dark' : nativeTheme.shouldUseDarkColors;
  // --bg from frontend/src/index.css, in both themes.
  return dark ? '#060609' : '#e7e8ee';
}

function createWindow() {
  const state = readWindowState();
  savedTheme = state.theme;

  mainWindow = new BrowserWindow({
    width: state.width,
    height: state.height,
    x: state.x,
    y: state.y,
    minWidth: 900,
    minHeight: 600,
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true,
      preload: path.join(__dirname, 'preload.js'),
    },
    title: 'Hermes',
    icon: getIconPath(),
    show: false,
    backgroundColor: launchBackground(state.theme),
  });

  if (state.maximized) mainWindow.maximize();

  mainWindow.loadURL(`http://127.0.0.1:${BACKEND_PORT}`);

  // Only show once the page has loaded (prevents white flash)
  mainWindow.once('ready-to-show', () => {
    mainWindow.show();
    mainWindow.focus();  // ensure keyboard focus on Windows
  });

  // DevTools on Ctrl/Cmd+Shift+I. This used to be a globalShortcut, which
  // registers with the OS and takes the chord away from every other
  // application for as long as Hermes is running - including while it sits
  // minimised in the tray. A before-input-event handler is scoped to this
  // window, which is all that was ever wanted.
  mainWindow.webContents.on('before-input-event', (event, input) => {
    if (input.type !== 'keyDown') return;
    const modifier = process.platform === 'darwin' ? input.meta : input.control;
    if (modifier && input.shift && String(input.key).toLowerCase() === 'i') {
      event.preventDefault();
      mainWindow.webContents.toggleDevTools();
    }
  });

  // Open external links in the system browser, not inside Electron. A
  // prefix check ("starts with http://127.0.0.1") also matched
  // http://127.0.0.1.attacker.example, so the host is compared exactly. App
  // windows opened this way get no preload bridge.
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (isAppUrl(url)) {
      return {
        action: 'allow',
        overrideBrowserWindowOptions: {
          webPreferences: { nodeIntegration: false, contextIsolation: true, sandbox: true, preload: undefined },
        },
      };
    }
    openExternalSafely(url);
    return { action: 'deny' };
  });

  // The main window never navigates away from the app. A link without
  // target=_blank would otherwise load a stranger's page into the window that
  // holds the preload bridge.
  mainWindow.webContents.on('will-navigate', (event, url) => {
    if (isAppUrl(url)) return;
    event.preventDefault();
    openExternalSafely(url);
  });

  // Debounced so a drag-resize writes once, not once per frame.
  let persistTimer = null;
  const persistLater = () => {
    if (persistTimer) clearTimeout(persistTimer);
    persistTimer = setTimeout(writeWindowState, 400);
    persistTimer.unref?.();
  };
  mainWindow.on('resize', persistLater);
  mainWindow.on('move', persistLater);
  mainWindow.on('maximize', persistLater);
  mainWindow.on('unmaximize', persistLater);

  // Closing the window keeps Hermes running in the tray so mail keeps syncing
  // and notifications keep arriving.
  mainWindow.on('close', (event) => {
    writeWindowState();
    if (quitting || !tray) return;
    event.preventDefault();
    mainWindow.hide();
  });

  mainWindow.on('closed', () => {
    mainWindow = null;
  });
}

// --- Renderer to main bridge ------------------------------------------------
// Deliberately one channel with a fixed shape rather than a general IPC
// surface. The renderer can tell the shell two things: which theme it is
// showing (so the next launch paints the right background) and what the
// taskbar overlay should look like (because only the renderer can rasterise a
// number).

// Domain-separated key for renderer drafts. The master stays in the main process.
ipcMain.handle('hermes:private-key', event => {
  if (!mainWindow || event.sender !== mainWindow.webContents || event.senderFrame !== mainWindow.webContents.mainFrame) throw new Error('Untrusted caller');
  return crypto.createHmac('sha256', Buffer.from(loadOrCreateMasterKey(), 'hex')).update('hermes-renderer-private-v1').digest('hex');
});

ipcMain.on('hermes:chrome', (event, payload) => {
  // Only the app's own window may drive the shell.
  if (!mainWindow || event.sender !== mainWindow.webContents) return;
  if (!payload || typeof payload !== 'object') return;

  if (payload.theme === 'light' || payload.theme === 'dark') {
    if (payload.theme !== savedTheme) {
      savedTheme = payload.theme;
      writeWindowState();
    }
  }

  if (typeof payload.badgeDataUrl === 'string' && process.platform === 'win32') {
    // A PNG data URL and nothing else.
    if (!/^data:image\/png;base64,[A-Za-z0-9+/=]+$/.test(payload.badgeDataUrl)) return;
    if (payload.badgeDataUrl.length > 64 * 1024) return;
    try {
      const image = nativeImage.createFromDataURL(payload.badgeDataUrl);
      if (!image.isEmpty()) mainWindow.setOverlayIcon?.(image, `${unreadTotal} unread`);
    } catch { /* an overlay is decoration; never fail the app over it */ }
  }
});

// One instance only — a second launch focuses the running window.
if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', focusWindow);

  app.whenReady().then(async () => {
    if (process.platform !== 'darwin') {
      app.setAppUserModelId('com.hermes.app');
    }

    try {
      startBackend(loadOrCreateMasterKey());
      await waitForBackend();
      createTray();
      createWindow();
      startAutoUpdates();
    } catch (err) {
      console.error('Failed to start Hermes:', err.message);
      // Say why, rather than vanishing: both of these need the user to act.
      const { dialog } = require('electron');
      dialog.showErrorBox('Hermes could not start', err instanceof MasterKeyError
        ? `${err.message}\n\nYour saved accounts are untouched. Make sure your system keychain is unlocked and start Hermes again.`
        : err.message);
      quitting = true;
      app.quit();
    }
  });
}

app.on('before-quit', () => { quitting = true; });

app.on('window-all-closed', () => {
  // With a tray icon present, Hermes intentionally keeps running.
  if (process.platform !== 'darwin' && !tray) app.quit();
});

app.on('activate', () => {
  if (mainWindow === null) createWindow();
  else focusWindow();
});

app.on('quit', () => {
  try { backendProcess?.kill(); } catch { /* already gone */ }
});
