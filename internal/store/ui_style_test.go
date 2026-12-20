package store

import (
	"context"
	"path/filepath"
	"testing"

	"github.com/meow-club/clowder-ai-air/internal/i18n"
)

func TestUIStyleResolutionAndCustomNameMigration(t *testing.T) {
	restoreHost := i18n.SetHostLocaleForTest(i18n.LocaleZhCN)
	defer restoreHost()

	ctx := context.Background()
	dbPath := filepath.Join(t.TempDir(), "uistyle.db")

	s1, err := Open(dbPath)
	if err != nil {
		t.Fatalf("open s1: %v", err)
	}

	// Default style is catcafe and locale pref is auto (resolved to host zh-CN here).
	style, err := s1.GetUIStyle(ctx)
	if err != nil || style != UIStyleCatCafe {
		t.Fatalf("expected default ui style catcafe, got %q err=%v", style, err)
	}
	pref, err := s1.GetLocalePref(ctx)
	if err != nil || pref != i18n.PrefAuto {
		t.Fatalf("expected default locale pref auto, got %q err=%v", pref, err)
	}
	if loc := s1.GetResolvedLocale(ctx); loc != i18n.LocaleZhCN {
		t.Fatalf("expected resolved locale zh-CN, got %q", loc)
	}

	// Seed one default agent and one pre-renamed agent, then simulate migration flag unset.
	if _, err := s1.CreateAgent(ctx, Agent{
		ID: "claude", Name: "Claude", DisplayName: "Claude", Adapter: "claude", Available: true,
	}); err != nil {
		t.Fatalf("create claude: %v", err)
	}
	if _, err := s1.CreateAgent(ctx, Agent{
		ID: "codex", Name: "老K", DisplayName: "老K", Adapter: "codex", Available: true,
	}); err != nil {
		t.Fatalf("create codex: %v", err)
	}
	if _, err := s1.db.ExecContext(ctx, `DELETE FROM settings WHERE key = ?`, settingAgentCustomNameMigrated); err != nil {
		t.Fatalf("clear migration flag: %v", err)
	}
	_ = s1.Close()

	s2, err := Open(dbPath)
	if err != nil {
		t.Fatalf("reopen s2: %v", err)
	}
	defer s2.Close()

	rawClaude, err := s2.GetAgent(ctx, "claude")
	if err != nil || rawClaude.CustomName {
		t.Fatalf("untouched claude should keep custom_name=false, got %+v err=%v", rawClaude, err)
	}
	rawCodex, err := s2.GetAgent(ctx, "codex")
	if err != nil || !rawCodex.CustomName {
		t.Fatalf("pre-renamed codex should migrate to custom_name=true, got %+v err=%v", rawCodex, err)
	}

	// Cat Cafe resolution (zh-CN): untouched claude -> 宪宪, custom codex -> 老K.
	resolvedCat, err := s2.ListResolvedAgents(ctx)
	if err != nil || len(resolvedCat) != 2 {
		t.Fatalf("ListResolvedAgents(catcafe): %+v err=%v", resolvedCat, err)
	}
	if resolvedCat[0].DisplayName != "宪宪" || resolvedCat[0].Name != "宪宪" {
		t.Fatalf("expected claude resolved to 宪宪 in catcafe zh-CN, got %+v", resolvedCat[0])
	}
	if resolvedCat[1].DisplayName != "老K" {
		t.Fatalf("expected custom codex to remain 老K in catcafe, got %+v", resolvedCat[1])
	}

	// Implicit mention aliases should cover 宪宪, Clover, and Claude for non-custom agent, and empty for custom.
	impClaude := ImplicitMentionAliases(resolvedCat[0])
	if len(impClaude) < 3 || impClaude[0] != "宪宪" || impClaude[1] != "Clover" || impClaude[2] != "Claude" {
		t.Fatalf("unexpected implicit aliases for claude: %v", impClaude)
	}
	if impCodex := ImplicitMentionAliases(resolvedCat[1]); len(impCodex) != 0 {
		t.Fatalf("expected no implicit aliases for custom-named codex, got %v", impCodex)
	}

	// Switch locale to English in catcafe: claude -> Clover, custom codex stays 老K.
	if err := s2.SetLocalePref(ctx, i18n.PrefEn); err != nil {
		t.Fatalf("SetLocalePref(en): %v", err)
	}
	resolvedEn, err := s2.ListResolvedAgents(ctx)
	if err != nil {
		t.Fatalf("ListResolvedAgents(catcafe/en): %v", err)
	}
	if resolvedEn[0].DisplayName != "Clover" || resolvedEn[0].Name != "Clover" {
		t.Fatalf("expected claude resolved to Clover in catcafe en, got %+v", resolvedEn[0])
	}
	if resolvedEn[1].DisplayName != "老K" {
		t.Fatalf("expected custom codex to remain 老K in catcafe en, got %+v", resolvedEn[1])
	}

	// Switch to minimal: claude -> Claude, codex stays 老K.
	if err := s2.SetUIStyle(ctx, UIStyleMinimal); err != nil {
		t.Fatalf("SetUIStyle(minimal): %v", err)
	}
	resolvedMin, err := s2.ListResolvedAgents(ctx)
	if err != nil {
		t.Fatalf("ListResolvedAgents(minimal): %v", err)
	}
	if resolvedMin[0].DisplayName != "Claude" || resolvedMin[0].Name != "Claude" {
		t.Fatalf("expected claude resolved to Claude in minimal, got %+v", resolvedMin[0])
	}
	if resolvedMin[1].DisplayName != "老K" {
		t.Fatalf("expected custom codex to stay 老K in minimal, got %+v", resolvedMin[1])
	}

	// Invalid style / locale must fail.
	if err := s2.SetUIStyle(ctx, UIStyle("invalid")); err == nil {
		t.Fatal("expected error for invalid ui style")
	}
	if err := s2.SetLocalePref(ctx, i18n.LocalePref("fr")); err == nil {
		t.Fatal("expected error for invalid locale")
	}
}
