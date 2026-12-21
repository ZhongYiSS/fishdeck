/**
 * 卡片台前端
 * 读 /api/config 渲染卡片；开关/按钮调 /api/run 跑脚本；状态灯按各自间隔调 /api/probe。
 * 拖拽只改顺序，不填像素；卡片宽度固定四档 S/M/L/F。
 */
const api = {
  async get(url) { const r = await fetch(url); if (!r.ok) throw new Error(await r.text()); return r.json(); },
  async send(url, method, body) {
    const r = await fetch(url, { method, headers: { 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
    if (!r.ok) throw new Error(await r.text());
    return r.json();
  },
};
import { buildWidgetForm } from './editor.js';

let cfg = { pages: [], cards: [] };
let pageId = null;
let filterQ = '';
const BUILD = '2026-12-21e';   // 改前端就换一下，方便一眼确认加载的是哪版
document.documentElement.dataset.build = BUILD;
if (document.title === '卡片台') document.title = '卡片台 · ' + BUILD;
const verBadge = document.getElementById('ver-badge');
if (verBadge) { verBadge.textContent = BUILD; verBadge.title = '构建 ' + BUILD; }

/* 控件「记得上次填的值」：有 id 时按卡片 id + 控件 id 存，不受改顺序影响；老数据按键序号兼容 */
function legacyWkey(card, w) { return `fishdeck.vals.${card.id}.${(card.widgets || []).indexOf(w)}`; }
function wkey(card, w) { return (w && w.id) ? `fishdeck.vals.${card.id}.w.${encodeURIComponent(w.id)}` : legacyWkey(card, w); }
let widgetIdSeq = 0;
function newWidgetId() {
  return `w${Date.now().toString(36)}${(++widgetIdSeq).toString(36)}${Math.random().toString(36).slice(2, 6)}`;
}
function migrateWidgetVals(card, w) {
  if (!w || !w.id) return;
  try {
    const oldPrefix = `${legacyWkey(card, w)}.`;
    const newPrefix = `${wkey(card, w)}.`;
    for (const k of Object.keys(localStorage)) {
      if (!k.startsWith(oldPrefix)) continue;
      const nk = newPrefix + k.slice(oldPrefix.length);
      const oldVal = localStorage.getItem(k);
      if (oldVal !== null && localStorage.getItem(nk) === null) localStorage.setItem(nk, oldVal);
    }
  } catch { /* 隐私模式就算了 */ }
}
function ensureWidgetId(card, w) {
  if (!w) return w;
  if (!w.id) w.id = newWidgetId();
  migrateWidgetVals(card, w);
  return w;
}
function recall(card, w, field) {
  try {
    let v = localStorage.getItem(`${wkey(card, w)}.${field}`);
    if (v === null && w && w.id) v = localStorage.getItem(`${legacyWkey(card, w)}.${field}`);
    return v;
  } catch { return null; }
}
function remember(card, w, field, v) {
  try { localStorage.setItem(`${wkey(card, w)}.${field}`, String(v)); } catch { /* 隐私模式就算了 */ }
}
function forgetWidgetVals(card, w) {
  try {
    const prefixes = [wkey(card, w), legacyWkey(card, w)];
    Object.keys(localStorage).filter((k) => prefixes.some((p) => k.startsWith(p))).forEach((k) => localStorage.removeItem(k));
  } catch { /* 同上 */ }
}
let editing = false;
const pollers = new Map(); // widgetKey -> timer
const results = new Map();
const taskStates = new Map();   // runId -> 服务端任务状态
const taskWatches = new Map();  // runId -> 轮询 timer
const taskSignatures = new Map();
const taskFinishedRuns = new Set();
let taskModalRunId = null;
let pendingStepFocusInput = null;
const cardInputReaders = new Map();   // cardId -> () => { values, missing }

// 并发：同一张卡一次只跑一个动作，全局最多同时 4 个（/api/run 本身并行，这里只是防手滑和防刷屏）
const MAX_CONCURRENT = 4;
const inFlight = new Map();     // runKey -> { cardId, label, at }（同一张卡的不同按钮可并行）
const resultLog = [];           // 结果弹窗的列表，最新在前 // cardId -> {text, ok, at}
let dragId = null;

const $ = (sel, root = document) => root.querySelector(sel);
const el = (tag, cls, text) => {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text !== undefined) n.textContent = text;
  return n;
};

/* ---------------- 载入 ---------------- */

async function load() {
  cfg = await api.get('/api/config');
  if (!cfg.pages.length) cfg.pages = [{ id: 'main', title: '主控' }];
  if (cfg.gridUnit === 2) {
    // 退回 20 格：之前 ×2 过的坐标除回去（奇数保留原值，别把卡片挪坏）
    for (const c of cfg.cards || []) {
      for (const k of ['gx', 'gw', 'gy', 'gh']) {
        if (Number.isFinite(c[k]) && c[k] % 2 === 0) c[k] = c[k] / 2;
      }
    }
    delete cfg.gridUnit;
    try { await api.send('/api/config', 'PUT', cfg); } catch { /* 迁移失败也不挡渲染 */ }
    toast('网格已退回 20 列（坐标除回一半）', 3200);
  }
  // 迁移：老「快捷方式卡」并入普通卡片，跟其它卡一样能编辑/删除
  const shortcuts = (cfg.cards || []).filter((c) => c.kind === 'shortcut');
  if (shortcuts.length) {
    for (const c of shortcuts) {
      delete c.kind;
      c.widgets = [{ type: 'button', label: '打开', run: { kind: 'open', target: c.target || '' }, span: 'full' }];
    }
    try { await api.send('/api/config', 'PUT', cfg); toast(`已把 ${shortcuts.length} 个快捷方式卡并进普通卡片`, 3200); } catch { /* 迁移失败也照常渲染 */ }
  }
  // 迁移：控件稳定 id（字段值按 id 存，旧下标值自动搬过去）
  let widgetIdChanged = false;
  for (const c of cfg.cards || []) {
    for (const w of c.widgets || []) {
      if (!w.id) { w.id = newWidgetId(); widgetIdChanged = true; }
      migrateWidgetVals(c, w);
    }
  }
  if (widgetIdChanged) { try { await api.send('/api/config', 'PUT', cfg); } catch { /* 下次载入再补 */ } }
  const saved = localStorage.getItem('fishdeck.page');
  if (!pageId && saved && cfg.pages.some((p) => p.id === saved)) pageId = saved;
  if (!pageId || !cfg.pages.some((p) => p.id === pageId)) pageId = cfg.pages[0].id;
  renderTabs();
  renderBoard();
  restoreRunning();
}

let saving = false, savingAgain = false;
async function save(opts) {
  if (saving) { savingAgain = true; return true; }
  saving = true;
  try {
    const r = await api.send('/api/config', 'PUT', cfg);
    if (r && r.ok === false) throw new Error(r.error || '保存失败');
    if (!(opts && opts.quiet)) toast('已保存');
    return true;
  } catch (err) {
    toast(`保存失败：${err.message}`, 5000);
    // 没存上就把界面拉回磁盘上的真实配置，别让改了一半的卡留在屏幕上
    try { const fresh = await api.get('/api/config'); if (fresh && fresh.cards) { Object.assign(cfg, fresh); renderBoard(); } } catch { /* 取不回来就算了，反正已经报错了 */ }
    return false;
  } finally {
    saving = false;
    if (savingAgain) { savingAgain = false; setTimeout(save, 60); }
  }
}

function toast(msg, life = 2200) {

  const h = $('#hint');
  h.textContent = msg;
  clearTimeout(toast._t);
  toast._t = setTimeout(() => (h.textContent = ''), life);
}

// 输入框（Electron 不支持 window.prompt，必须自带一个）
function askText(title, value = '', opts = {}) {
  return new Promise((resolve) => {
    const wrap = el('div', 'askwrap');
    const box = el('div', 'askbox');
    const lab = el('div', 'asktitle', title || '输入');
    const multi = !!opts.multiline;
    const field = multi ? el('textarea', 'askinput') : el('input', 'askinput');
    if (multi) field.rows = Math.min(18, Math.max(6, String(value || '').split('\n').length + 1));
    else field.type = 'text';
    field.value = value == null ? '' : String(value);
    const row = el('div', 'askrow');
    const ok = el('button', 'ghost', '确定');
    const cancel = el('button', 'ghost', '取消');
    row.append(ok, cancel);
    box.append(lab, field, row);
    wrap.appendChild(box);
    document.body.appendChild(wrap);
    const onKey = (e) => {
      if (e.key === 'Escape') { e.stopPropagation(); done(null); }
      else if (e.key === 'Enter' && (!multi || e.ctrlKey)) { e.preventDefault(); e.stopPropagation(); done(field.value); }
    };
    const done = (v) => { wrap.remove(); document.removeEventListener('keydown', onKey, true); resolve(v); };
    ok.onclick = () => done(field.value);
    cancel.onclick = () => done(null);
    wrap.onclick = (e) => { if (e.target === wrap) done(null); };
    document.addEventListener('keydown', onKey, true);
    setTimeout(() => { field.focus(); if (field.select) field.select(); }, 0);
  });
}
window.__fishdeckAskText = askText;


/* 通用表单弹窗：一次问好几项（快捷方式 / 命令 / 脚本卡都用它） */
function askFields(title, fields) {
  return new Promise((resolve) => {
    const wrap = el('div', 'askwrap');
    const box = el('div', 'askbox');
    box.appendChild(el('div', 'asktitle', title || ''));
    const inputs = {};
    const dummyCard = { id: '__ask__' };
    const dummyW = { id: '__ask__' };
    for (const f of fields) {
      const row = el('div', 'askfield');
      const view = { ...f, default: f.value !== undefined ? f.value : f.default };
      const built = buildFieldControl(dummyCard, dummyW, view, { noPersist: true });
      row.appendChild(built.label);
      row.appendChild(built.control);
      if (f.hint) row.appendChild(el('div', 'hint', f.hint));
      box.appendChild(row);
      inputs[f.name] = built;
    }
    const row = el('div', 'askrow');
    const ok = el('button', 'ghost', '确定');
    const cancel = el('button', 'ghost', '取消');
    row.append(ok, cancel);
    box.appendChild(row);
    wrap.appendChild(box);
    document.body.appendChild(wrap);
    const done = (v) => {
      wrap.remove();
      document.removeEventListener('keydown', onKey, true);
      resolve(v);
    };
    const onKey = (e) => {
      if (e.key === 'Escape') { e.stopPropagation(); done(null); }
    };
    ok.onclick = () => {
      const out = {};
      for (const [name, built] of Object.entries(inputs)) out[name] = built.read();
      done(out);
    };
    cancel.onclick = () => done(null);
    wrap.onclick = (e) => { if (e.target === wrap) done(null); };
    document.addEventListener('keydown', onKey, true);
    setTimeout(() => { const first = Object.values(inputs)[0]; if (first && first.inputEl) first.inputEl.focus(); }, 0);
  });
}

/* 从路径/网址猜一个卡片名 */
function titleFromTarget(t) {
  const s = String(t || '').trim().replace(/^"(.*)"$/, '$1');
  if (!s) return '新卡片';
  if (/^https?:\/\//i.test(s)) {
    try { return new URL(s).host; } catch { return s.replace(/^https?:\/\//, '').slice(0, 24); }
  }
  const base = s.split(/[\\/]/).filter(Boolean).pop() || s;
  return base.replace(/\.[^.\\/]+$/, '') || base;
}

/* 由目标推一个动作：网址/lnk/exe/文件夹→打开，ps1→PowerShell，py→Python，bat→命令行 */
const SCRIPT_EXT = {
  ps1: 'ps', psm1: 'ps',
  py: 'py', pyw: 'py',
  bat: 'cmd', cmd: 'cmd',
  vbs: 'vbs', vbe: 'vbs',
  sh: 'cmd',
};

function openSpecFor(t, args) {
  const target = String(t || '').trim().replace(/^"(.*)"$/, '$1');
  const ext = (target.split('.').pop() || '').toLowerCase();
  const argList = String(args || '').trim().match(/"[^"]*"|\S+/g) || [];
  const withArgs = (spec) => (argList.length ? { ...spec, args: argList.map((s) => s.replace(/^"|"$/g, '')) } : spec);
  if (/^https?:\/\//i.test(target)) return { kind: 'open', target };
  if (ext === 'ps1' || ext === 'psm1') return withArgs({ kind: 'ps', script: target, show: true });
  if (ext === 'py' || ext === 'pyw') return withArgs({ kind: 'py', script: target, show: true });
  if (ext === 'bat' || ext === 'cmd') return withArgs({ kind: 'cmd', line: argList.length ? `"${target}" ${argList.join(' ')}` : `"${target}"` });
  if (ext === 'vbs' || ext === 'vbe') return withArgs({ kind: 'exe', cmd: 'wscript.exe', args: [target] });
  if (ext === 'jar') return withArgs({ kind: 'exe', cmd: 'javaw.exe', args: ['-jar', target] });
  // exe / lnk / zip / 7z / rar / pdf / 图片 / 文件夹 / 其它：交给系统默认程序
  return { kind: 'open', target };
}

async function placeNewCard(title, size, widgets) {
  const card = { id: `c${Date.now()}${Math.floor(Math.random() * 997)}`, page: pageId, title, size, widgets };
  const { gw, gh } = spanOf(card);
  const spot = findFreeSpot(pageId, gw, gh, 0, 0);
  card.gx = spot.gx;
  card.gy = spot.gy;
  cfg.cards.push(card);
  await save();
  renderBoard();
  return card;
}

/* 一条目标先验存在性：网址和相对路径跳过，绝对路径问一下服务端 */
async function checkTargets(targets) {
  const checkable = targets.filter((t) => !/^https?:\/\//i.test(t) && (/^[a-zA-Z]:[\\/]/.test(t) || t.startsWith('\\\\')));
  const missing = [];
  for (const t of checkable) {
    try {
      const r = await api.send('/api/stat', 'POST', { path: t });
      if (!r.exists) missing.push(t);
    } catch {
      /* 校验失败就放行，别拦着用户 */
    }
  }
  return missing;
}

async function addShortcutCard() {
  const v = await askFields('加快捷方式卡（一行一个路径或网址）', [
    { name: 'targets', label: '目标', type: 'textarea', rows: 5, browse: 'multi', hint: '网址直接写 https://…；也能点「浏览…」一次选多个文件，或直接把文件/文件夹拖进页面' },
    { name: 'mode', label: '多个怎么放', type: 'radio', value: 'merge', options: [['merge', '合并：合成一张卡，一个按钮一行'], ['split', '分开：每项单独一张卡']] },
  ]);
  if (!v) return;
  const targets = String(v.targets || '').split('\n').map((x) => x.trim()).filter(Boolean);
  if (!targets.length) return toast('没填目标');
  const missing = await checkTargets(targets);
  if (missing.length) {
    toast(`跳过 ${missing.length} 个不存在的路径：${missing.map((x) => x.split(/[\\/]/).pop()).join('、')}`, 4200);
    for (let i = targets.length - 1; i >= 0; i -= 1) if (missing.includes(targets[i])) targets.splice(i, 1);
    if (!targets.length) return;
  }
  if (v.mode === 'split') {
    for (const t of targets) {
      await placeNewCard(titleFromTarget(t), 's', [{ type: 'button', label: '打开', run: openSpecFor(t), span: 'full' }]);
    }
  } else {
    const widgets = targets.map((t) => ({ type: 'button', label: titleFromTarget(t), run: openSpecFor(t), span: 'full' }));
    const size = targets.length <= 2 ? 's' : (targets.length <= 4 ? 'm' : 'l');
    await placeNewCard(targets.length === 1 ? titleFromTarget(targets[0]) : '快捷方式', size, widgets);
  }
  toast(`放了 ${targets.length} 个快捷方式`);
}

async function addCommandCard() {
  const v = await askFields('加命令行卡（只填一行命令）', [
    { name: 'title', label: '卡片名字', type: 'text', value: '命令' },
    { name: 'line', label: '命令', type: 'text', value: 'ipconfig', hint: '就是 cmd 里敲的那行，例如 ping 127.0.0.1 -n 4' },
  ]);
  if (!v) return;
  const line = String(v.line || '').trim();
  if (!line) return toast('没填命令');
  await placeNewCard(String(v.title || '命令'), 's', [{ type: 'button', label: '执行', run: { kind: 'cmd', line }, span: 'full' }]);
  toast('命令卡加好了');
}

async function addScriptCard() {
  const v = await askFields('加脚本文件卡（选个文件就行）', [
    { name: 'title', label: '卡片名字', type: 'text', value: '脚本' },
    { name: 'file', label: '脚本文件', type: 'text', value: '', browse: 'file', hint: '支持 .ps1 / .py / .bat / .vbs / .exe / .jar / .zip…；如果是 .lnk 或文件夹也算' },
    { name: 'args', label: '参数（可空）', type: 'text', value: '', hint: '空格分开；要带空格就用引号括起来，例如 -Action status' },
  ]);
  if (!v) return;
  const file = String(v.file || '').trim();
  if (!file) return toast('没选文件');
  const missing = await checkTargets([file]);
  if (missing.length) return toast('文件不存在：' + file, 3600);
  const spec = openSpecFor(file, v.args);
  const label = spec.kind === 'cmd' ? '运行' : '执行';
  await placeNewCard(String(v.title || titleFromTarget(file)), 's', [{ type: 'button', label, run: spec, span: 'full' }]);
  toast('脚本卡加好了');
}

/* ---------------- 顶栏 ---------------- */

function renderTabs() {
  const tabs = $('#tabs');
  tabs.innerHTML = '';
  for (const p of cfg.pages) {
    const b = el('button', p.id === pageId ? 'active' : '', p.title);
    b.dataset.id = p.id;
    b.draggable = true;
    b.onclick = () => { pageId = p.id; localStorage.setItem('fishdeck.page', pageId); renderTabs(); renderBoard(); };
    b.ondblclick = async () => {
      const title = await askText('页名字', p.title);
      if (!title) return;
      p.title = title;
      await save(); renderTabs();
    };
    b.oncontextmenu = (e) => {
      e.preventDefault();
      e.stopPropagation();
      openMenu(e, [
        { label: '改名字', run: b.ondblclick },
        { label: '← 左移', run: () => movePage(p.id, -1) },
        { label: '右移 →', run: () => movePage(p.id, 1) },
        { sep: true },
        { label: '删这一页', danger: true, run: () => deletePage(p) },
      ]);
    };
    b.ondragstart = (e) => { dragTabId = p.id; e.dataTransfer.effectAllowed = 'move'; };
    b.ondragover = (e) => {
      if (dragTabId && dragTabId !== p.id) { e.preventDefault(); return; }
      if (dragId) { e.preventDefault(); b.classList.add('drop-into'); }
    };
    b.ondragleave = () => b.classList.remove('drop-into');
    b.ondrop = async (e) => {
      e.preventDefault();
      b.classList.remove('drop-into');
      if (dragId) {
        const card = cfg.cards.find((c) => c.id === dragId);
        dragId = null;
        if (!card || card.page === p.id) return;
        card.page = p.id;
        pageId = p.id;
        await save();
        renderTabs();
        renderBoard();
        return;
      }
      const from = cfg.pages.findIndex((x) => x.id === dragTabId);
      const to = cfg.pages.findIndex((x) => x.id === p.id);
      dragTabId = null;
      if (from < 0 || to < 0 || from === to) return;
      const [m] = cfg.pages.splice(from, 1);
      cfg.pages.splice(to, 0, m);
      await save(); renderTabs();
    };
    tabs.appendChild(b);
    if (editing) {
      const del = el('button', 'ghost tabdel', '×');
      del.title = '删这一页';
      del.onclick = (e) => { e.stopPropagation(); deletePage(p); };
      tabs.appendChild(del);
    }
  }
  if (editing) {
    const add = el('button', 'ghost', '＋ 页');
    add.onclick = async () => {
      const title = await askText('新页名字', '新页');
      if (!title) return;
      const id = `p${Date.now()}`;
      cfg.pages.push({ id, title });
      await save();
      // 新建完直接切过去，别让人再点一下
      pageId = id;
      localStorage.setItem('fishdeck.page', pageId);
      renderTabs(); renderBoard();
    };
    tabs.appendChild(add);
  }
}

async function deletePage(p) {
  const rest = cfg.pages.filter((x) => x.id !== p.id);
  if (!rest.length) { alert('最后一页删不掉，先把别的页建出来'); return; }
  const moving = cfg.cards.filter((c) => c.page === p.id);
  const msg = moving.length
    ? `删掉页「${p.title}」？它的 ${moving.length} 张卡会并到「${rest[0].title}」，不会丢。`
    : `删掉空页「${p.title}」？`;
  if (!confirm(msg)) return;
  moving.forEach((c) => { c.page = rest[0].id; });
  cfg.pages = rest;
  if (pageId === p.id) pageId = rest[0].id;
  await save();
  renderTabs();
  renderBoard();
}

function movePage(id, delta) {
  const i = cfg.pages.findIndex((p) => p.id === id);
  const j = i + delta;
  if (i < 0 || j < 0 || j >= cfg.pages.length) return;
  const [p] = cfg.pages.splice(i, 1);
  cfg.pages.splice(j, 0, p);
  save().then(() => renderTabs());
}

/* ---------------- 右键菜单 ---------------- */

let dragTabId = null;
let openMenuEl = null;

function closeMenu() {
  if (openMenuEl) { openMenuEl.remove(); openMenuEl = null; }
}

function openMenu(e, items) {
  closeMenu();
  // 关键：把「打开菜单」这次点击/右键拦在菜单里，别让它继续冒泡到 document 的点击监听，
  // 否则菜单会在同一瞬间被自己人关掉（＋新卡片、卡片 ＋ 号都踩过这个坑）。
  if (e && typeof e.stopPropagation === 'function') e.stopPropagation();
  const menu = el('div', 'ctxmenu');
  menu.addEventListener('contextmenu', (ev) => ev.stopPropagation());
  menu.addEventListener('click', (ev) => ev.stopPropagation());
  for (const it of items) {
    if (it.sep) { menu.appendChild(el('div', 'sep')); continue; }
    const b = el('button', it.danger ? 'danger' : '', it.label);
    b.onclick = () => { closeMenu(); it.run?.(); };
    menu.appendChild(b);
  }
  document.body.appendChild(menu);
  const { innerWidth: W, innerHeight: H } = window;
  const r = menu.getBoundingClientRect();
  menu.style.left = `${Math.min(e.clientX / UI_ZOOM, (W - r.width - 8) / UI_ZOOM)}px`;
  menu.style.top = `${Math.min(e.clientY / UI_ZOOM, (H - r.height - 8) / UI_ZOOM)}px`;
  openMenuEl = menu;
}

boardBlankMenu();

document.addEventListener('click', (e) => { if (openMenuEl && !openMenuEl.contains(e.target)) closeMenu(); });
document.addEventListener('contextmenu', (e) => { if (!e.defaultPrevented) closeMenu(); });
window.addEventListener('blur', closeMenu);

$('#btn-edit').onclick = () => {
  editing = !editing;
  document.body.classList.toggle('editing', editing);
  $('#btn-edit').textContent = editing ? '退出编辑' : '编辑';
  renderTabs();
  renderBoard();
};
$('#btn-reload').onclick = () => location.reload();            // 真刷新界面（配置在每次保存后自动重读）

/* ---------------- 外观 ---------------- */

const LOOK_KEY = 'fishdeck.look';
const DEFAULT_LOOK = { fs: 1, font: '', alpha: 1, bg: '', dim: 0.35, density: 'std', radius: 14, shadow: 'soft', theme: 'dark', fit: true };
const DENSITY = {
  tight: { gap: '10px', x: '16px', y: '14px' },
  std: { gap: '14px', x: '24px', y: '22px' },
  loose: { gap: '22px', x: '34px', y: '30px' },
};
const SHADOW = {
  none: { dark: 'none', light: 'none' },
  soft: { dark: '0 4px 14px rgba(0,0,0,.25)', light: '0 4px 14px rgba(30,40,60,.12)' },
  deep: { dark: '0 10px 28px rgba(0,0,0,.42)', light: '0 10px 28px rgba(30,40,60,.18)' },
};
const FONT_CHOICES = [
  ['', '系统默认（Segoe UI / 微软雅黑）'],
  ['"Microsoft YaHei UI", "Microsoft YaHei", sans-serif', '微软雅黑 UI'],
  ['"DengXian", "Microsoft YaHei", sans-serif', '等线'],
  ['"SimHei", "Microsoft YaHei", sans-serif', '黑体'],
  ['"KaiTi", "Microsoft YaHei", serif', '楷体'],
  ['"YouYuan", "Microsoft YaHei", sans-serif', '幼圆'],
  ['"Consolas", "Cascadia Mono", monospace', '等宽（Consolas）'],
];

function getLook() {
  try {
    return { ...DEFAULT_LOOK, ...JSON.parse(localStorage.getItem(LOOK_KEY) || '{}') };
  } catch {
    return { ...DEFAULT_LOOK };
  }
}

function applyLook(look) {
  const l = { ...DEFAULT_LOOK, ...(look || getLook()) };
  const root = document.documentElement.style;
  root.setProperty('--fs-scale', String(l.fs || 1));
  if (l.font) root.setProperty('--font-family', l.font);
  else root.removeProperty('--font-family');
  root.setProperty('--card-alpha', String(l.alpha ?? 1));
  root.setProperty('--bg-dim', String(l.dim ?? 0));

  const d = DENSITY[l.density] || DENSITY.std;
  root.setProperty('--gap', d.gap);
  root.setProperty('--pad-x', d.x);
  root.setProperty('--pad-y', d.y);
  root.setProperty('--radius', `${Number(l.radius) || 14}px`);
  const sh = SHADOW[l.shadow] || SHADOW.soft;
  root.setProperty('--shadow', l.theme === 'light' ? sh.light : sh.dark);
  document.body.classList.toggle('light', l.theme === 'light');
  document.body.classList.toggle('fit-font', l.fit !== false);

  // 背景图直接铺在 <html> 上：整页画布最底层，不会被子元素或 body 背景挡住。
  const dim = Number(l.dim ?? 0);
  if (l.bg) {
    root.backgroundImage = `linear-gradient(rgba(15,17,21,${dim}), rgba(15,17,21,${dim})), url("${l.bg}")`;
    root.backgroundSize = 'cover';
    root.backgroundPosition = 'center center';
    root.backgroundRepeat = 'no-repeat';
    root.backgroundAttachment = 'fixed';
  } else {
    root.backgroundImage = '';
    root.backgroundSize = '';
    root.backgroundPosition = '';
    root.backgroundRepeat = '';
    root.backgroundAttachment = '';
  }
  const layer = $('#bg-layer');
  if (layer) layer.style.backgroundImage = 'none';

  localStorage.setItem(LOOK_KEY, JSON.stringify(l));
  return l;
}

applyLook(getLook());

async function shrinkImage(file, maxSide = 1920, quality = 0.85) {
  const bitmap = await createImageBitmap(file);
  const scale = Math.min(1, maxSide / Math.max(bitmap.width, bitmap.height));
  const w = Math.round(bitmap.width * scale);
  const h = Math.round(bitmap.height * scale);
  const canvas = document.createElement('canvas');
  canvas.width = w; canvas.height = h;
  canvas.getContext('2d').drawImage(bitmap, 0, 0, w, h);
  return canvas.toDataURL('image/jpeg', quality);
}

function openLookPanel() {
  const look = getLook();
  const overlay = el('div', 'modal');
  const box = el('div', 'modal-box');
  const head = el('div', 'modal-head');
  const x = el('button', 'ghost', '×');
  x.onclick = () => overlay.remove();
  head.append(el('strong', '', '外观'), x);

  const body = el('div', 'card-editor');
  const row = (label, node) => {
    const r = el('div', 'look-row');
    r.append(el('span', '', label), node);
    return r;
  };
  const save = () => applyLook(look);

  const fsIn = el('input');
  fsIn.type = 'number'; fsIn.min = '50'; fsIn.max = '200'; fsIn.step = '5';
  fsIn.style.width = '92px';
  fsIn.value = String(Math.round((look.fs || 1) * 100));
  fsIn.oninput = () => {
    const v = Number(fsIn.value);
    if (!Number.isFinite(v) || v < 50 || v > 200) return;
    look.fs = v / 100; save();
  };

  const fontSel = el('select');
  for (const [v, name] of FONT_CHOICES) {
    const o = el('option', '', name);
    o.value = v;
    if ((look.font || '') === v) o.selected = true;
    fontSel.appendChild(o);
  }
  fontSel.onchange = () => { look.font = fontSel.value; save(); };

  const alpha = el('input');
  alpha.type = 'range'; alpha.min = '35'; alpha.max = '100'; alpha.step = '5';
  alpha.value = String(Math.round((look.alpha ?? 1) * 100));
  const alphaTxt = el('span', 'look-hint', `${alpha.value}%`);
  alpha.oninput = () => { look.alpha = Number(alpha.value) / 100; alphaTxt.textContent = `${alpha.value}%`; save(); };

  const dim = el('input');
  dim.type = 'range'; dim.min = '0'; dim.max = '90'; dim.step = '5';
  dim.value = String(Math.round((look.dim ?? 0) * 100));
  const dimTxt = el('span', 'look-hint', `${dim.value}%`);
  dim.oninput = () => { look.dim = Number(dim.value) / 100; dimTxt.textContent = `${dim.value}%`; save(); };

  const bgName = el('span', 'look-hint', look.bg ? look.bg.split('/').pop() : '还没设');
  const preview = el('img');
  preview.style.cssText = 'max-width:100%;max-height:150px;border-radius:8px;border:1px solid var(--line);display:' + (look.bg ? 'block' : 'none');
  preview.onerror = () => { preview.style.display = 'none'; toast('这张背景图加载不出来'); };
  if (look.bg) preview.src = look.bg;
  const showBg = () => {
    bgName.textContent = look.bg ? look.bg.split('/').pop() : '还没设';
    if (look.bg) { preview.src = look.bg; preview.style.display = 'block'; }
    else { preview.removeAttribute('src'); preview.style.display = 'none'; }
  };
  const pick = el('button', 'ghost', '选择图片…');
  const clearBg = el('button', 'ghost', '清除背景');
  clearBg.onclick = () => { look.bg = ''; showBg(); save(); };
  const file = document.createElement('input');
  file.type = 'file';
  file.accept = 'image/*';
  file.style.display = 'none';
  file.onchange = async () => {
    const f = file.files?.[0];
    if (!f) return;
    pick.disabled = true;
    pick.textContent = '处理中…';
    try {
      const dataUrl = await shrinkImage(f);
      const r = await api.send('/api/bg', 'POST', { name: `wallpaper-${Date.now()}`, dataUrl });
      look.bg = r.url;
      showBg();
      save();
      toast('背景已换');
    } catch (e) {
      alert(`背景没设上：${e.message}`);
    } finally {
      pick.disabled = false;
      pick.textContent = '选择图片…';
      file.value = '';
    }
  };
  pick.onclick = () => file.click();

  const bgRow = el('div', 'look-row');
  const bgBtns = el('span');
  bgBtns.style.display = 'flex';
  bgBtns.style.gap = '8px';
  bgBtns.append(pick, clearBg);
  bgRow.append(el('span', '', '背景图'), (() => {
    const w = el('div');
    w.style.display = 'flex';
    w.style.flexDirection = 'column';
    w.style.gap = '6px';
    w.append(bgBtns, bgName, preview, file);
    return w;
  })());

  const reset = el('button', 'ghost', '恢复默认外观');
  reset.onclick = () => {
    look.fs = 1; look.font = ''; look.alpha = 1; look.bg = ''; look.dim = 0.35;
    look.density = 'std'; look.radius = 14; look.shadow = 'soft'; look.theme = 'dark';
    save();
    overlay.remove();
    openLookPanel();
  };

  const selFrom = (items, cur, onPick) => {
    const s = el('select');
    for (const [v, name] of items) {
      const o = el('option', '', name);
      o.value = v;
      if (String(cur) === String(v)) o.selected = true;
      s.appendChild(o);
    }
    s.onchange = () => onPick(s.value);
    return s;
  };

  const densitySel = selFrom([['tight', '紧凑'], ['std', '标准'], ['loose', '宽松']], look.density || 'std', (v) => { look.density = v; save(); });
  const radiusSel = selFrom([[8, '方正 8'], [14, '标准 14'], [20, '柔和 20']], look.radius || 14, (v) => { look.radius = Number(v); save(); });
  const shadowSel = selFrom([['none', '无'], ['soft', '轻'], ['deep', '重']], look.shadow || 'soft', (v) => { look.shadow = v; save(); });
  const themeSel = selFrom([['dark', '深色'], ['light', '浅色']], look.theme || 'dark', (v) => { look.theme = v; save(); });
  const fitBox = el('input');
  fitBox.type = 'checkbox';
  fitBox.checked = look.fit !== false;
  fitBox.onchange = () => { look.fit = fitBox.checked; save(); };

  // 开机自启：只有桌面壳能改（写 HKCU 的登录启动项）；浏览器模式下禁用
  const autoBox = el('input');
  autoBox.type = 'checkbox';
  autoBox.title = '开机时静默启动到托盘';
  const shellBridge = window.fishdeck;
  if (shellBridge && typeof shellBridge.autostartGet === 'function') {
    shellBridge.autostartGet().then((v) => { autoBox.checked = !!v; }).catch(() => {});
    autoBox.onchange = async () => {
      try {
        const r = await shellBridge.autostartSet(autoBox.checked);
        if (typeof r === 'boolean') autoBox.checked = r;
      } catch { autoBox.checked = !autoBox.checked; }
    };
  } else {
    autoBox.disabled = true;
    autoBox.title = '浏览器模式不能改开机启动，请用桌面版';
  }

  body.append(
    row('字号（%）', fsIn),
    row('字体', fontSel),
    row('密度', densitySel),
    row('圆角', radiusSel),
    row('阴影', shadowSel),
    row('主题', themeSel),
    row('开机自启（静默到托盘）', autoBox),
    row('字号跟随控件大小', fitBox),
    row('卡片不透明', (() => { const w = el('div'); w.style.display = 'flex'; w.style.gap = '10px'; w.style.alignItems = 'center'; w.append(alpha, alphaTxt); return w; })()),
    row('背景变暗', (() => { const w = el('div'); w.style.display = 'flex'; w.style.gap = '10px'; w.style.alignItems = 'center'; w.append(dim, dimTxt); return w; })()),
    bgRow,
    row('版本', el('span', 'hint', BUILD)),
    reset,
  );

  const foot = el('div', 'modal-foot');
  const done = el('button', 'primary', '完成');
  done.onclick = () => overlay.remove();
  foot.append(el('span', 'hint', '改一下就立刻生效，也都记着。'), done);
  box.append(head, body, foot);
  overlay.appendChild(box);
  overlay.onclick = (e) => { if (e.target === overlay) overlay.remove(); };
  document.body.appendChild(overlay);
}

$('#btn-look').onclick = () => openLookPanel();

(() => {
  const box = $('#search');
  if (!box) return;
  box.addEventListener('input', () => { filterQ = box.value.trim().toLowerCase(); renderBoard(); });
  box.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') { box.value = ''; filterQ = ''; renderBoard(); box.blur(); }
    if (e.key === 'Enter' && filterQ) {
      const other = (cfg.cards || []).find((c) => c.page !== pageId && matchCard(c));
      if (other) { pageId = other.page; localStorage.setItem('fishdeck.page', other.page); renderTabs(); renderBoard(); }
    }
  });
  document.addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && String(e.key).toLowerCase() === 'f') {
      e.preventDefault(); box.focus(); box.select();
    }
  });
})();

/* 整窗尺寸变了：组件的参考宽度跟着重算一次（换屏幕、改窗口大小后不留大片空白） */
let resizeTimer = 0;
window.addEventListener('resize', () => {
  clearTimeout(resizeTimer);
  resizeTimer = setTimeout(() => {
    applyUiZoom();
    renderBoard();
  }, 600);
});

/* ---------------- 配置备份 / 还原 ---------------- */

$('#btn-backup').onclick = openBackups;
$('#backup-close').onclick = $('#backup-cancel').onclick = () => $('#backup-modal').classList.add('hidden');

$('#backup-export').onclick = async () => {
  try {
    const r = await fetch('/api/export');
    if (!r.ok) throw new Error(await r.text());
    const blob = await r.blob();
    const a = el('a');
    a.href = URL.createObjectURL(blob);
    a.download = `fishdeck-${new Date().toISOString().slice(0, 10)}.json`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 5000);
    $('#backup-msg').textContent = '已导出到下载文件夹。';
  } catch (e) {
    $('#backup-msg').textContent = `导出失败：${e.message}`;
  }
};

$('#backup-import').onclick = () => $('#import-file').click();
$('#import-file').onchange = async (ev) => {
  const f = ev.target.files?.[0];
  ev.target.value = '';
  if (!f) return;
  const txt = await f.text();
  let parsed;
  try { parsed = JSON.parse(txt); } catch { $('#backup-msg').textContent = '不是合法 JSON，没动配置。'; return; }
  const cfgIn = parsed.config || parsed;
  const n = Array.isArray(cfgIn?.cards) ? cfgIn.cards.length : 0;
  if (!confirm(`导入这份配置？\n${f.name}\n卡片 ${n} 张、页 ${cfgIn?.pages?.length ?? 0} 个\n（会先把当前配置存一份备份）`)) return;
  try {
    const r = await api.send('/api/import', 'POST', { config: cfgIn });
    $('#backup-modal').classList.add('hidden');
    await load();
    renderTabs();
    toast(`已导入：${r.pages} 页 / ${r.cards} 张卡`);
  } catch (e) {
    $('#backup-msg').textContent = `导入失败：${e.message}`;
  }
};

/* ---------------- 执行历史 ---------------- */

$('#history-close').onclick = $('#history-ok').onclick = () => $('#history-modal').classList.add('hidden');

async function openCardHistory(card) {
  $('#history-modal').classList.remove('hidden');
  $('#history-title').textContent = `执行历史 · ${card.title}`;
  $('#history-msg').textContent = '只列这张卡最近 20 次执行。';
  const box = $('#history-items');
  box.textContent = '读取中…';
  $('#history-clear').onclick = async () => {
    delete card.lastResult;
    await save();
    $('#history-modal').classList.add('hidden');
    renderBoard();
    toast('失败标记已清');
  };
  try {
    const r = await api.get(`/api/cardlogs?card=${encodeURIComponent(card.id)}&n=20`);
    box.textContent = '';
    if (!r.items.length) { box.textContent = '这张卡还没有执行记录。'; return; }
    for (const it of r.items) {
      const when = new Date(it.t).toLocaleString('zh-CN', { hour12: false });
      const ok = it.exitCode === 0 ? '✓' : '✗';
      const row = el('div', 'file-item hist-row');
      row.style.cssText = 'cursor:default;display:block;white-space:pre-wrap';
      row.textContent = `${ok} ${when}　exit=${it.exitCode}　${it.ms}ms　${it.label || ''}\n${it.tail || ''}`;
      if (it.exitCode !== 0) row.classList.add('bad');
      box.appendChild(row);
    }
  } catch (e) {
    box.textContent = `读取失败：${e.message}`;
  }
}

async function exportTaskRun(runId) {
  try {
    const r = await api.get(`/api/runs/${encodeURIComponent(runId)}/export`);
    const blob = new Blob([JSON.stringify(r, null, 2)], { type: 'application/json' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `fishdeck-task-${runId}.json`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 3000);
    toast('任务记录已导出', 2000);
  } catch (e) {
    toast(`导出失败：${e.message}`, 4000);
  }
}

async function replayTaskRun(card, runId) {
  let r;
  try {
    r = await api.send(`/api/runs/${encodeURIComponent(runId)}/replay`, 'POST', {});
  } catch (e) {
    if (/danger|confirm/i.test(String(e.message || ''))) {
      if (!confirm('这个任务标了 danger，确认回放？')) return null;
      try { r = await api.send(`/api/runs/${encodeURIComponent(runId)}/replay`, 'POST', { confirm: true }); }
      catch (e2) { toast(`回放失败：${e2.message}`, 4000); return null; }
    } else {
      toast(`回放失败：${e.message}`, 4000);
      return null;
    }
  }
  const state = r && r.state ? r.state : r;
  if (!r || !r.runId || !state || !state.status) { toast('回放没有返回任务', 3500); return null; }
  if (!state.runId) state.runId = r.runId;
  const cid = state.cardId || card.id;
  taskStates.set(r.runId, state);
  taskSignatures.set(r.runId, taskSignature(state));
  card.lastTask = { runId: r.runId, label: state.label || '', status: state.status, at: Date.now() };
  persistTaskConfig();
  renderBoard();
  const hit = (cfg.cards || []).find((c) => c.id === cid) || card;
  openTaskModal(hit, r.runId, state);
  if (state.status === 'running') startTaskWatch(hit.id, r.runId);
  toast('已回放为新任务', 2500);
  return r;
}

async function openTaskHistory(card) {
  const old = document.getElementById('task-history-modal');
  if (old) old.remove();
  const overlay = el('div', 'modal');
  overlay.id = 'task-history-modal';
  const box = el('div', 'modal-box wide task-box');
  const head = el('div', 'modal-head');
  head.appendChild(el('strong', '', `任务历史 · ${card.title || ''}`));
  const closeX = el('button', 'ghost', '×');
  closeX.type = 'button';
  closeX.onclick = () => overlay.remove();
  head.appendChild(closeX);
  const body = el('div', 'task-body');
  const info = el('div', 'task-history-list');
  const msg = el('div', 'hint', '读取中…');
  body.append(msg, info);
  const foot = el('div', 'modal-foot');
  const refresh = el('button', 'ghost', '刷新');
  refresh.type = 'button';
  const close = el('button', 'ghost', '关闭');
  close.type = 'button';
  close.onclick = () => overlay.remove();
  foot.append(refresh, close);
  box.append(head, body, foot);
  overlay.appendChild(box);
  overlay.onclick = (e) => { if (e.target === overlay) overlay.remove(); };
  document.body.appendChild(overlay);

  const load = async () => {
    info.textContent = '';
    msg.textContent = '读取中…';
    let r;
    try { r = await api.get(`/api/runs?cardId=${encodeURIComponent(card.id)}&n=50`); }
    catch (e) { msg.textContent = `读取失败：${e.message}`; return; }
    const items = (r && r.items) || [];
    if (!items.length) { msg.textContent = '这张卡还没有任务记录。'; return; }
    msg.textContent = `最近 ${items.length} 次任务；回放会用记录里的任务定义和参数新开一个任务，导出是 JSON 文件。`;
    for (const it of items) {
      const row = el('div', 'task-history-row');
      const main = el('div', 'task-history-main');
      const line = el('div', 'task-history-title');
      line.append(
        el('span', `task-badge ${taskStatusClass(it.status)}`, taskStatusText(it.status)),
        el('strong', '', it.label || '任务'),
        el('span', 'hint', `${new Date(it.startedAt || it.updatedAt || Date.now()).toLocaleString('zh-CN', { hour12: false })} · ${it.doneSteps}/${it.steps} 步 · ${it.artifacts} 个产物`)
      );
      main.appendChild(line);
      if (it.error) main.appendChild(el('div', 'task-error', String(it.error).slice(0, 200)));
      const actions = el('div', 'task-history-actions');
      const open = el('button', 'ghost', '打开');
      open.type = 'button';
      open.onclick = async () => { overlay.remove(); await openTaskModal(card, it.runId); };
      const replay = el('button', 'primary', '回放');
      replay.type = 'button';
      replay.title = it.replayable ? '用同一任务定义和参数重新跑一遍' : '旧记录没有保存任务定义，不能回放';
      replay.disabled = !it.replayable;
      replay.onclick = async () => { overlay.remove(); await replayTaskRun(card, it.runId); };
      const exp = el('button', 'ghost', '导出');
      exp.type = 'button';
      exp.onclick = () => exportTaskRun(it.runId);
      actions.append(open, replay, exp);
      row.append(main, actions);
      info.appendChild(row);
    }
  };
  refresh.onclick = load;
  await load();
}

async function openBackups() {
  $('#backup-modal').classList.remove('hidden');
  const box = $('#backup-items');
  box.textContent = '读取中…';
  try {
    const r = await api.get('/api/backups');
    box.textContent = '';
    if (!r.items.length) {
      box.textContent = '还没有备份——第一次保存配置后就会自动存一份。';
      return;
    }
    for (const it of r.items) {
      const when = new Date(it.at).toLocaleString('zh-CN', { hour12: false });
      const b = el('button', 'ghost file-item', `${when}　${(it.size / 1024).toFixed(1)} KB　${it.file}`);
      b.onclick = async () => {
        if (!confirm(`按这份还原？\n${it.file}\n（还原前会先把当前配置存一份）`)) return;
        try {
          await api.send('/api/restore', 'POST', { file: it.file });
          $('#backup-modal').classList.add('hidden');
          await load();
          toast('已还原');
        } catch (e) {
          $('#backup-msg').textContent = `还原失败：${e.message}`;
        }
      };
      box.appendChild(b);
    }
  } catch (e) {
    box.textContent = `读不到：${e.message}`;
  }
}

/* ---------------- 卡片 ---------------- */

function cardsOfPage() {
  return cfg.cards.filter((c) => c.page === pageId);
}

/* 搜索：卡名 / 控件标签 / 按钮文字；跨页时给出其他页的入口 */
function matchCard(card) {
  const hay = `${card.title || ''} ${(card.widgets || []).map((w) => `${w.label || ''} ${w.type || ''} ${(w.items || []).map((i) => i.label || '').join(' ')}`).join(' ')}`.toLowerCase();
  return hay.includes(filterQ);
}

function pageTitle(id) {
  const p = (cfg.pages || []).find((x) => x.id === id);
  return p ? (p.title || p.name || '未命名') : '?';
}

/* 其他页命中的卡片按页归组，渲染成「→ 页名（N）」入口 */
function renderSearchOther(others) {
  const bar = $('#search-other');
  if (!bar) return;
  bar.innerHTML = '';
  if (!filterQ || !others.length) { bar.classList.add('hidden'); return; }
  const byPage = new Map();
  others.forEach((c) => { const id = c.page; byPage.set(id, (byPage.get(id) || 0) + 1); });
  bar.classList.remove('hidden');
  bar.appendChild(el('span', 'hint', `其他页还有 ${others.length} 张：`));
  for (const [id, n] of byPage) {
    const b = el('button', 'ghost', `${pageTitle(id)}（${n}）`);
    b.onclick = () => { pageId = id; localStorage.setItem('fishdeck.page', id); renderTabs(); renderBoard(); };
    bar.appendChild(b);
  }
}

/* ---------------- 网格布局 ---------------- */
const COLS = 20;          // 横向格数（页面是 20×20，细分只做在卡片内部）
const MIN_W = 1, MIN_H = 1;
const SIZE_SPAN = { s: { gw: 5, gh: 2 }, m: { gw: 6, gh: 3 }, l: { gw: 9, gh: 4 }, f: { gw: 20, gh: 3 } };

function spanOf(card) {
  const s = SIZE_SPAN[card.size] || SIZE_SPAN.m;
  return { gw: Math.min(COLS, card.gw || s.gw), gh: Math.max(MIN_H, card.gh || s.gh) };
}

/* 找一块空位（复制卡片时用，避免两张叠在一起互相挤） */
function freeSpot(gw, gh, page) {
  const taken = (cfg.cards || []).filter((c) => c.page === page && Number.isFinite(c.gx) && Number.isFinite(c.gy));
  for (let gy = 0; gy < 200; gy++) {
    for (let gx = 0; gx + gw <= COLS; gx++) {
      const hit = taken.some((c) => !(gx + gw <= c.gx || c.gx + c.gw <= gx || gy + gh <= c.gy || c.gy + c.gh <= gy));
      if (!hit) return { gx, gy };
    }
  }
  return { gx: 0, gy: 0 };
}

function syncCell() {
  const { cell } = cellSize();
  const board = $('#board');
  if (board.style.getPropertyValue('--cell') !== `${cell}px`) board.style.setProperty('--cell', `${cell}px`);
}

function cellSize() {
  const board = $('#board');
  const gap = parseFloat(getComputedStyle(board).getPropertyValue('--gap')) || 14;
  const w = board.clientWidth || 0;
  return { cell: Math.max(30, (w - gap * (COLS - 1)) / COLS), gap };
}

/* 卡片的格子坐标：没写过的按「逐行摆」补上，摆过的顺序不动 */
function ensureLayout() {
  const list = cardsOfPage();
  const used = new Set();
  const key = (gx, gy, gw, gh) => {
    const out = [];
    for (let x = gx; x < gx + gw; x += 1) for (let y = gy; y < gy + gh; y += 1) out.push(`${x},${y}`);
    return out;
  };
  for (const c of list) {
    const { gw, gh } = spanOf(c);
    c.gw = gw; c.gh = gh;
    if (!used.size && c.gx === undefined) { /* 第一张从头开始 */ }
    if (Number.isInteger(c.gx) && Number.isInteger(c.gy)) {
      key(c.gx, c.gy, c.gw, c.gh).forEach((k) => used.add(k));
    }
  }
  for (const c of list) {
    if (Number.isInteger(c.gx) && Number.isInteger(c.gy)) continue;
    let placed = false;
    for (let gy = 0; gy < 60 && !placed; gy += 1) {
      for (let gx = 0; gx + c.gw <= COLS; gx += 1) {
        const cells = key(gx, gy, c.gw, c.gh);
        if (cells.every((k) => !used.has(k))) {
          c.gx = gx; c.gy = gy;
          cells.forEach((k) => used.add(k));
          placed = true;
          break;
        }
      }
    }
    if (!placed) { c.gx = 0; c.gy = 0; }
  }
}

function overlaps(card, gx, gy, gw, gh) {
  const cells = new Set();
  for (let x = gx; x < gx + gw; x += 1) for (let y = gy; y < gy + gh; y += 1) cells.add(`${x},${y}`);
  return cardsOfPage().some((c) => {
    if (c.id === card.id) return false;
    for (let x = c.gx; x < c.gx + c.gw; x += 1) for (let y = c.gy; y < c.gy + c.gh; y += 1) {
      if (cells.has(`${x},${y}`)) return true;
    }
    return false;
  });
}

/* 放不下就整张往下挪，直到空出来 */
function settle(card) {
  let guard = 0;
  while (overlaps(card, card.gx, card.gy, card.gw, card.gh) && guard < 80) {
    card.gy += 1;
    guard += 1;
  }
}

function applyGrid(node, card) {
  node.style.gridColumn = `${card.gx + 1} / span ${card.gw}`;
  node.style.gridRow = `${card.gy + 1} / span ${card.gh}`;
}

/* 拖拽改位置：用指针事件，落到最近的格子 */
function startMove(card, node, e, opts = {}) {
  if (e.button !== 0) return;
  if (card.locked && !opts.force) { toast('这张卡锁住了，右键「解锁位置」再动', 2200); return; }
  const tag = String(e.target?.tagName || '').toLowerCase();
  if (!opts.allowButton && ['input', 'textarea', 'select', 'button', 'label'].includes(tag)) return;
  const board = $('#board');
  const br = board.getBoundingClientRect();
  const { cell, gap, padL, padT } = cellSize();
  const grabX = e.clientX - node.getBoundingClientRect().left;
  const grabY = e.clientY - node.getBoundingClientRect().top;
  const startGx = card.gx, startGy = card.gy;
  let moved = false;
  const snapBefore = layoutSnap();
  const ghost = (() => {
    let g = document.getElementById('ghost');
    if (!g) { g = document.createElement('div'); g.id = 'ghost'; g.className = 'ghost-cell'; }
    g.style.display = 'block';
    if (g.parentElement !== board) board.appendChild(g);
    return g;
  })();
  const onMove = (ev) => {
    const gx = Math.round((ev.clientX - grabX - br.left) / UI_ZOOM / (cell + gap));
    const gy = Math.round((ev.clientY - grabY - br.top) / UI_ZOOM / (cell + gap));
    const nx = Math.max(0, Math.min(COLS - card.gw, gx));
    const ny = Math.max(0, gy);
    const el2 = document.elementFromPoint(ev.clientX, ev.clientY);
    const tab2 = el2 && el2.closest ? el2.closest('#tabs button[data-id]') : null;
    document.querySelectorAll('#tabs button.drop-page').forEach((n) => n.classList.remove('drop-page'));
    if (tab2 && tab2.dataset.id !== card.page) tab2.classList.add('drop-page');
    applyGrid(ghost, { gx: nx, gy: ny, gw: card.gw, gh: card.gh });
    if (nx === card.gx && ny === card.gy) return;
    moved = true;
    card.gx = nx; card.gy = ny;
    applyGrid(node, card);
  };
  const onUp = async (upEv) => {
    document.removeEventListener('pointermove', onMove);
    document.removeEventListener('pointerup', onUp);
    document.body.classList.remove('drag-lock');
    node.classList.remove('moving');
    ghost.style.display = 'none';
    ghost.style.display = 'none';
    document.querySelectorAll('#tabs button.drop-page').forEach((n) => n.classList.remove('drop-page'));
    if (!moved) return;
    if (UNDO_KEY[UNDO_KEY.length - 1] !== snapBefore) { UNDO_KEY.push(snapBefore); if (UNDO_KEY.length > 40) UNDO_KEY.shift(); }
    // 松手落在页签上 = 这张卡搬到那一页
    const under = upEv ? document.elementFromPoint(upEv.clientX, upEv.clientY) : null;
    const tabHit = under && under.closest ? under.closest('#tabs button[data-id]') : null;
    if (tabHit && tabHit.dataset.id && tabHit.dataset.id !== card.page) {
      const spot = await moveCardToPage(card, tabHit.dataset.id);
      if (spot) toast(`已移到「${tabHit.textContent.trim()}」第 ${spot.gy + 1} 行`, 2200);
      return;
    }
    settle(card);
    applyGrid(node, card);
    await save();
    renderBoard();
  };
  e.preventDefault();
  document.body.classList.add('drag-lock');
  document.addEventListener('pointermove', onMove);
  document.addEventListener('pointerup', onUp);
  node.classList.add('moving');
}

/* 右下角把手：拖拽改宽高（按格子吸附） */
function startResize(card, node, e) {
  if (card.locked) { toast('这张卡锁住了，右键「解锁位置」再动', 2200); return; }
  e.preventDefault(); e.stopPropagation();
  if (e.button !== 0) return;
  const board = $('#board');
  const br = board.getBoundingClientRect();
  const { cell, gap, padL, padT } = cellSize();
  const originX = e.clientX, originY = e.clientY;
  const w0 = card.gw, h0 = card.gh;
  const onMove = (ev) => {
    const gw = Math.max(MIN_W, Math.min(COLS - card.gx, w0 + Math.round((ev.clientX - originX) / UI_ZOOM / (cell + gap))));
    const gh = Math.max(MIN_H, h0 + Math.round((ev.clientY - originY) / UI_ZOOM / (cell + gap)));
    if (gw === card.gw && gh === card.gh) return;
    card.gw = gw; card.gh = gh;
    node.classList.add('resizing');
    applyGrid(node, card);
    const area = gw * gh;
    node.classList.toggle('tiny', area <= 2);
    node.classList.toggle('compact', area > 2 && area <= 6);
  };
  const onUp = async () => {
    document.removeEventListener('pointermove', onMove);
    document.removeEventListener('pointerup', onUp);
    node.classList.remove('resizing');
    settle(card);
    applyGrid(node, card);
    const bodyEl = node.querySelector('.card-body');
    if (bodyEl) fitSubItems(card);
    await save();
    renderBoard();
  };
  document.addEventListener('pointermove', onMove);
  document.addEventListener('pointerup', onUp);
}

function renderBoard() {
  stopPollers();
  syncCell();
  const board = $('#board');
  board.innerHTML = '';
  ensureLayout();
  const { cell } = cellSize();
  board.style.gridAutoRows = `${cell}px`;
  let list = cardsOfPage();
  if (filterQ) {
    list = list.filter(matchCard);
    renderSearchOther((cfg.cards || []).filter((c) => c.page !== pageId && matchCard(c)));
  } else {
    renderSearchOther([]);
  }
  const rendered = [];
  list.forEach((card, idx) => { const n = renderCard(card, idx); rendered.push([card, n]); board.appendChild(n); });
  for (const [card, n] of rendered) layoutCardSub(card, n);
  for (const cid of new Set([...inFlight.values()].map((v) => v.cardId))) paintRunning(cid);
  const hint = $('#hint');
  if (hint) hint.textContent = filterQ ? `筛出 ${list.length} 张` : '';

  if (editing) {
    const add = el('button', 'ghost');
    add.textContent = '＋ 新卡片';
    add.style.cssText = 'grid-column:1 / -1;width:100%;height:56px;padding:0;border:1px dashed var(--line);opacity:.75';
    add.onclick = (e) => addCardMenu(e);
    board.appendChild(add);
  }
}

/* ---------------- 新建卡片向导 ---------------- */

function makeTemplate(kind) {
  const status = (port) => ({ type: 'status', label: `端口 ${port}`, probe: { kind: 'port', port }, interval: 5 });
  if (kind === 'status') return [status(8080)];
  if (kind === 'toggle') {
    return [
      status(8080),
      {
        type: 'toggle', onLabel: '已启动', offLabel: '已停止', confirm: true, interval: 3,
        probe: { kind: 'port', port: 8080 },
        on: { kind: 'ps', script: 'scripts\\example-status.ps1', args: ['-Action', 'hello'], timeout: 30000 },
        off: { kind: 'ps', script: 'scripts\\example-status.ps1', args: ['-Action', 'greet'] },
      },
    ];
  }
  if (kind === 'slider') {
    return [{
      type: 'slider', label: '数值', min: 0, max: 100, step: 1, value: 50,
      binding: { kind: 'file', path: '', key: '' },
    }];
  }
  if (kind === 'form') {
    return [{
      type: 'form', submitLabel: '执行',
      fields: [{ name: 'f1', label: '参数', default: '' }],
      run: { kind: 'cmd', line: 'echo {{f1}}' },
    }];
  }
  if (kind === 'ports') return [{ type: 'ports', label: '端口', ports: [8080], interval: 5 }];
  if (kind === 'log') return [{ type: 'log', lines: 6, interval: 8 }];
  return [];
}

const TEMPLATES = [
  ['blank', '空白卡（自己加控件）'],
  ['status', '状态灯卡（盯一个端口）'],
  ['ports', '端口一览卡（一次看几个端口）'],
  ['toggle', '开关卡（起停脚本 + 端口联动）'],
  ['slider', '单取值卡（滑杆 + 写入文件）'],
  ['form', '表单卡（几个输入框 → 跑脚本）'],
  ['log', '日志卡'],
];

let templateCache = null;
let taskTemplateCache = [];
async function loadTemplates() {
  if (!templateCache) {
    try {
      const o = await api.get('/api/templates');
      templateCache = Array.isArray(o.templates) ? o.templates : [];
      taskTemplateCache = Array.isArray(o.taskTemplates) ? o.taskTemplates : [];
    } catch { templateCache = []; taskTemplateCache = []; }
  }
  return templateCache;
}

async function saveTemplateFromCard(card) {
  const name = await askText('模板名字（以后「＋ 新卡片」里会出现）', card.title);
  if (!name) return;
  const list = await loadTemplates();
  const tpl = { id: `t${Date.now()}`, name, size: card.size || 'm', widgets: JSON.parse(JSON.stringify(card.widgets || [])) };
  if (Array.isArray(card.inputs) && card.inputs.length) tpl.inputs = JSON.parse(JSON.stringify(card.inputs));
  if (card.desc) tpl.desc = card.desc;
  list.push(tpl);
  await api.send('/api/templates', 'PUT', { templates: list, taskTemplates: taskTemplateCache || [] });
  templateCache = list;
  toast(`已存成模板「${name}」`);
}

async function addCardMenu(e) {
  const saved = await loadTemplates();
  const savedItems = saved.map((t) => ({
    label: `模板：${t.name}（${(t.widgets || []).length} 个控件）`,
    run: async () => {
      const title = await askText('卡片名字', t.name);
      if (!title) return;
      const card = { id: `c${Date.now()}`, page: pageId, title, size: t.size || 'm', widgets: JSON.parse(JSON.stringify(t.widgets || [])) };
      if (Array.isArray(t.inputs) && t.inputs.length) card.inputs = JSON.parse(JSON.stringify(t.inputs));
      if (t.desc) card.desc = t.desc;
      cfg.cards.push(card);
      await save();
      renderBoard();
    },
  }));

  openMenu(e, [
    { label: '快捷方式卡…（只填地址）', run: () => addShortcutCard() },
    { label: '命令行卡…（只填命令）', run: () => addCommandCard() },
    { label: '脚本文件卡…（选个文件）', run: () => addScriptCard() },
    { sep: true },
    { label: '空白卡片', run: async () => {
      const title = await askText('卡片名字', '新卡片');
      if (!title) return;
      cfg.cards.push({ id: `c${Date.now()}`, page: pageId, title, size: 'm', desc: '', widgets: [] });
      await save();
      renderBoard();
    } },
    { sep: true },
    ...TEMPLATES.map(([kind, label]) => ({
      label,
      run: async () => {
        const title = await askText('卡片名字', kind === 'blank' ? '新卡片' : label.replace(/（.*/, ''));
        if (!title) return;
        const size = kind === 'log' || kind === 'form' ? 'l' : 'm';
        cfg.cards.push({ id: `c${Date.now()}`, page: pageId, title, size, widgets: makeTemplate(kind) });
        await save();
        renderBoard();
      },
    })),
    ...(savedItems.length ? [{ sep: true }, ...savedItems] : []),
  ]);
}

/* ---------- 页面空白处右键菜单（分三组，全部转发到已有实现） ---------- */
function arrangePage() {
  const list = cardsOfPage().slice().sort((a, b) => (a.gy - b.gy) || (a.gx - b.gx));
  let gx = 0, gy = 0, rowH = 0;
  for (const c of list) {
    const { gw, gh } = spanOf(c);
    if (gx + gw > COLS) { gx = 0; gy += rowH; rowH = 0; }
    c.gx = gx; c.gy = gy;
    gx += gw; rowH = Math.max(rowH, gh);
  }
  return list.length;
}

function toggleGridGuide(on) {
  const next = on === undefined ? !document.body.classList.contains('grid-guide') : on;
  document.body.classList.toggle('grid-guide', next);
  localStorage.setItem('fishdeck.guide', next ? '1' : '');
  if (next) {
    const { cell, gap } = cellSize();
    document.documentElement.style.setProperty('--guide-x', `${cell + gap}px`);
    document.documentElement.style.setProperty('--guide-y', `${cell + gap}px`);
  }
  toast(next ? '网格参考线：开' : '网格参考线：关', 1600);
}

function setWinSize(w, h) {
  if (!window.fishdeck || !window.fishdeck.setWindowSize) {
    const inShell = /Electron/i.test(navigator.userAgent);
    toast(inShell ? '窗口预设要重启一次桌面壳才生效' : '窗口大小只在桌面版能改，浏览器里请拖窗口', 3000);
    return;
  }
  window.fishdeck.setWindowSize(w, h).then((r) => {
    if (r && r.w) toast(`窗口 ${r.w}×${r.h}`, 1600);
  }).catch(() => toast('改窗口失败', 2200));
}
function toggleFullscreen() {
  if (!window.fishdeck || !window.fishdeck.toggleFullscreen) { toast('全屏只在桌面版可用', 2000); return; }
  window.fishdeck.toggleFullscreen();
}

function boardBlankMenu() {
  const board = $('#board');
  board.addEventListener('contextmenu', (e) => {
    if (e.target.closest('.card')) return;           // 卡片里的右键归卡片
    e.preventDefault();
    openMenu(e, [
      { label: '添加卡片…', run: () => addCardMenu(e) },
      { label: '整理布局（当前页按顺序铺开）', run: async () => {
        pushUndo();
        const n = arrangePage();
        await save(); renderBoard();
        toast(`整理好了 ${n} 张卡`, 2200);
      } },
      { label: '新建一页', run: async () => {
        const name = await askText('新页名字', `第 ${cfg.pages.length + 1} 页`);
        if (!name) return;
        const id = `p${Date.now().toString(36)}`;
        cfg.pages.push({ id, title: name });
        pageId = id;
        await save(); renderTabs(); renderBoard();
      } },
      { sep: true },
      { label: '撤销布局（Ctrl+Z）', run: () => undoLayout() },
      { label: document.body.classList.contains('editing') ? '退出编辑模式' : '进入编辑模式', run: () => $('#btn-edit').click() },
      { label: `网格参考线：${document.body.classList.contains('grid-guide') ? '开（点关）' : '关（点开）'}`, run: () => toggleGridGuide() },
      { sep: true },
      { label: '刷新页面', run: () => location.reload() },
      { label: '外观…', run: () => openLookPanel() },
      { label: '备份 / 还原…', run: () => openBackups() },
      { sep: true },
      { label: '窗口 1280×720（720p）', run: () => setWinSize(1280, 720) },
      { label: '窗口 1440×900（900p）', run: () => setWinSize(1440, 900) },
      { label: '窗口 1920×1080（1080p）', run: () => setWinSize(1920, 1080) },
      { label: '窗口 3840×2160（4K，屏幕不够会被限制）', run: () => setWinSize(3840, 2160) },
      { label: '全屏 / 退出全屏', run: () => toggleFullscreen() },
    ]);
  });
  if (localStorage.getItem('fishdeck.guide')) document.body.classList.add('grid-guide');
}

const WIDE_WIDGETS = new Set(['status', 'slider', 'form', 'text', 'image', 'video', 'web', 'weather', 'view', 'log', 'shortcuts', 'divider']);

/* 纯按钮卡：只认 1×N / N×1 这种「一条」形状。
   槽位数 x = 长边；按钮数 == x 就把卡片标题并进按钮文字，== x-1 就留标题。 */
const SUB_COLS = 12;    // 卡片内部网格列数
const SUB_ROW = parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--unit')) || 26; // 卡内行高，读 style.css 的 --unit

/* ---- 整窗倍率：窗口越小整体等比缩，0.7 封底；再小就保住格子、让页面出滚动条 ---- */
const DESIGN_W = 1440, DESIGN_H = 900, ZOOM_MIN = 0.7, ZOOM_MAX = 1.2;
let UI_ZOOM = 1;
function applyUiZoom() {
  const raw = Math.min(innerWidth / DESIGN_W, innerHeight / DESIGN_H);
  UI_ZOOM = Math.round(Math.max(ZOOM_MIN, Math.min(ZOOM_MAX, raw)) * 100) / 100;
  document.body.style.zoom = String(UI_ZOOM);
  // 到 0.7 还放不下：不再缩字，保住 20 列的格子尺寸，页面横向滚动
  document.body.classList.toggle('zoom-floor', innerWidth < DESIGN_W * ZOOM_MIN - 0.5);
}

/* 收起/展开标题：坐标一起重置，避免老数据 gh=0 展开后永远不显示 */
function setHeadShown(card, show) {
  card.hideHead = !show;
  if (!card.titleLayout) card.titleLayout = { gx: 0, gy: 0, gw: SUB_COLS, gh: show ? 1 : 0 };
  card.titleLayout.gh = show ? 1 : 0;
  if (show) { card.titleLayout.gx = 0; card.titleLayout.gy = 0; card.titleLayout.gw = SUB_COLS; }
  clampSubLayout(card);
}

/* 给标题和每个控件补 gx/gy/gw/gh（只补一次，之后由拖动/拉伸改） */
function ensureSubLayout(card) {
  const wide = (w) => WIDE_WIDGETS.has(w.type);
  if (!card.titleLayout) card.titleLayout = { gx: 0, gy: 0, gw: SUB_COLS, gh: card.hideHead ? 0 : 1 };
  const placed = [];
  const titleGh = !card.hideHead && card.titleLayout.gh > 0 ? card.titleLayout.gh : 0;
  if (titleGh) placed.push({ gx: 0, gy: card.titleLayout.gy || 0, gw: SUB_COLS, gh: titleGh });
  const hits = (r) => placed.some((o) => r.gx < o.gx + o.gw && r.gx + r.gw > o.gx && r.gy < o.gy + o.gh && r.gy + r.gh > o.gy);
  const startRow = titleGh ? Math.max(...placed.map((o) => o.gy + o.gh)) : 0;
  for (const w of card.widgets || []) {
    if (Number.isFinite(w.gx) && Number.isFinite(w.gy) && Number.isFinite(w.gw) && Number.isFinite(w.gh)) {
      placed.push({ gx: w.gx, gy: w.gy, gw: w.gw, gh: w.gh });
      continue;
    }
    const gw = wide(w) ? SUB_COLS : Math.ceil(SUB_COLS / 2);
    const gh = (w.type === 'image' || w.type === 'video') ? 6 : (w.type === 'web' || w.type === 'weather' || w.type === 'view') ? 8 : w.type === 'log' ? 3 : 1;
    // 从标题下面往下找第一个放得下的空位：同一行右边放得下就并排，放不下才换行
    let put = null;
    for (let y = startRow; y < startRow + 400 && !put; y++) {
      for (let x = 0; x + gw <= SUB_COLS; x++) {
        const r = { gx: x, gy: y, gw, gh };
        if (!hits(r)) { put = r; break; }
      }
    }
    if (!put) put = { gx: 0, gy: startRow, gw, gh };
    w.gx = put.gx; w.gy = put.gy; w.gw = put.gw; w.gh = put.gh;
    placed.push(put);
  }
}

/* 子卡几何：按卡片当前可用宽度折算；卡片改大小拖动过程中不重排，松手渲染时组件再等比跟随 */
function fitFont(pxW) {
  const v = 10 + (pxW - 100) / 55;
  return Math.round(Math.max(10, Math.min(18, v)) * 2) / 2;
}
function fitTitleFont(pxW) {
  const v = 12 + (pxW - 160) / 90;
  return Math.round(Math.max(12, Math.min(22, v)) * 2) / 2;
}
function placePx(node, x, y, w, h, autoW, font) {
  node.style.setProperty('--x', `${Math.round(x + 2)}px`);
  node.style.setProperty('--y', `${Math.round(y + 2)}px`);
  node.style.setProperty('--w', autoW ? 'auto' : `${Math.max(8, Math.round(w - 4))}px`);
  // 标题的 CSS 写死了 width:auto，光给 --w 拉不动，这里直接把宽度落到 inline
  node.style.width = autoW ? '' : `${Math.max(8, Math.round(w - 4))}px`;
  node.style.setProperty('--h', `${Math.max(14, Math.round(h - 4))}px`);
  node.style.setProperty('--fit', `${font || fitFont(w)}px`);
}
/* 拖动时的实时预览：网格坐标 → 像素，跟最终摆法同一套算法 */
function placeRect(card, node, rect, availW) {
  const unit = (availW > 20 ? availW : 320) / SUB_COLS;
  const r = rect || {};
  placePx(node, (r.gx || 0) * unit, (r.gy || 0) * SUB_ROW, (r.gw || 1) * unit, Math.max(1, r.gh) * SUB_ROW, false);
}
/* 摆一张卡里的所有子卡：宽度永远按当前卡宽折算，不横向溢出、也不换行堆叠 */
function layoutCardSub(card, node) {
  const body = node.querySelector('.card-body');
  const items = node._subItems || [];
  if (!body || !items.length) return;
  const availW = body.clientWidth;
  if (availW < 20) return;
  const unit = availW / SUB_COLS;
  const sorted = items.slice().sort((a, b) => ((a.rect.gy || 0) - (b.rect.gy || 0)) || ((a.rect.gx || 0) - (b.rect.gx || 0)));
  for (const it of sorted) {
    const r = it.rect || {};
    const title = it.kind === 'title';
    placePx(it.node, (r.gx || 0) * unit, (r.gy || 0) * SUB_ROW, (r.gw || 1) * unit, Math.max(1, r.gh) * SUB_ROW, title && !card.titleFreeW,
      title ? fitTitleFont(availW) : undefined);
  }
  // 先关掉横滚（否则横滚条会占走 6px 高度，让竖向溢出判断虚高）
  body.style.overflowX = 'hidden';
  const over = body.scrollHeight - body.clientHeight;
  // 卡片底部内边距还能兜住时（且下面没有结果栏等占位兄弟，右下角把手不算），让内容画到内边距里，不冒滚动条
  let sib = body.nextElementSibling;
  let hasBelow = false;
  while (sib) { if (!sib.classList.contains('resize')) { hasBelow = true; break; } sib = sib.nextElementSibling; }
  const padBottom = hasBelow ? 0 : (parseFloat(getComputedStyle(node).paddingBottom) || 0);
  if (over > padBottom + 6) {
    body.style.overflowX = 'hidden';
    body.style.overflowY = 'auto';
  } else if (over > 0 && padBottom > 0) {
    body.style.overflowX = 'clip';
    body.style.overflowY = 'visible';
  } else {
    body.style.overflowX = 'hidden';
    body.style.overflowY = 'hidden';
  }
}

/* 卡片改大小以后重排控件：横向夹回 12 列，压到别人就往下让，卡片不够高时由 body 滚动 */
function clampSubLayout(card) {
  const items = [];
  if (card.titleLayout && !card.hideHead) items.push(card.titleLayout);
  for (const w of card.widgets || []) items.push(w);
  items.sort((a, b) => ((a.gy || 0) - (b.gy || 0)) || ((a.gx || 0) - (b.gx || 0)));
  const placed = [];
  const hits = (r) => placed.some((o) => r.gx < o.gx + o.gw && r.gx + r.gw > o.gx && r.gy < o.gy + o.gh && r.gy + r.gh > o.gy);
  for (const it of items) {
    it.gw = Math.max(1, Math.min(it.gw || SUB_COLS, SUB_COLS));
    it.gh = Math.max(1, it.gh || 1);
    it.gx = Math.max(0, Math.min(it.gx || 0, SUB_COLS - it.gw));
    it.gy = Math.max(0, it.gy || 0);
    let guard = 0;
    while (hits(it) && guard++ < 200) it.gy += 1;
    placed.push(it);
  }
}

/* 改完尺寸调一次；返回有没有改动 */
function fitSubItems(card) {
  const snap = () => JSON.stringify([card.titleLayout, ...(card.widgets || [])].map((w) => w && [w.gx, w.gy, w.gw, w.gh]));
  const before = snap();
  clampSubLayout(card);
  return before !== snap();
}

function subRows(card) {
  let max = 1;
  for (const w of card.widgets || []) max = Math.max(max, (w.gy || 0) + (w.gh || 1));
  if (card.titleLayout && !card.hideHead) max = Math.max(max, card.titleLayout.gy + card.titleLayout.gh);
  return max;
}

const THIN = 1;   // 只有 1 格宽/高才算「细条」

function thinSlots(card) {
  const gw = Math.max(1, card.gw || 1);
  const gh = Math.max(1, card.gh || 1);
  if (gw <= THIN && gh <= THIN) return { axis: 'v', slots: 1 };          // 1×1
  if (gw <= THIN) return { axis: 'v', slots: gh };                       // 竖条：一格一槽
  if (gh <= THIN) return { axis: 'h', slots: gw };                       // 横条
  return null;
}

function buttonWall(card) {
  const ws = card.widgets || [];
  if (!ws.length) return null;
  let count = 0;
  for (const w of ws) {
    if (w.type === 'button') count += 1;
    else if (w.type === 'buttons') count += (w.items || []).length;
    else return null;
  }
  const thin = thinSlots(card);
  if (!thin || count < 1) return null;
  if (count !== thin.slots && count !== thin.slots - 1) return null;
  return { axis: thin.axis, slots: thin.slots, count, merge: count === thin.slots };
}

/* 编辑模式里拖动控件排序：松手才落地，拖动中给目标位置描边 */
let suppressClickUntil = 0;

function startWidgetDrag(card, wi, wrap, e) {
  let target = null;
  let moved = false;
  const body = wrap.parentElement;
  const onMove = (ev) => {
    const under = document.elementFromPoint(ev.clientX, ev.clientY);
    const hit = under && under.closest ? under.closest('.widget') : null;
    moved = true;
    if (hit && hit !== wrap) { if (target) target.removeAttribute('data-drop'); target = hit; hit.setAttribute('data-drop', '1'); }
  };
  const onUp = async () => {
    document.removeEventListener('pointermove', onMove);
    document.removeEventListener('pointerup', onUp);
    if (moved) suppressClickUntil = Date.now() + 400;
    if (target) {
      target.removeAttribute('data-drop');
      const to = Number(target.dataset.wi);
      if (Number.isFinite(to) && to !== wi) {
        const arr = card.widgets;
        const [it] = arr.splice(wi, 1);
        arr.splice(to, 0, it);
        await save();
      }
    }
    renderBoard();
  };
  document.addEventListener('pointermove', onMove);
  document.addEventListener('pointerup', onUp);
}

/* 控件右键：参数 / 宽度 / 结果显示 / 上下移 / 复制 / 删除 */
function widgetMenu(e, card, wi) {
  const w = card.widgets[wi];
  if (!w) return;
  const setSpan = async (v) => { if (v) w.span = v; else delete w.span; await save(); renderBoard(); };
  const setMode = async (v) => {
    if (v) w.resultMode = v; else delete w.resultMode;
    if (v === 'none') { results.delete(card.id); delete card.lastResult; }
    await save(); renderBoard();
  };
  const move = async (d) => {
    const arr = card.widgets; const j = wi + d;
    if (j < 0 || j >= arr.length) return;
    [arr[wi], arr[j]] = [arr[j], arr[wi]];
    await save(); renderBoard();
  };
  openMenu(e, [
    { label: '编辑参数…', run: () => openWidgetEditor(card, w) },
    { sep: true },
    { label: `宽度：自动${!w.span ? ' ✓' : ''}`, run: () => setSpan('') },
    { label: `宽度：半行${w.span === 'half' ? ' ✓' : ''}`, run: () => setSpan('half') },
    { label: `宽度：三分之一${w.span === 'third' ? ' ✓' : ''}`, run: () => setSpan('third') },
    { label: `宽度：整行${w.span === 'full' ? ' ✓' : ''}`, run: () => setSpan('full') },
    { sep: true },
    { label: `结果显示：跟卡片${!w.resultMode ? ' ✓' : ''}`, run: () => setMode('') },
    { label: `结果显示：卡片内${w.resultMode === 'inline' ? ' ✓' : ''}`, run: () => setMode('inline') },
    { label: `结果显示：弹窗${w.resultMode === 'popup' ? ' ✓' : ''}`, run: () => setMode('popup') },
    { label: `结果显示：不显示${w.resultMode === 'none' ? ' ✓' : ''}`, run: () => setMode('none') },
    { sep: true },
    { label: '往上挪', run: () => move(-1) },
    { label: '往下挪', run: () => move(1) },
    { label: '忘掉上次填的值', run: () => { forgetWidgetVals(card, w); renderBoard(); toast('这个控件的记忆清掉了', 2000); } },
    { label: '复制一份', run: async () => {
      card.widgets.splice(wi + 1, 0, JSON.parse(JSON.stringify(w)));
      await save(); renderBoard();
    } },
    { label: '删掉这个控件', run: async () => {
      if (!confirm('删掉这个控件？')) return;
      card.widgets.splice(wi, 1);
      await save(); renderBoard();
    } },
  ]);
}

/* 子卡：拖动换位置、右下角手柄改大小（跟页面上的卡片同一套手感） */
function attachSubItem(card, it, body) {
  const node = it.node;
  if (it.synthetic) {   // 合并摆法生成的临时子卡：只给右键菜单，不给拖拽
    node.addEventListener('contextmenu', (e) => {
      if (!editing) return;
      e.preventDefault(); e.stopPropagation();
      widgetMenu(e, card, it.wi);
    });
    return;
  }
  node.addEventListener('pointerdown', (e) => {
    if (!editing || e.button !== 0) return;
    const tag = String(e.target?.tagName || '').toLowerCase();
    if (['input', 'textarea', 'select', 'button'].includes(tag) && !e.target.classList.contains('subresize')) return;
    e.preventDefault();    // 拖的时候别把文字选中
    e.stopPropagation();   // 别让卡片也跟着拖
    startSubDrag(card, it, node, e, 'move');
  });
  node.addEventListener('click', (e) => {
    if (Date.now() < suppressClickUntil) { e.stopPropagation(); e.preventDefault(); }
  }, true);
  node.addEventListener('contextmenu', (e) => {
    if (!editing) return;
    e.preventDefault();
    e.stopPropagation();
    if (it.kind === 'title') titleMenu(e, card);
    else widgetMenu(e, card, it.wi);
  });
  if (editing) {
    node.classList.add('sub-editing');
    for (const corner of ['tl', 'tr', 'bl', 'br']) {
      const grip = el('div', `subresize ${corner}`);
      grip.title = '拖这个角改大小';
      grip.addEventListener('pointerdown', (e) => {
        e.stopPropagation();
        if (e.button !== 0) return;
        startSubDrag(card, it, node, e, 'resize', corner);
      });
      node.appendChild(grip);
    }
  }
}

function startSubDrag(card, it, node, e, mode, corner = 'br') {
  const body = node.parentElement;
  const br = body.getBoundingClientRect();
  const cw = (body.clientWidth || br.width) / SUB_COLS;
  const r0 = { ...it.rect };
  const x0 = e.clientX, y0 = e.clientY;
  let moved = false;
  const onMove = (ev) => {
    const dx = (ev.clientX - x0) / UI_ZOOM, dy = (ev.clientY - y0) / UI_ZOOM;
    if (Math.abs(dx) + Math.abs(dy) > 3) moved = true;
    if (mode === 'move') {
      // 往右拖允许越过右边界：超了就自动缩窄（拖回来会恢复），至少留 3 列
      const gx = Math.max(0, Math.min(SUB_COLS - 3, Math.round((r0.gx * cw + dx) / cw)));
      it.rect.gx = gx;
      it.rect.gw = Math.max(3, Math.min(r0.gw, SUB_COLS - gx));
      it.rect.gy = Math.max(0, Math.round((r0.gy * SUB_ROW + dy) / SUB_ROW));
    } else {
      // 四角都能拉：拖哪个角，对角就是锚点
      const dgx = Math.round(dx / cw), dgy = Math.round(dy / SUB_ROW);
      const right = r0.gx + r0.gw, bottom = r0.gy + r0.gh;
      if (corner.includes('l')) {
        const gx = Math.max(0, Math.min(right - 1, r0.gx + dgx));
        it.rect.gx = gx; it.rect.gw = right - gx;
      } else {
        it.rect.gw = Math.max(1, Math.min(SUB_COLS - r0.gx, r0.gw + dgx));
      }
      if (corner.includes('t')) {
        const gy = Math.max(0, Math.min(bottom - 1, r0.gy + dgy));
        it.rect.gy = gy; it.rect.gh = bottom - gy;
      } else {
        it.rect.gh = Math.max(1, r0.gh + dgy);
      }
      if (it.kind === 'title') card.titleFreeW = true;   // 手动拉过标题就固定宽度，不再跟着文字走
    }
    placeRect(card, node, it.rect, body.clientWidth);
  };
  const onUp = async () => {
    document.removeEventListener('pointermove', onMove);
    document.removeEventListener('pointerup', onUp);
    document.body.classList.remove('drag-lock');
    if (moved) suppressClickUntil = Date.now() + 400;
    if (moved) {
      // 只有拖动换位置才做落点换位；拉伸只改大小，不换位
      if (mode !== 'move') { clampSubLayout(card); await save(); renderBoard(); return; }
      // 拖到别人头上就换位
      const others = [];
      if (card.titleLayout && card.titleLayout !== it.rect && card.titleLayout.gh > 0) others.push(card.titleLayout);
      for (const w of card.widgets || []) if (w !== it.rect) others.push(w);
      const hit = others.find((o) => o.gx < it.rect.gx + it.rect.gw && o.gx + o.gw > it.rect.gx && o.gy < it.rect.gy + it.rect.gh && o.gy + o.gh > it.rect.gy);
      if (hit) { const t = { gx: hit.gx, gy: hit.gy }; hit.gx = r0.gx; hit.gy = r0.gy; it.rect.gx = t.gx; it.rect.gy = t.gy; }
      clampSubLayout(card);
      await save();
    }
    renderBoard();
  };
  document.body.classList.add('drag-lock');
  document.addEventListener('pointermove', onMove);
  document.addEventListener('pointerup', onUp);
}

/* 拖动标题：松手按落点算它在 body 里的序号 */
function startTitleDrag(card, head, e) {
  let target = null;
  const body = head.parentElement;
  const onMove = (ev) => {
    const under = document.elementFromPoint(ev.clientX, ev.clientY);
    const hit = under && under.closest ? under.closest('.widget') : null;
    if (target) { target.removeAttribute('data-drop'); target = null; }
    if (hit) { hit.setAttribute('data-drop', '1'); target = hit; }
  };
  const onUp = async () => {
    document.removeEventListener('pointermove', onMove);
    document.removeEventListener('pointerup', onUp);
    suppressClickUntil = Date.now() + 400;
    if (target) {
      target.removeAttribute('data-drop');
      const idx = [...body.children].indexOf(target);
      if (idx >= 0) { card.titlePos = idx; await save(); }
    }
    renderBoard();
  };
  document.addEventListener('pointermove', onMove);
  document.addEventListener('pointerup', onUp);
}

function titleMenu(e, card) {
  const setSpan = async (cols) => {
    card.titleLayout = card.titleLayout || { gx: 0, gy: 0, gh: card.hideHead ? 0 : 1 };
    if (cols) { card.titleLayout.gw = cols; card.titleFreeW = true; }
    else { card.titleLayout.gw = SUB_COLS; delete card.titleFreeW; }
    await save(); renderBoard();
  };
  const move = async (d) => {
    const max = (card.widgets || []).length;
    card.titlePos = Math.max(0, Math.min(max, (card.titlePos || 0) + d));
    await save(); renderBoard();
  };
  openMenu(e, [
    { label: '改名字…', run: async () => {
      const t = await askText('卡片名字', card.title);
      if (!t) return;
      card.title = t; await save(); renderBoard();
    } },
    { sep: true },
    { label: `宽度：跟着文字${!card.titleFreeW ? ' ✓' : ''}`, run: () => setSpan(0) },
    { label: `宽度：整行${card.titleFreeW && (card.titleLayout?.gw || SUB_COLS) >= SUB_COLS ? ' ✓' : ''}`, run: () => setSpan(SUB_COLS) },
    { label: `宽度：三分之二${card.titleFreeW && card.titleLayout?.gw === Math.round(SUB_COLS * 2 / 3) ? ' ✓' : ''}`, run: () => setSpan(Math.round(SUB_COLS * 2 / 3)) },
    { label: `宽度：半行${card.titleFreeW && card.titleLayout?.gw === Math.ceil(SUB_COLS / 2) ? ' ✓' : ''}`, run: () => setSpan(Math.ceil(SUB_COLS / 2)) },
    { label: `宽度：三分之一${card.titleFreeW && card.titleLayout?.gw === Math.round(SUB_COLS / 3) ? ' ✓' : ''}`, run: () => setSpan(Math.round(SUB_COLS / 3)) },
    { sep: true },
    { label: '往上挪', run: () => move(-1) },
    { label: '往下挪', run: () => move(1) },
    { label: `${card.hideHead ? '展开标题' : '收起标题'}`, run: async () => { setHeadShown(card, card.hideHead); await save(); renderBoard(); } },
    { sep: true },
    { label: '卡片菜单…', run: () => cardMenu(e, card) },
  ]);
}

/* 长按 400ms 进入拖动；点太快就照常点击 */
function startLongPressDrag(card, node, e) {
  if (editing || e.button !== 0) return;
  const timer = setTimeout(() => {
    node.classList.add('holding');
    suppressNextClick();
    startMove(card, node, e, { allowButton: true });
    setTimeout(() => node.classList.remove('holding'), 600);
  }, 400);
  const cancel = () => clearTimeout(timer);
  document.addEventListener('pointerup', cancel, { once: true });
  document.addEventListener('pointercancel', cancel, { once: true });
}

function suppressNextClick() {
  const kill = (ev) => { ev.stopPropagation(); ev.preventDefault(); };
  document.addEventListener('click', kill, { capture: true, once: true });
  setTimeout(() => document.removeEventListener('click', kill, { capture: true }), 900);
}

function renderCard(card, idx) {
  const node = el('div', `card ${card.size || 'm'}`);
  node.dataset.id = card.id;
  if (card.resultMode !== 'none' && card.lastResult && card.lastResult.ok === false) node.classList.add('failed');
  const area = (card.gw || 1) * (card.gh || 1);
  if (area <= 2) node.classList.add('tiny');
  else if (area <= 6) node.classList.add('compact');
  if (area <= 4) node.classList.add('mini');
  if (card.hideHead) node.classList.add('hidehead');
  if (card.schedule && card.schedule.enabled) node.classList.add('scheduled');
  const wcount = (card.widgets || []).length;
  if (card.kind !== 'shortcut' && !card.fill && wcount > 0 && wcount <= 2 && (card.gh || 0) <= 2) node.classList.add('sparse');
  applyGrid(node, card);
  node.draggable = false;
  if (card.fs > 5) { node.style.setProperty('--fs-card', `${Math.round(card.fs)}px`); node.dataset.fs = ''; } else { node.removeAttribute('data-fs'); node.style.removeProperty('--fs-card'); }

  const wall = card.kind === 'shortcut' ? null : buttonWall(card);
  const merged = !!(wall && wall.merge);
  if (wall) node.classList.add('btnwall', wall.axis === 'v' ? 'btnwall-v' : 'btnwall-h');
  if (card.fill) node.classList.add('fill');

  const head = el('div', 'card-head');
  const title = el('div', 'card-title', card.title);
  title.title = card.desc ? `${card.title}：${card.desc}` : '双击改名字';
  title.ondblclick = async (e) => {
    e.stopPropagation();
    const t = await askText('卡片名字', card.title);
    if (!t) return;
    card.title = t;
    await save();
    renderBoard();
  };
  if (card.desc) {
    const sub = el('span', 'cardsub', card.desc);
    sub.title = card.desc;
    head.append(title, sub);
  } else {
    head.append(title);
  }

  const tools = el('div', 'card-tools');   // 空壳：留着给状态灯插位，卡片上不再画 ＋⚙×
  const titleCell = !!(wall && !merged && !editing);   // 细条卡里标题本来就占一格
  if (!merged) {
    head.dataset.item = 'title';
    // 标题的拖动 / 右键菜单统一由 attachSubItem 接管，这里不再另绑（以前绑两份会双开）
  }

  if (card.kind === 'shortcut') {
    node.classList.add('shortcut');
    const tile = el('div', 'sc-tile');
    const icon = el('img', 'sc-icon');
    if (card.target) icon.src = `/api/icon?target=${encodeURIComponent(card.target)}&v=${card.iconV || ''}`;
    icon.alt = card.title;
    icon.onerror = () => { icon.replaceWith(el('div', 'sc-glyph', '▶')); };
    const name = el('div', 'sc-name', card.title);
    tile.append(icon, name);
    tile.title = card.target || '右键设置目标';
    tile.onclick = (e) => { e.stopPropagation(); launchShortcut(card); };
    node.appendChild(tile);
    return node;
  }

  ensureSubLayout(card);
  if (!(buttonWall(card) || {}).merge) clampSubLayout(card);   // 修老数据：合并过又拉开的卡，按钮会压在标题上

  const body = el('div', 'card-body');
  body.style.position = 'relative';
  body.addEventListener('contextmenu', (e) => {
    if (!editing) return;
    e.preventDefault();
    e.stopPropagation();
    addWidgetMenu(e, card);
  });

  if (!card.hideHead && card.titleLayout && card.titleLayout.gh === 0) card.titleLayout.gh = 1;
  const items = [];
  if (!merged && !card.hideHead) items.push({ kind: 'title', node: head, rect: card.titleLayout, wi: -1 });
  (card.widgets || []).forEach((w, wi) => {
    const wrap = el('div', 'widget subitem');
    wrap.appendChild(renderWidget(card, w));
    // 合并只是「临时摆法」：不改卡片数据里的坐标，卡片撑开成非细条后原样回来
    items.push({ kind: 'widget', node: wrap, rect: merged ? { gx: 0, gy: 0, gw: SUB_COLS, gh: Math.max(1, w.gh || 1) } : w, wi, synthetic: merged });
  });
  if (merged) {
    let row = 0;
    for (const it of items) { it.rect.gy = row; it.rect.gx = 0; it.rect.gw = SUB_COLS; row += Math.max(1, it.rect.gh); }
  }
  for (const it of items) {
    it.node.dataset.item = it.kind;
    if (it.kind === 'widget') it.node.dataset.wi = String(it.wi);
    attachSubItem(card, it, body);
    body.appendChild(it.node);
  }
  node._subItems = items;
  if (merged) {
    for (const b of body.querySelectorAll('button')) {
      if (b.classList.contains('imgskin')) {
        const st = b.dataset.skinLabel || '';
        b.title = st ? `${card.title} · ${st}` : card.title;
        continue;
      }
      const t = (b.textContent || '').trim();
      if (t && !t.startsWith(card.title)) b.textContent = `${card.title} ${t}`;
      b.title = t ? `${card.title} · ${t}` : card.title;
    }
  }
  node.appendChild(body);
  renderCardInputs(card, node);

  if (card.resultMode !== 'none' && card.lastResult && card.lastResult.ok === false) {
    const bar = el('button', 'failbar');
    const when = new Date(card.lastResult.at || Date.now()).toLocaleTimeString('zh-CN', { hour12: false });
    bar.textContent = `✗ 上次失败 exit=${card.lastResult.exitCode}　${when}　点我看历史`;
    bar.onclick = (e) => { e.stopPropagation(); openCardHistory(card); };
    node.appendChild(bar);
  }

  const lt = card.lastTask;
  if (lt && lt.runId) {
    const st = taskStates.get(lt.runId);
    const status = st ? st.status : lt.status;
    const bar = el('button', `taskbar ${taskStatusClass(status)}`);
    const label = lt.label && lt.label !== card.title ? ' · ' + lt.label : '';
    bar.textContent = `任务${label} · ${taskStatusText(status)} · 步骤/产物`;
    bar.title = '打开任务步骤、暂停接管与产物';
    bar.onclick = (e) => { e.stopPropagation(); openTaskModal(card, lt.runId); };
    node.appendChild(bar);
  }

  const res = card.resultMode === 'none' ? null : results.get(card.id);
  if (res) {
    // 弹窗模式：卡片里只留一行「上次结果」，点它看完整输出
    const popMode = card.resultMode === 'popup' || Boolean(card.lastResult && card.lastResult.popup);
    if (popMode) {
      const foot = el('div', 'foot popfoot');
      const lr = card.lastResult || {};
      const brief = `${res.ok ? '✓' : '✗'}${lr.label ? ' ' + lr.label : ''}${lr.ms != null ? ' ' + lr.ms + 'ms' : ''}　点开看结果`;
      foot.append(el('span', res.ok ? 'ok' : 'bad', brief));
      foot.title = '点开看完整输出';
      foot.onclick = (e) => { e.stopPropagation(); openResultModal(card); };
      node.appendChild(foot);
    } else {
      if (res.image) {
        const wrap = el('div', 'resimgwrap');
        const img = el('img', 'resimg');
        img.alt = '执行结果图片';
        img.title = '点击放大';
        img.src = imageSrcUrl(res.image, res.at || 0);
        img.onclick = (e) => { e.stopPropagation(); showImageLightbox(card, { label: '执行结果' }, res.image, '执行结果'); };
        img.onerror = () => { img.replaceWith(el('div', 'resimgbad', '结果图片加载失败')); };
        wrap.appendChild(img);
        node.appendChild(wrap);
      }
      if (res.out && res.out.split('\n').length > 1) {
        const pre = el('pre', 'cardout', res.out);
        node.appendChild(pre);
      }
      const foot = el('div', 'foot');
      foot.append(el('span', res.ok ? 'ok' : 'bad', res.text));
      node.appendChild(foot);
    }
  }

  if (card.locked) node.classList.add('locked');
  node.oncontextmenu = (e) => { e.preventDefault(); e.stopPropagation(); cardMenu(e, card); };

  // 按住卡片里的空白处就能拖（控件、按钮、输入框上不抢）
  node.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    if (e.target.closest('button, input, select, textarea, a, label, .widget, .card-head, .resize, .resimgwrap')) return;
    if (card.kind === 'shortcut' && !editing) return;   // 快捷方式卡：平常点一下是启动，编辑模式才拖
    startMove(card, node, e);
  });

  // 拖动 = 换格子位置；右下角把手 = 改大小
  head.style.cursor = 'grab';
  head.addEventListener('pointerdown', (e) => { if (editing) return; head.style.cursor = 'grabbing'; startMove(card, node, e); });
  if (merged || card.hideHead) node.addEventListener('pointerdown', (e) => {
    if (e.target.closest('button, input, select, textarea, a, label, .widget, .resize')) return;
    startLongPressDrag(card, node, e);
  });
  head.addEventListener('pointerup', () => { head.style.cursor = 'grab'; });
  const grip = el('div', 'resize');
  grip.title = '拖动改大小';
  grip.addEventListener('pointerdown', (e) => startResize(card, node, e));
  node.appendChild(grip);

  return node;
}

/* ---------------- 控件 ---------------- */

function imageSources(w) {
  return (Array.isArray(w.sources) ? w.sources : (w.src ? [w.src] : []))
    .map((s) => String(s || '').trim()).filter(Boolean);
}

function imageSrcUrl(src, rev = 0) {
  if (/^data:image\//i.test(src)) return src;
  if (/^https?:\/\//i.test(src)) {
    if (!rev) return src;
    const hashIdx = src.indexOf('#');
    const base = hashIdx >= 0 ? src.slice(0, hashIdx) : src;
    const hash = hashIdx >= 0 ? src.slice(hashIdx) : '';
    return `${base}${base.includes('?') ? '&' : '?'}_fd=${rev}${hash}`;
  }
  if (String(src).startsWith('/api/')) {
    if (!rev) return String(src);
    const s = String(src);
    const hashIdx = s.indexOf('#');
    const base = hashIdx >= 0 ? s.slice(0, hashIdx) : s;
    const hash = hashIdx >= 0 ? s.slice(hashIdx) : '';
    return `${base}${base.includes('?') ? '&' : '?'}_fd=${rev}${hash}`;
  }
  return rev ? `/api/image?path=${encodeURIComponent(src)}&r=${rev}` : `/api/image?path=${encodeURIComponent(src)}`;
}

function imageDisplayUrl(src) {
  const s = String(src || '').trim();
  if (!s) return '';
  if (/^data:image\//i.test(s) || /^https?:\/\//i.test(s) || s.startsWith('/api/')) return s;
  return `/api/image?path=${encodeURIComponent(s)}`;
}

function filenameForSave(src, meta, label) {
  if (meta && meta.filename) return String(meta.filename);
  const s = String(src || '').trim();
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\..+/, '').replace('T', '_');
  const cleanLabel = String(label || 'image').replace(/[\\/:*?"<>|\s]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 24) || 'image';
  const dm = /^data:image\/([a-z0-9.+-]+);base64,/i.exec(s);
  if (dm) {
    const ext = dm[1].toLowerCase().replace('jpeg', 'jpg').replace(/[^a-z0-9]/g, '') || 'jpg';
    return `${cleanLabel}_${stamp}.${ext}`;
  }
  try {
    const u = new URL(s, location.origin);
    const base = decodeURIComponent(u.pathname.split('/').pop() || '');
    if (/\.(png|jpe?g|gif|webp|bmp|avif)$/i.test(base)) return base;
  } catch { /* 用兜底名 */ }
  return `${cleanLabel}_${stamp}.jpg`;
}

async function saveImageToLocal(card, src, label, meta) {
  const raw = String(src || '').trim();
  if (!raw) return;
  const filename = filenameForSave(raw, meta, label);
  const ext = (filename.match(/\.([A-Za-z0-9]+)$/) || [null, 'jpg'])[1].toLowerCase();
  if (window.fishdeck && typeof window.fishdeck.saveFile === 'function') {
    let r;
    try {
      r = await window.fishdeck.saveFile({
        title: '保存图片',
        defaultPath: filename,
        filters: [{ name: `${ext.toUpperCase()} 图片`, extensions: [ext] }],
      });
    } catch (e) { toast(`保存失败：${e.message}`, 4000); return; }
    if (!r || r.canceled || !r.path) return;
    try {
      const saved = await api.send('/api/save-image', 'POST', { src: raw, dest: r.path });
      toast(`已保存：${saved.path}`, 3500);
    } catch (e) { toast(`保存失败：${e.message}`, 4000); }
    return;
  }
  const a = document.createElement('a');
  a.href = `/api/image/download?src=${encodeURIComponent(raw)}&name=${encodeURIComponent(filename)}`;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
}

/* 结果图片：从固定路径/输出里的图片地址识别 */
function stripOuterQuotes(s) {
  let t = String(s || '').trim();
  if (/^["'`].*["'`]$/.test(t)) t = t.slice(1, -1).trim();
  return t.replace(/[),;]+$/, '').trim();
}

function imageFromValue(s) {
  const t = stripOuterQuotes(s);
  if (!t || t.length > 4096 || /[\r\n]/.test(t)) return '';
  if (/^data:image\/[a-z0-9.+-]+;base64,/i.test(t)) return t;
  if (/^https?:\/\//i.test(t)) {
    try {
      const u = new URL(t);
      if (/\.(?:png|jpe?g|gif|webp|bmp|avif)$/i.test(u.pathname)) return t;
    } catch { /* 非法网址 */ }
    return '';
  }
  if (/\.(?:png|jpe?g|gif|webp|bmp|avif)$/i.test(t)) return t;
  return '';
}

function collectJsonImages(v, out, depth = 0, key = '') {
  if (depth > 8) return;
  if (typeof v === 'string') {
    let c = imageFromValue(v);
    if (!c && /^https?:\/\//i.test(stripOuterQuotes(v)) && /(^|[_-])image(?:url|_?url)?$/i.test(key)) c = stripOuterQuotes(v);
    if (c) out.push(c);
    return;
  }
  if (Array.isArray(v)) { for (const x of v) collectJsonImages(x, out, depth + 1); return; }
  if (v && typeof v === 'object') for (const [k, x] of Object.entries(v)) collectJsonImages(x, out, depth + 1, k);
}

function findImageInOutput(text) {
  const raw = String(text || '').replace(/\r\n/g, '\n').replace(/\r/g, '\n').trim();
  if (!raw) return '';
  const lines = raw.split('\n');
  // 整行 JSON（脚本输出 {"image": "..."} / {"url": "..."} / stdout 本身就是 JSON）
  for (let i = lines.length - 1; i >= 0; i--) {
    const ln = lines[i].trim();
    if (!ln.startsWith('{') && !ln.startsWith('[')) continue;
    try {
      const found = [];
      collectJsonImages(JSON.parse(ln), found);
      if (found.length) return found[found.length - 1];
    } catch { /* 不是合法 JSON，继续按行扫 */ }
  }
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i].trim();
    if (!line) continue;
    const dm = line.match(/data:image\/[a-z0-9.+-]+;base64,[A-Za-z0-9+/=]+/i);
    if (dm) return dm[0];
    const urlMatches = [];
    for (const m of line.matchAll(/https?:\/\/[^\s"'<>]+/gi)) {
      const u = m[0].replace(/[),.;}\]]+$/, '');
      try {
        if (/\.(?:png|jpe?g|gif|webp|bmp|avif)$/i.test(new URL(u).pathname)) urlMatches.push(u);
      } catch { /* 非法网址 */ }
    }
    if (urlMatches.length) return urlMatches[urlMatches.length - 1];
    const quoted = /^["'`](.+\.(?:png|jpe?g|gif|webp|bmp|avif))["'`]$/i.exec(line);
    if (quoted) return quoted[1];
    const winRe = /(?:[A-Za-z]:[\\/]|\\\\)[^\r\n"'<>|*?]+?\.(?:png|jpe?g|gif|webp|bmp|avif)(?=$|[\s"',;)\]}])/gi;
    const wins = [...line.matchAll(winRe)];
    if (wins.length) return wins[wins.length - 1][0].replace(/[),\]]+$/, '');
    const relRe = /(?:\.{0,2}[\\/])?(?:[A-Za-z0-9_.-]+[\\/])*[A-Za-z0-9_.-]+\.(?:png|jpe?g|gif|webp|bmp|avif)(?=$|[\s"',;)\]}])/gi;
    const rels = [...line.matchAll(relRe)];
    if (rels.length) return rels[rels.length - 1][0].replace(/[),\]]+$/, '');
  }
  return '';
}

function expandResultTemplate(str, values) {
  return String(str || '').replace(/\{\{\s*([\w.-]+)\s*\}\}/g, (_, k) => {
    if (!values || typeof values !== 'object') return '';
    const v = values[k];
    return v == null ? '' : String(v);
  }).trim();
}

function openImageExternal(card, src) {
  const s = String(src || '').trim();
  if (/^https?:\/\//i.test(s)) {
    window.open(s, '_blank', 'noopener');
    return;
  }
  if (/^data:image\//i.test(s)) return;
  const target = s.startsWith('/api/') ? `${location.origin}${s}` : s;
  api.send('/api/run', 'POST', { run: { kind: 'open', target }, label: '打开图片', cardId: card.id })
    .catch((e) => toast(`打不开：${e.message}`, 3500));
}

function showImageLightbox(card, w, src, label, meta) {
  const old = document.getElementById('lightbox-modal');
  if (old) old.remove();
  const overlay = el('div', 'modal');
  overlay.id = 'lightbox-modal';
  const box = el('div', 'modal-box lightbox-box');
  const head = el('div', 'modal-head');
  const title = el('strong', '', label || '图片');
  const tools = el('span', 'lightbox-tools');
  const saveBtn = el('button', 'ghost', '保存');
  saveBtn.title = '保存到本地';
  saveBtn.onclick = (e) => { e.stopPropagation(); saveImageToLocal(card, src, label, meta); };
  const openBtn = el('button', 'ghost', '用系统打开');
  openBtn.onclick = () => openImageExternal(card, src);
  const closeBtn = el('button', 'ghost', '×');
  closeBtn.onclick = () => overlay.remove();
  tools.append(saveBtn, openBtn, closeBtn);
  head.append(title, tools);
  const img = el('img', 'lightbox-img');
  img.src = imageDisplayUrl(src);
  img.alt = label || '图片';
  box.append(head, img);
  overlay.appendChild(box);
  overlay.onclick = (e) => { if (e.target === overlay) overlay.remove(); };
  document.body.appendChild(overlay);
}

function imageWidget(card, w) {
  const box = el('div', 'imgbox');
  const radius = Number(w.radius);
  if (Number.isFinite(radius) && radius >= 0) box.style.borderRadius = `${Math.min(64, radius)}px`;
  const img = el('img', 'imgpic');
  img.alt = w.label || '图片';
  const ph = el('div', 'imgph');
  const cap = el('div', 'imgcap', w.label || '');
  if (!w.label) cap.style.display = 'none';
  const tools = el('div', 'imgtools');
  const refreshBtn = el('button', 'ghost imgtool', '↻');
  refreshBtn.title = '刷新图片';
  tools.appendChild(refreshBtn);
  box.append(ph, img, cap, tools);

  const sources = imageSources(w);
  const randomMode = ['pixiv', 'picsum'].includes(String(w.random || '').trim()) ? String(w.random || '').trim() : '';
  let si = 0;
  let rev = 0;
  let loadSeq = 0;
  let current = '';
  let currentMeta = null;
  const clickMode = w.click || 'lightbox';

  const showPlaceholder = (text, bad) => {
    img.style.display = 'none';
    ph.style.display = 'flex';
    ph.classList.toggle('bad', Boolean(bad));
    ph.textContent = text;
    ph.title = current;
  };
  const load = () => {
    if (!sources.length) {
      current = '';
      currentMeta = null;
      showPlaceholder('还没有图片（编辑控件填地址）', false);
      return;
    }
    const src = sources[si % sources.length];
    const seq = ++loadSeq;
    current = src;
    currentMeta = null;
    ph.style.display = 'flex';
    ph.classList.remove('bad');
    ph.textContent = '加载中…';
    ph.title = src;
    img.style.display = '';
    img.onload = () => { if (seq === loadSeq) ph.style.display = 'none'; };
    img.onerror = () => { if (seq === loadSeq) showPlaceholder('图片加载失败，点这里重试', true); };
    img.src = imageSrcUrl(src, rev);
    if (cap) cap.textContent = w.label || '';
  };
  const loadRandom = async () => {
    const seq = ++loadSeq;
    current = '';
    currentMeta = null;
    showPlaceholder(randomMode === 'pixiv' ? '正在抽 Pixiv 图…' : '正在抽随机图…', false);
    try {
      const data = await api.get(`/api/random-image/pick?provider=${encodeURIComponent(randomMode)}`);
      if (seq !== loadSeq) return;
      current = data.url;
      currentMeta = data;
      ph.style.display = 'flex';
      ph.classList.remove('bad');
      ph.textContent = '图片加载中…';
      ph.title = data.url;
      img.style.display = '';
      img.onload = () => { if (seq === loadSeq) ph.style.display = 'none'; };
      img.onerror = () => { if (seq === loadSeq) showPlaceholder('随机图片加载失败，点这里重试', true); };
      img.src = imageSrcUrl(data.url, rev);
      if (cap) cap.textContent = w.label || data.title || '随机图片';
    } catch (e) {
      if (seq !== loadSeq) return;
      current = '';
      currentMeta = null;
      showPlaceholder('随机图片获取失败，点这里重试', true);
    }
  };
  const next = () => {
    if (randomMode) { rev += 1; loadRandom(); return; }
    if (!sources.length) return;
    if (sources.length > 1) si = (si + 1) % sources.length;
    rev += 1;
    load();
  };
  refreshBtn.onclick = (e) => { e.stopPropagation(); next(); };
  ph.onclick = (e) => {
    e.stopPropagation();
    if (!editing) next();
  };
  img.onclick = (e) => {
    e.stopPropagation();
    if (editing || !current) return;
    if (clickMode === 'open') openImageExternal(card, current);
    else if (clickMode !== 'none') showImageLightbox(card, w, current, w.label || '图片', currentMeta);
  };
  img.style.objectFit = w.fit === 'cover' ? 'cover' : w.fit === 'fill' ? 'fill' : 'contain';
  img.style.cursor = editing || clickMode === 'none' ? '' : 'pointer';

  if (randomMode) loadRandom(); else load();
  const interval = Number(w.interval);
  if (Number.isFinite(interval) && interval > 0) {
    const key = `${card.id}:image:${randomMode}:${sources.join('|')}:${w.label || ''}`;
    pollers.set(key, setInterval(next, Math.max(1000, interval * 1000)));
  }
  return box;
}

function weatherIcon(code) {
  const c = Number(code);
  const table = {
    0: ['☀️', '晴朗'], 1: ['🌤️', '大致晴朗'], 2: ['⛅', '多云'], 3: ['☁️', '阴'],
    45: ['🌫️', '有雾'], 48: ['🌫️', '雾凇'], 51: ['🌦️', '小毛毛雨'], 53: ['🌦️', '毛毛雨'],
    55: ['🌧️', '较强毛毛雨'], 56: ['🌧️', '冻毛毛雨'], 57: ['🌧️', '强冻毛毛雨'],
    61: ['🌦️', '小雨'], 63: ['🌧️', '中雨'], 65: ['🌧️', '大雨'], 66: ['🌧️', '冻雨'], 67: ['🌧️', '强冻雨'],
    71: ['🌨️', '小雪'], 73: ['🌨️', '中雪'], 75: ['❄️', '大雪'], 77: ['❄️', '雪粒'],
    80: ['🌦️', '阵雨'], 81: ['🌧️', '较强阵雨'], 82: ['⛈️', '强阵雨'], 85: ['🌨️', '阵雪'], 86: ['❄️', '强阵雪'],
    95: ['⛈️', '雷雨'], 96: ['⛈️', '雷雨伴冰雹'], 99: ['⛈️', '强雷雨伴冰雹'],
  };
  return table[c] || ['🌡️', '—'];
}

function weatherWidget(card, w) {
  const box = el('div', 'wthbox');
  const radius = Number(w.radius);
  if (Number.isFinite(radius) && radius >= 0) box.style.borderRadius = `${Math.min(64, radius)}px`;
  const city = String(w.city || '').trim();
  const head = el('div', 'wthhead');
  const cityEl = el('span', 'wthcity', w.label || city || '天气');
  const refreshBtn = el('button', 'ghost wthtool', '↻');
  refreshBtn.title = '刷新天气';
  head.append(cityEl, refreshBtn);
  const main = el('div', 'wthmain');
  const icon = el('div', 'wthicon', '…');
  const temp = el('div', 'wthtemp', '--°');
  const info = el('div', 'wthinfo');
  const cond = el('div', 'wthcond', '读取中…');
  const range = el('div', 'wthrange', '');
  info.append(cond, range);
  main.append(icon, temp, info);
  box.append(head, main);
  let seq = 0;
  const load = async () => {
    const my = ++seq;
    if (!city) {
      icon.textContent = '🌡️';
      temp.textContent = '--°';
      cond.textContent = '还没设置城市（编辑控件填写）';
      range.textContent = '';
      return;
    }
    cond.textContent = '读取中…';
    range.textContent = '';
    try {
      const d = await api.get(`/api/weather?city=${encodeURIComponent(city)}`);
      if (my !== seq) return;
      const [ico, cname] = weatherIcon(d.code);
      icon.textContent = ico;
      temp.textContent = d.temp != null ? `${Math.round(d.temp)}°` : '--°';
      cond.textContent = cname;
      const hi = d.high != null ? Math.round(d.high) : '--';
      const lo = d.low != null ? Math.round(d.low) : '--';
      range.textContent = `${hi}° / ${lo}°`;
      cityEl.textContent = w.label || d.city || city;
    } catch (e) {
      if (my !== seq) return;
      icon.textContent = '⚠️';
      temp.textContent = '--°';
      cond.textContent = '天气获取失败';
      range.textContent = '点右上角刷新重试';
    }
  };
  refreshBtn.onclick = (e) => { e.stopPropagation(); load(); };
  load();
  const key = `${card.id}:weather:${city}`;
  pollers.set(key, setInterval(load, 30 * 60 * 1000));
  return box;
}

function videoSrcUrl(src, rev = 0) {
  const s = String(src || '').trim();
  if (/^https?:\/\//i.test(s)) {
    if (!rev) return s;
    const hashIdx = s.indexOf('#');
    const base = hashIdx >= 0 ? s.slice(0, hashIdx) : s;
    const hash = hashIdx >= 0 ? s.slice(hashIdx) : '';
    return `${base}${base.includes('?') ? '&' : '?'}_fd=${rev}${hash}`;
  }
  return `/api/video?path=${encodeURIComponent(s)}${rev ? `&r=${rev}` : ''}`;
}

function openVideoExternal(card, src) {
  if (/^https?:\/\//i.test(src)) {
    window.open(src, '_blank', 'noopener');
    return;
  }
  api.send('/api/run', 'POST', { run: { kind: 'open', target: src }, label: '打开视频', cardId: card.id })
    .catch((e) => toast(`打不开：${e.message}`, 3500));
}

function showVideoLightbox(card, w, src) {
  const old = document.getElementById('lightbox-modal');
  if (old) old.remove();
  const overlay = el('div', 'modal');
  overlay.id = 'lightbox-modal';
  const box = el('div', 'modal-box lightbox-box');
  const head = el('div', 'modal-head');
  const title = el('strong', '', w.label || '视频');
  const tools = el('span', 'lightbox-tools');
  const openBtn = el('button', 'ghost', '用系统打开');
  const closeBtn = el('button', 'ghost', '×');
  const v = document.createElement('video');
  const cleanup = () => { v.pause(); overlay.remove(); };
  openBtn.onclick = () => openVideoExternal(card, src);
  closeBtn.onclick = cleanup;
  tools.append(openBtn, closeBtn);
  head.append(title, tools);
  v.className = 'lightbox-video';
  v.controls = true;
  v.playsInline = true;
  v.loop = !!w.loop;
  v.muted = !!w.muted || !!w.autoplay;
  v.src = videoSrcUrl(src, Date.now());
  v.style.objectFit = w.fit === 'cover' ? 'cover' : w.fit === 'fill' ? 'fill' : 'contain';
  v.onerror = () => toast('视频加载失败', 3000);
  box.append(head, v);
  overlay.appendChild(box);
  overlay.onclick = (e) => { if (e.target === overlay) cleanup(); };
  document.body.appendChild(overlay);
  if (w.autoplay) v.play().catch(() => {});
}

function videoWidget(card, w) {
  const box = el('div', 'vidbox');
  const radius = Number(w.radius);
  if (Number.isFinite(radius) && radius >= 0) box.style.borderRadius = `${Math.min(64, radius)}px`;
  const source = String(w.source || '').trim();
  const v = document.createElement('video');
  v.className = 'vidpic';
  v.preload = 'metadata';
  v.playsInline = true;
  v.controls = !w.noControls;
  v.loop = !!w.loop;
  v.muted = !!w.muted || !!w.autoplay;
  v.autoplay = !!w.autoplay;
  v.style.objectFit = w.fit === 'cover' ? 'cover' : w.fit === 'fill' ? 'fill' : 'contain';
  if (w.label) v.title = w.label;
  const ph = el('div', 'vidph');
  const tools = el('div', 'vidtools');
  const refreshBtn = el('button', 'ghost vidtool', '↻');
  refreshBtn.title = '重新加载视频';
  const zoomBtn = el('button', 'ghost vidtool', '⤢');
  zoomBtn.title = '放大播放';
  tools.append(refreshBtn, zoomBtn);
  box.append(ph, v, tools);

  let rev = 0;
  const showPlaceholder = (text, bad) => {
    ph.style.display = 'flex';
    ph.classList.toggle('bad', Boolean(bad));
    ph.textContent = text;
    ph.title = source;
  };
  const load = (force) => {
    if (!source) {
      v.removeAttribute('src');
      v.load();
      showPlaceholder('还没有视频（编辑控件填地址）', false);
      return;
    }
    if (force) rev += 1;
    v.pause();
    showPlaceholder('加载中…', false);
    v.onloadedmetadata = () => {
      ph.style.display = 'none';
      if (w.autoplay) v.play().catch(() => {});
    };
    v.onerror = () => showPlaceholder('视频加载失败，点这里重试', true);
    v.src = videoSrcUrl(source, rev);
    v.load();
  };
  refreshBtn.onclick = (e) => { e.stopPropagation(); load(true); };
  zoomBtn.onclick = (e) => {
    e.stopPropagation();
    if (!source) return;
    showVideoLightbox(card, w, source);
  };
  ph.onclick = (e) => { e.stopPropagation(); if (!editing && source) load(true); };
  v.ondblclick = (e) => { e.stopPropagation(); if (editing || !source) return; showVideoLightbox(card, w, source); };
  if (!v.controls) {
    v.style.cursor = 'pointer';
    v.onclick = (e) => {
      e.stopPropagation();
      if (editing || !source) return;
      if (v.paused) v.play().catch(() => {}); else v.pause();
    };
  }
  load(false);
  return box;
}

function webUrlOf(src) {
  const s = String(src || '').trim().replace(/^"(.*)"$/, '$1').replace(/^'(.*)'$/, '$1').trim();
  return /^https?:\/\//i.test(s) ? s : '';
}

function webSrcUrl(src, rev = 0) {
  const s = String(src || '');
  if (!rev) return s;
  const hashIdx = s.indexOf('#');
  const base = hashIdx >= 0 ? s.slice(0, hashIdx) : s;
  const hash = hashIdx >= 0 ? s.slice(hashIdx) : '';
  return `${base}${base.includes('?') ? '&' : '?'}_fd=${rev}${hash}`;
}

const webViews = new Set();
let lastWebView = null;

function ensureWebTabs(w) {
  const base = webUrlOf(w.url);
  const parsed = Array.isArray(w.tabs) ? w.tabs.map((t) => {
    const url = webUrlOf(t && typeof t === 'object' ? t.url : t);
    if (!url) return null;
    const out = { url };
    if (t && typeof t === 'object' && t.title) out.title = String(t.title);
    return out;
  }).filter(Boolean) : [];
  if (!parsed.length || (w.tabsBase && base && w.tabsBase !== base)) {
    w.tabs = base ? [{ url: base }] : [];
    w.tabsBase = base;
    if (!Array.isArray(w.tabs)) w.tabs = [];
    w.activeTab = 0;
  } else {
    w.tabs = parsed;
    if (base && !w.tabs.some((t) => t.url === base)) w.tabs.unshift({ url: base });
    if (!w.tabsBase) w.tabsBase = base || (w.tabs[0] && w.tabs[0].url) || '';
  }
  if (!(Number.isInteger(w.activeTab) && w.activeTab >= 0 && w.activeTab < w.tabs.length)) w.activeTab = 0;
  return w.tabs;
}

function webTabLabel(tab, fallback) {
  if (tab && tab.title) return tab.title;
  try {
    const u = new URL(tab.url);
    const p = u.pathname && u.pathname !== '/' ? u.pathname : '';
    return (u.hostname + p) || fallback || tab.url;
  } catch { return fallback || (tab && tab.url) || '网页'; }
}

function addWebTab(w, rawUrl) {
  const url = webUrlOf(rawUrl);
  if (!url) return -1;
  ensureWebTabs(w);
  let idx = w.tabs.findIndex((t) => t.url === url);
  if (idx < 0) { w.tabs.push({ url }); idx = w.tabs.length - 1; }
  w.activeTab = idx;
  return idx;
}

function closeWebTab(w, idx) {
  ensureWebTabs(w);
  if (w.tabs.length <= 1 || idx < 0 || idx >= w.tabs.length) return;
  const removed = w.tabs[idx];
  w.tabs.splice(idx, 1);
  if (w.activeTab === idx) w.activeTab = Math.min(idx, w.tabs.length - 1);
  else if (w.activeTab > idx) w.activeTab -= 1;
  if (w.tabsBase === removed.url) { w.url = w.tabs[0].url; w.tabsBase = w.url; }
}

function handleWebPopupEvent(payload) {
  const url = webUrlOf(payload && payload.url);
  if (!url) return;
  let target = lastWebView && lastWebView.alive() ? lastWebView : null;
  if (!target) {
    for (const v of webViews) { if (v && v.alive()) { target = v; break; } }
  }
  if (target) {
    target.openTab(url);
    toast('已在卡片内打开新标签', 1600);
  } else {
    api.send('/api/run', 'POST', { run: { kind: 'open', target: url }, label: '打开网页', cardId: '' })
      .catch(() => { window.open(url, '_blank', 'noopener'); });
  }
}

if (window.fishdeck && typeof window.fishdeck.onWebPopup === 'function') {
  window.fishdeck.onWebPopup((payload) => handleWebPopupEvent(payload));
}

function openWebExternal(card, src) {
  const url = webUrlOf(src);
  if (!url) return toast('网址需 http:// 或 https:// 开头', 3000);
  if (window.fishdeck) {
    api.send('/api/run', 'POST', { run: { kind: 'open', target: url }, label: '打开网页', cardId: card.id })
      .catch((e) => toast(`打不开：${e.message}`, 3500));
  } else {
    window.open(url, '_blank', 'noopener');
  }
}

async function openWebWindow(card, src) {
  const url = webUrlOf(src);
  if (!url) { toast('网址需 http:// 或 https:// 开头', 3000); return; }
  if (window.fishdeck && typeof window.fishdeck.openWebWindow === 'function') {
    try {
      const ok = await window.fishdeck.openWebWindow(url);
      if (ok) return;
    } catch (e) { console.warn('[web-window] ipc failed: ' + (e && e.message ? e.message : e)); }
    toast('独立窗口打开失败，已交给系统浏览器', 3200);
  } else {
    console.warn('[web-window] fishdeck bridge missing, fallback external');
  }
  openWebExternal(card, url);
}

const WEB_SANDBOX = 'allow-scripts allow-same-origin allow-forms allow-popups allow-popups-to-escape-sandbox allow-downloads allow-modals';

function showWebLightbox(card, w, url, cardView) {
  const realUrl = webUrlOf(url);
  if (!realUrl) return;
  let currentUrl = realUrl;
  const old = document.getElementById('lightbox-modal');
  if (old) old.remove();
  const num = (v, d) => { const n = Number(v); return Number.isFinite(n) && n > 0 ? n : d; };
  const vpW = num(w.viewportW, 1280);
  const vpH = num(w.viewportH, 800);
  let crop = {
    x: Math.max(0, Number(w.cropX) || 0),
    y: Math.max(0, Number(w.cropY) || 0),
    w: Number(w.cropW) > 0 ? Number(w.cropW) : 0,
    h: Number(w.cropH) > 0 ? Number(w.cropH) : 0,
  };
  if (!(crop.w > 0 && crop.h > 0)) crop = { x: 0, y: 0, w: 0, h: 0 };
  else {
    crop.x = Math.max(0, Math.min(vpW - 1, crop.x));
    crop.y = Math.max(0, Math.min(vpH - 1, crop.y));
    crop.w = Math.min(crop.w, vpW - crop.x);
    crop.h = Math.min(crop.h, vpH - crop.y);
  }
  const overlay = el('div', 'modal');
  overlay.id = 'lightbox-modal';
  const box = el('div', 'modal-box lightbox-box web-lightbox-box');
  const head = el('div', 'modal-head');
  const title = el('strong', '', w.label || '网页');
  const tools = el('span', 'lightbox-tools');
  const refreshBtn = el('button', 'ghost', '刷新');
  refreshBtn.title = '重新加载网页';
  const pickBtn = el('button', 'ghost', '框选取景');
  pickBtn.title = '在网页上拖动框选要截取的区域';
  const applyBtn = el('button', 'primary', '应用取景');
  applyBtn.title = '把框选区域保存到卡片';
  const clearBtn = el('button', 'ghost', '清空取景');
  const winBtn = el('button', 'ghost', '独立窗口');
  winBtn.title = '独立窗口打开（共享登录态）';
  const openBtn = el('button', 'ghost', '用浏览器打开');
  openBtn.onclick = () => openWebExternal(card, currentUrl);
  const closeBtn = el('button', 'ghost', '×');
  tools.append(refreshBtn, pickBtn, applyBtn, clearBtn, winBtn, openBtn, closeBtn);
  head.append(title, tools);
  const stage = el('div', 'web-lightbox-stage');
  const canvas = el('div', 'web-lightbox-canvas');
  const viewport = el('div', 'web-lightbox-viewport');
  viewport.style.width = `${vpW}px`;
  viewport.style.height = `${vpH}px`;
  const frame = document.createElement('iframe');
  frame.className = 'web-lightbox-frame';
  frame.setAttribute('sandbox', WEB_SANDBOX);
  frame.referrerPolicy = 'no-referrer-when-downgrade';
  frame.title = w.label || '网页';
  frame.src = webSrcUrl(currentUrl, Date.now());
  viewport.appendChild(frame);
  const lightboxApi = {
    alive: () => overlay.isConnected,
    openTab(rawUrl) {
      const next = webUrlOf(rawUrl);
      if (!next) return;
      ensureWebTabs(w);
      addWebTab(w, next);
      if (cardView && cardView.alive()) cardView.openTab(next);
      else save({ quiet: true });
      currentUrl = next;
      frame.src = webSrcUrl(currentUrl, Date.now());
    },
  };
  frame.addEventListener('focus', () => { lastWebView = lightboxApi; });
  const layer = el('div', 'web-crop-layer');
  const rect = el('div', 'web-crop-rect');
  layer.appendChild(rect);
  viewport.appendChild(layer);
  canvas.appendChild(viewport);
  const status = el('div', 'web-crop-status');
  stage.append(canvas, status);
  box.append(head, stage);
  overlay.appendChild(box);
  let picking = false;
  let drag = null;
  let ro = null;
  const drawRect = () => {
    if (crop.w > 0.5 && crop.h > 0.5) {
      rect.style.display = 'block';
      rect.style.left = `${crop.x}px`;
      rect.style.top = `${crop.y}px`;
      rect.style.width = `${crop.w}px`;
      rect.style.height = `${crop.h}px`;
    } else {
      rect.style.display = 'none';
    }
    status.textContent = picking
      ? `框选模式：在网页上拖动选择区域（视口 ${Math.round(vpW)}×${Math.round(vpH)}）`
      : (crop.w > 0.5 && crop.h > 0.5
        ? `视口 ${Math.round(vpW)}×${Math.round(vpH)} · 取景 ${Math.round(crop.w)}×${Math.round(crop.h)} @ ${Math.round(crop.x)},${Math.round(crop.y)}`
        : `视口 ${Math.round(vpW)}×${Math.round(vpH)} · 完整网页（点「框选取景」拖动选择）`);
  };
  const relayout = () => {
    const sw = stage.clientWidth;
    const sh = stage.clientHeight;
    if (!sw || !sh) return;
    const pad = 10;
    const scale = Math.max(0.05, Math.min((sw - pad * 2) / vpW, (sh - pad * 2) / vpH));
    canvas.style.width = `${Math.round(vpW * scale)}px`;
    canvas.style.height = `${Math.round(vpH * scale)}px`;
    viewport.style.transform = `scale(${scale})`;
    drawRect();
  };
  const pointOf = (e) => {
    const r = viewport.getBoundingClientRect();
    const sx = r.width / vpW || 1;
    const sy = r.height / vpH || 1;
    return {
      x: Math.max(0, Math.min(vpW, (e.clientX - r.left) / sx)),
      y: Math.max(0, Math.min(vpH, (e.clientY - r.top) / sy)),
    };
  };
  layer.addEventListener('pointerdown', (e) => {
    if (!picking || e.button !== 0) return;
    e.preventDefault();
    try { layer.setPointerCapture(e.pointerId); } catch { /* ignore */ }
    drag = pointOf(e);
    crop = { x: drag.x, y: drag.y, w: 0, h: 0 };
    drawRect();
  });
  layer.addEventListener('pointermove', (e) => {
    if (!drag) return;
    const p = pointOf(e);
    crop = {
      x: Math.min(drag.x, p.x), y: Math.min(drag.y, p.y),
      w: Math.abs(p.x - drag.x), h: Math.abs(p.y - drag.y),
    };
    drawRect();
  });
  const endDrag = () => {
    if (!drag) return;
    drag = null;
    if (crop.w < 4 || crop.h < 4) { crop = { x: 0, y: 0, w: 0, h: 0 }; }
    drawRect();
  };
  layer.addEventListener('pointerup', endDrag);
  layer.addEventListener('pointercancel', endDrag);
  pickBtn.onclick = () => {
    picking = !picking;
    pickBtn.classList.toggle('primary', picking);
    pickBtn.classList.toggle('ghost', !picking);
    pickBtn.textContent = picking ? '结束框选' : '框选取景';
    layer.classList.toggle('active', picking);
    drawRect();
  };
  refreshBtn.onclick = () => {
    frame.src = webSrcUrl(currentUrl, Date.now());
    toast('已刷新网页', 1200);
  };
  winBtn.onclick = () => openWebWindow(card, currentUrl);
  openBtn.onclick = () => openWebExternal(card, currentUrl);
  applyBtn.onclick = async () => {
    if (!(crop.w >= 4 && crop.h >= 4)) { toast('先在网页上框选一块区域', 3000); return; }
    w.viewportW = vpW;
    w.viewportH = vpH;
    w.cropX = Math.round(crop.x);
    w.cropY = Math.round(crop.y);
    w.cropW = Math.round(crop.w);
    w.cropH = Math.round(crop.h);
    try {
      await save();
      renderBoard();
      toast(`已保存取景：${w.cropW}×${w.cropH} @ ${w.cropX},${w.cropY}`, 3000);
    } catch (e) { toast(`保存取景失败：${e.message}`, 4000); }
  };
  clearBtn.onclick = async () => {
    crop = { x: 0, y: 0, w: 0, h: 0 };
    delete w.cropX; delete w.cropY; delete w.cropW; delete w.cropH;
    drawRect();
    try {
      await save();
      renderBoard();
      toast('已清空取景', 2200);
    } catch (e) { toast(`保存失败：${e.message}`, 3500); }
  };
  const closeOverlay = () => {
    if (ro) { try { ro.disconnect(); } catch { /* ignore */ } }
    window.removeEventListener('resize', relayout);
    overlay.remove();
  };
  closeBtn.onclick = closeOverlay;
  overlay.onclick = (e) => { if (e.target === overlay) closeOverlay(); };
  document.body.appendChild(overlay);
  if (window.ResizeObserver) {
    ro = new ResizeObserver(() => relayout());
    ro.observe(stage);
  }
  window.addEventListener('resize', relayout);
  requestAnimationFrame(relayout);
  setTimeout(relayout, 50);
  drawRect();
}

function viewWidget(card, w) {
  const v = String(w.view || 'web');
  if (v === 'image') return imageWidget(card, { ...w, type: 'image' });
  if (v === 'video') return videoWidget(card, { ...w, type: 'video' });
  if (v === 'text') return el('div', 'label', String(w.text || w.label || ''));
  return webWidget(card, w);
}

function webWidget(card, w) {
  const box = el('div', 'webbox');
  const radius = Number(w.radius);
  if (Number.isFinite(radius) && radius >= 0) box.style.borderRadius = `${Math.min(64, radius)}px`;
  const rawUrl = String(w.url || '').trim();
  ensureWebTabs(w);
  let activeIdx = w.activeTab;
  let currentUrl = (w.tabs[activeIdx] && w.tabs[activeIdx].url) || '';
  const num = (v, d) => { const n = Number(v); return Number.isFinite(n) ? n : d; };
  const vpW = num(w.viewportW, 1280) > 0 ? num(w.viewportW, 1280) : 1280;
  const vpH = num(w.viewportH, 800) > 0 ? num(w.viewportH, 800) : 800;
  const cropW = num(w.cropW, 0);
  const cropH = num(w.cropH, 0);
  const hasCrop = cropW > 0 && cropH > 0;
  const cropX = Math.max(0, num(w.cropX, 0));
  const cropY = Math.max(0, num(w.cropY, 0));
  const fit = ['contain', 'cover', 'fill'].includes(w.fit) ? w.fit : 'contain';
  if (hasCrop) box.classList.add('cropped');
  const head = el('div', 'webhead');
  const title = el('span', 'webtitle', w.label || currentUrl || '网页');
  title.title = currentUrl || rawUrl || '网页';
  const tools = el('span', 'webtools');
  const refreshBtn = el('button', 'ghost webtool', '↻');
  refreshBtn.title = '刷新网页';
  const winBtn = el('button', 'ghost webtool', '独立窗口');
  winBtn.title = '独立窗口打开（共享登录态）';
  const openBtn = el('button', 'ghost webtool', '浏览器');
  openBtn.title = '用系统浏览器打开';
  const zoomBtn = el('button', 'ghost webtool', '⤢');
  zoomBtn.title = '放大显示';
  tools.append(refreshBtn, winBtn, openBtn, zoomBtn);
  head.append(title, tools);
  const tabBar = el('div', 'webtabs');
  const stage = el('div', 'webstage');
  const ph = el('div', 'webph');
  const clip = el('div', 'webclip');
  const frame = document.createElement('iframe');
  frame.className = 'webframe';
  frame.setAttribute('sandbox', WEB_SANDBOX);
  frame.referrerPolicy = 'no-referrer-when-downgrade';
  frame.title = w.label || '网页';
  clip.appendChild(frame);
  stage.append(ph, clip);
  box.append(head, tabBar, stage);

  const applyLayout = () => {
    if (!hasCrop) {
      clip.style.left = '0';
      clip.style.top = '0';
      clip.style.width = '100%';
      clip.style.height = '100%';
      clip.style.transform = 'none';
      frame.style.left = '0';
      frame.style.top = '0';
      frame.style.width = '100%';
      frame.style.height = '100%';
      return;
    }
    const sw = stage.clientWidth;
    const sh = stage.clientHeight;
    if (!sw || !sh) return;
    clip.style.width = `${cropW}px`;
    clip.style.height = `${cropH}px`;
    frame.style.left = `${-cropX}px`;
    frame.style.top = `${-cropY}px`;
    frame.style.width = `${vpW}px`;
    frame.style.height = `${vpH}px`;
    const sx = sw / cropW;
    const sy = sh / cropH;
    let kx;
    let ky;
    if (fit === 'fill') {
      kx = sx; ky = sy;
    } else if (fit === 'cover') {
      const k = Math.max(sx, sy);
      kx = k; ky = k;
    } else {
      const k = Math.min(sx, sy);
      kx = k; ky = k;
    }
    const left = (sw - cropW * kx) / 2;
    const top = (sh - cropH * ky) / 2;
    clip.style.transform = `translate(${left}px, ${top}px) scale(${kx}, ${ky})`;
  };
  applyLayout();
  if (hasCrop) {
    if (window.ResizeObserver) {
      const ro = new ResizeObserver(() => {
        if (!box.isConnected) { ro.disconnect(); return; }
        applyLayout();
      });
      ro.observe(stage);
    } else {
      window.addEventListener('resize', applyLayout);
    }
  }

  let rev = 0;
  let loadTimer = 0;
  const clearLoadTimer = () => { if (loadTimer) { clearTimeout(loadTimer); loadTimer = 0; } };
  const showPlaceholder = (text, bad) => {
    ph.style.display = 'flex';
    ph.classList.toggle('bad', Boolean(bad));
    ph.textContent = text;
    ph.title = currentUrl || rawUrl;
  };
  const load = (force) => {
    clearLoadTimer();
    if (force) rev += 1;
    const url = currentUrl;
    if (!url) {
      frame.style.display = 'none';
      showPlaceholder(rawUrl ? '网址需 http:// 或 https:// 开头' : '还没有网页（编辑控件填网址）', Boolean(rawUrl));
      return;
    }
    frame.style.display = '';
    showPlaceholder('加载中…', false);
    frame.onload = () => {
      clearLoadTimer();
      if (frame.getAttribute('src')) ph.style.display = 'none';
    };
    frame.onerror = () => {
      clearLoadTimer();
      showPlaceholder('网页加载失败，点这里重试（也可点右上角「浏览器」打开）', true);
    };
    frame.src = webSrcUrl(url, rev);
    loadTimer = setTimeout(() => {
      if (!box.isConnected || frame.style.display === 'none' || !frame.getAttribute('src')) return;
      loadTimer = 0;
      // 有些站点第三方资源慢，load 事件可能迟迟不触发；先把已渲染的 iframe 露出来，别让遮罩一直挡着
      ph.style.display = 'none';
    }, 3000);
  };
  function paintTabs() {
    tabBar.innerHTML = '';
    w.tabs.forEach((tab, i) => {
      const t = el('button', 'webtab' + (i === activeIdx ? ' active' : ''));
      t.type = 'button';
      t.title = tab.url;
      t.appendChild(el('span', 'webtab-label', webTabLabel(tab, w.label)));
      if (w.tabs.length > 1) {
        const x = el('span', 'webtab-close', '×');
        x.title = '关闭标签';
        x.onclick = (e) => { e.stopPropagation(); closeTab(i); };
        t.appendChild(x);
      }
      t.onclick = (e) => { e.stopPropagation(); switchTo(i); };
      tabBar.appendChild(t);
    });
    const add = el('button', 'webtab-add', '＋');
    add.type = 'button';
    add.title = '新标签页';
    add.onclick = async (e) => {
      e.stopPropagation();
      const v = await askText('新标签页网址', 'https://');
      if (v && v.trim()) openTab(v.trim());
    };
    tabBar.appendChild(add);
  }
  function switchTo(i) {
    if (i < 0 || i >= w.tabs.length) return;
    activeIdx = i;
    w.activeTab = i;
    currentUrl = w.tabs[i].url;
    paintTabs();
    load(true);
    save({ quiet: true });
  }
  function openTab(raw) {
    const idx = addWebTab(w, raw);
    if (idx < 0) return;
    activeIdx = w.activeTab;
    currentUrl = w.tabs[activeIdx].url;
    paintTabs();
    load(true);
    save({ quiet: true });
  }
  function closeTab(i) {
    closeWebTab(w, i);
    activeIdx = w.activeTab;
    currentUrl = (w.tabs[activeIdx] && w.tabs[activeIdx].url) || '';
    paintTabs();
    load(true);
    save({ quiet: true });
  }
  const viewApi = { alive: () => box.isConnected, openTab };
  webViews.add(viewApi);
  frame.addEventListener('focus', () => { lastWebView = viewApi; });

  refreshBtn.onclick = (e) => { e.stopPropagation(); load(true); };
  winBtn.onclick = (e) => { e.stopPropagation(); openWebWindow(card, currentUrl); };
  openBtn.onclick = (e) => { e.stopPropagation(); openWebExternal(card, currentUrl); };
  zoomBtn.onclick = (e) => { e.stopPropagation(); if (currentUrl) showWebLightbox(card, w, currentUrl, viewApi); };
  ph.onclick = (e) => { e.stopPropagation(); if (!editing && currentUrl) load(true); };
  paintTabs();
  load(false);
  return box;
}

function renderWidget(card, w) {
  switch (w.type) {
    case 'status': return statusWidget(card, w);
    case 'ports': return portsWidget(card, w);
    case 'toggle': return toggleWidget(card, w);
    case 'button': return buttonWidget(card, w);
    case 'buttons': {
      const row = el('div', 'row');
      for (const b of w.items || []) row.appendChild(buttonEl(card, b.label, b.run, { ...b, resultMode: b.resultMode || w.resultMode, resultImage: b.resultImage || w.resultImage }));
      return row;
    }
    case 'shortcuts': return shortcutsWidget(card, w);
    case 'radio': return radioWidget(card, w);
    case 'slider': return sliderWidget(card, w);
    case 'form': return formWidget(card, w);
    case 'text': return textWidget(card, w);
    case 'image': return imageWidget(card, w);
    case 'video': return videoWidget(card, w);
    case 'web': return webWidget(card, w);
    case 'view': return viewWidget(card, w);
    case 'weather': return weatherWidget(card, w);
    case 'log': return logWidget(card, w);
    case 'divider': { const d = el('div', 'label', w.label || ''); d.style.marginTop = '2px'; return d; }
    default: return el('div', 'label', `未知控件 ${w.type}`);
  }
}

function shortcutSpec(it) {
  const target = String(it.target || '').trim().replace(/^"(.*)"$/, '$1').replace(/^'(.*)'$/, '$1').trim();
  if (!target) throw new Error('没填目标');
  const args = String(it.args || '').split(/\s+/).filter(Boolean);
  const ext = (target.split('.').pop() || '').toLowerCase();
  const spec = { show: Boolean(it.show), timeout: Number(it.timeout || 600000) };
  if (ext === 'ps1') return { ...spec, kind: 'ps', script: target, args };
  if (ext === 'py') return { ...spec, kind: 'py', script: target, args };
  // 其余一律「打开」：文件夹 / lnk / exe / 网址 / 任意文件
  return { ...spec, kind: 'open', target: [target, ...args].filter(Boolean).join(' ') };
}

function shortcutsWidget(card, w) {
  const box = el('div', 'sclist');
  const items = w.items || (w.items = []);
  const paint = () => {
    box.innerHTML = '';
    if (!items.length) {
      box.appendChild(el('div', 'hint', editing ? '还没有快捷方式，点下面的「＋ 快捷方式」加一条' : '没有快捷方式'));
    }
    for (const [i, it] of items.entries()) {
      const row = el('div', 'scrow');
      const name = el('span', 'scname', it.name || it.target || '未命名');
      name.title = [it.target, it.args].filter(Boolean).join(' ');
      const go = el('button', 'ghost scgo', '▶');
      go.onclick = () => {
        let spec;
        try { spec = shortcutSpec(it); } catch (e) { toast(`✗ ${e.message}`, 3500); return; }
        doRun(card, spec, null, it.name || '运行', { resultMode: w.resultMode, resultImage: w.resultImage });
      };
      row.append(name, go);
      if (editing) {
        const editBtn = el('button', 'ghost', '✎');
        editBtn.onclick = () => editShortcut(items, i, paint);
        const delBtn = el('button', 'ghost danger', '✕');
        delBtn.onclick = async () => {
          if (!confirm(`删掉「${it.name || it.target}」？`)) return;
          items.splice(i, 1);
          await save(); renderBoard();
        };
        row.append(editBtn, delBtn);
      }
      box.appendChild(row);
    }
    if (editing) {
      const add = el('button', 'ghost', '＋ 快捷方式');
      add.onclick = () => addShortcut(items, paint);
      box.appendChild(add);
    }
  };
  paint();
  return box;
}

async function askShortcut(it = {}) {
  const name = await askText('名字（卡片上显示）', it.name || '');
  if (name === null) return null;
  const rawTarget = await askText('目标路径（.ps1 / .py / .bat / .exe / 文件夹 / 网址；带空格也不用加引号）', it.target || '');
  if (rawTarget === null) return null;
  const target = String(rawTarget).trim().replace(/^"(.*)"$/, '$1').replace(/^'(.*)'$/, '$1').trim();
  if (!target) { toast('目标不能空，没保存', 3000); return null; }
  const args = await askText('参数（空格分隔，可空）', it.args || '');
  if (args === null) return null;
  return { ...it, name: String(name).trim() || target, target, args: String(args).trim() };
}

async function addShortcut(items, after) {
  const it = await askShortcut();
  if (!it) return;
  items.push(it);
  await save();
  after ? after() : renderBoard();
}

async function editShortcut(items, i, after) {
  const it = await askShortcut(items[i]);
  if (!it) return;
  items[i] = it;
  await save();
  after ? after() : renderBoard();
}

function statusWidget(card, w) {
  const row = el('div', 'status');
  const dot = el('span', 'dot');
  const name = el('span', '', w.label || '状态');
  const val = el('span', 'val', '…');
  row.append(dot, name, val);

  const p = w.probe || {};
  const qs = probeQuery(p);

  const key = `${card.id}:${w.label || p.kind}`;
  let busy = false;
  const tick = async () => {
    if (busy) return;
    busy = true;
    try {
      const r = await api.get(`/api/probe?${qs}`);
      dot.className = `dot ${r.up ? 'up' : 'down'}`;
      val.textContent = r.value ?? '';
    } catch {
      dot.className = 'dot bad';
      val.textContent = '探测失败';
    } finally {
      busy = false;
    }
  };
  tick();
  pollers.set(key, setInterval(tick, probeIntervalSec(w.interval, 5) * 1000));
  return row;
}


/* 端口一览：一次探好几个端口（/api/probe 的批量分支） */
function portsWidget(card, w) {
  const wrap = el('div', 'ports');
  const ports = (w.ports || []).map((x) => Number(x)).filter((x) => Number.isFinite(x) && x > 0);
  const rows = ports.map((port) => {
    const row = el('div', 'portrow');
    const dot = el('span', 'dot');
    const name = el('span', 'plabel', `:${port}`);
    const val = el('span', 'val', '…');
    row.append(dot, name, val);
    wrap.appendChild(row);
    return { port, dot, val };
  });
  if (!ports.length) wrap.appendChild(el('div', 'hint', '还没填端口'));
  let busy = false;
  const tick = async () => {
    if (!ports.length || busy) return;
    busy = true;
    try {
      const r = await api.get(`/api/probe?kind=port&ports=${ports.join(',')}`);
      for (const it of rows) {
        const info = (r.results || {})[String(it.port)] || {};
        it.dot.className = `dot ${info.up ? 'up' : 'down'}`;
        it.val.textContent = info.up ? (info.pid ? `在线 PID ${info.pid}` : '在线') : '离线';
      }
    } catch {
      for (const it of rows) { it.dot.className = 'dot bad'; it.val.textContent = '探测失败'; }
    } finally {
      busy = false;
    }
  };
  tick();
  pollers.set(`${card.id}:ports`, setInterval(tick, probeIntervalSec(w.interval, 5) * 1000));
  return wrap;
}

function probeIntervalSec(v, fallback = 5) {
  const n = Number(v);
  if (!Number.isFinite(n) || n <= 0) return fallback;
  return Math.min(60, Math.max(2, n));
}

function probeQuery(p) {
  const qs = new URLSearchParams({ kind: p.kind });
  if (p.kind === 'port') qs.set('port', p.port);
  if (p.kind === 'http') qs.set('url', p.url);
  if (p.kind === 'proc') {
    if (p.image) qs.set('image', p.image);
    if (p.path) qs.set('path', p.path);
    if (p.cmd) qs.set('cmd', p.cmd);
  }
  if (p.kind === 'file') {
    qs.set('path', p.path || '');
    if (p.maxAge) qs.set('maxAge', p.maxAge);
  }
  if (p.kind === 'service') qs.set('name', p.name || '');
  if (p.kind === 'script') {
    if (p.scriptKind) qs.set('scriptKind', p.scriptKind);
    qs.set('script', p.script || '');
    if (p.args) qs.set('args', Array.isArray(p.args) ? JSON.stringify(p.args) : p.args);
    if (p.timeout) qs.set('timeout', p.timeout);
    if (p.expect) qs.set('expect', p.expect);
  }
  return qs.toString();
}

function toggleWidget(card, w) {
  const wrap = el('label', 'switch');
  const input = el('input');
  input.type = 'checkbox';
  const track = el('span', 'track');
  const txt = el('span', 'txt', w.offLabel || '关');
  const onImgSrc = String(w.onImage || '').trim();
  const offImgSrc = String(w.offImage || '').trim();
  const hasSkin = Boolean(onImgSrc || offImgSrc);
  let skinWrap = null;
  let skinImg = null;
  let lastSkinSrc = '';
  if (hasSkin) {
    wrap.classList.add('skin-toggle');
    skinWrap = el('span', 'switchskin');
    skinImg = el('img', 'skinimg');
    skinImg.alt = w.label || '开关';
    skinImg.draggable = false;
    skinImg.onload = () => { wrap.classList.add('skin-ready'); };
    skinImg.onerror = () => { wrap.classList.remove('skin-ready'); };
    skinWrap.appendChild(skinImg);
    if (w.label) wrap.title = w.label;
  }
  wrap.append(input, track);
  if (skinWrap) wrap.appendChild(skinWrap);
  wrap.appendChild(txt);

  const setOn = (on, label) => {
    input.checked = on;
    txt.textContent = label ?? (on ? (w.onLabel || '开') : (w.offLabel || '关'));
    if (!skinImg) return;
    const src = on ? onImgSrc : offImgSrc;
    if (!src) { wrap.classList.remove('skin-ready'); return; }
    if (src !== lastSkinSrc) {
      lastSkinSrc = src;
      wrap.classList.remove('skin-ready');
      skinImg.src = imageSrcUrl(src);
    }
  };
  setOn(false);

  let probeBusy = false;
  const refresh = async () => {
    if (!w.probe || input.dataset.busy || probeBusy) return;
    probeBusy = true;
    try {
      const r = await api.get(`/api/probe?${probeQuery(w.probe)}`);
      setOn(Boolean(r.up));
    } catch { /* 探测失败就保持原样 */ }
    finally { probeBusy = false; }
  };

  if (w.probe) {
    refresh();
    pollers.set(`${card.id}:tg:${w.probe.port ?? w.probe.kind}`, setInterval(refresh, probeIntervalSec(w.interval, 5) * 1000));
  }

  input.onchange = async () => {
    const want = input.checked;
    const spec = want ? w.on : w.off;
    if (!spec) { setOn(!want); return; }
    if (w.confirm && !confirm(`${want ? '打开' : '关闭'}「${card.title}」？`)) { setOn(!want); return; }
    input.dataset.busy = '1';
    input.disabled = true;
    wrap.classList.add('is-busy');
    setOn(want, want ? '启动中…' : '关闭中…');
    try {
      await doRun(card, spec, {}, want ? '开启完成' : '关闭完成', { resultMode: w.resultMode, resultImage: w.resultImage });
    } finally {
      wrap.classList.remove('is-busy');
      input.disabled = false;
      delete input.dataset.busy;
      await refresh();
    }
  };
  return wrap;
}

function buttonEl(card, label, run, opt = {}) {
  const skin = String(opt.image || '').trim();
  const b = el('button', opt.primary ? 'primary' : (opt.danger ? 'danger' : ''));
  let skinImg = null;
  let skinLabel = null;
  let skinBusy = null;
  if (skin) {
    b.classList.add('imgskin');
    b.dataset.skinLabel = label || '';
    b.title = label || '';
    skinImg = el('img', 'skinimg');
    skinImg.alt = label || '';
    skinImg.draggable = false;
    skinImg.onload = () => { b.classList.remove('skin-failed'); b.classList.add('has-skin'); };
    skinImg.onerror = () => { b.classList.remove('has-skin'); b.classList.add('skin-failed'); };
    skinLabel = el('span', 'skinlabel', label || '');
    skinBusy = el('span', 'skinbusy');
    skinBusy.style.display = 'none';
    b.append(skinImg, skinLabel, skinBusy);
    skinImg.src = imageSrcUrl(skin);
  } else {
    b.textContent = label;
  }
  const restore = () => {
    b.classList.remove('is-busy');
    if (skin) {
      b.textContent = '';
      skinBusy.style.display = 'none';
      b.append(skinImg, skinLabel, skinBusy);
    } else {
      b.textContent = label;
    }
  };
  b.onclick = async () => {
    if (run && run.kind === 'open' && !String(run.target || '').trim()) {
      toast('这个按钮没填「打开什么」：右键卡片 → 编辑，在「打开什么」里填网址或路径', 4200);
      return;
    }
    if (opt.confirm && !confirm(`确定「${label}」？`)) return;
    b.disabled = true;
    const startedAt = Date.now();
    const paint = () => {
      const sec = Math.floor((Date.now() - startedAt) / 1000);
      const msg = sec >= 5 ? `等待中…（${sec}s）` : '等待中…';
      if (skin) {
        b.classList.add('is-busy');
        skinBusy.style.display = 'inline-flex';
        skinBusy.textContent = msg;
      } else {
        b.textContent = '';
        b.append(el('span', 'btn-spin'), document.createTextNode(msg));
      }
    };
    paint();
    const ticker = setInterval(paint, 1000);
    try {
      await doRun(card, run, opt.values || {}, label, { resultMode: opt.resultMode, resultImage: opt.resultImage });
    } finally {
      clearInterval(ticker);
      restore();
      b.disabled = false;
    }
  };
  return b;
}

function buttonWidget(card, w) {
  const row = el('div', 'row');
  row.appendChild(buttonEl(card, w.label || '执行', w.run, w));
  return row;
}

function radioWidget(card, w) {
  const box = el('div', 'radios');
  const group = `rg-${card.id}-${Math.random().toString(36).slice(2, 7)}`;
  for (const opt of w.options || []) {
    const lab = el('label');
    const input = el('input');
    input.type = 'radio';
    input.name = group;
    input.checked = opt.value === w.value;
    lab.append(input, el('span', '', opt.label ?? opt.value));
    input.onchange = async () => {
      w.value = opt.value;
      if (w.run) await doRun(card, w.run, { value: opt.value }, `${w.label || ''} → ${opt.label ?? opt.value}`, { resultMode: w.resultMode, resultImage: w.resultImage });
    };
    box.appendChild(lab);
  }
  return box;
}

function sliderWidget(card, w) {
  // 看着是滑杆，本质是个数字框：拖完（或按回车）把数值交给脚本里的 {{value}}，不写任何外部文件
  const row = el('div', 'row');
  const label = el('span', 'label', w.label || '数值');
  const input = el('input');
  input.type = 'range';
  input.min = w.min ?? 0; input.max = w.max ?? 100; input.step = w.step ?? 1;
  const remembered = recall(card, w, 'value');
  input.value = (remembered !== null && remembered !== '') ? Number(remembered) : (w.value ?? w.min ?? 0);
  input.style.flex = '1 1 90px'; input.style.minWidth = '80px';
  const val = el('span', 'label', String(input.value));
  val.style.minWidth = '34px'; val.style.textAlign = 'right';
  const commit = async () => {
    w.value = Number(input.value);
    remember(card, w, 'value', input.value);
    if (w.run) await doRun(card, w.run, { value: input.value }, `${w.label || '数值'} = ${input.value}`, { resultMode: w.resultMode, resultImage: w.resultImage });
    else { await save(); toast(`记下了：${w.label || '数值'} = ${input.value}`, 2500); }
  };
  input.oninput = () => { val.textContent = input.value; };
  input.onchange = commit;
  row.append(label, input, val);
  return row;
}

function textWidget(card, w) {
  const row = el('div', 'row');
  const input = el('input');
  input.type = 'text';
  input.placeholder = w.placeholder || '';
  const remembered = recall(card, w, 'text');
  input.value = remembered !== null ? remembered : (w.value || '');
  input.style.flex = '1';
  const submit = async () => {
    remember(card, w, 'text', input.value);
    if (w.binding) await writeBinding(w, input.value);
    if (w.run) await doRun(card, w.run, { text: input.value }, w.label, { resultMode: w.resultMode, resultImage: w.resultImage });
  };
  input.onkeydown = (e) => { if (e.key === 'Enter') submit(); };
  row.append(input);
  if (w.button) row.appendChild(buttonEl(card, w.button, null, { primary: true })).onclick = submit;
  return row;
}

function formFieldOptions(f) {
  return (Array.isArray(f.options) ? f.options : []).map((o) => {
    if (o && typeof o === 'object') return { label: String(o.label ?? o.value ?? ''), value: String(o.value ?? o.label ?? '') };
    const s = String(o ?? '');
    const m = s.match(/^([^=:]+)[=:](.+)$/);
    return m ? { label: m[1].trim(), value: m[2].trim() } : { label: s, value: s };
  });
}

function fieldValueString(value) {
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  return String(value ?? '');
}

function fieldRequiredMissing(f, value) {
  const type = String((f && f.type) || 'text').toLowerCase();
  const empty = value === '' || value === undefined || value === null;
  return !!(f && f.required) && (empty || (type === 'checkbox' && value === false));
}

function buildFieldControl(card, w, f, opts = {}) {
  const key = f.name || f.id || '';
  const type = String(f.type || 'text').toLowerCase();
  const lab = el('span', 'label', f.label || key);
  if (f.required) lab.textContent += ' *';
  if (f.hint) lab.title = f.hint;
  const remembered = opts.noPersist ? null : recall(card, w, `f.${key}`);
  let ctrl;
  let innerInput = null;
  let readVal = () => '';
  if (type === 'textarea') {
    const ta = el('textarea');
    ta.rows = Math.max(2, Number(f.rows) || 3);
    if (f.placeholder) ta.placeholder = f.placeholder;
    ta.value = remembered !== null ? remembered : String(f.default ?? '');
    ctrl = ta;
    readVal = () => ta.value;
    lab.style.alignSelf = 'start';
  } else if (type === 'select') {
    const sel = el('select');
    const optsList = formFieldOptions(f);
    for (const o of optsList) {
      const op = el('option', '', o.label);
      op.value = o.value;
      sel.appendChild(op);
    }
    if (!optsList.length) {
      const op = el('option', '', '（没有选项）');
      op.value = '';
      sel.appendChild(op);
    }
    sel.value = remembered !== null ? remembered : String(f.default ?? (optsList[0] ? optsList[0].value : ''));
    if (optsList.length && ![...sel.options].some((o) => o.value === sel.value)) sel.value = optsList[0].value;
    ctrl = sel;
    readVal = () => sel.value;
  } else if (type === 'checkbox') {
    const cb = el('input');
    cb.type = 'checkbox';
    const def = f.default === true || f.default === 'true' || f.default === '1' || f.default === 1;
    cb.checked = remembered !== null ? (remembered === 'true' || remembered === '1') : def;
    ctrl = cb;
    readVal = () => cb.checked;
  } else if (type === 'slider') {
    const row = el('div', 'inputrow');
    const rng = el('input');
    rng.type = 'range';
    if (f.min != null) rng.min = f.min;
    if (f.max != null) rng.max = f.max;
    if (f.step != null) rng.step = f.step;
    rng.value = remembered !== null ? remembered : String(f.default ?? (f.min != null ? f.min : 0));
    const num = el('span', 'slider-val', rng.value);
    rng.oninput = () => { num.textContent = rng.value; };
    row.append(rng, num);
    ctrl = row;
    readVal = () => Number(rng.value);
  } else if (type === 'radio') {
    const row = el('div', 'radio-row');
    const optsList = formFieldOptions(f);
    const group = `fd-${card.id}-${w.id || key}-${key}-${Date.now()}`;
    const def = remembered !== null ? remembered : String(f.default ?? (optsList[0] ? optsList[0].value : ''));
    const inputs = [];
    for (const o of optsList) {
      const lab2 = el('label', 'radio-opt');
      const r = el('input');
      r.type = 'radio'; r.name = group; r.value = o.value;
      if (o.value === def) r.checked = true;
      lab2.append(r, document.createTextNode(o.label));
      row.appendChild(lab2);
      inputs.push(r);
    }
    if (!optsList.length) row.textContent = '（没有选项）';
    ctrl = row;
    readVal = () => { const hit = inputs.find((r) => r.checked); return hit ? hit.value : ''; };
  } else if (type === 'number') {
    const inp = el('input');
    inp.type = 'number';
    if (f.min != null) inp.min = f.min;
    if (f.max != null) inp.max = f.max;
    if (f.step != null) inp.step = f.step;
    if (f.placeholder) inp.placeholder = f.placeholder;
    inp.value = remembered !== null ? remembered : String(f.default ?? '');
    ctrl = inp;
    readVal = () => (inp.value === '' ? '' : Number(inp.value));
  } else if (type === 'file' || type === 'folder') {
    const inp = el('input');
    inp.type = 'text';
    inp.placeholder = f.placeholder || (type === 'folder' ? '文件夹路径' : '文件路径');
    inp.value = remembered !== null ? remembered : String(f.default ?? '');
    readVal = () => inp.value.trim();
    innerInput = inp;
    if (window.fishdeck && typeof window.fishdeck.pickFile === 'function') {
      const row = el('div', 'inputrow');
      const br = el('button', 'ghost', '…');
      br.type = 'button';
      br.title = type === 'folder' ? '选文件夹' : '选文件';
      br.onclick = async (e) => {
        e.stopPropagation();
        try {
          const picked = await window.fishdeck.pickFile(type === 'folder' ? { folder: true } : {});
          const first = Array.isArray(picked) ? picked[0] : picked;
          if (first) { inp.value = first; inp.dispatchEvent(new Event('input', { bubbles: true })); }
        } catch (err) { toast(`选择失败：${err.message}`, 3500); }
      };
      row.append(inp, br);
      ctrl = row;
    } else {
      ctrl = inp;
    }
  } else {
    const inp = el('input');
    inp.type = ['password', 'color', 'date', 'time', 'url'].includes(type) ? type : 'text';
    if (f.placeholder) inp.placeholder = f.placeholder;
    if (type !== 'color') inp.style.width = f.width || '';
    inp.value = remembered !== null ? remembered : String(f.default ?? '');
    ctrl = inp;
    readVal = () => inp.value;
  }
  if (f.browse && type !== 'file' && type !== 'folder' && window.fishdeck && typeof window.fishdeck.pickFile === 'function') {
    const inp = innerInput || ctrl;
    const row = el('div', 'inputrow');
    const br = el('button', 'ghost', '浏览…');
    br.type = 'button';
    br.onclick = async (e) => {
      e.stopPropagation();
      try {
        const picked = await window.fishdeck.pickFile({ folder: f.browse === 'folder', multi: f.browse === 'multi' });
        const list = Array.isArray(picked) ? picked : (picked ? [picked] : []);
        if (!list.length) return;
        if (f.browse === 'multi') {
          const cur = inp.value.trim();
          inp.value = (cur ? cur + '\n' : '') + list.join('\n');
        } else {
          inp.value = list[0];
        }
        inp.dispatchEvent(new Event('input', { bubbles: true }));
      } catch (err) { toast(`选择失败：${err.message}`, 3500); }
    };
    row.append(ctrl, br);
    ctrl = row;
    innerInput = inp;
  }
  ctrl.dataset.fieldKey = key;
  if (type === 'checkbox') ctrl.classList.add('form-check');
  const inputEl = innerInput || ctrl;
  const persist = () => {
    if (!opts.persist) return;
    try { remember(card, w, `f.${key}`, fieldValueString(readVal())); } catch { /* ignore */ }
  };
  if (opts.persist) {
    const target = innerInput || ctrl;
    target.addEventListener('input', persist);
    target.addEventListener('change', persist);
  }
  return { f, key, label: lab, control: ctrl, inputEl, read: readVal, persist };
}

function readCardInputValues(card, opts = {}) {
  const fields = Array.isArray(card.inputs) ? card.inputs : [];
  if (!fields.length) return { values: {}, missing: [] };
  const reader = cardInputReaders.get(card.id);
  if (reader) return reader(opts);
  const sharedW = { id: '__cardInputs__' };
  const out = { values: {}, missing: [] };
  for (const f of fields) {
    const key = f.name || f.id || '';
    const type = String(f.type || 'text').toLowerCase();
    const stored = recall(card, sharedW, `f.${key}`);
    let v;
    if (stored !== null) {
      if (type === 'checkbox') v = stored === 'true' || stored === '1';
      else if (type === 'number' || type === 'slider') v = stored === '' ? '' : Number(stored);
      else v = stored;
    } else if (f.default !== undefined) {
      v = f.default;
    } else if (type === 'checkbox') v = false;
    else v = '';
    if (fieldRequiredMissing(f, v)) out.missing.push(f.label || key);
    out.values[key] = v;
  }
  return out;
}

function renderCardInputs(card, node) {
  cardInputReaders.delete(card.id);
  const fields = Array.isArray(card.inputs) ? card.inputs : [];
  if (!fields.length) return;
  const sharedW = { id: '__cardInputs__' };
  const entries = fields.map((f) => buildFieldControl(card, sharedW, f, { persist: true }));
  const details = el('details', 'card-inputs');
  details.open = true;
  details.appendChild(el('summary', '', `参数（${fields.length}）`));
  const grid = el('div', 'form-grid card-inputs-grid');
  for (const it of entries) {
    it.control.dataset.fieldKey = it.key;
    grid.append(it.label, it.control);
  }
  if (fields.length % 2 === 1) grid.append(el('span'), el('span'));
  details.appendChild(grid);
  node.appendChild(details);
  cardInputReaders.set(card.id, (opts2 = {}) => {
    const values = {};
    const missing = [];
    for (const it of entries) {
      const value = it.read();
      if (fieldRequiredMissing(it.f, value)) missing.push(it.f.label || it.key);
      values[it.key] = value;
      if (opts2.persist) it.persist();
    }
    return { values, missing };
  });
}

function formWidget(card, w) {
  const useCard = w.useCardInputs === true || w.fields === '{{card.inputs}}' || w.fields === '@card';
  const fields = useCard ? (Array.isArray(card.inputs) ? card.inputs : []) : (Array.isArray(w.fields) ? w.fields : []);
  const wrap = el('div', 'form-grid');
  const vals = [];
  if (useCard) {
    if (!fields.length) wrap.appendChild(el('div', 'hint', '这张卡还没有 inputs 参数'));
  } else {
    for (const f of fields) {
      const it = buildFieldControl(card, w, f, { persist: false });
      it.control.dataset.fieldKey = it.key;
      vals.push(it);
      wrap.append(it.label, it.control);
    }
    if (fields.length % 2 === 1) wrap.append(el('span'), el('span'));
  }
  const submit = async () => {
    const values = {};
    for (const v of vals) {
      const value = v.read();
      if (fieldRequiredMissing(v.f, value)) {
        toast(`请先填写：${v.f.label || v.key}`, 3000);
        return;
      }
      values[v.key] = value;
      remember(card, w, `f.${v.key}`, fieldValueString(value));
    }
    if (useCard) {
      const ci = readCardInputValues(card, { persist: true });
      if (ci.missing.length) { toast(`请先填写卡片参数：${ci.missing.join('、')}`, 3000); return; }
      Object.assign(values, ci.values);
    }
    await doRun(card, w.run, values, w.submitLabel || '执行', { resultMode: w.resultMode, resultImage: w.resultImage });
  };
  wrap.onkeydown = (e) => {
    if (e.key === 'Enter' && w.run && !(e.target && e.target.tagName === 'TEXTAREA')) { e.preventDefault(); submit(); }
  };
  const row = el('div', 'row form-submit-row');
  if (w.run) {
    const b = buttonEl(card, w.submitLabel || '执行', null, { primary: true, values: {} });
    b.onclick = () => { submit(); };
    row.appendChild(b);
  }
  wrap.appendChild(row);
  return wrap;
}

function logWidget(card, w) {
  const box = el('div', 'logbox', '…');
  let busy = false;
  const loadLog = async () => {
    if (busy) return;
    busy = true;
    try {
      const r = await api.get(`/api/logs?n=${w.lines || 6}`);
      box.textContent = r.lines.map((l) => {
        const t = (l.t || '').slice(11, 19);
        if (l.raw) return `${t} ${String(l.raw).slice(0, 160)}`;
        if (l.ev === 'run-end') return `${t} 结束 exit=${l.exitCode} ${l.ms}ms`;
        if (l.ev === 'run') return `${t} ${l.cardId || ''} → exit=${l.exitCode} ${l.ms}ms`;
        if (l.ev === 'config-saved') return `${t} 配置已保存`;
        return `${t} ${l.ev || '记录'}`;
      }).join('\n') || '暂无记录';
    } catch { box.textContent = '读不到日志'; }
    finally { busy = false; }
  };
  loadLog();
  const key = `${card.id}:log`;
  pollers.set(key, setInterval(loadLog, probeIntervalSec(w.interval, 8) * 1000));
  return box;
}

/* ---------------- 执行 ---------------- */

/* 超时后回来问终态：服务端把每次运行的最后结果留在 /api/runs/<runId> */
async function pollRun(runId, totalMs = 10 * 60 * 1000) {
  const t0 = Date.now();
  while (Date.now() - t0 < totalMs) {
    await new Promise((r) => setTimeout(r, 2000));
    try {
      const s = await api.get(`/api/runs/${encodeURIComponent(runId)}`);
      if (s && s.status && s.status !== 'running') return s;
    } catch { /* 记录还没落或服务重启，再等一轮 */ }
  }
  return null;
}

/* 跑完提醒：≥5 秒或失败，且人不在窗口前才弹系统通知（浏览器模式下没有桥，静默跳过） */
function notifyDone(card, label, ok, ms, exitCode) {
  try {
    if (ok && !(ms >= 5000)) return;
    if (!document.hidden && document.hasFocus()) return;
    const bridge = window.fishdeck;
    if (!bridge || typeof bridge.notify !== 'function') return;
    const title = ok ? '✓ 跑完了' : '✗ 跑失败了';
    const body = `${card.title || ''}${label ? ' · ' + label : ''}　${(ms / 1000).toFixed(1)}s${ok ? '' : '　exit=' + exitCode}`;
    bridge.notify(title, body);
  } catch { /* 提醒失败不影响执行 */ }
}

async function doRun(card, spec, values, label, opts = {}) {
  if (!spec) return;
  const cardInputs = readCardInputValues(card);
  if (cardInputs.missing.length) {
    toast(`请先填写卡片参数：${cardInputs.missing.join('、')}`, 3000);
    return;
  }
  values = { ...cardInputs.values, ...(values || {}) };
  if (spec.danger === true && opts.confirmed !== true) {
    const what = isTaskSpec(spec)
      ? `多步任务：${(spec.steps || []).map((s, i) => `\n  ${i + 1}. ${s.label || s.id || s.kind || ''}（${s.kind || '?'}）`).join('')}`
      : spec.kind === 'cmd' ? (spec.line || '')
      : spec.kind === 'ps' ? [spec.script, ...(spec.args || [])].filter(Boolean).join(' ')
      : spec.kind === 'open' ? (spec.target || '') : (spec.url || '');
    if (!confirm(`⚠ ${label || card.title}\n\n会执行：${what || '(未写明)'}\n\n确定？`)) return;
    opts = { ...opts, confirmed: true };
  }

  const __key = runKey(card, label, spec);
  const __same = [...inFlight.values()].some((v) => v.cardId === card.id && v.label === (label || card.title));
  if (!opts.retried && (inFlight.has(__key) || __same)) {
    toast(`「${card.title}」的「${label || '这个动作'}」还在跑，等它结束再点`, 2500);
    return;
  }
  if (!opts.retried && inFlight.size >= MAX_CONCURRENT) {
    toast(`同时最多 ${MAX_CONCURRENT} 个动作在跑，等一个跑完再点`, 3000);
    return;
  }
  inFlight.set(__key, { cardId: card.id, label: label || card.title, at: Date.now() });
  let __handedOff = false;
  const runMode = opts.resultMode || card.resultMode || 'inline';
  const t0 = Date.now();
  try {
    if (isTaskSpec(spec)) {
      toast(`启动任务：${label || card.title}`);
      await startTaskRun(card, spec, values, label, opts);
      return;
    }
    toast(`运行中：${label || card.title}`);
    paintRunning(card.id);
    try {
      const body = { cardId: card.id, label, run: spec, values };
      if (opts.confirmed) body.confirm = true;
      let r = await api.send('/api/run', 'POST', body);
      if (r && r.exitCode === -2 && r.runId) {
        toast(`「${label || card.title}」还在后台跑，等它结束…`, 3000);
        const done = await pollRun(r.runId);
        if (done) r = { ok: done.ok, exitCode: done.exitCode, ms: done.ms, stdout: done.tail || '', stderr: '' };
        else toast('等太久了，去卡片台日志里看结果', 4000);
      }
      const lastLine = ((r.stdout || '').trim().split('\n').map((s) => s.trim()).filter(Boolean).slice(-1)[0]) || '';
      const txt = r.ok ? `✓ ${lastLine || label || ''}　${r.ms}ms` : `✗ exit=${r.exitCode} ${(r.stderr || r.stdout || '').trim().split('\n').slice(-1)[0] || ''}`;
      const full = String(r.stdout || r.stderr || '').replace(/\r\n/g, '\n').trim();
      let resultImage = '';
      if (r.ok) {
        if (r.image) resultImage = String(r.image);
        else {
          const fixed = expandResultTemplate(opts.resultImage || (spec && spec.resultImage) || '', values);
          resultImage = fixed || findImageInOutput(r.stdout || '') || findImageInOutput(r.stderr || '') || '';
        }
      }
      if (runMode === 'none') {
        results.delete(card.id);
        delete card.lastResult;
      } else {
        results.set(card.id, { text: txt, ok: r.ok, at: Date.now(), out: full, image: resultImage, artifacts: Array.isArray(r.artifacts) ? r.artifacts : [] });
        card.lastResult = { ok: !!r.ok, exitCode: r.exitCode, ms: r.ms, label: label || '', at: Date.now(), popup: runMode === 'popup' };
      }
      try { await api.send('/api/config', 'PUT', cfg); } catch { /* 存不上不影响这次执行 */ }
      if (runMode === 'popup') {
        openResultModal(card, { text: full || '(没有输出)', ms: r.ms, ok: r.ok, exitCode: r.exitCode, label, image: resultImage, artifacts: Array.isArray(r.artifacts) ? r.artifacts : [] });
        toast(`${r.ok ? '✓' : '✗'} ${label || card.title} · ${r.ms}ms`, 2000);
      } else if (runMode === 'none') {
        toast(`${r.ok ? '✓' : '✗'} ${label || card.title} · ${r.ms}ms`, 2000);
      } else {
        toast(txt, 4000);
      }
      notifyDone(card, label, !!r.ok, Number(r.ms) || (Date.now() - t0), r.exitCode);
      renderBoard();
    } catch (e) {
      if (/confirm/i.test(e.message) && !opts.retried) {
        if (confirm(`服务端要求确认：\n\n${e.message}\n\n按确认重跑？`)) {
          __handedOff = true;
          clearRunning(__key);
          return doRun(card, spec, values, label, { ...opts, confirmed: true, retried: true });
        }
      }
      if (runMode === 'none') {
        results.delete(card.id);
        delete card.lastResult;
        try { await api.send('/api/config', 'PUT', cfg); } catch { /* 存不上不影响这次执行 */ }
      } else {
        results.set(card.id, { text: `✗ ${e.message}`, ok: false, at: Date.now() });
        card.lastResult = { ok: false, exitCode: -1, ms: 0, label: label || '', at: Date.now(), error: e.message };
      }
      notifyDone(card, label, false, Date.now() - t0, -1);
      renderBoard();
    }
  } finally {
    if (!__handedOff) clearRunning(__key);
  }
}

/* ---------------- 通用多步任务 ---------------- */

function isTaskSpec(spec) {
  return !!spec && (spec.kind === 'task' || (!spec.kind && Array.isArray(spec.steps)));
}

function taskStatusText(status) {
  return ({ running: '运行中…', paused: '已暂停 · 等你接管', done: '完成', error: '失败', cancelled: '已取消' })[status] || status || '';
}

function taskStepStatusText(status) {
  return ({ pending: '等待', running: '运行中…', paused: '暂停', done: '完成', skipped: '跳过', error: '失败', cancelled: '已取消' })[status] || status || '';
}

function taskStatusClass(status) {
  if (status === 'done') return 'ok';
  if (status === 'error' || status === 'cancelled') return 'bad';
  if (status === 'paused') return 'warn';
  return 'muted';
}

function fmtMs(ms) {
  const n = Number(ms);
  if (!Number.isFinite(n) || n < 0) return '';
  if (n < 1000) return `${Math.round(n)}ms`;
  if (n < 60000) return `${(n / 1000).toFixed(1)}s`;
  return `${Math.floor(n / 60000)}m${Math.round((n % 60000) / 1000)}s`;
}

function taskSignature(state) {
  const steps = (state.steps || []).map((s) => `${s.status}:${s.ms ?? ''}:${s.ok ?? ''}:${s.error || ''}:${(s.stdout || '').length}:${(s.stderr || '').length}`).join('|');
  const arts = (state.artifacts || []).map((a) => `${a.type}:${a.name}:${a.path || a.url || a.src || (a.content || '').length}`).join(',');
  return `${state.status}|${steps}|${arts}|${(state.error || '')}`;
}

function argTextQuoted(v) {
  const list = Array.isArray(v) ? v : [];
  return list.map((a) => {
    const s = String(a);
    return (/\s/.test(s) || s === '') ? `"${s.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"` : s;
  }).join(' ');
}

function parseArgText(text) {
  const s = String(text || '').trim();
  if (!s) return [];
  const out = [];
  const re = /"((?:\\.|[^"\\])*)"|(\S+)/g;
  let m;
  while ((m = re.exec(s))) {
    out.push(m[1] !== undefined ? m[1].replace(/\\"/g, '"').replace(/\\\\/g, '\\') : m[2]);
  }
  return out;
}

function taskResultSummary(state) {
  const steps = state.steps || [];
  const done = steps.filter((s) => s.status === 'done').length;
  const ms = state.finishedAt && state.startedAt ? state.finishedAt - state.startedAt : 0;
  if (state.status === 'done') return { ok: true, exitCode: 0, ms, text: `✓ 任务完成 ${done}/${steps.length} 步 · ${fmtMs(ms)}` };
  if (state.status === 'cancelled') return { ok: false, exitCode: -1, ms, text: `已取消任务（${done}/${steps.length} 步）` };
  const badStep = steps.find((s) => s.status === 'error');
  const detail = state.error || (badStep && (badStep.error || badStep.stderr || `退出码 ${badStep.exitCode}`)) || '未知错误';
  return { ok: false, exitCode: (badStep && badStep.exitCode != null) ? badStep.exitCode : -1, ms, text: `✗ 任务失败${badStep ? ' · ' + (badStep.label || badStep.id) : ''}：${String(detail).slice(0, 200)}` };
}

async function persistTaskConfig() {
  try { await api.send('/api/config', 'PUT', cfg); } catch { /* 存不上不影响任务 */ }
}

function stopTaskWatch(runId) {
  const w = taskWatches.get(runId);
  if (w) { clearInterval(w.timer); taskWatches.delete(runId); }
}

function startTaskWatch(cardId, runId) {
  if (!runId || taskWatches.has(runId)) return;
  let fails = 0;
  const tick = async () => {
    try {
      const st = await api.get(`/api/runs/${encodeURIComponent(runId)}`);
      fails = 0;
      const state = st && st.state ? st.state : st;
      upsertTaskState(runId, state);
      if (!state || state.status !== 'running') stopTaskWatch(runId);
    } catch (e) {
      fails += 1;
      if (fails >= 3) {
        stopTaskWatch(runId);
        toast(`任务状态读取失败：${e.message}`, 4000);
      }
    }
  };
  const timer = setInterval(tick, 900);
  taskWatches.set(runId, { timer, cardId });
  tick();
}

function upsertTaskState(runId, state) {
  if (!state || typeof state !== 'object') return;
  if (!state.runId) state = { ...state, runId };
  const prev = taskStates.get(runId);
  taskStates.set(runId, state);
  const cardId = state.cardId || (prev && prev.cardId);
  const card = (cfg.cards || []).find((c) => c.id === cardId);
  if (!card) return;
  const prevStatus = prev && prev.status;
  if (!card.lastTask || card.lastTask.runId !== runId) {
    card.lastTask = { runId, label: state.label || '', status: state.status, at: Date.now() };
  } else {
    card.lastTask = { ...card.lastTask, label: state.label || card.lastTask.label, status: state.status };
  }
  if (prevStatus !== state.status) persistTaskConfig();
  if (['done', 'error', 'cancelled'].includes(state.status) && !taskFinishedRuns.has(runId)) {
    taskFinishedRuns.add(runId);
    const sum = taskResultSummary(state);
    const firstImg = (state.artifacts || []).find((a) => a && a.type === 'image');
    const imgSrc = firstImg ? (firstImg.src || firstImg.url || firstImg.path || '') : '';
    results.set(card.id, { text: sum.text, ok: sum.ok, at: Date.now(), out: '', image: imgSrc, taskRunId: runId });
    card.lastResult = { ok: sum.ok, exitCode: sum.exitCode, ms: sum.ms, label: state.label || '', at: Date.now(), popup: false, taskRunId: runId };
    persistTaskConfig();
    notifyDone(card, state.label || '', sum.ok, sum.ms, sum.exitCode);
  }
  if (state.status === 'paused' && prevStatus !== 'paused' && taskModalRunId !== runId) {
    toast(`任务暂停：${state.label || card.title} 等你接管`, 4000);
  }
  const sig = taskSignature(state);
  const changed = taskSignatures.get(runId) !== sig;
  if (changed) {
    taskSignatures.set(runId, sig);
    renderBoard();
    if (taskModalRunId === runId) renderTaskModal(card, runId);
  }
  if (state.status === 'running') startTaskWatch(card.id, runId);
}

function locateSpecTarget(card, spec) {
  const ws = Array.isArray(card.widgets) ? card.widgets : [];
  for (let i = 0; i < ws.length; i++) {
    const w = ws[i];
    if (w.run === spec) return { widgetIndex: i, specPath: 'run' };
    if (w.on === spec) return { widgetIndex: i, specPath: 'on' };
    if (w.off === spec) return { widgetIndex: i, specPath: 'off' };
    if (Array.isArray(w.items)) {
      for (let j = 0; j < w.items.length; j++) {
        if (w.items[j] && w.items[j].run === spec) return { widgetIndex: i, specPath: `items.${j}.run` };
      }
    }
  }
  return null;
}

async function startTaskRun(card, spec, values, label, opts = {}) {
  const loc = locateSpecTarget(card, spec) || {};
  const body = { cardId: card.id, label, run: spec, values: values || {}, widgetIndex: loc.widgetIndex ?? null, specPath: loc.specPath || '' };
  if (opts.confirmed) body.confirm = true;
  const r = await api.send('/api/run', 'POST', body);
  if (!r || !r.task || !r.runId) {
    throw new Error((r && (r.error || r.message)) || '服务端没有返回任务');
  }
  const state = r.state || { runId: r.runId, cardId: card.id, label: label || card.title, status: 'running', steps: [], artifacts: [] };
  if (!state.runId) state.runId = r.runId;
  taskStates.set(r.runId, state);
  taskSignatures.set(r.runId, taskSignature(state));
  card.lastTask = { runId: r.runId, label: label || card.title, status: state.status || 'running', at: Date.now() };
  persistTaskConfig();
  renderBoard();
  openTaskModal(card, r.runId, state);
  if (state.status === 'running') startTaskWatch(card.id, r.runId);
}

async function taskAction(card, runId, action, body = {}) {
  try {
    const r = await api.send(`/api/runs/${encodeURIComponent(runId)}/${action}`, 'POST', body);
    const state = r && r.state ? r.state : r;
    if (!state || !state.status) throw new Error('服务端没有返回任务状态');
    upsertTaskState(runId, state);
    if (state.status === 'running') startTaskWatch(card.id, runId);
    if (taskModalRunId === runId) renderTaskModal(card, runId);
    return state;
  } catch (e) {
    toast(`任务操作失败：${e.message}`, 4500);
    return null;
  }
}

function artifactPreviewUrl(a) {
  if (!a) return '';
  const direct = a.path || a.url || a.src || '';
  if (!direct) return '';
  if (/^data:/i.test(direct) || /^https?:\/\//i.test(direct)) return direct;
  if (a.path) return `/api/artifact/file?path=${encodeURIComponent(a.path)}`;
  if (a.url) return a.url;
  return direct;
}

async function fetchArtifactPreviewText(a) {
  if (a.content !== undefined && a.content !== null) return String(a.content);
  if (a.path) {
    const r = await api.get(`/api/artifact/preview?path=${encodeURIComponent(a.path)}&max=262144`);
    if (r && r.binary) return `[二进制文件${r.size != null ? '，' + r.size + ' 字节' : ''}，请保存或打开]`;
    return (r && r.text) || '';
  }
  if (a.url) {
    try {
      const res = await fetch(a.url);
      if (!res.ok) return `[读取失败 HTTP ${res.status}]`;
      return (await res.text()).slice(0, 262144);
    } catch (e) { return `[读取失败：${e.message}]`; }
  }
  return '';
}

async function saveArtifactToLocal(artifact, label) {
  if (!artifact) return;
  const a = artifact;
  const name = a.name || `${label || 'artifact'}.${a.type === 'json' ? 'json' : a.type === 'text' ? 'txt' : 'bin'}`;
  if (window.fishdeck && typeof window.fishdeck.saveFile === 'function') {
    let r;
    try {
      r = await window.fishdeck.saveFile({ title: '保存产物', defaultPath: name });
    } catch (e) { toast(`保存失败：${e.message}`, 4000); return; }
    if (!r || r.canceled || !r.path) return;
    try {
      const saved = await api.send('/api/save-artifact', 'POST', { artifact: a, dest: r.path });
      toast(`已保存：${saved.path}`, 3500);
    } catch (e) { toast(`保存失败：${e.message}`, 4000); }
    return;
  }
  // 浏览器兜底：内联文本、data URL 直接 Blob/链接下载；其他走服务端下载接口
  if (!a.path && !a.url && (a.content !== undefined || a.src)) {
    let href = a.src || '';
    let revoke = false;
    if (a.content !== undefined) {
      const blob = new Blob([String(a.content)], { type: a.mime || 'text/plain;charset=utf-8' });
      href = URL.createObjectURL(blob);
      revoke = true;
    }
    if (href) {
      const elA = document.createElement('a');
      elA.href = href;
      elA.download = name;
      document.body.appendChild(elA);
      elA.click();
      elA.remove();
      if (revoke) setTimeout(() => URL.revokeObjectURL(href), 1000);
      return;
    }
  }
  const q = a.path ? `path=${encodeURIComponent(a.path)}` : (a.url ? `url=${encodeURIComponent(a.url)}` : '');
  if (!q) { toast('这个产物没有可下载的地址', 3500); return; }
  const elA = document.createElement('a');
  elA.href = `/api/artifact/download?${q}&name=${encodeURIComponent(name)}`;
  elA.download = name;
  document.body.appendChild(elA);
  elA.click();
  elA.remove();
}

async function saveArtifactToDir(artifact) {
  if (!artifact) return;
  try {
    let dir = '';
    if (window.fishdeck && typeof window.fishdeck.pickFile === 'function') {
      const picked = await window.fishdeck.pickFile({ folder: true });
      const first = Array.isArray(picked) ? picked[0] : picked;
      if (!first) return;
      dir = first;
    } else {
      dir = (window.prompt('保存到哪个文件夹？') || '').trim();
      if (!dir) return;
    }
    const saved = await api.send('/api/save-artifact', 'POST', { artifact, destDir: dir });
    toast(`已保存到 ${saved.path}`, 3500);
  } catch (e) {
    toast(`保存失败：${e.message}`, 4000);
  }
}

function openArtifactExternal(card, artifact) {
  const a = artifact || {};
  const target = a.path || a.url || '';
  if (!target) { toast('这个产物没有可打开的文件或网址', 3500); return; }
  if (/^https?:\/\//i.test(target)) { window.open(target, '_blank', 'noopener'); return; }
  api.send('/api/run', 'POST', { run: { kind: 'open', target }, label: '打开产物', cardId: card.id })
    .catch((e) => toast(`打不开：${e.message}`, 3500));
}

function openArtifactPreview(card, artifact) {
  const a = artifact || {};
  const old = document.getElementById('artifact-modal');
  if (old) old.remove();
  const overlay = el('div', 'modal');
  overlay.id = 'artifact-modal';
  const box = el('div', 'modal-box wide artifact-box');
  const head = el('div', 'modal-head');
  const title = el('strong', '', a.name || a.title || '产物');
  const tools = el('span', 'lightbox-tools');
  const saveBtn = el('button', 'primary', '保存');
  saveBtn.onclick = (e) => { e.stopPropagation(); saveArtifactToLocal(a); };
  const openBtn = el('button', 'ghost', '用系统打开');
  openBtn.onclick = () => openArtifactExternal(card, a);
  if (!a.path && !a.url) openBtn.style.display = 'none';
  const closeBtn = el('button', 'ghost', '×');
  closeBtn.onclick = () => overlay.remove();
  tools.append(saveBtn, openBtn, closeBtn);
  head.append(title, tools);
  const body = el('div', 'artifact-body');
  const type = String(a.type || 'file');
  const src = artifactPreviewUrl(a);
  if (type === 'image' && src) {
    const img = el('img', 'artifact-img');
    img.alt = a.name || '图片';
    img.src = src;
    img.onerror = () => { img.replaceWith(el('div', 'resimgbad', '图片加载失败')); };
    body.appendChild(img);
  } else if (type === 'video' && src) {
    const v = el('video', 'artifact-video');
    v.src = src; v.controls = true;
    body.appendChild(v);
  } else if (type === 'audio' && src) {
    const au = el('audio', 'artifact-audio');
    au.src = src; au.controls = true;
    body.appendChild(au);
  } else if (type === 'text' || type === 'json') {
    const pre = el('pre', 'artifact-text', '读取中…');
    body.appendChild(pre);
    fetchArtifactPreviewText(a).then((t) => { pre.textContent = t || '(空)'; }).catch((e) => { pre.textContent = `读不到内容：${e.message}`; });
  } else {
    const info = el('div', 'artifact-info');
    info.appendChild(el('div', 'task-art-name', a.name || '未命名产物'));
    if (a.path) info.appendChild(el('div', 'task-art-path', a.path));
    if (a.url) {
      const link = el('a', 'artifact-link', a.url);
      link.href = a.url; link.target = '_blank'; link.rel = 'noopener';
      info.appendChild(link);
    }
    if (a.bytes != null) info.appendChild(el('div', 'hint', `${a.bytes} 字节`));
    body.appendChild(info);
  }
  box.append(head, body);
  overlay.appendChild(box);
  overlay.onclick = (e) => { if (e.target === overlay) overlay.remove(); };
  document.body.appendChild(overlay);
}

function fillPendingStepFromArtifact(a) {
  const panel = document.querySelector('#task-modal .task-pending');
  if (!panel) { toast('先让任务停在下一步，再点「填下一步」', 3000); return false; }
  const value = String((a && (a.path || a.url || a.src)) || '');
  if (!value) { toast('这个产物没有可填的路径或地址', 2500); return false; }
  let target = pendingStepFocusInput;
  if (!target || !panel.contains(target) || target.offsetParent === null) target = null;
  if (!target) {
    for (const p of ['args', 'target', 'script', 'cmd', 'url', 'body', 'line']) {
      const cand = panel.querySelector(`[data-param="${p}"]`);
      if (cand && cand.offsetParent !== null && !cand.disabled) { target = cand; break; }
    }
  }
  if (!target) {
    target = [...panel.querySelectorAll('input[type="text"], textarea')].find((i) => i.offsetParent !== null && !i.disabled && i.dataset.param !== 'label') || null;
  }
  if (!target) { toast('下一步没有可填写的输入框', 2500); return false; }
  if (target.dataset.param === 'args') {
    const quoted = argTextQuoted([value]);
    target.value = target.value.trim() ? `${target.value.trim()} ${quoted}` : quoted;
  } else {
    target.value = value;
  }
  target.dispatchEvent(new Event('input', { bubbles: true }));
  target.focus();
  toast('已填入下一步，改好后点「继续执行」', 2500);
  return true;
}

function artifactInputValue(a) {
  if (!a) return '';
  const s = String(a.path || a.url || a.src || '').trim();
  if (s) return s;
  if (a.content !== undefined && a.content !== null) return String(a.content);
  return '';
}

function collectCardActions(card) {
  const out = [];
  const seen = new Set();
  const addSpec = (label, spec) => {
    if (!spec || typeof spec !== 'object') return;
    if (isTaskSpec(spec)) {
      for (const st of spec.steps || []) {
        if (!st || !st.kind) continue;
        addSpec(`${label} / ${st.label || st.id || '步骤'}`, st);
      }
      return;
    }
    if (!spec.kind) return;
    const key = `${label}|${spec.kind}|${spec.cmd || spec.script || spec.url || spec.line || spec.target || ''}`;
    if (seen.has(key)) return;
    seen.add(key);
    out.push({ label, step: JSON.parse(JSON.stringify(spec)) });
  };
  for (const w of card.widgets || []) {
    const base = w.label || w.title || w.submitLabel || w.name || (WIDGET_LABELS && WIDGET_LABELS[w.type]) || w.type || '控件';
    if (w.run) addSpec(base, w.run);
    if (w.on) addSpec(`${base}（开）`, w.on);
    if (w.off) addSpec(`${base}（关）`, w.off);
    if (Array.isArray(w.items)) for (const it of w.items) if (it && it.run) addSpec(`${base} / ${it.label || it.title || '按钮'}`, it.run);
    if (Array.isArray(w.options)) for (const o of w.options) if (o && o.run) addSpec(`${base} / ${o.label || o.value || ''}`, o.run);
  }
  return out;
}

function applyArtifactToStep(rawStep, a, where = 'auto') {
  const step = JSON.parse(JSON.stringify(rawStep || { kind: 'exe' }));
  const value = artifactInputValue(a);
  if (!value || where === 'none') return step;
  const k = String(step.kind || 'exe');
  let target = where && where !== 'auto' ? where : '';
  if (!target) {
    if (k === 'ps' || k === 'py' || k === 'exe') target = 'args';
    else if (k === 'open') target = 'target';
    else if (k === 'cmd') target = 'line';
    else if (k === 'http' || k === 'poll') target = 'body';
    else target = 'args';
  }
  if (target === 'args') {
    const arr = Array.isArray(step.args) ? step.args.slice() : (step.args ? [String(step.args)] : []);
    arr.push(value);
    step.args = arr;
  } else if (target === 'line') {
    const q = argTextQuoted([value]);
    step.line = String(step.line || '').trim() ? `${String(step.line).trim()} ${q}` : q;
  } else if (target === 'body') {
    const cur = step.body == null ? '' : (typeof step.body === 'string' ? step.body : JSON.stringify(step.body));
    step.body = cur.trim() ? `${cur}${cur.endsWith('\n') ? '' : ' '}${value}` : value;
  } else {
    step[target] = value;
  }
  return step;
}

function makeStepEditorForm(initialStep) {
  const box = el('div', 'task-step-form');
  let step = JSON.parse(JSON.stringify(initialStep || { kind: 'exe' }));
  const mkRow = (label, ctrl, when) => {
    const row = el('div', 'wrow');
    row.dataset.when = when || '*';
    row.append(el('span', 'label', label), ctrl);
    box.appendChild(row);
    return row;
  };
  const labelIn = el('input'); labelIn.type = 'text';
  const kindSel = el('select');
  for (const [k, l] of [['open', '打开'], ['ps', 'PowerShell 脚本'], ['py', 'Python 脚本'], ['exe', '程序'], ['cmd', '命令行'], ['http', 'HTTP 请求'], ['poll', '轮询等待']]) {
    const o = el('option', '', `${l}（${k}）`); o.value = k; kindSel.appendChild(o);
  }
  const manualCb = el('input'); manualCb.type = 'checkbox';
  const targetIn = el('input'); targetIn.type = 'text';
  const scriptIn = el('input'); scriptIn.type = 'text';
  const cmdIn = el('input'); cmdIn.type = 'text';
  const lineIn = el('input'); lineIn.type = 'text';
  const argsIn = el('input'); argsIn.type = 'text'; argsIn.placeholder = '参数，空格分开；可用 {{fields.xxx}} / {{steps.xxx.data.yyy}}';
  const urlIn = el('input'); urlIn.type = 'text';
  const methodSel = el('select');
  for (const m of ['GET', 'POST', 'PUT', 'DELETE']) { const o = el('option', '', m); o.value = m; methodSel.appendChild(o); }
  const bodyIn = el('textarea'); bodyIn.rows = 3;
  const headersIn = el('textarea'); headersIn.rows = 2; headersIn.placeholder = '可选：请求头 JSON，例如 {"X-Key":"..."}';
  const timeoutIn = el('input'); timeoutIn.type = 'number';
  const intervalIn = el('input'); intervalIn.type = 'number';
  const pollTimeoutIn = el('input'); pollTimeoutIn.type = 'number';
  const untilIn = el('input'); untilIn.type = 'text'; untilIn.placeholder = '例如 data.done 或 image';
  const rows = [
    mkRow('说明', labelIn, '*'),
    mkRow('类型', kindSel, '*'),
    mkRow('执行前再暂停', manualCb, '*'),
    mkRow('打开什么', targetIn, 'open'),
    mkRow('脚本', scriptIn, 'ps py'),
    mkRow('程序', cmdIn, 'exe'),
    mkRow('命令', lineIn, 'cmd'),
    mkRow('参数', argsIn, 'ps py exe'),
    mkRow('网址', urlIn, 'http poll'),
    mkRow('HTTP 方法', methodSel, 'http poll'),
    mkRow('请求体', bodyIn, 'http poll'),
    mkRow('请求头(JSON)', headersIn, 'http poll'),
    mkRow('单次超时(ms)', timeoutIn, 'open ps py exe cmd http poll'),
    mkRow('轮询间隔(ms)', intervalIn, 'poll'),
    mkRow('轮询超时(ms)', pollTimeoutIn, 'poll'),
    mkRow('完成条件(until)', untilIn, 'poll'),
  ];
  const syncRows = () => {
    const k = kindSel.value;
    for (const r of rows) {
      const w = r.dataset.when || '*';
      r.style.display = (w === '*' || w.split(' ').includes(k)) ? '' : 'none';
    }
  };
  kindSel.onchange = syncRows;
  const setStep = (s) => {
    step = JSON.parse(JSON.stringify(s || { kind: 'exe' }));
    if (!['open', 'ps', 'py', 'exe', 'cmd', 'http', 'poll'].includes(step.kind)) step.kind = 'exe';
    labelIn.value = step.label || '';
    kindSel.value = step.kind;
    manualCb.checked = step.manual === true;
    targetIn.value = step.target || '';
    scriptIn.value = step.script || '';
    cmdIn.value = step.cmd || '';
    lineIn.value = step.line || '';
    argsIn.value = Array.isArray(step.args) ? argTextQuoted(step.args) : (step.args || '');
    urlIn.value = step.url || '';
    methodSel.value = String(step.method || 'GET').toUpperCase();
    bodyIn.value = step.body == null ? '' : (typeof step.body === 'string' ? step.body : JSON.stringify(step.body, null, 2));
    headersIn.value = step.headers == null ? '' : (typeof step.headers === 'string' ? step.headers : JSON.stringify(step.headers, null, 2));
    timeoutIn.value = step.timeout ?? '';
    intervalIn.value = step.intervalMs ?? '';
    pollTimeoutIn.value = step.timeoutMs ?? '';
    untilIn.value = step.until || '';
    syncRows();
  };
  const read = () => {
    const out = { ...step };
    out.label = labelIn.value.trim() || out.label || '';
    out.kind = kindSel.value;
    out.manual = manualCb.checked;
    out.target = targetIn.value.trim();
    out.script = scriptIn.value.trim();
    out.cmd = cmdIn.value.trim();
    out.line = lineIn.value.trim();
    out.args = parseArgText(argsIn.value);
    out.url = urlIn.value.trim();
    out.method = methodSel.value;
    out.body = bodyIn.value;
    out.timeout = timeoutIn.value === '' ? '' : Number(timeoutIn.value);
    out.intervalMs = intervalIn.value === '' ? '' : Number(intervalIn.value);
    out.timeoutMs = pollTimeoutIn.value === '' ? '' : Number(pollTimeoutIn.value);
    out.until = untilIn.value.trim();
    if (headersIn.value.trim()) {
      try { out.headers = JSON.parse(headersIn.value); }
      catch { throw new Error('请求头(JSON) 格式不对'); }
    } else delete out.headers;
    return out;
  };
  setStep(step);
  return { box, read, setStep };
}

function openAddStepModal(card, runId, opts = {}) {
  const state = taskStates.get(runId);
  if (!state || !['paused', 'done'].includes(state.status)) {
    toast('只有暂停或已完成的任务可以在后面接步骤', 3000);
    return;
  }
  const old = document.getElementById('add-step-modal');
  if (old) old.remove();
  const overlay = el('div', 'modal');
  overlay.id = 'add-step-modal';
  const box = el('div', 'modal-box wide task-box');
  const head = el('div', 'modal-head');
  head.appendChild(el('strong', '', opts.artifact ? '从产物接下一步' : '临时加一步'));
  const closeX = el('button', 'ghost', '×');
  closeX.type = 'button';
  closeX.onclick = () => overlay.remove();
  head.appendChild(closeX);
  const body = el('div', 'task-body');
  const hint = el('div', 'hint', state.status === 'paused'
    ? '新步骤会插在当前暂停步骤前面，成为新的下一步；加完后点「继续执行」运行它。'
    : '新步骤会接在任务末尾，加完后任务会停在新步骤前等你确认。');
  body.appendChild(hint);
  if (opts.artifact) {
    const artInfo = el('div', 'hint', `产物：${opts.artifact.name || opts.artifact.id || ''} — ${artifactInputValue(opts.artifact)}`);
    body.appendChild(artInfo);
  }
  const sourceSel = el('select');
  const blankOpt = el('option', '', '空白步骤（临时新建）'); blankOpt.value = ''; sourceSel.appendChild(blankOpt);
  const actions = collectCardActions(card);
  actions.forEach((a, i) => {
    const o = el('option', '', `卡片动作：${a.label}`);
    o.value = String(i);
    sourceSel.appendChild(o);
  });
  let fillTargetSel = null;
  const fillRow = el('div', 'wrow');
  const fillWrap = el('label', 'mini', '产物填入');
  if (opts.artifact) {
    fillTargetSel = el('select');
    for (const [v, l] of [['auto', '自动（脚本→参数，打开→目标，命令→命令，HTTP→请求体）'], ['args', '参数 args'], ['target', '打开目标 target'], ['script', '脚本 script'], ['cmd', '程序 cmd'], ['line', '命令 line'], ['url', '网址 url'], ['body', '请求体 body'], ['none', '不自动填']]) {
      const o = el('option', '', l); o.value = v; fillTargetSel.appendChild(o);
    }
    fillWrap.appendChild(fillTargetSel);
  }
  const sourceRow = el('div', 'wrow');
  sourceRow.append(el('span', 'label', '来源'), sourceSel);
  body.appendChild(sourceRow);
  if (opts.artifact) {
    fillRow.append(el('span', 'label', '产物填入'), fillTargetSel);
    body.appendChild(fillRow);
  }
  let baseStep = { kind: 'exe' };
  const editor = makeStepEditorForm(baseStep);
  body.appendChild(editor.box);
  const syncFromSource = () => {
    if (sourceSel.value === '') baseStep = { kind: 'exe' };
    else baseStep = JSON.parse(JSON.stringify(actions[Number(sourceSel.value)].step));
    const effective = opts.artifact ? applyArtifactToStep(baseStep, opts.artifact, fillTargetSel ? fillTargetSel.value : 'none') : baseStep;
    editor.setStep(effective);
  };
  sourceSel.onchange = syncFromSource;
  if (fillTargetSel) fillTargetSel.onchange = syncFromSource;
  const foot = el('div', 'modal-foot');
  const msg = el('span', 'hint', '不写卡片本身；只加进这次任务。');
  const cancel = el('button', 'ghost', '取消');
  cancel.type = 'button';
  cancel.onclick = () => overlay.remove();
  const go = el('button', 'primary', '加为下一步');
  go.type = 'button';
  go.onclick = async () => {
    let step;
    try { step = editor.read(); }
    catch (e) { toast(e.message, 3000); return; }
    go.disabled = true;
    const res = await taskAction(card, runId, 'steps', { step });
    if (res) {
      overlay.remove();
      toast('已加为下一步，点「继续执行」运行', 3000);
    } else go.disabled = false;
  };
  foot.append(msg, cancel, go);
  box.append(head, body, foot);
  overlay.appendChild(box);
  overlay.onclick = (e) => { if (e.target === overlay) overlay.remove(); };
  document.body.appendChild(overlay);
}

function renderTaskArtifact(card, a) {
  const row = el('div', 'task-artifact');
  const prev = el('div', 'task-art-preview');
  const type = String((a && a.type) || 'file');
  const src = artifactPreviewUrl(a);
  if (type === 'image' && src) {
    const img = el('img', 'task-art-img');
    img.alt = a.name || '图片';
    img.loading = 'lazy';
    img.src = src;
    img.onclick = (e) => { e.stopPropagation(); openArtifactPreview(card, a); };
    img.onerror = () => { img.replaceWith(el('div', 'task-art-ph', '图片加载失败')); };
    prev.appendChild(img);
  } else if (type === 'video' && src) {
    const v = el('video', 'task-art-video');
    v.src = src; v.preload = 'metadata';
    v.onclick = (e) => { e.stopPropagation(); openArtifactPreview(card, a); };
    prev.appendChild(v);
  } else if (type === 'audio' && src) {
    const au = el('audio', 'task-art-audio');
    au.src = src; au.controls = true;
    prev.appendChild(au);
  } else if (type === 'text' || type === 'json') {
    const pre = el('pre', 'task-art-text', '…');
    if (a.content !== undefined && a.content !== null) pre.textContent = String(a.content).slice(0, 500);
    else if (a.path) fetchArtifactPreviewText(a).then((t) => { pre.textContent = (t || '(空)').slice(0, 500); }).catch(() => { pre.textContent = '读不到内容'; });
    else pre.textContent = a.url || a.name || '';
    pre.onclick = (e) => { e.stopPropagation(); openArtifactPreview(card, a); };
    prev.appendChild(pre);
  } else {
    prev.appendChild(el('div', 'task-art-fileicon', type === 'link' ? '🔗' : '📄'));
  }
  const meta = el('div', 'task-art-meta');
  meta.appendChild(el('div', 'task-art-name', a.name || a.title || '未命名产物'));
  const sub = [];
  if (a.type) sub.push(a.type);
  if (a.bytes != null) sub.push(`${a.bytes} B`);
  if (a.stepLabel) sub.push(a.stepLabel);
  meta.appendChild(el('div', 'task-art-sub', sub.join(' · ')));
  if (a.path) meta.appendChild(el('div', 'task-art-path', a.path));
  else if (type === 'link' && a.url) meta.appendChild(el('div', 'task-art-path', a.url));
  const actions = el('div', 'task-art-actions');
  const view = el('button', 'ghost', '预览');
  view.type = 'button';
  view.onclick = (e) => { e.stopPropagation(); openArtifactPreview(card, a); };
  const save = el('button', 'primary', '保存');
  save.type = 'button';
  save.onclick = (e) => { e.stopPropagation(); saveArtifactToLocal(a); };
  actions.append(view, save);
  const saveDir = el('button', 'ghost', '存到目录');
  saveDir.type = 'button';
  saveDir.title = '选一个文件夹保存这个产物';
  saveDir.onclick = (e) => { e.stopPropagation(); saveArtifactToDir(a); };
  actions.appendChild(saveDir);
  const cur = taskModalRunId ? taskStates.get(taskModalRunId) : null;
  if (cur && cur.status === 'paused' && cur.pendingStep) {
    const fill = el('button', 'ghost', '填下一步');
    fill.type = 'button';
    fill.title = '填入当前暂停步骤：先点目标输入框可指定字段，否则自动填到参数 / 目标 / 脚本 / 网址 / 请求体';
    fill.onclick = (e) => { e.stopPropagation(); fillPendingStepFromArtifact(a); };
    actions.appendChild(fill);
  }
  if (cur && ['paused', 'done'].includes(cur.status)) {
    const addNext = el('button', 'ghost', '接下一步…');
    addNext.type = 'button';
    addNext.title = '用这个产物临时加一步：可选卡片已有动作，也可空白新建';
    addNext.onclick = (e) => { e.stopPropagation(); openAddStepModal(card, taskModalRunId, { artifact: a }); };
    actions.appendChild(addNext);
  }
  if (a.path) {
    const copyPath = el('button', 'ghost', '复制路径');
    copyPath.type = 'button';
    copyPath.onclick = (e) => {
      e.stopPropagation();
      if (navigator.clipboard) navigator.clipboard.writeText(a.path).then(() => toast('已复制路径', 2000)).catch(() => toast('复制失败，路径：' + a.path, 3500));
    };
    actions.appendChild(copyPath);
    const open = el('button', 'ghost', '打开');
    open.type = 'button';
    open.onclick = (e) => { e.stopPropagation(); openArtifactExternal(card, a); };
    actions.appendChild(open);
  }
  meta.appendChild(actions);
  row.append(prev, meta);
  return row;
}

function taskSpecTarget(card, state) {
  if (!state || !Number.isInteger(state.widgetIndex)) return null;
  const w = (card.widgets || [])[state.widgetIndex];
  if (!w) return null;
  const parts = String(state.specPath || 'run').split('.').filter(Boolean);
  let holder = w;
  for (let i = 0; i < parts.length - 1; i++) holder = holder && holder[parts[i]];
  const key = parts[parts.length - 1] || 'run';
  const spec = holder && holder[key];
  if (!isTaskSpec(spec)) return null;
  return { holder, key, spec, widget: w };
}

function buildPendingStepPanel(card, runId, state) {
  const sec = el('div', 'task-pending');
  pendingStepFocusInput = null;
  sec.addEventListener('focusin', (e) => {
    const t = e.target;
    if (t && t.matches && t.matches('input[type="text"], input[type="number"], textarea') && t.dataset.param !== 'label') {
      pendingStepFocusInput = t;
    }
  });
  const step = JSON.parse(JSON.stringify(state.pendingStep || {}));
  const title = state.pause && state.pause.stepLabel ? state.pause.stepLabel : (step.label || `步骤 ${(state.currentStep ?? 0) + 1}`);
  sec.appendChild(el('div', 'task-section-title', `下一步：${title}（可改参数再继续）`));
  const hint = el('div', 'hint task-pending-hint', '这一步暂停着，改完点「继续执行」；不确定就跳过或取消。参数里可继续用 {{fields.xxx}} / {{steps.xxx.data.yyy}} 引用前面的值。');
  sec.appendChild(hint);
  const grid = el('div', 'task-step-form');
  const mkRow = (label, ctrl, when) => {
    const row = el('div', 'wrow');
    row.dataset.when = when || '*';
    row.append(el('span', 'label', label), ctrl);
    grid.appendChild(row);
    return row;
  };
  const labelIn = el('input'); labelIn.type = 'text'; labelIn.value = step.label || '';
  labelIn.dataset.param = 'label';
  const kindSel = el('select');
  for (const [k, l] of [['open', '打开'], ['ps', 'PowerShell 脚本'], ['py', 'Python 脚本'], ['exe', '程序'], ['cmd', '命令行'], ['http', 'HTTP 请求'], ['poll', '轮询等待']]) {
    const o = el('option', '', `${l}（${k}）`); o.value = k; kindSel.appendChild(o);
  }
  kindSel.value = step.kind || 'exe';
  const manualCb = el('input'); manualCb.type = 'checkbox'; manualCb.checked = step.manual === true;
  const targetIn = el('input'); targetIn.type = 'text'; targetIn.value = step.target || '';
  targetIn.dataset.param = 'target';
  const scriptIn = el('input'); scriptIn.type = 'text'; scriptIn.value = step.script || '';
  scriptIn.dataset.param = 'script';
  const cmdIn = el('input'); cmdIn.type = 'text'; cmdIn.value = step.cmd || '';
  cmdIn.dataset.param = 'cmd';
  const lineIn = el('input'); lineIn.type = 'text'; lineIn.value = step.line || '';
  lineIn.dataset.param = 'line';
  const argsIn = el('input'); argsIn.type = 'text'; argsIn.placeholder = '参数，空格分开；可用 {{value}}'; argsIn.value = Array.isArray(step.args) ? argTextQuoted(step.args) : (step.args || '');
  argsIn.dataset.param = 'args';
  const urlIn = el('input'); urlIn.type = 'text'; urlIn.value = step.url || '';
  urlIn.dataset.param = 'url';
  const methodSel = el('select');
  for (const m of ['GET', 'POST', 'PUT', 'DELETE']) { const o = el('option', '', m); o.value = m; methodSel.appendChild(o); }
  methodSel.value = String(step.method || 'GET').toUpperCase();
  const bodyIn = el('textarea'); bodyIn.rows = 3;
  bodyIn.value = step.body == null ? '' : (typeof step.body === 'string' ? step.body : JSON.stringify(step.body, null, 2));
  bodyIn.dataset.param = 'body';
  const timeoutIn = el('input'); timeoutIn.type = 'number'; timeoutIn.value = step.timeout ?? '';
  const intervalIn = el('input'); intervalIn.type = 'number'; intervalIn.value = step.intervalMs ?? '';
  const pollTimeoutIn = el('input'); pollTimeoutIn.type = 'number'; pollTimeoutIn.value = step.timeoutMs ?? '';
  const untilIn = el('input'); untilIn.type = 'text'; untilIn.value = step.until || ''; untilIn.placeholder = '例如 data.done 或 image';
  const rows = [
    mkRow('步骤 id', (() => { const x = el('input'); x.type = 'text'; x.value = step.id || ''; x.disabled = true; return x; })(), '*'),
    mkRow('说明', labelIn, '*'),
    mkRow('类型', kindSel, '*'),
    mkRow('执行前再暂停', manualCb, '*'),
    mkRow('打开什么', targetIn, 'open'),
    mkRow('脚本', scriptIn, 'ps py'),
    mkRow('程序', cmdIn, 'exe'),
    mkRow('命令', lineIn, 'cmd'),
    mkRow('参数', argsIn, 'ps py exe'),
    mkRow('网址', urlIn, 'http poll'),
    mkRow('HTTP 方法', methodSel, 'http poll'),
    mkRow('请求体', bodyIn, 'http poll'),
    mkRow('单次超时(ms)', timeoutIn, 'open ps py exe cmd http poll'),
    mkRow('轮询间隔(ms)', intervalIn, 'poll'),
    mkRow('轮询超时(ms)', pollTimeoutIn, 'poll'),
    mkRow('完成条件(until)', untilIn, 'poll'),
  ];
  const syncRows = () => {
    const k = kindSel.value;
    for (const r of rows) {
      const w = r.dataset.when || '*';
      r.style.display = (w === '*' || w.split(' ').includes(k)) ? '' : 'none';
    }
  };
  kindSel.onchange = syncRows;
  syncRows();
  const readOverride = () => {
    const out = { ...step };
    out.label = labelIn.value.trim() || out.label || '';
    out.kind = kindSel.value;
    out.manual = manualCb.checked;
    out.target = targetIn.value.trim();
    out.script = scriptIn.value.trim();
    out.cmd = cmdIn.value.trim();
    out.line = lineIn.value.trim();
    out.args = parseArgText(argsIn.value);
    out.url = urlIn.value.trim();
    out.method = methodSel.value;
    out.body = bodyIn.value;
    out.timeout = timeoutIn.value === '' ? '' : Number(timeoutIn.value);
    out.intervalMs = intervalIn.value === '' ? '' : Number(intervalIn.value);
    out.timeoutMs = pollTimeoutIn.value === '' ? '' : Number(pollTimeoutIn.value);
    out.until = untilIn.value.trim();
    return out;
  };
  sec.appendChild(grid);
  const actions = el('div', 'task-pending-actions');
  const go = el('button', 'primary', '继续执行');
  go.type = 'button';
  go.onclick = async () => {
    go.disabled = true;
    await taskAction(card, runId, 'continue', { stepOverride: readOverride(), values: {} });
  };
  const skip = el('button', 'ghost', '跳过这一步');
  skip.type = 'button';
  skip.onclick = async () => {
    if (!confirm('跳过当前暂停的这一步，继续后面的步骤？')) return;
    await taskAction(card, runId, 'skip', {});
  };
  const remember = el('button', 'ghost', '记住为默认');
  remember.type = 'button';
  remember.title = '把这一步改后的参数写回卡片；不点就只影响本次运行';
  remember.onclick = async () => {
    const t = taskSpecTarget(card, state);
    if (!t) { toast('找不到对应的卡片控件，无法记住为默认', 3500); return; }
    const idx = state.pause && Number.isInteger(state.pause.index) ? state.pause.index : state.currentStep;
    const old = Array.isArray(t.spec.steps) ? t.spec.steps[idx] : null;
    if (!old) { toast('任务里没有这一步', 3500); return; }
    const override = readOverride();
    t.spec.steps[idx] = { ...old, ...override, id: old.id };
    remember.disabled = true;
    try {
      ensureWidgetId(card, t.widget);
      await save();
      toast('已记住为默认（下次任务生效）', 3000);
    } catch (e) {
      remember.disabled = false;
      toast(`记住失败：${e.message}`, 3500);
    }
  };
  actions.append(go, skip, remember);
  sec.appendChild(actions);
  return sec;
}

function renderTaskModal(card, runId) {
  const state = taskStates.get(runId);
  const old = document.getElementById('task-modal');
  if (old) old.remove();
  if (!state) return;
  const overlay = el('div', 'modal');
  overlay.id = 'task-modal';
  const box = el('div', 'modal-box wide task-box');
  const head = el('div', 'modal-head');
  const title = el('strong', '', `任务 · ${card.title || ''}${state.label ? ' / ' + state.label : ''}`);
  const closeX = el('button', 'ghost', '×');
  closeX.type = 'button';
  closeX.onclick = () => { overlay.remove(); taskModalRunId = null; };
  head.append(title, closeX);
  const body = el('div', 'task-body');
  const total = (state.steps || []).length;
  const done = (state.steps || []).filter((s) => s.status === 'done').length;
  const ms = state.finishedAt && state.startedAt ? state.finishedAt - state.startedAt : (state.startedAt ? Date.now() - state.startedAt : 0);
  const statusRow = el('div', 'task-statusline');
  statusRow.appendChild(el('span', `task-badge ${taskStatusClass(state.status)}`, taskStatusText(state.status)));
  statusRow.appendChild(el('span', 'hint', `${done}/${total} 步完成${ms ? ' · ' + fmtMs(ms) : ''}`));
  if (state.error) statusRow.appendChild(el('span', 'task-error', String(state.error).slice(0, 300)));
  body.appendChild(statusRow);
  const stepList = el('div', 'task-steps');
  for (const st of state.steps || []) {
    const row = el('div', `task-step ${st.status || 'pending'}`);
    const line = el('div', 'task-step-head');
    line.appendChild(el('span', 'task-step-num', String((st.index ?? 0) + 1)));
    line.appendChild(el('span', 'task-step-name', `${st.label || st.id || ''}  [${st.kind || ''}]`));
    line.appendChild(el('span', 'task-step-id', st.id || ''));
    line.appendChild(el('span', `task-step-badge ${taskStatusClass(st.status)}`, taskStepStatusText(st.status)));
    if (st.manual) line.appendChild(el('span', 'task-step-manual', '手动'));
    if (st.ms != null) line.appendChild(el('span', 'task-step-ms', fmtMs(st.ms)));
    row.appendChild(line);
    if (st.error || st.stdout || st.stderr) {
      const det = el('details', 'task-step-detail');
      det.appendChild(el('summary', '', st.error ? `错误：${String(st.error).slice(0, 160)}` : '输出'));
      if (st.command) det.appendChild(el('div', 'task-cmd', st.command));
      if (st.stdout) det.appendChild(el('pre', '', String(st.stdout).slice(-4000)));
      if (st.stderr) det.appendChild(el('pre', '', String(st.stderr).slice(-4000)));
      row.appendChild(det);
    }
    stepList.appendChild(row);
  }
  body.appendChild(stepList);
  if ((state.artifacts || []).length) {
    const sec = el('div', 'task-arts');
    sec.appendChild(el('div', 'task-section-title', `产物（${state.artifacts.length}）`));
    const list = el('div', 'task-art-list');
    for (const a of state.artifacts) list.appendChild(renderTaskArtifact(card, a));
    sec.appendChild(list);
    body.appendChild(sec);
  }
  if (state.status === 'paused' && state.pendingStep) body.appendChild(buildPendingStepPanel(card, runId, state));
  box.append(head, body);
  const foot = el('div', 'modal-foot');
  const msg = el('span', 'hint', state.status === 'paused' ? '任务已暂停：改下一步参数后继续，或跳过 / 取消。' : (state.status === 'running' ? '任务在后台运行；关掉这个窗口不会停止任务。' : '任务已结束。'));
  foot.appendChild(msg);
  if (state.status === 'running') {
    const cancel = el('button', 'ghost danger', '取消任务');
    cancel.type = 'button';
    cancel.onclick = async () => { if (!confirm('取消这个任务？')) return; await taskAction(card, runId, 'cancel', {}); };
    foot.appendChild(cancel);
  } else if (state.status === 'paused') {
    const cancel = el('button', 'ghost danger', '取消任务');
    cancel.type = 'button';
    cancel.onclick = async () => { if (!confirm('取消这个任务？')) return; await taskAction(card, runId, 'cancel', {}); };
    foot.appendChild(cancel);
  } else if (state.status === 'error') {
    const retry = el('button', 'primary', '重试失败步骤');
    retry.type = 'button';
    retry.title = '从失败的这一步重新执行，后续步骤重置为等待';
    retry.onclick = async () => { retry.disabled = true; await taskAction(card, runId, 'retry', {}); };
    foot.appendChild(retry);
  }
  if (state.status === 'paused' || state.status === 'done') {
    const addStep = el('button', 'ghost', '临时加一步');
    addStep.type = 'button';
    addStep.title = '不写回卡片，只给这次任务接一步（可选卡片已有动作）';
    addStep.onclick = () => openAddStepModal(card, runId, {});
    foot.appendChild(addStep);
  }
  const hist = el('button', 'ghost', '运行历史');
  hist.type = 'button';
  hist.title = '查看这张卡的任务记录、回放和导出';
  hist.onclick = () => openTaskHistory(card);
  foot.appendChild(hist);
  const closeBtn = el('button', 'ghost', state.status === 'running' ? '后台运行' : '关闭');
  closeBtn.type = 'button';
  closeBtn.onclick = () => { overlay.remove(); taskModalRunId = null; };
  foot.appendChild(closeBtn);
  box.appendChild(foot);
  overlay.appendChild(box);
  overlay.onclick = (e) => { if (e.target === overlay) { overlay.remove(); taskModalRunId = null; } };
  document.body.appendChild(overlay);
  taskModalRunId = runId;
}

async function openTaskModal(card, runId, state) {
  let st = state || taskStates.get(runId);
  if (!st) {
    try { st = await api.get(`/api/runs/${encodeURIComponent(runId)}`); }
    catch (e) { toast(`读不到任务状态：${e.message}`, 4000); return; }
    if (st && st.state) st = st.state;
  }
  if (!st || !st.status) { toast('任务记录不存在或已过期', 4000); return; }
  if (!st.runId) st.runId = runId;
  taskStates.set(runId, st);
  if (!taskSignatures.has(runId)) taskSignatures.set(runId, taskSignature(st));
  if (!card.lastTask || card.lastTask.runId !== runId) {
    card.lastTask = { runId, label: st.label || '', status: st.status, at: Date.now() };
  }
  taskModalRunId = runId;
  renderTaskModal(card, runId);
  if (st.status === 'running') startTaskWatch(card.id, runId);
}

function renderResultLog(card) {
  const box = $('#result-log');
  if (!box) return;
  box.innerHTML = '';
  for (const e of resultLog.slice(0, 20)) {
    const item = el('div', `result-item${e.ok ? '' : ' bad'}`);
    const head = el('div', 'rhead');
    head.append(el('span', 'rtitle', e.title));
    head.append(el('span', 'rmeta', `${new Date(e.at).toLocaleTimeString()}${e.ms != null ? ' · ' + e.ms + 'ms' : ''}${e.ok ? '' : ' · 失败'}`));
    item.append(head);
    if (e.image) {
      const img = el('img', 'resimg');
      img.alt = '执行结果图片';
      img.title = '点击放大';
      img.src = imageSrcUrl(e.image, e.at || 0);
      img.onclick = (ev) => { ev.stopPropagation(); showImageLightbox(card, { label: '执行结果' }, e.image, '执行结果'); };
      img.onerror = () => { img.replaceWith(el('div', 'resimgbad', '结果图片加载失败')); };
      item.appendChild(img);
    }
    item.append(el('pre', '', e.text || ''));
    if (Array.isArray(e.artifacts) && e.artifacts.length) {
      const artList = el('div', 'task-art-list');
      for (const a of e.artifacts) artList.appendChild(renderTaskArtifact(card, a));
      item.appendChild(artList);
    }
    box.appendChild(item);
  }
}

function openResultModal(card, data) {
  const res = data || results.get(card.id) || null;
  const text = data && data.text ? String(data.text)
    : res && (res.out || res.text) ? String(res.out || res.text)
    : '(这次会话里没有输出记录，可以点「执行历史」看以前的)';
  const image = (res && res.image) || (data && data.image) || '';
  const artifacts = Array.isArray(data && data.artifacts) ? data.artifacts
    : (Array.isArray(res && res.artifacts) ? res.artifacts : []);
  resultLog.unshift({ title: card.title, at: Date.now(), ms: res && res.ms, ok: !(res && res.ok === false), text, image, artifacts });
  if (resultLog.length > 20) resultLog.length = 20;
  $('#result-title').textContent = `执行结果 · 最近 ${resultLog.length} 条`;
  renderResultLog(card);
  $('#result-modal').classList.remove('hidden');
  $('#result-hist').onclick = () => { $('#result-modal').classList.add('hidden'); openCardHistory(card); };
  const close = () => $('#result-modal').classList.add('hidden');
  $('#result-close').onclick = close;
  $('#result-ok').onclick = close;
}

async function launchShortcut(card) {
  if (!card.target) {
    const t = await askText('这个快捷方式还没有目标，填个路径／网址', '');
    if (!t) return;
    card.target = t;
    await save();
    renderBoard();
    return;
  }
  await doRun(card, { kind: 'open', target: card.target }, {}, `打开 ${card.title}`);
}

async function pathForFile(file) {
  try { if (window.fishdeck && window.fishdeck.pathForFile) return window.fishdeck.pathForFile(file) || ''; } catch { /* ignore */ }
  return file.path || '';
}

async function dropFilesAt(files, clientX, clientY, dirMap = new Map()) {
  const base = cfg.pages.some((p) => p.id === pageId) ? pageId : cfg.pages[0].id;
  const board = $('#board');
  const rect = board.getBoundingClientRect();
  const { cell, gap } = cellSize();
  const list = [...files];
  if (!list.length) return;
  let gx = Math.max(0, Math.min(COLS - 2, Math.round((clientX - rect.left) / (cell + gap))));
  let gy = Math.max(0, Math.round((clientY - rect.top) / (cell + gap)));
  let made = 0;
  for (const f of list) {
    const target = await pathForFile(f);
    if (!target) continue;
    const isDir = Boolean(dirMap.get(f));
    const name = (f.name || '').replace(/\.lnk$/i, '') || '打开';
    const spot = findFreeSpot(base, 2, 2, gx, gy);
    cfg.cards.push({
      id: `c${Date.now().toString(36)}${Math.random().toString(36).slice(2, 5)}`,
      page: base, title: name, gx: spot.gx, gy: spot.gy, gw: 2, gh: 2, dropDir: isDir || undefined,
      widgets: [{ type: 'button', label: isDir ? '打开文件夹' : '打开', run: { kind: 'open', target }, span: 'full' }],
    });
    gx = spot.gx; gy = spot.gy + 2;
    made += 1;
  }
  await save();
  renderBoard();
  toast(made ? `放好了 ${made} 个卡片` : '没读到路径，拖进来失败了', 3500);
}

/* 在某一页里找一个不重叠的位置：先按落点，再往下扫，再往右挪 */
/* ---------- 布局撤销（只记位置/大小/所在页，不记控件内容） ---------- */
const UNDO_KEY = [];
function layoutSnap() {
  return JSON.stringify((cfg.cards || []).map((c) => ({ id: c.id, page: c.page, gx: c.gx, gy: c.gy, gw: c.gw, gh: c.gh, size: c.size })));
}
function pushUndo() {
  const snap = layoutSnap();
  if (UNDO_KEY.length && UNDO_KEY[UNDO_KEY.length - 1] === snap) return;
  UNDO_KEY.push(snap);
  if (UNDO_KEY.length > 40) UNDO_KEY.shift();
}
async function undoLayout() {
  const snap = UNDO_KEY.pop();
  if (!snap) { toast('没有可撤销的布局操作了', 1800); return false; }
  let list;
  try { list = JSON.parse(snap); } catch { return false; }
  const byId = new Map(list.map((x) => [x.id, x]));
  for (const c of cfg.cards || []) {
    const x = byId.get(c.id);
    if (!x) continue;
    if (byId.size) { c.page = x.page; c.gx = x.gx; c.gy = x.gy; c.gw = x.gw; c.gh = x.gh; if (x.size) c.size = x.size; }
  }
  await save(); renderBoard();
  toast('已撤销上一步布局', 1600);
  return true;
}
document.addEventListener('keydown', (e) => {
  if (!(e.ctrlKey || e.metaKey) || String(e.key).toLowerCase() !== 'z') return;
  const t = e.target;
  if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.isContentEditable)) return;
  e.preventDefault();
  undoLayout();
});
window.__fd_undo = undoLayout;

/* 跨页/落页统一入口：先找空位再改 page，避免两张叠一起 */
/** 先给目标页里没有坐标的卡片排好位，跳过 skipId */
function layoutPage(pageId, skipId) {
  const list = cfg.cards.filter((c) => c.page === pageId && c.id !== skipId);
  const used = new Set();
  const cells = (gx, gy, gw, gh) => {
    const out = [];
    for (let x = gx; x < gx + gw; x += 1) for (let y = gy; y < gy + gh; y += 1) out.push(`${x},${y}`);
    return out;
  };
  for (const c of list) { const s = spanOf(c); c.gw = s.gw; c.gh = s.gh; }
  for (const c of list) if (Number.isInteger(c.gx) && Number.isInteger(c.gy)) cells(c.gx, c.gy, c.gw, c.gh).forEach((k) => used.add(k));
  for (const c of list) {
    if (Number.isInteger(c.gx) && Number.isInteger(c.gy)) continue;
    let placed = false;
    for (let gy = 0; gy < 120 && !placed; gy += 1) {
      for (let gx = 0; gx + c.gw <= COLS; gx += 1) {
        const cs = cells(gx, gy, c.gw, c.gh);
        if (cs.every((k) => !used.has(k))) { c.gx = gx; c.gy = gy; cs.forEach((k) => used.add(k)); placed = true; break; }
      }
    }
    if (!placed) { c.gx = 0; c.gy = 0; }
  }
}

async function moveCardToPage(card, page) {
  const target = cfg.pages.find((p) => p.id === page);
  if (!target) return null;
  pushUndo();
  layoutPage(page, card.id);
  const sz = spanOf(card);
  card.gw = sz.gw; card.gh = sz.gh;
  const spot = findFreeSpot(page, card.gw, card.gh, card.gx || 0, 0);
  card.page = page; card.gx = spot.gx; card.gy = spot.gy;
  await save(); renderBoard();
  toast(`已移到「${target.title}」第 ${spot.gy + 1} 行`, 2500);
  return spot;
}

function findFreeSpot(page, gw, gh, wantGx, wantGy) {
  const taken = cfg.cards.filter((c) => c.page === page);
  const free = (gx, gy) => !taken.some((c) => {
    if (!Number.isInteger(c.gx) || !Number.isInteger(c.gy)) return false;
    return !(gx + gw <= c.gx || c.gx + c.gw <= gx || gy + gh <= c.gy || c.gy + c.gh <= gy);
  });
  let gx = Math.max(0, Math.min(COLS - gw, wantGx));
  let gy = Math.max(0, wantGy);
  for (let i = 0; i < 80 && !free(gx, gy); i += 1) gy += 1;
  if (free(gx, gy)) return { gx, gy };
  for (let row = 0; row < 60; row += 1) {
    for (let col = 0; col <= COLS - gw; col += 1) if (free(col, row)) return { gx: col, gy: row };
  }
  return { gx: 0, gy: 0 };
}

function markRunning(cardId, text) {
  const node = document.querySelector(`.card[data-id="${cardId}"]`);
  if (!node) return;
  node.classList.add('running');
  let foot = node.querySelector('.runbar');
  if (!foot) {
    foot = el('div', 'runbar');
    node.appendChild(foot);
  }
  foot.textContent = text;
}

function clearRunning(key) {
  const info = inFlight.get(key);
  inFlight.delete(key);
  if (info) paintRunning(info.cardId);
}

function paintRunning(cardId) {
  const labels = [...inFlight.values()].filter((v) => v.cardId === cardId).map((v) => v.label);
  const node = document.querySelector(`.card[data-id="${cardId}"]`);
  if (!node) return;
  if (!labels.length) {
    node.classList.remove('running');
    const old = node.querySelector('.runbar');
    if (old) old.remove();
    return;
  }
  markRunning(cardId, `运行中：${labels.join('、')}`);
}

let runningWatch = null;
let runningWatchFails = 0;

/* 页面刷新后从服务端把「正在跑」接回来：/api/running 列的是还没结束的动作 */
async function restoreRunning() {
  let runs;
  try {
    const r = await api.get('/api/running');
    runs = (r && r.runs) || [];
    runningWatchFails = 0;
  } catch { return; }
  let added = false;
  for (const it of runs) {
    if (!it || !it.cardId) continue;
    if (it.task) {
      try {
        const st = await api.get(`/api/runs/${encodeURIComponent(it.runId)}`);
        const state = st && st.state ? st.state : st;
        const card = (cfg.cards || []).find((c) => c.id === it.cardId);
        if (card && state && state.status) {
          if (!state.runId) state.runId = it.runId;
          taskStates.set(it.runId, state);
          card.lastTask = { runId: it.runId, label: state.label || it.label || '', status: state.status, at: Date.now() };
          added = true;
          if (state.status === 'running') startTaskWatch(card.id, it.runId);
        }
      } catch { /* 记录读不到就照旧 */ }
      continue;
    }
    const key = 'srv:' + it.runId;
    if (inFlight.has(key)) continue;
    if ([...inFlight.values()].some((v) => v.cardId === it.cardId && v.label === it.label)) continue;
    inFlight.set(key, { cardId: it.cardId, label: it.label || '动作', at: it.startedAt || Date.now() });
    added = true;
  }
  if (added) renderBoard();
  else for (const cid of new Set([...inFlight.values()].map((v) => v.cardId))) paintRunning(cid);
  if ([...inFlight.keys()].some((k) => k.startsWith('srv:'))) startRunningWatch();
}

function startRunningWatch() {
  if (runningWatch) return;
  runningWatch = setInterval(async () => {
    const keys = [...inFlight.keys()].filter((k) => k.startsWith('srv:'));
    if (!keys.length) { clearInterval(runningWatch); runningWatch = null; return; }
    let runs;
    try {
      const r = await api.get('/api/running');
      runs = (r && r.runs) || [];
      runningWatchFails = 0;
    } catch {
      runningWatchFails += 1;
      if (runningWatchFails < 3) return;
      runs = [];
    }
    const alive = new Set(runs.map((x) => 'srv:' + x.runId));
    for (const k of keys) if (!alive.has(k)) clearRunning(k);
    if (![...inFlight.keys()].some((k) => k.startsWith('srv:'))) { clearInterval(runningWatch); runningWatch = null; }
  }, 2500);
}

function runKey(card, label, spec) {
  const s = spec || {};
  const target = s.script || s.cmd || s.line || s.target || s.url || '';
  return `${card.id}\u0000${label || ''}\u0000${s.kind || ''}\u0000${target}`;
}

function stopPollers() {
  for (const t of pollers.values()) clearInterval(t);
  pollers.clear();
}

/* ---------------- 卡片右键 ---------------- */

function cardTargetPath(card) {
  if (card.kind === 'shortcut' && card.target) return String(card.target);
  for (const w of card.widgets || []) {
    const cand = [w.run, ...((w.items || []).map((it) => it && it.run))].filter(Boolean);
    for (const r of cand) {
      const target = r.script || r.cmd || r.target || '';
      if (target) return String(target);
    }
  }
  return '';
}

async function revealPath(p) {
  try {
    const r = await api.send('/api/reveal', 'POST', { path: p });
    toast(r.dir ? '打开了文件夹' : '打开了所在文件夹', 1800);
  } catch (e) {
    toast(`打不开：${e.message}`, 3200);
  }
}

async function openScheduleEditor(card) {
  const cur = card.schedule && card.schedule.enabled ? (card.schedule.daily || card.schedule.every || '') : '';
  const text = await askText('定时：30m / 1h / 21:30，留空＝关掉', cur);
  if (text === null) return;
  const v = String(text).trim();
  if (!v) delete card.schedule;
  else if (/^\d{1,2}:\d{2}$/.test(v)) card.schedule = { enabled: true, daily: v };
  else card.schedule = { enabled: true, every: v };
  await save();
  renderBoard();
  toast(v ? `定时：${v}（服务端每 30 秒查一次）` : '定时已关掉', 3000);
}

function cardMenu(e, card) {
  const presets = [
    { label: '1×1', gw: 1, gh: 1 },
    { label: '2×2', gw: 2, gh: 2 },
    { label: '4×4', gw: 4, gh: 4 },
  ];
  const sizes = presets.map((p) => ({
    label: `${p.label}${(card.gw === p.gw && card.gh === p.gh) ? ' ✓' : ''}`,
    run: async () => {
      card.gw = p.gw; card.gh = p.gh; card.size = p.gw >= 12 ? 'f' : p.gw >= 8 ? 'l' : p.gw >= 5 ? 'm' : 's';
      settle(card);
      const node = document.querySelector(`#board .card[data-id="${card.id}"]`);
      if (node) applyGrid(node, card);
      fitSubItems(card);
      await save(); renderBoard();
    },
  }));

  const moveTo = cfg.pages
    .filter((p) => p.id !== card.page)
    .map((p) => ({ label: `→ ${p.title}`, run: () => moveCardToPage(card, p.id) }));

  openMenu(e, [
    { label: '编辑（可视化）', run: () => openCardEditor(card) },
    { label: '高级（JSON）', run: () => openJsonEditor(card) },
    { label: '卡片文件…', run: () => openFiles(card) },
    ...(cardTargetPath(card) ? [{ label: '打开所在位置', run: () => revealPath(cardTargetPath(card)) }] : []),
    { label: '执行历史…', run: () => openCardHistory(card) },
    { label: '任务历史…', run: () => openTaskHistory(card) },
    { label: `定时…${(card.schedule && card.schedule.enabled) ? ' ✓' : ''}`, run: () => openScheduleEditor(card) },
    ...(card.kind === 'shortcut' ? [{ label: '改目标…', run: async () => {
      const t = await askText('快捷方式的目标（exe / lnk / 文件夹 / 网址）', card.target || '');
      if (!t) return;
      card.target = t;
      card.title = t.split(/[\\/]/).filter(Boolean).pop() || card.title;
      card.iconV = Date.now();
      await save(); renderBoard();
    } }, { label: '换图标…', run: () => { card.iconV = Date.now(); save(); renderBoard(); } }] : []),
    { label: '存成模板…', run: () => saveTemplateFromCard(card) },
    { label: `排列：${card.layout === 'col' ? '一行一个（点切换）' : '自动横排（点切换）'}`, run: async () => {
      card.layout = card.layout === 'col' ? 'auto' : 'col';
      await save(); renderBoard();
    } },
    { label: `标题：${card.hideHead ? '已收起（点展开）' : '显示中（点收起，小格子省地方）'}`, run: async () => {
      setHeadShown(card, card.hideHead);
      await save(); renderBoard();
    } },
    { label: `结果显示：${{ inline: '卡片内', popup: '弹窗', none: '不显示' }[card.resultMode || 'inline'] || '卡片内'}（点切换）`, run: async () => {
      const order = ['inline', 'popup', 'none'];
      const cur = order.indexOf(card.resultMode || 'inline');
      card.resultMode = order[(cur + 1) % order.length];
      if (card.resultMode === 'none') { results.delete(card.id); delete card.lastResult; }
      await save(); renderBoard();
    } },
    { label: `撑满高度：${card.fill ? '开（点关）' : '关（点开）'}`, run: async () => {
      card.fill = !card.fill;
      await save(); renderBoard();
    } },
    { label: '改标题', run: async () => {
      const t = await askText('卡片名字', card.title);
      if (!t) return;
      card.title = t; await save(); renderBoard();
    } },
    { sep: true },
    ...sizes,
    { sep: true },
    ...(moveTo.length ? [{ label: '移到页…', run: () => openMenu(e, moveTo) }] : []),
    { label: '复制一张', run: async () => {
      const copy = JSON.parse(JSON.stringify(card));
      copy.id = `c${Date.now()}`;
      copy.title = `${card.title} 副本`;
      const spot = freeSpot(copy.gw || 6, copy.gh || 3, copy.page);
      copy.gx = spot.gx; copy.gy = spot.gy;
      const idx = cfg.cards.findIndex((c) => c.id === card.id);
      cfg.cards.splice(idx + 1, 0, copy);
      await save(); renderBoard();
    } },
    { label: card.locked ? '解锁位置' : '锁定位置（防误拖）', run: async () => {
      card.locked = !card.locked;
      if (!card.locked) delete card.locked;
      await save(); renderBoard();
      toast(card.locked ? '已锁定，拖不动了' : '已解锁', 2000);
    } },
    ...(cfg.pages.length > 1 ? [{
      label: '复制到别的页…',
      run: () => openMenu(e, cfg.pages.filter((p) => p.id !== card.page).map((p) => ({
        label: `→ ${p.title}`,
        run: async () => {
          const copy = JSON.parse(JSON.stringify(card));
          copy.id = `c${Date.now()}`;
          copy.page = p.id;
          const spot = freeSpot(copy.gw || 6, copy.gh || 3, p.id);
          copy.gx = spot.gx; copy.gy = spot.gy;
          cfg.cards.push(copy);
          await save();
          renderBoard();
          toast(`已复制到「${p.title}」`);
        },
      }))),
    }] : []),
    { sep: true },
    { label: '删除这张', danger: true, run: async () => {
      if (!confirm(`删除卡片「${card.title}」？`)) return;
      cfg.cards = cfg.cards.filter((c) => c.id !== card.id);
      await save(); renderBoard();
    } },
  ]);
}

function writeBinding(w, value) {
  const b = w.binding;
  if (!b) return Promise.resolve();
  return api.send('/api/bind', 'POST', { ...b, value })
    .then((r) => toast(r.ok ? `已写入 ${b.kind === 'file' ? `${b.key}` : b.kind} = ${value}` : `写入失败 ${r.status ?? ''}`, 3000))
    .catch((e) => toast(`写入失败：${e.message}`, 4000));
}

/* ---------------- 加控件 ---------------- */

function defaultWidget(type) {
  switch (type) {
    case 'status': return { type: 'status', label: '端口 xxxx', probe: { kind: 'port', port: 8080 }, interval: 5 };
    case 'toggle': return { type: 'toggle', onLabel: '开', on: { kind: 'cmd', line: 'echo on' }, off: { kind: 'cmd', line: 'echo off' } };
    case 'button': return { type: 'button', label: '执行', run: { kind: 'cmd', line: 'echo hi' } };
    case 'radio': return { type: 'radio', label: '选一个', value: 'a', options: [{ label: 'A', value: 'a' }, { label: 'B', value: 'b' }] };
    case 'slider': return { type: 'slider', label: '数值', min: 0, max: 100, step: 1, value: 50, binding: { kind: 'file', path: '', key: '' } };
    case 'text': return { type: 'text', placeholder: '输入…', button: '执行', binding: { kind: 'file', path: '', key: '' }, run: { kind: 'cmd', line: 'echo {{text}}' } };
    case 'form': return { type: 'form', submitLabel: '执行', fields: [{ name: 'f1', label: '参数1', default: '' }], run: { kind: 'cmd', line: 'echo {{f1}}' } };
    case 'log': return { type: 'log', lines: 6, interval: 8 };
    case 'image': return { type: 'image', sources: [], interval: 0, fit: 'contain', radius: 8, click: 'lightbox' };
    case 'video': return { type: 'video', source: '', fit: 'contain', loop: false, muted: false, autoplay: false, noControls: false, radius: 8 };
    case 'web': return { type: 'web', url: '', label: '', radius: 8, viewportW: 1280, viewportH: 800, cropX: 0, cropY: 0, cropW: 0, cropH: 0, fit: 'contain' };
    case 'view': return { type: 'view', view: 'web', url: '', label: '', radius: 8, viewportW: 1280, viewportH: 800, cropX: 0, cropY: 0, cropW: 0, cropH: 0, fit: 'contain' };
    case 'weather': return { type: 'weather', city: '', label: '', radius: 8 };
    case 'shortcuts': return { type: 'shortcuts', items: [] };
    case 'divider': return { type: 'divider', label: '分节标题' };
    default: return { type: 'text', placeholder: '输入…' };
  }
}

function addWidgetMenu(e, card) {
  const types = [
    ['status', '状态灯'], ['toggle', '开关'], ['button', '按钮'], ['radio', '单选'],
    ['slider', '滑杆'], ['form', '多字段表单'], ['text', '输入框'], ['image', '图片'], ['video', '视频'], ['view', '通用视图'], ['web', '网页'], ['weather', '天气'], ['shortcuts', '脚本快捷方式'], ['log', '日志'], ['divider', '分隔标题'],
  ].map(([t, label]) => ({
    label,
    run: async () => {
      card.widgets = card.widgets || [];
      const nw = defaultWidget(t); ensureWidgetId(card, nw); card.widgets.push(nw);
      ensureSubLayout(card);   // 新控件先算好格子，别把没坐标的控件写进盘
      await save(); renderBoard();
      openCardEditor(card);
    },
  }));
  openMenu(e, [
    { label: '加控件（先加模板，再改 JSON）', run: () => {} },
    { sep: true },
    ...types,
    { sep: true },
    // 标题收起以后卡片头上没有能右键的地方，这里给一个稳的入口
    { label: '卡片菜单…', run: () => cardMenu(e, card) },
  ]);
}

/* ---------------- 卡片文件 ---------------- */

let filesCard = null;
let filesCurrent = null;

async function openFiles(card) {
  filesCard = card;
  filesCurrent = null;
  $('#files-title').textContent = `卡片文件：${card.title}`;
  $('#files-text').value = '';
  $('#files-msg').textContent = '';
  $('#files-modal').classList.remove('hidden');
  await refreshFiles();
}

async function refreshFiles() {
  const box = $('#files-items');
  try {
    const r = await api.get(`/api/cardfiles?card=${encodeURIComponent(filesCard.id)}`);
    box.innerHTML = '';
    if (!r.files.length) box.appendChild(el('div', 'label', '（空，还没有文件）'));
    for (const name of r.files) {
      const b = el('button', name === filesCurrent ? 'active' : '', name);
      b.onclick = () => loadCardFile(name);
      box.appendChild(b);
    }
    $('#files-msg').textContent = r.dir;
  } catch (e) {
    box.innerHTML = '';
    $('#files-msg').textContent = `读取失败：${e.message}`;
  }
}

async function loadCardFile(name) {
  try {
    const r = await api.get(`/api/cardfile?card=${encodeURIComponent(filesCard.id)}&name=${encodeURIComponent(name)}`);
    filesCurrent = name;
    $('#files-text').value = r.content;
    $('#files-msg').textContent = `打开了 ${name}`;
    await refreshFiles();
  } catch (e) {
    $('#files-msg').textContent = `打不开：${e.message}`;
  }
}

$('#files-save').onclick = async () => {
  if (!filesCurrent) {
    const n = await askText('文件名（带扩展名）', 'notes.txt');
    if (!n) return;
    filesCurrent = n;
  }
  try {
    await api.send('/api/cardfile', 'PUT', { card: filesCard.id, name: filesCurrent, content: $('#files-text').value });
    $('#files-msg').textContent = `已保存 ${filesCurrent}`;
    await refreshFiles();
  } catch (e) {
    $('#files-msg').textContent = `保存失败：${e.message}`;
  }
};

$('#files-new').onclick = async () => {
  const n = await askText('新文件名（带扩展名）', 'notes.txt');
  if (!n) return;
  filesCurrent = n;
  $('#files-text').value = '';
  $('#files-msg').textContent = `新建中：写点东西再按保存 → ${n}`;
};

$('#files-close').onclick = $('#files-cancel').onclick = () => $('#files-modal').classList.add('hidden');

/* ---------------- 控件表单编辑 ---------------- */

let widgetTarget = null;
let widgetReader = null;

let widgetAfterSave = null;
async function openWidgetEditor(card, widget, after) {
  ensureWidgetId(card, widget);
  widgetTarget = { cardId: card.id, index: (card.widgets || []).indexOf(widget) };
  widgetAfterSave = after || null;
  const { el: form, read } = buildWidgetForm(widget);
  widgetReader = read;
  const body = $('#form-body');
  body.innerHTML = '';
  body.appendChild(form);
  $('#form-title').textContent = `编辑控件 · ${widget.type}`;
  $('#form-msg').textContent = '';
  $('#form-modal').classList.remove('hidden');
}

$('#form-close').onclick = $('#form-cancel').onclick = () => $('#form-modal').classList.add('hidden');
$('#form-save').onclick = async () => {
  try {
    const updated = widgetReader();
    const card = cfg.cards.find((c) => c.id === widgetTarget.cardId);
    card.widgets[widgetTarget.index] = updated;
    const ok = await save();
    if (!ok) { $('#form-msg').textContent = '保存失败，配置没保存'; return; }
    $('#form-modal').classList.add('hidden');
    if (widgetAfterSave) { widgetAfterSave(); renderBoard(); } else renderBoard();
  } catch (e) {
    $('#form-msg').textContent = `保存失败：${e.message}`;
  }
};

$('#form-del').onclick = async () => {
  if (!widgetTarget) return;
  if (!confirm('删掉这个控件？')) return;
  const card = cfg.cards.find((c) => c.id === widgetTarget.cardId);
  if (!card || !Array.isArray(card.widgets)) return;
  card.widgets.splice(widgetTarget.index, 1);
  const ok = await save();
  if (!ok) { $('#form-msg').textContent = '删除失败，配置没保存'; return; }
  $('#form-modal').classList.add('hidden');
  renderBoard();
};

/* ---------------- 编辑 ---------------- */

let editingCard = null;
const WIDGET_LABELS = {
  status: '状态灯', toggle: '开关', button: '按钮', buttons: '按钮组', radio: '单选',
  slider: '滑杆', form: '表单', text: '输入框', image: '图片', video: '视频', web: '网页', weather: '天气', shortcuts: '脚本快捷方式', log: '日志', divider: '分节标题',
  view: '通用视图',
};

function probeSummary(p) {
  if (!p || !p.kind) return '';
  if (p.kind === 'port') return `端口 ${p.port ?? ''}`;
  if (p.kind === 'http') return `网址 ${p.url || ''}`;
  if (p.kind === 'proc') return `进程 ${p.image || ''}`;
  if (p.kind === 'file') return `文件 ${p.path || ''}`;
  if (p.kind === 'service') return `服务 ${p.name || ''}`;
  if (p.kind === 'script') return `脚本 ${p.scriptKind || 'ps'} ${p.script || ''}`;
  return String(p.kind);
}

function widgetSummary(w) {
  if (w.type === 'status') {
    const p = w.probe || {};
    const s = probeSummary(p);
    return s ? `盯${s}` : '没设探测';
  }
  if (w.type === 'toggle') {
    const tail = w.probe && w.probe.kind ? `（跟${probeSummary(w.probe)}走）` : '（纯手动）';
    return `开/关${tail}`;
  }
  if (w.type === 'slider') {
    return `${w.min ?? 0}–${w.max ?? 100}${w.run ? '，执行时传 {{value}}' : ''}`;
  }
  if (w.type === 'shortcuts') return `${(w.items || []).length} 条快捷方式`;
  if (w.type === 'form') return `${(w.fields || []).length} 个字段`;
  if (w.type === 'radio') return `${(w.options || []).length} 个选项`;
  if (w.type === 'log') return `看 ${w.file || '动作日志'}`;
  if (w.type === 'image') {
    const rnd = String(w.random || '').trim();
    if (rnd === 'pixiv') return '随机图（Pixiv，失败换备选）';
    if (rnd === 'picsum') return '随机图（Picsum）';
    const n = imageSources(w).length;
    return n ? `图片 ${n} 张` : '图片（未设置）';
  }
  if (w.type === 'weather') return `天气 ${w.label || w.city || '未设置城市'}`;
  if (w.type === 'video') {
    const s = String(w.source || '').trim();
    if (!s) return '视频（未设置）';
    const name = s.split(/[\\/]/).pop().split('?')[0];
    return `视频 ${name}`;
  }
  if (w.type === 'web') {
    const u = String(w.url || '').trim();
    const cw = Number(w.cropW);
    const ch = Number(w.cropH);
    const crop = cw > 0 && ch > 0 ? `（取景 ${cw}×${ch}）` : '';
    return u ? `网页${crop} ${u}` : `网页${crop}（未设置）`;
  }
  if (w.type === 'view') {
    const v = String(w.view || 'web');
    if (v === 'web') {
      const u = String(w.url || '').trim();
      const cw = Number(w.cropW);
      const ch = Number(w.cropH);
      const crop = cw > 0 && ch > 0 ? `（取景 ${cw}×${ch}）` : '';
      return u ? `网页视图${crop} ${u}` : `网页视图${crop}（未设置）`;
    }
    if (v === 'image') { const n = imageSources(w).length; return `图片视图${n ? ` ${n} 张` : '（未设置）'}`; }
    if (v === 'video') { const s = String(w.source || '').trim(); return s ? `视频视图 ${s.split(/[\\/]/).pop().split('?')[0]}` : '视频视图（未设置）'; }
    return `文本视图 ${String(w.text || w.label || '').slice(0, 40)}`;
  }
  return '';
}

function openCardEditor(card) {
  const overlay = el('div', 'modal');
  const box = el('div', 'modal-box wide');
  const head = el('div', 'modal-head');
  const discard = async () => {
    overlay.remove();
    try { const fresh = await api.get('/api/config'); if (fresh && fresh.cards) { Object.assign(cfg, fresh); renderBoard(); } } catch { /* 拉不回来就按内存里的 */ }
  };
  const x = el('button', 'ghost', '×');
  x.onclick = () => discard();
  head.append(el('strong', '', `卡片：${card.title}`), x);

  const body = el('div', 'card-editor');
  const row = (label, input) => {
    const r = el('div', 'wrow');
    r.append(el('span', 'label', label), input);
    return r;
  };

  const titleIn = el('input');
  titleIn.value = card.title || '';
  const descIn = el('input');
  descIn.placeholder = '一句话说明这张卡干什么（会进功能清单）';
  descIn.value = card.desc || '';

  const fsin = el('input');
  fsin.type = 'number'; fsin.min = '8'; fsin.max = '60'; fsin.step = '1';
  fsin.placeholder = '留空 = 跟着卡片大小自动';
  fsin.style.width = '150px';
  if (card.fs) fsin.value = String(card.fs);

  const pageIn = el('select');
  for (const p of cfg.pages) {
    const o = el('option', '', p.title);
    o.value = p.id;
    if (card.page === p.id) o.selected = true;
    pageIn.appendChild(o);
  }

  const modeIn = el('select');
  for (const [v, l] of [['', '卡片内（默认）'], ['inline', '卡片内'], ['popup', '弹窗'], ['none', '不显示']]) {
    const o = el('option', '', l);
    o.value = v;
    if ((card.resultMode || '') === v) o.selected = true;
    modeIn.appendChild(o);
  }
  modeIn.value = card.resultMode || '';

  const inputsIn = el('textarea');
  inputsIn.rows = 3;
  inputsIn.placeholder = '[{"name":"prompt","label":"提示词","type":"textarea","default":""}]';
  inputsIn.title = '卡片级共享参数：JSON 数组；字段与表单一致（name/label/type/default/options/required/min/max/step/placeholder/hint/rows）';
  inputsIn.value = JSON.stringify(Array.isArray(card.inputs) ? card.inputs : [], null, 2);

  body.append(row('标题', titleIn), row('说明', descIn), row('页面', pageIn), row('结果显示', modeIn), row('字号（px）', fsin), row('卡片参数 inputs', inputsIn));

  const listTitle = el('div', 'hint', '控件（从上到下就是卡片里的顺序；点 ✎ 改细节）');
  const list = el('div', 'wlist');
  const err = el('div', 'hint bad');

  const rebuild = () => {
    list.textContent = '';
    card.widgets = Array.isArray(card.widgets) ? card.widgets : [];
    for (const w of card.widgets) ensureWidgetId(card, w);
    card.widgets.forEach((w, i) => {
      const line = el('div', 'wline');
      line.append(el('span', 'wtype', WIDGET_LABELS[w.type] || w.type));
      line.append(el('span', 'wsum', widgetSummary(w)));
      const tools = el('span', 'wt');
      const mk = (txt, title, fn, cls = 'ghost') => {
        const b = el('button', cls, txt);
        b.title = title;
        b.onclick = async (e) => { e.stopPropagation(); await fn(); };
        return b;
      };
      tools.append(
        mk('✎', '编辑', () => openWidgetEditor(card, w, () => { rebuild(); })),
        mk('↑', '上移', () => { if (i > 0) { [card.widgets[i - 1], card.widgets[i]] = [card.widgets[i], card.widgets[i - 1]]; rebuild(); } }),
        mk('↓', '下移', () => { if (i < card.widgets.length - 1) { [card.widgets[i + 1], card.widgets[i]] = [card.widgets[i], card.widgets[i + 1]]; rebuild(); } }),
        mk('⧉', '复制', () => { const copy = JSON.parse(JSON.stringify(w)); delete copy.id; card.widgets.splice(i + 1, 0, copy); rebuild(); }),
        mk('✕', '删掉', () => { card.widgets.splice(i, 1); rebuild(); }, 'ghost danger'),
      );
      line.appendChild(tools);
      list.appendChild(line);
    });
    if (!card.widgets.length) list.appendChild(el('div', 'hint', '还没有控件。点下面「＋ 加控件」。'));
  };
  rebuild();

  const addBtn = el('button', 'ghost', '＋ 加控件');
  addBtn.onclick = (e) => {
    const types = Object.keys(WIDGET_LABELS).map((t) => ({ label: WIDGET_LABELS[t], run: () => { const nw = defaultWidget(t); ensureWidgetId(card, nw); card.widgets.push(nw); rebuild(); } }));
    openMenu(e, types);
  };

  body.append(listTitle, list, addBtn, err);
  // 控件列表里的改动都在内存里，取消时由 discard() 统一拉回磁盘版本

  const foot = el('div', 'modal-foot');
  const advanced = el('button', 'ghost', '高级（JSON）');
  advanced.onclick = () => {
    overlay.remove();
    openJsonEditor(card);
  };
  const cancel = el('button', 'ghost', '取消');
  cancel.onclick = () => discard();
  const saveBtn = el('button', 'primary', '保存');
  saveBtn.onclick = async () => {
    try {
      card.title = titleIn.value.trim() || card.title;
      card.desc = descIn.value.trim();
      card.page = pageIn.value;
      if (modeIn.value) card.resultMode = modeIn.value; else delete card.resultMode;
      if (card.resultMode === 'none') { results.delete(card.id); delete card.lastResult; }
      const fsv = Number(fsin.value);
      card.fs = fsv >= 8 && fsv <= 60 ? Math.round(fsv) : undefined;
      const rawInputs = inputsIn.value.trim();
      if (rawInputs) {
        let parsedInputs;
        try { parsedInputs = JSON.parse(rawInputs); } catch (e) { throw new Error(`卡片参数 JSON 解析失败：${e.message}`); }
        if (!Array.isArray(parsedInputs)) throw new Error('卡片参数 inputs 必须是数组');
        if (parsedInputs.length) card.inputs = parsedInputs; else delete card.inputs;
      } else {
        delete card.inputs;
      }
      ensureSubLayout(card);   // 编辑器里加的新控件同样先算格子
      const ok = await save();
      if (!ok) { err.textContent = '保存失败：配置没保存'; return; }
      overlay.remove();
      renderBoard();
      toast('卡片已保存');
    } catch (e) {
      err.textContent = `保存失败：${e.message}`;
    }
  };
  foot.append(advanced, cancel, saveBtn);
  box.append(head, body, foot);
  overlay.appendChild(box);
  overlay.onclick = (e) => { if (e.target === overlay) overlay.remove(); };
  document.body.appendChild(overlay);
}

function openJsonEditor(card) {
  editingCard = card;
  $('#modal-title').textContent = `编辑卡片：${card.title}`;
  $('#modal-text').value = JSON.stringify({ title: card.title, desc: card.desc || '', size: card.size, page: card.page, resultMode: card.resultMode || '', inputs: card.inputs || [], widgets: card.widgets }, null, 2);
  $('#modal-msg').textContent = '改完点保存；标题/说明/页面这些常用项也能在卡片右键里改';
  $('#modal').classList.remove('hidden');
}
$('#modal-close').onclick = $('#modal-cancel').onclick = () => $('#modal').classList.add('hidden');
$('#modal-save').onclick = async () => {
  try {
    const obj = JSON.parse($('#modal-text').value);
    const idx = cfg.cards.findIndex((c) => c.id === editingCard.id);
    const nextWidgets = Array.isArray(obj.widgets) ? obj.widgets : [];
    const nextCard = { ...cfg.cards[idx], title: obj.title, desc: obj.desc ?? cfg.cards[idx].desc, size: obj.size, page: obj.page || cfg.cards[idx].page, widgets: nextWidgets };
    if (obj.resultMode !== undefined) { if (obj.resultMode) nextCard.resultMode = obj.resultMode; else delete nextCard.resultMode; }
    if (nextCard.resultMode === 'none') { results.delete(nextCard.id); delete nextCard.lastResult; }
    if (Array.isArray(obj.inputs) && obj.inputs.length) nextCard.inputs = obj.inputs; else delete nextCard.inputs;
    for (const w of nextWidgets) ensureWidgetId(nextCard, w);
    cfg.cards[idx] = nextCard;
    const ok = await save();
    if (!ok) { $('#modal-msg').textContent = '保存失败：配置没保存'; return; }
    $('#modal').classList.add('hidden');
    renderBoard();
  } catch (e) {
    $('#modal-msg').textContent = `保存失败：${e.message}`;
  }
};

/* ---------------- 起点 ---------------- */

function dbg(msg) {
  try { fetch('/api/debug', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(msg) }); } catch { /* ignore */ }
}

for (const t of ['dragenter', 'dragover']) {
  document.addEventListener(t, (e) => {
    const hasFiles = e.dataTransfer && [...(e.dataTransfer.types || [])].some((x) => x === 'Files');
    if (!hasFiles) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'copy';
  });
}
document.addEventListener('drop', (e) => {
  const files = e.dataTransfer && e.dataTransfer.files ? [...e.dataTransfer.files] : [];
  const dirMap = new Map();
  const items = e.dataTransfer && e.dataTransfer.items ? [...e.dataTransfer.items] : [];
  items.forEach((it, i) => {
    if (!files[i] || typeof it.webkitGetAsEntry !== 'function') return;
    let en = null;
    try { en = it.webkitGetAsEntry(); } catch { en = null; }
    if (en && en.isDirectory) dirMap.set(files[i], true);
  });
  const rawPath = files[0] ? ((files[0].path) || (window.fishdeck ? window.fishdeck.pathForFile(files[0]) : '') || '') : '';
  dbg({ ev: 'drop', n: files.length, names: files.map((f) => f.name).slice(0, 5), hasBridge: Boolean(window.fishdeck), path: String(rawPath).slice(0, 200) });
  if (!files.length) return;
  e.preventDefault();
  e.stopPropagation();
  dropFilesAt(files, e.clientX, e.clientY, dirMap).catch((err) => toast(`拖进来失败：${err.message}`, 5000));
}, true);

document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') { $('#modal').classList.add('hidden'); $('#files-modal').classList.add('hidden'); $('#form-modal').classList.add('hidden'); const lb = document.getElementById('lightbox-modal'); if (lb) { const v = lb.querySelector('video'); if (v) v.pause(); lb.remove(); } closeMenu(); }
});

applyUiZoom();
load()
  .then(() => {
    // 深链：#hist=<卡片 id> 直接打开那张卡的执行历史
    const m = /^#hist=(.+)$/.exec(location.hash || '');
    if (!m) return;
    const card = cfg.cards.find((c) => c.id === decodeURIComponent(m[1]));
    if (card) openCardHistory(card);
  })
  .catch((e) => { document.body.innerHTML = `<pre style="padding:24px;color:#ff8a8a">加载失败：${e.message}</pre>`; });

/* ---- 前端版本戳：改完 app.js / style.css，窗口自己刷新，不用手动重开 ---- */
async function watchVersion() {
  try {
    const v = await (await fetch('/api/version', { cache: 'no-store' })).json();
    const key = `${v.app}:${v.css}`;
    const last = localStorage.getItem('fishdeck.ver');
    if (last && last !== key) {
      localStorage.setItem('fishdeck.ver', key);
      // 正在编辑或开着对话框时别硬刷新，提示他手动点 ↻
      const busy = document.body.classList.contains('editing')
        || [...document.querySelectorAll('.modal')].some((m) => !m.classList.contains('hidden'));
      if (!busy) { location.reload(); return; }
      toast('界面文件更新了，点右上 ↻ 刷新', 4000);
    } else {
      localStorage.setItem('fishdeck.ver', key);
    }
  } catch {}
  setTimeout(watchVersion, 15000);
}
watchVersion();

// 调试口：CDP 验收时用来开各种对话框（不进 UI，不影响使用）
window.__fd = { openJsonEditor, openFiles, openBackups, openCardHistory, openWidgetEditor, openCardEditor, openLookPanel, openResultModal, moveCardToPage, findFreeSpot, arrangePage, dropFilesAt, get cfg() { return cfg; } };
