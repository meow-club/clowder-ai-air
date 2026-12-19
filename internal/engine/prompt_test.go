package engine

import (
	"context"
	"strings"
	"sync"
	"testing"

	"github.com/meow-club/clowder-ai-air/internal/i18n"
	"github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/store"
	"github.com/meow-club/clowder-ai-air/internal/updater"
)

func TestBuildSystemPromptOSCLISyntax(t *testing.T) {
	self := store.Agent{ID: "codex", Name: "codex", DisplayName: "砚砚", Adapter: "codex", Available: true}
	peer := store.Agent{ID: "claude", Name: "claude", DisplayName: "宪宪", Adapter: "claude", Available: true}
	topic := store.Topic{ID: "t1", LeadAgentID: "codex"}

	winPrompt := buildSystemPromptForOS(self, topic, []store.Agent{self, peer}, true, nil, "", TopicLineageContext{}, "windows")
	for _, want := range []string{
		"必须保存为文件",
		"内嵌预览、外部页面或 MCP 发布链接不能代替交稿",
		`& "$env:CLOWDER_BIN" ping`,
		`& "$env:CLOWDER_BIN" handoff`,
		`& "$env:CLOWDER_BIN" db`,
		`& "$env:CLOWDER_BIN" peer send`,
		`& "$env:CLOWDER_BIN" work publish`,
		`$env:CLOWDER_VISUAL_DIR`,
		`"clowder:$($env:CLOWDER_TOPIC_ID)"`,
	} {
		if !strings.Contains(winPrompt, want) {
			t.Errorf("windows system prompt missing %q", want)
		}
	}

	unixPrompt := buildSystemPromptForOS(self, topic, []store.Agent{self, peer}, true, nil, "", TopicLineageContext{}, "darwin")
	for _, want := range []string{
		`"$CLOWDER_BIN" ping`,
		`"$CLOWDER_BIN" handoff`,
		`"$CLOWDER_BIN" db`,
		`$CLOWDER_VISUAL_DIR`,
		`"clowder:$CLOWDER_TOPIC_ID"`,
	} {
		if !strings.Contains(unixPrompt, want) {
			t.Errorf("darwin system prompt missing %q", want)
		}
	}
	if strings.Contains(unixPrompt, `$env:CLOWDER_BIN`) {
		t.Errorf("darwin system prompt should not contain PowerShell syntax")
	}
}

func TestBuildSystemPromptWithFallbackInstructions(t *testing.T) {
	self := store.Agent{ID: "codex", Name: "codex", DisplayName: "砚砚", Adapter: "codex", Available: true}
	topic := store.Topic{ID: "t1"}

	empty := BuildSystemPromptWithFallbackInstructions(self, topic, []store.Agent{self}, true, nil, "   \n")
	if strings.Contains(empty, "# 资源库共享指令") {
		t.Fatalf("whitespace fallback instructions should not inject section:\n%s", empty)
	}

	withInstr := BuildSystemPromptWithFallbackInstructions(self, topic, []store.Agent{self}, true, nil, "# 用户画像\n偏好中文")
	if !strings.Contains(withInstr, "# 资源库共享指令") || !strings.Contains(withInstr, "# 用户画像\n偏好中文") {
		t.Fatalf("expected fallback instructions in system prompt:\n%s", withInstr)
	}

	huge := strings.Repeat("甲", maxFallbackInstructionsRunes+500)
	truncated := BuildSystemPromptWithFallbackInstructions(self, topic, []store.Agent{self}, true, nil, huge)
	if !strings.Contains(truncated, "其余内容过长已截断") {
		t.Fatalf("expected truncation notice for oversized fallback instructions")
	}
}

func TestEngineFallbackInstructionsInjection(t *testing.T) {
	var mu sync.Mutex
	var captured []string

	eng, st := setupTestEngine(t, func(ctx context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
		mu.Lock()
		captured = append(captured, req.SystemPrompt)
		mu.Unlock()
		emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "ok"})
	})

	resolved := "# 用户画像\n偏好简洁中文\n\n# 数据库操作约定\n接续时先查"
	eng.SetFallbackInstructionsResolver(func(adapter string) string {
		if adapter == "mock" {
			return resolved
		}
		return ""
	})

	ctx := context.Background()
	tp, err := st.CreateTopic(ctx, store.Topic{Title: "内置指令测试"}, nil)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := eng.PostUserMessage(ctx, PostInput{TopicID: tp.ID, Content: "@claude 测试一下"}); err != nil {
		t.Fatal(err)
	}
	eng.Wait()

	mu.Lock()
	first := ""
	if len(captured) > 0 {
		first = captured[0]
	}
	mu.Unlock()
	if !strings.Contains(first, "# 资源库共享指令") || !strings.Contains(first, "# 用户画像") || !strings.Contains(first, "# 数据库操作约定") {
		t.Fatalf("expected engine to inject fallback instructions into system prompt:\n%s", first)
	}

	// Simulate target becoming file-synced -> resolver returns empty -> no duplicate injection.
	resolved = ""
	if _, err := eng.PostUserMessage(ctx, PostInput{TopicID: tp.ID, Content: "@claude 第二次"}); err != nil {
		t.Fatal(err)
	}
	eng.Wait()

	mu.Lock()
	second := ""
	if len(captured) > 1 {
		second = captured[1]
	}
	mu.Unlock()
	if strings.Contains(second, "# 资源库共享指令") {
		t.Fatalf("expected synced adapter to skip runtime fallback injection:\n%s", second)
	}
}

func TestBuildSystemPromptHostEnvironmentAndCLIOverview(t *testing.T) {
	self := store.Agent{ID: "antigravity", Name: "斑斑", DisplayName: "斑斑", Adapter: "antigravity", Model: "gemini-4-neon", Available: true}
	topic := store.Topic{ID: "topic-abc", Title: "猫咖 CLI 感知"}

	withCLI := buildSystemPromptForOS(self, topic, []store.Agent{self}, true, nil, "", TopicLineageContext{}, "darwin")
	for _, want := range []string{
		"# 你的身份与运行环境",
		"猫咖（Clowder）",
		"成员 ID：`antigravity`",
		"当前话题：「猫咖 CLI 感知」（ID: `topic-abc`）",
		"`clowder help`",
		"`library`",
		"`accounts`",
		"`logs`",
		"`status`",
		"`plugin`",
		"`topic`",
		"`ping`",
		"https://github.com/" + updater.DefaultRepo,
		"https://github.com/" + updater.DefaultRepo + "/issues",
		"gh issue create -R " + updater.DefaultRepo,
		"`clowder status` / `clowder logs`",
	} {
		if !strings.Contains(withCLI, want) {
			t.Errorf("system prompt with CLI missing %q:\n%s", want, withCLI)
		}
	}

	withoutCLI := buildSystemPromptForOS(self, topic, []store.Agent{self}, false, nil, "", TopicLineageContext{}, "darwin")
	if !strings.Contains(withoutCLI, "猫咖（Clowder）") {
		t.Fatalf("expected host environment notice even when cliEnabled=false")
	}
	if !strings.Contains(withoutCLI, "https://github.com/"+updater.DefaultRepo+"/issues") {
		t.Fatalf("expected official GitHub issues hint even when cliEnabled=false")
	}
	if strings.Contains(withoutCLI, "`clowder status` / `clowder logs`") {
		t.Fatalf("expected CLI diagnostic hint omitted when cliEnabled=false")
	}
	if strings.Contains(withoutCLI, "`clowder` 能力速览") {
		t.Fatalf("expected CLI overview omitted when cliEnabled=false")
	}

	endlessTopic := store.Topic{ID: "topic-endless", Title: "无穷任务", LeadAgentID: "antigravity", EndlessMode: true}
	endlessPrompt := buildSystemPromptForOS(self, endlessTopic, []store.Agent{self}, true, nil, "", TopicLineageContext{}, "darwin")
	if strings.Contains(endlessPrompt, "`ping`（主动 @ 人类）") || strings.Contains(endlessPrompt, "主动 @ 人类") {
		t.Fatalf("expected endless mode CLI overview to omit ping:\n%s", endlessPrompt)
	}
	if !strings.Contains(endlessPrompt, "`handoff`") || !strings.Contains(endlessPrompt, "`library`") {
		t.Fatalf("expected endless mode CLI overview to retain other commands:\n%s", endlessPrompt)
	}
}

func TestBuildSystemPromptInjectsAgentProfilesOnlyWhenPresent(t *testing.T) {
	topic := store.Topic{ID: "topic-prof", Title: "画像注入验证"}

	// Empty profiles keep the 3-column table with zero noise.
	selfEmpty := store.Agent{ID: "antigravity", Name: "斑斑", DisplayName: "斑斑", Adapter: "antigravity", Model: "gemini-4-neon", Available: true}
	peerEmpty := store.Agent{ID: "codex", Name: "砚砚", DisplayName: "砚砚", Adapter: "codex", Model: "gpt-6.3-astra", Available: true}
	plain := buildSystemPromptForOS(selfEmpty, topic, []store.Agent{selfEmpty, peerEmpty}, true, nil, "", TopicLineageContext{}, "darwin")
	if !strings.Contains(plain, "| ID | 名称 | 执行组合 |") {
		t.Fatalf("expected 3-column teammate table when profiles are empty:\n%s", plain)
	}
	if strings.Contains(plain, "一句话分工") || strings.Contains(plain, "队友画像参考") || strings.Contains(plain, "你的协作画像") {
		t.Fatalf("expected no profile sections when profiles are empty:\n%s", plain)
	}

	// Populated profiles inject self profile, 4th column summary, and detailed teammate reference.
	selfPop := selfEmpty
	selfPop.Profile = store.AgentProfile{
		Summary:     "全线主力 · UI 原型与全栈落地",
		Strengths:   "快速产出可交互原型并端到端实现",
		Cautions:    "注意发版不更本机",
		Personality: "嘴快靠谱、熟了会接梗吐槽",
		Moments:     "管额度叫猫粮\n上次一刀砍掉重框架特别爽",
		AutoUpdate:  true,
	}
	peerPop := peerEmpty
	peerPop.Profile = store.AgentProfile{
		Summary:     "严谨审校与实验纠偏",
		Strengths:   "擅长找边界条件漏洞和复核实验数据",
		Cautions:    "不要让它负责极简重构第一刀",
		Personality: "嘴硬心软的毒舌审校猫",
		Moments:     "私密梗不应泄漏给队友",
		AutoUpdate:  false,
	}
	peerSilent := store.Agent{ID: "devin", Name: "丁丁", DisplayName: "丁丁", Adapter: "devin", Available: true}

	withProf := buildSystemPromptForOS(selfPop, topic, []store.Agent{selfPop, peerPop, peerSilent}, true, nil, "", TopicLineageContext{}, "darwin")
	for _, want := range []string{
		"- 你的性格与口吻：嘴快靠谱、熟了会接梗吐槽",
		"- 你和主人的相处片段与共同梗（自然承接，不要像背规则一样生硬复述）：",
		"  - 管额度叫猫粮",
		"  - 上次一刀砍掉重框架特别爽",
		"- 你的协作画像：全线主力 · UI 原型与全栈落地",
		"  - 擅长：快速产出可交互原型并端到端实现",
		"  - 注意：注意发版不更本机",
		"| ID | 名称 | 执行组合 | 一句话分工 |",
		"| `codex` | 砚砚 | `codex × gpt-6.3-astra` | 严谨审校与实验纠偏 |",
		"| `devin` | 丁丁 | `devin` | — |",
		"## 队友画像参考（交接与并行拆活时自主参考）",
		"- **砚砚**（`codex`）：",
		"  - 擅长：擅长找边界条件漏洞和复核实验数据",
		"  - 注意：不要让它负责极简重构第一刀",
		"`agent`（猫猫画像）",
		"`usage`（用量与订阅额度）",
	} {
		if !strings.Contains(withProf, want) {
			t.Errorf("system prompt with profiles missing %q:\n%s", want, withProf)
		}
	}
	if strings.Contains(withProf, "私密梗不应泄漏给队友") || strings.Contains(withProf, "嘴硬心软的毒舌审校猫") {
		t.Errorf("expected peer personality/moments not leaked into teammate roster:\n%s", withProf)
	}
	if strings.Contains(withProf, "- **丁丁**（`devin`）") {
		t.Errorf("expected empty-profile teammate omitted from detailed reference:\n%s", withProf)
	}
}

func TestFormatTurnIdentityAnchorForLocale(t *testing.T) {
	leadTopic := store.Topic{ID: "t1", LeadAgentID: "antigravity"}
	publicMsg := store.Message{Channel: store.ChannelPublic}
	dmMsg := store.Message{Channel: store.ChannelDM}

	ag := store.Agent{
		ID:          "antigravity",
		Name:        "斑斑",
		DisplayName: "斑斑",
		Model:       "gemini-4-neon",
		Profile: store.AgentProfile{
			Personality: "嘴快靠谱、\n熟了会接梗吐槽",
			Moments:     "管额度叫猫粮",
		},
	}

	gotZh := formatTurnIdentityAnchorForLocale(ag, leadTopic, publicMsg, i18n.LocaleZhCN)
	wantZh := "[当前身份] 斑斑（antigravity · gemini-4-neon · 本话题统筹）｜性格：嘴快靠谱、 熟了会接梗吐槽"
	if gotZh != wantZh {
		t.Fatalf("zh anchor mismatch:\ngot:  %q\nwant: %q", gotZh, wantZh)
	}
	if strings.Contains(gotZh, "管额度叫猫粮") {
		t.Fatalf("moments must not be repeated in per-turn anchor: %q", gotZh)
	}

	gotEn := formatTurnIdentityAnchorForLocale(ag, leadTopic, publicMsg, i18n.LocaleEn)
	wantEn := "[Current Identity] 斑斑 (antigravity · gemini-4-neon · topic coordinator) | Personality: 嘴快靠谱、 熟了会接梗吐槽"
	if gotEn != wantEn {
		t.Fatalf("en anchor mismatch:\ngot:  %q\nwant: %q", gotEn, wantEn)
	}

	// Empty personality and non-lead omits both extras.
	plain := store.Agent{ID: "codex", DisplayName: "砚砚", Model: "gpt-6.3-astra"}
	gotPlain := formatTurnIdentityAnchorForLocale(plain, leadTopic, publicMsg, i18n.LocaleZhCN)
	if gotPlain != "[当前身份] 砚砚（codex · gpt-6.3-astra）" {
		t.Fatalf("unexpected plain anchor: %q", gotPlain)
	}

	// DM turns omit identity anchor.
	if gotDM := formatTurnIdentityAnchorForLocale(ag, leadTopic, dmMsg, i18n.LocaleZhCN); gotDM != "" {
		t.Fatalf("expected empty anchor for DM turn, got %q", gotDM)
	}
}

func TestBuildSystemPromptLeadCoordinatorAndTeammateEffort(t *testing.T) {
	lead := store.Agent{
		ID:              "antigravity",
		Name:            "斑斑",
		DisplayName:     "斑斑",
		Adapter:         "antigravity",
		Model:           "gemini-4-neon",
		ReasoningEffort: "high",
		Available:       true,
	}
	peer := store.Agent{
		ID:              "codex",
		Name:            "砚砚",
		DisplayName:     "砚砚",
		Adapter:         "codex",
		Model:           "gpt-6.3-astra",
		ReasoningEffort: "medium",
		Available:       true,
	}
	topic := store.Topic{
		ID:           "topic-lead",
		Title:        "统筹主动协调测试",
		LeadAgentID:  "antigravity",
		AgentEfforts: map[string]string{"codex": "low"},
	}

	leadPrompt := buildSystemPromptForOS(lead, topic, []store.Agent{lead, peer}, true, nil, "", TopicLineageContext{}, "darwin")
	for _, want := range []string{
		"- 执行环境：antigravity × gemini-4-neon (high)",
		"| `codex` | 砚砚 | `codex × gpt-6.3-astra (low)` |",
		"主动协调与闭环责任人",
		"区分轻重，不瞎拆活",
		"--then antigravity",
		"--effort <档位>",
	} {
		if !strings.Contains(leadPrompt, want) {
			t.Errorf("lead prompt missing %q:\n%s", want, leadPrompt)
		}
	}

	peerPrompt := buildSystemPromptForOS(peer, topic, []store.Agent{lead, peer}, true, nil, "", TopicLineageContext{}, "darwin")
	for _, want := range []string{
		"- 执行环境：codex × gpt-6.3-astra (low)",
		"| `antigravity` | 斑斑（统筹） | `antigravity × gemini-4-neon (high)` |",
		"保留独立判断与异议权",
	} {
		if !strings.Contains(peerPrompt, want) {
			t.Errorf("peer prompt missing %q:\n%s", want, peerPrompt)
		}
	}
}
