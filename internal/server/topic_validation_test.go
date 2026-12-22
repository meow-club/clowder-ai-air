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
	"time"

	"github.com/meow-club/clowder-ai-air/internal/engine"
	"github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

func decodeErrField(t *testing.T, resp *http.Response) string {
	t.Helper()
	defer resp.Body.Close()
	var payload struct {
		Error string `json:"error"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&payload); err != nil {
		t.Fatalf("decode error JSON: %v", err)
	}
	return payload.Error
}

func TestPatchTopicStatusValidation(t *testing.T) {
	st, err := store.Open(filepath.Join(t.TempDir(), "patch-status-validation.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()

	ctx := context.Background()
	tp, err := st.CreateTopic(ctx, store.Topic{Title: "状态校验测试"}, nil)
	if err != nil {
		t.Fatal(err)
	}

	reg := runtime.NewDefaultRegistry()
	eng := engine.New(st, reg)
	srv := New(st, eng, reg)
	defer srv.Close()
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	patchStatus := func(rawBody string) *http.Response {
		t.Helper()
		req, err := http.NewRequest(http.MethodPatch, ts.URL+"/api/v1/topics/"+tp.ID, strings.NewReader(rawBody))
		if err != nil {
			t.Fatal(err)
		}
		req.Header.Set("Content-Type", "application/json")
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		return resp
	}

	// Unknown / empty statuses must return 400 and mention valid values.
	for _, bad := range []string{"banana", "nonsense-status", "", "   ", "IDLE"} {
		body, _ := json.Marshal(map[string]any{"status": bad})
		resp := patchStatus(string(body))
		if resp.StatusCode != http.StatusBadRequest {
			t.Fatalf("status=%q: want 400, got %d", bad, resp.StatusCode)
		}
		errMsg := decodeErrField(t, resp)
		if !strings.Contains(errMsg, "idle") || !strings.Contains(errMsg, "working") {
			t.Fatalf("status=%q: expected error to list valid statuses, got %q", bad, errMsg)
		}
	}

	// Engine-managed statuses must return 400.
	for _, managed := range []store.TopicStatus{store.TopicWorking, store.TopicNeedsReply, store.TopicError} {
		body, _ := json.Marshal(map[string]any{"status": managed})
		resp := patchStatus(string(body))
		if resp.StatusCode != http.StatusBadRequest {
			t.Fatalf("status=%q: want 400, got %d", managed, resp.StatusCode)
		}
		errMsg := decodeErrField(t, resp)
		if !strings.Contains(errMsg, string(managed)) || !strings.Contains(errMsg, "idle") {
			t.Fatalf("status=%q: unexpected error message %q", managed, errMsg)
		}
	}

	// Verify DB was never mutated by any rejected PATCH.
	persisted, err := st.GetTopic(ctx, tp.ID)
	if err != nil || persisted.Status != store.TopicIdle {
		t.Fatalf("expected persisted status=idle, got %q err=%v", persisted.Status, err)
	}

	// Safe reset from needs_reply -> idle via PATCH succeeds when no agents are active and clears stale notes.
	if _, err := st.UpdateTopicStatus(ctx, tp.ID, store.TopicNeedsReply, "等你确认", "请确认方案"); err != nil {
		t.Fatal(err)
	}
	resp := patchStatus(`{"status":"idle"}`)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("reset to idle: want 200, got %d", resp.StatusCode)
	}
	var reset store.Topic
	if err := json.NewDecoder(resp.Body).Decode(&reset); err != nil {
		t.Fatal(err)
	}
	_ = resp.Body.Close()
	if reset.Status != store.TopicIdle || reset.NeedsReplyNote != "" || reset.StatusNote != "" {
		t.Fatalf("expected clean idle reset, got %+v", reset)
	}
}

func TestPatchTopicStatusIdleRejectedWhileWorking(t *testing.T) {
	st, err := store.Open(filepath.Join(t.TempDir(), "patch-status-active.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()

	ctx := context.Background()
	if _, err := st.CreateAgent(ctx, store.Agent{
		ID: "worker", Name: "Worker", DisplayName: "Worker", Adapter: "mock", Available: true,
	}); err != nil {
		t.Fatal(err)
	}
	tp, err := st.CreateTopic(ctx, store.Topic{Title: "活跃中禁止改idle"}, nil)
	if err != nil {
		t.Fatal(err)
	}

	runner := &blockingMockRunner{
		started: make(chan struct{}, 1),
		release: make(chan struct{}),
	}
	reg := runtime.NewDefaultRegistry()
	reg.Register("mock", runner)
	eng := engine.New(st, reg)
	srv := New(st, eng, reg)
	defer srv.Close()
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	postResp, err := http.Post(ts.URL+"/api/v1/topics/"+tp.ID+"/messages", "application/json", strings.NewReader(`{"content":"@Worker 跑一下"}`))
	if err != nil || postResp.StatusCode != http.StatusCreated {
		t.Fatalf("post message failed: err=%v status=%v", err, postResp.StatusCode)
	}
	_ = postResp.Body.Close()

	select {
	case <-runner.started:
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for worker turn to start")
	}

	req, _ := http.NewRequest(http.MethodPatch, ts.URL+"/api/v1/topics/"+tp.ID, strings.NewReader(`{"status":"idle"}`))
	req.Header.Set("Content-Type", "application/json")
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	if resp.StatusCode != http.StatusBadRequest {
		t.Fatalf("PATCH idle while working: want 400, got %d", resp.StatusCode)
	}
	_ = decodeErrField(t, resp)

	close(runner.release)
	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		if len(eng.ActiveAgents(tp.ID)) == 0 {
			break
		}
		time.Sleep(15 * time.Millisecond)
	}
}

func TestTopicAgentEffortsValidation(t *testing.T) {
	st, err := store.Open(filepath.Join(t.TempDir(), "topic-efforts-validation.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()

	ctx := context.Background()
	seedAgents := []store.Agent{
		{ID: "codex", Name: "Codex", DisplayName: "Codex", Adapter: "codex", Available: true},
		{ID: "claude-fast", Name: "ClaudeFast", DisplayName: "ClaudeFast", Adapter: "claude", Model: "fast-no-effort", Available: true},
		{ID: "claude-pro", Name: "ClaudePro", DisplayName: "ClaudePro", Adapter: "claude", Model: "pro-persist", Available: true},
		{ID: "gemini", Name: "Gemini", DisplayName: "Gemini", Adapter: "gemini", Available: true},
		{ID: "mock1", Name: "Mock1", DisplayName: "Mock1", Adapter: "mock", Available: true},
	}
	for _, ag := range seedAgents {
		if _, err := st.CreateAgent(ctx, ag); err != nil {
			t.Fatal(err)
		}
	}

	reg := runtime.NewDefaultRegistry()
	eng := engine.New(st, reg)
	srv := New(st, eng, reg)
	defer srv.Close()
	// Populate live per-model effort capabilities for claude while leaving codex on spec fallback.
	srv.harnessesCache = []runtime.DetectedHarness{
		{
			ID:                  "claude",
			ModelsSource:        "live",
			DefaultEffortLevels: []string{"low", "medium", "high", "max"},
			ModelOptions: []runtime.ModelOption{
				{ID: "pro-persist", EffortLevels: []string{"low", "high", "persistent"}},
				{ID: "fast-no-effort", EffortLevels: nil},
			},
		},
	}
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	postJSON := func(path string, payload any) *http.Response {
		t.Helper()
		b, _ := json.Marshal(payload)
		resp, err := http.Post(ts.URL+path, "application/json", bytes.NewReader(b))
		if err != nil {
			t.Fatal(err)
		}
		return resp
	}
	patchJSON := func(topicID string, payload any) *http.Response {
		t.Helper()
		b, _ := json.Marshal(payload)
		req, err := http.NewRequest(http.MethodPatch, ts.URL+"/api/v1/topics/"+topicID, bytes.NewReader(b))
		if err != nil {
			t.Fatal(err)
		}
		req.Header.Set("Content-Type", "application/json")
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		return resp
	}

	// 1. POST /api/v1/topics rejects invalid effort levels, unknown agents, empty keys, and non-supporting adapters/models.
	badCreates := []struct {
		name    string
		efforts map[string]string
		wantSub string
	}{
		{name: "unknown level for codex", efforts: map[string]string{"codex": "banana"}, wantSub: "xhigh"},
		{name: "unsupported level for codex fallback", efforts: map[string]string{"codex": "persistent"}, wantSub: "low, medium, high, xhigh"},
		{name: "unknown agent", efforts: map[string]string{"ghost": "high"}, wantSub: "unknown agent"},
		{name: "empty key", efforts: map[string]string{"": "high"}, wantSub: "must not be empty"},
		{name: "adapter without effort support", efforts: map[string]string{"gemini": "high"}, wantSub: "does not support effort"},
		{name: "mock without harness effort levels", efforts: map[string]string{"mock1": "banana"}, wantSub: "does not support effort"},
		{name: "model explicitly without effort support", efforts: map[string]string{"claude-fast": "high"}, wantSub: "does not support effort"},
		{name: "level not in model probed list", efforts: map[string]string{"claude-pro": "medium"}, wantSub: "persistent"},
	}
	for _, tc := range badCreates {
		resp := postJSON("/api/v1/topics", map[string]any{
			"title":        tc.name,
			"agentEfforts": tc.efforts,
		})
		if resp.StatusCode != http.StatusBadRequest {
			t.Fatalf("POST %s: want 400, got %d", tc.name, resp.StatusCode)
		}
		errMsg := decodeErrField(t, resp)
		if !strings.Contains(errMsg, tc.wantSub) {
			t.Fatalf("POST %s: expected error containing %q, got %q", tc.name, tc.wantSub, errMsg)
		}
	}

	// 2. POST /api/v1/topics accepts valid spec fallback effort, live per-model effort, and empty clearing entries.
	createResp := postJSON("/api/v1/topics", map[string]any{
		"title": "合法强度创建",
		"agentEfforts": map[string]string{
			"codex":      "high",
			"claude-pro": "persistent",
			"gemini":     "",
		},
	})
	if createResp.StatusCode != http.StatusCreated {
		t.Fatalf("POST valid agentEfforts: want 201, got %d (%s)", createResp.StatusCode, decodeErrField(t, createResp))
	}
	var created store.Topic
	if err := json.NewDecoder(createResp.Body).Decode(&created); err != nil {
		t.Fatal(err)
	}
	_ = createResp.Body.Close()
	if created.AgentEfforts["codex"] != "high" || created.AgentEfforts["claude-pro"] != "persistent" || len(created.AgentEfforts) != 2 {
		t.Fatalf("unexpected created agentEfforts: %+v", created.AgentEfforts)
	}

	// 3. PATCH /api/v1/topics/{id} rejects invalid effort without mutating persisted overrides.
	badPatch := patchJSON(created.ID, map[string]any{
		"agentEfforts": map[string]string{"codex": "banana"},
	})
	if badPatch.StatusCode != http.StatusBadRequest {
		t.Fatalf("PATCH invalid effort: want 400, got %d", badPatch.StatusCode)
	}
	_ = decodeErrField(t, badPatch)

	// 4. PATCH /api/v1/topics/{id} preserves an unchanged pre-existing entry even after its agent is deleted.
	if err := st.DeleteAgent(ctx, "claude-pro"); err != nil {
		t.Fatal(err)
	}
	keepDeletedResp := patchJSON(created.ID, map[string]any{
		"agentEfforts": map[string]string{
			"claude-pro": "persistent",
			"codex":      "xhigh",
		},
	})
	if keepDeletedResp.StatusCode != http.StatusOK {
		t.Fatalf("PATCH preserving deleted agent entry: want 200, got %d (%s)", keepDeletedResp.StatusCode, decodeErrField(t, keepDeletedResp))
	}
	_ = keepDeletedResp.Body.Close()

	// 5. PATCH /api/v1/topics/{id} allows clearing via empty value and empty map.
	clearResp := patchJSON(created.ID, map[string]any{
		"agentEfforts": map[string]string{"codex": "", "claude-pro": ""},
	})
	if clearResp.StatusCode != http.StatusOK {
		t.Fatalf("PATCH clear via empty strings: want 200, got %d", clearResp.StatusCode)
	}
	var cleared store.Topic
	if err := json.NewDecoder(clearResp.Body).Decode(&cleared); err != nil {
		t.Fatal(err)
	}
	_ = clearResp.Body.Close()
	if len(cleared.AgentEfforts) != 0 {
		t.Fatalf("expected empty agentEfforts after clear, got %+v", cleared.AgentEfforts)
	}

	// 6. POST /api/v1/topics/{id}/spawn validates agentEfforts too.
	badSpawn := postJSON("/api/v1/topics/"+created.ID+"/spawn", map[string]any{
		"title":        "非法子话题强度",
		"agentEfforts": map[string]string{"codex": "banana"},
	})
	if badSpawn.StatusCode != http.StatusBadRequest {
		t.Fatalf("POST spawn invalid effort: want 400, got %d", badSpawn.StatusCode)
	}
	_ = decodeErrField(t, badSpawn)
}
