package server

import (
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

func TestExtendWaitHTTPContract(t *testing.T) {
	t.Parallel()
	st, err := store.Open(filepath.Join(t.TempDir(), "extend-wait.db"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = st.Close() })

	ctx := context.Background()
	workerStarted := make(chan struct{})
	mock := runtime.NewMockRunner()
	mock.SteerHandler = func(runCtx context.Context, req runtime.RunRequest, steerCh <-chan string, emit func(runtime.Event)) {
		emit(runtime.Event{Kind: runtime.EventSessionInit, SessionID: "sess-worker"})
		select {
		case <-workerStarted:
		default:
			close(workerStarted)
		}
		for {
			select {
			case <-steerCh:
			case <-runCtx.Done():
				return
			}
		}
	}
	reg := runtime.NewDefaultRegistry()
	reg.Register("mock", mock)
	eng := engine.New(st, reg)
	srv := New(st, eng, reg)
	t.Cleanup(func() { _ = srv.Close() })
	ts := httptest.NewServer(srv.Handler())
	t.Cleanup(ts.Close)

	if _, err := st.CreateAgent(ctx, store.Agent{ID: "worker", Name: "worker", DisplayName: "Worker", Adapter: "mock", Available: true}); err != nil {
		t.Fatal(err)
	}
	tp, err := st.CreateTopic(ctx, store.Topic{Title: "extend-wait 接口"}, nil)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := eng.PostUserMessage(ctx, engine.PostInput{TopicID: tp.ID, Content: "@worker 干活"}); err != nil {
		t.Fatal(err)
	}
	<-workerStarted
	var msgID string
	var initialDeadline time.Time
	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		if state, ok := eng.ActiveAgentStates(tp.ID)["worker"]; ok && state.MessageID != "" && state.StallDeadlineAt != nil {
			msgID = state.MessageID
			initialDeadline = *state.StallDeadlineAt
			break
		}
		time.Sleep(5 * time.Millisecond)
	}
	if msgID == "" {
		t.Fatal("worker turn never became active with messageId/deadline")
	}

	postRaw := func(topicID string, body string) (int, map[string]any) {
		t.Helper()
		req, err := http.NewRequest(http.MethodPost, ts.URL+"/api/v1/topics/"+topicID+"/extend-wait", strings.NewReader(body))
		if err != nil {
			t.Fatal(err)
		}
		req.Header.Set("Content-Type", "application/json")
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatalf("POST extend-wait: %v", err)
		}
		defer resp.Body.Close()
		var out map[string]any
		_ = json.NewDecoder(resp.Body).Decode(&out)
		return resp.StatusCode, out
	}
	validBody := func(minutesField string) string {
		base := `{"agentId":"worker","messageId":"` + msgID + `"`
		if minutesField != "" {
			base += `,"minutes":` + minutesField
		}
		return base + `}`
	}

	// Invalid JSON / params -> 400.
	badCases := []struct {
		name string
		body string
	}{
		{"malformed", `{`},
		{"trailing tokens", `{"agentId":"worker","messageId":"` + msgID + `"} extra`},
		{"wrong type", `{"agentId":"worker","messageId":"` + msgID + `","minutes":"30"}`},
		{"empty body", ``},
		{"missing agentId", `{"messageId":"` + msgID + `"}`},
		{"missing messageId", `{"agentId":"worker"}`},
		{"minutes zero", validBody("0")},
		{"minutes negative", validBody("-5")},
		{"minutes over 120", validBody("121")},
		{"unknown field", `{"agentId":"worker","messageId":"` + msgID + `","minutes":30,"extra":true}`},
	}
	for _, tc := range badCases {
		if code, out := postRaw(tp.ID, tc.body); code != http.StatusBadRequest {
			t.Fatalf("%s: status=%d want 400 body=%v", tc.name, code, out)
		}
	}

	// Unknown topic -> 404.
	if code, out := postRaw("no-such-topic", `{"agentId":"worker","messageId":"`+msgID+`"}`); code != http.StatusNotFound {
		t.Fatalf("unknown topic status=%d want 404 body=%v", code, out)
	}

	// Valid default minutes=30 -> 200 with advanced deadline.
	code, out := postRaw(tp.ID, validBody(""))
	if code != http.StatusOK {
		t.Fatalf("valid extend status=%d want 200 body=%v", code, out)
	}
	if ok, _ := out["ok"].(bool); !ok {
		t.Fatalf("expected ok=true, got %v", out)
	}
	if out["agentId"] != "worker" || out["messageId"] != msgID {
		t.Fatalf("unexpected response identity: %v", out)
	}
	rawDeadline, _ := out["stallDeadlineAt"].(string)
	deadline1, err := time.Parse(time.RFC3339Nano, rawDeadline)
	if err != nil {
		t.Fatalf("invalid stallDeadlineAt %q: %v", rawDeadline, err)
	}
	wantMin := initialDeadline.Add(30 * time.Minute)
	if deadline1.Before(wantMin.Add(-time.Second)) {
		t.Fatalf("deadline did not advance by default 30m: got %v want ~%v", deadline1, wantMin)
	}

	// Max allowed minutes=120 also succeeds; response deadline is previous + 120m.
	code, out = postRaw(tp.ID, validBody("120"))
	if code != http.StatusOK {
		t.Fatalf("120 minutes status=%d want 200 body=%v", code, out)
	}
	rawDeadline, _ = out["stallDeadlineAt"].(string)
	deadline2, err := time.Parse(time.RFC3339Nano, rawDeadline)
	if err != nil {
		t.Fatalf("invalid second stallDeadlineAt %q: %v", rawDeadline, err)
	}
	if !deadline2.Equal(deadline1.Add(120 * time.Minute)) {
		t.Fatalf("second extend deadline=%v want %v", deadline2, deadline1.Add(120*time.Minute))
	}

	// Initial snapshot endpoint exposes the same pure in-memory telemetry fields.
	resp, err := http.Get(ts.URL + "/api/v1/topics/" + tp.ID + "/messages")
	if err != nil {
		t.Fatal(err)
	}
	var page struct {
		ActiveAgentStates map[string]map[string]any `json:"activeAgentStates"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&page); err != nil {
		t.Fatal(err)
	}
	_ = resp.Body.Close()
	state := page.ActiveAgentStates["worker"]
	if state == nil || state["lastProgressAt"] == nil || state["stallDeadlineAt"] == nil {
		t.Fatalf("activeAgentStates missing stall telemetry fields: %+v", state)
	}

	// Mismatched messageId -> 409.
	mismatch := `{"agentId":"worker","messageId":"other-message-id","minutes":30}`
	if code, out := postRaw(tp.ID, mismatch); code != http.StatusConflict {
		t.Fatalf("message mismatch status=%d want 409 body=%v", code, out)
	}
	// Unknown agent slot -> 409.
	unknownAgent := `{"agentId":"ghost","messageId":"` + msgID + `","minutes":30}`
	if code, out := postRaw(tp.ID, unknownAgent); code != http.StatusConflict {
		t.Fatalf("unknown agent status=%d want 409 body=%v", code, out)
	}

	// After the turn ends, extend-wait must return 409.
	eng.CancelRunningKeepQueue(tp.ID, "worker")
	eng.Wait()
	if code, out := postRaw(tp.ID, validBody("30")); code != http.StatusConflict {
		t.Fatalf("finished turn status=%d want 409 body=%v", code, out)
	}
}
