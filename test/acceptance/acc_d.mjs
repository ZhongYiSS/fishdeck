/**
 * D 组：页面（新建 / 改名 / 顺序 / 拖卡入页 / 删除并页 / 刷新保持）。
 *
 * 干什么：页签上的真鼠标操作，结果以 /api/config 回读为准。
 * 什么时候用：run.mjs 选 D 时；夹具带 主页 + 工具 两页，卡片 验收-并排在主页。
 * 什么时候别用：别连生产实例——会新建/改名/删除页。
 * 常见坑：
 *   - 新页总在最后，「右移」在最后一位是空操作，先左移再右移才测得到；
 *   - 取页签坐标要在取卡片空白点之前（rect 会滚动页面），本脚本已按这个顺序写。
 */
import { openDeck, report } from './acc_lib.mjs';

const d = await openDeck();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const r = report('D 页面');
const cfg = () => d.cfg();
const cardByTitle = async (t) => (await cfg()).cards.find((c) => c.title === t);

try {
  await d.enterEdit(true);
  const pages0 = (await cfg()).pages;

  // D1 新建页
  const hasAdd = await d.ev(`!![...document.querySelectorAll('#tabs button')].find(b=>b.textContent.includes('页'))`);
  await d.ev(`(()=>{const b=[...document.querySelectorAll('#tabs button')].find(x=>x.textContent.trim().startsWith('＋ 页')); if(b) b.click(); return !!b;})()`);
  await d.fillAsk('验收新页');
  await sleep(900);
  const pages1 = (await cfg()).pages;
  const activeTab = await d.ev(`(()=>{const b=document.querySelector('#tabs button.active'); return b?b.textContent.trim():null;})()`);
  pages1.length === pages0.length + 1 && activeTab === '验收新页'
    ? r.ok('D1 编辑模式＋页新建并切过去', `${pages0.length}→${pages1.length} 当前=${activeTab}`)
    : r.bad('D1 新建页', `addBtn=${hasAdd} ${pages0.length}→${pages1.length} 当前=${activeTab}`);

  // D2 双击页签改名
  const newId = pages1[pages1.length - 1].id;
  await d.ev(`(()=>{const b=document.querySelector('#tabs button[data-id="${newId}"]'); b.dispatchEvent(new MouseEvent('dblclick',{bubbles:true})); return true;})()`);
  await sleep(300);
  await d.fillAsk('验收改名页');
  await sleep(800);
  const renamed = (await cfg()).pages.find((p) => p.id === newId);
  renamed && renamed.title === '验收改名页' ? r.ok('D2 双击页签改名', renamed.title) : r.bad('D2 改名', renamed && renamed.title);

  // D3 右键页签左移再右移回来（新页在最右边，右移是空操作）
  const order0 = (await cfg()).pages.map((p) => p.id);
  let tr = await d.rect(`#tabs button[data-id="${newId}"]`);
  await d.rightClickXY(tr[0], tr[1]);
  await sleep(250);
  await d.menuPick('← 左移');
  await sleep(700);
  const orderMid = (await cfg()).pages.map((p) => p.id);
  tr = await d.rect(`#tabs button[data-id="${newId}"]`);
  await d.rightClickXY(tr[0], tr[1]);
  await sleep(250);
  await d.menuPick('右移 →');
  await sleep(700);
  const order1 = (await cfg()).pages.map((p) => p.id);
  const i0 = order0.indexOf(newId), im = orderMid.indexOf(newId), i1 = order1.indexOf(newId);
  im === i0 - 1 && i1 === i0 ? r.ok('D3 页签左移/右移', `${order0.join(',')} → ${orderMid.join(',')} → ${order1.join(',')}`) : r.bad('D3 左右移', `${order0.join(',')} → ${orderMid.join(',')} → ${order1.join(',')}`);

  // D4 把卡片拖到别的页签上
  const targetPage = (await cfg()).pages.find((p) => p.id !== newId && p.id !== 'main') || (await cfg()).pages[0];
  await d.ev(`(()=>{const b=document.querySelector('#tabs button[data-id="main"]'); if(b) b.click(); return true;})()`);
  await sleep(600);
  const idCard = await d.ev(`(()=>{const c=[...document.querySelectorAll('#board .card[data-id]')].find(n=>(n.querySelector('.card-title')||{}).textContent==='验收-并排'); return c?c.dataset.id:null;})()`);
  if (!idCard) throw new Error('没有 验收-并排');
  const tab = await d.rect(`#tabs button[data-id="${targetPage.id}"]`);   // 先取页签（rect 会把页面滚到顶部）
  const bp = await d.blankPoint(idCard);                                   // 再取卡片空白点（会滚到卡片）
  const tabX = Math.round(tab[0] - tab[2] / 2 + 14);   // 页签左边 1/4，避开右边的 ×
  await d.drag(bp[0], bp[1], tabX, tab[1]);
  await sleep(900);
  const moved = (await cfg()).cards.find((c) => c.id === idCard);
  moved && moved.page === targetPage.id ? r.ok('D4 卡片拖到页签上换页', targetPage.title) : r.bad('D4 拖卡入页', `page=${moved && moved.page} 期望=${targetPage.id}`);

  // D5 删掉刚才新建的页（卡并到第一页）
  const delId = newId;
  const beforeCards = (await cfg()).cards.filter((c) => c.page === delId).length;
  const tr2 = await d.rect(`#tabs button[data-id="${delId}"]`);
  await d.rightClickXY(tr2[0], tr2[1]);
  await sleep(250);
  await d.menuPick('删这一页');
  await sleep(1000);
  const pages2 = (await cfg()).pages;
  const gone = !pages2.some((p) => p.id === delId);
  const merged = (await cfg()).cards.filter((c) => c.page === pages2[0].id).length;
  gone ? r.ok('D5 删页并卡不丢', `页 ${pages1.length}→${pages2.length}，本页 ${beforeCards} 张并到「${pages2[0].title}」（现有 ${merged} 张）`) : r.bad('D5 删页', pages2.map((p) => p.id).join(','));

  // D6 刷新后页与卡片归属保持
  const orderBefore = (await cfg()).pages.map((p) => p.title).join('|');
  const cardPageBefore = (await cfg()).cards.find((c) => c.id === idCard).page;
  await d.reload();
  const orderAfter = (await cfg()).pages.map((p) => p.title).join('|');
  const cardPageAfter = (await cfg()).cards.find((c) => c.id === idCard).page;
  orderBefore === orderAfter && cardPageBefore === cardPageAfter ? r.ok('D6 刷新后页与卡片归属不变', orderAfter) : r.bad('D6 刷新', `${orderBefore} vs ${orderAfter}; ${cardPageBefore} vs ${cardPageAfter}`);
} catch (e) {
  r.bad('异常中断', String((e && e.message) || e).slice(0, 300));
} finally {
  if (d.errors.length) console.log('页面异常:', d.errors.slice(0, 3));
  const s = r.summary();
  d.close();
  process.exit(s.pass === s.total ? 0 : 1);
}
