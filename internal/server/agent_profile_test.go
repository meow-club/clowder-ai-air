package server

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"

	"github.com/meow-club/clowder-ai-air/internal/companion"
	"github.com/meow-club/clowder-ai-air/internal/engine"
	"github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

type organizeHookRunner struct {
	fn func(ctx context.Context, req runtime.RunRequest)
}

func (r *organizeHookRunner) Run(ctx context.Context, req runtime.RunRequest) (runtime.RunHandle, error) {
	if r.fn != nil {
		r.fn(ctx, req)
	}
	ch := make(chan runtime.Event, 2)
	ch <- runtime.Event{Kind: runtime.EventTextDelta, Text: "done"}
	ch <- runtime.Event{Kind: runtime.EventDone}
	close(ch)
	return organizeHookHandle{ch: ch}, nil
}

type organizeHookHandle struct {
	ch <-chan runtime.Event
}

func (h organizeHookHandle) Events() <-chan runtime.Event { return h.ch }
func (h organizeHookHandle) Steer(ctx context.Context, text string, attachments ...runtime.Attachment) error {
	return runtime.ErrSteerUnsupported
}

func TestAgentProfileHTTPEndpointAndLockGate(t *testing.T) {
	st, err := store.Open(filepath.Join(t.TempDir(), "profile.db"))
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	defer st.Close()
	reg := runtime.NewDefaultRegistry()
	eng := engine.New(st, reg)
	srv := New(st, eng, reg)
	defer srv.Close()
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	ag, err := st.CreateAgent(context.Background(), store.Agent{
		ID:          "codex",
		Name:        "砚砚",
		DisplayName: "砚砚",
		Adapter:     "mock",
		Available:   true,
	})
	if err != nil {
		t.Fatalf("CreateAgent: %v", err)
	}

	// 1. Agent updates unlocked profile -> 200 OK.
	req, _ := http.NewRequest(http.MethodPatch, ts.URL+"/api/v1/agents/"+ag.ID+"/profile", bytes.NewBufferString(`{
		"summary": "严谨审校手",
		"strengths": "擅长边界条件与回归审查",
		"cautions": "防过度设计",
		"sources": ["PR #14 审查"],
		"byAgent": true
	}`))
	req.Header.Set("X-Clowder-Actor", "agent")
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("PATCH profile: %v", err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("expected 200, got %d", resp.StatusCode)
	}
	var updated store.Agent
	if err := json.NewDecoder(resp.Body).Decode(&updated); err != nil {
		t.Fatalf("decode: %v", err)
	}
	if updated.Profile.Summary != "严谨审校手" || !updated.Profile.AutoUpdate {
		t.Fatalf("unexpected profile: %+v", updated.Profile)
	}

	// 2. Routine PATCH /api/v1/agents/{id} preserves profile.
	cfgReq, _ := http.NewRequest(http.MethodPatch, ts.URL+"/api/v1/agents/"+ag.ID, bytes.NewBufferString(`{
		"model": "gpt-6.3-astra",
		"available": true
	}`))
	cfgResp, err := http.DefaultClient.Do(cfgReq)
	if err != nil {
		t.Fatalf("PATCH agent config: %v", err)
	}
	defer cfgResp.Body.Close()
	if cfgResp.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 on config patch, got %d", cfgResp.StatusCode)
	}
	var afterCfg store.Agent
	if err := json.NewDecoder(cfgResp.Body).Decode(&afterCfg); err != nil {
		t.Fatalf("decode cfg: %v", err)
	}
	if afterCfg.Profile.Summary != "严谨审校手" || afterCfg.Model != "gpt-6.3-astra" {
		t.Fatalf("expected config patch to keep profile intact, got %+v", afterCfg)
	}

	// 3. Human locks profile -> 200 OK.
	lockReq, _ := http.NewRequest(http.MethodPatch, ts.URL+"/api/v1/agents/"+ag.ID+"/profile", bytes.NewBufferString(`{"autoUpdate":false}`))
	lockResp, err := http.DefaultClient.Do(lockReq)
	if err != nil {
		t.Fatalf("lock: %v", err)
	}
	lockResp.Body.Close()
	if lockResp.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 on lock, got %d", lockResp.StatusCode)
	}

	// 4. Agent tries to overwrite locked profile (even trying to flip autoUpdate) -> 423 Locked.
	agentReq, _ := http.NewRequest(http.MethodPatch, ts.URL+"/api/v1/agents/"+ag.ID+"/profile", bytes.NewBufferString(`{"summary":"强改","autoUpdate":true}`))
	agentReq.Header.Set("X-Clowder-Actor", "agent")
	agentResp, err := http.DefaultClient.Do(agentReq)
	if err != nil {
		t.Fatalf("locked agent patch: %v", err)
	}
	agentResp.Body.Close()
	if agentResp.StatusCode != http.StatusLocked {
		t.Fatalf("expected 423 Locked, got %d", agentResp.StatusCode)
	}
}

func TestAgentProfileHTTPUpdateRecordedInOrganizeSummary(t *testing.T) {
	dir := t.TempDir()
	st, err := store.Open(filepath.Join(dir, "profile-org.db"))
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	defer st.Close()

	reg := runtime.NewDefaultRegistry()
	hook := &organizeHookRunner{}
	reg.Register("mock", hook)
	eng := engine.New(st, reg)
	srv := New(st, eng, reg)
	defer srv.Close()

	mgr := companion.NewManager(filepath.Join(dir, "companion"), st, eng, reg, nil)
	srv.SetCompanionManager(mgr)
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	ctx := context.Background()
	if _, err := st.CreateAgent(ctx, store.Agent{
		ID: "deepseek", Name: "DeepSeek", DisplayName: "DeepSeek", Adapter: "mock", Available: true,
	}); err != nil {
		t.Fatalf("CreateAgent deepseek: %v", err)
	}
	if _, err := st.CreateAgent(ctx, store.Agent{
		ID: "codex", Name: "Codex", DisplayName: "Codex", Adapter: "mock", Available: true,
	}); err != nil {
		t.Fatalf("CreateAgent codex: %v", err)
	}
	if _, err := mgr.EnsureReady(ctx); err != nil {
		t.Fatalf("EnsureReady: %v", err)
	}
	topic, err := st.CreateTopic(ctx, store.Topic{Title: "回归测试", Status: store.TopicIdle}, nil)
	if err != nil {
		t.Fatalf("CreateTopic: %v", err)
	}
	if _, err := st.CreateMessage(ctx, store.Message{
		TopicID:    topic.ID,
		SenderType: store.SenderUser,
		SenderName: "用户",
		Content:    "Codex 修单测非常稳",
		Status:     store.StatusComplete,
	}); err != nil {
		t.Fatalf("CreateMessage: %v", err)
	}

	// Pass 1: agent updates codex profile via HTTP -> counted in organize summary.
	hook.fn = func(ctx context.Context, req runtime.RunRequest) {
		patchReq, _ := http.NewRequestWithContext(ctx, http.MethodPatch, ts.URL+"/api/v1/agents/codex/profile", bytes.NewBufferString(`{
			"summary": "单测与回归修复主力",
			"sources": ["回归测试"]
		}`))
		patchReq.Header.Set("X-Clowder-Actor", "agent")
		resp, err := http.DefaultClient.Do(patchReq)
		if err != nil {
			t.Errorf("agent profile PATCH: %v", err)
			return
		}
		resp.Body.Close()
		if resp.StatusCode != http.StatusOK {
			t.Errorf("expected 200, got %d", resp.StatusCode)
		}
	}
	res1, err := mgr.OrganizeNow(ctx, true)
	if err != nil {
		t.Fatalf("OrganizeNow #1: %v", err)
	}
	if len(res1.UpdatedProfileIDs) != 1 || res1.UpdatedProfileIDs[0] != "codex" {
		t.Fatalf("expected UpdatedProfileIDs=[codex], got %+v", res1.UpdatedProfileIDs)
	}
	if !strings.Contains(res1.Summary, "1 份画像") && !strings.Contains(res1.Summary, "1 profile") {
		t.Fatalf("expected summary to report profile update, got %q", res1.Summary)
	}

	// Pass 2: agent sends identical no-op profile payload -> must NOT inflate profile count.
	res2, err := mgr.OrganizeNow(ctx, true)
	if err != nil {
		t.Fatalf("OrganizeNow #2: %v", err)
	}
	if len(res2.UpdatedProfileIDs) != 0 {
		t.Fatalf("expected no-op duplicate write not to be counted, got %+v", res2.UpdatedProfileIDs)
	}

	// Pass 3: agent clears profile -> must NOT count clearing as a profile update.
	hook.fn = func(ctx context.Context, req runtime.RunRequest) {
		clearReq, _ := http.NewRequestWithContext(ctx, http.MethodPatch, ts.URL+"/api/v1/agents/codex/profile", bytes.NewBufferString(`{"clear":true}`))
		clearReq.Header.Set("X-Clowder-Actor", "agent")
		resp, err := http.DefaultClient.Do(clearReq)
		if err != nil {
			t.Errorf("agent profile clear PATCH: %v", err)
			return
		}
		resp.Body.Close()
		if resp.StatusCode != http.StatusOK {
			t.Errorf("expected 200 on clear, got %d", resp.StatusCode)
		}
	}
	res3, err := mgr.OrganizeNow(ctx, true)
	if err != nil {
		t.Fatalf("OrganizeNow #3: %v", err)
	}
	if len(res3.UpdatedProfileIDs) != 0 {
		t.Fatalf("expected clear operation not to be counted as profile update, got %+v", res3.UpdatedProfileIDs)
	}
}

func TestAgentServiceTierHTTP(t *testing.T) {
	st, err := store.Open(filepath.Join(t.TempDir(), "tier.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()
	reg := runtime.NewDefaultRegistry()
	srv := New(st, engine.New(st, reg), reg)
	defer srv.Close()
	h := srv.Handler()
	send := func(method, path, body string, status int, want string) {
		t.Helper()
		w := httptest.NewRecorder()
		h.ServeHTTP(w, httptest.NewRequest(method, "/api/v1/agents"+path, strings.NewReader(body)))
		if w.Code != status {
			t.Fatalf("%d %s", w.Code, w.Body)
		}
		if status < 400 {
			var a store.Agent
			if err := json.Unmarshal(w.Body.Bytes(), &a); err != nil || a.CodexServiceTier != want {
				t.Fatal(w.Body, err)
			}
		}
	}
	send("POST", "", `{"name":"test","adapter":"codex","codexServiceTier":"fast"}`, 400, "")
	send("POST", "", `{"id":"speed","name":"test","adapter":"codex","codexServiceTier":"priority"}`, 201, "priority")
	send("PATCH", "/speed", `{"available":true}`, 200, "priority")
	send("PATCH", "/speed", `{"codexServiceTier":"fast"}`, 400, "")
	send("PATCH", "/speed", `{"codexServiceTier":""}`, 200, "")
	send("PATCH", "/speed", `{"codexServiceTier":"default"}`, 200, "default")
	send("PATCH", "/speed", `{"adapter":"claude"}`, 200, "")
}
