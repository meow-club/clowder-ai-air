package accounts

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func newIsolatedProviderManager(t *testing.T) (*Manager, string) {
	t.Helper()
	tmp := t.TempDir()
	m := NewManager(filepath.Join(tmp, "accounts.json"))
	m.allowKeychain = false
	m.codexHomeFn = func() string { return filepath.Join(tmp, "codex") }
	m.claudeDirFn = func() string { return filepath.Join(tmp, "claude") }
	m.claudeProfilePathFn = func() string { return filepath.Join(tmp, "claude.json") }
	m.agyTokenPathFn = func() string { return filepath.Join(tmp, "agy", "antigravity-oauth-token") }
	m.grokHomeFn = func() string { return filepath.Join(tmp, "grok") }
	m.devinCredPathFn = func() string { return filepath.Join(tmp, "devin", "credentials.toml") }
	m.kimiHomeFn = func() string { return filepath.Join(tmp, "kimi") }
	m.geminiHomeFn = func() string { return filepath.Join(tmp, "gemini") }
	m.dshHomeFn = func() string { return filepath.Join(tmp, "dsh") }
	m.opencodeAuthPathFn = func() string { return filepath.Join(tmp, "opencode", "auth.json") }
	m.piAgentDirFn = func() string { return filepath.Join(tmp, "pi") }
	m.magpieLoginsPathFn = func() string { return filepath.Join(tmp, "magpie-logins.json") }
	return m, tmp
}

func TestAPIProviderHostDiscoveryNonDestructive(t *testing.T) {
	ctx := context.Background()
	m, _ := newIsolatedProviderManager(t)

	// Seed realistic host Pi auth.json (with both OAuth and API key) + DSH .env
	_ = writeFileAtomic(filepath.Join(m.piAgentDirFn(), "auth.json"), []byte(`{
  "openai-codex": {"type": "oauth", "access": "oauth-acc-secret", "refresh": "oauth-ref-secret"},
  "zai-coding-cn": {"type": "api_key", "key": "zai-live-secret-9988"}
}`), 0o600)
	_ = writeFileAtomic(filepath.Join(m.dshHomeFn(), ".env"), []byte("MAGPIE_GATEWAY_KEY=keep-me\nDEEPSEEK_API_KEY=sk-ds-live-secret-7766\n"), 0o600)

	snap := m.List(ctx)
	if len(snap.Providers) != 2 {
		t.Fatalf("expected 2 discovered providers (deepseek + zai), got %d: %+v", len(snap.Providers), snap.Providers)
	}

	// Verify OAuth entry openai-codex was NOT imported as an API key provider, and zero secrets leaked!
	rawJSON, _ := json.Marshal(snap)
	for _, secret := range []string{"zai-live-secret-9988", "sk-ds-live-secret-7766", "oauth-acc-secret", "oauth-ref-secret"} {
		if strings.Contains(string(rawJSON), secret) {
			t.Fatalf("ListSnapshot leaked secret %q", secret)
		}
	}

	var foundDS, foundZAI bool
	for _, p := range snap.Providers {
		if p.ID == "deepseek" && p.Targets[AdapterDeepSeek] && len(p.Keys) == 1 && strings.HasSuffix(p.Keys[0].MaskedKey, "7766") {
			foundDS = true
		}
		if p.ID == "zai" && p.Targets[AdapterPi] && len(p.Keys) == 1 && strings.HasSuffix(p.Keys[0].MaskedKey, "9988") {
			foundZAI = true
		}
	}
	if !foundDS || !foundZAI {
		t.Fatalf("expected deepseek & zai providers discovered cleanly, got %+v", snap.Providers)
	}
}

func TestAPIProviderSyncIncrementalAndCleanup(t *testing.T) {
	ctx := context.Background()
	m, _ := newIsolatedProviderManager(t)

	// Pre-populate existing user entries in Pi, DSH, and OpenCode that MUST be preserved!
	_ = writeFileAtomic(filepath.Join(m.piAgentDirFn(), "auth.json"), []byte(`{"openai-codex":{"type":"oauth","refresh":"keep-oauth"}}`), 0o600)
	_ = writeFileAtomic(filepath.Join(m.piAgentDirFn(), "models.json"), []byte(`{"providers":{"magpie":{"baseUrl":"http://127.0.0.1:3425/v1"}}}`), 0o600)
	_ = writeFileAtomic(filepath.Join(m.dshHomeFn(), ".env"), []byte("MAGPIE_GATEWAY_KEY=keep-magpie\n"), 0o600)
	_ = writeFileAtomic(filepath.Join(m.dshHomeFn(), "settings.yaml"), []byte("llm-pi-ai:\n  providers:\n    magpie:\n      displayName: Magpie\n      baseURL: http://127.0.0.1:3425/v1\n"), 0o600)
	_ = writeFileAtomic(m.opencodeAuthPathFn(), []byte(`{"existing-user":{"type":"api","key":"keep-oc"}}`), 0o600)

	// 1. Create official DeepSeek provider synced to Pi + DeepSeek DSH + OpenCode
	dsProv, err := m.CreateProvider(ctx, CreateAPIProviderRequest{
		Preset:   "deepseek",
		Name:     "DeepSeek",
		APIKey:   "sk-ds-primary-1111",
		KeyAlias: "主 Key",
		Targets:  map[string]bool{AdapterPi: true, AdapterDeepSeek: true, AdapterOpenCode: true},
	})
	if err != nil {
		t.Fatalf("CreateProvider deepseek: %v", err)
	}

	// Verify Pi auth.json has deepseek AND preserved openai-codex
	piAuth, _ := os.ReadFile(filepath.Join(m.piAgentDirFn(), "auth.json"))
	if !strings.Contains(string(piAuth), "sk-ds-primary-1111") || !strings.Contains(string(piAuth), "keep-oauth") {
		t.Fatalf("Pi auth.json missing deepseek or clobbered openai-codex: %s", string(piAuth))
	}
	// Verify DSH .env has DEEPSEEK_API_KEY AND preserved MAGPIE_GATEWAY_KEY
	dshEnv, _ := os.ReadFile(filepath.Join(m.dshHomeFn(), ".env"))
	if !strings.Contains(string(dshEnv), "DEEPSEEK_API_KEY=sk-ds-primary-1111") || !strings.Contains(string(dshEnv), "MAGPIE_GATEWAY_KEY=keep-magpie") {
		t.Fatalf("DSH .env sync failed: %s", string(dshEnv))
	}
	// Verify OpenCode auth.json has deepseek AND preserved existing-user
	ocAuth, _ := os.ReadFile(m.opencodeAuthPathFn())
	if !strings.Contains(string(ocAuth), "sk-ds-primary-1111") || !strings.Contains(string(ocAuth), "keep-oc") {
		t.Fatalf("OpenCode auth.json sync failed: %s", string(ocAuth))
	}

	// 2. Create custom OpenAI-compatible gateway synced to Pi + DeepSeek DSH
	gwProv, err := m.CreateProvider(ctx, CreateAPIProviderRequest{
		Preset:   "custom",
		Name:     "My Gateway",
		Protocol: ProviderProtocolOpenAI,
		BaseURL:  "https://gw.example.com/v1",
		Models:   []string{"model-a", "model-b"},
		APIKey:   "gw-secret-2222",
		Targets:  map[string]bool{AdapterPi: true, AdapterDeepSeek: true},
	})
	if err != nil {
		t.Fatalf("CreateProvider custom gateway: %v", err)
	}

	// Verify Pi models.json has custom gateway AND preserved magpie
	piModels, _ := os.ReadFile(filepath.Join(m.piAgentDirFn(), "models.json"))
	if !strings.Contains(string(piModels), "https://gw.example.com/v1") || !strings.Contains(string(piModels), "http://127.0.0.1:3425/v1") || !strings.Contains(string(piModels), "model-a") {
		t.Fatalf("Pi models.json missing gateway or clobbered magpie: %s", string(piModels))
	}
	// Verify DSH settings.yaml has clowder block AND preserved magpie
	dshYAML, _ := os.ReadFile(filepath.Join(m.dshHomeFn(), "settings.yaml"))
	if !strings.Contains(string(dshYAML), "https://gw.example.com/v1") || !strings.Contains(string(dshYAML), "displayName: Magpie") || !strings.Contains(string(dshYAML), dshYAMLBeginMarker) {
		t.Fatalf("DSH settings.yaml patch failed: %s", string(dshYAML))
	}

	// 3. Add a 2nd key to DeepSeek and switch it to active -> must propagate to Pi + DSH + OpenCode
	dsProv, err = m.AddProviderKey(ctx, dsProv.ID, AddAPIProviderKeyRequest{
		Alias:  "备用 Key",
		APIKey: "sk-ds-second-3333",
		Active: true,
	})
	if err != nil {
		t.Fatalf("AddProviderKey: %v", err)
	}
	if len(dsProv.Keys) != 2 || !dsProv.Keys[1].Active || dsProv.Keys[0].Active {
		t.Fatalf("expected 2nd key active, got %+v", dsProv.Keys)
	}
	dshEnv, _ = os.ReadFile(filepath.Join(m.dshHomeFn(), ".env"))
	if !strings.Contains(string(dshEnv), "DEEPSEEK_API_KEY=sk-ds-second-3333") {
		t.Fatalf("DSH .env did not update to 2nd key: %s", string(dshEnv))
	}

	// 4. Test independent member runtime binding via provkey:<providerId>:<keyId> (using the non-active 1st key!)
	firstKeyBinding := dsProv.Keys[0].BindingID
	prepDSH, err := m.PrepareAccountRuntime(ctx, AdapterDeepSeek, firstKeyBinding)
	if err != nil {
		t.Fatalf("PrepareAccountRuntime deepseek provkey: %v", err)
	}
	if prepDSH.ExtraEnv["DEEPSEEK_API_KEY"] != "sk-ds-primary-1111" {
		t.Fatalf("expected isolated DEEPSEEK_API_KEY=sk-ds-primary-1111, got %v", prepDSH.ExtraEnv)
	}
	prepPi, err := m.PrepareAccountRuntime(ctx, AdapterPi, firstKeyBinding)
	if err != nil {
		t.Fatalf("PrepareAccountRuntime pi provkey: %v", err)
	}
	isoPiAuth, _ := os.ReadFile(filepath.Join(prepPi.ProfileDir, "auth.json"))
	if !strings.Contains(string(isoPiAuth), "sk-ds-primary-1111") || !strings.Contains(string(isoPiAuth), "keep-oauth") {
		t.Fatalf("isolated Pi auth.json wrong: %s", string(isoPiAuth))
	}

	// 5. Delete custom gateway -> must cleanly remove ONLY clowder-owned entries while preserving magpie & openai-codex
	if _, err := m.DeleteProvider(ctx, gwProv.ID); err != nil {
		t.Fatalf("DeleteProvider gateway: %v", err)
	}
	piModels, _ = os.ReadFile(filepath.Join(m.piAgentDirFn(), "models.json"))
	if strings.Contains(string(piModels), "https://gw.example.com/v1") || !strings.Contains(string(piModels), "http://127.0.0.1:3425/v1") {
		t.Fatalf("Pi models.json did not clean gateway or lost magpie: %s", string(piModels))
	}
	dshYAML, _ = os.ReadFile(filepath.Join(m.dshHomeFn(), "settings.yaml"))
	if strings.Contains(string(dshYAML), "https://gw.example.com/v1") || !strings.Contains(string(dshYAML), "displayName: Magpie") {
		t.Fatalf("DSH settings.yaml did not clean gateway or lost magpie: %s", string(dshYAML))
	}
}

func TestAPIProviderProbeBalanceAndConnectivity(t *testing.T) {
	ctx := context.Background()
	m, _ := newIsolatedProviderManager(t)

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/user/balance":
			if r.Header.Get("Authorization") != "Bearer sk-valid-ds" {
				w.WriteHeader(http.StatusUnauthorized)
				return
			}
			_, _ = w.Write([]byte(`{"is_available":true,"balance_infos":[{"currency":"CNY","total_balance":"42.80"}]}`))
		case "/v1/models":
			_, _ = w.Write([]byte(`{"data":[{"id":"m1"},{"id":"m2"}]}`))
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer srv.Close()
	m.deepseekBaseURL = srv.URL

	ds, err := m.CreateProvider(ctx, CreateAPIProviderRequest{
		Preset: "deepseek",
		APIKey: "sk-valid-ds",
	})
	if err != nil {
		t.Fatalf("CreateProvider deepseek: %v", err)
	}
	probed, err := m.ProbeProviderKey(ctx, ds.ID, ds.Keys[0].ID)
	if err != nil {
		t.Fatalf("ProbeProviderKey deepseek: %v", err)
	}
	if probed.Keys[0].Probe == nil || probed.Keys[0].Probe.Balance != "¥42.80" {
		t.Fatalf("expected balance ¥42.80, got %+v", probed.Keys[0].Probe)
	}

	gw, err := m.CreateProvider(ctx, CreateAPIProviderRequest{
		Preset:  "custom",
		Name:    "Local GW",
		BaseURL: srv.URL + "/v1",
		APIKey:  "gw-key-1234",
	})
	if err != nil {
		t.Fatalf("CreateProvider gw: %v", err)
	}
	probedGW, err := m.ProbeProviderKey(ctx, gw.ID, gw.Keys[0].ID)
	if err != nil {
		t.Fatalf("ProbeProviderKey gw: %v", err)
	}
	if probedGW.Keys[0].Probe == nil || !strings.Contains(probedGW.Keys[0].Probe.Status, "2 个模型") {
		t.Fatalf("expected 2 models status, got %+v", probedGW.Keys[0].Probe)
	}
}

func TestProviderBindingsForMemoryPoolMaskedAndDynamic(t *testing.T) {
	ctx := context.Background()
	m, _ := newIsolatedProviderManager(t)
	const secret = "sk-memory-pool-secret-9876"
	prov, err := m.CreateProvider(ctx, CreateAPIProviderRequest{
		Preset:   "custom",
		Name:     "Memory Mock",
		Protocol: ProviderProtocolOpenAI,
		BaseURL:  "https://mock.example.com/v1",
		Models:   []string{"mock-a", "mock-b"},
		APIKey:   secret,
		KeyAlias: "主 Key",
	})
	if err != nil {
		t.Fatalf("CreateProvider: %v", err)
	}
	bindings := m.ProviderBindings()
	if len(bindings) != 1 {
		t.Fatalf("expected 1 binding, got %+v", bindings)
	}
	b := bindings[0]
	if b.BindingID != prov.Keys[0].BindingID || b.BindingID != "provkey:"+prov.ID+":"+prov.Keys[0].ID {
		t.Fatalf("binding id mismatch: %+v", b)
	}
	if len(b.Models) != 2 || b.Models[0] != "mock-a" {
		t.Fatalf("models mismatch: %+v", b.Models)
	}
	masked := maskAPIKey(secret)
	if !strings.Contains(b.Label, "Memory Mock") || !strings.Contains(b.Label, masked) || strings.Contains(b.Label, secret) {
		t.Fatalf("label must include masked key only: %q (masked=%q)", b.Label, masked)
	}
	raw, _ := json.Marshal(bindings)
	if strings.Contains(string(raw), secret) {
		t.Fatalf("bindings leaked secret: %s", raw)
	}
	resolved, err := m.ResolveProviderBinding(b.BindingID)
	if err != nil {
		t.Fatalf("ResolveProviderBinding: %v", err)
	}
	if resolved.APIKey != secret || resolved.BaseURL != "https://mock.example.com/v1" ||
		resolved.Protocol != ProviderProtocolOpenAI || len(resolved.Models) != 2 || strings.Contains(resolved.Label, secret) {
		t.Fatalf("resolved binding wrong: %+v", resolved)
	}
	// Dynamic removal: deleting the provider removes the binding and resolution fails.
	if _, err := m.DeleteProvider(ctx, prov.ID); err != nil {
		t.Fatalf("DeleteProvider: %v", err)
	}
	if got := m.ProviderBindings(); len(got) != 0 {
		t.Fatalf("binding should disappear dynamically: %+v", got)
	}
	if _, err := m.ResolveProviderBinding(b.BindingID); err == nil {
		t.Fatal("resolving removed binding must fail")
	}
}
