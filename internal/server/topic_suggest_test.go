package server

import (
	"context"
	"encoding/json"
	"net/http/httptest"
	"path/filepath"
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
		out, err := groupPreview(raw, items, []string{"A"}, 3, only)
		if err != nil || out[0].GroupName != "A" || only && len(out) != 1 || !only && (len(out) != 3 || out[1].GroupName != "B" || out[2].GroupName != "其他") {
			t.Fatal(out, err)
		}
	}
	out, err := groupPreview(raw, items, nil, 2, false)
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
		var in struct{ Topics []groupCandidate }
		if json.Unmarshal([]byte(req.Prompt), &in) != nil || len(in.Topics) != 1 || in.Topics[0].ID != topic.ID {
			t.Error(req.Prompt)
		}
		emit(runtime.Event{Kind: runtime.EventTextDelta, Text: `{"assignments":[{"topicId":"` + topic.ID + `","groupName":"Release"}]}`})
	}
	run(ctx, 200)
	v, err := st.GetTopic(ctx, topic.ID)
	if err != nil || v.GroupName != "" || len(v.Projects[0].TopicGroups) > 0 {
		t.Fatal(v, err)
	}
	mock.Handler = func(_ context.Context, _ runtime.RunRequest, emit func(runtime.Event)) {
		emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "bad"})
	}
	run(ctx, 502)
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
