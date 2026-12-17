package main

import (
	"bytes"
	"context"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"sync"
	"testing"

	"github.com/meow-club/clowder-ai-air/internal/engine"
	"github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/server"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

func TestHandoffCLIRoundTripLoop(t *testing.T) {
	st, err := store.Open(filepath.Join(t.TempDir(), "handoff-cli.db"))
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

	var tsURL string
	var cliOut bytes.Buffer
	var mu sync.Mutex
	var calls []string

	reg := runtime.NewDefaultRegistry()
	reg.Register("mock", &runtime.MockRunner{
		Handler: func(_ context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
			mu.Lock()
			calls = append(calls, req.AgentID)
			turn := len(calls)
			mu.Unlock()

			if req.AgentID == "claude" && turn == 1 {
				if err := runHandoffCLI(
					[]string{"--api", tsURL, "--topic", req.Env["CLOWDER_TOPIC_ID"], "--from", "claude", "codex", "检查 CLI handoff"},
					"",
					nil,
					&cliOut,
				); err != nil {
					t.Errorf("runHandoffCLI failed: %v", err)
				}
				emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "已完成第一轮，请接手。"})
				return
			}
			emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "已收到交接并核对完成。"})
		},
	})

	eng := engine.New(st, reg)
	srv := server.New(st, eng, reg)
	defer srv.Close()

	ts := httptest.NewServer(testOwnerHandler(t, srv))
	defer ts.Close()
	tsURL = ts.URL
	eng.SetCLIEnv(ts.URL, "clowder", "")

	tp, err := st.CreateTopic(ctx, store.Topic{Title: "CLI 交接测试"}, nil)
	if err != nil {
		t.Fatal(err)
	}

	if _, err := eng.PostUserMessage(ctx, engine.PostInput{TopicID: tp.ID, Content: "@claude 开始"}); err != nil {
		t.Fatal(err)
	}
	eng.Wait()

	mu.Lock()
	gotCalls := append([]string(nil), calls...)
	mu.Unlock()
	if len(gotCalls) != 2 || gotCalls[0] != "claude" || gotCalls[1] != "codex" {
		t.Fatalf("expected claude -> codex via CLI handoff, got %v", gotCalls)
	}
	if !strings.Contains(cliOut.String(), "@codex") || !strings.Contains(cliOut.String(), "检查 CLI handoff") {
		t.Fatalf("unexpected CLI output: %q", cliOut.String())
	}
}
