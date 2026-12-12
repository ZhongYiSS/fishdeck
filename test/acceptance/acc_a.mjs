/**
 * A 组：建卡（编辑模式、新建菜单、模板、快捷方式、命令行、右键、重复 id、取消）。
 *
 * 干什么：用真鼠标走一遍「＋ 新卡片」的每种入口，最后以 /api/config 回读为准。
 * 什么时候用：run.mjs 选 A 时；需要 .tmp 隔离实例已起好。
 * 什么时候别用：别连生产实例跑——本组会真的往当前配置里加卡。
 * 常见坑：
 *   - 快捷方式目标用 ACC_TARGET（run.mjs 在 .tmp 里造的目录），别写死生产路径；
 *   - 标题必须唯一，夹具里只留「验收-底卡」，本组新建的卡都带「验收-」前缀。
 */
import fs from 'node:fs';
import path from 'node:path';
import { openDeck, report } from './acc_lib.mjs';

const r = report('A 建卡');
const d = await openDeck();
const page = await d.ev(`(async()=>{const c=await (await fetch('/api/config')).json(); return c.pages[0].id;})()`);
const count = async () => (await d.cardsOf(page)).length;
const ACC_TARGET = process.env.ACC_TARGET || path.join(process.cwd(), 'test', 'acceptance', '.tmp', 'targets', '验收-快捷方式目标');
fs.mkdirSync(ACC_TARGET, { recursive: true });
const targetTitle = path.basename(ACC_TARGET);

try {
  // A1 编辑模式开关 + 新卡片按钮
  await d.enterEdit(false);
  const addBtnHidden = await d.ev('!(document.querySelector("#board > button.ghost") && document.querySelector("#board > button.ghost").textContent.includes("新卡片"))');
  await d.enterEdit(true);
  const addBtnShown = await d.ev('!![...document.querySelectorAll("#board > button.ghost")].find(b=>b.textContent.includes("新卡片"))');
  addBtnShown && addBtnHidden ? r.ok('A1 编辑模式才出现「＋ 新卡片」') : r.bad('A1 编辑模式才出现「＋ 新卡片」', `隐藏=${addBtnHidden} 显示=${addBtnShown}`);

  // A2 菜单项齐全
  await d.clickText('＋ 新卡片');
  const labels = ['快捷方式卡', '命令行卡', '脚本文件卡', '空白卡片', '空白卡（自己加控件）', '状态灯卡', '端口一览卡', '开关卡', '单取值卡', '表单卡', '日志卡'];
  const missing = [];
  for (const L of labels) if (!(await d.menuHas(L))) missing.push(L);
  missing.length === 0 ? r.ok('A2 「＋ 新卡片」菜单 11 项齐全') : r.bad('A2 菜单缺项', missing.join('、'));

  // A3 空白卡
  const n0 = await count();
  await d.menuPick('空白卡片');
  await d.fillAsk('验收-空白');
  await d.waitFor(`document.querySelectorAll('#board .card[data-id]').length >= ${n0 + 1}`, 5000);
  const c1 = (await d.cardsOf(page)).find((c) => c.title === '验收-空白');
  c1 && Array.isArray(c1.widgets) && c1.widgets.length === 0 ? r.ok('A3 空白卡建好且落盘', `id=${c1.id}`) : r.bad('A3 空白卡', JSON.stringify(c1 || null));

  // A4 状态灯卡
  await d.clickText('＋ 新卡片');
  await d.menuPick('状态灯卡');
  await d.fillAsk('验收-状态灯');
  await d.waitFor(`!!document.querySelector('#board .card[data-id]')`, 4000);
  const c2 = (await d.cardsOf(page)).find((c) => c.title === '验收-状态灯');
  const w2 = c2 && c2.widgets && c2.widgets[0];
  w2 && w2.type === 'status' && Number(w2.probe && w2.probe.port) === 8080 ? r.ok('A4 状态灯卡带默认端口 8080') : r.bad('A4 状态灯卡', JSON.stringify(w2 || null));

  // A5 端口一览卡
  await d.clickText('＋ 新卡片');
  await d.menuPick('端口一览卡');
  await d.fillAsk('验收-端口一览');
  await d.waitFor(`!!document.querySelector('#board .card[data-id]')`, 4000);
  const c3 = (await d.cardsOf(page)).find((c) => c.title === '验收-端口一览');
  const w3 = c3 && c3.widgets && c3.widgets[0];
  w3 && w3.type === 'ports' && Array.isArray(w3.ports) && w3.ports.length ? r.ok('A5 端口一览卡') : r.bad('A5 端口一览卡', JSON.stringify(w3 || null));

  // A6 开关卡（两个控件）
  await d.clickText('＋ 新卡片');
  await d.menuPick('开关卡');
  await d.fillAsk('验收-开关');
  await d.waitFor(`!!document.querySelector('#board .card[data-id]')`, 4000);
  const c4 = (await d.cardsOf(page)).find((c) => c.title === '验收-开关');
  const types4 = (c4 && c4.widgets || []).map((w) => w.type).join(',');
  types4 === 'status,toggle' ? r.ok('A6 开关卡=状态灯+开关') : r.bad('A6 开关卡', types4 || '空');

  // A7 快捷方式卡（表单：目标 + 合并/分开）
  const before7 = await count();
  await d.clickText('＋ 新卡片');
  await d.menuPick('快捷方式卡');
  await d.fillFields([ACC_TARGET]);
  await d.waitFor(`document.querySelectorAll('#board .card[data-id]').length >= ${before7 + 1}`, 5000);
  const c5 = (await d.cardsOf(page)).find((c) => c.title === targetTitle);
  const w5 = c5 && c5.widgets && c5.widgets[0];
  w5 && w5.run && w5.run.kind === 'open' && String(w5.run.target).includes(targetTitle) ? r.ok('A7 快捷方式卡只填地址', String(w5.run.target)) : r.bad('A7 快捷方式卡', JSON.stringify(c5 || null));

  // A7b 不存在的路径被拦下
  const before7b = await count();
  await d.clickText('＋ 新卡片');
  await d.menuPick('快捷方式卡');
  const missingTarget = path.join(path.dirname(ACC_TARGET), '不存在XYZ', 'nope.exe');
  await d.fillFields([missingTarget]);
  await new Promise((s) => setTimeout(s, 1200));
  const after7b = await count();
  before7b === after7b ? r.ok('A7b 路径不存在被拦下，不建卡') : r.bad('A7b 路径不存在拦截', `${before7b}→${after7b}`);

  // A8 命令行卡（名字 + 命令）
  await d.clickText('＋ 新卡片');
  await d.menuPick('命令行卡');
  await d.fillFields(['验收-命令行', 'echo hi']);
  await d.waitFor(`!!document.querySelector('#board .card[data-id]')`, 4000);
  const c6 = (await d.cardsOf(page)).find((c) => c.title === '验收-命令行');
  const run6 = c6 && c6.widgets && c6.widgets[0] && c6.widgets[0].run;
  run6 && run6.kind === 'cmd' && run6.line === 'echo hi' ? r.ok('A8 命令行卡', run6.line) : r.bad('A8 命令行卡', JSON.stringify(c6 || null));

  // A9 空白处右键菜单
  await d.rightClickXY(700, 820);
  const hasAdd = await d.menuHas('添加卡片');
  await d.ev('document.querySelector(".ctxmenu")?.remove()');
  hasAdd ? r.ok('A9 空白处右键有「添加卡片…」') : r.bad('A9 空白右键');

  // A10 卡片空白处右键＝加控件菜单；存模板走标题右键 →「卡片菜单…」
  const blankNode = await d.ev(`(()=>{const c=[...document.querySelectorAll('#board .card[data-id]')].find(n=>(n.querySelector('.card-head')||{}).textContent?.includes('验收-空白')); return c?c.dataset.id:null;})()`);
  if (blankNode) {
    const br = await d.rect(`.card[data-id="${blankNode}"] .card-body`);
    await d.rightClickXY(br[0], br[1] + Math.round(br[3] / 3));
    const addWidget = await d.menuHas('加控件');
    await d.ev('document.querySelector(".ctxmenu")?.remove()');
    addWidget ? r.ok('A10 卡片空白处右键＝加控件菜单') : r.bad('A10 空白处右键', '没有「加控件」');
    const hd = await d.rect(`.card[data-id="${blankNode}"] .card-head`);
    await d.rightClickXY(hd[0], hd[1]);
    await d.menuPick('卡片菜单');
    await new Promise((s) => setTimeout(s, 400));
    const hasTpl = await d.menuHas('存成模板');
    if (hasTpl) {
      await d.menuPick('存成模板');
      await d.fillAsk('验收模板A');
      await new Promise((s) => setTimeout(s, 900));
      const tpl = await d.ev('(async()=>{const r=await fetch("/api/templates"); return await r.json();})()');
      const found = (tpl.templates || []).some((t) => t.name === '验收模板A');
      await d.clickText('＋ 新卡片');
      const inMenu = await d.menuHas('模板：验收模板A');
      await d.ev('document.querySelector(".ctxmenu")?.remove()');
      found && inMenu ? r.ok('A10 存成模板并出现在新建菜单') : r.bad('A10 模板', `存=${found} 菜单=${inMenu}`);
    } else r.bad('A10 卡片菜单里没有「存成模板」');
    // A10b 标题右键 → 「卡片菜单…」也能进卡片菜单
    const hd2 = await d.rect(`.card[data-id="${blankNode}"] .card-head`);
    await d.ev('document.querySelector(".ctxmenu")?.remove()');
    await d.rightClickXY(hd2[0], hd2[1]);
    const hasMore = await d.menuHas('卡片菜单');
    if (hasMore) { await d.menuPick('卡片菜单'); await new Promise((s) => setTimeout(s, 400)); }
    const hasEdit = await d.menuHas('编辑（可视化）');
    await d.ev('document.querySelector(".ctxmenu")?.remove()');
    hasMore && hasEdit ? r.ok('A10b 标题右键可进卡片菜单') : r.bad('A10b 标题右键进卡片菜单', `更多=${hasMore} 编辑=${hasEdit}`);
  } else r.bad('A10 找不到验收-空白卡');

  // A11 重复 id 拦截
  const full = await d.cfg();
  const dup = JSON.parse(JSON.stringify(full));
  dup.cards.push(JSON.parse(JSON.stringify(dup.cards[0])));
  const res = await d.ev(`(async()=>{const r=await fetch('/api/config',{method:'PUT',headers:{'content-type':'application/json'},body:JSON.stringify(${JSON.stringify(dup)})}); return {s:r.status,b:await r.json()};})()`);
  res.s === 400 && String(res.b.error || '').includes('重复') ? r.ok('A11 重复 id 被服务端拦下', res.b.error) : r.bad('A11 重复 id', `status=${res.s} ${JSON.stringify(res.b).slice(0, 120)}`);

  // A12 新卡不重叠
  const cards = await d.cardsOf(page);
  let overlap = null;
  for (let i = 0; i < cards.length && !overlap; i++) for (let j = i + 1; j < cards.length; j++) {
    const a = cards[i], b = cards[j];
    if (![a.gx, a.gy, a.gw, a.gh, b.gx, b.gy, b.gw, b.gh].every(Number.isInteger)) continue;
    if (!(a.gx + a.gw <= b.gx || b.gx + b.gw <= a.gx || a.gy + a.gh <= b.gy || b.gy + b.gh <= a.gy)) { overlap = `${a.title}×${b.title}`; break; }
  }
  overlap ? r.bad('A12 新卡重叠', overlap) : r.ok('A12 全部卡片无重叠', `${cards.length} 张`);

  // A13 取消不建卡
  const n1 = await count();
  await d.clickText('＋ 新卡片');
  await d.menuPick('空白卡片');
  await d.waitFor('!!document.querySelector(".askwrap .askinput")', 3000);
  await d.clickText('取消', '.askwrap');
  await new Promise((s) => setTimeout(s, 600));
  const n2 = await count();
  n1 === n2 ? r.ok('A13 取消命名不建卡') : r.bad('A13 取消命名', `${n1}→${n2}`);
} catch (e) {
  r.bad('异常中断', String(e && e.message || e).slice(0, 300));
} finally {
  if (d.errors.length) console.log('页面异常:', d.errors.slice(0, 3));
  const s = r.summary();
  d.close();
  process.exit(s.pass === s.total ? 0 : 1);
}
