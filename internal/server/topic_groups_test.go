package server

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http/httptest"
	"path/filepath"
	"testing"

	"github.com/meow-club/clowder-ai-air/internal/engine"
	"github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

func TestTopicGroupHTTP(t *testing.T) {
	ctx := context.Background()
	st, err := store.Open(filepath.Join(t.TempDir(), "groups.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()
	reg := runtime.NewDefaultRegistry()
	srv := New(st, engine.New(st, reg), reg)
	defer srv.Close()
	p, err := st.EnsureProject(ctx, "project", t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	topic, err := st.CreateTopic(ctx, store.Topic{Title: "topic"}, []string{p.ID})
	if err != nil {
		t.Fatal(err)
	}
	call := func(method, path string, body any, status int) store.GroupResult {
		t.Helper()
		data, err := json.Marshal(body)
		if err != nil {
			t.Fatal(err)
		}
		req := httptest.NewRequest(method, "/api/v1/projects/"+p.ID+"/topic-groups"+path, bytes.NewReader(data))
		req.Header.Set("Content-Type", "application/json")
		w := httptest.NewRecorder()
		srv.Handler().ServeHTTP(w, req)
		if w.Code != status {
			t.Fatalf("%s: %d %s", method, w.Code, w.Body.String())
		}
		var result store.GroupResult
		if status == 200 {
			if err = json.Unmarshal(w.Body.Bytes(), &result); err != nil {
				t.Fatal(err)
			}
		}
		return result
	}
	id := p.ID
	p.ID = "missing"
	call("POST", "", map[string]string{"name": "A"}, 404)
	p.ID = id
	call("POST", "", map[string]string{"name": " "}, 400)
	call("POST", "", map[string]string{"name": "A"}, 201)
	call("POST", "", map[string]string{"name": " A "}, 409)
	call("PATCH", "", map[string]string{"fromName": "A", "toName": " "}, 400)
	moved := call("POST", "/apply", store.GroupChanges{Add: []string{"B"}, Assignments: []store.Assignment{{TopicID: topic.ID, GroupName: "B"}}}, 200)
	same := call("PATCH", "", map[string]string{"fromName": "B", "toName": " B "}, 200)
	if len(same.Updated) != 0 || len(same.Previous.Add)+len(same.Previous.Remove)+len(same.Previous.Assignments) != 0 {
		t.Fatal(same)
	}
	call("PATCH", "", map[string]string{"fromName": "B", "toName": "C"}, 200)
	call("POST", "/apply", moved.Previous, 409)
	removed := call("DELETE", "", map[string]string{"name": "C"}, 200)
	restored := call("POST", "/apply", removed.Previous, 200)
	if len(restored.Updated) != 1 || restored.Updated[0].GroupName != "C" {
		t.Fatal(restored)
	}
	st.Close()
	call("POST", "", map[string]string{"name": "D"}, 500)
}
