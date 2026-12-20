package server

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"testing"

	"github.com/meow-club/clowder-ai-air/internal/engine"
	"github.com/meow-club/clowder-ai-air/internal/i18n"
	"github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

func TestUIStyleAPIAndAgentIdentityLifecycle(t *testing.T) {
	restoreHost := i18n.SetHostLocaleForTest(i18n.LocaleZhCN)
	defer restoreHost()

	st, err := store.Open(filepath.Join(t.TempDir(), "uistyle-api.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()

	ctx := context.Background()
	if _, err := st.CreateAgent(ctx, store.Agent{
		ID: "claude", Name: "Claude", DisplayName: "Claude", Adapter: "claude", Available: true,
	}); err != nil {
		t.Fatal(err)
	}
	if _, err := st.CreateAgent(ctx, store.Agent{
		ID: "codex", Name: "Codex", DisplayName: "Codex", Adapter: "codex", Available: true,
	}); err != nil {
		t.Fatal(err)
	}

	reg := runtime.NewDefaultRegistry()
	eng := engine.New(st, reg)
	srv := New(st, eng, reg)
	defer srv.Close()
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	// 1. GET /api/v1/ui-style defaults to catcafe with all BuiltinSpecs presets.
	resp, err := http.Get(ts.URL + "/api/v1/ui-style")
	if err != nil || resp.StatusCode != http.StatusOK {
		t.Fatalf("GET /api/v1/ui-style failed: err=%v status=%v", err, resp.StatusCode)
	}
	var styleSnap struct {
		Style   store.UIStyle         `json:"style"`
		Presets []store.CatCafePreset `json:"presets"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&styleSnap); err != nil {
		t.Fatal(err)
	}
	_ = resp.Body.Close()
	if styleSnap.Style != store.UIStyleCatCafe {
		t.Fatalf("expected default catcafe, got %q", styleSnap.Style)
	}
	if len(styleSnap.Presets) != len(runtime.BuiltinSpecs()) {
		t.Fatalf("presets len=%d != BuiltinSpecs len=%d", len(styleSnap.Presets), len(runtime.BuiltinSpecs()))
	}

	// 2. GET /api/v1/agents returns resolved Cat Cafe nicknames.
	listAgents := func() []store.Agent {
		t.Helper()
		r, err := http.Get(ts.URL + "/api/v1/agents")
		if err != nil || r.StatusCode != http.StatusOK {
			t.Fatalf("GET /api/v1/agents: err=%v status=%v", err, r.StatusCode)
		}
		defer r.Body.Close()
		var out struct {
			Agents []store.Agent `json:"agents"`
		}
		if err := json.NewDecoder(r.Body).Decode(&out); err != nil {
			t.Fatal(err)
		}
		return out.Agents
	}

	ags := listAgents()
	if ags[0].DisplayName != "宪宪" || ags[1].DisplayName != "砚砚" {
		t.Fatalf("expected 宪宪 & 砚砚 in catcafe mode, got %+v", ags)
	}

	// 3. Updating ONLY claude's model (keeping resolved name 宪宪) must NOT lock customName.
	patchAgent := func(id string, payload map[string]any) store.Agent {
		t.Helper()
		b, _ := json.Marshal(payload)
		req, _ := http.NewRequest(http.MethodPatch, ts.URL+"/api/v1/agents/"+id, bytes.NewReader(b))
		req.Header.Set("Content-Type", "application/json")
		r, err := http.DefaultClient.Do(req)
		if err != nil || r.StatusCode != http.StatusOK {
			t.Fatalf("PATCH agent %s failed: err=%v status=%v", id, err, r.StatusCode)
		}
		defer r.Body.Close()
		var out store.Agent
		if err := json.NewDecoder(r.Body).Decode(&out); err != nil {
			t.Fatal(err)
		}
		return out
	}

	updatedClaude := patchAgent("claude", map[string]any{
		"name":        "宪宪",
		"displayName": "宪宪",
		"adapter":     "claude",
		"model":       "claude-sonnet-4-6",
		"available":   true,
	})
	if updatedClaude.CustomName || updatedClaude.DisplayName != "宪宪" || updatedClaude.Model != "claude-sonnet-4-6" {
		t.Fatalf("updating model should keep customName=false: %+v", updatedClaude)
	}

	// 4. Renaming codex explicitly to "小太阳" locks customName=true.
	updatedCodex := patchAgent("codex", map[string]any{
		"name":        "小太阳",
		"displayName": "小太阳",
		"adapter":     "codex",
		"available":   true,
	})
	if !updatedCodex.CustomName || updatedCodex.DisplayName != "小太阳" {
		t.Fatalf("renaming codex should set customName=true: %+v", updatedCodex)
	}

	// 5. Switch to minimal: claude -> Claude, custom codex stays 小太阳.
	putStyle := func(style string) int {
		b, _ := json.Marshal(map[string]string{"style": style})
		req, _ := http.NewRequest(http.MethodPut, ts.URL+"/api/v1/ui-style", bytes.NewReader(b))
		req.Header.Set("Content-Type", "application/json")
		r, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		defer r.Body.Close()
		return r.StatusCode
	}
	if code := putStyle("invalid"); code != http.StatusBadRequest {
		t.Fatalf("expected 400 for invalid style, got %d", code)
	}
	if code := putStyle("minimal"); code != http.StatusOK {
		t.Fatalf("expected 200 for minimal style, got %d", code)
	}
	ags = listAgents()
	if ags[0].DisplayName != "Claude" || ags[1].DisplayName != "小太阳" {
		t.Fatalf("expected Claude + 小太阳 in minimal mode, got %+v", ags)
	}

	// 6. Cross-style @mentions work in both modes: @宪宪 and @Claude both route to claude.
	if ids := engine.ParseUserMentions("请问 @宪宪 看看", ags, nil); len(ids) != 1 || ids[0] != "claude" {
		t.Fatalf("expected @宪宪 to match claude even in minimal mode, got %v", ids)
	}
	if ids := engine.ParseUserMentions("请问 @Claude 看看", ags, nil); len(ids) != 1 || ids[0] != "claude" {
		t.Fatalf("expected @Claude to match claude, got %v", ids)
	}

	// 7. Resetting codex's custom name restores style-following behavior.
	resetCodex := patchAgent("codex", map[string]any{
		"name":             "小太阳",
		"displayName":      "小太阳",
		"adapter":          "codex",
		"available":        true,
		"resetDefaultName": true,
	})
	if resetCodex.CustomName || resetCodex.DisplayName != "Codex" {
		t.Fatalf("expected resetDefaultName to restore Codex in minimal mode, got %+v", resetCodex)
	}
	if code := putStyle("catcafe"); code != http.StatusOK {
		t.Fatalf("expected 200 switching back to catcafe, got %d", code)
	}
	ags = listAgents()
	if ags[0].DisplayName != "宪宪" || ags[1].DisplayName != "砚砚" {
		t.Fatalf("expected both agents back to 宪宪 & 砚砚 in catcafe mode, got %+v", ags)
	}
	if ids := engine.ParseUserMentions("@Claude 和 @codex 一起看", ags, nil); len(ids) != 2 || ids[0] != "claude" || ids[1] != "codex" {
		t.Fatalf("expected @Claude and @codex to still work in catcafe mode, got %v", ids)
	}

	// 8. Locale partial updates & SSE snapshot verification.
	putRaw := func(payload map[string]any) (int, map[string]any) {
		t.Helper()
		b, _ := json.Marshal(payload)
		req, _ := http.NewRequest(http.MethodPut, ts.URL+"/api/v1/ui-style", bytes.NewReader(b))
		req.Header.Set("Content-Type", "application/json")
		r, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		defer r.Body.Close()
		var out map[string]any
		_ = json.NewDecoder(r.Body).Decode(&out)
		return r.StatusCode, out
	}

	// Empty body -> 400.
	if code, _ := putRaw(map[string]any{}); code != http.StatusBadRequest {
		t.Fatalf("expected 400 for empty PUT body, got %d", code)
	}
	// Invalid locale -> 400.
	if code, _ := putRaw(map[string]any{"locale": "fr"}); code != http.StatusBadRequest {
		t.Fatalf("expected 400 for invalid locale, got %d", code)
	}
	// Switch locale only -> preserves catcafe style, returns English presets & Clover/Inky.
	subCh, unsub := eng.Broker().Subscribe(engine.GlobalTopicKey)
	defer unsub()

	code, snap := putRaw(map[string]any{"locale": "en"})
	if code != http.StatusOK {
		t.Fatalf("expected 200 switching locale to en, got %d", code)
	}
	if snap["style"] != "catcafe" || snap["locale"] != "en" || snap["resolvedLocale"] != "en" {
		t.Fatalf("unexpected snapshot after locale=en: %+v", snap)
	}
	ags = listAgents()
	if ags[0].DisplayName != "Clover" || ags[1].DisplayName != "Inky" {
		t.Fatalf("expected Clover & Inky in catcafe en mode, got %+v", ags)
	}
	// Verify SSE broadcast carries complete snapshot including presets and resolvedLocale.
	select {
	case ev := <-subCh:
		if ev.Type != "ui_style_changed" {
			t.Fatalf("expected ui_style_changed event, got %q", ev.Type)
		}
		data, _ := ev.Data.(map[string]any)
		if data["locale"] != i18n.PrefEn || data["resolvedLocale"] != i18n.LocaleEn || data["presets"] == nil || data["agents"] == nil {
			t.Fatalf("incomplete ui_style_changed SSE payload: %+v", data)
		}
	default:
		t.Fatal("expected ui_style_changed SSE event to be broadcast")
	}

	// Cross-tab stale save: omitting name/displayName when updating model in en mode must NOT lock customName.
	staleUpdated := patchAgent("claude", map[string]any{
		"adapter":   "claude",
		"model":     "claude-opus-4-6",
		"available": true,
	})
	if staleUpdated.CustomName || staleUpdated.DisplayName != "Clover" {
		t.Fatalf("omitting name fields on model save in en mode should not lock customName: %+v", staleUpdated)
	}

	// Explicit rename in English mode: renaming Inky to "砚砚" (with customName=true) MUST stick as customName=true.
	explicitRename := patchAgent("codex", map[string]any{
		"name":        "砚砚",
		"displayName": "砚砚",
		"customName":  true,
		"adapter":     "codex",
		"available":   true,
	})
	if !explicitRename.CustomName || explicitRename.DisplayName != "砚砚" {
		t.Fatalf("explicitly renaming Inky to 砚砚 in en mode must persist customName=true: %+v", explicitRename)
	}
	// Reset codex back to default before style-only check.
	_ = patchAgent("codex", map[string]any{
		"adapter":          "codex",
		"available":        true,
		"resetDefaultName": true,
	})

	// Mixed valid style with explicit locale:null must be strictly rejected with 400.
	if code, _ := putRaw(map[string]any{"style": "catcafe", "locale": nil}); code != http.StatusBadRequest {
		t.Fatalf("expected 400 for mixed style + locale:null, got %d", code)
	}

	// Style-only update preserves locale=en.
	code, snap = putRaw(map[string]any{"style": "minimal"})
	if code != http.StatusOK || snap["style"] != "minimal" || snap["locale"] != "en" || snap["resolvedLocale"] != "en" {
		t.Fatalf("style-only update must preserve locale=en: code=%d snap=%+v", code, snap)
	}
}

func TestAgentNameUniquenessGuard(t *testing.T) {
	restoreHost := i18n.SetHostLocaleForTest(i18n.LocaleZhCN)
	defer restoreHost()

	st, err := store.Open(filepath.Join(t.TempDir(), "unique-agent-name.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()

	ctx := context.Background()
	if _, err := st.CreateAgent(ctx, store.Agent{
		ID: "antigravity", Name: "Antigravity", DisplayName: "Antigravity", Adapter: "antigravity", Available: true,
	}); err != nil {
		t.Fatal(err)
	}

	reg := runtime.NewDefaultRegistry()
	eng := engine.New(st, reg)
	srv := New(st, eng, reg)
	defer srv.Close()
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	doJSON := func(method, url string, payload map[string]any) (int, map[string]any) {
		t.Helper()
		b, _ := json.Marshal(payload)
		req, _ := http.NewRequest(method, url, bytes.NewReader(b))
		req.Header.Set("Content-Type", "application/json")
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatalf("%s %s: %v", method, url, err)
		}
		defer resp.Body.Close()
		var out map[string]any
		_ = json.NewDecoder(resp.Body).Decode(&out)
		return resp.StatusCode, out
	}

	// 1. Creating a custom member whose name matches the default Cat Cafe nickname "斑斑" must fail with 409.
	if code, _ := doJSON(http.MethodPost, ts.URL+"/api/v1/agents", map[string]any{
		"name":        "斑斑",
		"displayName": "斑斑",
		"customName":  true,
		"adapter":     "antigravity",
		"available":   true,
	}); code != http.StatusConflict {
		t.Fatalf("expected 409 for duplicate resolved name 斑斑, got %d", code)
	}

	// 2. Creating a second default-following antigravity member (customName=false) also resolves to "斑斑" -> 409.
	if code, _ := doJSON(http.MethodPost, ts.URL+"/api/v1/agents", map[string]any{
		"name":        "Antigravity",
		"displayName": "Antigravity",
		"customName":  false,
		"adapter":     "antigravity",
		"available":   true,
	}); code != http.StatusConflict {
		t.Fatalf("expected 409 for second default antigravity member, got %d", code)
	}

	// 3. Creating a distinct prefix-sharing member "斑斑·丰" succeeds.
	code, created := doJSON(http.MethodPost, ts.URL+"/api/v1/agents", map[string]any{
		"name":        "斑斑·丰",
		"displayName": "斑斑·丰",
		"customName":  true,
		"adapter":     "antigravity",
		"available":   true,
	})
	if code != http.StatusCreated {
		t.Fatalf("expected 201 for 斑斑·丰, got %d (%v)", code, created)
	}
	fengID, _ := created["id"].(string)

	// 4. Creating another member with same name (with surrounding spaces) fails with 409.
	if code, _ := doJSON(http.MethodPost, ts.URL+"/api/v1/agents", map[string]any{
		"name":        " 斑斑·丰 ",
		"displayName": " 斑斑·丰 ",
		"customName":  true,
		"adapter":     "codex",
		"available":   true,
	}); code != http.StatusConflict {
		t.Fatalf("expected 409 for duplicate 斑斑·丰, got %d", code)
	}

	// 5. Renaming 斑斑·丰 to 斑斑 fails with 409.
	if code, _ := doJSON(http.MethodPatch, ts.URL+"/api/v1/agents/"+fengID, map[string]any{
		"name":        "斑斑",
		"displayName": "斑斑",
		"customName":  true,
		"adapter":     "antigravity",
		"available":   true,
	}); code != http.StatusConflict {
		t.Fatalf("expected 409 renaming 斑斑·丰 to 斑斑, got %d", code)
	}

	// 6. Resetting 斑斑·丰 back to default name while 斑斑 exists fails with 409.
	if code, _ := doJSON(http.MethodPatch, ts.URL+"/api/v1/agents/"+fengID, map[string]any{
		"adapter":          "antigravity",
		"available":        true,
		"resetDefaultName": true,
	}); code != http.StatusConflict {
		t.Fatalf("expected 409 resetting 斑斑·丰 to occupied default name, got %d", code)
	}

	// 7. Updating an unrelated field on 斑斑·丰 (model) succeeds.
	if code, _ := doJSON(http.MethodPatch, ts.URL+"/api/v1/agents/"+fengID, map[string]any{
		"name":        "斑斑·丰",
		"displayName": "斑斑·丰",
		"customName":  true,
		"adapter":     "antigravity",
		"model":       "gemini-4-neon",
		"available":   true,
	}); code != http.StatusOK {
		t.Fatalf("expected 200 updating model on 斑斑·丰, got %d", code)
	}
}
