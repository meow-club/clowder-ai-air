package server

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/cliupdate"
)

func TestServerCLIUpdateEndpointsAndWorkingGuard(t *testing.T) {
	srv := newUpdateTestServer(t)

	// Inject lightweight mock specs so HTTP tests run hermetically without hitting real registries.
	srv.cliUpdateMgr = cliupdate.NewManager(cliupdate.Options{
		Specs: []cliupdate.Spec{
			{ID: "qa-missing", Label: "QA Missing CLI", Binary: "qa-missing-bin", InstallHint: "qa-missing-bin"},
			{ID: "qa-working", Label: "QA Working CLI", Binary: "qa-working-bin", InstallHint: "qa-working-bin"},
		},
		WorkingTopicsFn: srv.workingTopicsByAdapter,
		OnChange:        srv.publishCLIUpdateState,
	})
	srv.cliWorkingTopicsOverride = func(context.Context) map[string][]cliupdate.WorkingTopicRef {
		return map[string][]cliupdate.WorkingTopicRef{
			"qa-working": {{TopicID: "tp_work", Title: "正在跑的实验", AgentID: "qa-working", AgentName: "砚砚"}},
		}
	}

	// 1. Default auto-check should be enabled.
	rec := httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/v1/cli-updates", nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("GET /api/v1/cli-updates status=%d body=%s", rec.Code, rec.Body.String())
	}
	var snap cliUpdateSnapshotResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &snap); err != nil {
		t.Fatal(err)
	}
	if !snap.AutoCheck {
		t.Fatalf("expected autoCheck=true by default")
	}
	if len(snap.CLIs) != 2 {
		t.Fatalf("expected 2 CLIs, got %d", len(snap.CLIs))
	}

	// 2. Toggle auto-check off and verify persistence.
	rec = httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodPut, "/api/v1/cli-updates/auto-check", strings.NewReader(`{"enabled":false}`))
	srv.Handler().ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("PUT auto-check status=%d body=%s", rec.Code, rec.Body.String())
	}
	enabled, err := srv.cliUpdateAutoCheckEnabled(context.Background())
	if err != nil || enabled {
		t.Fatalf("expected autoCheck=false after PUT, got %v err=%v", enabled, err)
	}

	// 3. Upgrade working CLI without force -> 409 Conflict with workingTopics.
	rec = httptest.NewRecorder()
	req = httptest.NewRequest(http.MethodPost, "/api/v1/cli-updates/qa-working/upgrade", strings.NewReader(`{}`))
	srv.Handler().ServeHTTP(rec, req)
	if rec.Code != http.StatusConflict {
		t.Fatalf("expected 409 Conflict for working CLI, got %d body=%s", rec.Code, rec.Body.String())
	}
	var conflict struct {
		Code          string                      `json:"code"`
		WorkingTopics []cliupdate.WorkingTopicRef `json:"workingTopics"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &conflict); err != nil {
		t.Fatal(err)
	}
	if conflict.Code != "working_topics" || len(conflict.WorkingTopics) != 1 || conflict.WorkingTopics[0].TopicID != "tp_work" {
		t.Fatalf("unexpected conflict payload: %+v", conflict)
	}

	// 4. Upgrade working CLI with force=true -> 202 Accepted.
	rec = httptest.NewRecorder()
	req = httptest.NewRequest(http.MethodPost, "/api/v1/cli-updates/qa-working/upgrade", strings.NewReader(`{"force":true}`))
	srv.Handler().ServeHTTP(rec, req)
	if rec.Code != http.StatusAccepted {
		t.Fatalf("expected 202 Accepted for forced upgrade, got %d body=%s", rec.Code, rec.Body.String())
	}

	// 5. Upgrade all -> 202 Accepted.
	rec = httptest.NewRecorder()
	req = httptest.NewRequest(http.MethodPost, "/api/v1/cli-updates/upgrade-all", strings.NewReader(`{}`))
	srv.Handler().ServeHTTP(rec, req)
	if rec.Code != http.StatusAccepted {
		t.Fatalf("expected 202 Accepted for upgrade-all, got %d body=%s", rec.Code, rec.Body.String())
	}

	// 6. Install unknown CLI -> 404 Not Found.
	rec = httptest.NewRecorder()
	req = httptest.NewRequest(http.MethodPost, "/api/v1/cli-updates/nonexistent/install", strings.NewReader(`{}`))
	srv.Handler().ServeHTTP(rec, req)
	if rec.Code != http.StatusNotFound {
		t.Fatalf("expected 404 for unknown CLI install, got %d body=%s", rec.Code, rec.Body.String())
	}

	// 7. Install manual-only CLI -> 400 Bad Request with readable error.
	rec = httptest.NewRecorder()
	req = httptest.NewRequest(http.MethodPost, "/api/v1/cli-updates/qa-missing/install", strings.NewReader(`{}`))
	srv.Handler().ServeHTTP(rec, req)
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("expected 400 for manual-only mock CLI install, got %d body=%s", rec.Code, rec.Body.String())
	}
}

func TestServerInstallOneCLIAccepted(t *testing.T) {
	srv := newUpdateTestServer(t)
	srv.cliUpdateMgr = cliupdate.NewManager(cliupdate.Options{
		Specs: []cliupdate.Spec{
			{
				ID:            "qa-native-cli",
				Label:         "QA Native CLI",
				Binary:        "qa-native-cli-missing-bin",
				InstallHint:   "qa-native-cli-missing-bin",
				NativeSource:  "example.com",
				NativeInstall: func(context.Context, *http.Client, func(string, int)) error { return nil },
			},
		},
		OnChange: srv.publishCLIUpdateState,
	})

	rec := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodPost, "/api/v1/cli-updates/qa-native-cli/install", strings.NewReader(`{}`))
	srv.Handler().ServeHTTP(rec, req)
	if rec.Code != http.StatusAccepted {
		t.Fatalf("expected 202 Accepted for installable CLI, got %d body=%s", rec.Code, rec.Body.String())
	}
}

func TestServerCancelCLIUpdateRouteContract(t *testing.T) {
	srv := newUpdateTestServer(t)
	started := make(chan struct{}, 1)
	const activeID = "qa-cancel-cli"
	srv.cliUpdateMgr = cliupdate.NewManager(cliupdate.Options{
		Specs: []cliupdate.Spec{
			{
				ID:           activeID,
				Label:        "QA Cancel CLI",
				Binary:       "qa-cancel-cli-missing-bin",
				InstallHint:  "qa-cancel-cli-missing-bin",
				NativeSource: "example.com",
				NativeInstall: func(ctx context.Context, _ *http.Client, report func(string, int)) error {
					report("下载中…", 10)
					select {
					case started <- struct{}{}:
					default:
					}
					<-ctx.Done()
					return ctx.Err()
				},
			},
			{ID: "qa-idle", Label: "QA Idle CLI", Binary: "qa-idle-missing-bin", InstallHint: "qa-idle-missing-bin"},
		},
		OnChange: srv.publishCLIUpdateState,
	})
	t.Cleanup(func() {
		_, _ = srv.cliUpdateMgr.Cancel(context.Background(), activeID)
	})
	post := func(path, body string) *httptest.ResponseRecorder {
		rec := httptest.NewRecorder()
		srv.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodPost, path, strings.NewReader(body)))
		return rec
	}

	// Unknown CLI -> 404.
	if rec := post("/api/v1/cli-updates/nonexistent/cancel", ""); rec.Code != http.StatusNotFound {
		t.Fatalf("unknown cancel status=%d body=%s", rec.Code, rec.Body.String())
	}

	// Blank CLI id -> 400.
	if rec := post("/api/v1/cli-updates/%20/cancel", ""); rec.Code != http.StatusBadRequest {
		t.Fatalf("blank cancel status=%d body=%s", rec.Code, rec.Body.String())
	}

	// Idle known CLI cancel -> 200 with the latest complete snapshot.
	rec := post("/api/v1/cli-updates/qa-idle/cancel", "")
	if rec.Code != http.StatusOK {
		t.Fatalf("idle cancel status=%d body=%s", rec.Code, rec.Body.String())
	}
	var idleResp cliUpdateSnapshotResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &idleResp); err != nil {
		t.Fatal(err)
	}
	if !idleResp.AutoCheck || idleResp.Checking || len(idleResp.CLIs) != 2 {
		t.Fatalf("expected complete snapshot response, got %+v", idleResp)
	}

	// Start an active install, cancel it through the route, and expect a settled snapshot.
	rec = post("/api/v1/cli-updates/"+activeID+"/install", `{}`)
	if rec.Code != http.StatusAccepted {
		t.Fatalf("install status=%d body=%s", rec.Code, rec.Body.String())
	}
	select {
	case <-started:
	case <-time.After(3 * time.Second):
		t.Fatal("install did not start")
	}

	cancelDone := make(chan *httptest.ResponseRecorder, 1)
	go func() {
		cancelDone <- post("/api/v1/cli-updates/"+activeID+"/cancel", "")
	}()
	var cancelRec *httptest.ResponseRecorder
	select {
	case cancelRec = <-cancelDone:
	case <-time.After(3 * time.Second):
		t.Fatal("cancel route did not return within 3s")
	}
	if cancelRec.Code != http.StatusOK {
		t.Fatalf("active cancel status=%d body=%s", cancelRec.Code, cancelRec.Body.String())
	}
	var activeResp cliUpdateSnapshotResponse
	if err := json.Unmarshal(cancelRec.Body.Bytes(), &activeResp); err != nil {
		t.Fatal(err)
	}
	if activeResp.Revision <= idleResp.Revision {
		t.Fatalf("install and cancel did not advance revision: %d -> %d", idleResp.Revision, activeResp.Revision)
	}
	if !activeResp.AutoCheck || len(activeResp.CLIs) != 2 {
		t.Fatalf("active cancel response missing full snapshot fields: %+v", activeResp)
	}
	var active cliupdate.CLIStatus
	for _, c := range activeResp.CLIs {
		if c.ID == activeID {
			active = c
		}
	}
	if active.State != "idle" || active.Step != "" || active.Progress != 0 || active.Error != "" || active.ErrorOutput != "" {
		t.Fatalf("unexpected canceled CLI status: %+v", active)
	}
}

func TestCLIUpdateLoopStopCancelsInFlightCheck(t *testing.T) {
	srv := newUpdateTestServer(t)

	started := make(chan struct{}, 1)
	srv.cliUpdateMgr = cliupdate.NewManager(cliupdate.Options{
		Specs: []cliupdate.Spec{
			{
				ID:               "slow-test",
				Label:            "Slow Test",
				Binary:           "slow-test",
				InstallHint:      "test",
				SkipVersionProbe: true,
				ResolveBinary:    func() (string, bool) { return "/usr/local/bin/slow-test", true },
				SelfCmd:          func(_, _ string) []string { return []string{"true"} },
				LatestFunc: func(ctx context.Context, _ *http.Client) (string, error) {
					select {
					case started <- struct{}{}:
					default:
					}
					<-ctx.Done()
					return "", ctx.Err()
				},
			},
		},
	})

	loop := newCLIUpdateLoop(srv)
	loop.initDelay = 5 * time.Millisecond
	loop.tickEvery = time.Hour
	loop.Start()

	select {
	case <-started:
	case <-time.After(2 * time.Second):
		t.Fatal("cliUpdateLoop did not start initial network check")
	}

	stopDone := make(chan struct{})
	go func() {
		loop.Stop()
		close(stopDone)
	}()

	select {
	case <-stopDone:
	case <-time.After(2 * time.Second):
		t.Fatal("cliUpdateLoop.Stop blocked instead of cancelling in-flight check")
	}
}

type roundTripFunc func(*http.Request) (*http.Response, error)

func (f roundTripFunc) RoundTrip(r *http.Request) (*http.Response, error) {
	return f(r)
}

func TestServerCLIUpdateDismissWatermarkPersistenceAndPruning(t *testing.T) {
	srv := newUpdateTestServer(t)

	tmp := t.TempDir()
	claudeDir := filepath.Join(tmp, "lib", "node_modules", "@test", "claude")
	codexDir := filepath.Join(tmp, "lib", "node_modules", "@test", "codex")
	claudeBin := filepath.Join(claudeDir, "bin.js")
	codexBin := filepath.Join(codexDir, "bin.js")
	writePkgVer := func(dir, binPath, ver string) {
		t.Helper()
		if err := os.MkdirAll(dir, 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(binPath, []byte("#!/usr/bin/env node\n"), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(dir, "package.json"), []byte(`{"version":"`+ver+`"}`), 0o644); err != nil {
			t.Fatal(err)
		}
	}

	writePkgVer(claudeDir, claudeBin, "2.1.341")
	writePkgVer(codexDir, codexBin, "0.49.0")
	claudeLatest := "2.1.348"
	codexLatest := "0.50.0"

	mockHTTP := &http.Client{
		Transport: roundTripFunc(func(r *http.Request) (*http.Response, error) {
			ver := ""
			switch {
			case strings.Contains(r.URL.Path, "claude"):
				ver = claudeLatest
			case strings.Contains(r.URL.Path, "codex"):
				ver = codexLatest
			}
			return &http.Response{
				StatusCode: http.StatusOK,
				Header:     http.Header{"Content-Type": []string{"application/json"}},
				Body:       io.NopCloser(strings.NewReader(`{"version":"` + ver + `"}`)),
			}, nil
		}),
	}

	makeMgr := func() *cliupdate.Manager {
		return cliupdate.NewManager(cliupdate.Options{
			HTTPClient: mockHTTP,
			Specs: []cliupdate.Spec{
				{
					ID:            "claude",
					Label:         "Claude Code",
					Binary:        "claude",
					NPM:           []string{"@test/claude"},
					InstallHint:   "claude",
					ResolveBinary: func() (string, bool) { return claudeBin, true },
				},
				{
					ID:            "codex",
					Label:         "Codex",
					Binary:        "codex",
					NPM:           []string{"@test/codex"},
					InstallHint:   "codex",
					ResolveBinary: func() (string, bool) { return codexBin, true },
				},
			},
			OnChange: srv.publishCLIUpdateState,
		})
	}

	srv.cliUpdateMgr = makeMgr()
	srv.cliUpdateMgr.CheckAll(context.Background(), true)

	// 1. Invalid JSON -> 400.
	rec := httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/api/v1/cli-updates/dismiss", strings.NewReader(`{bad`)))
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("expected 400 for malformed JSON, got %d body=%s", rec.Code, rec.Body.String())
	}

	// 2. Dismiss claude 2.1.348 + unknown CLI (must be ignored).
	rec = httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, httptest.NewRequest(
		http.MethodPost,
		"/api/v1/cli-updates/dismiss",
		strings.NewReader(`{"versions":{"claude":"2.1.348","unknown-cli":"9.9.9"}}`),
	))
	if rec.Code != http.StatusOK {
		t.Fatalf("dismiss status=%d body=%s", rec.Code, rec.Body.String())
	}
	var resp cliUpdateSnapshotResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &resp); err != nil {
		t.Fatal(err)
	}
	if len(resp.DismissedVersions) != 1 || resp.DismissedVersions["claude"] != "2.1.348" {
		t.Fatalf("unexpected dismissedVersions=%+v", resp.DismissedVersions)
	}

	// 3. Dismissing an older version must not regress the watermark.
	rec = httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, httptest.NewRequest(
		http.MethodPost,
		"/api/v1/cli-updates/dismiss",
		strings.NewReader(`{"versions":{"claude":"2.1.347"}}`),
	))
	if rec.Code != http.StatusOK {
		t.Fatalf("older dismiss status=%d", rec.Code)
	}
	resp = cliUpdateSnapshotResponse{}
	if err := json.Unmarshal(rec.Body.Bytes(), &resp); err != nil {
		t.Fatal(err)
	}
	if resp.DismissedVersions["claude"] != "2.1.348" {
		t.Fatalf("watermark regressed to %q, want 2.1.348", resp.DismissedVersions["claude"])
	}

	// 4. Dismissing a newer version overwrites the single slot in-place (O(1) storage per CLI).
	claudeLatest = "2.1.349"
	srv.cliUpdateMgr.CheckAll(context.Background(), true)
	rec = httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, httptest.NewRequest(
		http.MethodPost,
		"/api/v1/cli-updates/dismiss",
		strings.NewReader(`{"versions":{"claude":"2.1.349"}}`),
	))
	if rec.Code != http.StatusOK {
		t.Fatalf("newer dismiss status=%d", rec.Code)
	}
	rawSetting, err := srv.store.GetSetting(context.Background(), cliUpdateDismissedKey)
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(rawSetting, "2.1.348") || !strings.Contains(rawSetting, "2.1.349") {
		t.Fatalf("expected single overwritten watermark in setting, got %q", rawSetting)
	}

	// 5. Simulate server restart (fresh Server & Manager backed by the same SQLite store, before check completes).
	restarted := New(srv.store, nil, nil)
	restarted.cliUpdateMgr = cliupdate.NewManager(cliupdate.Options{
		HTTPClient: mockHTTP,
		Specs: []cliupdate.Spec{
			{ID: "claude", Label: "Claude Code", Binary: "claude", InstallHint: "claude", ResolveBinary: func() (string, bool) { return "", false }},
			{ID: "codex", Label: "Codex", Binary: "codex", InstallHint: "codex", ResolveBinary: func() (string, bool) { return "", false }},
		},
	})
	rec = httptest.NewRecorder()
	restarted.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/v1/cli-updates", nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("restarted GET status=%d", rec.Code)
	}
	resp = cliUpdateSnapshotResponse{}
	if err := json.Unmarshal(rec.Body.Bytes(), &resp); err != nil {
		t.Fatal(err)
	}
	if resp.DismissedVersions["claude"] != "2.1.349" {
		t.Fatalf("watermark lost across restart: %+v", resp.DismissedVersions)
	}
	// Also verify watermark survives after the restarted server completes its check while claude is still on 2.1.341.
	restarted.cliUpdateMgr = makeMgr()
	restarted.cliUpdateMgr.CheckAll(context.Background(), true)
	rec = httptest.NewRecorder()
	restarted.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/v1/cli-updates", nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("restarted post-check GET status=%d", rec.Code)
	}
	resp = cliUpdateSnapshotResponse{}
	if err := json.Unmarshal(rec.Body.Bytes(), &resp); err != nil {
		t.Fatal(err)
	}
	if resp.DismissedVersions["claude"] != "2.1.349" {
		t.Fatalf("watermark lost after restarted check: %+v", resp.DismissedVersions)
	}

	// 6. Empty payload dismisses all currently updatable CLIs in snapshot.
	rec = httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/api/v1/cli-updates/dismiss", strings.NewReader(`{}`)))
	if rec.Code != http.StatusOK {
		t.Fatalf("empty dismiss status=%d body=%s", rec.Code, rec.Body.String())
	}
	resp = cliUpdateSnapshotResponse{}
	if err := json.Unmarshal(rec.Body.Bytes(), &resp); err != nil {
		t.Fatal(err)
	}
	if resp.DismissedVersions["claude"] != "2.1.349" || resp.DismissedVersions["codex"] != "0.50.0" {
		t.Fatalf("expected both claude and codex dismissed, got %+v", resp.DismissedVersions)
	}

	// 7. Once installed versions catch up, stale watermarks are automatically pruned from storage.
	writePkgVer(claudeDir, claudeBin, "2.1.349")
	writePkgVer(codexDir, codexBin, "0.50.0")
	srv.cliUpdateMgr = makeMgr()
	srv.cliUpdateMgr.CheckAll(context.Background(), true)
	rec = httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/v1/cli-updates", nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("post-upgrade GET status=%d", rec.Code)
	}
	resp = cliUpdateSnapshotResponse{}
	if err := json.Unmarshal(rec.Body.Bytes(), &resp); err != nil {
		t.Fatal(err)
	}
	if len(resp.DismissedVersions) != 0 {
		t.Fatalf("expected all watermarks pruned after upgrade, got %+v", resp.DismissedVersions)
	}
	rawSetting, err = srv.store.GetSetting(context.Background(), cliUpdateDismissedKey)
	if err != nil {
		t.Fatal(err)
	}
	if rawSetting != "" {
		t.Fatalf("expected empty persisted setting after full prune, got %q", rawSetting)
	}
}

func TestServerCLIUpdateAutoCheckOffSkipsUpstreamUntilReenabled(t *testing.T) {
	srv := newUpdateTestServer(t)

	tmp := t.TempDir()
	pkgDir := filepath.Join(tmp, "lib", "node_modules", "@test", "codex")
	binPath := filepath.Join(pkgDir, "bin.js")
	if err := os.MkdirAll(pkgDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(binPath, []byte("#!/usr/bin/env node\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(pkgDir, "package.json"), []byte(`{"version":"1.0.0"}`), 0o644); err != nil {
		t.Fatal(err)
	}

	var latestCalls atomic.Int32
	mockHTTP := &http.Client{
		Transport: roundTripFunc(func(r *http.Request) (*http.Response, error) {
			latestCalls.Add(1)
			return &http.Response{
				StatusCode: http.StatusOK,
				Header:     http.Header{"Content-Type": []string{"application/json"}},
				Body:       io.NopCloser(strings.NewReader(`{"version":"2.0.0"}`)),
			}, nil
		}),
	}
	srv.cliUpdateMgr = cliupdate.NewManager(cliupdate.Options{
		HTTPClient: mockHTTP,
		Specs: []cliupdate.Spec{
			{
				ID:               "codex",
				Label:            "Codex",
				Binary:           "codex",
				NPM:              []string{"@test/codex"},
				InstallHint:      "codex",
				SkipVersionProbe: true,
				ResolveBinary:    func() (string, bool) { return binPath, true },
			},
		},
		OnChange: srv.publishCLIUpdateState,
	})

	// Persist autoCheck=false before the first GET, simulating restart with auto-check disabled.
	if err := srv.store.SetSetting(context.Background(), cliUpdateAutoCheckKey, "false"); err != nil {
		t.Fatal(err)
	}

	getSnap := func() cliUpdateSnapshotResponse {
		t.Helper()
		rec := httptest.NewRecorder()
		srv.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/v1/cli-updates", nil))
		if rec.Code != http.StatusOK {
			t.Fatalf("GET /api/v1/cli-updates status=%d body=%s", rec.Code, rec.Body.String())
		}
		var resp cliUpdateSnapshotResponse
		if err := json.Unmarshal(rec.Body.Bytes(), &resp); err != nil {
			t.Fatal(err)
		}
		return resp
	}

	deadline := time.Now().Add(3 * time.Second)
	var localSnap cliUpdateSnapshotResponse
	for {
		localSnap = getSnap()
		if len(localSnap.CLIs) == 1 && localSnap.CLIs[0].Installed && localSnap.CLIs[0].Version == "1.0.0" {
			break
		}
		if time.Now().After(deadline) {
			t.Fatalf("timed out waiting for local scan: %+v", localSnap)
		}
		time.Sleep(10 * time.Millisecond)
	}
	if localSnap.AutoCheck {
		t.Fatalf("expected autoCheck=false, got true")
	}
	if localSnap.UpdatableCount != 0 || localSnap.CheckedAt != "" {
		t.Fatalf("expected no upstream check while autoCheck=false, got %+v", localSnap)
	}
	if got := latestCalls.Load(); got != 0 {
		t.Fatalf("expected 0 upstream calls while autoCheck=false, got %d", got)
	}

	// Re-enabling autoCheck triggers the deferred upstream check immediately.
	rec := httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodPut, "/api/v1/cli-updates/auto-check", strings.NewReader(`{"enabled":true}`)))
	if rec.Code != http.StatusOK {
		t.Fatalf("PUT auto-check true status=%d body=%s", rec.Code, rec.Body.String())
	}

	deadline = time.Now().Add(3 * time.Second)
	var remoteSnap cliUpdateSnapshotResponse
	for {
		remoteSnap = getSnap()
		if remoteSnap.CheckedAt != "" && remoteSnap.UpdatableCount == 1 {
			break
		}
		if time.Now().After(deadline) {
			t.Fatalf("timed out waiting for upstream check after re-enabling autoCheck: %+v", remoteSnap)
		}
		time.Sleep(10 * time.Millisecond)
	}
	if latestCalls.Load() == 0 {
		t.Fatalf("expected upstream check after re-enabling autoCheck")
	}
}
