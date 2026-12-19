package accounts

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestOpenCodeGoTargetsAndIsolation(t *testing.T) {
	m, _ := newIsolatedProviderManager(t)
	ctx := context.Background()
	auth := m.opencodeAuthPathFn()
	if err := writeFileAtomic(auth, []byte(`{"old":{"type":"api","key":"keep"}}`), 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(filepath.Dir(auth), "opencode.db"), nil, 0600); err != nil {
		t.Fatal(err)
	}
	p, err := m.CreateProvider(ctx, CreateAPIProviderRequest{Preset: "opencode-go", APIKey: "oc_sk_0123456789", Targets: map[string]bool{AdapterPi: true, AdapterOpenCode: true}})
	if err != nil {
		t.Fatal(err)
	}
	if p.Targets[AdapterOpenCode] || !p.Targets[AdapterPi] {
		t.Fatal(p.Targets)
	}
	targets := m.providerTargetsFromCaps([]AdapterCapability{{ID: AdapterOpenCode, AcceptsAPIProviders: true}})
	if !targets[0].Unavailable || targets[0].UnavailableCommand == "" {
		t.Fatal(targets)
	}
	if _, err := m.prepareProviderKeyRuntime(AdapterOpenCode, p.ID, p.Keys[0].ID); err == nil || !strings.Contains(err.Error(), "2.x") {
		t.Fatal(err)
	}
	if owned, err := syncOpenCodeProviders(m, nil, []string{"old"}); err != nil || len(owned) > 0 {
		t.Fatal(owned, err)
	}
	if raw, _ := os.ReadFile(auth); !strings.Contains(string(raw), "keep") {
		t.Fatal("v2 modified legacy file")
	}
	models := filepath.Join(m.piAgentDirFn(), "models.json")
	if _, err := os.Stat(models); !os.IsNotExist(err) {
		t.Fatal("unexpected models override")
	}
	if raw, _ := os.ReadFile(filepath.Join(m.piAgentDirFn(), "auth.json")); !strings.Contains(string(raw), "opencode-go") {
		t.Fatal("missing pi auth")
	}
	manual := `{"providers":{"opencode-go":{"apiKey":"manual"}}}`
	if err := os.WriteFile(models, []byte(manual), 0600); err != nil {
		t.Fatal(err)
	}
	p, err = m.UpdateProvider(ctx, p.ID, UpdateAPIProviderRequest{Targets: map[string]bool{AdapterPi: true, AdapterOpenCode: true}})
	if err != nil || p.Targets[AdapterOpenCode] {
		t.Fatal(err, p.Targets)
	}
	rt, err := m.prepareProviderKeyRuntime(AdapterPi, p.ID, p.Keys[0].ID)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(filepath.Join(rt.ExtraEnv["PI_CODING_AGENT_DIR"], "models.json")); !os.IsNotExist(err) {
		t.Fatal("shadowed native Pi provider")
	}
	if raw, _ := os.ReadFile(models); string(raw) != manual {
		t.Fatal("modified host models")
	}
}

func TestOpenCodeGoNoTargetChanges(t *testing.T) {
	m, _ := newIsolatedProviderManager(t)
	ctx := context.Background()
	var active string
	m.OnProviderChange(func(preset string) { active, _ = m.ActiveAPIProviderKey(preset) })
	p, err := m.CreateProvider(ctx, CreateAPIProviderRequest{Preset: "opencode-go", APIKey: "oc_sk-1234567890"})
	if err != nil || active != "oc_sk-1234567890" || p.Keys[0].MaskedKey == active {
		t.Fatal("create", err)
	}
	if _, err := m.DeleteProvider(ctx, p.ID); err != nil || active != "" {
		t.Fatal("delete", err)
	}
	for _, slug := range []string{"opencode-go", "opencode_go", "OpenCodeGo", "opencode"} {
		preset, _, _, _, _ := inferPresetFromHostKey(slug)
		if (preset == "opencode-go") != (slug != "opencode") {
			t.Fatal(slug, preset)
		}
	}
}

func TestOpenCodeGoProxyUsesModels(t *testing.T) {
	m, _ := newIsolatedProviderManager(t)
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/v1/models" || r.Header.Get("Authorization") != "Bearer proxy-key" {
			t.Error("incorrect proxy request")
		}
		w.Write([]byte(`{"data":[{"id":"deepseek-v4.1-flash"}]}`))
	}))
	defer server.Close()
	p := APIProvider{Preset: "opencode-go", BaseURL: server.URL + "/v1", Protocol: ProviderProtocolOpenAI}
	probe := m.probeProviderKeyHTTP(context.Background(), p, "proxy-key")
	if probe.Error != "" || probe.Status == "" || len(probe.Windows) > 0 {
		t.Fatal(probe)
	}
}

type goProbeTransport int

func (status goProbeTransport) RoundTrip(*http.Request) (*http.Response, error) {
	return &http.Response{StatusCode: int(status), Body: io.NopCloser(strings.NewReader(`{"type":"error","error":{"type":"EntitlementError","message":"oc_sk_private_key"}}`))}, nil
}
func TestOpenCodeGoProbeErrors(t *testing.T) {
	m, _ := newIsolatedProviderManager(t)
	for _, code := range []int{401, 403} {
		m.httpClient = &http.Client{Transport: goProbeTransport(code)}
		probe := m.probeProviderKeyHTTP(context.Background(), APIProvider{Preset: "opencode-go"}, "oc_sk_private_key")
		raw, err := json.Marshal(probe)
		if err != nil || probe.Invalid != (code == 401) || probe.Error == "" || strings.Contains(string(raw), "oc_sk_private_key") {
			t.Fatalf("incorrect probe result for %d", code)
		}
	}
}
