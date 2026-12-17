package store

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"regexp"
	"strings"
	"time"
)

const DefaultMaxWakesPerHour = 10

var (
	ErrAlreadyExists = errors.New("already exists")
	ingressIDPattern = regexp.MustCompile(`^[a-z0-9][a-z0-9_-]{0,47}$`)
)

// NormalizeIngressSourceID trims and lowercases an ingress source slug and validates its charset.
func NormalizeIngressSourceID(raw string) (string, error) {
	id := strings.ToLower(strings.TrimSpace(raw))
	if !ingressIDPattern.MatchString(id) {
		return "", fmt.Errorf("invalid source id %q (must match ^[a-z0-9][a-z0-9_-]{0,47}$)", raw)
	}
	return id, nil
}

// NormalizeEventMode validates and defaults an event delivery mode.
func NormalizeEventMode(raw EventMode) (EventMode, error) {
	m := EventMode(strings.ToLower(strings.TrimSpace(string(raw))))
	if m == "" {
		return EventModeWake, nil
	}
	switch m {
	case EventModeWake, EventModeRecord, EventModeNotify:
		return m, nil
	default:
		return "", fmt.Errorf("invalid event mode %q (expected wake, record, or notify)", raw)
	}
}

func (s *Store) GetTopicByExternalKey(ctx context.Context, externalKey string) (Topic, error) {
	externalKey = strings.TrimSpace(externalKey)
	if externalKey == "" {
		return Topic{}, ErrNotFound
	}
	row := s.db.QueryRowContext(ctx, `SELECT `+topicSelectCols+` FROM topics t WHERE t.external_key = ?`, externalKey)
	t, err := scanTopic(row)
	if errors.Is(err, sql.ErrNoRows) {
		return Topic{}, ErrNotFound
	}
	if err != nil {
		return Topic{}, err
	}
	projs, err := s.listTopicProjects(ctx, t.ID)
	if err != nil {
		return Topic{}, err
	}
	t.Projects = projs
	return t, nil
}

const ingressSelectCols = `
	id, name, token_prefix, token_hash, hmac_secret,
	default_project_id, default_topic_id, default_targets_json, default_mode, permission_mode,
	max_wakes_per_hour, enabled, last_event_at, created_at, updated_at`

func scanIngressSourceSecret(r scanner) (IngressSourceSecret, error) {
	var src IngressSourceSecret
	var targetsRaw, modeRaw, lastEventRaw, createdRaw, updatedRaw string
	var enabledInt int
	err := r.Scan(
		&src.ID, &src.Name, &src.TokenPrefix, &src.TokenHash, &src.HMACSecret,
		&src.DefaultProjectID, &src.DefaultTopicID, &targetsRaw, &modeRaw, &src.PermissionMode,
		&src.MaxWakesPerHour, &enabledInt, &lastEventRaw, &createdRaw, &updatedRaw,
	)
	if err != nil {
		return IngressSourceSecret{}, err
	}
	src.HasToken = strings.TrimSpace(src.TokenHash) != ""
	src.HasHMACSecret = strings.TrimSpace(src.HMACSecret) != ""
	src.DefaultTargets = []string{}
	unmarshalJSON(targetsRaw, &src.DefaultTargets)
	if m, mErr := NormalizeEventMode(EventMode(modeRaw)); mErr == nil {
		src.DefaultMode = m
	} else {
		src.DefaultMode = EventModeWake
	}
	src.Enabled = enabledInt != 0
	if strings.TrimSpace(lastEventRaw) != "" {
		if t, pErr := time.Parse(time.RFC3339Nano, lastEventRaw); pErr == nil {
			src.LastEventAt = &t
		}
	}
	src.CreatedAt, _ = time.Parse(time.RFC3339Nano, createdRaw)
	src.UpdatedAt, _ = time.Parse(time.RFC3339Nano, updatedRaw)
	return src, nil
}

func (s *Store) ListIngressSources(ctx context.Context) ([]IngressSource, error) {
	rows, err := s.db.QueryContext(ctx, `SELECT `+ingressSelectCols+` FROM ingress_sources ORDER BY created_at ASC, id ASC`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	out := []IngressSource{}
	for rows.Next() {
		sec, err := scanIngressSourceSecret(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, sec.IngressSource)
	}
	return out, rows.Err()
}

func (s *Store) GetIngressSource(ctx context.Context, id string) (IngressSourceSecret, error) {
	id = strings.ToLower(strings.TrimSpace(id))
	if id == "" {
		return IngressSourceSecret{}, ErrNotFound
	}
	row := s.db.QueryRowContext(ctx, `SELECT `+ingressSelectCols+` FROM ingress_sources WHERE id = ?`, id)
	sec, err := scanIngressSourceSecret(row)
	if errors.Is(err, sql.ErrNoRows) {
		return IngressSourceSecret{}, ErrNotFound
	}
	return sec, err
}

func (s *Store) CreateIngressSource(ctx context.Context, src IngressSourceSecret) (IngressSource, error) {
	id, err := NormalizeIngressSourceID(src.ID)
	if err != nil {
		return IngressSource{}, err
	}
	if src.PermissionMode == "" {
		src.PermissionMode = PermissionReadOnly
	}
	switch src.PermissionMode {
	case PermissionFullAuto, PermissionAskUser, PermissionReadOnly:
	default:
		return IngressSource{}, errors.New("invalid source permission mode")
	}
	mode, err := NormalizeEventMode(src.DefaultMode)
	if err != nil {
		return IngressSource{}, err
	}
	name := strings.TrimSpace(src.Name)
	if name == "" {
		name = id
	}
	maxWakes := src.MaxWakesPerHour
	if maxWakes == 0 {
		maxWakes = DefaultMaxWakesPerHour
	}
	if src.DefaultTargets == nil {
		src.DefaultTargets = []string{}
	}
	now := time.Now().UTC().Format(time.RFC3339Nano)
	_, err = s.db.ExecContext(ctx, `
		INSERT INTO ingress_sources (
			id, name, token_prefix, token_hash, hmac_secret,
			default_project_id, default_topic_id, default_targets_json, default_mode,permission_mode,
			max_wakes_per_hour, enabled, last_event_at, created_at, updated_at
		) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '', ?, ?)`,
		id, name, strings.TrimSpace(src.TokenPrefix), strings.TrimSpace(src.TokenHash), strings.TrimSpace(src.HMACSecret),
		strings.TrimSpace(src.DefaultProjectID), strings.TrimSpace(src.DefaultTopicID), marshalJSON(src.DefaultTargets, "[]"),
		string(mode), src.PermissionMode, maxWakes, boolToInt(src.Enabled), now, now,
	)
	if err != nil {
		if strings.Contains(strings.ToLower(err.Error()), "unique") {
			return IngressSource{}, ErrAlreadyExists
		}
		return IngressSource{}, err
	}
	got, err := s.GetIngressSource(ctx, id)
	if err != nil {
		return IngressSource{}, err
	}
	return got.IngressSource, nil
}

func (s *Store) UpdateIngressSource(ctx context.Context, src IngressSourceSecret, updateToken bool, updateHMAC bool) (IngressSource, error) {
	existing, err := s.GetIngressSource(ctx, src.ID)
	if err != nil {
		return IngressSource{}, err
	}
	if src.PermissionMode == "" {
		src.PermissionMode = PermissionReadOnly
	}
	switch src.PermissionMode {
	case PermissionFullAuto, PermissionAskUser, PermissionReadOnly:
	default:
		return IngressSource{}, errors.New("invalid source permission mode")
	}
	mode, err := NormalizeEventMode(src.DefaultMode)
	if err != nil {
		return IngressSource{}, err
	}
	name := strings.TrimSpace(src.Name)
	if name == "" {
		name = existing.Name
	}
	tokenPrefix := existing.TokenPrefix
	tokenHash := existing.TokenHash
	if updateToken {
		tokenPrefix = strings.TrimSpace(src.TokenPrefix)
		tokenHash = strings.TrimSpace(src.TokenHash)
	}
	hmacSecret := existing.HMACSecret
	if updateHMAC {
		hmacSecret = strings.TrimSpace(src.HMACSecret)
	}
	targets := src.DefaultTargets
	if targets == nil {
		targets = existing.DefaultTargets
	}
	maxWakes := src.MaxWakesPerHour
	if maxWakes == 0 {
		maxWakes = DefaultMaxWakesPerHour
	}
	now := time.Now().UTC().Format(time.RFC3339Nano)
	_, err = s.db.ExecContext(ctx, `
		UPDATE ingress_sources SET
			name = ?, token_prefix = ?, token_hash = ?, hmac_secret = ?,
			default_project_id = ?, default_topic_id = ?, default_targets_json = ?,
			default_mode = ?,permission_mode=?, max_wakes_per_hour = ?, enabled = ?, updated_at = ?
		WHERE id = ?`,
		name, tokenPrefix, tokenHash, hmacSecret,
		strings.TrimSpace(src.DefaultProjectID), strings.TrimSpace(src.DefaultTopicID), marshalJSON(targets, "[]"),
		string(mode), src.PermissionMode, maxWakes, boolToInt(src.Enabled), now, existing.ID,
	)
	if err != nil {
		return IngressSource{}, err
	}
	got, err := s.GetIngressSource(ctx, existing.ID)
	if err != nil {
		return IngressSource{}, err
	}
	return got.IngressSource, nil
}

func (s *Store) DeleteIngressSource(ctx context.Context, id string) error {
	id = strings.ToLower(strings.TrimSpace(id))
	res, err := s.db.ExecContext(ctx, `DELETE FROM ingress_sources WHERE id = ?`, id)
	if err != nil {
		return err
	}
	n, _ := res.RowsAffected()
	if n == 0 {
		return ErrNotFound
	}
	return nil
}

func (s *Store) TouchIngressSourceLastEvent(ctx context.Context, id string, at time.Time) error {
	id = strings.ToLower(strings.TrimSpace(id))
	if id == "" {
		return nil
	}
	if at.IsZero() {
		at = time.Now().UTC()
	}
	_, err := s.db.ExecContext(ctx, `UPDATE ingress_sources SET last_event_at = ? WHERE id = ?`, at.UTC().Format(time.RFC3339Nano), id)
	return err
}

func (s *Store) CountRecentEventWakes(ctx context.Context, sourceID string, since time.Time) (int, error) {
	var count int
	err := s.db.QueryRowContext(ctx, `
		SELECT COUNT(*)
		FROM event_receipts
		WHERE source_id = ? AND woke = 1 AND created_at >= ?`,
		strings.ToLower(strings.TrimSpace(sourceID)), since.UTC().Format(time.RFC3339Nano),
	).Scan(&count)
	return count, err
}
