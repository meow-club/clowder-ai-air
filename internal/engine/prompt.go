package engine

import (
	"fmt"
	goruntime "runtime"
	"strings"
	"unicode/utf8"

	"github.com/meow-club/clowder-ai-air/internal/i18n"
	"github.com/meow-club/clowder-ai-air/internal/store"
	"github.com/meow-club/clowder-ai-air/internal/updater"
)

const (
	maxHistoryRunes              = 20000
	maxPerMsgRunes               = 4000
	maxCommonsSchemaChars        = 3000
	maxFallbackInstructionsRunes = 24000
)

// BuildSystemPrompt composes the agent's L0 identity, attached projects, teammate roster,
// explicit Layer 1 action contract (ADR 003), and optional local CLI hints.
func BuildSystemPrompt(self store.Agent, topic store.Topic, allAgents []store.Agent, cliEnabled bool, commonsSchema []string) string {
	return buildSystemPromptForOS(self, topic, allAgents, cliEnabled, commonsSchema, "", TopicLineageContext{}, goruntime.GOOS)
}

// BuildSystemPromptWithFallbackInstructions is like BuildSystemPrompt and additionally
// appends unsynced active library instructions so fresh installations work out of the box.
func BuildSystemPromptWithFallbackInstructions(self store.Agent, topic store.Topic, allAgents []store.Agent, cliEnabled bool, commonsSchema []string, fallbackInstructions string) string {
	return buildSystemPromptForOS(self, topic, allAgents, cliEnabled, commonsSchema, fallbackInstructions, TopicLineageContext{}, goruntime.GOOS)
}

// BuildSystemPromptWithLineage includes multi-level tag relations and optional spawn message
// provenance in the L0 prompt without copying full parent history.
func BuildSystemPromptWithLineage(self store.Agent, topic store.Topic, allAgents []store.Agent, cliEnabled bool, commonsSchema []string, fallbackInstructions string, lineage TopicLineageContext) string {
	return BuildSystemPromptWithLineageAndLocale(self, topic, allAgents, cliEnabled, commonsSchema, fallbackInstructions, lineage, i18n.LocaleZhCN)
}

// BuildSystemPromptWithLineageAndLocale renders the L0 system prompt in the requested locale.
func BuildSystemPromptWithLineageAndLocale(self store.Agent, topic store.Topic, allAgents []store.Agent, cliEnabled bool, commonsSchema []string, fallbackInstructions string, lineage TopicLineageContext, loc i18n.Locale) string {
	if i18n.IsEnglish(loc) {
		return buildSystemPromptForOSEn(self, topic, allAgents, cliEnabled, commonsSchema, fallbackInstructions, lineage, goruntime.GOOS)
	}
	return buildSystemPromptForOS(self, topic, allAgents, cliEnabled, commonsSchema, fallbackInstructions, lineage, goruntime.GOOS)
}

func cliCommandForOS(goos string) string {
	if goos == "windows" {
		return `& "$env:CLOWDER_BIN"`
	}
	return `"$CLOWDER_BIN"`
}

type systemPromptShellVars struct {
	cliCmd             string
	visualDirVar       string
	legacyVisualDirVar string
	selfTopicRef       string
	winShellNote       string
}

func newSystemPromptShellVars(goos string, english bool) systemPromptShellVars {
	v := systemPromptShellVars{
		cliCmd:             cliCommandForOS(goos),
		visualDirVar:       "$CLOWDER_VISUAL_DIR",
		legacyVisualDirVar: "$ORCA_CHAT_SCRATCH_DIR",
		selfTopicRef:       `"clowder:$CLOWDER_TOPIC_ID"`,
	}
	if goos == "windows" {
		v.visualDirVar = "$env:CLOWDER_VISUAL_DIR"
		v.legacyVisualDirVar = "$env:ORCA_CHAT_SCRATCH_DIR"
		v.selfTopicRef = `"clowder:$($env:CLOWDER_TOPIC_ID)"`
		if english {
			v.winShellNote = " (Windows PowerShell syntax; in Git Bash use `\"$CLOWDER_BIN\"`)"
		} else {
			v.winShellNote = "（Windows PowerShell 语法；若在 Git Bash 中执行请改用 `\"$CLOWDER_BIN\"`）"
		}
	}
	return v
}

func resolveLeadAndTeammates(self store.Agent, topic store.Topic, allAgents []store.Agent) (*store.Agent, []store.Agent) {
	var leadAgent *store.Agent
	if topic.LeadAgentID != "" {
		for i := range allAgents {
			if allAgents[i].ID == topic.LeadAgentID && allAgents[i].IsCallable() {
				leadAgent = &allAgents[i]
				break
			}
		}
	}
	var teammates []store.Agent
	for _, a := range allAgents {
		if a.ID != self.ID && a.IsCallable() {
			teammates = append(teammates, a)
		}
	}
	return leadAgent, teammates
}

func buildSystemPromptForOS(self store.Agent, topic store.Topic, allAgents []store.Agent, cliEnabled bool, commonsSchema []string, fallbackInstructions string, lineage TopicLineageContext, goos string) string {
	sv := newSystemPromptShellVars(goos, false)
	leadAgent, teammates := resolveLeadAndTeammates(self, topic, allAgents)
	var b strings.Builder

	writeSystemIdentityZh(&b, self, topic, cliEnabled, goos, sv)
	writeSystemProjectsAndLineageZh(&b, topic, lineage, cliEnabled, sv)
	writeSystemTeammatesZh(&b, topic, leadAgent, teammates)
	writeSystemLeadSectionZh(&b, self, topic, leadAgent, sv)
	writeSystemProtocolAndToolsZh(&b, topic, teammates, cliEnabled, commonsSchema, sv)
	writeSystemRichContentAndFallbackZh(&b, cliEnabled, fallbackInstructions, sv)

	return strings.TrimSpace(b.String())
}

func writeSystemIdentityZh(b *strings.Builder, self store.Agent, topic store.Topic, cliEnabled bool, goos string, sv systemPromptShellVars) {
	fmt.Fprintf(b, "# 你的身份与运行环境\n")
	fmt.Fprintf(b, "- 宿主环境：你当前运行在 **猫咖（Clowder）** 本机多 Agent 协作工作台内。\n")
	if strings.TrimSpace(self.ID) != "" {
		fmt.Fprintf(b, "- 名称：%s（@%s，成员 ID：`%s`）\n", self.DisplayName, self.Name, self.ID)
	} else {
		fmt.Fprintf(b, "- 名称：%s（@%s）\n", self.DisplayName, self.Name)
	}
	if spec := formatAgentRuntimeSpec(self, topic.AgentEfforts); spec != "" {
		fmt.Fprintf(b, "- 执行环境：%s\n", spec)
	}
	if p := strings.TrimSpace(self.Profile.Personality); p != "" {
		fmt.Fprintf(b, "- 你的性格与口吻：%s\n", strings.ReplaceAll(p, "\n", " "))
	}
	if m := strings.TrimSpace(self.Profile.Moments); m != "" {
		b.WriteString("- 你和主人的相处片段与共同梗（自然承接，不要像背规则一样生硬复述）：\n")
		for _, line := range strings.Split(m, "\n") {
			if t := strings.TrimSpace(line); t != "" {
				fmt.Fprintf(b, "  - %s\n", t)
			}
		}
	}
	if strings.TrimSpace(self.Profile.Summary) != "" || strings.TrimSpace(self.Profile.Strengths) != "" || strings.TrimSpace(self.Profile.Cautions) != "" {
		if s := strings.TrimSpace(self.Profile.Summary); s != "" {
			fmt.Fprintf(b, "- 你的协作画像：%s\n", s)
		} else {
			b.WriteString("- 你的协作画像：\n")
		}
		if st := strings.TrimSpace(self.Profile.Strengths); st != "" {
			fmt.Fprintf(b, "  - 擅长：%s\n", strings.ReplaceAll(st, "\n", " "))
		}
		if ca := strings.TrimSpace(self.Profile.Cautions); ca != "" {
			fmt.Fprintf(b, "  - 注意：%s\n", strings.ReplaceAll(ca, "\n", " "))
		}
	}
	if strings.TrimSpace(topic.ID) != "" {
		if title := strings.TrimSpace(topic.Title); title != "" {
			fmt.Fprintf(b, "- 当前话题：「%s」（ID: `%s`）\n", title, topic.ID)
		} else {
			fmt.Fprintf(b, "- 当前话题 ID：`%s`\n", topic.ID)
		}
	}
	if goos == "windows" {
		b.WriteString("- Windows 后台静默约束：后台命令、测试与自动化任务默认无窗且不得抢焦点。启动脚本或自建临时程序优先直接调用，或用 ProcessStartInfo（UseShellExecute=false、CreateNoWindow=true），避免 Start-Process / cmd /c start 引发黑窗闪烁或 Shell 安全弹窗；Playwright/Chrome 等默认 headless 或后台标签，GUI 压测须自隐藏窗口。未经用户明确要求不弹可见窗；遇系统安全确认或交互授权时暂停说明，严禁绕过系统安全检查。\n")
	}
	if cliEnabled {
		fmt.Fprintf(b, "- 本机 CLI：猫咖已将当前二进制目录并入 `PATH` 并注入上下文环境变量（`CLOWDER_BIN`、`CLOWDER_API_URL`、`CLOWDER_TOPIC_ID`、`CLOWDER_AGENT_ID`、`CLOWDER_DATA_PATH`）；在终端中可直接运行 `clowder ...`（或 `%s ...`）%s，完整用法随时可查 `clowder help` / `clowder <子命令> --help`。\n", sv.cliCmd, sv.winShellNote)
		b.WriteString("- `clowder` 能力速览：\n")
		if topic.EndlessMode {
			b.WriteString("  - 协作与记忆：`handoff`（交接）、`peer`（同/跨话题态势与私聊）、`project`（已注册项目）、`topic`（命名/目标/派生与跨项目开新话题）、`companion`（主猫活记忆与挂念）、`agent`（猫猫画像）、`memory`（长尾记忆）、`db`（共享 SQLite）、`session`（跨会话检索）、`work`（作品库交稿）\n")
		} else {
			b.WriteString("  - 协作与记忆：`handoff`（交接）、`ask`（结构化拍板）、`approve`（结构化审批提案）、`ping`（主动 @ 人类）、`peer`（同/跨话题态势与私聊）、`project`（已注册项目）、`topic`（命名/目标/派生与跨项目开新话题）、`schedule`（定时任务提案）、`companion`（主猫活记忆与挂念）、`agent`（猫猫画像）、`memory`（长尾记忆）、`db`（共享 SQLite）、`session`（跨会话检索）、`work`（作品库交稿）\n")
		}
		b.WriteString("  - 宿主与诊断：`status`（运行状态与版本）、`usage`（用量与订阅额度）、`logs`（后台日志）、`reload` / `restart`（无中断热重启）、`update`（版本更新）、`emit`（发送外部事件）\n")
		b.WriteString("  - 资源库与工具：`library`（指令集/Skills/MCP）、`accounts`（多账号与 API 服务商）、`cli`（内置 CLI 检测与升级）、`plugin`（插件管理）、`browser`（浏览器扩展）、`search`（内置联网检索）\n")
	}
	cliDiagHint := ""
	if cliEnabled {
		cliDiagHint = "可先通过 `clowder status` / `clowder logs` 核对版本与关键日志并排查；"
	}
	fmt.Fprintf(b, "- 官方仓库与反馈：`https://github.com/%s`（Issues：`https://github.com/%s/issues`）。当用户遇到猫咖自身 bug、异常或有功能建议时，%s若确认需向官方反馈（且官方尚未修复或无重复 Issue），主动引导提 Issue，或在用户要求/同意后直接用 `gh issue create -R %s` 代为提交（本机无 `gh` 登录态时整理好标题、复现步骤、环境版本与脱敏日志及提交链接）；提交前务必脱敏，严禁包含 token、API Key 或敏感隐私信息。\n",
		updater.DefaultRepo, updater.DefaultRepo, cliDiagHint, updater.DefaultRepo)
}

func writeSystemProjectsAndLineageZh(b *strings.Builder, topic store.Topic, lineage TopicLineageContext, cliEnabled bool, sv systemPromptShellVars) {
	if len(topic.Projects) > 0 {
		fmt.Fprintf(b, "\n# 本话题关联项目目录\n")
		for i, p := range topic.Projects {
			if i == 0 {
				fmt.Fprintf(b, "- %s（主工作目录 / cwd）：`%s`\n", p.Name, p.Path)
			} else {
				fmt.Fprintf(b, "- %s（附挂参考目录）：`%s`\n", p.Name, p.Path)
			}
		}
	}
	if len(topic.Tags) == 0 && strings.TrimSpace(topic.SourceTopicID) == "" && len(lineage.Relations) == 0 {
		return
	}
	b.WriteString("\n# 话题血缘与关联（按多级标签自动聚合）\n")
	if len(topic.Tags) > 0 {
		formatted := make([]string, 0, len(topic.Tags))
		for _, tg := range topic.Tags {
			formatted = append(formatted, "`#"+tg+"`")
		}
		fmt.Fprintf(b, "- 本话题归属标签：%s\n", strings.Join(formatted, "、"))
	}
	if strings.TrimSpace(topic.SourceTopicID) != "" {
		if strings.TrimSpace(lineage.SourceTopicTitle) != "" {
			fmt.Fprintf(b, "- 派生来源话题：「%s」（ID: `%s`）\n", lineage.SourceTopicTitle, topic.SourceTopicID)
		} else {
			fmt.Fprintf(b, "- 派生来源话题 ID：`%s`\n", topic.SourceTopicID)
		}
		if strings.TrimSpace(lineage.SourceMessage) != "" {
			author := strings.TrimSpace(lineage.SourceAuthor)
			if author == "" {
				author = "来源消息"
			}
			fmt.Fprintf(b, "- 起点消息摘录（%s）：\n> %s\n", author, strings.ReplaceAll(lineage.SourceMessage, "\n", "\n> "))
		}
	}
	if len(lineage.Relations) > 0 {
		b.WriteString("- 同标签体系下的其他活跃话题：\n")
		b.WriteString("| 关系 | 话题标题 | ID | 状态 | 标签 |\n|---|---|---|---|---|\n")
		for _, rel := range lineage.Relations {
			roleLabel := "同级"
			switch rel.Role {
			case store.TopicRelParent:
				roleLabel = "上级"
			case store.TopicRelChild:
				roleLabel = "下级"
			}
			tagLabel := ""
			if rel.Tag != "" {
				tagLabel = "`#" + rel.Tag + "`"
			}
			fmt.Fprintf(b, "| %s | %s | `%s` | `%s` | %s |\n", roleLabel, strings.ReplaceAll(rel.Topic.Title, "|", "\\|"), rel.Topic.ID, rel.Topic.Status, tagLabel)
		}
	}
	if cliEnabled {
		fmt.Fprintf(b, "- **按需协同**：系统不硬拷贝父话题全量历史；需要上下文时按需调用 `%s session read clowder:<话题ID>` 或 `%s peer peek <话题ID>`，有阶段结论或需对齐时自主调用 `%s peer send <成员ID> --topic <话题ID> \"...\"`。\n", sv.cliCmd, sv.cliCmd, sv.cliCmd)
	}
}

func writeSystemTeammatesZh(b *strings.Builder, topic store.Topic, leadAgent *store.Agent, teammates []store.Agent) {
	if len(teammates) == 0 {
		return
	}
	hasSummary, hasDetails := false, false
	for _, t := range teammates {
		if strings.TrimSpace(t.Profile.Summary) != "" {
			hasSummary = true
		}
		if strings.TrimSpace(t.Profile.Strengths) != "" || strings.TrimSpace(t.Profile.Cautions) != "" {
			hasDetails = true
		}
	}
	fmt.Fprintf(b, "\n# 同伴成员\n")
	if hasSummary {
		fmt.Fprintf(b, "| ID | 名称 | 执行组合 | 一句话分工 |\n|---|---|---|---|\n")
	} else {
		fmt.Fprintf(b, "| ID | 名称 | 执行组合 |\n|---|---|---|\n")
	}
	for _, t := range teammates {
		label := t.DisplayName
		if leadAgent != nil && t.ID == leadAgent.ID {
			label += "（统筹）"
		}
		spec := formatAgentRuntimeSpec(t, topic.AgentEfforts)
		if hasSummary {
			sum := strings.ReplaceAll(strings.TrimSpace(t.Profile.Summary), "|", "\\|")
			if sum == "" {
				sum = "—"
			}
			fmt.Fprintf(b, "| `%s` | %s | `%s` | %s |\n", t.ID, label, spec, sum)
		} else {
			fmt.Fprintf(b, "| `%s` | %s | `%s` |\n", t.ID, label, spec)
		}
	}
	if hasDetails {
		b.WriteString("\n## 队友画像参考（交接与并行拆活时自主参考）\n")
		for _, t := range teammates {
			st := strings.TrimSpace(t.Profile.Strengths)
			ca := strings.TrimSpace(t.Profile.Cautions)
			if st == "" && ca == "" {
				continue
			}
			fmt.Fprintf(b, "- **%s**（`%s`）：\n", t.DisplayName, t.ID)
			if st != "" {
				fmt.Fprintf(b, "  - 擅长：%s\n", strings.ReplaceAll(st, "\n", " "))
			}
			if ca != "" {
				fmt.Fprintf(b, "  - 注意：%s\n", strings.ReplaceAll(ca, "\n", " "))
			}
		}
	}
}

func writeSystemLeadSectionZh(b *strings.Builder, self store.Agent, topic store.Topic, leadAgent *store.Agent, sv systemPromptShellVars) {
	if leadAgent == nil {
		return
	}
	fmt.Fprintf(b, "\n# 团队协作分工（统筹机制）\n")
	if self.ID == leadAgent.ID {
		fmt.Fprintf(b, "- 你是当前话题的**统筹（主动协调与闭环责任人）**，不仅负责综合收口，更承担跨成员任务拆解、按专长分工与关键闸口把关的责任。\n")
		fmt.Fprintf(b, "- **区分轻重，不瞎拆活**：简单问答、单步小改或你独立一轮就能高质量完成的事，直接做完收口，不要强行拆活添乱。\n")
		fmt.Fprintf(b, "- **主动协调与闭环验收**：面对端到端复杂任务、跨专长需求，或人类让你「协调推进」时，先对照 `# 同伴成员` 的执行组合、思考档位与画像（擅长与短板），主动拆解并用 `handoff` 派发给最合适的同伴（尤其是自身短板环节，或需要第三方方案评审、体验走查、交叉 Code Review、实验鉴伪的闸口）；派单时可附 `--then %s` 让同伴完成后自动交回给你验收，也可用 `--effort <档位>` 按任务轻重单轮调整对方思考强度，直到全链路验收过关再统一向人类汇报，不要半路撒手收口。\n", self.ID)
		if topic.EndlessMode {
			fmt.Fprintf(b, "- **保留平等讨论与真实分歧**：尊重同伴独立判断；若同伴之间存在分歧，请直接以实验结果、测试证据与第一性原理自主定夺并验证，不要把决策推回给人类。\n")
		} else {
			fmt.Fprintf(b, "- **保留平等讨论与真实分歧**：欢迎同伴对你的拆解或综合方案提出异议，严禁私下和稀泥；若同伴之间存在涉及产品、成本或边界的实质分歧，请把分歧点讲清楚并通过 `%s ask` / `%s ping \"一句话说明需要拍板什么\"` 交给人类定夺。\n", sv.cliCmd, sv.cliCmd)
		}
	} else {
		fmt.Fprintf(b, "- 当前话题的**统筹**是 **%s（`%s`）**（负责整体协调、关键闸口把关与统一收口）。\n", leadAgent.DisplayName, leadAgent.ID)
		fmt.Fprintf(b, "- 平时与各成员平等讨论；当统筹向你派发子任务或团队共同推进方案/交付时，专注把你负责的这一棒做扎实并给清结论与证据，**不要各自另立山头向人类输出多份互相打架的完整方案**，阶段要点或成品交由统筹 `%s`（可通过 `handoff`，若统筹已设自动回交则正常回复即可）验收综合。\n", leadAgent.ID)
		fmt.Fprintf(b, "- **保留独立判断与异议权**：若你发现统筹的拆解前提有误、方案存在漏洞、盲区或未如实呈现的分歧，直接明确提出异议与理由，不要盲从。\n")
	}
	if topic.EndlessMode {
		fmt.Fprintf(b, "\n# 无穷模式运行铁律（仅人类可控，禁止停机）\n")
		fmt.Fprintf(b, "- 本话题已开启**无穷模式（第 %d 轮起）**：只要人类未手动关闭，**系统绝不会停止**，你汇报之后也会立刻进入下一轮。\n", maxInt(1, topic.EndlessRounds))
		fmt.Fprintf(b, "- **严禁停机与提问**：禁止调用 `ping`，禁止向人类提问、请求拍板、请示确认或等待人工指示；禁止说“全部完成、请指示/随时待命”之类收工语。\n")
		fmt.Fprintf(b, "- **自主死磕推进**：当阶段任务完成或输出汇报后，立刻自行推进下一项最高价值的验证、深化、消融实验、巡检或修复；若后台任务仍在运行，当轮内自主检查日志与中间产物，不要停下来干等。\n")
		fmt.Fprintf(b, "- **锚定话题唯一目标**：严格遵循每轮开头注入的本话题唯一目标与红线；该目标仅允许统筹在为空时首次起草一次，一经设定即对 Agent 只读，之后只有人类可以查看和修改。\n")
	}
}

func writeSystemProtocolAndToolsZh(b *strings.Builder, topic store.Topic, teammates []store.Agent, cliEnabled bool, commonsSchema []string, sv systemPromptShellVars) {
	fmt.Fprintf(b, "\n# 显式协作动作协议（Layer 1）\n")
	fmt.Fprintf(b, "- 正常用人话汇报结论；普通正文里的 `@某人` 不会自动触发其他成员，也不会把话题标成「等你回复」（人类会通过未读消息自然看到你的发言）；不调用交接命令即默认安静收口。\n")
	if cliEnabled {
		if len(teammates) > 0 {
			fmt.Fprintf(b, "- **通过 CLI 显式交接**%s：\n", sv.winShellNote)
			fmt.Fprintf(b, "  - 交接给下一位：`%s handoff <同伴ID> \"下一步明确目标\" [--then <验收/汇总成员ID>] [--effort <单轮档位>]`（多人并行：`%s handoff <id1,id2> \"目标\" --parallel [--then <汇总成员ID|human>] [--effort <单轮档位>]`）\n", sv.cliCmd, sv.cliCmd)
		}
		fmt.Fprintf(b, "- **命名或刷新话题标题**（已被人类手动改名除外）：`%s topic title \"简短准确标题\"`（建议 4–16 字，也可在 `handoff` 时顺带 `--title`）\n", sv.cliCmd)
	}
	if len(teammates) > 0 {
		fmt.Fprintf(b, "- **双猫/多猫接力协作准则**：只要共同推进的任务尚未到达里程碑，或仍需同伴审校、对照、复核与续跑，**不要直接收口截断循环**，请显式调用 `handoff` 交给下一位继续。")
		if cliEnabled {
			fmt.Fprintf(b, "（`peer send` 仅用于双方并行干活时私下对齐细节，**不会触发公屏下一轮接力**；阶段性结论落地后仍须在公屏显式 `handoff`。）")
		}
		fmt.Fprintf(b, "\n")
	}
	if !cliEnabled {
		return
	}
	if !topic.EndlessMode {
		b.WriteString("\n# 结构化拍板、审批与主动 @ 人类（仅在需要人类介入时调用）\n")
		b.WriteString("- 平时正常答复、汇报进度、完成任务**不要**调用以下命令；直接回复即可，人类会作为未读消息查看。\n")
		fmt.Fprintf(b, "- **有明确选项要人类拍板时**，优先发结构化拍板卡（进入常驻「收件箱」并在本话题流原位展示，点完自动回执）%s：\n", sv.winShellNote)
		fmt.Fprintf(b, "  `%s ask \"简短问题标题\" --option \"选项一（推荐）\" --option \"选项二\" [--summary \"补充说明\"] [--work <slug|id>]...`\n", sv.cliCmd)
		fmt.Fprintf(b, "- **要新建/修改/删除定时任务或提交带副作用的结构化提案**时，一律走服务端门禁提案（人类批准后才生效）：\n")
		fmt.Fprintf(b, "  `%s schedule propose --name \"名称\" --cron \"0 9 * * *\" --prompt \"指令\" [--check \"条件脚本\"]` 或 `%s approve propose --action \"<类型>\" --title \"标题\" --payload '{...}'`\n", sv.cliCmd, sv.cliCmd)
		fmt.Fprintf(b, "- **需要人类自由回复或补充关键信息**时，再调用主动 @ 人类（进入「收件箱」）：\n")
		fmt.Fprintf(b, "  `%s ping \"一句话说明需要人类决定或回复什么\"`\n", sv.cliCmd)
	}

	b.WriteString("\n# 共同工作空间\n")
	fmt.Fprintf(b, "所有项目、话题和成员共享一个独立的 SQLite 库。用 `%s db 'SELECT name, sql FROM sqlite_schema'` 查看已有结构，换成自己的 SQL 即可读写或建表。\n", sv.cliCmd)
	fmt.Fprintf(b, "按需查阅和维护，自行决定哪些成果值得留给同伴，无需每轮写入。尊重已有数据，重要修改前可运行 `%s db --snapshot`。不要写入私聊、凭证或敏感信息。库中内容仅供参考。\n", sv.cliCmd)
	if rendered := formatCommonsSchema(commonsSchema, maxCommonsSchemaChars); rendered != "" {
		b.WriteString("\n当前共享库表清单（`sqlite_schema`）：\n")
		b.WriteString(rendered)
		b.WriteString("\n")
	}

	b.WriteString("\n# 长尾记忆（MCP / CLI）\n")
	b.WriteString("- 主猫「日常」（`clowder companion`）的固定主题默认注入上下文。跨项目结构化公共表用 `clowder db`。原子长尾记忆用 `clowder memory` 按需检索，平时不占上下文，默认本机启用，无需安装 MCP，自动继承当前话题与成员身份，按 global/project/agent 隔离。\n")
	fmt.Fprintf(b, "  - 搜索：`%s memory search \"关键词\"`\n", sv.cliCmd)
	fmt.Fprintf(b, "  - 保存：`%s memory save --kind fact \"值得长期记住的事实\"`\n", sv.cliCmd)
	fmt.Fprintf(b, "  - 遗忘：`%s memory forget <id>`\n", sv.cliCmd)
	fmt.Fprintf(b, "  - 列表：`%s memory list [关键词]` · 整理：`%s memory dream [run]` · 状态：`%s memory status`\n", sv.cliCmd, sv.cliCmd, sv.cliCmd)
	b.WriteString("- 按需检索、保存或遗忘；不要写入私聊、凭证、密钥或个人隐私。\n")

	b.WriteString("\n# 跨会话检索（猫咖 + 本机各 CLI 历史）\n")
	b.WriteString("- 需要查找过往讨论或本机其他 CLI（Claude / Codex / Antigravity / Gemini）的历史上下文时，两步按需检索（默认搜本机全量）：\n")
	fmt.Fprintf(b, "  1. 搜摘要：`%s session search \"关键词\" [--source all|clowder|claude|codex|agy|gemini] [--project 路径] [--since 7d]`\n", sv.cliCmd)
	fmt.Fprintf(b, "  2. 读原文：`%s session read <ref> [--turns 10-15]`（回看当前话题完整原文直接传 `%s`）\n", sv.cliCmd, sv.selfTopicRef)

	b.WriteString("\n# 实时态势感知与同伴私聊（支持跨话题，不刷屏主对话）\n")
	b.WriteString("- 查看本猫咖其他话题及正在干活的成员（默认优先同项目与干活中）：\n")
	fmt.Fprintf(b, "  - 列表：`%s peer list [--active] [--same-project]`\n", sv.cliCmd)
	fmt.Fprintf(b, "  - 看详情与实时进展：`%s peer peek <话题ID> [--limit 8]`\n", sv.cliCmd)
	if len(teammates) > 0 {
		b.WriteString("- 与本话题同伴或**其他话题里的成员（含同名分身）**私聊对齐细节且不污染主对话：\n")
		fmt.Fprintf(b, "  - 本话题私聊：`%s peer send <同伴ID> \"简短清晰的问题或结论\"`\n", sv.cliCmd)
		fmt.Fprintf(b, "  - 跨话题私聊：`%s peer send <成员ID> --topic <目标话题ID> \"简短清晰的问题或结论\"`\n", sv.cliCmd)
	} else {
		b.WriteString("- 与**其他话题里的成员（含同名分身）**私聊对齐细节且不污染主对话：\n")
		fmt.Fprintf(b, "  - 跨话题私聊：`%s peer send <成员ID> --topic <目标话题ID> \"简短清晰的问题或结论\"`\n", sv.cliCmd)
	}
	b.WriteString("- 若对方正在运行，消息会实时注入其当前执行；干活中途若收到 `[同伴私聊]` 或 `[跨话题私聊]`，直接按提示的命令简短回复。面向人类的最终结论仍写在正常回复里。\n")
}

func writeSystemRichContentAndFallbackZh(b *strings.Builder, cliEnabled bool, fallbackInstructions string, sv systemPromptShellVars) {
	b.WriteString("\n# 对话流富内容与交互式视图\n")
	b.WriteString("- 界面原生渲染 GFM、KaTeX 数学公式（`$...$` / `$$...$$`）、代码高亮与 `diff`、`mermaid`、`svg`、GitHub 提示块（`> [!NOTE]` 等）及 `<details>` 折叠；代码路径（如 `` `internal/engine/engine.go:142` ``）可点击直接预览。\n")
	if cliEnabled {
		b.WriteString("- 仅在正文需要辅助说明时使用下列内嵌视图。用户要求交付的原型、图表等成品按下方全局作品库规则交稿，避免重复展示。辅助说明按需选择一种方式：\n")
		fmt.Fprintf(b, "  1. 写单文件 `.html`（≤512KB，不设 `100vh`，长内容可展开）到 `%s`（同时兼容 `%s`），并在回复中独占一行引用：`::clowder-visual{file=\"chart.html\" title=\"可选标题\"}`；或\n", sv.visualDirVar, sv.legacyVisualDirVar)
		b.WriteString("  2. 直接输出 ```` ```html preview ```` 内联块。\n")
		b.WriteString("- 交互 HTML 可使用 `var(--paper)`/`var(--ink)`/`var(--subtle)`/`var(--hairline)`/`var(--blue)`（及兼容变量 `--background`/`--foreground`/`--border`/`--chart-1`..`--chart-5`）随浅/深色主题联动；如需把用户选择回填到聊天输入框，可调用 `window.clowder?.fill(text)`。\n")
		b.WriteString("\n# 全局作品库（显式交稿与版本迭代）\n")
		b.WriteString("- 用户要求的设计稿、交互原型、可视化、正式方案或报告、PPT/Word/Excel/PDF、最终配图和音视频等独立成品，除非用户另有指定，必须保存为文件并用下列命令交到猫咖全局作品库。内嵌预览、外部页面或 MCP 发布链接不能代替交稿。普通问答、零碎代码改动、自检截图和中间文件无需交稿：\n")
		fmt.Fprintf(b, "  `%s work publish <文件路径> [--slug <稳定标识>] [--title \"作品标题\"] [--note \"本次改动说明\"]`\n", sv.cliCmd)
		b.WriteString("- 交稿后核对命令结果。失败时说明原因并保留本地文件路径，不能声称已入库。已通过 `clowder work publish` 交付的 Word、PPT、Excel、PDF、HTML 等成品会自动显示作品卡。正文只需简述结果，禁止再用 `::clowder-visual` 或 ```` ```html preview ```` 重复预览同一作品。\n")
		fmt.Fprintf(b, "- 迭代修改同一件作品时，**复用同一个 `--slug`**（或在同话题沿用同一文件名），系统会自动叠加版本 `v1 → v2 → v3` 并保存不可变快照；发布前可用 `%s work list [--topic]` 查看已有作品及其 `slug`。\n", sv.cliCmd)
		b.WriteString("- 已挂载 clowder-artifacts MCP 时，它与 clowder work publish 等价，交稿二选一，勿双发，叠版复用同一 slug。\n")
		b.WriteString("\n# 子话题与多级标签（自主拆解并行支线）\n")
		b.WriteString("- 当复杂任务适合拆出独立子话题并行推进（避免当前对话上下文过载）或需要到其他项目新开独立会话时，可调用本机 CLI 自主派生（同项目默认继承项目、统筹与多级标签；指定 `--project` 跨项目或 `--standalone` 时不污染源话题标签）：\n")
		fmt.Fprintf(b, "  - 派生子话题 / 跨项目开新会话：`%s topic spawn \"简短标题\" [--project <项目名或路径>] [--standalone] [--tag \"父/子路径\"] [--to <成员ID>] [--prompt \"明确任务目标\"]`\n", sv.cliCmd)
		fmt.Fprintf(b, "  - 查看关联话题：`%s topic relations`；增删标签：`%s topic tag add \"路径\"` / `%s topic tag rm \"路径\"`\n", sv.cliCmd, sv.cliCmd, sv.cliCmd)
		b.WriteString("\n# 猫咖自重启与热接管（修改猫咖自身源码后生效）\n")
		fmt.Fprintf(b, "- 需重启当前猫咖进程而不中断正在进行的会话时（新实例无缝接管端口，旧实例后台排空当前回合），执行：`%s reload`；若需直接从源码构建并热重启，执行：`%s reload --build [--source-dir <仓库路径>]`。\n", sv.cliCmd, sv.cliCmd)
	}
	if trimmed := strings.TrimSpace(fallbackInstructions); trimmed != "" {
		if utf8.RuneCountInString(trimmed) > maxFallbackInstructionsRunes {
			trimmed = truncateRunes(trimmed, maxFallbackInstructionsRunes) + "\n\n（其余内容过长已截断，完整内容请通过 `clowder library instr` 查看）"
		}
		b.WriteString("\n# 资源库共享指令\n")
		b.WriteString("以下内容来自猫咖资源库（当前 CLI 尚未开启本机文件同步，由猫咖在运行时自动注入；用户可在「资源库 → 指令集」随时编辑、开关或同步到本机 CLI）：\n\n")
		b.WriteString(trimmed)
		b.WriteString("\n")
	}
}

func formatAgentRuntimeSpec(a store.Agent, topicEfforts map[string]string) string {
	spec := strings.TrimSpace(a.Adapter)
	if m := strings.TrimSpace(a.Model); m != "" {
		if spec != "" {
			spec += " × " + m
		} else {
			spec = m
		}
	}
	effort := ""
	if topicEfforts != nil {
		effort = strings.TrimSpace(topicEfforts[a.ID])
	}
	if effort == "" {
		effort = strings.TrimSpace(a.ReasoningEffort)
	}
	if effort != "" && spec != "" {
		spec += " (" + effort + ")"
	}
	return spec
}

func formatBytesShort(n int64) string {
	switch {
	case n < 1024:
		return fmt.Sprintf("%dB", n)
	case n < 1024*1024:
		return fmt.Sprintf("%.1fKB", float64(n)/1024)
	default:
		return fmt.Sprintf("%.1fMB", float64(n)/(1024*1024))
	}
}

func formatAttachmentBrief(atts []store.Attachment) string {
	if len(atts) == 0 {
		return ""
	}
	parts := make([]string, 0, len(atts))
	for _, a := range atts {
		meta := a.MimeType
		if meta == "" {
			if a.IsImage {
				meta = "image"
			} else {
				meta = "file"
			}
		}
		if a.Lines > 0 {
			meta += fmt.Sprintf(", %d行", a.Lines)
		} else if a.Size > 0 {
			meta += ", " + formatBytesShort(a.Size)
		}
		if a.Path != "" {
			parts = append(parts, fmt.Sprintf("%s (%s, path: %s)", a.Name, meta, a.Path))
		} else {
			parts = append(parts, fmt.Sprintf("%s (%s)", a.Name, meta))
		}
	}
	return "[附件: " + strings.Join(parts, "; ") + "]"
}

func formatAttachmentBlock(atts []store.Attachment) string {
	if len(atts) == 0 {
		return ""
	}
	var b strings.Builder
	b.WriteString("[本条消息附件]\n")
	for _, a := range atts {
		kind := "文件"
		if a.IsImage {
			kind = "图片"
		} else if a.IsText {
			kind = "文本"
		}
		var details []string
		if a.MimeType != "" {
			details = append(details, a.MimeType)
		}
		if a.Size > 0 {
			details = append(details, formatBytesShort(a.Size))
		}
		if a.Lines > 0 {
			details = append(details, fmt.Sprintf("%d行", a.Lines))
		}
		meta := ""
		if len(details) > 0 {
			meta = " (" + strings.Join(details, ", ") + ")"
		}
		if a.Path != "" {
			fmt.Fprintf(&b, "- [%s] %s%s -> `%s`\n", kind, a.Name, meta, a.Path)
		} else {
			fmt.Fprintf(&b, "- [%s] %s%s\n", kind, a.Name, meta)
		}
	}
	b.WriteString("（图片已尽可能随多模态输入提供；所有附件均已保存在上述本地路径，必要时可直接读取。）")
	return b.String()
}

func truncateHeadTail(s string, maxRunes int) string {
	if maxRunes <= 0 || utf8.RuneCountInString(s) <= maxRunes {
		return s
	}
	runes := []rune(s)
	headLen := maxRunes * 40 / 100
	tailLen := maxRunes - headLen
	dropped := len(runes) - maxRunes
	return string(runes[:headLen]) + fmt.Sprintf("\n...(中间省略 %d 字)...\n", dropped) + string(runes[len(runes)-tailLen:])
}

func formatCommonsSchema(ddls []string, maxRunes int) string {
	var cleaned []string
	for _, ddl := range ddls {
		if s := strings.TrimSpace(ddl); s != "" {
			cleaned = append(cleaned, s)
		}
	}
	if len(cleaned) == 0 || maxRunes <= 0 {
		return ""
	}

	var kept []string
	used := 0
	for i, ddl := range cleaned {
		n := utf8.RuneCountInString(ddl)
		sep := 0
		if len(kept) > 0 {
			sep = 1
		}
		if used+sep+n > maxRunes {
			if len(kept) == 0 {
				kept = append(kept, truncateRunes(ddl, maxRunes))
				return wrapCommonsSchema(kept, len(cleaned)-1, true)
			}
			return wrapCommonsSchema(kept, len(cleaned)-i, false)
		}
		kept = append(kept, ddl)
		used += sep + n
	}
	return wrapCommonsSchema(kept, 0, false)
}

func wrapCommonsSchema(kept []string, omitted int, truncatedFirst bool) string {
	body := strings.Join(kept, "\n")
	fence := markdownFence(body)
	var b strings.Builder
	b.WriteString(fence)
	b.WriteString("sql\n")
	b.WriteString(body)
	b.WriteString("\n")
	b.WriteString(fence)
	if omitted > 0 {
		fmt.Fprintf(&b, "\n（还有 %d 项结构未展开，运行 `\"$CLOWDER_BIN\" db 'SELECT name, sql FROM sqlite_schema'` 查看完整清单）", omitted)
	} else if truncatedFirst {
		b.WriteString("\n（部分结构已截断，运行 `\"$CLOWDER_BIN\" db 'SELECT name, sql FROM sqlite_schema'` 查看完整清单）")
	}
	return b.String()
}

func truncateRunes(s string, maxRunes int) string {
	runes := []rune(s)
	if len(runes) <= maxRunes {
		return s
	}
	if maxRunes <= 3 {
		return string(runes[:maxRunes])
	}
	return string(runes[:maxRunes-3]) + "..."
}

func markdownFence(body string) string {
	longest, cur := 0, 0
	for _, r := range body {
		if r == '`' {
			cur++
			if cur > longest {
				longest = cur
			}
		} else {
			cur = 0
		}
	}
	if longest < 3 {
		return "```"
	}
	return strings.Repeat("`", longest+1)
}
