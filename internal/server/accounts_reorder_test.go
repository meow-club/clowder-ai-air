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

	"github.com/meow-club/clowder-ai-air/internal/accounts"
	"github.com/meow-club/clowder-ai-air/internal/engine"
	"github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

func TestAccountsAndProviderKeyReorderEndpoints(t *testing.T) {
	ctx := context.Background()
	dir := t.TempDir()
	t.Setenv("HOME", dir)
	t.Setenv("USERPROFILE", dir)
	st, err := store.Open(filepath.Join(dir, "clowder.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = st.Close() }()

	reg := runtime.NewDefaultRegistry()
	eng := engine.New(st, reg)
	srv := New(st, eng, reg)
	defer srv.Close()

	vaultPath := filepath.Join(dir, "vault.json")
	seed := accounts.VaultFile{
		Accounts: []accounts.Account{
			{ID: "c1", Adapter: accounts.AdapterCodex, User: "u1", Alias: "One", InPool: true, Auth: json.RawMessage(`{"a":1}`)},
			{ID: "c2", Adapter: accounts.AdapterCodex, User: "u2", Alias: "Two", InPool: true, Auth: json.RawMessage(`{"a":2}`)},
			{ID: "c3", Adapter: accounts.AdapterCodex, User: "u3", Alias: "Three", InPool: true, Auth: json.RawMessage(`{"a":3}`)},
		},
	}
	raw, _ := json.Marshal(seed)
	if err := os.WriteFile(vaultPath, raw, 0o600); err != nil {
		t.Fatal(err)
	}
	mgr := accounts.NewManager(vaultPath)
	srv.SetAccountsManager(mgr)

	// 1. PUT /api/v1/accounts/order -> 200
	req := httptest.NewRequest(http.MethodPut, "/api/v1/accounts/order", bytes.NewBufferString(
		`{"adapter":"codex","ids":["c1","c3","c2"]}`,
	))
	rec := httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("expected 200 reordering accounts, got %d: %s", rec.Code, rec.Body.String())
	}
	var acctResp struct {
		Snapshot accounts.ListSnapshot `json:"snapshot"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &acctResp); err != nil {
		t.Fatal(err)
	}
	var codexIDs []string
	for _, a := range acctResp.Snapshot.Accounts {
		if a.Adapter == accounts.AdapterCodex {
			codexIDs = append(codexIDs, a.ID)
		}
	}
	if len(codexIDs) != 3 || codexIDs[0] != "c1" || codexIDs[1] != "c3" || codexIDs[2] != "c2" {
		t.Fatalf("expected reordered codex accounts [c1,c3,c2], got %v", codexIDs)
	}

	// 2. PUT /api/v1/accounts/order bad JSON / bad adapter -> 400
	for _, body := range []string{`{invalid`, `{"adapter":"nope","ids":["c1"]}`} {
		req = httptest.NewRequest(http.MethodPut, "/api/v1/accounts/order", bytes.NewBufferString(body))
		rec = httptest.NewRecorder()
		srv.Handler().ServeHTTP(rec, req)
		if rec.Code != http.StatusBadRequest {
			t.Fatalf("expected 400 for body %s, got %d", body, rec.Code)
		}
	}

	// 3. Create provider with 3 keys & test PUT /api/v1/accounts/providers/{id}/keys/order
	prov, err := mgr.CreateProvider(ctx, accounts.CreateAPIProviderRequest{
		Preset:   "custom",
		Name:     "TestGW",
		Protocol: accounts.ProviderProtocolOpenAI,
		BaseURL:  "https://gw.example.com/v1",
		APIKey:   "sk-super-secret-111111",
	})
	if err != nil {
		t.Fatal(err)
	}
	prov, err = mgr.AddProviderKey(ctx, prov.ID, accounts.AddAPIProviderKeyRequest{Alias: "k2", APIKey: "sk-super-secret-222222"})
	if err != nil {
		t.Fatal(err)
	}
	prov, err = mgr.AddProviderKey(ctx, prov.ID, accounts.AddAPIProviderKeyRequest{Alias: "k3", APIKey: "sk-super-secret-333333"})
	if err != nil {
		t.Fatal(err)
	}
	k1, k2, k3 := prov.Keys[0].ID, prov.Keys[1].ID, prov.Keys[2].ID

	req = httptest.NewRequest(http.MethodPut, "/api/v1/accounts/providers/"+prov.ID+"/keys/order", bytes.NewBufferString(
		`{"ids":["`+k1+`","`+k3+`","`+k2+`"]}`,
	))
	rec = httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("expected 200 reordering keys, got %d: %s", rec.Code, rec.Body.String())
	}
	if strings.Contains(rec.Body.String(), "sk-super-secret-") {
		t.Fatalf("reorder keys response leaked raw apiKey!")
	}
	var keyResp struct {
		Provider accounts.APIProviderView `json:"provider"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &keyResp); err != nil {
		t.Fatal(err)
	}
	if keyResp.Provider.Keys[0].ID != k1 || keyResp.Provider.Keys[1].ID != k3 || keyResp.Provider.Keys[2].ID != k2 {
		t.Fatalf("unexpected reordered keys: %+v", keyResp.Provider.Keys)
	}

	// 4. 404 unknown provider & 400 bad JSON
	req = httptest.NewRequest(http.MethodPut, "/api/v1/accounts/providers/missing/keys/order", bytes.NewBufferString(`{"ids":["a"]}`))
	rec = httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, req)
	if rec.Code != http.StatusNotFound {
		t.Fatalf("expected 404 for unknown provider, got %d", rec.Code)
	}

	req = httptest.NewRequest(http.MethodPut, "/api/v1/accounts/providers/"+prov.ID+"/keys/order", bytes.NewBufferString(`{bad`))
	rec = httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, req)
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("expected 400 for bad JSON, got %d", rec.Code)
	}
}
