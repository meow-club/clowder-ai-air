package server

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"

	"github.com/meow-club/clowder-ai-air/internal/library"
	"github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/store"
	"github.com/meow-club/clowder-ai-air/internal/websearch"
)

func TestWebSearchHTTPConfigEnableAndUninstall(t *testing.T) {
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

	// 1. Default status is keyless ready
	rec := doReq(http.MethodGet, "/api/v1/web-search/status", nil)
	if rec.Code != http.StatusOK {
		t.Fatalf("GET status: %d %s", rec.Code, rec.Body.String())
	}
	var stResp struct {
		Ready  bool             `json:"ready"`
		Config websearch.Config `json:"config"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &stResp); err != nil {
		t.Fatal(err)
	}
	if !stResp.Ready || !stResp.Config.CodexEnabled || !stResp.Config.ContextDevEnabled {
		t.Fatalf("unexpected default status: %+v", stResp)
	}

	// 2. Save config persists to SQLite and restores on restart
	newCfg := websearch.Config{
		DefaultCount:      8,
		CodexEnabled:      true,
		ContextDevEnabled: false,
		YouFreeEnabled:    true,
		APIs:              []websearch.SearchAPI{{Vendor: "searxng", URL: "https://search.local"}},
	}
	rec = doReq(http.MethodPut, "/api/v1/web-search/config", newCfg)
	if rec.Code != http.StatusOK {
		t.Fatalf("PUT config: %d %s", rec.Code, rec.Body.String())
	}
	srv2 := New(st, nil, runtime.NewDefaultRegistry())
	defer srv2.Close()
	if got := srv2.webSearch.Config(); got.DefaultCount != 8 || got.ContextDevEnabled || len(got.APIs) != 1 {
		t.Fatalf("persisted websearch config not restored: %+v", got)
	}

	// 3. Enable MCP registers clowder-web-search in Library
	rec = doReq(http.MethodPost, "/api/v1/web-search/enable-mcp", nil)
	if rec.Code != http.StatusOK {
		t.Fatalf("POST enable-mcp: %d %s", rec.Code, rec.Body.String())
	}
	view, _ := mgr.View()
	found := false
	for _, m := range view.MCP {
		if m.Name == "clowder-web-search" && m.Command == "/usr/local/bin/clowder" && len(m.Args) == 2 && m.Args[0] == "mcp" && m.Args[1] == "web-search" {
			found = true
			break
		}
	}
	if !found {
		t.Fatalf("clowder-web-search not found in library MCP: %+v", view.MCP)
	}

	// 4. Uninstall removes clowder-web-search from Library
	rec = doReq(http.MethodPost, "/api/v1/web-search/uninstall", map[string]any{"resetConfig": false})
	if rec.Code != http.StatusOK {
		t.Fatalf("POST uninstall: %d %s", rec.Code, rec.Body.String())
	}
	viewAfter, _ := mgr.View()
	for _, m := range viewAfter.MCP {
		if m.Name == "clowder-web-search" {
			t.Fatalf("clowder-web-search still present after uninstall")
		}
	}
}
