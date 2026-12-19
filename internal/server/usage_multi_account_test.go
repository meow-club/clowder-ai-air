package server

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/accounts"
	"github.com/meow-club/clowder-ai-air/internal/engine"
	"github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/store"
	"github.com/meow-club/clowder-ai-air/internal/usage"
)

func writeMultiAcctTestFile(t *testing.T, p, body string) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(p), 0o700); err != nil {
		t.Fatalf("mkdir %s: %v", p, err)
	}
	if err := os.WriteFile(p, []byte(body), 0o600); err != nil {
		t.Fatalf("write %s: %v", p, err)
	}
}

func TestEnrichQuotasWithAccountsIncludesSecondaryAccountsAcrossHarnesses(t *testing.T) {
	ctx := context.Background()
	tmp := t.TempDir()
	t.Setenv("HOME", tmp)
	t.Setenv("USERPROFILE", tmp)
	t.Setenv("CLOWDER_HOST_HOME", "")
	t.Setenv("XDG_CONFIG_HOME", filepath.Join(tmp, ".config"))
	t.Setenv("XDG_DATA_HOME", filepath.Join(tmp, ".local", "share"))
	t.Setenv("CODEX_HOME", filepath.Join(tmp, ".codex"))
	t.Setenv("GROK_HOME", filepath.Join(tmp, ".grok"))
	t.Setenv("CLAUDE_CONFIG_DIR", filepath.Join(tmp, ".claude"))
	st, err := store.Open(filepath.Join(tmp, "clowder.db"))
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	defer st.Close()

	mgr := accounts.NewManager(filepath.Join(tmp, "accounts.json"))
	// Import two Antigravity accounts via isolated dirs: first becomes live/active-like, second stays secondary.
	agyIso1 := t.TempDir()
	agyIso2 := t.TempDir()
	writeMultiAcctTestFile(t, filepath.Join(agyIso1, ".gemini", "antigravity-cli", "antigravity-oauth-token"),
		`{"id_token_email":"first@gmail.com","token":{"access_token":"a1","refresh_token":"r1"}}`)
	writeMultiAcctTestFile(t, filepath.Join(agyIso2, ".gemini", "antigravity-cli", "antigravity-oauth-token"),
		`{"id_token_email":"second@gmail.com","token":{"access_token":"a2","refresh_token":"r2"}}`)

	v1, err := mgr.ImportFromIsolatedDir(ctx, accounts.AdapterAntigravity, agyIso1, "主号")
	if err != nil {
		t.Fatalf("import agy1: %v", err)
	}
	v2, err := mgr.ImportFromIsolatedDir(ctx, accounts.AdapterAntigravity, agyIso2, "备号")
	if err != nil {
		t.Fatalf("import agy2: %v", err)
	}

	// Import two Codex accounts as well (proving multi-account works beyond Antigravity).
	codexIso1 := t.TempDir()
	codexIso2 := t.TempDir()
	writeMultiAcctTestFile(t, filepath.Join(codexIso1, "auth.json"),
		`{"tokens":{"access_token":"c1","id_token":"","account_id":"acct-1"},"email":"codex1@example.com"}`)
	writeMultiAcctTestFile(t, filepath.Join(codexIso2, "auth.json"),
		`{"tokens":{"access_token":"c2","id_token":"","account_id":"acct-2"},"email":"codex2@example.com"}`)
	c1, err := mgr.ImportFromIsolatedDir(ctx, accounts.AdapterCodex, codexIso1, "")
	if err != nil {
		t.Fatalf("import codex1: %v", err)
	}
	c2, err := mgr.ImportFromIsolatedDir(ctx, accounts.AdapterCodex, codexIso2, "")
	if err != nil {
		t.Fatalf("import codex2: %v", err)
	}

	s := New(st, nil, nil)
	defer s.Close()
	s.SetAccountsManager(mgr)

	now := time.Now().UTC()
	base := usage.QuotasResponse{
		Cards: []usage.QuotaCard{
			{
				Provider: "codex",
				Name:     "Codex · ChatGPT",
				Account:  "acct-1",
				Plan:     "Pro",
				Windows:  []usage.QuotaWindow{{Name: "7 天", UsedPercent: 25}},
				ReadAt:   &now,
			},
			{
				Provider: "agy",
				Name:     "Antigravity",
				Account:  "first@gmail.com",
				Windows:  []usage.QuotaWindow{{Name: "5 小时", Group: "Gemini Models", UsedPercent: 10}},
				ReadAt:   &now,
			},
		},
		FetchedAt: now,
	}

	base.Days = usage.DefaultQuotaHistoryDays
	base.Cards[0].Windows[0].History = []usage.QuotaPoint{{At: now, UsedPercent: 25}}
	s.quotas.RecordCardSnapshots(ctx, base.Cards[1], now)
	enriched := s.enrichQuotasWithAccounts(ctx, base, false)
	if len(enriched.Cards) != 4 {
		t.Fatalf("expected 4 quota cards (2 codex + 2 agy), got %d: %+v", len(enriched.Cards), enriched.Cards)
	}
	if len(enriched.Cards[0].Windows[0].History) != 1 || len(enriched.Cards[2].Windows[0].History) != 1 {
		t.Fatal("enrichment dropped history")
	}
	if enriched.Cards[0].Provider != "codex" || enriched.Cards[0].AccountID != c1.ID || enriched.Cards[0].Alias != "" {
		t.Fatalf("card[0] mismatch: %+v", enriched.Cards[0])
	}
	if enriched.Cards[1].Provider != "codex" || enriched.Cards[1].AccountID != c2.ID {
		t.Fatalf("card[1] should be secondary codex right beside primary, got: %+v", enriched.Cards[1])
	}
	if enriched.Cards[2].Provider != "agy" || enriched.Cards[2].AccountID != v1.ID || enriched.Cards[2].Alias != "主号" {
		t.Fatalf("card[2] mismatch: %+v", enriched.Cards[2])
	}
	if enriched.Cards[3].Provider != "agy" || enriched.Cards[3].AccountID != v2.ID || enriched.Cards[3].Alias != "备号" {
		t.Fatalf("card[3] should be secondary agy right beside primary, got: %+v", enriched.Cards[3])
	}

	// Verify HTTP endpoint GET /api/v1/usage/quotas returns valid JSON with accountId.
	req := httptest.NewRequest(http.MethodGet, "/api/v1/usage/quotas?days=0", nil)
	rec := httptest.NewRecorder()
	s.Handler().ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("GET /api/v1/usage/quotas status=%d body=%s", rec.Code, rec.Body.String())
	}
	var got usage.QuotasResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &got); err != nil {
		t.Fatalf("decode response: %v", err)
	}
}

func TestQuotaHistorySSEAndDefaults(t *testing.T) {
	ctx := context.Background()
	st, err := store.Open(":memory:")
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()
	now := time.Now().UTC()
	card := usage.QuotaCard{Provider: "opencode-go", Name: "OpenCode Go", Windows: []usage.QuotaWindow{{Name: "5 小时", UsedPercent: 25}}}
	cache, err := json.Marshal(map[string]any{"lastSweepAt": now, "entries": map[string]any{card.Provider: map[string]any{"card": card, "cachedAt": now}}})
	if err != nil {
		t.Fatal(err)
	}
	if err := st.SetSetting(ctx, "usage_quotas_cache_v1", string(cache)); err != nil {
		t.Fatal(err)
	}
	reg := runtime.NewDefaultRegistry()
	eng := engine.New(st, reg)
	s := New(st, eng, reg)
	defer s.Close()
	s.quotas.RecordCardSnapshots(ctx, card, now.AddDate(0, 0, -20))
	events, stop := eng.Broker().Subscribe(engine.GlobalTopicKey)
	defer stop()
	s.publishEnrichedUsageQuotas(ctx)
	select {
	case e := <-events:
		res, ok := e.Data.(usage.QuotasResponse)
		if !ok || len(res.Cards) != 1 || len(res.Cards[0].Windows[0].History) != 1 {
			t.Fatalf("SSE history missing: %+v", e)
		}
	case <-time.After(time.Second):
		t.Fatal("missing SSE")
	}
	for query, want := range map[string]int{"?provider=opencode_go": 1, "?provider=opencodego&days=0": 0} {
		w := httptest.NewRecorder()
		s.handleUsageQuotas(w, httptest.NewRequest("GET", "/"+query, nil))
		var res usage.QuotasResponse
		if json.Unmarshal(w.Body.Bytes(), &res) != nil || len(res.Cards) != 1 || len(res.Cards[0].Windows[0].History) != want {
			t.Fatal(w.Body.String())
		}
	}
}
