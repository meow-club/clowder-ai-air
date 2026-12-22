package server

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/engine"
	"github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

func TestHTTPProjectLifecyclePublishesSSEAndPreservesTopics(t *testing.T) {
	st, err := store.Open(filepath.Join(t.TempDir(), "projects_http.db"))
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

	ch, unsub := eng.Broker().Subscribe(engine.GlobalTopicKey)
	defer unsub()

	// 1. Create project via HTTP -> broadcasts projects_changed.
	projDir := filepath.Join(t.TempDir(), "demo-repo")
	if err := os.MkdirAll(projDir, 0o755); err != nil {
		t.Fatalf("mkdir project dir: %v", err)
	}
	createBody, _ := json.Marshal(map[string]string{"name": "demo-repo", "path": projDir})
	resp, err := http.Post(ts.URL+"/api/v1/projects", "application/json", strings.NewReader(string(createBody)))
	if err != nil || resp.StatusCode != http.StatusCreated {
		t.Fatalf("create project failed: err=%v status=%v", err, resp.StatusCode)
	}
	var created store.Project
	if err := json.NewDecoder(resp.Body).Decode(&created); err != nil {
		t.Fatalf("decode project: %v", err)
	}
	_ = resp.Body.Close()

	select {
	case ev := <-ch:
		if ev.Type != "projects_changed" {
			t.Fatalf("expected projects_changed on create, got %q", ev.Type)
		}
	case <-time.After(2 * time.Second):
		t.Fatalf("timed out waiting for projects_changed on create")
	}

	// 2. Attach a topic to the project, then delete project via HTTP.
	tp, err := st.CreateTopic(context.Background(), store.Topic{Title: "Keep Me"}, []string{created.ID})
	if err != nil {
		t.Fatalf("create topic: %v", err)
	}
	if _, err := st.CreateMessage(context.Background(), store.Message{
		TopicID: tp.ID, SenderType: store.SenderUser, SenderName: "User", Content: "history", Status: store.StatusComplete,
	}); err != nil {
		t.Fatalf("create message: %v", err)
	}

	req, _ := http.NewRequest(http.MethodDelete, ts.URL+"/api/v1/projects/"+created.ID, nil)
	delResp, err := http.DefaultClient.Do(req)
	if err != nil || delResp.StatusCode != http.StatusNoContent {
		t.Fatalf("delete project failed: err=%v status=%v", err, delResp.StatusCode)
	}
	_ = delResp.Body.Close()

	select {
	case ev := <-ch:
		if ev.Type != "projects_changed" {
			t.Fatalf("expected projects_changed on delete, got %q", ev.Type)
		}
		raw, _ := json.Marshal(ev.Data)
		var payload struct {
			Projects         []store.Project `json:"projects"`
			DeletedProjectID string          `json:"deletedProjectId"`
		}
		if err := json.Unmarshal(raw, &payload); err != nil {
			t.Fatalf("unmarshal payload: %v", err)
		}
		if payload.DeletedProjectID != created.ID || len(payload.Projects) != 0 {
			t.Fatalf("unexpected projects_changed payload: %+v", payload)
		}
	case <-time.After(2 * time.Second):
		t.Fatalf("timed out waiting for projects_changed on delete")
	}

	// 3. Deleting again returns 404.
	req2, _ := http.NewRequest(http.MethodDelete, ts.URL+"/api/v1/projects/"+created.ID, nil)
	delResp2, err := http.DefaultClient.Do(req2)
	if err != nil || delResp2.StatusCode != http.StatusNotFound {
		t.Fatalf("expected 404 on second delete, err=%v status=%v", err, delResp2.StatusCode)
	}
	_ = delResp2.Body.Close()

	// 4. Topic and its messages remain accessible via API without the deleted project.
	getResp, err := http.Get(ts.URL + "/api/v1/topics/" + tp.ID)
	if err != nil || getResp.StatusCode != http.StatusOK {
		t.Fatalf("get topic after project delete failed: err=%v status=%v", err, getResp.StatusCode)
	}
	var topicRes struct {
		Topic store.Topic `json:"topic"`
	}
	if err := json.NewDecoder(getResp.Body).Decode(&topicRes); err != nil {
		t.Fatalf("decode topic response: %v", err)
	}
	_ = getResp.Body.Close()
	if len(topicRes.Topic.Projects) != 0 {
		t.Fatalf("expected unbound topic, got %+v", topicRes.Topic.Projects)
	}
	msgResp, err := http.Get(ts.URL + "/api/v1/topics/" + tp.ID + "/messages")
	if err != nil || msgResp.StatusCode != http.StatusOK {
		t.Fatalf("list messages after project delete failed: err=%v status=%v", err, msgResp.StatusCode)
	}
	var msgRes struct {
		Messages []store.Message `json:"messages"`
	}
	if err := json.NewDecoder(msgResp.Body).Decode(&msgRes); err != nil {
		t.Fatalf("decode messages response: %v", err)
	}
	_ = msgResp.Body.Close()
	if len(msgRes.Messages) != 1 || msgRes.Messages[0].Content != "history" {
		t.Fatalf("expected 1 preserved message, got %+v", msgRes.Messages)
	}
}
