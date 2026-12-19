package runtime

import (
	"context"

	"os"
	"path/filepath"
	"regexp"
	"strings"
)

type KimiRunner struct{ Binary string }

func (r *KimiRunner) Run(ctx context.Context, req RunRequest) (RunHandle, error) {
	bin := r.Binary
	if bin == "" {
		bin = "kimi"
	}
	return (&ACPRunner{Binary: bin, Args: []string{"acp"}}).Run(ctx, req)
}

var (
	kimiTomlDefModRe  = regexp.MustCompile(`(?m)^\s*default_model\s*=\s*"([^"]+)"`)
	kimiTomlModHeadRe = regexp.MustCompile(`(?m)^\s*\[models\.(?:"([^"]+)"|'([^']+)'|([A-Za-z0-9._:/-]+))\]`)
)

func probeKimiModels(_ context.Context, _ string) (probedModelsResult, bool) {
	shareDir := KimiHomeDir()
	if shareDir == "" {
		return probedModelsResult{}, false
	}
	raw, err := os.ReadFile(filepath.Join(shareDir, "config.toml"))
	if err != nil {
		return probedModelsResult{}, false
	}
	return parseKimiConfigToml(string(raw))
}

func parseKimiConfigToml(src string) (probedModelsResult, bool) {
	var res probedModelsResult
	if m := kimiTomlDefModRe.FindStringSubmatch(src); len(m) == 2 {
		res.DefaultModel = strings.TrimSpace(m[1])
		res.DefaultModelLabel = res.DefaultModel
	}
	seen := map[string]bool{}
	addModel := func(id string) {
		id = strings.TrimSpace(id)
		if id == "" || seen[id] {
			return
		}
		seen[id] = true
		res.Options = append(res.Options, ModelOption{
			ID:        id,
			Label:     id,
			IsDefault: res.DefaultModel != "" && id == res.DefaultModel,
		})
	}
	if res.DefaultModel != "" {
		addModel(res.DefaultModel)
	}
	for _, m := range kimiTomlModHeadRe.FindAllStringSubmatch(src, -1) {
		for _, g := range m[1:] {
			if g != "" {
				addModel(g)
				break
			}
		}
	}
	if len(res.Options) == 0 {
		return probedModelsResult{}, false
	}
	return res, true
}
