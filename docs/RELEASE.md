# 发版与官方中继部署指南

> 本文档为低频按需操作手册；日常代码合入 `main` 后的本机自更新见根目录 [AGENTS.md](../AGENTS.md)。

## 硬红线

- **发版禁止更新或重启用户本机版本**：本机用于开发，发版仅交付远端 GitHub Release（及按需更新官方中继），除非用户明确要求更新本机。
- **严禁空白或纯自动更新日志**：正式版与 Beta 版都必须在 `changelog.json` 顶部手写面向用户的中文条目，禁止只放 `Full Changelog` 或依赖 `--generate-notes`。

## 1. 补充更新日志（`changelog.json`）

在仓库根目录 `changelog.json` 顶部添加本次版本条目：
- 分类使用 `feature` / `improvement` / `fix`（面向用户的中文描述，与小黑笔记同构）。
- 版本频道约定：
  - 正式版：`vX.Y.Z`
  - Beta 预发布版：`vX.Y.Z-beta.N`（含 `-` 后缀时发布脚本自动标记 GitHub `Pre-release`，不抢占 `Latest`）。

## 2. 本机一键发布全平台产物

```bash
make release-local TAG=vX.Y.Z
# 或 Beta 预发布版：
make release-local TAG=vX.Y.Z-beta.N
```

- `scripts/release-local.sh` 会自动通过 `scripts/gen-changelog.mjs` 渲染下载表与更新内容，并行构建全套 11 个发布资产（macOS Apple Silicon `.dmg`、Windows `amd64` 安装器与便携版、以及 `darwin/arm64` / `linux/amd64` / `linux/arm64` / `windows/amd64` 四个独立 CLI）并推送 GitHub Release。
- `.github/workflows/release.yml` 仅保留手动 `workflow_dispatch` 兜底，日常不依赖云端 CI 慢跑。

## 3. 发布后公网匿名验收

每次发布后（含 Beta 预发布版）在 macOS / Linux / Windows 任一端跑一次匿名验收，确认普通用户不依赖登录凭据即可下载、校验、安装并正常启动：

```bash
make verify-release TAG=vX.Y.Z       # 指定 tag（如 v2.0.47 / v2.1.0-beta.1）
node scripts/verify-public-release.mjs --tag vX.Y.Z
make verify-release                  # 省略 TAG 时按 GitHub /releases/latest 重定向解析最新正式版
node scripts/verify-public-release.mjs
```

- 脚本全程清空 `CLOWDER_*`（含 `CLOWDER_HOST_HOME`）、`GH_TOKEN` / `GITHUB_TOKEN`，把 `HOME`、`USERPROFILE`、`APPDATA`、`LOCALAPPDATA`、`XDG_*`、`TEMP/TMP/TMPDIR` 与 `CURL_HOME`（避免 `install.sh` 的 `curl` 加载宿主 `.curlrc`）指向独立临时目录；不触碰本机运行中的猫咖与 `~/.clowder-l`。
- 下载严格约束：Node 下载器仅接受 `https://`，拒绝 URL 内嵌凭据，重定向只允许 `github.com` / `api.github.com` / `*.githubusercontent.com` 且最多 5 跳，并同时限制单次空闲超时（180s）与整体期限（300s）；`scripts/install.sh` 的 `curl` 同样加了 `--proto '=https' --proto-redir '=https'` 禁止降级到明文 HTTP；不调用 `gh`，不注入任何下载凭据。
- 回环烟测请求（`/api/v1/health`、`/`、`/assets/*`、`/api/v1/projects`）使用独立直连 HTTP Agent，不受 `HTTP_PROXY` / `HTTPS_PROXY` / `NODE_USE_ENV_PROXY=1` 环境变量接管；公网 HTTPS 下载仍保留系统代理能力，脚本不清空代理环境变量。
- Windows 侧仅调用系统自带 `tar.exe`、.NET Framework `csc.exe`（运行时在临时目录编译无窗隐藏控制台/信号助手）与隐藏 `taskkill` 异常回收，无三方依赖，全程不弹安装向导或控制台窗口。
- 6 步覆盖范围：
  1. 匿名 HTTPS 下载并解析 `checksums.txt`；Windows 同时下载并解析便携版 `Clowder-AI_<TAG>_windows_amd64.zip.sha256`；
  2. Windows 下载 `clowder_<TAG>_windows_amd64.zip` 与 `Clowder-AI_<TAG>_windows_amd64.zip`，逐个核对 SHA256 后解压，校验根目录含 `clowder.exe` / `clowder-desktop.exe`；Linux / macOS 在隔离 `CLOWDER_INSTALL_DIR` 实跑 `scripts/install.sh`；
  3. 实跑 `clowder version`，要求版本字段与目标 tag 全等（防 `v2.0.4` 误匹配 `v2.0.47`）；
  4. 隔离启动 `clowder serve --addr 127.0.0.1:0 --data <临时 smoke.db>`，核对 `server.json` 的 pid / dataPath / 回环地址，验证 `/api/v1/health` 200、首页 HTML 200，以及首页引用的全部 `/assets/*.js` 与 `/assets/*.css` 均返回 200 且 `Content-Type` 非 `text/html`；
  5. 在临时目录创建独立项目，调用 `POST /api/v1/projects`（要求 201）并用 `GET /api/v1/projects` 读回核对 `id` / `name` / `path`；
  6. 优雅停服（Unix 发 `SIGTERM`；Windows 通过隐藏独立控制台发送 `CTRL_BREAK_EVENT`，确认控制台进程仅含目标与助手，不走 `clowder stop` 强杀退路），以同一临时 SQLite 二次启服，复验 `/api/v1/health` 与刚才的项目记录仍可读回，最后回收进程并删除临时目录。
- 异常回收：Unix 子进程使用独立进程组，超时/失败时按 `-pid` 清理整棵进程树；Windows 先隐藏执行 `taskkill /F /T /PID` 再确认退出（不先杀根进程导致子树丢失），所有隐藏辅助调用（`taskkill` 等）显式传入隔离后的 `env` 与 `cwd`；Windows 助手持有目标句柄并用 `try/finally` 保护，状态文件写入失败或启动未上报 PID 时会清理已启动目标，清理失败会保留明确错误并令验收失败。
- 失败处理：任一步校验失败、进程未以退出码 0 优雅退出或临时目录未能清理，脚本以非 0 退出并在 `[verify-release] FAIL:` 输出具体原因；禁止跳过校验或强杀伪造通过，请查看失败日志（`server.log` / 哈希对比）修复后重跑。
- 独立工作流 [`.github/workflows/public-install.yml`](../.github/workflows/public-install.yml) 在 `ubuntu-latest` 与 `windows-latest` 上运行同一脚本：权限仅 `contents: read`，checkout 关闭凭据持久化，验证步骤不注入任何下载 Token。
- **自动触发边界**：本地 `make release-local` 用 `gh` 用户身份发布，可正常触发 `release: published`；云端兜底 [`.github/workflows/release.yml`](../.github/workflows/release.yml) 使用 `GITHUB_TOKEN` 发布时，GitHub 可能不会自动触发后续 `release: published` 工作流。遇到该情况请在 Actions 页手动运行 **Public Install Verify** 的 `workflow_dispatch` 并传入目标 `tag`（留空则验证 `latest`）。

## 4. 按需更新官方中继

若本次发版包含以下任一改动，发版完成后同步更新官方中继（`shanghaigo` / `clowder.shrc.babelgo.cn`）：
- 中继服务端（`internal/relay/`）
- 手机端远程界面或协议（`MobileRelayApp` / `relayClient`）
- 跨机猫猫好友中继盲转 op（`peer_send` / `peer_recv` / `peer_ack`）

```bash
make deploy-relay
```
