package server

import (
	"bytes"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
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
	t.Parallel()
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

func TestPluginHTTPConcurrentInstallRevision(t *testing.T) {
	t.Parallel()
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

	pm := plugins.NewManager(filepath.Join(t.TempDir(), "plugins"), reg)
	srv.SetPluginsManager(pm)
	h := srv.Handler()

	const count = 3
	sources := make([]string, count)
	for i := 0; i < count; i++ {
		id := fmt.Sprintf("httpcli%d", i+1)
		dir := filepath.Join(t.TempDir(), id)
		if err := os.MkdirAll(dir, 0o755); err != nil {
			t.Fatal(err)
		}
		mf := fmt.Sprintf(`{"schemaVersion":1,"id":%q,"version":"1.0.0","name":"HTTP %d","binary":{"name":%q},"runtime":{"protocol":"acp"}}`, id, i+1, id)
		if err := os.WriteFile(filepath.Join(dir, "clowder-plugin.json"), []byte(mf), 0o644); err != nil {
			t.Fatal(err)
		}
		sources[i] = dir
	}

	type installResp struct {
		Plugins  []plugins.PluginInfo `json:"plugins"`
		Revision uint64               `json:"revision"`
	}
	resps := make([]installResp, count)
	var wg sync.WaitGroup
	errs := make(chan error, count)
	for i, src := range sources {
		wg.Add(1)
		go func(idx int, s string) {
			defer wg.Done()
			body, _ := json.Marshal(map[string]any{"source": s})
			rec := httptest.NewRecorder()
			h.ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/api/v1/plugins/install", bytes.NewReader(body)))
			if rec.Code != http.StatusOK {
				errs <- fmt.Errorf("install %d returned %d: %s", idx, rec.Code, rec.Body.String())
				return
			}
			if err := json.Unmarshal(rec.Body.Bytes(), &resps[idx]); err != nil {
				errs <- err
			}
		}(i, src)
	}
	wg.Wait()
	close(errs)
	for err := range errs {
		t.Fatal(err)
	}

	var maxRev uint64
	var latestCount int
	for _, r := range resps {
		if r.Revision == 0 {
			t.Fatalf("expected non-zero revision in install response: %+v", r)
		}
		if r.Revision > maxRev {
			maxRev = r.Revision
			latestCount = len(r.Plugins)
		}
	}
	if latestCount != count {
		t.Fatalf("expected latest revision (%d) to contain %d plugins, got %d", maxRev, count, latestCount)
	}
}

func TestPluginHTTPInstallLocalGitFileURI(t *testing.T) {
	t.Cleanup(func() {
		runtime.RegisterPluginSpecs(nil)
		store.RegisterPluginCatCafePresets(nil)
		library.RegisterPluginTargets(nil)
		accounts.RegisterPluginDrivers(nil)
		accounts.RegisterPluginProviderSyncers(nil)
		usage.RegisterPluginQuotaSpecs(nil)
		cliupdate.RegisterPluginSpecs(nil)
	})

	repoDir := filepath.Join(t.TempDir(), "plugin-file-url-repo")
	pluginDir := filepath.Join(repoDir, "probe-plugin")
	if err := os.MkdirAll(pluginDir, 0o755); err != nil {
		t.Fatal(err)
	}
	mf := `{"schemaVersion":1,"id":"probe-plugin","version":"1.0.0","name":"Probe Plugin","binary":{"name":"probe-plugin"},"runtime":{"protocol":"acp"}}`
	if err := os.WriteFile(filepath.Join(pluginDir, "clowder-plugin.json"), []byte(mf), 0o644); err != nil {
		t.Fatal(err)
	}
	runGit := func(args ...string) {
		t.Helper()
		cmd := exec.Command("git", args...)
		cmd.Dir = repoDir
		cmd.Env = append(os.Environ(),
			"GIT_AUTHOR_NAME=test",
			"GIT_AUTHOR_EMAIL=test@example.com",
			"GIT_COMMITTER_NAME=test",
			"GIT_COMMITTER_EMAIL=test@example.com",
		)
		if out, err := cmd.CombinedOutput(); err != nil {
			t.Fatalf("git %v failed: %v\n%s", args, err, string(out))
		}
	}
	runGit("init")
	runGit("add", ".")
	runGit("commit", "-m", "initial")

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

	pm := plugins.NewManager(filepath.Join(t.TempDir(), "plugins"), reg)
	srv.SetPluginsManager(pm)
	h := srv.Handler()

	slashPath := filepath.ToSlash(repoDir)
	trimmedPath := strings.TrimPrefix(slashPath, "/")
	twoSlashURI := "file://" + slashPath
	threeSlashURI := "file:///" + trimmedPath
	localhostURI := "file://localhost/" + trimmedPath
	upperLocalhostURI := "file://LOCALHOST/" + trimmedPath

	for _, tc := range []struct {
		name       string
		source     string
		wantSource string
	}{
		{name: "two-slash file URI", source: twoSlashURI, wantSource: twoSlashURI},
		{name: "three-slash file URI", source: threeSlashURI, wantSource: threeSlashURI},
		{name: "localhost file URI", source: localhostURI, wantSource: threeSlashURI},
		{name: "uppercase LOCALHOST file URI", source: upperLocalhostURI, wantSource: threeSlashURI},
	} {
		t.Run(tc.name, func(t *testing.T) {
			body, _ := json.Marshal(map[string]any{"source": tc.source, "subpath": "probe-plugin"})
			rec := httptest.NewRecorder()
			h.ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/api/v1/plugins/install", bytes.NewReader(body)))
			if rec.Code != http.StatusOK {
				t.Fatalf("POST /api/v1/plugins/install (%q) returned %d: %s", tc.source, rec.Code, rec.Body.String())
			}
			var resp struct {
				Installed []plugins.PluginInfo `json:"installed"`
			}
			if err := json.Unmarshal(rec.Body.Bytes(), &resp); err != nil {
				t.Fatalf("unmarshal response: %v (%s)", err, rec.Body.String())
			}
			if len(resp.Installed) != 1 || resp.Installed[0].ID != "probe-plugin" || resp.Installed[0].SourceType != "git" {
				t.Fatalf("unexpected install result for %q: %+v", tc.source, resp.Installed)
			}
			if resp.Installed[0].Source != tc.wantSource {
				t.Fatalf("installed source for %q = %q, want %q", tc.source, resp.Installed[0].Source, tc.wantSource)
			}
			checkRec := httptest.NewRecorder()
			h.ServeHTTP(checkRec, httptest.NewRequest(http.MethodPost, "/api/v1/plugins/check-updates", bytes.NewBufferString(`{"id":"probe-plugin"}`)))
			if checkRec.Code != http.StatusOK || !bytes.Contains(checkRec.Body.Bytes(), []byte(`"checkable":true`)) || bytes.Contains(checkRec.Body.Bytes(), []byte(`"error":`)) {
				t.Fatalf("check-updates after %q returned %d: %s", tc.source, checkRec.Code, checkRec.Body.String())
			}
		})
	}

	// Verify percent-encoded path with spaces under file://localhost/... works end-to-end.
	spacedRepoDir := filepath.Join(t.TempDir(), "plugin file repo")
	spacedPluginDir := filepath.Join(spacedRepoDir, "spaced-plugin")
	if err := os.MkdirAll(spacedPluginDir, 0o755); err != nil {
		t.Fatal(err)
	}
	spacedMF := `{"schemaVersion":1,"id":"spaced-plugin","version":"1.0.0","name":"Spaced Plugin","binary":{"name":"spaced-plugin"},"runtime":{"protocol":"acp"}}`
	if err := os.WriteFile(filepath.Join(spacedPluginDir, "clowder-plugin.json"), []byte(spacedMF), 0o644); err != nil {
		t.Fatal(err)
	}
	runGitIn := func(dir string, args ...string) {
		t.Helper()
		cmd := exec.Command("git", args...)
		cmd.Dir = dir
		cmd.Env = append(os.Environ(),
			"GIT_AUTHOR_NAME=test",
			"GIT_AUTHOR_EMAIL=test@example.com",
			"GIT_COMMITTER_NAME=test",
			"GIT_COMMITTER_EMAIL=test@example.com",
		)
		if out, err := cmd.CombinedOutput(); err != nil {
			t.Fatalf("git %v failed: %v\n%s", args, err, string(out))
		}
	}
	runGitIn(spacedRepoDir, "init")
	runGitIn(spacedRepoDir, "add", ".")
	runGitIn(spacedRepoDir, "commit", "-m", "initial")

	encodedSpacedPath := strings.ReplaceAll(strings.TrimPrefix(filepath.ToSlash(spacedRepoDir), "/"), " ", "%20")
	spacedSource := "file://localhost/" + encodedSpacedPath
	wantSpacedSource := "file:///" + encodedSpacedPath
	t.Run("localhost percent-encoded spaced path", func(t *testing.T) {
		body, _ := json.Marshal(map[string]any{"source": spacedSource, "subpath": "spaced-plugin"})
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/api/v1/plugins/install", bytes.NewReader(body)))
		if rec.Code != http.StatusOK {
			t.Fatalf("POST /api/v1/plugins/install (%q) returned %d: %s", spacedSource, rec.Code, rec.Body.String())
		}
		var resp struct {
			Installed []plugins.PluginInfo `json:"installed"`
		}
		if err := json.Unmarshal(rec.Body.Bytes(), &resp); err != nil {
			t.Fatalf("unmarshal response: %v (%s)", err, rec.Body.String())
		}
		if len(resp.Installed) != 1 || resp.Installed[0].ID != "spaced-plugin" || resp.Installed[0].SourceType != "git" || resp.Installed[0].Source != wantSpacedSource {
			t.Fatalf("unexpected spaced install result: %+v (want source=%q)", resp.Installed, wantSpacedSource)
		}
	})

	for _, bad := range []string{
		"file://server/share/repo",
		"file://192.0.2.1/share/repo",
		"file:////192.0.2.1/share/repo",
		`file://C://192.0.2.1/share/repo`,
		`file://C:\\192.0.2.1\share`,
		"file://user@localhost/C:/repo",
		"file://localhost:80/C:/repo",
		"file://localhost//server/share",
	} {
		body, _ := json.Marshal(map[string]any{"source": bad})
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/api/v1/plugins/install", bytes.NewReader(body)))
		if rec.Code != http.StatusBadRequest {
			t.Fatalf("POST /api/v1/plugins/install (%q) returned %d, want 400: %s", bad, rec.Code, rec.Body.String())
		}
	}
}
