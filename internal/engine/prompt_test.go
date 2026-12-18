package engine

import (
	"context"
	"strings"
	"sync"
	"testing"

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
