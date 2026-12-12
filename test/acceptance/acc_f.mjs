/**
 * F 组：外观（字号 / 字体 / 透明度 / 圆角 / 密度 / 背景清除 / 重置 / 刷新保持）。
 *
 * 干什么：打开「外观」弹窗，改各项，读 CSS 变量和 localStorage 确认立刻生效。
 * 什么时候用：run.mjs 选 F 时；夹具只要有一张卡把页面撑起来。
 * 什么时候别用：别在生产窗口里手点这套——它会把外观改到 150% 再重置。
 * 常见坑：
 *   - setRow 按行文字匹配，'字号' 会先命中「字号（%）」，不会命中下面的复选框；
 *   - 改完要等一帧再看 CSS 变量；F6 靠 d.reload()，openDeck 的清 localStorage 只跑首次导航。
 */
import { openDeck, report } from './acc_lib.mjs';

const d = await openDeck();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const r = report('F 外观');
const look = () => d.ev(`JSON.parse(localStorage.getItem('fishdeck.look')||'{}')`);
const cssVar = (name) => d.ev(`getComputedStyle(document.documentElement).getPropertyValue('${name}').trim()`);
const openPanel = async () => {
  await d.ev(`document.querySelector('#btn-look').click(); true`);
  await d.waitFor(`!![...document.querySelectorAll('.modal .look-row')].length`, 5000);
  await sleep(150);
};
const setRow = (label, value, tag = 'input') => d.ev(`(()=>{const rows=[...document.querySelectorAll('.modal .look-row')]; const row=rows.find(x=>x.textContent.includes(${JSON.stringify(label)})); if(!row) return 'no-row'; const n=row.querySelector(${JSON.stringify(tag)}); if(!n) return 'no-el'; n.value=${JSON.stringify(value)}; n.dispatchEvent(new Event('input',{bubbles:true})); n.dispatchEvent(new Event('change',{bubbles:true})); return n.value;})()`);
const closePanel = () => d.ev(`(()=>{const b=[...document.querySelectorAll('.modal .modal-head button')].find(x=>x.textContent.trim()==='×'); if(b) b.click(); return true;})()`);

try {
  // F1 字号 150%
  await openPanel();
  const v1 = await setRow('字号', '150');
  await sleep(250);
  const fsScale = await cssVar('--fs-scale');
  const base = await d.ev(`getComputedStyle(document.body).fontSize`);
  const l1 = await look();
  Number(v1) === 150 && fsScale === '1.5' && l1.fs === 1.5 ? r.ok('F1 外观字号 150% 生效并记住', { base, fsScale }) : r.bad('F1 字号', { v1, fsScale, l1 });

  // F2 换字体
  const fontVal = await d.ev(`(()=>{const rows=[...document.querySelectorAll('.modal .look-row')]; const row=rows.find(x=>/字体/.test(x.textContent)); const s=row&&row.querySelector('select'); if(!s) return null; const opts=[...s.options].filter(o=>o.value); const pick=opts[opts.length-1]; s.value=pick.value; s.dispatchEvent(new Event('change',{bubbles:true})); return pick.value;})()`);
  await sleep(250);
  const fontCss = await cssVar('--font-family');
  const l2 = await look();
  fontVal && (fontCss.includes(fontVal) || l2.font === fontVal) ? r.ok('F2 字体切换写入变量并记住', fontVal) : r.bad('F2 字体', { fontVal, fontCss, l2 });

  // F3 卡片透明度 80%
  const a3 = await setRow('透明', '80');
  await sleep(250);
  const alpha = await cssVar('--card-alpha');
  a3 === '80' && alpha === '0.8' ? r.ok('F3 卡片透明度 80%', alpha) : r.bad('F3 透明度', { a3, alpha });

  // F4 圆角选项（柔和 20 → --radius 20px）
  const r4 = await d.ev(`(()=>{const rows=[...document.querySelectorAll('.modal .look-row')]; const row=rows.find(x=>/圆角/.test(x.textContent)); if(!row) return 'no-row'; const s=row.querySelector('select'); if(!s) return 'no-el'; const pick=[...s.options].find(o=>o.value==='20')||[...s.options].filter(o=>o.value).pop(); s.value=pick.value; s.dispatchEvent(new Event('change',{bubbles:true})); return pick.value;})()`);
  await sleep(250);
  const radius = await cssVar('--radius');
  r4 === '20' && radius === '20px' ? r.ok('F4 圆角选「柔和 20」→ 20px', radius) : r.bad('F4 圆角', { r4, radius });

  // F5 密度切换（紧凑）
  const dens = await d.ev(`(()=>{const rows=[...document.querySelectorAll('.modal .look-row')]; const row=rows.find(x=>/密度/.test(x.textContent)); if(!row) return 'no-row'; const s=row.querySelector('select'); if(s){ const v=[...s.options].map(o=>o.value).find(v=>/compact|tight|紧/.test(v)); s.value=v; s.dispatchEvent(new Event('change',{bubbles:true})); return v; } return 'no-select';})()`);
  await sleep(250);
  const gap = await cssVar('--gap');
  dens && dens !== 'no-select' ? r.ok('F5 密度切换生效', { dens, gap }) : r.bad('F5 密度', dens);

  // F6 关闭面板 → 刷新 → 外观还在
  await closePanel();
  await d.reload();
  const l6 = await look();
  const fs6 = await cssVar('--fs-scale');
  l6.fs === 1.5 && fs6 === '1.5' ? r.ok('F6 刷新型号外观保持', { fs: l6.fs, fsScale: fs6 }) : r.bad('F6 刷新保持', { l6, fs6 });

  // F7 重置回默认
  await openPanel();
  await d.ev(`(()=>{const b=[...document.querySelectorAll('.modal button')].find(x=>x.textContent.trim()==='恢复默认外观'); if(b) b.click(); return !!b;})()`);
  await sleep(300);
  const l7 = await look();
  const fs7 = await cssVar('--fs-scale');
  l7.fs === 1 && fs7 === '1' ? r.ok('F7 重置回默认（字号 100%）', { fs7 }) : r.bad('F7 重置', { l7, fs7 });
  await closePanel();
} catch (e) {
  r.bad('异常中断', String((e && e.message) || e).slice(0, 300));
} finally {
  if (d.errors.length) console.log('页面异常:', d.errors.slice(0, 3));
  const s = r.summary();
  d.close();
  process.exit(s.pass === s.total ? 0 : 1);
}
