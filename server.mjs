/**
 * 卡片台（FishDeck）本地服务
 *
 * 干什么：起一个只绑 127.0.0.1 的 HTTP 服务，把 data/cards.json 渲染成卡片；
 *         卡片上的开关/按钮通过这里执行本机脚本，状态灯定时探端口/进程。
 * 什么时候用：`node server.mjs`，然后浏览器开 http://127.0.0.1:7788 。
 * 什么时候别用：不要对外暴露、不要绑 0.0.0.0（这台机器上没有鉴权）。
 * 常见坑：
 *   - 本机的 .ps1 必须是 UTF-8 带 BOM + CRLF，否则 PowerShell 5.1 按 GBK 读中文乱码；
 *   - 长任务（服务首启）要设 timeout，别让它挂死请求；
 *   - 端口探测只认 TCP 能连上，不代表那个服务一定健康。
 */
import http from 'node:http';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import net from 'node:net';
import https from 'node:https';
import tls from 'node:tls';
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
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.bmp': 'image/bmp',
  '.avif': 'image/avif',
  '.ico': 'image/x-icon',
};
const IMAGE_TYPES = {
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
  '.gif': 'image/gif', '.webp': 'image/webp', '.bmp': 'image/bmp', '.avif': 'image/avif',
};
const VIDEO_TYPES = {
  '.mp4': 'video/mp4', '.webm': 'video/webm', '.m4v': 'video/mp4',
  '.mov': 'video/quicktime', '.ogv': 'video/ogg',
};

/* ---------------- 随机图片（Pixiv 优先，失败降级 Picsum）与天气 ---------------- */
const HTTP_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36';
const RANDOM_IMG_CACHE = new Map();
let randomImgSeq = 0;
const PIXIV_RANK_CACHE = { at: 0, items: [] };
const WEATHER_CACHE = new Map();
let proxyProbeCache = { at: 0, proxy: null };
const PIXIV_BAD_TAG = /(^|[^a-z0-9])(?:r-?18g?|r18g|nsfw|explicit|guro|gore|loli|shota|child|kids?|underage)([^a-z0-9]|$)|幼児化|幼女|幼児|ロリ|ショタ|小学生|中学生|未成年|成人向け|r-18|r18/i;
const PIXIV_AI_TAG = /^(?:ai|ai生成|ai作画|aiイラスト|ai-art|aiart|ai生成作品|ai-generated|生成ai|aiartwork|ai-assisted)$/i;

function isAiTag(tag) {
  const t = String(tag || '').trim().toLowerCase();
  if (!t) return false;
  if (PIXIV_AI_TAG.test(t)) return true;
  return /ai生成|生成ai|ai作画|aiイラスト|ai-generated|ai art|aiartwork|aiイラスト/.test(t);
}

async function detectProxy() {
  const raw = process.env.FISHDECK_PIXIV_PROXY;
  if (raw !== undefined) {
    const v = String(raw).trim();
    if (!v || v.toLowerCase() === 'none' || v.toLowerCase() === 'off') return null;
    return v;
  }
  if (process.env.HTTPS_PROXY || process.env.HTTP_PROXY) return process.env.HTTPS_PROXY || process.env.HTTP_PROXY;
  if (Date.now() - proxyProbeCache.at < 60000) return proxyProbeCache.proxy;
  let proxy = null;
  for (const port of [7897, 7890, 10809]) {
    if (await tcpProbe(port, 250)) { proxy = `http://127.0.0.1:${port}`; break; }
  }
  proxyProbeCache = { at: Date.now(), proxy };
  return proxy;
}

function decodeChunked(buf) {
  const out = [];
  let pos = 0;
  while (pos < buf.length) {
    const lineEnd = buf.indexOf('\r\n', pos);
    if (lineEnd < 0) break;
    const size = parseInt(buf.slice(pos, lineEnd).toString('ascii').split(';')[0].trim(), 16);
    if (!Number.isFinite(size) || size < 0) break;
    pos = lineEnd + 2;
    if (size === 0) break;
    const end = Math.min(buf.length, pos + size);
    if (end > pos) out.push(buf.slice(pos, end));
    pos = end + 2;
  }
  return Buffer.concat(out);
}

/* 更直接的手写 CONNECT 客户端：CONNECT 成功后把 socket 交给 TLS，再读 HTTP 响应 */
function proxyGet(rawUrl, proxy, { headers = {}, timeoutMs = 15000, maxBytes = 32 * 1024 * 1024 } = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(rawUrl);
    const p = new URL(proxy);
    let settled = false;
    let conn = null;
    let tlsSock = null;
    let timer = setTimeout(() => finish(new Error('请求超时')), timeoutMs);
    const cleanup = () => { try { tlsSock && tlsSock.destroy(); } catch {} try { conn && conn.destroy(); } catch {} };
    function finish(err, val) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      cleanup();
      if (err) reject(err); else resolve(val);
    }
    let phase = 'connect';
    let connectBuf = Buffer.alloc(0);
    let headerBuf = Buffer.alloc(0);
    let respStatus = 0;
    let respHeaders = {};
    let bodyChunks = [];
    let bodyBytes = 0;
    let gotHeaders = false;
    const startTls = () => {
      phase = 'tls';
      tlsSock = tls.connect({ socket: conn, servername: u.hostname, rejectUnauthorized: true });
      tlsSock.once('error', (e) => finish(e));
      tlsSock.once('secureConnect', () => {
        phase = 'http';
        let req = `GET ${u.pathname || '/'}${u.search || ''} HTTP/1.1\r\nHost: ${u.host}\r\nConnection: close\r\nAccept-Encoding: identity\r\n`;
        for (const [k, v] of Object.entries(headers)) req += `${k}: ${v}\r\n`;
        tlsSock.write(req + '\r\n');
      });
      tlsSock.on('data', (chunk) => {
        if (phase !== 'http') return;
        if (!gotHeaders) {
          headerBuf = Buffer.concat([headerBuf, chunk]);
          const idx = headerBuf.indexOf('\r\n\r\n');
          if (idx >= 0) {
            const head = headerBuf.slice(0, idx).toString('latin1');
            const rest = headerBuf.slice(idx + 4);
            headerBuf = Buffer.alloc(0);
            gotHeaders = true;
            const lines = head.split('\r\n');
            const m = /^HTTP\/\d\.\d\s+(\d+)/.exec(lines[0] || '');
            respStatus = m ? Number(m[1]) : 0;
            for (const ln of lines.slice(1)) {
              const k = ln.indexOf(':');
              if (k > 0) respHeaders[ln.slice(0, k).trim().toLowerCase()] = ln.slice(k + 1).trim();
            }
            if (rest.length) { bodyChunks.push(rest); bodyBytes += rest.length; }
            if (bodyBytes > maxBytes) { finish(new Error('响应过大')); return; }
          } else if (headerBuf.length > 65536) {
            finish(new Error('响应头过大'));
            return;
          }
          return;
        }
        bodyChunks.push(chunk);
        bodyBytes += chunk.length;
        if (bodyBytes > maxBytes) finish(new Error('响应过大'));
      });
      const finalize = () => {
        let body = Buffer.concat(bodyChunks);
        const te = String(respHeaders['transfer-encoding'] || '').toLowerCase();
        if (te.includes('chunked')) body = decodeChunked(body);
        const cl = Number(respHeaders['content-length']);
        if (Number.isFinite(cl) && cl >= 0 && body.length > cl) body = body.slice(0, cl);
        finish(null, { status: respStatus, headers: respHeaders, body });
      };
      tlsSock.once('end', finalize);
      tlsSock.once('close', () => {
        if (respStatus) finalize();
        else finish(new Error('连接提前关闭'));
      });
    };
    conn = net.connect({ host: p.hostname, port: Number(p.port) || 80 });
    conn.once('error', (e) => finish(e));
    conn.once('connect', () => {
      const portText = u.port || (u.protocol === 'https:' ? '443' : '80');
      const hostHeader = `${u.hostname}:${portText}`;
      conn.write(`CONNECT ${hostHeader} HTTP/1.1\r\nHost: ${hostHeader}\r\n\r\n`);
    });
    conn.on('data', (chunk) => {
      if (phase !== 'connect') return;
      connectBuf = Buffer.concat([connectBuf, chunk]);
      const idx = connectBuf.indexOf('\r\n\r\n');
      if (idx < 0) { if (connectBuf.length > 16384) finish(new Error('代理响应异常')); return; }
      const head = connectBuf.slice(0, idx).toString('latin1');
      if (!/^HTTP\/1\.[01]\s+200/i.test(head)) { finish(new Error('代理连接失败：' + head.split('\r\n')[0])); return; }
      conn.removeAllListeners('data');
      const rest = connectBuf.slice(idx + 4);
      // CONNECT 成功后剩余的 TLS 字节（少见）先交给 TLS socket 的 onData 很难处理，保留给 tls.connect 的 socket；
      // 实际上 http 代理在 CONNECT 响应后不会有额外字节，这里正常走干净交接。
      if (rest.length) { conn.unshift(rest); }
      startTls();
    });
  });
}

async function fetchRemote(rawUrl, { headers = {}, timeoutMs = 15000, maxBytes = 32 * 1024 * 1024, proxy = null } = {}) {
  if (proxy) {
    const r = await proxyGet(rawUrl, proxy, { headers, timeoutMs, maxBytes });
    if (r.status >= 300 && r.status < 400 && r.headers.location) {
      const next = new URL(r.headers.location, rawUrl).toString();
      return fetchRemote(next, { headers, timeoutMs, maxBytes, proxy });
    }
    return r;
  }
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const r = await fetch(rawUrl, { headers, signal: ctrl.signal, redirect: 'follow' });
    const h = {};
    r.headers.forEach((v, k) => { h[k.toLowerCase()] = v; });
    const ab = await r.arrayBuffer();
    if (ab.byteLength > maxBytes) throw new Error('响应过大');
    return { status: r.status, headers: h, body: Buffer.from(ab) };
  } finally {
    clearTimeout(t);
  }
}

async function fetchPixivJson(url, proxy) {
  const r = await fetchRemote(url, {
    headers: { 'User-Agent': HTTP_UA, Accept: 'application/json', Referer: 'https://www.pixiv.net/' },
    timeoutMs: 12000,
    maxBytes: 8 * 1024 * 1024,
    proxy,
  });
  if (r.status < 200 || r.status >= 300) throw new Error(`Pixiv HTTP ${r.status}`);
  const j = JSON.parse(r.body.toString('utf8'));
  if (j && j.error) throw new Error(String(j.message || 'Pixiv 接口错误'));
  return j;
}

async function getPixivRanking(proxy) {
  if (PIXIV_RANK_CACHE.at && Date.now() - PIXIV_RANK_CACHE.at < 10 * 60 * 1000 && PIXIV_RANK_CACHE.items.length) {
    return PIXIV_RANK_CACHE.items;
  }
  const j = await fetchPixivJson('https://www.pixiv.net/ranking.php?mode=daily&content=illust&p=1&format=json', proxy);
  const arr = Array.isArray(j) ? j : (Array.isArray(j.contents) ? j.contents : []);
  const items = arr.map((x) => ({ id: x.illust_id ?? x.id, title: x.title || '', tags: Array.isArray(x.tags) ? x.tags : [] })).filter((x) => x.id);
  if (!items.length) throw new Error('Pixiv 榜单为空');
  PIXIV_RANK_CACHE.at = Date.now();
  PIXIV_RANK_CACHE.items = items;
  return items;
}

async function pickPixivImage() {
  const proxy = await detectProxy();
  const items = (await getPixivRanking(proxy)).slice();
  for (let i = items.length - 1; i > 0; i -= 1) {
    const j = Math.floor(Math.random() * (i + 1));
    [items[i], items[j]] = [items[j], items[i]];
  }
  const started = Date.now();
  let lastErr = null;
  for (const it of items.slice(0, 6)) {
    if (Date.now() - started > 28000) break;
    try {
      const detail = await fetchPixivJson(`https://www.pixiv.net/ajax/illust/${encodeURIComponent(it.id)}?lang=zh`, proxy);
      const b = (detail && detail.body) ? detail.body : detail;
      if (!b || typeof b !== 'object') continue;
      if (Number(b.illustType) !== 0) continue;
      if (Number(b.xRestrict) !== 0) continue;
      if (Number(b.aiType) === 2) continue;
      const tags = Array.isArray(b.tags && b.tags.tags) ? b.tags.tags.map((t) => t && t.tag).filter(Boolean) : [];
      if (tags.some((t) => PIXIV_BAD_TAG.test(String(t)) || isAiTag(t))) continue;
      const orig = b.urls && b.urls.original;
      if (!orig || !/^https:\/\//i.test(orig)) continue;
      const img = await fetchRemote(orig, {
        headers: { 'User-Agent': HTTP_UA, Referer: 'https://www.pixiv.net/', Accept: 'image/avif,image/webp,image/apng,image/*,*/*;q=0.8' },
        timeoutMs: 18000,
        maxBytes: 30 * 1024 * 1024,
        proxy,
      });
      if (img.status < 200 || img.status >= 300) throw new Error(`图片 HTTP ${img.status}`);
      const ctype = String(img.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
      if (ctype && !ctype.startsWith('image/')) throw new Error('返回不是图片');
      const origPath = new URL(orig).pathname;
      const ext = path.extname(origPath).toLowerCase() || '.jpg';
      const mime = IMAGE_TYPES[ext] || ctype || 'image/jpeg';
      const title = String(b.title || it.title || 'pixiv').slice(0, 70);
      const safe = title.replace(/[\\/:*?"<>|\r\n]/g, '_').replace(/\s+/g, ' ').trim().slice(0, 60) || 'pixiv';
      return {
        buf: img.body,
        mime,
        filename: `pixiv_${b.illustId || it.id}_${safe}${ext}`,
        source: 'pixiv',
        title,
        author: String(b.userName || ''),
        illustId: b.illustId || it.id,
      };
    } catch (e) {
      lastErr = e;
    }
  }
  throw lastErr || new Error('Pixiv 没有可用图片');
}

async function pickFallbackImage() {
  let lastErr = null;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const url = `https://picsum.photos/seed/${Date.now().toString(36)}_${attempt}/960/640`;
    try {
      const r = await fetchRemote(url, { timeoutMs: 18000, maxBytes: 20 * 1024 * 1024 });
      if (r.status < 200 || r.status >= 300) throw new Error(`Picsum HTTP ${r.status}`);
      const ctype = String(r.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
      if (ctype && !ctype.startsWith('image/')) throw new Error('备用图源返回不是图片');
      return { buf: r.body, mime: ctype || 'image/jpeg', filename: `picsum_${Date.now()}.jpg`, source: 'picsum', title: '随机图（备用图源）', author: '' };
    } catch (e) {
      lastErr = e;
    }
  }
  throw lastErr || new Error('备用图源失败');
}

async function pickRandomImage(provider) {
  const p = String(provider || 'pixiv').toLowerCase();
  if (p === 'picsum') return pickFallbackImage();
  if (p !== 'pixiv') throw bad(400, '不支持的随机图源');
  try {
    return await pickPixivImage();
  } catch (e) {
    try {
      const fb = await pickFallbackImage();
      fb.fallbackReason = String(e.message || e);
      return fb;
    } catch (e2) {
      throw new Error(`Pixiv 失败（${e.message}），备用图源也失败（${e2.message}）`);
    }
  }
}

async function fetchWeather(city) {
  const name = String(city || '').trim();
  if (!name) throw bad(400, '缺少城市名');
  const key = name.toLowerCase();
  const cached = WEATHER_CACHE.get(key);
  if (cached && Date.now() - cached.at < 10 * 60 * 1000) return cached.data;
  const candidates = [name];
  if (/[区县旗]$/.test(name)) {
    for (let cut = 4; cut >= 2; cut -= 1) {
      if (name.length - cut >= 2) candidates.push(name.slice(0, -cut));
    }
  }
  if (/市$/.test(name)) candidates.push(name.slice(0, -1));
  let place = null;
  for (const q of [...new Set(candidates)]) {
    const geo = await fetchRemote(`https://geocoding-api.open-meteo.com/v1/search?name=${encodeURIComponent(q)}&count=1&language=zh&format=json`, { timeoutMs: 10000, maxBytes: 2 * 1024 * 1024 });
    if (geo.status < 200 || geo.status >= 300) throw bad(502, `地理编码 HTTP ${geo.status}`);
    const gj = JSON.parse(geo.body.toString('utf8'));
    place = Array.isArray(gj.results) && gj.results[0];
    if (place) break;
  }
  if (!place) throw bad(404, `找不到城市「${name}」`);
  const fc = await fetchRemote(`https://api.open-meteo.com/v1/forecast?latitude=${place.latitude}&longitude=${place.longitude}&current=temperature_2m,apparent_temperature,weather_code,relative_humidity_2m,wind_speed_10m&daily=temperature_2m_max,temperature_2m_min,weather_code&timezone=auto&forecast_days=1`, { timeoutMs: 10000, maxBytes: 2 * 1024 * 1024 });
  if (fc.status < 200 || fc.status >= 300) throw bad(502, `天气接口 HTTP ${fc.status}`);
  const fj = JSON.parse(fc.body.toString('utf8'));
  const cur = fj.current || {};
  const daily = fj.daily || {};
  const data = {
    ok: true,
    city: place.name || name,
    region: [place.admin1, place.country].filter(Boolean).join(' '),
    temp: cur.temperature_2m,
    feelsLike: cur.apparent_temperature,
    humidity: cur.relative_humidity_2m,
    wind: cur.wind_speed_10m,
    code: cur.weather_code,
    high: Array.isArray(daily.temperature_2m_max) ? daily.temperature_2m_max[0] : null,
    low: Array.isArray(daily.temperature_2m_min) ? daily.temperature_2m_min[0] : null,
    updatedAt: Date.now(),
  };
  WEATHER_CACHE.set(key, { at: Date.now(), data });
  return data;
}

async function readImageForSave(src) {
  const s = String(src || '').trim();
  if (!s) throw bad(400, '缺少图片来源');
  if (/^data:image\//i.test(s)) {
    const m = /^data:image\/([a-z0-9.+-]+);base64,([\s\S]+)$/i.exec(s);
    if (!m) throw bad(400, '不支持的 data URL');
    const mime = `image/${m[1].toLowerCase()}`;
    const ext = m[1].toLowerCase() === 'jpeg' ? 'jpg' : m[1].toLowerCase().replace(/[^a-z0-9]/g, '') || 'png';
    const buf = Buffer.from(m[2].replace(/\s+/g, ''), 'base64');
    if (!buf.length || buf.length > 50 * 1024 * 1024) throw bad(400, '图片为空或过大');
    return { buf, mime, filename: `image_${Date.now()}.${ext}` };
  }
  if (/^https?:\/\//i.test(s) || s.startsWith('/api/')) {
    const u = new URL(s, `http://${HOST}:${PORT}`);
    if (u.origin === `http://${HOST}:${PORT}`) {
      if (u.pathname.startsWith('/api/random-image/file/')) {
        const id = decodeURIComponent(u.pathname.slice('/api/random-image/file/'.length));
        const item = RANDOM_IMG_CACHE.get(id);
        if (!item) throw bad(404, '随机图片缓存已过期，请刷新后再保存');
        return { buf: item.buf, mime: item.mime, filename: item.filename || `image_${Date.now()}.jpg` };
      }
      if (u.pathname === '/api/image') {
        const raw = String(u.searchParams.get('path') || '').trim().replace(/^"(.*)"$/, '$1').trim();
        if (!raw) throw bad(400, '缺少图片路径');
        const target = path.isAbsolute(raw) ? path.normalize(raw) : path.resolve(ROOT, raw);
        const ext = path.extname(target).toLowerCase();
        const mime = IMAGE_TYPES[ext];
        if (!mime) throw bad(400, `不支持的图片格式：${ext || '(无扩展名)'}`);
        const st = await fsp.stat(target).catch(() => null);
        if (!st || !st.isFile()) throw bad(404, '图片不存在');
        const buf = await fsp.readFile(target);
        return { buf, mime, filename: path.basename(target) };
      }
    }
    const host = u.hostname.toLowerCase();
    const proxy = (host.endsWith('pximg.net') || host.endsWith('pixiv.net')) ? await detectProxy() : null;
    const r = await fetchRemote(u.toString(), {
      headers: { 'User-Agent': HTTP_UA, ...(host.endsWith('pximg.net') ? { Referer: 'https://www.pixiv.net/' } : {}) },
      timeoutMs: 20000,
      maxBytes: 45 * 1024 * 1024,
      proxy,
    });
    if (r.status < 200 || r.status >= 300) throw bad(502, `下载图片 HTTP ${r.status}`);
    const ctype = String(r.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
    if (ctype && !ctype.startsWith('image/')) throw bad(502, '下载地址不是图片');
    const ext = path.extname(u.pathname).toLowerCase();
    const base = decodeURIComponent(path.basename(u.pathname) || '').replace(/[\\/:*?"<>|]/g, '_') || `image_${Date.now()}`;
    return { buf: r.body, mime: ctype || IMAGE_TYPES[ext] || 'image/jpeg', filename: base };
  }
  // 本地路径
  const target = path.isAbsolute(s) ? path.normalize(s) : path.resolve(ROOT, s);
  const ext = path.extname(target).toLowerCase();
  const mime = IMAGE_TYPES[ext];
  if (!mime) throw bad(400, `不支持的图片格式：${ext || '(无扩展名)'}`);
  const st = await fsp.stat(target).catch(() => null);
  if (!st || !st.isFile()) throw bad(404, '图片不存在');
  const buf = await fsp.readFile(target);
  return { buf, mime, filename: path.basename(target) };
}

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
const TASKS = new Map(); // runId -> 任务运行时（spec/ctx/进度）；状态另落盘 data/runs
const TASKS_DIR = path.join(DATA_DIR, 'runs');
const RUN_HISTORY_MAX = 200;

function rememberRun(entry) {
  if (!entry || !entry.runId) return;
  const prev = RUN_HISTORY.get(entry.runId) || {};
  RUN_HISTORY.set(entry.runId, { ...prev, ...entry, at: entry.at || Date.now() });
  if (RUN_HISTORY.size > RUN_HISTORY_MAX) RUN_HISTORY.delete(RUN_HISTORY.keys().next().value);
}

const WIDGET_TYPES = new Set(['status', 'ports', 'button', 'buttons', 'toggle', 'slider', 'radio', 'form', 'text', 'image', 'video', 'web', 'view', 'weather', 'shortcuts', 'log', 'divider']);
const FIELD_TYPES = new Set(['text', 'textarea', 'number', 'slider', 'select', 'radio', 'checkbox', 'file', 'folder', 'password', 'color', 'date', 'time', 'url']);
const BASE_RUN_KINDS = ['ps', 'py', 'exe', 'cmd', 'open', 'http'];
const STEP_KINDS = new Set([...BASE_RUN_KINDS, 'poll']);
const RUN_KINDS = new Set([...BASE_RUN_KINDS, 'task']);
const STRICT_CONFIG = process.env.FISH_DECK_STRICT !== '0';
let configStamp = 0; // cards.json 的写盘时刻（毫秒）；PUT 用它做乐观锁

async function stampNow() {
  const st = await fsp.stat(CARDS_FILE).catch(() => null);
  configStamp = st ? Math.round(st.mtimeMs) : 0;
  return configStamp;
}

function isTaskSpec(spec) {
  return !!spec && typeof spec === 'object' && (spec.kind === 'task' || (!spec.kind && Array.isArray(spec.steps)));
}

function readContextPath(ctx, expr) {
  const raw = String(expr || '').trim();
  if (!raw) return undefined;
  if (ctx && Object.prototype.hasOwnProperty.call(ctx, raw)) return ctx[raw];
  const parts = [];
  let i = 0;
  let needKey = true;
  while (i < raw.length) {
    const ch = raw[i];
    if (ch === '.') { i++; needKey = true; continue; }
    if (ch === '[') {
      const end = raw.indexOf(']', i);
      if (end < 0) return undefined;
      let inner = raw.slice(i + 1, end).trim();
      if ((inner.startsWith('"') && inner.endsWith('"')) || (inner.startsWith("'") && inner.endsWith("'"))) inner = inner.slice(1, -1);
      parts.push(/^-?\d+$/.test(inner) ? Number(inner) : inner);
      i = end + 1;
      needKey = false;
      continue;
    }
    if (!needKey) return undefined;
    let j = i;
    while (j < raw.length && raw[j] !== '.' && raw[j] !== '[') j++;
    if (j === i) return undefined;
    parts.push(raw.slice(i, j));
    i = j;
    needKey = false;
  }
  let cur = ctx;
  for (const p of parts) {
    if (cur === null || cur === undefined) return undefined;
    cur = cur[p];
  }
  return cur;
}

function expandTemplate(value, ctx) {
  if (typeof value !== 'string') return value;
  return value.replace(/\{\{\s*([^{}]+?)\s*\}\}/g, (_, key) => {
    const v = readContextPath(ctx, key);
    if (v === undefined || v === null) return '';
    if (typeof v === 'object') return JSON.stringify(v);
    return String(v);
  });
}

function expandTemplateStrict(value, ctx) {
  if (typeof value !== 'string') return value;
  return value.replace(/\{\{\s*([^{}]+?)\s*\}\}/g, (_, key) => {
    const v = readContextPath(ctx, key);
    if (v === undefined || v === null) throw new Error(`模板参数缺失：{{${key}}}`);
    if (typeof v === 'object') return JSON.stringify(v);
    return String(v);
  });
}

function expandDeep(value, ctx) {
  if (typeof value === 'string') return expandTemplate(value, ctx);
  if (Array.isArray(value)) return value.map(v => expandDeep(v, ctx));
  if (value && typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) out[k] = expandDeep(v, ctx);
    return out;
  }
  return value;
}

function expandDeepStrict(value, ctx) {
  if (typeof value === 'string') return expandTemplateStrict(value, ctx);
  if (Array.isArray(value)) return value.map(v => expandDeepStrict(v, ctx));
  if (value && typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) out[k] = expandDeepStrict(v, ctx);
    return out;
  }
  return value;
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
  const checkFieldList = (fields, p) => {
    if (!Array.isArray(fields)) return push(p, '必须是数组');
    const seen = new Set();
    fields.forEach((f, i) => {
      const fp = `${p}[${i}]`;
      if (!f || typeof f !== 'object') return push(fp, '字段不是对象');
      const key = String(f.name || f.id || '').trim();
      if (!key) push(`${fp}.name`, '缺少字段名（name 或 id）');
      else if (seen.has(key)) push(`${fp}.name`, `字段名重复：${key}`);
      else seen.add(key);
      if (f.type !== undefined && !FIELD_TYPES.has(String(f.type).toLowerCase())) push(`${fp}.type`, `不认识的字段类型「${f.type}」`);
      if (f.options !== undefined && !Array.isArray(f.options)) push(`${fp}.options`, '必须是数组');
    });
  };
  const checkStep = (run, p) => {
    const k = String(run.kind || '');
    if (!STEP_KINDS.has(k)) return push(`${p}.kind`, `不认识的步骤类型「${k}」`);
    if ((k === 'ps' || k === 'py') && !String(run.script || '').trim()) push(`${p}.script`, '缺脚本路径');
    if (k === 'exe' && !String(run.cmd || '').trim()) push(`${p}.cmd`, '缺程序');
    if (k === 'cmd' && !String(run.line || '').trim()) push(`${p}.line`, '缺命令行');
    if (k === 'open' && !String(run.target || '').trim()) push(`${p}.target`, '缺打开目标');
    if ((k === 'http' || k === 'poll') && !String(run.url || '').trim()) push(`${p}.url`, '缺 url');
    if (k === 'poll') {
      for (const key of ['intervalMs', 'timeoutMs']) {
        if (run[key] !== undefined && run[key] !== null && run[key] !== '') {
          const n = Number(run[key]);
          if (!Number.isFinite(n) || n <= 0) push(`${p}.${key}`, '必须是大于 0 的数字');
        }
      }
    }
    if (run.manual !== undefined && typeof run.manual !== 'boolean') push(`${p}.manual`, '必须是 true / false');
  };
  const checkRun = (run, p) => {
    if (!run) return;
    const k = String(run.kind || '');
    if (isTaskSpec(run)) {
      if (k && k !== 'task') return push(`${p}.kind`, `不认识的执行类型「${k}」`);
      if (!Array.isArray(run.steps) || !run.steps.length) return push(`${p}.steps`, '至少一个步骤');
      const ids = new Set();
      run.steps.forEach((st, i) => {
        const sp = `${p}.steps[${i}]`;
        if (!st || typeof st !== 'object') return push(sp, '步骤不是对象');
        if (st.id !== undefined && st.id !== null) {
          const sid = String(st.id).trim();
          if (!sid) push(`${sp}.id`, '不能为空');
          else if (ids.has(sid)) push(`${sp}.id`, `步骤 id 重复：${sid}`);
          else ids.add(sid);
        }
        checkStep(st, sp);
      });
      return;
    }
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
    if (c.inputs !== undefined) checkFieldList(c.inputs, `cards[${i}].inputs`);
    (Array.isArray(c.widgets) ? c.widgets : []).forEach((w, j) => {
      const wp = `cards[${i}].widgets[${j}]`;
      if (!w || typeof w !== 'object') return push(wp, '控件不是对象');
      const t = String(w.type || '');
      if (!WIDGET_TYPES.has(t)) return push(`${wp}.type`, `不认识的控件类型「${t}」`);
      if (t === 'status') {
        const k = String((w.probe && w.probe.kind) || '');
        if (!['port', 'http', 'proc', 'file', 'service', 'script'].includes(k)) push(`${wp}.probe.kind`, `状态灯探测类型「${k}」不认识`);
        else if (k === 'port' && !Number.isFinite(Number(w.probe.port))) push(`${wp}.probe.port`, '缺端口号');
      }
      if (t === 'button') checkRun(w.run, `${wp}.run`);
      if (t === 'buttons') {
        if (!Array.isArray(w.items) || !w.items.length) push(`${wp}.items`, '至少一个按钮');
        (Array.isArray(w.items) ? w.items : []).forEach((it, k2) => {
          checkRun(it && it.run, `${wp}.items[${k2}].run`);
          if (it && it.image !== undefined && typeof it.image !== 'string') push(`${wp}.items[${k2}].image`, '必须是图片地址字符串');
        });
      }
      for (const k of ['image', 'onImage', 'offImage', 'resultImage']) {
        if (w[k] !== undefined && w[k] !== null && typeof w[k] !== 'string') push(`${wp}.${k}`, '必须是图片地址字符串');
      }
      if (t === 'ports' && (!Array.isArray(w.ports) || !w.ports.length)) push(`${wp}.ports`, '至少一个端口');
      if (t === 'form') {
        if (w.useCardInputs === true) {
          if (w.fields !== undefined) checkFieldList(w.fields, `${wp}.fields`);
        } else if (!Array.isArray(w.fields) || !w.fields.length) push(`${wp}.fields`, '至少一个字段');
        else checkFieldList(w.fields, `${wp}.fields`);
      }
      if (t === 'radio' && (!Array.isArray(w.options) || !w.options.length)) push(`${wp}.options`, '至少一个选项');
      if (t === 'image' && w.sources !== undefined) {
        if (!Array.isArray(w.sources)) push(`${wp}.sources`, '必须是数组');
        else if (w.sources.some((s) => typeof s !== 'string')) push(`${wp}.sources`, '每一项必须是字符串');
      }
      if (t === 'image' && w.random !== undefined && w.random !== null && w.random !== '') {
        if (!['pixiv', 'picsum'].includes(String(w.random))) push(`${wp}.random`, '随机图源只能是 pixiv 或 picsum');
      }
      if (t === 'weather') {
        if (w.city !== undefined && w.city !== null && typeof w.city !== 'string') push(`${wp}.city`, '必须是城市名字符串');
      }
      if (t === 'video' && w.source !== undefined && w.source !== null && typeof w.source !== 'string') {
        push(`${wp}.source`, '必须是视频地址字符串');
      }
      if (t === 'web') {
        if (w.url !== undefined && w.url !== null && typeof w.url !== 'string') push(`${wp}.url`, '必须是网址字符串');
        else if (typeof w.url === 'string' && w.url.trim() && !/^https?:\/\//i.test(w.url.trim())) {
          push(`${wp}.url`, '网址需以 http:// 或 https:// 开头');
        }
        for (const k of ['viewportW', 'viewportH']) {
          if (w[k] !== undefined && w[k] !== null && w[k] !== '') {
            const n = Number(w[k]);
            if (!Number.isFinite(n) || n <= 0) push(`${wp}.${k}`, '必须大于 0');
          }
        }
        for (const k of ['cropX', 'cropY', 'cropW', 'cropH']) {
          if (w[k] !== undefined && w[k] !== null && w[k] !== '') {
            const n = Number(w[k]);
            if (!Number.isFinite(n) || n < 0) push(`${wp}.${k}`, '必须是不小于 0 的数字');
          }
        }
        if (w.fit !== undefined && w.fit !== null && w.fit !== '' && !['contain', 'cover', 'fill'].includes(String(w.fit))) {
          push(`${wp}.fit`, '显示方式只能是 contain / cover / fill');
        }
      }
      if (t === 'view') {
        const v = String(w.view || 'web');
        if (!['web', 'image', 'video', 'text'].includes(v)) push(`${wp}.view`, `不认识的视图类型「${v}」`);
        if (v === 'web') {
          if (w.url !== undefined && w.url !== null && typeof w.url !== 'string') push(`${wp}.url`, '必须是网址字符串');
          else if (typeof w.url === 'string' && w.url.trim() && !/^https?:\/\//i.test(w.url.trim())) {
            push(`${wp}.url`, '网址需以 http:// 或 https:// 开头');
          }
          for (const k of ['viewportW', 'viewportH']) {
            if (w[k] !== undefined && w[k] !== null && w[k] !== '') {
              const n = Number(w[k]);
              if (!Number.isFinite(n) || n <= 0) push(`${wp}.${k}`, '必须大于 0');
            }
          }
          for (const k of ['cropX', 'cropY', 'cropW', 'cropH']) {
            if (w[k] !== undefined && w[k] !== null && w[k] !== '') {
              const n = Number(w[k]);
              if (!Number.isFinite(n) || n < 0) push(`${wp}.${k}`, '必须是不小于 0 的数字');
            }
          }
          if (w.fit !== undefined && w.fit !== null && w.fit !== '' && !['contain', 'cover', 'fill'].includes(String(w.fit))) {
            push(`${wp}.fit`, '显示方式只能是 contain / cover / fill');
          }
        }
        if (v === 'video' && w.source !== undefined && w.source !== null && typeof w.source !== 'string') push(`${wp}.source`, '必须是视频地址字符串');
        if (v === 'image' && w.sources !== undefined) {
          if (!Array.isArray(w.sources)) push(`${wp}.sources`, '必须是数组');
          else if (w.sources.some((s) => typeof s !== 'string')) push(`${wp}.sources`, '每一项必须是字符串');
        }
      }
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
    if (isTaskSpec(spec)) {
      const steps = Array.isArray(spec.steps) ? spec.steps : [];
      return steps.length
        ? steps.map((st, i) => `${i + 1}. ${previewCommand(st, ctx)}`).join('\n')
        : '(空任务：没有步骤)';
    }
    if (spec.kind === 'poll') {
      const url = expandTemplate(String(spec.url || ''), ctx);
      return `POLL ${String(spec.method || 'GET').toUpperCase()} ${url}${spec.until ? ` until ${expandTemplate(String(spec.until), ctx)}` : ''}`;
    }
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

async function httpAction(spec, ctx = {}, opts = {}) {
  const startedAt = Date.now();
  const url = expandTemplate(String(spec.url || ''), ctx);
  if (!url) throw new Error('http 动作缺少 url');
  const method = String(spec.method || 'GET').toUpperCase();
  const headers = {};
  for (const [k, v] of Object.entries(spec.headers || {})) headers[k] = expandDeep(v, ctx);
  let body;
  if (spec.body != null && spec.body !== '') {
    body = typeof spec.body === 'string' ? expandTemplate(spec.body, ctx) : JSON.stringify(expandDeep(spec.body, ctx));
    if (!headers['content-type'] && !headers['Content-Type']) headers['content-type'] = 'application/json';
  }
  const timeoutMs = Number(spec.timeout || 60_000);
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  const onAbort = () => ac.abort();
  if (opts.signal) {
    if (opts.signal.aborted) ac.abort();
    else opts.signal.addEventListener('abort', onAbort, { once: true });
  }
  try {
    const res = await fetch(url, { method, headers, body, signal: ac.signal });
    const ct = String(res.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
    if (res.ok && /^image\/(?:png|jpe?g|gif|webp|bmp|avif)$/.test(ct)) {
      const buf = Buffer.from(await res.arrayBuffer());
      if (buf.length > 20 * 1024 * 1024) {
        return {
          ok: false, exitCode: res.status, signal: null, stdout: '', stderr: 'HTTP 返回图片过大（>20MB）',
          ms: Date.now() - startedAt, timeout: false, command: `${method} ${url}`,
        };
      }
      return {
        ok: true, exitCode: res.status, signal: null,
        stdout: `[图片 ${ct} ${buf.length} 字节]`, stderr: '',
        ms: Date.now() - startedAt, timeout: false, command: `${method} ${url}`,
        image: `data:${ct};base64,${buf.toString('base64')}`,
        ...(opts.collectBinary ? { binary: { buf, mime: ct, name: guessArtifactName(url, ct) } } : {}),
      };
    }
    if (opts.collectBinary && res.ok && ct && !/^(text\/|application\/(json|xml|javascript|x-javascript|x-www-form-urlencoded|ld\+json))/i.test(ct)) {
      const buf = Buffer.from(await res.arrayBuffer());
      if (buf.length > 50 * 1024 * 1024) {
        return {
          ok: false, exitCode: res.status, signal: null, stdout: '', stderr: 'HTTP 返回文件过大（>50MB）',
          ms: Date.now() - startedAt, timeout: false, command: `${method} ${url}`,
        };
      }
      return {
        ok: true, exitCode: res.status, signal: null,
        stdout: `[文件 ${ct} ${buf.length} 字节]`, stderr: '',
        ms: Date.now() - startedAt, timeout: false, command: `${method} ${url}`,
        binary: { buf, mime: ct, name: guessArtifactName(url, ct) },
      };
    }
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
    if (opts.signal) opts.signal.removeEventListener('abort', onAbort);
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
    // 只按进程退出结算：启动类脚本会拉起常驻子进程（常驻服务），子进程继承着管道，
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

/* ---------------- 通用多步任务、模板上下文、通用产物 ---------------- */

const TASK_ARTIFACT_TYPES = new Set(['image', 'video', 'audio', 'text', 'json', 'file', 'link']);
const EXTRA_MIME = {
  '.txt': 'text/plain; charset=utf-8', '.md': 'text/markdown; charset=utf-8', '.log': 'text/plain; charset=utf-8',
  '.csv': 'text/csv; charset=utf-8', '.json': 'application/json; charset=utf-8', '.xml': 'application/xml; charset=utf-8',
  '.mp3': 'audio/mpeg', '.wav': 'audio/wav', '.ogg': 'audio/ogg', '.flac': 'audio/flac',
  '.pdf': 'application/pdf', '.zip': 'application/zip', '.7z': 'application/x-7z-compressed',
};
const IMAGE_EXT_RE = /\.(?:png|jpe?g|gif|webp|bmp|avif)(?:[?#].*)?$/i;
const IMAGE_KEYS_RE = /(^|[_-])(image|img)(url|_?url)?$/i;

function sanitizeArtifactName(name) {
  const s = String(name || 'artifact').replace(/[\\/:*?"<>|\x00-\x1f]/g, '_').trim();
  return s || 'artifact';
}

function extFromMime(mime) {
  const m = String(mime || '').toLowerCase().split(';')[0].trim();
  if (!m || m === 'application/octet-stream') return '';
  const map = {
    'image/jpeg': 'jpg', 'image/svg+xml': 'svg', 'text/plain': 'txt', 'application/json': 'json',
    'video/mp4': 'mp4', 'video/webm': 'webm', 'audio/mpeg': 'mp3', 'audio/wav': 'wav', 'application/pdf': 'pdf', 'application/zip': 'zip',
  };
  if (map[m]) return map[m];
  const sub = m.split('/')[1] || '';
  return sub.replace(/[^a-z0-9]/gi, '').slice(0, 8);
}

function guessArtifactName(sourceUrl, mime) {
  try {
    const u = new URL(sourceUrl);
    let base = decodeURIComponent(path.posix.basename(u.pathname || ''));
    if (base && base !== '/') {
      if (!path.extname(base)) {
        const ext = extFromMime(mime);
        if (ext) base += '.' + ext;
      }
      return sanitizeArtifactName(base);
    }
  } catch { /* ignore */ }
  const ext = extFromMime(mime) || 'bin';
  return `artifact-${Date.now()}.${ext}`;
}

function mimeForName(name) {
  const ext = path.extname(String(name || '')).toLowerCase();
  return MIME[ext] || VIDEO_TYPES[ext] || EXTRA_MIME[ext] || '';
}

function artifactTypeFrom(name, mime, contentProvided = false) {
  const m = String(mime || '').toLowerCase();
  const ext = path.extname(String(name || '')).toLowerCase();
  if (m.startsWith('image/') || IMAGE_TYPES[ext]) return 'image';
  if (m.startsWith('video/') || VIDEO_TYPES[ext]) return 'video';
  if (m.startsWith('audio/')) return 'audio';
  if (m.includes('json') || ext === '.json') return 'json';
  if (m.startsWith('text/') || ['.txt', '.md', '.log', '.csv', '.xml', '.yaml', '.yml', '.ini', '.tsv'].includes(ext) || contentProvided) return 'text';
  return 'file';
}

function decodeDataUrl(src) {
  const m = /^data:([^;,]*)(;base64)?,([\s\S]*)$/i.exec(String(src || ''));
  if (!m) return null;
  const mime = m[1] || 'application/octet-stream';
  try {
    return { mime, buf: m[2] ? Buffer.from(m[3], 'base64') : Buffer.from(decodeURIComponent(m[3]), 'utf8') };
  } catch {
    return null;
  }
}

function normalizeArtifact(raw, baseDir = ROOT, explicit = false) {
  if (!raw) return null;
  if (typeof raw === 'string') raw = { src: raw };
  if (typeof raw !== 'object') return null;
  const src = String(raw.path || raw.url || raw.src || raw.href || '').trim();
  let p = '';
  let url = '';
  let dataUrl = '';
  let content;
  if (raw.content !== undefined && raw.content !== null) content = typeof raw.content === 'string' ? raw.content : JSON.stringify(raw.content);
  if (src) {
    if (/^data:/i.test(src)) dataUrl = src;
    else if (/^https?:\/\//i.test(src)) url = src;
    else if (/^file:\/\//i.test(src)) {
      try { p = fileURLToPath(src); } catch { return null; }
    } else {
      const cand = path.isAbsolute(src) ? src : path.resolve(baseDir || ROOT, src);
      let exists = false;
      try { exists = fs.existsSync(cand) && fs.statSync(cand).isFile(); } catch { /* ignore */ }
      if (exists) p = cand;
      else if (explicit && !/^\w+:/.test(src)) p = cand;
      else return null;
    }
  }
  if (!src && content === undefined) return null;
  let name = raw.name || (p ? path.basename(p) : (url ? guessArtifactName(url, raw.mime) : (dataUrl ? guessArtifactName('', dataUrl.split(',')[0].replace(/^data:([^;,]+).*/, '$1')) : 'artifact.txt')));
  name = sanitizeArtifactName(name);
  let mime = raw.mime || mimeForName(name);
  if (!mime && dataUrl) { const dm = /^data:([^;,]+)/i.exec(dataUrl); if (dm) mime = dm[1]; }
  const type = TASK_ARTIFACT_TYPES.has(String(raw.type || '')) ? String(raw.type) : artifactTypeFrom(name, mime, content !== undefined);
  const a = { type, name };
  if (raw.id) a.id = String(raw.id);
  if (raw.title) a.title = String(raw.title);
  if (p) {
    a.path = p;
    try { a.bytes = fs.statSync(p).size; } catch { /* ignore */ }
  }
  if (url) a.url = url;
  if (dataUrl) a.src = dataUrl;
  if (content !== undefined) a.content = content;
  if (mime) a.mime = mime;
  if (raw.bytes != null && a.bytes == null) a.bytes = Number(raw.bytes);
  if (raw.width != null) a.width = raw.width;
  if (raw.height != null) a.height = raw.height;
  return a;
}

function dedupeArtifacts(list) {
  const out = [];
  const seen = new Set();
  for (const a of list || []) {
    if (!a) continue;
    const key = a.path || a.url || a.src || (a.content !== undefined ? `content:${a.name}:${a.content.length}` : a.name);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(a);
  }
  return out;
}

function extractArtifactsFromData(value, baseDir) {
  const out = [];
  let count = 0;
  const visit = (val, depth, keyHint) => {
    if (count >= 50 || depth > 8) return;
    if (typeof val === 'string') {
      const s = val.trim();
      if (!s) return;
      if (s.startsWith('data:image/')) {
        const a = normalizeArtifact({ src: s }, baseDir, false);
        if (a) { out.push(a); count++; }
        return;
      }
      if (s.length > 4096) return;
      if (/^https?:\/\//i.test(s)) {
        if (IMAGE_EXT_RE.test(s) || (keyHint && IMAGE_KEYS_RE.test(keyHint))) {
          const a = normalizeArtifact({ src: s }, baseDir, false);
          if (a) { out.push(a); count++; }
        }
        return;
      }
      if (s.length < 1024 && IMAGE_EXT_RE.test(s)) {
        const a = normalizeArtifact({ src: s }, baseDir, false);
        if (a && a.path) { out.push(a); count++; }
      }
      return;
    }
    if (Array.isArray(val)) {
      for (const item of val) {
        if (count >= 50) break;
        visit(item, depth + 1, '');
      }
      return;
    }
    if (val && typeof val === 'object') {
      for (const [k, v] of Object.entries(val)) {
        if (k === 'artifacts') continue;
        visit(v, depth + 1, k);
      }
    }
  };
  visit(value, 0, '');
  return out;
}

function extractArtifactsFromText(text, baseDir) {
  const s = String(text || '');
  const out = [];
  for (const m of s.matchAll(/data:image\/[a-zA-Z0-9.+-]+;base64,[A-Za-z0-9+/=]+/g)) {
    const a = normalizeArtifact({ src: m[0] }, baseDir, false);
    if (a) out.push(a);
  }
  for (const m of s.matchAll(/https?:\/\/[^\s"'<>|]+?\.(?:png|jpe?g|gif|webp|bmp|avif)(?:\?[^\s"'<>|]*)?/gi)) {
    const a = normalizeArtifact({ src: m[0] }, baseDir, false);
    if (a) out.push(a);
  }
  for (const m of s.matchAll(/[A-Za-z]:\\[^\r\n"'<>|]+?\.(?:png|jpe?g|gif|webp|bmp|avif)/gi)) {
    const cand = m[0].trim();
    try {
      if (fs.existsSync(cand) && fs.statSync(cand).isFile()) {
        const a = normalizeArtifact({ src: cand }, baseDir, true);
        if (a) out.push(a);
      }
    } catch { /* ignore */ }
  }
  return out;
}

function parseJsonFromText(text) {
  const raw = String(text || '').trim();
  if (!raw) return { ok: false };
  const candidates = [raw];
  const lines = raw.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  for (let i = lines.length - 1; i >= 0 && i >= Math.max(0, lines.length - 12); i--) {
    if (lines[i][0] === '{' || lines[i][0] === '[') candidates.push(lines[i]);
  }
  for (const c of candidates) {
    try { return { ok: true, value: JSON.parse(c) }; } catch { /* try next */ }
  }
  return { ok: false };
}

function parseStepResultOutput(r, baseDir) {
  const parsed = parseJsonFromText(r && r.stdout);
  let data = null;
  let explicit = [];
  let envError = '';
  if (parsed.ok) {
    const v = parsed.value;
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      if (Array.isArray(v.artifacts)) explicit = v.artifacts;
      const envKeys = new Set(['ok', 'data', 'artifacts', 'error', 'message', 'stdout', 'stderr']);
      const isEnvelope = Array.isArray(v.artifacts) || (Object.prototype.hasOwnProperty.call(v, 'data') && Object.keys(v).every((k) => envKeys.has(k)));
      data = isEnvelope && Object.prototype.hasOwnProperty.call(v, 'data') ? v.data : v;
      if (v.ok === false && (v.error || v.message)) envError = String(v.error || v.message);
    } else {
      data = v;
    }
  }
  const arts = [];
  for (const item of explicit) {
    const a = normalizeArtifact(item, baseDir, true);
    if (a) arts.push(a);
  }
  if (data !== null && data !== undefined) {
    for (const a of extractArtifactsFromData(data, baseDir)) arts.push(a);
  }
  for (const a of extractArtifactsFromText(r && r.stdout, baseDir)) arts.push(a);
  return { data, artifacts: dedupeArtifacts(arts), envError };
}

function newTaskRunId() {
  return `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

function taskStepLabel(step, i) {
  return String((step && (step.label || step.id)) || `步骤 ${i + 1}`);
}

function normalizeTaskSpec(spec) {
  if (!spec || typeof spec !== 'object') throw new Error('缺少任务定义');
  if (!Array.isArray(spec.steps) || !spec.steps.length) throw new Error('任务至少一个步骤');
  const ids = new Set();
  const steps = spec.steps.map((raw, i) => {
    if (!raw || typeof raw !== 'object') throw new Error(`步骤 ${i + 1} 不是对象`);
    const st = { ...raw };
    const id = String(st.id || `s${i + 1}`).trim();
    if (!id) throw new Error(`步骤 ${i + 1} 的 id 不能为空`);
    if (ids.has(id)) throw new Error(`步骤 id 重复：${id}`);
    ids.add(id);
    st.id = id;
    st.label = String(st.label || id);
    st.kind = String(st.kind || '');
    if (!STEP_KINDS.has(st.kind)) throw new Error(`步骤 ${id} 的类型不认识：${st.kind}`);
    if ((st.kind === 'ps' || st.kind === 'py') && !String(st.script || '').trim()) throw new Error(`步骤 ${id} 缺脚本路径`);
    if (st.kind === 'exe' && !String(st.cmd || '').trim()) throw new Error(`步骤 ${id} 缺程序 cmd`);
    if (st.kind === 'cmd' && !String(st.line || '').trim()) throw new Error(`步骤 ${id} 缺命令行 line`);
    if (st.kind === 'open' && !String(st.target || '').trim()) throw new Error(`步骤 ${id} 缺打开目标`);
    if ((st.kind === 'http' || st.kind === 'poll') && !String(st.url || '').trim()) throw new Error(`步骤 ${id} 缺 url`);
    if (st.manual !== undefined && typeof st.manual !== 'boolean') throw new Error(`步骤 ${id} 的 manual 必须是 true/false`);
    return st;
  });
  return { ...spec, kind: 'task', steps };
}

async function saveTaskState(rec) {
  try {
    await fsp.mkdir(TASKS_DIR, { recursive: true });
    const file = path.join(TASKS_DIR, `${rec.state.runId}.json`);
    const tmp = `${file}.${process.pid}.tmp`;
    rec.state.updatedAt = Date.now();
    const payload = {
      version: 2,
      state: rec.state,
      spec: rec.spec,
      baseCtx: rec.baseCtx,
      baseValues: rec.baseValues,
      stepsCtx: rec.stepsCtx,
      nextIndex: rec.nextIndex,
      approved: [...rec.approved],
    };
    await fsp.writeFile(tmp, JSON.stringify(payload, null, 2), 'utf8');
    await fsp.rename(tmp, file);
    const files = (await fsp.readdir(TASKS_DIR)).filter((f) => f.endsWith('.json'));
    if (files.length > 100) {
      const stats = await Promise.all(files.map(async (f) => ({ f, t: (await fsp.stat(path.join(TASKS_DIR, f))).mtimeMs })));
      stats.sort((a, b) => a.t - b.t);
      for (const old of stats.slice(0, stats.length - 100)) await fsp.unlink(path.join(TASKS_DIR, old.f)).catch(() => {});
    }
  } catch (e) {
    logLine({ ev: 'task-save-error', runId: rec.state.runId, error: String(e.message || e) });
  }
}

function parseTaskDisk(raw) {
  const obj = JSON.parse(raw);
  if (!obj || typeof obj !== 'object') return null;
  if (obj.state && obj.spec) return { state: obj.state, payload: obj };
  // 阶段1写的是裸 state，没有 spec，只读展示；无法继续/重试
  return { state: obj, payload: null };
}

async function readTaskDisk(id) {
  if (!/^[A-Za-z0-9._-]+$/.test(String(id || ''))) return null;
  const raw = await fsp.readFile(path.join(TASKS_DIR, `${id}.json`), 'utf8').catch(() => null);
  if (!raw) return null;
  try { return parseTaskDisk(raw); } catch { return null; }
}

async function writeTaskDisk(id, payload) {
  await fsp.mkdir(TASKS_DIR, { recursive: true });
  const file = path.join(TASKS_DIR, `${id}.json`);
  const tmp = `${file}.${process.pid}.tmp`;
  await fsp.writeFile(tmp, JSON.stringify(payload, null, 2), 'utf8');
  await fsp.rename(tmp, file);
}

function rehydrateTask(payload) {
  if (!payload || !payload.state || !payload.spec) return null;
  let spec;
  try { spec = normalizeTaskSpec(payload.spec); } catch { return null; }
  const state = JSON.parse(JSON.stringify(payload.state));
  const rec = {
    runId: state.runId,
    state,
    spec,
    baseCtx: payload.baseCtx && typeof payload.baseCtx === 'object' ? { ...payload.baseCtx } : {},
    baseValues: payload.baseValues && typeof payload.baseValues === 'object' ? { ...payload.baseValues } : {},
    stepsCtx: payload.stepsCtx && typeof payload.stepsCtx === 'object' ? JSON.parse(JSON.stringify(payload.stepsCtx)) : {},
    approved: new Set(Array.isArray(payload.approved) ? payload.approved : []),
    nextIndex: Number.isInteger(payload.nextIndex) ? payload.nextIndex : (Number.isInteger(state.currentStep) ? state.currentStep : 0),
    currentRunId: null,
    abort: null,
    cancelRequested: false,
    autoManual: false,
    doneResolved: true,
    doneResolve: null,
  };
  rec.done = Promise.resolve(state);
  return rec;
}

async function loadTaskFromDisk(id, opts = {}) {
  const saved = await readTaskDisk(id);
  if (!saved) return null;
  let state = saved.state;
  const payload = saved.payload;
  if (state.status === 'running') {
    // 服务重启后没有活的循环在跑它：标成中断，保留已完成步骤和产物
    state = {
      ...state,
      status: 'error',
      error: '服务重启，任务已中断（已完成步骤与产物已保留）',
      finishedAt: Date.now(),
      updatedAt: Date.now(),
      pause: null,
      pendingStep: null,
    };
    if (payload) {
      payload.state = state;
      await writeTaskDisk(id, payload).catch(() => {});
    }
  }
  if (opts.reactivate && payload && ['paused', 'error'].includes(state.status)) {
    const rec = rehydrateTask({ ...payload, state });
    if (rec) {
      rec.state = state;
      TASKS.set(id, rec);
      return { state, rec, payload };
    }
  }
  return { state, rec: null, payload };
}

function makeTaskContext(rec) {
  const fields = { ...rec.baseValues };
  return { ...rec.baseCtx, ...fields, fields, inputs: fields, steps: rec.stepsCtx };
}

async function writeBinaryArtifact(state, binary) {
  if (!binary || !binary.buf) return null;
  const runDir = path.join(TASKS_DIR, state.runId);
  await fsp.mkdir(runDir, { recursive: true });
  const base = sanitizeArtifactName(binary.name || `artifact-${Date.now()}`);
  const ext = path.extname(base);
  const stem = base.slice(0, base.length - ext.length);
  let p = path.join(runDir, base);
  let n = 1;
  while (fs.existsSync(p)) p = path.join(runDir, `${stem}-${n++}${ext}`);
  await fsp.writeFile(p, binary.buf);
  return normalizeArtifact({ path: p, name: path.basename(p), mime: binary.mime }, runDir, true);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function pollStep(step, ctx, signal, isCancelled) {
  const startedAt = Date.now();
  const intervalMs = Math.max(50, Number(step.intervalMs || 1000));
  const limitMs = Math.max(intervalMs, Number(step.timeoutMs || 180000));
  let last = null;
  let lastErr = '';
  const untilRaw = String(step.until || '').trim();
  while (Date.now() - startedAt < limitMs) {
    if (isCancelled() || (signal && signal.aborted)) {
      return { ok: false, exitCode: -1, signal: null, stdout: '', stderr: '已取消', ms: Date.now() - startedAt, timeout: false, command: `POLL ${step.method || 'GET'} ${step.url}` };
    }
    const remain = Math.max(1000, limitMs - (Date.now() - startedAt));
    const httpSpec = { ...step, kind: 'http', timeout: Math.min(Number(step.timeout || 60000), remain) };
    const r = await httpAction(httpSpec, ctx, { signal, collectBinary: false });
    last = r;
    if (r.ok) {
      if (!untilRaw) return { ...r, command: `POLL ${r.command}` };
      const untilExpr = expandTemplate(untilRaw, ctx);
      const parsed = parseJsonFromText(r.stdout);
      let target = parsed.ok ? parsed.value : { text: r.stdout };
      if (target && typeof target === 'object' && !Array.isArray(target)) target = { ...target, json: parsed.value, text: r.stdout, stdout: r.stdout };
      else target = { value: target, json: parsed.value, text: r.stdout, stdout: r.stdout };
      const v = readContextPath(target, untilExpr);
      if (v !== undefined && v !== null && v !== false && v !== '' && !(Array.isArray(v) && v.length === 0)) {
        return { ...r, command: `POLL ${r.command}` };
      }
    } else {
      lastErr = r.stderr || `HTTP ${r.exitCode}`;
      if (r.exitCode >= 400 && r.exitCode < 500 && ![408, 429].includes(r.exitCode)) {
        return { ...r, ok: false, stderr: `轮询返回 HTTP ${r.exitCode}`, ms: Date.now() - startedAt, command: `POLL ${r.command}` };
      }
    }
    const elapsed = Date.now() - startedAt;
    if (elapsed >= limitMs) break;
    await sleep(Math.min(intervalMs, limitMs - elapsed));
  }
  return {
    ok: false, exitCode: last ? last.exitCode : -1, signal: null, stdout: last ? last.stdout : '',
    stderr: `轮询超时（${Math.round(limitMs / 1000)} 秒）${lastErr ? `：${lastErr}` : ''}`,
    ms: Date.now() - startedAt, timeout: true, command: `POLL ${String(step.method || 'GET').toUpperCase()} ${step.url}`,
  };
}

function finishTask(rec, status, error = '') {
  const state = rec.state;
  if (state.status === 'done' || state.status === 'error' || state.status === 'cancelled') return;
  state.status = status;
  state.error = error || '';
  state.finishedAt = Date.now();
  state.pause = null;
  state.pendingStep = null;
  state.currentStep = null;
  ACTIVE_RUNS.delete(state.runId);
  saveTaskState(rec);
  if (!rec.doneResolved) {
    rec.doneResolved = true;
    if (rec.doneResolve) rec.doneResolve(state);
  }
  while (TASKS.size > 80) {
    const first = TASKS.keys().next().value;
    const old = TASKS.get(first);
    if (old && ['done', 'error', 'cancelled'].includes(old.state.status)) TASKS.delete(first);
    else break;
  }
}

async function executeTaskStep(rec, step, idx, ctx) {
  const state = rec.state;
  const st = state.steps[idx];
  let effStep;
  try {
    effStep = expandDeepStrict(step, ctx);
  } catch (e) {
    st.status = 'error';
    st.ok = false;
    st.exitCode = -1;
    st.error = String(e.message || e);
    st.stderr = st.error;
    st.finishedAt = Date.now();
    state.updatedAt = Date.now();
    return { ok: false, cancelled: false };
  }
  const baseDir = effStep.cwd ? String(effStep.cwd) : ROOT;
  st.status = 'running';
  st.startedAt = Date.now();
  st.finishedAt = null;
  st.error = '';
  rec.abort = new AbortController();
  let r;
  try {
    if (effStep.kind === 'poll') {
      r = await pollStep(effStep, ctx, rec.abort.signal, () => rec.cancelRequested);
    } else if (effStep.kind === 'http') {
      r = await httpAction(effStep, ctx, { signal: rec.abort.signal, collectBinary: true });
    } else {
      const ra = runAction(effStep, ctx);
      rec.currentRunId = ra.runId;
      r = await ra.result;
    }
  } catch (e) {
    r = { ok: false, exitCode: -1, signal: null, stdout: '', stderr: String(e.message || e), ms: Date.now() - st.startedAt, timeout: false };
  }
  rec.abort = null;
  rec.currentRunId = null;
  if (rec.cancelRequested) {
    st.status = 'cancelled';
    st.ok = false;
    st.exitCode = -1;
    st.ms = Date.now() - st.startedAt;
    st.stderr = '已取消';
    st.finishedAt = Date.now();
    state.updatedAt = Date.now();
    return { ok: false, cancelled: true };
  }
  const arts = [];
  if (r.binary && r.binary.buf) {
    const a = await writeBinaryArtifact(state, r.binary);
    if (a) arts.push(a);
    delete r.binary;
  } else if (r.image && typeof r.image === 'string') {
    const decoded = decodeDataUrl(r.image);
    if (decoded) {
      const a = await writeBinaryArtifact(state, { buf: decoded.buf, mime: decoded.mime, name: guessArtifactName('', decoded.mime) });
      if (a) arts.push(a);
    }
  }
  if (r.image) delete r.image;
  const outInfo = parseStepResultOutput(r, baseDir);
  for (const a of outInfo.artifacts) arts.push(a);
  st.artifacts = dedupeArtifacts(arts);
  st.ok = !!r.ok && !outInfo.envError;
  st.exitCode = r.exitCode ?? (st.ok ? 0 : -1);
  st.signal = r.signal || null;
  st.stdout = r.stdout || '';
  st.stderr = outInfo.envError || r.stderr || '';
  st.ms = r.ms || Date.now() - st.startedAt;
  st.timeout = !!r.timeout;
  st.command = r.command || '';
  st.data = outInfo.data;
  st.finishedAt = Date.now();
  st.status = st.ok ? 'done' : 'error';
  st.error = st.ok ? '' : (st.stderr || `退出码 ${st.exitCode}`);
  if (st.artifacts.length) {
    state.artifacts = dedupeArtifacts([...state.artifacts, ...st.artifacts.map((a) => ({ ...a, stepId: step.id, stepIndex: idx, stepLabel: taskStepLabel(step, idx) }))]);
  }
  rec.stepsCtx[step.id] = {
    ok: st.ok, exitCode: st.exitCode, stdout: st.stdout, stderr: st.stderr, ms: st.ms,
    data: st.data, artifacts: st.artifacts, stepId: step.id, index: idx,
  };
  state.updatedAt = Date.now();
  return { ok: st.ok, cancelled: false };
}

async function runTaskLoop(rec) {
  const state = rec.state;
  const spec = rec.spec;
  try {
    while (rec.nextIndex < spec.steps.length) {
      if (rec.cancelRequested) {
        finishTask(rec, 'cancelled');
        return;
      }
      const idx = rec.nextIndex;
      const step = spec.steps[idx];
      const st = state.steps[idx];
      if (step.manual === true && !rec.autoManual && !rec.approved.has(idx)) {
        state.status = 'paused';
        state.pause = { index: idx, stepId: step.id, stepLabel: taskStepLabel(step, idx) };
        state.currentStep = idx;
        state.pendingStep = JSON.parse(JSON.stringify(step));
        state.updatedAt = Date.now();
        ACTIVE_RUNS.delete(state.runId);
        await saveTaskState(rec);
        return;
      }
      rec.approved.delete(idx);
      state.status = 'running';
      state.pause = null;
      state.pendingStep = null;
      state.currentStep = idx;
      state.updatedAt = Date.now();
      ACTIVE_RUNS.set(state.runId, { cardId: state.cardId, label: state.label, startedAt: state.startedAt, task: true });
      const ctx = makeTaskContext(rec);
      const res = await executeTaskStep(rec, step, idx, ctx);
      if (res.cancelled || rec.cancelRequested) {
        finishTask(rec, 'cancelled');
        return;
      }
      if (!res.ok) {
        finishTask(rec, 'error', st.error || '步骤失败');
        return;
      }
      rec.nextIndex = idx + 1;
      state.updatedAt = Date.now();
      await saveTaskState(rec);
    }
    finishTask(rec, 'done');
  } catch (e) {
    finishTask(rec, 'error', String(e.message || e));
  }
}

function startTask(rawSpec, ctx = {}, meta = {}) {
  const spec = normalizeTaskSpec(rawSpec);
  const runId = newTaskRunId();
  const baseValues = meta.values ? { ...meta.values } : {};
  const baseCtx = { ...ctx };
  delete baseCtx.steps;
  const state = {
    runId,
    kind: 'task',
    cardId: meta.cardId || ctx.cardId || null,
    widgetIndex: Number.isInteger(meta.widgetIndex) ? meta.widgetIndex : null,
    specPath: typeof meta.specPath === 'string' ? meta.specPath : '',
    label: String(meta.label || ctx.label || spec.label || '任务'),
    status: 'running',
    startedAt: Date.now(),
    updatedAt: Date.now(),
    finishedAt: null,
    error: '',
    steps: spec.steps.map((st, i) => ({
      index: i, id: st.id, label: taskStepLabel(st, i), kind: st.kind, manual: st.manual === true,
      status: 'pending', startedAt: null, finishedAt: null, ms: null, exitCode: null, ok: null,
      signal: null, timeout: false, command: '', stdout: '', stderr: '', error: '', data: null, artifacts: [],
    })),
    artifacts: [],
    pause: null,
    pendingStep: null,
    currentStep: null,
  };
  const rec = {
    runId, state, spec, baseCtx, baseValues, stepsCtx: {}, approved: new Set(), nextIndex: 0,
    currentRunId: null, abort: null, cancelRequested: false, autoManual: meta.autoManual === true,
    doneResolved: false, doneResolve: null,
  };
  rec.done = new Promise((resolve) => { rec.doneResolve = resolve; });
  TASKS.set(runId, rec);
  ACTIVE_RUNS.set(runId, { cardId: state.cardId, label: state.label, startedAt: state.startedAt, task: true });
  saveTaskState(rec);
  runTaskLoop(rec);
  return rec;
}

function resumeTask(rec, override) {
  if (!rec || rec.state.status !== 'paused') throw bad(409, '任务不在暂停状态');
  const idx = rec.state.currentStep;
  if (override && typeof override === 'object') {
    const base = rec.spec.steps[idx];
    const merged = { ...base, ...override, id: base.id };
    if (!STEP_KINDS.has(String(merged.kind || ''))) throw bad(400, `不认识的步骤类型「${merged.kind}」`);
    rec.spec.steps[idx] = merged;
    rec.state.steps[idx].label = taskStepLabel(merged, idx);
    rec.state.steps[idx].kind = merged.kind;
    rec.state.steps[idx].manual = merged.manual === true;
  }
  rec.approved.add(idx);
  rec.state.status = 'running';
  rec.state.pause = null;
  rec.state.pendingStep = null;
  rec.state.error = '';
  rec.state.updatedAt = Date.now();
  ACTIVE_RUNS.set(rec.state.runId, { cardId: rec.state.cardId, label: rec.state.label, startedAt: rec.state.startedAt, task: true });
  saveTaskState(rec);
  runTaskLoop(rec);
  return rec.state;
}

function skipTask(rec) {
  if (!rec || rec.state.status !== 'paused') throw bad(409, '任务不在暂停状态');
  const idx = rec.state.currentStep;
  rec.state.steps[idx].status = 'skipped';
  rec.state.steps[idx].ok = false;
  rec.state.steps[idx].error = '';
  rec.state.steps[idx].finishedAt = Date.now();
  rec.nextIndex = idx + 1;
  rec.state.status = 'running';
  rec.state.pause = null;
  rec.state.pendingStep = null;
  rec.state.updatedAt = Date.now();
  ACTIVE_RUNS.set(rec.state.runId, { cardId: rec.state.cardId, label: rec.state.label, startedAt: rec.state.startedAt, task: true });
  saveTaskState(rec);
  runTaskLoop(rec);
  return rec.state;
}

function cancelTask(rec) {
  if (!rec || ['done', 'error', 'cancelled'].includes(rec.state.status)) return rec ? rec.state : null;
  rec.cancelRequested = true;
  if (rec.abort) { try { rec.abort.abort(); } catch { /* ignore */ } }
  if (rec.currentRunId) {
    const run = RUNNING.get(rec.currentRunId);
    if (run && run.child && run.child.pid) {
      try {
        if (process.platform === 'win32') spawn('taskkill', ['/F', '/T', '/PID', String(run.child.pid)], { windowsHide: true });
        else run.child.kill('SIGKILL');
      } catch { /* ignore */ }
    }
  }
  if (rec.state.status === 'paused') finishTask(rec, 'cancelled');
  return rec.state;
}

function retryTask(rec) {
  if (!rec) throw bad(404, '没有这条任务记录');
  const state = rec.state;
  if (!['error', 'paused'].includes(state.status)) throw bad(409, '只有失败或暂停的任务能重试');
  const steps = Array.isArray(state.steps) ? state.steps : [];
  let idx = steps.findIndex((st) => st && st.status === 'error');
  if (idx < 0 && state.status === 'paused') idx = Number.isInteger(state.currentStep) ? state.currentStep : 0;
  if (idx < 0 || idx >= rec.spec.steps.length) idx = rec.spec.steps.findIndex((st, i) => steps[i] && !['done', 'skipped'].includes(steps[i].status));
  if (idx < 0 || idx >= rec.spec.steps.length) throw bad(409, '没有可重试的步骤');
  for (let i = idx; i < state.steps.length; i++) {
    const prev = state.steps[i] || {};
    state.steps[i] = {
      ...prev,
      status: 'pending', startedAt: null, finishedAt: null, ms: null, exitCode: null, ok: null,
      signal: null, timeout: false, command: '', stdout: '', stderr: '', error: '', data: null, artifacts: [],
    };
    delete rec.stepsCtx[rec.spec.steps[i].id];
  }
  state.artifacts = (state.artifacts || []).filter((a) => !(Number.isInteger(a.stepIndex) && a.stepIndex >= idx));
  state.status = 'running';
  state.error = '';
  state.finishedAt = null;
  state.pause = null;
  state.pendingStep = null;
  state.currentStep = idx;
  state.updatedAt = Date.now();
  rec.nextIndex = idx;
  rec.approved = new Set();
  rec.cancelRequested = false;
  rec.doneResolved = false;
  rec.done = new Promise((resolve) => { rec.doneResolve = resolve; });
  ACTIVE_RUNS.set(state.runId, { cardId: state.cardId, label: state.label, startedAt: state.startedAt, task: true });
  saveTaskState(rec);
  runTaskLoop(rec);
  return state;
}

/* 阶段 3：在暂停点前/任务完成后追加步骤，或从已有动作插一步 */
function insertTaskStep(rec, rawStep) {
  if (!rec) throw bad(404, '没有这条任务记录');
  const state = rec.state;
  if (!['paused', 'done'].includes(state.status)) throw bad(409, '只有暂停或已完成的任务可以在后面接步骤');
  if (!rawStep || typeof rawStep !== 'object' || Array.isArray(rawStep)) throw bad(400, 'step 需要是对象');
  const used = new Set((rec.spec.steps || []).map((s) => s.id));
  let candidate = { ...rawStep };
  if (!candidate.id || used.has(candidate.id)) {
    let n = (rec.spec.steps || []).length + 1;
    while (used.has(`s${n}`)) n++;
    candidate.id = `s${n}`;
  }
  const norm = normalizeTaskSpec({ kind: 'task', steps: [candidate] });
  const step = norm.steps[0];
  let idx;
  if (state.status === 'done') {
    idx = rec.spec.steps.length;
    rec.spec.steps.push(step);
    state.steps.push({
      index: idx, id: step.id, label: taskStepLabel(step, idx), kind: step.kind, manual: step.manual === true,
      status: 'pending', startedAt: null, finishedAt: null, ms: null, exitCode: null, ok: null,
      signal: null, timeout: false, command: '', stdout: '', stderr: '', error: '', data: null, artifacts: [],
    });
    state.finishedAt = null;
    state.error = '';
    state.status = 'paused';
  } else {
    idx = Number.isInteger(state.currentStep) ? state.currentStep : rec.nextIndex;
    if (idx < 0 || idx > rec.spec.steps.length) idx = rec.spec.steps.length;
    rec.spec.steps.splice(idx, 0, step);
    state.steps.splice(idx, 0, {
      index: idx, id: step.id, label: taskStepLabel(step, idx), kind: step.kind, manual: step.manual === true,
      status: 'pending', startedAt: null, finishedAt: null, ms: null, exitCode: null, ok: null,
      signal: null, timeout: false, command: '', stdout: '', stderr: '', error: '', data: null, artifacts: [],
    });
    for (let i = 0; i < state.steps.length; i++) if (state.steps[i]) state.steps[i].index = i;
    for (const a of state.artifacts || []) if (Number.isInteger(a.stepIndex) && a.stepIndex >= idx) a.stepIndex++;
  }
  rec.nextIndex = idx;
  rec.approved = new Set();
  state.currentStep = idx;
  state.pause = { index: idx, stepId: step.id, stepLabel: taskStepLabel(step, idx) };
  state.pendingStep = JSON.parse(JSON.stringify(step));
  state.status = 'paused';
  state.updatedAt = Date.now();
  ACTIVE_RUNS.delete(state.runId);
  saveTaskState(rec);
  return state;
}

function taskReplayPayloadOf(rec, payload) {
  const state = rec ? rec.state : payload && payload.state;
  const spec = rec ? rec.spec : payload && payload.payload && payload.payload.spec;
  if (!state || !spec) return null;
  const p = rec ? null : payload.payload;
  return {
    state,
    spec,
    baseCtx: rec ? rec.baseCtx : (p.baseCtx && typeof p.baseCtx === 'object' ? p.baseCtx : {}),
    baseValues: rec ? rec.baseValues : (p.baseValues && typeof p.baseValues === 'object' ? p.baseValues : {}),
    stepsCtx: rec ? rec.stepsCtx : (p.stepsCtx && typeof p.stepsCtx === 'object' ? p.stepsCtx : {}),
  };
}

function taskHasDanger(spec) {
  return !!spec && (spec.danger === true || (Array.isArray(spec.steps) && spec.steps.some((st) => st && (st.danger === true || st.kind === 'danger'))));
}

async function listTaskRuns(cardId, limit = 50) {
  const map = new Map();
  const add = (state, replayable) => {
    if (!state || !state.runId) return;
    if (cardId && String(state.cardId || '') !== String(cardId)) return;
    map.set(state.runId, {
      runId: state.runId,
      cardId: state.cardId || null,
      label: state.label || '任务',
      status: state.status || '',
      startedAt: state.startedAt || null,
      finishedAt: state.finishedAt || null,
      updatedAt: state.updatedAt || null,
      steps: Array.isArray(state.steps) ? state.steps.length : 0,
      doneSteps: Array.isArray(state.steps) ? state.steps.filter((s) => s && ['done', 'skipped'].includes(s.status)).length : 0,
      artifacts: Array.isArray(state.artifacts) ? state.artifacts.length : 0,
      error: state.error || '',
      replayable: replayable === true,
    });
  };
  for (const rec of TASKS.values()) add(rec.state, true);
  const files = await fsp.readdir(TASKS_DIR).catch(() => []);
  for (const f of files.filter((x) => x.endsWith('.json'))) {
    const id = f.slice(0, -5);
    if (map.has(id)) continue;
    const saved = await readTaskDisk(id);
    if (saved) add(saved.state, !!saved.payload && !!(saved.payload.spec));
  }
  return [...map.values()].sort((a, b) => (b.startedAt || 0) - (a.startedAt || 0)).slice(0, limit);
}

async function readArtifactForSave(body) {
  const art = (body && (body.artifact || body)) || {};
  const src = String(art.path || art.url || art.src || (body && (body.src || body.path)) || '').trim();
  if (!src && art.content !== undefined && art.content !== null) {
    const buf = Buffer.from(typeof art.content === 'string' ? art.content : JSON.stringify(art.content), 'utf8');
    return { buf, mime: art.mime || 'text/plain; charset=utf-8', filename: sanitizeArtifactName(art.name || 'artifact.txt') };
  }
  if (!src) throw bad(400, '缺少产物来源');
  if (/^data:/i.test(src)) {
    const d = decodeDataUrl(src);
    if (!d) throw bad(400, '不支持的 data URL');
    if (d.buf.length > 200 * 1024 * 1024) throw bad(400, '产物过大');
    return { buf: d.buf, mime: d.mime, filename: sanitizeArtifactName(art.name || guessArtifactName('', d.mime)) };
  }
  if (/^https?:\/\//i.test(src)) {
    const u = new URL(src);
    const host = u.hostname.toLowerCase();
    const proxy = (host.endsWith('pximg.net') || host.endsWith('pixiv.net')) ? await detectProxy() : null;
    const r = await fetchRemote(u.toString(), {
      headers: { 'User-Agent': HTTP_UA, ...(host.endsWith('pximg.net') ? { Referer: 'https://www.pixiv.net/' } : {}) },
      timeoutMs: 30000,
      maxBytes: 80 * 1024 * 1024,
      proxy,
    });
    if (r.status < 200 || r.status >= 300) throw bad(502, `下载产物 HTTP ${r.status}`);
    const ct = String(r.headers['content-type'] || '').split(';')[0].trim().toLowerCase() || art.mime || mimeForName(u.pathname) || 'application/octet-stream';
    return { buf: r.body, mime: ct, filename: sanitizeArtifactName(art.name || guessArtifactName(src, ct)) };
  }
  const raw = src.replace(/^file:\/\//i, '');
  const target = path.isAbsolute(raw) ? path.normalize(raw) : path.resolve(ROOT, raw);
  const st = await fsp.stat(target).catch(() => null);
  if (!st || !st.isFile()) throw bad(404, '产物文件不存在');
  if (st.size > 200 * 1024 * 1024) throw bad(400, '产物过大（>200MB）');
  const buf = await fsp.readFile(target);
  const mime = art.mime || mimeForName(target) || 'application/octet-stream';
  return { buf, mime, filename: sanitizeArtifactName(art.name || path.basename(target)) };
}

function uniqueDest(dir, filename) {
  const base = sanitizeArtifactName(filename || 'artifact');
  const ext = path.extname(base);
  const stem = base.slice(0, base.length - ext.length);
  let p = path.join(dir, base);
  let n = 1;
  while (fs.existsSync(p)) p = path.join(dir, `${stem} (${n++})${ext}`);
  return p;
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

/* 状态探针用的短命令执行：不进 RUNNING/历史/日志，超时直接杀 */
function probeArgList(v) {
  if (Array.isArray(v)) return v.map((x) => String(x));
  const s = String(v ?? '').trim();
  if (!s) return [];
  if (s.startsWith('[')) {
    try {
      const arr = JSON.parse(s);
      if (Array.isArray(arr)) return arr.map((x) => String(x));
    } catch { /* 按空格拆 */ }
  }
  return (s.match(/"[^"]*"|'[^']*'|\S+/g) || []).map((x) => x.replace(/^["']|["']$/g, ''));
}

function runProbeCommand(exe, args, opts = {}) {
  const startedAt = Date.now();
  const timeoutMs = Math.max(200, Math.min(Number(opts.timeout || 2000), 15000));
  const cwd = opts.cwd || ROOT;
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(exe, args, { cwd, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (e) {
      return resolve({ code: -1, stdout: '', stderr: String(e.message || e), timedOut: false, ms: 0 });
    }
    let outBuf = Buffer.alloc(0);
    let errBuf = Buffer.alloc(0);
    const take = (buf, d) => (buf.length < 64 * 1024 ? Buffer.concat([buf, d]) : buf);
    child.stdout.on('data', (d) => { outBuf = take(outBuf, d); });
    child.stderr.on('data', (d) => { errBuf = take(errBuf, d); });
    let settled = false;
    let timer = null;
    const finish = (code, timedOut) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve({
        code: code === null || code === undefined ? -1 : code,
        stdout: decodeOutput(outBuf).slice(0, 8000),
        stderr: decodeOutput(errBuf).slice(0, 4000),
        timedOut, ms: Date.now() - startedAt,
      });
    };
    timer = setTimeout(() => {
      try {
        if (process.platform === 'win32') spawn('taskkill', ['/F', '/T', '/PID', String(child.pid)], { windowsHide: true });
        else child.kill('SIGKILL');
      } catch { /* ignore */ }
      finish(-1, true);
    }, timeoutMs);
    child.on('error', (e) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve({ code: -1, stdout: decodeOutput(outBuf).slice(0, 8000), stderr: String(e.message || e), timedOut: false, ms: Date.now() - startedAt });
    });
    child.on('close', (code) => finish(code, false));
  });
}

function psQuote(s) {
  return String(s).replace(/'/g, "''");
}

function runProbePowerShell(script, timeoutMs = 2500) {
  return runProbeCommand('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script], { timeout: timeoutMs });
}

const PROBE_RESULT_CACHE = new Map();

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
    const image = String(spec.image || '').trim();
    const exePath = String(spec.path || '').trim();
    const cmdMatch = String(spec.cmd || '').trim();
    if (exePath || cmdMatch) {
      const conds = [];
      if (image) conds.push(`($_.Name -ieq '${psQuote(image)}')`);
      if (exePath) conds.push(`($_.ExecutablePath -ieq '${psQuote(exePath)}')`);
      if (cmdMatch) conds.push(`($_.CommandLine -ne $null -and $_.CommandLine.IndexOf('${psQuote(cmdMatch)}', [System.StringComparison]::OrdinalIgnoreCase) -ge 0)`);
      const script = `$p = Get-CimInstance Win32_Process | Where-Object { ${conds.join(' -and ')} } | Select-Object -First 1; if ($p) { $p.ProcessId } else { 'NONE' }`;
      const r = await runProbePowerShell(script);
      const pid = Number(String(r.stdout || '').trim().split(/\s+/)[0]);
      const up = Number.isFinite(pid) && pid > 0;
      return { up, value: up ? `运行中 · PID ${pid}` : (r.timedOut ? '探测超时' : '未运行'), pid: up ? pid : null };
    }
    if (!image) return { up: false, value: '未填进程名' };
    const out = await new Promise((resolve) => {
      const p = spawn('tasklist', ['/FI', `IMAGENAME eq ${image}`, '/FO', 'CSV', '/NH'], { windowsHide: true });
      let s = '';
      p.stdout.on('data', (d) => (s += d.toString()));
      p.on('close', () => resolve(s));
      p.on('error', () => resolve(''));
    });
    const row = out.split(/\r?\n/).map((l) => l.match(/^"([^"]+)","(\d+)"/)).find((m) => m && m[1].toLowerCase() === image.toLowerCase());
    const pid = row ? Number(row[2]) : null;
    return { up: Boolean(row), value: row ? `运行中 · PID ${pid}` : '未运行', pid };
  }
  if (kind === 'file') {
    const p = String(spec.path || '').trim();
    if (!p) return { up: false, value: '未填路径' };
    let st = null;
    try { st = fs.statSync(p); } catch { /* 不存在 */ }
    if (!st) return { up: false, value: '不存在' };
    const maxAge = Number(spec.maxAge || 0);
    if (maxAge > 0) {
      const ageSec = Math.max(0, Math.round((Date.now() - st.mtimeMs) / 1000));
      if (ageSec > maxAge) return { up: false, value: `太久没更新 · ${ageSec}秒前`, ageSec, mtime: st.mtimeMs };
      return { up: true, value: `正常 · ${ageSec}秒前更新`, ageSec, mtime: st.mtimeMs };
    }
    return { up: true, value: '存在', mtime: st.mtimeMs };
  }
  if (kind === 'service') {
    const name = String(spec.name || '').trim();
    if (!name) return { up: false, value: '未填服务名' };
    const r = await runProbeCommand('sc.exe', ['query', name], { timeout: 2500 });
    const m = String(r.stdout || '').match(/STATE\s*:\s*(\d+)/i);
    if (!m) return { up: false, value: r.timedOut ? '探测超时' : '未找到服务' };
    const st = Number(m[1]);
    const labels = { 1: '已停止', 2: '启动中', 3: '停止中', 4: '运行中', 5: '继续中', 6: '暂停中', 7: '已暂停' };
    return { up: st === 4, value: labels[st] || `状态 ${st}`, state: st };
  }
  if (kind === 'script') {
    const sk = String(spec.scriptKind || 'ps');
    if (!['ps', 'py', 'exe', 'cmd'].includes(sk)) return { up: false, value: `不认识的脚本类型 ${sk}` };
    const target = String(spec.script || '').trim();
    if (!target) return { up: false, value: '未填脚本' };
    const args = probeArgList(spec.args);
    let runSpec;
    if (sk === 'ps' || sk === 'py') runSpec = { kind: sk, script: target, args };
    else if (sk === 'exe') runSpec = { kind: 'exe', cmd: target, args };
    else runSpec = { kind: 'cmd', line: target };
    let exe; let runArgs; let cwd;
    try { ({ exe, args: runArgs, cwd } = normalizeSpec(runSpec, {})); } catch (e) { return { up: false, value: String(e.message || e) }; }
    const timeout = Math.max(500, Math.min(Number(spec.timeout || 2000), 10000));
    const r = await runProbeCommand(exe, runArgs, { timeout, cwd });
    let matched = true;
    if (spec.expect && String(spec.expect).trim()) {
      const pat = String(spec.expect).trim();
      try { matched = new RegExp(pat, 'i').test(r.stdout || ''); }
      catch { matched = String(r.stdout || '').toLowerCase().includes(pat.toLowerCase()); }
    }
    const up = !r.timedOut && r.code === 0 && matched;
    let value = '正常';
    if (r.timedOut) value = `超时(${timeout}ms)`;
    else if (r.code !== 0) value = `退出码 ${r.code}`;
    else if (!matched) value = '输出不匹配';
    return { up, value, exitCode: r.code, ms: r.ms };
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
      const taskDanger = isTaskSpec(picked.run) && (picked.run.danger === true || (Array.isArray(picked.run.steps) && picked.run.steps.some((st) => st && st.danger === true)));
      if ((picked.run.danger === true || taskDanger) && card.schedule.allowDanger !== true) {
        logLine({ ev: 'schedule-skip', cardId: card.id, reason: 'danger 动作不允许定时' });
        state[card.id] = { ...st, lastAt: now, ok: false, error: 'danger 动作不允许定时' };
        changed = true;
        continue;
      }
      ran += 1;
      const startedAt = Date.now();
      let result;
      if (isTaskSpec(picked.run)) {
        let rec;
        try {
          rec = startTask(picked.run, { cardId: card.id, value: '', text: '' }, { cardId: card.id, label: picked.label, autoManual: true });
        } catch (e) {
          state[card.id] = { ...st, lastAt: now, ok: false, error: String(e.message || e) };
          changed = true;
          continue;
        }
        const doneState = await rec.done;
        const lastStep = (doneState.steps || [])[(doneState.steps || []).length - 1] || {};
        result = {
          ok: doneState.status === 'done',
          exitCode: doneState.status === 'done' ? 0 : (lastStep.exitCode ?? -1),
          ms: (doneState.finishedAt || Date.now()) - doneState.startedAt,
          timeout: !!lastStep.timeout,
          stdout: lastStep.stdout || '',
          stderr: doneState.error || lastStep.stderr || '',
        };
      } else {
        result = await runAction(picked.run, { cardId: card.id, value: '', text: '' }).result;
      }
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
      return sendJson(res, 200, { name: 'fishdeck', version: '2026-12-21e', app: mtime('app.js'), css: mtime('style.css') });
    }

    if (url.pathname === '/api/random-image/pick' && req.method === 'GET') {
      try {
        const provider = url.searchParams.get('provider') || 'pixiv';
        const item = await pickRandomImage(provider);
        const id = `${Date.now().toString(36)}-${++randomImgSeq}`;
        RANDOM_IMG_CACHE.set(id, { ...item, at: Date.now() });
        while (RANDOM_IMG_CACHE.size > 24) RANDOM_IMG_CACHE.delete(RANDOM_IMG_CACHE.keys().next().value);
        return sendJson(res, 200, { ok: true, id, url: `/api/random-image/file/${id}`, filename: item.filename, source: item.source, title: item.title, author: item.author, illustId: item.illustId || null });
      } catch (e) {
        return sendJson(res, e.status || 502, { ok: false, error: String(e.message || e) });
      }
    }

    if (url.pathname.startsWith('/api/random-image/file/') && req.method === 'GET') {
      const id = decodeURIComponent(url.pathname.slice('/api/random-image/file/'.length));
      const item = RANDOM_IMG_CACHE.get(id);
      if (!item) return sendJson(res, 404, { ok: false, error: '随机图片已过期，请刷新' });
      res.writeHead(200, { 'Content-Type': item.mime, 'Content-Length': item.buf.length, 'Cache-Control': 'no-store' });
      return res.end(item.buf);
    }

    if (url.pathname === '/api/weather' && req.method === 'GET') {
      try {
        const data = await fetchWeather(url.searchParams.get('city') || '');
        return sendJson(res, 200, data);
      } catch (e) {
        return sendJson(res, e.status || 502, { ok: false, error: String(e.message || e) });
      }
    }

    if (url.pathname === '/api/save-image' && req.method === 'POST') {
      const raw = await readBody(req, 64 * 1024 * 1024);
      let body;
      try { body = JSON.parse(raw || '{}'); } catch { return sendJson(res, 400, { ok: false, error: '请求体不是 JSON' }); }
      const destRaw = String((body && body.dest) || '').trim();
      if (!destRaw) return sendJson(res, 400, { ok: false, error: '缺少保存路径' });
      const dest = path.isAbsolute(destRaw) ? path.normalize(destRaw) : path.resolve(ROOT, destRaw);
      const item = await readImageForSave(body.src);
      await fsp.mkdir(path.dirname(dest), { recursive: true });
      await fsp.writeFile(dest, item.buf);
      return sendJson(res, 200, { ok: true, path: dest, bytes: item.buf.length, filename: item.filename });
    }

    if (url.pathname === '/api/save-artifact' && req.method === 'POST') {
      const raw = await readBody(req, 64 * 1024 * 1024);
      let body;
      try { body = JSON.parse(raw || '{}'); } catch { return sendJson(res, 400, { ok: false, error: '请求体不是 JSON' }); }
      const item = await readArtifactForSave(body);
      const destRaw = String((body && body.dest) || '').trim();
      const destDirRaw = String((body && body.destDir) || '').trim();
      let dest;
      if (destRaw) {
        dest = path.isAbsolute(destRaw) ? path.normalize(destRaw) : path.resolve(ROOT, destRaw);
      } else if (destDirRaw) {
        const dir = path.isAbsolute(destDirRaw) ? path.normalize(destDirRaw) : path.resolve(ROOT, destDirRaw);
        await fsp.mkdir(dir, { recursive: true });
        const art = (body && (body.artifact || body)) || {};
        dest = uniqueDest(dir, body.name || art.name || item.filename);
      } else {
        return sendJson(res, 400, { ok: false, error: '缺少保存路径' });
      }
      await fsp.mkdir(path.dirname(dest), { recursive: true });
      await fsp.writeFile(dest, item.buf);
      logLine({ ev: 'save-artifact', path: dest, bytes: item.buf.length });
      return sendJson(res, 200, { ok: true, path: dest, bytes: item.buf.length, filename: path.basename(dest) });
    }

    if (url.pathname === '/api/artifact/file' && (req.method === 'GET' || req.method === 'HEAD')) {
      const raw = String(url.searchParams.get('path') || '').trim();
      if (!raw) return sendJson(res, 400, { ok: false, error: '缺少 path' });
      const src = raw.replace(/^file:\/\//i, '');
      const target = path.isAbsolute(src) ? path.normalize(src) : path.resolve(ROOT, src);
      const st = await fsp.stat(target).catch(() => null);
      if (!st || !st.isFile()) return sendJson(res, 404, { ok: false, error: '文件不存在' });
      if (st.size > 200 * 1024 * 1024) return sendJson(res, 400, { ok: false, error: '文件过大（>200MB）' });
      const buf = await fsp.readFile(target);
      const mime = mimeForName(target) || 'application/octet-stream';
      const name = sanitizeArtifactName(path.basename(target));
      res.writeHead(200, { 'Content-Type': mime, 'Content-Length': buf.length, 'Cache-Control': 'no-store', 'Content-Disposition': `inline; filename="${name.replace(/[^\x20-\x7e]/g, '_')}"; filename*=UTF-8''${encodeURIComponent(name)}` });
      return res.end(req.method === 'HEAD' ? undefined : buf);
    }

    if (url.pathname === '/api/artifact/download' && (req.method === 'GET' || req.method === 'HEAD')) {
      const pathRaw = String(url.searchParams.get('path') || '').trim();
      const urlRaw = String(url.searchParams.get('url') || '').trim();
      const item = await readArtifactForSave({ artifact: { path: pathRaw, url: urlRaw, name: url.searchParams.get('name') || '' } });
      const asked = sanitizeArtifactName(url.searchParams.get('name') || item.filename || 'artifact');
      const fallback = asked.replace(/[^\x20-\x7e]/g, '_') || 'artifact';
      res.writeHead(200, {
        'Content-Type': item.mime,
        'Content-Length': item.buf.length,
        'Cache-Control': 'no-store',
        'Content-Disposition': `attachment; filename="${fallback}"; filename*=UTF-8''${encodeURIComponent(asked)}`,
      });
      return res.end(req.method === 'HEAD' ? undefined : item.buf);
    }

    if (url.pathname === '/api/artifact/preview' && req.method === 'GET') {
      const raw = String(url.searchParams.get('path') || '').trim();
      if (!raw) return sendJson(res, 400, { ok: false, error: '缺少 path' });
      const src = raw.replace(/^file:\/\//i, '');
      const target = path.isAbsolute(src) ? path.normalize(src) : path.resolve(ROOT, src);
      const st = await fsp.stat(target).catch(() => null);
      if (!st || !st.isFile()) return sendJson(res, 404, { ok: false, error: '文件不存在' });
      const mime = mimeForName(target) || 'application/octet-stream';
      const ext = path.extname(target).toLowerCase();
      const textual = mime.startsWith('text/') || /json|xml|javascript|x-www-form-urlencoded/i.test(mime) || ['.txt', '.md', '.log', '.csv', '.xml', '.ini', '.yml', '.yaml', '.tsv'].includes(ext);
      if (!textual) {
        return sendJson(res, 200, { ok: true, binary: true, mime, size: st.size, name: path.basename(target), text: '' });
      }
      const max = Math.max(1, Math.min(256 * 1024, Number(url.searchParams.get('max') || 65536)));
      const buf = await fsp.readFile(target);
      const text = decodeOutput(buf.subarray(0, Math.min(buf.length, max * 4))).slice(0, max);
      return sendJson(res, 200, { ok: true, binary: false, mime, size: st.size, name: path.basename(target), text, truncated: buf.length > max * 4 });
    }

    if (url.pathname === '/api/image/download' && req.method === 'GET') {
      const item = await readImageForSave(url.searchParams.get('src') || '');
      const asked = String(url.searchParams.get('name') || item.filename || 'image').replace(/[\\/:*?"<>|\r\n]/g, '_');
      const fallback = asked.replace(/[^\x20-\x7e]/g, '_') || 'image';
      res.writeHead(200, {
        'Content-Type': item.mime,
        'Content-Length': item.buf.length,
        'Cache-Control': 'no-store',
        'Content-Disposition': `attachment; filename="${fallback}"; filename*=UTF-8''${encodeURIComponent(asked)}`,
      });
      return res.end(item.buf);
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

    if (url.pathname === '/api/image' && req.method === 'GET') {
      const raw = String(url.searchParams.get('path') || '').trim().replace(/^"(.*)"$/, '$1').replace(/^'(.*)'$/, '$1');
      if (!raw) return sendJson(res, 400, { ok: false, error: '缺少 path' });
      const target = path.isAbsolute(raw) ? path.normalize(raw) : path.resolve(ROOT, raw);
      const ext = path.extname(target).toLowerCase();
      const type = IMAGE_TYPES[ext];
      if (!type) return sendJson(res, 400, { ok: false, error: `不支持的图片格式：${ext || '(无扩展名)'}` });
      const st = await fsp.stat(target).catch(() => null);
      if (!st || !st.isFile()) return sendJson(res, 404, { ok: false, error: `图片不存在：${target}` });
      const etag = `"${Math.round(st.mtimeMs).toString(16)}-${st.size.toString(16)}"`;
      const lastMod = st.mtime.toUTCString();
      const inm = String(req.headers['if-none-match'] || '');
      const ims = Date.parse(String(req.headers['if-modified-since'] || ''));
      const hit = inm
        ? inm.split(',').map((s) => s.trim()).some((v) => v === etag || v === `W/${etag}` || v === '*')
        : (Number.isFinite(ims) && Math.floor(st.mtimeMs / 1000) <= Math.floor(ims / 1000));
      if (hit) {
        res.writeHead(304, { 'ETag': etag, 'Last-Modified': lastMod, 'Cache-Control': 'private, no-cache' });
        return res.end();
      }
      res.writeHead(200, { 'Content-Type': type, 'Content-Length': st.size, 'ETag': etag, 'Last-Modified': lastMod, 'Cache-Control': 'private, no-cache' });
      return fs.createReadStream(target).pipe(res);
    }

    if (url.pathname === '/api/video' && (req.method === 'GET' || req.method === 'HEAD')) {
      const raw = String(url.searchParams.get('path') || '').trim().replace(/^"(.*)"$/, '$1').replace(/^'(.*)'$/, '$1');
      if (!raw) return sendJson(res, 400, { ok: false, error: '缺少 path' });
      const target = path.isAbsolute(raw) ? path.normalize(raw) : path.resolve(ROOT, raw);
      const ext = path.extname(target).toLowerCase();
      const type = VIDEO_TYPES[ext];
      if (!type) return sendJson(res, 400, { ok: false, error: `不支持的视频格式：${ext || '(无扩展名)'}` });
      const st = await fsp.stat(target).catch(() => null);
      if (!st || !st.isFile()) return sendJson(res, 404, { ok: false, error: `视频不存在：${target}` });
      const total = st.size;
      const baseHeaders = { 'Content-Type': type, 'Accept-Ranges': 'bytes', 'Cache-Control': 'no-store' };
      const range = req.headers.range;
      if (range) {
        const m = /^bytes=(\d*)-(\d*)$/.exec(String(range).trim());
        let start = NaN;
        let end = NaN;
        if (m) {
          if (m[1] === '') {
            const suffix = Number(m[2]);
            if (Number.isFinite(suffix) && suffix > 0) {
              start = Math.max(0, total - suffix);
              end = total - 1;
            }
          } else {
            start = Number(m[1]);
            end = m[2] === '' ? total - 1 : Number(m[2]);
            if (Number.isFinite(end) && end >= total) end = total - 1;
          }
        }
        if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || start >= total || start > end) {
          res.writeHead(416, { ...baseHeaders, 'Content-Range': `bytes */${total}` });
          return res.end();
        }
        res.writeHead(206, { ...baseHeaders, 'Content-Range': `bytes ${start}-${end}/${total}`, 'Content-Length': end - start + 1 });
        if (req.method === 'HEAD') return res.end();
        const stream = fs.createReadStream(target, { start, end });
        stream.on('error', () => { if (!res.headersSent) sendJson(res, 500, { ok: false, error: '读取视频失败' }); else res.destroy(); });
        return stream.pipe(res);
      }
      res.writeHead(200, { ...baseHeaders, 'Content-Length': total });
      if (req.method === 'HEAD') return res.end();
      const stream = fs.createReadStream(target);
      stream.on('error', () => { if (!res.headersSent) sendJson(res, 500, { ok: false, error: '读取视频失败' }); else res.destroy(); });
      return stream.pipe(res);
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
      const obj = JSON.parse(raw);
      if (!obj || typeof obj !== 'object') return sendJson(res, 200, { templates: [], taskTemplates: [] });
      if (!Array.isArray(obj.templates)) obj.templates = [];
      if (!Array.isArray(obj.taskTemplates)) obj.taskTemplates = [];
      return sendJson(res, 200, obj);
    }

    if (url.pathname === '/api/templates' && req.method === 'PUT') {
      const raw = await readBody(req);
      const obj = JSON.parse(raw);
      if (!obj || typeof obj !== 'object' || Array.isArray(obj)) throw new Error('请求体需要是对象');
      if (!Array.isArray(obj.templates)) throw new Error('templates 需要是数组');
      if (obj.taskTemplates !== undefined && !Array.isArray(obj.taskTemplates)) throw new Error('taskTemplates 需要是数组');
      await writeFileAtomic(path.join(DATA_DIR, 'templates.json'), JSON.stringify(obj, null, 2) + '\n');
      return sendJson(res, 200, { ok: true, count: obj.templates.length, taskCount: Array.isArray(obj.taskTemplates) ? obj.taskTemplates.length : 0 });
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

    if (url.pathname === '/api/runs' && req.method === 'GET') {
      const cardId = url.searchParams.get('cardId') || url.searchParams.get('card') || '';
      const n = Math.max(1, Math.min(Number(url.searchParams.get('n') || 50) || 50, 200));
      const items = await listTaskRuns(cardId, n);
      return sendJson(res, 200, { ok: true, cardId: cardId || null, items });
    }

    const exportM = /^\/api\/runs\/([^/]+)\/export$/.exec(url.pathname);
    if (exportM && req.method === 'GET') {
      const id = decodeURIComponent(exportM[1]);
      const rec = TASKS.get(id);
      let p = null;
      if (rec) {
        p = {
          state: rec.state, spec: rec.spec, baseCtx: rec.baseCtx, baseValues: rec.baseValues,
          stepsCtx: rec.stepsCtx, nextIndex: rec.nextIndex, approved: [...rec.approved],
        };
      } else {
        const saved = await readTaskDisk(id);
        if (saved) {
          p = saved.payload ? {
            state: saved.state, spec: saved.payload.spec, baseCtx: saved.payload.baseCtx || {},
            baseValues: saved.payload.baseValues || {}, stepsCtx: saved.payload.stepsCtx || {},
            nextIndex: saved.payload.nextIndex, approved: saved.payload.approved || [],
          } : { state: saved.state };
        } else if (RUN_HISTORY.get(id)) {
          p = { state: RUN_HISTORY.get(id) };
        }
      }
      if (!p) return sendJson(res, 404, { ok: false, error: `没有这条运行记录：${id}` });
      return sendJson(res, 200, {
        kind: 'fishdeck-task-export', version: p.spec ? 2 : 1, exportedAt: Date.now(), runId: id, ...p,
      });
    }

    if (url.pathname.startsWith('/api/runs/') && req.method === 'GET') {
      const id = decodeURIComponent(url.pathname.slice('/api/runs/'.length));
      if (id.includes('/')) return sendJson(res, 404, { ok: false, error: `没有这条运行记录：${id}` });
      const task = TASKS.get(id);
      if (task) return sendJson(res, 200, { ok: true, ...task.state });
      const loaded = await loadTaskFromDisk(id);
      if (loaded) return sendJson(res, 200, { ok: true, ...loaded.state });
      const hit = RUN_HISTORY.get(id);
      if (!hit) {
        const alive = RUNNING.has(id);
        return sendJson(res, alive ? 200 : 404, alive ? { ok: true, runId: id, status: 'running' } : { ok: false, error: `没有这条运行记录：${id}` });
      }
      return sendJson(res, 200, { ok: true, ...hit });
    }

    const replayM = /^\/api\/runs\/([^/]+)\/replay$/.exec(url.pathname);
    if (replayM && req.method === 'POST') {
      const id = decodeURIComponent(replayM[1]);
      const raw = await readBody(req);
      let body = {};
      try { body = raw ? JSON.parse(raw) : {}; } catch { return sendJson(res, 400, { ok: false, error: '请求体不是 JSON' }); }
      let rec = TASKS.get(id);
      let payload = null;
      if (!rec) {
        const saved = await readTaskDisk(id);
        if (saved) {
          payload = saved;
          rec = saved.rec || null;
        }
      }
      const p = taskReplayPayloadOf(rec, payload);
      if (!p) return sendJson(res, 409, { ok: false, error: '这条记录旧版本没有任务定义，无法回放' });
      if (taskHasDanger(p.spec) && body.confirm !== true) {
        return sendJson(res, 409, { ok: false, error: '这个任务标了 danger，需要带 "confirm": true 才会回放' });
      }
      let newRec;
      try {
        const baseCtx = { ...p.baseCtx, ...p.baseValues };
        delete baseCtx.steps;
        baseCtx.cardId = p.state.cardId || baseCtx.cardId || '';
        if (baseCtx.value === undefined) baseCtx.value = p.baseValues.value ?? '';
        if (baseCtx.text === undefined) baseCtx.text = p.baseValues.text ?? '';
        newRec = startTask(p.spec, baseCtx, {
          cardId: p.state.cardId || '',
          label: `${p.state.label || '任务'} · 回放`,
          values: { ...p.baseValues },
          widgetIndex: p.state.widgetIndex,
          specPath: p.state.specPath || '',
        });
      } catch (e) {
        return sendJson(res, 400, { ok: false, error: String(e.message || e) });
      }
      logLine({ ev: 'task-replay', runId: newRec.runId, from: id, cardId: newRec.state.cardId, label: newRec.state.label });
      return sendJson(res, 200, { ok: true, task: true, runId: newRec.runId, from: id, state: newRec.state });
    }

    const addStepM = /^\/api\/runs\/([^/]+)\/steps$/.exec(url.pathname);
    if (addStepM && req.method === 'POST') {
      const id = decodeURIComponent(addStepM[1]);
      const raw = await readBody(req);
      let body = {};
      try { body = raw ? JSON.parse(raw) : {}; } catch { return sendJson(res, 400, { ok: false, error: '请求体不是 JSON' }); }
      let rec = TASKS.get(id);
      if (!rec) {
        const loaded = await loadTaskFromDisk(id, { reactivate: true });
        rec = loaded && loaded.rec;
        if (!rec) return sendJson(res, loaded && loaded.state ? 409 : 404, { ok: false, error: loaded && loaded.state ? '这条任务记录来自旧版本，无法加步骤' : `没有这条任务记录：${id}` });
      }
      try {
        const state = insertTaskStep(rec, body.step);
        logLine({ ev: 'task-add-step', runId: id, stepId: state.pendingStep && state.pendingStep.id, status: state.status });
        return sendJson(res, 200, { ok: true, runId: id, state });
      } catch (e) {
        return sendJson(res, e.status || 400, { ok: false, error: String(e.message || e) });
      }
    }

    if (url.pathname.startsWith('/api/runs/') && req.method === 'POST') {
      const m = /^\/api\/runs\/([^/]+)\/(continue|skip|cancel|retry)$/.exec(url.pathname);
      if (!m) return sendJson(res, 404, { ok: false, error: '没有这个任务操作' });
      const id = decodeURIComponent(m[1]);
      const action = m[2];
      let rec = TASKS.get(id);
      if (!rec) {
        const loaded = await loadTaskFromDisk(id, { reactivate: true });
        rec = loaded && loaded.rec;
        if (!rec) {
          const msg = loaded && loaded.state ? '这条任务记录来自旧版本，缺少任务定义，无法恢复' : `没有这条任务记录：${id}`;
          return sendJson(res, loaded && loaded.state ? 409 : 404, { ok: false, error: msg });
        }
      }
      let body = {};
      if (action === 'continue' || action === 'retry') {
        const raw = await readBody(req);
        try { body = raw ? JSON.parse(raw) : {}; } catch { return sendJson(res, 400, { ok: false, error: '请求体不是 JSON' }); }
      }
      try {
        if (action === 'continue') {
          if (body.values && typeof body.values === 'object') {
            Object.assign(rec.baseValues, body.values);
            Object.assign(rec.baseCtx, body.values);
          }
          resumeTask(rec, body.stepOverride);
        } else if (action === 'skip') {
          skipTask(rec);
        } else if (action === 'retry') {
          retryTask(rec);
        } else {
          cancelTask(rec);
        }
        logLine({ ev: `task-${action}`, runId: id, status: rec.state.status });
        return sendJson(res, 200, { ok: true, runId: id, state: rec.state });
      } catch (e) {
        return sendJson(res, e.status || 500, { ok: false, error: String(e.message || e) });
      }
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
      const taskDanger = isTaskSpec(spec) && (spec.danger === true || (Array.isArray(spec.steps) && spec.steps.some((st) => st && st.danger === true)));
      const needsConfirm = spec.danger === true || taskDanger;
      if (needsConfirm && body.confirm !== true) {
        logLine({ ev: 'run-need-confirm', cardId: body.cardId, label: body.label, command: preview });
        return sendJson(res, 409, { ok: false, error: '这个动作标了 danger，需要带 "confirm": true 才会执行', command: preview });
      }
      if (isTaskSpec(spec)) {
        let rec;
        try {
          rec = startTask(spec, ctx, {
            cardId: body.cardId || '',
            label: (picked && picked.label) || body.label || '',
            values: body.values || {},
            widgetIndex: body.widgetIndex,
            specPath: body.specPath || '',
          });
        } catch (e) {
          return sendJson(res, 400, { ok: false, error: String(e.message || e) });
        }
        logLine({ ev: 'run-task-start', runId: rec.runId, cardId: body.cardId, label: rec.state.label, steps: rec.spec.steps.length });
        return sendJson(res, 200, { ok: true, task: true, runId: rec.runId, state: rec.state });
      }
      const started = runAction(spec, ctx);
      ACTIVE_RUNS.set(started.runId, { cardId: body.cardId || '', label: (picked && picked.label) || body.label || '', startedAt: Date.now() });
      started.result.finally(() => ACTIVE_RUNS.delete(started.runId));
      const timeoutMs = Number(spec?.timeout || 180_000) + 5000;
      const r = await Promise.race([
        started.result,
        new Promise((resolve) => setTimeout(() => resolve({ ok: false, exitCode: -2, stdout: '', stderr: '等待超时（动作仍在后台跑）', ms: timeoutMs, timeout: true }), timeoutMs)),
      ]);
      try {
        const parsed = parseStepResultOutput(r, ROOT);
        if (parsed.artifacts && parsed.artifacts.length) r.artifacts = parsed.artifacts;
      } catch { /* 产物解析失败不影响动作结果 */ }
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
        if (!ports.length) throw bad(400, 'ports 里没有有效端口（例：?kind=port&ports=7788,3000）');
        const results = {};
        await Promise.all(ports.map(async (p) => {
          const t0 = Date.now();
          const one = await probe({ kind: 'port', port: p });
          results[p] = { ...one, ms: Date.now() - t0 };
        }));
        return sendJson(res, 200, { kind: 'port', results, at: Date.now() });
      }
      const cacheKey = url.searchParams.toString();
      const cached = PROBE_RESULT_CACHE.get(cacheKey);
      if (cached && Date.now() - cached.at < 1500) return sendJson(res, 200, cached.data);
      const spec = { kind };
      if (kind === 'port') spec.port = Number(url.searchParams.get('port'));
      if (kind === 'http') spec.url = url.searchParams.get('url');
      if (kind === 'proc') {
        spec.image = url.searchParams.get('image') || '';
        spec.path = url.searchParams.get('path') || '';
        spec.cmd = url.searchParams.get('cmd') || '';
      }
      if (kind === 'file') {
        spec.path = url.searchParams.get('path') || '';
        spec.maxAge = Number(url.searchParams.get('maxAge') || 0);
      }
      if (kind === 'service') spec.name = url.searchParams.get('name') || '';
      if (kind === 'script') {
        spec.scriptKind = url.searchParams.get('scriptKind') || 'ps';
        spec.script = url.searchParams.get('script') || '';
        spec.args = url.searchParams.get('args') || '';
        spec.timeout = Number(url.searchParams.get('timeout') || 2000);
        spec.expect = url.searchParams.get('expect') || '';
      }
      const r = await probe(spec);
      const data = { ...r, at: Date.now() };
      if (PROBE_RESULT_CACHE.size > 300) PROBE_RESULT_CACHE.clear();
      PROBE_RESULT_CACHE.set(cacheKey, { at: Date.now(), data });
      return sendJson(res, 200, data);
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
      const files = (await fsp.readdir(LOG_DIR).catch(() => [])).filter((f) => /^\d{4}-\d{2}-\d{2}\.log$/.test(f)).sort();
      const parsed = [];
      for (const f of files.slice(-2)) {
        const txt = await fsp.readFile(path.join(LOG_DIR, f), 'utf8').catch(() => '');
        for (const l of txt.split('\n')) {
          if (!l.trim()) continue;
          try {
            const o = JSON.parse(l);
            if (o && typeof o === 'object') parsed.push(o);
          } catch { /* 跳过旧格式或坏行 */ }
        }
      }
      return sendJson(res, 200, { lines: parsed.slice(-n) });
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
