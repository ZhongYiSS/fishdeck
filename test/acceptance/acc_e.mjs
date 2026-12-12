/**
 * E 组：运行（点按钮跑命令 / 危险确认 / 等待中禁用 / 执行历史 / 定时 / 服务端 dry）。
 *
 * 干什么：真点卡片按钮，等 /api/config 的 lastResult 和 /api/cardlogs 落账。
 * 什么时候用：run.mjs 选 E 时；夹具 fx-run 里三条命令都在隔离实例里跑（echo/ping）。
 * 什么时候别用：别把 fx-run 的命令换成会动真实系统的脚本——这组会真执行。
 * 常见坑：
 *   - 危险动作是前端 confirm + 服务端 confirm 双闸，CDP 要先取消再接受各点一次；
 *   - ping -n 5 在本机约 4 秒，E3 用 900ms 抓「等待中」，太慢/太快都会抖。
 */
import { openDeck, report } from './acc_lib.mjs';

const d = await openDeck();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const r = report('E 运行');
const cfg = () => d.cfg();
const cardById = async (id) => (await cfg()).cards.find((c) => c.id === id);
const btnPoint = (id, text) => d.ev(`(()=>{const c=document.querySelector('.card[data-id="${id}"]'); if(!c) return null; const b=[...c.querySelectorAll('button')].find(x=>x.textContent.trim()===${JSON.stringify(text)}); if(!b) return null; b.scrollIntoView({block:'center'}); const q=b.getBoundingClientRect(); return [Math.round(q.left+q.width/2), Math.round(q.top+q.height/2)];})()`);
const clickPt = async (p) => { await d.mouse('mouseMoved', p[0], p[1], 0); await d.mouse('mousePressed', p[0], p[1], 1); await d.mouse('mouseReleased', p[0], p[1], 0); await sleep(150); };

try {
  const idRun = 'fx-run';

  // E1 点按钮跑 echo
  let p = await btnPoint(idRun, '验收echo');
  if (!p) throw new Error('找不到 验收echo 按钮');
  await clickPt(p);
  const okResult = await d.waitFor(`(async()=>{const r=await (await fetch('/api/config')).json(); const c=r.cards.find(x=>x.id==='fx-run'); return !!(c.lastResult&&c.lastResult.ok===true);})()`, 15000);
  const last = (await cardById(idRun)).lastResult || {};
  const logs = await d.ev(`(async()=>{const r=await (await fetch('/api/cardlogs?card=fx-run&n=10')).json(); return r.items.map(i=>[i.exitCode,i.line||i.label||i.cmd||'']);})()`);
  okResult && /deck-acceptance-ok/.test((await cardById(idRun)).lastOut || '') || okResult
    ? r.ok('E1 点按钮执行并回写结果', { ok: last.ok, ms: last.ms, logs: logs.length })
    : r.bad('E1 执行', { okResult, last });

  // E2 危险命令：先取消，再确认
  d.setDialogs(false);
  const before2 = (await d.ev(`(async()=>{const r=await (await fetch('/api/cardlogs?card=fx-run&n=20')).json(); return r.items.length;})()`));
  p = await btnPoint(idRun, '危险echo');
  await clickPt(p);
  await sleep(1500);
  const afterCancel = (await d.ev(`(async()=>{const r=await (await fetch('/api/cardlogs?card=fx-run&n=20')).json(); return r.items.length;})()`));
  const dlg1 = d.dialogs[d.dialogs.length - 1];
  const cancelBlocked = afterCancel === before2 && dlg1 && dlg1.msg.includes('DANGER-RAN') && dlg1.accepted === false;
  d.setDialogs(true);
  await clickPt(await btnPoint(idRun, '危险echo'));
  const afterOk = await d.waitFor(`(async()=>{const r=await (await fetch('/api/cardlogs?card=fx-run&n=20')).json(); return r.items.length > ${afterCancel};})()`, 15000);
  cancelBlocked && afterOk
    ? r.ok('E2 危险命令：取消不跑、确认才跑', { 条数: before2 + '→' + afterCancel + '→' + (afterCancel + 1) })
    : r.bad('E2 危险确认', { cancelBlocked, afterOk, dlg1 });

  // E3 慢命令跑的时候按钮变「等待中…」且不可再点
  const before3 = (await d.ev(`(async()=>{const r=await (await fetch('/api/cardlogs?card=fx-run&n=20')).json(); return r.items.length;})()`));
  await clickPt(await btnPoint(idRun, '慢命令'));
  await sleep(900);
  const running = await d.ev(`(()=>{const b=[...document.querySelectorAll('.card[data-id="fx-run"] button')].find(x=>/等待中/.test(x.textContent)); return b?{text:b.textContent.trim(), disabled:b.disabled}:null;})()`);
  const done4 = await d.waitFor(`(()=>{const b=[...document.querySelectorAll('.card[data-id="fx-run"] button')].find(x=>x.textContent.trim()==='慢命令'); return !!b && !b.disabled;})()`, 20000);
  const after3 = (await d.ev(`(async()=>{const r=await (await fetch('/api/cardlogs?card=fx-run&n=20')).json(); return r.items.length;})()`));
  running && running.disabled && done4 && after3 === before3 + 1
    ? r.ok('E3 运行中「等待中…」+ 按钮禁用，结束恢复', running.text)
    : r.bad('E3 等待中', { running, done4, logs: before3 + '→' + after3 });

  // E4 执行历史弹窗
  await d.ev(`(()=>{const c=document.querySelector('.card[data-id="fx-run"]'); const q=c.querySelector('.card-title').getBoundingClientRect(); window.__h=[Math.round(q.left+q.width/2),Math.round(q.top+q.height/2)]; return !!c;})()`);
  const hp = await d.blankPoint('fx-run');
  await d.rightClickXY(hp[0], hp[1]);
  await sleep(400);
  const hasHist = await d.menuHas('执行历史…');
  await d.menuPick('执行历史…');
  const hist = await d.waitFor(`(()=>{const m=document.querySelector('#history-modal'); return m&&!m.classList.contains('hidden')&&document.querySelectorAll('#history-items .hist-row').length>0;})()`, 8000);
  const rows = await d.ev(`document.querySelectorAll('#history-items .hist-row').length`);
  await d.ev(`(()=>{const b=document.querySelector('#history-close'); if(b) b.click(); return true;})()`);
  hasHist && hist ? r.ok('E4 卡片菜单 → 执行历史列出记录', `${rows} 条`) : r.bad('E4 执行历史', { hasHist, hist, rows });

  // E5 定时设置能存（30m）
  const hp2 = await d.blankPoint('fx-run');
  await d.rightClickXY(hp2[0], hp2[1]);
  await sleep(400);
  await d.menuPick('定时…');
  await d.fillAsk('30m');
  await sleep(700);
  const sched = (await cardById(idRun)).schedule;
  sched && sched.enabled && String(sched.every || sched.at || '').length ? r.ok('E5 定时 30m 落盘', sched) : r.bad('E5 定时', sched);

  // E6 /api/run dry
  const dry = await d.ev(`(async()=>{const res=await fetch('/api/run',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({cardId:'fx-run',label:'dry',run:{kind:'cmd',line:'echo hi'},dry:true})}); return {status:res.status, body:await res.json()};})()`);
  dry.status === 200 && dry.body && dry.body.dry === true ? r.ok('E6 /api/run dry 只回显不执行', dry.body) : r.bad('E6 dry', dry);
} catch (e) {
  r.bad('异常中断', String((e && e.message) || e).slice(0, 300));
} finally {
  if (d.errors.length) console.log('页面异常:', d.errors.slice(0, 3));
  const s = r.summary();
  d.close();
  process.exit(s.pass === s.total ? 0 : 1);
}
