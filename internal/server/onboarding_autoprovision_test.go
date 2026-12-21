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
	detected := []runtime.DetectedHarness{
		{ID: "codex", Installed: true, AuthStatus: runtime.AuthStateUnknown},
		{ID: "deepseek", Installed: true, AuthStatus: runtime.AuthStateLoggedOut},
		{ID: "claude", Installed: true, AuthStatus: runtime.AuthStateLoggedIn},
		{ID: "grok", Installed: false, AuthStatus: runtime.AuthStateLoggedIn},
		{ID: "gemini", Installed: true, AuthStatus: runtime.AuthStateLoggedIn},
		{ID: "pi", Installed: true, AuthStatus: runtime.AuthStateUnknown},
	}
	got := readyAdaptersFromHarnesses(detected)
	want := []string{"claude", "gemini", "codex", "pi"}
	if len(got) != len(want) {
		t.Fatalf("expected %v, got %v", want, got)
	}
	for i := range want {
		if got[i] != want[i] {
			t.Fatalf("expected %v, got %v", want, got)
		}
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
			{ID: "deepseek", Installed: true, AuthStatus: runtime.AuthStateLoggedOut},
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
		_ = resp.Body.Close()
		if resp.StatusCode != http.StatusCreated {
			t.Fatalf("expected 201, got %d", resp.StatusCode)
		}

		agents, err := st.ListAgents(ctx)
		if err != nil {
			t.Fatal(err)
		}
		if len(agents) != 1 || agents[0].Adapter != "deepseek" {
			t.Fatalf("expected deepseek agent auto-provisioned, got %+v", agents)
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

		if n := srv.maybeAutoProvisionForAdapters(ctx, []string{"codex"}); n != 0 {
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
