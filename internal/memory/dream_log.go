package memory

import (
	"context"
	"database/sql"
	"encoding/json"
	"strings"
)

type dreamChange struct {
	Before  Memory  `json:"before"`
	After   Memory  `json:"after"`
	Related *Memory `json:"related,omitempty"`
	Action  string  `json:"action"`
}

type memRowState struct {
	exists   bool
	archived string
}

func (s *Store) loadMemoryStates(ctx context.Context, ids []string) (map[string]memRowState, error) {
	states := make(map[string]memRowState)
	if len(ids) == 0 {
		return states, nil
	}
	seen := make(map[string]struct{}, len(ids))
	uniq := make([]string, 0, len(ids))
	for _, id := range ids {
		if id == "" {
			continue
		}
		if _, ok := seen[id]; ok {
			continue
		}
		seen[id] = struct{}{}
		uniq = append(uniq, id)
	}
	const chunk = 400
	for i := 0; i < len(uniq); i += chunk {
		end := i + chunk
		if end > len(uniq) {
			end = len(uniq)
		}
		part := uniq[i:end]
		marks := strings.Repeat("?,", len(part)-1) + "?"
		args := make([]any, len(part))
		for j, id := range part {
			args[j] = id
		}
		// perf:allow chunked batch IN query (up to 400 IDs per statement)
		rows, err := s.db.QueryContext(ctx, "SELECT id,archived FROM memories WHERE id IN ("+marks+")", args...)
		if err != nil {
			return nil, err
		}
		for rows.Next() {
			var id, archived string
			if err := rows.Scan(&id, &archived); err != nil {
				_ = rows.Close()
				return nil, err
			}
			states[id] = memRowState{exists: true, archived: archived}
		}
		if err := rows.Err(); err != nil {
			_ = rows.Close()
			return nil, err
		}
		if err := rows.Close(); err != nil {
			return nil, err
		}
	}
	return states, nil
}

func (s *Store) loadForgottenMatches(ctx context.Context, refs []Memory) (map[string]bool, error) {
	matches := make(map[string]bool)
	if len(refs) == 0 {
		return matches, nil
	}
	type scopeOwner struct{ scope, owner string }
	groups := make(map[scopeOwner][]string)
	seen := make(map[string]struct{}, len(refs))
	for _, m := range refs {
		if m.Text == "" {
			continue
		}
		fp := fingerprint(m.Text)
		k := m.Scope + "\x00" + m.Owner + "\x00" + fp
		if _, ok := seen[k]; ok {
			continue
		}
		seen[k] = struct{}{}
		so := scopeOwner{m.Scope, m.Owner}
		groups[so] = append(groups[so], fp)
	}
	const chunk = 400
	for so, fps := range groups {
		for i := 0; i < len(fps); i += chunk {
			end := i + chunk
			if end > len(fps) {
				end = len(fps)
			}
			part := fps[i:end]
			marks := strings.Repeat("?,", len(part)-1) + "?"
			args := make([]any, 0, len(part)+2)
			args = append(args, so.scope, so.owner)
			for _, fp := range part {
				args = append(args, fp)
			}
			// perf:allow chunked batch IN query per (scope, owner) using memories_fp index
			rows, err := s.db.QueryContext(ctx, "SELECT fingerprint FROM memories WHERE scope=? AND owner=? AND archived='forgotten' AND fingerprint IN ("+marks+")", args...)
			if err != nil {
				return nil, err
			}
			for rows.Next() {
				var fp string
				if err := rows.Scan(&fp); err != nil {
					_ = rows.Close()
					return nil, err
				}
				matches[so.scope+"\x00"+so.owner+"\x00"+fp] = true
			}
			if err := rows.Err(); err != nil {
				_ = rows.Close()
				return nil, err
			}
			if err := rows.Close(); err != nil {
				return nil, err
			}
		}
	}
	return matches, nil
}

func isMemoryForgotten(m Memory, states map[string]memRowState, fpMatches map[string]bool) bool {
	if m.Archived == "forgotten" {
		return true
	}
	if st, ok := states[m.ID]; ok && st.archived == "forgotten" {
		return true
	}
	return fpMatches[m.Scope+"\x00"+m.Owner+"\x00"+fingerprint(m.Text)]
}

func dreamPreviewText(text string) string {
	collapsed := strings.Join(strings.Fields(text), " ")
	if collapsed == "" {
		return ""
	}
	runes := []rune(collapsed)
	if len(runes) > 48 {
		return string(runes[:48]) + "…"
	}
	return collapsed
}

func (s *Store) ListDreams(ctx context.Context) ([]DreamRunView, error) {
	if s == nil {
		return nil, sql.ErrConnDone
	}
	rows, err := s.db.QueryContext(ctx, "SELECT id,scope,owner,at,reason,summary,changes,rolled_back FROM dream_runs ORDER BY at DESC,rowid DESC LIMIT 100")
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	type dreamRow struct {
		id, scope, owner, reason, summary string
		at, rb                            int64
		changes                           []dreamChange
	}
	rawRows := []dreamRow{}
	ids := []string{}
	refs := []Memory{}
	for rows.Next() {
		var r dreamRow
		var raw string
		if err := rows.Scan(&r.id, &r.scope, &r.owner, &r.at, &r.reason, &r.summary, &raw, &r.rb); err != nil {
			return nil, err
		}
		if raw != "" {
			_ = json.Unmarshal([]byte(raw), &r.changes)
		}
		if len(r.changes) > 0 {
			first := r.changes[0]
			if first.Before.ID != "" {
				ids = append(ids, first.Before.ID)
			}
			if first.After.ID != "" {
				ids = append(ids, first.After.ID)
			}
			refs = append(refs, first.Before)
		}
		rawRows = append(rawRows, r)
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	states, err := s.loadMemoryStates(ctx, ids)
	if err != nil {
		return nil, err
	}
	fpMatches, err := s.loadForgottenMatches(ctx, refs)
	if err != nil {
		return nil, err
	}
	out := make([]DreamRunView, 0, len(rawRows))
	for _, r := range rawRows {
		view := DreamRunView{
			ID:          r.id,
			CreatedAt:   nowRFC3339(r.at),
			Summary:     r.summary,
			RolledBack:  r.rb != 0,
			Reason:      r.reason,
			Scope:       r.scope,
			Owner:       r.owner,
			ChangeCount: len(r.changes),
		}
		if len(r.changes) > 0 {
			first := r.changes[0]
			hidden := isMemoryForgotten(first.Before, states, fpMatches) ||
				(first.After.ID != "" && states[first.After.ID].archived == "forgotten")
			if hidden {
				view.PreviewHidden = true
			} else {
				view.Preview = dreamPreviewText(first.Before.Text)
			}
		}
		out = append(out, view)
	}
	return out, nil
}

func (s *Store) GetDreamDetail(ctx context.Context, id string) (DreamDetailView, error) {
	if s == nil {
		return DreamDetailView{}, sql.ErrConnDone
	}
	id = strings.TrimSpace(id)
	if id == "" {
		return DreamDetailView{}, ErrInvalid
	}
	var scope, owner, reason, summary, raw string
	var at, rb int64
	err := s.db.QueryRowContext(ctx, "SELECT scope,owner,at,reason,summary,changes,rolled_back FROM dream_runs WHERE id=?", id).
		Scan(&scope, &owner, &at, &reason, &summary, &raw, &rb)
	if err == sql.ErrNoRows {
		return DreamDetailView{}, ErrNotFound
	}
	if err != nil {
		return DreamDetailView{}, err
	}
	var changes []dreamChange
	if raw != "" {
		if err := json.Unmarshal([]byte(raw), &changes); err != nil {
			return DreamDetailView{}, err
		}
	}
	ids := make([]string, 0, len(changes)*3)
	refs := make([]Memory, 0, len(changes)*2)
	for _, ch := range changes {
		if ch.Before.ID != "" {
			ids = append(ids, ch.Before.ID)
		}
		if ch.After.ID != "" {
			ids = append(ids, ch.After.ID)
		}
		refs = append(refs, ch.Before)
		if ch.Related != nil {
			if ch.Related.ID != "" {
				ids = append(ids, ch.Related.ID)
			}
			refs = append(refs, *ch.Related)
		}
	}
	states, err := s.loadMemoryStates(ctx, ids)
	if err != nil {
		return DreamDetailView{}, err
	}
	fpMatches, err := s.loadForgottenMatches(ctx, refs)
	if err != nil {
		return DreamDetailView{}, err
	}
	rolledBack := rb != 0
	views := make([]DreamChangeView, 0, len(changes))
	for _, ch := range changes {
		cv := DreamChangeView{
			Action: ch.Action,
			After:  DreamAfterView{Archived: ch.After.Archived},
		}
		beforeForgotten := isMemoryForgotten(ch.Before, states, fpMatches) ||
			(ch.After.ID != "" && states[ch.After.ID].archived == "forgotten")
		if beforeForgotten {
			cv.Unavailable = "forgotten"
			cv.Restorable = false
		} else {
			cv.Before = &DreamRefView{ID: ch.Before.ID, Kind: ch.Before.Kind, Text: ch.Before.Text}
			if !states[ch.After.ID].exists {
				cv.Unavailable = "missing"
				cv.Restorable = false
			} else if !rolledBack {
				cv.Restorable = true
			}
		}
		if ch.Related != nil {
			if isMemoryForgotten(*ch.Related, states, fpMatches) {
				cv.RelatedUnavailable = "forgotten"
			} else {
				cv.Related = &DreamRefView{ID: ch.Related.ID, Kind: ch.Related.Kind, Text: ch.Related.Text}
			}
		}
		views = append(views, cv)
	}
	return DreamDetailView{
		ID:          id,
		CreatedAt:   nowRFC3339(at),
		Reason:      reason,
		Scope:       scope,
		Owner:       owner,
		Summary:     summary,
		ChangeCount: len(changes),
		RolledBack:  rolledBack,
		Changes:     views,
	}, nil
}
