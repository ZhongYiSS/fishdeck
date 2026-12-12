/**
 * B 组：卡内编辑（控件、大小、位置、标题、锁定、字号、取消）。
 *
 * 干什么：真鼠标打开可视化编辑器，加 10 种控件、上移/复制/删除，再测拖控件、
 *         拉四角、改标题宽度、锁定、字号、半宽并排。
 * 什么时候用：run.mjs 选 B 时；夹具里已有 验收-空白 / 状态灯 / 开关 / 标题。
 * 什么时候别用：别连生产实例跑——会改卡片布局并落盘。
 * 常见坑：
 *   - 状态灯端口用环境变量 DECK_PORT，不能写 7788（生产实例可能在跑，会假绿）；
 *   - 编辑器里的「＋ 加控件」用的是 WIDGET_LABELS（按钮组/表单/分节标题），
 *     和卡片空白右键的 addWidgetMenu（多字段表单/分隔标题）不是同一套文案；
 *   - 控件定位用 .subitem[data-wi]，别按 class 猜顺序。
 */
import { openDeck, report } from './acc_lib.mjs';

const r = report('B 卡内编辑');
const d = await openDeck();
const sleep = (ms) => new Promise((s) => setTimeout(s, ms));
const PORT = Number(process.env.DECK_PORT || 7810);
await d.waitFor('!!document.querySelector("#tabs button")', 5000);
const page = await d.ev('(()=>{const b=document.querySelector("#tabs button.active")||document.querySelector("#tabs button"); return b?b.dataset.id:null;})()');
const cardByTitle = async (t) => (await d.cfg()).cards.find((c) => c.title === t);
const nodeId = async (t) => d.ev(`(()=>{const c=[...document.querySelectorAll('#board .card[data-id]')].find(n=>(n.querySelector('.card-head')||{}).textContent?.includes(${JSON.stringify(t)})); return c?c.dataset.id:null;})()`);
const openEditor = async (title) => {
  const id = await nodeId(title); if (!id) throw new Error('没找到卡 ' + title);
  const hd = await d.rect(`.card[data-id="${id}"] .card-head`);
  await d.rightClickXY(hd[0], hd[1]);
  await d.menuPick('卡片菜单');
  await sleep(350);
  await d.menuPick('编辑（可视化）');
  await d.waitFor('!!document.querySelector(".modal .card-editor")', 4000);
  return id;
};
const clickInEditor = async (text) => {
  const r = await d.ev(`(()=>{const m=[...document.querySelectorAll('.modal')].find(x=>x.querySelector('.card-editor')); if(!m) return null; const b=[...m.querySelectorAll('button')].find(x=>(x.textContent||'').trim().includes(${JSON.stringify(text)})); if(!b) return null; b.scrollIntoView({block:'center',behavior:'instant'}); const q=b.getBoundingClientRect(); return [Math.round(q.left+q.width/2), Math.round(q.top+q.height/2)];})()`);
  if (!r) throw new Error('编辑器里没有按钮 ' + text);
  await sleep(80);
  await d.clickXY(r[0], r[1]);
};
const saveEditor = async () => { await clickInEditor('保存'); await sleep(900); };
const cancelEditor = async () => { await clickInEditor('取消'); await sleep(700); };

try {
  await d.enterEdit(true);
  await d.gotoPage(page);
  const clearToasts = () => d.ev('document.querySelectorAll(".toast").forEach(t=>t.remove())');
  const ensureNoModal = async () => { if (await d.ev('!![...document.querySelectorAll(".modal")].find(m=>m.querySelector(".card-editor"))')) await cancelEditor(); };
  const openAddMenu = async () => {
    await d.ev('document.querySelectorAll(".ctxmenu").forEach(m=>m.remove())');
    await clearToasts();
    await d.ev(`(()=>{const b=[...document.querySelectorAll('#board > button.ghost')].find(x=>x.textContent.includes('新卡片')); if(!b) return false; b.click(); return true;})()`);
    await sleep(350);
  };
  const ensureCard = async (title, menuLabel) => {
    if (await cardByTitle(title)) return;
    await openAddMenu();
    await d.menuPick(menuLabel);
    await d.fillAsk(title);
    await sleep(900);
  };
  await ensureCard('验收-空白', '空白卡片');
  await ensureCard('验收-状态灯', '状态灯卡');
  await ensureCard('验收-开关', '开关卡');

  // B1 编辑器结构
  const idEdit = await openEditor('验收-空白');
  const rows = await d.ev('[...document.querySelectorAll(".card-editor .wrow .label")].map(n=>n.textContent)');
  const lines0 = await d.ev('document.querySelectorAll(".card-editor .wline").length');
  ['标题', '说明', '页面', '字号（px）'].every((t) => rows.includes(t)) && lines0 === 0 ? r.ok('B1 可视化编辑器四行 + 控件列表') : r.bad('B1 编辑器结构', JSON.stringify(rows));

  // B2 加 10 种控件 → 保存 → 落盘类型齐全
  const labels = ['状态灯', '开关', '按钮', '单选', '滑杆', '表单', '输入框', '脚本快捷方式', '日志', '分节标题'];
  for (const L of labels) { await clickInEditor('＋ 加控件'); await d.menuPick(L); await sleep(120); }
  const lines1 = await d.ev('document.querySelectorAll(".card-editor .wline").length');
  // 列表内：上移/复制/删除
  await d.clickText('↑', '.card-editor .wline:nth-child(2)');
  const firstType = await d.ev('document.querySelector(".card-editor .wline .wtype").textContent');
  await d.clickText('⧉', '.card-editor .wline:nth-child(1)');
  await d.clickText('✕', '.card-editor .wline:nth-child(1)');
  const lines2 = await d.ev('document.querySelectorAll(".card-editor .wline").length');
  await saveEditor();
  const cEdit = await cardByTitle('验收-空白');
  const types = (cEdit.widgets || []).map((w) => w.type);
  const want = ['toggle', 'status', 'button', 'radio', 'slider', 'form', 'text', 'shortcuts', 'log', 'divider'];
  JSON.stringify(types) === JSON.stringify(want) ? r.ok('B2 加 10 种控件 + 上移/复制/删除 全落盘', `${lines1}→${lines2} 行，types=${types.join(',')}`) : r.bad('B2 控件增删改', `types=${types.join(',')} want=${want.join(',')}`);

  // B3 取消不掉盘（先加一个控件再点取消）
  const idEdit2 = await openEditor('验收-空白');
  await clickInEditor('＋ 加控件');
  await d.menuPick('按钮');
  const beforeCancel = (await cardByTitle('验收-空白')).widgets.length;
  await cancelEditor();
  await sleep(600);
  const afterCancel = (await d.ev('(async()=>(await (await fetch("/api/config")).json()).cards.find(c=>c.title==="验收-空白").widgets.length)()'));
  beforeCancel === afterCancel ? r.ok('B3 取消编辑不落盘', `${beforeCancel} 个`) : r.bad('B3 取消编辑仍在内存里', `内存 ${beforeCancel} → 磁盘 ${afterCancel}`);

  // B4 状态灯改端口 → 亮绿（编辑器 → ✎ 改控件 → 端口 → 保存）
  const ids = await nodeId('验收-状态灯');
  await openEditor('验收-状态灯');
  await d.clickText('✎', '.card-editor .wline:nth-child(1)');
  await d.waitFor('!document.querySelector("#form-modal").classList.contains("hidden")', 5000);
  const setPort = await d.ev(`(()=>{const f=document.querySelector('#form-body'); const ins=[...f.querySelectorAll('input[type=number],input')]; const hit=ins.find(n=>{const t=(n.closest('label')||n.parentElement).textContent||''; return /端口/.test(t);}); if(!hit) return 'no-port-input:'+ins.length; hit.value='${PORT}'; hit.dispatchEvent(new Event('input',{bubbles:true})); return hit.value;})()`);
  await d.ev(`(()=>{const b=document.querySelector('#form-save'); if(b) b.click(); return !!b;})()`);
  await sleep(400);
  await saveEditor();
  const dotUp = await d.waitFor(`(()=>{const c=document.querySelector('.card[data-id="${ids}"]'); const dot=c&&c.querySelector('.dot'); return !!(dot&&dot.classList.contains('up'));})()`, 12000);
  dotUp ? r.ok(`B4 状态灯改端口 ${PORT} 后亮绿`, 'dot up') : r.bad('B4 状态灯', 'dot down ' + setPort);

  // B5 卡片空白处右键＝加控件菜单（真加一个）
  const idSw = await nodeId('验收-开关');
  const before5 = (await cardByTitle('验收-开关')).widgets.length;
  const bodyR = await d.rect(`.card[data-id="${idSw}"] .card-body`);
  await d.rightClickXY(bodyR[0], bodyR[1] + Math.round(bodyR[3] / 3));
  await d.menuPick('按钮');
  await sleep(700);
  const after5 = (await cardByTitle('验收-开关')).widgets.length;
  after5 === before5 + 1 ? r.ok('B5 卡片空白右键加控件直接落盘') : r.bad('B5 空白右键加控件', `${before5}→${after5}`);

  // B6 控件四角改大小
  const id6 = await nodeId('验收-开关');
  await ensureNoModal();
  const cardW0 = await d.ev(`(()=>{const c=document.querySelector('.card[data-id="${id6}"]'); return [Math.round(c.getBoundingClientRect().width), Math.round(c.getBoundingClientRect().height)];})()`);
  const rect0 = await d.ev(`(()=>{const c=document.querySelector('.card[data-id="${id6}"]'); const w=c.querySelectorAll('.subitem')[1]; const r=w.getBoundingClientRect(); return [Math.round(r.width),Math.round(r.height)];})()`);
  const grip = await d.rect(`.card[data-id="${id6}"] .subitem[data-wi="1"] .subresize.br`);
  const dbg = await d.ev(`(()=>{const e=document.elementFromPoint(${grip[0]},${grip[1]}); return [document.body.className, e?e.className:null];})()`);
  await d.drag(grip[0], grip[1], grip[0] + 40, grip[1] + 30);
  await sleep(400);
  const rect1 = await d.ev(`(()=>{const c=document.querySelector('.card[data-id="${id6}"]'); const w=c.querySelector('.subitem[data-wi="1"]'); const r=w.getBoundingClientRect(); return [Math.round(r.width),Math.round(r.height)];})()`);
  const cardW1 = await d.ev(`(()=>{const c=document.querySelector('.card[data-id="${id6}"]'); return [Math.round(c.getBoundingClientRect().width), Math.round(c.getBoundingClientRect().height)];})()`);
  rect1[0] > rect0[0] && rect1[1] > rect0[1] && cardW0[0] === cardW1[0] ? r.ok('B6 控件右下角拉伸（卡片本身不变）', `${rect0.join('×')} → ${rect1.join('×')}`) : r.bad('B6 拉伸', `${rect0.join('×')} → ${rect1.join('×')} 卡 ${cardW0.join('×')}→${cardW1.join('×')} grip=${JSON.stringify(grip)} dbg=${JSON.stringify(dbg)}`);

  // B7 拖动控件换行
  const id7 = await nodeId('验收-开关');
  await ensureNoModal();
  const w7 = await d.rect(`.card[data-id="${id7}"] .subitem[data-wi="1"]`);
  const geo7 = async () => d.ev(`(async()=>{const c=(await (await fetch('/api/config')).json()).cards.find(x=>x.title==='验收-开关'); const w=c.widgets[1]; return [w.gx,w.gy,w.gw,w.gh];})()`);
  const gy0 = await geo7();
  const p7x = w7[0] - Math.round(w7[2] / 2) + 6, p7y = w7[1] - Math.round(w7[3] / 2) + 4;
  await d.drag(p7x, p7y, p7x, p7y + 40);
  await sleep(400);
  const gy1 = await geo7();
  gy1[1] !== gy0[1] ? r.ok('B7 拖动控件换行', `${gy0} → ${gy1}`) : r.bad('B7 拖动控件', `${gy0} → ${gy1}`);

  // B12 12 宽的控件往右拖：自动收窄、不越界
  const id12 = await nodeId('验收-状态灯');
  await ensureNoModal();
  const w12 = await d.rect(`.card[data-id="${id12}"] .subitem[data-wi="0"]`);
  const g12 = async () => d.ev(`(async()=>{const c=(await (await fetch('/api/config')).json()).cards.find(x=>x.id==='${id12}'); const w=c.widgets[0]; return [w.gx,w.gy,w.gw,w.gh];})()`);
  const before12 = await g12();
  if (!w12) { r.bad('B12 12宽控件右移', '控件没找到'); }
  else {
    await d.drag(w12[0] + 8, w12[1] + 4, w12[0] + 8 + 90, w12[1] + 4 + 22);
    await sleep(500);
    const after12 = await g12();
    const over = await d.ev(`(()=>{const c=document.querySelector('.card[data-id="${id12}"]'); const body=c.querySelector('.card-body'); const w=c.querySelector('.subitem[data-wi="0"]'); const br=body.getBoundingClientRect(); const wr=w.getBoundingClientRect(); return Math.round(wr.right - br.right);})()`);
    (after12[0] > before12[0] && after12[2] <= 12 - after12[0] && over <= 2)
      ? r.ok('B12 12宽控件右移自动收窄、不越界', `${before12} → ${after12} 右沿差 ${over}px`)
      : r.bad('B12 12宽控件右移', `${before12} → ${after12} 右沿差 ${over}px`);
  }

  // B8 标题横拉改宽
  const idT = await nodeId('验收-标题');
  if (!idT) {
    await openAddMenu(); await d.menuPick('空白卡片'); await d.fillAsk('验收-标题'); await sleep(900);
  }
  const idTitle = await nodeId('验收-标题');
  const headRect = await d.ev(`(()=>{const h=document.querySelector('.card[data-id="${idTitle}"] .card-head'); return Math.round(h.getBoundingClientRect().width);})()`);
  const g8 = await d.rect(`.card[data-id="${idTitle}"] .card-head .subresize.br`);
  if (!g8) { r.bad('B8 标题横拉', '标题手柄没找到'); }
  else { await d.drag(g8[0], g8[1], g8[0] + 100, g8[1]); }
  const headRect2 = await d.ev(`(()=>{const h=document.querySelector('.card[data-id="${idTitle}"] .card-head'); return Math.round(h.getBoundingClientRect().width);})()`);
  const tl = await d.ev(`(async()=>{const c=(await (await fetch('/api/config')).json()).cards.find(x=>x.id==='${idTitle}'); return JSON.stringify({freeW:c.titleFreeW,tl:c.titleLayout}).slice(0,80);})()`);
  headRect2 > headRect + 20 ? r.ok('B8 标题四角横拉变宽', `${headRect}→${headRect2}px`) : r.bad('B8 标题横拉', `${headRect}→${headRect2} ${tl}`);

  // B9 锁定后拖不动
  const hd9 = await d.rect(`.card[data-id="${idTitle}"] .card-head`);
  await d.rightClickXY(hd9[0], hd9[1]);
  await d.menuPick('卡片菜单'); await sleep(300);
  const lockLabel = (await d.menuHas('锁定位置')) ? '锁定位置' : '解锁位置';
  await d.menuPick(lockLabel); await sleep(700);
  const locked = (await d.ev(`(async()=>(await (await fetch('/api/config')).json()).cards.find(x=>x.id==='${idTitle}').locked)()`));
  const pos0 = (await cardByTitle('验收-标题'));
  const bp9 = await d.blankPoint(idTitle);
  await d.drag(bp9[0], bp9[1], bp9[0] + 90, bp9[1] + 40);
  const pos1 = (await cardByTitle('验收-标题'));
  const noMove = pos0.gx === pos1.gx && pos0.gy === pos1.gy;
  const g9 = await d.rect(`.card[data-id="${idTitle}"] .resize`);
  await d.drag(g9[0], g9[1], g9[0] + 80, g9[1] + 40);
  const gw1 = (await cardByTitle('验收-标题')).gw;
  locked && noMove && gw1 === pos0.gw ? r.ok('B9 锁定后拖不动、拉不动', `位置与宽 ${pos0.gw} 不变`) : r.bad('B9 锁定', `locked=${locked} 移动=${!noMove} gw ${pos0.gw}→${gw1}`);

  // B10 字号（px）生效
  const id10 = await openEditor('验收-标题');
  await d.ev(`(()=>{const ins=[...document.querySelectorAll('.card-editor .wrow')]; const row=ins.find(r=>(r.querySelector('.label')||{}).textContent?.includes('字号')); const i=row.querySelector('input'); i.value='22'; i.dispatchEvent(new Event('input',{bubbles:true})); return true;})()`);
  await saveEditor();
  await sleep(600);
  const fsNow = await d.ev(`(()=>{const h=document.querySelector('.card[data-id="${idTitle}"] .card-head'); return getComputedStyle(h).fontSize;})()`);
  parseFloat(fsNow) >= 20 ? r.ok('B10 卡片字号 22px 生效', fsNow) : r.bad('B10 字号', fsNow);

  // B11 半宽控件自动并排（新建一张卡，两半宽控件应落在同一行）
  await d.ev('document.querySelectorAll(".ctxmenu").forEach(m=>m.remove())');
  if (!(await d.ev(`!!document.querySelector('.card-title')&&[...document.querySelectorAll('.card-title')].some(n=>n.textContent==='验收-并排新增')`))) {
    await openAddMenu(); await d.menuPick('空白卡片'); await d.fillAsk('验收-并排新增'); await sleep(900);
  }
  await openEditor('验收-并排新增');
  await clickInEditor('＋ 加控件'); await d.menuPick('按钮');
  await clickInEditor('＋ 加控件'); await d.menuPick('按钮');
  await saveEditor();
  const geo = await d.ev(`(async()=>{const c=(await (await fetch('/api/config')).json()).cards.find(x=>x.title==='验收-并排新增'); return c?c.widgets.map(w=>[w.gx,w.gy,w.gw,w.gh]):null;})()`);
  geo && geo.length === 2 && geo[0][1] === geo[1][1] ? r.ok('B11 两个半宽控件自动并排', JSON.stringify(geo)) : r.bad('B11 并排', JSON.stringify(geo));
} catch (e) {
  r.bad('异常中断', String(e && e.message || e).slice(0, 300));
} finally {
  if (d.errors.length) console.log('页面异常:', d.errors.slice(0, 3));
  const s = r.summary();
  d.close();
  process.exit(s.pass === s.total ? 0 : 1);
}
