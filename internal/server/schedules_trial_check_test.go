package server

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	goruntime "runtime"
	"strings"
	"testing"

	"github.com/meow-club/clowder-ai-air/internal/engine"
	"github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

// TestServerTestScheduleCheckIsReadOnlyTrial proves the HTTP test-check endpoint
// still calls the read-only RunCheck trial path: the script observes
// CLOWDER_SCHEDULE_DRY_RUN=1 and no CLOWDER_CHECK_PENDING, and no state file is
// written for the schedule.
func TestServerTestScheduleCheckIsReadOnlyTrial(t *testing.T) {
	dir := t.TempDir()
	dbPath := filepath.Join(dir, "clowder.db")
	st, err := store.Open(dbPath)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = st.Close() })
	ctx := context.Background()
	if _, err := st.CreateAgent(ctx, store.Agent{
		ID: "mock", Name: "mock", DisplayName: "MockCat", Adapter: "mock", Available: true,
	}); err != nil {
		t.Fatal(err)
	}
	reg := runtime.NewDefaultRegistry()
	eng := engine.New(st, reg)
	srv := New(st, eng, reg)
	t.Cleanup(func() { _ = srv.Close() })
	ts := httptest.NewServer(srv.Handler())
	t.Cleanup(ts.Close)

	wd := t.TempDir()
	marker := filepath.Join(wd, "dry.txt")
	var script string
	if goruntime.GOOS == "windows" {
		script = "if ($env:CLOWDER_SCHEDULE_DRY_RUN) { Set-Content -Path '" + marker + "' -Value 'dry-set' } else { Set-Content -Path '" + marker + "' -Value 'dry-unset' }; Write-Output ('pending=[' + $env:CLOWDER_CHECK_PENDING + '] state=[' + $env:CLOWDER_CHECK_STATE + ']'); exit 0"
	} else {
		script = "if [ -n \"$CLOWDER_SCHEDULE_DRY_RUN\" ]; then printf 'dry-set' > '" + marker + "'; else printf 'dry-unset' > '" + marker + "'; fi; printf 'pending=[%s] state=[%s]\\n' \"$CLOWDER_CHECK_PENDING\" \"$CLOWDER_CHECK_STATE\"; exit 0"
	}

	reqBody := map[string]any{
		"name":            "trial-http",
		"checkCmd":        script,
		"checkTimeoutSec": 10,
		"projectPaths":    []string{wd},
	}
	raw, _ := json.Marshal(reqBody)
	resp, err := http.Post(ts.URL+"/api/v1/schedules/test-check", "application/json", strings.NewReader(string(raw)))
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 from test-check, got %d", resp.StatusCode)
	}
	var res struct {
		Status string `json:"status"`
		Stdout string `json:"stdout"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&res); err != nil {
		t.Fatal(err)
	}
	if res.Status != "matched" {
		t.Fatalf("expected matched trial check, got %+v", res)
	}
	rawMarker, err := os.ReadFile(marker)
	if err != nil {
		t.Fatalf("read dry marker: %v", err)
	}
	if strings.TrimSpace(string(rawMarker)) != "dry-set" {
		t.Fatalf("test-check must pass CLOWDER_SCHEDULE_DRY_RUN=1, marker=%q", string(rawMarker))
	}
	if !strings.Contains(res.Stdout, "pending=[]") {
		t.Fatalf("test-check must not pass CLOWDER_CHECK_PENDING, stdout=%q", res.Stdout)
	}
	// A trial for an unsaved draft must not create any schedule-check state file.
	entries, _ := os.ReadDir(filepath.Join(dir, "schedule-checks"))
	if len(entries) != 0 {
		t.Fatalf("trial check must not write state files, got %v", entries)
	}
}
