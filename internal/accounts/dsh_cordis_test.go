package accounts

import (
	"gopkg.in/yaml.v3"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestDSHCordisSync(t *testing.T) {
	path := filepath.Join(t.TempDir(), "cordis.patch.yml")
	const original = "# keep\n- id: user-plugin\n  config: {enabled: true}\n"
	if err := os.WriteFile(path, []byte(original), 0600); err != nil {
		t.Fatal(err)
	}
	p := APIProvider{ID: "test", Name: "Local", BaseURL: "http://127.0.0.1:1/v1", Protocol: "openai-completions", Models: []string{"sample"}}
	for _, desired := range []map[string]APIProvider{{"test": p}, {"test": p}, nil} {
		if err := patchDSHCordis(path, desired); err != nil {
			t.Fatal(err)
		}
		b, err := os.ReadFile(path)
		if err != nil {
			t.Fatal(err)
		}
		var entries []struct {
			Insert []struct {
				Name   string
				Config map[string]any
			}
		}
		if err = yaml.Unmarshal(b, &entries); err != nil || !strings.HasPrefix(string(b), original) || len(entries) != 1+len(desired) {
			t.Fatalf("invalid patch %s: %v", b, err)
		}
		if desired != nil {
			row := entries[1].Insert[0]
			if row.Name != "@deepseek-ai/dsh-llm-pi-ai/provider" || row.Config["provider"] != "clowder-test" || row.Config["apiKeyEnv"] != "CLOWDER_PROV_TEST_KEY" {
				t.Fatal(row)
			}
		}
	}
}
