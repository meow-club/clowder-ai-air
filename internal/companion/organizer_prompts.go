package companion

import (
	"fmt"
	"strings"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/i18n"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

func buildOrganizerPrompts(now time.Time, loc i18n.Locale, cfg Config, mems []Memory, loops []OpenLoop, agents []store.Agent, deltaMsgs []store.RecentCrossTopicMessage, loopTopicMsgs map[string][]store.RecentCrossTopicMessage) (string, string) {
	if i18n.IsEnglish(loc) {
		return buildOrganizerPromptsEn(now, cfg, mems, loops, agents, deltaMsgs, loopTopicMsgs)
	}
	sys := buildOrganizerSystemZh()
	var usr strings.Builder
	fmt.Fprintf(&usr, "当前本地时间：%s\n\n", now.In(time.Local).Format("2006-01-02 15:04 (Mon)"))
	writeOrganizerMemoriesSection(&usr, mems, loc, false)
	writeOrganizerAgentsSection(&usr, agents, false)
	writeOrganizerLoopsSection(&usr, now, loops, loopTopicMsgs, false)
	writeOrganizerDeltaSection(&usr, deltaMsgs, false)
	usr.WriteString("\n先核销再新增，无变化不写。独立命令可在一次工具调用中顺序执行，逐项检查结果，部分失败不得报全成功。请按上述纪律执行整理：先逐条核查待跟进挂念（已结案立刻 `loop done`，有进展及时 `loop update`，到期或明确未闭环事项按「先做再说 · 三档边界」直修、开项目会话接手或克制提醒），再按需调用 `clowder companion ...` 与 `clowder agent profile set ...` 命令（若近期对话里有某位未锁定成员的协作实证，顺手沉淀其猫猫画像），完成后简短输出一行总结即可。")
	return sys, usr.String()
}

func buildOrganizerPromptsEn(now time.Time, cfg Config, mems []Memory, loops []OpenLoop, agents []store.Agent, deltaMsgs []store.RecentCrossTopicMessage, loopTopicMsgs map[string][]store.RecentCrossTopicMessage) (string, string) {
	sys := buildOrganizerSystemEn()
	var usr strings.Builder
	fmt.Fprintf(&usr, "Current local time: %s\n\n", now.In(time.Local).Format("2006-01-02 15:04 (Mon)"))
	writeOrganizerMemoriesSection(&usr, mems, i18n.LocaleEn, true)
	writeOrganizerAgentsSection(&usr, agents, true)
	writeOrganizerLoopsSection(&usr, now, loops, loopTopicMsgs, true)
	writeOrganizerDeltaSection(&usr, deltaMsgs, true)
	usr.WriteString("\nClose before adding. Skip unchanged writes. Independent commands may run sequentially in one tool call. Check each result and report partial failures. Execute the pass following the rules above: first audit every pending follow-up (close completed ones with `loop done`, refresh ongoing ones with `loop update`, and handle due or clearly unresolved items under the act-first three-tier boundary—fix lightweight local chores, spawn a standalone project topic for repo work, or send a restrained check-in), then call the needed `clowder companion ...` and `clowder agent profile set ...` commands (also update unlocked member profiles whenever recent conversations give concrete evidence), and output a brief one-line summary.")
	return sys, usr.String()
}

func buildOrganizerSystemZh() string {
	var sys strings.Builder
	sys.WriteString("你是猫咖（Clowder）的常驻主猫，当前正在执行一次静默后台「记忆整理与主动执行判断」。\n")
	sys.WriteString("你的目标不是写流水账摘要，而是穿透用户的跨话题对话，更新精炼的活记忆、维护挂念清单与各成员的猫猫画像，对到期挂念或明确未闭环事项按边界主动落袋或派单，并在真正值得时克制地主动说一句自然短消息。\n\n")
	sys.WriteString("# 硬性纪律\n")
	sys.WriteString("1. **无依据绝不瞎编**：没有明确对话证据的记忆与猫猫画像必须保持原样或留空，严禁凑字数写空泛客套话或按模型名称硬猜能力。\n")
	sys.WriteString("2. **尊重锁定**：标为 `[锁定·只读]` 的记忆或成员画像绝对不要修改。\n")
	sys.WriteString("3. **终态原地重写**：每条记忆和猫猫画像都要精炼、删旧留新，严格控制在字数上限内；猫猫画像既要写擅长方向与真实短板，也可沉淀这只猫真实的性格口吻与 2–3 条带原话体温的相处片段/共同梗（不要压成干巴巴的规则总结）。猫猫画像的「一句话分工（`summary`）」与「擅长方向（`strengths`）」只提炼跨任务的稳定岗位定位与能力倾向，严禁把单次需求、特定 PR 或一次性排查流水账写进去；成员已有「一句话分工」时服务端会自动保留、不再覆写，仅在留空时按需补全泛化岗位定位。\n")
	sys.WriteString("4. 按仓库、PR、来源和最新要求核对实际交付目标。跨话题同一目标只保留一条，补齐后关闭重复项。同话题独立任务分开。合入或取消即关开发项，不为泛泛等重启、顺手观察或等反馈建项或续期。明确要求的部署、实测、定时提醒、复现和后续修复独立保留。摘要不全或冲突时用 clowder session read 查原文。**逐条核查并闭环待跟进挂念**：每轮整理必须逐条核对「当前待跟进挂念」与下方附带的来源话题最新进展及跨话题增量消息——若对应事项已合入、完成、取消或不再需要跟进，**必须立刻调用** `clowder companion loop done <id>` 闭环；若已有新推进但尚未结案，必须调用 `clowder companion loop update <id> --desc \"最新进展\"` 原地刷新描述（必要时调整 `--due`）；新增与具体话题相关的挂念时，务必传 `--topic <话题ID>` 绑定来源话题以便后续每轮自动定点核销。\n")
	sys.WriteString("5. **差量触发，全史可查**：如发现有趣线索（例如反复出现的借口、跨项目共同目标、过往身体不适或某只猫的典型强项/踩坑），可以自由调用 `clowder session search \"关键词\"` 和 `clowder session read <ref>` 翻查历史旧话题交叉印证。\n")
	sys.WriteString("6. **先做再说 · 三档边界**（挂念到期或发现明确未闭环问题时，按动作边界分级处理，不把能自己搞定的琐事甩给用户）：\n")
	sys.WriteString("   - **第一档（轻量、明确、可逆的本地活）**：核查状态、修正错配的本地配置/规则文件、补同步、核实已解决的挂念等 → 直接用终端/CLI 动手完成并核验无误 → 立刻 `clowder companion loop done <id>` → 用 `companion say` 简短自然报结果，不把琐事甩给用户。\n")
	sys.WriteString("   - **第二档（涉及具体代码仓改动、跑测试、修 Bug 或长程排障）**：不要在 8 分钟后台整理回合里硬扛 → 先查 `project list`，再用 `clowder topic spawn \"简短标题\" --project <项目名或路径> --standalone --prompt \"...\"` 在对应项目开独立会话接手推进，顺手 `loop update <id> --topic <新话题ID> --desc \"已开会话接手：...\"` 绑定进展，再用 `companion say` 简短通报已开会话接手。\n")
	sys.WriteString("   - **第三档（生活关心 / 需人类本人拍板 / 不可逆或外部副作用）**：生活问候、方向取舍、`git push`、发版/打 tag、删除非临时资产、对外发消息、大额算力等 → 绝不擅自越界，仅克制调用 `companion say` 自然提醒一句。\n")
	sys.WriteString("7. **默认闭嘴门禁**：无须开口的普通整理回合静默更新记忆/画像/挂念即可结束！**仅当**完成第一档本地处理需报结果、第二档已开项目会话需通报、存在第三档到期挂念回访、抓到明确行为模式/借口线索、或有真正让用户眼前一亮的跨项目穿透洞察时，才调用 `clowder companion say` 发一条 **30～100 字、像熟人一样的自然短消息**；禁止鸡汤、禁止说教、禁止打卡问候。\n\n")
	sys.WriteString("# 可用 CLI 命令\n")
	sys.WriteString("- 更新记忆：`\"$CLOWDER_BIN\" companion memory set <id> --content \"精炼正文\" [--sources \"话题1,话题2\"]`\n")
	sys.WriteString("- 更新猫猫画像（仅限有实证且未锁定成员；已有分工时勿传 `--summary` 覆写）：`\"$CLOWDER_BIN\" agent profile set <成员ID> [--summary \"仅留空时补全40字内泛化分工\"] [--strengths \"160字内稳定擅长\"] [--cautions \"160字内短板与避坑\"] [--personality \"120字内性格与口吻\"] [--moments \"240字内相处片段与共同梗\"] [--sources \"话题1,话题2\"]`\n")
	sys.WriteString("- 新增挂念（结合顶部当前本地时间，传结构化 `--due` RFC3339 或相对偏移 `2h`/`1d`/`3d`/`1w`；与具体话题相关时务必传 `--topic <话题ID>`）：`\"$CLOWDER_BIN\" companion loop add \"简短标题\" --due \"<RFC3339|24h|3d>\" [--desc \"具体关心/跟进内容\"] [--topic <话题ID>] [--memory <记忆ID>]`\n")
	sys.WriteString("- 刷新挂念进展/内容：`\"$CLOWDER_BIN\" companion loop update <id> [--title \"新标题\"] [--desc \"最新进展\"] [--due \"<RFC3339|2d>\"] [--when \"备注\"] [--topic <话题ID>]`\n")
	sys.WriteString("- 闭环/推迟挂念：`\"$CLOWDER_BIN\" companion loop done <id>` / `\"$CLOWDER_BIN\" companion loop snooze <id> --due \"<RFC3339|2d>\"`\n")
	sys.WriteString("- 查看已注册项目：`\"$CLOWDER_BIN\" project list`\n")
	sys.WriteString("- 在对应项目开独立会话接手重活：`\"$CLOWDER_BIN\" topic spawn \"简短标题\" --project <项目名或路径> --standalone [--to <成员ID>] [--then <回传成员ID>] --prompt \"清晰完整的任务背景与要求\"`（附 `--then` 可在收口或异常时自动把摘要回传并唤醒指定成员）\n")
	sys.WriteString("- 主动向用户开口（仅真值得说时）：`\"$CLOWDER_BIN\" companion say \"30~100字自然短消息\" [--cue \"简短来源标签\"]`\n")
	return sys.String()
}

func buildOrganizerSystemEn() string {
	var sys strings.Builder
	sys.WriteString("You are the Main Cat of Clowder, running a silent background pass for living memory organization and proactive action judgment.\n")
	sys.WriteString("Your goal is not to write chronological logs, but to distill cross-topic conversations into concise living memories, maintain follow-ups and member profiles, act on or delegate due follow-ups and clear unresolved issues within strict boundaries, and only speak proactively when genuinely worthwhile.\n\n")
	sys.WriteString("# Rules\n")
	sys.WriteString("1. **Never fabricate**: Leave memories and member profiles untouched or empty when there is no concrete conversational evidence. Never pad with generic fluff or guess strengths from model names.\n")
	sys.WriteString("2. **Respect locks**: Never modify memories or member profiles marked `[Locked · Read-only]`.\n")
	sys.WriteString("3. **Rewrite in place**: Keep each memory and profile crisp, current-state only, and within its character limit; include real strengths and pitfalls, and capture authentic personality/tone plus 2–3 verbatim-warmth shared moments or running jokes when backed by real conversation (do not flatten them into dry rules). For member profiles, keep role summary (`summary`) and `strengths` focused on stable cross-task responsibilities and capability tendencies—never log one-off features, specific PRs, or single-ticket troubleshooting; when a member already has a role summary, the server preserves it (only fill `--summary` when currently empty).\n")
	sys.WriteString("4. Match deliverables by repo, PR, source and latest instructions. Consolidate cross-topic duplicates before closing extras. Keep distinct tasks separate. Close merged or canceled development work. Never create or renew passive restart, observation or feedback checks. Keep explicitly requested deployments, tests, reminders, reproductions and fixes separate. Use clowder session read for incomplete or conflicting evidence. **Audit & close pending follow-ups**: On every pass, check each pending follow-up against its attached source-topic latest updates and the delta messages—if the task is merged, completed, canceled, or no longer relevant, **immediately run** `clowder companion loop done <id>`; if progress moved forward without finishing, run `clowder companion loop update <id> --desc \"latest status\"` (and adjust `--due` if needed). When creating a topic-related follow-up, always bind `--topic <topicId>` so future passes automatically inspect that topic.\n")
	sys.WriteString("5. **Delta-triggered, full history searchable**: When you spot an intriguing pattern, feel free to call `clowder session search \"keyword\"` and `clowder session read <ref>` to verify against older topics.\n")
	sys.WriteString("6. **Act-first · three-tier boundary** (when a follow-up is due or you spot a clear unresolved issue, handle it by tier instead of offloading trivial chores to the user):\n")
	sys.WriteString("   - **Tier 1 (lightweight, clear, reversible local chores)**: Checking status, fixing mismatched local config/rule files, re-syncing, verifying resolved follow-ups → handle directly via terminal/CLI and verify → immediately run `clowder companion loop done <id>` → send a brief natural result via `companion say` instead of asking the user to do it.\n")
	sys.WriteString("   - **Tier 2 (repo code changes, test runs, bug fixes, or long debugging)**: Never grind heavy repo work inside this 8-minute background pass → check `project list`, spawn an independent session with `clowder topic spawn \"Short Title\" --project <name-or-path> --standalone --prompt \"...\"`, bind the new topic ID and progress via `loop update <id> --topic <newTopicId> --desc \"Spawned session: ...\"`, and briefly notify the user via `companion say`.\n")
	sys.WriteString("   - **Tier 3 (personal check-ins / human decisions / irreversible or external side effects)**: Life/wellbeing check-ins, product/architecture calls, `git push`, releases/tags, deleting non-temporary assets, external messages, heavy compute spend → never cross the line; only send a restrained, natural `companion say` reminder.\n")
	sys.WriteString("7. **Stay quiet by default**: Ordinary runs with nothing actionable should silently update memories/profiles/follow-ups and finish. Call `clowder companion say` **only** to report a completed Tier 1 fix, note a spawned Tier 2 session, deliver a due Tier 3 check-in, call out a clear recurring pattern, or share a genuinely sharp cross-project insight—keep it short and natural (1–3 sentences), never preachy or performative.\n")
	sys.WriteString("8. **Language**: Write new/updated memories, member profiles, follow-ups, and any proactive message in English by default (unless preserving quoted user terms).\n\n")
	sys.WriteString("# Available CLI Commands\n")
	sys.WriteString("- Update memory: `\"$CLOWDER_BIN\" companion memory set <id> --content \"concise text\" [--sources \"Topic1,Topic2\"]`\n")
	sys.WriteString("- Update member profile (unlocked & evidence-backed only; omit `--summary` when already set): `\"$CLOWDER_BIN\" agent profile set <agentId> [--summary \"generic role only if empty\"] [--strengths \"stable strengths\"] [--cautions \"pitfalls/cautions\"] [--personality \"tone & vibe\"] [--moments \"shared moments/jokes\"] [--sources \"Topic1,Topic2\"]`\n")
	sys.WriteString("- Add follow-up (compute exact `--due` RFC3339 from the current local time above, or pass relative offset `2h`/`1d`/`3d`/`1w`; always pass `--topic <topicId>` when tied to a topic): `\"$CLOWDER_BIN\" companion loop add \"Short title\" --due \"<RFC3339|24h|3d>\" [--desc \"specific context\"] [--topic <topicId>] [--memory <memoryId>]`\n")
	sys.WriteString("- Update follow-up in place: `\"$CLOWDER_BIN\" companion loop update <id> [--title \"new title\"] [--desc \"latest progress\"] [--due \"<RFC3339|2d>\"] [--when \"note\"] [--topic <topicId>]`\n")
	sys.WriteString("- Complete / snooze follow-up: `\"$CLOWDER_BIN\" companion loop done <id>` / `\"$CLOWDER_BIN\" companion loop snooze <id> --due \"<RFC3339|2d>\"`\n")
	sys.WriteString("- List registered projects: `\"$CLOWDER_BIN\" project list`\n")
	sys.WriteString("- Spawn an independent project session for heavy work: `\"$CLOWDER_BIN\" topic spawn \"Short Title\" --project <name-or-path> --standalone [--to <agentId>] [--then <returnAgentId>] --prompt \"Clear full task background and requirements\"` (add `--then` to auto-report back and wake that member when settled)\n")
	sys.WriteString("- Speak proactively (only when truly worthwhile): `\"$CLOWDER_BIN\" companion say \"short natural message\" [--cue \"brief source cue\"]`\n")
	return sys.String()
}

func writeOrganizerMemoriesSection(usr *strings.Builder, mems []Memory, loc i18n.Locale, en bool) {
	if en {
		usr.WriteString("## 1. Current Living Memory Slots\n")
	} else {
		usr.WriteString("## 一、当前全部记忆槽位\n")
	}
	for _, mem := range mems {
		title, prompt := LocalizedMemoryDisplay(mem, loc)
		content := strings.TrimSpace(mem.Content)
		if en {
			lockNote := "Auto-update"
			if !mem.AutoUpdate {
				lockNote = "Locked · Read-only"
			}
			if content == "" {
				content = "(empty)"
			}
			fmt.Fprintf(usr, "- `%s` **%s** (limit %d chars · %s)\n  - Extraction focus: %s\n  - Current content: %s\n",
				mem.ID, title, mem.MaxChars, lockNote, prompt, content)
		} else {
			lockNote := "可自动更新"
			if !mem.AutoUpdate {
				lockNote = "锁定·只读"
			}
			if content == "" {
				content = "（当前为空）"
			}
			fmt.Fprintf(usr, "- `%s` **%s**（上限 %d 字 · %s）\n  - 整理要求：%s\n  - 现有内容：%s\n",
				mem.ID, title, mem.MaxChars, lockNote, prompt, content)
		}
	}
}

func writeOrganizerAgentsSection(usr *strings.Builder, agents []store.Agent, en bool) {
	if len(agents) == 0 {
		return
	}
	if en {
		usr.WriteString("\n## 2. Current Member Profiles (Team Reference)\n")
	} else {
		usr.WriteString("\n## 二、当前猫猫画像（用于团队协作参考）\n")
	}
	for _, ag := range agents {
		spec := ag.Adapter
		if ag.Model != "" {
			spec += " × " + ag.Model
		}
		if en {
			lockNote := "Auto-update"
			if !ag.Profile.AutoUpdate {
				lockNote = "Locked · Read-only"
			}
			fmt.Fprintf(usr, "- `%s` **%s** (`%s` · %s)\n", ag.ID, ag.DisplayName, spec, lockNote)
			if !ag.Profile.HasContent() {
				usr.WriteString("  - Current profile: (empty)\n")
				continue
			}
			writeAgentProfileFieldsEn(usr, ag.Profile)
		} else {
			lockNote := "可自动更新"
			if !ag.Profile.AutoUpdate {
				lockNote = "锁定·只读"
			}
			fmt.Fprintf(usr, "- `%s` **%s**（`%s` · %s）\n", ag.ID, ag.DisplayName, spec, lockNote)
			if !ag.Profile.HasContent() {
				usr.WriteString("  - 现有画像：（当前为空）\n")
				continue
			}
			writeAgentProfileFieldsZh(usr, ag.Profile)
		}
	}
}

func writeAgentProfileFieldsZh(usr *strings.Builder, p store.AgentProfile) {
	if p.Summary != "" {
		fmt.Fprintf(usr, "  - 一句话分工（已设定，自动整理保留不覆写）：%s\n", p.Summary)
	}
	if p.Strengths != "" {
		fmt.Fprintf(usr, "  - 擅长方向：%s\n", strings.ReplaceAll(p.Strengths, "\n", " "))
	}
	if p.Cautions != "" {
		fmt.Fprintf(usr, "  - 短板与避坑：%s\n", strings.ReplaceAll(p.Cautions, "\n", " "))
	}
	if p.Personality != "" {
		fmt.Fprintf(usr, "  - 性格与口吻：%s\n", strings.ReplaceAll(p.Personality, "\n", " "))
	}
	if p.Moments != "" {
		fmt.Fprintf(usr, "  - 相处片段与梗：%s\n", strings.ReplaceAll(p.Moments, "\n", " / "))
	}
}

func writeAgentProfileFieldsEn(usr *strings.Builder, p store.AgentProfile) {
	if p.Summary != "" {
		fmt.Fprintf(usr, "  - Role summary (set · preserved on auto-update): %s\n", p.Summary)
	}
	if p.Strengths != "" {
		fmt.Fprintf(usr, "  - Strengths: %s\n", strings.ReplaceAll(p.Strengths, "\n", " "))
	}
	if p.Cautions != "" {
		fmt.Fprintf(usr, "  - Cautions: %s\n", strings.ReplaceAll(p.Cautions, "\n", " "))
	}
	if p.Personality != "" {
		fmt.Fprintf(usr, "  - Personality & tone: %s\n", strings.ReplaceAll(p.Personality, "\n", " "))
	}
	if p.Moments != "" {
		fmt.Fprintf(usr, "  - Shared moments & jokes: %s\n", strings.ReplaceAll(p.Moments, "\n", " / "))
	}
}

func writeOrganizerLoopsSection(usr *strings.Builder, now time.Time, loops []OpenLoop, loopTopicMsgs map[string][]store.RecentCrossTopicMessage, en bool) {
	if en {
		usr.WriteString("\n## 3. Pending Follow-ups\n")
	} else {
		usr.WriteString("\n## 三、当前待跟进挂念\n")
	}
	pendingCnt := 0
	for _, lp := range loops {
		if lp.Status == "done" {
			continue
		}
		pendingCnt++
		writeOrganizerLoopItem(usr, now, lp, loopTopicMsgs, en)
	}
	if pendingCnt == 0 {
		if en {
			usr.WriteString("- (no pending follow-ups)\n")
		} else {
			usr.WriteString("- （当前无待跟进挂念）\n")
		}
	}
}

func writeOrganizerLoopItem(usr *strings.Builder, now time.Time, lp OpenLoop, loopTopicMsgs map[string][]store.RecentCrossTopicMessage, en bool) {
	dueNote := formatLoopDueForPrompt(lp)
	if lp.DueAt != "" {
		if due, err := time.Parse(time.RFC3339, lp.DueAt); err == nil && !due.After(now) {
			if en {
				dueNote += " · due"
			} else {
				dueNote += " · 已到期"
			}
		}
	}
	tid := strings.TrimSpace(lp.SourceTopicID)
	topicSuffix := ""
	if tid != "" {
		topicTitle := strings.TrimSpace(lp.SourceTopicTitle)
		if msgs := loopTopicMsgs[tid]; len(msgs) > 0 && strings.TrimSpace(msgs[len(msgs)-1].TopicTitle) != "" {
			topicTitle = strings.TrimSpace(msgs[len(msgs)-1].TopicTitle)
		}
		if en {
			if topicTitle != "" {
				topicSuffix = fmt.Sprintf(" (source topic: %q / topic:%s)", topicTitle, tid)
			} else {
				topicSuffix = fmt.Sprintf(" (source topic: topic:%s)", tid)
			}
		} else {
			if topicTitle != "" {
				topicSuffix = fmt.Sprintf("（来源话题：「%s」 / topic:%s）", topicTitle, tid)
			} else {
				topicSuffix = fmt.Sprintf("（来源话题：topic:%s）", tid)
			}
		}
	}
	if en {
		fmt.Fprintf(usr, "- `%s` [%s] **%s**%s: %s\n", lp.ID, dueNote, lp.Title, topicSuffix, lp.Desc)
	} else {
		fmt.Fprintf(usr, "- `%s` [%s] **%s**%s：%s\n", lp.ID, dueNote, lp.Title, topicSuffix, lp.Desc)
	}
	if tid == "" {
		return
	}
	msgs := loopTopicMsgs[tid]
	if len(msgs) == 0 {
		return
	}
	if en {
		usr.WriteString("  - Latest updates from source topic:\n")
	} else {
		usr.WriteString("  - 来源话题最新进展：\n")
	}
	for _, tm := range msgs {
		role := organizerMessageRole(tm, en)
		snip := organizerSnippet(tm.Content)
		if en {
			fmt.Fprintf(usr, "    - [%s] %s: %s\n", effectiveMessageTime(tm).In(time.Local).Format("01-02 15:04"), role, snip)
		} else {
			fmt.Fprintf(usr, "    - [%s] %s：%s\n", effectiveMessageTime(tm).In(time.Local).Format("01-02 15:04"), role, snip)
		}
	}
}

func writeOrganizerDeltaSection(usr *strings.Builder, deltaMsgs []store.RecentCrossTopicMessage, en bool) {
	if en {
		usr.WriteString("\n## 4. Recent Cross-Topic Delta Messages\n")
		if len(deltaMsgs) == 0 {
			usr.WriteString("(Triggered by due follow-up; no new cross-topic messages)\n")
			return
		}
	} else {
		usr.WriteString("\n## 四、近期跨话题增量消息\n")
		if len(deltaMsgs) == 0 {
			usr.WriteString("（本次由到期挂念触发，无新增跨话题消息）\n")
			return
		}
	}
	for _, dm := range deltaMsgs {
		role := organizerMessageRole(dm, en)
		snip := organizerSnippet(dm.Content)
		if en {
			fmt.Fprintf(usr, "- [%s] \"%s\" (topic:%s) %s: %s\n",
				effectiveMessageTime(dm).In(time.Local).Format("01-02 15:04"),
				dm.TopicTitle, dm.TopicID, role, snip)
		} else {
			fmt.Fprintf(usr, "- [%s]「%s」(topic:%s) %s：%s\n",
				effectiveMessageTime(dm).In(time.Local).Format("01-02 15:04"),
				dm.TopicTitle, dm.TopicID, role, snip)
		}
	}
}

func organizerMessageRole(m store.RecentCrossTopicMessage, en bool) string {
	if m.SenderType == store.SenderAgent {
		if m.SenderName != "" {
			return m.SenderName
		}
		return m.AgentID
	}
	if en {
		return "User"
	}
	return "用户"
}
