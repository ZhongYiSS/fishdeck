# FishDeck · 卡片台

把本机上那些「要开一个窗口、敲一条命令、等它起没起来」的小事，收进一页卡片里。

一张卡＝一个脚本或命令：带状态灯、开关、滑杆、表单、日志，点一下就执行；20 列网格自由排版，可以拖、可以调大小、可以多页。整个东西只有一个 `server.mjs` + 几个静态文件，**核心零依赖**，只用 Node 自带的 http 模块。

A local, card-based launcher for Windows. One card per script: status lights, toggles, sliders, forms and logs. No build step, no runtime dependencies.

![screenshot](docs/screenshot.png)

## 它解决什么

- 一堆 `.bat` / `.ps1` 散在各处，双击窗口闪一下就没了，也不知道到底起没起来；
- 服务要盯端口，却得开终端敲 `netstat`；
- 想给某个工具加个「音量」「画质」参数，就得再写一层界面。

FishDeck 的做法：**卡片就是配置文件**。执行什么、探测哪个端口、有几个参数，全写在 `data/cards.json` 里，界面上拖一拖就能改。

## 快速开始

1. 装 [Node.js](https://nodejs.org/) **20 或更新**（开发时用 24）；
2. 下载仓库，双击 `启动.bat`（等价于 `node server.mjs`）；
3. 浏览器打开 <http://127.0.0.1:7788>；
4. 第一次是空板：把 `examples/cards.example.json` 复制成 `data/cards.json`，或者直接在页面上右键「添加卡片」。

> 只绑 `127.0.0.1`，不对外。想改端口：`set FISH_DECK_PORT=8899` 再启动。

### 桌面壳（可选）

想有个托盘图标、关窗只收进托盘，而不是开浏览器：

```bat
cd desktop
npm install
npm start
```

桌面壳是 Electron（MIT）。打包 exe 需要自己接 electron-builder，仓库里没有放打包产物。

## 卡片能放什么

| 控件 | 干什么 | 关键字段 |
|---|---|---|
| `status` | 状态灯，定时探端口 / HTTP / 进程 / 文件 | `probe: {kind:'port'\|'http'\|'proc'\|'file', ...}`、`interval` |
| `toggle` | 开关，开跑一份动作、关跑另一份 | `on`、`off`、`onLabel`、`offLabel`、`confirm` |
| `button` | 一个按钮 | `label`、`run` |
| `buttons` | 一排按钮 | `items: [{label, run}]` |
| `radio` | 单选（改了值就提交） | `options: [{label, value}]`、`run` |
| `slider` | 滑杆，松手提交 | `min` `max` `step` `value`、`run`（用 `{{value}}`） |
| `form` | 多字段表单 | `fields: [{name,label,default}]`、`run` |
| `text` | 单行输入 | `placeholder`、`run`（用 `{{text}}`） |
| `log` | 这张卡最近的执行记录 | `lines`、`interval` |
| `shortcuts` | 一组「打开某某」 | `items: [{label,target}]` |
| `divider` | 分隔标题 | `label` |

动作（`run`）支持五种：

```jsonc
{ "kind": "ps",  "script": "scripts/x.ps1", "args": ["-Action", "start"], "timeout": 60000 }
{ "kind": "py",  "script": "tools/x.py", "args": [] }
{ "kind": "exe", "cmd": "C:\\Tools\\x.exe", "args": [] }
{ "kind": "cmd", "line": "dir /b" }
{ "kind": "open", "target": "C:\\Users\\me\\Desktop" }
{ "kind": "http", "method": "POST", "url": "http://127.0.0.1:9000/job", "body": "{\"n\":1}" }
```

`{{字段名}}` 会替换成表单/滑杆/输入框的值。脚本输出会原样回显，卡片脚注显示最后一行。

### 布局

- 一整页 **20 列**网格，`gx/gy/gw/gh` 是格子坐标；
- 预设尺寸：`1×1`（纯按钮卡会把标题并进按钮）、`2×2`、`3×2`、整行；
- 卡片内部还有一套 **12 列 × 26px** 的子网格，控件可以拖、可以拉，独立于外面的大网格；
- 右键空白处 = 加卡片 / 整理布局 / 网格参考线；右键卡片 = 尺寸、复制、锁位置、执行历史。

## 数据在哪

```
data/
  cards.json      # 你的页面与卡片（唯一的配置源）
  cards/          # 每张卡自己的小文件夹（卡片文件…）
  backups/        # 每次保存前的自动备份，留 30 份
  logs/           # 执行日志
  bg/ icons/      # 背景图、快捷方式图标缓存
```

`data/` 已在 `.gitignore` 里——它是你的隐私，别提交。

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
- 快捷方式图标靠 `System.Drawing` 提，Linux/macOS 上没有等价实现。

## 许可

[MIT](LICENSE) © 2026 ZhongYiSS

界面文案、交互设计和这一版代码由 **钟汐儿（AI 协作）** 一起写出来。
