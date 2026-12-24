package library

import (
	"os"
	"path/filepath"
	"slices"
	"testing"
)

func TestMCPObservationSources(t *testing.T) {
	home := t.TempDir()
	m := NewManager(filepath.Join(home, "library"), Options{HomeDir: home, DisablePATH: true})
	path := filepath.Join(home, "config.toml")
	raw := `[mcp_servers.foo-memory]
command = "node"
args = ["server.js"]
[mcp_servers.other]
command = "node"
args = [1]
[mcp_servers.changed]
command = "new"
[mcp_servers.healthy]
command = "node"
`
	if err := os.WriteFile(path, []byte(raw), 0600); err != nil {
		t.Fatal(err)
	}
	lib := &Library{MCP: []MCPServer{
		{Name: "foo-memory", Disabled: true, Command: "node", Args: []string{"server.js"}},
		{Name: "bar-artifacts", Disabled: true, Command: "node"},
		{Name: "absent", AllAgents: true, Command: "node"},
		{Name: "changed", AllAgents: true, Command: "old"},
		{Name: "healthy", AllAgents: true, Command: "node"},
	}}
	targets := []*Target{{Installed: true, ID: "codex", MCPPath: path, MCPFormat: fmtCodex}}
	_, _, _, rows := m.discoverMCPState(lib, targets)
	want := map[string][]string{
		"foo-memory":    {"in_library", "library_disabled", "external_present", "external_still_enabled"},
		"bar-artifacts": {"in_library", "library_disabled", "only_library"},
		"absent":        {"in_library", "library_enabled_but_absent", "only_library"},
		"other":         {"external_present", "external_unverified"},
		"changed":       {"in_library", "external_present", "external_still_enabled", "external_differs_from_library", "library_enabled_but_absent"},
		"healthy":       {"in_library", "external_present", "external_still_enabled"},
	}
	for _, o := range rows {
		if !slices.Equal(o.States, want[o.Name]) || o.InLibrary != (o.LibraryHash != "") || o.ParseIncomplete != (o.Name == "other") {
			t.Errorf("%+v", o)
		}
		if slices.Contains(o.States, "external_present") && (o.ConfigPath != path || !slices.Equal(o.Agents, []string{"codex"})) {
			t.Errorf("source: %+v", o)
		}
		delete(want, o.Name)
	}
	if len(want) > 0 {
		t.Fatal(want)
	}
	lib.MCPRouter = true
	_, _, _, rows = m.discoverMCPState(lib, targets)
	for _, o := range rows {
		if slices.Contains(o.States, "library_enabled_but_absent") {
			t.Errorf("routed: %+v", o)
		}
	}
}
