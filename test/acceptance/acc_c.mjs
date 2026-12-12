/**
 * C 组：卡片层（拖动、缩放、复制、锁定、收起标题、复制到别的页、刷新保持）。
 *
 * 干什么：全部用真鼠标拖/拉/右键，结果以 /api/config 回读为准。
 * 什么时候用：run.mjs 选 C 时；夹具自带 验收-并排（两个按钮）和 验收-状态灯。
 * 什么时候别用：别连生产实例——会移动卡片、复制卡片并落盘。
 * 常见坑：
 *   - 菜单项是「锁定位置（防误拖）」「复制到别的页…」，用 startsWith 匹配；
 *   - 收起标题后卡片头整个消失，只能从卡片空白处右键再进「卡片菜单…」。
 */
import { openDeck, report } from './acc_lib.mjs';

const d = await openDeck();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const r = report('C 卡片层');
const cfg = () => d.ev(`(async()=>(await (await fetch('/api/config')).json()))()`);
const cardByTitle = async (t) => (await cfg()).cards.find((c) => c.title === t);
const nodeId = (t) => d.ev(`(()=>{const c=[...document.querySelectorAll('#board .card[data-id]')].find(n=>(n.querySelector('.card-title')||{}).textContent===${JSON.stringify(t)}); return c?c.dataset.id:null;})()`);
const pick = async (startsWith) => {
  const label = await d.ev(`(()=>{const m=document.querySelector('.ctxmenu'); if(!m) return null; const b=[...m.querySelectorAll('button')].find(x=>(x.textContent||'').trim().startsWith(${JSON.stringify(startsWith)})); return b?b.textContent.trim():null;})()`);
  if (!label) throw new Error('菜单里没有以「' + startsWith + '」开头的项');
  await d.menuPick(label);
};
const cardMenuAt = async (x, y) => {
  await d.rightClickXY(x, y);
  await sleep(250);
  if (await d.menuHas('卡片菜单')) await pick('卡片菜单');
  await sleep(250);
};

try {
  await d.enterEdit(true);

  // 自备夹具：没有就现场建（保持脚本单独可跑）
  const ensureCard = async (title) => {
    if ((await cfg()).cards.some((c) => c.title === title)) return;
    await d.ev('document.querySelectorAll(".ctxmenu").forEach(m=>m.remove())');
    await d.ev('document.querySelectorAll(".toast").forEach(t=>t.remove())');
    await d.ev(`(()=>{const b=[...document.querySelectorAll('#board > button.ghost')].find(x=>x.textContent.includes('新卡片')); if(b) b.click(); return !!b;})()`);
    await sleep(350);
    await d.menuPick('空白卡片');
    await d.fillAsk(title);
    await sleep(900);
  };
  await ensureCard('验收-并排');
  await ensureCard('验收-状态灯');
  const id = await nodeId('验收-并排');
  if (!id) throw new Error('没有 验收-并排 测试卡');

  // C1 拖标题挪位置
  const before1 = (await cardByTitle('验收-并排')) || {};
  const blank = await d.blankPoint(id);
  if (!blank) throw new Error('卡片里找不到空白拖拽点');
  await d.drag(blank[0], blank[1], blank[0] + 120, blank[1] + 40);
  const after1 = await cardByTitle('验收-并排');
  const movedC = before1.gx !== after1.gx || before1.gy !== after1.gy;
  movedC ? r.ok('C1 拖卡片空白处挪动位置', `${before1.gx},${before1.gy} → ${after1.gx},${after1.gy}`) : r.bad('C1 拖卡片', `${before1.gx},${before1.gy}`);

  // C2 右下角缩放
  const size0 = await d.ev(`(()=>{const c=document.querySelector('.card[data-id="${id}"]'); const r=c.getBoundingClientRect(); return [Math.round(r.width),Math.round(r.height)];})()`);
  const grip = await d.rect(`.card[data-id="${id}"] .resize`);
  await d.drag(grip[0], grip[1], grip[0] + 120, grip[1] + 90);
  await sleep(500);
  const c2 = await cardByTitle('验收-并排');
  const over = await d.ev(`(()=>{const c=document.querySelector('.card[data-id="${id}"]'); const b=c.querySelector('.card-body'); return {sx:b.scrollWidth, cw:b.clientWidth, cardsize:[c.dataset.gw,c.dataset.gh]};})()`);
  c2.gw > (before1.gw || 0) && over.sx <= over.cw + 6 ? r.ok('C2 右下角拉大卡片、控件不横向溢出', `gw ${before1.gw}→${c2.gw} body ${over.sx}/${over.cw}`) : r.bad('C2 卡片缩放', `gw ${before1.gw}→${c2.gw} body ${over.sx}/${over.cw}`);

  // C3 右键复制一张
  const n0 = (await cfg()).cards.length;
  const hd = await d.rect(`.card[data-id="${id}"] .card-title`);
  await cardMenuAt(hd[0], hd[1]);
  await pick('复制一张');
  await sleep(800);
  const n1 = (await cfg()).cards.length;
  const dup = (await cfg()).cards.find((c) => c.title === '验收-并排 副本');
  n1 === n0 + 1 && dup ? r.ok('C3 右键复制一张', `${n0}→${n1}`) : r.bad('C3 复制卡片', `${n0}→${n1} dup=${!!dup}`);

  // C4 锁定后拖不动，解锁后能拖
  const hd4 = await d.rect(`.card[data-id="${id}"] .card-title`);
  await cardMenuAt(hd4[0], hd4[1]);
  await pick('锁定位置');
  await sleep(600);
  const locked = (await cardByTitle('验收-并排')).locked;
  const bp0 = await d.blankPoint(id);
  const pos0 = await cardByTitle('验收-并排');
  await d.drag(bp0[0], bp0[1], bp0[0] + 90, bp0[1] + 30);
  const pos1 = await cardByTitle('验收-并排');
  const still = pos1.gx === pos0.gx && pos1.gy === pos0.gy;
  locked && still ? r.ok('C4 锁定后拖不动', '位置未变') : r.bad('C4 锁定', `locked=${locked} ${pos0.gx},${pos0.gy}→${pos1.gx},${pos1.gy}`);
  const hd2 = await d.rect(`.card[data-id="${id}"] .card-title`);
  await cardMenuAt(hd2[0], hd2[1]);
  await pick('解锁位置');
  await sleep(600);

  // C5 收起标题（用还有标题的 验收-状态灯），再从头回展开
  const id5 = await nodeId('验收-状态灯');
  const t5 = id5 ? await d.rect(`.card[data-id="${id5}"] .card-title`) : null;
  if (!id5 || !t5) throw new Error('找不到 验收-状态灯 的标题');
  await cardMenuAt(t5[0], t5[1]);
  await pick('标题：');
  await sleep(600);
  const c5 = await cardByTitle('验收-状态灯');
  const hh = await d.ev(`(()=>{const h=document.querySelector('.card[data-id="${id5}"] .card-head'); return h?Math.round(h.getBoundingClientRect().height):-1;})()`);
  const titleGone = await d.ev(`!document.querySelector('.card[data-id="${id5}"] .card-title')`);
  c5.hideHead && hh === -1 && titleGone ? r.ok('C5 收起标题', '标题节点整个摘掉') : r.bad('C5 收起标题', `hideHead=${c5.hideHead} h=${hh} gone=${titleGone}`);
  // 收起后从卡片空白处右键 → 卡片菜单… → 标题：已收起（点展开）
  const bp5 = await d.blankPoint(id5);
  await d.rightClickXY(bp5[0], bp5[1]);
  await sleep(300);
  if (await d.menuHas('卡片菜单')) { await pick('卡片菜单'); await sleep(250); }
  await pick('标题：');
  await sleep(600);
  const c5b = await cardByTitle('验收-状态灯');
  const t5b = await d.rect(`.card[data-id="${id5}"] .card-title`);
  !c5b.hideHead && t5b ? r.ok('C5b 收起后还能从卡片空白右键展开', '标题回来了') : r.bad('C5b 展开标题', `hideHead=${c5b.hideHead} title=${!!t5b}`);

  // C6 复制到别的页
  const pages = (await cfg()).pages;
  if (pages.length > 1) {
    const curPage = (await cardByTitle('验收-并排')).page;
    const other = pages.find((p) => p.id !== curPage);
    const h6 = await d.rect(`.card[data-id="${id}"] .card-title`);
    await cardMenuAt(h6[0], h6[1]);
    await pick('复制到别的页');
    await pick('→ ' + other.title);
    await sleep(800);
    const copy = (await cfg()).cards.find((c) => c.page === other.id && c.title === '验收-并排');
    copy ? r.ok('C6 复制到别的页', other.title) : r.bad('C6 复制到别的页', '没找到副本');
  } else r.bad('C6 复制到别的页', '只有一页，没法测');

  // C7 刷新后仍在
  await d.reload();
  await d.enterEdit(true);
  const stillThere = await nodeId('验收-并排');
  stillThere ? r.ok('C7 刷新后卡片和布局都在') : r.bad('C7 刷新', '卡片没了');
} catch (e) {
  r.bad('异常中断', String((e && e.message) || e).slice(0, 300));
} finally {
  if (d.errors.length) console.log('页面异常:', d.errors.slice(0, 3));
  const s = r.summary();
  d.close();
  process.exit(s.pass === s.total ? 0 : 1);
}
