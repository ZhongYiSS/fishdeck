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
const BUILD = '2026-12-13a';   // 改前端就换一下，方便一眼确认加载的是哪版
document.documentElement.dataset.build = BUILD;
if (document.title === '卡片台') document.title = '卡片台 · ' + BUILD;
const verBadge = document.getElementById('ver-badge');
if (verBadge) { verBadge.textContent = BUILD; verBadge.title = '构建 ' + BUILD; }

/* 控件「记得上次填的值」：按 卡片 id + 控件序号 存 localStorage */
function wkey(card, w) { return `fishdeck.vals.${card.id}.${(card.widgets || []).indexOf(w)}`; }
function recall(card, w, field) {
  try { return localStorage.getItem(`${wkey(card, w)}.${field}`); } catch { return null; }
}
function remember(card, w, field, v) {
  try { localStorage.setItem(`${wkey(card, w)}.${field}`, String(v)); } catch { /* 隐私模式就算了 */ }
}
function forgetWidgetVals(card, w) {
  try {
    const prefix = wkey(card, w);
    Object.keys(localStorage).filter((k) => k.startsWith(prefix)).forEach((k) => localStorage.removeItem(k));
  } catch { /* 同上 */ }
}
let editing = false;
const pollers = new Map(); // widgetKey -> timer
const results = new Map();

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


/* 通用表单弹窗：一次问好几项（快捷方式 / 命令 / 脚本卡都用它） */
function askFields(title, fields) {
  return new Promise((resolve) => {
    const wrap = el('div', 'askwrap');
    const box = el('div', 'askbox');
    box.appendChild(el('div', 'asktitle', title || ''));
    const inputs = {};
    for (const f of fields) {
      const row = el('div', 'askfield');
      row.appendChild(el('label', '', f.label || f.name));
      let input;
      if (f.type === 'select') {
        input = el('select');
        for (const [v, label] of f.options) {
          const o = el('option', '', label);
          o.value = v;
          input.appendChild(o);
        }
        input.value = f.value != null ? f.value : (f.options[0] || [''])[0];
      } else if (f.type === 'radio') {
        input = el('div', 'askradio');
        const opts = f.options || [];
        opts.forEach(([v, label], idx) => {
          const lab = el('label', 'radioitem');
          const inp = el('input');
          inp.type = 'radio';
          inp.name = `ask_${f.name}`;
          inp.value = v;
          if ((f.value != null ? f.value : opts[0][0]) === v) inp.checked = true;
          lab.append(inp, el('span', '', label));
          input.appendChild(lab);
        });
        input._get = () => { const hit = input.querySelector('input:checked'); return hit ? hit.value : (opts[0] ? opts[0][0] : ''); };
      } else if (f.type === 'textarea') {
        input = el('textarea');
        input.rows = f.rows || 4;
        input.value = f.value || '';
      } else {
        input = el('input');
        input.type = 'text';
        input.value = f.value || '';
      }
      row.appendChild(input);
      if (f.browse && window.fishdeck && window.fishdeck.pickFile) {
        const b = el('button', 'ghost', '浏览…');
        b.onclick = async () => {
          const picked = await window.fishdeck.pickFile({ folder: f.browse === 'folder', multi: f.browse === 'multi' });
          const list = Array.isArray(picked) ? picked : (picked ? [picked] : []);
          if (!list.length) return;
          if (f.browse === 'multi') {
            const cur = input.value.trim();
            input.value = (cur ? cur + '\n' : '') + list.join('\n');
          } else {
            input.value = list[0];
          }
        };
        row.appendChild(b);
      }
      if (f.hint) row.appendChild(el('div', 'hint', f.hint));
      box.appendChild(row);
      inputs[f.name] = input;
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
      for (const [name, input] of Object.entries(inputs)) out[name] = input._get ? input._get() : input.value;
      done(out);
    };
    cancel.onclick = () => done(null);
    wrap.onclick = (e) => { if (e.target === wrap) done(null); };
    document.addEventListener('keydown', onKey, true);
    setTimeout(() => { const first = Object.values(inputs)[0]; if (first) first.focus(); }, 0);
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
async function loadTemplates() {
  if (!templateCache) {
    try { templateCache = (await api.get('/api/templates')).templates || []; } catch { templateCache = []; }
  }
  return templateCache;
}

async function saveTemplateFromCard(card) {
  const name = await askText('模板名字（以后「＋ 新卡片」里会出现）', card.title);
  if (!name) return;
  const list = await loadTemplates();
  list.push({ id: `t${Date.now()}`, name, size: card.size || 'm', widgets: JSON.parse(JSON.stringify(card.widgets || [])) });
  await api.send('/api/templates', 'PUT', { templates: list });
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
      cfg.cards.push({ id: `c${Date.now()}`, page: pageId, title, size: t.size || 'm', widgets: JSON.parse(JSON.stringify(t.widgets || [])) });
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

const WIDE_WIDGETS = new Set(['status', 'slider', 'form', 'text', 'log', 'shortcuts', 'divider']);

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
    const gh = w.type === 'log' ? 3 : 1;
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
  body.style.overflowX = 'hidden';
  // 只差一点点（≤6px）就别冒出滚动条，那 2px 是行高除不尽留下的
  body.style.overflowY = body.scrollHeight > body.clientHeight + 6 ? 'auto' : 'hidden';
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
  const setMode = async (v) => { if (v) w.resultMode = v; else delete w.resultMode; await save(); renderBoard(); };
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
  if (card.lastResult && card.lastResult.ok === false) node.classList.add('failed');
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
      const t = (b.textContent || '').trim();
      if (t && !t.startsWith(card.title)) b.textContent = `${card.title} ${t}`;
      b.title = t ? `${card.title} · ${t}` : card.title;
    }
  }
  node.appendChild(body);

  if (card.lastResult && card.lastResult.ok === false) {
    const bar = el('button', 'failbar');
    const when = new Date(card.lastResult.at || Date.now()).toLocaleTimeString('zh-CN', { hour12: false });
    bar.textContent = `✗ 上次失败 exit=${card.lastResult.exitCode}　${when}　点我看历史`;
    bar.onclick = (e) => { e.stopPropagation(); openCardHistory(card); };
    node.appendChild(bar);
  }

  const res = results.get(card.id);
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
    if (e.target.closest('button, input, select, textarea, a, label, .widget, .card-head, .resize')) return;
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

function renderWidget(card, w) {
  switch (w.type) {
    case 'status': return statusWidget(card, w);
    case 'ports': return portsWidget(card, w);
    case 'toggle': return toggleWidget(card, w);
    case 'button': return buttonWidget(card, w);
    case 'buttons': {
      const row = el('div', 'row');
      for (const b of w.items || []) row.appendChild(buttonEl(card, b.label, b.run, { ...b, resultMode: b.resultMode || w.resultMode }));
      return row;
    }
    case 'shortcuts': return shortcutsWidget(card, w);
    case 'radio': return radioWidget(card, w);
    case 'slider': return sliderWidget(card, w);
    case 'form': return formWidget(card, w);
    case 'text': return textWidget(card, w);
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
        doRun(card, spec, null, it.name || '运行');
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
  const qs = new URLSearchParams({ kind: p.kind });
  if (p.kind === 'port') qs.set('port', p.port);
  if (p.kind === 'http') qs.set('url', p.url);
  if (p.kind === 'proc') qs.set('image', p.image);
  if (p.kind === 'file') qs.set('path', p.path);

  const key = `${card.id}:${w.label || p.kind}`;
  const tick = async () => {
    try {
      const r = await api.get(`/api/probe?${qs}`);
      dot.className = `dot ${r.up ? 'up' : 'down'}`;
      val.textContent = r.value ?? '';
    } catch {
      dot.className = 'dot bad';
      val.textContent = '探测失败';
    }
  };
  tick();
  pollers.set(key, setInterval(tick, Math.max(2000, Number(w.interval || 5) * 1000)));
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
  const tick = async () => {
    if (!ports.length) return;
    try {
      const r = await api.get(`/api/probe?kind=port&ports=${ports.join(',')}`);
      for (const it of rows) {
        const info = (r.results || {})[String(it.port)] || {};
        it.dot.className = `dot ${info.up ? 'up' : 'down'}`;
        it.val.textContent = info.up ? (info.pid ? `在线 PID ${info.pid}` : '在线') : '离线';
      }
    } catch {
      for (const it of rows) { it.dot.className = 'dot bad'; it.val.textContent = '探测失败'; }
    }
  };
  tick();
  pollers.set(`${card.id}:ports`, setInterval(tick, Math.max(2000, Number(w.interval || 5) * 1000)));
  return wrap;
}

function probeQuery(p) {
  const qs = new URLSearchParams({ kind: p.kind });
  if (p.kind === 'port') qs.set('port', p.port);
  if (p.kind === 'http') qs.set('url', p.url);
  if (p.kind === 'proc') qs.set('image', p.image);
  if (p.kind === 'file') qs.set('path', p.path);
  return qs.toString();
}

function toggleWidget(card, w) {
  const wrap = el('label', 'switch');
  const input = el('input');
  input.type = 'checkbox';
  const track = el('span', 'track');
  const txt = el('span', 'txt', w.offLabel || '关');
  wrap.append(input, track, txt);

  const setOn = (on, label) => {
    input.checked = on;
    txt.textContent = label ?? (on ? (w.onLabel || '开') : (w.offLabel || '关'));
  };
  setOn(false);

  const refresh = async () => {
    if (!w.probe || input.dataset.busy) return;
    try {
      const r = await api.get(`/api/probe?${probeQuery(w.probe)}`);
      setOn(Boolean(r.up));
    } catch { /* 探测失败就保持原样 */ }
  };

  if (w.probe) {
    refresh();
    pollers.set(`${card.id}:tg:${w.probe.port ?? w.probe.kind}`, setInterval(refresh, Math.max(2000, Number(w.interval || 5) * 1000)));
  }

  input.onchange = async () => {
    const want = input.checked;
    const spec = want ? w.on : w.off;
    if (!spec) { setOn(!want); return; }
    if (w.confirm && !confirm(`${want ? '打开' : '关闭'}「${card.title}」？`)) { setOn(!want); return; }
    input.dataset.busy = '1';
    input.disabled = true;
    setOn(want, want ? '启动中…' : '关闭中…');
    try {
      await doRun(card, spec, {}, want ? '开启完成' : '关闭完成');
    } finally {
      input.disabled = false;
      delete input.dataset.busy;
      await refresh();
    }
  };
  return wrap;
}

function buttonEl(card, label, run, opt = {}) {
  const b = el('button', opt.primary ? 'primary' : (opt.danger ? 'danger' : ''), label);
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
      b.textContent = '';
      b.append(el('span', 'btn-spin'), document.createTextNode(sec >= 5 ? `等待中…（${sec}s）` : '等待中…'));
    };
    paint();
    const ticker = setInterval(paint, 1000);
    try {
      await doRun(card, run, opt.values || {}, label, { resultMode: opt.resultMode });
    } finally {
      clearInterval(ticker);
      b.textContent = label;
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
      if (w.run) await doRun(card, w.run, { value: opt.value }, `${w.label || ''} → ${opt.label ?? opt.value}`);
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
    if (w.run) await doRun(card, w.run, { value: input.value }, `${w.label || '数值'} = ${input.value}`);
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
    if (w.run) await doRun(card, w.run, { text: input.value }, w.label);
  };
  input.onkeydown = (e) => { if (e.key === 'Enter') submit(); };
  row.append(input);
  if (w.button) row.appendChild(buttonEl(card, w.button, null, { primary: true })).onclick = submit;
  return row;
}

function formWidget(card, w) {
  const wrap = el('div', 'form-grid');
  const vals = {};
  for (const f of w.fields || []) {
    const lab = el('span', 'label', f.label || f.name);
    const input = el('input');
    input.type = f.type || 'text';
    const remembered = recall(card, w, `f.${f.name}`);
    input.value = remembered !== null ? remembered : (f.default ?? '');
    input.placeholder = f.placeholder || '';
    input.style.width = f.width || '';
    vals[f.name] = input;
    input.onkeydown = (e) => { if (e.key === 'Enter' && w.run) submit(); };
    wrap.append(lab, input);
    if ((w.fields || []).length % 2 === 1 && f === w.fields[w.fields.length - 1]) {
      // 奇数个字段时补一个空格，保持两列对齐
      wrap.append(el('span'), el('span'));
    }
  }
  const submit = async () => {
    const values = {};
    for (const [k, input] of Object.entries(vals)) { values[k] = input.value; remember(card, w, `f.${k}`, input.value); }
    await doRun(card, w.run, values, w.submitLabel || '执行');
  };
  const row = el('div', 'row');
  row.appendChild(buttonEl(card, w.submitLabel || '执行', null, { primary: true, values: {} }));
  row.querySelector('button').onclick = () => { submit(); };
  wrap.appendChild(row);
  return wrap;
}

function logWidget(card, w) {
  const box = el('div', 'logbox', '…');
  const loadLog = async () => {
    try {
      const r = await api.get(`/api/logs?n=${w.lines || 6}`);
      box.textContent = r.lines.map((l) => {
        const t = (l.t || '').slice(11, 19);
        if (l.ev === 'run-end') return `${t} 结束 exit=${l.exitCode} ${l.ms}ms`;
        if (l.ev === 'run') return `${t} ${l.cardId || ''} → exit=${l.exitCode} ${l.ms}ms`;
        if (l.ev === 'config-saved') return `${t} 配置已保存`;
        return `${t} ${l.ev || 'log'}`;
      }).join('\n');
    } catch { box.textContent = '读不到日志'; }
  };
  loadLog();
  const key = `${card.id}:log`;
  pollers.set(key, setInterval(loadLog, Math.max(3000, Number(w.interval || 8) * 1000)));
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
  if (spec.danger === true && opts.confirmed !== true) {
    const what = spec.kind === 'cmd' ? (spec.line || '')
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
  const t0 = Date.now();
  try {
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
      results.set(card.id, { text: txt, ok: r.ok, at: Date.now(), out: full });
      const runMode = opts.resultMode || card.resultMode || 'inline';
      card.lastResult = { ok: !!r.ok, exitCode: r.exitCode, ms: r.ms, label: label || '', at: Date.now(), popup: runMode === 'popup' };
      try { await api.send('/api/config', 'PUT', cfg); } catch { /* 存不上不影响这次执行 */ }
      if (runMode === 'popup') {
        openResultModal(card, { text: full || '(没有输出)', ms: r.ms, ok: r.ok, exitCode: r.exitCode, label });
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
      results.set(card.id, { text: `✗ ${e.message}`, ok: false, at: Date.now() });
      card.lastResult = { ok: false, exitCode: -1, ms: 0, label: label || '', at: Date.now(), error: e.message };
      notifyDone(card, label, false, Date.now() - t0, -1);
      renderBoard();
    }
  } finally {
    if (!__handedOff) clearRunning(__key);
  }
}

function renderResultLog() {
  const box = $('#result-log');
  if (!box) return;
  box.innerHTML = '';
  for (const e of resultLog.slice(0, 20)) {
    const item = el('div', `result-item${e.ok ? '' : ' bad'}`);
    const head = el('div', 'rhead');
    head.append(el('span', 'rtitle', e.title));
    head.append(el('span', 'rmeta', `${new Date(e.at).toLocaleTimeString()}${e.ms != null ? ' · ' + e.ms + 'ms' : ''}${e.ok ? '' : ' · 失败'}`));
    item.append(head, el('pre', '', e.text || ''));
    box.appendChild(item);
  }
}

function openResultModal(card, data) {
  const res = data || results.get(card.id) || null;
  const text = data && data.text ? String(data.text)
    : res && (res.out || res.text) ? String(res.out || res.text)
    : '(这次会话里没有输出记录，可以点「执行历史」看以前的)';
  resultLog.unshift({ title: card.title, at: Date.now(), ms: res && res.ms, ok: !(res && res.ok === false), text });
  if (resultLog.length > 20) resultLog.length = 20;
  $('#result-title').textContent = `执行结果 · 最近 ${resultLog.length} 条`;
  renderResultLog();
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
    { label: `结果显示：${card.resultMode === 'popup' ? '弹窗（点切换）' : '卡片内（点切换）'}`, run: async () => {
      card.resultMode = card.resultMode === 'popup' ? 'inline' : 'popup';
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
    case 'shortcuts': return { type: 'shortcuts', items: [] };
    case 'divider': return { type: 'divider', label: '分节标题' };
    default: return { type: 'text', placeholder: '输入…' };
  }
}

function addWidgetMenu(e, card) {
  const types = [
    ['status', '状态灯'], ['toggle', '开关'], ['button', '按钮'], ['radio', '单选'],
    ['slider', '滑杆'], ['form', '多字段表单'], ['text', '输入框'], ['shortcuts', '脚本快捷方式'], ['log', '日志'], ['divider', '分隔标题'],
  ].map(([t, label]) => ({
    label,
    run: async () => {
      card.widgets = card.widgets || [];
      card.widgets.push(defaultWidget(t));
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
    await save();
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
  await save();
  $('#form-modal').classList.add('hidden');
  renderBoard();
};

/* ---------------- 编辑 ---------------- */

let editingCard = null;
const WIDGET_LABELS = {
  status: '状态灯', toggle: '开关', button: '按钮', buttons: '按钮组', radio: '单选',
  slider: '滑杆', form: '表单', text: '输入框', shortcuts: '脚本快捷方式', log: '日志', divider: '分节标题',
};

function widgetSummary(w) {
  if (w.type === 'status') {
    const p = w.probe || {};
    if (p.kind === 'port') return `盯端口 ${p.port}`;
    if (p.kind === 'http') return `盯网址 ${p.url}`;
    if (p.kind === 'proc') return `盯进程 ${p.image}`;
    return '没设探测';
  }
  if (w.type === 'toggle') {
    const tail = w.probe ? `（跟 ${w.probe.port || w.probe.kind} 走）` : '（纯手动）';
    return `开/关${tail}`;
  }
  if (w.type === 'slider') {
    return `${w.min ?? 0}–${w.max ?? 100}${w.run ? '，执行时传 {{value}}' : ''}`;
  }
  if (w.type === 'shortcuts') return `${(w.items || []).length} 条快捷方式`;
  if (w.type === 'form') return `${(w.fields || []).length} 个字段`;
  if (w.type === 'radio') return `${(w.options || []).length} 个选项`;
  if (w.type === 'log') return `看 ${w.file || '动作日志'}`;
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

  body.append(row('标题', titleIn), row('说明', descIn), row('页面', pageIn), row('字号（px）', fsin));

  const listTitle = el('div', 'hint', '控件（从上到下就是卡片里的顺序；点 ✎ 改细节）');
  const list = el('div', 'wlist');
  const err = el('div', 'hint bad');

  const rebuild = () => {
    list.textContent = '';
    card.widgets = Array.isArray(card.widgets) ? card.widgets : [];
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
        mk('⧉', '复制', () => { card.widgets.splice(i + 1, 0, JSON.parse(JSON.stringify(w))); rebuild(); }),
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
    const types = Object.keys(WIDGET_LABELS).map((t) => ({ label: WIDGET_LABELS[t], run: () => { card.widgets.push(defaultWidget(t)); rebuild(); } }));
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
      const fsv = Number(fsin.value);
      card.fs = fsv >= 8 && fsv <= 60 ? Math.round(fsv) : undefined;
      ensureSubLayout(card);   // 编辑器里加的新控件同样先算格子
      await save();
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
  $('#modal-text').value = JSON.stringify({ title: card.title, desc: card.desc || '', size: card.size, page: card.page, widgets: card.widgets }, null, 2);
  $('#modal-msg').textContent = '改完点保存；标题/说明/页面这些常用项也能在卡片右键里改';
  $('#modal').classList.remove('hidden');
}
$('#modal-close').onclick = $('#modal-cancel').onclick = () => $('#modal').classList.add('hidden');
$('#modal-save').onclick = async () => {
  try {
    const obj = JSON.parse($('#modal-text').value);
    const idx = cfg.cards.findIndex((c) => c.id === editingCard.id);
    cfg.cards[idx] = { ...cfg.cards[idx], title: obj.title, desc: obj.desc ?? cfg.cards[idx].desc, size: obj.size, page: obj.page || cfg.cards[idx].page, widgets: obj.widgets };
    await save();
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
  if (e.key === 'Escape') { $('#modal').classList.add('hidden'); $('#files-modal').classList.add('hidden'); $('#form-modal').classList.add('hidden'); closeMenu(); }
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

