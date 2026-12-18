package memory

import (
	"context"
	"database/sql"
	"encoding/json"
	"fmt"
	"regexp"
	"slices"
	"strings"
)

var polarityRe = regexp.MustCompile(`(?i)不|未|禁止|避免|取消|弃用|禁用|关闭|\b(no|not|never|avoid|disable|without)\b|[0-9]+(\.[0-9]+)*`)
var keyedRe = regexp.MustCompile(`^([^:=：\n]{2,48})\s*[:=：]\s*[^:=：\n]+$`)

func attributeOf(m Memory) string {
	if m.Key != "" {
		return m.Key
	}
	switch m.Kind {
	case KindRule, KindPreference, KindFact:
		if parts := keyedRe.FindStringSubmatch(m.Text); len(parts) > 0 {
			return strings.ToLower(strings.TrimSpace(parts[1]))
		}
	}
	return ""
}

// consolidate deterministically applies model hints and local similarity checks
// strictly inside one scope/owner snapshot. It never accepts ids or text outside
// the provided batch.
func consolidate(items []Memory, hints []Proposal) []dreamChange {
	if len(items) == 0 {
		return nil
	}
	next := slices.Clone(items)
	actions := make([]string, len(items))
	vectors := make([]map[string]float64, len(items))
	flags := make([][]string, len(items))
	keys := make([]string, len(items))
	for i, item := range items {
		vectors[i] = sparseOf(tokenize(item.Text))
		flags[i] = polarityRe.FindAllString(item.Text, -1)
		keys[i] = attributeOf(item)
	}
	for i, m := range items {
		for k := 0; k < i; k++ {
			n := next[k]
			if n.Archived != "" || n.Kind != m.Kind || n.Scope != m.Scope || n.Owner != m.Owner {
				continue
			}
			if m.Source == "manual" && n.Source != "manual" {
				continue
			}
			same := keys[i] != "" && keys[i] == keys[k]
			hint := ""
			for _, p := range hints {
				if p.Older == m.ID && p.Newer == n.ID {
					hint = p.Reason
					break
				}
			}
			score := cosineMaps(vectors[i], vectors[k])
			stable := slices.Equal(flags[i], flags[k])
			switch {
			case stable && hint != "superseded" && (score >= 0.91 || hint == "duplicate" && score >= 0.55):
				next[i].Archived = "duplicate"
				actions[i] = "duplicate"
				next[k].Tags = union(n.Tags, m.Tags)
				next[k].Entities = union(n.Entities, m.Entities)
				next[k].Strength += m.Strength
				actions[k] = "merge"
			case same || hint == "superseded" && score > 0.5 && m.Kind != KindEpisode:
				next[i].Archived = "superseded"
				actions[i] = "superseded"
			}
			if actions[i] != "" {
				break
			}
		}
	}
	// Mine entity co-occurrences across distinct source topics, recording the
	// repeated graph pattern on a supporting memory without fabricating a fact.
	type pair struct{ x, y string }
	topics := map[pair]map[string]bool{}
	witness := map[pair]int{}
	for i, m := range next {
		if m.Archived != "" || m.Topic == "" {
			continue
		}
		labels := append([]string{}, m.Entities...)
		slices.Sort(labels)
		labels = slices.Compact(labels)
		for k, x := range labels {
			for _, y := range labels[:k] {
				p := pair{y, x}
				if topics[p] == nil {
					topics[p] = map[string]bool{}
					witness[p] = i
				}
				topics[p][m.Topic] = true
			}
		}
	}
	for p, set := range topics {
		i := witness[p]
		if len(set) >= 3 && next[i].Strength < len(set) {
			next[i].Strength = len(set)
			if actions[i] == "" {
				actions[i] = "pattern"
			}
		}
	}
	edits := []dreamChange{}
	for i, a := range actions {
		if a != "" {
			edits = append(edits, dreamChange{Before: items[i], After: next[i], Action: a})
		}
	}
	return edits
}

func (s *Store) correctTx(ctx context.Context, tx *sql.Tx, fresh Memory) error {
	rows, err := tx.QueryContext(ctx, `SELECT payload FROM memories
 WHERE scope=? AND owner=? AND kind=? AND archived='' AND id<>?
 AND json_extract(payload,'$.key')=? AND json_extract(payload,'$.source')='turn.after'`,
		fresh.Scope, fresh.Owner, fresh.Kind, fresh.ID, fresh.Key)
	if err != nil {
		return err
	}
	old, err := scanMemories(rows)
	if err != nil || len(old) == 0 {
		return err
	}
	var changes []dreamChange
	for _, m := range old {
		prev := m
		m.Archived = "superseded"
		m.Updated = s.now().UnixMilli()
		if err := s.put(ctx, tx, &m); err != nil {
			return err
		}
		changes = append(changes, dreamChange{Before: prev, After: m, Action: "superseded"})
	}
	return s.recordDream(ctx, tx, fresh.Scope, fresh.Owner, "correction", fmt.Sprintf("规则冲突消解 %d 条", len(changes)), changes)
}

func dreamSummary(edits []dreamChange) string {
	dups, superseded, merges, patterns := 0, 0, 0, 0
	for _, e := range edits {
		switch e.Action {
		case "duplicate":
			dups++
		case "superseded":
			superseded++
		case "merge":
			merges++
		case "pattern":
			patterns++
		}
	}
	if len(edits) == 0 {
		return "无需整理"
	}
	parts := make([]string, 0, 4)
	if dups > 0 || merges > 0 {
		parts = append(parts, fmt.Sprintf("去重合并 %d 条", dups+merges))
	}
	if superseded > 0 {
		parts = append(parts, fmt.Sprintf("冲突消解 %d 条", superseded))
	}
	if patterns > 0 {
		parts = append(parts, fmt.Sprintf("图谱巩固 %d 条", patterns))
	}
	return strings.Join(parts, " · ")
}

func (s *Store) dreamTx(ctx context.Context, tx *sql.Tx, scope, owner, reason string, edits []dreamChange) error {
	for i := range edits {
		edit := &edits[i]
		current, err := loadMemory(ctx, tx, edit.Before.ID)
		if err != nil {
			return err
		}
		if current.Version != edit.Before.Version {
			return fmt.Errorf("%w: snapshot changed", ErrConflict)
		}
		edit.After.Version = current.Version
		edit.After.Updated = s.now().UnixMilli()
		if err := s.put(ctx, tx, &edit.After); err != nil {
			return err
		}
	}
	return s.recordDream(ctx, tx, scope, owner, reason, dreamSummary(edits), edits)
}

func (s *Store) loadScopeMemories(ctx context.Context, scope, owner string, limit int) ([]Memory, error) {
	rows, err := s.db.QueryContext(ctx, `SELECT payload FROM memories
 WHERE scope=? AND owner=? AND archived='' ORDER BY updated DESC,rowid DESC LIMIT ?`, scope, owner, limit)
	if err != nil {
		return nil, err
	}
	return scanMemories(rows)
}

func decodeChanges(raw string) ([]dreamChange, error) {
	var changes []dreamChange
	err := json.Unmarshal([]byte(raw), &changes)
	return changes, err
}

func forgetFence(text string) string {
	tokens := tokenize(text)
	slices.Sort(tokens)
	return strings.Join(tokens, " ")
}

func forgottenFenceMatch(ctx context.Context, tx *sql.Tx, m Memory) (bool, error) {
	target := forgetFence(m.Text)
	if target == "" {
		return false, nil
	}
	rows, err := tx.QueryContext(ctx, `SELECT payload FROM memories
 WHERE scope=? AND owner=? AND archived='forgotten'`, m.Scope, m.Owner)
	if err != nil {
		return false, err
	}
	old, err := scanMemories(rows)
	if err != nil {
		return false, err
	}
	for _, f := range old {
		if forgetFence(f.Text) == target {
			return true, nil
		}
	}
	return false, nil
}
