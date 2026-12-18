package server

import (
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/meow-club/clowder-ai-air/internal/plugins"
	"github.com/meow-club/clowder-ai-air/internal/runtime"
)

func TestExtensionManifestAndStaticView(t *testing.T) {
	pdir := filepath.Join(t.TempDir(), "plugins", "qext")
	if err := os.MkdirAll(filepath.Join(pdir, "dist"), 0o755); err != nil {
		t.Fatal(err)
	}
	for rel, body := range map[string]string{
		"clowder-plugin.json": `{"schemaVersion":2,"id":"qext","name":"Q Ext","kind":"extension","capabilities":["mcp-server"],"icon":"hero.svg","binary":{"name":"x"},"hook":{"command":["x"]},"uiSlots":[{"slot":"composer_toolbar","entry":"dist/index.html","title":"Quick"}],"contentProviders":[{"extensions":[".docx"],"entry":"dist/viewer.html","title":"Doc"}]}`,
		"hero.svg":            "<svg/>", "dist/index.html": "<script>ok</script>", "dist/viewer.html": "<p>v</p>", "dist/app.js": "1", "dist/data.json": "{}", "dist/other.html": "no",
	} {
		if err := os.WriteFile(filepath.Join(pdir, filepath.FromSlash(rel)), []byte(body), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	pm := plugins.NewManager(filepath.Dir(pdir), nil)
	pm.Reload()
	if _, ok := runtime.FindSpec("qext"); ok || len(pm.List()) != 1 || pm.List()[0].Status != "active" || len(pm.List()[0].Capabilities) != 0 || len(pm.List()[0].UiSlots) != 1 || len(pm.List()[0].ContentProviders) != 1 {
		t.Fatalf("bad extension info: %+v", pm.List())
	}
	s := &Server{plugins: pm, mux: http.NewServeMux()}
	s.registerRoutes()
	base := "/api/v1/plugins/qext/view/"
	get := func(p string) *httptest.ResponseRecorder {
		rec := httptest.NewRecorder()
		s.mux.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, p, nil))
		return rec
	}
	html := get(base + "dist/index.html")
	csp := html.Header().Get("Content-Security-Policy")
	if html.Code != http.StatusOK || html.Header().Get("X-Content-Type-Options") != "nosniff" || html.Header().Get("Cache-Control") != "no-store" || !strings.Contains(csp, "sandbox allow-scripts; default-src 'none';") || !strings.Contains(csp, "connect-src 'none'") || !strings.Contains(csp, "form-action 'none'") || !strings.Contains(csp, "frame-ancestors 'self'") || !strings.Contains(csp, base) {
		t.Fatalf("bad HTML response: %d %v", html.Code, html.Header())
	}
	for p, ok := range map[string]bool{base + "dist/viewer.html": true, base + "dist/app.js": true, base + "dist/data.json": true, "/api/v1/plugins/qext/assets/hero.svg": false, base + "clowder-plugin.json": false, base + "dist/other.html": false, base + "dist%2f..%2fclowder-plugin.json": false, base + "dist/app.js/": false} {
		if rec := get(p); (rec.Code == http.StatusOK) != ok {
			t.Fatalf("%s -> %d, want ok=%v", p, rec.Code, ok)
		}
	}
	if _, err := pm.SetEnabled("qext", false); err != nil || get(base+"dist/index.html").Code != http.StatusNotFound || len(pm.List()[0].UiSlots) != 0 || len(pm.List()[0].ContentProviders) != 0 {
		t.Fatalf("disabled extension leaked view or metadata: %+v err=%v", pm.List(), err)
	}
}
