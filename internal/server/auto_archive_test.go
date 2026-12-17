package server

import (
	"bytes"
	"context"
	"database/sql"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"testing"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/engine"
	"github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/store"
	_ "modernc.org/sqlite"
)

func TestTopicAutoArchiveEndpoints(t *testing.T) {
	dbPath := filepath.Join(t.TempDir(), "server-auto-archive.db")
	st, err := store.Open(dbPath)
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()

	reg := runtime.NewDefaultRegistry()
	eng := engine.New(st, reg)
	srv := New(st, eng, reg)
	defer srv.Close()
	ts := httptest.NewServer(srv.ownerHandler())
	defer ts.Close()

	ctx := context.Background()
	proj, err := st.EnsureProject(ctx, "clowder", "/tmp/clowder-srv-auto-archive")
	if err != nil {
		t.Fatal(err)
	}
	oldTopic, err := st.CreateTopic(ctx, store.Topic{Title: "40天未活跃"}, []string{proj.ID})
	if err != nil {
		t.Fatal(err)
	}
	pinnedOld, err := st.CreateTopic(ctx, store.Topic{Title: "40天置顶", Pinned: true}, []string{proj.ID})
	if err != nil {
		t.Fatal(err)
	}
	freshTopic, err := st.CreateTopic(ctx, store.Topic{Title: "刚刚活跃"}, []string{proj.ID})
	if err != nil {
		t.Fatal(err)
	}

	// Backdate oldTopic and pinnedOld to 40 days ago directly in SQLite.
	rawDB, err := sql.Open("sqlite", dbPath)
	if err != nil {
		t.Fatal(err)
	}
	defer rawDB.Close()
	fortyDaysAgo := time.Now().UTC().Add(-40 * 24 * time.Hour).Format(time.RFC3339Nano)
	if _, err := rawDB.Exec(`UPDATE topics SET updated_at = ? WHERE id IN (?, ?)`, fortyDaysAgo, oldTopic.ID, pinnedOld.ID); err != nil {
		t.Fatal(err)
	}

	getPolicy := func() topicAutoArchiveResponse {
		t.Helper()
		resp, err := http.Get(ts.URL + "/api/v1/topics/auto-archive")
		if err != nil || resp.StatusCode != http.StatusOK {
			t.Fatalf("GET auto-archive failed: err=%v status=%v", err, resp.StatusCode)
		}
		defer resp.Body.Close()
		var out topicAutoArchiveResponse
		if err := json.NewDecoder(resp.Body).Decode(&out); err != nil {
			t.Fatal(err)
		}
		return out
	}

	// Default is 120d enabled -> 40d old topic is not eligible yet.
	initial := getPolicy()
	if !initial.Enabled || initial.Days != 120 || initial.EligibleCount != 0 {
		t.Fatalf("unexpected initial policy: %+v", initial)
	}

	// Invalid days -> 400.
	badBody, _ := json.Marshal(map[string]any{"enabled": true, "days": 0})
	badReq, _ := http.NewRequest(http.MethodPut, ts.URL+"/api/v1/topics/auto-archive", bytes.NewReader(badBody))
	badReq.Header.Set("Content-Type", "application/json")
	badResp, err := http.DefaultClient.Do(badReq)
	if err != nil {
		t.Fatal(err)
	}
	_ = badResp.Body.Close()
	if badResp.StatusCode != http.StatusBadRequest {
		t.Fatalf("expected 400 for invalid days, got %d", badResp.StatusCode)
	}

	// Update threshold to 30 days -> 1 eligible topic (oldTopic; pinnedOld is exempt).
	putBody, _ := json.Marshal(map[string]any{"enabled": true, "days": 30})
	putReq, _ := http.NewRequest(http.MethodPut, ts.URL+"/api/v1/topics/auto-archive", bytes.NewReader(putBody))
	putReq.Header.Set("Content-Type", "application/json")
	putResp, err := http.DefaultClient.Do(putReq)
	if err != nil || putResp.StatusCode != http.StatusOK {
		t.Fatalf("PUT auto-archive failed: err=%v status=%v", err, putResp.StatusCode)
	}
	var updatedPolicy topicAutoArchiveResponse
	if err := json.NewDecoder(putResp.Body).Decode(&updatedPolicy); err != nil {
		t.Fatal(err)
	}
	_ = putResp.Body.Close()
	if !updatedPolicy.Enabled || updatedPolicy.Days != 30 || updatedPolicy.EligibleCount != 1 {
		t.Fatalf("unexpected updated policy: %+v", updatedPolicy)
	}

	// Run sweep immediately -> archives oldTopic only.
	runResp, err := http.Post(ts.URL+"/api/v1/topics/auto-archive/run", "application/json", nil)
	if err != nil || runResp.StatusCode != http.StatusOK {
		t.Fatalf("POST auto-archive/run failed: err=%v status=%v", err, runResp.StatusCode)
	}
	var runOut struct {
		ArchivedCount int      `json:"archivedCount"`
		ArchivedIDs   []string `json:"archivedIds"`
		EligibleCount int      `json:"eligibleCount"`
	}
	if err := json.NewDecoder(runResp.Body).Decode(&runOut); err != nil {
		t.Fatal(err)
	}
	_ = runResp.Body.Close()
	if runOut.ArchivedCount != 1 || len(runOut.ArchivedIDs) != 1 || runOut.ArchivedIDs[0] != oldTopic.ID || runOut.EligibleCount != 0 {
		t.Fatalf("unexpected sweep output: %+v", runOut)
	}

	// Verify active list contains pinnedOld and freshTopic, while oldTopic is in archived list.
	active, err := st.ListTopics(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if len(active) != 2 {
		t.Fatalf("expected 2 active topics, got %d", len(active))
	}
	if active[0].ID != pinnedOld.ID && active[1].ID != pinnedOld.ID {
		t.Fatalf("expected pinnedOld in active topics")
	}
	if active[0].ID != freshTopic.ID && active[1].ID != freshTopic.ID {
		t.Fatalf("expected freshTopic in active topics")
	}
	archived, err := st.ListArchivedTopics(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if len(archived) != 1 || archived[0].ID != oldTopic.ID {
		t.Fatalf("expected oldTopic in archived list, got %+v", archived)
	}
}
