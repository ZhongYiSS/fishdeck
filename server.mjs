/**
 * 卡片台（FishDeck）本地服务
 *
 * 干什么：起一个只绑 127.0.0.1 的 HTTP 服务，把 data/cards.json 渲染成卡片；
 *         卡片上的开关/按钮通过这里执行本机脚本，状态灯定时探端口/进程。
 * 什么时候用：`node server.mjs`，然后浏览器开 http://127.0.0.1:7788 。
 * 什么时候别用：不要对外暴露、不要绑 0.0.0.0（这台机器上没有鉴权）。
 * 常见坑：
 *   - 家里的 .ps1 必须是 UTF-8 带 BOM + CRLF，否则 PowerShell 5.1 按 GBK 读中文乱码；
 *   - 长任务（画师首启）要设 timeout，别让它挂死请求；
 *   - 端口探测只认 TCP 能连上，不代表那个服务一定健康。
 */
import http from 'node:http';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import net from 'node:net';
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const DATA_DIR = path.join(ROOT, 'data');
const CARDS_FILE = path.join(DATA_DIR, 'cards.json');
let lastSaveStamp = 0; // 配置最后一次写盘的时间；/api/stamp 用它判断外部改动
const LOG_DIR = path.join(DATA_DIR, 'logs');
const PUBLIC_DIR = path.join(ROOT, 'public');
const HOST = '127.0.0.1';
const PORT = Number(process.env.FISH_DECK_PORT || 7788);

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

/* ---------------- 通用 ---------------- */

function logLine(obj) {
  const line = JSON.stringify({ t: new Date().toISOString(), ...obj });
  fs.mkdirSync(LOG_DIR, { recursive: true });
  fs.appendFileSync(path.join(LOG_DIR, `${new Date().toISOString().slice(0, 10)}.log`), line + '\n');
}

function sendJson(res, code, data) {
  const body = JSON.stringify(data);
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(body);
}

function readBody(req, limit = 4 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) {
        reject(new Error('body too large'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

async function writeFileAtomic(target, content) {
  const tmp = `${target}.tmp-${process.pid}`;
  await fsp.writeFile(tmp, content, 'utf8');
  await fsp.rename(tmp, target);
}

/* ---------------- 执行 ---------------- */

const RUNNING = new Map(); // runId -> {child, startedAt}
const RUN_HISTORY = new Map(); // runId -> 终态；超时的动作之后能回来查
const ACTIVE_RUNS = new Map(); // runId -> { cardId, label, startedAt }：页面刷新后靠它恢复「运行中」
const RUN_HISTORY_MAX = 200;

function rememberRun(entry) {
  if (!entry || !entry.runId) return;
  const prev = RUN_HISTORY.get(entry.runId) || {};
  RUN_HISTORY.set(entry.runId, { ...prev, ...entry, at: entry.at || Date.now() });
  if (RUN_HISTORY.size > RUN_HISTORY_MAX) RUN_HISTORY.delete(RUN_HISTORY.keys().next().value);
}

const WIDGET_TYPES = new Set(['status', 'ports', 'button', 'buttons', 'toggle', 'slider', 'radio', 'form', 'text', 'shortcuts', 'log', 'divider']);
const RUN_KINDS = new Set(['ps', 'py', 'exe', 'cmd', 'open', 'http']);
const STRICT_CONFIG = process.env.FISH_DECK_STRICT !== '0';
let configStamp = 0; // cards.json 的写盘时刻（毫秒）；PUT 用它做乐观锁

async function stampNow() {
  const st = await fsp.stat(CARDS_FILE).catch(() => null);
  configStamp = st ? Math.round(st.mtimeMs) : 0;
  return configStamp;
}

function expandTemplate(value, ctx) {
  if (typeof value !== 'string') return value;
  return value.replace(/\{\{\s*([a-zA-Z0-9_]+)\s*\}\}/g, (_, key) => {
    const v = ctx[key];
    if (v === undefined || v === null) return '';
    return String(v);
  });
}

/* 打开外部目标（文件夹 / lnk / exe / 网址）：start 拉起后立刻返回。
   不能 spawn 完等 close——GUI 程序会继承管道句柄，等 close 会一直挂到超时。 */
function openTarget(target) {
  if (!target) throw new Error('没填目标');
  const t0 = Date.now();
  // 允许手写引号：'"C:\Tools\x.exe"' 和 C:\Tools\x.exe 都认
  const s = String(target).trim().replace(/^"(.*)"$/, '$1').replace(/^'(.*)'$/, '$1').trim();
  if (!s) throw new Error('没填目标');
  const isUrl = /^(https?|file):\/\//i.test(s);
  const isExe = /\.(exe|com)$/i.test(s);
  // 不能用 cmd /c start：父进程是以 CREATE_NO_WINDOW 起的（windowsHide），start 会把窗口也按隐藏状态拉起来，
  // 结果接口返回成功但桌面什么也看不见。文件夹/.lnk/.exe 交给 explorer 自己开；网址走 rundll32。
  // 注意：explorer.exe "C:\x\app.exe" 不会启动程序，它会当成路径去导航、最后落到「文档」。
  // 所以 .exe 直接启动；文件夹/.lnk/其它文件才交给 explorer。
  let cmd;
  let args;
  if (isUrl) { cmd = 'rundll32.exe'; args = ['url.dll,FileProtocolHandler', s]; }
  else if (isExe) { cmd = s; args = []; }
  else { cmd = 'explorer.exe'; args = [s]; }
  const child = spawn(cmd, args, { cwd: isExe ? path.dirname(s) : ROOT, detached: true, stdio: 'ignore' });
  child.unref();
  return { ok: true, exitCode: 0, signal: null, ms: Date.now() - t0, stdout: '已打开 ' + s, stderr: '', timeout: false, command: (cmd + ' ' + args.join(' ')).trim() };
}

const ICON_DIR = path.join(DATA_DIR, 'icons');
const ICON_SCRIPT = path.join(ROOT, 'scripts', 'icon.ps1');

async function ensureIconPng(target) {
  // 按「路径 + 修改时间」算缓存键；命中就直接给，避免每次都起一个 PowerShell
  let stamp = '';
  try { stamp = String(Math.round((await fsp.stat(target)).mtimeMs)); } catch { stamp = 'na'; }
  const key = crypto.createHash('sha1').update(`${target}|${stamp}`).digest('hex').slice(0, 20);
  await fsp.mkdir(ICON_DIR, { recursive: true });
  const out = path.join(ICON_DIR, `${key}.png`);
  if (fs.existsSync(out)) return out;
  await new Promise((resolve) => {
    const c = spawn('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', ICON_SCRIPT, '-Target', target, '-Out', out], { windowsHide: true, stdio: 'ignore' });
    const t = setTimeout(() => { try { c.kill(); } catch { /* ignore */ } }, 15000);
    c.on('close', () => { clearTimeout(t); resolve(); });
    c.on('error', () => { clearTimeout(t); resolve(); });
  });
  return fs.existsSync(out) ? out : null;
}

/* ---------- 配置查询与动作解析（给 /api/run 的简写形式用） ---------- */
function bad(status, msg) {
  const e = new Error(msg);
  e.status = status;
  return e;
}

async function readCardsCfg() {
  return JSON.parse(await fsp.readFile(CARDS_FILE, 'utf8'));
}

/* 保存前校验：只拦「明显写错」（类型不认识、必填缺失），未知字段一律放行 */
function validateConfig(cfg) {
  const errors = [];
  const push = (path, reason) => errors.push({ path, reason });
  const checkRun = (run, p) => {
    if (!run) return;
    const k = String(run.kind || '');
    if (!RUN_KINDS.has(k)) return push(`${p}.kind`, `不认识的执行类型「${k}」`);
    if ((k === 'ps' || k === 'py') && !String(run.script || '').trim()) push(`${p}.script`, '缺脚本路径');
    if (k === 'open' && !String(run.target || '').trim()) push(`${p}.target`, '缺打开目标');
    if (k === 'http' && !String(run.url || '').trim()) push(`${p}.url`, '缺 url');
  };
  if (!Array.isArray(cfg.pages)) push('pages', '必须是数组');
  if (!Array.isArray(cfg.cards)) push('cards', '必须是数组');
  const ids = new Set();
  (Array.isArray(cfg.cards) ? cfg.cards : []).forEach((c, i) => {
    if (!c || typeof c !== 'object') return push(`cards[${i}]`, '卡片不是对象');
    const id = String(c.id || '').trim();
    if (!id) push(`cards[${i}].id`, '缺少 id');
    else if (ids.has(id)) push(`cards[${i}].id`, `id 重复：${id}`);
    else ids.add(id);
    if (c.widgets !== undefined && !Array.isArray(c.widgets)) push(`cards[${i}].widgets`, '必须是数组');
    (Array.isArray(c.widgets) ? c.widgets : []).forEach((w, j) => {
      const wp = `cards[${i}].widgets[${j}]`;
      if (!w || typeof w !== 'object') return push(wp, '控件不是对象');
      const t = String(w.type || '');
      if (!WIDGET_TYPES.has(t)) return push(`${wp}.type`, `不认识的控件类型「${t}」`);
      if (t === 'status') {
        const k = String((w.probe && w.probe.kind) || '');
        if (!['port', 'http', 'proc', 'file'].includes(k)) push(`${wp}.probe.kind`, `状态灯探测类型「${k}」不认识`);
        else if (k === 'port' && !Number.isFinite(Number(w.probe.port))) push(`${wp}.probe.port`, '缺端口号');
      }
      if (t === 'button') checkRun(w.run, `${wp}.run`);
      if (t === 'buttons') {
        if (!Array.isArray(w.items) || !w.items.length) push(`${wp}.items`, '至少一个按钮');
        (Array.isArray(w.items) ? w.items : []).forEach((it, k2) => checkRun(it && it.run, `${wp}.items[${k2}].run`));
      }
      if (t === 'ports' && (!Array.isArray(w.ports) || !w.ports.length)) push(`${wp}.ports`, '至少一个端口');
      if (t === 'form' && (!Array.isArray(w.fields) || !w.fields.length)) push(`${wp}.fields`, '至少一个字段');
      if (t === 'radio' && (!Array.isArray(w.options) || !w.options.length)) push(`${wp}.options`, '至少一个选项');
    });
  });
  return errors;
}

// 卡片里所有可执行的动作：控件自己的 run，以及 buttons / shortcuts 里的 items[].run
function widgetRuns(card) {
  const out = [];
  (card.widgets || []).forEach((w, wi) => {
    if (!w) return;
    if (w.run) out.push({ label: w.label || w.type || '', run: w.run, where: `widgets[${wi}]` });
    (w.items || []).forEach((it, ii) => {
      if (it && it.run) out.push({ label: it.label || '', run: it.run, where: `widgets[${wi}].items[${ii}]` });
    });
  });
  return out;
}

function pickRun(card, sel = {}) {
  const runs = widgetRuns(card);
  if (!runs.length) throw bad(400, `卡片 ${card.id} 里没有可执行的动作`);
  const names = runs.map((r) => `${r.label || '(无名)'} ${r.where}`).join(' / ');
  const idx = sel.index ?? sel.widgetIndex;
  if (idx !== undefined && idx !== null && idx !== '') {
    const n = Number(idx);
    if (!Number.isInteger(n) || n < 0 || n >= runs.length) throw bad(400, `index=${idx} 越界；可选 0..${runs.length - 1}：${names}`);
    return runs[n];
  }
  const want = String(sel.label || '').trim();
  if (want) {
    const hits = runs.filter((r) => r.label === want);
    if (hits.length === 1) return hits[0];
    if (hits.length > 1) throw bad(400, `label「${want}」重名（${hits.length} 个），请改用 index；可选：${names}`);
    throw bad(400, `没有 label「${want}」；可选：${names}`);
  }
  if (runs.length === 1) return runs[0];
  throw bad(400, `这张卡有 ${runs.length} 个动作，请给 label 或 index；可选：${names}`);
}

function previewCommand(spec, ctx) {
  try {
    if (spec.kind === 'open') return `open ${expandTemplate(String(spec.target || ''), ctx)}`;
    if (spec.kind === 'http') return `${String(spec.method || 'GET').toUpperCase()} ${expandTemplate(String(spec.url || ''), ctx)}`;
    const { exe, args, cwd } = normalizeSpec(spec, ctx);
    const q = (v) => (/[\s"]/.test(v) ? `"${String(v).replace(/"/g, '\\"')}"` : v);
    return [exe, ...args].map(q).join(' ') + (cwd ? `   (cwd: ${cwd})` : '');
  } catch (e) {
    return `(无法预演：${e.message})`;
  }
}

function normalizeSpec(spec, ctx) {
  if (!spec) throw new Error('缺少 run 定义');
  const cwd = spec.cwd ? expandTemplate(spec.cwd, ctx) : undefined;
  const args = (spec.args || []).map((a) => expandTemplate(String(a), ctx));
  switch (spec.kind) {
    case 'ps':
      return { exe: 'powershell.exe', args: ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', expandTemplate(spec.script, ctx), ...args], cwd };
    case 'py':
      return { exe: spec.exe || 'python', args: [expandTemplate(spec.script, ctx), ...args], cwd };
    case 'exe':
      return { exe: expandTemplate(spec.cmd, ctx), args, cwd };
    case 'cmd':
      return { exe: 'cmd.exe', args: ['/c', expandTemplate(spec.line, ctx)], cwd };
    default:
      throw new Error(`不认识的 run.kind：${spec.kind}`);
  }
}

async function httpAction(spec, ctx = {}) {
  const startedAt = Date.now();
  const url = expandTemplate(String(spec.url || ''), ctx);
  if (!url) throw new Error('http 动作缺少 url');
  const method = String(spec.method || 'GET').toUpperCase();
  const headers = {};
  for (const [k, v] of Object.entries(spec.headers || {})) headers[k] = expandTemplate(String(v), ctx);
  let body;
  if (spec.body != null && spec.body !== '') {
    body = expandTemplate(String(spec.body), ctx);
    if (!headers['content-type'] && !headers['Content-Type']) headers['content-type'] = 'application/json';
  }
  const timeoutMs = Number(spec.timeout || 60_000);
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  try {
    const res = await fetch(url, { method, headers, body, signal: ac.signal });
    const text = await res.text();
    return {
      ok: res.ok, exitCode: res.status, signal: null,
      stdout: text.slice(0, 20000), stderr: res.ok ? '' : `HTTP ${res.status}`,
      ms: Date.now() - startedAt, timeout: false, command: `${method} ${url}`,
    };
  } catch (e) {
    return {
      ok: false, exitCode: -1, signal: null, stdout: '', stderr: String(e.message || e),
      ms: Date.now() - startedAt, timeout: String(e.name) === 'AbortError', command: `${method} ${url}`,
    };
  } finally {
    clearTimeout(timer);
  }
}

/* 中文乱码兜底：PowerShell 5.1 按控制台代码页（通常是 GBK）输出，硬按 UTF-8 解会得到一串 U+FFFD */
function decodeOutput(buf) {
  if (!buf || !buf.length) return '';
  const utf8 = buf.toString('utf8');
  if (!utf8.includes('\uFFFD')) return utf8;
  try { return new TextDecoder('gbk').decode(buf); } catch { return utf8; }
}

function runAction(spec, ctx = {}) {
  if (spec && spec.kind === 'http') {
    const runId = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const result = httpAction(spec, ctx).then((r) => {
      logLine({ ev: 'run-http', command: r.command, exitCode: r.exitCode, ms: r.ms });
      rememberRun({ runId, status: r.ok ? 'done' : 'error', ok: r.ok, exitCode: r.exitCode, ms: r.ms, tail: String(r.stdout || r.stderr || '').slice(-2000) });
      return r;
    });
    return { runId, result };
  }
  if (spec && spec.kind === 'open') {
    const runId = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const result = Promise.resolve().then(() => openTarget(expandTemplate(String(spec.target || ''), ctx)));
    result.then((r) => {
      logLine({ ev: 'run-open', runId, target: spec.target, exitCode: r.exitCode, ms: r.ms });
      rememberRun({ runId, status: r.ok ? 'done' : 'error', ok: r.ok, exitCode: r.exitCode, ms: r.ms, tail: r.stdout || '' });
    });
    return { runId, result };
  }
  const { exe, args, cwd } = normalizeSpec(spec, ctx);
  const startedAt = Date.now();
  const timeoutMs = Number(spec.timeout || 180_000);
  const child = spawn(exe, args, { cwd: cwd || ROOT, windowsHide: !spec.show, stdio: ['ignore', 'pipe', 'pipe'] });
  const runId = `${startedAt}-${Math.random().toString(36).slice(2, 8)}`;
  RUNNING.set(runId, { child, startedAt });

  let outBuf = Buffer.alloc(0);
  let errBuf = Buffer.alloc(0);
  const take = (buf, d) => (buf.length < 200_000 ? Buffer.concat([buf, d]) : buf);
  child.stdout.on('data', (d) => (outBuf = take(outBuf, d)));
  child.stderr.on('data', (d) => (errBuf = take(errBuf, d)));

  const result = new Promise((resolve) => {
    const timer = setTimeout(() => {
      try {
        if (process.platform === 'win32') spawn('taskkill', ['/F', '/T', '/PID', String(child.pid)], { windowsHide: true });
        else child.kill('SIGKILL');
      } catch { /* ignore */ }
    }, timeoutMs);

    child.on('error', (e) => {
      clearTimeout(timer);
      RUNNING.delete(runId);
      resolve({ ok: false, exitCode: -1, stdout: '', stderr: String(e.message || e), ms: Date.now() - startedAt, timeout: false });
    });
    let settled = false;
    const finish = (code, signal) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      RUNNING.delete(runId);
      resolve({
        ok: code === 0,
        exitCode: code === null ? -1 : code,
        signal: signal || null,
        stdout: decodeOutput(outBuf).slice(0, 20000),
        stderr: decodeOutput(errBuf).slice(0, 20000),
        ms: Date.now() - startedAt,
        timeout: Date.now() - startedAt >= timeoutMs,
        command: `${exe} ${args.join(' ')}`,
      });
    };
    // 只按进程退出结算：启动类脚本会拉起常驻子进程（画师/嗓子），子进程继承着管道，
    // 等 close 会一直挂到超时，还会在超时时把刚起的服务一起杀掉。
    child.on('exit', (code, signal) => {
      setTimeout(() => finish(code, signal), 200);
    });
    child.on('close', (code, signal) => finish(code, signal));
  });

  result.then((r) => rememberRun({
    runId,
    status: r.timeout ? 'timeout' : (r.ok ? 'done' : 'error'),
    ok: r.ok, exitCode: r.exitCode, ms: r.ms,
    tail: String(r.stdout || r.stderr || '').trim().slice(-2000),
  }));

  logLine({ ev: 'run-start', runId, exe, args, cwd: cwd || ROOT });
  result.then((r) => logLine({ ev: 'run-end', runId, exitCode: r.exitCode, ms: r.ms, timeout: r.timeout }));
  return { runId, result };
}

/* ---------------- 探测 ---------------- */

function tcpProbe(port, timeout = 400) {
  return new Promise((resolve) => {
    const sock = net.connect({ host: '127.0.0.1', port: Number(port) });
    const done = (up) => {
      sock.destroy();
      resolve(up);
    };
    sock.setTimeout(timeout);
    sock.once('connect', () => done(true));
    sock.once('timeout', () => done(false));
    sock.once('error', () => done(false));
  });
}

let netstatCache = { at: 0, map: new Map() };

async function listenPids() {
  if (Date.now() - netstatCache.at < 2000) return netstatCache.map;
  const map = new Map();
  try {
    const out = await new Promise((resolve) => {
      const p = spawn('netstat', ['-ano', '-p', 'tcp'], { windowsHide: true });
      let s = '';
      p.stdout.on('data', (d) => (s += d.toString()));
      p.on('close', () => resolve(s));
      p.on('error', () => resolve(''));
    });
    for (const line of out.split(/\r?\n/)) {
      const m = line.match(/^\s*TCP\s+\S+:(\d+)\s+\S+\s+LISTENING\s+(\d+)/i);
      if (m) map.set(Number(m[1]), Number(m[2]));
    }
  } catch { /* ignore */ }
  netstatCache = { at: Date.now(), map };
  return map;
}

async function probe(spec) {
  const kind = spec.kind;
  if (kind === 'port') {
    const up = await tcpProbe(spec.port);
    let pid = null;
    if (up) pid = (await listenPids()).get(Number(spec.port)) ?? null;
    return { up, value: up ? `在线${pid ? ` · PID ${pid}` : ''}` : '离线', pid };
  }
  if (kind === 'http') {
    try {
      const ctrl = new AbortController();
      const t = setTimeout(() => ctrl.abort(), Number(spec.timeout || 1500));
      const r = await fetch(spec.url, { signal: ctrl.signal });
      clearTimeout(t);
      return { up: r.ok, value: r.ok ? `HTTP ${r.status}` : `HTTP ${r.status}`, status: r.status };
    } catch (e) {
      return { up: false, value: '连不上', error: String(e.message || e) };
    }
  }
  if (kind === 'proc') {
    const out = await new Promise((resolve) => {
      const p = spawn('tasklist', ['/FI', `IMAGENAME eq ${spec.image}`, '/FO', 'CSV', '/NH'], { windowsHide: true });
      let s = '';
      p.stdout.on('data', (d) => (s += d.toString()));
      p.on('close', () => resolve(s));
      p.on('error', () => resolve(''));
    });
    const hit = out.split(/\r?\n/).find((l) => l.toLowerCase().includes(String(spec.image).toLowerCase()));
    const pid = hit ? Number(hit.split('","')[1]) : null;
    return { up: Boolean(hit), value: hit ? `运行中 · PID ${pid}` : '未运行', pid };
  }
  if (kind === 'file') {
    const exists = fs.existsSync(spec.path);
    return { up: exists, value: exists ? '存在' : '不存在' };
  }
  return { up: null, value: `未知探测类型 ${kind}` };
}

/* ---------------- 备份保留：每天留最新一份 + 最近 12 次操作 ---------------- */
async function pruneBackups(dir) {
  const files = (await fsp.readdir(dir).catch(() => []))
    .filter((f) => /^cards-\d{4}-\d{2}-\d{2}T/.test(f))
    .sort();
  if (files.length <= 12) return 0;
  const keep = new Set(files.slice(-12));
  const perDay = new Map();
  for (const f of files) {
    const day = f.slice(6, 16);           // cards-YYYY-MM-DD
    const prev = perDay.get(day);
    if (!prev || f > prev) perDay.set(day, f);
  }
  for (const f of perDay.values()) keep.add(f);
  let removed = 0;
  for (const f of files) {
    if (keep.has(f)) continue;
    await fsp.unlink(path.join(dir, f)).catch(() => {});
    removed += 1;
  }
  if (removed) logLine({ ev: 'backup-prune', removed, left: keep.size });
  return removed;
}

/* ---------------- 定时执行（卡片级 schedule） ---------------- */
const SCHED_FILE = path.join(DATA_DIR, 'schedule.json');
let schedCache = null;

async function readSchedState() {
  if (schedCache) return schedCache;
  try {
    schedCache = JSON.parse(await fsp.readFile(SCHED_FILE, 'utf8'));
  } catch {
    schedCache = {};
  }
  return schedCache;
}

async function saveSchedState(obj) {
  schedCache = obj;
  await writeFileAtomic(SCHED_FILE, JSON.stringify(obj, null, 2) + '\n');
}

function parseSchedule(s) {
  if (!s || s.enabled !== true) return null;
  const daily = String(s.daily || '').trim();
  if (/^\d{1,2}:\d{2}$/.test(daily)) {
    const [h, m] = daily.split(':').map(Number);
    if (h < 24 && m < 60) return { kind: 'daily', h, m, text: `每天 ${daily}` };
  }
  const every = String(s.every || '').trim();
  const mm = /^(\d+)\s*(m|min|分钟)?$/i.exec(every);
  if (mm) return { kind: 'every', ms: Math.max(60, Number(mm[1])) * 60000, text: `每 ${mm[1]} 分钟` };
  const hh = /^(\d+(?:\.\d+)?)\s*(h|小时)$/i.exec(every);
  if (hh) return { kind: 'every', ms: Math.max(1, Math.round(Number(hh[1]) * 60)) * 60000, text: `每 ${hh[1]} 小时` };
  if (/^\d+$/.test(every)) return { kind: 'every', ms: Math.max(60, Number(every)) * 1000, text: `每 ${every} 秒` };
  return null;
}

function scheduleDue(sched, lastAt, now) {
  if (!sched) return false;
  if (sched.kind === 'every') return !lastAt || now - lastAt >= sched.ms;
  const d = new Date(now);
  const todayAt = new Date(d.getFullYear(), d.getMonth(), d.getDate(), sched.h, sched.m).getTime();
  if (now < todayAt) return false;
  return !lastAt || lastAt < todayAt;
}

function nextDueAt(sched, lastAt, now) {
  if (!sched) return null;
  if (sched.kind === 'every') return (lastAt || now) + sched.ms;
  const d = new Date(now);
  const todayAt = new Date(d.getFullYear(), d.getMonth(), d.getDate(), sched.h, sched.m).getTime();
  if (now < todayAt && (!lastAt || lastAt < todayAt)) return todayAt;
  const tomorrow = new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1, sched.h, sched.m).getTime();
  return tomorrow;
}

async function schedTick() {
  try {
    const cfg = await readCardsCfg();
    const state = await readSchedState();
    const now = Date.now();
    let changed = false;
    let ran = 0;
    for (const card of cfg.cards || []) {
      const sched = parseSchedule(card.schedule);
      if (!sched || ran >= 3) continue;
      const st = state[card.id] || {};
      if (!scheduleDue(sched, st.lastAt, now)) continue;
      let picked;
      try {
        picked = pickRun(card, { index: card.schedule.index });
      } catch (e) {
        logLine({ ev: 'schedule-skip', cardId: card.id, reason: e.message });
        state[card.id] = { ...st, lastAt: now, ok: false, error: e.message };
        changed = true;
        continue;
      }
      if (picked.run.danger === true && card.schedule.allowDanger !== true) {
        logLine({ ev: 'schedule-skip', cardId: card.id, reason: 'danger 动作不允许定时' });
        state[card.id] = { ...st, lastAt: now, ok: false, error: 'danger 动作不允许定时' };
        changed = true;
        continue;
      }
      ran += 1;
      const startedAt = Date.now();
      const result = await runAction(picked.run, { cardId: card.id, value: '', text: '' }).result;
      state[card.id] = { lastAt: startedAt, ok: result.ok, exitCode: result.exitCode, ms: result.ms, label: picked.label, at: new Date().toISOString() };
      changed = true;
      logLine({
        ev: 'run', cardId: card.id, label: picked.label, exitCode: result.exitCode, ms: result.ms,
        timeout: !!result.timeout, scheduled: true, tail: String(result.stdout || result.stderr || '').trim().slice(-300),
      });
    }
    if (changed) await saveSchedState(state);
  } catch (e) {
    logLine({ ev: 'schedule-error', message: String(e.message || e) });
  }
}

/* ---------------- 卡片文件夹 ---------------- */

function cardDir(cardId) {
  return path.join(DATA_DIR, 'cards', cardId);
}

async function ensureCardDir(cardId) {
  const dir = cardDir(cardId);
  await fsp.mkdir(dir, { recursive: true });
  return dir;
}

function safeJoin(base, rel) {
  const full = path.resolve(base, rel);
  if (!full.startsWith(path.resolve(base))) throw new Error('越界路径');
  return full;
}

/* ---------------- 路由 ---------------- */

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${HOST}:${PORT}`);
  try {
    if (url.pathname === '/api/debug' && req.method === 'POST') {
      const body = await readBody(req);
      let msg = '';
      try { msg = JSON.stringify(JSON.parse(body || '{}')); } catch { msg = String(body || ''); }
      try {
        await fsp.mkdir(LOG_DIR, { recursive: true });
        await fsp.appendFile(path.join(LOG_DIR, 'drop.log'), `${new Date().toISOString()} ${msg.slice(0, 400)}${'\n'}`);
      } catch { /* ignore */ }
      return sendJson(res, 200, { ok: true });
    }

    if (url.pathname === '/api/version' && req.method === 'GET') {
      const mtime = (f) => { try { return fs.statSync(path.join(PUBLIC_DIR, f)).mtimeMs; } catch { return 0; } };
      return sendJson(res, 200, { name: 'fishdeck', version: '2026-12-13a', app: mtime('app.js'), css: mtime('style.css') });
    }

    if (url.pathname === '/api/icon' && req.method === 'GET') {
      const target = url.searchParams.get('target') || '';
      if (!target) return sendJson(res, 400, { ok: false, error: '缺少 target' });
      try {
        const png = await ensureIconPng(target);
        if (!png) return sendJson(res, 404, { ok: false, error: '没有图标' });
        const buf = await fsp.readFile(png);
        res.writeHead(200, { 'content-type': 'image/png', 'cache-control': 'max-age=600' });
        return res.end(buf);
      } catch (e) {
        return sendJson(res, 404, { ok: false, error: e.message });
      }
    }

    if (url.pathname === '/api/stamp' && req.method === 'GET') {
      await stampNow(); // 每次都现读：外部替换文件（拷贝/恢复备份）也要能看出来
      lastSaveStamp = configStamp;
      return sendJson(res, 200, { savedAt: configStamp });
    }

    if (url.pathname === '/api/config' && req.method === 'GET') {
      const raw = await fsp.readFile(CARDS_FILE, 'utf8');
      return sendJson(res, 200, JSON.parse(raw));
    }

    if (url.pathname === '/api/config' && req.method === 'PUT') {
      const raw = await readBody(req);
      const cfg = JSON.parse(raw);
      const verr = validateConfig(cfg);
      if (verr.length) {
        if (STRICT_CONFIG) {
          logLine({ ev: 'config-invalid', path: verr[0].path, reason: verr[0].reason, count: verr.length });
          return sendJson(res, 400, { ok: false, code: 'config-invalid', error: `配置有问题：${verr[0].path} ${verr[0].reason}`, errors: verr });
        }
        logLine({ ev: 'config-invalid-warn', path: verr[0].path, reason: verr[0].reason, count: verr.length });
      }
      delete cfg.expectedSavedAt;
      const backupDir = path.join(DATA_DIR, 'backups');
      await fsp.mkdir(backupDir, { recursive: true });
      if (fs.existsSync(CARDS_FILE)) {
        const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
        await fsp.copyFile(CARDS_FILE, path.join(backupDir, `cards-${stamp}.json`)).catch(() => {});
        await pruneBackups(backupDir);
        await fsp.copyFile(CARDS_FILE, `${CARDS_FILE}.bak`).catch(() => {});
      }
      await writeFileAtomic(CARDS_FILE, JSON.stringify(cfg, null, 2) + '\n');
      await stampNow();
      lastSaveStamp = configStamp;
      logLine({ ev: 'config-saved', pages: cfg.pages.length, cards: cfg.cards.length });
      return sendJson(res, 200, { ok: true, savedAt: configStamp });
    }

    if (url.pathname === '/api/templates' && req.method === 'GET') {
      const f = path.join(DATA_DIR, 'templates.json');
      const raw = await fsp.readFile(f, 'utf8').catch(() => '{"templates":[]}');
      return sendJson(res, 200, JSON.parse(raw));
    }

    if (url.pathname === '/api/templates' && req.method === 'PUT') {
      const raw = await readBody(req);
      const obj = JSON.parse(raw);
      if (!Array.isArray(obj.templates)) throw new Error('templates 需要是数组');
      await writeFileAtomic(path.join(DATA_DIR, 'templates.json'), JSON.stringify(obj, null, 2) + '\n');
      return sendJson(res, 200, { ok: true, count: obj.templates.length });
    }

    if (url.pathname === '/api/bg' && req.method === 'POST') {
      const raw = await readBody(req, 12 * 1024 * 1024);
      const { name, dataUrl } = JSON.parse(raw);
      const m = /^data:image\/(png|jpe?g|webp|gif);base64,(.+)$/i.exec(String(dataUrl || ''));
      if (!m) throw new Error('不是有效的图片 dataUrl');
      const ext = m[1].toLowerCase().replace('jpeg', 'jpg');
      const safe = String(name || `bg-${Date.now()}`).replace(/[^\w.-]+/g, '_');
      const fileName = `${safe}.${ext}`;
      const dir = path.join(DATA_DIR, 'bg');
      await fsp.mkdir(dir, { recursive: true });
      await fsp.writeFile(path.join(dir, fileName), Buffer.from(m[2], 'base64'));
      return sendJson(res, 200, { ok: true, url: `/bg/${fileName}` });
    }

    if (url.pathname.startsWith('/bg/') && req.method === 'GET') {
      const rel = decodeURIComponent(url.pathname.slice(4));
      const full = safeJoin(path.join(DATA_DIR, 'bg'), rel);
      const ext = path.extname(full).toLowerCase();
      const type = ext === '.png' ? 'image/png' : ext === '.webp' ? 'image/webp' : ext === '.gif' ? 'image/gif' : 'image/jpeg';
      const buf = await fsp.readFile(full);
      res.writeHead(200, { 'content-type': type, 'cache-control': 'no-cache' });
      return res.end(buf);
    }

    if (url.pathname === '/api/backups' && req.method === 'GET') {
      const dir = path.join(DATA_DIR, 'backups');
      let names = [];
      try { names = (await fsp.readdir(dir)).filter((f) => f.endsWith('.json')); } catch { /* 还没有备份 */ }
      const items = [];
      for (const f of names) {
        const st = await fsp.stat(path.join(dir, f)).catch(() => null);
        if (st) items.push({ file: f, size: st.size, at: st.mtimeMs });
      }
      items.sort((a, b) => b.at - a.at);
      return sendJson(res, 200, { items, dir });
    }

    if (url.pathname === '/api/restore' && req.method === 'POST') {
      const raw = await readBody(req);
      const { file } = JSON.parse(raw);
      const src = safeJoin(path.join(DATA_DIR, 'backups'), String(file || ''));
      const data = await fsp.readFile(src, 'utf8');
      JSON.parse(data); // 先确认是合法 JSON 再覆盖
      const backupDir = path.join(DATA_DIR, 'backups');
      if (fs.existsSync(CARDS_FILE)) {
        const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
        await fsp.copyFile(CARDS_FILE, path.join(backupDir, `cards-prerestore-${stamp}.json`)).catch(() => {});
      }
      await writeFileAtomic(CARDS_FILE, data.endsWith('\n') ? data : `${data}\n`);
      logLine({ ev: 'config-restored', file });
      return sendJson(res, 200, { ok: true, file });
    }

    if (url.pathname === '/api/running' && req.method === 'GET') {
      const runs = [...ACTIVE_RUNS.entries()].map(([runId, m]) => ({ runId, ...m }));
      return sendJson(res, 200, { ok: true, runs });
    }

    if (url.pathname.startsWith('/api/runs/') && req.method === 'GET') {
      const id = decodeURIComponent(url.pathname.slice('/api/runs/'.length));
      const hit = RUN_HISTORY.get(id);
      if (!hit) {
        const alive = RUNNING.has(id);
        return sendJson(res, alive ? 200 : 404, alive ? { ok: true, runId: id, status: 'running' } : { ok: false, error: `没有这条运行记录：${id}` });
      }
      return sendJson(res, 200, { ok: true, ...hit });
    }

    if (url.pathname === '/api/run' && req.method === 'POST') {
      const body = JSON.parse(await readBody(req));
      const ctx = { ...(body.values || {}), value: body.value ?? body.values?.value ?? '', text: body.text ?? body.values?.text ?? '', cardId: body.cardId ?? '' };
      let spec = body.run;
      let picked = null;
      if (!spec) {
        if (!body.cardId) throw bad(400, '要么给 cardId（服务端自己查卡片配置），要么给完整 run');
        const cfg = await readCardsCfg();
        const card = (cfg.cards || []).find((c) => String(c.id) === String(body.cardId));
        if (!card) throw bad(400, `没有这张卡：${body.cardId}`);
        picked = pickRun(card, { label: body.label, index: body.index ?? body.widgetIndex });
        spec = picked.run;
      }
      const preview = previewCommand(spec, ctx);
      if (body.dry === true || body.dryRun === true) {
        return sendJson(res, 200, { ok: true, dry: true, cardId: body.cardId || null, label: (picked && picked.label) || body.label || '', command: preview });
      }
      if (spec.danger === true && body.confirm !== true) {
        logLine({ ev: 'run-need-confirm', cardId: body.cardId, label: body.label, command: preview });
        return sendJson(res, 409, { ok: false, error: '这个动作标了 danger，需要带 "confirm": true 才会执行', command: preview });
      }
      const started = runAction(spec, ctx);
      ACTIVE_RUNS.set(started.runId, { cardId: body.cardId || '', label: (picked && picked.label) || body.label || '', startedAt: Date.now() });
      started.result.finally(() => ACTIVE_RUNS.delete(started.runId));
      const timeoutMs = Number(spec?.timeout || 180_000) + 5000;
      const r = await Promise.race([
        started.result,
        new Promise((resolve) => setTimeout(() => resolve({ ok: false, exitCode: -2, stdout: '', stderr: '等待超时（动作仍在后台跑）', ms: timeoutMs, timeout: true }), timeoutMs)),
      ]);
      rememberRun({
        runId: started.runId,
        cardId: body.cardId || '',
        label: (picked && picked.label) || body.label || '',
        status: r.timeout ? 'timeout' : (r.ok ? 'done' : 'error'),
        ok: r.ok, exitCode: r.exitCode, ms: r.ms,
      });
      logLine({ ev: 'run', cardId: body.cardId, label: body.label, exitCode: r.exitCode, ms: r.ms, timeout: !!r.timeout, tail: String(r.stdout || r.stderr || '').trim().slice(-300) });
      return sendJson(res, 200, { ...r, runId: started.runId });
    }

    if (url.pathname === '/api/bind' && req.method === 'POST') {
      const b = JSON.parse(await readBody(req));
      const kind = b.kind;
      if (kind === 'file') {
        const target = path.resolve(String(b.path || ''));
        if (!target) throw new Error('缺少 path');
        await fsp.mkdir(path.dirname(target), { recursive: true });
        let obj = {};
        if (fs.existsSync(target)) {
          const txt = await fsp.readFile(target, 'utf8');
          try { obj = txt.trim() ? JSON.parse(txt) : {}; } catch { throw new Error(`目标不是合法 JSON：${target}`); }
          await fsp.copyFile(target, `${target}.bak`).catch(() => {});
        }
        const key = String(b.key || '').trim();
        if (!key) throw new Error('缺少 key');
        obj[key] = b.value;
        await writeFileAtomic(target, JSON.stringify(obj, null, 2) + '\n');
        logLine({ ev: 'bind-file', path: target, key, value: b.value });
        return sendJson(res, 200, { ok: true, path: target, key, value: b.value });
      }
      if (kind === 'http') {
        const method = String(b.method || 'POST').toUpperCase();
        const body = b.body === undefined ? (b.value === undefined ? undefined : JSON.stringify({ value: b.value })) : b.body;
        const r = await fetch(String(b.url), { method, headers: { 'Content-Type': 'application/json' }, body });
        logLine({ ev: 'bind-http', url: b.url, method, status: r.status });
        return sendJson(res, 200, { ok: r.ok, status: r.status, text: (await r.text()).slice(0, 500) });
      }
      throw new Error(`不认识的 binding.kind：${kind}`);
    }


    if (url.pathname === '/api/stat' && req.method === 'POST') {
      try {
        const body = JSON.parse(await readBody(req));
        const raw = String(body.path || '').trim();
        if (!raw) throw bad(400, '缺少 path');
        const target = path.isAbsolute(raw) ? path.normalize(raw) : path.resolve(ROOT, raw);
        const st = await fsp.stat(target).catch(() => null);
        return sendJson(res, 200, st ? { ok: true, path: target, exists: true, isDir: st.isDirectory(), size: st.size } : { ok: true, path: target, exists: false });
      } catch (e) {
        throw bad(e.status || 500, e.message || 'stat 失败');
      }
    }


    if (url.pathname === '/api/reveal' && req.method === 'POST') {
      const body = JSON.parse(await readBody(req));
      const raw = String(body.path || '').replace(/^"(.*)"$/, '$1').trim();
      if (!raw) throw bad(400, '缺少 path');
      const target = path.isAbsolute(raw) ? path.normalize(raw) : path.resolve(ROOT, raw);
      if (!fs.existsSync(target)) throw bad(404, `路径不存在：${target}`);
      const stat = fs.statSync(target);
      const args = stat.isDirectory() ? [target] : [`/select,${target}`];
      spawn('explorer.exe', args, { detached: true, stdio: 'ignore' }).unref();
      logLine({ ev: 'reveal', path: target, dir: stat.isDirectory() });
      return sendJson(res, 200, { ok: true, path: target, dir: stat.isDirectory() });
    }

    if (url.pathname === '/api/schedule' && req.method === 'GET') {
      const cfg = await readCardsCfg();
      const state = await readSchedState();
      const now = Date.now();
      const items = (cfg.cards || [])
        .filter((c) => c.schedule && c.schedule.enabled)
        .map((c) => {
          const sched = parseSchedule(c.schedule);
          const st = state[c.id] || {};
          return {
            cardId: c.id, title: c.title || c.id, text: sched ? sched.text : '配置有误',
            lastAt: st.lastAt || null, lastOk: st.ok ?? null, nextAt: sched ? nextDueAt(sched, st.lastAt, now) : null,
          };
        });
      return sendJson(res, 200, { items, at: now });
    }

    if (url.pathname === '/api/probe' && req.method === 'GET') {
      const kind = url.searchParams.get('kind');
      const portsRaw = url.searchParams.get('ports');
      if (kind === 'port' && portsRaw) {
        const ports = [...new Set(String(portsRaw).split(',').map((x) => Number(String(x).trim())))]
          .filter((n) => Number.isFinite(n) && n > 0 && n < 65536)
          .slice(0, 50);
        if (!ports.length) throw bad(400, 'ports 里没有有效端口（例：?kind=port&ports=7788,9880）');
        const results = {};
        await Promise.all(ports.map(async (p) => {
          const t0 = Date.now();
          const one = await probe({ kind: 'port', port: p });
          results[p] = { ...one, ms: Date.now() - t0 };
        }));
        return sendJson(res, 200, { kind: 'port', results, at: Date.now() });
      }
      const spec = { kind };
      if (kind === 'port') spec.port = Number(url.searchParams.get('port'));
      if (kind === 'http') spec.url = url.searchParams.get('url');
      if (kind === 'proc') spec.image = url.searchParams.get('image');
      if (kind === 'file') spec.path = url.searchParams.get('path');
      const r = await probe(spec);
      return sendJson(res, 200, { ...r, at: Date.now() });
    }

    if (url.pathname === '/api/cardlogs' && req.method === 'GET') {
      const unknown = [...url.searchParams.keys()].filter((k) => !['card', 'cardId', 'n'].includes(k));
      if (unknown.length) throw bad(400, `不认识的查询参数：${unknown.join(', ')}（可用 card / cardId / n）`);
      const cardId = url.searchParams.get('card') ?? url.searchParams.get('cardId') ?? '';
      if (!cardId) throw bad(400, '缺少卡片 id：?card=<卡片 id>（也接受 ?cardId=）');
      const n = Math.min(Number(url.searchParams.get('n') || 20), 200);
      const files = (await fsp.readdir(LOG_DIR).catch(() => [])).filter((f) => f.endsWith('.log')).sort();
      const hits = [];
      for (const f of files.slice(-7)) {
        const txt = await fsp.readFile(path.join(LOG_DIR, f), 'utf8').catch(() => '');
        for (const l of txt.split('\n')) {
          if (!l.trim()) continue;
          try {
            const o = JSON.parse(l);
            if (o.ev === 'run' && String(o.cardId || '') === cardId) hits.push(o);
          } catch { /* 跳过坏行 */ }
        }
      }
      return sendJson(res, 200, { cardId, items: hits.slice(-n).reverse() });
    }

    if (url.pathname === '/api/summary' && req.method === 'GET') {
      const cfg = JSON.parse(await fsp.readFile(CARDS_FILE, 'utf8'));
      const lines = [`# 卡片台功能清单（${cfg.pages ? cfg.pages.length : 0} 页 / ${(cfg.cards || []).length} 张卡）`, ''];
      for (const pg of cfg.pages || []) {
        lines.push('## ' + (pg.title || pg.id));
        for (const c of (cfg.cards || []).filter((x) => x.page === pg.id)) {
          const ws = (c.widgets || []).map((w) => {
            if (w.type === 'buttons') return 'buttons[' + (w.items || []).map((i) => i.label).join('/') + ']';
            if (w.type === 'status') return 'status[' + (w.label || '') + ']';
            if (w.type === 'toggle') return 'toggle[' + (w.label || '') + ']';
            if (w.type === 'slider') return 'slider[' + (w.label || w.name || '') + ']';
            if (w.type === 'form') return 'form[' + (w.fields || []).map((f) => f.name).join(',') + ']';
            if (w.type === 'radio') return 'radio[' + (w.options || []).map((o) => o.label || o.value || o).join('/') + ']';
            return w.type;
          }).join(' ');
          lines.push('- ' + c.title + '（' + c.id + '，' + (c.size || 'm') + '）：' + (ws || '无') + (c.desc ? ' —— ' + c.desc : ''));
        }
        lines.push('');
      }
      return sendJson(res, 200, { ok: true, port: PORT, markdown: lines.join('\n') });
    }

    if (url.pathname === '/api/export' && req.method === 'GET') {
      const cfg = JSON.parse(await fsp.readFile(CARDS_FILE, 'utf8'));
      const body = JSON.stringify({ app: 'fishdeck', version: 1, exportedAt: new Date().toISOString(), config: cfg }, null, 2);
      res.writeHead(200, {
        'content-type': 'application/json; charset=utf-8',
        'content-disposition': `attachment; filename="fishdeck-${new Date().toISOString().slice(0, 10)}.json"`,
        'cache-control': 'no-store',
      });
      return res.end(body);
    }

    if (url.pathname === '/api/import' && req.method === 'POST') {
      const raw = await readBody(req, 8 * 1024 * 1024);
      const parsed = JSON.parse(raw);
      const cfg = parsed.config || parsed;
      if (!cfg || !Array.isArray(cfg.pages) || !Array.isArray(cfg.cards)) throw new Error('这份文件里没有 pages / cards');
      const bad = cfg.cards.find((c) => !c || typeof c.id !== 'string' || !Array.isArray(c.widgets));
      if (bad) throw new Error('卡片数据不完整，导入取消（当前配置没动）');
      const backupDir = path.join(DATA_DIR, 'backups');
      await fsp.mkdir(backupDir, { recursive: true });
      if (fs.existsSync(CARDS_FILE)) {
        const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
        await fsp.copyFile(CARDS_FILE, path.join(backupDir, `cards-preimport-${stamp}.json`)).catch(() => {});
      }
      await writeFileAtomic(CARDS_FILE, JSON.stringify(cfg, null, 2) + '\n');
      logLine({ ev: 'import', pages: cfg.pages.length, cards: cfg.cards.length });
      return sendJson(res, 200, { ok: true, pages: cfg.pages.length, cards: cfg.cards.length });
    }

    if (url.pathname === '/api/logs' && req.method === 'GET') {
      const n = Math.min(Number(url.searchParams.get('n') || 30), 200);
      const files = (await fsp.readdir(LOG_DIR).catch(() => [])).filter((f) => f.endsWith('.log')).sort();
      const lines = [];
      for (const f of files.slice(-2)) {
        const txt = await fsp.readFile(path.join(LOG_DIR, f), 'utf8').catch(() => '');
        for (const l of txt.split('\n')) if (l.trim()) lines.push(l);
      }
      return sendJson(res, 200, { lines: lines.slice(-n).map((l) => { try { return JSON.parse(l); } catch { return { raw: l }; } }) });
    }

    if (url.pathname === '/api/cardfile' && req.method === 'GET') {
      const cardId = url.searchParams.get('card');
      const rel = url.searchParams.get('name') || '';
      const dir = await ensureCardDir(cardId);
      const full = safeJoin(dir, rel);
      if (!fs.existsSync(full)) return sendJson(res, 404, { error: '文件不存在' });
      const content = await fsp.readFile(full, 'utf8');
      return sendJson(res, 200, { name: rel, content });
    }

    if (url.pathname === '/api/cardfile' && req.method === 'PUT') {
      const body = JSON.parse(await readBody(req));
      const dir = await ensureCardDir(body.card);
      const full = safeJoin(dir, body.name || '');
      await writeFileAtomic(full, String(body.content ?? ''));
      return sendJson(res, 200, { ok: true, path: full });
    }

    if (url.pathname.startsWith('/api/cardfiles') && req.method === 'GET') {
      const dir = await ensureCardDir(url.searchParams.get('card') || '');
      const names = (await fsp.readdir(dir).catch(() => [])).filter((f) => fs.statSync(path.join(dir, f)).isFile());
      return sendJson(res, 200, { dir, files: names });
    }

    // 静态文件
    let rel = url.pathname === '/' ? 'index.html' : url.pathname;
    rel = rel.replace(/^[/\\]+/, '');
    const filePath = safeJoin(PUBLIC_DIR, rel);
    if (fs.existsSync(filePath) && fs.statSync(filePath).isFile()) {
      res.writeHead(200, { 'Content-Type': MIME[path.extname(filePath)] || 'application/octet-stream', 'Cache-Control': 'no-store' });
      return fs.createReadStream(filePath).pipe(res);
    }

    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('not found');
  } catch (e) {
    logLine({ ev: 'error', path: url.pathname, message: String(e.message || e) });
    sendJson(res, e.status && e.status >= 400 && e.status < 600 ? e.status : 500, { error: String(e.message || e) });
  }
});

await fsp.mkdir(DATA_DIR, { recursive: true });
await fsp.mkdir(LOG_DIR, { recursive: true });
if (!fs.existsSync(CARDS_FILE)) {
  await writeFileAtomic(CARDS_FILE, JSON.stringify({ version: 1, pages: [], cards: [] }, null, 2) + '\n');
}

server.listen(PORT, HOST, () => {
  console.log(`[卡片台] http://${HOST}:${PORT}  cards=${CARDS_FILE}`);
  // 定时器：每 30 秒看一次，有没有到点的卡片动作
  setTimeout(schedTick, 4000).unref();
  setInterval(schedTick, 30_000).unref();
  console.log(`[卡片台] 定时已启动（每 30 秒检查）`);
});
