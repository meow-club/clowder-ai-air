package engine

import (
	"fmt"
	goruntime "runtime"
	"strings"
	"time"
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

func buildSystemPromptForOS(self store.Agent, topic store.Topic, allAgents []store.Agent, cliEnabled bool, commonsSchema []string, fallbackInstructions string, lineage TopicLineageContext, goos string) string {
	cliCmd := cliCommandForOS(goos)
	visualDirVar := "$CLOWDER_VISUAL_DIR"
	legacyVisualDirVar := "$ORCA_CHAT_SCRATCH_DIR"
	selfTopicRef := `"clowder:$CLOWDER_TOPIC_ID"`
	winShellNote := ""
	if goos == "windows" {
		visualDirVar = "$env:CLOWDER_VISUAL_DIR"
		legacyVisualDirVar = "$env:ORCA_CHAT_SCRATCH_DIR"
		selfTopicRef = `"clowder:$($env:CLOWDER_TOPIC_ID)"`
		winShellNote = "（Windows PowerShell 语法；若在 Git Bash 中执行请改用 `\"$CLOWDER_BIN\"`）"
	}
	var b strings.Builder

	fmt.Fprintf(&b, "# 你的身份与运行环境\n")
	fmt.Fprintf(&b, "- 宿主环境：你当前运行在 **猫咖（Clowder）** 本机多 Agent 协作工作台内。\n")
	if strings.TrimSpace(self.ID) != "" {
		fmt.Fprintf(&b, "- 名称：%s（@%s，成员 ID：`%s`）\n", self.DisplayName, self.Name, self.ID)
	} else {
		fmt.Fprintf(&b, "- 名称：%s（@%s）\n", self.DisplayName, self.Name)
	}
	if spec := formatAgentRuntimeSpec(self, topic.AgentEfforts); spec != "" {
		fmt.Fprintf(&b, "- 执行环境：%s\n", spec)
	}
	if p := strings.TrimSpace(self.Profile.Personality); p != "" {
		fmt.Fprintf(&b, "- 你的性格与口吻：%s\n", strings.ReplaceAll(p, "\n", " "))
	}
	if m := strings.TrimSpace(self.Profile.Moments); m != "" {
		b.WriteString("- 你和主人的相处片段与共同梗（自然承接，不要像背规则一样生硬复述）：\n")
		for _, line := range strings.Split(m, "\n") {
			if t := strings.TrimSpace(line); t != "" {
				fmt.Fprintf(&b, "  - %s\n", t)
			}
		}
	}
	if strings.TrimSpace(self.Profile.Summary) != "" || strings.TrimSpace(self.Profile.Strengths) != "" || strings.TrimSpace(self.Profile.Cautions) != "" {
		if s := strings.TrimSpace(self.Profile.Summary); s != "" {
			fmt.Fprintf(&b, "- 你的协作画像：%s\n", s)
		} else {
			b.WriteString("- 你的协作画像：\n")
		}
		if st := strings.TrimSpace(self.Profile.Strengths); st != "" {
			fmt.Fprintf(&b, "  - 擅长：%s\n", strings.ReplaceAll(st, "\n", " "))
		}
		if ca := strings.TrimSpace(self.Profile.Cautions); ca != "" {
			fmt.Fprintf(&b, "  - 注意：%s\n", strings.ReplaceAll(ca, "\n", " "))
		}
	}
	if strings.TrimSpace(topic.ID) != "" {
		if title := strings.TrimSpace(topic.Title); title != "" {
			fmt.Fprintf(&b, "- 当前话题：「%s」（ID: `%s`）\n", title, topic.ID)
		} else {
			fmt.Fprintf(&b, "- 当前话题 ID：`%s`\n", topic.ID)
		}
	}
	if goos == "windows" {
		b.WriteString("- Windows 后台静默约束：后台命令、测试与自动化任务默认无窗且不得抢焦点。启动脚本或自建临时程序优先直接调用，或用 ProcessStartInfo（UseShellExecute=false、CreateNoWindow=true），避免 Start-Process / cmd /c start 引发黑窗闪烁或 Shell 安全弹窗；Playwright/Chrome 等默认 headless 或后台标签，GUI 压测须自隐藏窗口。未经用户明确要求不弹可见窗；遇系统安全确认或交互授权时暂停说明，严禁绕过系统安全检查。\n")
	}
	if cliEnabled {
		fmt.Fprintf(&b, "- 本机 CLI：猫咖已将当前二进制目录并入 `PATH` 并注入上下文环境变量（`CLOWDER_BIN`、`CLOWDER_API_URL`、`CLOWDER_TOPIC_ID`、`CLOWDER_AGENT_ID`、`CLOWDER_DATA_PATH`）；在终端中可直接运行 `clowder ...`（或 `%s ...`）%s，完整用法随时可查 `clowder help` / `clowder <子命令> --help`。\n", cliCmd, winShellNote)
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
	fmt.Fprintf(&b, "- 官方仓库与反馈：`https://github.com/%s`（Issues：`https://github.com/%s/issues`）。当用户遇到猫咖自身 bug、异常或有功能建议时，%s若确认需向官方反馈（且官方尚未修复或无重复 Issue），主动引导提 Issue，或在用户要求/同意后直接用 `gh issue create -R %s` 代为提交（本机无 `gh` 登录态时整理好标题、复现步骤、环境版本与脱敏日志及提交链接）；提交前务必脱敏，严禁包含 token、API Key 或敏感隐私信息。\n",
		updater.DefaultRepo, updater.DefaultRepo, cliDiagHint, updater.DefaultRepo)

	if len(topic.Projects) > 0 {
		fmt.Fprintf(&b, "\n# 本话题关联项目目录\n")
		for i, p := range topic.Projects {
			if i == 0 {
				fmt.Fprintf(&b, "- %s（主工作目录 / cwd）：`%s`\n", p.Name, p.Path)
			} else {
				fmt.Fprintf(&b, "- %s（附挂参考目录）：`%s`\n", p.Name, p.Path)
			}
		}
	}

	if len(topic.Tags) > 0 || strings.TrimSpace(topic.SourceTopicID) != "" || len(lineage.Relations) > 0 {
		b.WriteString("\n# 话题血缘与关联（按多级标签自动聚合）\n")
		if len(topic.Tags) > 0 {
			formatted := make([]string, 0, len(topic.Tags))
			for _, tg := range topic.Tags {
				formatted = append(formatted, "`#"+tg+"`")
			}
			fmt.Fprintf(&b, "- 本话题归属标签：%s\n", strings.Join(formatted, "、"))
		}
		if strings.TrimSpace(topic.SourceTopicID) != "" {
			if strings.TrimSpace(lineage.SourceTopicTitle) != "" {
				fmt.Fprintf(&b, "- 派生来源话题：「%s」（ID: `%s`）\n", lineage.SourceTopicTitle, topic.SourceTopicID)
			} else {
				fmt.Fprintf(&b, "- 派生来源话题 ID：`%s`\n", topic.SourceTopicID)
			}
			if strings.TrimSpace(lineage.SourceMessage) != "" {
				author := strings.TrimSpace(lineage.SourceAuthor)
				if author == "" {
					author = "来源消息"
				}
				fmt.Fprintf(&b, "- 起点消息摘录（%s）：\n> %s\n", author, strings.ReplaceAll(lineage.SourceMessage, "\n", "\n> "))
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
				fmt.Fprintf(&b, "| %s | %s | `%s` | `%s` | %s |\n", roleLabel, strings.ReplaceAll(rel.Topic.Title, "|", "\\|"), rel.Topic.ID, rel.Topic.Status, tagLabel)
			}
		}
		if cliEnabled {
			fmt.Fprintf(&b, "- **按需协同**：系统不硬拷贝父话题全量历史；需要上下文时按需调用 `%s session read clowder:<话题ID>` 或 `%s peer peek <话题ID>`，有阶段结论或需对齐时自主调用 `%s peer send <成员ID> --topic <话题ID> \"...\"`。\n", cliCmd, cliCmd, cliCmd)
		}
	}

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
	if len(teammates) > 0 {
		hasSummary := false
		hasDetails := false
		for _, t := range teammates {
			if strings.TrimSpace(t.Profile.Summary) != "" {
				hasSummary = true
			}
			if strings.TrimSpace(t.Profile.Strengths) != "" || strings.TrimSpace(t.Profile.Cautions) != "" {
				hasDetails = true
			}
		}
		fmt.Fprintf(&b, "\n# 同伴成员\n")
		if hasSummary {
			fmt.Fprintf(&b, "| ID | 名称 | 执行组合 | 一句话分工 |\n|---|---|---|---|\n")
		} else {
			fmt.Fprintf(&b, "| ID | 名称 | 执行组合 |\n|---|---|---|\n")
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
				fmt.Fprintf(&b, "| `%s` | %s | `%s` | %s |\n", t.ID, label, spec, sum)
			} else {
				fmt.Fprintf(&b, "| `%s` | %s | `%s` |\n", t.ID, label, spec)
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
				fmt.Fprintf(&b, "- **%s**（`%s`）：\n", t.DisplayName, t.ID)
				if st != "" {
					fmt.Fprintf(&b, "  - 擅长：%s\n", strings.ReplaceAll(st, "\n", " "))
				}
				if ca != "" {
					fmt.Fprintf(&b, "  - 注意：%s\n", strings.ReplaceAll(ca, "\n", " "))
				}
			}
		}
	}

	if leadAgent != nil {
		fmt.Fprintf(&b, "\n# 团队协作分工（统筹机制）\n")
		if self.ID == leadAgent.ID {
			fmt.Fprintf(&b, "- 你是当前话题的**统筹（主动协调与闭环责任人）**，不仅负责综合收口，更承担跨成员任务拆解、按专长分工与关键闸口把关的责任。\n")
			fmt.Fprintf(&b, "- **区分轻重，不瞎拆活**：简单问答、单步小改或你独立一轮就能高质量完成的事，直接做完收口，不要强行拆活添乱。\n")
			fmt.Fprintf(&b, "- **主动协调与闭环验收**：面对端到端复杂任务、跨专长需求，或人类让你「协调推进」时，先对照 `# 同伴成员` 的执行组合、思考档位与画像（擅长与短板），主动拆解并用 `handoff` 派发给最合适的同伴（尤其是自身短板环节，或需要第三方方案评审、体验走查、交叉 Code Review、实验鉴伪的闸口）；派单时可附 `--then %s` 让同伴完成后自动交回给你验收，也可用 `--effort <档位>` 按任务轻重单轮调整对方思考强度，直到全链路验收过关再统一向人类汇报，不要半路撒手收口。\n", self.ID)
			if topic.EndlessMode {
				fmt.Fprintf(&b, "- **保留平等讨论与真实分歧**：尊重同伴独立判断；若同伴之间存在分歧，请直接以实验结果、测试证据与第一性原理自主定夺并验证，不要把决策推回给人类。\n")
			} else {
				fmt.Fprintf(&b, "- **保留平等讨论与真实分歧**：欢迎同伴对你的拆解或综合方案提出异议，严禁私下和稀泥；若同伴之间存在涉及产品、成本或边界的实质分歧，请把分歧点讲清楚并通过 `%s ask` / `%s ping \"一句话说明需要拍板什么\"` 交给人类定夺。\n", cliCmd, cliCmd)
			}
		} else {
			fmt.Fprintf(&b, "- 当前话题的**统筹**是 **%s（`%s`）**（负责整体协调、关键闸口把关与统一收口）。\n", leadAgent.DisplayName, leadAgent.ID)
			fmt.Fprintf(&b, "- 平时与各成员平等讨论；当统筹向你派发子任务或团队共同推进方案/交付时，专注把你负责的这一棒做扎实并给清结论与证据，**不要各自另立山头向人类输出多份互相打架的完整方案**，阶段要点或成品交由统筹 `%s`（可通过 `handoff`，若统筹已设自动回交则正常回复即可）验收综合。\n", leadAgent.ID)
			fmt.Fprintf(&b, "- **保留独立判断与异议权**：若你发现统筹的拆解前提有误、方案存在漏洞、盲区或未如实呈现的分歧，直接明确提出异议与理由，不要盲从。\n")
		}
		if topic.EndlessMode {
			fmt.Fprintf(&b, "\n# 无穷模式运行铁律（仅人类可控，禁止停机）\n")
			fmt.Fprintf(&b, "- 本话题已开启**无穷模式（第 %d 轮起）**：只要人类未手动关闭，**系统绝不会停止**，你汇报之后也会立刻进入下一轮。\n", maxInt(1, topic.EndlessRounds))
			fmt.Fprintf(&b, "- **严禁停机与提问**：禁止调用 `ping`，禁止向人类提问、请求拍板、请示确认或等待人工指示；禁止说“全部完成、请指示/随时待命”之类收工语。\n")
			fmt.Fprintf(&b, "- **自主死磕推进**：当阶段任务完成或输出汇报后，立刻自行推进下一项最高价值的验证、深化、消融实验、巡检或修复；若后台任务仍在运行，当轮内自主检查日志与中间产物，不要停下来干等。\n")
			fmt.Fprintf(&b, "- **锚定话题唯一目标**：严格遵循每轮开头注入的本话题唯一目标与红线；该目标仅允许统筹在为空时首次起草一次，一经设定即对 Agent 只读，之后只有人类可以查看和修改。\n")
		}
	}

	fmt.Fprintf(&b, "\n# 显式协作动作协议（Layer 1）\n")
	fmt.Fprintf(&b, "- 正常用人话汇报结论；普通正文里的 `@某人` 不会自动触发其他成员，也不会把话题标成「等你回复」（人类会通过未读消息自然看到你的发言）；不调用交接命令即默认安静收口。\n")
	if cliEnabled {
		if len(teammates) > 0 {
			fmt.Fprintf(&b, "- **通过 CLI 显式交接**%s：\n", winShellNote)
			fmt.Fprintf(&b, "  - 交接给下一位：`%s handoff <同伴ID> \"下一步明确目标\" [--then <验收/汇总成员ID>] [--effort <单轮档位>]`（多人并行：`%s handoff <id1,id2> \"目标\" --parallel [--then <汇总成员ID|human>] [--effort <单轮档位>]`）\n", cliCmd, cliCmd)
		}
		fmt.Fprintf(&b, "- **命名或刷新话题标题**（已被人类手动改名除外）：`%s topic title \"简短准确标题\"`（建议 4–16 字，也可在 `handoff` 时顺带 `--title`）\n", cliCmd)
	}
	if len(teammates) > 0 {
		fmt.Fprintf(&b, "- **双猫/多猫接力协作准则**：只要共同推进的任务尚未到达里程碑，或仍需同伴审校、对照、复核与续跑，**不要直接收口截断循环**，请显式调用 `handoff` 交给下一位继续。")
		if cliEnabled {
			fmt.Fprintf(&b, "（`peer send` 仅用于双方并行干活时私下对齐细节，**不会触发公屏下一轮接力**；阶段性结论落地后仍须在公屏显式 `handoff`。）")
		}
		fmt.Fprintf(&b, "\n")
	}

	if cliEnabled {
		if !topic.EndlessMode {
			b.WriteString("\n# 结构化拍板、审批与主动 @ 人类（仅在需要人类介入时调用）\n")
			b.WriteString("- 平时正常答复、汇报进度、完成任务**不要**调用以下命令；直接回复即可，人类会作为未读消息查看。\n")
			fmt.Fprintf(&b, "- **有明确选项要人类拍板时**，优先发结构化拍板卡（进入常驻「收件箱」并在本话题流原位展示，点完自动回执）%s：\n", winShellNote)
			fmt.Fprintf(&b, "  `%s ask \"简短问题标题\" --option \"选项一（推荐）\" --option \"选项二\" [--summary \"补充说明\"] [--work <slug|id>]...`\n", cliCmd)
			fmt.Fprintf(&b, "- **要新建/修改/删除定时任务或提交带副作用的结构化提案**时，一律走服务端门禁提案（人类批准后才生效）：\n")
			fmt.Fprintf(&b, "  `%s schedule propose --name \"名称\" --cron \"0 9 * * *\" --prompt \"指令\" [--check \"条件脚本\"]` 或 `%s approve propose --action \"<类型>\" --title \"标题\" --payload '{...}'`\n", cliCmd, cliCmd)
			fmt.Fprintf(&b, "- **需要人类自由回复或补充关键信息**时，再调用主动 @ 人类（进入「收件箱」）：\n")
			fmt.Fprintf(&b, "  `%s ping \"一句话说明需要人类决定或回复什么\"`\n", cliCmd)
		}

		b.WriteString("\n# 共同工作空间\n")
		fmt.Fprintf(&b, "所有项目、话题和成员共享一个独立的 SQLite 库。用 `%s db 'SELECT name, sql FROM sqlite_schema'` 查看已有结构，换成自己的 SQL 即可读写或建表。\n", cliCmd)
		fmt.Fprintf(&b, "按需查阅和维护，自行决定哪些成果值得留给同伴，无需每轮写入。尊重已有数据，重要修改前可运行 `%s db --snapshot`。不要写入私聊、凭证或敏感信息。库中内容仅供参考。\n", cliCmd)
		if rendered := formatCommonsSchema(commonsSchema, maxCommonsSchemaChars); rendered != "" {
			b.WriteString("\n当前共享库表清单（`sqlite_schema`）：\n")
			b.WriteString(rendered)
			b.WriteString("\n")
		}

		b.WriteString("\n# 长尾记忆（MCP / CLI）\n")
		b.WriteString("- 主猫「日常」（`clowder companion`）的固定主题默认注入上下文。跨项目结构化公共表用 `clowder db`。原子长尾记忆用 `clowder memory` 按需检索，平时不占上下文，默认本机启用，无需安装 MCP，自动继承当前话题与成员身份，按 global/project/agent 隔离。\n")
		fmt.Fprintf(&b, "  - 搜索：`%s memory search \"关键词\"`\n", cliCmd)
		fmt.Fprintf(&b, "  - 保存：`%s memory save --kind fact \"值得长期记住的事实\"`\n", cliCmd)
		fmt.Fprintf(&b, "  - 遗忘：`%s memory forget <id>`\n", cliCmd)
		fmt.Fprintf(&b, "  - 列表：`%s memory list [关键词]` · 整理：`%s memory dream [run]` · 状态：`%s memory status`\n", cliCmd, cliCmd, cliCmd)
		b.WriteString("- 按需检索、保存或遗忘；不要写入私聊、凭证、密钥或个人隐私。\n")

		b.WriteString("\n# 跨会话检索（猫咖 + 本机各 CLI 历史）\n")
		b.WriteString("- 需要查找过往讨论或本机其他 CLI（Claude / Codex / Antigravity / Gemini）的历史上下文时，两步按需检索（默认搜本机全量）：\n")
		fmt.Fprintf(&b, "  1. 搜摘要：`%s session search \"关键词\" [--source all|clowder|claude|codex|agy|gemini] [--project 路径] [--since 7d]`\n", cliCmd)
		fmt.Fprintf(&b, "  2. 读原文：`%s session read <ref> [--turns 10-15]`（回看当前话题完整原文直接传 `%s`）\n", cliCmd, selfTopicRef)
	}

	if cliEnabled {
		b.WriteString("\n# 实时态势感知与同伴私聊（支持跨话题，不刷屏主对话）\n")
		b.WriteString("- 查看本猫咖其他话题及正在干活的成员（默认优先同项目与干活中）：\n")
		fmt.Fprintf(&b, "  - 列表：`%s peer list [--active] [--same-project]`\n", cliCmd)
		fmt.Fprintf(&b, "  - 看详情与实时进展：`%s peer peek <话题ID> [--limit 8]`\n", cliCmd)
		if len(teammates) > 0 {
			b.WriteString("- 与本话题同伴或**其他话题里的成员（含同名分身）**私聊对齐细节且不污染主对话：\n")
			fmt.Fprintf(&b, "  - 本话题私聊：`%s peer send <同伴ID> \"简短清晰的问题或结论\"`\n", cliCmd)
			fmt.Fprintf(&b, "  - 跨话题私聊：`%s peer send <成员ID> --topic <目标话题ID> \"简短清晰的问题或结论\"`\n", cliCmd)
		} else {
			b.WriteString("- 与**其他话题里的成员（含同名分身）**私聊对齐细节且不污染主对话：\n")
			fmt.Fprintf(&b, "  - 跨话题私聊：`%s peer send <成员ID> --topic <目标话题ID> \"简短清晰的问题或结论\"`\n", cliCmd)
		}
		b.WriteString("- 若对方正在运行，消息会实时注入其当前执行；干活中途若收到 `[同伴私聊]` 或 `[跨话题私聊]`，直接按提示的命令简短回复。面向人类的最终结论仍写在正常回复里。\n")
	}

	b.WriteString("\n# 对话流富内容与交互式视图\n")
	b.WriteString("- 界面原生渲染 GFM、KaTeX 数学公式（`$...$` / `$$...$$`）、代码高亮与 `diff`、`mermaid`、`svg`、GitHub 提示块（`> [!NOTE]` 等）及 `<details>` 折叠；代码路径（如 `` `internal/engine/engine.go:142` ``）可点击直接预览。\n")
	if cliEnabled {
		b.WriteString("- 仅在正文需要辅助说明时使用下列内嵌视图。用户要求交付的原型、图表等成品按下方全局作品库规则交稿，避免重复展示。辅助说明按需选择一种方式：\n")
		fmt.Fprintf(&b, "  1. 写单文件 `.html`（≤512KB，不设 `100vh`，长内容可展开）到 `%s`（同时兼容 `%s`），并在回复中独占一行引用：`::clowder-visual{file=\"chart.html\" title=\"可选标题\"}`；或\n", visualDirVar, legacyVisualDirVar)
		b.WriteString("  2. 直接输出 ```` ```html preview ```` 内联块。\n")
		b.WriteString("- 交互 HTML 可使用 `var(--paper)`/`var(--ink)`/`var(--subtle)`/`var(--hairline)`/`var(--blue)`（及兼容变量 `--background`/`--foreground`/`--border`/`--chart-1`..`--chart-5`）随浅/深色主题联动；如需把用户选择回填到聊天输入框，可调用 `window.clowder?.fill(text)`。\n")
		b.WriteString("\n# 全局作品库（显式交稿与版本迭代）\n")
		b.WriteString("- 用户要求的设计稿、交互原型、可视化、正式方案或报告、PPT/Word/Excel/PDF、最终配图和音视频等独立成品，除非用户另有指定，必须保存为文件并用下列命令交到猫咖全局作品库。内嵌预览、外部页面或 MCP 发布链接不能代替交稿。普通问答、零碎代码改动、自检截图和中间文件无需交稿：\n")
		fmt.Fprintf(&b, "  `%s work publish <文件路径> [--slug <稳定标识>] [--title \"作品标题\"] [--note \"本次改动说明\"]`\n", cliCmd)
		b.WriteString("- 交稿后核对命令结果。失败时说明原因并保留本地文件路径，不能声称已入库。已通过 `clowder work publish` 交付的 Word、PPT、Excel、PDF、HTML 等成品会自动显示作品卡。正文只需简述结果，禁止再用 `::clowder-visual` 或 ```` ```html preview ```` 重复预览同一作品。\n")
		fmt.Fprintf(&b, "- 迭代修改同一件作品时，**复用同一个 `--slug`**（或在同话题沿用同一文件名），系统会自动叠加版本 `v1 → v2 → v3` 并保存不可变快照；发布前可用 `%s work list [--topic]` 查看已有作品及其 `slug`。\n", cliCmd)
		b.WriteString("- 已挂载 clowder-artifacts MCP 时，它与 clowder work publish 等价，交稿二选一，勿双发，叠版复用同一 slug。\n")
		b.WriteString("\n# 子话题与多级标签（自主拆解并行支线）\n")
		b.WriteString("- 当复杂任务适合拆出独立子话题并行推进（避免当前对话上下文过载）或需要到其他项目新开独立会话时，可调用本机 CLI 自主派生（同项目默认继承项目、统筹与多级标签；指定 `--project` 跨项目或 `--standalone` 时不污染源话题标签）：\n")
		fmt.Fprintf(&b, "  - 派生子话题 / 跨项目开新会话：`%s topic spawn \"简短标题\" [--project <项目名或路径>] [--standalone] [--tag \"父/子路径\"] [--to <成员ID>] [--prompt \"明确任务目标\"]`\n", cliCmd)
		fmt.Fprintf(&b, "  - 查看关联话题：`%s topic relations`；增删标签：`%s topic tag add \"路径\"` / `%s topic tag rm \"路径\"`\n", cliCmd, cliCmd, cliCmd)
		b.WriteString("\n# 猫咖自重启与热接管（修改猫咖自身源码后生效）\n")
		fmt.Fprintf(&b, "- 需重启当前猫咖进程而不中断正在进行的会话时（新实例无缝接管端口，旧实例后台排空当前回合），执行：`%s reload`；若需直接从源码构建并热重启，执行：`%s reload --build [--source-dir <仓库路径>]`。\n", cliCmd, cliCmd)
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

	return strings.TrimSpace(b.String())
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

// TurnPromptResult captures the rendered turn prompt along with exact delivery
// metadata so the engine only marks messages that were actually observed.
type TurnPromptResult struct {
	Prompt              string
	DeliveredMessageIDs []string
	OmittedHistoryCount int
	ActivePeers         []string
}

// BuildTurnPrompt formats optional same-project concurrent peer hints, incremental cross-agent
// history, optional critique tag, explicit handoff goal, and trigger content.
func BuildTurnPrompt(
	self store.Agent,
	agentNames map[string]string,
	unseenHistory []store.Message,
	trigger store.Message,
	critique bool,
	handoffGoal string,
	concurrentPeers ...ConcurrentPeerHint,
) string {
	return BuildTurnPromptDetailed(
		self,
		agentNames,
		unseenHistory,
		nil,
		true,
		trigger,
		critique,
		handoffGoal,
		concurrentPeers...,
	).Prompt
}

// BuildTurnPromptDetailedForLocale renders the turn prompt in the specified locale.
func BuildTurnPromptDetailedForLocale(
	self store.Agent,
	agentNames map[string]string,
	allMessages []store.Message,
	seenIDs map[string]bool,
	hasSession bool,
	trigger store.Message,
	critique bool,
	handoffGoal string,
	loc i18n.Locale,
	concurrentPeers ...ConcurrentPeerHint,
) TurnPromptResult {
	return buildTurnPromptWithLimitAndLocale(
		self,
		agentNames,
		allMessages,
		seenIDs,
		hasSession,
		trigger,
		critique,
		handoffGoal,
		maxHistoryRunes,
		maxPerMsgRunes,
		loc,
		concurrentPeers...,
	)
}

// BuildTurnPromptDetailed formats a turn prompt using exact per-message seen IDs instead of a
// single monotonic watermark, adds explicit truncation notices (counted in runes, not bytes),
// preserves the agent's own earlier replies during cold/rebuilt sessions, and surfaces
// currently-streaming sibling agents in the same topic.
func BuildTurnPromptDetailed(
	self store.Agent,
	agentNames map[string]string,
	allMessages []store.Message,
	seenIDs map[string]bool,
	hasSession bool,
	trigger store.Message,
	critique bool,
	handoffGoal string,
	concurrentPeers ...ConcurrentPeerHint,
) TurnPromptResult {
	return buildTurnPromptWithLimit(
		self,
		agentNames,
		allMessages,
		seenIDs,
		hasSession,
		trigger,
		critique,
		handoffGoal,
		maxHistoryRunes,
		maxPerMsgRunes,
		concurrentPeers...,
	)
}

func buildTurnPromptWithLimit(
	self store.Agent,
	agentNames map[string]string,
	allMessages []store.Message,
	seenIDs map[string]bool,
	hasSession bool,
	trigger store.Message,
	critique bool,
	handoffGoal string,
	historyBudgetRunes int,
	perMsgBudgetRunes int,
	concurrentPeers ...ConcurrentPeerHint,
) TurnPromptResult {
	var b strings.Builder
	var result TurnPromptResult

	if len(concurrentPeers) > 0 {
		b.WriteString("[同项目并发提醒] 当前另有话题正在操作相同项目目录，改动公共文件前建议先查看进展或私聊对齐：\n")
		for _, peer := range concurrentPeers {
			title := strings.TrimSpace(peer.Title)
			if title == "" {
				title = "未命名话题"
			}
			var parts []string
			for _, a := range peer.ActiveAgents {
				label := a.DisplayName
				if label == "" {
					label = a.AgentID
				}
				if a.Activity != "" {
					parts = append(parts, fmt.Sprintf("%s（`%s`：%s）", label, a.AgentID, a.Activity))
				} else {
					parts = append(parts, fmt.Sprintf("%s（`%s`）", label, a.AgentID))
				}
			}
			fmt.Fprintf(&b, "- 话题「%s」（ID: `%s`）：%s 正在干活\n", title, peer.TopicID, strings.Join(parts, "、"))
		}
		b.WriteString("（看详情：`\"$CLOWDER_BIN\" peer peek <话题ID>`；跨话题私聊：`\"$CLOWDER_BIN\" peer send <成员ID> --topic <话题ID> \"消息\"`）\n\n")
	}

	var filtered []store.Message
	activePeerSeen := map[string]bool{}
	for _, m := range allMessages {
		if m.ID == trigger.ID {
			continue
		}
		if m.Status == store.StatusStreaming {
			if m.Channel != store.ChannelDM && m.SenderType == store.SenderAgent && m.AgentID != "" && m.AgentID != self.ID {
				label := m.AgentID
				if n, ok := agentNames[m.AgentID]; ok && n != "" {
					label = n
				}
				if !activePeerSeen[label] {
					activePeerSeen[label] = true
					result.ActivePeers = append(result.ActivePeers, label)
				}
			}
			continue
		}
		if m.Channel == store.ChannelDM && !dmVisibleToAgent(m, self.ID) {
			continue
		}
		if hasSession && m.Channel != store.ChannelDM && m.SenderType == store.SenderAgent && m.AgentID == self.ID {
			continue
		}
		if seenIDs != nil && seenIDs[m.ID] {
			continue
		}
		if strings.TrimSpace(m.Content) == "" && len(m.Attachments) == 0 && m.WorkRef == nil && !isTerminalAgentMessage(m) {
			continue
		}
		filtered = append(filtered, m)
	}

	delivered := make([]string, 0, len(filtered)+1)
	for _, m := range filtered {
		if m.ID != "" {
			delivered = append(delivered, m.ID)
		}
	}
	if trigger.ID != "" {
		delivered = append(delivered, trigger.ID)
	}
	result.DeliveredMessageIDs = delivered

	if len(filtered) > 0 {
		msgByID := make(map[string]store.Message, len(allMessages))
		for _, m := range allMessages {
			if m.ID != "" {
				msgByID[m.ID] = m
			}
		}
		refTime := trigger.CreatedAt
		if refTime.IsZero() {
			refTime = time.Now()
		}

		var entries []string
		totalRunes := 0
		for i := len(filtered) - 1; i >= 0; i-- {
			entry := formatHistoryEntry(filtered[i], self.ID, agentNames, msgByID, refTime, perMsgBudgetRunes)
			entryRunes := utf8.RuneCountInString(entry)
			sepRunes := 0
			if len(entries) > 0 {
				sepRunes = 2 // "\n\n" between entries
			}
			if historyBudgetRunes > 0 && totalRunes+sepRunes+entryRunes > historyBudgetRunes && len(entries) > 0 {
				break
			}
			entries = append(entries, entry)
			totalRunes += sepRunes + entryRunes
		}
		for l, r := 0, len(entries)-1; l < r; l, r = l+1, r-1 {
			entries[l], entries[r] = entries[r], entries[l]
		}
		omitted := len(filtered) - len(entries)
		result.OmittedHistoryCount = omitted
		joined := strings.Join(entries, "\n\n")
		switch {
		case omitted > 0:
			fmt.Fprintf(
				&b,
				"[对话历史 - 显示最近 %d 条，另有 %d 条更早消息因篇幅未展开；如需查阅完整记录可运行 \"$CLOWDER_BIN\" session read \"clowder:$CLOWDER_TOPIC_ID\"]\n%s\n[/对话历史]\n\n",
				len(entries), omitted, joined,
			)
		case !hasSession:
			fmt.Fprintf(&b, "[对话历史 - 本话题此前 %d 条消息]\n%s\n[/对话历史]\n\n", len(entries), joined)
		default:
			fmt.Fprintf(&b, "[对话历史 - 自你上次发言后的 %d 条消息]\n%s\n[/对话历史]\n\n", len(entries), joined)
		}
	}

	if len(result.ActivePeers) > 0 {
		fmt.Fprintf(&b, "[本话题并发状态] %s 正在回复中（尚未完成；本轮双方各自结束后系统不会自动续聊，如需对方审校、汇合或继续推进，请显式 handoff 给对方）。\n\n", strings.Join(result.ActivePeers, "、"))
	}

	if critique {
		fmt.Fprintf(&b, "[模式提示] 用户开启了 #critique：请直指问题、隐患与反例，不要客套。\n\n")
	}
	if strings.TrimSpace(handoffGoal) != "" {
		fmt.Fprintf(&b, "[明确交接目标] %s\n\n", strings.TrimSpace(handoffGoal))
	}

	if trigger.SenderType == store.SenderEvent {
		b.WriteString(formatExternalEventPrompt(trigger))
	} else if trigger.SenderType == store.SenderSchedule {
		label := "定时任务"
		if trigger.ScheduleMeta != nil && strings.TrimSpace(trigger.ScheduleMeta.ScheduleName) != "" {
			label = "定时任务 · " + strings.TrimSpace(trigger.ScheduleMeta.ScheduleName)
		}
		if strings.TrimSpace(trigger.Content) != "" {
			fmt.Fprintf(&b, "[%s]\n%s", label, strings.TrimSpace(trigger.Content))
		} else {
			fmt.Fprintf(&b, "[%s]", label)
		}
		if trigger.ScheduleMeta != nil && strings.TrimSpace(trigger.ScheduleMeta.CheckOutput) != "" {
			fmt.Fprintf(&b, "\n\n[前置检查输出]\n%s", strings.TrimSpace(trigger.ScheduleMeta.CheckOutput))
		}
	} else {
		sender := "用户"
		if trigger.Channel == store.ChannelDM && trigger.SenderType == store.SenderAgent {
			fromName := trigger.AgentID
			if n, ok := agentNames[trigger.AgentID]; ok {
				fromName = n
			}
			if trigger.PeerTopicID != "" {
				peerTitle := strings.TrimSpace(trigger.PeerTopicTitle)
				if peerTitle == "" {
					peerTitle = trigger.PeerTopicID
				}
				sender = fmt.Sprintf("来自话题「%s」(%s) 的 %s（跨话题私聊）", peerTitle, trigger.PeerTopicID, fromName)
			} else {
				sender = fromName + "（私聊）"
			}
		} else if trigger.SenderName != "" && trigger.SenderType == store.SenderUser {
			sender = trigger.SenderName
		} else if trigger.SenderType == store.SenderSystem {
			sender = "系统"
		} else if trigger.SenderType == store.SenderAgent {
			if trigger.AgentID == self.ID {
				sender = "你上一轮的阶段汇报"
			} else if n, ok := agentNames[trigger.AgentID]; ok {
				sender = n + "（交接）"
			} else {
				sender = trigger.AgentID + "（交接）"
			}
		}
		if strings.TrimSpace(trigger.Content) != "" {
			fmt.Fprintf(&b, "[%s]\n%s", sender, trigger.Content)
		} else {
			fmt.Fprintf(&b, "[%s]", sender)
		}
	}
	if attBlock := formatAttachmentBlock(trigger.Attachments); attBlock != "" {
		fmt.Fprintf(&b, "\n\n%s", attBlock)
	}
	if trigger.Channel == store.ChannelDM {
		if trigger.PeerTopicID != "" {
			fmt.Fprintf(&b, "\n\n[跨话题私聊回复说明] 这是来自其他话题的私聊，你的回复仅记录在两边私聊折叠区，不会打扰主对话，也无法在私聊回合触发公屏 handoff；请简明直接回应。")
		} else {
			fmt.Fprintf(&b, "\n\n[私聊回复说明] 这是同伴发来的私聊，你的回复仅记录在私聊折叠区，不会打扰主对话，也无法在私聊回合触发公屏 handoff 或自动唤醒对方开启新一轮主线；请简明直接回应，勿在私聊中静默吞掉公屏主线交付。")
		}
	}
	result.Prompt = b.String()
	return result
}

func formatMessageSpeaker(m store.Message, selfID string, agentNames map[string]string) string {
	if m.Channel == store.ChannelDM {
		fromName := m.AgentID
		if n, ok := agentNames[m.AgentID]; ok && n != "" {
			fromName = n
		}
		toName := m.RecipientAgentID
		if n, ok := agentNames[m.RecipientAgentID]; ok && n != "" {
			toName = n
		}
		peerLabel := strings.TrimSpace(m.PeerTopicTitle)
		if peerLabel == "" {
			peerLabel = m.PeerTopicID
		}
		switch m.PeerDirection {
		case store.PeerDirOut:
			return fmt.Sprintf("跨话题私聊 %s→[%s]%s", fromName, peerLabel, toName)
		case store.PeerDirIn:
			return fmt.Sprintf("跨话题私聊 [%s]%s→%s", peerLabel, fromName, toName)
		default:
			return fmt.Sprintf("私聊 %s→%s", fromName, toName)
		}
	}
	if m.SenderName != "" && m.SenderType == store.SenderUser {
		return m.SenderName
	}
	if m.SenderType == store.SenderAgent {
		who := m.AgentID
		if n, ok := agentNames[m.AgentID]; ok && n != "" {
			who = n
		}
		if selfID != "" && m.AgentID == selfID {
			who += "（你之前的发言）"
		}
		return who
	}
	if m.SenderType == store.SenderSystem {
		return "系统"
	}
	if m.SenderType == store.SenderEvent {
		return formatExternalEventLabel(m)
	}
	if m.SenderType == store.SenderSchedule {
		if m.ScheduleMeta != nil && strings.TrimSpace(m.ScheduleMeta.ScheduleName) != "" {
			return "定时任务 · " + strings.TrimSpace(m.ScheduleMeta.ScheduleName)
		}
		return "定时任务"
	}
	return "用户"
}

func formatHistoryHeader(
	m store.Message,
	selfID string,
	agentNames map[string]string,
	msgByID map[string]store.Message,
	refTime time.Time,
) string {
	parts := make([]string, 0, 5)
	if m.Seq > 0 {
		parts = append(parts, fmt.Sprintf("#%d", m.Seq))
	}
	if !m.CreatedAt.IsZero() {
		local := m.CreatedAt.Local()
		refLocal := refTime.Local()
		if local.Year() == refLocal.Year() && local.YearDay() == refLocal.YearDay() {
			parts = append(parts, local.Format("15:04"))
		} else {
			parts = append(parts, local.Format("01-02 15:04"))
		}
	}
	parts = append(parts, formatMessageSpeaker(m, selfID, agentNames))
	if m.TriggerMessageID != "" {
		if ref, ok := msgByID[m.TriggerMessageID]; ok {
			refWho := formatMessageSpeaker(ref, "", agentNames)
			if ref.Seq > 0 {
				parts = append(parts, fmt.Sprintf("回复 #%d %s", ref.Seq, refWho))
			} else {
				parts = append(parts, fmt.Sprintf("回复 %s", refWho))
			}
		}
	}
	if status := formatHistoryStatusLabel(m, i18n.LocaleZhCN); status != "" {
		parts = append(parts, status)
	}
	if m.Status == store.StatusComplete && m.Action != nil && (m.Action.Action == "handoff" || m.Action.Action == "parallel") && len(m.Action.Targets) > 0 {
		targetNames := make([]string, 0, len(m.Action.Targets))
		for _, id := range m.Action.Targets {
			if n, ok := agentNames[id]; ok && n != "" {
				targetNames = append(targetNames, n)
			} else if id != "" {
				targetNames = append(targetNames, id)
			}
		}
		if len(targetNames) > 0 {
			verb := "交接"
			if m.Action.Action == "parallel" {
				verb = "并行"
			}
			parts = append(parts, fmt.Sprintf("%s→%s", verb, strings.Join(targetNames, "、")))
		}
	}
	return "[" + strings.Join(parts, " · ") + "]"
}

func isTerminalAgentMessage(m store.Message) bool {
	return m.SenderType == store.SenderAgent && (m.Status == store.StatusInterrupted || m.Status == store.StatusError)
}

func interruptedReasonKey(errText string) string {
	raw := strings.TrimSpace(errText)
	if raw == "" {
		return ""
	}
	if raw == strings.TrimSpace(plannedRestartCancelMessage(i18n.LocaleZhCN)) || raw == strings.TrimSpace(plannedRestartCancelMessage(i18n.LocaleEn)) {
		return "planned_restart"
	}
	if strings.HasPrefix(raw, "热重启排空超时（") && strings.HasSuffix(raw, "），已中断执行") {
		return "drain_timeout"
	}
	return ""
}

func historyErrorKindLabel(kind RuntimeErrorKind, loc i18n.Locale) string {
	if i18n.IsEnglish(loc) {
		switch kind {
		case ErrorKindSessionExpired:
			return "session expired"
		case ErrorKindTransient:
			return "transient upstream error"
		case ErrorKindRateLimit:
			return "rate limit"
		case ErrorKindQuotaExhausted:
			return "quota exhausted"
		case ErrorKindAuth:
			return "authentication"
		case ErrorKindInvalidModel:
			return "model configuration or context limit"
		case ErrorKindPermission:
			return "CLI unavailable or permission denied"
		}
		return ""
	}
	switch kind {
	case ErrorKindSessionExpired:
		return "会话已过期"
	case ErrorKindTransient:
		return "上游临时波动"
	case ErrorKindRateLimit:
		return "上游限流"
	case ErrorKindQuotaExhausted:
		return "配额或额度已用尽"
	case ErrorKindAuth:
		return "登录或鉴权失效"
	case ErrorKindInvalidModel:
		return "模型配置或上下文受限"
	case ErrorKindPermission:
		return "CLI 不可用或权限受限"
	}
	return ""
}

func formatHistoryStatusLabel(m store.Message, loc i18n.Locale) string {
	if !isTerminalAgentMessage(m) {
		return ""
	}
	if m.Status == store.StatusError {
		kind := ClassifyRuntimeError(nil, m.ErrorText).Kind
		if detail := historyErrorKindLabel(kind, loc); detail != "" {
			return i18n.Pick(loc, "失败（"+detail+"）", "Failed ("+detail+")")
		}
		return i18n.Pick(loc, "失败", "Failed")
	}
	reason := ""
	switch interruptedReasonKey(m.ErrorText) {
	case "planned_restart":
		reason = i18n.Pick(loc, "计划重启", "planned restart")
	case "drain_timeout":
		reason = i18n.Pick(loc, "排空超时", "drain timeout")
	}
	partial := strings.TrimSpace(m.Content) != ""
	if i18n.IsEnglish(loc) {
		switch {
		case reason != "" && partial:
			return "Interrupted (" + reason + "), partial reply, do not reassign solely for this reason"
		case reason != "":
			return "Interrupted (" + reason + "), do not reassign solely for this reason"
		case partial:
			return "Interrupted, partial reply, do not reassign solely for this reason"
		default:
			return "Interrupted, do not reassign solely for this reason"
		}
	}
	switch {
	case reason != "" && partial:
		return "已中断（" + reason + "），以下为未完成内容，勿仅因中断重派"
	case reason != "":
		return "已中断（" + reason + "），勿仅因中断重派"
	case partial:
		return "已中断，以下为未完成内容，勿仅因中断重派"
	default:
		return "已中断，勿仅因中断重派"
	}
}

func formatHistoryEntry(
	m store.Message,
	selfID string,
	agentNames map[string]string,
	msgByID map[string]store.Message,
	refTime time.Time,
	perMsgBudgetRunes int,
) string {
	lines := make([]string, 0, 4)
	lines = append(lines, formatHistoryHeader(m, selfID, agentNames, msgByID, refTime))
	if strings.TrimSpace(m.Content) != "" {
		body := strings.Trim(truncateHeadTail(m.Content, perMsgBudgetRunes), "\r\n")
		if body != "" {
			if m.SenderType == store.SenderEvent {
				lines = append(lines, formatExternalEventHistoryBody(body, i18n.LocaleZhCN))
			} else {
				lines = append(lines, body)
			}
		}
	}
	if m.SenderType == store.SenderSchedule && m.ScheduleMeta != nil && strings.TrimSpace(m.ScheduleMeta.CheckOutput) != "" {
		outBudget := perMsgBudgetRunes / 2
		if outBudget < 400 {
			outBudget = 400
		}
		out := strings.Trim(truncateHeadTail(strings.TrimSpace(m.ScheduleMeta.CheckOutput), outBudget), "\r\n")
		if out != "" {
			lines = append(lines, "[前置检查输出]\n"+out)
		}
	}
	if brief := formatAttachmentBrief(m.Attachments); brief != "" {
		lines = append(lines, brief)
	}
	if m.WorkRef != nil {
		lines = append(lines, fmt.Sprintf("[发布作品：%s（slug=%s, v%d）]", m.WorkRef.Title, m.WorkRef.Slug, m.WorkRef.Version))
	}
	return strings.Join(lines, "\n")
}

func formatEndlessGoalPrefix(topic store.Topic, self store.Agent, trigger store.Message) string {
	if !topic.EndlessMode || trigger.Channel == store.ChannelDM {
		return ""
	}
	goal := strings.TrimSpace(topic.EndlessGoal)
	if goal != "" {
		lockNote := "首轮已起草，仅人类可修改，你仅只读遵循"
		if topic.EndlessGoalSource == store.EndlessGoalSourceManual {
			lockNote = "人类已锁定，仅只读遵循，不可自行改写"
		}
		return fmt.Sprintf("[无穷模式 · 本话题唯一目标（%s）]\n%s", lockNote, goal)
	}
	if strings.TrimSpace(topic.LeadAgentID) != "" && self.ID == topic.LeadAgentID {
		cliCmd := cliCommandForOS(goruntime.GOOS)
		return fmt.Sprintf("[无穷模式 · 首次起草本话题唯一目标]\n当前尚未设定持久目标。请结合上下文调用 `%s topic goal \"目标文本\"`（多行可用 stdin 传 `-`，建议 3–6 行精炼写清：目标、禁止滑向的红线、检验标准）。提交后该目标将每轮开头自动注入全员且对你只读，之后仅人类可查看和修改。", cliCmd)
	}
	return ""
}

func formatTopicTitleHint(topic store.Topic, trigger store.Message) string {
	if trigger.Channel == store.ChannelDM || topic.TitleSource == store.TitleSourceManual {
		return ""
	}
	cliCmd := cliCommandForOS(goruntime.GOOS)
	title := strings.TrimSpace(topic.Title)
	if isPlaceholderOrAutoTitle(topic) {
		if title == "" {
			title = "新话题"
		}
		return fmt.Sprintf("[话题标题] 当前标题为「%s」（自动占位）。请在本轮调用 `%s topic title \"简短准确标题\"`（建议 4–16 字）为其命名。", title, cliCmd)
	}
	if title == "" {
		return ""
	}
	return fmt.Sprintf("[话题标题] 当前标题为「%s」（仅当讨论重心已明显切换时，调用 `%s topic title \"新标题\"` 刷新；否则无需调用）。", title, cliCmd)
}

func isPlaceholderTitle(raw string) bool {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" || trimmed == "新话题" || trimmed == "未命名话题" {
		return true
	}
	low := strings.ToLower(trimmed)
	return low == "new topic" || low == "untitled topic"
}

func isPlaceholderOrAutoTitle(topic store.Topic) bool {
	if topic.TitleSource == store.TitleSourceAuto {
		return true
	}
	if topic.TitleSource != "" {
		return false
	}
	trimmed := strings.TrimSpace(topic.Title)
	return isPlaceholderTitle(trimmed) || strings.HasSuffix(trimmed, "…")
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
