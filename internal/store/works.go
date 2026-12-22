package store

import (
	"context"
	"crypto/sha1"
	"database/sql"
	"encoding/hex"
	"errors"
	"fmt"
	"strings"
	"time"
	"unicode"

	"github.com/google/uuid"
)

// PublishWorkParams holds metadata for creating or appending a new version to a work.
type PublishWorkParams struct {
	Slug        string
	Title       string
	Kind        WorkKind
	TopicID     string
	TopicTitle  string
	ProjectName string
	AgentID     string
	AgentName   string
	FileName    string
	MimeType    string
	Note        string
	Excerpt     string
	SourcePath  string
	MessageID   string
}

// ListWorksFilter constrains ListWorks queries.
type ListWorksFilter struct {
	TopicID string
	Kind    WorkKind
	Query   string
	Limit   int
}

// NormalizeWorkSlug turns a user/agent supplied slug or fallback filename into a clean,
// URL-safe, deterministic identifier.
func NormalizeWorkSlug(raw, fallbackSeed string) string {
	cleaned := slugify(raw)
	if cleaned != "" {
		return cleaned
	}
	cleaned = slugify(fallbackSeed)
	if cleaned != "" {
		return cleaned
	}
	sum := sha1.Sum([]byte(raw + "|" + fallbackSeed + "|" + uuid.NewString()))
	return "work-" + hex.EncodeToString(sum[:4])
}

func slugify(s string) string {
	s = strings.TrimSpace(strings.ToLower(s))
	if s == "" {
		return ""
	}
	var b strings.Builder
	prevDash := false
	for _, r := range s {
		switch {
		case (r >= 'a' && r <= 'z') || (r >= '0' && r <= '9'):
			b.WriteRune(r)
			prevDash = false
		case unicode.Is(unicode.Han, r):
			b.WriteRune(r)
			prevDash = false
		case r == '-' || r == '_' || r == ' ' || r == '.' || r == '/':
			if !prevDash && b.Len() > 0 {
				b.WriteByte('-')
				prevDash = true
			}
		}
		if b.Len() >= 72 {
			break
		}
	}
	out := strings.Trim(b.String(), "-")
	return out
}

// PublishWork atomically creates a new work (or appends version N+1 when slug already exists).
// writeSnapshot is invoked inside the write transaction with the allocated (workID, version)
// so immutable snapshot paths are collision-free and rolled back on failure.
func (s *Store) PublishWork(
	ctx context.Context,
	p PublishWorkParams,
	writeSnapshot func(workID string, version int) (storageRelPath string, sizeBytes int64, err error),
) (Work, WorkVersion, error) {
	if err := normalizePublishWorkParams(&p); err != nil {
		return Work{}, WorkVersion{}, err
	}
	now := time.Now().UTC()
	nowStr := formatSortableTimestamp(now)

	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return Work{}, WorkVersion{}, err
	}
	defer func() { _ = tx.Rollback() }()

	w, isNew, err := resolvePublishedWorkTx(ctx, tx, p, now)
	if err != nil {
		return Work{}, WorkVersion{}, err
	}

	var storageRelPath string
	var sizeBytes int64
	if writeSnapshot != nil {
		storageRelPath, sizeBytes, err = writeSnapshot(w.ID, w.LatestVersion)
		if err != nil {
			return Work{}, WorkVersion{}, err
		}
	}

	if err := upsertWorkTx(ctx, tx, w, isNew, nowStr); err != nil {
		return Work{}, WorkVersion{}, err
	}

	ver := WorkVersion{
		ID:             "wv_" + uuid.NewString()[:10],
		WorkID:         w.ID,
		Version:        w.LatestVersion,
		FileName:       p.FileName,
		MimeType:       p.MimeType,
		SizeBytes:      sizeBytes,
		Note:           strings.TrimSpace(p.Note),
		Excerpt:        strings.TrimSpace(p.Excerpt),
		SourcePath:     strings.TrimSpace(p.SourcePath),
		StorageRelPath: storageRelPath,
		MessageID:      strings.TrimSpace(p.MessageID),
		AgentID:        strings.TrimSpace(p.AgentID),
		AgentName:      strings.TrimSpace(p.AgentName),
		CreatedAt:      now,
	}
	if err := insertWorkVersionTx(ctx, tx, ver, nowStr); err != nil {
		return Work{}, WorkVersion{}, err
	}
	if err := tx.Commit(); err != nil {
		return Work{}, WorkVersion{}, err
	}

	vCopy := ver
	w.Latest = &vCopy
	return w, ver, nil
}

func normalizePublishWorkParams(p *PublishWorkParams) error {
	p.Slug = strings.TrimSpace(p.Slug)
	p.Title = strings.TrimSpace(p.Title)
	p.FileName = strings.TrimSpace(p.FileName)
	p.MimeType = strings.TrimSpace(p.MimeType)
	if p.Slug == "" {
		return errors.New("work slug is required")
	}
	if p.Title == "" {
		p.Title = p.FileName
	}
	if err := CheckMaxRunes("title", p.Title, MaxTitleRunes); err != nil {
		return err
	}
	if err := CheckMaxRunes("note", p.Note, MaxSummaryRunes); err != nil {
		return err
	}
	if p.FileName == "" {
		return errors.New("work fileName is required")
	}
	if p.Kind == "" {
		p.Kind = WorkKindDoc
	}
	if p.MimeType == "" {
		p.MimeType = "application/octet-stream"
	}
	return nil
}

func resolvePublishedWorkTx(ctx context.Context, tx *sql.Tx, p PublishWorkParams, now time.Time) (Work, bool, error) {
	var w Work
	var createdRaw, updatedRaw, kindRaw string
	err := tx.QueryRowContext(ctx, `
		SELECT id, slug, title, kind, topic_id, topic_title, project_name, agent_id, agent_name, latest_version, created_at, updated_at
		FROM works WHERE slug = ?`, p.Slug,
	).Scan(
		&w.ID, &w.Slug, &w.Title, &kindRaw, &w.TopicID, &w.TopicTitle,
		&w.ProjectName, &w.AgentID, &w.AgentName, &w.LatestVersion, &createdRaw, &updatedRaw,
	)
	if errors.Is(err, sql.ErrNoRows) {
		return Work{
			ID:            "wk_" + uuid.NewString()[:10],
			Slug:          p.Slug,
			Title:         p.Title,
			Kind:          p.Kind,
			TopicID:       strings.TrimSpace(p.TopicID),
			TopicTitle:    strings.TrimSpace(p.TopicTitle),
			ProjectName:   strings.TrimSpace(p.ProjectName),
			AgentID:       strings.TrimSpace(p.AgentID),
			AgentName:     strings.TrimSpace(p.AgentName),
			LatestVersion: 1,
			CreatedAt:     now,
			UpdatedAt:     now,
		}, true, nil
	}
	if err != nil {
		return Work{}, false, err
	}
	w.Kind = WorkKind(kindRaw)
	w.CreatedAt, _ = time.Parse(time.RFC3339Nano, createdRaw)
	w.LatestVersion++
	w.UpdatedAt = now
	if p.Title != "" {
		w.Title = p.Title
	}
	if p.Kind != "" {
		w.Kind = p.Kind
	}
	if v := strings.TrimSpace(p.TopicID); v != "" {
		w.TopicID = v
	}
	if v := strings.TrimSpace(p.TopicTitle); v != "" {
		w.TopicTitle = v
	}
	if v := strings.TrimSpace(p.ProjectName); v != "" {
		w.ProjectName = v
	}
	if v := strings.TrimSpace(p.AgentID); v != "" {
		w.AgentID = v
	}
	if v := strings.TrimSpace(p.AgentName); v != "" {
		w.AgentName = v
	}
	return w, false, nil
}

func upsertWorkTx(ctx context.Context, tx *sql.Tx, w Work, isNew bool, nowStr string) error {
	if isNew {
		_, err := tx.ExecContext(ctx, `
			INSERT INTO works (
				id, slug, title, kind, topic_id, topic_title, project_name,
				agent_id, agent_name, latest_version, created_at, updated_at
			) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			w.ID, w.Slug, w.Title, string(w.Kind), w.TopicID, w.TopicTitle, w.ProjectName,
			w.AgentID, w.AgentName, w.LatestVersion, nowStr, nowStr,
		)
		return err
	}
	_, err := tx.ExecContext(ctx, `
		UPDATE works SET
			title = ?, kind = ?, topic_id = ?, topic_title = ?, project_name = ?,
			agent_id = ?, agent_name = ?, latest_version = ?, updated_at = ?
		WHERE id = ?`,
		w.Title, string(w.Kind), w.TopicID, w.TopicTitle, w.ProjectName,
		w.AgentID, w.AgentName, w.LatestVersion, nowStr, w.ID,
	)
	return err
}

func insertWorkVersionTx(ctx context.Context, tx *sql.Tx, ver WorkVersion, nowStr string) error {
	_, err := tx.ExecContext(ctx, `
		INSERT INTO work_versions (
			id, work_id, version, file_name, mime_type, size_bytes, note, excerpt,
			source_path, storage_rel_path, message_id, agent_id, agent_name, created_at
		) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		ver.ID, ver.WorkID, ver.Version, ver.FileName, ver.MimeType, ver.SizeBytes, ver.Note, ver.Excerpt,
		ver.SourcePath, ver.StorageRelPath, ver.MessageID, ver.AgentID, ver.AgentName, nowStr,
	)
	return err
}

// NewWorkCardRef builds the compact work pointer pinned to a specific published
// version, shared by message cards and decision-card materials.
func NewWorkCardRef(work Work, version WorkVersion) WorkCardRef {
	return WorkCardRef{
		AgentName: version.AgentName,
		WorkID:    work.ID,
		Slug:      work.Slug,
		Title:     work.Title,
		Kind:      work.Kind,
		Version:   version.Version,
		FileName:  version.FileName,
		Note:      version.Note,
	}
}

// SetWorkVersionMessageID binds the published version to the topic notification message ID.
func (s *Store) SetWorkVersionMessageID(ctx context.Context, versionID, messageID string) error {
	_, err := s.db.ExecContext(ctx, `UPDATE work_versions SET message_id = ? WHERE id = ?`, strings.TrimSpace(messageID), strings.TrimSpace(versionID))
	return err
}

// ListWorks returns works ordered by most recently updated, each populated with its Latest version.
func (s *Store) ListWorks(ctx context.Context, f ListWorksFilter) ([]Work, error) {
	var conds []string
	var args []any

	if tid := strings.TrimSpace(f.TopicID); tid != "" {
		conds = append(conds, `w.topic_id = ?`)
		args = append(args, tid)
	}
	if f.Kind != "" {
		conds = append(conds, `w.kind = ?`)
		args = append(args, string(f.Kind))
	}
	if q := strings.TrimSpace(f.Query); q != "" {
		like := "%" + strings.ToLower(q) + "%"
		conds = append(conds, `(LOWER(w.title) LIKE ? OR LOWER(w.slug) LIKE ? OR LOWER(w.topic_title) LIKE ? OR LOWER(w.project_name) LIKE ? OR LOWER(w.agent_name) LIKE ?)`)
		args = append(args, like, like, like, like, like)
	}

	query := `
		SELECT
			w.id, w.slug, w.title, w.kind, w.topic_id, w.topic_title, w.project_name,
			w.agent_id, w.agent_name, w.latest_version, w.created_at, w.updated_at,
			v.id, v.version, v.file_name, v.mime_type, v.size_bytes, v.note, v.excerpt,
			v.source_path, v.storage_rel_path, v.message_id, v.agent_id, v.agent_name, v.created_at
		FROM works w
		LEFT JOIN work_versions v ON v.work_id = w.id AND v.version = w.latest_version`
	if len(conds) > 0 {
		query += " WHERE " + strings.Join(conds, " AND ")
	}
	query += " ORDER BY w.updated_at DESC"
	if f.Limit > 0 {
		query += fmt.Sprintf(" LIMIT %d", f.Limit)
	}

	rows, err := s.db.QueryContext(ctx, query, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	out := []Work{}
	for rows.Next() {
		var w Work
		var kindRaw, wCreated, wUpdated string
		var vID, vFileName, vMime, vNote, vExcerpt, vSource, vStorage, vMsgID, vAgentID, vAgentName, vCreated sql.NullString
		var vVer, vSize sql.NullInt64

		err := rows.Scan(
			&w.ID, &w.Slug, &w.Title, &kindRaw, &w.TopicID, &w.TopicTitle, &w.ProjectName,
			&w.AgentID, &w.AgentName, &w.LatestVersion, &wCreated, &wUpdated,
			&vID, &vVer, &vFileName, &vMime, &vSize, &vNote, &vExcerpt,
			&vSource, &vStorage, &vMsgID, &vAgentID, &vAgentName, &vCreated,
		)
		if err != nil {
			return nil, err
		}
		w.Kind = WorkKind(kindRaw)
		w.CreatedAt, _ = time.Parse(time.RFC3339Nano, wCreated)
		w.UpdatedAt, _ = time.Parse(time.RFC3339Nano, wUpdated)
		if vID.Valid {
			ver := WorkVersion{
				ID:             vID.String,
				WorkID:         w.ID,
				Version:        int(vVer.Int64),
				FileName:       vFileName.String,
				MimeType:       vMime.String,
				SizeBytes:      vSize.Int64,
				Note:           vNote.String,
				Excerpt:        vExcerpt.String,
				SourcePath:     vSource.String,
				StorageRelPath: vStorage.String,
				MessageID:      vMsgID.String,
				AgentID:        vAgentID.String,
				AgentName:      vAgentName.String,
			}
			ver.CreatedAt, _ = time.Parse(time.RFC3339Nano, vCreated.String)
			w.Latest = &ver
		}
		out = append(out, w)
	}
	return out, rows.Err()
}

// GetWork fetches a work by ID or slug along with all versions (newest first).
func (s *Store) GetWork(ctx context.Context, idOrSlug string) (Work, error) {
	key := strings.TrimSpace(idOrSlug)
	if key == "" {
		return Work{}, ErrNotFound
	}
	var w Work
	var kindRaw, createdRaw, updatedRaw string
	err := s.db.QueryRowContext(ctx, `
		SELECT id, slug, title, kind, topic_id, topic_title, project_name, agent_id, agent_name, latest_version, created_at, updated_at
		FROM works WHERE id = ? OR slug = ?`, key, key,
	).Scan(
		&w.ID, &w.Slug, &w.Title, &kindRaw, &w.TopicID, &w.TopicTitle,
		&w.ProjectName, &w.AgentID, &w.AgentName, &w.LatestVersion, &createdRaw, &updatedRaw,
	)
	if errors.Is(err, sql.ErrNoRows) {
		return Work{}, ErrNotFound
	}
	if err != nil {
		return Work{}, err
	}
	w.Kind = WorkKind(kindRaw)
	w.CreatedAt, _ = time.Parse(time.RFC3339Nano, createdRaw)
	w.UpdatedAt, _ = time.Parse(time.RFC3339Nano, updatedRaw)

	versions, err := s.ListWorkVersions(ctx, w.ID)
	if err != nil {
		return Work{}, err
	}
	w.Versions = versions
	if len(versions) > 0 {
		vCopy := versions[0]
		w.Latest = &vCopy
	}
	return w, nil
}

// ListWorkVersions lists all versions of a work ordered from newest to oldest.
func (s *Store) ListWorkVersions(ctx context.Context, workID string) ([]WorkVersion, error) {
	rows, err := s.db.QueryContext(ctx, `
		SELECT id, work_id, version, file_name, mime_type, size_bytes, note, excerpt,
		       source_path, storage_rel_path, message_id, agent_id, agent_name, created_at
		FROM work_versions
		WHERE work_id = ?
		ORDER BY version DESC`, workID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	out := []WorkVersion{}
	for rows.Next() {
		var v WorkVersion
		var createdRaw string
		if err := rows.Scan(
			&v.ID, &v.WorkID, &v.Version, &v.FileName, &v.MimeType, &v.SizeBytes,
			&v.Note, &v.Excerpt, &v.SourcePath, &v.StorageRelPath, &v.MessageID,
			&v.AgentID, &v.AgentName, &createdRaw,
		); err != nil {
			return nil, err
		}
		v.CreatedAt, _ = time.Parse(time.RFC3339Nano, createdRaw)
		out = append(out, v)
	}
	return out, rows.Err()
}

// GetWorkVersion fetches a specific version record of a work.
func (s *Store) GetWorkVersion(ctx context.Context, workID string, version int) (WorkVersion, error) {
	var v WorkVersion
	var createdRaw string
	err := s.db.QueryRowContext(ctx, `
		SELECT id, work_id, version, file_name, mime_type, size_bytes, note, excerpt,
		       source_path, storage_rel_path, message_id, agent_id, agent_name, created_at
		FROM work_versions
		WHERE work_id = ? AND version = ?`, workID, version,
	).Scan(
		&v.ID, &v.WorkID, &v.Version, &v.FileName, &v.MimeType, &v.SizeBytes,
		&v.Note, &v.Excerpt, &v.SourcePath, &v.StorageRelPath, &v.MessageID,
		&v.AgentID, &v.AgentName, &createdRaw,
	)
	if errors.Is(err, sql.ErrNoRows) {
		return WorkVersion{}, ErrNotFound
	}
	if err != nil {
		return WorkVersion{}, err
	}
	v.CreatedAt, _ = time.Parse(time.RFC3339Nano, createdRaw)
	return v, nil
}

// UpdateWorkTitle renames a work without changing its version history.
func (s *Store) UpdateWorkTitle(ctx context.Context, id, title string) (Work, error) {
	title = strings.TrimSpace(title)
	if title == "" {
		return Work{}, errors.New("title is required")
	}
	if err := CheckMaxRunes("title", title, MaxTitleRunes); err != nil {
		return Work{}, err
	}
	now := formatSortableTimestamp(time.Now())
	res, err := s.db.ExecContext(ctx, `UPDATE works SET title = ?, updated_at = ? WHERE id = ?`, title, now, id)
	if err != nil {
		return Work{}, err
	}
	n, _ := res.RowsAffected()
	if n == 0 {
		return Work{}, ErrNotFound
	}
	return s.GetWork(ctx, id)
}

// DeleteWork removes a work and cascades its versions in SQLite.
func (s *Store) DeleteWork(ctx context.Context, id string) (Work, error) {
	w, err := s.GetWork(ctx, id)
	if err != nil {
		return Work{}, err
	}
	if _, err := s.db.ExecContext(ctx, `DELETE FROM works WHERE id = ?`, w.ID); err != nil {
		return Work{}, err
	}
	return w, nil
}
