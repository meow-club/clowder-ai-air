# 参与 Clowder-L（猫咖）贡献

欢迎提交 Bug 修复、跨端兼容性改进与轻量高价值的体验增强。动笔之前，请花 1 分钟确认本项目的架构边界，避免投入大量时间写出与项目方向冲突的大 PR。

## 定位与明确不做什么（Non-Goals）

Clowder-L 是一个跑在**个人本机上的纯 Go + SQLite（WAL）单进程多 Agent 工作台**。为保持架构长期清爽可维护，以下红线默认拒收：

1. **拒绝按分布式 / 金融系统标准做过度防御**
   - 不为“消息刚落库那一毫秒断电或 `kill -9`”引入跨表事务状态机、重启自动对账或二阶段提交。本机偶发异常重发或重试即可，不让所有日常主路径为此背永久性复杂度债。
2. **严控 SQLite 表数量，禁止多头状态源**
   - 优先使用现有表加轻量列或纯内存态，禁止轻易新建表。
   - 不引入持久化的 Jobs 队列表、Worker 池、独立委托 Task 状态机或重型事件溯源（避免与 `topics` / `messages` / `queue_entries` 形成双头真源）。
   - 当前合法业务表清单受 `internal/store/schema_guard_test.go` 中的 `TestStoreSchemaTableAllowlist` 硬门禁保护；新增表必须先通过 RFC 获维护者同意。
3. **一 PR 一事，禁止混装**
   - 不要把确定性的 bugfix 和新表、新协议、重型交互（例如会阻塞 CLI 进程的运行期工具权限拦截）打包在同一个 PR 中。
4. **跨 CLI 能力须全量对齐**
   - `runtime.BuiltinSpecs()` 是内置 CLI 的唯一真源。不接收只针对个别 CLI（如仅 Codex/ACP）硬编码的特判能力；新增跨 CLI 能力须补齐所有内置 CLI 或提供清晰降级，并通过全部 `TestAllBuiltinHarnesses*Parity` 单测。
5. **保持单二进制与 Windows 兼容**
   - 不引入 Redis、外部常驻守护进程或 CGO 依赖；后台进程、路径、平台错误常量与前端快捷键须通过 `TestWindowsCompat*` 与 Windows 交叉编译门禁。
6. **拒绝浅层补丁与未经审阅的 AI 代码堆砌**
   - 优先在统一机制层（如 `http.RoundTripper`、共享注册表或公共边界）根治问题，避免造局部包装函数后逐处改调用点还漏掉同类入口。
   - 通用文件禁止写死平台魔数（如 `syscall.Errno(10054)`，由 `TestWindowsCompatNoRawSyscallErrnoAudit` 硬拦）；传输层与底层 helper 须保留原始错误，不要吞错后硬编码 UI 文案。
   - 单测应验证真实行为与边界，不写只断言 mock 内部调用次数的复述式测试。
   - 欢迎借助 AI 辅助开发，但提交者必须对每一行代码负责；对于明显未经理解直贴的浅层补丁或自嗨测试，维护者可直接关闭。

## 什么时候需要先提 RFC 再写代码

满足以下任意一条时，请先使用 **RFC 模板** 开 Issue 对齐方向，**确认后再动工**：

- 新增 SQLite 表，或修改核心状态流转（`topics` / `messages` / `queue_entries` / `approvals`）
- 改动 `internal/engine/` 核心编排逻辑预计净增 > 300 行
- 引入新的持久化概念、权限拦截机制或影响多端交互的重大特性

普通 Bug 修复、边界清理、测试补充与轻量小改进可直接提 PR。

## 本地验证

提交 PR 前请在仓库根目录运行：

```bash
make test
```

前端有改动时额外运行：

```bash
cd web && pnpm typecheck && pnpm test
```

更多架构决策（ADR）与研发约束请先阅读仓库根目录 [AGENTS.md](AGENTS.md)。
