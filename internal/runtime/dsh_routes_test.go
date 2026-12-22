package runtime

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestDSHLocalRoutes(t *testing.T) {
	home := t.TempDir()
	t.Setenv("DSH_HOME", home)
	t.Setenv("DEEPSEEK_API_KEY", "")
	t.Setenv("TEST_ROUTE_KEY", "")
	dir := filepath.Join(home, "profiles", "desktop")
	if err := os.MkdirAll(dir, 0700); err != nil {
		t.Fatal(err)
	}
	patch := `- id: llm-pi-ai
  name: "@deepseek-ai/dsh-llm-pi-ai"
  config:
    providers:
      zebra:
        baseURL: http://127.0.0.1:1/v1
        api: openai-completions
        models: [{id: local}]
      alpha:
        apiKeyEnv: TEST_ROUTE_KEY
        baseURL: http://127.0.0.1:1/v1
        api: openai-completions
        models: [{id: flash}]
`
	if err := os.WriteFile(filepath.Join(dir, "cordis.patch.yml"), []byte(patch), 0600); err != nil {
		t.Fatal(err)
	}
	if st := checkDeepSeekAuth(context.Background(), ""); st.State != AuthStateLoggedIn || st.Account != "zebra" {
		t.Fatal(st)
	}
	if err := os.WriteFile(filepath.Join(home, ".credentials.yaml"), []byte("version: 1\nrefs:\n  TEST_ROUTE_KEY: fake-secret\n"), 0600); err != nil {
		t.Fatal(err)
	}
	routes := loadDSHRoutes(nil, nil)
	ids := []string{`["zebra","local"]`, `["alpha","flash"]`}
	if chosen := routes.choose("", ids); chosen != ids[1] {
		t.Fatal(chosen)
	}
	t.Setenv("LocalAppData", home)
	t.Setenv("XDG_CACHE_HOME", home)
	plan, err := routes.withOverlay(dshLaunchPlan{})
	if err != nil {
		t.Fatal(err)
	}
	data, err := os.ReadFile(plan.Args[1])
	if err != nil || strings.Contains(string(data), "fake-secret") || !strings.Contains(string(data), "TEST_ROUTE_KEY") {
		t.Fatal("invalid overlay", err)
	}
}
