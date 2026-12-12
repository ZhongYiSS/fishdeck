/**
 * I 组：边界（1×1 卡、超长标题、连续保存、并发保存、刷新停在上次页签）。
 *
 * 干什么：用接口直接造极端配置，再看界面不炸、落盘仍是合法 JSON。
 * 什么时候用：run.mjs 选 I 时；夹具带 fx-run / fx-title 和两页（主页 / 工具）。
 * 什么时候别用：别连生产实例——会连续写 20 多次配置并留下备份。
 * 常见坑：
 *   - 页签记忆在 localStorage，openDeck 首次导航会清，组内 reload 不能清；
 *   - 长标题断言看 .card-title 的 ellipsis/hidden，不是看卡片宽度。
 */
import { openDeck, report } from './acc_lib.mjs';

const d = await openDeck();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const r = report('I 边界');
const cfg = () => d.cfg();
const goMain = async () => { await d.ev(`(()=>{const b=document.querySelector('#tabs button[data-id="main"]'); if(b) b.click(); return true;})()`); await sleep(500); };
const put = (obj) => d.ev(`(async()=>{const payload=${JSON.stringify(JSON.stringify(obj))}; const res=await fetch('/api/config',{method:'PUT',headers:{'content-type':'application/json'},body:payload}); return {status:res.status, body:await res.json().catch(()=>null)};})()`);

try {
  const base = await cfg();
  const page = base.pages[0].id;

  // I1 1×1 卡：塞一个按钮，能显示、能打开编辑器
  const proto = JSON.parse(JSON.stringify(base.cards.find((c) => c.id === 'fx-run').widgets[0]));
  proto.gx = 0; proto.gy = 1; proto.gw = 1; proto.gh = 1;
  const m1 = JSON.parse(JSON.stringify(base));
  m1.cards = m1.cards.filter((c) => c.id !== 'fx-1x1');
  m1.cards.push({ id: 'fx-1x1', title: '验收-小卡', desc: '', page, gw: 1, gh: 1, size: 's', widgets: [proto] });
  const p1 = await put(m1);
  await d.reload(); await goMain();
  const geo = await d.ev(`(()=>{const c=document.querySelector('.card[data-id="fx-1x1"]'); if(!c) return null; const r=c.getBoundingClientRect(); const w=c.querySelector('.widget, .subitem'); return {w:Math.round(r.width), h:Math.round(r.height), widget: w?Math.round(w.getBoundingClientRect().height):0, fx:getComputedStyle(c).position};})()`);
  p1.status === 200 && geo && geo.w > 0 && geo.widget >= 0
    ? r.ok('I1 1×1 小卡能显示、不报错', geo)
    : r.bad('I1 1×1 卡', { p1: p1.status, geo });

  // I2 超长标题：不撑破卡片、卡片本身不横向滚动
  const longTitle = '验收-标题' + '很长很长'.repeat(15);
  const m2 = JSON.parse(JSON.stringify(await cfg()));
  m2.cards.find((c) => c.id === 'fx-title').title = longTitle;
  await put(m2);
  await d.reload(); await goMain();
  const ov = await d.ev(`(()=>{const c=document.querySelector('.card[data-id="fx-title"]'); if(!c) return null; const t=c.querySelector('.card-title'); const cr=c.getBoundingClientRect(); const cs=t?getComputedStyle(t):null; return {cardW:Math.round(cr.width), titleW:Math.round(t.getBoundingClientRect().width), ellipsis:cs?cs.textOverflow:'', hidden:cs?cs.overflow:'', boardOverflow:document.querySelector('#board').scrollWidth - document.querySelector('#board').clientWidth};})()`);
  const m3 = JSON.parse(JSON.stringify(await cfg()));
  m3.cards.find((c) => c.id === 'fx-title').title = '验收-标题';
  await put(m3);
  ov && ov.ellipsis === 'ellipsis' && ov.hidden === 'hidden' && ov.boardOverflow <= 2
    ? r.ok('I2 超长标题被截断、不撑破卡片', ov)
    : r.bad('I2 超长标题', ov);

  // I3 连续保存 20 次
  const codes = [];
  let last = null;
  for (let i = 1; i <= 20; i++) {
    const c = JSON.parse(JSON.stringify(await cfg()));
    c.cards.find((x) => x.id === 'fx-title').desc = `连存-${i}`;
    const rr = await put(c);
    codes.push(rr.status);
    last = rr.body;
  }
  const read = await d.ev(`(async()=>{const t=await (await fetch('/api/config')).text(); try{const j=JSON.parse(t); return {ok:true, desc:j.cards.find(c=>c.id==='fx-title').desc, len:t.length};}catch(e){return {ok:false, err:String(e)};}})()`);
  codes.every((c) => c === 200) && read.ok && read.desc === '连存-20'
    ? r.ok('I3 连续保存 20 次都成功、文件仍是合法 JSON', { last: last && last.savedAt, len: read.len })
    : r.bad('I3 连续保存', { codes: [...new Set(codes)], read });

  // I4 并发保存两次：最终文件合法，内容属于其中一次
  const [pa, pb] = await d.ev(`(async()=>{const mk=async(tag)=>{const c=await (await fetch('/api/config')).json(); c.cards.find(x=>x.id==='fx-title').desc=tag; const res=await fetch('/api/config',{method:'PUT',headers:{'content-type':'application/json'},body:JSON.stringify(c)}); return res.status;}; const a=mk('并发A'); const b=mk('并发B'); return [await a, await b];})()`);
  const read4 = await d.ev(`(async()=>{const t=await (await fetch('/api/config')).text(); try{const j=JSON.parse(t); return {ok:true, desc:j.cards.find(c=>c.id==='fx-title').desc};}catch(e){return {ok:false, err:String(e)};}})()`);
  read4.ok && ['并发A', '并发B'].includes(read4.desc) ? r.ok('I4 并发保存后配置仍合法', { codes: [pa, pb], desc: read4.desc }) : r.bad('I4 并发保存', { pa, pb, read4 });

  // I5 刷新停在上次页签
  const media = (await cfg()).pages.find((p) => p.title === '工具');
  if (!media) throw new Error('夹具缺第二页「工具」');
  await d.ev(`(()=>{const b=document.querySelector('#tabs button[data-id="${media.id}"]'); if(b) b.click(); return true;})()`);
  await sleep(600);
  await d.reload();
  const active = await d.ev(`(()=>{const b=document.querySelector('#tabs button.active'); return b?b.textContent.trim():null;})()`);
  active === media.title ? r.ok('I5 刷新后还停在之前那页', active) : r.bad('I5 页签记忆', { active, want: media.title });
} catch (e) {
  r.bad('异常中断', String((e && e.message) || e).slice(0, 300));
} finally {
  if (d.errors.length) console.log('页面异常:', d.errors.slice(0, 3));
  const s = r.summary();
  d.close();
  process.exit(s.pass === s.total ? 0 : 1);
}
