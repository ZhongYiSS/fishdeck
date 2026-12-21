// main.js —— 卡片台桌面壳（托盘 + 窗口 + 自动拉起本地服务）
// 干什么：双击就有一个常驻窗口；关窗只收进托盘；服务没起就自己起。
// 什么时候用：日常使用（替代「开浏览器输 127.0.0.1:7788」）。
// 什么时候别用：调试前端时用 node server.mjs + 浏览器更方便。
// 常见坑：packaged 版没有独立 node，跑服务要用 ELECTRON_RUN_AS_NODE=1 复用 electron 本体；
//         服务已在跑时不要重复起（先探 7788）；退出时要顺手把子进程收掉。
const { app, BrowserWindow, Tray, Menu, shell, nativeImage, dialog, ipcMain, screen, Notification, session } = require('electron');
const path = require('path');
const http = require('http');
const fs = require('fs');
const { spawn } = require('child_process');

const URL = 'http://127.0.0.1:7788/';
const PORT = 7788;
const APP_DIR = path.join(path.dirname(process.execPath), 'app');
const DECK_DIR = process.env.FISHDECK_DIR || (app.isPackaged && fs.existsSync(path.join(APP_DIR, 'server.mjs')) ? APP_DIR : path.join(__dirname, '..'));

// 显卡兼容兜底：设 FISHDECK_NO_GPU=1 就关硬件加速（渲染进程反复崩时用）
if (process.env.FISHDECK_NO_GPU === '1') app.disableHardwareAcceleration();

let win = null;
const webWindows = new Set();
let tray = null;
let serverChild = null;
let quitting = false;

// 开机自启带 --minimized：静默起服务、只留托盘，不弹窗
const START_HIDDEN = process.argv.includes('--minimized');
app.setAppUserModelId('com.zhongyiss.fishdeck');

function ping() {
  return new Promise((resolve) => {
    const req = http.get({ host: '127.0.0.1', port: PORT, path: '/api/config', timeout: 800 }, (res) => {
      res.resume();
      resolve(true);
    });
    req.on('error', () => resolve(false));
    req.on('timeout', () => { req.destroy(); resolve(false); });
  });
}

const SERVER_VERSION = '2026-12-21e';

// 只有设了 FISHDECK_DEBUG_PORT 才开远程调试端口（给自动化验收/CDP 用；平时不开）
if (process.env.FISHDECK_DEBUG_PORT) {
  app.commandLine.appendSwitch('remote-debugging-port', String(process.env.FISHDECK_DEBUG_PORT));
}

// 问一下服务端版本：老进程（改代码前起的）没有 /api/version，或者版本对不上，就该换掉它
function serverVersion() {
  return new Promise((resolve) => {
    const req = http.get({ host: '127.0.0.1', port: PORT, path: '/api/version', timeout: 800 }, (res) => {
      let body = '';
      res.on('data', (d) => { body += d; });
      res.on('end', () => { try { resolve(JSON.parse(body).version || ''); } catch { resolve(''); } });
    });
    req.on('error', () => resolve(''));
    req.on('timeout', () => { req.destroy(); resolve(''); });
  });
}

// 老服务端着 7788 不放时，按端口找 PID 再结束它（只杀监听 7788 的那个进程）
function killByPort() {
  return new Promise((resolve) => {
    const { execFile } = require('child_process');
    execFile('netstat', ['-ano', '-p', 'tcp'], { windowsHide: true }, (err, out) => {
      if (err || !out) return resolve(false);
      const line = out.split(/\r?\n/).find((l) => /:7788\s/.test(l) && /LISTENING/i.test(l));
      if (!line) return resolve(false);
      const pid = (line.trim().split(/\s+/).pop() || '').trim();
      if (!/^\d+$/.test(pid)) return resolve(false);
      // 只杀命令行里带 server.mjs 的那个进程，别一按端口就误伤别的程序
      const ps = 'try { $p = Get-CimInstance Win32_Process -Filter "ProcessId=' + pid + '"; '
        + 'if ($p -and $p.CommandLine -and $p.CommandLine -like "*server.mjs*") { Stop-Process -Id ' + pid + ' -Force -EA Stop; "killed" } else { "skip" } } catch { "fail" }';
      execFile('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', ps], { windowsHide: true }, (e2, out2) => {
        resolve(String(out2 || '').includes('killed'));
      });
    });
  });
}

async function ensureServer() {
  if (await ping()) {
    const v = await serverVersion();
    if (v === SERVER_VERSION) return true;
    deskLog('[server] version mismatch (' + (v || 'none') + '), restarting');
    await killByPort();
    for (let i = 0; i < 20 && (await ping()); i++) await new Promise((r) => setTimeout(r, 200));
  }
  const serverPath = path.join(DECK_DIR, 'server.mjs');
  if (!require('fs').existsSync(serverPath)) {
    dialog.showErrorBox('找不到服务', '没找到 ' + serverPath + '\n请确认卡片台目录还在。');
    return false;
  }
  serverChild = spawn(process.execPath, [serverPath], {
    cwd: DECK_DIR,
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  serverChild.stdout.on('data', (d) => process.stdout.write('[server] ' + d));
  serverChild.stderr.on('data', (d) => process.stderr.write('[server!] ' + d));
  for (let i = 0; i < 60; i++) {
    await new Promise((r) => setTimeout(r, 250));
    if (await ping()) return true;
  }
  return false;
}

function stopServer() {
  if (serverChild && !serverChild.killed) {
    try { serverChild.kill(); } catch {}
    serverChild = null;
  }
}

/* 桌面壳自己的诊断日志：最小化/还原/渲染进程崩了/页面内部报错都记一行，出问题能对着时间翻 */
function deskLog(line) {
  try {
    const dir = path.join(DECK_DIR, 'logs');
    require('fs').mkdirSync(dir, { recursive: true });
    const stamp = new Date().toISOString().replace('T', ' ').slice(0, 19);
    require('fs').appendFileSync(path.join(dir, 'desk.log'), `[${stamp}] ${line}\n`);
  } catch { /* 记不上不影响主流程 */ }
}

function alive() {
  return win && !win.isDestroyed();
}

function httpUrlOf(raw) {
  try {
    const u = new globalThis.URL(String(raw || ''));
    return (u.protocol === 'http:' || u.protocol === 'https:') ? u.toString() : '';
  } catch { return ''; }
}

// 独立网页窗口：和主窗口共用默认 session（同 profile，第三方站点的登录态能保留）
function createWebWindow(rawUrl, parent) {
  const url = httpUrlOf(rawUrl);
  if (!url) return false;
  deskLog('[web-window] open ' + url);
  const ww = new BrowserWindow({
    width: 1180,
    height: 820,
    minWidth: 520,
    minHeight: 380,
    parent: parent || undefined,
    autoHideMenuBar: true,
    backgroundColor: '#ffffff',
    title: '网页',
    icon: path.join(__dirname, 'icon.png'),
    webPreferences: {
      contextIsolation: true, nodeIntegration: false, spellcheck: false, sandbox: true,
    },
  });
  webWindows.add(ww);
  ww.on('closed', () => webWindows.delete(ww));
  ww.webContents.setWindowOpenHandler(({ url: next }) => {
    const n = httpUrlOf(next);
    if (n) { createWebWindow(n, ww); return { action: 'deny' }; }
    if (/^(about:blank|blob:|data:)/i.test(String(next || ''))) {
      return {
        action: 'allow',
        overrideBrowserWindowOptions: {
          autoHideMenuBar: true,
          webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true },
        },
      };
    }
    return { action: 'deny' };
  });
  ww.webContents.on('will-navigate', (ev, next) => {
    if (!httpUrlOf(next) && !/^(about:blank|blob:|data:)/i.test(String(next || ''))) ev.preventDefault();
  });
  ww.loadURL(url).catch((e) => deskLog('[web-window] load fail ' + e.message));
  return true;
}

/* 统一入口：窗口没了就重建，还在就显示（tray/菜单/二次启动都走这里） */
function showWin() {
  if (!alive()) { win = null; return createWindow(); }
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
  return win;
}

function createWindow() {
  if (alive()) { win.show(); win.focus(); return win; }
  win = null;
  win = new BrowserWindow({
    width: 1400,
    height: 900,
    minWidth: 900,
    minHeight: 560,
    backgroundColor: '#0e1014',
    title: '卡片台',
    autoHideMenuBar: true,
    icon: path.join(__dirname, 'icon.png'),
    webPreferences: {
      contextIsolation: true, nodeIntegration: false, spellcheck: false,
      preload: path.join(__dirname, 'preload.js'),
      sandbox: false,
    },
  });
  win.loadURL(URL);
  // 主窗口里的网页卡片 target=_blank / window.open：不弹系统新窗口，交给渲染层在卡片里开标签
  win.webContents.setWindowOpenHandler(({ url: next, disposition }) => {
    const n = httpUrlOf(next);
    if (n) {
      deskLog('[web-popup] ' + n);
      if (alive()) win.webContents.send('fishdeck:web-popup', { url: n, disposition: disposition || '' });
      return { action: 'deny' };
    }
    if (/^(about:blank|blob:|data:)/i.test(String(next || ''))) {
      return {
        action: 'allow',
        overrideBrowserWindowOptions: {
          autoHideMenuBar: true,
          webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true },
        },
      };
    }
    return { action: 'deny' };
  });
  win.on('minimize', () => deskLog('[win] minimize'));
  win.on('close', (e) => {
    if (!quitting) { e.preventDefault(); win.hide(); deskLog('[win] close -> hide'); }
  });
  win.on('closed', () => { deskLog('[win] destroyed'); win = null; });
  win.on('restore', () => deskLog('[win] restore'));
  win.on('hide', () => deskLog('[win] hide'));
  win.on('show', () => deskLog('[win] show'));
  win.on('unresponsive', () => deskLog('[win] unresponsive'));
  win.webContents.on('render-process-gone', (_e, d) => {
    deskLog('[renderer-gone] ' + JSON.stringify(d));
    // 渲染进程崩了：自动重载，别让人对着白窗口关掉重开
    if (quitting || !alive()) return;
    const now = Date.now();
    if (!global.__deckCrash || now - global.__deckCrash > 60000) global.__deckCrashCount = 0;
    global.__deckCrash = now;
    global.__deckCrashCount = (global.__deckCrashCount || 0) + 1;
    if (global.__deckCrashCount <= 3) {
      deskLog('[renderer-reload] attempt ' + global.__deckCrashCount);
      setTimeout(() => { if (alive()) { try { win.reload(); } catch (e) { deskLog('[renderer-reload-fail] ' + e.message); } } }, 400);
    } else {
      deskLog('[renderer-reload] gave up: 3 crashes within 60s');
    }
  });
  win.webContents.on('console-message', (...a) => {
    const ev = a[0] || {};
    const level = ev.level !== undefined ? ev.level : a[1];
    const msg = ev.message !== undefined ? ev.message : a[2];
    const src = ev.sourceId !== undefined ? ev.sourceId : a[4];
    const line = ev.lineNumber !== undefined ? ev.lineNumber : a[3];
    const bad = level === 3 || level === 'error' || level === 2 || level === 'warning';
    if (bad) deskLog(`[console:${level}] ${msg} (${src}:${line})`);
  });
  // 自检：设了 FISHDECK_SHOT 就截图存盘再退出（给无头验收用，平时不触发）
  if (process.env.FISHDECK_SHOT) {
    setTimeout(async () => {
      try {
        const img = await win.webContents.capturePage();
        require('fs').writeFileSync(process.env.FISHDECK_SHOT, img.toPNG());
        console.log('[shot] saved ' + process.env.FISHDECK_SHOT);
      } catch (e) { console.error('[shot] failed', e); }
      quitting = true;
      app.quit();
    }, 3500);
  }
  return win;
}

function trayIcon() {
  const p = path.join(__dirname, 'icon.png');
  const img = nativeImage.createFromPath(p);
  return img.isEmpty() ? nativeImage.createEmpty() : img.resize({ width: 16, height: 16 });
}

/* 开机自启：写 HKCU 登录启动项；开发态把 app 路径也带上，打包后只带 --minimized */
function loginArgs() {
  return app.isPackaged ? ['--minimized'] : [app.getAppPath(), '--minimized'];
}
function autostartEnabled() {
  try { return app.getLoginItemSettings({ args: loginArgs() }).openAtLogin; } catch { return false; }
}
function setAutostart(on) {
  try {
    app.setLoginItemSettings({ openAtLogin: !!on, path: process.execPath, args: loginArgs() });
    const now = autostartEnabled();
    deskLog('[autostart] ' + (on ? 'on' : 'off') + ' -> ' + now);
    return now;
  } catch (e) {
    deskLog('[autostart] fail ' + e.message);
    return false;
  }
}

function buildTray() {
  if (tray) { try { tray.destroy(); } catch {} tray = null; }
  tray = new Tray(trayIcon());
  tray.setToolTip('卡片台');
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: '打开卡片台', click: () => showWin() },
    { label: '重新载入', click: () => { if (alive()) win.reload(); } },
    { type: 'separator' },
    { label: '重启服务', click: async () => { stopServer(); await new Promise((r) => setTimeout(r, 600)); await ensureServer(); if (alive()) win.reload(); } },
    { label: '在浏览器里打开', click: () => shell.openExternal(URL) },
    { type: 'separator' },
    { label: '开机自启（静默到托盘）', type: 'checkbox', checked: autostartEnabled(), click: (it) => { setAutostart(it.checked); buildTray(); } },
    { type: 'separator' },
    { label: '退出', click: () => { quitting = true; app.quit(); } },
  ]));
  tray.on('click', () => {
    if (!alive()) { showWin(); return; }
    if (win.isVisible() && !win.isMinimized()) win.hide(); else showWin();
  });
}

/* 主进程任何没接住的异常：记日志、弹一次提示，但不让 Electron 弹那个红色错误框 */
process.on('uncaughtException', (err) => {
  deskLog('[uncaught] ' + (err && err.stack ? err.stack.split('\n')[0] : String(err)));
});
process.on('unhandledRejection', (err) => {
  deskLog('[unhandled] ' + String(err));
});

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', () => { showWin(); });
  app.whenReady().then(async () => {
    session.defaultSession.on('will-download', (_ev, item) => {
      try {
        const name = item.getFilename() || 'artifact.bin';
        item.setSaveDialogOptions({
          title: '保存产物',
          defaultPath: path.join(app.getPath('downloads'), name),
        });
      } catch { /* ignore */ }
      item.once('done', (_e, state) => {
        let saved = '';
        try { saved = item.getSavePath() || ''; } catch { /* ignore */ }
        deskLog(`[download] ${state} ${saved || item.getURL()}`);
        if (state === 'completed' && saved && Notification.isSupported()) {
          try {
            const n = new Notification({
              title: '✓ 产物已保存',
              body: path.basename(saved),
              icon: path.join(__dirname, 'icon.png'),
            });
            n.on('click', () => shell.showItemInFolder(saved));
            n.show();
          } catch { /* ignore */ }
        }
      });
    });
    ipcMain.handle('fishdeck:open-web-window', (_e, rawUrl) => {
      deskLog('[web-window] ipc ' + String(rawUrl || ''));
      return createWebWindow(rawUrl, alive() ? win : undefined);
    });
    ipcMain.handle('fishdeck:notify', (_e, { title, body } = {}) => {
      try {
        if (!Notification.isSupported()) return false;
        const n = new Notification({
          title: String(title || '卡片台'),
          body: String(body || ''),
          icon: path.join(__dirname, 'icon.png'),
        });
        n.on('click', () => showWin());
        n.show();
        return true;
      } catch (e) { deskLog('[notify] ' + e.message); return false; }
    });
    ipcMain.handle('fishdeck:autostart-get', () => autostartEnabled());
    ipcMain.handle('fishdeck:autostart-set', (_e, on) => setAutostart(!!on));
    ipcMain.handle('fishdeck:win-size', (_e, { w, h } = {}) => {
      if (!win) return null;
      const wa = screen.getPrimaryDisplay().workAreaSize;
      const cw = Math.max(640, Math.min(Math.round(Number(w) || 1280), wa.width));
      const ch = Math.max(480, Math.min(Math.round(Number(h) || 720), wa.height));
      win.setContentSize(cw, ch);
      const [aw, ah] = win.getContentSize();
      return { w: aw, h: ah };
    });
    ipcMain.handle('fishdeck:win-fullscreen', () => {
      if (!win) return false;
      win.setFullScreen(!win.isFullScreen());
      return win.isFullScreen();
    });
    ipcMain.handle('fishdeck:pick', async (_e, opts = {}) => {
      const folder = Boolean(opts && opts.folder);
      const multi = Boolean(opts && opts.multi);
      const props = folder ? ['openDirectory'] : ['openFile'];
      if (!folder && multi) props.push('multiSelections');
      const r = await dialog.showOpenDialog({ properties: props });
      if (r.canceled) return [];
      return r.filePaths || [];
    });
    ipcMain.handle('fishdeck:save', async (_e, opts = {}) => {
      const r = await dialog.showSaveDialog({
        title: opts.title || '保存',
        defaultPath: opts.defaultPath || undefined,
        filters: Array.isArray(opts.filters) ? opts.filters : undefined,
      });
      if (r.canceled || !r.filePath) return { canceled: true, path: '' };
      return { canceled: false, path: r.filePath };
    });
    const ok = await ensureServer();
    if (!ok) dialog.showErrorBox('服务没起来', '7788 没有响应，检查 server.mjs 是否报错。');
    buildTray();
    if (START_HIDDEN) deskLog('[win] start hidden (--minimized)');
    else createWindow();
  });
  app.on('window-all-closed', () => { /* 关窗不退出，留在托盘 */ });
  app.on('before-quit', () => { quitting = true; stopServer(); });
}
