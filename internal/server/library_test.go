package server

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/meow-club/clowder-ai-air/internal/i18n"
	"github.com/meow-club/clowder-ai-air/internal/library"
	"github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

func TestLibraryHTTPWorkflow(t *testing.T) {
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
	defer srv.Close()

	doReq := func(method, path string, body any) *httptest.ResponseRecorder {
		var buf bytes.Buffer
		if body != nil {
			_ = json.NewEncoder(&buf).Encode(body)
		}
		req := httptest.NewRequest(method, path, &buf)
		if body != nil {
			req.Header.Set("Content-Type", "application/json")
		}
		rec := httptest.NewRecorder()
		srv.Handler().ServeHTTP(rec, req)
		return rec
	}

	// 1. GET /api/v1/library
	rec := doReq(http.MethodGet, "/api/v1/library", nil)
	if rec.Code != http.StatusOK {
		t.Fatalf("GET library: %d %s", rec.Code, rec.Body.String())
	}

	// 2. Enable codex instructions + create second set
	rec = doReq(http.MethodPut, "/api/v1/library/instructions/agents", map[string]any{"agents": []string{"codex"}})
	if rec.Code != http.StatusOK {
		t.Fatalf("PUT instr agents: %d %s", rec.Code, rec.Body.String())
	}
	rec = doReq(http.MethodPost, "/api/v1/library/instructions/sets", map[string]any{
		"name": "测试集",
		"text": "Hello from HTTP test",
	})
	if rec.Code != http.StatusCreated {
		t.Fatalf("POST instr set: %d %s", rec.Code, rec.Body.String())
	}

	// 3. Upsert MCP server
	rec = doReq(http.MethodPost, "/api/v1/library/mcp", map[string]any{
		"name":      "demo-mcp",
		"transport": "stdio",
		"command":   "echo",
		"args":      []string{"ok"},
		"agents":    []string{"claude", "codex"},
	})
	if rec.Code != http.StatusOK {
		t.Fatalf("POST mcp: %d %s", rec.Code, rec.Body.String())
	}

	// 4. Import local skill
	skillSrc := filepath.Join(t.TempDir(), "http-skill")
	_ = os.MkdirAll(skillSrc, 0o755)
	_ = os.WriteFile(filepath.Join(skillSrc, "SKILL.md"), []byte("---\nname: http-skill\ndescription: hi\n---\nBody"), 0o644)
	rec = doReq(http.MethodPost, "/api/v1/library/skills/import", map[string]any{
		"source": skillSrc,
		"agents": []string{"claude"},
	})
	if rec.Code != http.StatusCreated {
		t.Fatalf("POST skills/import: %d %s", rec.Code, rec.Body.String())
	}

	// 5. Read skill content
	rec = doReq(http.MethodGet, "/api/v1/library/skills/http-skill/content", nil)
	if rec.Code != http.StatusOK || !bytes.Contains(rec.Body.Bytes(), []byte("Body")) {
		t.Fatalf("GET skill content: %d %s", rec.Code, rec.Body.String())
	}

	// 6. Sync explicitly
	rec = doReq(http.MethodPost, "/api/v1/library/sync", nil)
	if rec.Code != http.StatusOK {
		t.Fatalf("POST sync: %d %s", rec.Code, rec.Body.String())
	}

	// 7. Delete a built-in instruction set and restore it via preset endpoint
	rec = doReq(http.MethodDelete, "/api/v1/library/instructions/sets/"+library.UserProfileSetID, nil)
	if rec.Code != http.StatusOK {
		t.Fatalf("DELETE user-profile: %d %s", rec.Code, rec.Body.String())
	}
	rec = doReq(http.MethodPost, "/api/v1/library/instructions/presets/"+library.UserProfileSetID+"/restore", nil)
	if rec.Code != http.StatusOK || !bytes.Contains(rec.Body.Bytes(), []byte("用户画像")) {
		t.Fatalf("POST restore user-profile: %d %s", rec.Code, rec.Body.String())
	}
	rec = doReq(http.MethodPost, "/api/v1/library/instructions/presets/unknown-preset/restore", nil)
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("expected 400 for unknown preset, got %d %s", rec.Code, rec.Body.String())
	}

	// 8. MCP Router HTTP endpoints: toggle on, switch per-server route, switch per-agent mode, reset, MCP initialize
	rec = doReq(http.MethodPut, "/api/v1/library/mcp/router", map[string]any{"enabled": true})
	if rec.Code != http.StatusOK || !bytes.Contains(rec.Body.Bytes(), []byte(`"enabled":true`)) {
		t.Fatalf("PUT library/mcp/router: %d %s", rec.Code, rec.Body.String())
	}
	rec = doReq(http.MethodPut, "/api/v1/library/mcp/demo-mcp/route", map[string]any{"routeMode": "direct"})
	if rec.Code != http.StatusOK || !bytes.Contains(rec.Body.Bytes(), []byte(`"routeMode":"direct"`)) {
		t.Fatalf("PUT library/mcp/demo-mcp/route: %d %s", rec.Code, rec.Body.String())
	}
	rec = doReq(http.MethodPut, "/api/v1/library/mcp/router/agents/claude", map[string]any{"mode": "direct"})
	if rec.Code != http.StatusOK || !bytes.Contains(rec.Body.Bytes(), []byte(`"claude":"direct"`)) {
		t.Fatalf("PUT library/mcp/router/agents/claude: %d %s", rec.Code, rec.Body.String())
	}
	rec = doReq(http.MethodPost, "/api/v1/library/mcp/router/agents/reset", nil)
	if rec.Code != http.StatusOK {
		t.Fatalf("POST library/mcp/router/agents/reset: %d %s", rec.Code, rec.Body.String())
	}
	mcpReq := httptest.NewRequest(http.MethodPost, "http://127.0.0.1:3030/api/v1/mcp/router/codex", bytes.NewReader([]byte(`{"jsonrpc":"2.0","id":1,"method":"initialize"}`)))
	mcpReq.RemoteAddr = "127.0.0.1:43210"
	mcpRec := httptest.NewRecorder()
	srv.Handler().ServeHTTP(mcpRec, mcpReq)
	if mcpRec.Code != http.StatusOK || !bytes.Contains(mcpRec.Body.Bytes(), []byte(`"clowder-router"`)) {
		t.Fatalf("POST /api/v1/mcp/router/codex initialize: %d %s", mcpRec.Code, mcpRec.Body.String())
	}
}

func TestLibraryDetectionBeforeInjection(t *testing.T) {
	s := &Server{}
	s.syncNewLibraryTargets()
	if s.library != nil {
		t.Fatal("detection created a default library")
	}
}

func TestLibraryBuiltinTemplatesFollowInstanceLocale(t *testing.T) {
	st, err := store.Open(":memory:")
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()
	if err := st.SetLocalePref(context.Background(), i18n.PrefEn); err != nil {
		t.Fatal(err)
	}

	home := t.TempDir()
	mgr := library.NewManager(filepath.Join(home, ".clowder-l", "library"), library.Options{
		HomeDir:     home,
		DisablePATH: true,
	})
	srv := New(st, nil, runtime.NewDefaultRegistry())
	srv.SetLibraryManager(mgr)
	defer srv.Close()

	req := httptest.NewRequest(http.MethodGet, "/api/v1/library", nil)
	rec := httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("GET library: %d %s", rec.Code, rec.Body.String())
	}
	var view library.View
	if err := json.Unmarshal(rec.Body.Bytes(), &view); err != nil {
		t.Fatal(err)
	}
	sets := map[string]library.InstrSetView{}
	for _, s := range view.InstrSets {
		sets[s.ID] = s
	}
	if sets[library.UserProfileSetID].Name != "User Profile" || !strings.Contains(sets[library.UserProfileSetID].Text, "# User Profile") {
		t.Fatalf("fresh english library should expose english user-profile: %+v", sets[library.UserProfileSetID])
	}
	a2a := sets[library.A2ACollabSetID]
	if a2a.On || a2a.Name != "Team Playbook" || !strings.Contains(a2a.Text, "# Team Playbook") {
		t.Fatalf("fresh english library should expose disabled english a2a playbook: %+v", a2a)
	}
	foundTemplate := false
	for _, tpl := range view.BuiltinInstrTemplates {
		if tpl.ID == library.A2ACollabSetID {
			foundTemplate = true
			if tpl.DefaultOn || tpl.NameEn == "" || tpl.SummaryEn == "" || tpl.DefaultTextEn == "" {
				t.Fatalf("a2a template missing bilingual metadata or default-off state: %+v", tpl)
			}
		}
	}
	if !foundTemplate {
		t.Fatal("library view missing a2a-collab builtin template")
	}

	// Restore via HTTP uses the persisted English locale and keeps default-off playbook disabled.
	req = httptest.NewRequest(http.MethodPost, "/api/v1/library/instructions/presets/"+library.A2ACollabSetID+"/restore", nil)
	rec = httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("restore a2a-collab: %d %s", rec.Code, rec.Body.String())
	}
	var restored struct {
		Set  library.InstrSet `json:"set"`
		View library.View     `json:"view"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &restored); err != nil {
		t.Fatal(err)
	}
	if restored.Set.Name != "Team Playbook" || restored.Set.On {
		t.Fatalf("unexpected restored a2a set: %+v", restored.Set)
	}
	for _, s := range restored.View.InstrSets {
		if s.ID == library.A2ACollabSetID && !strings.Contains(s.Text, "# Team Playbook") {
			t.Fatalf("restored a2a text should be english: %q", s.Text)
		}
	}
}

func TestLibrarySkillConflictAndReplaceHTTP(t *testing.T) {
	st, err := store.Open(":memory:")
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()

	home := t.TempDir()
	_ = os.MkdirAll(filepath.Join(home, ".claude"), 0o755)
	_ = os.MkdirAll(filepath.Join(home, ".codex"), 0o755)
	unmanaged := filepath.Join(home, ".claude", "skills", "dup-http")
	_ = os.MkdirAll(unmanaged, 0o755)
	_ = os.WriteFile(filepath.Join(unmanaged, "SKILL.md"), []byte("---\nname: dup-http\ndescription: user\n---\n"), 0o644)

	mgr := library.NewManager(filepath.Join(home, ".clowder-l", "library"), library.Options{
		HomeDir:     home,
		DisablePATH: true,
	})
	srv := New(st, nil, runtime.NewDefaultRegistry())
	srv.SetLibraryManager(mgr)
	defer srv.Close()

	doReq := func(method, path string, body any) *httptest.ResponseRecorder {
		var buf bytes.Buffer
		if body != nil {
			_ = json.NewEncoder(&buf).Encode(body)
		}
		req := httptest.NewRequest(method, path, &buf)
		if body != nil {
			req.Header.Set("Content-Type", "application/json")
		}
		rec := httptest.NewRecorder()
		srv.Handler().ServeHTTP(rec, req)
		return rec
	}

	src := filepath.Join(t.TempDir(), "dup-http")
	_ = os.MkdirAll(src, 0o755)
	_ = os.WriteFile(filepath.Join(src, "SKILL.md"), []byte("---\nname: dup-http\ndescription: v1\n---\n"), 0o644)

	// 1. Initial import hits unmanaged conflict in claude -> returns structured problem.
	rec := doReq(http.MethodPost, "/api/v1/library/skills/import", map[string]any{
		"source": src,
		"agents": []string{"claude"},
	})
	if rec.Code != http.StatusCreated {
		t.Fatalf("POST import: %d %s", rec.Code, rec.Body.String())
	}
	if !bytes.Contains(rec.Body.Bytes(), []byte(`"code":"skill_unmanaged"`)) {
		t.Fatalf("expected skill_unmanaged problem code, got %s", rec.Body.String())
	}

	// 2. Duplicate import returns 409 skill_exists with existing list.
	rec = doReq(http.MethodPost, "/api/v1/library/skills/import", map[string]any{
		"source":    src,
		"allAgents": true,
	})
	if rec.Code != http.StatusConflict {
		t.Fatalf("expected 409 for duplicate import, got %d %s", rec.Code, rec.Body.String())
	}
	if !bytes.Contains(rec.Body.Bytes(), []byte(`"code":"skill_exists"`)) || !bytes.Contains(rec.Body.Bytes(), []byte(`"dup-http"`)) {
		t.Fatalf("unexpected 409 payload: %s", rec.Body.String())
	}

	// 3. Authorized replace returns 201 and keeps claude-only scope.
	rec = doReq(http.MethodPost, "/api/v1/library/skills/import", map[string]any{
		"source":       src,
		"allAgents":    true,
		"replaceNames": []string{"dup-http"},
	})
	if rec.Code != http.StatusCreated {
		t.Fatalf("expected 201 for authorized replace, got %d %s", rec.Code, rec.Body.String())
	}

	// 4. Takeover resolves the claude unmanaged conflict and returns backups.
	rec = doReq(http.MethodPost, "/api/v1/library/skills/dup-http/takeover", map[string]any{
		"agents": []string{"claude"},
	})
	if rec.Code != http.StatusOK {
		t.Fatalf("POST takeover: %d %s", rec.Code, rec.Body.String())
	}
	var payload struct {
		Backups []library.SkillBackup `json:"backups"`
		View    library.View          `json:"view"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &payload); err != nil {
		t.Fatal(err)
	}
	if len(payload.Backups) != 1 || payload.Backups[0].Agent != "claude" {
		t.Fatalf("unexpected backups: %+v", payload.Backups)
	}
	if len(payload.View.Problems) != 0 {
		t.Fatalf("expected problems cleared after takeover, got %+v", payload.View.Problems)
	}
}
