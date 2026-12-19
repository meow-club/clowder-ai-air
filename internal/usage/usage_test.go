package usage

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	clowderruntime "github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

func openTestStore(t *testing.T) *store.Store {
	t.Helper()
	st, err := store.Open(filepath.Join(t.TempDir(), "test.db"))
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	t.Cleanup(func() { _ = st.Close() })
	return st
}

func TestPricingCatalogAndCustomOverride(t *testing.T) {
	p := NewPricer(nil)
	// Bundled models.dev catalog must resolve major Claude/OpenAI/Gemini models.
	mp, ok := p.Lookup("claude-sonnet-4-6")
	if !ok || mp.Input <= 0 || mp.Output <= 0 {
		t.Fatalf("expected catalog price for claude-sonnet-4-6, got %+v ok=%v", mp, ok)
	}
	// Prefix / date / effort stripping fallback.
	if _, ok := p.Lookup("anthropic/claude-sonnet-4-6-20260201-high"); !ok {
		t.Fatalf("expected fuzzy match for prefixed dated model")
	}

	u := &store.Usage{
		InputTokens:      1_000_000,
		OutputTokens:     500_000,
		CacheReadTokens:  2_000_000,
		CacheWriteTokens: 100_000,
	}
	cost, priced, src := p.Cost("claude-sonnet-4-6", u)
	if !priced || src != "catalog" || cost <= 0 {
		t.Fatalf("expected catalog cost > 0, got cost=%f priced=%v src=%s", cost, priced, src)
	}

	// Custom price overrides catalog retroactively.
	pCustom := NewPricer(map[string]ModelPrice{
		"claude-sonnet-4-6": {Input: 10, Output: 20, CacheRead: 1, CacheWrite: 5},
	})
	cost2, priced2, src2 := pCustom.Cost("claude-sonnet-4-6", u)
	want := 10.0 + 10.0 + 2.0 + 0.5
	if !priced2 || src2 != "custom" || (cost2-want) > 1e-6 || (want-cost2) > 1e-6 {
		t.Fatalf("custom cost mismatch: got %f want %f src=%s", cost2, want, src2)
	}
}

func TestSummaryLedgerHeatmapAndCSV(t *testing.T) {
	st := openTestStore(t)
	ctx := context.Background()

	proj, err := st.EnsureProject(ctx, "clowder", "/tmp/clowder")
	if err != nil {
		t.Fatal(err)
	}
	ag, err := st.CreateAgent(ctx, store.Agent{
		Name:        "claude-cat",
		DisplayName: "克劳德",
		Adapter:     "claude",
		Model:       "claude-sonnet-4-6",
		Color:       "#2383e2",
		Available:   true,
	})
	if err != nil {
		t.Fatal(err)
	}
	topic, err := st.CreateTopic(ctx, store.Topic{Title: "测试用量话题", PreferredAgentIDs: []string{ag.ID}}, []string{proj.ID})
	if err != nil {
		t.Fatal(err)
	}

	// Insert two complete agent messages and one error message.
	m1, err := st.CreateMessage(ctx, store.Message{
		TopicID:    topic.ID,
		SenderType: store.SenderAgent,
		SenderName: ag.DisplayName,
		AgentID:    ag.ID,
		Content:    "ok 1",
		Status:     store.StatusComplete,
		Usage: &store.Usage{
			InputTokens:      1000,
			OutputTokens:     400,
			CacheReadTokens:  9000,
			CacheWriteTokens: 500,
			ReasoningTokens:  120,
			Model:            "claude-sonnet-4-6",
			Adapter:          "claude",
			DurationMS:       4500,
			TTFTMS:           500,
			ToolCalls:        3,
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	_, err = st.CreateMessage(ctx, store.Message{
		TopicID:    topic.ID,
		SenderType: store.SenderAgent,
		SenderName: ag.DisplayName,
		AgentID:    ag.ID,
		Content:    "",
		Status:     store.StatusError,
		ErrorText:  "rate limited",
		Usage: &store.Usage{
			Model:      "claude-sonnet-4-6",
			Adapter:    "claude",
			DurationMS: 800,
		},
	})
	if err != nil {
		t.Fatal(err)
	}

	now := m1.CreatedAt.Add(time.Minute)
	sum, err := BuildSummary(ctx, st, "7d", "", "", time.UTC, now)
	if err != nil {
		t.Fatal(err)
	}
	if sum.Totals.Calls != 2 || sum.Totals.Errors != 1 {
		t.Fatalf("unexpected calls/errors: %+v", sum.Totals)
	}
	if sum.Totals.TotalTokens != 10900 || sum.Totals.CacheReadTokens != 9000 || sum.Totals.ToolCalls != 3 {
		t.Fatalf("unexpected token totals: %+v", sum.Totals)
	}
	if sum.Totals.CacheHitRate < 0.8 || sum.Totals.CacheHitRate > 0.9 {
		t.Fatalf("unexpected cache hit rate: %f", sum.Totals.CacheHitRate)
	}
	if sum.Totals.MedianTPS != 100.0 || sum.Totals.MedianTTFTMS != 500 {
		t.Fatalf("expected 100 tok/s and 500ms ttft, got %+v", sum.Totals)
	}
	if len(sum.ByAgent) != 1 || len(sum.ByModel) != 1 || len(sum.ByProject) != 1 || len(sum.ByTopic) != 1 {
		t.Fatalf("unexpected groupings: agents=%d models=%d projects=%d topics=%d",
			len(sum.ByAgent), len(sum.ByModel), len(sum.ByProject), len(sum.ByTopic))
	}

	// Ledger filtering by status=error
	led, err := BuildLedger(ctx, st, "7d", "", "", Filter{Status: "error", Loc: time.UTC}, 0, 20, now)
	if err != nil {
		t.Fatal(err)
	}
	if led.TotalRows != 1 || len(led.Rows) != 1 || led.Rows[0].Status != "error" {
		t.Fatalf("unexpected filtered ledger: %+v", led)
	}

	// Heatmap covers 53 weeks (~365..371 days) and records today's tokens.
	hm, err := BuildHeatmap(ctx, st, Filter{Loc: time.UTC}, now)
	if err != nil {
		t.Fatal(err)
	}
	if len(hm.Days) < 365 || hm.MaxTokens != 10900 {
		t.Fatalf("unexpected heatmap: days=%d maxTokens=%d", len(hm.Days), hm.MaxTokens)
	}

	// CSV export
	var buf bytes.Buffer
	if err := WriteCSV(ctx, st, &buf, "7d", "", "", Filter{Loc: time.UTC}, now); err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(buf.String(), "claude-sonnet-4-6") || !strings.Contains(buf.String(), "测试用量话题") {
		t.Fatalf("CSV missing expected fields: %s", buf.String())
	}

	// Legacy row with no model recorded must not fabricate "<adapter>-default" or pollute unpricedModels.
	agNoModel, err := st.CreateAgent(ctx, store.Agent{
		Name: "legacy-codex", DisplayName: "Legacy Codex", Adapter: "codex", Model: "", Available: true,
	})
	if err != nil {
		t.Fatal(err)
	}
	_, err = st.CreateMessage(ctx, store.Message{
		TopicID: topic.ID, SenderType: store.SenderAgent, SenderName: agNoModel.DisplayName,
		AgentID: agNoModel.ID, Content: "legacy", Status: store.StatusComplete,
		Usage: &store.Usage{InputTokens: 500, OutputTokens: 50},
	})
	if err != nil {
		t.Fatal(err)
	}
	sumLegacy, err := BuildSummary(ctx, st, "7d", "", "", time.UTC, time.Now().Add(time.Minute))
	if err != nil {
		t.Fatal(err)
	}
	for _, m := range sumLegacy.ByModel {
		if m.Model == "codex-default" {
			t.Fatalf("must not fabricate codex-default model name: %+v", m)
		}
	}
	if len(sumLegacy.UnpricedModels) != 0 {
		t.Fatalf("empty legacy model must not appear in unpricedModels: %+v", sumLegacy.UnpricedModels)
	}
	ledUnknown, err := BuildLedger(ctx, st, "7d", "", "", Filter{Model: "__unknown__", Loc: time.UTC}, 0, 20, time.Now().Add(time.Minute))
	if err != nil || ledUnknown.TotalRows != 1 {
		t.Fatalf("expected 1 __unknown__ model row, got total=%d err=%v", ledUnknown.TotalRows, err)
	}
}

func TestQuotaProbesAndHistory(t *testing.T) {
	st := openTestStore(t)
	ctx := context.Background()

	// Mock Codex backend
	resetAt := time.Now().Add(3 * time.Hour).Unix()
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/v1internal:loadCodeAssist" {
			if r.Header.Get("Authorization") != "Bearer agy-tok-123" {
				w.WriteHeader(http.StatusUnauthorized)
				return
			}
			_ = json.NewEncoder(w).Encode(map[string]any{
				"currentTier": map[string]any{"id": "free-tier", "name": "Antigravity"},
				"paidTier":    map[string]any{"id": "g1-ultra-tier", "name": "Google AI Ultra"},
			})
			return
		}
		if r.URL.Path != "/wham/usage" {
			http.NotFound(w, r)
			return
		}
		_ = json.NewEncoder(w).Encode(map[string]any{
			"plan_type": "pro",
			"credits":   map[string]any{"has_credits": true, "unlimited": false, "balance": "12.5"},
			"rate_limit": map[string]any{
				"primary_window": map[string]any{
					"used_percent":         23.5,
					"limit_window_seconds": 18000,
					"reset_at":             resetAt,
				},
				"secondary_window": map[string]any{
					"used_percent":         41.0,
					"limit_window_seconds": 604800,
					"reset_at":             resetAt + 86400,
				},
			},
		})
	}))
	defer srv.Close()

	// Create fake codex auth.json + fake claude .claude.json
	codexDir := t.TempDir()
	claimsJSON, _ := json.Marshal(map[string]any{"email": "user@example.com"})
	idToken := "hdr." + base64.RawURLEncoding.EncodeToString(claimsJSON) + ".sig"
	authBytes, _ := json.Marshal(map[string]any{
		"auth_mode": "chatgpt",
		"tokens": map[string]any{
			"access_token": "tok-123",
			"id_token":     idToken,
			"account_id":   "acct-1",
		},
	})
	_ = os.WriteFile(filepath.Join(codexDir, "auth.json"), authBytes, 0o600)

	claudeDir := t.TempDir()
	_ = os.WriteFile(filepath.Join(claudeDir, ".claude.json"), []byte(`{"oauthAccount":{"emailAddress":"c@example.com","organizationName":"Max"}}`), 0o600)

	qs := NewQuotaService(st)
	qs.codexBaseURL = srv.URL
	qs.agyCodeAssistBaseURL = srv.URL
	qs.SetAntigravityAuthProvider(func(context.Context) []byte {
		return []byte(`{"id_token_email":"agy@example.com","token":{"access_token":"agy-tok-123"}}`)
	})
	qs.codexHomeFn = func() string { return codexDir }
	qs.claudeHomeFn = func() string { return claudeDir }
	// Isolate extra providers from the host machine during this core 3-provider test.
	emptyDir := t.TempDir()
	qs.agyTokenPathFn = func() string { return filepath.Join(emptyDir, "missing-agy-token") }
	qs.piAgentDirFn = func() string { return emptyDir }
	qs.kimiHomeFn = func() string { return emptyDir }
	qs.dshHomeFn = func() string { return emptyDir }
	qs.devinCredPathFn = func() string { return filepath.Join(emptyDir, "missing.toml") }
	qs.grokHomeFn = func() string { return emptyDir }
	qs.geminiHomeFn = func() string { return emptyDir }
	qs.envLookupFn = func(string) string { return "" }
	qs.lookPathFn = func(file string) (string, error) { return "/usr/local/bin/" + file, nil }
	agyResetISO := time.Now().Add(2 * time.Hour).UTC().Format(time.RFC3339)
	qs.runCmdFn = func(ctx context.Context, dir string, env []string, name string, args ...string) ([]byte, []byte, error) {
		if strings.HasSuffix(name, "agy") {
			if len(args) >= 2 && args[0] == "login" && args[1] == "--status" {
				return []byte("Signed in as agy@example.com (Google OAuth).\n"), nil, nil
			}
			return []byte(`{"status":"SUCCESS","command":{"name":"usage","data":{"groups":[{"name":"Gemini Models","buckets":[{"window":"5h","remaining_fraction":0.85,"reset_time":"` + agyResetISO + `"}]}]}}}`), nil, nil
		}
		if strings.HasSuffix(name, "claude") {
			return []byte(`[{"type":"result","is_error":false,"result":"Current session: 14% used · resets 5:30pm (UTC)\nCurrent week (all models): 28% used"}]`), nil, nil
		}
		return nil, nil, nil
	}

	resp := qs.GetQuotas(ctx, true, "", 7)
	if len(resp.Cards) != 3 {
		t.Fatalf("expected 3 quota cards (codex, agy, claude), got %d: %+v", len(resp.Cards), resp.Cards)
	}
	if resp.Cards[0].Provider != "codex" || resp.Cards[0].Account != "user@example.com" || len(resp.Cards[0].Windows) != 2 {
		t.Fatalf("unexpected codex card: %+v", resp.Cards[0])
	}
	if resp.Cards[1].Provider != "agy" || resp.Cards[1].Account != "agy@example.com" || resp.Cards[1].Plan != "Google AI Ultra" || len(resp.Cards[1].Windows) != 1 || resp.Cards[1].Windows[0].UsedPercent != 15 {
		t.Fatalf("unexpected agy card: %+v", resp.Cards[1])
	}
	if resp.Cards[2].Provider != "claude" || len(resp.Cards[2].Windows) != 2 || resp.Cards[2].Windows[0].UsedPercent != 14 {
		t.Fatalf("unexpected claude card: %+v", resp.Cards[2])
	}
	// Snapshot history persisted in SQLite and attached back.
	if len(resp.Cards[0].Windows[0].History) != 1 {
		t.Fatalf("expected 1 persisted history point, got %+v", resp.Cards[0].Windows[0].History)
	}
}

func TestExtraQuotaAndBalanceProbes(t *testing.T) {
	st := openTestStore(t)
	ctx := context.Background()

	futureMS := time.Now().Add(4 * time.Hour).UnixMilli()
	futureISO := time.Now().Add(2 * time.Hour).UTC().Format(time.RFC3339)

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/api/monitor/usage/quota/limit":
			if r.Header.Get("Authorization") != "zai-test-key" {
				http.Error(w, "unauthorized", http.StatusUnauthorized)
				return
			}
			_ = json.NewEncoder(w).Encode(map[string]any{
				"success": true,
				"data": map[string]any{
					"level": "pro",
					"limits": []map[string]any{
						{"type": "TOKENS_LIMIT", "unit": 3, "number": 5, "percentage": 18.5, "nextResetTime": futureMS},
						{"type": "TOKENS_LIMIT", "unit": 6, "number": 1, "percentage": 42.0, "nextResetTime": futureMS + 86400000},
					},
				},
			})
		case "/coding/v1/usages":
			if r.Header.Get("Authorization") != "Bearer kimi-test-key" {
				http.Error(w, "unauthorized", http.StatusUnauthorized)
				return
			}
			_ = json.NewEncoder(w).Encode(map[string]any{
				"usages": map[string]any{
					"limit_5h": map[string]any{"used_ratio": 0.32, "reset_at": futureISO},
					"limit_7d": map[string]any{"used_ratio": 0.61, "reset_at": futureISO},
				},
			})
		case "/user/balance":
			if r.Header.Get("Authorization") != "Bearer ds-test-key" {
				http.Error(w, "unauthorized", http.StatusUnauthorized)
				return
			}
			_ = json.NewEncoder(w).Encode(map[string]any{
				"is_available": true,
				"balance_infos": []map[string]any{
					{"currency": "CNY", "total_balance": "58.40", "granted_balance": "10.00", "topped_up_balance": "48.40"},
				},
			})
		case "/grok/v1/billing":
			if r.Header.Get("Authorization") != "Bearer grok-tok" {
				http.Error(w, "unauthorized", http.StatusUnauthorized)
				return
			}
			_ = json.NewEncoder(w).Encode(map[string]any{
				"config": map[string]any{
					"currentPeriod": map[string]any{
						"type":  "USAGE_PERIOD_TYPE_WEEKLY",
						"start": time.Now().UTC().Add(-24 * time.Hour).Format(time.RFC3339),
						"end":   futureISO,
					},
					"creditUsagePercent": 16.0,
				},
			})
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	piDir := t.TempDir()
	_ = os.WriteFile(filepath.Join(piDir, "auth.json"), []byte(`{"zai-coding-cn":{"type":"api_key","key":"zai-test-key"}}`), 0o600)

	kimiDir := t.TempDir()
	_ = os.WriteFile(filepath.Join(kimiDir, "config.toml"), []byte("api_key = \"kimi-test-key\"\n"), 0o600)

	dshDir := t.TempDir()
	_ = os.WriteFile(filepath.Join(dshDir, ".env"), []byte("DEEPSEEK_API_KEY=ds-test-key\n"), 0o600)

	devinCred := filepath.Join(t.TempDir(), "credentials.toml")
	_ = os.WriteFile(devinCred, []byte("token = \"ok\"\n"), 0o600)

	grokDir := t.TempDir()
	_ = os.WriteFile(filepath.Join(grokDir, "auth.json"), []byte(`{"access_token":"grok-tok","email":"g@x.ai"}`), 0o600)

	emptyDir := t.TempDir()
	qs := NewQuotaService(st)
	qs.zaiCNBaseURL = srv.URL
	qs.kimiCodeBaseURL = srv.URL + "/coding/v1"
	qs.deepseekBaseURL = srv.URL
	qs.grokBaseURL = srv.URL + "/grok/v1"
	qs.codexHomeFn = func() string { return emptyDir }
	qs.claudeHomeFn = func() string { return emptyDir }
	qs.piAgentDirFn = func() string { return piDir }
	qs.kimiHomeFn = func() string { return kimiDir }
	qs.dshHomeFn = func() string { return dshDir }
	qs.devinCredPathFn = func() string { return devinCred }
	qs.grokHomeFn = func() string { return grokDir }
	qs.geminiHomeFn = func() string { return emptyDir }
	qs.envLookupFn = func(string) string { return "" }
	qs.lookPathFn = func(file string) (string, error) {
		if file == "devin" || file == "grok" {
			return "/usr/local/bin/" + file, nil
		}
		return "", os.ErrNotExist
	}
	qs.runCmdFn = func(ctx context.Context, dir string, env []string, name string, args ...string) ([]byte, []byte, error) {
		if strings.HasSuffix(name, "devin") {
			return []byte("Logged in (via Devin).\nUser:\n  Email: dev@example.com\nAccount:\n  Tier: Devin Pro\n  Team membership: Approved\n"), nil, nil
		}
		if strings.HasSuffix(name, "grok") {
			return []byte(`{"plan":"SuperGrok","windows":[{"name":"5 小时","used_percent":27.5,"window_seconds":18000,"reset_after_seconds":3600}]}`), nil, nil
		}
		return nil, nil, os.ErrNotExist
	}

	resp := qs.GetQuotas(ctx, true, "", 7)
	byProv := map[string]QuotaCard{}
	for _, c := range resp.Cards {
		byProv[c.Provider] = c
	}
	if len(byProv) != 5 {
		t.Fatalf("expected 5 extra cards (zai, kimi, deepseek, devin, grok), got %d: %+v", len(byProv), resp.Cards)
	}
	if z := byProv["zai"]; z.Plan != "pro" || len(z.Windows) != 2 || z.Windows[0].UsedPercent != 18.5 {
		t.Fatalf("unexpected zai card: %+v", z)
	}
	if k := byProv["kimi"]; len(k.Windows) != 2 || k.Windows[0].UsedPercent != 32 || k.Windows[1].UsedPercent != 61 {
		t.Fatalf("unexpected kimi card: %+v", k)
	}
	if d := byProv["deepseek"]; d.Balance != "¥58.40" || len(d.Windows) != 2 {
		t.Fatalf("unexpected deepseek card: %+v", d)
	}
	if dv := byProv["devin"]; dv.Account != "dev@example.com" || dv.Plan != "Devin Pro" || len(dv.Windows) != 1 {
		t.Fatalf("unexpected devin card: %+v", dv)
	}
	if g := byProv["grok"]; g.Account != "g@x.ai" || len(g.Windows) != 1 || g.Windows[0].Name != "7 天" || g.Windows[0].UsedPercent != 16 || g.Windows[0].SpanSeconds != 7*86400 || g.Windows[0].ResetsAt == nil {
		t.Fatalf("unexpected grok card: %+v", g)
	}

	// Non-plan Z.ai / Zhipu key message should be silently ignored without an error card.
	if _, _, ok, errMsg := parseZaiQuotaJSON([]byte(`{"success":false,"msg":"当前用户不存在coding plan"}`)); ok || errMsg != "" {
		t.Fatalf("expected non-plan zai response to be silently skipped, got ok=%v err=%q", ok, errMsg)
	}

	// Nested Grok Build CLI auth.json format is recognized.
	if email, ok := readGrokSignedInEmail([]byte(`{"https://accounts.x.ai":{"key":"k","email":"nested@x.ai"}}`)); !ok || email != "nested@x.ai" {
		t.Fatalf("expected nested grok auth.json email, got ok=%v email=%q", ok, email)
	}
}

func TestProbeGrokBillingRefreshesOn401(t *testing.T) {
	ctx := context.Background()
	st, err := store.Open(":memory:")
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	defer st.Close()

	futureISO := time.Now().UTC().Add(48 * time.Hour).Format(time.RFC3339)
	grokDir := t.TempDir()
	authPath := filepath.Join(grokDir, "auth.json")
	_ = os.WriteFile(authPath, []byte(`{"https://auth.x.ai::cid":{"key":"stale-tok","email":"g@x.ai"}}`), 0o600)

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer fresh-tok" {
			http.Error(w, `{"error":"Invalid or expired credentials"}`, http.StatusUnauthorized)
			return
		}
		_ = json.NewEncoder(w).Encode(map[string]any{
			"config": map[string]any{
				"currentPeriod": map[string]any{
					"type": "USAGE_PERIOD_TYPE_WEEKLY",
					"end":  futureISO,
				},
				"creditUsagePercent": 22.5,
			},
		})
	}))
	defer srv.Close()

	refreshedCalls := 0
	qs := NewQuotaService(st)
	qs.grokBaseURL = srv.URL
	qs.grokHomeFn = func() string { return grokDir }
	qs.lookPathFn = func(file string) (string, error) {
		if file == "grok" {
			return "/usr/local/bin/grok", nil
		}
		return "", os.ErrNotExist
	}
	qs.runCmdFn = func(ctx context.Context, dir string, env []string, name string, args ...string) ([]byte, []byte, error) {
		if len(args) > 0 && args[0] == "models" {
			refreshedCalls++
			_ = os.WriteFile(authPath, []byte(`{"https://auth.x.ai::cid":{"key":"fresh-tok","email":"g@x.ai"}}`), 0o600)
			return []byte("grok-4\n"), nil, nil
		}
		return nil, nil, os.ErrNotExist
	}

	card, ok := qs.probeGrok(ctx, time.Now().UTC())
	if !ok || card.Error != "" {
		t.Fatalf("expected refreshed grok card, got ok=%v card=%+v", ok, card)
	}
	if refreshedCalls != 1 {
		t.Fatalf("expected 1 grok models refresh call, got %d", refreshedCalls)
	}
	if len(card.Windows) != 1 || card.Windows[0].UsedPercent != 22.5 || card.Windows[0].SpanSeconds != 7*86400 {
		t.Fatalf("unexpected refreshed grok windows: %+v", card.Windows)
	}
}

func TestClaudeUsageOveragesExtraAndPassiveFallback(t *testing.T) {
	now := time.Now().UTC()
	// "Last 7d · 403 requests · 388 sessions" must not trigger HTTP 403 auth error;
	// overages notice and extra_usage credits should be parsed cleanly.
	raw := `[{"type":"usage_report","usage_report":{"limits":[],"extra_usage":{"is_enabled":true,"used_credits":2500,"monthly_limit":10000,"currency":"USD"}}},` +
		`{"type":"result","is_error":false,"result":"You are currently using your overages to power your Claude Code usage.\nCurrent session: 100% used\nCurrent week (all models): 62% used\nLast 7d · 403 requests · 388 sessions"}]`
	ext, err := extractClaudeUsageOutput([]byte(raw))
	if err != nil {
		t.Fatalf("extractClaudeUsageOutput: %v", err)
	}
	ws, err := parseClaudeUsageText(ext.resultText, ext.limits, ext.extraUsage, ext.hasEmptyLimits, now)
	if err != nil {
		t.Fatalf("parseClaudeUsageText: %v", err)
	}
	if len(ws) != 4 {
		t.Fatalf("expected 4 windows (5h, 7d, extra credits, overage), got %+v", ws)
	}

	// Passive rate_limit_event fallback when /usage command fails.
	st := openTestStore(t)
	claudeDir := t.TempDir()
	_ = os.WriteFile(filepath.Join(claudeDir, ".claude.json"), []byte(`{"oauthAccount":{"emailAddress":"c@example.com"}}`), 0o600)
	emptyDir := t.TempDir()

	qs := NewQuotaService(st)
	qs.claudeHomeFn = func() string { return claudeDir }
	qs.codexHomeFn = func() string { return emptyDir }
	qs.piAgentDirFn = func() string { return emptyDir }
	qs.kimiHomeFn = func() string { return emptyDir }
	qs.dshHomeFn = func() string { return emptyDir }
	qs.devinCredPathFn = func() string { return filepath.Join(emptyDir, "missing.toml") }
	qs.grokHomeFn = func() string { return emptyDir }
	qs.geminiHomeFn = func() string { return emptyDir }
	qs.envLookupFn = func(string) string { return "" }
	qs.lookPathFn = func(file string) (string, error) {
		if file == "claude" {
			return "/usr/local/bin/claude", nil
		}
		return "", os.ErrNotExist
	}
	qs.runCmdFn = func(ctx context.Context, dir string, env []string, name string, args ...string) ([]byte, []byte, error) {
		return nil, []byte("429 temporary limit"), os.ErrDeadlineExceeded
	}

	qs.ObserveClaudeRateLimit(clowderruntime.ClaudeRateLimitInfo{
		RateLimitType: "five_hour",
		Utilization:   0.48,
		ResetsAt:      now.Add(2 * time.Hour).Unix(),
		Status:        "allowed",
	})

	resp := qs.GetQuotas(context.Background(), true, "claude", 7)
	if len(resp.Cards) != 1 || resp.Cards[0].Error != "" || len(resp.Cards[0].Windows) != 1 || resp.Cards[0].Windows[0].UsedPercent != 48 {
		t.Fatalf("expected passive claude fallback card at 48%%, got %+v", resp.Cards)
	}
}

func TestDevinGetUserStatusQuotaProbe(t *testing.T) {
	st := openTestStore(t)
	ctx := context.Background()

	futureDaily := time.Now().Add(3 * time.Hour).Unix()
	futureWeekly := time.Now().Add(96 * time.Hour).Unix()
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/exa.seat_management_pb.SeatManagementService/GetUserStatus" {
			http.NotFound(w, r)
			return
		}
		var req struct {
			Metadata struct {
				APIKey string `json:"apiKey"`
			} `json:"metadata"`
		}
		_ = json.NewDecoder(r.Body).Decode(&req)
		if req.Metadata.APIKey == "devin-session-token$expired" {
			w.WriteHeader(http.StatusUnauthorized)
			_, _ = w.Write([]byte(`{"code":"unauthenticated","message":"Invalid token"}`))
			return
		}
		_ = json.NewEncoder(w).Encode(map[string]any{
			"userStatus": map[string]any{
				"email":      "devin-pro@example.com",
				"teamStatus": "USER_TEAM_STATUS_APPROVED",
				"teamsTier":  "TEAMS_TIER_DEVIN_PRO",
				"planStatus": map[string]any{
					"planInfo": map[string]any{
						"teamsTier":       "TEAMS_TIER_DEVIN_PRO",
						"planName":        "Pro",
						"billingStrategy": "BILLING_STRATEGY_QUOTA",
					},
					"planEnd":                     "2027-01-05T08:36:03Z",
					"dailyQuotaRemainingPercent":  75,
					"weeklyQuotaRemainingPercent": 54,
					"dailyQuotaResetAtUnix":       futureDaily,
					"weeklyQuotaResetAtUnix":      futureWeekly,
				},
			},
		})
	}))
	defer srv.Close()

	devinCred := filepath.Join(t.TempDir(), "credentials.toml")
	_ = os.WriteFile(devinCred, []byte("windsurf_api_key = \"devin-session-token$valid\"\napi_server_url = \""+srv.URL+"\"\n"), 0o600)

	emptyDir := t.TempDir()
	qs := NewQuotaService(st)
	qs.codexHomeFn = func() string { return emptyDir }
	qs.claudeHomeFn = func() string { return emptyDir }
	qs.piAgentDirFn = func() string { return emptyDir }
	qs.kimiHomeFn = func() string { return emptyDir }
	qs.dshHomeFn = func() string { return emptyDir }
	qs.grokHomeFn = func() string { return emptyDir }
	qs.geminiHomeFn = func() string { return emptyDir }
	qs.devinCredPathFn = func() string { return devinCred }
	qs.envLookupFn = func(string) string { return "" }
	qs.lookPathFn = func(string) (string, error) { return "", os.ErrNotExist }

	resp := qs.GetQuotas(ctx, true, "devin", 7)
	if len(resp.Cards) != 1 {
		t.Fatalf("expected 1 devin card, got %+v", resp.Cards)
	}
	c := resp.Cards[0]
	if c.Error != "" || c.Account != "devin-pro@example.com" || c.Plan != "Devin Pro" || c.Until == nil {
		t.Fatalf("unexpected devin card header: %+v", c)
	}
	if len(c.Windows) != 2 || c.Windows[0].Name != "1 天" || c.Windows[0].UsedPercent != 25 || c.Windows[1].Name != "7 天" || c.Windows[1].UsedPercent != 46 {
		t.Fatalf("unexpected devin quota windows: %+v", c.Windows)
	}
	if c.Windows[0].ResetsAt == nil || c.Windows[1].ResetsAt == nil {
		t.Fatalf("expected reset timestamps on devin windows: %+v", c.Windows)
	}

	// Revoked/expired token should surface a clear re-login error card.
	_ = os.WriteFile(devinCred, []byte("windsurf_api_key = \"devin-session-token$expired\"\napi_server_url = \""+srv.URL+"\"\n"), 0o600)
	resp2 := qs.GetQuotas(ctx, true, "devin", 7)
	if len(resp2.Cards) != 1 || resp2.Cards[0].Error == "" {
		t.Fatalf("expected expired devin error card, got %+v", resp2.Cards)
	}
}

func isolateQuotaServiceForTest(t *testing.T, st *store.Store) *QuotaService {
	t.Helper()
	emptyDir := t.TempDir()
	qs := NewQuotaService(st)
	t.Cleanup(qs.Close)
	qs.codexHomeFn = func() string { return emptyDir }
	qs.claudeHomeFn = func() string { return emptyDir }
	qs.piAgentDirFn = func() string { return emptyDir }
	qs.kimiHomeFn = func() string { return emptyDir }
	qs.dshHomeFn = func() string { return emptyDir }
	qs.devinCredPathFn = func() string { return filepath.Join(emptyDir, "missing.toml") }
	qs.grokHomeFn = func() string { return emptyDir }
	qs.geminiHomeFn = func() string { return emptyDir }
	qs.envLookupFn = func(string) string { return "" }
	qs.lookPathFn = func(file string) (string, error) { return "", os.ErrNotExist }
	return qs
}

func TestQuotaPersistentCacheAndStaleWhileRevalidate(t *testing.T) {
	st := openTestStore(t)
	ctx := context.Background()

	var usedPct atomic.Int64
	usedPct.Store(20)
	var hits atomic.Int64
	var delayMs atomic.Int64

	futureReset := time.Now().Add(4 * time.Hour).Unix()
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hits.Add(1)
		if d := delayMs.Load(); d > 0 {
			time.Sleep(time.Duration(d) * time.Millisecond)
		}
		_ = json.NewEncoder(w).Encode(map[string]any{
			"plan_type": "plus",
			"rate_limit": map[string]any{
				"primary_window": map[string]any{
					"used_percent":         float64(usedPct.Load()),
					"limit_window_seconds": 18000,
					"reset_at":             futureReset,
				},
			},
		})
	}))
	defer srv.Close()

	codexDir := t.TempDir()
	authBytes, _ := json.Marshal(map[string]any{
		"auth_mode": "chatgpt",
		"tokens": map[string]any{
			"access_token": "tok-1",
			"account_id":   "acct-1",
		},
	})
	_ = os.WriteFile(filepath.Join(codexDir, "auth.json"), authBytes, 0o600)

	// 1. Initial populate persists into SQLite.
	qs1 := isolateQuotaServiceForTest(t, st)
	qs1.codexBaseURL = srv.URL
	qs1.codexHomeFn = func() string { return codexDir }

	resp1 := qs1.GetQuotas(ctx, false, "", 0)
	if len(resp1.Cards) != 1 || resp1.Cards[0].Windows[0].UsedPercent != 20 {
		t.Fatalf("unexpected initial quotas: %+v", resp1)
	}
	if hits.Load() != 1 {
		t.Fatalf("expected 1 probe hit on cold start, got %d", hits.Load())
	}

	// 2. Simulate restart: a brand-new QuotaService loads the persisted snapshot from SQLite
	// and serves it immediately without issuing any network call while within TTL.
	qs2 := isolateQuotaServiceForTest(t, st)
	qs2.codexBaseURL = srv.URL
	qs2.codexHomeFn = func() string { return codexDir }

	resp2 := qs2.GetQuotas(ctx, false, "", 0)
	if len(resp2.Cards) != 1 || resp2.Cards[0].Windows[0].UsedPercent != 20 || resp2.Refreshing {
		t.Fatalf("expected immediate fresh persisted cache after restart, got %+v", resp2)
	}
	if hits.Load() != 1 {
		t.Fatalf("expected zero network probes when persisted cache is still fresh, got %d", hits.Load())
	}

	// 3. Expire cache and verify stale-while-revalidate returns cached 20% immediately
	// while refreshing to 65% in the background and firing onUpdated.
	usedPct.Store(65)
	delayMs.Store(40)
	updatedCh := make(chan QuotasResponse, 4)
	qs2.SetOnUpdated(func(r QuotasResponse) {
		updatedCh <- r
	})
	qs2.mu.Lock()
	staleAt := time.Now().UTC().Add(-10 * time.Minute)
	qs2.cachedAt["codex"] = staleAt
	qs2.lastSweepAt = staleAt
	qs2.mu.Unlock()

	swrStart := time.Now()
	resp3 := qs2.GetQuotas(ctx, false, "", 0)
	if time.Since(swrStart) >= 35*time.Millisecond {
		t.Fatalf("stale-while-revalidate blocked for %v instead of returning cached cards immediately", time.Since(swrStart))
	}
	if len(resp3.Cards) != 1 || resp3.Cards[0].Windows[0].UsedPercent != 20 || !resp3.Refreshing {
		t.Fatalf("expected stale cached 20%% with Refreshing=true, got %+v", resp3)
	}

	select {
	case pushed := <-updatedCh:
		if pushed.Refreshing {
			t.Fatalf("expected pushed SSE snapshot to have Refreshing=false, got %+v", pushed)
		}
		if len(pushed.Cards) != 1 || pushed.Cards[0].Windows[0].UsedPercent != 65 {
			t.Fatalf("expected background refresh to push updated 65%%, got %+v", pushed)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for background SWR update notification")
	}

	// 4. Removing local credentials clears the obsolete card on next refresh.
	delayMs.Store(0)
	_ = os.Remove(filepath.Join(codexDir, "auth.json"))
	resp4 := qs2.GetQuotas(ctx, true, "", 0)
	if len(resp4.Cards) != 0 {
		t.Fatalf("expected logged-out provider card to be removed, got %+v", resp4)
	}
}

func TestQuotaBackgroundRefreshLoopAndSingleflight(t *testing.T) {
	st := openTestStore(t)

	var hits atomic.Int64
	var inProbe atomic.Int32
	var maxConcurrent atomic.Int32
	futureReset := time.Now().Add(4 * time.Hour).Unix()

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		cur := inProbe.Add(1)
		defer inProbe.Add(-1)
		for {
			prev := maxConcurrent.Load()
			if cur <= prev || maxConcurrent.CompareAndSwap(prev, cur) {
				break
			}
		}
		select {
		case <-time.After(25 * time.Millisecond):
		case <-r.Context().Done():
			return
		}
		n := hits.Add(1)
		_ = json.NewEncoder(w).Encode(map[string]any{
			"plan_type": "plus",
			"rate_limit": map[string]any{
				"primary_window": map[string]any{
					"used_percent":         float64(10 + n*5),
					"limit_window_seconds": 18000,
					"reset_at":             futureReset,
				},
			},
		})
	}))
	defer srv.Close()

	codexDir := t.TempDir()
	authBytes, _ := json.Marshal(map[string]any{
		"auth_mode": "chatgpt",
		"tokens": map[string]any{
			"access_token": "tok-1",
			"account_id":   "acct-1",
		},
	})
	_ = os.WriteFile(filepath.Join(codexDir, "auth.json"), authBytes, 0o600)

	qs := isolateQuotaServiceForTest(t, st)
	qs.codexBaseURL = srv.URL
	qs.codexHomeFn = func() string { return codexDir }
	qs.ttl = 20 * time.Millisecond
	qs.bgInitDelay = 10 * time.Millisecond
	qs.bgInterval = 30 * time.Millisecond

	// Verify concurrent forced refreshes deduplicate into a single probe.
	var wg sync.WaitGroup
	for i := 0; i < 4; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			r := qs.GetQuotas(context.Background(), true, "codex", 0)
			if len(r.Cards) != 1 {
				t.Errorf("expected 1 card from concurrent refresh, got %+v", r)
			}
		}()
	}
	wg.Wait()
	if maxConcurrent.Load() > 1 {
		t.Fatalf("expected singleflight deduplication (max concurrency 1), got %d", maxConcurrent.Load())
	}

	// Start periodic background refresh and confirm it advances automatically without UI reads.
	beforeBg := hits.Load()
	pushedCh := make(chan QuotasResponse, 16)
	qs.SetOnUpdated(func(r QuotasResponse) {
		select {
		case pushedCh <- r:
		default:
		}
	})
	qs.StartBackgroundRefresh()

	gotUpdate := false
	deadline := time.After(3 * time.Second)
	for !gotUpdate {
		select {
		case r := <-pushedCh:
			if len(r.Cards) == 1 && hits.Load() >= beforeBg+2 {
				gotUpdate = true
			}
		case <-deadline:
			t.Fatalf("expected background refresh loop to run periodically (before=%d now=%d)", beforeBg, hits.Load())
		}
	}

	qs.StopBackgroundRefresh()
	afterStop := hits.Load()
	time.Sleep(80 * time.Millisecond)
	if hits.Load() != afterStop {
		t.Fatalf("expected no probes after StopBackgroundRefresh (stopped=%d now=%d)", afterStop, hits.Load())
	}
}

func TestPricerTupleLookupCustomPriorityAndCatalogFallback(t *testing.T) {
	catalog := NewPricer(nil)
	bare, ok := catalog.Lookup("deepseek-v4-flash")
	if !ok || bare.Input <= 0 || bare.Output <= 0 {
		t.Fatalf("bundled deepseek-v4-flash price missing: %+v", bare)
	}
	for _, key := range []string{`["deepseek-official","deepseek-v4-flash"]`, "deepseek-official/deepseek-v4-flash"} {
		if got, ok := catalog.Lookup(key); !ok || got != bare {
			t.Fatalf("Lookup(%q) = %+v ok=%v, want bundled %+v", key, got, ok, bare)
		}
	}
	provider := ModelPrice{Input: 1, Output: 2, CacheRead: 0.5, CacheWrite: 0.25}
	custom := NewPricer(map[string]ModelPrice{
		"deepseek-official/deepseek-v4-flash": provider,
		"deepseek-v4-flash":                   {Input: 9, Output: 9},
	})
	provider.Source = "custom"
	if got, ok := custom.Lookup(`["deepseek-official","deepseek-v4-flash"]`); !ok || got != provider {
		t.Fatalf("provider custom tuple price = %+v ok=%v, want %+v", got, ok, provider)
	}
	if got, ok := custom.Lookup(`["deepseek-account","deepseek-v4-flash"]`); !ok || got.Input != 9 || got.Output != 9 {
		t.Fatalf("bare custom fallback = %+v ok=%v", got, ok)
	}
}

func TestTupleUsagePricingDisplayAndFilters(t *testing.T) {
	const tuple = `["deepseek-official","deepseek-v4-flash"]`
	custom := map[string]ModelPrice{"deepseek-official/deepseek-v4-flash": {Input: 1, Output: 2, CacheRead: 0.5, CacheWrite: 0.25}}
	usage := &store.Usage{Model: tuple, Adapter: "deepseek", InputTokens: 1_000_000, OutputTokens: 500_000, CacheReadTokens: 1_000_000, CacheWriteTokens: 1_000_000}
	enriched := enrichRows([]store.UsageCallRow{{AgentModel: tuple, Usage: usage}}, NewPricer(custom))
	if len(enriched) != 1 || enriched[0].model != "deepseek-v4-flash" || enriched[0].priceSource != "custom" || enriched[0].costUSD != 2.75 {
		t.Fatalf("enrichRows tuple = %+v", enriched)
	}

	st := openTestStore(t)
	ctx := t.Context()
	ag, err := st.CreateAgent(ctx, store.Agent{Name: "dsh-cat", DisplayName: "DSH Cat", Adapter: "deepseek", Model: tuple, Available: true})
	if err != nil {
		t.Fatal(err)
	}
	topic, err := st.CreateTopic(ctx, store.Topic{Title: "tuple usage"}, nil)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := SaveSettings(ctx, st, Settings{Currency: "USD", CustomPrices: custom}); err != nil {
		t.Fatal(err)
	}
	msg, err := st.CreateMessage(ctx, store.Message{TopicID: topic.ID, SenderType: store.SenderAgent, SenderName: ag.DisplayName, AgentID: ag.ID, Content: "tuple", Status: store.StatusComplete, Usage: usage})
	if err != nil {
		t.Fatal(err)
	}
	now := msg.CreatedAt.Add(time.Minute)

	sum, err := BuildSummary(ctx, st, "7d", "", "", time.UTC, now)
	if err != nil {
		t.Fatal(err)
	}
	if len(sum.UnpricedModels) != 0 || sum.Totals.CostUSD != 2.75 || len(sum.ByModel) != 1 || sum.ByModel[0].Model != "deepseek-v4-flash" || sum.ByModel[0].PriceSource != "custom" || sum.ByModel[0].Totals.CostUSD != 2.75 {
		t.Fatalf("summary tuple = %+v", sum)
	}
	led, err := BuildLedger(ctx, st, "7d", "", "", Filter{Model: "deepseek-v4-flash", Loc: time.UTC}, 0, 20, now)
	if err != nil {
		t.Fatal(err)
	}
	if led.TotalRows != 1 || len(led.Rows) != 1 || led.Rows[0].Model != "deepseek-v4-flash" || led.Rows[0].PriceSource != "custom" || led.Rows[0].CostUSD != 2.75 || len(led.Models) != 1 || led.Models[0].ID != "deepseek-v4-flash" || len(led.Series) != 1 || led.Series[0].Key != "deepseek-v4-flash" {
		t.Fatalf("ledger tuple = %+v", led)
	}
	if filtered, err := BuildLedger(ctx, st, "7d", "", "", Filter{Query: "deepseek-v4-flash", Loc: time.UTC}, 0, 20, now); err != nil || filtered.TotalRows != 1 {
		t.Fatalf("query filter = %+v err=%v", filtered, err)
	}
}

func TestAgyPlanProbeFallbackAndGracefulFailure(t *testing.T) {
	ctx := context.Background()
	now := time.Now().UTC()
	resetISO := now.Add(2 * time.Hour).Format(time.RFC3339)

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/v1internal:loadCodeAssist" {
			http.NotFound(w, r)
			return
		}
		switch r.Header.Get("Authorization") {
		case "Bearer free-file-tok":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"currentTier": map[string]any{"id": "free-tier", "name": "Antigravity"},
			})
		default:
			w.WriteHeader(http.StatusUnauthorized)
		}
	}))
	defer srv.Close()

	tokDir := t.TempDir()
	tokPath := filepath.Join(tokDir, "antigravity-oauth-token")
	if err := os.WriteFile(tokPath, []byte(`{"id_token_email":"free@example.com","token":{"access_token":"free-file-tok"}}`), 0o600); err != nil {
		t.Fatal(err)
	}

	qs := NewQuotaService(nil)
	qs.httpClient = srv.Client()
	qs.agyCodeAssistBaseURL = srv.URL
	qs.agyTokenPathFn = func() string { return tokPath }
	t.Setenv("AGY_CLI_DISABLE_AUTO_UPDATE", "1")
	qs.lookPathFn = func(file string) (string, error) { return "/usr/local/bin/" + file, nil }
	qs.runCmdFn = func(ctx context.Context, dir string, env []string, name string, args ...string) ([]byte, []byte, error) {
		if !slices.Contains(env, "AGY_CLI_DISABLE_AUTO_UPDATE=true") {
			t.Errorf("%v: missing update override", args)
		}
		if len(args) >= 2 && args[0] == "login" && args[1] == "--status" {
			return []byte("Signed in as free@example.com (Google OAuth).\n"), nil, nil
		}
		return []byte(`{"status":"SUCCESS","command":{"name":"usage","data":{"groups":[{"name":"Gemini Models","buckets":[{"window":"5h","remaining_fraction":0.8,"reset_time":"` + resetISO + `"}]}]}}}`), nil, nil
	}

	// 1. Plaintext file fallback resolves free-tier -> "Free".
	card, ok := qs.probeAgy(ctx, now)
	if !ok || card.Error != "" || card.Plan != "Free" || len(card.Windows) != 1 {
		t.Fatalf("expected Free plan via file fallback, got ok=%v card=%+v", ok, card)
	}

	// 2. When loadCodeAssist returns 401, plan is left empty and quota windows remain intact.
	qs.SetAntigravityAuthProvider(func(context.Context) []byte {
		return []byte(`{"id_token_email":"free@example.com","token":{"access_token":"expired-tok"}}`)
	})
	card2, ok := qs.probeAgy(ctx, now)
	if !ok || card2.Error != "" || card2.Plan != "" || len(card2.Windows) != 1 {
		t.Fatalf("expected graceful empty plan on 401, got ok=%v card=%+v", ok, card2)
	}
}
