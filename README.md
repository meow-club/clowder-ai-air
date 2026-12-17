# Clowder-L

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

### 本机登录与事件权限

- 桌面端自动登录。浏览器请打开 `clowder start` 输出的一次性链接。链接两分钟内有效，使用后立即失效，请勿转发。刷新页面沿用 HttpOnly 会话，后端重启后需重新登录。
- 手动打开工作台时可输入数据库同目录下 `session.token` 的内容。该文件随服务启动轮换，Unix 权限为 `0600`，Windows 仅授予当前账户访问权。本机脚本可将其作为 Bearer 凭据，避免写入 URL、日志或仓库。浏览器写请求还需携带会话返回的 `X-Clowder-CSRF`。
- 接口只接受回环 Host，浏览器请求的 Origin 必须与服务同源。外部事件入口独立校验来源令牌或 HMAC。转发事件时请保留回环目标 Host，不要代理整个工作台。
- 外部来源默认只记录或提醒，只有主人显式授予 `full_auto` 才允许唤醒。重试时请保持幂等键与事件内容一致。相同键对应不同请求时返回 409。如果中断时消息已落库但派发结果未知，重放会返回已有消息的 `recorded` 收据，避免重复唤醒。
- 文件预览限于当前话题关联的项目、工作树、附件和可视化目录。请先关联需要查看的项目。密钥及凭据文件不能通过预览、Git 差异、附件和作品读取。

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

默认库是实例内所有项目共享的公共协作区。主人可写，Agent 通过 CLI 只读。首次使用时库里没有表。猫咖不自动收录聊天、私聊或查询结果。只在互相信任的成员和项目之间共用，不要存放凭证、私聊或敏感信息。

```sh
clowder db 'SELECT name, sql FROM sqlite_schema'
clowder db - <<'SQL'
CREATE TABLE IF NOT EXISTS notes(body TEXT);
INSERT INTO notes VALUES ('测试结果见项目目录下的 report.txt');
SELECT * FROM notes;
SQL
clowder db --snapshot
# 主人可用项目根路径作为隔离标识。Agent 只能查询当前话题已授权的项目。
clowder db --project "$PWD" 'CREATE TABLE IF NOT EXISTS notes(body TEXT)'
clowder db --project "$PWD" --read-only 'SELECT * FROM notes'
```

- Agent 在任意项目目录使用 `"$CLOWDER_BIN" db 'SQL'`。手动运行时，如服务指定了 `--data`，请给 `db` 传入相同的业务库路径，例如 `clowder db --data /tmp/cafe.db 'SELECT 1'`。
- 每次调用在一个事务里执行，失败时回滚。无需自行开启或提交事务。命令禁止挂接其他数据库。查询以 JSON 数组逐行输出，首行是列名。多条语句建议把唯一的查询放在最后。以退出码确认提交成功。
- 默认文件为 `~/.clowder-l/clowder.db.commons/workspace.db`。每天首次对非空库以可写方式执行 SQL 前，猫咖在同目录按星期轮换快照，最多保留七份。手动快照单独保存，命令输出完整路径。
- 项目库按标识的 SHA-256 分开存放在同级 `projects/` 中。只读查询不能写入、附加数据库或创建快照。文件和进程仍沿用当前操作系统账户的权限，请仅运行可信的本地插件和 CLI。
- 恢复时先停止该实例和所有共享库读写进程。将原 `workspace.db` 连同现有的 `-wal`、`-shm` 文件移到备份目录，再把所选快照复制为 `workspace.db`。用 `clowder db 'PRAGMA integrity_check'` 检查并核对数据后再启动。
