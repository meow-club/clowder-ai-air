package library

import (
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
)

func TestMCPRedactionWordBoundariesAndHeaders(t *testing.T) {
	// Non-sensitive keys/flags must NOT be redacted.
	env := redactKVMap(map[string]string{
		"NODE_ENV":     "production",
		"Content-Type": "application/json",
		"Accept":       "application/json",
		"API_KEY":      "sk-real",
		"X-Custom":     "Bearer my-secret",
		"SAFE_REF":     "Bearer ${API_TOKEN}",
		"PUBLIC_URL":   "https://example.com/api?author=felix&mode=fast",
		"CRED_URL":     "https://user:pass@h/mcp?api_key=sk-789&mode=fast",
	})
	if env["NODE_ENV"] != "production" {
		t.Fatalf("NODE_ENV wrongly redacted: %q", env["NODE_ENV"])
	}
	if env["Content-Type"] != "application/json" || env["Accept"] != "application/json" {
		t.Fatalf("non-sensitive headers wrongly redacted: %+v", env)
	}
	if env["API_KEY"] != redactedPlaceholder {
		t.Fatalf("API_KEY must be redacted: %q", env["API_KEY"])
	}
	if env["X-Custom"] != redactedPlaceholder {
		t.Fatalf("Bearer scheme under custom key must be redacted: %q", env["X-Custom"])
	}
	if env["SAFE_REF"] != "Bearer ${API_TOKEN}" {
		t.Fatalf("pure env Bearer ref must be preserved: %q", env["SAFE_REF"])
	}
	if env["PUBLIC_URL"] != "https://example.com/api?author=felix&mode=fast" {
		t.Fatalf("non-sensitive URL wrongly modified: %q", env["PUBLIC_URL"])
	}
	if strings.Contains(strings.ToLower(env["CRED_URL"]), "%e2%80%a2") {
		t.Fatalf("CRED_URL must not contain %%E2%%80%%A2: %q", env["CRED_URL"])
	}
	if env["CRED_URL"] != "https://"+redactedPlaceholder+"@h/mcp?api_key="+redactedPlaceholder+"&mode=fast" {
		t.Fatalf("unexpected CRED_URL redaction: %q", env["CRED_URL"])
	}

	args := redactArgs([]string{
		"--bypass", "true",
		"--author", "felix",
		"--authority", "org",
		"--signal", "SIGTERM",
		"--tokenizer", "cl100k",
		"--header", "Authorization: Bearer sk-123",
		"-H", "X-Api-Key: ak-456",
		"--header=Content-Type: application/json",
		"--header=X-Auth-Token: tok-999",
		"https://u:p@example.com/mcp?token=abc&mode=fast",
	})
	want := []string{
		"--bypass", "true",
		"--author", "felix",
		"--authority", "org",
		"--signal", "SIGTERM",
		"--tokenizer", "cl100k",
		"--header", "Authorization: " + redactedPlaceholder,
		"-H", "X-Api-Key: " + redactedPlaceholder,
		"--header=Content-Type: application/json",
		"--header=X-Auth-Token: " + redactedPlaceholder,
		"https://" + redactedPlaceholder + "@example.com/mcp?token=" + redactedPlaceholder + "&mode=fast",
	}
	if !slices.Equal(args, want) {
		t.Fatalf("redactArgs mismatch:\ngot:  %#v\nwant: %#v", args, want)
	}
}

func TestDSHYAMLRoundTripSymmetry(t *testing.T) {
	home := t.TempDir()
	libDir := filepath.Join(home, ".clowder-l", "library")
	dshDir := filepath.Join(home, ".dsh", "profiles", "desktop")
	if err := os.MkdirAll(dshDir, 0o755); err != nil {
		t.Fatal(err)
	}
	t.Setenv("DSH_HOME", filepath.Join(home, ".dsh"))

	mgr := NewManager(libDir, Options{HomeDir: home, DisablePATH: true})
	srv := MCPServer{
		Name:      "dsh-sym",
		Transport: "http",
		URL:       "https://api.example.com/mcp",
		Headers: map[string]string{
			"Authorization": "Bearer ${API_TOKEN}",
			"X-Endpoint":    "https://${HOST}:${PORT}/mcp",
			"X-Win-Path":    `C:\Users\dev\tool.exe`,
			"X-Quoted":      `a "b" 'c': d`,
		},
		Agents: []string{"dsh"},
	}
	if _, err := mgr.UpsertMCP(srv); err != nil {
		t.Fatalf("UpsertMCP failed: %v", err)
	}
	view, err := mgr.View()
	if err != nil {
		t.Fatalf("View failed: %v", err)
	}
	for _, g := range view.DiscoveredMCPGroups {
		if g.Name == "dsh-sym" {
			t.Fatalf("round-tripped DSH server reported unexpected diff/incomplete: %+v", g)
		}
	}

	// Non-standard JS expression MUST still be marked ParseIncomplete=true.
	badPatch := `- insert:
    - id: custom-js
      name: "@deepseek-ai/dsh-mcp-client"
      config:
        serverName: "bad-js"
        transport: "stdio"
        command: "npx"
        args: []
        env:
          BAD: !!js process.env.A.trim()
`
	if err := os.WriteFile(filepath.Join(dshDir, "cordis.patch.yml"), []byte(badPatch), 0o600); err != nil {
		t.Fatal(err)
	}
	view2, err := mgr.View()
	if err != nil {
		t.Fatal(err)
	}
	foundBad := false
	for _, g := range view2.DiscoveredMCPGroups {
		if g.Name == "bad-js" {
			foundBad = true
			if !g.ParseIncomplete {
				t.Fatalf("unknown JS expression must set ParseIncomplete=true: %+v", g)
			}
		}
	}
	if !foundBad {
		t.Fatalf("expected bad-js group to be discovered")
	}
}

func TestTakeoverMCPRouterAndNoDuplicateBackupsAndProblemsPreserved(t *testing.T) {
	home := t.TempDir()
	libDir := filepath.Join(home, ".clowder-l", "library")
	dshRoot := filepath.Join(home, ".dsh")
	dshDir := filepath.Join(dshRoot, "profiles", "desktop")
	if err := os.MkdirAll(dshDir, 0o755); err != nil {
		t.Fatal(err)
	}
	t.Setenv("DSH_HOME", dshRoot)

	// Claude JSON + Codex TOML + DSH YAML (unmarked + sibling unmanaged entry)
	claudePath := filepath.Join(home, ".claude.json")
	if err := os.WriteFile(claudePath, []byte(`{"mcpServers":{"ext-tool":{"type":"stdio","command":"npx","args":["-y","ext-tool"]}}}`), 0o600); err != nil {
		t.Fatal(err)
	}
	codexDir := filepath.Join(home, ".codex")
	if err := os.MkdirAll(codexDir, 0o755); err != nil {
		t.Fatal(err)
	}
	codexPath := filepath.Join(codexDir, "config.toml")
	if err := os.WriteFile(codexPath, []byte("[mcp_servers.ext-tool]\ncommand = \"npx\"\nargs = [\"-y\", \"ext-tool\"]\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	dshPath := filepath.Join(dshDir, "cordis.patch.yml")
	dshOrig := `- insert:
    - id: unmarked-ext
      name: "@deepseek-ai/dsh-mcp-client"
      config:
        serverName: "ext-tool"
        transport: "stdio"
        command: "npx"
        args: [ "-y", "ext-tool" ]
    - id: sibling-ext
      name: "@deepseek-ai/dsh-mcp-client"
      config:
        serverName: "sibling-tool"
        transport: "stdio"
        command: "npx"
        args: [ "-y", "sibling-tool" ]
`
	if err := os.WriteFile(dshPath, []byte(dshOrig), 0o600); err != nil {
		t.Fatal(err)
	}

	mgr := NewManager(libDir, Options{HomeDir: home, DisablePATH: true})
	mgr.SetClowderBin(filepath.Join(home, "bin", "clowder.exe"))
	if _, err := mgr.SetMCPRouter(true); err != nil {
		t.Fatalf("SetMCPRouter(true) failed: %v", err)
	}

	// Seed unrelated global problems before takeover.
	mgr.mu.Lock()
	mgr.problems = []Problem{
		{Scope: "claude", Kind: "instructions", Item: "global-rule", Error: "instr warning"},
		{Scope: "codex", Kind: "skills", Item: "my-skill", Error: "skill warning"},
		{Scope: "claude", Kind: "mcp", Item: "other-mcp", Error: "other mcp warning"},
	}
	mgr.mu.Unlock()

	res, err := mgr.TakeoverDiscoveredMCP("ext-tool", "claude", "", []string{"claude", "codex", "dsh"})
	if err != nil {
		t.Fatalf("TakeoverDiscoveredMCP failed: %v", err)
	}
	if len(res.BackupPaths) != 3 {
		t.Fatalf("expected exactly 1 backup per config file (3 total), got %d: %+v", len(res.BackupPaths), res.BackupPaths)
	}

	// Verify old direct entries removed and clowder-router present across all 3 agents.
	claudeAfter, _ := os.ReadFile(claudePath)
	if strings.Contains(string(claudeAfter), `"ext-tool"`) || !strings.Contains(string(claudeAfter), RouterEntryName) {
		t.Fatalf("claude config should route ext-tool via clowder-router:\n%s", string(claudeAfter))
	}
	codexAfter, _ := os.ReadFile(codexPath)
	if strings.Contains(string(codexAfter), "mcp_servers.ext-tool") || !strings.Contains(string(codexAfter), RouterEntryName) {
		t.Fatalf("codex config should route ext-tool via clowder-router:\n%s", string(codexAfter))
	}
	dshAfter, _ := os.ReadFile(dshPath)
	if strings.Contains(string(dshAfter), `"ext-tool"`) || strings.Contains(string(dshAfter), `serverName: ext-tool`) {
		t.Fatalf("unmarked DSH ext-tool should be removed in router mode:\n%s", string(dshAfter))
	}
	if !strings.Contains(string(dshAfter), RouterEntryName) || !strings.Contains(string(dshAfter), "sibling-tool") {
		t.Fatalf("DSH config should contain clowder-router and preserve sibling-tool:\n%s", string(dshAfter))
	}

	// Verify global unrelated problems survived and lib.Applied tracks clowder-router.
	view, err := mgr.View()
	if err != nil {
		t.Fatal(err)
	}
	if len(view.Problems) != 3 {
		t.Fatalf("expected all 3 unrelated global problems preserved, got %+v", view.Problems)
	}
	for _, g := range view.DiscoveredMCPGroups {
		if g.Name == "ext-tool" {
			t.Fatalf("ext-tool should not report diff after router takeover: %+v", g)
		}
	}
	for _, tgt := range view.Targets {
		if tgt.ID == "claude" || tgt.ID == "codex" || tgt.ID == "dsh" {
			if slices.Contains(tgt.AppliedMCP, "ext-tool") || !slices.Contains(tgt.AppliedMCP, RouterEntryName) {
				t.Fatalf("target %s AppliedMCP wrong after router takeover: %v", tgt.ID, tgt.AppliedMCP)
			}
		}
	}

	// Check backup directory contains ONLY the single takeover backup directory
	// (no duplicate backup directory from m.backupFile) and exactly 3 files.
	backupsParent := filepath.Join(libDir, "backups")
	backupDirs, err := os.ReadDir(backupsParent)
	if err != nil {
		t.Fatal(err)
	}
	if len(backupDirs) != 1 {
		t.Fatalf("expected exactly 1 backup run directory (no duplicates), got %d: %+v", len(backupDirs), backupDirs)
	}
	backupEntries, err := os.ReadDir(filepath.Join(backupsParent, backupDirs[0].Name()))
	if err != nil {
		t.Fatal(err)
	}
	if len(backupEntries) != 3 {
		t.Fatalf("expected exactly 3 backup files (no duplicates), got %d", len(backupEntries))
	}
}
