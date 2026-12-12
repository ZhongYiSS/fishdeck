/**
 * G 组：配置（备份/还原、导出、导入、高级 JSON 编辑、坏配置拦截）。
 *
 * 干什么：走界面备份面板和 /api/export /api/import，确认服务端校验与落盘。
 * 什么时候用：run.mjs 选 G 时；夹具带 验收-标题 和一张底卡。
 * 什么时候别用：别连生产实例——本组会反复写配置、还原备份。
 * 常见坑：
 *   - G1 需要至少一份备份；原脚本靠前几组留下的，这里开跑前自己 PUT 一次，
 *     不依赖别的组（run.mjs 每组重置 cards.json，备份目录仍会累积）；
 *   - 还原点的是最新一份，所以 G2 改标题前必须先确认 G1 的 PUT 已经落盘。
 */
import { openDeck, report } from './acc_lib.mjs';

const d = await openDeck();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const r = report('G 配置');
const cfg = () => d.cfg();
const putCfg = (c) => d.ev(`(async()=>{const res=await fetch('/api/config',{method:'PUT',headers:{'content-type':'application/json'},body:${JSON.stringify(JSON.stringify(c))}}); return {status:res.status, body:await res.json().catch(()=>null)};})()`);
const putRaw = (text) => d.ev(`(async()=>{const res=await fetch('/api/config',{method:'PUT',headers:{'content-type':'application/json'},body:${JSON.stringify(text)}}); return {status:res.status, body:await res.json().catch(()=>null)};})()`);

try {
  // 前置：先存一次，保证备份面板里有东西可列（原脚本依赖前一组留下的备份）
  const seed = await putCfg(await cfg());
  if (seed.status !== 200) throw new Error('预置保存失败：' + JSON.stringify(seed));

  // G1 备份列表有东西
  await d.ev(`document.querySelector('#btn-backup').click(); true`);
  const shown = await d.waitFor(`(()=>{const m=document.querySelector('#backup-modal'); return m&&!m.classList.contains('hidden')&&!document.querySelector('#backup-items').textContent.includes('读取中');})()`, 8000);
  const nItems = await d.ev(`document.querySelectorAll('#backup-items .file-item').length`);
  shown && nItems > 0 ? r.ok('G1 备份面板列出历史备份', `${nItems} 份`) : r.bad('G1 备份列表', { shown, nItems });
  await d.ev(`(()=>{document.querySelector('#backup-modal').classList.add('hidden'); return true;})()`);

  // G2 改一次标题 → 最新备份是改动前的配置 → 还原回旧标题
  const base = await cfg();
  const card = base.cards.find((c) => c.id === 'fx-title');
  const t0 = card.title;
  const mod = JSON.parse(JSON.stringify(base));
  mod.cards.find((c) => c.id === 'fx-title').title = t0 + '-改动';
  const p1 = await putCfg(mod);
  const t1 = (await cfg()).cards.find((c) => c.id === 'fx-title').title;
  await d.ev(`document.querySelector('#btn-backup').click(); true`);
  await d.waitFor(`document.querySelectorAll('#backup-items .file-item').length>0`, 8000);
  await d.ev(`(()=>{const b=document.querySelector('#backup-items .file-item'); if(b) b.click(); return !!b;})()`);
  await sleep(1200);
  const t2 = (await cfg()).cards.find((c) => c.id === 'fx-title').title;
  p1.status === 200 && t1 === t0 + '-改动' && t2 === t0
    ? r.ok('G2 改完标题用最新备份还原回旧标题', `${t0} → ${t1} → ${t2}`)
    : r.bad('G2 备份还原', { p1: p1.status, t1, t2 });

  // G3 导出配置
  const exp = await d.ev(`(async()=>{const res=await fetch('/api/export'); const t=await res.text(); let j=null; try{j=JSON.parse(t);}catch{} return {status:res.status, cd:res.headers.get('content-disposition'), app:j&&j.app, cards:j&&j.config&&j.config.cards.length, bytes:t.length};})()`);
  exp.status === 200 && exp.app === 'fishdeck' && exp.cards > 0 && /attachment/.test(exp.cd || '') ? r.ok('G3 导出配置附件齐全', { cards: exp.cards, bytes: exp.bytes }) : r.bad('G3 导出', exp);

  // G4 导入：把导出的配置改个说明再导回去
  const imp = await d.ev(`(async()=>{const e=await (await fetch('/api/export')).json(); e.config.cards.find(c=>c.id==='fx-title').title='验收-标题-导入版'; const res=await fetch('/api/import',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(e)}); return {status:res.status, body:await res.json()};})()`);
  const t4 = (await cfg()).cards.find((c) => c.id === 'fx-title').title;
  imp.status === 200 && t4 === '验收-标题-导入版' ? r.ok('G4 导入配置文件生效', t4) : r.bad('G4 导入', { imp, t4 });

  // G5 导入一份缺 pages 的 → 400 且当前配置不动
  const before5 = JSON.stringify(await cfg());
  const impBad = await d.ev(`(async()=>{const res=await fetch('/api/import',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({cards:[]})}); return {status:res.status, body:await res.json()};})()`);
  const after5 = JSON.stringify(await cfg());
  impBad.status >= 400 && before5 === after5 ? r.ok('G5 坏文件导入被拒、配置不动', impBad.status) : r.bad('G5 坏导入', { status: impBad.status, same: before5 === after5 });

  // G6 高级 JSON 编辑器：改说明 → 保存落盘
  const bp = await d.blankPoint('fx-title');
  await d.rightClickXY(bp[0], bp[1]);
  await sleep(400);
  await d.menuPick('高级（JSON）');
  await d.waitFor(`(()=>{const m=document.querySelector('#modal'); return m&&!m.classList.contains('hidden');})()`, 5000);
  const edited = await d.ev(`(()=>{const t=document.querySelector('#modal-text'); const o=JSON.parse(t.value); o.desc='验收-JSON-编辑器改过'; t.value=JSON.stringify(o,null,2); t.dispatchEvent(new Event('input',{bubbles:true})); return o.desc;})()`);
  await d.ev(`document.querySelector('#modal-save').click(); true`);
  await sleep(1200);
  const desc6 = (await cfg()).cards.find((c) => c.id === 'fx-title').desc;
  desc6 === edited ? r.ok('G6 高级 JSON 编辑器保存生效', desc6) : r.bad('G6 JSON 编辑器', { desc6, edited });

  // G7 高级 JSON 编辑器：写坏 JSON → 报错且不落盘
  const before7 = JSON.stringify(await cfg());
  const bp7 = await d.blankPoint('fx-title');
  await d.rightClickXY(bp7[0], bp7[1]);
  await sleep(400);
  await d.menuPick('高级（JSON）');
  await d.waitFor(`(()=>{const m=document.querySelector('#modal'); return m&&!m.classList.contains('hidden');})()`, 5000);
  await d.ev(`(()=>{const t=document.querySelector('#modal-text'); t.value='{ "cards": [oops'; t.dispatchEvent(new Event('input',{bubbles:true})); document.querySelector('#modal-save').click(); return true;})()`);
  await sleep(900);
  const msg7 = await d.ev(`document.querySelector('#modal-msg').textContent`);
  const stillOpen = await d.ev(`!document.querySelector('#modal').classList.contains('hidden')`);
  const after7 = JSON.stringify(await cfg());
  msg7 && stillOpen && before7 === after7 ? r.ok('G7 坏 JSON 报错、不落盘', msg7.slice(0, 40)) : r.bad('G7 坏 JSON', { msg7, stillOpen, same: before7 === after7 });
  await d.ev(`(()=>{const c=document.querySelector('#modal-close'); if(c) c.click(); return true;})()`);

  // G8 服务端校验：cards 不是数组 → 400
  const g8 = await putRaw('{"pages":[],"cards":{}}');
  g8.status === 400 && g8.body && g8.body.code === 'config-invalid' ? r.ok('G8 非法配置 400 拦截', g8.body.error) : r.bad('G8 校验', g8);
} catch (e) {
  r.bad('异常中断', String((e && e.message) || e).slice(0, 300));
} finally {
  if (d.errors.length) console.log('页面异常:', d.errors.slice(0, 3));
  const s = r.summary();
  d.close();
  process.exit(s.pass === s.total ? 0 : 1);
}
