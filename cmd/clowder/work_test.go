package main

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/meow-club/clowder-ai-air/internal/engine"
	"github.com/meow-club/clowder-ai-air/internal/localserver"
	"github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/server"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

func TestWorkCLIPublishAndList(t *testing.T) {
	tmp := t.TempDir()
	dbPath := filepath.Join(tmp, "work-cli.db")

	st, err := store.Open(dbPath)
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	defer st.Close()

	ctx := context.Background()
	_, _ = st.CreateAgent(ctx, store.Agent{ID: "claude", Name: "Claude", DisplayName: "小黑", Adapter: "mock", Available: true})
	proj, _ := st.EnsureProject(ctx, "clowder-ai", tmp)
	topic, _ := st.CreateTopic(ctx, store.Topic{Title: "CLI 作品测试"}, []string{proj.ID})

	reg := runtime.NewDefaultRegistry()
	eng := engine.New(st, reg)
	srv := server.New(st, eng, reg)
	defer srv.Close()

	token, revoke := eng.GrantActor(store.AgentActor("claude", topic))
	defer revoke()
	t.Setenv("CLOWDER_AGENT_TOKEN", token)
	original := http.DefaultTransport
	defer func() { http.DefaultTransport = original }()
	localserver.InstallSessionTransport(dbPath)
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()
	eng.SetCLIEnv(ts.URL, "clowder", dbPath)

	t.Setenv("CLOWDER_API_URL", ts.URL)
	t.Setenv("CLOWDER_TOPIC_ID", topic.ID)
	t.Setenv("CLOWDER_AGENT_ID", "claude")

	sampleFile := filepath.Join(tmp, "design.md")
	if err := os.WriteFile(sampleFile, []byte("# 作品库设计\n\n第一版说明。\n"), 0o644); err != nil {
		t.Fatal(err)
	}

	for _, denied := range []string{filepath.Join(tmp, ".env.local"), filepath.Join(t.TempDir(), "other.md")} {
		if err := os.WriteFile(denied, []byte("secret"), 0600); err != nil {
			t.Fatal(err)
		}
		if err := runWorkCLI([]string{"publish", denied}, "", &bytes.Buffer{}); err == nil {
			t.Fatal("agent published file outside scope")
		}
	}
	var out1 bytes.Buffer
	if err := runWorkCLI([]string{"publish", sampleFile, "--slug", "works-design", "--title", "作品库设计", "--note", "初版"}, "", &out1); err != nil {
		t.Fatalf("publish v1: %v", err)
	}
	if !strings.Contains(out1.String(), "slug=works-design, v1") {
		t.Fatalf("unexpected v1 output: %s", out1.String())
	}

	// Publish v2 with updated content
	if err := os.WriteFile(sampleFile, []byte("# 作品库设计 v2\n\n补充版本快照。\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	var out2 bytes.Buffer
	if err := runWorkCLI([]string{"publish", sampleFile, "--slug", "works-design", "--note", "补充快照"}, "", &out2); err != nil {
		t.Fatalf("publish v2: %v", err)
	}
	if !strings.Contains(out2.String(), "slug=works-design, v2") {
		t.Fatalf("unexpected v2 output: %s", out2.String())
	}

	// List as JSON and verify latestVersion == 2
	var listJSON bytes.Buffer
	if err := runWorkCLI([]string{"list", "--current", "--json"}, "", &listJSON); err != nil {
		t.Fatalf("list --json: %v", err)
	}
	var parsed struct {
		Works []store.Work `json:"works"`
	}
	if err := json.Unmarshal(listJSON.Bytes(), &parsed); err != nil {
		t.Fatalf("decode list json: %v (%s)", err, listJSON.String())
	}
	if len(parsed.Works) != 1 || parsed.Works[0].Slug != "works-design" || parsed.Works[0].LatestVersion != 2 {
		t.Fatalf("unexpected list result: %+v", parsed.Works)
	}
}
