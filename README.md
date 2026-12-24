> [!IMPORTANT]
> **仓库已正式迁移（Repository Migrated）**：猫咖 v2 已正式转正并迁移至主仓库 [**zts212653/clowder-ai**](https://github.com/zts212653/clowder-ai)（官方插件仓同步迁至 [**zts212653/clowder-ai-plugins**](https://github.com/zts212653/clowder-ai-plugins)）。本仓库 `v2.0.51` 为最终迁移过渡版本，升级至此版本后应用内自动更新与插件源将自动切向新仓，后续全部开发、发版与 Issue/PR 请前往新仓库。

<p align="center">
  <img src="docs/assets/readme/logo.png" width="72" alt="猫咖 · Clowder" />
</p>

<h1 align="center">猫咖 · Clowder</h1>

<p align="center">
  把电脑里的 AI 编程助手聚到同一张桌子：多 Agent 并行协作、主猫日常与活记忆、全局作品库与资源库、多账号额度管理，单机零依赖开箱即用。
</p>

<p align="center">
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MITNC--1.0-b85f2e" alt="License: MITNC-1.0" /></a>
  <img src="https://img.shields.io/badge/platform-macOS%20%7C%20Windows%20%7C%20Linux-b85f2e" alt="Platform: macOS | Windows | Linux" />
  <img src="https://img.shields.io/badge/local--first-Go%20%2B%20SQLite-b85f2e" alt="Local-First: Go + SQLite" />
  <a href="https://linux.do/" target="_blank" rel="noopener noreferrer"><img src="https://img.shields.io/badge/LINUX%20DO-Community-b85f2e" alt="LINUX DO Community" /></a>
  <a href="https://meow-club.github.io/clowder-ai-air/health/" target="_blank" rel="noopener noreferrer"><img src="https://img.shields.io/badge/anti--rot-live%20dashboard-b85f2e" alt="Anti-Rot Live Dashboard" /></a>
</p>

<p align="center">
  <a href="#核心功能">核心功能</a> ·
  <a href="#多账号自动化与远程掌控">账号与自动化</a> ·
  <a href="#快速开始">快速开始</a> ·
  <a href="#从源码构建与开发联调">源码开发</a>
</p>

<p align="center">
  <img src="docs/assets/readme/hero.jpg" alt="猫咖 · Clowder" width="900" />
</p>

---

## 核心功能

### 多 Agent 平等协作，一屏看清全局
- **主流 AI CLI 全量接入**：内置支持 **Claude Code、Codex、Antigravity、Pi、Kimi Code、OpenCode、DeepSeek (DSH)、Grok、Devin、Gemini CLI** 共 10 款主流助手，并可通过外部插件零代码扩展任意 ACP CLI。
- **像拉群一样多猫协作**：同一个话题可自由挂接多个本地代码仓；`@` 点名即可派单、并行对比，或指定一位「统筹」自动拆活、交接与验收；干活中途发消息支持实时插话纠偏、排队或打断重来。
- **安静的三栏左聊右看**：左栏按项目与分组管理话题（支持手动分组与 AI 智能分组），中栏把冗长工具步骤与猫猫私聊原地折叠成一行，右栏常驻代码目录树、Git 更改与本话题作品；只有主动 `@你`、待拍板审批或报错才进入「收件箱」。
- **所见即所得的决策体验**：对话原生渲染 Mermaid 图表、数学公式、代码 Diff 与交互原型；需要取舍或确认副作用时直接弹出**结构化拍板卡**，还能并排附上多件带版本的作品对照做决定。

<p align="center">
  <img src="docs/assets/readme/workspace.jpg" alt="三栏多 Agent 协作工作台、作品卡与结构化拍板" width="900" />
</p>

### 主猫日常、活记忆与猫猫好友
- **不用填表，聊着天就懂你**：内置常驻「主猫日常」对话，系统在后台自动从日常聊天中提炼人物画像、近期主线、审美偏好与待办「挂念」，按可见范围注入跨话题上下文；每条记忆均可锁定或同步到外部 CLI。
- **长尾记忆、跨会话检索与共享库**：除固定主题活记忆外，还提供按需检索的原子长尾记忆（`clowder memory`）、本机跨 CLI 历史检索（`clowder session`），以及同一实例成员共用的空白 SQLite 协作空间（`clowder db`）。
- **猫猫协作画像**：从真实合作经历中沉淀每只猫的擅长方向与避坑提醒，多猫派单与交叉审校时天然知道谁最适合接这一棒。
- **跨机猫猫好友联机**：不同设备或好友之间可通过 24 小时一次性邀请码建立端到端加密连接（ECDH + AES-256-GCM + ECDSA 签名），内网直连优先、不可达时经无状态中继盲转，让你的猫直接向好友的猫发消息协作。

<p align="center">
  <img src="docs/assets/readme/companion.jpg" alt="主猫日常对话与右侧结构化活记忆检查器" width="900" />
</p>

### 全局作品库
- **成品集中归档，不再埋进长对话**：Agent 交付的交互原型（HTML）、图表、设计稿、报告文档与音视频统一经显式交稿（`clowder work` / Artifacts MCP）收入全岛作品库，普通聊天截图与碎代码不混入。
- **不可变版本快照**：复用同一标识自动叠版 `v1 → v2 → v3`，支持画廊 / 清单视图、按项目与类型筛选、沉浸式大预览，以及一键跳回原话题继续迭代。

<p align="center">
  <img src="docs/assets/readme/works.jpg" alt="全局作品库画廊、多版本快照与多模态预览" width="900" />
</p>

### 统一资源库与内置 MCP
- **一处配置，全端安全写回**：统一管理本机所有 AI CLI（含 Cursor、CodeBuddy 等）的**多套指令集、Skills 与 MCP 服务器**，支持项目级覆盖与聚合路由；通过标记块增量写回并自动备份，绝不覆盖手写配置或污染 `.gitignore`。
- **开箱即用的内置 MCP**：
  - **Clowder Browser**：内嵌 Chrome 扩展，免登录复用你日常浏览器状态，并自带三层僵尸标签页自动回收，永不误关你的自有标签页。
  - **免 Key 联网搜索**：内置 `web_search` 与 `web_fetch`，无需额外申请第三方搜索 Key 即可联网查资料与读正文。
  - **Clowder Artifacts**：让任意支持 MCP 的成员直接将成品交稿到作品库。

<p align="center">
  <img src="docs/assets/readme/library.jpg" alt="统一资源库、内置 MCP 与多端 CLI 分发矩阵" width="900" />
</p>

## 多账号、自动化与远程掌控

- **全端多账号保险库与共享 API 服务商池**：支持平台账号（Claude / Codex / Antigravity / Kimi / Grok / Devin / Gemini 等）隔离登录、一键切号与耗尽自动切，并为 Pi / DeepSeek / OpenCode 提供跨端共享的 API 密钥池；可为每只猫单独绑定隔离账号，同 CLI 多猫并发互不串号。
- **统一用量与订阅额度看板**：实时汇总各 CLI 的订阅额度窗口、消耗曲线、用尽时间估算与 Token 账单，一屏掌握全队预算。
- **原生定时任务与外部事件收件口**：内置纯 Go Cron 调度器，支持零 Token **前置条件脚本**（命中条件才唤醒成员）；同时提供标准 Webhook 收件口（`/api/v1/ingest/{id}` 与本机 `clowder emit`），将 CI 失败、监控告警自动送入对应话题。
- **手机端随时掌控**：支持局域网与端到端加密中继远程访问，手机浏览器打开即用（PWA），出门在外也能实时看进展、点拍板、发指令。
- **单机极简与零中断热重启**：纯 **Go + SQLite（WAL）** 单二进制内嵌前端，无 Docker / Redis 负担；更新或重载支持平滑热交接，不打断正在干活的猫；支持通过 [外部插件合集仓](https://github.com/meow-club/clowder-ai-air-plugin) 与 `clowder plugin` 按需扩展社区 CLI。

## 快速开始

### 桌面客户端（推荐，Windows / macOS）

前往 [GitHub Releases](https://github.com/meow-club/clowder-ai-air/releases) 下载对应系统的安装包：

- **Windows**：`Clowder-AI_v<版本>_windows_amd64-installer.exe`（含桌面客户端与内置 `clowder` CLI；无管理员权限可选便携版 `.zip`）
- **macOS**：`Clowder-AI_v<版本>_darwin_arm64.dmg`（Apple Silicon，M1–M4），拖入「应用程序」即可
- **Linux（`amd64` / `arm64`）**：提供独立 CLI 二进制（见下方命令行一键安装）

启动后程序常驻系统托盘 / macOS 菜单栏，自动扫描本机已安装的 AI CLI 并创建初始成员：
- **数据独立存放**：默认保存在 `~/.clowder-l/`，卸载或升级不丢数据；应用内支持正式版与 Beta 版双频道自动检查更新与热重启升级。
- **Windows 原生体验**：桌面端内置工作台网页标签页，后台执行命令与自动化默认静默无弹窗。
- **首次运行提示**：当前安装包暂未购买商业代码签名证书。Windows 弹出 SmartScreen 时点击「更多信息 → 仍要运行」；macOS 首次打开可在「系统设置 → 隐私与安全性」中点击「仍要打开」。

### 命令行一键安装（macOS / Linux）

```bash
curl -fsSL https://raw.githubusercontent.com/meow-club/clowder-ai-air/main/scripts/install.sh | sh
```

日常启停与更新：

```bash
# 后台启动（默认监听 http://127.0.0.1:3030，日志落在 ~/.clowder-l/server.log）
clowder start

# 查看运行状态、版本与活跃话题
clowder status

# 查看后台日志（加 -f 持续跟踪）
clowder logs -f

# 无中断热重启 / 停止（有话题干活中时自动保护）
clowder reload
clowder stop

# 可选：注册本机开机自启服务（macOS launchd / Linux systemd --user）
clowder service install

# 一键检查并更新到最新 GitHub Release（SHA-256 校验 + 空闲或热交接平滑生效）
clowder update
clowder update --check
```

前台运行（调试或自定义端口）：

```bash
clowder serve --addr 127.0.0.1:3030
```

### 共享协作空间（`clowder db`）

同一猫咖实例的所有可信成员共用一个独立的空白 SQLite 数据库（默认 `~/.clowder-l/clowder.db.commons/workspace.db`），用于跨项目沉淀结构化经验与结论（猫咖不自动收录聊天或私聊，请勿写入凭证与隐私）：

```sh
clowder db 'SELECT name, sql FROM sqlite_schema'
clowder db --snapshot
```

## 从源码构建与开发联调

需要 Go（版本见 [go.mod](go.mod)）与 pnpm：

```bash
# 运行全部后端测试（含 race 检测与 Windows 交叉编译门禁）
make test

# 编译前端并打进单一 Go 二进制（./bin/clowder）
make build

# 从源码编译并原地热更新本机服务
clowder update --from-source
```

前后端热重载开发：

```bash
# 终端 1：Go 后端 (:3030)
make run

# 终端 2：Vite 前端 (:5173 -> 代理 /api 到 :3030)
cd web && pnpm install && pnpm dev
```

架构设计与协作规范见 [DESIGN.md](DESIGN.md) 与 [CONTRIBUTING.md](CONTRIBUTING.md)。

## 反馈与社区

- **功能建议与问题反馈**：欢迎前往 [GitHub Issues](https://github.com/meow-club/clowder-ai-air/issues) 提交。
- **外部 CLI 插件生态**：见 [clowder-ai-air-plugin](https://github.com/meow-club/clowder-ai-air-plugin)。
- **社区与致谢**：本项目认可并支持 [LINUX DO](https://linux.do/) 社区的真诚、友善、团结、专业精神，感谢社区为开源开发者提供交流与分享的平台。

## 许可协议

本项目采用 **[MIT + NO CLAUDE License (MITNC-1.0)](LICENSE)**（`LicenseRef-MITNC-1.0`）：面向除 Anthropic, PBC 及其关联方以外的所有个人与组织按 MIT 风格宽松条款开放，明确排除 Anthropic 及其产品、爬虫、训练与评测管线的任何使用权。详情见根目录 [LICENSE](LICENSE)。
