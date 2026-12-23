package store

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/meow-club/clowder-ai-air/internal/procutil"
)

const topicSelectCols = `
	t.group_name, t.id, t.title, t.title_source, t.external_key, t.schedule_id, t.status, t.status_note, t.needs_reply_note, t.last_read_seq,
	MAX(
		(SELECT COUNT(*) FROM messages m
		 WHERE m.topic_id = t.id
		   AND (m.channel = '' OR m.channel = 'public')
		   AND m.sender_type IN ('agent', 'event', 'schedule')
		   AND m.status = 'complete'
		   AND m.seq > t.last_read_seq),
		CASE WHEN t.manual_unread != 0 THEN 1 ELSE 0 END
	) AS unread_count,
	t.lead_agent_id, t.endless_mode, t.endless_rounds, t.endless_goal, t.endless_goal_source, t.source_topic_id, t.source_message_id, t.spawn_depth, t.return_topic_id, t.return_agent_id, t.preferred_agent_ids_json, t.agent_efforts_json, t.pinned, t.sort_order, t.archived_at, t.dm_count_used, t.created_at, t.updated_at, t.last_activity_at`

// topicActiveOrderClause keeps pinned topics anchored at the top in user-defined sort_order,
// while unpinned topics automatically float by most recent real public interaction (last_activity_at).
const topicActiveOrderClause = `ORDER BY t.pinned DESC, CASE WHEN t.pinned = 1 THEN t.sort_order ELSE 0 END ASC, COALESCE(NULLIF(t.last_activity_at, ''), t.updated_at) DESC, t.id ASC`

// --- Projects ---

func (s *Store) ListProjects(ctx context.Context) ([]Project, error) {
	rows, err := s.db.QueryContext(ctx, `SELECT `+groupProjectColumns+groupProjectFrom+` ORDER BY p.name ASC, p.created_at ASC`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []Project{}
	for rows.Next() {
		p, err := scanGroupProject(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, p)
	}
	return out, rows.Err()
}

func (s *Store) getProjectByPath(ctx context.Context, cleanPath string) (Project, error) {
	pathKey := s.projectPathKey(cleanPath)
	var existing Project
	var createdRaw string
	err := s.db.QueryRowContext(ctx,
		`SELECT id, name, path, created_at, topic_groups_json
		 FROM projects
		 WHERE path_key = ? OR (path_key = '' AND path = ?)
		 ORDER BY CASE WHEN path_key = ? THEN 0 ELSE 1 END, created_at ASC, id ASC
		 LIMIT 1`,
		pathKey, cleanPath, pathKey,
	).Scan(&existing.ID, &existing.Name, &existing.Path, &createdRaw, groupList{&existing.TopicGroups})
	if err == nil {
		existing.CreatedAt, _ = time.Parse(time.RFC3339Nano, createdRaw)
		return existing, nil
	}
	if !errors.Is(err, sql.ErrNoRows) || pathKey == "" {
		return Project{}, err
	}
	// ADR 014 hot-handover fallback: an older draining binary may insert a legacy
	// row with path_key = '' and an un-normalized path (e.g., Windows 8.3 short
	// name, trailing dot, or case/slash variant). Scan only unbackfilled rows
	// (empty in steady state) and match by canonical path_key.
	return s.findLegacyProjectByPathKey(ctx, pathKey)
}

func (s *Store) findLegacyProjectByPathKey(ctx context.Context, pathKey string) (Project, error) {
	rows, err := s.db.QueryContext(ctx,
		`SELECT id, name, path, created_at, topic_groups_json
		 FROM projects
		 WHERE path_key = ''
		 ORDER BY created_at ASC, id ASC`,
	)
	if err != nil {
		return Project{}, err
	}
	defer rows.Close()
	for rows.Next() {
		var cand Project
		var createdRaw string
		if err := rows.Scan(&cand.ID, &cand.Name, &cand.Path, &createdRaw, groupList{&cand.TopicGroups}); err != nil {
			return Project{}, err
		}
		if s.projectPathKey(cand.Path) == pathKey {
			cand.CreatedAt, _ = time.Parse(time.RFC3339Nano, createdRaw)
			return cand, nil
		}
	}
	if err := rows.Err(); err != nil {
		return Project{}, err
	}
	return Project{}, sql.ErrNoRows
}

// ValidateProjectPath validates and normalizes a local project directory path.
// It rejects empty paths, UNC/device/remote file:// paths, relative paths,
// filesystem/drive roots, and paths that do not exist or are not directories.
func ValidateProjectPath(dirPath string) (string, error) {
	res, err := procutil.ValidateLocalDir(dirPath, procutil.LocalDirOptions{})
	if err != nil {
		clean := filepath.Clean(strings.TrimSpace(dirPath))
		switch {
		case errors.Is(err, procutil.ErrPathEmpty):
			return "", fmt.Errorf("%w: project path is required", ErrInvalidProjectPath)
		case errors.Is(err, procutil.ErrPathUNCOrDevice):
			return "", fmt.Errorf("%w: UNC, device, and remote file:// paths are not supported", ErrInvalidProjectPath)
		case errors.Is(err, procutil.ErrPathNotAbs):
			return "", fmt.Errorf("%w: project path must be an absolute directory path", ErrInvalidProjectPath)
		case errors.Is(err, procutil.ErrPathIsRoot):
			return "", fmt.Errorf("%w: filesystem or drive root cannot be used as a project directory", ErrInvalidProjectPath)
		case errors.Is(err, procutil.ErrPathNotDir):
			return "", fmt.Errorf("%w: project path is not a directory: %s", ErrInvalidProjectPath, clean)
		case errors.Is(err, os.ErrNotExist):
			return "", fmt.Errorf("%w: project directory does not exist: %s", ErrInvalidProjectPath, clean)
		default:
			return "", fmt.Errorf("%w: cannot access project directory %s: %v", ErrInvalidProjectPath, clean, err)
		}
	}
	return res.Path, nil
}

func (s *Store) EnsureProject(ctx context.Context, name, dirPath string) (Project, error) {
	cleanPath, err := ValidateProjectPath(dirPath)
	if err != nil {
		return Project{}, err
	}
	pathKey := s.projectPathKey(cleanPath)
	if pathKey == "" {
		return Project{}, ErrInvalidProjectPath
	}

	if existing, err := s.getProjectByPath(ctx, cleanPath); err == nil {
		return existing, nil
	} else if !errors.Is(err, sql.ErrNoRows) {
		return Project{}, err
	}

	cleanName := strings.TrimSpace(name)
	if cleanName != "" {
		if err := CheckMaxRunes("name", cleanName, MaxTitleRunes); err != nil {
			return Project{}, err
		}
	} else {
		cleanName = filepath.Base(cleanPath)
		if clipped, ok := ClipRunes(cleanName, MaxTitleRunes); ok {
			cleanName = clipped
		}
	}

	// Atomically insert-or-ignore on UNIQUE(path_key) / UNIQUE(path), then read back the
	// authoritative row so concurrent callers racing on the same directory (including
	// Windows case variants) converge on the single project row while preserving the
	// first-registered canonical display path.
	for attempt := 0; attempt < 2; attempt++ {
		_, err := s.db.ExecContext(ctx,
			`INSERT INTO projects (id, name, path, path_key, created_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT DO NOTHING`,
			uuid.NewString()[:8], cleanName, cleanPath, pathKey, formatSortableTimestamp(time.Now().UTC()),
		)
		if err != nil {
			return Project{}, err
		}
		existing, err := s.getProjectByPath(ctx, cleanPath)
		if err == nil {
			return existing, nil
		}
		if !errors.Is(err, sql.ErrNoRows) {
			return Project{}, err
		}
	}
	return Project{}, errors.New("project disappeared during creation")
}

func (s *Store) DeleteProject(ctx context.Context, id string) error {
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	if _, err = tx.ExecContext(ctx, `UPDATE topics SET group_name='' WHERE group_name<>'' AND `+primaryProject+`=?`, id); err != nil {
		return err
	}
	if _, err = tx.ExecContext(ctx, `UPDATE ingress_sources SET default_project_id = '' WHERE default_project_id = ?`, id); err != nil {
		return err
	}
	if _, err = tx.ExecContext(ctx, `DELETE FROM settings WHERE key=?`, autoGroupPrefix+id); err != nil {
		return err
	}
	res, err := tx.ExecContext(ctx, `DELETE FROM projects WHERE id = ?`, id)
	if err != nil {
		return err
	}
	n, _ := res.RowsAffected()
	if n == 0 {
		return ErrNotFound
	}
	return tx.Commit()
}

// --- Topics (M:N with Projects) ---

// TopicListOptions configures optional SQL-level pagination for topic queries.
// A zero Limit returns all matching topics for backward compatibility.
type TopicListOptions struct {
	Limit  int
	Offset int
}

// Bounded initial slice capacities for topic list queries (Attention is a small
// indexed subset; full/paged list queries start at a modest cap).
const (
	topicListPrefetchCap      = 64
	topicAttentionPrefetchCap = 8
)

func (s *Store) ListTopics(ctx context.Context) ([]Topic, error) {
	return s.listTopicsQuery(ctx, `WHERE t.archived_at = ''`, topicActiveOrderClause, TopicListOptions{}, topicListPrefetchCap)
}

// ListAttentionTopics returns active (non-archived) non-group topics that need user attention
// (`needs_reply` or `error`), using an indexed filter so inbox refreshes do not scan
// all topics or full-table message history. Cat-group topics surface their attention
// indicators in the sidebar Cat Groups section rather than the Inbox (structured
// approvals raised inside a group still surface via pendingApprovals).
func (s *Store) ListAttentionTopics(ctx context.Context) ([]Topic, error) {
	return s.listTopicsQuery(
		ctx,
		`WHERE t.archived_at = '' AND t.status IN ('needs_reply', 'error') AND t.external_key NOT LIKE ?`,
		topicActiveOrderClause,
		TopicListOptions{},
		topicAttentionPrefetchCap,
		GroupTopicExternalKeyPrefix+"%",
	)
}

func (s *Store) ListArchivedTopics(ctx context.Context) ([]Topic, error) {
	return s.listTopicsQuery(ctx, `WHERE t.archived_at != ''`, `ORDER BY t.archived_at DESC, t.updated_at DESC, t.id ASC`, TopicListOptions{}, topicListPrefetchCap)
}

func (s *Store) ListAllTopics(ctx context.Context) ([]Topic, error) {
	return s.listTopicsQuery(ctx, ``, topicActiveOrderClause, TopicListOptions{}, topicListPrefetchCap)
}

// ListTopicsPage returns topics filtered by archived mode ("", "only", "all")
// with optional SQL-level LIMIT/OFFSET pagination.
func (s *Store) ListTopicsPage(ctx context.Context, archived string, opts TopicListOptions) ([]Topic, error) {
	switch strings.TrimSpace(archived) {
	case "only":
		return s.listTopicsQuery(ctx, `WHERE t.archived_at != ''`, `ORDER BY t.archived_at DESC, t.updated_at DESC, t.id ASC`, opts, topicListPrefetchCap)
	case "all":
		return s.listTopicsQuery(ctx, ``, topicActiveOrderClause, opts, topicListPrefetchCap)
	default:
		return s.listTopicsQuery(ctx, `WHERE t.archived_at = ''`, topicActiveOrderClause, opts, topicListPrefetchCap)
	}
}

// CountArchivedTopics returns the total count of archived topics using the
// idx_topics_archived_status covering index without scanning topic rows or messages.
func (s *Store) CountArchivedTopics(ctx context.Context) (int, error) {
	var count int
	if err := s.db.QueryRowContext(ctx, `SELECT COUNT(*) FROM topics WHERE archived_at > ''`).Scan(&count); err != nil {
		return 0, err
	}
	return count, nil
}

func (s *Store) listTopicsQuery(ctx context.Context, whereClause, orderClause string, opts TopicListOptions, prefetchCap int, whereArgs ...any) ([]Topic, error) {
	query := `SELECT ` + topicSelectCols + ` FROM topics t`
	if whereClause != "" {
		query += ` ` + whereClause
	}
	if orderClause != "" {
		query += ` ` + orderClause
	}
	args := make([]any, 0, len(whereArgs)+2)
	args = append(args, whereArgs...)
	switch {
	case opts.Limit > 0 && opts.Offset > 0:
		query += ` LIMIT ? OFFSET ?`
		args = append(args, opts.Limit, opts.Offset)
	case opts.Limit > 0:
		query += ` LIMIT ?`
		args = append(args, opts.Limit)
	case opts.Offset > 0:
		query += ` LIMIT -1 OFFSET ?`
		args = append(args, opts.Offset)
	}
	rows, err := s.db.QueryContext(ctx, query, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	// Cap the initial slice at the SQL LIMIT so paged queries don't over-allocate.
	capHint := prefetchCap
	if opts.Limit > 0 && opts.Limit < capHint {
		capHint = opts.Limit
	}
	topics := []Topic{}
	for rows.Next() {
		t, err := scanTopic(rows)
		if err != nil {
			return nil, err
		}
		if len(topics) == 0 {
			topics = make([]Topic, 0, capHint)
		}
		topics = append(topics, t)
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	if err := s.hydrateTopicsMeta(ctx, topics); err != nil {
		return nil, err
	}
	return topics, nil
}

const topicBatchQueryChunkSize = 500

func (s *Store) hydrateTopicsMeta(ctx context.Context, topics []Topic) error {
	if len(topics) == 0 {
		return nil
	}
	topicIDs := make([]string, len(topics))
	for i := range topics {
		topicIDs[i] = topics[i].ID
	}
	projectsByTopic, err := s.listProjectsForTopicIDs(ctx, topicIDs)
	if err != nil {
		return err
	}
	participantsByTopic, err := s.listTopicMessageAgentsByIDs(ctx, topicIDs)
	if err != nil {
		return err
	}
	for i := range topics {
		if projs := projectsByTopic[topics[i].ID]; len(projs) > 0 {
			topics[i].Projects = projs
		} else {
			topics[i].Projects = []Project{}
		}
		topics[i].ParticipantAgentIDs = mergeTopicParticipantIDs(topics[i], participantsByTopic[topics[i].ID])
	}
	return s.hydrateTopicAttentionTargets(ctx, topics)
}

func (s *Store) GetTopic(ctx context.Context, id string) (Topic, error) {
	row := s.db.QueryRowContext(ctx, `SELECT `+topicSelectCols+` FROM topics t WHERE t.id = ?`, id)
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
	msgAgents, err := s.listTopicMessageAgents(ctx, t.ID)
	if err != nil {
		return Topic{}, err
	}
	t.ParticipantAgentIDs = mergeTopicParticipantIDs(t, msgAgents)
	if err := s.hydrateTopicAttentionTarget(ctx, &t); err != nil {
		return Topic{}, err
	}
	return t, nil
}

func (s *Store) listTopicMessageAgentsByIDs(ctx context.Context, topicIDs []string) (map[string][]string, error) {
	out := make(map[string][]string, len(topicIDs))
	if len(topicIDs) == 0 {
		return out, nil
	}
	for start := 0; start < len(topicIDs); start += topicBatchQueryChunkSize {
		end := min(start+topicBatchQueryChunkSize, len(topicIDs))
		chunk := topicIDs[start:end]
		args := make([]any, len(chunk))
		for i, id := range chunk {
			args[i] = id
		}
		// perf:allow chunked IN-clause batch query (max topicBatchQueryChunkSize IDs per query)
		rows, err := s.db.QueryContext(ctx, `
			SELECT topic_id, agent_id
			FROM messages
			WHERE topic_id IN (`+placeholders(len(chunk))+`)
			  AND +sender_type = 'agent' AND agent_id != ''
			GROUP BY topic_id, agent_id
			ORDER BY topic_id ASC, MIN(seq) ASC`, args...)
		if err != nil {
			return nil, err
		}
		for rows.Next() {
			var topicID, agentID string
			if err := rows.Scan(&topicID, &agentID); err != nil {
				_ = rows.Close()
				return nil, err
			}
			out[topicID] = append(out[topicID], agentID)
		}
		if err := rows.Err(); err != nil {
			_ = rows.Close()
			return nil, err
		}
		_ = rows.Close()
	}
	return out, nil
}

func (s *Store) listProjectsForTopicIDs(ctx context.Context, topicIDs []string) (map[string][]Project, error) {
	out := make(map[string][]Project, len(topicIDs))
	if len(topicIDs) == 0 {
		return out, nil
	}
	for start := 0; start < len(topicIDs); start += topicBatchQueryChunkSize {
		end := min(start+topicBatchQueryChunkSize, len(topicIDs))
		chunk := topicIDs[start:end]
		args := make([]any, len(chunk))
		for i, id := range chunk {
			args[i] = id
		}
		// perf:allow chunked IN-clause batch query (max topicBatchQueryChunkSize IDs per query)
		rows, err := s.db.QueryContext(ctx, `
			SELECT tp.topic_id, p.id, p.name, p.path, p.created_at, p.topic_groups_json
			FROM topic_projects tp
			JOIN projects p ON p.id = tp.project_id
			WHERE tp.topic_id IN (`+placeholders(len(chunk))+`)
			ORDER BY tp.topic_id ASC, tp.position ASC, tp.added_at ASC, p.name ASC`, args...)
		if err != nil {
			return nil, err
		}
		for rows.Next() {
			var topicID, createdRaw string
			var p Project
			if err := rows.Scan(&topicID, &p.ID, &p.Name, &p.Path, &createdRaw, groupList{&p.TopicGroups}); err != nil {
				_ = rows.Close()
				return nil, err
			}
			p.CreatedAt, _ = time.Parse(time.RFC3339Nano, createdRaw)
			out[topicID] = append(out[topicID], p)
		}
		if err := rows.Err(); err != nil {
			_ = rows.Close()
			return nil, err
		}
		_ = rows.Close()
	}
	return out, nil
}

func (s *Store) listTopicMessageAgents(ctx context.Context, topicID string) ([]string, error) {
	rows, err := s.db.QueryContext(ctx, `
		SELECT agent_id
		FROM messages
		WHERE topic_id = ? AND +sender_type = 'agent' AND agent_id != ''
		GROUP BY agent_id
		ORDER BY MIN(seq) ASC`, topicID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []string{}
	for rows.Next() {
		var agentID string
		if err := rows.Scan(&agentID); err != nil {
			return nil, err
		}
		out = append(out, agentID)
	}
	return out, rows.Err()
}

func mergeTopicParticipantIDs(t Topic, msgAgents []string) []string {
	out := []string{}
	seen := make(map[string]struct{})
	add := func(id string) {
		id = strings.TrimSpace(id)
		if id == "" {
			return
		}
		if _, ok := seen[id]; ok {
			return
		}
		seen[id] = struct{}{}
		out = append(out, id)
	}
	add(t.LeadAgentID)
	for _, id := range t.PreferredAgentIDs {
		add(id)
	}
	for _, id := range msgAgents {
		add(id)
	}
	return out
}

func (s *Store) listTopicProjects(ctx context.Context, topicID string) ([]Project, error) {
	rows, err := s.db.QueryContext(ctx, `
		SELECT p.id, p.name, p.path, p.created_at, p.topic_groups_json
		FROM projects p
		JOIN topic_projects tp ON tp.project_id = p.id
		WHERE tp.topic_id = ?
		ORDER BY tp.position ASC, tp.added_at ASC, p.name ASC`, topicID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []Project{}
	for rows.Next() {
		var p Project
		var createdRaw string
		if err := rows.Scan(&p.ID, &p.Name, &p.Path, &createdRaw, groupList{&p.TopicGroups}); err != nil {
			return nil, err
		}
		p.CreatedAt, _ = time.Parse(time.RFC3339Nano, createdRaw)
		out = append(out, p)
	}
	return out, rows.Err()
}

func validateTopicFields(t Topic) error {
	if t.Status != "" {
		if err := ValidateTopicStatus(t.Status); err != nil {
			return err
		}
	}
	if err := CheckMaxRunes("title", t.Title, MaxTitleRunes); err != nil {
		return err
	}
	if err := CheckMaxRunes("statusNote", t.StatusNote, MaxSummaryRunes); err != nil {
		return err
	}
	if err := CheckMaxRunes("needsReplyNote", t.NeedsReplyNote, MaxSummaryRunes); err != nil {
		return err
	}
	if err := CheckMaxRunes("endlessGoal", t.EndlessGoal, MaxSummaryRunes); err != nil {
		return err
	}
	return nil
}

func (s *Store) CreateTopic(ctx context.Context, t Topic, projectIDs []string) (Topic, error) {
	if err := validateTopicFields(t); err != nil {
		return Topic{}, err
	}
	now := time.Now().UTC()
	if strings.TrimSpace(t.ID) == "" {
		t.ID = uuid.NewString()
	}
	if strings.TrimSpace(t.Title) == "" {
		t.Title = "新话题"
		if strings.TrimSpace(t.TitleSource) == "" {
			t.TitleSource = TitleSourceAuto
		}
	}
	if t.Status == "" {
		t.Status = TopicIdle
	}
	if t.PreferredAgentIDs == nil {
		t.PreferredAgentIDs = []string{}
	}
	t.AgentEfforts = normalizeAgentEfforts(t.AgentEfforts)
	t.CreatedAt = now
	t.UpdatedAt = now
	if t.LastActivityAt.IsZero() {
		t.LastActivityAt = now
	}

	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return Topic{}, err
	}
	defer func() { _ = tx.Rollback() }()

	archivedAtRaw := ""
	if t.Archived {
		if t.ArchivedAt != nil {
			archivedAtRaw = formatSortableTimestamp(*t.ArchivedAt)
		} else {
			archivedAtRaw = formatSortableTimestamp(now)
		}
	}
	if !t.Archived && t.Pinned && t.SortOrder == 0 {
		var minOrder int64
		if err := tx.QueryRowContext(ctx, `SELECT COALESCE(MIN(sort_order), 0) FROM topics WHERE archived_at = '' AND pinned = 1`).Scan(&minOrder); err != nil {
			return Topic{}, err
		}
		t.SortOrder = minOrder - 1
	}

	_, err = tx.ExecContext(ctx, `
		INSERT INTO topics (
			id, title, title_source, external_key, schedule_id, status, status_note, needs_reply_note, last_read_seq, lead_agent_id, endless_mode, endless_rounds, endless_goal, endless_goal_source, source_topic_id, source_message_id, spawn_depth, return_topic_id, return_agent_id, preferred_agent_ids_json, agent_efforts_json, pinned, sort_order, archived_at, dm_count_used, created_at, updated_at, last_activity_at
		) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		t.ID, t.Title, strings.TrimSpace(t.TitleSource), strings.TrimSpace(t.ExternalKey), strings.TrimSpace(t.ScheduleID), string(t.Status), t.StatusNote, t.NeedsReplyNote, t.LastReadSeq, t.LeadAgentID, boolToInt(t.EndlessMode), t.EndlessRounds, strings.TrimSpace(t.EndlessGoal), strings.TrimSpace(t.EndlessGoalSource), strings.TrimSpace(t.SourceTopicID), strings.TrimSpace(t.SourceMessageID), max(0, t.SpawnDepth), strings.TrimSpace(t.ReturnTopicID), strings.TrimSpace(t.ReturnAgentID), marshalJSON(t.PreferredAgentIDs, "[]"), marshalJSON(t.AgentEfforts, "{}"),
		boolToInt(t.Pinned), t.SortOrder, archivedAtRaw, t.DMCountUsed, formatSortableTimestamp(now), formatSortableTimestamp(now), formatSortableTimestamp(t.LastActivityAt),
	)
	if err != nil {
		return Topic{}, err
	}

	if _, err := insertTopicProjects(ctx, tx, t.ID, projectIDs, formatSortableTimestamp(now)); err != nil {
		return Topic{}, err
	}

	if err := tx.Commit(); err != nil {
		return Topic{}, err
	}
	return s.GetTopic(ctx, t.ID)
}

func (s *Store) UpdateTopic(ctx context.Context, t Topic) (Topic, error) {
	if err := validateTopicFields(t); err != nil {
		return Topic{}, err
	}
	existing, err := s.GetTopic(ctx, t.ID)
	if err != nil {
		return Topic{}, err
	}
	t.Title = strings.TrimSpace(t.Title)
	if t.Title == "" {
		if existingTitle := strings.TrimSpace(existing.Title); existingTitle != "" {
			t.Title = existingTitle
		} else {
			t.Title = "新话题"
		}
	}
	t.CreatedAt = existing.CreatedAt
	t.UpdatedAt = time.Now().UTC()
	if t.Status == "" {
		t.Status = existing.Status
	}
	if t.PreferredAgentIDs == nil {
		t.PreferredAgentIDs = existing.PreferredAgentIDs
	}
	if t.AgentEfforts == nil {
		t.AgentEfforts = existing.AgentEfforts
	}
	t.AgentEfforts = normalizeAgentEfforts(t.AgentEfforts)
	if strings.TrimSpace(t.ExternalKey) == "" {
		t.ExternalKey = existing.ExternalKey
	}
	if strings.TrimSpace(t.ScheduleID) == "" {
		t.ScheduleID = existing.ScheduleID
	}
	if strings.TrimSpace(t.TitleSource) == "" {
		t.TitleSource = existing.TitleSource
	}
	if strings.TrimSpace(t.SourceTopicID) == "" {
		t.SourceTopicID = existing.SourceTopicID
	}
	if strings.TrimSpace(t.SourceMessageID) == "" {
		t.SourceMessageID = existing.SourceMessageID
	}
	if t.SpawnDepth == 0 {
		t.SpawnDepth = existing.SpawnDepth
	}
	if t.LastReadSeq < existing.LastReadSeq {
		t.LastReadSeq = existing.LastReadSeq
	}
	t.LastActivityAt = existing.LastActivityAt
	if t.LastActivityAt.IsZero() {
		t.LastActivityAt = existing.UpdatedAt
	}
	if existing.Archived && !t.Archived {
		// Unarchiving brings the restored topic back to the top of the unpinned list.
		t.LastActivityAt = t.UpdatedAt
	}
	t.SortOrder = existing.SortOrder
	if !t.Archived && !existing.Pinned && t.Pinned {
		var minOrder int64
		if err := s.db.QueryRowContext(ctx, `SELECT COALESCE(MIN(sort_order), 0) FROM topics WHERE archived_at = '' AND pinned = 1`).Scan(&minOrder); err == nil {
			t.SortOrder = minOrder - 1
		}
	} else if existing.Pinned && !t.Pinned {
		t.SortOrder = 0
	}

	archivedAtRaw := resolveArchivedAtRaw(t, existing)
	_, err = s.db.ExecContext(ctx, `
		UPDATE topics SET
			title = ?, title_source = ?, external_key = ?, schedule_id = ?, status = ?, status_note = ?, needs_reply_note = ?, last_read_seq = ?,
			lead_agent_id = ?, endless_mode = ?, endless_rounds = ?, endless_goal = ?, endless_goal_source = ?, source_topic_id = ?, source_message_id = ?, spawn_depth = ?, preferred_agent_ids_json = ?, agent_efforts_json = ?,
			pinned = ?, sort_order = ?, archived_at = ?, dm_count_used = ?, updated_at = ?, last_activity_at = ?
		WHERE id = ?`,
		t.Title, strings.TrimSpace(t.TitleSource), strings.TrimSpace(t.ExternalKey), strings.TrimSpace(t.ScheduleID), string(t.Status), t.StatusNote, t.NeedsReplyNote, t.LastReadSeq,
		t.LeadAgentID, boolToInt(t.EndlessMode), t.EndlessRounds, strings.TrimSpace(t.EndlessGoal), strings.TrimSpace(t.EndlessGoalSource), strings.TrimSpace(t.SourceTopicID), strings.TrimSpace(t.SourceMessageID), max(0, t.SpawnDepth), marshalJSON(t.PreferredAgentIDs, "[]"), marshalJSON(t.AgentEfforts, "{}"),
		boolToInt(t.Pinned), t.SortOrder, archivedAtRaw, t.DMCountUsed, formatSortableTimestamp(t.UpdatedAt), formatSortableTimestamp(t.LastActivityAt), t.ID,
	)
	if err != nil {
		return Topic{}, err
	}
	return s.GetTopic(ctx, t.ID)
}

func (s *Store) DeleteTopic(ctx context.Context, id string) error {
	id = strings.TrimSpace(id)
	if id == "" {
		return ErrNotFound
	}
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback() }()

	childrenOf, err := loadTopicChildrenMapTx(ctx, tx)
	if err != nil {
		return err
	}
	res, err := tx.ExecContext(ctx, `DELETE FROM topics WHERE id = ?`, id)
	if err != nil {
		return err
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return ErrNotFound
	}
	if err := detachDeletedTopicReferencesTx(ctx, tx, id, childrenOf); err != nil {
		return err
	}
	// Note: schedules.topic_id is intentionally preserved when a reuse target topic is
	// deleted so subsequent schedule runs fail loudly instead of silently creating a new topic.
	if _, err := tx.ExecContext(ctx, `UPDATE schedules SET last_topic_id = '' WHERE last_topic_id = ?`, id); err != nil {
		return err
	}
	if _, err := tx.ExecContext(ctx, `UPDATE ingress_sources SET default_topic_id = '' WHERE default_topic_id = ?`, id); err != nil {
		return err
	}
	return tx.Commit()
}

func normalizeAgentEfforts(in map[string]string) map[string]string {
	out := map[string]string{}
	for k, v := range in {
		ak := strings.TrimSpace(k)
		av := strings.TrimSpace(v)
		if ak == "" || av == "" {
			continue
		}
		out[ak] = av
	}
	return out
}

func scanTopic(r scanner) (Topic, error) {
	var t Topic
	var statusRaw, prefRaw, effortsRaw, archivedRaw, createdRaw, updatedRaw, lastActivityRaw string
	var endlessMode, pinned int
	err := r.Scan(
		&t.GroupName, &t.ID, &t.Title, &t.TitleSource, &t.ExternalKey, &t.ScheduleID, &statusRaw, &t.StatusNote, &t.NeedsReplyNote, &t.LastReadSeq, &t.UnreadCount,
		&t.LeadAgentID, &endlessMode, &t.EndlessRounds, &t.EndlessGoal, &t.EndlessGoalSource, &t.SourceTopicID, &t.SourceMessageID, &t.SpawnDepth, &t.ReturnTopicID, &t.ReturnAgentID, &prefRaw, &effortsRaw, &pinned, &t.SortOrder, &archivedRaw, &t.DMCountUsed, &createdRaw, &updatedRaw, &lastActivityRaw,
	)
	if err != nil {
		return Topic{}, err
	}
	t.Status = TopicStatus(statusRaw)
	t.EndlessMode = endlessMode != 0
	t.PreferredAgentIDs = []string{}
	t.AgentEfforts = map[string]string{}
	t.Projects = []Project{}
	unmarshalJSON(prefRaw, &t.PreferredAgentIDs)
	unmarshalJSON(effortsRaw, &t.AgentEfforts)
	t.AgentEfforts = normalizeAgentEfforts(t.AgentEfforts)
	t.Pinned = pinned != 0
	if strings.TrimSpace(archivedRaw) != "" {
		t.Archived = true
		if parsed, pErr := time.Parse(time.RFC3339Nano, archivedRaw); pErr == nil {
			t.ArchivedAt = &parsed
		}
	}
	t.CreatedAt, _ = time.Parse(time.RFC3339Nano, createdRaw)
	t.UpdatedAt, _ = time.Parse(time.RFC3339Nano, updatedRaw)
	if strings.TrimSpace(lastActivityRaw) != "" {
		if parsed, pErr := time.Parse(time.RFC3339Nano, lastActivityRaw); pErr == nil {
			t.LastActivityAt = parsed
		}
	}
	if t.LastActivityAt.IsZero() {
		t.LastActivityAt = t.UpdatedAt
	}
	return t, nil
}
