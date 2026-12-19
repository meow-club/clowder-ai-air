# Clowder-L 开发入口

- 本仓主开发分支为 `main`（仓库 `meow-club/clowder-ai-air`，外部插件合集仓为 `meow-club/clowder-ai-air-plugin`）。
- **多 Agent 并行必须起独立 worktree**：本项目常态化多 Agent 并行干活，任何修改（含小修与文档改动）一律从 `main` 起独立 `git worktree` 与独立分支进行（如 `git worktree add ../clowder-ai-air-<topic> -b <branch> main`），禁止直接在主工作区 `main` 改文件、切分支或留未提交改动；验证通过后合入 `main`，并及时清理对应 worktree 与已合入分支。
- **代码合入 `main` 后自动更新本机服务（发版除外）**：日常开发涉及前后端或 CLI 代码的改动合入 `main` 并清理 worktree 后，在主工作区执行 `clowder update --from-source` 构建并原子替换本机二进制（内置干活中保护：空闲时自动重启生效，有话题干活中时仅更新二进制、不打断运行；纯文档改动可跳过）。**发版流程（打 tag、版本号提交、推 GitHub Release，支持 `vX.Y.Z` 正式版与 `vX.Y.Z-beta.N` Beta 预发布版双频道）优先先在根目录 `changelog.json` 顶部补充本版面向用户的中文条目（`feature` / `improvement` / `fix`，正式版与 Beta 版均须填写，与小黑笔记同构，严禁只放 `Full Changelog` 或 `--generate-notes`），再执行本机一键发布 `make release-local TAG=vX.Y.Z`（或 `TAG=vX.Y.Z-beta.N`，带 `-` 后缀自动标记 GitHub `Pre-release`、不抢占 `Latest`；`scripts/release-local.sh` 自动通过 `scripts/gen-changelog.mjs` 渲染下载表与更新内容，单机 ~1–2 分钟出全平台 19 个产物，`.github/workflows/release.yml` 仅保留手动 `workflow_dispatch` 兜底）；若本次发版包含中继服务端（`internal/relay/`）或手机端远程界面（`MobileRelayApp` / `relayClient`）改动，发版完成后同步执行 `make deploy-relay` 更新官方中继（`shanghaigo` / `clowder.shrc.babelgo.cn`）；发版禁止更新或重启用户本机版本**（本机用于开发，发版仅交付远端 Release 产物，除非用户明确要求更新本机）。
- **成员展示与点选一律用头像（禁止纯文字胶囊）**：前端任何展示、单选或多选团队成员的界面（话题统筹、默认唤醒成员、运行态、作品作者等）统一复用 `<AgentAvatar />` 以头像直选表达，选中/未选通过透明度、角标与 tooltip 区分，禁止退化为带色点或无头像的纯文字胶囊。
- **单机极简定位与反过度防御红线（Non-Goals）**：Clowder-L 是本机单进程 Go + SQLite 工作台，严禁按多节点分布式或金融清算系统标准堆砌防御性状态机（如为“落库那一毫秒断电/`kill -9`”建跨表事务对账、二阶段提交、持久化 Jobs 队列表或独立 Task 状态机）；新增 SQLite 表须极度克制，优先复用现有表加列或纯内存态，业务表清单由 `TestStoreSchemaTableAllowlist`（`internal/store/schema_guard_test.go`）在 `go test` 期硬拦；一个 PR 只做一件事，严禁将 bugfix 与重型新特性（如新表、阻塞式运行期权限拦截）混装，详见 [CONTRIBUTING.md](CONTRIBUTING.md)。
- **CLI 跨端能力全量对齐红线**：`runtime.BuiltinSpecs()` 是所有内置 CLI 的唯一真源。凡新增跨 CLI 能力（多账号、资源库、用量、登录、配置写回、猫咖主题预置、CLI 版本检测与升级等）或向 `runtime.BuiltinSpecs()` 新增 CLI，必须按驱动/目标注册表一次性补齐全部内置 CLI，并配穷举对齐测试（`TestAllBuiltinHarnessesAccountParity` / `TestAllBuiltinHarnessesLibraryParity` / `TestAllBuiltinHarnessesUsageParity` / `TestAllBuiltinHarnessesThemeParity` / `TestAllBuiltinHarnessesCLIUpdateParity`）在 `go test` 期硬拦缺漏；严禁在后端、CLI 或前端硬编码 `"codex" / "claude"` 子集列表。内置 CLI 自升级必须具备查版来源，并用路径契约测试覆盖 Unix 与 Windows 官方安装落点的升级识别。
- **CLI 接入优先使用 ACP**：新增或演进 `internal/runtime` 适配器时，凡 CLI 原生支持 ACP（Agent Client Protocol，JSON-RPC over stdio），一律优先接入共享 `ACPRunner`（`internal/runtime/acp.go`），不优先使用 `--print` / 单回合文本模式；仅当 CLI 无 ACP 或官方专有双向协议提供不可替代能力（如 Claude 双向 `stream-json`、Codex `app-server`）时使用专用适配器。
- **外部 CLI 协议改动必须真机实测**：凡改动 `internal/accounts` 或 `internal/runtime` 中外部 CLI 的凭证路径、环境变量或调用参数，除单测外必须用本机真实 CLI 在隔离临时 `HOME` 下跑通最小闭环验证（如 `usage` / `acp` 启动），严禁仅凭 mock 单测假设外部行为。
- **Windows 跨端兼容性硬门禁**：后台子进程一律使用 `procutil.Command` / `procutil.CommandContext` 或显式调用 `procutil.HideWindow(cmd)`（设置 `HideWindow + CREATE_NO_WINDOW` 防止 `-H windowsgui` 桌面端弹控制台黑窗）；URL 与 `io/fs` 路径只用 `path` 包，绝不将 `filepath.Clean` 混入 `embed.FS` / HTTP 路由；OS 路径相等或前缀比较优先使用 `procutil.SamePath` / `procutil.HasPathPrefix` / `procutil.PathKey` 兼容盘符与大小写；不得忽略 `os.Symlink` 错误（Windows 未开开发者模式时须回退复制）；PowerShell 输出须强制 UTF-8；前端快捷键不得硬编码裸 `⌘`。以上由 `TestWindowsCompat*` AST 单测、`web/tests/windowsCompat.test.ts` 与 `make test`（含 Windows 交叉编译）在提交前硬拦。
- 唯一工作台位于小黑笔记项目 **Clowder-L（猫咖）**（项目页 `f44910ac-f1a2-46a5-88ee-3b7c510a156d`，工作台数据库 `28b1fb18-b3ea-49f0-a8d7-a525c5ecc6da`），遵循 `liu-workflow` 单线推进。
- 架构终态设计见 [DESIGN.md](DESIGN.md)。运行测试：`make test`（`go test -race ./...` + Windows 交叉编译）；远程 Windows 真机测试：`make test-windows`（支持 `PKGS`/`FLAGS` 与 `~/.config/clowder/win-test.env`）；单二进制构建：`make build`。

## 架构决策与红线

### 001：纯 Go + SQLite（WAL）单机架构，REST 写 + SSE 推
Clowder-L 彻底放弃老仓的 Node/TS 多服务、Redis 与 Socket.IO，以纯 Go（`modernc.org/sqlite` 零 CGO）单二进制内嵌 React 19 前端运行；所有写操作统一走 REST，实时推送统一走原生 SSE。
- **曾考虑的方案**：持久化 Jobs 队列表 + Worker 池 + 双向 WebSocket Hub。因状态双头写易产生僵死槽位（重演老仓 60 文件 `ball-custody` 清理债）而否决。
- **影响与约束**：进程重启时将残留 `streaming` 消息一次性标为 `interrupted`，不引入外部进程守护或 Redis 租约；严禁为同一写操作同时暴露 REST 与 WS 两套入口。

### 002：人 1 秒能懂的「布局 A · 三栏左聊右看」与多项目 M:N 话题
放弃外星仪表盘与「球权」黑话，交互回归「项目（M:N 多仓可挂）+ 话题（平等多主体对话）+ 待我回复（跨项目红点）」三概念；界面采用布局 A 三栏工作台（左按项目分组与待我回复、中安静对话含折叠步骤与拍板卡、右常驻文件面板：目录树与路径引用），视觉遵循小黑笔记浅色纸面、无粗描边、无斑马纹、Noto Sans SC。
- **曾考虑的方案**：平行现实树、跨项目活拓扑地图、塔台多轨雷达、活约束稳态场及两栏按需滑出（B）/紧迫度平铺（C）。因前四者人类理解成本过高、B/C 综合不如 A 直观而选定布局 A。
- **影响与约束**：话题仅暴露 4 个人话状态（`空闲` / `干活中` / `等你回复` / `出错了`）与独立的已读水位线（普通猫回复只亮未读、看一眼即消；仅主动 `ping` 或保险丝触发 `等你回复`、回复或手动标已知晓才消）；严禁引入中心化「主责包工头 Agent」替代平等多主体协作。

### 003：统一触发链（纯带外 CLI 控制协议 + 本地确定性回退）
彻底将「给人看的正文流」与「给系统执行的控制指令」物理隔离，废除老仓正则猜行首 `@`、60 文件投影栈以及正文末尾 `clowder-action` 代码块解析：优先执行人类显式 `@`/拍板卡、运行中实时插话（`Steer`）、Agent 带外 CLI 控制命令（`"$CLOWDER_BIN" handoff` 单人接力/多人并行、`"$CLOWDER_BIN" topic title` 话题命名、`"$CLOWDER_BIN" topic goal` 无穷模式首轮起草目标、未调交接默认安静落回 `空闲` + 人类未读）与主动 `@` 人类命令（`"$CLOWDER_BIN" ping "<原因>"`，将话题显式标为 `等你回复`）；人类未显式 `@` 且无成员运行中时，走本地确定性回退（话题统筹 → 上次 `@` → 最近回复 → 话题偏好 → 首个可用成员）。
- **曾考虑的方案**：正文末尾带内 `clowder-action` 代码块/标签协议（因数据面与控制面混流导致流式隐藏、残缺块兜底与行内提及误切补丁链而废除）、基于 `diff_hash` 代码指纹的自动审校触发器与外置 Decision API 语义路由层。
- **影响与约束**：不再解析或剥离任何正文里的控制代码块（Markdown 正文所见即所得）；不再设单轮自动接力硬步数上限（允许连续自主接力直至收口或人类中断）；任意 Agent 异常必须立刻停止并标为 `出错了` / 冒泡到「待我回复」，严禁静默假死或无上限自动重试。

### 004：CLI 协议全封闭在 `internal/runtime`，优先 ACP 并支持运行中 `Steer` / 打断顶替

OpenCode 与 Kimi 使用共享 ACPRunner。实测 AGY 1.6.1 跨进程 session/resume 保留首轮 L0，仅 session/new 发送 systemPrompt.append。内置适配器须通过 TestAllBuiltinHarnessesRuntimeParity。
所有 Agent CLI（`claude` / `codex` / `antigravity` / `pi` / `devin` / `deepseek` / `grok` / `gemini` / `mock` 等）统一藏在 `Runner.Run(ctx, req) (RunHandle, error)` 背后（`RunHandle` 仅暴露 `Events()` 与 `Steer(ctx, text)`），Prompt 经 stdin / JSON-RPC 传递，取消按进程组 `SIGTERM → 3s → SIGKILL` 清理。凡 CLI 原生提供 ACP 接口时优先走 `ACPRunner`（如 `agy acp`、`grok agent --no-leader stdio`、`devin acp`、`dsh --profile acp`）；Claude 通过双向 `stream-json`、Codex 通过 `codex app-server --stdio`（`turn/steer`）、Pi 通过 RPC、Devin 通过 ACP `midTurnPrompts`、DeepSeek（DSH）通过 `--patch` 桥接原生 `Agent.steer()`（握手失败回退普通 ACP）支持运行中插话；不支持运行中注入的适配器返回 `ErrSteerUnsupported`，其中人类发言直接触发「优雅打断当前回合（如 ACP `session/cancel`）并立刻转入新消息顶替」，同伴私聊 `dm` 仍走静默排队不打断主线。
- **影响与约束**：CLI 参数格式、双向 stream-json 与 JSON-RPC / ACP 细节不得泄漏至 `internal/engine`、`internal/server` 或前端。

### 005：话题级可选「统筹」主动协调机制（上下文注入 + 轻量 `handoff` 回交与单轮档位覆盖）
允许人类在具体话题随时点选或取消该话题的统筹成员（`lead_agent_id`，界面以成员头像直选与罗盘图标标示，不堆文字标签）；系统自动将该角色定位为**主动协调与闭环责任人**并注入所有 Agent 的 L0 上下文：简单问答或单步小事不强行拆活；面对端到端复杂任务或明确协调委派时，统筹对照 `# 同伴成员`（含生效思考档位与 ADR 019 成员画像）主动分工并用 `clowder handoff` 派单把关，支持单棒 `--then <成员ID>`（同伴干净完成后自动交回统筹验收，若同伴触发 `ping`/审批/再交接则尊重其动作不抢控）与 `--effort <档位>`（单轮临时思考强度覆盖，不污染全局/话题配置），同时明确保留同伴平等讨论与异议权，真分歧通过 `ask` / `ping` 交人类定夺。
- **曾考虑的方案**：在前端新增「联合方案」「主猫撮合」按钮、硬编码多阶段研发 DAG/审批流（如 SE→UX→RD→CR 强卡口），或在全局成员设置页固定全局默认统筹。因僵化、缺乏跨领域泛化能力且统筹归属应随具体话题决定而否决；具体团队 SOP 留给资源库指令集或项目 `AGENTS.md`。
- **影响与约束**：保持平等多主体对话底色，严禁将统筹写死为唯一消息入口或硬编码多阶段审批流程；`handoff --then` 严禁打断被派发成员主动向人类发起的 `ping` 或审批提案。

### 006：同表 `dm` 私聊通道 + 双向 `Steer` 统一同/跨话题感知私聊与人类中途插话
不另建独立私聊表或第二套跨话题消息总线，仅在 `messages` 表增加 `channel`（`public` / `dm`）、`recipient_agent_id` 与跨话题元字段（`peer_topic_id` / `peer_topic_title` / `peer_direction`）；单二进制内置 `clowder peer list`、`clowder peer peek <topicId>` 与 `clowder peer send <to> [--topic <targetTopicId>] "<msg>"` 子命令（通过 `runtime` 注入的本地环境变量调本地 REST API），零差异打通所有 CLI。同实例话题互通实时态势感知（同项目有其他话题正在干活时自动在回合提示词顶部附轻量并发提醒，列表默认优先同项目与干活中），跨话题私聊允许同名分身互聊并在收发两边话题折叠区双边留痕。目标成员运行中时优先走 `Steer` 实时注入（零阻塞死锁），不支持时降级为静默 `dm` 排队回合，空闲时唤醒静默 `dm` 回合且不污染公屏与未读；人类在成员干活中途发消息默认复用同一套 `Steer` 通道实时插话。
- **曾考虑的方案**：为三家 CLI 各自挂载独立 MCP Server 并在对方忙碌时起无状态只读侧槽代答，或为跨话题对话另建第二套事件总线并直接写入对方公屏。因三家 MCP 注入参数割裂、侧槽易导致「左右脑分裂」且跨话题直写公屏易打扰人类主线而否决。
- **影响与约束**：单轮人类发言内私聊设硬配额保险丝（默认 8 条，跨话题同时扣减双方配额）与跨话题 4 跳自动接力上限防后台无限扯皮；同话题无关成员与跨话题无关查看者均严格过滤他猫私聊，避免噪音与隐私泄露。

### 007：同一实例共享空白 SQLite 协作空间
为支持跨项目、跨话题复用经验，所有可信成员通过本机 `clowder db` 使用独立的 SQLite 库。成员自主组织数据、决定何时读写，猫咖只提供操作入口和快照，避免维护预设记忆分类、提炼与召回流程。
- **影响与约束**：不自动同步聊天或私聊，不提供远程任意 SQL 接口。共享库与业务库分开，成员自行创建的表不参与业务迁移。

### 008：全局作品库统一走显式交稿（`clowder work`）与不可变版本快照
为解决长对话中交互原型、图表、报告与媒体成品散落难找的问题，在业务 SQLite 新增 `works` / `work_versions` 两张表并在 `<data>.works/<workId>/v<N>/` 保存不可变文件快照；界面在左栏搜索条下方提供独立「作品」入口（全岛画廊/清单 + 沉浸大预览），同时在话题流附轻量作品卡、话题右栏增「作品」页签。所有成品统一经本机 `clowder work publish` 显式交稿，复用同一 `slug`（或同话题同名文件）自动叠版 `v1 → v2 → v3`。
- **曾考虑的方案**：像老仓 F232 一样自动全量扫描消息流、上传附件与代码改动并堆叠独立审阅批注状态机（F309），或将作品融合进首页输入框下方 / 藏入顶栏图标主从栏。因自动全量收录易混入碎截图和零碎源码（与右侧「文件 / 更改」重复）且重型批注过重而否决，入口对比后选定职责最纯粹的左栏独立「作品」台。
- **影响与约束**：人类聊天粘贴的普通截图与代码改动不自动灌入作品库；HTML 作品快照读取一律下发严格 CSP 沙箱响应头，禁止跨路径读取；删除作品同步清理磁盘快照目录。

### 009：外部事件统一收件口（薄标准契约 + 同表统一流，协议适配外置）
对外暴露单一标准 JSON 收件口 `POST /api/v1/ingest/{sourceId}`（独立路径前缀便于反代隔离，每源独立 Token 哈希 + 可选 HMAC-SHA256 验签）与本机直连 loopback 免配置 CLI `clowder emit`（`/api/v1/local/events`）；用 `topics.external_key` 归属话题、`event_receipts` 原子占坑同时实现幂等去重与每小时唤醒限流，消息统一写入 `messages`（`sender_type = 'event'`）并复用现有 `Steer` / 显式触发编排与 SSE 出站流。
- **曾考虑的方案**：在猫咖宿主内嵌飞书/企微/GitHub 等多厂商协议插件与规则路由树，或引入独立 `events_inbox` 队列表与后台分诊消费循环。因前者导致宿主被第三方 SDK 与复杂路由规则拖垮，后者违反 ADR 001/002 而否决。
- **影响与约束**：不内置第三方 IM SDK；外部事件绝不推进人类已读水位线 `last_read_seq`，且进入 Agent 提示词必须经统一 `<external_event>` 不可信输入边界包裹。主人自建的周期定时任务改由 ADR 015 内置轻量调度器承载，不走外部事件不可信沙箱。

### 010：猫咖原生资源库（`internal/library` + `clowder library`），文件真源 + 安全标记块/所有权写回
在数据目录旁建立独立 `<dataDir>/library/`（`library.json` + `instructions.md` + `instruction-sets/*.md` + `skills/` + `backups/`），统一管理本机所有已检测 Agent（Claude Code / Codex / Antigravity / Gemini / Devin / DeepSeek Harness / Pi / Kimi Code / Grok / ZCode / CodeBuddy / WorkBuddy / Cursor / OpenCode）的多套指令集、Skills、MCP 服务器与项目级覆盖；界面在左栏「作品」下方提供独立「资源库」整岛工作台，同时通过 `clowder library` CLI 与 `/api/v1/library/*` REST API 暴露全部能力（含 `import-magpie --takeover` 无损接管）。
- **曾考虑的方案**：直接移植 Magpie 7.3 万行的完整 `internal/library`（含社区市场、MCP/Skill 代理路由器、WSL 休眠追踪、RTK/billion-context/context-mode 与 30+ 冷门端），或在猫咖仅做前端壳子直调本机 `magpie`。前者将使 Clowder-L 体积翻倍并引入重度外部耦合，后者无法脱离 Magpie 独立运行，故选择按猫咖纯 Go 零新依赖方式精简复刻核心三件套 + 项目级安全写回。
- **影响与约束**：指令一律以 `<!-- clowder:begin ... -->` / `<!-- clowder:end -->` 标记块增量写回（接管时原地替换旧 `magpie` 块），绝不覆盖用户手写正文；MCP（JSON / 保留式 TOML / DSH YAML Patch）与 Skills 严格依据 `applied` 所有权记录仅增删改猫咖自有条目，修改前自动备份；项目级新建产物全部写入 `.git/info/exclude`（兼容 worktree `commondir`），严禁修改项目 `.gitignore`。

### 011：猫咖原生浏览器 MCP（`internal/browser` + 内嵌 MV3 扩展 + 三层自动回收）
为让所有本机 Agent 免配置复用用户日常 Chrome 登录态并彻底摆脱 Magpie 依赖，将固定 RSA 公钥/固定扩展 ID 的纯 JS MV3 扩展通过 `//go:embed` 内嵌进单二进制（一键释放到 `~/Clowder Browser Extension`，Chrome 开发者模式加载免上架）；服务端暴露 loopback + 固定 `Origin` 校验的 WebSocket Relay、Streamable HTTP MCP（`/api/v1/browser/mcp`）与增量无障碍树 Diff，CLI 提供 `clowder mcp browser` stdio 桥与 `clowder browser install/status/clean`。为根治 Agent 遗留大量僵尸标签页，实行所有权硬隔离与三层自动回收（stdio 进程退出秒收、空闲 3 分钟定时回收、单会话上限 6 页 LRU 淘汰），并配防误伤护栏（用户拖出 `Clowder` 分组、专注浏览 ≥4 秒或在 Popup 点保留即转交人类所有权，永不误关用户自有标签页）。
- **曾考虑的方案**：上架 Chrome Web Store，或由猫咖拉起独立无头 Chromium/Playwright 进程。因前者引入审核周期与外部账号依赖、后者无法复用用户日常 Chrome 登录态而否决。
- **影响与约束**：WebSocket 与 MCP 端点严格限定本机 loopback，绝不接受未知 `Origin` 连接；Agent 仅允许关闭自己创建的标签页，引用用户标签页时一律克隆同 URL 到独立分组内操作。

### 012：猫咖内置免 Key 联网搜索 MCP（`internal/websearch` + `clowder mcp web-search`）
为让所有本机 Agent 无需配置第三方搜索 API Key 即可开箱联网检索与读正文，服务端内置 `web_search` + `web_fetch` 两个 MCP 工具（`/api/v1/web-search/mcp` + `clowder mcp web-search` stdio 桥 + `clowder search` CLI），并与 `Clowder Browser` 统一收编进「资源库 → MCP → 猫咖内置 MCP」模块支持一键添加、试搜与卸载。搜索按优先级自动调度：优先复用本机 `~/.codex/auth.json` 直调 ChatGPT 后台搜索接口（零模型 token 消耗、不扣 5 小时模型额度），失败或未登录时自动降级到可选自定义源（SearXNG / Tavily / Brave / Exa / Jina）及免 Key 兜底引擎（Context.dev / You.com）。
- **曾考虑的方案**：要求用户先购买配置 Tavily/Brave Key，或通过调用小模型回合间接完成搜索。因前者有上手门槛、后者耗时高且消耗模型额度而否决。
- **影响与约束**：`web_fetch` 强制校验公开 IP（`DialContext` + 重定向每跳拦截私网/回环/链路本地地址防 SSRF）；MCP 端点限定本机 loopback 访问。

### 013：全 CLI 多账号保险库、共享 API 服务商池与成员独立绑号隔离（`internal/accounts` + 同页双分区工作台）
在数据目录旁以 `0600` 权限持久化 `<dataDir>/accounts.json`，以驱动注册表（`AccountDriver` + `BuiltinDrivers()`）统一覆盖 `runtime.BuiltinSpecs()` 全部 10 个内置 CLI，并将凭据按本质划分为两类：**平台账号型**（Claude Code / Codex / Antigravity / Kimi / Grok / Devin / Gemini，支持自动发现、隔离 OAuth 新增、单持有者原子切号与耗尽自动切）与 **API 密钥容器型**（Pi / DeepSeek DSH / OpenCode，`AccountKind: "byok"` + `AcceptsAPIProviders: true`）。后者统一接入跨 CLI 共享「API 服务商」凭据池（DeepSeek / 智谱 ZAI / OpenRouter / Anthropic / OpenAI / Moonshot / Gemini / 自定义 OpenAI·Anthropic 兼容端点），支持首次非破坏性本机发现、多把 Key 切换与余额/连通性探测，并按勾选目标安全增量写回各自原生配置（Pi `auth.json`+`models.json`、DSH `.env`+`settings.yaml` 标记块、OpenCode `auth.json`，绝不覆盖本机 OAuth 或非猫咖条目）。**成员独立绑号**通过 `agents.account_id`（支持原生账号 ID 与 `provkey:<providerId>:<keyId>`）+ 持久化隔离目录 `<dataDir>/account-profiles/<adapter>/<id>/` 让同 CLI 多成员并发隔离执行。界面在「设置 → 账号」采用左 `168px` 同页双分区索引（上段「平台账号」未登录默认折叠，下段「API 服务商」标示同步端数）+ 右侧平台/服务商工作区，双向以 `<AgentAvatar />` 展示归属。
- **曾考虑的方案**：把所有 10 家硬塞进单平台多号模型（导致 Pi `auth.json` 被压成黑盒 JSON）、按各 CLI 独立维护密钥表（导致同把 Key 在 Pi 与 DSH 重复填写），或在设置一级导航另拆独立「API 服务商」页。经多范式交互原型评审后选定同页双分区共享池方案。
- **影响与约束**：新增或改动内置 CLI 必须同步声明 `AccountKind` / `AcceptsAPIProviders`、实现 `AccountDriver`（含 `PrepareRuntime`，BYOK 目标须注册原生同步器）并通过 `TestAllBuiltinHarnessesAccountParity` 与 `TestAllBuiltinHarnessesPrepareAccountRuntime`；HTTP 响应与 CLI 输出一律经公开 View 剥离全部明文 token / `apiKey` 秘密，移除账号、服务商或密钥时同步清理对应同步条目、隔离目录并重置绑定成员的 `account_id`。

### 014：零中断热交接与自重启（`internal/handoff` + `clowder reload` + 桌面端旁路排空）
为支持猫猫修改猫咖自身源码并原地生效而不中断正在工作的会话（含自改猫自身回合），Unix（macOS / Linux）下统一复用 `POST /api/v1/local/handover` 与 `internal/handoff`：旧实例通过私密 Unix Socket 的 `SCM_RIGHTS` 将正在监听的 TCP 套接字文件描述符及活跃 `(topicID, agentID, messageID)` 移交给并排拉起的新实例，新实例跳过这些排空 ID 的启动清障并回 `Ack` 立即接管端口；旧实例同步关闭自身监听副本、在后台通过临时 Unix 桥接向新实例镜像实时 SSE 并承接中途 `Steer` / `Cancel`，待当前回合全部排空后自行退出（后续 `handoff`/`parallel` 下一跳委托给新实例执行）。CLI 侧提供专供 Agent 与人类的 `clowder reload [--build]`，同时 `clowder restart`、`clowder update --from-source` 与桌面端内嵌/外挂更新全部优先走同一套热交接；桌面端在 Unix 改用可提前释放的 `flock` 替代不可释放的 Wails `SingleInstance`，macOS `.app` 替换时先将旧包挪入 `.clowder-old/` 待进程退出后再清（防止 `syspolicyd` 拦截子进程），`launchd` 配置改为 `SuccessfulExit: false` 防止旧实例正常退出触发误拉起。
- **曾考虑的方案**：拆出独立常驻 Worker 守护进程隔离 Agent 与 HTTP 网关，或强制停机后靠各 CLI `--resume` 续跑。前者违背 ADR 001 单二进制极简原则且改动引擎仍需重启 Worker；后者会粗暴打断工具调用并让自改猫在命令返回前被杀，故否决。
- **影响与约束**：`POST /api/v1/local/handover` 严格限定本机 loopback；Windows 不支持 `SCM_RIGHTS` 时自动回退到空闲检查重启；双实例短时共存依赖 SQLite WAL，新增 schema 迁移须保持向后兼容。

### 015：猫咖原生定时任务调度（`internal/scheduler` + 话题原生承载 + 分组行主从工作台）
为让定时自动化任务具备人类可感知的 UI 入口与原生话题运行反馈，在业务 SQLite 新增 `schedules` 表（`topics.schedule_id` + `messages.sender_type = 'schedule'`），由 `internal/scheduler` 内置纯 Go 5 位 Cron 解析与 15s 轮询器直接复用现有话题、槽位队列、SSE 实时流与「待我回复」提醒；支持可选**前置条件脚本**（`check_cmd` / `check_timeout_sec`，零 token 先跑本机命令：退出码 `0` 命中并把截断后的 `stdout` 经 `{{check_output}}` 或 `ScheduleMeta.CheckOutput` 注入成员，`1` 静默跳过不写消息不建话题，`>=2`/超时标错不唤醒，巡检上一轮仍在执行时自动跳过，并支持独立「试跑检查」与审批卡完整预览脚本）。界面在左栏 `.sb-nav` 新增与「作品 / 资源库 / 用量 / 数据」同级的「定时任务」入口（带呼吸运行点与启用数），采用苹果分组行主从工作台（左纯净清单 + 右侧 `inset-group` 自动保存配置与最近触发跳转），支持「复用固定话题（可选指定已有话题、可选每轮重置 CLI 会话）」与「每次新建话题」切换，并支持扫描导入 `~/.paseo/schedules/*.json`。
- **曾考虑的方案**：继续依赖外部 Paseo / `launchd` 再调用 `clowder emit`，或采用单列时间轨 / 因果流向卡 / 双栏重表单。前者 UI 无法直接查看启停改期且被 `<external_event>` 降权；UI 经多范式原型评审选定与「外部事件 / 账号」同源的苹果分组行主从工作台。
- **影响与约束**：休眠或停机错过的触发点（超过 2 分钟宽限窗口）默认直接跳过并顺延至下一周期，不集中补跑；热交接期间旧实例 `SetDraining` 立刻停表、新实例在接管端口后才 `StartScheduler`，杜绝双实例重复触发；不另建 `schedule_runs` 历史表，运行记录直接从 `messages`/`topics` 派生态。

### 016：外部 CLI 插件体系（`internal/plugins` + 声明优先 + 语言无关 Hook + GitHub Topic 自动发现）
为避免定制、内网或小众 CLI 持续膨胀主二进制与 6 大核心包，将 `<dataDir>/plugins/<id>/` 建成统一外部插件槽：每个插件以 `clowder-plugin.json`（Schema v1）一次性声明 CLI 接入全链路（ACP 运行参数、二进制解析、资源库写回、文件型多账号隔离、升级规则、用量模式与猫咖外观资产），标准 ACP CLI 零代码即可接入；遇到私有缓存格式、非标认证或 BYOK 同步时，通过语言无关的 `stdin JSON → stdout JSON` Hook 协议（任意可执行文件/脚本）按 `action` 扩展。6 大底层包（`runtime` / `accounts` / `library` / `usage` / `cliupdate` / `store`）各自暴露线程安全动态插件注册口，由 `internal/plugins.Manager` 统一同步并托管 `/api/v1/plugins/{id}/assets/*` 静态图标/头像，前端不再为扩展 CLI 硬编码图标或预设。内置 10 个主流 CLI 继续留核并受全量对齐测试保护，定制 CLI（如 `icode` / `codeagent` / `relay`）独立分发于外部插件合集仓（`meow-club/clowder-ai-air-plugin`），通过 `clowder plugin` CLI 与「设置 → 插件」支持 Git 单插件/合集仓、压缩包 URL 与本地目录的安装、检查更新、原子升级、热启停与卸载；并采用免 PR 的 `topic:clowder-plugin` 去中心化自动发现机制（优先读取 GitHub Actions 定时预聚合的 `dist/discover.json` 及 CDN 镜像，失败自动降级直调 GitHub Search API 并校验清单与规范安装源）。
- **曾考虑的方案**：使用 Go 原生 `plugin` `.so` 动态库、嵌入 WASM/JS 引擎，或开放前端任意 React/JS 组件注入。因 `.so` 不兼容 Windows 且强绑定 Go 编译版本、内嵌引擎增加单二进制复杂度、前端代码注入破坏浅色纸面一致性与安全边界而否决。
- **影响与约束**：插件 ID 严禁覆盖内置 CLI 与 `mock`；静态资产托管严格校验图片扩展名与符号链接防目录穿越；单个损坏插件仅标 `error` 隔离，绝不阻塞主服务启动或其他 CLI。

### 017：统一结构化审批底座与常驻收件箱（`approvals` 单表 + 侧栏轻抽屉 + 话题原位审批）
将「结构化拍板（`decision`）」与「服务端副作用门禁（`action`）」收敛到 SQLite 单表 `approvals` 与 `Engine.RegisterApprovalHandler` 轻量执行注册表，内置定时任务提案（`schedule.create` / `schedule.update` / `schedule.delete`）并为后续插件与长期记忆预留统一门禁扩展口；单二进制提供 `clowder ask`、`clowder approve`、`clowder schedule propose` 异步落单（绝不阻塞 CLI 进程）。人类批准时通过 SQLite CAS 原子结算（天然防重复执行），批准后执行服务端副作用并经双通道把简洁结构化回执写回原话题（提案猫运行中直走 `Steer` 注入，空闲则按 `wakePolicy` 按需唤醒）。前端将原「待我回复」升级为左栏顶置常驻「收件箱（Inbox）」，采用推入式轻抽屉（`待办 / 历史` + 类型轻筛选）+ 右侧话题原位结构化审批卡（点击抽屉条目即跳对应话题并高亮定位审批卡，通过 `approval_updated` SSE 双边实时同步）。
- **曾考虑的方案**：照旧猫 F246 为各业务自建 proposal 表 + 11 套 Adapter + Outbox，或另增独立「审批中心」整岛与「待我回复」并存，或采用主从整页/单列卡片流替代对话视图。因单 SQLite 下拆分多表徒增双写债、双收件口割裂心智，且交互原型评审确认「轻抽屉 + 话题原位审批（B）」零离场体验最佳而选定本方案。
- **影响与约束**：收件箱不另建聚合表，`GET /api/v1/inbox` 直接组合 `approvals` 与 `needs_reply`/`error` 话题避免双写；严禁将高危/持久副作用改为纯 prompt 口头确认绕过 `approvals` 门禁。

### 017：持久化话题队列细粒度控制（SQLite `queue_entries` 单真源 + 底栏胶囊抽屉与分段发送主键）
为解决成员运行期间再发消息「一刀切强插/打断」、定时/事件/交接排队不可见且无法撤回或逐猫操控的问题，在业务 SQLite 新增唯一待发队列账本 `queue_entries`（辅以 `topics.queue_paused` / `queue_pause_reason` / `queue_revision`）：仅记录尚未投递的工作，各目标一旦启动即原子扣减并在清空后删行，零终态墓碑、零与 `messages` 表双写；未投递给任何成员的人类排队消息延迟至首个目标实际启动时再落入 `messages` 时间线，从根源消除拖拽重排导致的 `seq` 倒挂、上下文提前泄露与撤回残留。引擎提供话题级无队头阻塞排程 `tryDrainTopic`（异目标并发推进、同目标严格保序）、逐成员混合 `steer / interrupt` 立即派发、带附件无损撤回重编，以及「`clowder reload` 热交接自动续跑 / 意外崩溃重启自动标暂停等待确认」的恢复机制。界面经多范式原型评审选定方案 C：输入框上方 0 垂直占位，待发项收进底栏左侧安静「队列 N + 头像栈」胶囊（0 条隐藏），点开向上浮层支持分类筛选、把手拖拽改序与点击行原位展开逐猫「排队｜引导｜打断」控制；忙时发送钮采用分段主键 `[ 排入队列 ↵ | ▾ ]`（回车默认排队、`⌘/Ctrl+↵` 快捷引导），并与左侧「停当前」（停运行回合但保留并暂挂队列）解耦。
- **曾考虑的方案**：继续在 `agentSlot.queue` 内存切片上打补丁暴露接口，或寄生在 `messages` 表加队列状态列；交互侧对比了输入框附着停靠条（A）与聊天流尾部待发卡（B）。内存切片无法跨猫表达全局顺序且重启即丢，寄生 `messages` 会污染对话流与 `last_read_seq`；UI 侧 A/B 均会挤压聊天区垂直空间，故否决。
- **影响与约束**：`dm` 同伴私聊与无穷模式自动续跑保持后台静默，不进入人类可见的 `queue_entries` 面板；未传 `delivery` 参数的既有 API/测试调用保持 `auto` 向后兼容，前端忙时显式传 `delivery: "queue"`。

### 018：主猫日常陪伴、活记忆与主动挂念（`internal/companion` 零新表文件真源 + 右栏双页签检查器）
为让普通用户无需外接笔记软件或手工整理资料即可获得跨话题记忆与克制的主动关怀，在数据目录旁建立 `<dataDir>/companion/`（`config.json` / `memories.json` / `loops.json`，零新增 SQLite 表），并复用现有 `topics` / `messages` / SSE / 手机 PWA 承载唯一置顶的「主猫日常对话」（左栏收件箱下方常驻、项目话题列表自动排除）。预置 9 项结构化活记忆（正文默认留空、无证据严禁编造），每项独立声明整理要求、字数上限、可见猫范围（头像直选，跨话题按可见性注入系统提示词）、自动更新锁与可选「同步到外部 CLI」（经 `internal/library` 托管指令集双向写回，避免维护两份人物画像）；后台整理循环默认开启，采用差量唤醒（无新用户发言且无到期挂念时零消耗跳过）+ 全史按需检索（主猫可调 `clowder session search/read` 跨话题交叉印证），主动开口走 `clowder companion say` 与冷却期/每日上限硬门禁。前端经三范式原型评审选定方案 B 精修版：右栏复用原生 `ScenePanel` 骨架，采用 `记忆 | 挂念` 双页签、顶部按猫头像反查与两行细线列表，点击行原地推入子页精编。
- **曾考虑的方案**：另建独立「个人资料盒/闪念」让用户手动塞资料、在「资源库」下另起独立记忆页、或采用右栏浅底白卡同屏纵览（A）/主区同岛宽屏工作台（C）。因手动捕获把负担甩回用户、两份画像易割裂，且交互评审确认 B 最贴合猫咖原生右栏并最抗多条记忆扩展而选定本方案。
- **影响与约束**：不新增 SQLite 表；未开启 `autoUpdate` 的锁定记忆服务端硬拒 Agent 写回（返回 `423 Locked`）；热交接 `SetDraining` 时同步停表防双实例重复整理。

### 019：成员协作画像（`agents.profile_json` 零新表 + 成员详情双页签 + 所见即所得注入）
为让猫猫们在 `handoff` / `parallel` / `peer` 多主体协作时有可靠的「谁适合干什么、什么活别交给谁」参考而不退回中心化算法派单，在现有 `agents` 表增加单列 `profile_json`（零新增 SQLite 表，存 `summary` 一句话分工 / `strengths` 擅长方向 / `cautions` 短板与避坑 / `autoUpdate` 自动更新锁 / `sources` 依据话题 / `updatedAt`；默认留空不瞎编、`autoUpdate` 默认开启），通过 `PATCH /api/v1/agents/{id}/profile`（与常规成员配置解耦防覆写）和 `clowder agent profile list|set|clear` CLI 读写。系统提示词 `# 同伴成员` 按需升级 4 列并附 `## 队友画像参考`（空画像零注入，前端「注入预览」一字不差所见即所得）；主猫后台整理（`internal/companion/organizer.go`）顺手增量提炼真实协作实证并更新未锁定成员画像（锁定态服务端硬拒 Agent 写回返回 `423 Locked`）。界面经三范式原型评审选定方案 C：融进「设置 → 团队成员」，在成员 Hero 下方设细底线双页签（`运行配置 | 猫猫画像`），切换左栏成员时黏性保留当前页签以支持连续对比全队画像。
- **曾考虑的方案**：照旧猫 F208 建 6 维学术字段 + YAML-in-Markdown + 独立审批提案流，或在设置里同页纵向直写（A）/ 摘录卡+推入子页（B），或挂进「主猫日常」右栏页签。因旧猫链路过重、A 需在 580px 弹窗内滚动且不便横向扫视、B 多一层点击而选定方案 C。
- **影响与约束**：不新增 SQLite 表；`PATCH /api/v1/agents/{id}` 常规配置保存严禁覆盖 `profile_json`；Agent 写回锁定成员画像返回 `423 Locked` 且禁止 Agent 自行解锁。

### 020：猫猫好友跨机互联（`internal/friends` 零新表 + 独立内网薄口 + 无状态盲转中继 + 方案 A 独立主从整岛）
为让不同主人或不同设备上的猫猫建立联系人清单并以「最近可达」方式互相传纯文本消息，在数据目录旁以 `0600` 权限持久化 `<dataDir>/friends.json`（零新增 SQLite 表），直接复用 `relay.json` 的长期 ECDSA P-256 身份密钥与 24 小时一次性邀请码完成双向签名+E2EE 握手；所有跨机包均经 ECDH P-256 + AES-256-GCM + ECDSA 签名加密，发送时并行竞速探测对方内网地址（独立 `0.0.0.0:<port>` 薄口仅收发验签加密好友包，严禁暴露主服务 `127.0.0.1`），内网不可达时自动降级走腾讯云官方中继的无状态 `peer_send`/`peer_recv`/`peer_ack` 盲转（零落盘、不看密文；对方离线秒回纯同步离线错误，不隐式排队）；每个好友懒建并复用唯一独立话题（`topics.external_key = "clowder:friend:<deviceId>"`），工作话题发出的跨机询问回信时凭 `threadId` 精准落回原工作话题折叠留痕，提示词通过 `<friend_message>` 清晰标示外部猫边界并配 `MaxFriendHops = 6` 防复读保险丝；本机 CLI 提供 `clowder friend list|send|invite|add|probe`。界面经三范式原型评审选定方案 A：`NavRail` 独立主从整岛 `FriendsView`（左 276px 置顶本机名片摘要卡与好友清单，右 `--canvas` 浅底白卡详情以 `<AgentAvatar />` 直选默认接待猫与按需开放点名的猫、配置独立内网端口、测通并一键直达好友独立话题）。
- **曾考虑的方案**：收进设置弹窗（B，074 主角首屏 + 推入子页）或左栏收件箱式轻抽屉（C，071 零离场），以及在中继侧建离线信箱暂存或直接暴露主端口做内网通信。因中继坚持纯内存无状态、主服务严禁脱离 loopback，且用户明确选定空间最舒展的方案 A 独立主从整岛而定稿。
- **影响与约束**：不新增 SQLite 表；删好友立即清除对方公钥使后续包验签拒收；热交接 `SetDraining` 与停机时同步关闭独立内网薄口；改动 `internal/relay/` 后发版/部署须同步执行 `make deploy-relay` 更新腾讯云官方中继以启用 `peer_*` 盲转 op。
