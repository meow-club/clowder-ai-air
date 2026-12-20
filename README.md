# Clowder-L

[![License: MITNC-1.0](https://img.shields.io/badge/License-MITNC--1.0-red.svg)](LICENSE)

极简重写的本地多 Agent 协作工作台：**Go + SQLite（WAL）** 单机后端 + **React 19** 清爽前端（参考小黑笔记设计体系）。

## 核心能力

- **多 Agent CLI 运行时**：统一抽象 `claude`、`codex`、`gemini`（及离线 `mock`）CLI 的流式调用、会话续传（`--resume`）、运行中实时插话（`Steer`）与进程组中断。
- **平等多主体话题 + 实时流**：单调消息序列 + 原生 SSE 事件流（含文件树 `fsnotify` 实时同步），无 Redis、无 Socket.IO。
- **统一触发内核**：显式协作动作（`handoff`/`parallel`/`done`）、主动 `@` 人类（`clowder ping`）、同伴私聊（`clowder peer send`）与本地确定性回退。
- **共享协作空间**：同一实例的成员可跨项目、跨话题使用独立的 SQLite 库，自主建表和查阅成果。话题上下文仍按成员增量传递。

## 安装与日常运行

### 一键安装（macOS / Linux）

```bash
curl -fsSL https://raw.githubusercontent.com/meow-club/clowder-ai-air/main/scripts/install.sh | sh
```

### 服务启停与一键更新

```bash
# 后台启动（默认监听 http://127.0.0.1:3030，日志落在 ~/.clowder-l/server.log）
clowder start

# 查看运行状态、版本与活跃话题
clowder status

# 查看后台日志（加 -f 持续跟踪）
clowder logs -f

# 停止 / 重启（若有话题正在干活会保护性拦截，可加 --force 强制执行）
clowder stop
clowder restart

# 可选：安装为本机开机自启服务（macOS launchd / Linux systemd --user）
clowder service install
clowder service uninstall

# 一键更新到最新 GitHub Release（SHA-256 校验 + 原子替换 + 空闲时自动平滑重启）
clowder update
clowder update --check

# 源码开发态：从本地仓库编译并原地更新（支持 --source-dir 指定路径）
clowder update --from-source
```

前台运行（调试 / 容器托管）：

```bash
clowder serve --addr 127.0.0.1:3030
```

## 从源码构建与开发联调

```bash
# 运行全部后端测试
make test

# 编译前端并打进单一 Go 二进制（./bin/clowder）
make build

# 编译并安装到 ~/.local/bin/clowder
make install
```

前后端热重载开发：

```bash
# 终端 1：Go 后端 (:3030)
make run

# 终端 2：Vite 前端 (:5173 -> 代理 /api 到 :3030)
cd web && pnpm install && pnpm dev
```

架构设计与方案选型见 [DESIGN.md](DESIGN.md)。

## 共享协作空间

同一猫咖实例的所有成员都能读写整个共享库。首次使用时库里没有表。猫咖不自动收录聊天、私聊或查询结果。只在互相信任的成员和项目之间共用，不要存放凭证、私聊或敏感信息。

```sh
clowder db 'SELECT name, sql FROM sqlite_schema'
clowder db - <<'SQL'
CREATE TABLE IF NOT EXISTS notes(body TEXT);
INSERT INTO notes VALUES ('测试结果见项目目录下的 report.txt');
SELECT * FROM notes;
SQL
clowder db --snapshot
```

- Agent 在任意项目目录使用 `"$CLOWDER_BIN" db 'SQL'`。手动运行时，如服务指定了 `--data`，请给 `db` 传入相同的业务库路径，例如 `clowder db --data /tmp/cafe.db 'SELECT 1'`。
- 每次调用在一个事务里执行，失败时回滚。无需自行开启或提交事务。命令禁止挂接其他数据库。查询以 JSON 数组逐行输出，首行是列名。多条语句建议把唯一的查询放在最后。以退出码确认提交成功。
- 默认文件为 `~/.clowder-l/clowder.db.commons/workspace.db`。每天首次对非空库执行 SQL 前，猫咖在同目录按星期轮换快照，最多保留七份。手动快照单独保存，命令输出完整路径。
- 恢复时先停止该实例和所有共享库读写进程。将原 `workspace.db` 连同现有的 `-wal`、`-shm` 文件移到备份目录，再把所选快照复制为 `workspace.db`。用 `clowder db 'PRAGMA integrity_check'` 检查并核对数据后再启动。

## 许可协议

本项目采用 **[MIT + NO CLAUDE License (MITNC-1.0)](LICENSE)**（`LicenseRef-MITNC-1.0`）：面向除 Anthropic, PBC 及其关联方以外的所有个人与组织按 MIT 风格宽松条款开放，明确排除 Anthropic 及其产品、爬虫、训练与评测管线的任何使用权。详情见根目录 [LICENSE](LICENSE)。
