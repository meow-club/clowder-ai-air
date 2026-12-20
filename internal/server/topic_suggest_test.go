package server

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http/httptest"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/engine"
	"github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

func TestTopicGroupSuggestions(t *testing.T) {
	for _, c := range []struct {
		n      int
		grain  string
		lo, hi int
	}{{2, "auto", 1, 2}, {6, "auto", 2, 4}, {15, "auto", 3, 5}, {30, "auto", 4, 6}, {54, "auto", 5, 8}, {54, "compact", 3, 4}, {54, "detailed", 6, 8}, {12, "detailed", 4, 4}} {
		if lo, hi := groupRange(c.n, c.grain); lo != c.lo || hi != c.hi {
			t.Fatal(c, lo, hi)
		}
	}
	items := []groupCandidate{{ID: "a"}, {ID: "b"}, {ID: "c"}, {ID: "d", Current: "Keep"}}
	raw := `{"assignments":[{"topicId":"x","groupName":"Noise"},{"topicId":"a","groupName":"A"},{"topicId":"a","groupName":"Bad"},{"topicId":"b","groupName":"B"}]}`
	for _, only := range []bool{true, false} {
		out, err := groupPreview(raw, items, []string{"A"}, 3, only, "其他")
		if err != nil || out[0].GroupName != "A" || only && len(out) != 1 || !only && (len(out) != 3 || out[1].GroupName != "B" || out[2].GroupName != "其他") {
			t.Fatal(out, err)
		}
	}
	out, err := groupPreview(raw, items, nil, 2, false, "其他")
	if err != nil || len(out) != 3 || out[2].GroupName != "其他" || out[1].GroupName != "其他" {
		t.Fatal(out, err)
	}
}
func TestTopicGroupSuggestReadOnly(t *testing.T) {
	ctx := context.Background()
	st, err := store.Open(filepath.Join(t.TempDir(), "test.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()
	p, err := st.EnsureProject(ctx, "project", t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	q, err := st.EnsureProject(ctx, "other", t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	create := func(v store.Topic, ids ...string) store.Topic {
		topic, err := st.CreateTopic(ctx, v, ids)
		if err != nil {
			t.Fatal(err)
		}
		return topic
	}
	topic := create(store.Topic{Title: "Release"}, p.ID)
	create(store.Topic{Title: "Archived", Archived: true}, p.ID)
	create(store.Topic{Title: "Daily", ExternalKey: store.CompanionTopicExternalKey}, p.ID)
	create(store.Topic{Title: "Reference"}, q.ID, p.ID)
	_, err = st.CreateAgent(ctx, store.Agent{ID: "tester", Name: "tester", DisplayName: "Tester", Adapter: "mock", Available: true})
	if err != nil {
		t.Fatal(err)
	}
	reg := runtime.NewDefaultRegistry()
	mock := runtime.NewMockRunner()
	reg.Register("mock", mock)
	srv := New(st, engine.New(st, reg), reg)
	defer srv.Close()
	run := func(ctx context.Context, status int) {
		t.Helper()
		r := httptest.NewRequest("POST", "/api/v1/projects/"+p.ID+"/topic-groups/suggest", strings.NewReader(`{"agentId":"tester"}`)).WithContext(ctx)
		w := httptest.NewRecorder()
		srv.Handler().ServeHTTP(w, r)
		if w.Code != status {
			t.Fatalf("%d %s", w.Code, w.Body)
		}
	}
	mock.Handler = func(ctx context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
		for _, key := range []string{"CLOWDER_TOPIC_ID", "CLOWDER_MESSAGE_ID", "CLOWDER_AGENT_ID", "CLOWDER_VISUAL_DIR", "ORCA_CHAT_SCRATCH_DIR", "CLOWDER_API_URL", "CLOWDER_DATA_PATH", "CLOWDER_BIN"} {
			if !slices.Contains(req.StripEnv, key) {
				t.Errorf("not stripped: %s", key)
			}
		}
		var in struct {
			Topics []struct {
				I int
				T string
			}
		}
		if json.Unmarshal([]byte(req.Prompt), &in) != nil || len(in.Topics) != 1 || in.Topics[0].I != 1 || in.Topics[0].T != topic.Title {
			t.Error(req.Prompt)
		}
		emit(runtime.Event{Kind: runtime.EventTextDelta, Text: `{"assignments":[{"topicId":"` + topic.ID + `","groupName":"Release"}]}`})
	}
	run(ctx, 200)
	bindingErr := errors.New("account unavailable")
	srv.engine.SetBeforeRunHook(func(context.Context, store.Agent) (engine.TurnAccountBinding, error) {
		return engine.TurnAccountBinding{}, bindingErr
	})
	mock.Handler = func(context.Context, runtime.RunRequest, func(runtime.Event)) {
		t.Error("started runner after account failure")
	}
	run(ctx, 502)
	srv.engine.SetBeforeRunHook(nil)
	v, err := st.GetTopic(ctx, topic.ID)
	if err != nil || v.GroupName != "" || len(v.Projects[0].TopicGroups) > 0 {
		t.Fatal(v, err)
	}
	mock.Handler = func(_ context.Context, _ runtime.RunRequest, emit func(runtime.Event)) {
		emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "bad"})
	}
	run(ctx, 502)
	_, err = st.ChangeGroups(ctx, p.ID, store.GroupOperation{GroupChanges: store.GroupChanges{Add: []string{"A"}}})
	if err != nil {
		t.Fatal(err)
	}
	mock.Handler = func(_ context.Context, _ runtime.RunRequest, emit func(runtime.Event)) {
		emit(runtime.Event{Kind: runtime.EventTextDelta, Text: `{"assignments":[]}`})
	}
	r := httptest.NewRequest("POST", "/api/v1/projects/"+p.ID+"/topic-groups/suggest", strings.NewReader(`{"mode":"existing_only"}`))
	w := httptest.NewRecorder()
	srv.Handler().ServeHTTP(w, r)
	var empty struct{ Assignments []store.Assignment }
	if w.Code != 200 || json.Unmarshal(w.Body.Bytes(), &empty) != nil || empty.Assignments == nil || len(empty.Assignments) != 0 {
		t.Fatal(w.Code, w.Body)
	}
	c, cancel := context.WithCancel(ctx)
	defer cancel()
	done := make(chan struct{})
	mock.Handler = func(ctx context.Context, _ runtime.RunRequest, _ func(runtime.Event)) {
		cancel()
		<-ctx.Done()
		close(done)
	}
	run(c, 504)
	select {
	case <-done:
	case <-time.After(5 * time.Second):
		t.Fatal("runner not canceled")
	}
}

func TestTopicGroupExistingAndEmpty(t *testing.T) {
	names := []string{"A", "B", "C", "D", "E", "F"}
	var items []groupCandidate
	var assignments []store.Assignment
	for i := range 10 {
		id := fmt.Sprint(i)
		items = append(items, groupCandidate{ID: id})
		if i < 6 {
			assignments = append(assignments, store.Assignment{TopicID: id, GroupName: names[i]})
		}
	}
	raw, _ := json.Marshal(map[string]any{"assignments": assignments})
	for _, only := range []bool{true, false} {
		out, err := groupPreview("Result:\n```json\n"+string(raw)+"\n```", items, names, 4, only, "Other")
		if err != nil || len(out) < 6 || out[5].GroupName != "F" || only && len(out) != 6 || !only && (len(out) != 10 || out[9].GroupName != "Other") {
			t.Fatal(out, err)
		}
	}
	out, err := groupPreview(`{"assignments":[]}`, items, names, 4, true, "Other")
	if err != nil || out == nil || len(out) != 0 {
		t.Fatal(out, err)
	}
	for _, bad := range []string{"bad", "{}", `{"assignments":[{"topicId":"ghost","groupName":"A"}]}`} {
		if _, err := groupPreview(bad, items, names, 4, true, "Other"); err == nil {
			t.Fatal(bad)
		}
	}
	if otherGroup(nil, "en") != "Other" || otherGroup([]string{"其他"}, "en") != "其他" || otherGroup([]string{"Other"}, "zh") != "Other" {
		t.Fatal("fallback")
	}
}

func TestSuggestBatches(t *testing.T) {
	ctx := context.Background()
	st, err := store.Open(filepath.Join(t.TempDir(), "groups.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()
	p, err := st.EnsureProject(ctx, "project", t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	for i := range 75 {
		if _, err := st.CreateTopic(ctx, store.Topic{Title: fmt.Sprint("Title ", i)}, []string{p.ID}); err != nil {
			t.Fatal(err)
		}
	}
	for _, id := range []string{"heavy", "plain"} {
		effort := ""
		if id == "heavy" {
			effort = "high"
		}
		if _, err := st.CreateAgent(ctx, store.Agent{ID: id, Name: id, DisplayName: id, Adapter: "mock", Model: "test", Available: true, ReasoningEffort: effort}); err != nil {
			t.Fatal(err)
		}
	}
	reg := runtime.NewDefaultRegistry()
	mock := runtime.NewMockRunner()
	reg.Register("mock", mock)
	srv := New(st, engine.New(st, reg), reg)
	defer srv.Close()
	srv.harnessesCache = []runtime.DetectedHarness{{ID: "mock", ModelOptions: []runtime.ModelOption{{ID: "test", EffortLevels: []string{"minimal", "high"}}}}}
	started, stopped := make(chan struct{}, 3), make(chan struct{}, 3)
	mock.Handler = func(ctx context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
		var in struct {
			Topics    []struct{ I int }
			Groups    []string
			MaxGroups int
		}
		if err := json.Unmarshal([]byte(req.Prompt), &in); err != nil {
			t.Error(err)
			return
		}
		if req.AgentID == "heavy" && req.ReasoningEffort != "minimal" || req.AgentID == "plain" && req.ReasoningEffort != "" {
			t.Errorf("unexpected effort %q", req.ReasoningEffort)
		}
		if len(in.Topics) == 38 && req.AgentID == "plain" {
			started <- struct{}{}
			<-ctx.Done()
			stopped <- struct{}{}
			return
		}
		if len(in.Topics) == 37 {
			if !slices.Contains(in.Groups, "Release") || in.MaxGroups >= 8 {
				t.Error(req.Prompt)
			}
			if req.AgentID == "heavy" {
				emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "bad"})
				return
			}
		}
		emit(runtime.Event{Kind: runtime.EventTextDelta, Text: `{"groups":[{"name":"Release","ids":[1,1,99]}]}`})
	}
	call := func(path, body string) suggestResult {
		method := "POST"
		if path == "status" {
			method = "GET"
		}
		r := httptest.NewRequest(method, "/api/v1/projects/"+p.ID+"/topic-groups/suggest/"+path, strings.NewReader(body))
		w := httptest.NewRecorder()
		srv.Handler().ServeHTTP(w, r)
		var v suggestResult
		if w.Code >= 300 || json.Unmarshal(w.Body.Bytes(), &v) != nil {
			t.Fatal(w.Code, w.Body)
		}
		return v
	}
	wait := func() suggestResult {
		deadline := time.Now().Add(10 * time.Second)
		for time.Now().Before(deadline) {
			v := call("status", "")
			if v.Status != "running" {
				return v
			}
			time.Sleep(10 * time.Millisecond)
		}
		t.Fatal("task did not settle")
		return suggestResult{}
	}
	first := call("start", `{"agentId":"heavy"}`)
	if v := first; v.RunID == "" || v.ETA != nil || v.Status != "running" {
		t.Fatal(v)
	}
	if v := wait(); v.Status != "partial_error" || v.Processed != 38 || len(v.Rows) != 38 || v.ETA != nil || v.Code != "parse_failed" {
		t.Fatal(v)
	}
	if next := call("start", `{"agentId":"plain","resume":true}`); next.RunID == first.RunID {
		t.Fatal("resume reused run ID")
	}
	if v := wait(); v.Status != "done" || len(v.Rows) != 75 || v.Processed != 75 {
		t.Fatal(v)
	}
	w := httptest.NewRecorder()
	srv.Handler().ServeHTTP(w, httptest.NewRequest("POST", "/api/v1/projects/"+p.ID+"/topic-groups/apply", strings.NewReader(`{"addGroups":["Release"]}`)))
	if w.Code != 200 || call("status", "").Status != "idle" {
		t.Fatal(w.Code, w.Body)
	}
	srv.engine.SetBeforeRunHook(func(context.Context, store.Agent) (engine.TurnAccountBinding, error) {
		return engine.TurnAccountBinding{}, errors.New("binding failed token=secret123")
	})
	call("start", `{"agentId":"heavy"}`)
	if v := wait(); v.Code != "auth_or_quota" || !strings.Contains(v.Detail, "binding failed") || strings.Contains(v.Detail, "secret123") {
		t.Fatal(v.Code, v.Detail)
	}
	srv.engine.SetBeforeRunHook(nil)
	receive := func(ch chan struct{}) {
		select {
		case <-ch:
		case <-time.After(5 * time.Second):
			t.Fatal("runner signal missing")
		}
	}
	start := func() { call("start", `{"agentId":"plain"}`); receive(started) }
	start()
	start()
	receive(stopped)
	if v := call("cancel", ""); v.Status != "canceled" {
		t.Fatal(v)
	}
	receive(stopped)
	start()
	srv.Close()
	receive(stopped)
}
