/**
 * 卡片台验收基础库：真鼠标点击/拖拽、真接口、真落盘。
 *
 * 干什么：用 CDP 连无头 Edge，提供 ev/waitFor/rect/click/clickText/rightClickXY/drag/
 *         menuPick/menuHas/fillAsk/fillFields/blankPoint/enterEdit/reload 等动作，
 *         以及 report() 汇总 PASS/FAIL。
 * 什么时候用：test/acceptance/run.mjs 拉起的每组验收脚本 import 它。
 * 什么时候别用：不要拿它连生产 7788；默认端口/调试端口只认环境变量 DECK_PORT / DECK_CDP。
 * 常见坑：
 *   - 新标签页会继承同一 Edge profile 的 localStorage，openDeck 首次导航前会清掉
 *     fishdeck.page / fishdeck.look，否则上一组停在哪页、改过什么外观会把下一组带歪；
 *   - #board 里只渲染当前页，切页要真点页签；
 *   - 右键菜单的坐标会被 body zoom 除一次，量坐标一律用 getBoundingClientRect。
 */
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export const DECK_PORT = Number(process.env.DECK_PORT || 7810);
export const DECK_CDP = Number(process.env.DECK_CDP || 9463);

export async function openDeck({ port = DECK_PORT, cdp = DECK_CDP, width = 1440, height = 900 } = {}) {
  const target = await (await fetch(`http://127.0.0.1:${cdp}/json/new?` + encodeURIComponent(`http://127.0.0.1:${port}/`), { method: 'PUT' })).json();
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((r) => (ws.onopen = r));
  let id = 0;
  const pending = new Map();
  const errors = [];
  const dialogs = [];
  let dialogAccept = true;
  ws.onmessage = (e) => {
    const m = JSON.parse(e.data);
    if (m.method === 'Runtime.exceptionThrown') errors.push(String(m.params?.exceptionDetails?.exception?.description || '').slice(0, 300));
    if (m.method === 'Page.javascriptDialogOpening') {
      dialogs.push({ msg: m.params.message, accepted: dialogAccept });
      send('Page.handleJavaScriptDialog', { accept: dialogAccept });
    }
    if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); }
  };
  const send = (method, params = {}) => {
    const i = ++id;
    ws.send(JSON.stringify({ id: i, method, params }));
    return new Promise((r) => pending.set(i, r));
  };
  const ev = async (expr) => {
    const m = await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true });
    if (m.result?.exceptionDetails) throw new Error(String(m.result.exceptionDetails.exception?.description || '').slice(0, 400));
    return m.result.result.value;
  };
  const waitFor = async (expr, ms = 8000) => {
    const t0 = Date.now();
    while (Date.now() - t0 < ms) {
      try { if (await ev(expr)) return true; } catch { /* 页面还在换 */ }
      await sleep(120);
    }
    return false;
  };
  const rect = async (sel) => {
    const r0 = await ev(`(()=>{const n=document.querySelector(${JSON.stringify(sel)}); if(!n) return null; n.scrollIntoView({block:'center', behavior:'instant'}); return true;})()`);
    if (!r0) return null;
    await sleep(80);
    return ev(`(()=>{const n=document.querySelector(${JSON.stringify(sel)}); if(!n) return null; const r=n.getBoundingClientRect(); return [Math.round(r.left+r.width/2), Math.round(r.top+r.height/2), Math.round(r.width), Math.round(r.height)];})()`);
  };
  const mouse = (type, x, y, buttons = 1, button = 'left') => send('Input.dispatchMouseEvent', { type, x, y, button, buttons, clickCount: type === 'mousePressed' ? 1 : 0 });
  const clickXY = async (x, y) => { await mouse('mouseMoved', x, y, 0); await mouse('mousePressed', x, y, 1); await mouse('mouseReleased', x, y, 0); await sleep(200); };
  const click = async (sel) => { const r = await rect(sel); if (!r) throw new Error('找不到元素 ' + sel); await clickXY(r[0], r[1]); return r; };
  const clickText = async (text, scope = 'body') => {
    const r = await ev(`(()=>{const nodes=[...document.querySelector(${JSON.stringify(scope)}).querySelectorAll('button,.ctxmenu button,.askbox button,li,a')]; const hit=nodes.find(n=>(n.textContent||'').trim().includes(${JSON.stringify(text)})); if(!hit) return null; hit.scrollIntoView({block:'center'}); const r=hit.getBoundingClientRect(); return [Math.round(r.left+r.width/2), Math.round(r.top+r.height/2)];})()`);
    if (!r) throw new Error('找不到按钮文字 ' + text);
    await clickXY(r[0], r[1]);
  };
  const rightClickXY = async (x, y) => { await mouse('mouseMoved', x, y, 0); await mouse('mousePressed', x, y, 2, 'right'); await mouse('mouseReleased', x, y, 0, 'right'); await sleep(250); };
  const drag = async (x0, y0, x1, y1, steps = 14) => {
    await mouse('mouseMoved', x0, y0, 0);
    await mouse('mousePressed', x0, y0, 1);
    for (let i = 1; i <= steps; i++) { await mouse('mouseMoved', x0 + ((x1 - x0) * i) / steps, y0 + ((y1 - y0) * i) / steps, 1); await sleep(14); }
    await mouse('mouseReleased', x1, y1, 0);
    await sleep(600);
  };
  const menuPick = async (label) => {
    const info = await ev(`(()=>{const m=document.querySelector('.ctxmenu'); if(!m) return {hit:null,labels:[]}; const ls=[...m.querySelectorAll('button')].map(x=>(x.textContent||'').trim()); const b=[...m.querySelectorAll('button')].find(x=>(x.textContent||'').trim().includes(${JSON.stringify(label)})); if(!b) return {hit:null,labels:ls}; const r=b.getBoundingClientRect(); return {hit:[Math.round(r.left+r.width/2), Math.round(r.top+r.height/2)],labels:ls};})()`);
    if (!info || !info.hit) throw new Error(`菜单里没有 ${label}（现有：${(info && info.labels || []).join(' | ') || '无菜单'}）`);
    await clickXY(info.hit[0], info.hit[1]);
  };
  const menuHas = (label) => ev(`(()=>{const m=document.querySelector('.ctxmenu'); return !!(m && [...m.querySelectorAll('button')].some(b=>(b.textContent||'').includes(${JSON.stringify(label)})));})()`);
  const fillAsk = async (value) => {
    await waitFor('!!document.querySelector(".askwrap .askinput")', 4000);
    await ev(`(()=>{const f=document.querySelector('.askwrap .askinput'); f.focus(); f.value=${JSON.stringify(String(value))}; f.dispatchEvent(new Event('input',{bubbles:true})); return true;})()`);
    await clickText('确定', '.askwrap');
  };
  const cfg = () => ev('(async()=>await (await fetch("/api/config")).json())()');
  const cardsOf = async (pageId) => (await cfg()).cards.filter((c) => c.page === pageId);

  await send('Runtime.enable');
  await send('Page.enable');
  await send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false });
  // 只在第一次导航前清掉上一组留下的页签/外观，组内的 reload 不能清（F6、I5 要用）
  const pre = await send('Page.addScriptToEvaluateOnNewDocument', {
    source: "try{localStorage.removeItem('fishdeck.page');localStorage.removeItem('fishdeck.look');}catch(e){}",
  });
  await send('Page.navigate', { url: `http://127.0.0.1:${port}/` });
  if (pre?.result?.identifier) await send('Page.removeScriptToEvaluateOnNewDocument', { identifier: pre.result.identifier });
  await waitFor('!!document.querySelector("#btn-edit") && document.querySelectorAll("#tabs button[data-id]").length > 0', 15000);
  // 固定到第一页（新标签页可能记着别的页）
  const firstPage = await ev('(async()=>{const c=await (await fetch("/api/config")).json(); return c.pages[0] && c.pages[0].id;})()');
  if (firstPage) {
    await ev(`(()=>{const b=document.querySelector('#tabs button[data-id="${firstPage}"]'); if(b) b.click(); return !!b;})()`);
  }
  await waitFor('document.querySelectorAll("#board .card[data-id]").length > 0', 15000);
  await ev("document.documentElement.style.scrollBehavior='auto'; true");

  const api = { send, ev, waitFor, rect, click, clickXY, clickText, rightClickXY, drag, menuPick, menuHas, fillAsk, cfg, cardsOf, errors, dialogs, mouse, setDialogs(accept) { dialogAccept = !!accept; } };
  api.gotoPage = async (pageId) => { await ev(`(()=>{const b=document.querySelector('#tabs button[data-id="${pageId}"]'); if(b) b.click(); return !!b;})()`); await sleep(400); };
  api.enterEdit = async (on = true) => {
    const cur = await ev('document.body.classList.contains("editing")');
    if (cur !== on) { await click('#btn-edit'); await sleep(300); }
    return ev('document.body.classList.contains("editing")');
  };

  api.fillFields = async (values, radio = {}) => {
    await waitFor('!!document.querySelector(".askwrap")', 4000);
    await ev(`(()=>{const w=document.querySelector('.askwrap'); const ins=[...w.querySelectorAll('input[type=text],textarea,select')]; const vals=${JSON.stringify(values)}; ins.forEach((n,i)=>{ if(i<vals.length && vals[i]!==null && vals[i]!==undefined){ n.value=String(vals[i]); n.dispatchEvent(new Event('input',{bubbles:true})); n.dispatchEvent(new Event('change',{bubbles:true})); }}); const radios=${JSON.stringify(radio)}; for (const [nm,v] of Object.entries(radios)) { const r=[...w.querySelectorAll('input[type=radio]')].find(x=>x.value===v); if(r){ r.checked=true; r.dispatchEvent(new Event('change',{bubbles:true})); } } return ins.length;})()`);
    await clickText('确定', '.askwrap');
    await sleep(250);
  };
  // 卡片里的空白点（不在控件/标题/按钮/把手上），用来测「按住空白拖卡片」
  api.blankPoint = async (cardId) => {
    await ev(`(()=>{const c=document.querySelector('.card[data-id="${cardId}"]'); if(c) c.scrollIntoView({block:'center',behavior:'instant'}); return true;})()`);
    await sleep(80);
    const p = await ev(`(()=>{const c=document.querySelector('.card[data-id="${cardId}"]'); if(!c) return null; const b=c.getBoundingClientRect();
      for (let y=b.bottom-8; y>b.top+20; y-=8) for (let x=b.left+8; x<b.right-8; x+=12) {
        const e=document.elementFromPoint(x,y); if(!e) continue;
        if (!c.contains(e)) continue;
        if (e.closest('.widget, .card-head, button, input, select, textarea, a, label, .resize')) continue;
        return [Math.round(x), Math.round(y)];
      } return null;})()`);
    return p;
  };
  api.reload = async () => {
    await send('Page.reload', { ignoreCache: true });
    await sleep(400);
    await waitFor('document.querySelectorAll("#board .card[data-id]").length > 0', 15000);
    await ev("document.documentElement.style.scrollBehavior='auto'; true");
    await sleep(300);
  };
  api.close = () => { try { ws.close(); } catch { } };
  return api;
}

export function report(name) {
  const rows = [];
  return {
    ok(label, detail = '') {
      const s = typeof detail === 'string' ? detail : JSON.stringify(detail);
      rows.push({ label, pass: true, detail: s }); console.log(`PASS  ${label}${s ? '  ' + s : ''}`);
    },
    bad(label, detail = '') {
      const s = typeof detail === 'string' ? detail : JSON.stringify(detail);
      rows.push({ label, pass: false, detail: s }); console.log(`FAIL  ${label}${s ? '  ' + s : ''}`);
    },
    get rows() { return rows; },
    summary() {
      const p = rows.filter((r) => r.pass).length;
      console.log(`\n${name}: ${p}/${rows.length} 通过`);
      // run.mjs 靠这行取每组的通过/总数，改格式要一起改 run.mjs
      console.log(`SUMMARY ${name} ${p}/${rows.length}`);
      return { name, total: rows.length, pass: p, rows };
    },
  };
}
