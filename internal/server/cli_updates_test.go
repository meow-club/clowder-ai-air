package server

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/cliupdate"
)

func TestServerCLIUpdateEndpointsAndWorkingGuard(t *testing.T) {
	srv := newUpdateTestServer(t)

	// Inject lightweight mock specs so HTTP tests run hermetically without hitting real registries.
	srv.cliUpdateMgr = cliupdate.NewManager(cliupdate.Options{
		Specs: []cliupdate.Spec{
			{ID: "claude", Label: "Claude Code", Binary: "claude", InstallHint: "claude"},
			{ID: "codex", Label: "Codex", Binary: "codex", InstallHint: "codex"},
		},
		WorkingTopicsFn: srv.workingTopicsByAdapter,
		OnChange:        srv.publishCLIUpdateState,
	})
	srv.cliWorkingTopicsOverride = func(context.Context) map[string][]cliupdate.WorkingTopicRef {
		return map[string][]cliupdate.WorkingTopicRef{
			"codex": {{TopicID: "tp_work", Title: "正在跑的实验", AgentID: "codex", AgentName: "砚砚"}},
		}
	}

	// 1. Default auto-check should be enabled.
	rec := httptest.NewRecorder()
	srv.ownerHandler().ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/v1/cli-updates", nil))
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
	srv.ownerHandler().ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("PUT auto-check status=%d body=%s", rec.Code, rec.Body.String())
	}
	enabled, err := srv.cliUpdateAutoCheckEnabled(context.Background())
	if err != nil || enabled {
		t.Fatalf("expected autoCheck=false after PUT, got %v err=%v", enabled, err)
	}

	// 3. Upgrade codex without force while working -> 409 Conflict with workingTopics.
	rec = httptest.NewRecorder()
	req = httptest.NewRequest(http.MethodPost, "/api/v1/cli-updates/codex/upgrade", strings.NewReader(`{}`))
	srv.ownerHandler().ServeHTTP(rec, req)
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

	// 4. Upgrade codex with force=true -> 202 Accepted.
	rec = httptest.NewRecorder()
	req = httptest.NewRequest(http.MethodPost, "/api/v1/cli-updates/codex/upgrade", strings.NewReader(`{"force":true}`))
	srv.ownerHandler().ServeHTTP(rec, req)
	if rec.Code != http.StatusAccepted {
		t.Fatalf("expected 202 Accepted for forced upgrade, got %d body=%s", rec.Code, rec.Body.String())
	}

	// 5. Upgrade all -> 202 Accepted.
	rec = httptest.NewRecorder()
	req = httptest.NewRequest(http.MethodPost, "/api/v1/cli-updates/upgrade-all", strings.NewReader(`{}`))
	srv.ownerHandler().ServeHTTP(rec, req)
	if rec.Code != http.StatusAccepted {
		t.Fatalf("expected 202 Accepted for upgrade-all, got %d body=%s", rec.Code, rec.Body.String())
	}

	// 6. Install unknown CLI -> 404 Not Found.
	rec = httptest.NewRecorder()
	req = httptest.NewRequest(http.MethodPost, "/api/v1/cli-updates/nonexistent/install", strings.NewReader(`{}`))
	srv.ownerHandler().ServeHTTP(rec, req)
	if rec.Code != http.StatusNotFound {
		t.Fatalf("expected 404 for unknown CLI install, got %d body=%s", rec.Code, rec.Body.String())
	}

	// 7. Install manual-only CLI -> 400 Bad Request with readable error.
	rec = httptest.NewRecorder()
	req = httptest.NewRequest(http.MethodPost, "/api/v1/cli-updates/claude/install", strings.NewReader(`{}`))
	srv.ownerHandler().ServeHTTP(rec, req)
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("expected 400 for manual-only mock CLI install, got %d body=%s", rec.Code, rec.Body.String())
	}
}

func TestServerInstallOneCLIAccepted(t *testing.T) {
	srv := newUpdateTestServer(t)
	srv.cliUpdateMgr = cliupdate.NewManager(cliupdate.Options{
		Specs: []cliupdate.Spec{
			{
				ID:            "claude",
				Label:         "Claude Code",
				Binary:        "claude",
				InstallHint:   "curl -fsSL https://claude.ai/install.sh | bash",
				NativeSource:  "downloads.claude.ai",
				NativeInstall: func(context.Context, *http.Client, func(string, int)) error { return nil },
			},
		},
		OnChange: srv.publishCLIUpdateState,
	})

	rec := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodPost, "/api/v1/cli-updates/claude/install", strings.NewReader(`{}`))
	srv.ownerHandler().ServeHTTP(rec, req)
	if rec.Code != http.StatusAccepted {
		t.Fatalf("expected 202 Accepted for installable CLI, got %d body=%s", rec.Code, rec.Body.String())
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
