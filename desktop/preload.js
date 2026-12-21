// 干什么：给渲染进程开一个最小的桥，只暴露「从拖进来的 File 拿到真实磁盘路径」。
// 什么时候用：desktop/main.js 的 webPreferences.preload 指向本文件，Electron 启动时自动加载。
// 什么时候别用：别在这里加 node 能力（fs/net）；渲染进程只该拿到路径字符串。
// 常见坑：Electron 32 起 File.path 被移除，必须用 webUtils.getPathForFile；contextIsolation 开着时
//           只能通过 contextBridge 暴露，别直接把 webUtils 挂到 window 上。
const { contextBridge, webUtils, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('fishdeck', {
  pathForFile(file) {
    try { return webUtils.getPathForFile(file) || ''; } catch { return ''; }
  },
  // 窗口尺寸预设 / 全屏：只在桌面壳里有；浏览器模式下这两个函数不存在
  async setWindowSize(w, h) {
    try { return await ipcRenderer.invoke('fishdeck:win-size', { w, h }); } catch { return null; }
  },
  async toggleFullscreen() {
    try { return await ipcRenderer.invoke('fishdeck:win-fullscreen'); } catch { return false; }
  },
  // 用独立顶级窗口打开网页：和主窗口共用 session，第三方站点登录态能保留
  async openWebWindow(url) {
    try { return await ipcRenderer.invoke('fishdeck:open-web-window', String(url || '')); } catch { return false; }
  },
  // 网页卡片里 target=_blank / window.open 的地址：主进程转给渲染层，在卡片内开标签
  onWebPopup(cb) {
    if (typeof cb !== 'function') return () => {};
    const handler = (_e, payload) => { try { cb(payload || {}); } catch { /* ignore */ } };
    ipcRenderer.on('fishdeck:web-popup', handler);
    return () => { try { ipcRenderer.removeListener('fishdeck:web-popup', handler); } catch { /* ignore */ } };
  },
  // 跑完提醒：桌面壳弹系统通知；浏览器模式下这个函数不存在
  async notify(title, body) {
    try { return await ipcRenderer.invoke('fishdeck:notify', { title, body }); } catch { return false; }
  },
  // 开机自启（静默到托盘）：读/写 HKCU 登录启动项
  async autostartGet() {
    try { return await ipcRenderer.invoke('fishdeck:autostart-get'); } catch { return false; }
  },
  async autostartSet(on) {
    try { return await ipcRenderer.invoke('fishdeck:autostart-set', !!on); } catch { return false; }
  },
  // 让界面能弹系统的「选文件 / 选文件夹」窗口；浏览器模式下这个函数不存在
  async pickFile(opts = {}) {
    try {
      const picked = await ipcRenderer.invoke('fishdeck:pick', opts || {});
      return Array.isArray(picked) ? picked : [];
    } catch {
      return [];
    }
  },
  // 让界面弹「另存为」窗口；返回 { canceled, path }，取消时 path 为空
  async saveFile(opts = {}) {
    try {
      const r = await ipcRenderer.invoke('fishdeck:save', opts || {});
      return r && typeof r === 'object' ? r : { canceled: true, path: '' };
    } catch {
      return { canceled: true, path: '' };
    }
  },
});
