package server

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"testing"

	"github.com/meow-club/clowder-ai-air/internal/accounts"
	"github.com/meow-club/clowder-ai-air/internal/engine"
	"github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

func TestReadyAdaptersFromHarnesses(t *testing.T) {
	t.Parallel()
	detected := []runtime.DetectedHarness{
		{ID: "codex", Installed: true, AuthStatus: runtime.AuthStateUnknown},
		{ID: "deepseek", Installed: true, AuthStatus: runtime.AuthStateLoggedOut},
		{ID: "claude", Installed: true, AuthStatus: runtime.AuthStateLoggedIn, CompatStatus: runtime.CompatStatusCompatible},
		{ID: "grok", Installed: false, AuthStatus: runtime.AuthStateLoggedIn},
		{ID: "gemini", Installed: true, AuthStatus: runtime.AuthStateLoggedIn, CompatStatus: runtime.CompatStatusOutdated},
		{ID: "kimi", Installed: true, AuthStatus: runtime.AuthStateLoggedIn, CompatStatus: runtime.CompatStatusIncompatible},
		{ID: "devin", Installed: true, AuthStatus: runtime.AuthStateLoggedIn, CompatStatus: runtime.CompatStatusUnknown},
		{ID: "pi", Installed: true, AuthStatus: runtime.AuthStateUnknown},
	}
	got := readyAdaptersFromHarnesses(detected)
	// Auto-provisioning only accepts explicitly confirmed compatible + logged_in adapters.
	// Unknown compatibility, unknown auth, logged_out, outdated, and incompatible are excluded.
	want := []string{"claude"}
	if len(got) != len(want) {
		t.Fatalf("expected %v, got %v", want, got)
	}
	for i := range want {
		if got[i] != want[i] {
			t.Fatalf("expected %v, got %v", want, got)
		}
	}
}

func TestPreserveCachedLiveModelsChecksPathVersionAndCompat(t *testing.T) {
	t.Parallel()
	cached := []runtime.DetectedHarness{
		{ID: "claude", Installed: true, Path: "/bin/claude", Version: "v2.1.41", ModelsSource: "live", Models: []string{"m-old"}},
		{ID: "codex", Installed: true, Path: "/bin/codex", Version: "v0.100.0", ModelsSource: "live", Models: []string{"gpt-old"}},
		{ID: "gemini", Installed: true, Path: "/bin/gemini", Version: "v0.55.0", ModelsSource: "live", Models: []string{"gem-old"}},
	}
	detected := []runtime.DetectedHarness{
		// Same path/version, compatible -> inherit.
		{ID: "claude", Installed: true, Path: "/bin/claude", Version: "v2.1.41", ModelsSource: "fallback", CompatStatus: runtime.CompatStatusUnknown},
		// Version changed -> do NOT inherit.
		{ID: "codex", Installed: true, Path: "/bin/codex", Version: "v0.179.0", ModelsSource: "fallback", CompatStatus: runtime.CompatStatusUnknown},
		// Marked outdated -> do NOT inherit.
		{ID: "gemini", Installed: true, Path: "/bin/gemini", Version: "v0.55.0", ModelsSource: "fallback", CompatStatus: runtime.CompatStatusOutdated},
	}
	preserveCachedLiveModels(detected, cached)
	if detected[0].ModelsSource != "live" || len(detected[0].Models) != 1 || detected[0].Models[0] != "m-old" {
		t.Fatalf("expected claude to inherit live models when path/version match, got %+v", detected[0])
	}
	if detected[1].ModelsSource != "fallback" {
		t.Fatalf("expected codex NOT to inherit live models after version change, got %+v", detected[1])
	}
	if detected[2].ModelsSource != "fallback" {
		t.Fatalf("expected gemini NOT to inherit live models when outdated, got %+v", detected[2])
	}
}

func TestEvaluateSingleAgentReadinessOutdatedBeforeAccountBinding(t *testing.T) {
	t.Parallel()
	srv := &Server{}
	harnessMap := map[string]runtime.DetectedHarness{
		"claude": {
			ID:           "claude",
			Installed:    true,
			Version:      "v1.0.0",
			MinVersion:   "2.1.41",
			CompatStatus: runtime.CompatStatusOutdated,
		},
		"codex": {
			ID:           "codex",
			Installed:    true,
			CompatStatus: runtime.CompatStatusUnknown,
		},
	}
	outdatedAgent := srv.evaluateSingleAgentReadiness(
		store.Agent{ID: "a1", Adapter: "claude", AccountID: "acct-explicit"},
		"zh-CN",
		harnessMap,
		nil,
	)
	if !outdatedAgent.RuntimeUnavailable || outdatedAgent.RuntimeUnavailableKind != "outdated_cli" {
		t.Fatalf("expected outdated_cli even with explicit AccountID, got %+v", outdatedAgent)
	}
	unknownAgent := srv.evaluateSingleAgentReadiness(
		store.Agent{ID: "a2", Adapter: "codex"},
		"zh-CN",
		harnessMap,
		nil,
	)
	if unknownAgent.RuntimeUnavailable {
		t.Fatalf("expected unknown compatStatus to remain callable, got %+v", unknownAgent)
	}
}

func TestSyncDetectedAgentsReturnsCreatedOnBlankInstall(t *testing.T) {
	isolateAccountsTestEnv(t)
	st, err := store.Open(filepath.Join(t.TempDir(), "sync-created.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()

	reg := runtime.NewDefaultRegistry()
	eng := engine.New(st, reg)
	srv := New(st, eng, reg)
	defer srv.Close()

	srv.detectHarnessesFn = func(_ context.Context) []runtime.DetectedHarness {
		return []runtime.DetectedHarness{
			{
				ID:           "claude",
				Installed:    true,
				Path:         "/usr/local/bin/claude",
				Version:      "v2.1.353",
				CompatStatus: runtime.CompatStatusCompatible,
				AuthStatus:   runtime.AuthStateLoggedIn,
			},
		}
	}

	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	resp, err := http.Post(ts.URL+"/api/v1/agents/sync-detected", "application/json", bytes.NewReader([]byte(`{}`)))
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("expected 200, got %d", resp.StatusCode)
	}
	var out struct {
		Created       []store.Agent `json:"created"`
		Agents        []store.Agent `json:"agents"`
		ReadyAdapters []string      `json:"readyAdapters"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&out); err != nil {
		t.Fatal(err)
	}
	if len(out.Created) != 1 || out.Created[0].Adapter != "claude" {
		t.Fatalf("expected 1 created claude agent on first blank-install rescan, got %+v", out)
	}
	if len(out.Agents) != 1 || len(out.ReadyAdapters) != 1 || out.ReadyAdapters[0] != "claude" {
		t.Fatalf("unexpected agents/readyAdapters: %+v", out)
	}
}

func TestOnboardingAutoProvisionLifecycle(t *testing.T) {
	isolateAccountsTestEnv(t)
	ctx := context.Background()

	t.Run("blank install auto-provisions once on valid token account", func(t *testing.T) {
		st, err := store.Open(filepath.Join(t.TempDir(), "blank.db"))
		if err != nil {
			t.Fatal(err)
		}
		defer st.Close()

		reg := runtime.NewDefaultRegistry()
		eng := engine.New(st, reg)
		srv := New(st, eng, reg)
		defer srv.Close()

		acctMgr := accounts.NewManager(filepath.Join(t.TempDir(), "accounts.json"))
		srv.SetAccountsManager(acctMgr)
		srv.harnessesMu.Lock()
		srv.harnessesCache = []runtime.DetectedHarness{
			{ID: "deepseek", Installed: true, AuthStatus: runtime.AuthStateLoggedOut, CompatStatus: runtime.CompatStatusCompatible},
		}
		srv.harnessesMu.Unlock()

		ts := httptest.NewServer(srv.Handler())
		defer ts.Close()

		body, _ := json.Marshal(map[string]string{
			"adapter": accounts.AdapterDeepSeek,
			"token":   "sk-test-dsh-valid-12345",
			"alias":   "DSH Test",
		})
		resp, err := http.Post(ts.URL+"/api/v1/accounts/token", "application/json", bytes.NewReader(body))
		if err != nil {
			t.Fatal(err)
		}
		var createdResp struct {
			Account struct {
				ID string `json:"id"`
			} `json:"account"`
		}
		if err := json.NewDecoder(resp.Body).Decode(&createdResp); err != nil {
			_ = resp.Body.Close()
			t.Fatal(err)
		}
		_ = resp.Body.Close()
		if resp.StatusCode != http.StatusCreated {
			t.Fatalf("expected 201, got %d", resp.StatusCode)
		}
		if createdResp.Account.ID == "" {
			t.Fatalf("expected created account id, got empty")
		}

		agents, err := st.ListAgents(ctx)
		if err != nil {
			t.Fatal(err)
		}
		if len(agents) != 1 || agents[0].Adapter != "deepseek" {
			t.Fatalf("expected deepseek agent auto-provisioned, got %+v", agents)
		}
		if agents[0].AccountID != createdResp.Account.ID {
			t.Fatalf("expected new agent bound to account %q, got %q", createdResp.Account.ID, agents[0].AccountID)
		}

		resolved, err := srv.listResolvedAgents(ctx)
		if err != nil {
			t.Fatal(err)
		}
		if len(resolved) != 1 || resolved[0].RuntimeUnavailable {
			t.Fatalf("expected resolved agent to be ready after token account binding, got %+v", resolved)
		}

		// User manually deletes all members; adding another account must NOT resurrect them.
		if err := st.DeleteAgent(ctx, agents[0].ID); err != nil {
			t.Fatal(err)
		}
		if n := srv.maybeAutoProvisionForAdapter(ctx, "deepseek"); n != 0 {
			t.Fatalf("expected 0 resurrected agents after manual delete, got %d", n)
		}
		agentsAfter, err := st.ListAgents(ctx)
		if err != nil {
			t.Fatal(err)
		}
		if len(agentsAfter) != 0 {
			t.Fatalf("expected empty team to stay empty, got %+v", agentsAfter)
		}
	})

	t.Run("existing members prevent auto-provision from adding more", func(t *testing.T) {
		st, err := store.Open(filepath.Join(t.TempDir(), "existing.db"))
		if err != nil {
			t.Fatal(err)
		}
		defer st.Close()

		if _, err := st.CreateAgent(ctx, store.Agent{
			ID: "claude", Name: "Claude", DisplayName: "Claude", Adapter: "claude", Available: true,
		}); err != nil {
			t.Fatal(err)
		}

		reg := runtime.NewDefaultRegistry()
		eng := engine.New(st, reg)
		srv := New(st, eng, reg)
		defer srv.Close()

		srv.harnessesMu.Lock()
		srv.harnessesCache = []runtime.DetectedHarness{
			{ID: "claude", Installed: true, AuthStatus: runtime.AuthStateLoggedIn},
			{ID: "codex", Installed: true, AuthStatus: runtime.AuthStateLoggedIn},
		}
		srv.harnessesMu.Unlock()

		if n := srv.maybeAutoProvisionForAdaptersWithAccounts(ctx, []string{"codex"}, nil); n != 0 {
			t.Fatalf("expected 0 created when members already exist, got %d", n)
		}
		agents, err := st.ListAgents(ctx)
		if err != nil {
			t.Fatal(err)
		}
		if len(agents) != 1 || agents[0].ID != "claude" {
			t.Fatalf("expected only existing claude agent, got %+v", agents)
		}
	})

	t.Run("auto-provision preserves logged_in-first adapter order when persisting", func(t *testing.T) {
		st, err := store.Open(filepath.Join(t.TempDir(), "order.db"))
		if err != nil {
			t.Fatal(err)
		}
		defer st.Close()

		created, err := st.AutoProvisionAgents(ctx, []string{"codex", "claude"})
		if err != nil {
			t.Fatal(err)
		}
		if len(created) != 2 || created[0].Adapter != "codex" || created[1].Adapter != "claude" {
			t.Fatalf("expected persisted order [codex claude], got %+v", created)
		}
		listed, err := st.ListAgents(ctx)
		if err != nil {
			t.Fatal(err)
		}
		if len(listed) != 2 || listed[0].Adapter != "codex" || listed[1].Adapter != "claude" {
			t.Fatalf("expected listed order [codex claude], got %+v", listed)
		}
	})

	t.Run("empty rediscover does not provision agents or consume one-shot marker", func(t *testing.T) {
		st, err := store.Open(filepath.Join(t.TempDir(), "empty-rediscover.db"))
		if err != nil {
			t.Fatal(err)
		}
		defer st.Close()

		reg := runtime.NewDefaultRegistry()
		eng := engine.New(st, reg)
		srv := New(st, eng, reg)
		defer srv.Close()

		acctMgr := accounts.NewManager(filepath.Join(t.TempDir(), "accounts.json"))
		srv.SetAccountsManager(acctMgr)
		srv.harnessesMu.Lock()
		srv.harnessesCache = []runtime.DetectedHarness{
			{ID: "deepseek", Installed: true, AuthStatus: runtime.AuthStateLoggedOut, CompatStatus: runtime.CompatStatusCompatible},
		}
		srv.harnessesMu.Unlock()

		ts := httptest.NewServer(srv.Handler())
		defer ts.Close()

		body, _ := json.Marshal(map[string]string{"adapter": accounts.AdapterDeepSeek})
		resp, err := http.Post(ts.URL+"/api/v1/accounts/rediscover", "application/json", bytes.NewReader(body))
		if err != nil {
			t.Fatal(err)
		}
		_ = resp.Body.Close()
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("expected 200, got %d", resp.StatusCode)
		}

		agents, err := st.ListAgents(ctx)
		if err != nil {
			t.Fatal(err)
		}
		if len(agents) != 0 {
			t.Fatalf("expected 0 agents after empty rediscover, got %+v", agents)
		}
		seeded, err := st.GetSetting(ctx, "agents_auto_seeded")
		if err != nil {
			t.Fatal(err)
		}
		if seeded == "1" {
			t.Fatalf("expected agents_auto_seeded to remain unset after empty rediscover")
		}
	})

	t.Run("uninstalled adapter is skipped by auto-provision hook", func(t *testing.T) {
		st, err := store.Open(filepath.Join(t.TempDir(), "uninstalled.db"))
		if err != nil {
			t.Fatal(err)
		}
		defer st.Close()

		reg := runtime.NewDefaultRegistry()
		eng := engine.New(st, reg)
		srv := New(st, eng, reg)
		defer srv.Close()

		srv.harnessesMu.Lock()
		srv.harnessesCache = []runtime.DetectedHarness{
			{ID: "deepseek", Installed: false, AuthStatus: runtime.AuthStateUnknown},
		}
		srv.harnessesMu.Unlock()

		if n := srv.maybeAutoProvisionForAdapter(ctx, "deepseek"); n != 0 {
			t.Fatalf("expected 0 created for uninstalled adapter, got %d", n)
		}
	})
}
