// internal/plugins/scanner_test.go
package plugins

import (
	"crypto/sha256"
	"encoding/binary"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strings"

	"testing"
)

func scanTestWrite(t *testing.T, root, rel string, data []byte) {
	t.Helper()
	p := filepath.Join(root, filepath.FromSlash(rel))
	if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
		t.Fatalf("mkdir for %s: %v", rel, err)
	}
	if err := os.WriteFile(p, data, 0o644); err != nil {
		t.Fatalf("write %s: %v", rel, err)
	}
}

func scanTestDigest(t *testing.T, files map[string][]byte) string {
	t.Helper()
	names := make([]string, 0, len(files))
	for name := range files {
		names = append(names, name)
	}
	slices.Sort(names)
	h := sha256.New()
	var n [8]byte
	for _, name := range names {
		binary.BigEndian.PutUint64(n[:], uint64(len(name)))
		h.Write(n[:])
		h.Write([]byte(name))
		binary.BigEndian.PutUint64(n[:], uint64(len(files[name])))
		h.Write(n[:])
		h.Write(files[name])
	}
	return fmt.Sprintf("%x", h.Sum(nil))
}

func TestScannerLocalPath(t *testing.T) {
	cases := []struct {
		in   string
		want bool
	}{
		{"clowder-plugin.json", true},
		{"ui/index.html", true},
		{"bin/air-memory.exe", true},
		{"a/b/c.txt", true},
		{"", false},
		{"/", false},
		{"/etc/passwd", false},
		{"\\ui\\index.html", false},
		{"ui\\index.html", false},
		{"C:/ui/index.html", false},
		{"C:ui.html", false},
		{"ui/index.html:stream", false},
		{"../ui/index.html", false},
		{"ui/../index.html", false},
		{"ui/./index.html", false},
		{"ui//index.html", false},
		{"ui/index.html/", false},
		{".", false},
		{"..", false},
		{"ui/index\x00.html", false},
	}
	for _, tc := range cases {
		if got := localPath(tc.in); got != tc.want {
			t.Errorf("localPath(%q) = %v, want %v", tc.in, got, tc.want)
		}
	}
}

func TestScannerBinaryPath(t *testing.T) {
	dir := t.TempDir()
	for _, name := range []string{"bin/tool", "bin/tool.exe", "bin/tool.EXE"} {
		got := binaryPath(dir, name)
		want := filepath.Join(dir, filepath.FromSlash(name))
		if runtime.GOOS == "windows" && !strings.EqualFold(filepath.Ext(filepath.FromSlash(name)), ".exe") {
			want += ".exe"
		}
		if got != want {
			t.Errorf("binaryPath(%q, %q) = %q, want %q", dir, name, got, want)
		}
	}
}

func TestScanPackageHash(t *testing.T) {
	dir := t.TempDir()
	toolRel := "bin/tool"
	if runtime.GOOS == "windows" {
		toolRel += ".exe"
	}
	files := map[string][]byte{
		"clowder-plugin.json": []byte("{}"),
		"ui/index.html":       []byte("<html>index</html>"),
		"ui/preview.html":     []byte("<html>preview</html>"),
		toolRel:               []byte("tool-binary"),
		"empty.txt":           []byte{},
	}
	mf := Manifest{
		SchemaVersion: 2,
		ID:            "scan",
		Name:          "Scan",
		Version:       "1.0.0",
		Extensions: Extensions{
			Capabilities:     []string{"ui-slot", "mcp-server", "content-provider"},
			UISlots:          []Surface{{Slot: "settings_tab", Entry: "ui/index.html"}},
			MCPServers:       []MCP{{Name: "tool", Transport: "stdio", Command: []string{"bin/tool"}}},
			ContentProviders: []Surface{{Extensions: []string{".docx"}, Entry: "ui/preview.html"}},
		},
	}
	for rel, data := range files {
		scanTestWrite(t, dir, rel, data)
	}
	got, err := scanPackage(dir, mf)
	if err != nil {
		t.Fatalf("scanPackage: %v", err)
	}
	want := scanTestDigest(t, files)
	if got != want {
		t.Fatalf("digest = %s, want %s", got, want)
	}
	if len(got) != 64 {
		t.Fatalf("digest length = %d, want 64", len(got))
	}
	again, err := scanPackage(dir, mf)
	if err != nil {
		t.Fatalf("scanPackage second call: %v", err)
	}
	if again != got {
		t.Fatalf("non-deterministic digest: %s vs %s", got, again)
	}
	scanTestWrite(t, dir, ".git/HEAD", []byte("ref: refs/heads/main\n"))
	scanTestWrite(t, dir, ".git/objects/aa/bb", []byte("junk"))
	scanTestWrite(t, dir, "sub/.git/config", []byte("ignored"))
	withGit, err := scanPackage(dir, mf)
	if err != nil {
		t.Fatalf("scanPackage with git: %v", err)
	}
	if withGit != want {
		t.Fatalf("digest changed after adding .git: %s, want %s", withGit, want)
	}
	scanTestWrite(t, dir, ".git/HEAD", []byte("changed"))
	afterChange, err := scanPackage(dir, mf)
	if err != nil {
		t.Fatalf("scanPackage after .git change: %v", err)
	}
	if afterChange != want {
		t.Fatalf("digest changed after .git edit: %s, want %s", afterChange, want)
	}
}

func TestScanPackageRejectsLinks(t *testing.T) {
	t.Run("file symlink", func(t *testing.T) {
		dir := t.TempDir()
		scanTestWrite(t, dir, "ui/index.html", []byte("ok"))
		if err := os.Symlink(filepath.Join(dir, "ui", "index.html"), filepath.Join(dir, "link.html")); err != nil {
			t.Skipf("symlink unsupported: %v", err)
		}
		if _, err := scanPackage(dir, Manifest{SchemaVersion: 2}); err == nil {
			t.Fatal("expected symlink rejection")
		}
	})
	t.Run("dir symlink", func(t *testing.T) {
		dir := t.TempDir()
		scanTestWrite(t, dir, "ui/index.html", []byte("ok"))
		if err := os.Symlink(filepath.Join(dir, "ui"), filepath.Join(dir, "linked")); err != nil {
			t.Skipf("symlink unsupported: %v", err)
		}
		if _, err := scanPackage(dir, Manifest{SchemaVersion: 2}); err == nil {
			t.Fatal("expected directory symlink rejection")
		}
	})
}

func TestScanPackageRootMustBeDirectory(t *testing.T) {
	root := filepath.Join(t.TempDir(), "not-a-dir")
	if err := os.WriteFile(root, []byte("x"), 0o644); err != nil {
		t.Fatal(err)
	}
	if _, err := scanPackage(root, Manifest{SchemaVersion: 2}); err == nil {
		t.Fatal("expected root not directory error")
	}
}

func scanTestLoopback(t *testing.T) string {
	t.Helper()
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {}))
	t.Cleanup(srv.Close)
	return srv.URL + "/mcp"
}

func scanTestManifest(base string) Manifest {
	return Manifest{Extensions: Extensions{
		Capabilities: []string{"ui-slot", "mcp-server", "content-provider"},
		UISlots: []Surface{
			{Slot: "settings_tab", Title: "设置", Entry: "ui/index.html"},
			{Slot: "scene_tab", Entry: "ui/scene.html"},
		},
		MCPServers: []MCP{
			{Name: "std", Transport: "stdio", Command: []string{"bin/tool", "serve"}, Scopes: []string{"global", "agent"}},
			{Name: "web", Transport: "http", URL: base, Command: []string{"bin/tool"}, Scopes: []string{"project"}},
		},
		Hooks:            []string{"turn.before", "turn.after", "topic.sealed"},
		ContentProviders: []Surface{{Title: "文档", Entry: "ui/prov.html", Extensions: []string{".docx", ".xlsx"}}},
	}}
}

func TestPluginValidateV2(t *testing.T) {
	base := scanTestLoopback(t)
	m := scanTestManifest(base)
	if err := m.validateV2(); err != nil {
		t.Fatalf("valid manifest: %v", err)
	}
	m.Capabilities = []string{"content-provider", "ui-slot", "mcp-server"}
	if err := m.validateV2(); err != nil {
		t.Fatalf("reordered capabilities: %v", err)
	}
	m.Capabilities = nil
	if err := m.validateV2(); err != nil {
		t.Fatalf("absent capabilities: %v", err)
	}
	mutations := []struct {
		name   string
		mutate func(*Manifest)
	}{
		{"capabilities missing", func(m *Manifest) { m.Capabilities = []string{"ui-slot", "mcp-server"} }},
		{"capabilities extra", func(m *Manifest) { m.Capabilities = []string{"ui-slot", "mcp-server", "content-provider", "hooks"} }},
		{"capabilities duplicate", func(m *Manifest) { m.Capabilities = []string{"ui-slot", "ui-slot", "content-provider"} }},
		{"capabilities unknown", func(m *Manifest) { m.Capabilities = []string{"ui-slot", "mcp-server", "unknown"} }},
		{"capabilities present but empty", func(m *Manifest) { m.Capabilities = []string{} }},
		{"unknown ui slot", func(m *Manifest) { m.UISlots[0].Slot = "toolbar" }},
		{"duplicate ui slot", func(m *Manifest) { m.UISlots[1].Slot = "settings_tab" }},
		{"ui entry not html", func(m *Manifest) { m.UISlots[0].Entry = "ui/index.js" }},
		{"ui entry traversal", func(m *Manifest) { m.UISlots[0].Entry = "../ui/index.html" }},
		{"ui entry backslash", func(m *Manifest) { m.UISlots[0].Entry = `ui\index.html` }},
		{"content provider empty extensions", func(m *Manifest) { m.ContentProviders[0].Extensions = nil }},
		{"content extension no dot", func(m *Manifest) { m.ContentProviders[0].Extensions = []string{"docx"} }},
		{"content extension duplicate", func(m *Manifest) { m.ContentProviders[0].Extensions = []string{".docx", ".docx"} }},
		{"content provider duplicate extension", func(m *Manifest) {
			m.ContentProviders = append(m.ContentProviders, Surface{Entry: "ui/prov.html", Extensions: []string{".docx"}})
		}},
		{"content entry not html", func(m *Manifest) { m.ContentProviders[0].Entry = "ui/prov.htm" }},
		{"empty mcp name", func(m *Manifest) { m.MCPServers[0].Name = "" }},
		{"duplicate mcp name", func(m *Manifest) { m.MCPServers[1].Name = "std" }},
		{"bad transport", func(m *Manifest) { m.MCPServers[0].Transport = "sse" }},
		{"bad scope", func(m *Manifest) { m.MCPServers[1].Scopes = []string{"session"} }},
		{"duplicate scope", func(m *Manifest) { m.MCPServers[1].Scopes = []string{"project", "project"} }},
		{"stdio without command", func(m *Manifest) { m.MCPServers[0].Command = nil }},
		{"stdio with url", func(m *Manifest) { m.MCPServers[0].URL = base }},
		{"absolute command", func(m *Manifest) { m.MCPServers[0].Command = []string{"/bin/tool"} }},
		{"backslash command", func(m *Manifest) { m.MCPServers[1].Command = []string{`bin\tool`} }},
		{"ads command", func(m *Manifest) { m.MCPServers[1].Command = []string{"bin/tool:stream"} }},
		{"drive command", func(m *Manifest) { m.MCPServers[1].Command = []string{"C:/bin/tool"} }},
		{"parent command", func(m *Manifest) { m.MCPServers[1].Command = []string{"../tool"} }},
		{"unknown hook", func(m *Manifest) { m.Hooks = []string{"topic.opened"} }},
		{"duplicate hook", func(m *Manifest) { m.Hooks = []string{"turn.before", "turn.before"} }},
		{"hooks without http", func(m *Manifest) { m.MCPServers = m.MCPServers[:1] }},
	}
	for _, tc := range mutations {
		t.Run(tc.name, func(t *testing.T) {
			m := scanTestManifest(base)
			tc.mutate(&m)
			if err := m.validateV2(); err == nil {
				t.Fatalf("expected error")
			}
		})
	}
}

func TestPluginValidateV2HTTPURL(t *testing.T) {
	base := scanTestLoopback(t)
	origin := strings.TrimSuffix(base, "/mcp")
	for _, raw := range []string{base, origin} {
		m := Manifest{Extensions: Extensions{MCPServers: []MCP{{Name: "x", Transport: "http", URL: raw}}}}
		if err := m.validateV2(); err != nil {
			t.Errorf("validateV2(%q) = %v, want nil", raw, err)
		}
	}
	bad := []struct{ name, raw string }{
		{"https", strings.Replace(base, "http://", "https://", 1)},
		{"no port", "http://127.0.0.1/mcp"},
		{"zero port", "http://127.0.0.1:0/mcp"},
		{"port overflow", "http://127.0.0.1:65536/mcp"},
		{"non-numeric port", "http://127.0.0.1:bad/mcp"},
		{"userinfo", strings.Replace(base, "http://", "http://user:pass@", 1)},
		{"localhost", strings.Replace(base, "127.0.0.1", "localhost", 1)},
		{"other loopback", strings.Replace(base, "127.0.0.1", "127.0.0.2", 1)},
		{"wildcard", strings.Replace(base, "127.0.0.1", "0.0.0.0", 1)},
		{"empty", ""},
		{"missing scheme", "127.0.0.1:4321/mcp"},
	}
	for _, tc := range bad {
		t.Run(tc.name, func(t *testing.T) {
			m := Manifest{Extensions: Extensions{MCPServers: []MCP{{Name: "x", Transport: "http", URL: tc.raw}}}}
			if err := m.validateV2(); err == nil {
				t.Fatalf("validateV2(%q) = nil, want error", tc.raw)
			}
		})
	}
}
