package server

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"

	"github.com/meow-club/clowder-ai-air/internal/browser"
	"github.com/meow-club/clowder-ai-air/internal/library"
	"github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

func TestBrowserHTTPConfigOriginAndEnableMCP(t *testing.T) {
	st, err := store.Open(":memory:")
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()

	home := t.TempDir()
	_ = os.MkdirAll(filepath.Join(home, ".codex"), 0o755)
	_ = os.MkdirAll(filepath.Join(home, ".claude"), 0o755)

	mgr := library.NewManager(filepath.Join(home, ".clowder-l", "library"), library.Options{
		HomeDir:     home,
		DisablePATH: true,
	})
	srv := New(st, nil, runtime.NewDefaultRegistry())
	srv.SetLibraryManager(mgr)
	srv.SetBrowserEnv("http://127.0.0.1:3030", "/usr/local/bin/clowder")
	var openedOpts []browser.OpenOptions
	var revealedDirs []string
	nextOpenResult := browser.OpenResult{
		BrowserID:            "brave",
		BrowserName:          "Brave Browser",
		ExtensionsURL:        "brave://extensions",
		OpenedExtensionsPage: true,
		ActivatedBrowser:     true,
	}
	srv.detectBrowsersFn = func() []browser.BrowserInfo {
		return []browser.BrowserInfo{
			{ID: "brave", Name: "Brave Browser", ExtensionsURL: "brave://extensions", Running: true, IsDefault: true},
			{ID: "chrome", Name: "Google Chrome", ExtensionsURL: "chrome://extensions", Running: false, IsDefault: false},
		}
	}
	srv.openExtensionsFn = func(opts browser.OpenOptions) (browser.OpenResult, error) {
		openedOpts = append(openedOpts, opts)
		return nextOpenResult, nil
	}
	srv.revealDirFn = func(dir string) error {
		revealedDirs = append(revealedDirs, dir)
		return nil
	}
	defer srv.Close()

	doReq := func(method, path string, body any) *httptest.ResponseRecorder {
		var buf bytes.Buffer
		if body != nil {
			_ = json.NewEncoder(&buf).Encode(body)
		}
		req := httptest.NewRequest(method, path, &buf)
		req.Host = "127.0.0.1:3030"
		req.RemoteAddr = "127.0.0.1:54321"
		if body != nil {
			req.Header.Set("Content-Type", "application/json")
		}
		rec := httptest.NewRecorder()
		srv.Handler().ServeHTTP(rec, req)
		return rec
	}

	// 1. Status returns defaults & fixed extension ID
	rec := doReq(http.MethodGet, "/api/v1/browser/status", nil)
	if rec.Code != http.StatusOK {
		t.Fatalf("GET status: %d %s", rec.Code, rec.Body.String())
	}
	var stResp struct {
		ExtensionID      string                `json:"extensionId"`
		Config           browser.Config        `json:"config"`
		DetectedBrowsers []browser.BrowserInfo `json:"detectedBrowsers"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &stResp); err != nil {
		t.Fatal(err)
	}
	if stResp.ExtensionID != browser.ExtensionID {
		t.Fatalf("unexpected extensionId: %q", stResp.ExtensionID)
	}
	if len(stResp.DetectedBrowsers) != 2 || stResp.DetectedBrowsers[0].ID != "brave" {
		t.Fatalf("unexpected detectedBrowsers: %+v", stResp.DetectedBrowsers)
	}
	if stResp.Config.IdleTimeoutSec != 180 || stResp.Config.MaxTabsPerSession != 6 {
		t.Fatalf("unexpected default config: %+v", stResp.Config)
	}

	// 2. Update config persists to SQLite settings and survives a new Server instance
	rec = doReq(http.MethodPut, "/api/v1/browser/config", browser.Config{IdleTimeoutSec: 240, MaxTabsPerSession: 8})
	if rec.Code != http.StatusOK {
		t.Fatalf("PUT config: %d %s", rec.Code, rec.Body.String())
	}
	srv2 := New(st, nil, runtime.NewDefaultRegistry())
	defer srv2.Close()
	if got := srv2.browser.Config(); got.IdleTimeoutSec != 240 || got.MaxTabsPerSession != 8 {
		t.Fatalf("persisted config not restored: %+v", got)
	}

	// 3. Install to temp folder succeeds
	extDir := filepath.Join(t.TempDir(), "ext")
	rec = doReq(http.MethodPost, "/api/v1/browser/install", map[string]string{"dir": extDir})
	if rec.Code != http.StatusOK {
		t.Fatalf("POST install: %d %s", rec.Code, rec.Body.String())
	}
	if _, err := os.Stat(filepath.Join(extDir, "manifest.json")); err != nil {
		t.Fatalf("manifest.json not written: %v", err)
	}

	// 4. Enable MCP with openGuide=true adds clowder-browser & triggers Chrome + folder reveal
	rec = doReq(http.MethodPost, "/api/v1/browser/enable-mcp", map[string]any{"openGuide": true})
	if rec.Code != http.StatusOK {
		t.Fatalf("POST enable-mcp: %d %s", rec.Code, rec.Body.String())
	}
	view, err := mgr.View()
	if err != nil {
		t.Fatal(err)
	}
	found := false
	for _, m := range view.MCP {
		if m.Name == "clowder-browser" && m.Command == "/usr/local/bin/clowder" && len(m.Args) == 2 && m.Args[0] == "mcp" && m.Args[1] == "browser" {
			found = true
			break
		}
	}
	if !found {
		t.Fatalf("clowder-browser not found in library MCP: %+v", view.MCP)
	}
	if len(openedOpts) != 1 || openedOpts[0].ExtensionID != "" || openedOpts[0].ActivateOnFallback || len(revealedDirs) != 1 {
		t.Fatalf("expected Brave + Finder launch on enable-mcp, got opened=%+v revealed=%v", openedOpts, revealedDirs)
	}

	// 4b. When direct extensions-page navigation falls back to clipboard, enable-mcp does not steal focus to Finder
	nextOpenResult = browser.OpenResult{
		BrowserID:            "brave",
		BrowserName:          "Brave Browser",
		ExtensionsURL:        "brave://extensions",
		OpenedExtensionsPage: false,
		CopiedURL:            true,
		FallbackReason:       "apple_events_denied",
	}
	rec = doReq(http.MethodPost, "/api/v1/browser/enable-mcp", map[string]any{"openGuide": true, "browserHint": "brave"})
	if rec.Code != http.StatusOK {
		t.Fatalf("POST enable-mcp fallback: %d %s", rec.Code, rec.Body.String())
	}
	if len(revealedDirs) != 1 {
		t.Fatalf("fallback enable-mcp should not auto-reveal Finder and steal focus, got revealed=%v", revealedDirs)
	}

	// 4c. open-chrome with openBrowser=false only reveals folder without invoking browser opener
	rec = doReq(http.MethodPost, "/api/v1/browser/open-chrome", map[string]any{
		"openBrowser":  false,
		"revealFolder": true,
	})
	if rec.Code != http.StatusOK {
		t.Fatalf("POST open-chrome folder-only: %d %s", rec.Code, rec.Body.String())
	}
	if len(openedOpts) != 2 || len(revealedDirs) != 2 {
		t.Fatalf("expected folder-only reveal without extra openExtensions call; opened=%d revealed=%d", len(openedOpts), len(revealedDirs))
	}

	nextOpenResult = browser.OpenResult{
		BrowserID:            "brave",
		BrowserName:          "Brave Browser",
		ExtensionsURL:        "brave://extensions/?id=" + browser.ExtensionID,
		OpenedExtensionsPage: true,
		ActivatedBrowser:     true,
	}

	// 5. Uninstall removes clowder-browser from Library, deletes target extension dir, and opens extension detail page
	rec = doReq(http.MethodPost, "/api/v1/browser/uninstall", map[string]any{
		"removeFolder": true,
		"openChrome":   true,
		"dir":          extDir,
	})
	if rec.Code != http.StatusOK {
		t.Fatalf("POST uninstall: %d %s", rec.Code, rec.Body.String())
	}
	if _, err := os.Stat(extDir); !os.IsNotExist(err) {
		t.Fatalf("expected extDir to be removed on uninstall, err=%v", err)
	}
	viewAfter, _ := mgr.View()
	for _, m := range viewAfter.MCP {
		if m.Name == "clowder-browser" {
			t.Fatalf("clowder-browser still present after uninstall")
		}
	}
	if len(openedOpts) != 3 || openedOpts[2].ExtensionID != browser.ExtensionID || !openedOpts[2].ActivateOnFallback {
		t.Fatalf("expected uninstall to open browser extension details for %q, got %+v", browser.ExtensionID, openedOpts)
	}

	// 6. WebSocket rejects foreign Origin
	wsReq := httptest.NewRequest(http.MethodGet, "/api/v1/browser/ws", nil)
	wsReq.RemoteAddr = "127.0.0.1:54322"
	wsReq.Header.Set("Origin", "https://evil.example.com")
	wsRec := httptest.NewRecorder()
	srv.Handler().ServeHTTP(wsRec, wsReq)
	if wsRec.Code != http.StatusForbidden {
		t.Fatalf("expected 403 for foreign origin, got %d", wsRec.Code)
	}
}
