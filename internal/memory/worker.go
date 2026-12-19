package memory

import (
	"context"
	"database/sql"
	"errors"
	"strings"
	"time"
)

const maxEventFieldRunes = 16000

func sanitizeEvent(ev Event) Event {
	ev.TopicID, ev.MessageID = strings.TrimSpace(ev.TopicID), strings.TrimSpace(ev.MessageID)
	for _, p := range []*string{&ev.TopicID, &ev.MessageID} {
		if len(*p) > 256 || !safeID(*p) {
			*p = ""
		}
	}
	ev.AgentID, ev.Project, ev.Channel = strings.TrimSpace(ev.AgentID), cleanProject(ev.Project), strings.ToLower(strings.TrimSpace(ev.Channel))
	for _, p := range []*string{&ev.UserText, &ev.AssistantText} {
		r := []rune(redactText(strings.TrimSpace(*p)))
		if len(r) > maxEventFieldRunes {
			r = r[:maxEventFieldRunes]
		}
		*p = string(r)
	}
	return ev
}
func (s *Service) runWorker(ctx context.Context, done chan struct{}, st *Store, events <-chan Event, comp Completer, nowFn func() time.Time) {
	defer close(done)
	ticker := time.NewTicker(time.Second)
	defer ticker.Stop()
	lastDream := nowFn()
	for {
		select {
		case <-ctx.Done():
			return
		case ev, ok := <-events:
			if !ok {
				events = nil
				continue
			}
			if ev.Kind == "turn" {
				_ = s.handleTurn(ctx, st, comp, ev)
			}
		case <-ticker.C:
			now := nowFn()
			cfg, err := st.config(ctx)
			if err != nil || !cfg.DreamEnabled || cfg.AgentID == "" || now.Sub(lastDream) < time.Duration(cfg.DreamIntervalMinutes)*time.Minute {
				continue
			}
			lastDream = now
			_ = s.autoDream(ctx, st, cfg, comp)
		}
	}
}
func (s *Service) handleTurn(ctx context.Context, st *Store, comp Completer, ev Event) error {
	cfg, err := st.config(ctx)
	if err != nil || !cfg.Enabled || cfg.AgentID == "" || comp == nil || strings.EqualFold(strings.TrimSpace(ev.Channel), "dm") || (strings.TrimSpace(ev.UserText) == "" && strings.TrimSpace(ev.AssistantText) == "") {
		return nil
	}
	actor, err := normalizeActor(Actor{Agent: ev.AgentID, Project: ev.Project})
	if err != nil || (actor.Project == "" && actor.Agent == "") {
		return err
	}
	ev = sanitizeEvent(ev)
	analysis, err := extractWith(ctx, comp, cfg.AgentID, ev)
	if err != nil {
		return err
	}
	scope, owner := scopeOf(actor)
	return st.write(ctx, func(tx *sql.Tx) error {
		facts := analysis.Facts
		if analysis.Summary != "" {
			facts = append(facts, Fact{Text: analysis.Summary, Kind: KindEpisode})
		}
		for _, f := range facts {
			if _, err := st.saveTx(ctx, tx, actor, Memory{Scope: scope, Owner: owner, Kind: f.Kind, Text: f.Text, Key: f.Key}); err != nil && !errors.Is(err, ErrInvalid) {
				return err
			}
		}
		return nil
	})
}
func (s *Service) autoDream(ctx context.Context, st *Store, cfg Config, comp Completer) error {
	groups, err := st.scopeGroups(ctx)
	if err != nil {
		return err
	}
	for _, g := range groups {
		if g.Count < 2 {
			continue
		}
		last, err := st.lastDreamAt(ctx, g.Scope, g.Owner)
		if err != nil || g.Updated <= last {
			continue
		}
		if _, err := s.dreamScope(ctx, cfg, comp, g.Scope, g.Owner, "idle"); err != nil && ctx.Err() != nil {
			return nil
		}
	}
	return nil
}
