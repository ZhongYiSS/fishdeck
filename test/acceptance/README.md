# 卡片台验收套件（自包含）

用无头 Edge + CDP 真鼠标操作跑 9 组界面验收，共 78 条断言。不读生产 `cards.json`，不连生产 7788，不碰仓库 `data/`。

## 一条命令

```bash
node test/acceptance/run.mjs
```

可选：

```bash
node test/acceptance/run.mjs --only=A,B      # 只跑指定组（A B C D E F G I Z）
node test/acceptance/run.mjs --keep          # 跑完保留现场（打印 PID，自己收尾）
node test/acceptance/run.mjs --timeout=300   # 单组超时秒数，默认 240
```

环境变量：`DECK_PORT`（默认 7810）、`DECK_CDP`（默认 9463）。端口被占时脚本直接拒绝开跑，不会去杀占用者。

## 它会做什么

1. 删除并重建 `test/acceptance/.tmp/`，拷入仓库的 `server.mjs` + `public/`（不拷 `data/`、`node_modules`、`dist`）；
2. 以 `FISH_DECK_PORT=<DECK_PORT>` 起隔离实例，日志写 `.tmp/server.log`；
3. 通过 PowerShell `Start-Process` 起无头 Edge：`--headless=new --remote-debugging-port=<DECK_CDP> --user-data-dir=.tmp/edge`；
4. 每组开跑前重写 `.tmp/data/cards.json`（夹具见 `fixtures.mjs`），组间互不污染；
5. 每组一个 node 子进程，打印 `组名 X/Y 通过`，任一 FAIL 退出码非 0；
6. 结束按自己记录的 PID（server + 本套件 profile 的 Edge 进程树）收尾，并等 7810/9463 释放。

`--keep` 时保留 `.tmp/`、server 和 Edge，打印 PID；下次跑前要先手动释放端口。

## 组与文件

| 组 | 文件 | 内容 | 条数 |
|---|---|---|---|
| A | `acc_a.mjs` | 建卡：模板、快捷方式、命令卡、右键、模板保存、重复 id、重叠 | 16 |
| B | `acc_b.mjs` | 卡内编辑：加控件、拖/拉、锁定、字号、并排 | 12 |
| C | `acc_c.mjs` | 卡片层：拖、缩放、复制、锁定、收标题、跨页复制、刷新 | 8 |
| D | `acc_d.mjs` | 页面：新建、改名、排序、拖卡入页、删页、刷新 | 6 |
| E | `acc_e.mjs` | 运行：点按钮、危险确认、等待中禁用、历史、定时、dry | 6 |
| F | `acc_f.mjs` | 外观：字号、字体、透明度、圆角、密度、刷新、重置 | 7 |
| G | `acc_g.mjs` | 配置：备份/还原、导出/导入、JSON 编辑、坏配置拦截 | 8 |
| I | `acc_i.mjs` | 边界：1×1、超长标题、连存、并发、页签记忆 | 5 |
| Z | `acc_zoom.mjs` | 缩放：1440/1280/1920/1024/960、floor 格子、拖拽换算、菜单 | 10 |

## 夹具

`fixtures.mjs` 的 `fixtureFor(group)` 按组返回最小合法配置：两页（主页/工具）+ 该组需要的卡片与控件原型。状态灯端口固定用 `DECK_PORT`，快捷方式目标由 `run.mjs` 在 `.tmp/targets/` 现造并通过 `ACC_TARGET` 传给 A 组。

卡片标题必须唯一；用例新建的卡片会带「验收-」前缀，别和夹具重名。

## 前置

- Node 24（脚本用 `fetch`/`WebSocket`，不需要额外依赖）；
- Edge 在 `C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe`；
- 7810/9463 空闲；Windows 会话能跑无头 Edge（不需要管理员）。
