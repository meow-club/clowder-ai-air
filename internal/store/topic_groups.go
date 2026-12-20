package store

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"slices"
	"strings"
	"time"
	"unicode/utf8"
)

type groupList struct{ dest *[]string }

func (g groupList) Scan(src any) error {
	raw, ok := src.(string)
	if !ok {
		return errors.New("invalid project group list")
	}
	return json.Unmarshal([]byte(raw), g.dest)
}

const primaryProject = "(SELECT tp.project_id FROM topic_projects tp JOIN projects p ON p.id=tp.project_id WHERE tp.topic_id=topics.id ORDER BY tp.position,tp.added_at,p.name LIMIT 1)"

var ErrInvalidGroupName = errors.New("Invalid group name")
var ErrGroupConflict = errors.New("Group changed or name already exists")

type Assignment struct {
	TopicID   string  `json:"topicId"`
	GroupName string  `json:"groupName"`
	Expected  *string `json:"expectedGroupName,omitempty"`
}
type GroupChanges struct {
	Add           []string     `json:"addGroups,omitempty"`
	Remove        []string     `json:"removeGroups,omitempty"`
	Assignments   []Assignment `json:"assignments,omitempty"`
	Order         []string     `json:"order,omitempty"`
	ExpectedOrder *[]string    `json:"expectedOrder,omitempty"`
}
type GroupResult struct {
	Project  Project      `json:"project"`
	Updated  []Assignment `json:"updatedTopics"`
	Previous GroupChanges `json:"previous"`
}

// ReplaceGroup is set for rename and dissolution, including archived topics.
type GroupOperation struct {
	GroupChanges
	ReplaceGroup, Replacement string
}

func (s *Store) ChangeGroups(ctx context.Context, id string, op GroupOperation) (GroupResult, error) {
	var out GroupResult
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return out, err
	}
	defer tx.Rollback()
	p := &out.Project
	var created string
	if err = tx.QueryRowContext(ctx, "SELECT id,name,path,created_at,topic_groups_json FROM projects WHERE id=?", id).Scan(&p.ID, &p.Name, &p.Path, &created, groupList{&p.TopicGroups}); err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return out, ErrNotFound
		}
		return out, err
	}
	p.CreatedAt, _ = time.Parse(time.RFC3339Nano, created)
	before := slices.Clone(p.TopicGroups)
	if op.ExpectedOrder != nil && !slices.Equal(before, *op.ExpectedOrder) {
		return out, ErrGroupConflict
	}
	if op.ReplaceGroup != "" {
		if op.ReplaceGroup == op.Replacement {
			if !slices.Contains(before, op.ReplaceGroup) {
				return out, ErrGroupConflict
			}
			out.Updated = []Assignment{}
			return out, nil
		}
		op.Remove = []string{op.ReplaceGroup}
		if op.Replacement != "" {
			op.Add = []string{op.Replacement}
			op.Order = slices.Clone(before)
			if i := slices.Index(before, op.ReplaceGroup); i >= 0 {
				op.Order[i] = op.Replacement
			}
		}
	}
	for _, name := range op.Remove {
		i := slices.Index(p.TopicGroups, name)
		if i < 0 {
			return out, ErrGroupConflict
		}
		p.TopicGroups = slices.Delete(p.TopicGroups, i, i+1)
		out.Previous.Add = append(out.Previous.Add, name)
	}
	for _, raw := range op.Add {
		name := strings.TrimSpace(raw)
		if name == "" || utf8.RuneCountInString(name) > 60 {
			return out, ErrInvalidGroupName
		}
		if slices.Contains(p.TopicGroups, name) {
			return out, ErrGroupConflict
		}
		p.TopicGroups = append(p.TopicGroups, name)
		out.Previous.Remove = append(out.Previous.Remove, name)
	}
	if op.Order != nil {
		if len(op.Order) != len(p.TopicGroups) {
			return out, ErrGroupConflict
		}
		for _, n := range p.TopicGroups {
			if !slices.Contains(op.Order, n) {
				return out, ErrGroupConflict
			}
		}
		p.TopicGroups = op.Order
	}
	if !slices.Equal(before, p.TopicGroups) {
		out.Previous.Order = before
		out.Previous.ExpectedOrder = &p.TopicGroups
	}
	rows, err := tx.QueryContext(ctx, "SELECT id,group_name,external_key FROM topics WHERE "+primaryProject+"=?", id)
	if err != nil {
		return out, err
	}
	defer rows.Close()
	current := map[string]string{}
	for rows.Next() {
		var tid, name, key string
		if err = rows.Scan(&tid, &name, &key); err != nil {
			return out, err
		}
		if key == CompanionTopicExternalKey {
			continue
		}
		current[tid] = name
		if op.ReplaceGroup != "" && name == op.ReplaceGroup {
			op.Assignments = append(op.Assignments, Assignment{TopicID: tid, GroupName: op.Replacement})
		}
	}
	if err = rows.Err(); err != nil {
		return out, err
	}
	out.Updated = []Assignment{}
	for _, a := range op.Assignments {
		old, ok := current[a.TopicID]
		if !ok || a.Expected != nil && old != *a.Expected {
			return out, ErrGroupConflict
		}
		delete(current, a.TopicID)
		a.GroupName = strings.TrimSpace(a.GroupName)
		if a.GroupName != "" && !slices.Contains(p.TopicGroups, a.GroupName) {
			return out, ErrGroupConflict
		}
		if old == a.GroupName {
			continue
		}
		out.Previous.Assignments = append(out.Previous.Assignments, Assignment{a.TopicID, old, &a.GroupName})
		a.Expected = nil
		out.Updated = append(out.Updated, a)
	}
	for _, n := range current {
		if slices.Contains(op.Remove, n) {
			return out, ErrGroupConflict
		}
	}
	if !slices.Equal(before, p.TopicGroups) {
		data, err := json.Marshal(p.TopicGroups)
		if err != nil {
			return out, err
		}
		if _, err = tx.ExecContext(ctx, "UPDATE projects SET topic_groups_json=? WHERE id=?", string(data), id); err != nil {
			return out, err
		}
	}
	for _, a := range out.Updated {
		if _, err = tx.ExecContext(ctx, "UPDATE topics SET group_name=? WHERE id=?", a.GroupName, a.TopicID); err != nil {
			return out, err
		}
	}
	return out, tx.Commit()
}
