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

- `scripts/release-local.sh` 会自动通过 `scripts/gen-changelog.mjs` 渲染下载表与更新内容，单机约 1–2 分钟产出全平台 19 个安装包/二进制产物并推送 GitHub Release。
- `.github/workflows/release.yml` 仅保留手动 `workflow_dispatch` 兜底，日常不依赖云端 CI 慢跑。

## 3. 按需更新官方中继

若本次发版包含以下任一改动，发版完成后同步更新官方中继（`shanghaigo` / `clowder.shrc.babelgo.cn`）：
- 中继服务端（`internal/relay/`）
- 手机端远程界面或协议（`MobileRelayApp` / `relayClient`）
- 跨机猫猫好友中继盲转 op（`peer_send` / `peer_recv` / `peer_ack`）

```bash
make deploy-relay
```
