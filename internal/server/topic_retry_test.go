package server

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/meow-club/clowder-ai-air/internal/engine"
	"github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

func TestRetryAgentHTTPArchivedAndLifecycle(t *testing.T) {
	t.Parallel()
	st, err := store.Open(filepath.Join(t.TempDir(), "test.db"))
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	t.Cleanup(func() { _ = st.Close() })

	var calls atomic.Int32
	mock := runtime.NewMockRunner()
	mock.Handler = func(ctx context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
		n := calls.Add(1)
		emit(runtime.Event{Kind: runtime.EventTextDelta, Text: fmt.Sprintf("agent reply #%d", n)})
	}

	reg := runtime.NewDefaultRegistry()
	reg.Register("mock", mock)
	eng := engine.New(st, reg)
	srv := New(st, eng, reg)
	ts := httptest.NewServer(srv.Handler())
	t.Cleanup(ts.Close)

	ctx := context.Background()
	if _, err := st.CreateAgent(ctx, store.Agent{
		ID:          "mock-a",
		Name:        "MockA",
		DisplayName: "MockA",
		Adapter:     "mock",
		Available:   true,
	}); err != nil {
		t.Fatalf("create agent: %v", err)
	}
	tp, err := st.CreateTopic(ctx, store.Topic{
		Title:       "Retry 归档回归测试",
		LeadAgentID: "mock-a",
	}, nil)
	if err != nil {
		t.Fatalf("create topic: %v", err)
	}

	doJSON := func(method, path string, payload any) (int, map[string]any) {
		t.Helper()
		var bodyBytes []byte
		if payload != nil {
			var mErr error
			bodyBytes, mErr = json.Marshal(payload)
			if mErr != nil {
				t.Fatalf("marshal payload: %v", mErr)
			}
		}
		req, err := http.NewRequest(method, ts.URL+path, bytes.NewReader(bodyBytes))
		if err != nil {
			t.Fatalf("new request: %v", err)
		}
		req.Header.Set("Content-Type", "application/json")
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatalf("%s %s failed: %v", method, path, err)
		}
		defer resp.Body.Close()
		var out map[string]any
		_ = json.NewDecoder(resp.Body).Decode(&out)
		return resp.StatusCode, out
	}

	// 1. Initial user message triggers agent reply (2 messages total).
	code, _ := doJSON(http.MethodPost, "/api/v1/topics/"+tp.ID+"/messages", map[string]any{
		"content": "你好",
	})
	if code != http.StatusCreated {
		t.Fatalf("post message status=%d want 201", code)
	}
	eng.Wait()
	if got := calls.Load(); got != 1 {
		t.Fatalf("expected 1 call after initial message, got %d", got)
	}

	// 2. Archive topic via archive-subtree (exact repro path from #246).
	code, _ = doJSON(http.MethodPost, "/api/v1/topics/"+tp.ID+"/archive-subtree", map[string]any{})
	if code != http.StatusOK {
		t.Fatalf("archive-subtree status=%d want 200", code)
	}

	// 3. Retry on archived topic must return 400 and must NOT execute agent or create messages.
	code, out := doJSON(http.MethodPost, "/api/v1/topics/"+tp.ID+"/retry", map[string]any{
		"agentId": "mock-a",
	})
	if code != http.StatusBadRequest {
		t.Fatalf("archived retry status=%d want 400, body=%v", code, out)
	}
	errMsg, _ := out["error"].(string)
	if !strings.Contains(errMsg, "已归档") {
		t.Fatalf("expected archived error message, got %q", errMsg)
	}
	eng.Wait()

	if got := calls.Load(); got != 1 {
		t.Fatalf("archived retry must not invoke runner, got %d calls", got)
	}
	msgs, err := st.ListMessages(ctx, tp.ID, 0)
	if err != nil {
		t.Fatalf("ListMessages: %v", err)
	}
	if len(msgs) != 2 {
		t.Fatalf("archived retry must not append messages, got %d", len(msgs))
	}
	gotTopic, err := st.GetTopic(ctx, tp.ID)
	if err != nil {
		t.Fatalf("GetTopic: %v", err)
	}
	if !gotTopic.Archived {
		t.Fatalf("topic must remain archived after rejected retry")
	}

	// 4. Missing topic returns 404.
	code, out = doJSON(http.MethodPost, "/api/v1/topics/nonexistent-topic/retry", map[string]any{
		"agentId": "mock-a",
	})
	if code != http.StatusNotFound {
		t.Fatalf("missing topic retry status=%d want 404, body=%v", code, out)
	}

	// 5. Unarchive topic via PATCH, verify unknown agent returns 400 and valid retry succeeds.
	code, out = doJSON(http.MethodPatch, "/api/v1/topics/"+tp.ID, map[string]any{
		"archived": false,
	})
	if code != http.StatusOK {
		t.Fatalf("unarchive status=%d want 200, body=%v", code, out)
	}

	code, out = doJSON(http.MethodPost, "/api/v1/topics/"+tp.ID+"/retry", map[string]any{
		"agentId": "unknown-agent",
	})
	if code != http.StatusBadRequest {
		t.Fatalf("unknown agent retry status=%d want 400, body=%v", code, out)
	}

	code, out = doJSON(http.MethodPost, "/api/v1/topics/"+tp.ID+"/retry", map[string]any{
		"agentId": "mock-a",
	})
	if code != http.StatusOK || out["ok"] != true {
		t.Fatalf("unarchived retry status=%d body=%v want 200 {ok:true}", code, out)
	}
	eng.Wait()

	if got := calls.Load(); got != 2 {
		t.Fatalf("expected 2 calls after unarchived retry, got %d", got)
	}
	msgs, err = st.ListMessages(ctx, tp.ID, 0)
	if err != nil {
		t.Fatalf("ListMessages after retry: %v", err)
	}
	if len(msgs) != 3 {
		t.Fatalf("expected 3 messages after unarchived retry, got %d", len(msgs))
	}
	if last := msgs[len(msgs)-1]; last.Status != store.StatusComplete || !strings.Contains(last.Content, "agent reply #2") {
		t.Fatalf("unexpected retry reply: %+v", last)
	}
	gotTopic, err = st.GetTopic(ctx, tp.ID)
	if err != nil {
		t.Fatalf("GetTopic after retry: %v", err)
	}
	if gotTopic.Archived {
		t.Fatalf("topic should stay active after unarchived retry")
	}
}
