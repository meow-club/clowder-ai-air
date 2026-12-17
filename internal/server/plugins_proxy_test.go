package server

import (
	"bytes"
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/meow-club/clowder-ai-air/internal/plugins"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

func TestPluginSurfaceAndReadGrants(t *testing.T) {
	s, _ := setupIngressTestServer(t)
	pm := plugins.NewManager(t.TempDir(), nil)
	s.plugins = pm
	src := t.TempDir()
	put := func(path, content string) {
		t.Helper()
		if err := os.WriteFile(path, []byte(content), 0600); err != nil {
			t.Fatal(err)
		}
	}
	put(filepath.Join(src, plugins.ManifestFileName), `{"schemaVersion":2,"id":"office","name":"文档","contentProviders":[{"extensions":[".docx"],"entry":"view.html"}]}`)
	put(filepath.Join(src, "view.html"), "<h1>Preview</h1>")
	if _, err := pm.Install(t.Context(), plugins.InstallRequest{Source: src}); err != nil {
		t.Fatal(err)
	}
	root := t.TempDir()
	p, err := s.store.EnsureProject(t.Context(), "test", root)
	if err != nil {
		t.Fatal(err)
	}
	tp, err := s.store.CreateTopic(t.Context(), store.Topic{Title: "test"}, []string{p.ID})
	if err != nil {
		t.Fatal(err)
	}
	call := func(path string, body map[string]string, status int) *httptest.ResponseRecorder {
		t.Helper()
		method := http.MethodPost
		if body == nil {
			method = http.MethodGet
		}
		b, _ := json.Marshal(body)
		req := httptest.NewRequest(method, "/api/v1/plugins/office/"+path, bytes.NewReader(b))
		w := httptest.NewRecorder()
		s.Handler().ServeHTTP(w, req)
		if w.Code != status {
			t.Fatalf("%s got %d: %s", path, w.Code, w.Body.String())
		}
		return w
	}
	w := call("surface/view.html", nil, 200)
	if !strings.Contains(w.Header().Get("Content-Security-Policy"), "sandbox allow-scripts allow-forms;") || !strings.Contains(w.Body.String(), "Preview") {
		t.Fatal("missing sandbox or body")
	}
	call("surface/clowder-plugin.json", nil, 404)
	file := filepath.Join(root, "report.DOCX")
	put(file, "original")
	outside := filepath.Join(t.TempDir(), "report.docx")
	put(outside, "private")
	for _, bad := range []string{outside, "../report.docx", "secret.txt", ".git/secret.docx"} {
		call("handle", map[string]string{"topicId": tp.ID, "path": bad}, 403)
	}
	secret := filepath.Join(root, ".env")
	put(secret, "private")
	link := filepath.Join(root, "alias.docx")
	if err := os.Symlink(secret, link); err == nil {
		call("handle", map[string]string{"topicId": tp.ID, "path": link}, 403)
	}
	var grant map[string]string
	w = call("handle", map[string]string{"topicId": tp.ID, "path": file}, 200)
	if json.Unmarshal(w.Body.Bytes(), &grant) != nil || grant["sha256"] != fmt.Sprintf("%x", sha256.Sum256([]byte("original"))) || grant["handle"] == "" {
		t.Fatal("invalid grant")
	}
	call("read", map[string]string{"handle": "forged"}, 403)
	if call("read", grant, 200).Body.String() != "original" {
		t.Fatal("wrong snapshot")
	}
	put(file, "changed")
	call("read", grant, 403)
	put(file, "original")
	if _, err = pm.SetEnabled("office", false); err != nil {
		t.Fatal(err)
	}
	call("read", grant, 403)
	call("surface/view.html", nil, 404)
	if _, err = pm.SetEnabled("office", true); err != nil {
		t.Fatal(err)
	}
	call("read", grant, 403)
}
