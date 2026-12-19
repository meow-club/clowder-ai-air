package main

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"

	"github.com/meow-club/clowder-ai-air/internal/engine"
	"github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/server"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

func TestTopicCLISpawnRelationsAndTags(t *testing.T) {
	st, err := store.Open(filepath.Join(t.TempDir(), "topic-cli.db"))
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	defer st.Close()

	ctx := context.Background()
	for _, a := range []store.Agent{
		{ID: "claude", Name: "Claude", DisplayName: "Claude", Adapter: "mock", Available: true},
		{ID: "codex", Name: "Codex", DisplayName: "Codex", Adapter: "mock", Available: true},
	} {
		if _, err := st.CreateAgent(ctx, a); err != nil {
			t.Fatal(err)
		}
	}

	reg := runtime.NewDefaultRegistry()
	reg.Register("mock", &runtime.MockRunner{
		Handler: func(_ context.Context, _ runtime.RunRequest, emit func(runtime.Event)) {
			emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "已开始处理子任务"})
		},
	})
	eng := engine.New(st, reg)
	srv := server.New(st, eng, reg)
	defer srv.Close()

	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()
	eng.SetCLIEnv(ts.URL, "clowder", "")

	proj, _ := st.EnsureProject(ctx, "clowder-ai", t.TempDir())
	parent, _ := st.CreateTopic(ctx, store.Topic{Title: "重构账号系统", Tags: []string{"账号重构"}}, []string{proj.ID})

	t.Setenv("CLOWDER_API_URL", ts.URL)
	t.Setenv("CLOWDER_TOPIC_ID", parent.ID)
	t.Setenv("CLOWDER_AGENT_ID", "claude")

	// 1. Spawn a dual-mounted subtopic via CLI
	var spawnOut bytes.Buffer
	if err := runTopicCLI([]string{
		"spawn", "Windows 路径修复",
		"--tag", "账号重构/后端/win路径",
		"--tag", "Windows治理/路径",
		"--to", "codex",
		"--prompt", "定位路径大小写问题",
		"--json",
	}, "", nil, &spawnOut); err != nil {
		t.Fatalf("topic spawn failed: %v", err)
	}
	var spawned engine.SpawnSubtopicResult
	if err := json.Unmarshal(spawnOut.Bytes(), &spawned); err != nil {
		t.Fatalf("decode spawn json: %v (raw: %s)", err, spawnOut.String())
	}
	if spawned.Topic.Title != "Windows 路径修复" || len(spawned.Topic.Tags) != 2 {
		t.Fatalf("unexpected spawned topic: %#v", spawned.Topic)
	}
	if len(spawned.WokeTargets) != 1 || spawned.WokeTargets[0] != "codex" {
		t.Fatalf("expected codex woken, got %#v", spawned.WokeTargets)
	}

	// 2. Check relations from spawned topic sees parent
	var relOut bytes.Buffer
	if err := runTopicCLI([]string{"relations", "--topic", spawned.Topic.ID}, "", nil, &relOut); err != nil {
		t.Fatalf("topic relations failed: %v", err)
	}
	if !strings.Contains(relOut.String(), "[parent]") || !strings.Contains(relOut.String(), "重构账号系统") {
		t.Fatalf("expected parent relation in output, got: %s", relOut.String())
	}

	// 3. Tag add & rm via CLI
	var tagOut bytes.Buffer
	if err := runTopicCLI([]string{"tag", "add", "#v0.9发版", "--topic", spawned.Topic.ID}, "", nil, &tagOut); err != nil {
		t.Fatalf("tag add failed: %v", err)
	}
	if !strings.Contains(tagOut.String(), "v0.9发版") {
		t.Fatalf("expected v0.9发版 in tag add output: %s", tagOut.String())
	}
	tagOut.Reset()
	if err := runTopicCLI([]string{"tag", "rm", "v0.9发版", "--topic", spawned.Topic.ID}, "", nil, &tagOut); err != nil {
		t.Fatalf("tag rm failed: %v", err)
	}
	if strings.Contains(tagOut.String(), "v0.9发版") {
		t.Fatalf("expected v0.9发版 removed: %s", tagOut.String())
	}

	// 4. Agent topic title naming respects manual lock
	autoTopic, err := st.CreateTopic(ctx, store.Topic{Title: ""}, []string{proj.ID})
	if err != nil {
		t.Fatal(err)
	}
	var titleOut bytes.Buffer
	if err := runTopicCLI([]string{"title", "重构登录鉴权", "--topic", autoTopic.ID}, "", nil, &titleOut); err != nil {
		t.Fatalf("topic title failed: %v", err)
	}
	if !strings.Contains(titleOut.String(), "重构登录鉴权") {
		t.Fatalf("unexpected title output: %s", titleOut.String())
	}
	gotAuto, _ := st.GetTopic(ctx, autoTopic.ID)
	if gotAuto.Title != "重构登录鉴权" || gotAuto.TitleSource != store.TitleSourceAgent {
		t.Fatalf("expected agent title saved, got %+v", gotAuto)
	}

	// Manual rename (empty --from) locks against subsequent agent rename.
	titleOut.Reset()
	if err := runTopicCLI([]string{"title", "人类手动标题", "--topic", autoTopic.ID, "--from", ""}, "", nil, &titleOut); err != nil {
		t.Fatalf("manual topic title failed: %v", err)
	}
	titleOut.Reset()
	if err := runTopicCLI([]string{"title", "不应覆盖", "--topic", autoTopic.ID}, "", nil, &titleOut); err != nil {
		t.Fatalf("locked topic title failed: %v", err)
	}
	gotLocked, _ := st.GetTopic(ctx, autoTopic.ID)
	if gotLocked.Title != "人类手动标题" || gotLocked.TitleSource != store.TitleSourceManual {
		t.Fatalf("expected manual title locked, got %+v", gotLocked)
	}

	// 5. Endless-mode topic goal: lead drafts once via stdin, peer rejected, second agent draft ignored
	endlessTP, err := st.CreateTopic(ctx, store.Topic{
		Title:       "持续探索",
		LeadAgentID: "claude",
		EndlessMode: true,
	}, []string{proj.ID})
	if err != nil {
		t.Fatal(err)
	}
	var goalOut bytes.Buffer
	if err := runTopicCLI([]string{"goal", "非统筹不能起草", "--topic", endlessTP.ID, "--from", "codex"}, "", nil, &goalOut); err == nil {
		t.Fatalf("expected non-lead agent goal draft to fail")
	}
	goalStdin := strings.NewReader("目标：验证纯带外控制。\n红线：不污染正文。")
	if err := runTopicCLI([]string{"goal", "-", "--topic", endlessTP.ID}, "", goalStdin, &goalOut); err != nil {
		t.Fatalf("lead topic goal failed: %v", err)
	}
	gotGoal, _ := st.GetTopic(ctx, endlessTP.ID)
	if gotGoal.EndlessGoal != "目标：验证纯带外控制。\n红线：不污染正文。" || gotGoal.EndlessGoalSource != store.EndlessGoalSourceAgent {
		t.Fatalf("unexpected endless goal: %+v", gotGoal)
	}
	goalOut.Reset()
	if err := runTopicCLI([]string{"goal", "试图覆盖", "--topic", endlessTP.ID}, "", nil, &goalOut); err != nil {
		t.Fatalf("second topic goal failed: %v", err)
	}
	if !strings.Contains(goalOut.String(), "只读") {
		t.Fatalf("expected read-only notice on second goal write, got: %s", goalOut.String())
	}
	gotGoalAfter, _ := st.GetTopic(ctx, endlessTP.ID)
	if gotGoalAfter.EndlessGoal != gotGoal.EndlessGoal {
		t.Fatalf("endless goal must remain read-only for agents, got %q", gotGoalAfter.EndlessGoal)
	}

	eng.Wait()
}
