package server

import (
	"context"
	"errors"
	"slices"

	"github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

var errAutoEffort = errors.New("cannot confirm a lightweight effort level for this model")

func (s *Server) autoGroupEffort(a store.Agent) (string, error) {
	light := []string{"low", "minimal", "none", "off"}
	if a.ReasoningEffort == "" || slices.Contains(light, a.ReasoningEffort) {
		return a.ReasoningEffort, nil
	}
	// Prefer detected model capabilities over adapter defaults. A cold cache
	// can still use the registered spec without probing CLIs in the background.
	s.harnessesMu.Lock()
	var levels []string
	for _, h := range s.harnessesCache {
		if h.ID != a.Adapter {
			continue
		}
		levels = h.DefaultEffortLevels
		for _, m := range h.ModelOptions {
			if m.ID == a.Model && len(m.EffortLevels) > 0 {
				levels = m.EffortLevels
				break
			}
		}
		break
	}
	s.harnessesMu.Unlock()
	if len(levels) == 0 {
		spec, _ := runtime.FindSpec(a.Adapter)
		levels = spec.DefaultEffortLevels
	}
	for _, e := range light {
		if slices.Contains(levels, e) {
			return e, nil
		}
	}
	return "", errAutoEffort
}

func (s *Server) classifyAuto(ctx context.Context, agentID string, groups []string, titles map[string]string) (map[string]string, error) {
	if len(groups) == 0 || len(titles) == 0 {
		return nil, nil
	}
	if agentID == "" {
		return nil, errors.New("missing automatic grouping agent")
	}
	opts := groupOptions{Mode: "existing_only", AgentID: agentID}
	a, _, err := s.pickSuggestionAgent(ctx, "", &opts)
	if err != nil {
		return nil, err
	}
	a.ReasoningEffort, err = s.autoGroupEffort(a)
	if err != nil {
		return nil, err
	}
	batch := make([]groupCandidate, 0, len(titles))
	for id, title := range titles {
		batch = append(batch, groupCandidate{ID: id, Title: title})
	}
	locale := string(s.store.GetResolvedLocale(ctx))
	task := suggestTask{names: groups}
	v := suggestResult{Options: opts, Other: otherGroup(groups, locale)}
	rows, err := s.runSuggestionBatch(ctx, &task, &v, batch, 1, a, map[string]string{"CLOWDER_LOCALE": locale}, func(string) {})
	if err != nil {
		return nil, err
	}
	matches := make(map[string]string, len(rows))
	for _, row := range rows {
		matches[row.TopicID] = row.GroupName
	}
	return matches, nil
}
