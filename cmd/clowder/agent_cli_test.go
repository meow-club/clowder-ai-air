package main

import (
	"bytes"
	"context"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/meow-club/clowder-ai-air/internal/engine"
	"github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/server"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

func TestAgentProfileCLI(t *testing.T) {
	t.Setenv("CLOWDER_AGENT_ID", "")
	st, err := store.Open(":memory:")
	if err != nil {
		t.Fatalf("Open: %v", err)
	}
	defer st.Close()

	reg := runtime.NewDefaultRegistry()
	eng := engine.New(st, reg)
	srv := server.New(st, eng, reg)
	defer srv.Close()
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	if _, err := st.CreateAgent(context.Background(), store.Agent{
		ID:          "codex",
		Name:        "砚砚",
		DisplayName: "砚砚",
		Adapter:     "mock",
		Available:   true,
	}); err != nil {
		t.Fatalf("CreateAgent: %v", err)
	}

	var out bytes.Buffer
	if err := runAgentCLI([]string{
		"profile", "set", "砚砚",
		"--api", ts.URL,
		"--summary", "审校把关手",
		"--strengths", "擅长边界检查",
		"--cautions", "防过度细化",
		"--personality", "严谨带点小毒舌",
		"--moments", "管额度叫猫粮",
		"--sources", "PR审查,测试回归",
	}, "", nil, &out); err != nil {
		t.Fatalf("profile set by display name: %v", err)
	}
	if !strings.Contains(out.String(), "已更新 砚砚") {
		t.Fatalf("unexpected set output: %s", out.String())
	}

	out.Reset()
	if err := runAgentCLI([]string{"profile", "list", "--api", ts.URL}, "", nil, &out); err != nil {
		t.Fatalf("profile list: %v", err)
	}
	for _, want := range []string{"砚砚", "审校把关手", "擅长边界检查", "防过度细化", "严谨带点小毒舌", "管额度叫猫粮", "PR审查、测试回归"} {
		if !strings.Contains(out.String(), want) {
			t.Errorf("list output missing %q:\n%s", want, out.String())
		}
	}

	// Unlocked agent auto-update preserves existing human-defined summary while updating dynamic fields.
	out.Reset()
	if err := runAgentCLI([]string{
		"profile", "set", "codex",
		"--api", ts.URL,
		"--as-agent",
		"--summary", "单次搬家任务流水账",
		"--strengths", "擅长边界检查与回归审计",
	}, "", nil, &out); err != nil {
		t.Fatalf("agent profile update on unlocked profile: %v", err)
	}
	if !strings.Contains(out.String(), "保留") {
		t.Fatal(out.String())
	}
	mid, _ := st.GetAgent(context.Background(), "codex")
	if mid.Profile.Summary != "审校把关手" {
		t.Fatalf("expected human summary preserved on --as-agent update, got %q", mid.Profile.Summary)
	}
	if mid.Profile.Strengths != "擅长边界检查与回归审计" {
		t.Fatalf("expected strengths updated on --as-agent update, got %q", mid.Profile.Strengths)
	}

	// Lock profile -> --as-agent fails with locked error.
	locked := false
	if _, err := st.UpdateAgentProfile(context.Background(), "codex", store.AgentProfilePatch{AutoUpdate: &locked}); err != nil {
		t.Fatalf("lock: %v", err)
	}
	if err := runAgentCLI([]string{"profile", "set", "codex", "--api", ts.URL, "--as-agent", "--summary", "非法改写"}, "", nil, &out); err == nil {
		t.Fatalf("expected locked profile to reject --as-agent")
	}

	// Human clear succeeds.
	out.Reset()
	if err := runAgentCLI([]string{"profile", "clear", "codex", "--api", ts.URL}, "", nil, &out); err != nil {
		t.Fatalf("clear: %v", err)
	}
	got, _ := st.GetAgent(context.Background(), "codex")
	if got.Profile.HasContent() {
		t.Fatalf("expected cleared profile, got %+v", got.Profile)
	}
}
