package server

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	goruntime "runtime"
	"strings"
	"testing"

	"github.com/meow-club/clowder-ai-air/internal/engine"
	"github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

func TestHTTPProjectPathDeduplicationAndSearch(t *testing.T) {
	st, err := store.Open(filepath.Join(t.TempDir(), "http-pathkey.db"))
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

	baseDir := filepath.Join(t.TempDir(), "CaseRepo")
	if err := os.MkdirAll(baseDir, 0o755); err != nil {
		t.Fatalf("mkdir baseDir: %v", err)
	}
	altDir := filepath.Join(baseDir, ".") + string(filepath.Separator)
	searchVariant := baseDir + string(filepath.Separator)
	if goruntime.GOOS == "windows" {
		altDir = strings.ToLower(baseDir)
		searchVariant = strings.ReplaceAll(strings.ToLower(baseDir), `\`, "/") + "/"
	}

	postProject := func(name, dir string) store.Project {
		t.Helper()
		payload, _ := json.Marshal(map[string]string{"name": name, "path": dir})
		resp, err := http.Post(ts.URL+"/api/v1/projects", "application/json", bytes.NewReader(payload))
		if err != nil {
			t.Fatalf("POST /api/v1/projects(%q): %v", dir, err)
		}
		defer resp.Body.Close()
		if resp.StatusCode != http.StatusCreated {
			t.Fatalf("POST /api/v1/projects(%q) status=%d want 201", dir, resp.StatusCode)
		}
		var p store.Project
		if err := json.NewDecoder(resp.Body).Decode(&p); err != nil {
			t.Fatalf("decode project: %v", err)
		}
		return p
	}

	// 1. POST /api/v1/projects with equivalent path variants must converge on one project ID.
	p1 := postProject("P1", baseDir)
	p2 := postProject("P3", altDir)
	if p2.ID != p1.ID {
		t.Fatalf("expected same project ID for %q and %q, got %q vs %q", baseDir, altDir, p1.ID, p2.ID)
	}
	if p2.Path != p1.Path {
		t.Fatalf("expected first canonical display path %q preserved, got %q", p1.Path, p2.Path)
	}

	// GET /api/v1/projects must contain only one entry.
	listResp, err := http.Get(ts.URL + "/api/v1/projects")
	if err != nil || listResp.StatusCode != http.StatusOK {
		t.Fatalf("GET /api/v1/projects failed: err=%v status=%v", err, listResp.StatusCode)
	}
	var listBody struct {
		Projects []store.Project `json:"projects"`
	}
	if err := json.NewDecoder(listResp.Body).Decode(&listBody); err != nil {
		t.Fatalf("decode list projects: %v", err)
	}
	_ = listResp.Body.Close()
	if len(listBody.Projects) != 1 || listBody.Projects[0].ID != p1.ID {
		t.Fatalf("expected 1 project in list, got %+v", listBody.Projects)
	}

	// 2. POST /api/v1/topics with duplicate projectPaths & projectIds must deduplicate bindings.
	createTopicPayload, _ := json.Marshal(map[string]any{
		"title":        "Issue234 话题去重",
		"projectIds":   []string{p1.ID, p2.ID},
		"projectPaths": []string{baseDir, altDir},
	})
	topicResp, err := http.Post(ts.URL+"/api/v1/topics", "application/json", bytes.NewReader(createTopicPayload))
	if err != nil || topicResp.StatusCode != http.StatusCreated {
		t.Fatalf("POST /api/v1/topics failed: err=%v status=%v", err, topicResp.StatusCode)
	}
	var created store.Topic
	if err := json.NewDecoder(topicResp.Body).Decode(&created); err != nil {
		t.Fatalf("decode topic: %v", err)
	}
	_ = topicResp.Body.Close()
	if len(created.Projects) != 1 || created.Projects[0].ID != p1.ID {
		t.Fatalf("expected topic to bind 1 deduplicated project %q, got %+v", p1.ID, created.Projects)
	}

	// 3. PUT /api/v1/topics/{id}/projects with equivalent path variants must also deduplicate.
	putPayload, _ := json.Marshal(map[string]any{
		"projectPaths": []string{baseDir, altDir, searchVariant},
	})
	putReq, _ := http.NewRequest(http.MethodPut, ts.URL+"/api/v1/topics/"+created.ID+"/projects", bytes.NewReader(putPayload))
	putReq.Header.Set("Content-Type", "application/json")
	putResp, err := http.DefaultClient.Do(putReq)
	if err != nil || putResp.StatusCode != http.StatusOK {
		t.Fatalf("PUT /api/v1/topics/{id}/projects failed: err=%v status=%v", err, putResp.StatusCode)
	}
	var updated store.Topic
	if err := json.NewDecoder(putResp.Body).Decode(&updated); err != nil {
		t.Fatalf("decode updated topic: %v", err)
	}
	_ = putResp.Body.Close()
	if len(updated.Projects) != 1 || updated.Projects[0].ID != p1.ID {
		t.Fatalf("expected updated topic to bind 1 deduplicated project %q, got %+v", p1.ID, updated.Projects)
	}

	// 4. GET /api/v1/search filtered by project_path variant must match topic & message.
	if _, err := st.CreateMessage(context.Background(), store.Message{
		TopicID:    created.ID,
		Channel:    store.ChannelPublic,
		SenderType: store.SenderUser,
		SenderName: "User",
		Content:    "Issue234 检索命中正文 needle_pathkey",
		Status:     store.StatusComplete,
	}); err != nil {
		t.Fatalf("create message: %v", err)
	}

	searchURL := ts.URL + "/api/v1/search?q=" + url.QueryEscape("Issue234") + "&project_path=" + url.QueryEscape(searchVariant)
	sResp, err := http.Get(searchURL)
	if err != nil || sResp.StatusCode != http.StatusOK {
		t.Fatalf("GET /api/v1/search failed: err=%v status=%v", err, sResp.StatusCode)
	}
	var sResult store.SearchResult
	if err := json.NewDecoder(sResp.Body).Decode(&sResult); err != nil {
		t.Fatalf("decode search result: %v", err)
	}
	_ = sResp.Body.Close()
	if len(sResult.Topics) != 1 || sResult.Topics[0].TopicID != created.ID {
		t.Fatalf("expected 1 topic search hit for project_path=%q, got %+v", searchVariant, sResult.Topics)
	}
	if len(sResult.Messages) != 1 || sResult.Messages[0].TopicID != created.ID {
		t.Fatalf("expected 1 message search hit for project_path=%q, got %+v", searchVariant, sResult.Messages)
	}
}
