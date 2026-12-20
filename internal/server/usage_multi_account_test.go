package server

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"sync"
	"sync/atomic"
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

func TestQuotaSnapshotIncludesSecondaryAccountsAcrossHarnesses(t *testing.T) {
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

	enriched := s.quotas.Snapshot(ctx, 0)
	// The OS credential store may also contain unrelated adapters.
	var imported []usage.QuotaCard
	for _, card := range enriched.Cards {
		if card.Provider == "codex" || card.Provider == "agy" {
			imported = append(imported, card)
		}
	}
	enriched.Cards = imported
	if len(enriched.Cards) != 4 {
		t.Fatalf("unexpected account cards: %+v", enriched.Cards)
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
	req := httptest.NewRequest(http.MethodGet, "/api/v1/usage/quotas?days=0&provider=codex", nil)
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

func TestAccountQuotaSharedAcrossEndpoints(t *testing.T) {
	tmp := t.TempDir()
	for _, key := range []string{"HOME", "USERPROFILE", "CODEX_HOME", "CLAUDE_CONFIG_DIR", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "CLOWDER_HOST_HOME"} {
		t.Setenv(key, tmp)
	}
	ctx := context.Background()
	var calls atomic.Int32
	var expired atomic.Bool
	started := make(chan struct{})
	release := make(chan struct{})
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if calls.Add(1) == 1 {
			close(started)
			<-release
		}
		w.WriteHeader(http.StatusOK)
	}))
	defer upstream.Close()
	const adapter = "quota-test"
	const id = "quota-test-user"
	runtime.RegisterPluginSpecs([]runtime.AdapterSpec{{ID: adapter}})
	defer runtime.RegisterPluginSpecs(nil)
	driver := accounts.NewPluginDriver(accounts.PluginDriverConfig{ID: adapter, AccountKind: "account", SupportsQuota: true, SupportsAutoSwitch: true,
		ReadLiveHook: func(context.Context, string) ([]accounts.Account, string, bool) {
			return []accounts.Account{{ID: id, User: "user", Auth: json.RawMessage("{}")}}, id, true
		},
		ProbeQuotaHook: func(ctx context.Context, acc accounts.Account, active bool, now time.Time) (accounts.AccountQuota, bool, bool) {
			req, _ := http.NewRequestWithContext(ctx, "GET", upstream.URL, nil)
			resp, err := upstream.Client().Do(req)
			if err != nil {
				return accounts.AccountQuota{Error: err.Error()}, false, true
			}
			defer resp.Body.Close()
			reset := now.Add(time.Hour)
			if expired.Load() {
				return accounts.AccountQuota{ReadAt: &now, Error: "unauthorized", Windows: []accounts.QuotaWindow{{Name: "weekly", UsedPercent: 37, ResetsAt: &reset}}}, true, true
			}
			return accounts.AccountQuota{ReadAt: &now, Windows: []accounts.QuotaWindow{{Name: "weekly", UsedPercent: 37, ResetsAt: &reset}}}, false, true
		}})
	accounts.RegisterPluginDrivers([]accounts.AccountDriver{driver})
	defer accounts.RegisterPluginDrivers(nil)
	mgr := accounts.NewManager(filepath.Join(tmp, "accounts.json"))
	cold := mgr.Snapshot()
	found := false
	for _, a := range cold.Accounts {
		if a.ID == id && a.Active {
			found = true
		}
	}
	if !found {
		t.Fatal("first snapshot missing active account")
	}
	if _, err := mgr.SetAutoSwitch(adapter, true); err != nil {
		t.Fatal(err)
	}
	st, err := store.Open(":memory:")
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()
	reg := runtime.NewDefaultRegistry()
	eng := engine.New(st, reg)
	s := New(st, eng, reg)
	defer s.Close()
	s.SetAccountsManager(mgr)
	events, stop := eng.Broker().Subscribe(engine.GlobalTopicKey)
	defer stop()
	var wg sync.WaitGroup
	leader, stopLeader := context.WithCancel(ctx)
	defer stopLeader()
	wg.Go(func() { s.quotas.GetQuotas(leader, true, adapter, 1) })
	select {
	case <-started:
	case <-time.After(5 * time.Second):
		close(release)
		t.Fatal("account probe did not reach upstream")
	}
	stopLeader()
	wg.Go(func() { mgr.MaybeAutoSwitchForModel(ctx, adapter, "", false) })
	// A cancelled waiter must leave the original request alive.
	waiter, cancel := context.WithTimeout(ctx, time.Second)
	_, waitErr := mgr.ProbeQuota(waiter, id)
	cancel()
	if !errors.Is(waitErr, context.DeadlineExceeded) {
		t.Errorf("waiting probe: %v", waitErr)
	}
	close(release)
	wg.Wait()
	select {
	case event := <-events:
		if event.Type != "usage_quotas_updated" {
			t.Errorf("unexpected event: %s", event.Type)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("missing quota update")
	}
	get := func(path string, dst any) {
		w := httptest.NewRecorder()
		s.Handler().ServeHTTP(w, httptest.NewRequest("GET", "/api/v1/"+path, nil))
		if w.Code != 200 || json.Unmarshal(w.Body.Bytes(), dst) != nil {
			t.Fatal(w.Body.String())
		}
	}
	var snap accounts.ListSnapshot
	get("accounts?snapshot=1", &snap)
	var quotas usage.QuotasResponse
	get("usage/quotas?provider="+adapter+"&days=1", &quotas)
	var q *accounts.AccountQuota
	for _, a := range snap.Accounts {
		if a.ID == id {
			q = a.Quota
		}
	}
	if q == nil || len(q.Windows) != 1 || len(quotas.Cards) != 1 || len(quotas.Cards[0].Windows) != 1 {
		t.Fatalf("missing shared reading: %+v %+v", q, quotas)
	}
	card := quotas.Cards[0]
	win := card.Windows[0]
	if card.AccountID != id || !q.ReadAt.Equal(*card.ReadAt) || win.UsedPercent != q.Windows[0].UsedPercent || !win.ResetsAt.Equal(*q.Windows[0].ResetsAt) || len(win.History) == 0 {
		t.Fatalf("inconsistent reading or missing history: %+v %+v", q, card)
	}
	if calls.Load() != 1 {
		t.Fatalf("upstream requests: %d", calls.Load())
	}
	w := httptest.NewRecorder()
	s.Handler().ServeHTTP(w, httptest.NewRequest("POST", "/api/v1/accounts/"+id+"/refresh", nil))
	if w.Code != 200 {
		t.Fatal(w.Body.String())
	}
	quotas = usage.QuotasResponse{}
	get("usage/quotas?provider="+adapter, &quotas)
	if len(quotas.Cards) != 1 || !quotas.Cards[0].ReadAt.After(*card.ReadAt) || calls.Load() != 2 {
		t.Fatalf("manual refresh did not propagate: %+v, requests=%d", quotas, calls.Load())
	}

	expired.Store(true)
	w = httptest.NewRecorder()
	s.Handler().ServeHTTP(w, httptest.NewRequest("POST", "/api/v1/accounts/"+id+"/refresh", nil))
	if w.Code != 200 {
		t.Fatal(w.Body.String())
	}
	quotas = usage.QuotasResponse{}
	get("usage/quotas?provider="+adapter, &quotas)
	if len(quotas.Cards) != 1 || !quotas.Cards[0].Lapsed || len(quotas.Cards[0].Windows) == 0 {
		t.Fatalf("missing lapsed state with cached windows: %+v", quotas)
	}
}
