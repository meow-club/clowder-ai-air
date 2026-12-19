package main

import (
	"errors"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"

	"github.com/meow-club/clowder-ai-air/internal/localserver"
	"github.com/wailsapp/wails/v3/pkg/application"
)

func writeDesktopServerState(t *testing.T, dbPath, addr string) {
	if err := localserver.WriteState(dbPath, localserver.State{PID: os.Getpid(), Addr: addr, DataPath: dbPath, Version: "v2.0.0-test"}); err != nil {
		t.Fatalf("write server state: %v", err)
	}
}

func healthHandler() http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/api/v1/health" {
			_, _ = w.Write([]byte(`{"status":"ok","version":"v2.0.0"}`))
			return
		}
		http.NotFound(w, r)
	})
}

func TestFilterDesktopArgsDropsMacOSPSN(t *testing.T) {
	got := filterDesktopArgs([]string{"-psn_0_12345", "--addr", "127.0.0.1:3030"})
	if len(got) != 2 || got[0] != "--addr" || got[1] != "127.0.0.1:3030" {
		t.Fatalf("unexpected filtered args: %v", got)
	}
}

func TestResolveOrStartBackendAttachesToHealthyServer(t *testing.T) {
	srv := httptest.NewServer(healthHandler())
	defer srv.Close()

	addr := strings.TrimPrefix(srv.URL, "http://")
	dbPath := filepath.Join(t.TempDir(), "clowder.db")
	writeDesktopServerState(t, dbPath, addr)

	target, err := resolveOrStartBackend(addr, dbPath, "v2.0.0", nil)
	if err != nil {
		t.Fatalf("resolveOrStartBackend failed: %v", err)
	}
	if !target.Attached || target.Instance != nil {
		t.Fatalf("expected to attach to existing server, got %+v", target)
	}
	if target.URL != srv.URL {
		t.Fatalf("expected URL %q, got %q", srv.URL, target.URL)
	}
}

func TestResolveOrStartBackendStartsEmbeddedWhenNoneRunning(t *testing.T) {
	dbPath := filepath.Join(t.TempDir(), "clowder.db")
	target, err := resolveOrStartBackend("127.0.0.1:0", dbPath, "v2.0.0-test", nil)
	if err != nil {
		t.Fatalf("resolveOrStartBackend failed: %v", err)
	}
	defer func() {
		if target.Instance != nil {
			_ = target.Instance.Close(t.Context())
		}
	}()
	if target.Attached || target.Instance == nil {
		t.Fatalf("expected embedded instance, got %+v", target)
	}
	if !strings.HasPrefix(target.URL, "http://127.0.0.1:") {
		t.Fatalf("unexpected URL: %q", target.URL)
	}
}

func forbiddenDesktopTestPort(port int) bool {
	return port == 3003 || port == 3004 || port == 3030 || port == 6399
}
func unrecordedHealthyServer(t *testing.T) *httptest.Server {
	t.Helper()
	for {
		srv := httptest.NewServer(healthHandler())
		port := srv.Listener.Addr().(*net.TCPAddr).Port
		if !forbiddenDesktopTestPort(port) && !forbiddenDesktopTestPort(port+1) {
			return srv
		}
		srv.Close()
	}
}
func TestWindowsResolveOrStartBackendIgnoresUnrecordedHealthyPort(t *testing.T) {
	if runtime.GOOS != "windows" {
		t.Skip("Windows-only identity check")
	}
	srv := unrecordedHealthyServer(t)
	defer srv.Close()
	target, err := resolveOrStartBackend(strings.TrimPrefix(srv.URL, "http://"), filepath.Join(t.TempDir(), "clowder.db"), "v2.0.0-test", nil)
	if err != nil {
		t.Fatalf("resolveOrStartBackend failed: %v", err)
	}
	if target.Attached || target.Instance == nil || target.URL == srv.URL {
		t.Fatalf("expected embedded backend instead of attaching to unrecorded server, got %+v", target)
	}
	defer func() { _ = target.Instance.Close(t.Context()) }()
}

const testBackendURL = "http://127.0.0.1:43210"

func exerciseDesktopFallback(t *testing.T, installed bool, trigger func(func())) {
	var opened string
	cleaned, waited := false, false
	openDesktopBrowser = func(u string) error { opened = u; return nil }
	waitDesktopExit = func() { waited = true }
	webView2Installed = func() bool { return installed }
	t.Cleanup(func() {
		openDesktopBrowser, waitDesktopExit, webView2Installed = openDefaultBrowser, waitForDesktopExitSignal, detectWebView2
	})
	trigger(func() { cleaned = true })
	if opened != testBackendURL || !cleaned || !waited {
		t.Fatalf("opened=%q cleaned=%v waited=%v", opened, cleaned, waited)
	}
}
func TestDesktopFallbackWhenWebView2Missing(t *testing.T) {
	exerciseDesktopFallback(t, false, func(cleanup func()) {
		if !fallbackIfWebView2Missing(testBackendURL, cleanup) {
			t.Error("missing WebView2 did not fall back")
		}
	})
}
func TestDesktopFallbackOnWebViewInitFailure(t *testing.T) {
	exerciseDesktopFallback(t, true, func(cleanup func()) {
		if !handleDesktopError(&application.FatalError{}, false, false, false, func() string { return testBackendURL }, cleanup) {
			t.Error("fatal WebView init error did not fall back")
		}
	})
	exerciseDesktopFallback(t, true, func(cleanup func()) {
		if !handleDesktopError(errors.New("unable to initialise WebView2 for window"), true, false, false, func() string { return testBackendURL }, cleanup) {
			t.Error("run WebView init error did not fall back")
		}
	})
}

func TestDesktopFallbackSafety(t *testing.T) {
	if isLoopbackHTTPURL("file:///C:/x") || isLoopbackHTTPURL("http://10.0.0.1:1") || isLoopbackHTTPURL("http://u@127.0.0.1:1") ||
		!isLoopbackHTTPURL(testBackendURL) || !isLoopbackHTTPURL("http://[::1]:1") {
		t.Fatal("loopback URL validation failed")
	}
	openDesktopBrowser, waitDesktopExit = func(string) error { t.Error("opened browser"); return nil }, func() {}
	t.Cleanup(func() { openDesktopBrowser, waitDesktopExit = openDefaultBrowser, waitForDesktopExitSignal })
	noop := func() {}
	if handleDesktopError(errors.New("error getting WebView2 version"), false, false, false, func() string { return testBackendURL }, noop) {
		t.Fatal("non-init error fell back")
	}
}

func TestHideHandedOverDesktopUIOrder(t *testing.T) {
	var calls []string
	origDock := hidePredecessorFromDockFn
	hidePredecessorFromDockFn = func() { calls = append(calls, "dock") }
	t.Cleanup(func() { hidePredecessorFromDockFn = origDock })

	hideHandedOverDesktopUI(
		func(fn func()) {
			calls = append(calls, "invoke")
			fn()
		},
		func() { calls = append(calls, "window") },
		func() { calls = append(calls, "tray") },
	)

	want := "invoke,window,tray,dock"
	if got := strings.Join(calls, ","); got != want {
		t.Fatalf("unexpected call order: got %q, want %q", got, want)
	}
}

func TestHideHandedOverDesktopUIWithoutInvokeStillHidesDock(t *testing.T) {
	dockHidden := false
	origDock := hidePredecessorFromDockFn
	hidePredecessorFromDockFn = func() { dockHidden = true }
	t.Cleanup(func() { hidePredecessorFromDockFn = origDock })

	hideHandedOverDesktopUI(nil, nil, nil)
	if !dockHidden {
		t.Fatal("expected hidePredecessorFromDockFn to be called when invoke is nil")
	}
}
