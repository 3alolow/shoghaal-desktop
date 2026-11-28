// شغاال (Shaghaal) desktop shell
// - Main window: the full app.
// - Overlay: a transparent, always-on-top, click-through layer across the bottom of the screen
//   where the team's characters walk around and messages pop up.
// - Tray icon: open the app, show/hide the characters, start with the computer, quit.
const { app, BrowserWindow, Tray, Menu, Notification, ipcMain, screen, shell, nativeImage } = require('electron');
const path = require('path');
const fs = require('fs');

const config = JSON.parse(fs.readFileSync(path.join(__dirname, 'config.json'), 'utf8'));
const APP_URL = (process.env.MAJ_QUEST_URL || config.appUrl).replace(/\/$/, '');
const APP_ORIGIN = new URL(APP_URL).origin;
const OVERLAY_HEIGHT = 340; // px strip at the bottom of the screen

let mainWin = null;
let overlay = null;
let tray = null;
let overlayEnabled = true;
let quitting = false;

if (!app.requestSingleInstanceLock()) app.quit();
app.setAppUserModelId('com.maj.shaghaal'); // Windows: notifications show as شغاال
const isMac = process.platform === 'darwin';
app.on('second-instance', () => showMain());

const isLogin = (url) => /\/login(\b|\/|\?|$)/.test(new URL(url).pathname);

function webPrefs() {
  return {
    preload: path.join(__dirname, 'preload.js'), contextIsolation: true, nodeIntegration: false, sandbox: true,
    backgroundThrottling: false,                     // keep live updates flowing while minimized / in the tray
    autoplayPolicy: 'no-user-gesture-required',     // party music can start from the background layer
  };
}

// Links to other sites (Drive, Instagram, Figma…) open in the normal browser.
function guardNavigation(win) {
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith(APP_ORIGIN)) { showMain(new URL(url).pathname); return { action: 'deny' }; }
    shell.openExternal(url);
    return { action: 'deny' };
  });
  win.webContents.on('will-navigate', (e, url) => {
    if (!url.startsWith(APP_ORIGIN)) { e.preventDefault(); shell.openExternal(url); }
  });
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

function createMain() {
  mainWin = new BrowserWindow({
    width: 1200, height: 820, minWidth: 420, minHeight: 600,
    backgroundColor: '#0b0d1a', title: 'شغاال', icon: path.join(__dirname, 'build/icon.png'),
    autoHideMenuBar: true, show: false, webPreferences: webPrefs(),
  });
  mainWin.loadURL(APP_URL + '/');
  mainWin.once('ready-to-show', () => { if (!startedHidden) mainWin.show(); });
  guardNavigation(mainWin);

  // Once the user is signed in, (re)start the overlay.
  const onNav = (_e, url) => { if (!isLogin(url)) ensureOverlay(); };
  mainWin.webContents.on('did-navigate', onNav);
  mainWin.webContents.on('did-navigate-in-page', onNav);

  // Minimize or close → the window goes away but شغاال keeps running next to the clock (tray / menu bar).
  mainWin.on('close', (e) => { if (!quitting) { e.preventDefault(); toBackground(); } });
  mainWin.on('minimize', (e) => { e.preventDefault(); toBackground(); });
  mainWin.on('show', () => { if (isMac) app.dock?.show(); });
}

function toBackground() {
  mainWin.hide();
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
  return { x: workArea.x, y: workArea.y + workArea.height - OVERLAY_HEIGHT, width: workArea.width, height: OVERLAY_HEIGHT };
}

function createOverlay() {
  overlay = new BrowserWindow({
    ...overlayBounds(),
    transparent: true, frame: false, resizable: false, movable: false, hasShadow: false,
    skipTaskbar: true, alwaysOnTop: true, show: false, focusable: true, backgroundColor: '#00000000',
    webPreferences: webPrefs(),
  });
  overlay.setAlwaysOnTop(true, 'screen-saver');
  overlay.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
  overlay.setIgnoreMouseEvents(true, { forward: true });
  overlay.loadURL(APP_URL + '/overlay');
  guardNavigation(overlay);

  overlay.webContents.on('did-finish-load', () => {
    const url = overlay.webContents.getURL();
    if (isLogin(url)) overlay.hide();               // not signed in yet
    else if (overlayEnabled) overlay.showInactive(); // never steal focus
  });
  overlay.on('closed', () => { overlay = null; });
}

function ensureOverlay() {
  if (!overlayEnabled) return;
  if (!overlay) return createOverlay();
  if (isLogin(overlay.webContents.getURL())) overlay.loadURL(APP_URL + '/overlay');
}

function setOverlay(on) {
  overlayEnabled = on;
  if (on) { ensureOverlay(); overlay?.showInactive(); } else overlay?.hide();
  buildTray();
}

function showMain(p) {
  if (!mainWin) createMain();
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
    { label: 'صغّره (يفضل شغّال)', click: () => mainWin && toBackground() },
    { label: 'تاسكاتي', click: () => showMain('/tasks') },
    { label: 'الرسايل', click: () => showMain('/inbox') },
    { type: 'separator' },
    { label: 'شخصيتي على الشاشة', type: 'checkbox', checked: overlayEnabled, click: (i) => setOverlay(i.checked) },
    { label: 'يشتغل مع فتح الجهاز', type: 'checkbox', checked: login, click: (i) => { app.setLoginItemSettings({ openAtLogin: i.checked, openAsHidden: true, args: ['--hidden'] }); buildTray(); } },
    { type: 'separator' },
    { label: 'خروج', click: () => { quitting = true; app.quit(); } },
  ]));
}

ipcMain.on('overlay:interactive', (e, on) => {
  const win = BrowserWindow.fromWebContents(e.sender);
  if (win && win === overlay) win.setIgnoreMouseEvents(!on, { forward: true });
});
ipcMain.on('app:open', (_e, p) => showMain(p));

app.whenReady().then(() => {
  firstRunAutostart();
  createMain();
  createOverlay();
  buildTray();
  const reposition = () => overlay?.setBounds(overlayBounds());
  screen.on('display-metrics-changed', reposition);
  screen.on('display-added', reposition);
  screen.on('display-removed', reposition);
});

app.on('before-quit', () => { quitting = true; });
app.on('window-all-closed', (e) => e.preventDefault()); // stay in the tray
app.on('activate', () => showMain());
