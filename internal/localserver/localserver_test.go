package localserver

import (
	"context"
	"encoding/json"
	"net/http"
	"os"
	"path/filepath"
	goruntime "runtime"
	"testing"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/engine"
	"github.com/meow-club/clowder-ai-air/internal/server"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

func TestStartAutoProvisionsDetectedLocalCLIs(t *testing.T) {
	binDir := t.TempDir()
	homeDir := t.TempDir()
	ext := ""
	stub := "#!/bin/sh\n"
	if goruntime.GOOS == "windows" {
		ext = ".cmd"
		stub = "@echo off\r\n"
	}
	for _, bin := range []string{"claude", "codex", "dsh", "grok"} {
		if err := os.WriteFile(filepath.Join(binDir, bin+ext), []byte(stub), 0o755); err != nil {
			t.Fatal(err)
		}
	}
	// Configure a valid DEEPSEEK_API_KEY for dsh, while leaving grok unauthenticated
	// (no ~/.grok/auth.json, no XAI_API_KEY) to verify unauthenticated CLIs are skipped on first launch.
	dshDir := filepath.Join(homeDir, ".dsh")
	if err := os.MkdirAll(dshDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dshDir, ".env"), []byte("DEEPSEEK_API_KEY=sk-test-dsh-ready\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", binDir)
	t.Setenv("HOME", homeDir)
	t.Setenv("USERPROFILE", homeDir)
	t.Setenv("APPDATA", filepath.Join(homeDir, "AppData", "Roaming"))
	t.Setenv("LOCALAPPDATA", filepath.Join(homeDir, "AppData", "Local"))
	t.Setenv("DSH_HOME", dshDir)
	t.Setenv("GROK_HOME", filepath.Join(homeDir, ".grok"))
	t.Setenv("DEEPSEEK_API_KEY", "")
	t.Setenv("XAI_API_KEY", "")
	t.Setenv("npm_config_cache", "")

	dbPath := filepath.Join(t.TempDir(), "clowder.db")
	inst, err := Start(context.Background(), Options{
		Addr:     "127.0.0.1:0",
		DataPath: dbPath,
		Version:  "test",
	})
	if err != nil {
		t.Fatalf("Start: %v", err)
	}
	defer func() { _ = inst.Close(context.Background()) }()

	// Auto-provisioning now runs in the single consolidated WarmHarnesses pipeline;
	// poll briefly for the async warmup to finish.
	// Only deepseek (logged_in via DEEPSEEK_API_KEY) is auto-provisioned; unknown claude/codex are excluded.
	var out struct {
		Agents []store.Agent `json:"agents"`
	}
	deadline := time.Now().Add(5 * time.Second)
	for {
		resp, err := http.Get(inst.URL() + "/api/v1/agents")
		if err != nil {
			t.Fatalf("GET /api/v1/agents: %v", err)
		}
		out.Agents = nil
		if err := json.NewDecoder(resp.Body).Decode(&out); err != nil {
			resp.Body.Close()
			t.Fatalf("decode agents: %v", err)
		}
		resp.Body.Close()
		if len(out.Agents) > 0 || time.Now().After(deadline) {
			break
		}
		time.Sleep(50 * time.Millisecond)
	}
	want := []string{"deepseek"}
	if len(out.Agents) != len(want) {
		t.Fatalf("expected %d auto-provisioned agent (%v), got %+v", len(want), want, out.Agents)
	}
	if out.Agents[0].Adapter != want[0] {
		t.Fatalf("agent[0].Adapter = %q, want %q", out.Agents[0].Adapter, want[0])
	}
}

func TestStartSkipsUnauthenticatedDeepSeekDSH(t *testing.T) {
	binDir := t.TempDir()
	homeDir := t.TempDir()
	ext := ""
	stub := "#!/bin/sh\n"
	if goruntime.GOOS == "windows" {
		ext = ".cmd"
		stub = "@echo off\r\n"
	}
	if err := os.WriteFile(filepath.Join(binDir, "dsh"+ext), []byte(stub), 0o755); err != nil {
		t.Fatal(err)
	}
	// Credentials file has only browser session + anonymous device ID (no DEEPSEEK_API_KEY
	// and no desktop account login grant token).
	dshDir := filepath.Join(homeDir, ".dsh")
	if err := os.MkdirAll(dshDir, 0o755); err != nil {
		t.Fatal(err)
	}
	_ = os.WriteFile(filepath.Join(dshDir, ".credentials.yaml"), []byte(
		"version: 1\nrecords:\n  client-connection/browser-session:\n    payload:\n      secret: s\n  deepseek-account-platform/device:\n    payload:\n      id: dev-123\n",
	), 0o600)

	t.Setenv("PATH", binDir)
	t.Setenv("HOME", homeDir)
	t.Setenv("USERPROFILE", homeDir)
	t.Setenv("APPDATA", filepath.Join(homeDir, "AppData", "Roaming"))
	t.Setenv("LOCALAPPDATA", filepath.Join(homeDir, "AppData", "Local"))
	t.Setenv("DSH_HOME", dshDir)
	t.Setenv("DEEPSEEK_API_KEY", "")
	t.Setenv("npm_config_cache", "")

	dbPath := filepath.Join(t.TempDir(), "unauth-dsh.db")
	inst, err := Start(context.Background(), Options{
		Addr:     "127.0.0.1:0",
		DataPath: dbPath,
		Version:  "test",
	})
	if err != nil {
		t.Fatalf("Start: %v", err)
	}
	defer func() { _ = inst.Close(context.Background()) }()

	resp, err := http.Get(inst.URL() + "/api/v1/agents")
	if err != nil {
		t.Fatalf("GET /api/v1/agents: %v", err)
	}
	defer resp.Body.Close()

	var out struct {
		Agents []store.Agent `json:"agents"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&out); err != nil {
		t.Fatalf("decode agents: %v", err)
	}
	if len(out.Agents) != 0 {
		t.Fatalf("expected unauthenticated dsh to be skipped on fresh install, got %+v", out.Agents)
	}
}

func TestStartLeavesTeamEmptyWhenNoLocalCLIsDetected(t *testing.T) {
	homeDir := t.TempDir()
	t.Setenv("PATH", t.TempDir())
	t.Setenv("HOME", homeDir)
	t.Setenv("USERPROFILE", homeDir)
	t.Setenv("APPDATA", filepath.Join(homeDir, "AppData", "Roaming"))
	t.Setenv("LOCALAPPDATA", filepath.Join(homeDir, "AppData", "Local"))
	t.Setenv("npm_config_cache", "")

	dbPath := filepath.Join(t.TempDir(), "blank.db")
	inst, err := Start(context.Background(), Options{
		Addr:     "127.0.0.1:0",
		DataPath: dbPath,
		Version:  "test",
	})
	if err != nil {
		t.Fatalf("Start: %v", err)
	}
	defer func() { _ = inst.Close(context.Background()) }()

	resp, err := http.Get(inst.URL() + "/api/v1/agents")
	if err != nil {
		t.Fatalf("GET /api/v1/agents: %v", err)
	}
	defer resp.Body.Close()

	var out struct {
		Agents []store.Agent `json:"agents"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&out); err != nil {
		t.Fatalf("decode agents: %v", err)
	}
	if len(out.Agents) != 0 {
		t.Fatalf("expected 0 agents on blank machine without CLIs, got %+v", out.Agents)
	}
}

func TestPlannedRestartEndpointAndStartupQueueResumeVsCrashPause(t *testing.T) {
	t.Setenv("PATH", t.TempDir())
	t.Setenv("HOME", t.TempDir())
	t.Setenv("CLOWDER_HOST_HOME", t.TempDir())

	dbPath := filepath.Join(t.TempDir(), "planned.db")
	ctx := context.Background()

	// 1. Start first instance, enqueue a pending item, and request planned restart over loopback HTTP.
	inst1, err := Start(ctx, Options{
		Addr:             "127.0.0.1:0",
		DataPath:         dbPath,
		Version:          "v2.0.0",
		SkipHandoverTake: true,
	})
	if err != nil {
		t.Fatalf("Start inst1: %v", err)
	}

	tp, err := inst1.st.CreateTopic(ctx, store.Topic{Title: "计划重启排队恢复"}, nil)
	if err != nil {
		t.Fatalf("CreateTopic: %v", err)
	}
	if _, _, err := inst1.st.EnqueueTopicEntry(ctx, store.QueueEntry{
		TopicID:        tp.ID,
		SourceType:     store.QueueSourceUser,
		Content:        "重启后应恢复的排队消息",
		PendingTargets: []string{"nonexistent-agent"},
		Mode:           "execute",
	}); err != nil {
		t.Fatalf("EnqueueTopicEntry: %v", err)
	}

	prepCtx, cancel := context.WithTimeout(ctx, 3*time.Second)
	res, err := RequestPlannedRestart(prepCtx, inst1.Addr(), server.PlannedRestartRequest{
		Reason:       "test update",
		CancelActive: true,
	})
	cancel()
	if err != nil {
		t.Fatalf("RequestPlannedRestart: %v", err)
	}
	if res.Status != "prepared" {
		t.Fatalf("unexpected planned restart result: %+v", res)
	}
	_ = inst1.Close(ctx)

	// 2. Restarting with a valid planned-restart manifest must consume it atomically and NOT pause queues.
	inst2, err := Start(ctx, Options{
		Addr:             "127.0.0.1:0",
		DataPath:         dbPath,
		Version:          "v2.0.1",
		SkipHandoverTake: true,
	})
	if err != nil {
		t.Fatalf("Start inst2: %v", err)
	}
	qs, err := inst2.st.GetTopicQueueState(ctx, tp.ID)
	if err != nil {
		t.Fatalf("GetTopicQueueState after planned restart: %v", err)
	}
	if qs.Paused {
		t.Fatalf("expected queue NOT paused after planned restart, got paused=true (%q)", qs.PauseReason)
	}
	// Manifest must already be cleared (one-shot).
	if raw, _ := inst2.st.GetSetting(ctx, engine.PlannedRestartSettingKey); raw != "" {
		t.Fatalf("expected planned restart setting consumed on startup, got %q", raw)
	}

	// Wait for the startup planned-restart queue resume to drain before seeding a fresh
	// pending entry for the unplanned-restart check; otherwise inst2's in-flight drain
	// goroutine can consume the newly seeded entry before inst2.Close runs.
	inst2.eng.Wait()
	qsAfterResume, err := inst2.st.GetTopicQueueState(ctx, tp.ID)
	if err != nil {
		t.Fatalf("GetTopicQueueState after planned resume: %v", err)
	}
	if len(qsAfterResume.Items) != 0 {
		t.Fatalf("expected planned restart resume to drain initial queued item, got %+v", qsAfterResume)
	}

	// Re-enqueue a pending item while inst2 is quiescent and simulate an unplanned crash/close WITHOUT planned restart.
	if _, _, err := inst2.st.EnqueueTopicEntry(ctx, store.QueueEntry{
		TopicID:        tp.ID,
		SourceType:     store.QueueSourceUser,
		Content:        "崩溃后应暂停的排队消息",
		PendingTargets: []string{"nonexistent-agent"},
		Mode:           "execute",
	}); err != nil {
		t.Fatalf("EnqueueTopicEntry 2: %v", err)
	}
	_ = inst2.Close(ctx)

	// 3. Unplanned restart (no manifest) must pause leftover pending queues.
	inst3, err := Start(ctx, Options{
		Addr:             "127.0.0.1:0",
		DataPath:         dbPath,
		Version:          "v2.0.1",
		SkipHandoverTake: true,
	})
	if err != nil {
		t.Fatalf("Start inst3: %v", err)
	}
	defer func() { _ = inst3.Close(ctx) }()

	qs3, err := inst3.st.GetTopicQueueState(ctx, tp.ID)
	if err != nil {
		t.Fatalf("GetTopicQueueState after crash: %v", err)
	}
	if !qs3.Paused || len(qs3.Items) != 1 {
		t.Fatalf("expected leftover queue to be paused with 1 item after unplanned restart, got %+v", qs3)
	}
}
