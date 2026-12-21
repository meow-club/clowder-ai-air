package server

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"unicode/utf8"

	"github.com/meow-club/clowder-ai-air/internal/engine"
	"github.com/meow-club/clowder-ai-air/internal/i18n"
	"github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

func TestAgentTemplatesRuneLimitsAndToneMatrix(t *testing.T) {
	styles := []store.UIStyle{store.UIStyleMinimal, store.UIStyleCatCafe}
	locales := []i18n.Locale{i18n.LocaleZhCN, i18n.LocaleEn}
	wantRoles := []string{"general", "pm", "se", "ux", "rd"}
	wantPresetIDs := []string{"pair", "squad"}
	minimalBannedTokens := []string{"铲屎官", "猫猫", "小猫", "管家猫", "审查猫", "美感猫", "实干猫", "cat ", "cats", "喵", "🐾"}

	for _, style := range styles {
		for _, loc := range locales {
			cat := buildAgentTemplatesCatalog(style, loc)
			if len(cat.Roles) != len(wantRoles) {
				t.Fatalf("%s/%s: got %d roles, want %d", style, loc, len(cat.Roles), len(wantRoles))
			}
			for i, wantID := range wantRoles {
				r := cat.Roles[i]
				if r.ID != wantID {
					t.Fatalf("%s/%s: role[%d].ID = %q, want %q", style, loc, i, r.ID, wantID)
				}
				if got := utf8.RuneCountInString(r.Summary); got == 0 || got > store.AgentProfileSummaryMaxRunes {
					t.Errorf("%s/%s/%s summary runes=%d out of [1,%d]: %q", style, loc, r.ID, got, store.AgentProfileSummaryMaxRunes, r.Summary)
				}
				if got := utf8.RuneCountInString(r.Strengths); got == 0 || got > store.AgentProfileStrengthsMaxRunes {
					t.Errorf("%s/%s/%s strengths runes=%d out of [1,%d]: %q", style, loc, r.ID, got, store.AgentProfileStrengthsMaxRunes, r.Strengths)
				}
				if got := utf8.RuneCountInString(r.Cautions); got == 0 || got > store.AgentProfileCautionsMaxRunes {
					t.Errorf("%s/%s/%s cautions runes=%d out of [1,%d]: %q", style, loc, r.ID, got, store.AgentProfileCautionsMaxRunes, r.Cautions)
				}
				if got := utf8.RuneCountInString(r.Personality); got == 0 || got > store.AgentProfilePersonalityMaxRunes {
					t.Errorf("%s/%s/%s personality runes=%d out of [1,%d]: %q", style, loc, r.ID, got, store.AgentProfilePersonalityMaxRunes, r.Personality)
				}
				if style == store.UIStyleMinimal {
					combined := strings.ToLower(r.Label + " " + r.Summary + " " + r.Strengths + " " + r.Cautions + " " + r.Personality)
					for _, banned := range minimalBannedTokens {
						if strings.Contains(combined, strings.ToLower(banned)) {
							t.Errorf("minimal %s/%s contains cat-persona token %q", loc, r.ID, banned)
						}
					}
				}
			}

			if len(cat.Presets) != len(wantPresetIDs) {
				t.Fatalf("%s/%s: got %d presets, want %d", style, loc, len(cat.Presets), len(wantPresetIDs))
			}
			for i, wantID := range wantPresetIDs {
				if cat.Presets[i].ID != wantID {
					t.Fatalf("%s/%s: preset[%d].ID = %q, want %q", style, loc, i, cat.Presets[i].ID, wantID)
				}
			}
			if !slices.Equal(cat.Presets[0].RoleIDs, []string{"pm", "rd"}) {
				t.Fatalf("pair preset roleIds = %v, want [pm rd]", cat.Presets[0].RoleIDs)
			}
			if !slices.Equal(cat.Presets[1].RoleIDs, []string{"pm", "se", "ux", "rd"}) {
				t.Fatalf("squad preset roleIds = %v, want [pm se ux rd]", cat.Presets[1].RoleIDs)
			}

			specs := runtime.BuiltinSpecs()
			wantAdapters := make([]string, 0, len(specs))
			for _, sp := range specs {
				wantAdapters = append(wantAdapters, sp.ID)
			}
			if !slices.Equal(cat.Adapters, wantAdapters) {
				t.Fatalf("%s/%s adapters = %v, want BuiltinSpecs %v", style, loc, cat.Adapters, wantAdapters)
			}
		}
	}
}

func TestGetAgentTemplatesAPIAndADR019ProfileBoundary(t *testing.T) {
	st, err := store.Open(filepath.Join(t.TempDir(), "templates.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()
	reg := runtime.NewDefaultRegistry()
	eng := engine.New(st, reg)
	srv := New(st, eng, reg)
	defer srv.Close()

	// 1. Read-only GET /api/v1/agent-templates with explicit style/locale overrides.
	req := httptest.NewRequest(http.MethodGet, "/api/v1/agent-templates?style=catcafe&locale=en", nil)
	rec := httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("GET /api/v1/agent-templates status=%d body=%s", rec.Code, rec.Body.String())
	}
	var catalog AgentTemplatesCatalog
	if err := json.Unmarshal(rec.Body.Bytes(), &catalog); err != nil {
		t.Fatal(err)
	}
	if catalog.Style != store.UIStyleCatCafe || catalog.Locale != i18n.LocaleEn {
		t.Fatalf("unexpected style/locale: %+v", catalog)
	}
	if len(catalog.Roles) != 5 || len(catalog.Presets) != 2 {
		t.Fatalf("unexpected catalog counts: roles=%d presets=%d", len(catalog.Roles), len(catalog.Presets))
	}

	// Reject invalid query params.
	for _, qs := range []string{"style=unknown", "locale=en-", "locale=fr-FR"} {
		req = httptest.NewRequest(http.MethodGet, "/api/v1/agent-templates?"+qs, nil)
		rec = httptest.NewRecorder()
		srv.Handler().ServeHTTP(rec, req)
		if rec.Code != http.StatusBadRequest {
			t.Fatalf("expected 400 for %s, got %d", qs, rec.Code)
		}
	}

	// 2. ADR 019: POST /api/v1/agents may seed profile on create.
	role := catalog.Roles[1] // PM
	createBody, _ := json.Marshal(map[string]any{
		"name":        "Codex PM",
		"displayName": "Codex PM",
		"adapter":     "codex",
		"customName":  true,
		"available":   true,
		"profile": map[string]any{
			"summary":     role.Summary,
			"strengths":   role.Strengths,
			"cautions":    role.Cautions,
			"personality": role.Personality,
			"autoUpdate":  true,
		},
	})
	req = httptest.NewRequest(http.MethodPost, "/api/v1/agents", bytes.NewReader(createBody))
	rec = httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, req)
	if rec.Code != http.StatusCreated {
		t.Fatalf("POST /api/v1/agents status=%d body=%s", rec.Code, rec.Body.String())
	}
	var created store.Agent
	if err := json.Unmarshal(rec.Body.Bytes(), &created); err != nil {
		t.Fatal(err)
	}
	if created.Profile.Summary != role.Summary || created.Profile.Personality != role.Personality {
		t.Fatalf("expected profile saved on create, got %+v", created.Profile)
	}

	// 3. ADR 019: PATCH /api/v1/agents/{id} MUST NOT overwrite profile_json.
	sneakyPatch := `{"displayName":"Codex PM","customName":true,"profile":{"summary":"OVERWRITTEN"}}`
	req = httptest.NewRequest(http.MethodPatch, "/api/v1/agents/"+created.ID, strings.NewReader(sneakyPatch))
	rec = httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("PATCH /api/v1/agents/{id} status=%d body=%s", rec.Code, rec.Body.String())
	}
	afterAgentPatch, _ := st.GetAgent(t.Context(), created.ID)
	if afterAgentPatch.Profile.Summary != role.Summary {
		t.Fatalf("ADR 019 violation: PATCH /api/v1/agents/{id} overwrote profile summary to %q", afterAgentPatch.Profile.Summary)
	}

	// 4. ADR 019: PATCH /api/v1/agents/{id}/profile updates target fields while preserving personality.
	rd := catalog.Roles[4] // RD
	profBody, _ := json.Marshal(map[string]any{
		"summary":   rd.Summary,
		"strengths": rd.Strengths,
		"cautions":  rd.Cautions,
	})
	req = httptest.NewRequest(http.MethodPatch, "/api/v1/agents/"+created.ID+"/profile", bytes.NewReader(profBody))
	rec = httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("PATCH /api/v1/agents/{id}/profile status=%d body=%s", rec.Code, rec.Body.String())
	}
	afterProfPatch, _ := st.GetAgent(t.Context(), created.ID)
	if afterProfPatch.Profile.Summary != rd.Summary {
		t.Fatalf("expected updated summary %q, got %q", rd.Summary, afterProfPatch.Profile.Summary)
	}
	if afterProfPatch.Profile.Personality != role.Personality {
		t.Fatalf("expected personality preserved %q, got %q", role.Personality, afterProfPatch.Profile.Personality)
	}
}
