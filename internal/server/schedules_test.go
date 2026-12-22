package server

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	goruntime "runtime"
	"strings"
	"testing"
	"time"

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

	t.Run("impossible date", func(t *testing.T) {
		resp, err := http.Post(ts.URL+"/api/v1/schedules", "application/json", strings.NewReader(`{"name":"bad","cronExpr":"0 0 31 2 *","prompt":"hi"}`))
		if err != nil {
			t.Fatal(err)
		}
		defer resp.Body.Close()
		body, err := io.ReadAll(resp.Body)
		if err != nil {
			t.Fatal(err)
		}
		if resp.StatusCode != http.StatusBadRequest || !strings.Contains(string(body), "未来 5 年内没有可触发的时间") || strings.Contains(string(body), "context deadline exceeded") {
			t.Fatalf("got %d: %s", resp.StatusCode, body)
		}
	})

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

func TestScheduleTimezoneAndReuseTopicValidation(t *testing.T) {
	dir := t.TempDir()
	st, err := store.Open(filepath.Join(dir, "clowder.db"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = st.Close() })

	ctx := context.Background()
	if _, err := st.CreateAgent(ctx, store.Agent{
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

	// 1. POST rejects invalid timezones (both enabled=true and enabled=false)
	for _, tc := range []struct {
		name string
		body string
	}{
		{"Mars/Phobos", `{"name":"tz-bad","cronExpr":"0 3 * * *","timezone":"Mars/Phobos","prompt":"p","agentIds":["mock"]}`},
		{"UTC+8", `{"name":"tz-offset","cronExpr":"0 3 * * *","timezone":"UTC+8","prompt":"p","agentIds":["mock"]}`},
		{"Local", `{"name":"tz-local","cronExpr":"0 3 * * *","timezone":"Local","prompt":"p","agentIds":["mock"]}`},
		{"disabled-invalid", `{"name":"tz-bad-off","cronExpr":"0 3 * * *","timezone":"Mars/Phobos","prompt":"p","enabled":false,"agentIds":["mock"]}`},
	} {
		resp, err := http.Post(ts.URL+"/api/v1/schedules", "application/json", bytes.NewBufferString(tc.body))
		if err != nil {
			t.Fatalf("%s: %v", tc.name, err)
		}
		raw, _ := io.ReadAll(resp.Body)
		resp.Body.Close()
		if resp.StatusCode != http.StatusBadRequest {
			t.Fatalf("%s: expected 400, got %d body=%s", tc.name, resp.StatusCode, string(raw))
		}
		if !strings.Contains(string(raw), "时区") {
			t.Fatalf("%s: expected timezone error message, got %s", tc.name, string(raw))
		}
	}

	// 2. POST accepts valid IANA timezones (UTC, Asia/Shanghai, empty -> Asia/Shanghai)
	createUTC, err := http.Post(ts.URL+"/api/v1/schedules", "application/json",
		bytes.NewBufferString(`{"name":"tz-utc","cronExpr":"0 3 * * *","timezone":"UTC","prompt":"p","agentIds":["mock"]}`))
	if err != nil {
		t.Fatal(err)
	}
	var schedUTC store.Schedule
	_ = json.NewDecoder(createUTC.Body).Decode(&schedUTC)
	createUTC.Body.Close()
	if createUTC.StatusCode != http.StatusCreated || schedUTC.Timezone != "UTC" || schedUTC.NextRunAt == nil || schedUTC.NextRunAt.UTC().Hour() != 3 {
		t.Fatalf("unexpected UTC schedule: status=%d sched=%+v", createUTC.StatusCode, schedUTC)
	}

	createDefault, err := http.Post(ts.URL+"/api/v1/schedules", "application/json",
		bytes.NewBufferString(`{"name":"tz-default","cronExpr":"0 3 * * *","timezone":"","prompt":"p","agentIds":["mock"]}`))
	if err != nil {
		t.Fatal(err)
	}
	var schedDefault store.Schedule
	_ = json.NewDecoder(createDefault.Body).Decode(&schedDefault)
	createDefault.Body.Close()
	if createDefault.StatusCode != http.StatusCreated || schedDefault.Timezone != "Asia/Shanghai" || schedDefault.NextRunAt == nil || schedDefault.NextRunAt.UTC().Hour() != 19 {
		t.Fatalf("unexpected default timezone schedule: status=%d sched=%+v", createDefault.StatusCode, schedDefault)
	}

	// 3. PATCH rejects invalid timezones (enabled=true and enabled=false)
	for _, body := range []string{
		`{"timezone":"Mars/Phobos"}`,
		`{"timezone":"UTC+8","enabled":false}`,
		`{"timezone":"Local","enabled":false}`,
	} {
		req, _ := http.NewRequest(http.MethodPatch, ts.URL+"/api/v1/schedules/"+schedUTC.ID, bytes.NewBufferString(body))
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		raw, _ := io.ReadAll(resp.Body)
		resp.Body.Close()
		if resp.StatusCode != http.StatusBadRequest {
			t.Fatalf("PATCH %s: expected 400, got %d body=%s", body, resp.StatusCode, string(raw))
		}
	}
	// Disable first, then PATCH invalid timezone while already disabled -> still 400
	pauseReq, _ := http.NewRequest(http.MethodPatch, ts.URL+"/api/v1/schedules/"+schedUTC.ID, bytes.NewBufferString(`{"enabled":false}`))
	pauseResp, err := http.DefaultClient.Do(pauseReq)
	if err != nil {
		t.Fatal(err)
	}
	pauseResp.Body.Close()
	if pauseResp.StatusCode != http.StatusOK {
		t.Fatalf("pause expected 200, got %d", pauseResp.StatusCode)
	}
	badPausedReq, _ := http.NewRequest(http.MethodPatch, ts.URL+"/api/v1/schedules/"+schedUTC.ID, bytes.NewBufferString(`{"timezone":"Mars/Phobos"}`))
	badPausedResp, err := http.DefaultClient.Do(badPausedReq)
	if err != nil {
		t.Fatal(err)
	}
	badPausedResp.Body.Close()
	if badPausedResp.StatusCode != http.StatusBadRequest {
		t.Fatalf("PATCH invalid tz on disabled schedule: expected 400, got %d", badPausedResp.StatusCode)
	}

	// 4. POST with topicMode=reuse and non-existent topicId -> 400
	missingTopicResp, err := http.Post(ts.URL+"/api/v1/schedules", "application/json",
		bytes.NewBufferString(`{"name":"reuse-missing","cronExpr":"0 3 * * *","prompt":"p","agentIds":["mock"],"topicMode":"reuse","topicId":"does-not-exist"}`))
	if err != nil {
		t.Fatal(err)
	}
	missingRaw, _ := io.ReadAll(missingTopicResp.Body)
	missingTopicResp.Body.Close()
	if missingTopicResp.StatusCode != http.StatusBadRequest || !strings.Contains(string(missingRaw), "does-not-exist") {
		t.Fatalf("expected 400 citing missing topicId, got %d body=%s", missingTopicResp.StatusCode, string(missingRaw))
	}

	// 5. PATCH with topicMode=reuse and non-existent topicId -> 400
	patchMissingReq, _ := http.NewRequest(http.MethodPatch, ts.URL+"/api/v1/schedules/"+schedUTC.ID,
		bytes.NewBufferString(`{"topicMode":"reuse","topicId":"does-not-exist"}`))
	patchMissingResp, err := http.DefaultClient.Do(patchMissingReq)
	if err != nil {
		t.Fatal(err)
	}
	patchMissingResp.Body.Close()
	if patchMissingResp.StatusCode != http.StatusBadRequest {
		t.Fatalf("expected 400 on PATCH missing reuse topicId, got %d", patchMissingResp.StatusCode)
	}

	// 6. POST with topicMode=reuse and empty topicId -> 201 and RunNow auto-creates & binds topic
	autoResp, err := http.Post(ts.URL+"/api/v1/schedules", "application/json",
		bytes.NewBufferString(`{"name":"reuse-auto","cronExpr":"0 3 * * *","prompt":"p","agentIds":["mock"],"topicMode":"reuse","topicId":""}`))
	if err != nil {
		t.Fatal(err)
	}
	var autoSched store.Schedule
	_ = json.NewDecoder(autoResp.Body).Decode(&autoSched)
	autoResp.Body.Close()
	if autoResp.StatusCode != http.StatusCreated || autoSched.TopicID != "" {
		t.Fatalf("expected 201 with empty topicId, got %d %+v", autoResp.StatusCode, autoSched)
	}
	runAutoResp, err := http.Post(ts.URL+"/api/v1/schedules/"+autoSched.ID+"/run", "application/json", nil)
	if err != nil {
		t.Fatal(err)
	}
	var runAutoPayload struct {
		TopicID string `json:"topicId"`
	}
	_ = json.NewDecoder(runAutoResp.Body).Decode(&runAutoPayload)
	runAutoResp.Body.Close()
	if runAutoResp.StatusCode != http.StatusOK || runAutoPayload.TopicID == "" {
		t.Fatalf("expected auto-created topic on RunNow, got %d %+v", runAutoResp.StatusCode, runAutoPayload)
	}
	eng.Wait()

	// 7. Deleting the bound topic makes subsequent RunNow fail with 400 and create no new topic
	if err := st.DeleteTopic(ctx, runAutoPayload.TopicID); err != nil {
		t.Fatal(err)
	}
	topicsBefore, _ := st.ListTopics(ctx)
	runDeletedResp, err := http.Post(ts.URL+"/api/v1/schedules/"+autoSched.ID+"/run", "application/json", nil)
	if err != nil {
		t.Fatal(err)
	}
	runDeletedRaw, _ := io.ReadAll(runDeletedResp.Body)
	runDeletedResp.Body.Close()
	if runDeletedResp.StatusCode != http.StatusBadRequest {
		t.Fatalf("expected 400 when bound reuse topic was deleted, got %d body=%s", runDeletedResp.StatusCode, string(runDeletedRaw))
	}
	topicsAfter, _ := st.ListTopics(ctx)
	if len(topicsAfter) != len(topicsBefore) {
		t.Fatalf("expected no new topic created after deleted reuse topic failure (before=%d after=%d)", len(topicsBefore), len(topicsAfter))
	}
	gotAuto, err := st.GetSchedule(ctx, autoSched.ID)
	if err != nil {
		t.Fatal(err)
	}
	if gotAuto.LastStatus != "error" || !strings.Contains(gotAuto.LastError, "不存在") {
		t.Fatalf("expected lastStatus=error with guidance, got %+v", gotAuto)
	}

	// Clearing topicId via PATCH is allowed and restores auto-creation
	clearTopicReq, _ := http.NewRequest(http.MethodPatch, ts.URL+"/api/v1/schedules/"+autoSched.ID, bytes.NewBufferString(`{"topicId":""}`))
	clearTopicResp, err := http.DefaultClient.Do(clearTopicReq)
	if err != nil {
		t.Fatal(err)
	}
	clearTopicResp.Body.Close()
	if clearTopicResp.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 clearing deleted topicId, got %d", clearTopicResp.StatusCode)
	}
}

func TestScheduleProjectPathsValidationAndMissingDirRun(t *testing.T) {
	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("USERPROFILE", home)

	st, err := store.Open(filepath.Join(t.TempDir(), "clowder.db"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = st.Close() })

	ctx := context.Background()
	if _, err := st.CreateAgent(ctx, store.Agent{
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

	validDir := filepath.Join(home, "proj-valid")
	if err := os.MkdirAll(validDir, 0o755); err != nil {
		t.Fatal(err)
	}
	ephemeralDir := filepath.Join(t.TempDir(), "proj-ephemeral")
	if err := os.MkdirAll(ephemeralDir, 0o755); err != nil {
		t.Fatal(err)
	}
	missingDir := filepath.Join(t.TempDir(), "no-such-dir-xyz")
	regularFile := filepath.Join(t.TempDir(), "plain.txt")
	if err := os.WriteFile(regularFile, []byte("not a dir"), 0o644); err != nil {
		t.Fatal(err)
	}

	postJSON := func(path string, payload map[string]any) (int, []byte) {
		t.Helper()
		b, _ := json.Marshal(payload)
		resp, err := http.Post(ts.URL+path, "application/json", bytes.NewReader(b))
		if err != nil {
			t.Fatal(err)
		}
		defer resp.Body.Close()
		raw, _ := io.ReadAll(resp.Body)
		return resp.StatusCode, raw
	}
	patchJSON := func(path string, payload map[string]any) (int, []byte) {
		t.Helper()
		b, _ := json.Marshal(payload)
		req, _ := http.NewRequest(http.MethodPatch, ts.URL+path, bytes.NewReader(b))
		req.Header.Set("Content-Type", "application/json")
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		defer resp.Body.Close()
		raw, _ := io.ReadAll(resp.Body)
		return resp.StatusCode, raw
	}

	// 1. POST /api/v1/schedules rejects non-existent dir, file, and mixed [valid, missing].
	for _, tc := range []struct {
		name  string
		paths []string
		want  string
	}{
		{"missing", []string{missingDir}, "不存在"},
		{"file", []string{regularFile}, "不是文件夹"},
		{"mixed", []string{validDir, missingDir}, "不存在"},
	} {
		code, raw := postJSON("/api/v1/schedules", map[string]any{
			"name":         "bad-" + tc.name,
			"cronExpr":     "0 9 * * *",
			"prompt":       "do it",
			"agentIds":     []string{"mock"},
			"projectPaths": tc.paths,
		})
		if code != http.StatusBadRequest || !strings.Contains(string(raw), tc.want) {
			t.Fatalf("%s: expected 400 containing %q, got %d body=%s", tc.name, tc.want, code, string(raw))
		}
	}

	// 2. POST /api/v1/schedules/test-check rejects non-existent projectPaths with 400.
	tcCode, tcRaw := postJSON("/api/v1/schedules/test-check", map[string]any{
		"checkCmd":     "exit 0",
		"projectPaths": []string{missingDir},
	})
	if tcCode != http.StatusBadRequest || !strings.Contains(string(tcRaw), "不存在") {
		t.Fatalf("draft test-check missing dir: expected 400, got %d body=%s", tcCode, string(tcRaw))
	}

	// 3. POST /api/v1/schedules accepts ~ expansion, trims blanks, and deduplicates.
	okCmd := "pwd"
	if goruntime.GOOS == "windows" {
		okCmd = "(Get-Location).Path"
	}
	createCode, createRaw := postJSON("/api/v1/schedules", map[string]any{
		"name":         "ephemeral-sched",
		"cronExpr":     "0 9 * * *",
		"prompt":       "do it",
		"checkCmd":     okCmd,
		"agentIds":     []string{"mock"},
		"topicMode":    "new",
		"projectPaths": []string{"  ", "~/proj-valid", validDir + string(filepath.Separator), ephemeralDir},
	})
	if createCode != http.StatusCreated {
		t.Fatalf("expected 201 for valid projectPaths, got %d body=%s", createCode, string(createRaw))
	}
	var created store.Schedule
	if err := json.Unmarshal(createRaw, &created); err != nil {
		t.Fatal(err)
	}
	if len(created.ProjectPaths) != 2 || created.ProjectPaths[0] != validDir || created.ProjectPaths[1] != ephemeralDir {
		t.Fatalf("expected cleaned deduplicated projectPaths [%q %q], got %+v", validDir, ephemeralDir, created.ProjectPaths)
	}

	// 4. PATCH /api/v1/schedules/{id} rejects non-existent projectPaths with 400.
	pCode, pRaw := patchJSON("/api/v1/schedules/"+created.ID, map[string]any{
		"projectPaths": []string{missingDir},
	})
	if pCode != http.StatusBadRequest || !strings.Contains(string(pRaw), "不存在") {
		t.Fatalf("PATCH missing dir: expected 400, got %d body=%s", pCode, string(pRaw))
	}

	// 5. Delete ephemeralDir AFTER creation -> test-check, run, and skipCheck=true must all intercept.
	if err := os.RemoveAll(ephemeralDir); err != nil {
		t.Fatal(err)
	}

	// 5a. Saved test-check without body returns structured CheckStatusError without falling back to home.
	savedTestCode, savedTestRaw := postJSON("/api/v1/schedules/"+created.ID+"/test-check", map[string]any{})
	var savedTestRes scheduler.CheckResult
	_ = json.Unmarshal(savedTestRaw, &savedTestRes)
	if savedTestCode != http.StatusOK || savedTestRes.Status != scheduler.CheckStatusError || savedTestRes.WorkingDir != "" || !strings.Contains(savedTestRes.Summary, ephemeralDir) {
		t.Fatalf("expected saved test-check error without workingDir, got %d %+v", savedTestCode, savedTestRes)
	}

	// 5b. RunNow fails with 400, creates no topic, and persists lastStatus=error + lastError + lastCheckStatus=error.
	runCode, runRaw := postJSON("/api/v1/schedules/"+created.ID+"/run", map[string]any{})
	var runErr struct {
		Error string `json:"error"`
	}
	if err := json.Unmarshal(runRaw, &runErr); err != nil {
		t.Fatal(err)
	}
	if runCode != http.StatusBadRequest || !strings.Contains(runErr.Error, ephemeralDir) {
		t.Fatalf("expected 400 on RunNow after dir deleted, got %d body=%s", runCode, string(runRaw))
	}
	runSkipCode, _ := postJSON("/api/v1/schedules/"+created.ID+"/run", map[string]any{"skipCheck": true})
	if runSkipCode != http.StatusBadRequest {
		t.Fatalf("expected 400 on RunNow(skipCheck=true) after dir deleted, got %d", runSkipCode)
	}
	topics, _ := st.ListTopics(ctx)
	if len(topics) != 0 {
		t.Fatalf("expected 0 topics created after missing dir run, got %d", len(topics))
	}
	afterRun, err := st.GetSchedule(ctx, created.ID)
	if err != nil {
		t.Fatal(err)
	}
	if afterRun.LastStatus != "error" || !strings.Contains(afterRun.LastError, ephemeralDir) || afterRun.LastCheckStatus != scheduler.CheckStatusError {
		t.Fatalf("expected persisted error state on schedule, got %+v", afterRun)
	}

	// 5c. Pausing a schedule with a deleted dir is allowed, re-enabling without fixing is rejected, clearing paths succeeds.
	if code, raw := patchJSON("/api/v1/schedules/"+created.ID, map[string]any{"enabled": false}); code != http.StatusOK {
		t.Fatalf("expected 200 pausing schedule with deleted dir, got %d body=%s", code, string(raw))
	}
	if code, raw := patchJSON("/api/v1/schedules/"+created.ID, map[string]any{"enabled": true}); code != http.StatusBadRequest {
		t.Fatalf("expected 400 re-enabling schedule with deleted dir, got %d body=%s", code, string(raw))
	}
	if code, raw := patchJSON("/api/v1/schedules/"+created.ID, map[string]any{"projectPaths": []string{}, "enabled": true}); code != http.StatusOK {
		t.Fatalf("expected 200 after clearing deleted projectPaths, got %d body=%s", code, string(raw))
	}
}

func TestSchedulePreviewEndpoint(t *testing.T) {
	dir := t.TempDir()
	st, err := store.Open(filepath.Join(dir, "clowder.db"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = st.Close() })

	reg := runtime.NewDefaultRegistry()
	eng := engine.New(st, reg)
	srv := New(st, eng, reg)
	t.Cleanup(func() { _ = srv.Close() })
	ts := httptest.NewServer(srv.Handler())
	t.Cleanup(ts.Close)

	postPreview := func(body string) (int, []byte) {
		t.Helper()
		resp, err := http.Post(ts.URL+"/api/v1/schedules/preview", "application/json", strings.NewReader(body))
		if err != nil {
			t.Fatal(err)
		}
		defer resp.Body.Close()
		raw, err := io.ReadAll(resp.Body)
		if err != nil {
			t.Fatal(err)
		}
		return resp.StatusCode, raw
	}

	t.Run("valid 3 runs with offset", func(t *testing.T) {
		code, raw := postPreview(`{"cronExpr":"0 9 * * 1-5","timezone":"Asia/Shanghai"}`)
		if code != http.StatusOK {
			t.Fatalf("expected 200, got %d: %s", code, raw)
		}
		var out struct {
			Timezone string   `json:"timezone"`
			NextRuns []string `json:"nextRuns"`
		}
		if err := json.Unmarshal(raw, &out); err != nil {
			t.Fatal(err)
		}
		if out.Timezone != "Asia/Shanghai" || len(out.NextRuns) != 3 {
			t.Fatalf("unexpected response: %+v", out)
		}
		var prev time.Time
		for i, s := range out.NextRuns {
			if !strings.HasSuffix(s, "+08:00") {
				t.Fatalf("run[%d] expected +08:00 offset, got %q", i, s)
			}
			parsed, err := time.Parse(time.RFC3339, s)
			if err != nil {
				t.Fatalf("invalid RFC3339 %q: %v", s, err)
			}
			if !prev.IsZero() && !parsed.After(prev) {
				t.Fatalf("runs not strictly increasing: %v then %v", prev, parsed)
			}
			prev = parsed
		}
	})

	t.Run("empty timezone rejected without fallback", func(t *testing.T) {
		code, raw := postPreview(`{"cronExpr":"0 3 * * *","timezone":"   "}`)
		if code != http.StatusBadRequest || !strings.Contains(string(raw), `"code":"timezone_empty"`) {
			t.Fatalf("expected 400 timezone_empty, got %d: %s", code, raw)
		}
	})

	t.Run("invalid timezone rejected", func(t *testing.T) {
		code, raw := postPreview(`{"cronExpr":"0 3 * * *","timezone":"Mars/Phobos"}`)
		if code != http.StatusBadRequest || !strings.Contains(string(raw), `"code":"timezone_invalid"`) {
			t.Fatalf("expected 400 timezone_invalid, got %d: %s", code, raw)
		}
	})

	t.Run("invalid cron rejected", func(t *testing.T) {
		code, raw := postPreview(`{"cronExpr":"99 * * * *","timezone":"UTC"}`)
		if code != http.StatusBadRequest || !strings.Contains(string(raw), `"code":"cron_invalid"`) {
			t.Fatalf("expected 400 cron_invalid, got %d: %s", code, raw)
		}
	})

	t.Run("impossible date returns ErrNoNextRun message", func(t *testing.T) {
		code, raw := postPreview(`{"cronExpr":"0 0 31 2 *","timezone":"UTC"}`)
		if code != http.StatusBadRequest || !strings.Contains(string(raw), `"code":"no_next_run"`) {
			t.Fatalf("expected 400 no_next_run, got %d: %s", code, raw)
		}
	})

	t.Run("DST timezone converges", func(t *testing.T) {
		code, raw := postPreview(`{"cronExpr":"0 3 * * *","timezone":"America/New_York"}`)
		if code != http.StatusOK {
			t.Fatalf("expected 200 for NY DST tz, got %d: %s", code, raw)
		}
		var out struct {
			Timezone string   `json:"timezone"`
			NextRuns []string `json:"nextRuns"`
		}
		if err := json.Unmarshal(raw, &out); err != nil {
			t.Fatal(err)
		}
		if out.Timezone != "America/New_York" || len(out.NextRuns) != 3 {
			t.Fatalf("unexpected NY response: %+v", out)
		}
	})
}
