package main

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/meow-club/clowder-ai-air/internal/engine"
	"github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/server"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

func TestEmitCLILocalAndDedup(t *testing.T) {
	st, err := store.Open(":memory:")
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	defer st.Close()
	ctx := context.Background()
	_, _ = st.CreateAgent(ctx, store.Agent{
		ID:          "codex",
		Name:        "Codex",
		DisplayName: "Codex",
		Adapter:     "mock",
		Available:   true,
	})
	reg := runtime.NewDefaultRegistry()
	eng := engine.New(st, reg)
	srv := server.New(st, eng, reg)
	defer srv.Close()

	ts := httptest.NewServer(testOwnerHandler(t, srv))
	defer ts.Close()

	var out bytes.Buffer
	err = runEmitCLI([]string{
		"--api", ts.URL,
		"--source", "ci",
		"--key", "pr-99",
		"--title", "CI 失败",
		"--type", "ci.failed",
		"--mode", "notify",
		"--dedup", "run-99",
		"--json",
		"TestFoo failed",
	}, "", strings.NewReader(""), &out)
	if err != nil {
		t.Fatalf("runEmitCLI: %v", err)
	}
	var res engine.EventResult
	if err := json.Unmarshal(out.Bytes(), &res); err != nil {
		t.Fatalf("unmarshal json output: %v\nraw: %s", err, out.String())
	}
	if !res.Accepted || res.Deduplicated || res.Action != "notified" {
		t.Fatalf("unexpected emit result: %+v", res)
	}

	// Second call with same --dedup from stdin should deduplicate cleanly.
	var out2 bytes.Buffer
	err = runEmitCLI([]string{
		"--api", ts.URL,
		"--source", "ci",
		"--key", "pr-99",
		"--title", "CI 失败", "--type", "ci.failed", "--mode", "notify",
		"--dedup", "run-99",
		"--json",
		"-",
	}, "", strings.NewReader("TestFoo failed"), &out2)
	if err != nil {
		t.Fatalf("runEmitCLI dup: %v", err)
	}
	var res2 engine.EventResult
	if err := json.Unmarshal(out2.Bytes(), &res2); err != nil {
		t.Fatalf("unmarshal dup json: %v", err)
	}
	if !res2.Deduplicated || res2.TopicID != res.TopicID {
		t.Fatalf("expected deduplicated on same topic, got %+v", res2)
	}
}
