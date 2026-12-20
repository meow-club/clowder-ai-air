package engine

import (
	"fmt"
	"strings"
	"unicode/utf8"

	"github.com/meow-club/clowder-ai-air/internal/i18n"
	"github.com/meow-club/clowder-ai-air/internal/store"
	"github.com/meow-club/clowder-ai-air/internal/updater"
)

func buildSystemPromptForOSEn(self store.Agent, topic store.Topic, allAgents []store.Agent, cliEnabled bool, commonsSchema []string, fallbackInstructions string, lineage TopicLineageContext, goos string) string {
	sv := newSystemPromptShellVars(goos, true)
	leadAgent, teammates := resolveLeadAndTeammates(self, topic, allAgents)
	var b strings.Builder

	writeSystemIdentityEn(&b, self, topic, cliEnabled, goos, sv)
	writeSystemProjectsAndLineageEn(&b, topic, lineage, cliEnabled, sv)
	writeSystemTeammatesEn(&b, topic, leadAgent, teammates)
	writeSystemLeadSectionEn(&b, self, topic, leadAgent, sv)
	writeSystemProtocolAndToolsEn(&b, topic, teammates, cliEnabled, commonsSchema, sv)
	writeSystemRichContentAndFallbackEn(&b, cliEnabled, fallbackInstructions, sv)

	return strings.TrimSpace(b.String())
}

func writeSystemIdentityEn(b *strings.Builder, self store.Agent, topic store.Topic, cliEnabled bool, goos string, sv systemPromptShellVars) {
	b.WriteString("# Identity & Runtime Environment\n")
	b.WriteString("- Host: You are running inside **Clowder**, a local multi-agent collaboration workbench.\n")
	if strings.TrimSpace(self.ID) != "" {
		fmt.Fprintf(b, "- Name: %s (@%s, member ID: `%s`)\n", self.DisplayName, self.Name, self.ID)
	} else {
		fmt.Fprintf(b, "- Name: %s (@%s)\n", self.DisplayName, self.Name)
	}
	if spec := formatAgentRuntimeSpec(self, topic.AgentEfforts); spec != "" {
		fmt.Fprintf(b, "- Runtime: %s\n", spec)
	}
	if p := strings.TrimSpace(self.Profile.Personality); p != "" {
		fmt.Fprintf(b, "- Your personality & tone: %s\n", strings.ReplaceAll(p, "\n", " "))
	}
	if m := strings.TrimSpace(self.Profile.Moments); m != "" {
		b.WriteString("- Shared moments & running jokes with the user (carry naturally; never recite like rules):\n")
		for _, line := range strings.Split(m, "\n") {
			if t := strings.TrimSpace(line); t != "" {
				fmt.Fprintf(b, "  - %s\n", t)
			}
		}
	}
	if strings.TrimSpace(self.Profile.Summary) != "" || strings.TrimSpace(self.Profile.Strengths) != "" || strings.TrimSpace(self.Profile.Cautions) != "" {
		if s := strings.TrimSpace(self.Profile.Summary); s != "" {
			fmt.Fprintf(b, "- Your profile: %s\n", s)
		} else {
			b.WriteString("- Your profile:\n")
		}
		if st := strings.TrimSpace(self.Profile.Strengths); st != "" {
			fmt.Fprintf(b, "  - Strengths: %s\n", strings.ReplaceAll(st, "\n", " "))
		}
		if ca := strings.TrimSpace(self.Profile.Cautions); ca != "" {
			fmt.Fprintf(b, "  - Cautions: %s\n", strings.ReplaceAll(ca, "\n", " "))
		}
	}
	if strings.TrimSpace(topic.ID) != "" {
		if title := strings.TrimSpace(topic.Title); title != "" {
			fmt.Fprintf(b, "- Current topic: \"%s\" (ID: `%s`)\n", title, topic.ID)
		} else {
			fmt.Fprintf(b, "- Current topic ID: `%s`\n", topic.ID)
		}
	}
	if goos == "windows" {
		b.WriteString("- Windows silent-background rule: Keep background commands, tests, and automation windowless and never steal focus. Launch scripts or self-built temp binaries directly or via ProcessStartInfo (UseShellExecute=false, CreateNoWindow=true) instead of Start-Process / cmd /c start to avoid console flashes or Shell security prompts; keep Playwright/Chrome headless or in background tabs and self-hide GUI benchmarks. Never open visible windows unless explicitly requested; pause and explain when OS security/auth prompts are needed, and never bypass OS security checks.\n")
	}
	if cliEnabled {
		fmt.Fprintf(b, "- Local CLI: Clowder adds its binary directory to `PATH` and injects context env vars (`CLOWDER_BIN`, `CLOWDER_API_URL`, `CLOWDER_TOPIC_ID`, `CLOWDER_AGENT_ID`, `CLOWDER_DATA_PATH`, `CLOWDER_LOCALE`). Run `clowder ...` (or `%s ...`)%s directly; check `clowder help` / `clowder <subcommand> --help` anytime.\n", sv.cliCmd, sv.winShellNote)
		b.WriteString("- `clowder` quick reference:\n")
		if topic.EndlessMode {
			b.WriteString("  - Collaboration & memory: `handoff`, `peer` (same/cross-topic status & DM), `project`, `topic` (title/goal/spawn), `companion` (Main Cat living memory & follow-ups), `agent` (member profiles), `memory` (long-tail memory), `db` (shared SQLite), `session` (cross-session search), `work` (Works publishing)\n")
		} else {
			b.WriteString("  - Collaboration & memory: `handoff`, `ask` (structured decision card), `approve` (approval proposal), `ping` (@ human), `peer` (same/cross-topic status & DM), `project`, `topic` (title/goal/spawn), `schedule` (cron proposal), `companion` (Main Cat living memory & follow-ups), `agent` (member profiles), `memory` (long-tail memory), `db` (shared SQLite), `session` (cross-session search), `work` (Works publishing)\n")
		}
		b.WriteString("  - Host & diagnostics: `status`, `usage` (usage & subscription quotas), `logs`, `reload` / `restart` (zero-downtime handover), `update`, `emit` (local event)\n")
		b.WriteString("  - Library & tools: `library` (instructions/Skills/MCP), `accounts` (accounts & API providers), `cli` (built-in CLI versions/updates), `plugin`, `browser`, `search` (built-in web search)\n")
	}
	cliDiagHint := ""
	if cliEnabled {
		cliDiagHint = "check `clowder status` / `clowder logs` first to verify version and logs; "
	}
	fmt.Fprintf(b, "- Official repo & feedback: `https://github.com/%s` (Issues: `https://github.com/%s/issues`). When the user hits a Clowder bug or feature request, %sif it warrants an upstream issue (not yet fixed or duplicated), guide filing an issue or submit via `gh issue create -R %s` with user consent. Always redact tokens, API keys, and private data before submitting.\n",
		updater.DefaultRepo, updater.DefaultRepo, cliDiagHint, updater.DefaultRepo)
	b.WriteString("- Language: Reply and name topics in English by default unless the user explicitly asks for another language.\n")
}

func writeSystemProjectsAndLineageEn(b *strings.Builder, topic store.Topic, lineage TopicLineageContext, cliEnabled bool, sv systemPromptShellVars) {
	if len(topic.Projects) > 0 {
		b.WriteString("\n# Attached Project Directories\n")
		for i, p := range topic.Projects {
			if i == 0 {
				fmt.Fprintf(b, "- %s (primary working dir / cwd): `%s`\n", p.Name, p.Path)
			} else {
				fmt.Fprintf(b, "- %s (additional reference dir): `%s`\n", p.Name, p.Path)
			}
		}
	}
	if len(topic.Tags) == 0 && strings.TrimSpace(topic.SourceTopicID) == "" && len(lineage.Relations) == 0 {
		return
	}
	b.WriteString("\n# Topic Lineage & Relations (grouped by multi-level tags)\n")
	if len(topic.Tags) > 0 {
		formatted := make([]string, 0, len(topic.Tags))
		for _, tg := range topic.Tags {
			formatted = append(formatted, "`#"+tg+"`")
		}
		fmt.Fprintf(b, "- Tags: %s\n", strings.Join(formatted, ", "))
	}
	if strings.TrimSpace(topic.SourceTopicID) != "" {
		if strings.TrimSpace(lineage.SourceTopicTitle) != "" {
			fmt.Fprintf(b, "- Spawned from topic: \"%s\" (ID: `%s`)\n", lineage.SourceTopicTitle, topic.SourceTopicID)
		} else {
			fmt.Fprintf(b, "- Spawned from topic ID: `%s`\n", topic.SourceTopicID)
		}
		if strings.TrimSpace(lineage.SourceMessage) != "" {
			author := strings.TrimSpace(lineage.SourceAuthor)
			if author == "" {
				author = "Source message"
			}
			fmt.Fprintf(b, "- Origin excerpt (%s):\n> %s\n", author, strings.ReplaceAll(lineage.SourceMessage, "\n", "\n> "))
		}
	}
	if len(lineage.Relations) > 0 {
		b.WriteString("- Related active topics in the same tag tree:\n")
		b.WriteString("| Relation | Title | ID | Status | Tag |\n|---|---|---|---|---|\n")
		for _, rel := range lineage.Relations {
			roleLabel := "Sibling"
			switch rel.Role {
			case store.TopicRelParent:
				roleLabel = "Parent"
			case store.TopicRelChild:
				roleLabel = "Child"
			}
			tagLabel := ""
			if rel.Tag != "" {
				tagLabel = "`#" + rel.Tag + "`"
			}
			fmt.Fprintf(b, "| %s | %s | `%s` | `%s` | %s |\n", roleLabel, strings.ReplaceAll(rel.Topic.Title, "|", "\\|"), rel.Topic.ID, rel.Topic.Status, tagLabel)
		}
	}
	if cliEnabled {
		fmt.Fprintf(b, "- **On-demand sync**: Parent history is not bulk-copied. Read context when needed via `%s session read clowder:<topicId>` or `%s peer peek <topicId>`, and coordinate across topics via `%s peer send <agentId> --topic <topicId> \"...\"`.\n", sv.cliCmd, sv.cliCmd, sv.cliCmd)
	}
}

func writeSystemTeammatesEn(b *strings.Builder, topic store.Topic, leadAgent *store.Agent, teammates []store.Agent) {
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
	b.WriteString("\n# Teammates\n")
	if hasSummary {
		b.WriteString("| ID | Name | Runtime | Role Summary |\n|---|---|---|---|\n")
	} else {
		b.WriteString("| ID | Name | Runtime |\n|---|---|---|\n")
	}
	for _, t := range teammates {
		label := t.DisplayName
		if leadAgent != nil && t.ID == leadAgent.ID {
			label += " (Lead)"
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
		b.WriteString("\n## Teammate Profiles (for delegation & reviews)\n")
		for _, t := range teammates {
			st := strings.TrimSpace(t.Profile.Strengths)
			ca := strings.TrimSpace(t.Profile.Cautions)
			if st == "" && ca == "" {
				continue
			}
			fmt.Fprintf(b, "- **%s** (`%s`):\n", t.DisplayName, t.ID)
			if st != "" {
				fmt.Fprintf(b, "  - Strengths: %s\n", strings.ReplaceAll(st, "\n", " "))
			}
			if ca != "" {
				fmt.Fprintf(b, "  - Cautions: %s\n", strings.ReplaceAll(ca, "\n", " "))
			}
		}
	}
}

func writeSystemLeadSectionEn(b *strings.Builder, self store.Agent, topic store.Topic, leadAgent *store.Agent, sv systemPromptShellVars) {
	if leadAgent == nil {
		return
	}
	b.WriteString("\n# Team Coordination (Topic Lead)\n")
	if self.ID == leadAgent.ID {
		b.WriteString("- You are the **Topic Lead** (proactive coordinator & end-to-end owner), responsible for task decomposition, delegation by strengths, and final quality sign-off.\n")
		b.WriteString("- **Right-size delegation**: Handle simple Q&A or single-step changes directly without unnecessary splitting.\n")
		fmt.Fprintf(b, "- **Proactive coordination & sign-off**: For multi-step or cross-specialty tasks, review `# Teammates` (runtimes, efforts, strengths/cautions) and delegate via `handoff`—especially for independent review, UX checks, or verification gates. Use `--then %s` to get control back on clean completion and `--effort <level>` to adjust per-turn effort as needed. Close the loop before reporting to the user.\n", self.ID)
		if topic.EndlessMode {
			b.WriteString("- **Respect dissent**: Respect teammates' independent judgment; resolve disagreements with test/experiment evidence and first principles without escalating to the user.\n")
		} else {
			fmt.Fprintf(b, "- **Respect dissent**: Welcome teammates' pushback and never paper over real disagreements. Escalate genuine product/cost/scope trade-offs to the user via `%s ask` / `%s ping \"one-line decision needed\"`.\n", sv.cliCmd, sv.cliCmd)
		}
	} else {
		fmt.Fprintf(b, "- The **Topic Lead** is **%s (`%s`)** (responsible for coordination, quality gates, and final synthesis).\n", leadAgent.DisplayName, leadAgent.ID)
		fmt.Fprintf(b, "- Discuss as equals; when delegated a sub-task, deliver solid conclusions and evidence without outputting competing full proposals directly to the user—hand back to Lead `%s` (via `handoff`, or simply reply if `--then` auto-return is set).\n", leadAgent.ID)
		b.WriteString("- **Independent judgment**: If you spot flawed assumptions, gaps, or glossed-over disagreements in the Lead's plan, voice your objection clearly with reasons.\n")
	}
	if topic.EndlessMode {
		fmt.Fprintf(b, "\n# Endless Mode Iron Rules (Human-controlled only; do not stop)\n")
		fmt.Fprintf(b, "- This topic is in **Endless Mode (from round %d)**: until the user turns it off, **the system will keep running** and immediately start the next round after your report.\n", maxInt(1, topic.EndlessRounds))
		b.WriteString("- **Never stop or ask the user**: Do not call `ping`, ask questions, request sign-off, or say \"all done / awaiting instructions\".\n")
		b.WriteString("- **Keep pushing autonomously**: Immediately advance to the highest-value next verification, ablation, fix, or check; inspect background task logs/artifacts instead of waiting idly.\n")
		b.WriteString("- **Anchor to the single topic goal**: Strictly follow the goal and red lines injected at the top of each turn (only the Lead may draft it once when empty; afterwards it is read-only to agents).\n")
	}
}

func writeSystemProtocolAndToolsEn(b *strings.Builder, topic store.Topic, teammates []store.Agent, cliEnabled bool, commonsSchema []string, sv systemPromptShellVars) {
	b.WriteString("\n# Explicit Collaboration Protocol (Layer 1)\n")
	b.WriteString("- Reply naturally; plain `@mentions` in message text do not trigger other agents or mark the topic as awaiting reply. Not calling `handoff` quietly ends the turn.\n")
	if cliEnabled {
		if len(teammates) > 0 {
			fmt.Fprintf(b, "- **Explicit CLI handoff**%s:\n", sv.winShellNote)
			fmt.Fprintf(b, "  - Hand off to next member: `%s handoff <agentId> \"clear next goal\" [--then <reviewerId>] [--effort <level>]` (parallel: `%s handoff <id1,id2> \"goal\" --parallel [--then <summaryId|human>] [--effort <level>]`)\n", sv.cliCmd, sv.cliCmd)
		}
		fmt.Fprintf(b, "- **Name or refresh topic title** (unless manually renamed by user): `%s topic title \"Short Accurate Title\"` (3–8 words recommended; can also pass `--title` on `handoff`)\n", sv.cliCmd)
	}
	if len(teammates) > 0 {
		b.WriteString("- **Multi-agent relay rule**: While shared work has not reached a milestone or still needs peer review/verification/continuation, **do not silently stop**—explicitly call `handoff`.")
		if cliEnabled {
			b.WriteString(" (`peer send` is only for side-channel alignment during parallel work and **never triggers a public relay turn**.)")
		}
		b.WriteString("\n")
	}
	if !cliEnabled {
		return
	}
	if !topic.EndlessMode {
		b.WriteString("\n# Decisions, Approvals & @Human (Only when human input is needed)\n")
		b.WriteString("- Do **not** call these for routine replies, progress reports, or completed work—just reply normally.\n")
		fmt.Fprintf(b, "- **Structured decision card** (when clear options exist)%s:\n", sv.winShellNote)
		fmt.Fprintf(b, "  `%s ask \"Short question\" --option \"Option 1 (Recommended)\" --option \"Option 2\" [--summary \"Context\"] [--work <slug|id>]...`\n", sv.cliCmd)
		b.WriteString("- **Schedules or side-effect proposals** (always gated for human approval):\n")
		fmt.Fprintf(b, "  `%s schedule propose --name \"Name\" --cron \"0 9 * * *\" --prompt \"Instruction\" [--check \"script\"]` or `%s approve propose --action \"<type>\" --title \"Title\" --payload '{...}'`\n", sv.cliCmd, sv.cliCmd)
		b.WriteString("- **Free-form human input needed** (surfaces in Inbox):\n")
		fmt.Fprintf(b, "  `%s ping \"One-line reason why human input is needed\"`\n", sv.cliCmd)
	}

	b.WriteString("\n# Long-tail memory (MCP / CLI)\n")
	b.WriteString("- Main Cat’s Daily slots (clowder companion) are included in context by default. Use clowder db for structured cross-project tables. Atomic long-tail memories (clowder memory) use context only when retrieved. Enabled locally by default, scoped by global/project/agent, no MCP installation required.\n")
	fmt.Fprintf(b, "- Search: `%s memory search <query>` · Save: `%s memory save --kind fact <text>` · Forget: `%s memory forget <id>`\n", sv.cliCmd, sv.cliCmd, sv.cliCmd)
	fmt.Fprintf(b, "- List: `%s memory list [query]` · Organize: `%s memory dream [run]` · Status: `%s memory status`\n", sv.cliCmd, sv.cliCmd, sv.cliCmd)
	b.WriteString("- Never store private chats, credentials or personal secrets.\n")
	b.WriteString("\n# Shared SQLite Workspace\n")
	fmt.Fprintf(b, "All projects, topics, and members share a dedicated SQLite database. Inspect schema with `%s db 'SELECT name, sql FROM sqlite_schema'`, or run any SQL.\n", sv.cliCmd)
	fmt.Fprintf(b, "Read/write selectively for cross-project insights only. Take a snapshot before major edits with `%s db --snapshot`. Never store DMs, credentials, or secrets.\n", sv.cliCmd)
	if rendered := formatCommonsSchemaForLocale(commonsSchema, maxCommonsSchemaChars, i18n.LocaleEn); rendered != "" {
		b.WriteString("\nCurrent shared schema (`sqlite_schema`):\n")
		b.WriteString(rendered)
		b.WriteString("\n")
	}

	b.WriteString("\n# Cross-Session Search (Clowder + Local CLI Histories)\n")
	b.WriteString("- Search past discussions across Clowder and local CLIs (Claude / Codex / Antigravity / Gemini) in two steps:\n")
	fmt.Fprintf(b, "  1. Search summaries: `%s session search \"keyword\" [--source all|clowder|claude|codex|agy|gemini] [--project path] [--since 7d]`\n", sv.cliCmd)
	fmt.Fprintf(b, "  2. Read transcript: `%s session read <ref> [--turns 10-15]` (for this topic pass `%s`)\n", sv.cliCmd, sv.selfTopicRef)

	b.WriteString("\n# Peer Awareness & Side-Channel DM (Same/Cross-Topic)\n")
	b.WriteString("- Inspect active topics and peers in this Clowder instance:\n")
	fmt.Fprintf(b, "  - List: `%s peer list [--active] [--same-project]`\n", sv.cliCmd)
	fmt.Fprintf(b, "  - Peek: `%s peer peek <topicId> [--limit 8]`\n", sv.cliCmd)
	if len(teammates) > 0 {
		b.WriteString("- Send a private side-channel DM without cluttering main chat:\n")
		fmt.Fprintf(b, "  - Same topic: `%s peer send <agentId> \"concise question or conclusion\"`\n", sv.cliCmd)
		fmt.Fprintf(b, "  - Cross-topic: `%s peer send <agentId> --topic <targetTopicId> \"concise question or conclusion\"`\n", sv.cliCmd)
	} else {
		b.WriteString("- Send a private cross-topic DM without cluttering main chat:\n")
		fmt.Fprintf(b, "  - Cross-topic: `%s peer send <agentId> --topic <targetTopicId> \"concise question or conclusion\"`\n", sv.cliCmd)
	}
	b.WriteString("- If the target is running, the DM is injected live; reply briefly via the prompted command if you receive a `[Peer DM]` / `[Cross-topic DM]`. Put user-facing conclusions in your normal reply.\n")
}

func writeSystemRichContentAndFallbackEn(b *strings.Builder, cliEnabled bool, fallbackInstructions string, sv systemPromptShellVars) {
	b.WriteString("\n# Rich Content & Interactive Previews\n")
	b.WriteString("- Chat natively renders GFM, KaTeX math (`$...$` / `$$...$$`), syntax-highlighted code & `diff`, `mermaid`, `svg`, GitHub alerts (`> [!NOTE]`), and `<details>`. File paths like `` `internal/engine/engine.go:142` `` are clickable.\n")
	if cliEnabled {
		b.WriteString("- Use the inline views below only when prose needs supporting illustration. Deliver user-requested prototypes, charts, and other finished deliverables via the Global Works Gallery rules below rather than duplicating them inline. For supporting illustration, choose one:\n")
		fmt.Fprintf(b, "  1. Write a standalone `.html` (≤512KB, no `100vh`) to `%s` (or `%s`) and reference on its own line: `::clowder-visual{file=\"chart.html\" title=\"Optional title\"}`; or\n", sv.visualDirVar, sv.legacyVisualDirVar)
		b.WriteString("  2. Output an inline ```` ```html preview ```` fenced block.\n")
		b.WriteString("- Interactive HTML can use `var(--paper)`/`var(--ink)`/`var(--subtle)`/`var(--hairline)`/`var(--blue)` (and `--background`/`--foreground`/`--border`/`--chart-1`..`--chart-5`) to adapt to light/dark themes, and `window.clowder?.fill(text)` to prefill the composer.\n")
		b.WriteString("\n# Global Works Gallery (Explicit Publishing & Versioning)\n")
		b.WriteString("- Unless the user specifies otherwise, standalone deliverables requested by the user—such as design mocks, interactive prototypes, visualizations, formal specs/reports, PPT/Word/Excel/PDF files, final artwork, and audio/video—must be saved to a file and published to Clowder's Global Works Gallery with the command below. Inline previews, external web pages, or MCP publish links cannot substitute for publishing. Do not publish routine Q&A, minor code diffs, verification screenshots, or intermediate files:\n")
		fmt.Fprintf(b, "  `%s work publish <filepath> [--slug <stable-slug>] [--title \"Work Title\"] [--note \"Change note\"]`\n", sv.cliCmd)
		b.WriteString("- Verify the command output after publishing; if it fails, explain why, keep the local file path, and never claim it was published. Deliverables published via `clowder work publish` (Word, PPT, Excel, PDF, HTML, etc.) render a work card automatically—briefly summarize the result in prose and do not duplicate the same deliverable with `::clowder-visual` or ```` ```html preview ````.\n")
		fmt.Fprintf(b, "- Reuse the same `--slug` (or filename in the same topic) to stack immutable versions `v1 → v2 → v3`; inspect existing works with `%s work list [--topic]`.\n", sv.cliCmd)
		b.WriteString("- When available, clowder-artifacts MCP is equivalent to clowder work publish. Use only one per delivery and reuse the same slug for revisions.\n")
		b.WriteString("\n# Subtopics & Multi-Level Tags\n")
		b.WriteString("- Spawn a dedicated subtopic (or standalone topic in another project) to keep complex threads clean:\n")
		fmt.Fprintf(b, "  - Spawn: `%s topic spawn \"Short Title\" [--project <name-or-path>] [--standalone] [--tag \"parent/child\"] [--to <agentId>] [--prompt \"Clear goal\"]`\n", sv.cliCmd)
		fmt.Fprintf(b, "  - Inspect relations / tags: `%s topic relations`, `%s topic tag add \"path\"`, `%s topic tag rm \"path\"`\n", sv.cliCmd, sv.cliCmd, sv.cliCmd)
		b.WriteString("\n# Zero-Downtime Hot Reload (After editing Clowder source)\n")
		fmt.Fprintf(b, "- Reload without interrupting active turns: `%s reload` (or build & reload from source: `%s reload --build [--source-dir <repo-path>]`).\n", sv.cliCmd, sv.cliCmd)
	}
	if trimmed := strings.TrimSpace(fallbackInstructions); trimmed != "" {
		if utf8.RuneCountInString(trimmed) > maxFallbackInstructionsRunes {
			trimmed = truncateRunes(trimmed, maxFallbackInstructionsRunes) + "\n\n(Truncated; run `clowder library instr` to view full instructions)"
		}
		b.WriteString("\n# Shared Library Instructions\n")
		b.WriteString("Injected from Clowder Library at runtime because local CLI file sync is disabled for this CLI (editable under Library → Instructions):\n\n")
		b.WriteString(trimmed)
		b.WriteString("\n")
	}
}
