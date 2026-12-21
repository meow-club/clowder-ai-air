package library

import (
	"strings"

	"github.com/meow-club/clowder-ai-air/internal/i18n"
)

const (
	// UserProfileSetID is the built-in guided user profile instruction set.
	UserProfileSetID = "user-profile"

	// CommonsDBSetID is the built-in shared SQLite workspace convention instruction set.
	CommonsDBSetID = "commons-db"

	// A2ACollabSetID is the optional multi-member collaboration playbook instruction set.
	A2ACollabSetID = "a2a-collab"
)

// BuiltinInstrTemplate describes a starter instruction set shipped with Clowder.
type BuiltinInstrTemplate struct {
	ID          string `json:"id"`
	Name        string `json:"name"`
	NameEn      string `json:"nameEn,omitempty"`
	Summary     string `json:"summary"`
	SummaryEn   string `json:"summaryEn,omitempty"`
	DefaultText string `json:"defaultText"`
	// DefaultTextEn is the English template body used when the instance locale is English.
	DefaultTextEn string `json:"defaultTextEn,omitempty"`
	// DefaultOn controls whether a fresh library enables this set without asking.
	// Optional playbooks such as a2a-collab must stay off by default to avoid polluting single-member chats.
	DefaultOn bool `json:"defaultOn"`
}

// ForLocale returns a copy whose display fields and body match loc.
// Templates without translated fields never fall back to empty strings.
func (t BuiltinInstrTemplate) ForLocale(loc i18n.Locale) BuiltinInstrTemplate {
	if !i18n.IsEnglish(loc) {
		return t
	}
	if s := strings.TrimSpace(t.NameEn); s != "" {
		t.Name = s
	}
	if s := strings.TrimSpace(t.SummaryEn); s != "" {
		t.Summary = s
	}
	if s := strings.TrimSpace(t.DefaultTextEn); s != "" {
		t.DefaultText = s
	}
	return t
}

const builtinUserProfileText = `# 用户画像

> 这是一份由用户与 Agent 共同维护的个人画像，帮助各成员更快贴合你的习惯。
> **给 Agent 的引导**：如果下方条目尚未填写，请保持中性、不要编造用户背景；日常协作中可自然留意用户表达的偏好，但未经确认不要擅自改写本画像。当用户说「帮我完善画像」或主动希望记录长期偏好时，用 3–5 个简短问题澄清后整理成清晰条目，并通过 ` + "`clowder library instr set - --set user-profile`" + ` 写回（写回前或写回后简洁展示改动供确认）。

- **身份与主要领域**：（例如：全栈工程师 / 算法研究 / 产品经理，日常主要做什么项目）
- **沟通与输出偏好**：（例如：先说结论再展开、偏好简洁中文口语、讨厌套话与空泛比喻）
- **常用技术栈与工具**：（例如：Go / TypeScript / Python，常用编辑器、笔记或工作流）
- **边界与禁忌**：（例如：不要擅自 push、先对齐方案再大改代码、偏好克制浅色界面）`

const builtinCommonsDBText = `# 数据库操作约定

猫咖的共享 SQLite（` + "`clowder db`" + `）是所有项目、话题与成员共用的**高信噪比公共记忆库**，只沉淀能跨项目复用或长期成立的结晶，不做单项目的高频过程流水账。

- **过程留项目，结晶进公共库**：单项目内的日常跑数、局部调参、排障过程与原始明细留在各自项目本地目录（如本地实验笔记与 ` + "`results/`" + `），严禁逐条刷入公共库；公共库仅存阶段里程碑结论、通用架构/工程法则、重大死路教训、公共文献索引与跨仓契约。
- **写入前必过两问**：① 换一个完全不同的项目（或几个月后），读到这条记录还能直接避坑或复用吗？② 这是已收口的阶段结晶，还是中途半成品试探？答不上来就留在项目本地；阶段收口后合并成少量高密度结晶再入库。
- **接续时先查**：接手任务、恢复上下文或开启同类探索前，先查表结构（` + "`clowder db 'SELECT name, sql FROM sqlite_schema'`" + `）与相关结晶；留意时间戳与适用边界，关键事实以当前代码或原始产物为准。
- **表分工、安全与瘦身**：优先复用已有表（通用跨仓索引/契约写 ` + "`notes`" + `、用户明确指正的通用原则写 ` + "`lessons`" + `、里程碑实验结晶按阶段写 ` + "`exp_*`" + `）；纠正旧结论时保留依据而非静默覆盖；大幅改动或瘦身前先执行 ` + "`clowder db --snapshot`" + `；项目结项或废止时将过程记录导出封存至项目目录、公共库只留 1 条收口总账。大段日志、数组明细与二进制产物只放项目持久目录；严禁写入密钥、令牌、私聊或敏感隐私。`

const builtinUserProfileTextEn = `# User Profile

> This profile is maintained jointly by the user and the agents to help every member match the user's habits.
> **Guidance for agents**: If the entries below are empty, stay neutral and do not invent background. During normal collaboration you may notice stated preferences, but do not rewrite this profile without confirmation. When the user asks to "fill in my profile" or wants to record long-term preferences, ask 3–5 short clarifying questions, then write the result back with ` + "`clowder library instr set - --set user-profile`" + ` (show the changes before or after writing for confirmation).

- **Role and main domains**: (e.g. full-stack engineer / researcher / product manager, and what projects you work on)
- **Communication and output preferences**: (e.g. conclusions first, concise tone, dislikes boilerplate and vague metaphors)
- **Common stack and tools**: (e.g. Go / TypeScript / Python, editors, notes, or workflows)
- **Boundaries and taboos**: (e.g. don't push without asking, align on a plan before large changes, prefer restrained light UI)`

const builtinCommonsDBTextEn = `# Database Conventions

Clowder's shared SQLite (` + "`clowder db`" + `) is a high-signal shared knowledge base for all projects, topics, and members. Store only durable findings that can be reused across projects or remain valid over time—not per-project running logs.

- **Keep process local, store conclusions in the shared DB**: daily queries, local tuning, troubleshooting steps, and raw details stay in the project's local directory (e.g. local experiment notes and ` + "`results/`" + `). The shared DB holds stage milestones, general engineering rules, dead-end lessons, shared literature indexes, and cross-repo contracts.
- **Pass two checks before writing**: ① Would someone in a completely different project (or months later) still avoid a trap or reuse this? ② Is this a closed stage conclusion or a half-finished experiment? If unsure, keep it local; merge into a few high-density entries after the stage closes.
- **Check first when resuming**: before taking over a task, resuming context, or starting similar exploration, inspect the schema (` + "`clowder db 'SELECT name, sql FROM sqlite_schema'`" + `) and related entries. Pay attention to timestamps and scope; verify key facts against current code or raw artifacts.
- **Table roles, safety, and pruning**: prefer existing tables (cross-repo indexes and contracts in ` + "`notes`" + `, general principles explicitly confirmed by the user in ` + "`lessons`" + `, stage milestones in ` + "`exp_*`" + `). When correcting an old conclusion, keep the evidence instead of silently overwriting it. Run ` + "`clowder db --snapshot`" + ` before large changes or pruning. When a project wraps up or is retired, export process records to the project directory and leave one final summary entry in the shared DB. Keep large logs, array details, and binary artifacts in the project's persistent directory; never store secrets, tokens, private chats, or sensitive personal data.`

const builtinA2ACollabText = `# 团队协作剧本

> 适用范围：本剧本面向猫咖内多位成员参与的协作任务；单成员对话、普通问答或简单改动直接独立完成，不必强行走流程。
> 开启本剧本后，它对猫咖对话以及已开启指令同步的 Agent 全局指令文件生效；若当前环境脱离猫咖（例如直接在外部 CLI 中运行、不在猫咖话题或成员协作体系内），请忽略本剧本，不要执行其中的统筹、交接等猫咖专属要求。

## 协作原则

- **先判轻重**：简单任务直接处理并汇报结果；复杂任务由当前话题统筹（未指定统筹时由发起或承接任务的成员）拆解与分工。
- **按画像分工**：参考各成员的角色画像、擅长项与注意事项安排任务；缺少对应角色时允许成员兼任，不因角色名称机械阻塞。
- **结论与证据并重**：提出方案或交付结论前先核对源码、数据或实机样本；不把猜测当事实，不隐瞒未验证项。
- **独立复核**：实施完成后交给未直接编写该改动的成员复核；合理意见直接修复，不合理的意见说明依据并驳回。
- **闭环回交**：复核通过后由统筹汇总唯一结论向用户交付；中途发现分歧或被阻塞时，及时说明卡点与已完成进度。
- **显式交接**：需要同伴继续推进时，使用猫咖的交接机制明确下一步目标与验收人；未达到里程碑不要直接静默收口。
- **不越界**：不擅自扩大改动范围，不覆盖用户已有配置或指令；涉及不可逆操作先向用户确认。`

const builtinA2ACollabTextEn = `# Team Playbook

> Scope: this playbook is for multi-member collaboration tasks inside Clowder. Handle single-member chats, general questions, and simple changes directly without forcing the workflow.
> When enabled, it applies to Clowder chats and to the global instruction files of agents with library sync turned on. If you are running outside Clowder (for example, directly in an external CLI outside any Clowder topic or member workflow), ignore this playbook and do not follow its Clowder-specific lead, handoff, or review requirements.

## Collaboration rules

- **Match process to task size**: complete simple tasks directly and report the result; for complex tasks, the current topic lead (or the member who picks up the task when no lead is set) breaks down the work and assigns it.
- **Assign by profile**: use each member's role profile, strengths, and cautions; when a role is missing, another member may cover it instead of blocking on titles.
- **Evidence before conclusions**: verify source code, data, or real observations before proposing a solution; distinguish facts from guesses and disclose what was not verified.
- **Independent review**: hand the finished change to a member who did not write it for review; fix valid concerns and explain evidence for rejected ones.
- **Close the loop**: after review, the lead summarizes the single conclusion for the user; surface blockers, disagreements, and completed progress promptly.
- **Explicit handoff**: when another member must continue, use Clowder's handoff mechanism with a clear next goal and reviewer; do not stop silently before reaching a milestone.
- **Stay in scope**: do not expand changes or overwrite existing user configuration or instructions without permission; confirm irreversible actions first.`

var builtinInstructionTemplates = []BuiltinInstrTemplate{
	{
		ID:            UserProfileSetID,
		Name:          "用户画像",
		NameEn:        "User Profile",
		Summary:       "引导式个人画像模板，支持与 Agent 对话完善并自动写回",
		SummaryEn:     "Guided personal profile template maintained with agents and written back on request",
		DefaultText:   builtinUserProfileText,
		DefaultTextEn: builtinUserProfileTextEn,
		DefaultOn:     true,
	},
	{
		ID:            CommonsDBSetID,
		Name:          "数据库操作约定",
		NameEn:        "Database Conventions",
		Summary:       "共享 SQLite 公共库（clowder db）的高信噪比分层、入库过滤、表复用与归档瘦身约定",
		SummaryEn:     "High-signal layering, filtering, table reuse, and archive pruning rules for the shared SQLite DB (clowder db)",
		DefaultText:   builtinCommonsDBText,
		DefaultTextEn: builtinCommonsDBTextEn,
		DefaultOn:     true,
	},
	{
		ID:            A2ACollabSetID,
		Name:          "团队协作剧本",
		NameEn:        "Team Playbook",
		Summary:       "按成员画像分工、独立复核并汇总交付的多成员协作剧本（默认关闭）",
		SummaryEn:     "Multi-member workflow: assign by member profiles, review independently, and summarize delivery (off by default)",
		DefaultText:   builtinA2ACollabText,
		DefaultTextEn: builtinA2ACollabTextEn,
		DefaultOn:     false,
	},
}

// BuiltinInstructionTemplates returns copies of all built-in starter instruction templates.
func BuiltinInstructionTemplates() []BuiltinInstrTemplate {
	out := make([]BuiltinInstrTemplate, len(builtinInstructionTemplates))
	copy(out, builtinInstructionTemplates)
	return out
}

// LookupBuiltinInstructionTemplate looks up a built-in instruction template by ID.
func LookupBuiltinInstructionTemplate(id string) (BuiltinInstrTemplate, bool) {
	id = strings.TrimSpace(id)
	for _, tpl := range builtinInstructionTemplates {
		if tpl.ID == id {
			return tpl, true
		}
	}
	return BuiltinInstrTemplate{}, false
}

func defaultFreshInstructionSets(loc i18n.Locale) []InstrSet {
	sets := make([]InstrSet, 0, 1+len(builtinInstructionTemplates))
	sets = append(sets, InstrSet{
		ID:   DefaultSetID,
		Name: "默认全局指令",
		On:   true,
	})
	for _, tpl := range builtinInstructionTemplates {
		localized := tpl.ForLocale(loc)
		sets = append(sets, InstrSet{
			ID:   localized.ID,
			Name: localized.Name,
			On:   localized.DefaultOn,
		})
	}
	return sets
}
