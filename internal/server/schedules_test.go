package server

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	goruntime "runtime"
	"testing"

	"github.com/meow-club/clowder-ai-air/internal/engine"
	"github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/scheduler"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

func TestSchedulesCRUDAndRunNow(t *testing.T) {
	dir := t.TempDir()
	dbPath := filepath.Join(dir, "clowder.db")

	st, err := store.Open(dbPath)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = st.Close() })

	if _, err := st.CreateAgent(context.Background(), store.Agent{
		ID:          "mock",
		Name:        "mock",
		DisplayName: "MockCat",
		Adapter:     "mock",
		Available:   true,
	}); err != nil {
		t.Fatal(err)
	}

	reg := runtime.NewDefaultRegistry()
	eng := engine.New(st, reg)
	srv := New(st, eng, reg)
	t.Cleanup(func() { _ = srv.Close() })
	ts := httptest.NewServer(srv.Handler())
	t.Cleanup(ts.Close)

	// Invalid cron rejected
	badReq, _ := http.NewRequest(http.MethodPost, ts.URL+"/api/v1/schedules", bytes.NewBufferString(`{"name":"bad","cronExpr":"99 * * * *","prompt":"hi"}`))
	badResp, err := http.DefaultClient.Do(badReq)
	if err != nil {
		t.Fatal(err)
	}
	badResp.Body.Close()
	if badResp.StatusCode != http.StatusBadRequest {
		t.Fatalf("expected 400 on bad cron, got %d", badResp.StatusCode)
	}

	// Create valid schedule
	createBody := `{"name":"每日测试","cronExpr":"0 3 * * *","timezone":"Asia/Shanghai","prompt":"跑一遍测试","agentIds":["mock"],"topicMode":"reuse","freshSession":true}`
	resp, err := http.Post(ts.URL+"/api/v1/schedules", "application/json", bytes.NewBufferString(createBody))
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusCreated {
		t.Fatalf("expected 201, got %d", resp.StatusCode)
	}
	var created store.Schedule
	if err := json.NewDecoder(resp.Body).Decode(&created); err != nil {
		t.Fatal(err)
	}
	if created.ID == "" || created.NextRunAt == nil || !created.Enabled {
		t.Fatalf("unexpected created schedule: %+v", created)
	}

	// List schedules
	listResp, err := http.Get(ts.URL + "/api/v1/schedules")
	if err != nil {
		t.Fatal(err)
	}
	defer listResp.Body.Close()
	var listPayload struct {
		Schedules []store.Schedule `json:"schedules"`
	}
	if err := json.NewDecoder(listResp.Body).Decode(&listPayload); err != nil {
		t.Fatal(err)
	}
	if len(listPayload.Schedules) != 1 || listPayload.Schedules[0].ID != created.ID {
		t.Fatalf("unexpected list: %+v", listPayload.Schedules)
	}

	// Patch schedule (pause)
	patchReq, _ := http.NewRequest(http.MethodPatch, ts.URL+"/api/v1/schedules/"+created.ID, bytes.NewBufferString(`{"enabled":false}`))
	patchResp, err := http.DefaultClient.Do(patchReq)
	if err != nil {
		t.Fatal(err)
	}
	var patched store.Schedule
	_ = json.NewDecoder(patchResp.Body).Decode(&patched)
	patchResp.Body.Close()
	if patched.Enabled || patched.NextRunAt != nil {
		t.Fatalf("expected paused schedule with nil NextRunAt, got %+v", patched)
	}

	// Run now
	runResp, err := http.Post(ts.URL+"/api/v1/schedules/"+created.ID+"/run", "application/json", nil)
	if err != nil {
		t.Fatal(err)
	}
	var runPayload struct {
		TopicID   string `json:"topicId"`
		MessageID string `json:"messageId"`
	}
	_ = json.NewDecoder(runResp.Body).Decode(&runPayload)
	runResp.Body.Close()
	if runResp.StatusCode != http.StatusOK || runPayload.TopicID == "" || runPayload.MessageID == "" {
		t.Fatalf("unexpected RunNow response %d %+v", runResp.StatusCode, runPayload)
	}
	eng.Wait()

	// Runs history
	runsResp, err := http.Get(ts.URL + "/api/v1/schedules/" + created.ID + "/runs")
	if err != nil {
		t.Fatal(err)
	}
	var runsPayload struct {
		Runs []store.ScheduleRunSummary `json:"runs"`
	}
	_ = json.NewDecoder(runsResp.Body).Decode(&runsPayload)
	runsResp.Body.Close()
	if len(runsPayload.Runs) != 1 || runsPayload.Runs[0].TopicID != runPayload.TopicID {
		t.Fatalf("unexpected runs: %+v", runsPayload.Runs)
	}

	// Delete
	delReq, _ := http.NewRequest(http.MethodDelete, ts.URL+"/api/v1/schedules/"+created.ID, nil)
	delResp, err := http.DefaultClient.Do(delReq)
	if err != nil {
		t.Fatal(err)
	}
	delResp.Body.Close()
	if delResp.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 on delete, got %d", delResp.StatusCode)
	}
}

func TestScheduleCheckAPIAndTestEndpoint(t *testing.T) {
	dir := t.TempDir()
	st, err := store.Open(filepath.Join(dir, "clowder.db"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = st.Close() })

	if _, err := st.CreateAgent(context.Background(), store.Agent{
		ID:          "mock",
		Name:        "mock",
		DisplayName: "MockCat",
		Adapter:     "mock",
		Available:   true,
	}); err != nil {
		t.Fatal(err)
	}

	reg := runtime.NewDefaultRegistry()
	eng := engine.New(st, reg)
	srv := New(st, eng, reg)
	t.Cleanup(func() { _ = srv.Close() })
	ts := httptest.NewServer(srv.Handler())
	t.Cleanup(ts.Close)

	skipCmd := "exit 1"
	matchCmd := "printf 'found issue\\n'"
	if goruntime.GOOS == "windows" {
		matchCmd = "Write-Output 'found issue'"
	}

	// 1. Draft test-check without saving schedule
	draftResp, err := http.Post(ts.URL+"/api/v1/schedules/test-check", "application/json",
		bytes.NewBufferString(`{"checkCmd":"`+matchCmd+`","checkTimeoutSec":10}`))
	if err != nil {
		t.Fatal(err)
	}
	var draftRes scheduler.CheckResult
	_ = json.NewDecoder(draftResp.Body).Decode(&draftRes)
	draftResp.Body.Close()
	if draftResp.StatusCode != http.StatusOK || draftRes.Status != scheduler.CheckStatusMatched || draftRes.Stdout != "found issue" {
		t.Fatalf("unexpected draft test-check: %d %+v", draftResp.StatusCode, draftRes)
	}

	// 2. Create schedule with checkCmd=exit 1
	createResp, err := http.Post(ts.URL+"/api/v1/schedules", "application/json",
		bytes.NewBufferString(`{"name":"巡检","cronExpr":"*/5 * * * *","prompt":"处理告警","checkCmd":"`+skipCmd+`","checkTimeoutSec":15,"agentIds":["mock"]}`))
	if err != nil {
		t.Fatal(err)
	}
	var created store.Schedule
	_ = json.NewDecoder(createResp.Body).Decode(&created)
	createResp.Body.Close()
	if createResp.StatusCode != http.StatusCreated || created.CheckCmd != skipCmd || created.CheckTimeoutSec != 15 {
		t.Fatalf("unexpected created conditional schedule: %d %+v", createResp.StatusCode, created)
	}

	// 3. Test saved schedule check
	testResp, err := http.Post(ts.URL+"/api/v1/schedules/"+created.ID+"/test-check", "application/json", nil)
	if err != nil {
		t.Fatal(err)
	}
	var testRes scheduler.CheckResult
	_ = json.NewDecoder(testResp.Body).Decode(&testRes)
	testResp.Body.Close()
	if testResp.StatusCode != http.StatusOK || testRes.Status != scheduler.CheckStatusSkipped || testRes.ExitCode != 1 {
		t.Fatalf("unexpected saved test-check: %d %+v", testResp.StatusCode, testRes)
	}

	// 4. Run now respects check -> triggered=false
	runResp, err := http.Post(ts.URL+"/api/v1/schedules/"+created.ID+"/run", "application/json", nil)
	if err != nil {
		t.Fatal(err)
	}
	var runPayload struct {
		Triggered   bool                   `json:"triggered"`
		TopicID     string                 `json:"topicId"`
		CheckResult *scheduler.CheckResult `json:"checkResult"`
	}
	_ = json.NewDecoder(runResp.Body).Decode(&runPayload)
	runResp.Body.Close()
	if runResp.StatusCode != http.StatusOK || runPayload.Triggered || runPayload.TopicID != "" {
		t.Fatalf("expected skipped run without topic, got %d %+v", runResp.StatusCode, runPayload)
	}

	// 5. Run now with skipCheck=true forces wake
	forceResp, err := http.Post(ts.URL+"/api/v1/schedules/"+created.ID+"/run", "application/json",
		bytes.NewBufferString(`{"skipCheck":true}`))
	if err != nil {
		t.Fatal(err)
	}
	var forcePayload struct {
		Triggered bool   `json:"triggered"`
		TopicID   string `json:"topicId"`
	}
	_ = json.NewDecoder(forceResp.Body).Decode(&forcePayload)
	forceResp.Body.Close()
	if forceResp.StatusCode != http.StatusOK || !forcePayload.Triggered || forcePayload.TopicID == "" {
		t.Fatalf("expected forced run to trigger, got %d %+v", forceResp.StatusCode, forcePayload)
	}
	eng.Wait()

	// 6. Clearing checkCmd resets lastCheckStatus
	clearReq, _ := http.NewRequest(http.MethodPatch, ts.URL+"/api/v1/schedules/"+created.ID, bytes.NewBufferString(`{"checkCmd":""}`))
	clearResp, err := http.DefaultClient.Do(clearReq)
	if err != nil {
		t.Fatal(err)
	}
	var cleared store.Schedule
	_ = json.NewDecoder(clearResp.Body).Decode(&cleared)
	clearResp.Body.Close()
	if cleared.CheckCmd != "" || cleared.LastCheckStatus != "" {
		t.Fatalf("expected cleared checkCmd and status, got %+v", cleared)
	}
}
