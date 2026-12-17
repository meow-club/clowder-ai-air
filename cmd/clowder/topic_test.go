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

	ts := httptest.NewServer(testOwnerHandler(t, srv))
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
	}, "", &spawnOut); err != nil {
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
	if err := runTopicCLI([]string{"relations", "--topic", spawned.Topic.ID}, "", &relOut); err != nil {
		t.Fatalf("topic relations failed: %v", err)
	}
	if !strings.Contains(relOut.String(), "[parent]") || !strings.Contains(relOut.String(), "重构账号系统") {
		t.Fatalf("expected parent relation in output, got: %s", relOut.String())
	}

	// 3. Tag add & rm via CLI
	var tagOut bytes.Buffer
	if err := runTopicCLI([]string{"tag", "add", "#v0.9发版", "--topic", spawned.Topic.ID}, "", &tagOut); err != nil {
		t.Fatalf("tag add failed: %v", err)
	}
	if !strings.Contains(tagOut.String(), "v0.9发版") {
		t.Fatalf("expected v0.9发版 in tag add output: %s", tagOut.String())
	}
	tagOut.Reset()
	if err := runTopicCLI([]string{"tag", "rm", "v0.9发版", "--topic", spawned.Topic.ID}, "", &tagOut); err != nil {
		t.Fatalf("tag rm failed: %v", err)
	}
	if strings.Contains(tagOut.String(), "v0.9发版") {
		t.Fatalf("expected v0.9发版 removed: %s", tagOut.String())
	}

	eng.Wait()
}
