package server

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"testing"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/engine"
	"github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

func TestCommonsEndpointsAndLiveWatcher(t *testing.T) {
	dir := t.TempDir()
	dbPath := filepath.Join(dir, "clowder.db")

	st, err := store.Open(dbPath)
	if err != nil {
		t.Fatalf("store.Open: %v", err)
	}
	t.Cleanup(func() { _ = st.Close() })

	reg := runtime.NewDefaultRegistry()
	eng := engine.New(st, reg)
	eng.SetCLIEnv("http://127.0.0.1:0", "clowder", dbPath)

	srv := New(st, eng, reg)
	t.Cleanup(func() { _ = srv.Close() })
	ts := httptest.NewServer(srv.ownerHandler())
	t.Cleanup(ts.Close)

	// 1. Before any writes, overview reports exists=false without creating .commons/.
	resp, err := http.Get(ts.URL + "/api/v1/commons/overview")
	if err != nil {
		t.Fatalf("GET overview: %v", err)
	}
	var emptyOv store.CommonsOverview
	if err := json.NewDecoder(resp.Body).Decode(&emptyOv); err != nil {
		t.Fatalf("decode empty overview: %v", err)
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusOK || emptyOv.Exists || len(emptyOv.Tables) != 0 {
		t.Fatalf("unexpected empty overview: status=%d body=%+v", resp.StatusCode, emptyOv)
	}

	// 2. Subscribe to global SSE broker and verify that writing via RunCommons triggers commons_changed.
	subCh, cancel := eng.Broker().Subscribe(engine.GlobalTopicKey)
	defer cancel()

	var out bytes.Buffer
	if err := store.RunCommons(context.Background(), dbPath, `
		CREATE TABLE memories (id INTEGER PRIMARY KEY, note TEXT);
		INSERT INTO memories (note) VALUES ('first cat note'), ('second cat note');
	`, false, &out); err != nil {
		t.Fatalf("RunCommons write: %v", err)
	}

	gotChanged := false
	deadline := time.After(3 * time.Second)
	for !gotChanged {
		select {
		case ev := <-subCh:
			if ev.Type == "commons_changed" {
				gotChanged = true
			}
		case <-deadline:
			t.Fatal("timed out waiting for commons_changed SSE event after RunCommons write")
		}
	}

	// 2b. Verify a subsequent write (updating WAL inside existing .commons dir) also emits commons_changed.
	// Drain any trailing event first.
	for len(subCh) > 0 {
		<-subCh
	}
	if err := store.RunCommons(context.Background(), dbPath, `
		INSERT INTO memories (note) VALUES ('third live WAL note');
	`, false, &out); err != nil {
		t.Fatalf("RunCommons second write: %v", err)
	}
	gotSecondChanged := false
	deadline2 := time.After(3 * time.Second)
	for !gotSecondChanged {
		select {
		case ev := <-subCh:
			if ev.Type == "commons_changed" {
				gotSecondChanged = true
			}
		case <-deadline2:
			t.Fatal("timed out waiting for second commons_changed SSE event after WAL write")
		}
	}

	// 3. Query overview, rows, and single-row detail over HTTP.
	resp, err = http.Get(ts.URL + "/api/v1/commons/overview")
	if err != nil {
		t.Fatalf("GET overview after write: %v", err)
	}
	var ov store.CommonsOverview
	if err := json.NewDecoder(resp.Body).Decode(&ov); err != nil {
		t.Fatalf("decode overview: %v", err)
	}
	resp.Body.Close()
	if !ov.Exists || len(ov.Tables) != 1 || ov.Tables[0].Name != "memories" || ov.Tables[0].RowCount != 3 {
		t.Fatalf("unexpected overview after write: %+v", ov)
	}

	resp, err = http.Get(ts.URL + "/api/v1/commons/tables/memories/rows?q=second")
	if err != nil {
		t.Fatalf("GET rows: %v", err)
	}
	var page store.CommonsRowsPage
	if err := json.NewDecoder(resp.Body).Decode(&page); err != nil {
		t.Fatalf("decode rows: %v", err)
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusOK || page.TotalRows != 1 || len(page.Rows) != 1 {
		t.Fatalf("unexpected rows page: status=%d page=%+v", resp.StatusCode, page)
	}

	resp, err = http.Get(ts.URL + "/api/v1/commons/tables/memories/row?rowid=2")
	if err != nil {
		t.Fatalf("GET row detail: %v", err)
	}
	var detail store.CommonsRowDetail
	if err := json.NewDecoder(resp.Body).Decode(&detail); err != nil {
		t.Fatalf("decode detail: %v", err)
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusOK || detail.Cells[1].Value != "second cat note" {
		t.Fatalf("unexpected detail: status=%d detail=%+v", resp.StatusCode, detail)
	}

	// Bad rowid returns 400; missing table returns 404.
	badResp, err := http.Get(ts.URL + "/api/v1/commons/tables/memories/row?rowid=abc")
	if err != nil {
		t.Fatalf("GET bad rowid: %v", err)
	}
	badResp.Body.Close()
	if badResp.StatusCode != http.StatusBadRequest {
		t.Fatalf("expected 400 for invalid rowid, got %d", badResp.StatusCode)
	}

	missingResp, err := http.Get(ts.URL + "/api/v1/commons/tables/no_such_table/rows")
	if err != nil {
		t.Fatalf("GET missing table: %v", err)
	}
	missingResp.Body.Close()
	if missingResp.StatusCode != http.StatusNotFound {
		t.Fatalf("expected 404 for missing table, got %d", missingResp.StatusCode)
	}
}

func TestCommonsReadDoesNotTriggerWatcherLoop(t *testing.T) {
	dir := t.TempDir()
	dbPath := filepath.Join(dir, "clowder.db")

	st, err := store.Open(dbPath)
	if err != nil {
		t.Fatalf("store.Open: %v", err)
	}
	t.Cleanup(func() { _ = st.Close() })

	reg := runtime.NewDefaultRegistry()
	eng := engine.New(st, reg)
	eng.SetCLIEnv("http://127.0.0.1:0", "clowder", dbPath)

	srv := New(st, eng, reg)
	t.Cleanup(func() { _ = srv.Close() })
	ts := httptest.NewServer(srv.ownerHandler())
	t.Cleanup(ts.Close)

	subCh, cancel := eng.Broker().Subscribe(engine.GlobalTopicKey)
	defer cancel()

	var out bytes.Buffer
	if err := store.RunCommons(context.Background(), dbPath, `
		CREATE TABLE notes (id INTEGER PRIMARY KEY, content TEXT);
		INSERT INTO notes (content) VALUES ('hello');
	`, false, &out); err != nil {
		t.Fatalf("RunCommons write: %v", err)
	}

	// Wait for the initial commons_changed event from the write.
	deadline := time.After(3 * time.Second)
	for {
		select {
		case ev := <-subCh:
			if ev.Type == "commons_changed" {
				goto drained
			}
		case <-deadline:
			t.Fatal("timed out waiting for initial commons_changed event")
		}
	}

drained:
	// Let any trailing write debounce settle, then drain channel.
	time.Sleep(400 * time.Millisecond)
	for len(subCh) > 0 {
		<-subCh
	}

	// Read-only overview/rows/row/schema queries must NOT emit commons_changed
	// (otherwise SSE -> refreshCommonsCount -> GET overview loops forever).
	for i := 0; i < 3; i++ {
		for _, path := range []string{
			"/api/v1/commons/overview",
			"/api/v1/commons/tables/notes/rows",
			"/api/v1/commons/tables/notes/row?rowid=1",
		} {
			resp, err := http.Get(ts.URL + path)
			if err != nil {
				t.Fatalf("GET %s #%d: %v", path, i, err)
			}
			resp.Body.Close()
		}
		if _, err := store.CommonsSchema(context.Background(), dbPath); err != nil {
			t.Fatalf("CommonsSchema #%d: %v", i, err)
		}
		time.Sleep(350 * time.Millisecond)
	}

	for len(subCh) > 0 {
		ev := <-subCh
		if ev.Type == "commons_changed" {
			t.Fatalf("read-only commons query unexpectedly triggered commons_changed SSE event: %+v", ev)
		}
	}

	// A genuine subsequent write must still emit commons_changed.
	if err := store.RunCommons(context.Background(), dbPath, `INSERT INTO notes (content) VALUES ('after-read');`, false, &out); err != nil {
		t.Fatalf("RunCommons second write: %v", err)
	}
	deadline2 := time.After(3 * time.Second)
	for {
		select {
		case ev := <-subCh:
			if ev.Type == "commons_changed" {
				return
			}
		case <-deadline2:
			t.Fatal("timed out waiting for commons_changed after subsequent write")
		}
	}
}
