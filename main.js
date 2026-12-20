// شغاال (Shaghaal) desktop shell
// - Main window: the full app.
// - Overlay: a transparent, always-on-top, click-through layer over the screen's work area:
//   the team's characters walk along the bottom, messages pop up, and the logo is a "chat head"
//   you can drag anywhere.
// - Memory: once the main window has been in the background for a minute it is closed for real
//   (it's the heavy one) and reopened from the tray on demand; only the light overlay keeps running.
// - Tray icon: open the app, show/hide the characters, start with the computer, quit.
const { app, BrowserWindow, Tray, Menu, Notification, ipcMain, screen, shell, nativeImage, net, globalShortcut } = require('electron');
const { startFullscreenWatch } = require('./fullscreen');
const path = require('path');
const fs = require('fs');

const config = JSON.parse(fs.readFileSync(path.join(__dirname, 'config.json'), 'utf8'));
const APP_URL = (process.env.MAJ_QUEST_URL || config.appUrl).replace(/\/$/, '');
const APP_ORIGIN = new URL(APP_URL).origin;
const FREE_AFTER_MS = 60 * 1000; // main window hidden this long → release its memory

let mainWin = null;
let overlay = null;
let fullscreenNow = false;   // a full-screen app (video, slides, game) is in front → the characters step aside
let tray = null;
let overlayEnabled = true;
let quitting = false;
let updateReady = false;
let freeTimer = null;
const HIDE_KEY = 'CommandOrControl+Alt+H'; // hide / show the characters instantly (presentations, screen share)

if (!app.requestSingleInstanceLock()) app.quit();
app.setAppUserModelId('com.maj.shaghaal'); // Windows: notifications show as شغاال
const isMac = process.platform === 'darwin';
app.on('second-instance', () => showMain());

const isLogin = (url) => { try { return url.startsWith(APP_ORIGIN) && /\/login(\b|\/|\?|$)/.test(new URL(url).pathname); } catch { return false; } };
const isApp = (url) => url.startsWith(APP_ORIGIN);

function webPrefs() {
  return {
    preload: path.join(__dirname, 'preload.js'), contextIsolation: true, nodeIntegration: false, sandbox: true,
    spellcheck: false,                              // no dictionaries in memory
    backgroundThrottling: false,                     // keep live updates flowing while minimized / in the tray
    autoplayPolicy: 'no-user-gesture-required',     // party music can start from the background layer
  };
}

// Links to other sites (Drive, Instagram, Figma…) open in the normal browser.
function guardNavigation(win) {
  rightClickMenu(win);
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith(APP_ORIGIN)) { showMain(new URL(url).pathname); return { action: 'deny' }; }
    shell.openExternal(url);
    return { action: 'deny' };
  });
  win.webContents.on('will-navigate', (e, url) => {
    if (!url.startsWith(APP_ORIGIN) && !url.startsWith('file:')) { e.preventDefault(); shell.openExternal(url); }
  });
}

// Copy · cut · paste like any app: an Edit menu for the keyboard shortcuts (the window hides its menu bar, the
// overlay has none) and a right-click menu — Electron has no right-click menu of its own.
function editMenu() {
  Menu.setApplicationMenu(Menu.buildFromTemplate([
    { label: 'Edit', submenu: [
      { role: 'undo' }, { role: 'redo' }, { type: 'separator' },
      { role: 'cut' }, { role: 'copy' }, { role: 'paste' }, { role: 'pasteAndMatchStyle' }, { role: 'selectAll' },
    ] },
    { label: 'View', submenu: [{ role: 'reload' }, { role: 'forceReload' }, { role: 'toggleDevTools' }, { type: 'separator' },
      { role: 'resetZoom' }, { role: 'zoomIn' }, { role: 'zoomOut' }] },
  ]));
}
function rightClickMenu(win) {
  const wc = win.webContents;
  wc.on('context-menu', (_e, p) => {
    const items = [];
    if (p.linkURL) {
      items.push({ label: 'افتح اللينك', click: () => (p.linkURL.startsWith(APP_ORIGIN) ? showMain(new URL(p.linkURL).pathname) : shell.openExternal(p.linkURL)) });
      items.push({ label: 'انسخ اللينك', click: () => require('electron').clipboard.writeText(p.linkURL) });
      items.push({ type: 'separator' });
    }
    if (p.isEditable) {
      items.push({ label: 'قص', role: 'cut', enabled: p.editFlags.canCut });
      items.push({ label: 'انسخ', role: 'copy', enabled: p.editFlags.canCopy });
      items.push({ label: 'الصق', role: 'paste', enabled: p.editFlags.canPaste });
      items.push({ type: 'separator' });
      items.push({ label: 'اختار الكل', role: 'selectAll' });
    } else if (p.selectionText && p.selectionText.trim()) {
      items.push({ label: 'انسخ', role: 'copy' });
    }
    if (items.length) Menu.buildFromTemplate(items).popup({ window: win });
  });
  // the shortcuts work even where no menu is attached (the borderless overlay)
  wc.on('before-input-event', (e, input) => {
    if (input.type !== 'keyDown' || !(input.control || input.meta) || input.alt) return;
    const k = (input.key || '').toLowerCase();
    const act = { c: 'copy', x: 'cut', v: 'paste', a: 'selectAll', z: input.shift ? 'redo' : 'undo', y: 'redo' }[k];
    if (act && win !== mainWin) { e.preventDefault(); wc[act](); }
  });
}

// Keep the app small on disk: the web cache is capped (Chromium lets it grow to hundreds of MB), and it is emptied
// once after every update so old versions of the site don't pile up.
app.commandLine.appendSwitch('disk-cache-size', String(60 * 1024 * 1024));
function trimCacheAfterUpdate() {
  try {
    const flag = path.join(app.getPath('userData'), 'cache-version');
    const was = fs.existsSync(flag) ? fs.readFileSync(flag, 'utf8') : '';
    if (was === app.getVersion()) return;
    const { session } = require('electron');
    session.defaultSession.clearCache().catch(() => {});
    session.defaultSession.clearCodeCaches?.({}).catch?.(() => {});
    fs.writeFileSync(flag, app.getVersion());
  } catch { /* ignore */ }
}

// Started by the computer at login → stay in the background (tray + your character only).
const startedHidden = process.argv.includes('--hidden') || app.getLoginItemSettings().wasOpenedAtLogin;

// First run: start with the computer by default (can be turned off from the tray).
function firstRunAutostart() {
  const flag = path.join(app.getPath('userData'), 'autostart-set');
  if (fs.existsSync(flag)) return;
  app.setLoginItemSettings({ openAtLogin: true, openAsHidden: true, args: ['--hidden'] });
  try { fs.writeFileSync(flag, '1'); } catch { /* ignore */ }
}

// ── No internet yet (e.g. the laptop just woke up): show a friendly page and retry until it's back ──
const OFFLINE = path.join(__dirname, 'offline.html');
function keepTrying(win, url, { hideWhileOffline = false } = {}) {
  let timer = null;
  const retry = () => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      if (win.isDestroyed()) return;
      if (net.isOnline()) win.loadURL(url()); else retry();
    }, 4000);
  };
  win.webContents.on('did-fail-load', (_e, code, _desc, _u, isMainFrame) => {
    if (!isMainFrame || code === -3) return;            // -3 = aborted by a redirect, not a failure
    if (hideWhileOffline) win.hide(); else win.loadFile(OFFLINE);
    retry();
  });
  win.webContents.on('render-process-gone', () => { if (!win.isDestroyed()) { win.loadURL(url()); } });
}

function createMain({ show = true, path: p = '/' } = {}) {
  mainWin = new BrowserWindow({
    width: 1200, height: 820, minWidth: 420, minHeight: 600,
    backgroundColor: '#0b0d1a', title: 'شغاال', icon: path.join(__dirname, 'build/icon.png'),
    autoHideMenuBar: true, show: false, webPreferences: webPrefs(),
  });
  mainWin.loadURL(APP_URL + (p.startsWith('/') ? p : '/' + p));
  mainWin.once('ready-to-show', () => { if (show) { mainWin.show(); mainWin.focus(); } });
  guardNavigation(mainWin);
  keepTrying(mainWin, () => APP_URL + '/');

  // Once the user is signed in, (re)start the overlay.
  const onNav = (_e, url) => { if (!isLogin(url)) ensureOverlay(); };
  mainWin.webContents.on('did-navigate', onNav);
  mainWin.webContents.on('did-navigate-in-page', onNav);

  // Minimize or close → the window goes away but شغاال keeps running next to the clock (tray / menu bar).
  mainWin.on('close', (e) => { if (!quitting) { e.preventDefault(); toBackground(); } });
  mainWin.on('minimize', (e) => { e.preventDefault(); toBackground(); });
  mainWin.on('show', () => { clearTimeout(freeTimer); if (isMac) app.dock?.show(); });
  mainWin.on('closed', () => { mainWin = null; });
}

// The main window is the heavy page (whole app). In the background nobody looks at it, so after a
// minute it is destroyed; messages, characters and party music keep living in the overlay.
function freeMainSoon() {
  clearTimeout(freeTimer);
  freeTimer = setTimeout(() => {
    if (mainWin && !mainWin.isVisible()) mainWin.destroy();
  }, FREE_AFTER_MS);
}

function toBackground() {
  if (!mainWin) return;
  mainWin.hide();
  freeMainSoon();
  if (isMac) app.dock?.hide();
  // First time only: tell them where it went.
  const flag = path.join(app.getPath('userData'), 'tray-hint-shown');
  if (fs.existsSync(flag)) return;
  try { fs.writeFileSync(flag, '1'); } catch { /* ignore */ }
  const msg = { title: 'شغاال لسه شغّال 👋', content: isMac ? 'هتلاقيه فوق جنب الساعة. شخصيتك فاضلة على الشاشة.' : 'هتلاقيه تحت جنب الساعة. شخصيتك فاضلة على الشاشة.' };
  if (tray && process.platform === 'win32') tray.displayBalloon({ iconType: 'none', icon: trayIcon(), ...msg });
  else new Notification({ title: msg.title, body: msg.content }).show();
}

function trayIcon() {
  // Mac menu bar wants a monochrome "template" image; Windows/Linux get the colour ش.
  const img = nativeImage.createFromPath(path.join(__dirname, 'build', isMac ? 'trayTemplate.png' : 'tray.png'));
  if (isMac) img.setTemplateImage(true);
  return img;
}

function toggleMain() {
  if (mainWin && mainWin.isVisible() && !mainWin.isMinimized()) toBackground();
  else showMain();
}

function overlayBounds() {
  const { workArea } = screen.getPrimaryDisplay();
  return { x: workArea.x, y: workArea.y, width: workArea.width, height: workArea.height };
}

function createOverlay() {
  overlay = new BrowserWindow({
    ...overlayBounds(),
    transparent: true, frame: false, resizable: false, movable: false, hasShadow: false,
    skipTaskbar: true, alwaysOnTop: true, show: false, focusable: true, backgroundColor: '#00000000',
    webPreferences: webPrefs(),
  });
  // above normal windows, but NOT over full-screen apps (presentations, videos, games)
  overlay.setAlwaysOnTop(true, 'floating');
  overlay.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: false });
  overlay.setIgnoreMouseEvents(true, { forward: true });
  // the characters don't need 60 fps: capping the transparent full-screen layer at 24 fps cuts its GPU use by more than half
  overlay.webContents.setFrameRate(24);
  overlay.loadURL(APP_URL + '/overlay');
  guardNavigation(overlay);
  keepTrying(overlay, () => APP_URL + '/overlay', { hideWhileOffline: true });

  overlay.webContents.on('did-finish-load', () => {
    overlay.webContents.setFrameRate(24);
    const url = overlay.webContents.getURL();
    if (isLogin(url) || !isApp(url)) overlay.hide(); // not signed in yet / offline
    else if (overlayEnabled && !fullscreenNow) overlay.showInactive(); // never steal focus
  });
  overlay.on('closed', () => { overlay = null; });
}

function ensureOverlay() {
  if (!overlayEnabled) return;
  if (!overlay) return createOverlay();
  const u = overlay.webContents.getURL();
  if (isLogin(u) || !isApp(u)) overlay.loadURL(APP_URL + '/overlay');
}

function setOverlay(on) {
  overlayEnabled = on;
  if (on) { ensureOverlay(); if (!fullscreenNow) overlay?.showInactive(); } else overlay?.hide();
  buildTray();
}

function showMain(p) {
  clearTimeout(freeTimer);
  if (!mainWin) { createMain({ show: true, path: p || '/' }); if (isMac) app.dock?.show(); return; }
  if (p) {
    const target = APP_URL + (p.startsWith('/') ? p : '/' + p);
    if (mainWin.webContents.getURL() !== target) mainWin.loadURL(target);
  }
  if (isMac) app.dock?.show();
  if (mainWin.isMinimized()) mainWin.restore();
  mainWin.show();
  mainWin.focus();
}

function buildTray() {
  if (!tray) {
    tray = new Tray(trayIcon());
    tray.setToolTip('شغاال — شغّال في الخلفية');
    tray.on('click', () => toggleMain());
    tray.on('double-click', () => showMain());
  }
  const login = app.getLoginItemSettings().openAtLogin;
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: 'افتح شغاال', click: () => showMain('/') },
    { label: 'صغّره (يفضل شغّال)', click: () => toBackground() },
    { label: 'تاسكاتي', click: () => showMain('/tasks') },
    { label: 'الرسايل', click: () => showMain('/inbox') },
    { type: 'separator' },
    { label: 'شخصيتي على الشاشة', type: 'checkbox', checked: overlayEnabled, accelerator: HIDE_KEY, click: (i) => setOverlay(i.checked) },
    { label: 'يشتغل مع فتح الجهاز', type: 'checkbox', checked: login, click: (i) => { app.setLoginItemSettings({ openAtLogin: i.checked, openAsHidden: true, args: ['--hidden'] }); buildTray(); } },
    { type: 'separator' },
    ...(updateReady ? [{ label: '⬆️ ركّب التحديث الجديد دلوقتي', click: () => installUpdate() }] : []),
    { label: `خروج (نسخة ${app.getVersion()})`, click: () => { quitting = true; app.quit(); } },
  ]));
}

// ── Updates ──
// Windows: download in the background and install on the next quit (or now, from the tray).
// Mac: Apple only allows self-updating for signed apps, so we just tell them a new version is out.
function notify(title, body, onClick) {
  const n = new Notification({ title, body });
  if (onClick) n.on('click', onClick);
  n.show();
}
function installUpdate() {
  quitting = true;
  require('electron-updater').autoUpdater.quitAndInstall(true, true);
}
function setupUpdates() {
  if (!app.isPackaged) return;
  if (process.platform === 'win32') {
    const { autoUpdater } = require('electron-updater');
    autoUpdater.autoDownload = true;
    autoUpdater.autoInstallOnAppQuit = true;
    autoUpdater.on('update-downloaded', (info) => {
      updateReady = true; buildTray();
      notify('تحديث جديد لشغاال ⬆️', `نسخة ${info.version} جاهزة — هتتركّب أول ما تقفل البرنامج، أو من الأيقونة جنب الساعة.`);
    });
    autoUpdater.on('error', () => { /* offline or GitHub hiccup: try again next round */ });
    const check = () => autoUpdater.checkForUpdates().catch(() => {});
    setTimeout(check, 15000);
    setInterval(check, 4 * 60 * 60 * 1000);
  } else if (isMac) {
    const check = async () => {
      try {
        const r = await net.fetch('https://api.github.com/repos/3alolow/shoghaal-desktop/releases/latest');
        if (!r.ok) return;
        const latest = String((await r.json()).tag_name || '').replace(/^v/, '');
        const newer = (a, b) => { const x = a.split('.').map(Number), y = b.split('.').map(Number);
          for (let i = 0; i < 3; i++) { if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) > (y[i] || 0); } return false; };
        if (latest && newer(latest, app.getVersion())) {
          notify('نسخة جديدة من شغاال ⬆️', `نسخة ${latest} نزلت — دوس هنا عشان تنزّلها.`, () => shell.openExternal(APP_URL + '/download'));
        }
      } catch { /* offline */ }
    };
    setTimeout(check, 15000);
    setInterval(check, 12 * 60 * 60 * 1000);
  }
}

ipcMain.on('overlay:interactive', (e, on) => {
  const win = BrowserWindow.fromWebContents(e.sender);
  if (win && win === overlay) win.setIgnoreMouseEvents(!on, { forward: true });
});
ipcMain.on('app:open', (_e, p) => showMain(p));

// Office or home (SPEC §4.6.1): the office's public IP keeps changing and the app can't read a location, but the office
// router doesn't change. Read the hardware address of the default gateway and hand back only a one-way hash of it.
const { execFile } = require('child_process');
const crypto = require('crypto');
const run = (cmd, args) => new Promise((res) => execFile(cmd, args, { windowsHide: true, timeout: 8000 }, (err, out) => res(err ? '' : String(out))));
const normMac = (m) => {
  const parts = String(m || '').trim().toLowerCase().split(/[:-]/);
  if (parts.length !== 6 || parts.some((p) => !/^[0-9a-f]{1,2}$/.test(p))) return null;
  const mac = parts.map((p) => p.padStart(2, '0')).join(':');
  return /^(00:){5}00$|^(ff:){5}ff$/.test(mac) ? null : mac;
};
async function gatewayMac() {
  if (process.platform === 'win32') {
    const ps = "$r = Get-NetRoute -DestinationPrefix '0.0.0.0/0' -ErrorAction SilentlyContinue | Sort-Object RouteMetric, InterfaceMetric | Select-Object -First 1; if ($r) { (Get-NetNeighbor -IPAddress $r.NextHop -ErrorAction SilentlyContinue | Select-Object -First 1).LinkLayerAddress }";
    return normMac(await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps]));
  }
  if (process.platform === 'darwin') {
    const gw = ((await run('/sbin/route', ['-n', 'get', 'default'])).match(/gateway:\s*([0-9.]+)/) || [])[1];
    if (!gw) return null;
    return normMac(((await run('/usr/sbin/arp', ['-n', gw])).match(/ at ([0-9a-f:]+)/i) || [])[1]);
  }
  return null;
}
let netCache = { at: 0, id: null };
ipcMain.handle('net:id', async () => {
  if (Date.now() - netCache.at < 2 * 60 * 1000) return netCache.id;
  const mac = await gatewayMac().catch(() => null);
  const id = mac ? crypto.createHash('sha256').update('shaghaal-office:' + mac).digest('hex').slice(0, 32) : null;
  netCache = { at: Date.now(), id };
  return id;
});

app.whenReady().then(() => {
  editMenu();
  trimCacheAfterUpdate();
  firstRunAutostart();
  // started with the computer → only the light overlay; the main window opens when asked for
  if (!startedHidden) createMain();
  createOverlay();
  buildTray();
  // hide / show the characters instantly — for presentations and screen sharing
  globalShortcut.register(HIDE_KEY, () => setOverlay(!overlayEnabled));
  setupUpdates();
  // a video / presentation / game in full screen → hide the characters and stay silent; back when it ends
  startFullscreenWatch({
    getOverlay: () => overlay, getMain: () => mainWin,
    onChange: (on) => {
      fullscreenNow = on;
      if (!overlay) return;
      overlay.webContents.setAudioMuted(on);
      if (on) overlay.hide();
      else if (overlayEnabled && isApp(overlay.webContents.getURL()) && !isLogin(overlay.webContents.getURL())) overlay.showInactive();
    },
  });
  const reposition = () => overlay?.setBounds(overlayBounds());
  screen.on('display-metrics-changed', reposition);
  screen.on('display-added', reposition);
  screen.on('display-removed', reposition);
});

app.on('before-quit', () => { quitting = true; });
app.on('will-quit', () => globalShortcut.unregisterAll());
app.on('window-all-closed', (e) => e.preventDefault()); // stay in the tray
app.on('activate', () => showMain());
