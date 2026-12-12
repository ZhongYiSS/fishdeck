/**
 * Z 组：自适应缩放（视口变化 → body zoom、格子不塌、拖拽坐标仍准、菜单不出屏）。
 *
 * 干什么：用 CDP Emulation 改视口，断言 1440×900 设计稿在 1280/1920/1024/960 下的缩放规则，
 *         并在缩放后真拖一次标题、真右键一次菜单，验证坐标换算没坏。
 * 什么时候用：run.mjs 选 Z 时；夹具带 fx-title 卡。
 * 什么时候别用：别拿它连生产——本组会 PUT 一次 fx-title 的位置（随后还原）。
 * 常见坑：
 *   - 期望值来自 app.js 的 applyUiZoom：zoom = round(min(w/1440,h/900), 0.7..1.2)；
 *   - 960 宽会进 zoom-floor（min-width 1392），板子横向滚动是设计行为，不是溢出 bug；
 *   - CDP 鼠标坐标是视口像素，拖一格要乘 UI_ZOOM。
 */
import { openDeck, report } from './acc_lib.mjs';

const d = await openDeck();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const r = report('Z 缩放');
const setViewport = async (w, h) => {
  await d.send('Emulation.setDeviceMetricsOverride', { width: w, height: h, deviceScaleFactor: 1, mobile: false });
  await sleep(500);
  await d.waitFor(`innerWidth===${w} && innerHeight===${h}`, 4000);
  await sleep(250);
};
const zoomNow = () => d.ev(`parseFloat(document.body.style.zoom||'1')`);
const floorOn = () => d.ev(`document.body.classList.contains('zoom-floor')`);
const expectZoom = async (w, h, want, floor) => {
  await setViewport(w, h);
  const z = await zoomNow();
  const f = await floorOn();
  Math.abs(z - want) < 0.006 && f === floor
    ? r.ok(`Z ${w}×${h} 缩放 ${want}${floor ? ' + zoom-floor' : ''}`, `zoom=${z} floor=${f}`)
    : r.bad(`Z ${w}×${h} 缩放`, `zoom=${z} 期望=${want} floor=${f} 期望=${floor}`);
};

try {
  await d.enterEdit(true);
  await d.ev(`(()=>{const b=document.querySelector('#tabs button[data-id="main"]'); if(b) b.click(); return true;})()`);
  await sleep(300);

  await expectZoom(1440, 900, 1, false);
  await expectZoom(1280, 720, 0.8, false);
  await expectZoom(1920, 1080, 1.2, false);
  await expectZoom(1024, 700, 0.71, false);
  await expectZoom(960, 800, 0.7, true);

  // Z6 floor 下：板子保 1392px、整页横向可滚（不是把格子压成一条）
  const floorGeo = await d.ev(`(()=>{const b=document.querySelector('#board'); const cs=getComputedStyle(b); const r=b.getBoundingClientRect(); const de=document.documentElement; return {minW:cs.minWidth, offsetW:b.offsetWidth, boardW:Math.round(r.width), boardRight:Math.round(r.right), docSW:de.scrollWidth, iw:innerWidth, zoom:document.body.style.zoom};})()`);
  const hscroll = floorGeo.docSW > floorGeo.iw || floorGeo.boardRight > floorGeo.iw;
  floorGeo.minW === '1392px' && floorGeo.offsetW >= 1392 && hscroll ? r.ok('Z6 960 宽进 zoom-floor：板子保 1392px、横向滚动', floorGeo) : r.bad('Z6 zoom-floor', floorGeo);

  // Z7 floor 下格子仍有 ~54px（1392 减板内边距后 20 等分），不塌成一条
  const cell = await d.ev(`(()=>{const b=document.querySelector('#board'); const cols=getComputedStyle(b).gridTemplateColumns.split(' ').filter(Boolean).map(parseFloat); return {n:cols.length, first:cols[0]};})()`);
  cell.n === 20 && cell.first >= 52 ? r.ok('Z7 zoom-floor 下仍是 20 列、格子 ≥52px', `${cell.n} 列 × ${cell.first.toFixed(1)}px`) : r.bad('Z7 格子尺寸', cell);

  // Z8 1024 宽下，标题拖一格 → gx +1（验证坐标除过 UI_ZOOM）
  await setViewport(1024, 700);
  const cfg = await d.cfg();
  const t = cfg.cards.find((c) => c.id === 'fx-title');
  const m = JSON.parse(JSON.stringify(cfg));
  m.cards.find((c) => c.id === 'fx-title').gx = 2;
  m.cards.find((c) => c.id === 'fx-title').gy = 1;
  await d.ev(`(async()=>{const res=await fetch('/api/config',{method:'PUT',headers:{'content-type':'application/json'},body:${JSON.stringify(JSON.stringify(m))}}); return res.status;})()`);
  await d.reload();
  await d.ev(`(()=>{const b=document.querySelector('#tabs button[data-id="main"]'); if(b) b.click(); return true;})()`);
  await sleep(400);
  const z8 = await zoomNow();
  const geo = await d.ev(`(()=>{const b=document.querySelector('#board'); const gap=parseFloat(getComputedStyle(b).columnGap||'6'); const cs=getComputedStyle(b).gridTemplateColumns.split(' ').filter(Boolean).map(parseFloat); return {cell:cs[0], gap};})()`);
  const tr = await d.rect('.card[data-id="fx-title"] .card-title');
  const gx0 = (await d.cfg()).cards.find((c) => c.id === 'fx-title').gx;
  if (!tr) throw new Error('找不到 fx-title 的标题');
  const step = Math.round((geo.cell + geo.gap) * z8);
  await d.drag(tr[0], tr[1], tr[0] + step, tr[1]);
  const gx1 = (await d.cfg()).cards.find((c) => c.id === 'fx-title').gx;
  gx1 === gx0 + 1 ? r.ok('Z8 1024 宽拖标题一格正好 gx+1', `${gx0}→${gx1}，一格 ${step}px`) : r.bad('Z8 拖拽换算', `gx ${gx0}→${gx1}，cell=${geo.cell} gap=${geo.gap} zoom=${z8} step=${step}`);
  // 还原位置
  const back = JSON.parse(JSON.stringify(await d.cfg()));
  back.cards.find((c) => c.id === 'fx-title').gx = t.gx;
  back.cards.find((c) => c.id === 'fx-title').gy = t.gy;
  await d.ev(`(async()=>{const res=await fetch('/api/config',{method:'PUT',headers:{'content-type':'application/json'},body:${JSON.stringify(JSON.stringify(back))}}); return res.status;})()`);

  // Z9 960 宽右键菜单不出屏
  await setViewport(960, 800);
  const bp = await d.blankPoint('fx-title');
  if (!bp) throw new Error('找不到卡片空白点');
  await d.rightClickXY(bp[0], bp[1]);
  await sleep(300);
  const menu = await d.ev(`(()=>{const m=document.querySelector('.ctxmenu'); if(!m) return null; const r=m.getBoundingClientRect(); return {l:Math.round(r.left),t:Math.round(r.top),r:Math.round(r.right),b:Math.round(r.bottom),iw:innerWidth,ih:innerHeight};})()`);
  menu && menu.l >= -1 && menu.t >= -1 && menu.r <= menu.iw + 1 && menu.b <= menu.ih + 1
    ? r.ok('Z9 960 宽右键菜单夹在视口内', `${menu.l},${menu.t} → ${menu.r},${menu.b} / ${menu.iw}×${menu.ih}`)
    : r.bad('Z9 菜单出屏', menu);
  await d.ev(`document.querySelectorAll('.ctxmenu').forEach(m=>m.remove()); true`);

  // Z10 回 1440 恢复 1.0
  await setViewport(1440, 900);
  const z10 = await zoomNow();
  z10 === 1 ? r.ok('Z10 视口回 1440×900 缩放恢复 1.0', z10) : r.bad('Z10 恢复', z10);
} catch (e) {
  r.bad('异常中断', String((e && e.message) || e).slice(0, 300));
} finally {
  if (d.errors.length) console.log('页面异常:', d.errors.slice(0, 3));
  const s = r.summary();
  d.close();
  process.exit(s.pass === s.total ? 0 : 1);
}
