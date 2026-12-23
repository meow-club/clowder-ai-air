package library

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestParseTOMLSectionsArrayTableBoundaries(t *testing.T) {
	raw := `[mcp_servers.demo]
command = "npx"
args = ["-y", "demo"]

[[rules]] # trailing comment
name = "r1"

  [[rules]]
  name = "r2"

[[nested."quoted.part"]] # comment with ] inside
enabled = true

[ui]
theme = "quiet"
`
	lines := strings.Split(strings.TrimRight(raw, "\n"), "\n")
	sections := parseTOMLSections(lines)
	if len(sections) != 2 {
		t.Fatalf("expected 2 standard sections ([mcp_servers.demo] and [ui]), got %d: %+v", len(sections), sections)
	}
	if sections[0].key != "mcp_servers.demo" {
		t.Fatalf("section[0].key = %q, want mcp_servers.demo", sections[0].key)
	}
	if got := strings.TrimSpace(lines[sections[0].end]); !strings.HasPrefix(got, "[[rules]]") {
		t.Fatalf("section[0] must end at first [[rules]] line, got end=%d (%q)", sections[0].end, got)
	}
	if sections[1].key != "ui" || sections[1].end != len(lines) {
		t.Fatalf("unexpected section[1]: %+v", sections[1])
	}

	// Verify readTOMLMCPServersParsed does not swallow [[rules]] keys into demo or mark it incomplete.
	parsed := readTOMLMCPServersParsed(raw)
	if len(parsed) != 1 || parsed[0].Server.Name != "demo" || parsed[0].ParseIncomplete {
		t.Fatalf("expected clean parse of demo without ParseIncomplete, got %+v", parsed)
	}
}

func TestParseTOMLTableHeaderEdgeCases(t *testing.T) {
	cases := []struct {
		line    string
		wantKey string
		wantArr bool
		wantOK  bool
	}{
		{line: "[mcp_servers.demo]", wantKey: "mcp_servers.demo", wantOK: true},
		{line: `  [mcp_servers."my.tool"] # note`, wantKey: `mcp_servers."my.tool"`, wantOK: true},
		{line: "[[rules]]", wantKey: "rules", wantArr: true, wantOK: true},
		{line: "  [[rules]]  # keep me", wantKey: "rules", wantArr: true, wantOK: true},
		{line: `[[a.b.'c.d']]`, wantKey: `a.b.'c.d'`, wantArr: true, wantOK: true},
		{line: "[]", wantOK: false},
		{line: "[[]]", wantOK: false},
		{line: `["a", "b"]`, wantOK: false},
		{line: "[[1, 2]]", wantOK: false},
		{line: "[unclosed", wantOK: false},
		{line: "[[unclosed]", wantOK: false},
		{line: "key = [1, 2]", wantOK: false},
	}
	for _, tc := range cases {
		key, isArr, ok := parseTOMLTableHeader(tc.line)
		if ok != tc.wantOK || isArr != tc.wantArr || key != tc.wantKey {
			t.Errorf("parseTOMLTableHeader(%q) = (%q, %v, %v), want (%q, %v, %v)",
				tc.line, key, isArr, ok, tc.wantKey, tc.wantArr, tc.wantOK)
		}
	}
}

func TestTOMLArrayTablesPreservedAcrossAddUpdateRemoveAndTakeover(t *testing.T) {
	home := t.TempDir()
	libDir := filepath.Join(home, ".clowder-l", "library")
	codexDir := filepath.Join(home, ".codex")
	if err := os.MkdirAll(codexDir, 0o755); err != nil {
		t.Fatal(err)
	}
	codexPath := filepath.Join(codexDir, "config.toml")
	orig := `[mcp_servers.demo]
command = "npx"
args = ["-y", "demo"]

[[rules]] # inline comment
name = "r1"

  [[rules]]
  name = "r2"

[ui]
theme = "quiet"
`
	if err := os.WriteFile(codexPath, []byte(orig), 0o600); err != nil {
		t.Fatal(err)
	}

	mgr := NewManager(libDir, Options{HomeDir: home, DisablePATH: true})

	assertArrayTablesIntact := func(stage string) {
		t.Helper()
		b, err := os.ReadFile(codexPath)
		if err != nil {
			t.Fatalf("%s: read config.toml: %v", stage, err)
		}
		got := string(b)
		for _, want := range []string{
			"[[rules]] # inline comment",
			`name = "r1"`,
			"  [[rules]]",
			`  name = "r2"`,
			"[ui]",
			`theme = "quiet"`,
		} {
			if !strings.Contains(got, want) {
				t.Fatalf("%s: config.toml lost %q:\n%s", stage, want, got)
			}
		}
	}

	// 1. Takeover existing demo (must preserve [[rules]] blocks immediately following it).
	if _, err := mgr.TakeoverDiscoveredMCP("demo", "codex", "", []string{"codex"}); err != nil {
		t.Fatalf("TakeoverDiscoveredMCP failed: %v", err)
	}
	assertArrayTablesIntact("after takeover")

	// 2. Update demo via UpsertMCP.
	if _, err := mgr.UpsertMCP(MCPServer{
		Name:      "demo",
		Transport: "stdio",
		Command:   "npx",
		Args:      []string{"-y", "demo2"},
		Agents:    []string{"codex"},
	}); err != nil {
		t.Fatalf("UpsertMCP update demo failed: %v", err)
	}
	assertArrayTablesIntact("after update")
	if b, _ := os.ReadFile(codexPath); !strings.Contains(string(b), `"demo2"`) {
		t.Fatalf("expected demo2 after update:\n%s", string(b))
	}

	// 3. Add another MCP server while [[rules]] sits between sections.
	if _, err := mgr.UpsertMCP(MCPServer{
		Name:      "extra",
		Transport: "stdio",
		Command:   "echo",
		Args:      []string{"hi"},
		Agents:    []string{"codex"},
	}); err != nil {
		t.Fatalf("UpsertMCP add extra failed: %v", err)
	}
	assertArrayTablesIntact("after add extra")
	if b, _ := os.ReadFile(codexPath); !strings.Contains(string(b), "[mcp_servers.extra]") {
		t.Fatalf("expected extra section after add:\n%s", string(b))
	}

	// 4. Remove demo (must remove only [mcp_servers.demo], keeping [[rules]], [ui], and [mcp_servers.extra]).
	if _, err := mgr.DeleteMCP("demo"); err != nil {
		t.Fatalf("DeleteMCP(demo) failed: %v", err)
	}
	assertArrayTablesIntact("after delete demo")
	b, _ := os.ReadFile(codexPath)
	if strings.Contains(string(b), "[mcp_servers.demo]") {
		t.Fatalf("demo section should be removed:\n%s", string(b))
	}
	if !strings.Contains(string(b), "[mcp_servers.extra]") {
		t.Fatalf("extra section should remain:\n%s", string(b))
	}
}

func TestTOMLArrayTableAtEOFAndAfterSubtablePreserved(t *testing.T) {
	home := t.TempDir()
	libDir := filepath.Join(home, ".clowder-l", "library")
	codexDir := filepath.Join(home, ".codex")
	if err := os.MkdirAll(codexDir, 0o755); err != nil {
		t.Fatal(err)
	}
	codexPath := filepath.Join(codexDir, "config.toml")
	orig := `[mcp_servers.demo]
command = "npx"
args = ["-y", "demo"]

[mcp_servers.demo.env]
FOO = "bar"

[[mcp_rules]]
action = "allow"
`
	if err := os.WriteFile(codexPath, []byte(orig), 0o600); err != nil {
		t.Fatal(err)
	}

	mgr := NewManager(libDir, Options{HomeDir: home, DisablePATH: true})
	if _, err := mgr.TakeoverDiscoveredMCP("demo", "codex", "", []string{"codex"}); err != nil {
		t.Fatalf("TakeoverDiscoveredMCP failed: %v", err)
	}
	if _, err := mgr.DeleteMCP("demo"); err != nil {
		t.Fatalf("DeleteMCP failed: %v", err)
	}
	b, err := os.ReadFile(codexPath)
	if err != nil {
		t.Fatal(err)
	}
	got := string(b)
	if !strings.Contains(got, "[[mcp_rules]]") || !strings.Contains(got, `action = "allow"`) {
		t.Fatalf("EOF array table after subtable was lost:\n%s", got)
	}
	if strings.Contains(got, "[mcp_servers.demo") {
		t.Fatalf("demo sections should have been removed:\n%s", got)
	}
}
