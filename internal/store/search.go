package store

import (
	"context"
	"database/sql"
	"fmt"
	"os"
	"strings"
	"time"
	"unicode/utf8"
)

// SearchOptions filters Clowder-internal topic & message search.
type SearchOptions struct {
	Query         string
	ProjectID     string
	ProjectPath   string
	TopicID       string
	Channel       string // optional: "public" | "dm"
	Archived      string // optional: "" (all) | "only" | "exclude"
	ViewerAgentID string // non-empty restricts DM rows to sender/recipient == ViewerAgentID
	Since         time.Time
	Limit         int
}

// TopicSearchHit represents a topic matched by its title.
type TopicSearchHit struct {
	TopicID   string    `json:"topicId"`
	Title     string    `json:"title"`
	Status    string    `json:"status"`
	Archived  bool      `json:"archived,omitempty"`
	Projects  []Project `json:"projects,omitempty"`
	UpdatedAt time.Time `json:"updatedAt"`
}

// MessageSearchHit represents a single matched message in Clowder's SQLite store.
type MessageSearchHit struct {
	TopicID          string         `json:"topicId"`
	TopicTitle       string         `json:"topicTitle"`
	Archived         bool           `json:"archived,omitempty"`
	Projects         []Project      `json:"projects,omitempty"`
	MessageID        string         `json:"messageId"`
	Seq              int64          `json:"seq"`
	Channel          MessageChannel `json:"channel"`
	SenderType       SenderType     `json:"senderType"`
	SenderName       string         `json:"senderName,omitempty"`
	AgentID          string         `json:"agentId,omitempty"`
	RecipientAgentID string         `json:"recipientAgentId,omitempty"`
	Snippet          string         `json:"snippet"`
	CreatedAt        time.Time      `json:"createdAt"`
}

// SearchResult holds matching topics (by title) and messages (by content).
type SearchResult struct {
	Query    string             `json:"query"`
	Topics   []TopicSearchHit   `json:"topics"`
	Messages []MessageSearchHit `json:"messages"`
}

// OpenReadOnly opens an existing SQLite database in read-only mode without running migrations.
// Useful for short-lived CLI subcommands (e.g. `clowder session`) so they never contend for write locks.
func OpenReadOnly(dbPath string) (*Store, error) {
	if _, err := os.Stat(dbPath); err != nil {
		return nil, err
	}
	dsn := fmt.Sprintf("file:%s?mode=ro&_pragma=busy_timeout(3000)&_pragma=query_only(ON)", dbPath)
	db, err := sql.Open("sqlite", dsn)
	if err != nil {
		return nil, fmt.Errorf("open sqlite read-only: %w", err)
	}
	db.SetMaxOpenConns(1)
	db.SetMaxIdleConns(1)
	return &Store{db: db}, nil
}

func (s *Store) migrateSearchFTS(ctx context.Context) error {
	var existed int
	if err := s.db.QueryRowContext(
		ctx,
		`SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type='table' AND name='messages_fts')`,
	).Scan(&existed); err != nil {
		return fmt.Errorf("check messages_fts: %w", err)
	}

	const ftsDDL = `
CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5(
	content,
	content='messages',
	content_rowid='rowid',
	tokenize='trigram'
);

CREATE TRIGGER IF NOT EXISTS messages_fts_ai AFTER INSERT ON messages BEGIN
	INSERT INTO messages_fts(rowid, content) VALUES (new.rowid, new.content);
END;

CREATE TRIGGER IF NOT EXISTS messages_fts_ad AFTER DELETE ON messages BEGIN
	INSERT INTO messages_fts(messages_fts, rowid, content) VALUES ('delete', old.rowid, old.content);
END;

CREATE TRIGGER IF NOT EXISTS messages_fts_au AFTER UPDATE OF content ON messages BEGIN
	INSERT INTO messages_fts(messages_fts, rowid, content) VALUES ('delete', old.rowid, old.content);
	INSERT INTO messages_fts(rowid, content) VALUES (new.rowid, new.content);
END;
`
	if _, err := s.db.ExecContext(ctx, ftsDDL); err != nil {
		return fmt.Errorf("migrate messages_fts: %w", err)
	}

	if existed == 0 {
		if _, err := s.db.ExecContext(ctx, `INSERT INTO messages_fts(messages_fts) VALUES('rebuild')`); err != nil {
			return fmt.Errorf("rebuild messages_fts: %w", err)
		}
	}
	return nil
}

func (s *Store) hasMessagesFTS(ctx context.Context) bool {
	var ok int
	if err := s.db.QueryRowContext(
		ctx,
		`SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type='table' AND name='messages_fts')`,
	).Scan(&ok); err != nil {
		return false
	}
	return ok == 1
}

// ListAllCLISessionIDs returns cli_session_id -> topic_id for every recorded agent session.
// Used by cross-CLI session search to deduplicate native CLI transcripts already stored in Clowder.
func (s *Store) ListAllCLISessionIDs(ctx context.Context) (map[string]string, error) {
	rows, err := s.db.QueryContext(ctx, `SELECT cli_session_id, topic_id FROM agent_sessions WHERE cli_session_id != ''`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	out := make(map[string]string)
	for rows.Next() {
		var sid, tid string
		if err := rows.Scan(&sid, &tid); err != nil {
			return nil, err
		}
		out[sid] = tid
	}
	return out, rows.Err()
}

// Search queries Clowder topics (title) and messages (content) using FTS5 trigram when eligible,
// falling back seamlessly to escaped case-insensitive LIKE for 1-2 rune terms or read-only legacy DBs.
func (s *Store) Search(ctx context.Context, opts SearchOptions) (SearchResult, error) {
	q := strings.TrimSpace(opts.Query)
	res := SearchResult{
		Query:    q,
		Topics:   []TopicSearchHit{},
		Messages: []MessageSearchHit{},
	}
	if q == "" {
		return res, nil
	}

	limit := opts.Limit
	if limit <= 0 {
		limit = 30
	}
	if limit > 100 {
		limit = 100
	}

	terms := splitSearchTerms(q)
	if len(terms) == 0 {
		return res, nil
	}

	// 1. Topic title hits (only when not restricting to a single topic).
	if opts.TopicID == "" {
		topicLimit := limit
		if topicLimit > 10 {
			topicLimit = 10
		}
		topics, err := s.searchTopics(ctx, terms, opts, topicLimit)
		if err != nil {
			return res, err
		}
		res.Topics = topics
	}

	// 2. Message content hits.
	msgs, err := s.searchMessages(ctx, terms, opts, limit)
	if err != nil {
		return res, err
	}
	res.Messages = msgs
	return res, nil
}

func (s *Store) hasTopicArchivedColumn(ctx context.Context) bool {
	rows, err := s.db.QueryContext(ctx, `PRAGMA table_info(topics)`)
	if err != nil {
		return false
	}
	defer rows.Close()
	for rows.Next() {
		var cid int
		var name, ctype string
		var notnull int
		var dflt sql.NullString
		var pk int
		if err := rows.Scan(&cid, &name, &ctype, &notnull, &dflt, &pk); err == nil && name == "archived_at" {
			return true
		}
	}
	return false
}

func (s *Store) searchTopics(ctx context.Context, terms []string, opts SearchOptions, limit int) ([]TopicSearchHit, error) {
	hasArchived := s.hasTopicArchivedColumn(ctx)
	if !hasArchived && opts.Archived == "only" {
		return []TopicSearchHit{}, nil
	}

	var where []string
	var args []any

	for _, term := range terms {
		where = append(where, `LOWER(t.title || char(10) || t.group_name) LIKE ? ESCAPE '\'`)
		args = append(args, "%"+escapeLike(strings.ToLower(term))+"%")
	}
	if opts.ProjectID != "" {
		where = append(where, `EXISTS (SELECT 1 FROM topic_projects tp WHERE tp.topic_id = t.id AND tp.project_id = ?)`)
		args = append(args, opts.ProjectID)
	}
	if opts.ProjectPath != "" {
		where = append(where, `EXISTS (SELECT 1 FROM topic_projects tp JOIN projects p ON p.id = tp.project_id WHERE tp.topic_id = t.id AND p.path = ?)`)
		args = append(args, opts.ProjectPath)
	}
	if !opts.Since.IsZero() {
		where = append(where, `t.updated_at >= ?`)
		args = append(args, formatSortableTimestamp(opts.Since))
	}
	if hasArchived {
		switch opts.Archived {
		case "only":
			where = append(where, `t.archived_at != ''`)
		case "exclude":
			where = append(where, `t.archived_at = ''`)
		}
	}

	archivedSelect := `''`
	if hasArchived {
		archivedSelect = `t.archived_at`
	}
	sqlQuery := `SELECT t.id, t.title, t.status, ` + archivedSelect + `, t.updated_at FROM topics t WHERE ` +
		strings.Join(where, " AND ") +
		` ORDER BY t.updated_at DESC LIMIT ?`
	args = append(args, limit)

	rows, err := s.db.QueryContext(ctx, sqlQuery, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	hits := []TopicSearchHit{}
	for rows.Next() {
		var h TopicSearchHit
		var archivedRaw, updated string
		if err := rows.Scan(&h.TopicID, &h.Title, &h.Status, &archivedRaw, &updated); err != nil {
			return nil, err
		}
		h.Archived = strings.TrimSpace(archivedRaw) != ""
		h.UpdatedAt, _ = time.Parse(time.RFC3339Nano, updated)
		hits = append(hits, h)
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	for i := range hits {
		projs, err := s.listTopicProjects(ctx, hits[i].TopicID)
		if err == nil {
			hits[i].Projects = projs
		}
	}
	return hits, nil
}

func (s *Store) hasAttachmentsColumn(ctx context.Context) bool {
	rows, err := s.db.QueryContext(ctx, `PRAGMA table_info(messages)`)
	if err != nil {
		return false
	}
	defer rows.Close()
	for rows.Next() {
		var cid int
		var name, ctype string
		var notnull int
		var dflt sql.NullString
		var pk int
		if err := rows.Scan(&cid, &name, &ctype, &notnull, &dflt, &pk); err == nil && name == "attachments_json" {
			return true
		}
	}
	return false
}

func (s *Store) searchMessages(ctx context.Context, terms []string, opts SearchOptions, limit int) ([]MessageSearchHit, error) {
	hasAttCol := s.hasAttachmentsColumn(ctx)
	hasArchived := s.hasTopicArchivedColumn(ctx)
	if !hasArchived && opts.Archived == "only" {
		return []MessageSearchHit{}, nil
	}

	where, args := s.buildMessageSearchPredicates(ctx, terms, opts, hasAttCol, hasArchived)
	attSelect := `'[]'`
	if hasAttCol {
		attSelect = `m.attachments_json`
	}
	archivedSelect := `''`
	if hasArchived {
		archivedSelect = `t.archived_at`
	}
	sqlQuery := `SELECT m.topic_id, t.title, ` + archivedSelect + `, m.id, m.seq, m.channel, m.sender_type, m.sender_name,
		m.agent_id, m.recipient_agent_id, m.content, ` + attSelect + `, m.created_at
		FROM messages m
		JOIN topics t ON t.id = m.topic_id` +
		` WHERE ` + strings.Join(where, " AND ") +
		` ORDER BY m.created_at DESC, m.seq DESC LIMIT ?`
	args = append(args, limit)

	rows, err := s.db.QueryContext(ctx, sqlQuery, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	hits, err := scanMessageSearchHits(rows, terms)
	if err != nil {
		return nil, err
	}
	s.hydrateSearchHitProjects(ctx, hits)
	return hits, nil
}

func (s *Store) buildMessageSearchPredicates(ctx context.Context, terms []string, opts SearchOptions, hasAttCol, hasArchived bool) ([]string, []any) {
	var ftsTerms, likeTerms []string
	for _, t := range terms {
		if utf8.RuneCountInString(t) >= 3 {
			ftsTerms = append(ftsTerms, t)
		} else {
			likeTerms = append(likeTerms, t)
		}
	}
	useFTS := len(ftsTerms) > 0 && s.hasMessagesFTS(ctx)

	var contentConds []string
	var contentArgs []any
	if useFTS {
		contentConds = append(contentConds, `m.rowid IN (SELECT rowid FROM messages_fts WHERE messages_fts MATCH ?)`)
		contentArgs = append(contentArgs, buildFTSTrigramQuery(ftsTerms))
		for _, lt := range likeTerms {
			contentConds = append(contentConds, `LOWER(m.content) LIKE ? ESCAPE '\'`)
			contentArgs = append(contentArgs, "%"+escapeLike(strings.ToLower(lt))+"%")
		}
	} else {
		for _, t := range terms {
			contentConds = append(contentConds, `LOWER(m.content) LIKE ? ESCAPE '\'`)
			contentArgs = append(contentArgs, "%"+escapeLike(strings.ToLower(t))+"%")
		}
	}

	var where []string
	var args []any
	if hasAttCol {
		attConds := []string{`m.attachments_json != '' AND m.attachments_json != '[]'`}
		var attArgs []any
		for _, t := range terms {
			attConds = append(attConds, `LOWER(m.attachments_json) LIKE ? ESCAPE '\'`)
			attArgs = append(attArgs, "%"+escapeLike(strings.ToLower(t))+"%")
		}
		where = append(where, "(("+strings.Join(contentConds, " AND ")+") OR ("+strings.Join(attConds, " AND ")+"))")
		args = append(args, contentArgs...)
		args = append(args, attArgs...)
		where = append(where, `(m.content != '' OR (m.attachments_json != '' AND m.attachments_json != '[]'))`)
	} else {
		where = append(where, contentConds...)
		args = append(args, contentArgs...)
		where = append(where, `m.content != ''`)
	}
	return appendMessageSearchFilters(where, args, opts, hasArchived)
}

func appendMessageSearchFilters(where []string, args []any, opts SearchOptions, hasArchived bool) ([]string, []any) {
	if opts.TopicID != "" {
		where = append(where, `m.topic_id = ?`)
		args = append(args, opts.TopicID)
	}
	if opts.ProjectID != "" {
		where = append(where, `EXISTS (SELECT 1 FROM topic_projects tp WHERE tp.topic_id = m.topic_id AND tp.project_id = ?)`)
		args = append(args, opts.ProjectID)
	}
	if opts.ProjectPath != "" {
		where = append(where, `EXISTS (SELECT 1 FROM topic_projects tp JOIN projects p ON p.id = tp.project_id WHERE tp.topic_id = m.topic_id AND p.path = ?)`)
		args = append(args, opts.ProjectPath)
	}
	if opts.Channel != "" {
		where = append(where, `m.channel = ?`)
		args = append(args, opts.Channel)
	}
	if opts.ViewerAgentID != "" {
		where = append(where, `(m.channel != 'dm' OR m.agent_id = ? OR m.recipient_agent_id = ?)`)
		args = append(args, opts.ViewerAgentID, opts.ViewerAgentID)
	}
	if !opts.Since.IsZero() {
		where = append(where, `m.created_at >= ?`)
		args = append(args, formatSortableTimestamp(opts.Since))
	}
	if hasArchived {
		switch opts.Archived {
		case "only":
			where = append(where, `t.archived_at != ''`)
		case "exclude":
			where = append(where, `t.archived_at = ''`)
		}
	}
	return where, args
}

func scanMessageSearchHits(rows *sql.Rows, terms []string) ([]MessageSearchHit, error) {
	hits := []MessageSearchHit{}
	for rows.Next() {
		var h MessageSearchHit
		var archivedRaw, ch, st, content, attRaw, created string
		if err := rows.Scan(
			&h.TopicID, &h.TopicTitle, &archivedRaw, &h.MessageID, &h.Seq, &ch, &st, &h.SenderName,
			&h.AgentID, &h.RecipientAgentID, &content, &attRaw, &created,
		); err != nil {
			return nil, err
		}
		h.Archived = strings.TrimSpace(archivedRaw) != ""
		if ch == "" {
			ch = string(ChannelPublic)
		}
		h.Channel = MessageChannel(ch)
		h.SenderType = SenderType(st)
		h.CreatedAt, _ = time.Parse(time.RFC3339Nano, created)
		h.Snippet = BuildSearchSnippet(formatSearchSnippetSource(content, attRaw), terms, 140)
		hits = append(hits, h)
	}
	return hits, rows.Err()
}

func formatSearchSnippetSource(content, attRaw string) string {
	if attRaw == "" || attRaw == "[]" {
		return content
	}
	var atts []Attachment
	unmarshalJSON(attRaw, &atts)
	names := make([]string, 0, len(atts))
	for _, a := range atts {
		if a.Name != "" {
			names = append(names, a.Name)
		}
	}
	if len(names) == 0 {
		return content
	}
	attSummary := "[附件: " + strings.Join(names, ", ") + "]"
	if strings.TrimSpace(content) == "" {
		return attSummary
	}
	return content + " " + attSummary
}

func (s *Store) hydrateSearchHitProjects(ctx context.Context, hits []MessageSearchHit) {
	projectCache := make(map[string][]Project)
	for i := range hits {
		tid := hits[i].TopicID
		projs, ok := projectCache[tid]
		if !ok {
			if p, err := s.listTopicProjects(ctx, tid); err == nil {
				projs = p
			}
			projectCache[tid] = projs
		}
		hits[i].Projects = projs
	}
}

func splitSearchTerms(q string) []string {
	fields := strings.Fields(q)
	out := make([]string, 0, len(fields))
	for _, f := range fields {
		f = strings.TrimSpace(f)
		if f != "" {
			out = append(out, f)
		}
	}
	return out
}

func buildFTSTrigramQuery(terms []string) string {
	quoted := make([]string, 0, len(terms))
	for _, t := range terms {
		escaped := strings.ReplaceAll(t, `"`, `""`)
		quoted = append(quoted, `"`+escaped+`"`)
	}
	return strings.Join(quoted, " AND ")
}

func escapeLike(s string) string {
	r := strings.NewReplacer(`\`, `\\`, `%`, `\%`, `_`, `\_`)
	return r.Replace(s)
}

// BuildSearchSnippet extracts a compact single-line excerpt around the first matched term.
func BuildSearchSnippet(content string, terms []string, maxRunes int) string {
	if maxRunes <= 0 {
		maxRunes = 140
	}
	normalized := strings.Join(strings.Fields(content), " ")
	if normalized == "" {
		return ""
	}
	runes := []rune(normalized)
	if len(runes) <= maxRunes {
		return normalized
	}

	lower := strings.ToLower(normalized)
	matchByteIdx := -1
	for _, term := range terms {
		if idx := strings.Index(lower, strings.ToLower(term)); idx >= 0 {
			if matchByteIdx < 0 || idx < matchByteIdx {
				matchByteIdx = idx
			}
		}
	}

	startRune := 0
	if matchByteIdx > 0 {
		matchRuneIdx := utf8.RuneCountInString(lower[:matchByteIdx])
		contextBefore := maxRunes / 3
		if matchRuneIdx > contextBefore {
			startRune = matchRuneIdx - contextBefore
		}
	}
	endRune := startRune + maxRunes
	if endRune > len(runes) {
		endRune = len(runes)
		if endRune-maxRunes > 0 {
			startRune = endRune - maxRunes
		} else {
			startRune = 0
		}
	}

	var b strings.Builder
	if startRune > 0 {
		b.WriteString("…")
	}
	b.WriteString(string(runes[startRune:endRune]))
	if endRune < len(runes) {
		b.WriteString("…")
	}
	return b.String()
}
