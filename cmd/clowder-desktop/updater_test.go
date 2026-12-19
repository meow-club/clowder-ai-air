package main

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/localserver"
	"github.com/meow-club/clowder-ai-air/internal/updater"
)

func TestDesktopAutoCheck(t *testing.T) {
	var calls atomic.Int32
	var enabled atomic.Bool
	s := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/api/v1/update/auto-check" {
			if enabled.Load() {
				_, _ = w.Write([]byte(`{"enabled":true}`))
			} else {
				_, _ = w.Write([]byte(`{"enabled":false}`))
			}
			return
		}
		if r.URL.Path == "/api/v1/update/channel" {
			_, _ = w.Write([]byte(`{"channel":"stable"}`))
			return
		}
		calls.Add(1)
		_, _ = w.Write([]byte(`{"tag_name":"v2.0.0"}`))
	}))
	defer s.Close()
	u := newDesktopUpdater(nil, nil, s.URL, nil, nil, nil, "v2.0.0")
	u.apiBase = s.URL
	u.checkInBackground()
	if calls.Load() != 0 {
		t.Fatal("disabled desktop check contacted GitHub")
	}
	u.CheckSync(false) // settings button
	if calls.Load() != 1 {
		t.Fatal("manual check blocked")
	}
	enabled.Store(true)
	u.checkInBackground()
	if calls.Load() != 2 {
		t.Fatal("background check did not resume")
	}
	s.Close()
	u.checkInBackground()
	if u.Status().Error != "" {
		t.Fatal("attempted check with backend offline")
	}
}

func TestDesktopQuitForRelaunchWatchdogForcesExitOnStall(t *testing.T) {
	var quitting atomic.Bool
	var quitCalled atomic.Bool
	forced := make(chan int, 1)

	u := newDesktopUpdater(nil, nil, "http://127.0.0.1:0", nil, &quitting, nil, "v2.0.9")
	u.quitWatchdogTimeout = 40 * time.Millisecond
	u.quitAppFn = func() {
		quitCalled.Store(true)
		// Simulate a stalled UI teardown that never exits the process.
	}
	u.forceExitFn = func(code int) {
		forced <- code
	}
	u.scheduleRelaunchFn = func(_ *updater.DesktopInstall, _ time.Duration) error {
		return nil
	}

	u.tryRestartNow(&updater.DesktopInstall{
		Kind: updater.DesktopKindWinDir,
		Path: `C:\Users\test\ClowderAI\clowder-desktop.exe`,
	}, "v2.0.10", true)

	if !quitting.Load() {
		t.Fatal("expected quitting flag to be set")
	}
	if !quitCalled.Load() {
		t.Fatal("expected quitAppFn to be invoked")
	}
	select {
	case code := <-forced:
		if code != 0 {
			t.Fatalf("expected watchdog exit code 0, got %d", code)
		}
	case <-time.After(1 * time.Second):
		t.Fatal("expected quit watchdog to force exit when UI teardown stalls")
	}
}

func TestDesktopUpdateChannelSelection(t *testing.T) {
	channel := "stable"
	s := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/api/v1/update/channel":
			_, _ = w.Write([]byte(`{"channel":"` + channel + `"}`))
		case "/repos/test/clowder/releases/latest":
			_, _ = w.Write([]byte(`{"tag_name":"v2.0.17","name":"Clowder AI v2.0.17"}`))
		case "/repos/test/clowder/releases":
			_, _ = w.Write([]byte(`[
				{"tag_name":"v2.1.0-beta.1","name":"Clowder AI v2.1.0-beta.1","prerelease":true},
				{"tag_name":"v2.0.17","name":"Clowder AI v2.0.17","prerelease":false}
			]`))
		default:
			http.NotFound(w, r)
		}
	}))
	defer s.Close()

	u := newDesktopUpdater(nil, nil, s.URL, nil, nil, nil, "v2.0.17")
	u.repo = "test/clowder"
	u.apiBase = s.URL

	st := u.CheckSync(false)
	if st.Available || st.Channel != updater.ChannelStable || st.LatestVersion != "v2.0.17" {
		t.Fatalf("expected stable up-to-date, got %+v", st)
	}

	channel = "beta"
	st = u.CheckSync(false)
	if !st.Available || !st.LatestPrerelease || st.Channel != updater.ChannelBeta || st.LatestVersion != "v2.1.0-beta.1" {
		t.Fatalf("expected beta update available, got %+v", st)
	}
}

func TestDesktopTryRestartNowPreparesPlannedRestartBeforeRelaunchAndClearsOnFailure(t *testing.T) {
	t.Setenv("PATH", t.TempDir())
	t.Setenv("HOME", t.TempDir())
	t.Setenv("CLOWDER_HOST_HOME", t.TempDir())

	inst, err := localserver.Start(context.Background(), localserver.Options{
		Addr:             "127.0.0.1:0",
		DataPath:         filepath.Join(t.TempDir(), "desktop-updater.db"),
		Version:          "v2.0.9",
		SkipHandoverTake: true,
	})
	if err != nil {
		t.Fatalf("start embedded localserver: %v", err)
	}
	defer func() { _ = inst.Close(context.Background()) }()

	// Case 1: Successful cold relaunch prepares planned restart BEFORE scheduling relaunch and quit.
	var mu sync.Mutex
	var order []string
	var quitting atomic.Bool
	u := newDesktopUpdater(nil, nil, inst.URL(), inst, &quitting, nil, "v2.0.9")
	u.preparePlannedRestartFn = func(_ context.Context, reason string) error {
		mu.Lock()
		order = append(order, "prepare:"+reason)
		mu.Unlock()
		return nil
	}
	u.scheduleRelaunchFn = func(_ *updater.DesktopInstall, _ time.Duration) error {
		mu.Lock()
		order = append(order, "schedule")
		mu.Unlock()
		return nil
	}
	u.quitAppFn = func() {
		mu.Lock()
		order = append(order, "quit")
		mu.Unlock()
	}

	u.tryRestartNow(&updater.DesktopInstall{
		Kind: updater.DesktopKindWinDir,
		Path: `C:\Users\test\ClowderAI\clowder-desktop.exe`,
	}, "v2.0.10", true)

	mu.Lock()
	got := append([]string(nil), order...)
	mu.Unlock()
	want := []string{"prepare:desktop update v2.0.10", "schedule", "quit"}
	if len(got) != len(want) || got[0] != want[0] || got[1] != want[1] || got[2] != want[2] {
		t.Fatalf("unexpected restart sequence: got %v, want %v", got, want)
	}

	// Case 2: If scheduleRelaunch fails, planned restart manifest is cleared cleanly.
	var cleared atomic.Bool
	u2 := newDesktopUpdater(nil, nil, inst.URL(), inst, &quitting, nil, "v2.0.9")
	u2.preparePlannedRestartFn = func(_ context.Context, _ string) error { return nil }
	u2.clearPlannedRestartFn = func(_ context.Context) error {
		cleared.Store(true)
		return nil
	}
	u2.scheduleRelaunchFn = func(_ *updater.DesktopInstall, _ time.Duration) error {
		return errors.New("relaunch spawn failed")
	}

	u2.tryRestartNow(&updater.DesktopInstall{
		Kind: updater.DesktopKindWinDir,
		Path: `C:\Users\test\ClowderAI\clowder-desktop.exe`,
	}, "v2.0.10", true)

	if !cleared.Load() {
		t.Fatal("expected clearPlannedRestartFn to be called when scheduleRelaunch fails")
	}
	if u2.Status().State != updater.UpdateStateError {
		t.Fatalf("expected error state on schedule failure, got %+v", u2.Status())
	}
}
