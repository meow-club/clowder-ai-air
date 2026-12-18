package memory

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"strings"
	"time"

	"github.com/google/uuid"
)

const (
	maxEventFieldRunes = 16000
	maxJobAttempts     = 5
)

type jobRow struct {
	seq      int64
	id       string
	kind     string
	agent    string
	project  string
	payload  string
	attempts int
	lease    string
}

func truncateRunes(s string, max int) string {
	rs := []rune(s)
	if len(rs) > max {
		return string(rs[:max])
	}
	return s
}

func sanitizeEvent(ev Event) Event {
	ev.TopicID = strings.TrimSpace(ev.TopicID)
	if len(ev.TopicID) > 256 || !safeID(ev.TopicID) {
		ev.TopicID = ""
	}
	ev.MessageID = strings.TrimSpace(ev.MessageID)
	if len(ev.MessageID) > 256 || !safeID(ev.MessageID) {
		ev.MessageID = ""
	}
	ev.AgentID = strings.TrimSpace(ev.AgentID)
	ev.Project = cleanProject(ev.Project)
	ev.Channel = strings.ToLower(strings.TrimSpace(ev.Channel))
	ev.UserText = truncateRunes(redactText(strings.TrimSpace(ev.UserText)), maxEventFieldRunes)
	ev.AssistantText = truncateRunes(redactText(strings.TrimSpace(ev.AssistantText)), maxEventFieldRunes)
	return ev
}

func enqueueTx(ctx context.Context, st *Store, tx *sql.Tx, kind string, a Actor, ev Event, nonce any) error {
	b, err := json.Marshal(ev)
	if err != nil {
		return err
	}
	now := st.now().UnixMilli()
	id := digest([]any{kind, a, ev, nonce})
	_, err = tx.ExecContext(ctx, `INSERT OR IGNORE INTO jobs(id,kind,agent,project,payload,due,attempts,lease,state,created)
 VALUES(?,?,?,?,?,?,0,'','queued',?)`, id, kind, a.Agent, a.Project, string(b), now, now)
	return err
}

func (s *Service) handleWorkerEvent(ctx context.Context, st *Store, resolver TopicResolver, ev Event) {
	if st == nil {
		return
	}
	switch ev.Kind {
	case "archive":
		tc := TopicContext{}
		if resolver != nil && ev.TopicID != "" {
			if resolved, err := resolver(ctx, ev.TopicID); err == nil {
				tc = resolved
			}
		}
		actor := Actor{Project: cleanProject(tc.Project), Agent: strings.TrimSpace(tc.Agent)}
		if actor.Project == "" && actor.Agent == "" {
			return
		}
		actor, err := normalizeActor(actor)
		if err != nil {
			return
		}
		if err := st.checkRevoked(ctx, actor); err != nil {
			return
		}
		ev = Event{Kind: "dream", TopicID: ev.TopicID, Reason: "archived"}
		_ = st.write(ctx, func(tx *sql.Tx) error {
			return enqueueTx(ctx, st, tx, "dream", actor, ev, st.now().Unix()/60)
		})
	case "turn":
		if ev.Channel == "dm" {
			return
		}
		if ev.Project == "" && ev.AgentID == "" {
			return
		}
		if strings.TrimSpace(ev.UserText) == "" && strings.TrimSpace(ev.AssistantText) == "" {
			return
		}
		actor, err := normalizeActor(Actor{Agent: ev.AgentID, Project: ev.Project})
		if err != nil {
			return
		}
		ev = sanitizeEvent(ev)
		ev.AgentID = actor.Agent
		ev.Project = actor.Project
		if err := st.checkRevoked(ctx, actor); err != nil {
			return
		}
		_ = st.write(ctx, func(tx *sql.Tx) error {
			return enqueueTx(ctx, st, tx, "extract", actor, ev, nil)
		})
	}
}

func (s *Service) runWorker(ctx context.Context, done chan struct{}, st *Store, events <-chan Event, pool ProviderPool, resolver TopicResolver, idleMinutes int) {
	defer close(done)
	if st == nil {
		return
	}
	_ = st.write(ctx, func(tx *sql.Tx) error {
		_, err := tx.ExecContext(ctx, "UPDATE jobs SET state='queued',lease='',due=0 WHERE state='running'")
		return err
	})
	ticker := time.NewTicker(time.Second)
	defer ticker.Stop()
	idleTicker := time.NewTicker(time.Minute)
	defer idleTicker.Stop()
	for {
		if ctx.Err() != nil {
			return
		}
		select {
		case ev := <-events:
			select {
			case <-ctx.Done():
				return
			default:
			}
			s.handleWorkerEvent(ctx, st, resolver, ev)
			continue
		default:
		}
		if s.processNextJob(ctx, st, pool) {
			continue
		}
		select {
		case <-ctx.Done():
			return
		case ev := <-events:
			if ctx.Err() != nil {
				return
			}
			s.handleWorkerEvent(ctx, st, resolver, ev)
		case <-ticker.C:
		case <-idleTicker.C:
			s.scheduleIdle(ctx, st, idleMinutes)
		}
	}
}

func (s *Service) processNextJob(ctx context.Context, st *Store, pool ProviderPool) bool {
	if st == nil {
		return false
	}
	var j jobRow
	j.lease = uuid.NewString()
	err := st.write(ctx, func(tx *sql.Tx) error {
		now := st.now().UnixMilli()
		var id string
		err := tx.QueryRowContext(ctx, `SELECT j.id FROM jobs j
 WHERE j.state IN ('queued','running') AND j.due<=?
 AND NOT (
  j.kind='dream'
  AND CASE WHEN json_valid(j.payload) THEN COALESCE(json_extract(j.payload,'$.reason'),'') ELSE '' END='archived'
  AND EXISTS (
   SELECT 1 FROM jobs e
   WHERE e.kind='extract' AND e.state IN ('queued','running') AND e.seq<j.seq
   AND (
    (j.project<>'' AND e.project=j.project)
    OR (j.project='' AND j.agent<>'' AND e.project='' AND e.agent=j.agent)
   )
  )
 )
 ORDER BY j.created,j.rowid LIMIT 1`, now).Scan(&id)
		if err != nil {
			return err
		}
		return tx.QueryRowContext(ctx, `UPDATE jobs SET state='running',lease=?,due=?
 WHERE id=? AND state IN ('queued','running') AND due<=?
 RETURNING seq,id,kind,agent,project,payload,attempts`,
			j.lease, now+120000, id, now).Scan(&j.seq, &j.id, &j.kind, &j.agent, &j.project, &j.payload, &j.attempts)
	})
	if err != nil {
		return false
	}
	now := st.now().UnixMilli()
	runCtx, cancel := context.WithTimeout(ctx, 50*time.Second)
	result := s.processJob(runCtx, st, pool, j)
	cancel()

	if result == nil {
		return true
	}
	state := "queued"
	delay := time.Second << min(j.attempts, 8)
	attempts := j.attempts + 1
	if errors.Is(result, ErrBudget) {
		attempts = j.attempts
		delay = budgetDelay(st, now)
	} else if attempts >= maxJobAttempts || errors.Is(result, ErrInvalid) || errors.Is(result, ErrDenied) || errors.Is(result, ErrNotFound) {
		state = "failed"
	}
	if state == "failed" {
		_ = st.write(ctx, func(tx *sql.Tx) error {
			_, err := tx.ExecContext(ctx, `UPDATE jobs SET lease='',state=?,attempts=?,payload='' WHERE id=? AND lease=?`,
				state, attempts, j.id, j.lease)
			return err
		})
	} else {
		_ = st.write(ctx, func(tx *sql.Tx) error {
			_, err := tx.ExecContext(ctx, `UPDATE jobs SET lease='',state=?,attempts=?,due=? WHERE id=? AND lease=?`,
				state, attempts, st.now().Add(delay).UnixMilli(), j.id, j.lease)
			return err
		})
	}
	return true
}

func budgetDelay(st *Store, nowMs int64) time.Duration {
	now := time.UnixMilli(nowMs).UTC()
	delay := now.Truncate(time.Hour).Add(time.Hour).Sub(now)
	if c, err := st.config(context.Background()); err == nil {
		if u, uerr := usage(context.Background(), st.db, now); uerr == nil && c.DailyTokens > 0 && u.Day >= c.DailyTokens {
			nextDay := now.Truncate(24 * time.Hour).Add(24 * time.Hour)
			delay = nextDay.Sub(now)
		}
	}
	if delay <= 0 {
		delay = time.Second
	}
	return delay
}

func scopeForActor(a Actor) (string, string) {
	if a.Project != "" {
		return ScopeProject, a.Project
	}
	if a.Agent != "" {
		return ScopeAgent, a.Agent
	}
	return ScopeGlobal, ""
}

func (s *Service) processJob(ctx context.Context, st *Store, pool ProviderPool, j jobRow) error {
	cfg, err := st.config(ctx)
	if err != nil {
		return err
	}
	if !cfg.Enabled {
		return ErrDenied
	}
	var ev Event
	if err := json.Unmarshal([]byte(j.payload), &ev); err != nil {
		return ErrInvalid
	}
	actor, err := normalizeActor(Actor{Agent: j.agent, Project: j.project})
	if err != nil {
		return ErrInvalid
	}
	if actor.Project != "" || actor.Agent != "" {
		if err := st.checkRevoked(ctx, actor); err != nil {
			return err
		}
	}
	switch j.kind {
	case "extract":
		return s.processExtractJob(ctx, st, pool, cfg, actor, ev, j)
	case "dream":
		return s.processDreamJob(ctx, st, pool, cfg, actor, ev, j)
	default:
		return ErrInvalid
	}
}

func finishJobTx(ctx context.Context, st *Store, tx *sql.Tx, j jobRow) error {
	r, err := tx.ExecContext(ctx, "UPDATE jobs SET state='done',lease='',payload='' WHERE id=? AND lease=?", j.id, j.lease)
	if err != nil {
		return err
	}
	n, err := r.RowsAffected()
	if err != nil {
		return err
	}
	if n != 1 {
		return ErrDenied
	}
	return nil
}

func (s *Service) processExtractJob(ctx context.Context, st *Store, pool ProviderPool, cfg Config, actor Actor, ev Event, j jobRow) error {
	if actor.Project == "" && actor.Agent == "" {
		return ErrInvalid
	}
	ev = sanitizeEvent(ev)
	analysis, err := extractLLM(ctx, st, pool, cfg, ev)
	if err != nil {
		return err
	}
	scope, _ := scopeForActor(actor)
	if scope == ScopeGlobal {
		return ErrInvalid
	}
	return st.write(ctx, func(tx *sql.Tx) error {
		if err := checkRevoked(ctx, tx, actor); err != nil {
			return err
		}
		if err := finishJobTx(ctx, st, tx, j); err != nil {
			return err
		}
		facts := analysis.Facts
		if len(facts) > modelMaxFacts {
			facts = facts[:modelMaxFacts]
		}
		if analysis.Summary != "" {
			facts = append(facts, Fact{Text: analysis.Summary, Kind: KindEpisode})
		}
		for _, f := range facts {
			m := Memory{
				Scope:       scope,
				Kind:        f.Kind,
				Text:        f.Text,
				Tags:        f.Tags,
				Entities:    f.Entities,
				Key:         f.Key,
				Why:         f.Why,
				Topic:       ev.TopicID,
				Source:      "turn.after",
				Observation: j.seq,
			}
			saved, err := st.saveTx(ctx, tx, actor, m)
			if errors.Is(err, ErrInvalid) {
				continue
			}
			if err != nil {
				return err
			}
			if saved.Key != "" && (saved.Kind == KindPreference || saved.Kind == KindRule) {
				if err := st.correctTx(ctx, tx, saved); err != nil {
					return err
				}
			}
		}
		return nil
	})
}

func (s *Service) processDreamJob(ctx context.Context, st *Store, pool ProviderPool, cfg Config, actor Actor, ev Event, j jobRow) error {
	scope, owner := scopeForActor(actor)
	items, err := st.loadScopeMemories(ctx, scope, owner, 128)
	if err != nil {
		return err
	}
	var proposals []Proposal
	if len(items) > 1 {
		batch := items[:min(24, len(items))]
		proposals, err = dreamLLM(ctx, st, pool, cfg, batch)
		if err != nil {
			return err
		}
	}
	edits := consolidate(items, proposals)
	return st.write(ctx, func(tx *sql.Tx) error {
		if actor.Project != "" || actor.Agent != "" {
			if err := checkRevoked(ctx, tx, actor); err != nil {
				return err
			}
		}
		if err := finishJobTx(ctx, st, tx, j); err != nil {
			return err
		}
		return st.dreamTx(ctx, tx, scope, owner, ev.Reason, edits)
	})
}

func (s *Service) scheduleIdle(ctx context.Context, st *Store, idleMinutes int) error {
	if st == nil {
		return nil
	}
	if idleMinutes <= 0 {
		idleMinutes = 30
	}
	return st.write(ctx, func(tx *sql.Tx) error {
		c, err := st.readConfig(ctx, tx)
		if err != nil {
			return err
		}
		if !c.Enabled || strings.TrimSpace(c.ProviderBindingID) == "" || strings.TrimSpace(c.Model) == "" {
			return nil
		}
		now := st.now()
		_, _ = tx.ExecContext(ctx, "DELETE FROM jobs WHERE created<?", now.Add(-7*24*time.Hour).UnixMilli())
		cutoff := now.Add(-time.Duration(idleMinutes) * time.Minute).UnixMilli()
		rows, err := tx.QueryContext(ctx, `SELECT m.scope,m.owner FROM memories m
 WHERE m.archived=''
 AND NOT EXISTS(SELECT 1 FROM revoked r WHERE (m.scope='project' AND r.scope='project' AND r.owner=m.owner) OR (m.scope='agent' AND r.scope='agent' AND r.owner=m.owner))
 AND NOT EXISTS(SELECT 1 FROM jobs j WHERE j.kind='dream' AND j.state IN ('queued','running') AND (
  (m.scope='global' AND j.project='' AND j.agent='')
  OR (m.scope='project' AND j.project=m.owner)
  OR (m.scope='agent' AND j.project='' AND j.agent=m.owner)
 ))
 GROUP BY m.scope,m.owner HAVING max(m.updated)<=? AND max(m.updated)>COALESCE(
 (SELECT max(at) FROM dream_runs d WHERE d.reason<>'correction' AND d.scope=m.scope AND d.owner=m.owner),0)`, cutoff)
		if err != nil {
			return err
		}
		defer rows.Close()
		var actors []Actor
		for rows.Next() {
			var scope, owner string
			if err := rows.Scan(&scope, &owner); err != nil {
				return err
			}
			a := Actor{}
			switch scope {
			case ScopeProject:
				a.Project = owner
			case ScopeAgent:
				a.Agent = owner
			}
			actors = append(actors, a)
		}
		if err := rows.Err(); err != nil {
			return err
		}
		for _, a := range actors {
			ev := Event{Kind: "dream", Reason: "idle"}
			if err := enqueueTx(ctx, st, tx, "dream", a, ev, now.Unix()/60); err != nil {
				return err
			}
		}
		return nil
	})
}
