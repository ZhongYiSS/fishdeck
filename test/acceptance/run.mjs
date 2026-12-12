/**
 * 卡片台验收套件入口：一条命令起隔离实例 + 无头 Edge，顺序跑 A/B/C/D/E/F/G/I/Z 九组。
 *
 * 干什么：
 *   1) 在 test/acceptance/.tmp/ 拷一份仓库 server.mjs + public/（不碰仓库 data/）；
 *   2) 用 FISH_DECK_PORT（默认 7810）起隔离实例，每组开跑前重写 .tmp/data/cards.json；
 *   3) 用 PowerShell Start-Process 起无头 Edge（CDP 默认 9463，临时 profile 在 .tmp/edge）；
 *   4) 每组一个 node 子进程，打印「组名 通过/总数」；任一 FAIL → 退出码 1；
 *   5) 结束按自己记录的 PID（server + Edge 进程树）收尾，不按端口盲杀。
 * 什么时候用：改完 server/public 后回归；或只跑某几组：node test/acceptance/run.mjs --only=A,B
 * 什么时候别用：别在生产 7788 上跑；别把 DECK_PORT 指到日常实例。
 * 常见坑：
 *   - 从 MSYS bash 直接启动 msedge.exe 会立刻退出，必须走 PowerShell Start-Process；
 *   - 7810/9463 被占时脚本直接拒绝开跑（不会去杀占用者），先自己确认是谁；
 *   - --keep 只保留现场（.tmp 与服务/浏览器），不会替你收尾；下次跑前要先释放端口；
 *   - 期望值写死在用例里，改断言要连着本文件的组表一起改。
 *
 * 参数：
 *   --only=A,B   只跑列出的组（大小写随意）
 *   --keep       跑完不杀 server/Edge，打印 PID 与 .tmp 位置供人工看现场
 *   --timeout=秒 单组超时（默认 240）
 */
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '../..');
const TMP = path.join(HERE, '.tmp');
const EDGE_PROFILE = path.join(TMP, 'edge');
const EDGE_EXE = 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
const PORT = Number(process.env.DECK_PORT || 7810);
const CDP = Number(process.env.DECK_CDP || 9463);
const TARGET = path.join(TMP, 'targets', '验收-快捷方式目标');

const GROUPS = [
  ['A', 'acc_a.mjs', 'A 建卡'],
  ['B', 'acc_b.mjs', 'B 卡内编辑'],
  ['C', 'acc_c.mjs', 'C 卡片层'],
  ['D', 'acc_d.mjs', 'D 页面'],
  ['E', 'acc_e.mjs', 'E 运行'],
  ['F', 'acc_f.mjs', 'F 外观'],
  ['G', 'acc_g.mjs', 'G 配置'],
  ['I', 'acc_i.mjs', 'I 边界'],
  ['Z', 'acc_zoom.mjs', 'Z 缩放'],
];

const args = process.argv.slice(2);
const keep = args.includes('--keep');
let only = null;
let timeoutMs = 240000;
for (let i = 0; i < args.length; i++) {
  const a = args[i];
  if (a.startsWith('--only=')) only = a.slice(7).split(',').map((s) => s.trim().toUpperCase()).filter(Boolean);
  else if (a === '--only') only = String(args[++i] || '').split(',').map((s) => s.trim().toUpperCase()).filter(Boolean);
  else if (a.startsWith('--timeout=')) timeoutMs = Math.max(30, Number(a.slice(10) || 240)) * 1000;
}
if (only) {
  const known = new Set(GROUPS.map((g) => g[0]));
  const bad = only.filter((g) => !known.has(g));
  if (bad.length) {
    console.error(`未知组：${bad.join(',')}（可选 ${[...known].join(',')}）`);
    process.exit(2);
  }
}
const selected = only ? GROUPS.filter((g) => only.includes(g[0])) : GROUPS;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (msg) => console.log(msg);

function portOpen(port) {
  return new Promise((resolve) => {
    const s = net.connect({ host: '127.0.0.1', port });
    const done = (v) => { s.destroy(); resolve(v); };
    s.setTimeout(700);
    s.once('connect', () => done(true));
    s.once('timeout', () => done(false));
    s.once('error', () => done(false));
  });
}

async function waitHttp(url, ms = 20000) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    try {
      const res = await fetch(url);
      if (res.ok) return true;
    } catch { /* 还没起来 */ }
    await sleep(200);
  }
  return false;
}

async function waitPortClosed(port, ms = 6000) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    if (!(await portOpen(port))) return true;
    await sleep(200);
  }
  return false;
}

function edgePids() {
  // 只输出 PID（纯 ASCII），避免 PowerShell 5.1 重定向中文路径时的编码把 JSON 弄坏。
  // 认的是本套件专属 profile（.tmp/edge）的命令行，等于「自己起的那些进程」。
  const ps = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
    "Get-CimInstance Win32_Process -Filter \"Name='msedge.exe'\" | Where-Object { $_.CommandLine -like '*fishdeck*acceptance*' -and $_.CommandLine -like '*edge*' } | ForEach-Object { $_.ProcessId }"],
  { encoding: 'utf8', windowsHide: true, timeout: 15000 });
  if (ps.status !== 0) return [];
  return String(ps.stdout || '').split(/\s+/).map(Number).filter((n) => Number.isInteger(n) && n > 0);
}

function killPid(pid, label) {
  if (!pid) return;
  const r = spawnSync('taskkill.exe', ['/PID', String(pid), '/T', '/F'], { encoding: 'utf8', windowsHide: true, timeout: 15000 });
  if (r.status === 0) log(`  已收 ${label} pid=${pid}`);
}

function copyDir(src, dst) {
  fs.mkdirSync(dst, { recursive: true });
  for (const e of fs.readdirSync(src, { withFileTypes: true })) {
    const a = path.join(src, e.name), b = path.join(dst, e.name);
    if (e.isDirectory()) copyDir(a, b);
    else if (e.isFile()) fs.copyFileSync(a, b);
  }
}

function resetData(group) {
  const data = path.join(TMP, 'data');
  fs.rmSync(data, { recursive: true, force: true });
  fs.mkdirSync(data, { recursive: true });
  // 直接 import 夹具，按组现写；子进程 cwd 在仓库里，不需要另拷夹具
  const cfgJson = spawnSync(process.execPath, ['--input-type=module', '-e',
    `import(${JSON.stringify(pathToFileURL(path.join(HERE, 'fixtures.mjs')).href)}).then(m=>process.stdout.write(JSON.stringify(m.fixtureFor(${JSON.stringify(group)}))))`],
  { encoding: 'utf8', env: { ...process.env, DECK_PORT: String(PORT) }, timeout: 15000 });
  if (cfgJson.status !== 0) throw new Error('生成夹具失败：' + (cfgJson.stderr || '').slice(0, 300));
  fs.writeFileSync(path.join(data, 'cards.json'), JSON.stringify(JSON.parse(cfgJson.stdout), null, 2) + '\n');
}

function runGroup(g, file, name, serverPid) {
  return new Promise((resolve) => {
    const t0 = Date.now();
    const child = spawn(process.execPath, [path.join(HERE, file)], {
      cwd: HERE,
      env: { ...process.env, DECK_PORT: String(PORT), DECK_CDP: String(CDP), ACC_TARGET: TARGET },
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    let out = '';
    const onData = (buf) => { const s = buf.toString(); out += s; process.stdout.write(s); };
    child.stdout.on('data', onData);
    child.stderr.on('data', onData);
    let timed = false;
    const timer = setTimeout(() => {
      timed = true;
      log(`\n[${g}] 超时 ${Math.round(timeoutMs / 1000)}s，按 PID ${child.pid} 收树`);
      killPid(child.pid, `${g} node`);
    }, timeoutMs);
    child.on('close', (code) => {
      clearTimeout(timer);
      const dur = ((Date.now() - t0) / 1000).toFixed(1);
      const m = out.match(/^SUMMARY (.+) (\d+)\/(\d+)$/m);
      const pass = m ? Number(m[2]) : 0, total = m ? Number(m[3]) : 0;
      const ok = code === 0 && m && pass === total;
      log(`\n=== ${name}: ${pass}/${total} 通过 · ${dur}s${timed ? '（超时）' : ok ? '' : '（失败）'}\n`);
      resolve({ g, name, pass, total, dur, ok, code });
    });
    child.on('error', (e) => {
      clearTimeout(timer);
      log(`[${g}] 启动失败：${e.message}`);
      resolve({ g, name, pass: 0, total: 0, dur: '0.0', ok: false, code: -1 });
    });
  });
}

async function main() {
  log(`卡片台验收：端口 ${PORT}，CDP ${CDP}，组 ${selected.map((g) => g[0]).join(',')}`);
  if (await portOpen(PORT)) {
    console.error(`端口 ${PORT} 已被占用。本套件不会去杀它；先确认是谁（netstat -ano | findstr :${PORT}），换 DECK_PORT 或释放后再跑。`);
    process.exit(2);
  }
  if (await portOpen(CDP)) {
    console.error(`CDP 端口 ${CDP} 已被占用。先确认是谁，换 DECK_CDP 或释放后再跑。`);
    process.exit(2);
  }

  // 隔离副本：只拷 server.mjs + public/，不拷 data/、node_modules、dist
  fs.rmSync(TMP, { recursive: true, force: true });
  fs.mkdirSync(TMP, { recursive: true });
  fs.mkdirSync(path.join(TMP, 'data'), { recursive: true });
  fs.mkdirSync(path.join(TMP, 'logs'), { recursive: true });
  fs.mkdirSync(path.join(TMP, 'targets', path.basename(TARGET)), { recursive: true });
  fs.copyFileSync(path.join(REPO, 'server.mjs'), path.join(TMP, 'server.mjs'));
  copyDir(path.join(REPO, 'public'), path.join(TMP, 'public'));
  fs.writeFileSync(path.join(TMP, '.gitignore'), '*\n');

  let server = null;
  let edgePid = 0;
  let edgeTree = [];
  const cleanup = () => {
    if (keep) return;
    // 每次现查一遍：Edge 会换子进程，启动时记的快照可能已经不全
    const owned = new Set([...edgeTree, ...edgePids()]);
    if (edgePid) owned.add(edgePid);
    for (const p of owned) killPid(p, 'Edge');
    if (server?.pid) killPid(server.pid, 'server');
  };
  process.on('exit', cleanup);
  process.on('SIGINT', () => { log('\n被中断，收尾…'); cleanup(); process.exit(130); });
  process.on('SIGTERM', () => { cleanup(); process.exit(143); });

  // 起服务
  const serverLog = fs.openSync(path.join(TMP, 'server.log'), 'a');
  server = spawn(process.execPath, [path.join(TMP, 'server.mjs')], {
    cwd: TMP,
    env: { ...process.env, FISH_DECK_PORT: String(PORT) },
    stdio: ['ignore', serverLog, serverLog],
    windowsHide: true,
  });
  log(`server pid=${server.pid}，日志 ${path.join(TMP, 'server.log')}`);
  if (!(await waitHttp(`http://127.0.0.1:${PORT}/api/config`, 15000))) {
    log('服务 15s 内没起来，日志尾部：');
    try { log(fs.readFileSync(path.join(TMP, 'server.log'), 'utf8').split('\n').slice(-20).join('\n')); } catch { }
    cleanup();
    process.exit(1);
  }
  await sleep(300);

  // 起无头 Edge（必须走 PowerShell；MSYS 直接 launch 会立即退出）
  const ps = [
    "$ErrorActionPreference='Stop'",
    `$p = Start-Process -FilePath '${EDGE_EXE}' -ArgumentList '--headless=new','--disable-gpu','--no-first-run','--no-default-browser-check','--disable-extensions','--remote-debugging-port=${CDP}','--user-data-dir=${EDGE_PROFILE}','http://127.0.0.1:${PORT}/' -PassThru`,
    '$p.Id',
  ].join('; ');
  const psr = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', ps], { encoding: 'utf8', windowsHide: true, timeout: 30000 });
  edgePid = Number((psr.stdout || '').trim().split(/\s+/).pop()) || 0;
  if (!edgePid) {
    console.error('PowerShell 没返回 Edge PID：', (psr.stderr || psr.stdout || '').slice(0, 500));
    cleanup();
    process.exit(1);
  }
  log(`Edge pid=${edgePid}，profile ${EDGE_PROFILE}`);
  if (!(await waitHttp(`http://127.0.0.1:${CDP}/json/version`, 25000))) {
    console.error('Edge CDP 25s 内没起来');
    cleanup();
    process.exit(1);
  }
  edgeTree = edgePids().filter((p) => p !== edgePid);

  const results = [];
  for (const [g, file, name] of selected) {
    log(`\n──────── ${name} ────────`);
    try { resetData(g); } catch (e) { log('夹具写入失败：' + e.message); results.push({ g, name, pass: 0, total: 0, dur: '0.0', ok: false }); continue; }
    results.push(await runGroup(g, file, name, server.pid));
  }

  const t = results.reduce((a, b) => a + Number(b.dur), 0);
  log('\n================ 汇总 ================');
  for (const r of results) log(`${r.name.padEnd(10, ' ')} ${r.pass}/${r.total}  ${r.ok ? 'PASS' : 'FAIL'}  ${r.dur}s`);
  const passGroups = results.filter((r) => r.ok).length;
  const passCases = results.reduce((a, b) => a + b.pass, 0);
  const totalCases = results.reduce((a, b) => a + b.total, 0);
  log(`组 ${passGroups}/${results.length} 全绿；断言 ${passCases}/${totalCases}；累计 ${t.toFixed(1)}s`);

  if (keep) {
    log(`--keep：保留现场。server pid=${server.pid}，Edge 根 pid=${edgePid}，Edge 子 pid=${edgeTree.join(',') || '无'}`);
    log(`  手工收尾：taskkill /PID ${edgePid} /T /F  然后  taskkill /PID ${server.pid} /T /F`);
    // 留住 server 的同时让本进程能退出（否则子进程句柄会把 run.mjs 挂住）
    server.unref();
  } else {
    cleanup();
    const portGone = await waitPortClosed(PORT);
    const cdpGone = await waitPortClosed(CDP);
    log(`端口释放：${PORT}=${portGone ? '已释放' : '仍占用'}  ${CDP}=${cdpGone ? '已释放' : '仍占用'}`);
    if (!portGone || !cdpGone) process.exitCode = 1;
  }
  if (passGroups !== results.length) process.exitCode = 1;
}

main().catch((e) => {
  console.error(e && e.stack || e);
  process.exit(1);
});
