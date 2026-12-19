package server

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"

	"github.com/meow-club/clowder-ai-air/internal/accounts"
	"github.com/meow-club/clowder-ai-air/internal/cliupdate"
	"github.com/meow-club/clowder-ai-air/internal/engine"
	"github.com/meow-club/clowder-ai-air/internal/library"
	"github.com/meow-club/clowder-ai-air/internal/plugins"
	"github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/store"
	"github.com/meow-club/clowder-ai-air/internal/usage"
)

func TestPluginHTTPEndpointsAndAssetServing(t *testing.T) {
	t.Cleanup(func() {
		runtime.RegisterPluginSpecs(nil)
		store.RegisterPluginCatCafePresets(nil)
		library.RegisterPluginTargets(nil)
		accounts.RegisterPluginDrivers(nil)
		accounts.RegisterPluginProviderSyncers(nil)
		usage.RegisterPluginQuotaSpecs(nil)
		cliupdate.RegisterPluginSpecs(nil)
	})

	dbPath := filepath.Join(t.TempDir(), "clowder.db")
	st, err := store.Open(dbPath)
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()

	reg := runtime.NewDefaultRegistry()
	eng := engine.New(st, reg)
	srv := New(st, eng, reg)
	defer srv.Close()

	pluginsDir := filepath.Join(t.TempDir(), "plugins")
	pm := plugins.NewManager(pluginsDir, reg)
	srv.SetPluginsManager(pm)

	// Prepare a local plugin directory to install via HTTP API.
	srcPlugin := filepath.Join(t.TempDir(), "samplecli")
	if err := os.MkdirAll(filepath.Join(srcPlugin, "assets"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(srcPlugin, "assets", "icon.png"), []byte("FAKEPNG"), 0o644); err != nil {
		t.Fatal(err)
	}
	mf := `{
		"schemaVersion": 1,
		"id": "samplecli",
		"version": "1.0.0",
		"name": "Sample CLI",
		"color": "#336699",
		"icon": "assets/icon.png",
		"binary": {"name": "samplecli"},
		"runtime": {"protocol": "acp"}
	}`
	if err := os.WriteFile(filepath.Join(srcPlugin, "clowder-plugin.json"), []byte(mf), 0o644); err != nil {
		t.Fatal(err)
	}

	h := srv.Handler()

	// 1. POST /api/v1/plugins/install
	body, _ := json.Marshal(map[string]any{"source": srcPlugin})
	req := httptest.NewRequest(http.MethodPost, "/api/v1/plugins/install", bytes.NewReader(body))
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("install returned %d: %s", rec.Code, rec.Body.String())
	}

	for _, tc := range []struct{ path, body, contains string }{
		{"check-updates", "", `"checkable":true`},
		{"check-updates", `{"id":"other"}`, `"updates":[]`},
		{"samplecli/update", "", `"status":"unchanged"`},
		{"update-all", "", `"status":"unchanged"`},
		{"update-all", `{"ids":["other"]}`, `"status":"failed"`},
		{"update-all", `{"ids":[]}`, `"results":[]`},
	} {
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/api/v1/plugins/"+tc.path, bytes.NewBufferString(tc.body)))
		if rec.Code != 200 || !bytes.Contains(rec.Body.Bytes(), []byte(tc.contains)) {
			t.Fatalf("%s: %d %s", tc.path, rec.Code, rec.Body.String())
		}
	}
	// 2. GET /api/v1/plugins
	rec = httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/v1/plugins", nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("list returned %d: %s", rec.Code, rec.Body.String())
	}
	var listResp struct {
		Plugins []plugins.PluginInfo `json:"plugins"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &listResp); err != nil || len(listResp.Plugins) != 1 || listResp.Plugins[0].ID != "samplecli" {
		t.Fatalf("unexpected list response: %s", rec.Body.String())
	}

	// 3. GET /api/v1/plugins/samplecli/assets/icon.png -> 200
	rec = httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/v1/plugins/samplecli/assets/icon.png", nil))
	if rec.Code != http.StatusOK || rec.Body.String() != "FAKEPNG" {
		t.Fatalf("asset serving failed: code=%d body=%q", rec.Code, rec.Body.String())
	}

	// 4. Non-image file or traversal -> 404
	rec = httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/v1/plugins/samplecli/assets/clowder-plugin.json", nil))
	if rec.Code != http.StatusNotFound {
		t.Fatalf("expected 404 for non-image asset, got %d", rec.Code)
	}

	// 5. PATCH disable & DELETE remove
	rec = httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest(http.MethodPatch, "/api/v1/plugins/samplecli", bytes.NewBufferString(`{"enabled":false}`)))
	if rec.Code != http.StatusOK {
		t.Fatalf("disable failed: %d %s", rec.Code, rec.Body.String())
	}
	rec = httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest(http.MethodDelete, "/api/v1/plugins/samplecli", nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("remove failed: %d %s", rec.Code, rec.Body.String())
	}
}
