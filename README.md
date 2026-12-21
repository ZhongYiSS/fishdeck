# FishDeck · 卡片台

把常开的脚本、服务和网页，收进一块本地卡片面板。

**Windows 便携版，解压即用，不用装 Node。** 一张卡可以是状态灯、一键动作、多步任务、产物列表或网页视图；20 列网格自由拖动、缩放、多页，所有约定都写在本机的一个 JSON 里。

[![latest release](https://img.shields.io/github/v/release/ZhongYiSS/fishdeck)](https://github.com/ZhongYiSS/fishdeck/releases/latest)
[![license](https://img.shields.io/github/license/ZhongYiSS/fishdeck)](LICENSE)

## 下载

**[Windows 便携版 v0.3.0（zip，约 138 MB）](https://github.com/ZhongYiSS/fishdeck/releases/download/v0.3.0/fishdeck-0.3.0-portable-win64.zip)** · [全部版本与更新说明](https://github.com/ZhongYiSS/fishdeck/releases)

1. 解压到任意目录；
2. 双击 `卡片台.exe`，窗口自动打开并常驻托盘；
3. 不用另外安装 Node.js 或浏览器，Electron 运行时已经打包；
4. 首次打开自带默认卡片（3 页 12 张）；数据都存在 `app\data\`，整个文件夹可以搬走。

![screenshot](docs/screenshot.png)

## 能做什么

- **状态面板**：定时探测端口 / HTTP / 进程 / 文件 / Windows 服务 / 脚本，状态灯一眼看清；
- **一键动作**：按钮、开关、滑杆、输入框、表单，可绑 PowerShell / Python / exe / cmd / HTTP；支持定时、误操作确认和并发执行；
- **多步任务**：步骤可暂停接管、继续、跳过、重试、临时加一步；步骤产物（文件 / 文本 / 链接）可预览、保存、传给下一步；
- **网页与视图**：网页标签页、整页缩放、可视化框选取景、独立窗口；文本 / 图片 / 视频通用视图；
- **开箱自带 12 张默认卡片、3 页**：开始、功能演示、工具；卡片和参数都能在界面里拖拽编辑；
- **本地优先**：核心只用 Node 标准库，零第三方依赖；服务只监听 `127.0.0.1`，数据和配置都在本机 `data/`。

A local, card-based launcher for Windows. Cards for scripts, multi-step tasks, artifacts, status probes and embedded web views. The portable release is extract-and-run (Electron runtime bundled, no Node install required).

## 从源码运行

1. 装 [Node.js](https://nodejs.org/) **20 或更新**；
2. 下载仓库，双击 `启动.bat`（等价于 `node server.mjs`）；
3. 浏览器打开 <http://127.0.0.1:7788>；
4. 仓库自带 `data/cards.json`（12 张默认卡片，3 页）；也可以覆盖成 `examples/cards.example.json`，或在页面上右键「添加卡片」。

> 只绑 `127.0.0.1`，不对外。想改端口：`set FISH_DECK_PORT=8899` 再启动。

### 桌面壳（从源码）

想自己起 Electron 桌面包（托盘、独立窗口、桌面通知）：

```bat
cd desktop
npm install
npm start
```

发布页的便携包已经包含 Electron 运行时和 `app\`；源码仓库里不放 138 MB 的二进制，直接从 [Releases](https://github.com/ZhongYiSS/fishdeck/releases/latest) 下载即可。

## 卡片能放什么

| 控件 | 干什么 | 关键字段 |
|---|---|---|
| `status` | 状态灯，定时探端口 / HTTP / 进程 / 文件 / Windows 服务 / 脚本 | `probe: {kind:'port'\|'http'\|'proc'\|'file'\|'service'\|'script', ...}`、`interval`（2–60 秒） |
| `ports` | 一组端口状态灯 | `ports` 数组、`interval` |
| `toggle` | 开关，开跑一份动作、关跑另一份 | `on`、`off`、`onLabel`、`offLabel`、`confirm` |
| `button` | 一个按钮 | `label`、`run` |
| `buttons` | 一排按钮 | `items: [{label, run}]` |
| `radio` | 单选（改了值就提交） | `options: [{label, value}]`、`run` |
| `slider` | 滑杆，松手提交 | `min` `max` `step` `value`、`run`（用 `{{value}}`） |
| `form` | 多字段表单；`useCardInputs:true` 时使用卡片级共享 `inputs` | `fields: [{name,label,default}]`、`run` |
| `text` | 单行输入 | `placeholder`、`run`（用 `{{text}}`） |
| `log` | 这张卡最近的执行记录 | `lines`、`interval` |
| `shortcuts` | 一组「打开某某」 | `items: [{label,target}]` |
| `image` / `video` | 图片 / 视频 | `sources`、`random`；视频 `source` |
| `weather` | 天气 | `city` |
| `web` | 独立网页控件（兼容旧写法，新卡片建议用 `view`） | `url`、`viewportW/H`、`cropX/Y/W/H`、`fit` |
| `view` | 通用视图：`web` / `image` / `video` / `text` | `view`、`url`/`sources`/`source`/`text`，支持标签页与取景 |
| `divider` | 分隔标题 | `label` |

动作（`run`）支持：

```jsonc
{ "kind": "ps",  "script": "scripts/x.ps1", "args": ["-Action", "start"], "timeout": 60000 }
{ "kind": "py",  "script": "tools/x.py", "args": [] }
{ "kind": "exe", "cmd": "C:\\Tools\\x.exe", "args": [] }
{ "kind": "cmd", "line": "dir /b" }
{ "kind": "open", "target": "C:\\Users\\me\\Desktop" }
{ "kind": "http", "method": "POST", "url": "http://127.0.0.1:9000/job", "body": "{\"n\":1}" }
```

`{{字段名}}` 会替换成表单/滑杆/输入框的值。脚本输出会原样回显，卡片脚注显示最后一行。

**多步任务**：`run: { kind: 'task', steps: [...] }`。每一步可以是 `ps` / `py` / `exe` / `cmd` / `open` / `http` / `poll`；`manual: true` 会停在该步等你在任务弹窗里确认、改参或跳过。步骤 stdout 返回的 JSON 可带 `data` 和 `artifacts`（文件路径、url、data URL 或 `content`），任务弹窗会收集产物并支持预览、保存、保存到目录、接着填下一步。步骤 id 重复会报错，用 `{{steps.<id>.stdout}}`、`{{steps.<id>.artifacts[0].path}}` 等引用前一步结果。

**卡片共享参数**：卡片上写 `inputs: [{name,label,type,default}]`，控件表单 `useCardInputs: true` 就能共用；支持 text/textarea/number/select/checkbox/radio/file/folder，模板里用 `{{name}}`。

### 几个省事的小功能

- **搜索**：右上角输入框（或 `Ctrl+F`）跨页搜卡片标题和按钮文字；别的页有命中会单独列出，回车直接跳到那张卡。
- **整窗缩放**：界面按窗口大小等比缩放（0.7–1.2 倍），字和卡片一起变；缩到 0.7 就不再小，改出滚动条。右键空白处可切窗口尺寸（1280×720 / 1440×900 / 1920×1080 / 4K / 全屏，桌面版）。
- **记住上次填的值**：滑杆、输入框、表单字段填过就记住（存在浏览器 localStorage），刷新页面不丢；控件右键有「忘掉上次填的值」。
- **定时跑**：卡片右键「定时…」，填 `30m`（每 30 分钟）、`1h`、`21:30`（每天）或秒数，留空关闭。到点由服务端执行，卡片左边会出现一道高亮条。标了 `danger` 的动作**不会**被定时执行。
- **误操作保护**：`danger` 动作在前端会先弹确认；服务端还会再要一次 `confirm`（见下面 API）。
- **备份策略**：每次保存前的自动备份，**每天留最新一份 + 最近 12 份操作**，不会因为反复点开关把历史冲掉。
- **并发执行**：不同卡片、同一张卡的不同按钮各自独立，最多 4 个动作同时跑；同一个按钮在跑完前只算一次，不会越点越多。
- **跑完提醒**：动作超过 5 秒或失败时弹桌面通知（桌面版），卡片编辑器里可以单独关。
- **刷新还原**：网页刷新后，仍在跑的动作会恢复显示，跑完的结果也能在结果窗里翻。
- **结果模式**：卡片和按钮可设 `resultMode: "inline" | "popup" | "none"`（不显示）。`none` 仍能在执行历史里查到。
- **网页视图**：`view:web` 支持标签页、整页缩放和「放大取景」——在灯箱里框选区域并保存 `cropX/Y/W/H`、`fit`。Logo/外链按钮可弹到卡片内标签页或独立 Electron 窗口（同一份登录状态）；放大灯箱里有刷新按钮。
- **任务与产物**：多步任务自动持久化到 `data/runs/`，重启后可恢复；支持暂停接管、跳过、重试、临时加一步、运行历史、导出。产物可从弹窗保存/打开目录。
- **配置自动备份**：每次保存 `cards.json` 前自动备份到 `data/backups/`。

### 布局

- 一整页 **20 列**网格，`gx/gy/gw/gh` 是格子坐标；
- 预设尺寸：`1×1`（纯按钮卡会把标题并进按钮）、`2×2`、`3×2`、整行；
- 卡片内部还有一套 **12 列 × 26px** 的子网格，控件可以拖、可以拉，独立于外面的大网格；
- 右键空白处 = 加卡片 / 整理布局 / 网格参考线；右键卡片 = 尺寸、复制、锁位置、执行历史。

## 数据在哪

```
data/
  cards.json      # 你的页面与卡片（唯一的配置源；仓库自带默认模板，改动后是你自己的）
  cards/          # 每张卡自己的小文件夹（卡片文件…）
  backups/        # 每次保存前的自动备份：每天留最新一份 + 最近 12 份
  logs/           # 执行日志
  bg/ icons/      # 背景图、快捷方式图标缓存
```

`.gitignore` 忽略 `data/*`，只保留仓库自带的 `data/cards.json` 默认模板；运行产生的 `cards/`、`backups/`、`runs/`、`logs/`、`bg/` 等是你的隐私，不会提交。

## HTTP API

服务只在 `127.0.0.1:7788`，接口主要给本机、给卡片台自己的前端用。

| 方法 | 路径 | 作用 |
| --- | --- | --- |
| GET | `/api/config` | 读整份卡片配置 |
| PUT | `/api/config` | 覆盖保存（写前自动备份到 `data/backups/`：每天留最新一份 + 最近 12 份） |
| POST | `/api/run` | 跑一个动作，写法见下 |
| GET | `/api/probe?kind=port&port=8080` | 探单个端口 |
| GET | `/api/probe?kind=port&ports=8080,3000,5000` | 一次探多个，回 `{results:{<端口>:{up,value,pid,ms}}}` |
| GET | `/api/cardlogs?card=<卡片 id>&n=20` | 某张卡的执行历史（`card` 与 `cardId` 都认） |
| POST | `/api/reveal` | `{"path":"…"}` 在资源管理器里打开，文件会选中它 |
| GET | `/api/schedule` | 定了时的卡片：下次什么时候跑、上次成没成 |
| GET | `/api/version` | 服务版本；桌面壳用它判断要不要重启服务 |
| GET/PUT | `/api/templates` | 任务模板列表 / 保存 |
| GET/POST | `/api/runs`、`/api/runs/<id>` | 任务运行列表 / 单个任务状态（含步骤与产物） |
| POST | `/api/runs/<id>/{continue,skip,cancel,retry}` | 任务暂停后继续、跳过当前步、取消、重试失败步 |
| GET/POST | `/api/export`、`/api/import` | 导出 / 导入整份卡片配置 |
| GET | `/api/backups`、`POST /api/restore` | 配置备份列表 / 恢复备份 |
| GET | `/api/summary` | 卡片与运行状态摘要（给监控/仪表盘用） |

### POST /api/run

三种写法，越往后越省事：

```jsonc
// 1) 贴整段 run 定义（最原始）
{"run": {"kind": "ps", "script": "scripts/hello.ps1", "args": ["-Name", "你"]}, "values": {}}

// 2) 只给卡片 id：这张卡里只有一个动作时，直接跑
{"cardId": "demo_script"}

// 3) 卡片 id + 按钮文字（重名时用 index）
{"cardId": "demo_script", "label": "打个招呼"}
```

- `dryRun: true`（或 `dry: true`）：**只解析不执行**，回 `{"ok":true,"dry":true,"command":"…"}`，先看清会跑什么；
- 动作里写了 `"danger": true`（重启服务这种），还要带 `"confirm": true` 才执行，否则回 **409** 和待执行的命令。
  这两条是**防手滑**，不是安全边界——能改 `cards.json` 的人本来就能改这两个字段。

## 安全

- 默认只监听 `127.0.0.1`，**没有任何鉴权**；
- `/api/run` 能在本机执行任意命令——**这就是它的用途**，所以：不要把它绑到 `0.0.0.0`、不要套到公网/内网穿透后面、不要在多人共享的机器上跑；
- 背景图、卡片配置都是本地文件，不上传任何地方。

## 开发

```bat
npm start          :: 起服务（改前端后点右上 ↻ 重新加载）
npm test           :: 跑编辑器的单元测试
```

目录：

```
server.mjs        服务端（原生 http；/api/config /api/run /api/probe …）
public/           前端：index.html + style.css + app.js + editor.js（原生 JS，无框架）
desktop/          Electron 桌面壳（可选）
scripts/          示例动作脚本
examples/         示例 cards.json
test/             单元测试
```

## 已知限制

- 只在 Windows 上测过（动作脚本用 PowerShell / cmd）；
- 单用户、无鉴权，见上面的安全一节；
- 快捷方式图标靠 `System.Drawing` 提，Linux/macOS 上没有等价实现；
- 桌面通知和开机自启只在桌面版（Electron 壳）里有，纯网页模式没有。
- 浏览器里跨站 iframe 可能限制第三方登录态；需要登录的站点用「独立窗口」或系统浏览器打开。
- 网页视图默认加载 https 页面，不提供账号密码等凭据存储；数据只存本机。

## 桌面版（Windows 便携包）

不想装 Node？到 [Releases](https://github.com/ZhongYiSS/fishdeck/releases) 下 `fishdeck-<版本>-portable-win64.zip`，解压任意目录，双击 `卡片台.exe` 即可——运行时、界面、示例脚本都在包里，卡片与日志写在包内 `app\data\`，整个文件夹搬走数据跟着走。

包内结构：

```
卡片台.exe                桌面壳（Electron 运行时，不用另装 Node）
resources\app\            壳代码（main.js 决定去哪找 app\ 目录）
app\server.mjs            本地服务（零第三方依赖）
app\public\               界面
app\scripts\              示例动作脚本
app\data\                 卡片 / 日志 / 备份 / 壁纸
```

壳默认按 **exe 所在目录下的 `app\`** 找服务（开发时是仓库根目录），所以解压到哪都能跑；想指到别处可以设环境变量 `FISHDECK_DIR`。

托盘右键可以勾「开机自启（静默到托盘）」，下次登录直接进托盘；窗口大小、整窗缩放都在右键菜单里。

## 许可

[MIT](LICENSE) © 2026 ZhongYiSS

界面文案、交互设计和这一版代码由 **钟汐儿（AI 协作）** 一起写出来。
