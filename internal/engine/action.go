package engine

import (
	"strings"

	"github.com/meow-club/clowder-ai-air/internal/store"
)

func resolveUniqueTargets(rawTargets []string, speakerAgentID string, agents []store.Agent) []string {
	resolved := make([]string, 0, len(rawTargets))
	seen := map[string]bool{}
	for _, raw := range rawTargets {
		if id := resolveSingleAgent(raw, agents); id != "" && id != speakerAgentID && !seen[id] {
			seen[id] = true
			resolved = append(resolved, id)
		}
	}
	return resolved
}

func resolveSingleAgent(raw string, agents []store.Agent) string {
	needle := strings.ToLower(strings.TrimSpace(strings.TrimPrefix(raw, "@")))
	if needle == "" {
		return ""
	}
	for _, a := range agents {
		if !a.IsCallable() {
			continue
		}
		if strings.ToLower(a.ID) == needle || strings.ToLower(a.Name) == needle || strings.ToLower(a.DisplayName) == needle {
			return a.ID
		}
		for _, alias := range a.Aliases {
			if strings.ToLower(strings.TrimPrefix(strings.TrimSpace(alias), "@")) == needle {
				return a.ID
			}
		}
	}
	return ""
}
