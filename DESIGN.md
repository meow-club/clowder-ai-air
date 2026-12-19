# Clowder-L — 终态架构设计

> 从零重写，面向「多 Agent × 多人 × 多项目」构建人 1 秒能懂的本地协作工作台：纯 **Go + SQLite（WAL）** 单二进制后端 + **React 19** 三栏左聊右看前端（参考小黑笔记视觉体系）。

---

## 1. 目标与边界

老仓 `main`（保留作只读黑盒参考）膨胀至 9,000+ 源码文件、36 个后端域与 60+ 文件的 `ball-custody` 外挂投影栈。Clowder-L 抛弃全部历史包袱与 Redis/Socket.IO 依赖，以极少深模块交付核心闭环：
- **核心三概念**：**项目**（M:N 多仓可挂）、**话题**（平等多主体对话，无主责包工头）、**待我回复**（跨项目红点入口）。
- **核心四状态 + 独立未读**：`空闲`（默认安静态，顶栏留白）/ `干活中` / `等你回复`（仅主动触发）/ `出错了`；普通猫回复只产生**未读消息**（阅读水位线独立于状态，看一眼即消），不误进「待我回复」。
- **刻意不做（首版边界）**：不兼容 `main` 旧库与 Redis；不做桌面端外壳、IM 网关、游戏化周边域；`diff_hash` 代码指纹自动触发移作后续备选。

---

## 2. 界面布局（已定稿：布局 A · 三栏左聊右看）

- **左栏（暖灰底 `#f4f4f1`）**：顶部搜索条与新建/设置按钮 + 顶部常驻 `收件箱`（汇总待审批、方案拍板、`@ 我` 与报错，点击在主岛左侧推出轻抽屉并直跳原话题原位审批卡）+ `作品` / `资源库` / `用量` / `数据` / `定时任务` 入口 + 全部话题列表。
- **中栏（白纸主岛 `#ffffff`）**：46px 顶栏（左侧 `工作目录 / 话题标题` 面包屑与原地重命名、点击目录前缀弹窗管理参考仓 + 右侧成员头像直选统筹（罗盘图标标示，新话题位于标题同行右侧）+ 非空闲状态胶囊（`等你回复`/`出错了` 可一键标记已知晓）+ 文件面板开关）+ 安静对话流（工具步骤与同伴私聊原地折叠成一行、显式发布作品渲染轻量作品卡、支持主动 `@你` 提示与透明路由说明）+ 底部输入框（快速 `@` 点名、成员干活中自动切换为实时插话）。切换至左栏 `作品` 时，主岛整片铺开全局作品库（画廊/清单切换、按类型与项目筛选、沉浸大预览、版本切换、`回原话题` 与 `引用续聊`）。
- **可选「统筹」上下文注入（ADR 005）**：不在界面新增硬编撮合按钮或固定阶段状态机；人类点击成员头像设为统筹后，系统自动将角色与协作规则注入所有成员的 L0 上下文，使团队在方案设计、多成员协同等场景下自然收敛为唯一方案并保留同伴异议权。
- **右栏（可折叠「文件 / 更改 / 作品」面板）**：展示主工作目录（`主 · cwd`）与附挂参考目录的本地文件树、Git 工作区更改与本话题已发布作品，支持一键引用文件/目录路径到输入框或直达作品沉浸预览，底部可随时附挂或卸载参考目录。
- **视觉基线**：浅色纸面默认、无卡片粗描边、无左侧高亮竖条、无斑马纹、Noto Sans SC Variable。

---

## 3. 统一触发内核

彻底分离「给人看的话」与「给系统执行的控制指令」，所有事件（人类发言 / 拍板 / Agent 结束一轮）经过单一优先级管道，命中即止：

1. **显式指令与本地确定性回退（0 延迟）**：
   - 人类显式 `@成员`（支持 `@all`/`@全体`/`@本话题` 与 `#execute`/`#ideate`/`#critique` 标签）或点击拍板卡；
   - 未写 `@` 时：若有成员正在干活，优先实时插话（`Steer`）；否则走本地确定性回退（话题统筹 → 上次 `@` → 最近回复 → 话题偏好 → 首个可用成员）；
   - Agent 显式带外控制动作：统一走本机 CLI（`"$CLOWDER_BIN" handoff` 单人接力/多人并行、`"$CLOWDER_BIN" topic title` 命名、`"$CLOWDER_BIN" topic goal` 无穷模式首轮起草目标；不调用交接命令即默认安静落回 `空闲` + 人类未读，零客套 ping-pong；正文流绝不解析或剥离任何带内控制块）；
   - Agent 遇到明确选项需要人类拍板或要执行持久/外部副作用（如新建/修改/删除定时任务、未来插件与长期记忆写入）时，调用 `"$CLOWDER_BIN" ask` / `"$CLOWDER_BIN" schedule propose` / `"$CLOWDER_BIN" approve propose` 异步提交结构化审批单（统一落入 `approvals` 单表、进入常驻「收件箱」并在本话题流原位展示审批卡，人类批准后经服务端门禁执行并双通道写回回执）；需要人类自由回复时再调用 `"$CLOWDER_BIN" ping "<简短原因>"` 主动 `@` 人类。
2. **运行中实时插话（`Steer`）、打断顶替、跨话题感知与同伴私聊（`dm` 通道）**：
   - `internal/runtime` 的 `RunHandle` 暴露 `Steer(ctx, text)`：凡 CLI 支持 ACP 时优先接入共享 `ACPRunner`（如 OpenCode `opencode acp`、Kimi `kimi acp`、Antigravity `agy acp`、Grok `grok agent --no-leader stdio`、Devin `devin acp`、DeepSeek `dsh --profile acp`）；Claude 通过双向 `stream-json`、Codex 通过 `codex app-server --stdio`（`turn/steer`）、Pi 通过 RPC、AGY 1.5+ 通过并发 `session/prompt`、OpenCode 通过 `_session/steering`、Devin ACP 通过 `midTurnPrompts`、DeepSeek（DSH）通过 `--patch` 桥接原生 `Agent.steer()`（握手失败回退普通 ACP）支持运行中途注入消息；不支持运行中注入的适配器返回 `ErrSteerUnsupported`，人类发言时由引擎自动打断当前回合并立刻以新消息顶替执行（仅不支持运行中注入的适配器将 `dm` 私聊降级为轮末排队）；
   - 人类在成员干活中途发消息优先走 `Steer` 实时纠偏；
   - 同实例内所有话题互通实时态势感知：当同项目目录有其他话题正在干活时，系统自动在回合提示词顶部注入轻量并发提醒；成员随时可通过 `clowder peer list` / `clowder peer peek <topicId>` 查看其他话题状态、正在运行的成员及实时工具/输出进展；
   - 成员可通过 `clowder peer send <to> [--topic <targetTopicId>] "<msg>"` 在同话题或跨话题 `dm` 通道私聊对齐细节（跨话题允许同名分身互聊，忙时实时 `Steer`、闲时静默 `dm` 回合并自动双边留痕、前端主对话流原地折叠且可一键跳转对端话题），受单轮 8 条配额与跨话题 4 跳保险丝约束防烧 token。
3. **外部事件统一收件口（Ingress + `clowder emit`）**：
   - 外部 HTTP 入口严格收口在 `POST /api/v1/ingest/{sourceId}`（反代暴露时只转发此路径），每个收件口独立签发 Bearer Token（仅存 SHA-256 哈希，支持轮换/启停）并可选 HMAC-SHA256 验签；本机脚本/cron 通过 `clowder emit`（走直连 loopback 的 `/api/v1/local/events`）免建收件口零配置投递；
   - 通过 `topics.external_key`（按 `sourceId:` 命名空间隔离）自动复用或新建对应话题；通过 `event_receipts` 原子占坑实现幂等去重与每小时唤醒上限降级（超额转为仅留痕不丢事件）；
   - 支持 `wake`（唤醒成员，复用显式目标 / 正文 `@` / `Steer` 编排；未指定目标的远端事件 Fail-Closed 仅留痕）、`record`（仅留痕亮未读）与 `notify`（0 token 直接置顶进「待我回复」）三种投递模式；外部事件落库为 `sender_type = 'event'` 且绝不推进人类已读水位，进入 Agent 提示词时统一包裹 `<external_event>` 注入防线。
4. **全局运行护栏**：
   - 不对单轮自动接力设置硬步数上限，允许成员按显式协作动作持续接力直至完成或人类手动干预；
   - 任意 Agent 进程崩溃或超时立刻释放槽位，话题标 `出错了` 冒泡进入「待我回复」；
   - 同 `(topic_id, agent_id)` 槽位串行排队，不同 Agent 并行执行。

---

## 4. 模块划分与数据模型

```text
cmd/clowder/main.go          # 单一入口：参数解析、初始化与优雅停机
internal/
  store/                     # 唯一 SQLite 读写层（WAL + 纯 Go modernc.org/sqlite）
  library/                   # 原生资源库：多套指令集 / Skills / MCP / 项目级安全写回与 Magpie 接管
  accounts/                  # 单持有者多账号保险库：Codex/Claude 原子切换、隔离新增、Magpie 导入与分号额度
  scheduler/                 # 纯 Go 轻量 Cron 调度器与 Paseo 定时任务导入
  runtime/                   # 统一 CLI Runner（claude / codex / gemini / mock）与进程组中断
  engine/                    # 编排状态机：显式动作 + 本地确定性回退 + 槽位队列 + SSE Broker
  server/                    # Go net/http REST + SSE + go:embed 前端静态资源
web/                         # React 19 + Vite + TypeScript + 原生语义 CSS Token
```

同一实例的所有可信成员共享 `<data>.commons/workspace.db`。本机 `clowder db` 直接操作该文件。引擎在系统提示词中传递实例的绝对路径、使用提示与当前 `sqlite_schema` 表结构清单（受字数上限约束），不向共享库写入聊天，也不把表内行数据自动注入其他会话。共享库初始为空，表结构由成员自行维护。

业务 SQLite 核心表：`agents`、`topics`（含可选唯一 `external_key`、`schedule_id` 及 `topic_projects` M:N 关联）、`messages`（单调 `seq` + `channel`（`public`/`dm`）+ `sender_type`（`user`/`agent`/`system`/`event`/`schedule`）+ `event_meta_json` + `schedule_meta_json` + `recipient_agent_id` + 跨话题关联 `peer_topic_id`/`peer_topic_title`/`peer_direction` + 折叠步骤 + 结构化审批卡引用 `approval_id` + 作品卡引用 `work_ref_json` + 路由追踪）、`approvals`（结构化拍板与服务端副作用门禁唯一真源）、`queue_entries`（话题持久化待派发队列）、`agent_sessions`（`cli_session_id` + 跨成员增量上下文水位线 `last_seen_seq`）、`works` / `work_versions`（全局显式作品元数据与不可变版本快照，快照落盘于 `<data>.works/`）、`schedules`、`ingress_sources`、`event_receipts`、`settings`。

---

## 5. 推进与协作真源

- 事项推进唯一真源：小黑笔记项目 **Clowder-L（猫咖）** → `工作台`（首个主线条目 `001`）。
- 架构决策与红线：仓库 [AGENTS.md](AGENTS.md)（ADR 001–017）。
