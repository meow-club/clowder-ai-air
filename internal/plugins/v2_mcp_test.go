package plugins

import (
	"bytes"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/meow-club/clowder-ai-air/internal/library"
)

func TestManagedMCPContextAndRemoval(t *testing.T) {
	home := t.TempDir()
	for _, folder := range []string{".claude", ".codex"} {
		if err := os.MkdirAll(filepath.Join(home, folder), 0700); err != nil {
			t.Fatal(err)
		}
	}
	lib := library.NewManager(filepath.Join(home, "library"), library.Options{HomeDir: home, DisablePATH: true})
	ts := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		for key, value := range map[string]string{"Agent-ID": "a", "Topic-ID": "t", "Project-Path": home} {
			if got := r.Header.Get("X-Clowder-" + key); got != value {
				t.Errorf("%s got %q want %q", key, got, value)
			}
		}
		fmt.Fprint(w, `{"jsonrpc":"2.0","id":1,"result":{}}`)
	}))
	defer ts.Close()
	t.Setenv("CLOWDER_AGENT_ID", "a")
	t.Setenv("CLOWDER_TOPIC_ID", "t")
	t.Setenv("CLOWDER_PROJECT_PATH", home)
	src := t.TempDir()
	writeTestFile(t, filepath.Join(src, ManifestFileName), fmt.Sprintf(`{"schemaVersion":2,"id":"p","name":"local","mcpServers":[{"transport":"http","name":"tool","url":"%s/mcp","scopes":["project"]}]}`, ts.URL))
	m := NewManager(filepath.Join(home, "plugins"), nil)
	if _, err := m.Install(t.Context(), InstallRequest{Source: src}); err != nil {
		t.Fatal(err)
	}
	m.StartExtensions(lib, "clowder")
	defer m.Close()
	check := func(want bool) {
		t.Helper()
		for _, path := range []string{".claude.json", ".codex/config.toml"} {
			b, err := os.ReadFile(filepath.Join(home, path))
			if want && strings.HasSuffix(path, ".toml") && !bytes.Contains(b, []byte("CLOWDER_PROJECT_PATH")) {
				t.Errorf("missing env_vars: %s", b)
			}
			if err != nil || bytes.Contains(b, []byte("p-tool")) != want {
				t.Errorf("%s, want plugin=%t, got %s, err %v", path, want, b, err)
			}
		}
	}
	check(true)
	var out bytes.Buffer
	args := []string{m.Dir(), "p", "tool"}
	if err := ServeMCP(args, strings.NewReader("{}\n"), &out); err != nil || !strings.Contains(out.String(), "result") {
		t.Fatalf("bridge: %q %v", out.String(), err)
	}
	if _, err := m.SetEnabled("p", false); err != nil {
		t.Fatal(err)
	}
	check(false)
	if err := ServeMCP(args, strings.NewReader("{}\n"), &out); err == nil {
		t.Fatal("disabled plugin still active")
	}
}

func TestStdioChild(t *testing.T) {
	if os.Getenv("CLOWDER_PLUGIN_ID") != "local-mock" {
		return
	}
	var line string
	fmt.Fscanln(os.Stdin, &line)
	fmt.Fprint(os.Stdout, line, ":", os.Getenv("CLOWDER_AGENT_ID"), ":", os.Getenv("CLOWDER_TOPIC_ID"), ":", os.Getenv("CLOWDER_PROJECT_PATH"), ":", os.Getenv("CLOWDER_API_TOKEN"))
	os.Exit(0)
}

func TestStdioRoundTrip(t *testing.T) {
	src := t.TempDir()
	exe, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	b, err := os.ReadFile(exe)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(binaryPath(src, "mock"), b, 0755); err != nil {
		t.Fatal(err)
	}
	writeTestFile(t, filepath.Join(src, ManifestFileName), `{"schemaVersion":2,"id":"local-mock","name":"mock","mcpServers":[{"name":"stdio","transport":"stdio","command":["mock","-test.run=^TestStdioChild$"]}]}`)
	m := NewManager(filepath.Join(t.TempDir(), "plugins"), nil)
	if _, err := m.Install(t.Context(), InstallRequest{Source: src}); err != nil {
		t.Fatal(err)
	}
	t.Setenv("CLOWDER_AGENT_ID", "a")
	t.Setenv("CLOWDER_TOPIC_ID", "t")
	t.Setenv("CLOWDER_PROJECT_PATH", "项目")
	t.Setenv("CLOWDER_API_TOKEN", "private")
	var out bytes.Buffer
	if err := ServeMCP([]string{m.Dir(), "local-mock", "stdio"}, strings.NewReader("ping\n"), &out); err != nil || out.String() != "ping:a:t:项目:" {
		t.Fatalf("%q: %v", out.String(), err)
	}
}

func TestV1UnknownExtensionShapes(t *testing.T) {
	dir := t.TempDir()
	writeTestFile(t, filepath.Join(dir, ManifestFileName), `{"schemaVersion":1,"id":"test","name":"test","binary":{"name":"test"},"runtime":{"protocol":"acp"},"hooks":{"other":1},"capabilities":"vendor","uiSlots":true}`)
	if mf, err := ParseManifest(dir); err != nil || len(mf.UISlots) > 0 {
		t.Fatal(mf, err)
	}
}
