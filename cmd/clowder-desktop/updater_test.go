package main

import (
	"net/http"
	"net/http/httptest"
	"sync/atomic"
	"testing"
	"time"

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
