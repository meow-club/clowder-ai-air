package server

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/engine"
	"github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

func TestAutoGroupLifecycle(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	st, err := store.Open(filepath.Join(t.TempDir(), "auto.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()
	p, err := st.EnsureProject(ctx, "Auto", t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	_, err = st.CreateAgent(ctx, store.Agent{ID: "tester", Name: "tester", DisplayName: "Tester", Adapter: "mock", Available: true})
	if err != nil {
		t.Fatal(err)
	}
	reg := runtime.NewDefaultRegistry()
	mock := runtime.NewMockRunner()
	reg.Register("mock", mock)
	s := New(st, engine.New(st, reg), reg)
	defer s.Close()
	request := func(method, path, body string) string {
		w := httptest.NewRecorder()
		s.Handler().ServeHTTP(w, httptest.NewRequest(method, "/api/v1/"+path, strings.NewReader(body)))
		if w.Code >= 300 {
			t.Fatal(path, w.Code, w.Body)
		}
		return w.Body.String()
	}
	base := "projects/" + p.ID + "/topic-groups"
	_, err = st.CreateAgent(ctx, store.Agent{ID: "heavy", Name: "heavy", DisplayName: "Heavy", Adapter: "mock", Model: "only", Available: true, ReasoningEffort: "high"})
	if err != nil {
		t.Fatal(err)
	}
	s.harnessesMu.Lock()
	s.harnessesCache = []runtime.DetectedHarness{{ID: "mock", ModelOptions: []runtime.ModelOption{{ID: "only", EffortLevels: []string{"high"}}}}}
	s.harnessesMu.Unlock()
	w := httptest.NewRecorder()
	s.Handler().ServeHTTP(w, httptest.NewRequest("PUT", "/api/v1/"+base+"/auto", strings.NewReader(`{"enabled":true,"agentId":"heavy"}`)))
	if w.Code != 400 || !strings.Contains(request("GET", base+"/auto", ""), `"enabled":false`) {
		t.Fatal(w.Code, w.Body)
	}
	request("POST", base, `{"name":"Dev"}`)
	request("PUT", base+"/auto", `{"enabled":true,"agentId":"tester"}`)
	if !strings.Contains(request("GET", base+"/auto", ""), `"agentId":"tester"`) {
		t.Fatal("missing binding")
	}
	create := func(title string) store.Topic {
		var topic store.Topic
		if err := json.Unmarshal([]byte(request("POST", "topics", fmt.Sprintf(`{"projectIds":[%q],"title":%q}`, p.ID, title))), &topic); err != nil {
			t.Fatal(err)
		}
		return topic
	}
	disabled := create("Disabled")
	request("PUT", base+"/auto", `{"enabled":false}`)
	request("PUT", base+"/auto", `{"enabled":true,"agentId":"tester"}`)
	archived, moved, deleted := create("Archived"), create("Moved"), create("Deleted")
	request("PATCH", "topics/"+archived.ID, `{"archived":true}`)
	request("PATCH", "topics/"+archived.ID, `{"archived":false}`)
	request("PUT", "topics/"+moved.ID+"/projects", `{"projectIds":[]}`)
	request("PUT", "topics/"+moved.ID+"/projects", fmt.Sprintf(`{"projectIds":[%q]}`, p.ID))
	request("DELETE", "topics/"+deleted.ID, "")
	for _, topic := range []store.Topic{disabled, archived, moved, deleted} {
		s.publicCompleted(topic.ID)
	}
	first, second, attachment := create("Build"), create("Tests"), create("")
	attachment.Title = "Image · screen.png"
	attachment.TitleSource = store.TitleSourceAuto
	if _, err := st.UpdateTopic(ctx, attachment); err != nil {
		t.Fatal(err)
	}
	for _, other := range []store.Topic{{SourceTopicID: first.ID}, {ExternalKey: "bot"}, {ScheduleID: "task"}, {GroupName: "Dev"}} {
		other.ID = "excluded"
		other.Projects = []store.Project{p}
		s.registerAuto(ctx, other)
		if s.auto.pending[other.ID] != nil {
			t.Fatal("unexpected registration", other)
		}
	}
	// An attachment-only batch must preserve the last actionable failure.
	s.suggestMu.Lock()
	s.auto.record(p.ID, "auth_or_quota", "quota")
	s.auto.pending[attachment.ID].due = time.Now()
	s.suggestMu.Unlock()
	s.startAuto()
	s.bgWG.Wait()
	if !strings.Contains(request("GET", base+"/auto", ""), `"lastErrorCode":"auth_or_quota"`) {
		t.Fatal("deferred batch cleared previous failure")
	}
	started := make(chan string, 2)
	release := make(chan struct{})
	stopped := make(chan struct{}, 2)
	mock.Handler = func(ctx context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
		started <- req.Prompt
		select {
		case <-ctx.Done():
			stopped <- struct{}{}
		case <-release:
			emit(runtime.Event{Kind: runtime.EventTextDelta, Text: `{"groups":[{"name":"Dev","ids":[1,2]}]}`})
		}
	}
	wait := func() string {
		select {
		case prompt := <-started:
			return prompt
		case <-time.After(30 * time.Second):
			t.Fatal("classification did not start")
			return ""
		}
	}
	for _, id := range []string{first.ID, second.ID, attachment.ID} {
		s.publicCompleted(id)
	}
	prompt := wait()
	for _, title := range []string{"Disabled", "Archived", "Moved", "Deleted"} {
		if strings.Contains(prompt, title) {
			t.Fatal(prompt)
		}
	}
	if strings.Contains(prompt, "screen.png") || !strings.Contains(prompt, "Build") || !strings.Contains(prompt, "Tests") {
		t.Fatal(prompt)
	}
	for _, name := range []string{"Dev", ""} {
		request("POST", base+"/apply", fmt.Sprintf(`{"assignments":[{"topicId":%q,"groupName":%q}]}`, first.ID, name))
	}
	release <- struct{}{}
	deadline := time.Now().Add(10 * time.Second)
	for {
		next, err := st.GetTopic(ctx, second.ID)
		if err != nil {
			t.Fatal(err)
		}
		if next.GroupName == "Dev" {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("valid sibling lost", request("GET", base+"/auto", ""))
		}
		time.Sleep(20 * time.Millisecond)
	}
	if got, err := st.GetTopic(ctx, first.ID); err != nil || got.GroupName != "" {
		t.Fatal("manual move lost", got, err)
	}
	attachment.Title = "Review"
	if _, err := st.UpdateTopic(ctx, attachment); err != nil {
		t.Fatal(err)
	}
	s.publicCompleted(attachment.ID)
	if prompt := wait(); !strings.Contains(prompt, "Review") {
		t.Fatal(prompt)
	}
	// Manual suggestions preempt the in-flight automatic classification.
	request("POST", base+"/suggest/start", `{"agentId":"tester"}`)
	select {
	case <-stopped:
	case <-time.After(5 * time.Second):
		t.Fatal("manual suggestion did not preempt")
	}
	wait()
	release <- struct{}{}
	until := time.Now().Add(10 * time.Second)
	for !strings.Contains(request("GET", base+"/suggest/status", ""), `"status":"done"`) {
		if time.Now().After(until) {
			t.Fatal("manual suggestion did not finish")
		}
		time.Sleep(20 * time.Millisecond)
	}
	request("POST", base+"/apply", `{"addGroups":["Extra"]}`)
	final := create("Shutdown")
	s.publicCompleted(final.ID)
	wait()
	s.SetDraining()
	select {
	case <-stopped:
	case <-time.After(5 * time.Second):
		t.Fatal("draining did not cancel")
	}
}
