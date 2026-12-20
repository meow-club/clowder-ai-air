package store

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"github.com/google/uuid"
	"github.com/meow-club/clowder-ai-air/internal/runtime"
	_ "modernc.org/sqlite"
)

var ErrNotFound = errors.New("not found")

// Store is the single owner of SQLite persistence.
type Store struct {
	db           *sql.DB
	path         string
	publicSeqMu  sync.Mutex
	publicMaxSeq map[string]int64
}

func Open(dbPath string) (*Store, error) {
	if dbPath != ":memory:" {
		if err := os.MkdirAll(filepath.Dir(dbPath), 0o755); err != nil {
			return nil, fmt.Errorf("mkdir db dir: %w", err)
		}
	}

	dsn := dbPath
	if dbPath != ":memory:" {
		dsn = fmt.Sprintf("file:%s?_pragma=journal_mode(WAL)&_pragma=busy_timeout(5000)&_pragma=foreign_keys(ON)&_pragma=synchronous(NORMAL)", dbPath)
	} else {
		dsn = "file::memory:?cache=shared&_pragma=foreign_keys(ON)"
	}

	db, err := sql.Open("sqlite", dsn)
	if err != nil {
		return nil, fmt.Errorf("open sqlite: %w", err)
	}
	db.SetMaxOpenConns(1)
	db.SetMaxIdleConns(1)

	s := &Store{db: db, path: dbPath}
	if err := s.migrate(context.Background()); err != nil {
		_ = db.Close()
		return nil, err
	}
	return s, nil
}

// Path returns the underlying database path passed to Open.
func (s *Store) Path() string {
	if s == nil {
		return ""
	}
	return s.path
}

func (s *Store) Close() error {
	return s.db.Close()
}

func (s *Store) migrate(ctx context.Context) error {
	const schema = `
CREATE TABLE IF NOT EXISTS agents (
	id TEXT PRIMARY KEY,
	name TEXT NOT NULL,
	display_name TEXT NOT NULL,
	custom_name INTEGER NOT NULL DEFAULT 0,
	avatar TEXT NOT NULL DEFAULT '',
	color TEXT NOT NULL DEFAULT '#2383e2',
	adapter TEXT NOT NULL,
	account_id TEXT NOT NULL DEFAULT '',
	model TEXT NOT NULL DEFAULT '',
	reasoning_effort TEXT NOT NULL DEFAULT '',
	codex_service_tier TEXT NOT NULL DEFAULT '',
	aliases_json TEXT NOT NULL DEFAULT '[]',
	profile_json TEXT NOT NULL DEFAULT '',
	available INTEGER NOT NULL DEFAULT 1,
	sort_order INTEGER NOT NULL DEFAULT 0,
	created_at TEXT NOT NULL,
	updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS projects (
	id TEXT PRIMARY KEY,
	name TEXT NOT NULL,
	path TEXT NOT NULL UNIQUE,
	topic_groups_json TEXT NOT NULL DEFAULT '[]',
	created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS topics (
	group_name TEXT NOT NULL DEFAULT '',
	id TEXT PRIMARY KEY,
	title TEXT NOT NULL,
	title_source TEXT NOT NULL DEFAULT '',
	external_key TEXT NOT NULL DEFAULT '',
	schedule_id TEXT NOT NULL DEFAULT '',
	status TEXT NOT NULL DEFAULT 'idle',
	status_note TEXT NOT NULL DEFAULT '',
	needs_reply_note TEXT NOT NULL DEFAULT '',
	last_read_seq INTEGER NOT NULL DEFAULT 0,
	manual_unread INTEGER NOT NULL DEFAULT 0,
	lead_agent_id TEXT NOT NULL DEFAULT '',
	endless_mode INTEGER NOT NULL DEFAULT 0,
	endless_rounds INTEGER NOT NULL DEFAULT 0,
	endless_goal TEXT NOT NULL DEFAULT '',
	endless_goal_source TEXT NOT NULL DEFAULT '',
	source_topic_id TEXT NOT NULL DEFAULT '',
	source_message_id TEXT NOT NULL DEFAULT '',
	spawn_depth INTEGER NOT NULL DEFAULT 0,
	preferred_agent_ids_json TEXT NOT NULL DEFAULT '[]',
	agent_efforts_json TEXT NOT NULL DEFAULT '{}',
	pinned INTEGER NOT NULL DEFAULT 0,
	sort_order INTEGER NOT NULL DEFAULT 0,
	archived_at TEXT NOT NULL DEFAULT '',
	auto_hops_used INTEGER NOT NULL DEFAULT 0,
	dm_count_used INTEGER NOT NULL DEFAULT 0,
	created_at TEXT NOT NULL,
	updated_at TEXT NOT NULL,
	last_activity_at TEXT NOT NULL DEFAULT ''
);

CREATE TABLE IF NOT EXISTS topic_projects (
	topic_id TEXT NOT NULL REFERENCES topics(id) ON DELETE CASCADE,
	project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
	position INTEGER NOT NULL DEFAULT 0,
	added_at TEXT NOT NULL,
	PRIMARY KEY (topic_id, project_id)
);

CREATE TABLE IF NOT EXISTS messages (
	id TEXT PRIMARY KEY,
	topic_id TEXT NOT NULL REFERENCES topics(id) ON DELETE CASCADE,
	seq INTEGER NOT NULL,
	channel TEXT NOT NULL DEFAULT 'public',
	sender_type TEXT NOT NULL,
	sender_name TEXT NOT NULL DEFAULT '',
	agent_id TEXT NOT NULL DEFAULT '',
	recipient_agent_id TEXT NOT NULL DEFAULT '',
	peer_topic_id TEXT NOT NULL DEFAULT '',
	peer_topic_title TEXT NOT NULL DEFAULT '',
	peer_direction TEXT NOT NULL DEFAULT '',
	content TEXT NOT NULL DEFAULT '',
	attachments_json TEXT NOT NULL DEFAULT '[]',
	thinking TEXT NOT NULL DEFAULT '',
	tool_events_json TEXT NOT NULL DEFAULT '[]',
	action_json TEXT NOT NULL DEFAULT '',
	decision_json TEXT NOT NULL DEFAULT '',
	approval_id TEXT NOT NULL DEFAULT '',
	work_ref_json TEXT NOT NULL DEFAULT '',
	work_refs_json TEXT NOT NULL DEFAULT '[]',
	event_meta_json TEXT NOT NULL DEFAULT '',
	schedule_meta_json TEXT NOT NULL DEFAULT '',
	routing_note TEXT NOT NULL DEFAULT '',
	ping_reason TEXT NOT NULL DEFAULT '',
	status TEXT NOT NULL,
	trigger_message_id TEXT NOT NULL DEFAULT '',
	hop_depth INTEGER NOT NULL DEFAULT 0,
	usage_json TEXT NOT NULL DEFAULT '',
	error_text TEXT NOT NULL DEFAULT '',
	created_at TEXT NOT NULL,
	updated_at TEXT NOT NULL DEFAULT '',
	UNIQUE(topic_id, seq)
);

CREATE INDEX IF NOT EXISTS idx_messages_topic_seq ON messages(topic_id, seq);

CREATE TABLE IF NOT EXISTS agent_sessions (
	topic_id TEXT NOT NULL REFERENCES topics(id) ON DELETE CASCADE,
	agent_id TEXT NOT NULL,
	cli_session_id TEXT NOT NULL DEFAULT '',
	last_seen_seq INTEGER NOT NULL DEFAULT 0,
	last_effort TEXT NOT NULL DEFAULT '',
	last_context_hash TEXT NOT NULL DEFAULT '',
	updated_at TEXT NOT NULL,
	PRIMARY KEY (topic_id, agent_id)
);

CREATE TABLE IF NOT EXISTS agent_seen_messages (
	topic_id TEXT NOT NULL REFERENCES topics(id) ON DELETE CASCADE,
	agent_id TEXT NOT NULL,
	message_id TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
	seen_at TEXT NOT NULL,
	PRIMARY KEY (topic_id, agent_id, message_id)
);

CREATE INDEX IF NOT EXISTS idx_agent_seen_topic_agent ON agent_seen_messages(topic_id, agent_id);

CREATE TABLE IF NOT EXISTS settings (
	key TEXT PRIMARY KEY,
	value TEXT NOT NULL,
	updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS works (
	id TEXT PRIMARY KEY,
	slug TEXT NOT NULL,
	title TEXT NOT NULL,
	kind TEXT NOT NULL,
	topic_id TEXT NOT NULL DEFAULT '',
	topic_title TEXT NOT NULL DEFAULT '',
	project_name TEXT NOT NULL DEFAULT '',
	agent_id TEXT NOT NULL DEFAULT '',
	agent_name TEXT NOT NULL DEFAULT '',
	latest_version INTEGER NOT NULL DEFAULT 1,
	created_at TEXT NOT NULL,
	updated_at TEXT NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_works_slug ON works(slug);
CREATE INDEX IF NOT EXISTS idx_works_topic_updated ON works(topic_id, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_works_updated ON works(updated_at DESC);

CREATE TABLE IF NOT EXISTS work_versions (
	id TEXT PRIMARY KEY,
	work_id TEXT NOT NULL REFERENCES works(id) ON DELETE CASCADE,
	version INTEGER NOT NULL,
	file_name TEXT NOT NULL,
	mime_type TEXT NOT NULL,
	size_bytes INTEGER NOT NULL DEFAULT 0,
	note TEXT NOT NULL DEFAULT '',
	excerpt TEXT NOT NULL DEFAULT '',
	source_path TEXT NOT NULL DEFAULT '',
	storage_rel_path TEXT NOT NULL,
	message_id TEXT NOT NULL DEFAULT '',
	agent_id TEXT NOT NULL DEFAULT '',
	agent_name TEXT NOT NULL DEFAULT '',
	created_at TEXT NOT NULL,
	UNIQUE(work_id, version)
);

CREATE INDEX IF NOT EXISTS idx_work_versions_work_ver ON work_versions(work_id, version DESC);

CREATE TABLE IF NOT EXISTS ingress_sources (
	id TEXT PRIMARY KEY,
	name TEXT NOT NULL,
	token_prefix TEXT NOT NULL DEFAULT '',
	token_hash TEXT NOT NULL DEFAULT '',
	hmac_secret TEXT NOT NULL DEFAULT '',
	default_project_id TEXT NOT NULL DEFAULT '',
	default_topic_id TEXT NOT NULL DEFAULT '',
	default_targets_json TEXT NOT NULL DEFAULT '[]',
	default_mode TEXT NOT NULL DEFAULT 'wake',
	max_wakes_per_hour INTEGER NOT NULL DEFAULT 10,
	enabled INTEGER NOT NULL DEFAULT 1,
	last_event_at TEXT NOT NULL DEFAULT '',
	created_at TEXT NOT NULL,
	updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS event_receipts (
	source_id TEXT NOT NULL,
	idempotency_key TEXT NOT NULL,
	topic_id TEXT NOT NULL DEFAULT '',
	message_id TEXT NOT NULL DEFAULT '',
	action TEXT NOT NULL DEFAULT '',
	woke INTEGER NOT NULL DEFAULT 0,
	created_at TEXT NOT NULL,
	PRIMARY KEY (source_id, idempotency_key)
);

CREATE INDEX IF NOT EXISTS idx_event_receipts_source_created ON event_receipts(source_id, created_at);

CREATE INDEX IF NOT EXISTS idx_messages_sender_created ON messages(sender_type, created_at);

CREATE TABLE IF NOT EXISTS quota_snapshots (
	id INTEGER PRIMARY KEY AUTOINCREMENT,
	provider TEXT NOT NULL,
	account TEXT NOT NULL DEFAULT '',
	window_name TEXT NOT NULL,
	used_percent REAL NOT NULL,
	resets_at TEXT NOT NULL DEFAULT '',
	recorded_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_quota_snapshots_lookup ON quota_snapshots(provider, account, window_name, recorded_at);

CREATE TABLE IF NOT EXISTS schedules (
	id TEXT PRIMARY KEY,
	name TEXT NOT NULL,
	cron_expr TEXT NOT NULL,
	timezone TEXT NOT NULL DEFAULT 'Asia/Shanghai',
	prompt TEXT NOT NULL,
	check_cmd TEXT NOT NULL DEFAULT '',
	check_timeout_sec INTEGER NOT NULL DEFAULT 30,
	agent_ids_json TEXT NOT NULL DEFAULT '[]',
	project_paths_json TEXT NOT NULL DEFAULT '[]',
	topic_mode TEXT NOT NULL DEFAULT 'reuse',
	topic_id TEXT NOT NULL DEFAULT '',
	fresh_session INTEGER NOT NULL DEFAULT 1,
	enabled INTEGER NOT NULL DEFAULT 1,
	last_run_at TEXT NOT NULL DEFAULT '',
	last_status TEXT NOT NULL DEFAULT '',
	last_error TEXT NOT NULL DEFAULT '',
	last_topic_id TEXT NOT NULL DEFAULT '',
	last_check_at TEXT NOT NULL DEFAULT '',
	last_check_status TEXT NOT NULL DEFAULT '',
	last_check_summary TEXT NOT NULL DEFAULT '',
	next_run_at TEXT NOT NULL DEFAULT '',
	created_at TEXT NOT NULL,
	updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS topic_tags (
	topic_id TEXT NOT NULL REFERENCES topics(id) ON DELETE CASCADE,
	tag_path TEXT NOT NULL,
	position INTEGER NOT NULL DEFAULT 0,
	created_at TEXT NOT NULL,
	PRIMARY KEY (topic_id, tag_path)
);

CREATE INDEX IF NOT EXISTS idx_topic_tags_path ON topic_tags(tag_path);

CREATE TABLE IF NOT EXISTS queue_entries (
	id TEXT PRIMARY KEY,
	topic_id TEXT NOT NULL REFERENCES topics(id) ON DELETE CASCADE,
	source_type TEXT NOT NULL DEFAULT 'user',
	source_message_id TEXT NOT NULL DEFAULT '',
	sender_name TEXT NOT NULL DEFAULT '',
	content TEXT NOT NULL DEFAULT '',
	attachments_json TEXT NOT NULL DEFAULT '[]',
	pending_targets_json TEXT NOT NULL DEFAULT '[]',
	mode TEXT NOT NULL DEFAULT 'execute',
	critique INTEGER NOT NULL DEFAULT 0,
	handoff_goal TEXT NOT NULL DEFAULT '',
	routing_note TEXT NOT NULL DEFAULT '',
	hop_depth INTEGER NOT NULL DEFAULT 0,
	then_notify TEXT NOT NULL DEFAULT '',
	priority INTEGER NOT NULL DEFAULT 0,
	manual_position INTEGER,
	created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_queue_entries_topic ON queue_entries(topic_id, created_at);

CREATE TABLE IF NOT EXISTS approvals (
	id TEXT PRIMARY KEY,
	topic_id TEXT NOT NULL REFERENCES topics(id) ON DELETE CASCADE,
	source_message_id TEXT NOT NULL DEFAULT '',
	card_message_id TEXT NOT NULL DEFAULT '',
	agent_id TEXT NOT NULL DEFAULT '',
	agent_name TEXT NOT NULL DEFAULT '',
	kind TEXT NOT NULL,
	action_type TEXT NOT NULL,
	action_label TEXT NOT NULL DEFAULT '',
	title TEXT NOT NULL,
	summary TEXT NOT NULL DEFAULT '',
	payload_json TEXT NOT NULL DEFAULT '{}',
	preview_json TEXT NOT NULL DEFAULT '[]',
	options_json TEXT NOT NULL DEFAULT '[]',
	allow_note INTEGER NOT NULL DEFAULT 1,
	status TEXT NOT NULL DEFAULT 'pending',
	chosen_option TEXT NOT NULL DEFAULT '',
	decision_reason TEXT NOT NULL DEFAULT '',
	decided_by TEXT NOT NULL DEFAULT '',
	decided_at TEXT NOT NULL DEFAULT '',
	exec_status TEXT NOT NULL DEFAULT 'none',
	exec_result_json TEXT NOT NULL DEFAULT '',
	exec_summary TEXT NOT NULL DEFAULT '',
	exec_error TEXT NOT NULL DEFAULT '',
	wake_policy TEXT NOT NULL DEFAULT 'always',
	created_at TEXT NOT NULL,
	updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_approvals_status_created ON approvals(status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_approvals_topic_created ON approvals(topic_id, created_at DESC);
`
	if _, err := s.db.ExecContext(ctx, schema); err != nil {
		return fmt.Errorf("migrate schema: %w", err)
	}
	// Idempotent column migrations for existing Clowder-L SQLite files.
	_, _ = s.db.ExecContext(ctx, `ALTER TABLE topics ADD COLUMN external_key TEXT NOT NULL DEFAULT ''`)
	_, _ = s.db.ExecContext(ctx, `ALTER TABLE topics ADD COLUMN schedule_id TEXT NOT NULL DEFAULT ''`)
	_, _ = s.db.ExecContext(ctx, `CREATE INDEX IF NOT EXISTS idx_topics_schedule_id ON topics(schedule_id) WHERE schedule_id != ''`)
	_, _ = s.db.ExecContext(ctx, `ALTER TABLE messages ADD COLUMN schedule_meta_json TEXT NOT NULL DEFAULT ''`)
	_, _ = s.db.ExecContext(ctx, `ALTER TABLE topics ADD COLUMN title_source TEXT NOT NULL DEFAULT ''`)
	_, _ = s.db.ExecContext(ctx, `CREATE UNIQUE INDEX IF NOT EXISTS idx_topics_external_key ON topics(external_key) WHERE external_key != ''`)
	_, _ = s.db.ExecContext(ctx, `ALTER TABLE topics ADD COLUMN lead_agent_id TEXT NOT NULL DEFAULT ''`)
	_, _ = s.db.ExecContext(ctx, `ALTER TABLE topics ADD COLUMN endless_mode INTEGER NOT NULL DEFAULT 0`)
	_, _ = s.db.ExecContext(ctx, `ALTER TABLE topics ADD COLUMN endless_rounds INTEGER NOT NULL DEFAULT 0`)
	_, _ = s.db.ExecContext(ctx, `ALTER TABLE topics ADD COLUMN endless_goal TEXT NOT NULL DEFAULT ''`)
	_, _ = s.db.ExecContext(ctx, `ALTER TABLE topics ADD COLUMN endless_goal_source TEXT NOT NULL DEFAULT ''`)
	_, _ = s.db.ExecContext(ctx, `ALTER TABLE topics ADD COLUMN agent_efforts_json TEXT NOT NULL DEFAULT '{}'`)
	_, _ = s.db.ExecContext(ctx, `ALTER TABLE topics ADD COLUMN dm_count_used INTEGER NOT NULL DEFAULT 0`)
	_, _ = s.db.ExecContext(ctx, `ALTER TABLE topics ADD COLUMN queue_paused INTEGER NOT NULL DEFAULT 0`)
	_, _ = s.db.ExecContext(ctx, `ALTER TABLE topics ADD COLUMN queue_pause_reason TEXT NOT NULL DEFAULT ''`)
	_, _ = s.db.ExecContext(ctx, `ALTER TABLE topics ADD COLUMN queue_revision INTEGER NOT NULL DEFAULT 0`)
	_, _ = s.db.ExecContext(ctx, `ALTER TABLE topics ADD COLUMN needs_reply_note TEXT NOT NULL DEFAULT ''`)
	_, _ = s.db.ExecContext(ctx, `ALTER TABLE topics ADD COLUMN last_read_seq INTEGER NOT NULL DEFAULT 0`)
	_, _ = s.db.ExecContext(ctx, `ALTER TABLE topics ADD COLUMN manual_unread INTEGER NOT NULL DEFAULT 0`)
	_, _ = s.db.ExecContext(ctx, `ALTER TABLE topics ADD COLUMN sort_order INTEGER NOT NULL DEFAULT 0`)
	_, _ = s.db.ExecContext(ctx, `ALTER TABLE topics ADD COLUMN archived_at TEXT NOT NULL DEFAULT ''`)
	_, _ = s.db.ExecContext(ctx, `ALTER TABLE topics ADD COLUMN last_activity_at TEXT NOT NULL DEFAULT ''`)
	_, _ = s.db.ExecContext(ctx, `
		UPDATE topics
		SET last_activity_at = COALESCE(
			(SELECT m.created_at FROM messages m WHERE m.topic_id = topics.id AND (m.channel = '' OR m.channel = 'public') ORDER BY m.seq DESC LIMIT 1),
			NULLIF(updated_at, ''),
			created_at
		)
		WHERE last_activity_at = ''`)
	_, _ = s.db.ExecContext(ctx, `ALTER TABLE topics ADD COLUMN source_topic_id TEXT NOT NULL DEFAULT ''`)
	_, _ = s.db.ExecContext(ctx, `ALTER TABLE topics ADD COLUMN source_message_id TEXT NOT NULL DEFAULT ''`)
	_, _ = s.db.ExecContext(ctx, `ALTER TABLE topics ADD COLUMN spawn_depth INTEGER NOT NULL DEFAULT 0`)
	_, _ = s.db.ExecContext(ctx, `ALTER TABLE agents ADD COLUMN custom_name INTEGER NOT NULL DEFAULT 0`)
	_, _ = s.db.ExecContext(ctx, `ALTER TABLE agents ADD COLUMN avatar TEXT NOT NULL DEFAULT ''`)
	_, _ = s.db.ExecContext(ctx, `ALTER TABLE agents ADD COLUMN account_id TEXT NOT NULL DEFAULT ''`)
	_, _ = s.db.ExecContext(ctx, `ALTER TABLE agents ADD COLUMN reasoning_effort TEXT NOT NULL DEFAULT ''`)
	_, _ = s.db.ExecContext(ctx, `ALTER TABLE agents ADD COLUMN codex_service_tier TEXT NOT NULL DEFAULT ''`)
	_, _ = s.db.ExecContext(ctx, `ALTER TABLE agent_sessions ADD COLUMN last_effort TEXT NOT NULL DEFAULT ''`)
	_, _ = s.db.ExecContext(ctx, `ALTER TABLE agent_sessions ADD COLUMN last_context_hash TEXT NOT NULL DEFAULT ''`)
	_, _ = s.db.ExecContext(ctx, `ALTER TABLE agents ADD COLUMN sort_order INTEGER NOT NULL DEFAULT 0`)
	_, _ = s.db.ExecContext(ctx, `ALTER TABLE agents ADD COLUMN profile_json TEXT NOT NULL DEFAULT ''`)
	_, _ = s.db.ExecContext(ctx, `ALTER TABLE messages ADD COLUMN channel TEXT NOT NULL DEFAULT 'public'`)
	_, _ = s.db.ExecContext(ctx, `ALTER TABLE messages ADD COLUMN recipient_agent_id TEXT NOT NULL DEFAULT ''`)
	_, _ = s.db.ExecContext(ctx, `ALTER TABLE messages ADD COLUMN peer_topic_id TEXT NOT NULL DEFAULT ''`)
	_, _ = s.db.ExecContext(ctx, `ALTER TABLE messages ADD COLUMN peer_topic_title TEXT NOT NULL DEFAULT ''`)
	_, _ = s.db.ExecContext(ctx, `ALTER TABLE messages ADD COLUMN peer_direction TEXT NOT NULL DEFAULT ''`)
	_, _ = s.db.ExecContext(ctx, `ALTER TABLE messages ADD COLUMN ping_reason TEXT NOT NULL DEFAULT ''`)
	_, _ = s.db.ExecContext(ctx, `ALTER TABLE messages ADD COLUMN attachments_json TEXT NOT NULL DEFAULT '[]'`)
	_, _ = s.db.ExecContext(ctx, `ALTER TABLE messages ADD COLUMN work_ref_json TEXT NOT NULL DEFAULT ''`)
	_, _ = s.db.ExecContext(ctx, `ALTER TABLE messages ADD COLUMN work_refs_json TEXT NOT NULL DEFAULT '[]'`)
	_, _ = s.db.ExecContext(ctx, `ALTER TABLE messages ADD COLUMN event_meta_json TEXT NOT NULL DEFAULT ''`)
	_, _ = s.db.ExecContext(ctx, `ALTER TABLE messages ADD COLUMN approval_id TEXT NOT NULL DEFAULT ''`)
	_, _ = s.db.ExecContext(ctx, `ALTER TABLE messages ADD COLUMN updated_at TEXT NOT NULL DEFAULT ''`)
	_, _ = s.db.ExecContext(ctx, `ALTER TABLE projects ADD COLUMN topic_groups_json TEXT NOT NULL DEFAULT '[]'`)
	_, _ = s.db.ExecContext(ctx, `ALTER TABLE topics ADD COLUMN group_name TEXT NOT NULL DEFAULT ''`)
	_, _ = s.db.ExecContext(ctx, `ALTER TABLE topic_projects ADD COLUMN position INTEGER NOT NULL DEFAULT 0`)
	_, _ = s.db.ExecContext(ctx, `ALTER TABLE schedules ADD COLUMN check_cmd TEXT NOT NULL DEFAULT ''`)
	_, _ = s.db.ExecContext(ctx, `ALTER TABLE schedules ADD COLUMN check_timeout_sec INTEGER NOT NULL DEFAULT 30`)
	_, _ = s.db.ExecContext(ctx, `ALTER TABLE schedules ADD COLUMN last_check_at TEXT NOT NULL DEFAULT ''`)
	_, _ = s.db.ExecContext(ctx, `ALTER TABLE schedules ADD COLUMN last_check_status TEXT NOT NULL DEFAULT ''`)
	_, _ = s.db.ExecContext(ctx, `ALTER TABLE schedules ADD COLUMN last_check_summary TEXT NOT NULL DEFAULT ''`)
	_, _ = s.db.ExecContext(ctx, `ALTER TABLE agents DROP COLUMN restrictions_json`)
	_, _ = s.db.ExecContext(ctx, `ALTER TABLE agents DROP COLUMN role`)
	_, _ = s.db.ExecContext(ctx, `ALTER TABLE agents DROP COLUMN persona`)
	// Normalize legacy topic statuses: `done` -> `idle`, and passive legacy `needs_reply` -> `idle`.
	_, _ = s.db.ExecContext(ctx, `UPDATE topics SET status = 'idle' WHERE status = 'done'`)
	_, _ = s.db.ExecContext(ctx, `
		UPDATE topics
		SET status = 'idle', status_note = ''
		WHERE status = 'needs_reply'
		  AND needs_reply_note = ''
		  AND (
		    status_note = ''
		    OR status_note IN ('等待第一条消息', '已手动停止', '已暂停自动接力')
		    OR status_note LIKE '%已回复%'
		    OR status_note LIKE '%等你查看%'
		  )`)
	// Rename legacy "agy" harness/default agent to "antigravity".
	_, _ = s.db.ExecContext(ctx, `UPDATE agents SET adapter = 'antigravity' WHERE adapter = 'agy'`)
	_, _ = s.db.ExecContext(ctx, `
		UPDATE agents
		SET id = 'antigravity',
		    name = CASE WHEN name = 'agy' THEN 'antigravity' ELSE name END,
		    display_name = CASE WHEN UPPER(display_name) = 'AGY' THEN 'Antigravity' ELSE display_name END,
		    aliases_json = CASE WHEN aliases_json = '["agy","antigravity"]' THEN '["antigravity","agy"]' ELSE aliases_json END
		WHERE id = 'agy'
		  AND NOT EXISTS (SELECT 1 FROM agents WHERE id = 'antigravity')`)
	_, _ = s.db.ExecContext(ctx, `
		UPDATE messages
		SET agent_id = 'antigravity',
		    sender_name = CASE WHEN UPPER(sender_name) = 'AGY' THEN 'Antigravity' ELSE sender_name END
		WHERE agent_id = 'agy'
		  AND NOT EXISTS (SELECT 1 FROM agents WHERE id = 'agy')`)
	_, _ = s.db.ExecContext(ctx, `
		UPDATE messages
		SET recipient_agent_id = 'antigravity'
		WHERE recipient_agent_id = 'agy'
		  AND NOT EXISTS (SELECT 1 FROM agents WHERE id = 'agy')`)
	_, _ = s.db.ExecContext(ctx, `
		UPDATE topics
		SET lead_agent_id = 'antigravity'
		WHERE lead_agent_id = 'agy'
		  AND NOT EXISTS (SELECT 1 FROM agents WHERE id = 'agy')`)
	// Normalize legacy starter agent handles/aliases (remove baked-in model names and match DisplayName).
	for _, m := range []struct {
		id         string
		oldName    string
		newName    string
		oldAliases []string
	}{
		{"claude", "claude", "Claude", []string{`["claude","opus","sonnet"]`, `["claude"]`}},
		{"codex", "codex", "Codex", []string{`["codex","gpt"]`, `["codex"]`}},
		{"devin", "devin", "Devin", []string{`["devin"]`}},
		{"antigravity", "antigravity", "Antigravity", []string{`["antigravity","agy"]`, `["agy","antigravity"]`, `["antigravity"]`}},
		{"gemini", "gemini", "Gemini", []string{`["gemini"]`}},
		{"deepseek", "deepseek", "DeepSeek", []string{`["deepseek","ds"]`, `["deepseek"]`}},
	} {
		_, _ = s.db.ExecContext(ctx,
			`UPDATE agents SET name = ? WHERE id = ? AND name = ? AND display_name = ?`,
			m.newName, m.id, m.oldName, m.newName,
		)
		for _, oldA := range m.oldAliases {
			_, _ = s.db.ExecContext(ctx,
				`UPDATE agents SET aliases_json = '[]' WHERE id = ? AND aliases_json = ?`,
				m.id, oldA,
			)
		}
	}
	if err := s.migrateSearchFTS(ctx); err != nil {
		return err
	}
	if err := s.migrateSeenMessagesBackfill(ctx); err != nil {
		return err
	}
	if err := s.migrateAgentCustomNames(ctx); err != nil {
		return err
	}
	if err := s.migrateSortableTimestamps(ctx); err != nil {
		return err
	}
	return nil
}

// sortableTimestampColumns lists every TEXT timestamp column across all business tables
// that must be stored in fixed-width UTC RFC3339Nano ("2006-01-02T15:04:05.000000000Z")
// so native SQLite string ordering & range comparisons match exact nanosecond chronology.
var sortableTimestampColumns = []struct {
	table string
	cols  []string
}{
	{"agents", []string{"created_at", "updated_at"}},
	{"projects", []string{"created_at"}},
	{"topics", []string{"archived_at", "created_at", "updated_at", "last_activity_at"}},
	{"topic_projects", []string{"added_at"}},
	{"messages", []string{"created_at", "updated_at"}},
	{"agent_sessions", []string{"updated_at"}},
	{"agent_seen_messages", []string{"seen_at"}},
	{"settings", []string{"updated_at"}},
	{"works", []string{"created_at", "updated_at"}},
	{"work_versions", []string{"created_at"}},
	{"ingress_sources", []string{"last_event_at", "created_at", "updated_at"}},
	{"event_receipts", []string{"created_at"}},
	{"quota_snapshots", []string{"resets_at", "recorded_at"}},
	{"schedules", []string{"last_run_at", "last_check_at", "next_run_at", "created_at", "updated_at"}},
	{"topic_tags", []string{"created_at"}},
	{"queue_entries", []string{"created_at"}},
	{"approvals", []string{"decided_at", "created_at", "updated_at"}},
}

// migrateSortableTimestamps idempotently normalizes legacy variable-width RFC3339Nano
// timestamps (e.g. "2026-12-19T12:03:30.59Z" or "+08:00") into fixed 30-byte UTC
// ("2006-01-02T15:04:05.000000000Z"). Fast pure-SQL updates handle standard UTC rows
// in place, with a Go fallback for any non-UTC offset rows.
func (s *Store) migrateSortableTimestamps(ctx context.Context) error {
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return fmt.Errorf("begin sortable timestamp migration: %w", err)
	}
	defer func() { _ = tx.Rollback() }()

	for _, spec := range sortableTimestampColumns {
		for _, col := range spec.cols {
			// Whole-second UTC: "2026-12-19T12:03:30Z" -> "2026-12-19T12:03:30.000000000Z"
			if _, err := tx.ExecContext(ctx, fmt.Sprintf(`
				UPDATE %s
				SET %s = substr(%s, 1, 19) || '.000000000Z'
				WHERE length(%s) = 20 AND substr(%s, 20, 1) = 'Z'`,
				spec.table, col, col, col, col,
			)); err != nil {
				return fmt.Errorf("normalize whole-second %s.%s: %w", spec.table, col, err)
			}
			// Trimmed fractional UTC: "2026-12-19T12:03:30.59Z" -> "2026-12-19T12:03:30.590000000Z"
			if _, err := tx.ExecContext(ctx, fmt.Sprintf(`
				UPDATE %s
				SET %s = substr(%s, 1, length(%s) - 1) || substr('000000000', 1, 30 - length(%s)) || 'Z'
				WHERE length(%s) BETWEEN 22 AND 29 AND substr(%s, 20, 1) = '.' AND substr(%s, -1, 1) = 'Z'`,
				spec.table, col, col, col, col, col, col, col,
			)); err != nil {
				return fmt.Errorf("normalize fractional %s.%s: %w", spec.table, col, err)
			}
			// Fallback for any remaining non-canonical timestamps (e.g. non-UTC timezone offsets).
			rows, err := tx.QueryContext(ctx, fmt.Sprintf(`
				SELECT rowid, %s FROM %s
				WHERE %s != '' AND NOT (length(%s) = 30 AND substr(%s, 20, 1) = '.' AND substr(%s, 30, 1) = 'Z')`,
				col, spec.table, col, col, col, col,
			))
			if err != nil {
				return fmt.Errorf("scan non-canonical %s.%s: %w", spec.table, col, err)
			}
			type rowFix struct {
				rowid int64
				fixed string
			}
			var fixes []rowFix
			for rows.Next() {
				var rowid int64
				var raw string
				if sErr := rows.Scan(&rowid, &raw); sErr != nil {
					_ = rows.Close()
					return sErr
				}
				if parsed := parseStoredTime(raw); !parsed.IsZero() {
					fixes = append(fixes, rowFix{rowid: rowid, fixed: formatSortableTimestamp(parsed)})
				}
			}
			if rErr := rows.Err(); rErr != nil {
				_ = rows.Close()
				return rErr
			}
			_ = rows.Close()
			for _, f := range fixes {
				if _, err := tx.ExecContext(ctx, fmt.Sprintf(`UPDATE %s SET %s = ? WHERE rowid = ?`, spec.table, col), f.fixed, f.rowid); err != nil {
					return fmt.Errorf("update fallback %s.%s rowid=%d: %w", spec.table, col, f.rowid, err)
				}
			}
		}
	}

	if err := tx.Commit(); err != nil {
		return fmt.Errorf("commit sortable timestamp migration: %w", err)
	}
	return nil
}

// migrateAgentCustomNames marks pre-existing agents that were manually renamed away from
// their adapter's canonical starter name so switching UI styles preserves custom names.
func (s *Store) migrateAgentCustomNames(ctx context.Context) error {
	val, err := s.GetSetting(ctx, settingAgentCustomNameMigrated)
	if err != nil {
		return err
	}
	if val == "1" {
		return nil
	}
	agents, err := s.ListAgents(ctx)
	if err != nil {
		return err
	}
	for _, a := range agents {
		if a.CustomName {
			continue
		}
		minName := MinimalAdapterName(a.Adapter)
		if minName == "" {
			continue
		}
		if !strings.EqualFold(strings.TrimSpace(a.DisplayName), minName) {
			if _, err := s.db.ExecContext(ctx, `UPDATE agents SET custom_name = 1 WHERE id = ?`, a.ID); err != nil {
				return err
			}
		}
	}
	return s.SetSetting(ctx, settingAgentCustomNameMigrated, "1")
}

// migrateSeenMessagesBackfill performs a one-time conservative backfill for pre-existing
// agent_sessions created before exact per-message seen tracking existed.
// It only marks messages the agent definitely saw (its own completed messages and their
// direct trigger messages), leaving other peers' messages unmarked so any previously
// skipped peer replies (e.g. late-finishing concurrent turns) are cleanly recovered.
func (s *Store) migrateSeenMessagesBackfill(ctx context.Context) error {
	val, err := s.GetSetting(ctx, "schema_seen_messages_backfilled")
	if err != nil {
		return err
	}
	if val == "1" {
		return nil
	}
	now := formatSortableTimestamp(time.Now())
	_, err = s.db.ExecContext(ctx, `
		INSERT OR IGNORE INTO agent_seen_messages (topic_id, agent_id, message_id, seen_at)
		SELECT s.topic_id, s.agent_id, m.id, ?
		FROM agent_sessions s
		JOIN messages m ON m.topic_id = s.topic_id
		WHERE s.cli_session_id != ''
		  AND m.status != 'streaming'
		  AND (
		    (m.sender_type = 'agent' AND m.agent_id = s.agent_id)
		    OR m.id IN (
		      SELECT own.trigger_message_id
		      FROM messages own
		      WHERE own.topic_id = s.topic_id
		        AND own.sender_type = 'agent'
		        AND own.agent_id = s.agent_id
		        AND own.trigger_message_id != ''
		    )
		  )`, now)
	if err != nil {
		return err
	}
	return s.SetSetting(ctx, "schema_seen_messages_backfilled", "1")
}

// MarkInterruptedStreamingMessages resets any dangling streaming messages from a previous run
// and updates any stuck `working` topics to `error` so nothing ever silently hangs.
func (s *Store) MarkInterruptedStreamingMessages(ctx context.Context) (int64, error) {
	return s.MarkInterruptedStreamingMessagesExcept(ctx, nil, nil)
}

// MarkInterruptedStreamingMessagesExcept resets dangling streaming messages and stuck
// `working` topics while sparing messages/topics still actively draining in a predecessor
// instance during hot handover.
func (s *Store) MarkInterruptedStreamingMessagesExcept(ctx context.Context, keepTopicIDs, keepMessageIDs []string) (int64, error) {
	nowStr := formatSortableTimestamp(time.Now())
	var (
		res sql.Result
		err error
	)
	if len(keepMessageIDs) == 0 && len(keepTopicIDs) == 0 {
		res, err = s.db.ExecContext(ctx,
			`UPDATE messages SET status = ?, updated_at = ? WHERE status = ?`,
			string(StatusInterrupted), nowStr, string(StatusStreaming),
		)
	} else {
		var conds []string
		args := []any{string(StatusInterrupted), nowStr, string(StatusStreaming)}
		if len(keepMessageIDs) > 0 {
			conds = append(conds, fmt.Sprintf("id NOT IN (%s)", placeholders(len(keepMessageIDs))))
			for _, id := range keepMessageIDs {
				args = append(args, id)
			}
		}
		if len(keepTopicIDs) > 0 {
			conds = append(conds, fmt.Sprintf("topic_id NOT IN (%s)", placeholders(len(keepTopicIDs))))
			for _, id := range keepTopicIDs {
				args = append(args, id)
			}
		}
		query := `UPDATE messages SET status = ?, updated_at = ? WHERE status = ? AND ` + strings.Join(conds, " AND ")
		res, err = s.db.ExecContext(ctx, query, args...)
	}
	if err != nil {
		return 0, err
	}

	if len(keepTopicIDs) == 0 {
		_, _ = s.db.ExecContext(ctx,
			`UPDATE topics SET status = ?, status_note = ? WHERE status = ?`,
			string(TopicError), "上次运行被中断，请确认是否继续", string(TopicWorking),
		)
	} else {
		args := []any{string(TopicError), "上次运行被中断，请确认是否继续", string(TopicWorking)}
		for _, id := range keepTopicIDs {
			args = append(args, id)
		}
		query := fmt.Sprintf(
			`UPDATE topics SET status = ?, status_note = ? WHERE status = ? AND id NOT IN (%s)`,
			placeholders(len(keepTopicIDs)),
		)
		_, _ = s.db.ExecContext(ctx, query, args...)
	}
	return res.RowsAffected()
}

// InterruptedSlot identifies an upstream (topicID, agentID, messageID) execution slot
// left unacknowledged when its draining predecessor disconnected.
type InterruptedSlot struct {
	TopicID   string
	AgentID   string
	MessageID string
}

// MarkSpecificStreamingMessagesInterrupted cleans up only the specific streaming messages
// owned by a crashed draining predecessor and returns the topic IDs where at least one
// streaming message was actually interrupted. Other active runs in the same topic on
// healthy instances remain untouched.
func (s *Store) MarkSpecificStreamingMessagesInterrupted(ctx context.Context, slots []InterruptedSlot) []string {
	if len(slots) == 0 {
		return nil
	}
	nowStr := formatSortableTimestamp(time.Now())
	affectedSeen := make(map[string]struct{}, len(slots))
	var affectedTopics []string
	for _, sl := range slots {
		var (
			res sql.Result
			err error
		)
		switch {
		case sl.MessageID != "":
			res, err = s.db.ExecContext(ctx,
				`UPDATE messages SET status = ?, updated_at = ? WHERE status = ? AND id = ?`,
				string(StatusInterrupted), nowStr, string(StatusStreaming), sl.MessageID,
			)
		case sl.TopicID != "" && sl.AgentID != "":
			res, err = s.db.ExecContext(ctx,
				`UPDATE messages SET status = ?, updated_at = ? WHERE status = ? AND topic_id = ? AND agent_id = ?`,
				string(StatusInterrupted), nowStr, string(StatusStreaming), sl.TopicID, sl.AgentID,
			)
		case sl.TopicID != "":
			res, err = s.db.ExecContext(ctx,
				`UPDATE messages SET status = ?, updated_at = ? WHERE status = ? AND topic_id = ?`,
				string(StatusInterrupted), nowStr, string(StatusStreaming), sl.TopicID,
			)
		}
		if err != nil || res == nil {
			continue
		}
		if n, _ := res.RowsAffected(); n > 0 && sl.TopicID != "" {
			if _, ok := affectedSeen[sl.TopicID]; !ok {
				affectedSeen[sl.TopicID] = struct{}{}
				affectedTopics = append(affectedTopics, sl.TopicID)
			}
		}
	}
	if len(affectedTopics) > 0 {
		tArgs := []any{string(TopicError), "旧实例异常退出，部分运行被中断，请确认是否继续", string(TopicWorking)}
		for _, id := range affectedTopics {
			tArgs = append(tArgs, id)
		}
		tQuery := fmt.Sprintf(
			`UPDATE topics SET status = ?, status_note = ? WHERE status = ? AND id IN (%s)`,
			placeholders(len(affectedTopics)),
		)
		_, _ = s.db.ExecContext(ctx, tQuery, tArgs...)
	}
	return affectedTopics
}

func placeholders(n int) string {
	if n <= 0 {
		return ""
	}
	return strings.Repeat("?,", n-1) + "?"
}

const settingAgentsAutoSeeded = "agents_auto_seeded"

func starterAgentCatalog() []Agent {
	specs := runtime.AllSpecs()
	catalog := make([]Agent, 0, len(specs))
	for _, sp := range specs {
		shortName := sp.Label
		if parts := strings.Fields(sp.Label); len(parts) > 0 {
			shortName = parts[0]
		}
		color := sp.Color
		if color == "" {
			color = "#6b6962"
		}
		catalog = append(catalog, Agent{
			ID:          sp.ID,
			Name:        shortName,
			DisplayName: shortName,
			Avatar:      "",
			Color:       color,
			Adapter:     sp.ID,
			Model:       "",
			Aliases:     []string{},
			Available:   true,
		})
	}
	return catalog
}

// SeedDefaultAgents inserts starter agents when the agents table is empty.
func (s *Store) SeedDefaultAgents(ctx context.Context) error {
	return s.SeedAgentsForAdapters(ctx, nil)
}

// SeedAgentsForAdapters seeds starter agents only for the detected local adapters
// (falling back to starter templates when installedAdapters is empty, used by unit tests).
func (s *Store) SeedAgentsForAdapters(ctx context.Context, installedAdapters []string) error {
	var count int
	if err := s.db.QueryRowContext(ctx, `SELECT COUNT(*) FROM agents`).Scan(&count); err != nil {
		return err
	}
	if count > 0 {
		return nil
	}

	catalog := starterAgentCatalog()
	allow := map[string]bool{}
	for _, id := range installedAdapters {
		allow[strings.ToLower(strings.TrimSpace(id))] = true
	}

	var toSeed []Agent
	if len(allow) > 0 {
		for _, a := range catalog {
			if allow[a.Adapter] {
				toSeed = append(toSeed, a)
			}
		}
	}
	if len(toSeed) == 0 {
		// Fallback starter set when no local CLI is detected (e.g. unit tests / CI).
		for _, a := range catalog {
			if a.ID == "claude" || a.ID == "codex" || a.ID == "gemini" {
				toSeed = append(toSeed, a)
			}
		}
	}

	for _, a := range toSeed {
		if _, err := s.CreateAgent(ctx, a); err != nil {
			return err
		}
	}
	return nil
}

// AutoProvisionAgents provisions starter team members once on a blank installation
// strictly from the locally detected CLI adapters.
//   - If agents already exist, it records the one-shot marker and makes no changes.
//   - If auto-provisioning already ran once (e.g. user later deleted all members), it does not re-seed.
//   - If no local CLIs are detected yet on a blank machine, it leaves the team empty without setting
//     the marker so installing CLIs later and restarting (or clicking rescan) provisions them cleanly.
func (s *Store) AutoProvisionAgents(ctx context.Context, installedAdapters []string) ([]Agent, error) {
	var count int
	if err := s.db.QueryRowContext(ctx, `SELECT COUNT(*) FROM agents`).Scan(&count); err != nil {
		return nil, err
	}
	if count > 0 {
		_ = s.SetSetting(ctx, settingAgentsAutoSeeded, "1")
		return []Agent{}, nil
	}

	seededFlag, err := s.GetSetting(ctx, settingAgentsAutoSeeded)
	if err != nil {
		return nil, err
	}
	if seededFlag == "1" {
		return []Agent{}, nil
	}

	allow := map[string]bool{}
	for _, id := range installedAdapters {
		if trimmed := strings.ToLower(strings.TrimSpace(id)); trimmed != "" {
			allow[trimmed] = true
		}
	}
	if len(allow) == 0 {
		return []Agent{}, nil
	}

	created := []Agent{}
	for _, a := range starterAgentCatalog() {
		if !allow[a.Adapter] {
			continue
		}
		ag, err := s.CreateAgent(ctx, a)
		if err != nil {
			return created, err
		}
		created = append(created, ag)
	}
	if len(created) > 0 {
		if err := s.SetSetting(ctx, settingAgentsAutoSeeded, "1"); err != nil {
			return created, err
		}
	}
	return created, nil
}

// SyncInstalledAgents creates starter team members for any detected local CLI adapter
// not yet represented in the current team, without touching or duplicating existing members.
func (s *Store) SyncInstalledAgents(ctx context.Context, installedAdapters []string) ([]Agent, error) {
	existing, err := s.ListAgents(ctx)
	if err != nil {
		return nil, err
	}
	existingAdapters := map[string]bool{}
	existingIDs := map[string]bool{}
	for _, a := range existing {
		existingAdapters[strings.ToLower(strings.TrimSpace(a.Adapter))] = true
		existingIDs[strings.ToLower(strings.TrimSpace(a.ID))] = true
	}

	allow := map[string]bool{}
	for _, id := range installedAdapters {
		if trimmed := strings.ToLower(strings.TrimSpace(id)); trimmed != "" {
			allow[trimmed] = true
		}
	}

	created := []Agent{}
	for _, tmpl := range starterAgentCatalog() {
		if !allow[tmpl.Adapter] || existingAdapters[tmpl.Adapter] {
			continue
		}
		if existingIDs[strings.ToLower(tmpl.ID)] {
			tmpl.ID = ""
		}
		ag, err := s.CreateAgent(ctx, tmpl)
		if err != nil {
			return created, err
		}
		existingAdapters[tmpl.Adapter] = true
		existingIDs[strings.ToLower(ag.ID)] = true
		created = append(created, ag)
	}
	if len(created) > 0 {
		_ = s.SetSetting(ctx, settingAgentsAutoSeeded, "1")
	}
	return created, nil
}

// --- Agents ---

func (s *Store) ListAgents(ctx context.Context) ([]Agent, error) {
	rows, err := s.db.QueryContext(ctx, `
		SELECT id, name, display_name, custom_name, avatar, color, adapter, account_id, model, reasoning_effort, codex_service_tier,
		       aliases_json, profile_json, available, sort_order, created_at, updated_at
		FROM agents ORDER BY sort_order ASC, created_at ASC, id ASC`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	out := []Agent{}
	for rows.Next() {
		a, err := scanAgent(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, a)
	}
	return out, rows.Err()
}

func (s *Store) GetAgent(ctx context.Context, id string) (Agent, error) {
	row := s.db.QueryRowContext(ctx, `
		SELECT id, name, display_name, custom_name, avatar, color, adapter, account_id, model, reasoning_effort, codex_service_tier,
		       aliases_json, profile_json, available, sort_order, created_at, updated_at
		FROM agents WHERE id = ?`, id)
	a, err := scanAgent(row)
	if errors.Is(err, sql.ErrNoRows) {
		return Agent{}, ErrNotFound
	}
	return a, err
}

func (s *Store) CreateAgent(ctx context.Context, a Agent) (Agent, error) {
	now := time.Now().UTC()
	if strings.TrimSpace(a.ID) == "" {
		a.ID = uuid.NewString()[:8]
	}
	if strings.TrimSpace(a.Name) == "" {
		a.Name = a.ID
	}
	if strings.TrimSpace(a.DisplayName) == "" {
		a.DisplayName = a.Name
	}
	if strings.TrimSpace(a.Color) == "" {
		a.Color = "#2383e2"
	}
	if a.Aliases == nil {
		a.Aliases = []string{}
	}
	if isZeroAgentProfile(a.Profile) {
		a.Profile = DefaultAgentProfile()
	} else {
		a.Profile = NormalizeAgentProfile(a.Profile)
	}
	if a.SortOrder <= 0 {
		var maxOrder int
		_ = s.db.QueryRowContext(ctx, `SELECT COALESCE(MAX(sort_order), 0) FROM agents`).Scan(&maxOrder)
		a.SortOrder = maxOrder + 1
	}
	a.CreatedAt = now
	a.UpdatedAt = now

	a.AccountID = strings.TrimSpace(a.AccountID)
	a.Model = strings.TrimSpace(a.Model)
	a.ReasoningEffort = strings.TrimSpace(a.ReasoningEffort)
	a.CodexServiceTier = strings.TrimSpace(a.CodexServiceTier)
	_, err := s.db.ExecContext(ctx, `
		INSERT INTO agents (
			id, name, display_name, custom_name, avatar, color, adapter, account_id, model, reasoning_effort, codex_service_tier,
			aliases_json, profile_json, available, sort_order, created_at, updated_at
		) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		a.ID, a.Name, a.DisplayName, boolToInt(a.CustomName), a.Avatar, a.Color, a.Adapter, a.AccountID, a.Model, a.ReasoningEffort, a.CodexServiceTier,
		marshalJSON(a.Aliases, "[]"), marshalAgentProfile(a.Profile),
		boolToInt(a.Available), a.SortOrder, formatSortableTimestamp(now), formatSortableTimestamp(now),
	)
	if err != nil {
		return Agent{}, err
	}
	_ = s.SetSetting(ctx, settingAgentsAutoSeeded, "1")
	return a, nil
}

func (s *Store) UpdateAgent(ctx context.Context, a Agent) (Agent, error) {
	existing, err := s.GetAgent(ctx, a.ID)
	if err != nil {
		return Agent{}, err
	}
	a.SortOrder = existing.SortOrder
	a.CreatedAt = existing.CreatedAt
	a.UpdatedAt = time.Now().UTC()
	if a.Aliases == nil {
		a.Aliases = []string{}
	}
	if isZeroAgentProfile(a.Profile) {
		a.Profile = existing.Profile
	} else {
		a.Profile = NormalizeAgentProfile(a.Profile)
	}

	a.AccountID = strings.TrimSpace(a.AccountID)
	a.Model = strings.TrimSpace(a.Model)
	a.ReasoningEffort = strings.TrimSpace(a.ReasoningEffort)
	a.CodexServiceTier = strings.TrimSpace(a.CodexServiceTier)
	_, err = s.db.ExecContext(ctx, `
		UPDATE agents SET
			name = ?, display_name = ?, custom_name = ?, avatar = ?, color = ?, adapter = ?, account_id = ?, model = ?, reasoning_effort = ?, codex_service_tier = ?,
			aliases_json = ?, profile_json = ?, available = ?, updated_at = ?
		WHERE id = ?`,
		a.Name, a.DisplayName, boolToInt(a.CustomName), a.Avatar, a.Color, a.Adapter, a.AccountID, a.Model, a.ReasoningEffort, a.CodexServiceTier,
		marshalJSON(a.Aliases, "[]"), marshalAgentProfile(a.Profile),
		boolToInt(a.Available), formatSortableTimestamp(a.UpdatedAt), a.ID,
	)
	if err != nil {
		return Agent{}, err
	}
	return a, nil
}

// ReorderAgents persists a new explicit display/execution order for agents.
// Valid IDs in orderedIDs are placed first (in order, deduplicated), followed by
// any remaining existing agents in their prior relative order.
func (s *Store) ReorderAgents(ctx context.Context, orderedIDs []string) error {
	existing, err := s.ListAgents(ctx)
	if err != nil {
		return err
	}
	if len(existing) == 0 {
		return nil
	}
	valid := make(map[string]bool, len(existing))
	for _, a := range existing {
		valid[a.ID] = true
	}
	seen := make(map[string]bool, len(existing))
	finalOrder := make([]string, 0, len(existing))
	for _, raw := range orderedIDs {
		id := strings.TrimSpace(raw)
		if id == "" || !valid[id] || seen[id] {
			continue
		}
		seen[id] = true
		finalOrder = append(finalOrder, id)
	}
	for _, a := range existing {
		if !seen[a.ID] {
			finalOrder = append(finalOrder, a.ID)
		}
	}

	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback() }()

	stmt, err := tx.PrepareContext(ctx, `UPDATE agents SET sort_order = ? WHERE id = ?`)
	if err != nil {
		return err
	}
	defer stmt.Close()

	for idx, id := range finalOrder {
		if _, err := stmt.ExecContext(ctx, idx+1, id); err != nil {
			return err
		}
	}
	return tx.Commit()
}

// ClearAgentAccountID resets account_id to "" for any agent bound to a deleted account
// and clears their cached CLI sessions so the next turn starts cleanly on the active account.
func (s *Store) ClearAgentAccountID(ctx context.Context, accountID string) error {
	accountID = strings.TrimSpace(accountID)
	if accountID == "" {
		return nil
	}
	rows, err := s.db.QueryContext(ctx, `SELECT id FROM agents WHERE account_id = ?`, accountID)
	if err != nil {
		return err
	}
	var affected []string
	for rows.Next() {
		var id string
		if err := rows.Scan(&id); err == nil {
			affected = append(affected, id)
		}
	}
	_ = rows.Close()

	now := formatSortableTimestamp(time.Now())
	if _, err := s.db.ExecContext(ctx, `UPDATE agents SET account_id = '', updated_at = ? WHERE account_id = ?`, now, accountID); err != nil {
		return err
	}
	for _, agentID := range affected {
		_ = s.ClearAllAgentSessions(ctx, agentID)
	}
	return nil
}

// ClearUnboundAdapterSessions clears cached CLI sessions for all agents using
// adapter without a dedicated account_id binding (called when the host active
// account for that adapter is switched so turns start cleanly on the new account).
func (s *Store) ClearUnboundAdapterSessions(ctx context.Context, adapter string) error {
	adapter = strings.ToLower(strings.TrimSpace(adapter))
	if adapter == "" {
		return nil
	}
	rows, err := s.db.QueryContext(ctx,
		`SELECT id FROM agents WHERE LOWER(adapter) = ? AND TRIM(COALESCE(account_id, '')) = ''`,
		adapter,
	)
	if err != nil {
		return err
	}
	var affected []string
	for rows.Next() {
		var id string
		if err := rows.Scan(&id); err == nil {
			affected = append(affected, id)
		}
	}
	_ = rows.Close()
	for _, agentID := range affected {
		_ = s.ClearAllAgentSessions(ctx, agentID)
	}
	return nil
}

func (s *Store) DeleteAgent(ctx context.Context, id string) error {
	res, err := s.db.ExecContext(ctx, `DELETE FROM agents WHERE id = ?`, id)
	if err != nil {
		return err
	}
	n, _ := res.RowsAffected()
	if n == 0 {
		return ErrNotFound
	}
	return nil
}

// --- Projects ---

func (s *Store) ListProjects(ctx context.Context) ([]Project, error) {
	rows, err := s.db.QueryContext(ctx, `SELECT id, name, path, created_at, topic_groups_json FROM projects ORDER BY name ASC, created_at ASC`)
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

func (s *Store) EnsureProject(ctx context.Context, name, dirPath string) (Project, error) {
	cleanPath := filepath.Clean(strings.TrimSpace(dirPath))
	if cleanPath == "" || cleanPath == "." {
		return Project{}, errors.New("project path is required")
	}

	var existing Project
	var createdRaw string
	err := s.db.QueryRowContext(ctx, `SELECT id, name, path, created_at, topic_groups_json FROM projects WHERE path = ?`, cleanPath).
		Scan(&existing.ID, &existing.Name, &existing.Path, &createdRaw, groupList{&existing.TopicGroups})
	if err == nil {
		existing.CreatedAt, _ = time.Parse(time.RFC3339Nano, createdRaw)
		return existing, nil
	}
	if !errors.Is(err, sql.ErrNoRows) {
		return Project{}, err
	}

	if strings.TrimSpace(name) == "" {
		name = filepath.Base(cleanPath)
	}
	p := Project{TopicGroups: []string{},
		ID:        uuid.NewString()[:8],
		Name:      name,
		Path:      cleanPath,
		CreatedAt: time.Now().UTC(),
	}
	_, err = s.db.ExecContext(ctx,
		`INSERT INTO projects (id, name, path, created_at) VALUES (?, ?, ?, ?)`,
		p.ID, p.Name, p.Path, formatSortableTimestamp(p.CreatedAt),
	)
	if err != nil {
		return Project{}, err
	}
	return p, nil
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
	t.lead_agent_id, t.endless_mode, t.endless_rounds, t.endless_goal, t.endless_goal_source, t.source_topic_id, t.source_message_id, t.spawn_depth, t.preferred_agent_ids_json, t.agent_efforts_json, t.pinned, t.sort_order, t.archived_at, t.dm_count_used, t.created_at, t.updated_at, t.last_activity_at`

// topicActiveOrderClause keeps pinned topics anchored at the top in user-defined sort_order,
// while unpinned topics automatically float by most recent real public interaction (last_activity_at).
const topicActiveOrderClause = `ORDER BY t.pinned DESC, CASE WHEN t.pinned = 1 THEN t.sort_order ELSE 0 END ASC, COALESCE(NULLIF(t.last_activity_at, ''), t.updated_at) DESC, t.id ASC`

// formatSortableTimestamp emits a fixed-width UTC RFC3339Nano timestamp so SQLite string
// comparisons stay strictly monotonic even across whole-second boundaries.
func formatSortableTimestamp(ts time.Time) string {
	return ts.UTC().Format("2006-01-02T15:04:05.000000000Z")
}

func (s *Store) ListTopics(ctx context.Context) ([]Topic, error) {
	return s.listTopicsQuery(ctx, `WHERE t.archived_at = ''`, topicActiveOrderClause)
}

func (s *Store) ListArchivedTopics(ctx context.Context) ([]Topic, error) {
	return s.listTopicsQuery(ctx, `WHERE t.archived_at != ''`, `ORDER BY t.archived_at DESC, t.updated_at DESC`)
}

func (s *Store) ListAllTopics(ctx context.Context) ([]Topic, error) {
	return s.listTopicsQuery(ctx, ``, topicActiveOrderClause)
}

func (s *Store) listTopicsQuery(ctx context.Context, whereClause, orderClause string) ([]Topic, error) {
	query := `SELECT ` + topicSelectCols + ` FROM topics t`
	if whereClause != "" {
		query += ` ` + whereClause
	}
	if orderClause != "" {
		query += ` ` + orderClause
	}
	rows, err := s.db.QueryContext(ctx, query)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	topics := []Topic{}
	for rows.Next() {
		t, err := scanTopic(rows)
		if err != nil {
			return nil, err
		}
		topics = append(topics, t)
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}

	participantsByTopic, err := s.listAllTopicMessageAgents(ctx)
	if err != nil {
		return nil, err
	}
	tagsByTopic, err := s.listAllTopicTags(ctx)
	if err != nil {
		return nil, err
	}
	for i := range topics {
		projs, err := s.listTopicProjects(ctx, topics[i].ID)
		if err != nil {
			return nil, err
		}
		topics[i].Projects = projs
		if tg := tagsByTopic[topics[i].ID]; len(tg) > 0 {
			topics[i].Tags = tg
		} else {
			topics[i].Tags = []string{}
		}
		topics[i].ParticipantAgentIDs = mergeTopicParticipantIDs(topics[i], participantsByTopic[topics[i].ID])
	}
	return topics, nil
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
	tags, err := s.listTopicTags(ctx, t.ID)
	if err != nil {
		return Topic{}, err
	}
	t.Tags = tags
	msgAgents, err := s.listTopicMessageAgents(ctx, t.ID)
	if err != nil {
		return Topic{}, err
	}
	t.ParticipantAgentIDs = mergeTopicParticipantIDs(t, msgAgents)
	return t, nil
}

func (s *Store) listAllTopicMessageAgents(ctx context.Context) (map[string][]string, error) {
	rows, err := s.db.QueryContext(ctx, `
		SELECT topic_id, agent_id
		FROM messages
		WHERE sender_type = 'agent' AND agent_id != ''
		GROUP BY topic_id, agent_id
		ORDER BY topic_id ASC, MIN(seq) ASC`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := make(map[string][]string)
	for rows.Next() {
		var topicID, agentID string
		if err := rows.Scan(&topicID, &agentID); err != nil {
			return nil, err
		}
		out[topicID] = append(out[topicID], agentID)
	}
	return out, rows.Err()
}

func (s *Store) listTopicMessageAgents(ctx context.Context, topicID string) ([]string, error) {
	rows, err := s.db.QueryContext(ctx, `
		SELECT agent_id
		FROM messages
		WHERE topic_id = ? AND sender_type = 'agent' AND agent_id != ''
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

func (s *Store) CreateTopic(ctx context.Context, t Topic, projectIDs []string) (Topic, error) {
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
			id, title, title_source, external_key, schedule_id, status, status_note, needs_reply_note, last_read_seq, lead_agent_id, endless_mode, endless_rounds, endless_goal, endless_goal_source, source_topic_id, source_message_id, spawn_depth, preferred_agent_ids_json, agent_efforts_json, pinned, sort_order, archived_at, dm_count_used, created_at, updated_at, last_activity_at
		) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		t.ID, t.Title, strings.TrimSpace(t.TitleSource), strings.TrimSpace(t.ExternalKey), strings.TrimSpace(t.ScheduleID), string(t.Status), t.StatusNote, t.NeedsReplyNote, t.LastReadSeq, t.LeadAgentID, boolToInt(t.EndlessMode), t.EndlessRounds, strings.TrimSpace(t.EndlessGoal), strings.TrimSpace(t.EndlessGoalSource), strings.TrimSpace(t.SourceTopicID), strings.TrimSpace(t.SourceMessageID), max(0, t.SpawnDepth), marshalJSON(t.PreferredAgentIDs, "[]"), marshalJSON(t.AgentEfforts, "{}"),
		boolToInt(t.Pinned), t.SortOrder, archivedAtRaw, t.DMCountUsed, formatSortableTimestamp(now), formatSortableTimestamp(now), formatSortableTimestamp(t.LastActivityAt),
	)
	if err != nil {
		return Topic{}, err
	}

	if err := insertTopicProjects(ctx, tx, t.ID, projectIDs, formatSortableTimestamp(now)); err != nil {
		return Topic{}, err
	}
	if len(t.Tags) > 0 {
		if err := replaceTopicTagsTx(ctx, tx, t.ID, NormalizeTagPaths(t.Tags), formatSortableTimestamp(now)); err != nil {
			return Topic{}, err
		}
	}

	if err := tx.Commit(); err != nil {
		return Topic{}, err
	}
	return s.GetTopic(ctx, t.ID)
}

func (s *Store) UpdateTopic(ctx context.Context, t Topic) (Topic, error) {
	existing, err := s.GetTopic(ctx, t.ID)
	if err != nil {
		return Topic{}, err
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

	archivedAtRaw := ""
	if t.Archived {
		if t.ArchivedAt != nil && !t.ArchivedAt.IsZero() {
			archivedAtRaw = formatSortableTimestamp(*t.ArchivedAt)
		} else if existing.ArchivedAt != nil && !existing.ArchivedAt.IsZero() {
			archivedAtRaw = formatSortableTimestamp(*existing.ArchivedAt)
		} else {
			archivedAtRaw = formatSortableTimestamp(t.UpdatedAt)
		}
	}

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

// SetTopicEndlessGoalIfEmpty atomically populates endless_goal only when it is currently empty.
// Used for agent first-round drafting so an agent can never overwrite an existing or human-edited goal.
func (s *Store) SetTopicEndlessGoalIfEmpty(ctx context.Context, topicID, goal, source string) (Topic, bool, error) {
	goal = strings.TrimSpace(goal)
	source = strings.TrimSpace(source)
	if goal == "" || source == "" {
		return Topic{}, false, nil
	}
	res, err := s.db.ExecContext(ctx,
		`UPDATE topics SET endless_goal = ?, endless_goal_source = ?, updated_at = ? WHERE id = ? AND endless_goal = '' AND endless_goal_source = ''`,
		goal, source, formatSortableTimestamp(time.Now()), topicID,
	)
	if err != nil {
		return Topic{}, false, err
	}
	affected, _ := res.RowsAffected()
	if affected == 0 {
		return Topic{}, false, nil
	}
	tp, err := s.GetTopic(ctx, topicID)
	return tp, err == nil, err
}

// IncrementTopicEndlessRound atomically increments endless_rounds for an active endless topic.
// Returns (topic, true, nil) when endless_mode is still active, or (zero, false, nil) if disabled concurrently.
func (s *Store) IncrementTopicEndlessRound(ctx context.Context, topicID string) (Topic, bool, error) {
	res, err := s.db.ExecContext(ctx,
		`UPDATE topics SET endless_rounds = endless_rounds + 1, updated_at = ? WHERE id = ? AND endless_mode = 1 AND archived_at = ''`,
		formatSortableTimestamp(time.Now()), topicID,
	)
	if err != nil {
		return Topic{}, false, err
	}
	affected, _ := res.RowsAffected()
	if affected == 0 {
		return Topic{}, false, nil
	}
	tp, err := s.GetTopic(ctx, topicID)
	return tp, err == nil, err
}

// UpdateTopicStatus atomically updates only status, status_note, needs_reply_note and updated_at
// without overwriting concurrent configuration edits (like endlessMode, leadAgentId, or title).
func (s *Store) UpdateTopicStatus(ctx context.Context, topicID string, status TopicStatus, statusNote, needsReplyNote string) (Topic, error) {
	if _, err := s.db.ExecContext(ctx,
		`UPDATE topics SET status = ?, status_note = ?, needs_reply_note = ?, updated_at = ? WHERE id = ?`,
		string(status), statusNote, needsReplyNote, formatSortableTimestamp(time.Now()), topicID,
	); err != nil {
		return Topic{}, err
	}
	return s.GetTopic(ctx, topicID)
}

// UpdateTopicStatusIfEndless atomically updates status only if endless_mode is still active and non-archived.
func (s *Store) UpdateTopicStatusIfEndless(ctx context.Context, topicID string, status TopicStatus, statusNote string) (Topic, bool, error) {
	res, err := s.db.ExecContext(ctx,
		`UPDATE topics SET status = ?, status_note = ?, needs_reply_note = '', updated_at = ? WHERE id = ? AND endless_mode = 1 AND archived_at = ''`,
		string(status), statusNote, formatSortableTimestamp(time.Now()), topicID,
	)
	if err != nil {
		return Topic{}, false, err
	}
	affected, _ := res.RowsAffected()
	if affected == 0 {
		return Topic{}, false, nil
	}
	tp, err := s.GetTopic(ctx, topicID)
	return tp, err == nil, err
}

// ListActiveEndlessTopics returns all non-archived topics with endless_mode enabled and a coordinator assigned.
func (s *Store) ListActiveEndlessTopics(ctx context.Context) ([]Topic, error) {
	return s.listTopicsQuery(ctx, `WHERE t.archived_at = '' AND t.endless_mode = 1 AND t.lead_agent_id != ''`, `ORDER BY t.updated_at DESC`)
}

// TouchTopicActivity bumps a topic's last_activity_at (and updated_at) on real human/public
// interactions that do not immediately insert a message row (e.g. deferred queued submission).
func (s *Store) TouchTopicActivity(ctx context.Context, topicID string) (Topic, error) {
	now := time.Now().UTC()
	if _, err := s.db.ExecContext(
		ctx,
		`UPDATE topics SET updated_at = ?, last_activity_at = ? WHERE id = ?`,
		formatSortableTimestamp(now),
		formatSortableTimestamp(now),
		topicID,
	); err != nil {
		return Topic{}, err
	}
	return s.GetTopic(ctx, topicID)
}

// ReorderTopics persists a user-defined display order across active topics (governing pinned
// topic order) without mutating updated_at or last_activity_at timestamps.
func (s *Store) ReorderTopics(ctx context.Context, topicIDs []string) ([]Topic, error) {
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return nil, err
	}
	defer func() { _ = tx.Rollback() }()

	rows, err := tx.QueryContext(ctx, `SELECT t.id FROM topics t WHERE t.archived_at = '' `+topicActiveOrderClause)
	if err != nil {
		return nil, err
	}
	var existingIDs []string
	activeSet := make(map[string]struct{})
	for rows.Next() {
		var id string
		if err := rows.Scan(&id); err != nil {
			_ = rows.Close()
			return nil, err
		}
		existingIDs = append(existingIDs, id)
		activeSet[id] = struct{}{}
	}
	if err := rows.Err(); err != nil {
		_ = rows.Close()
		return nil, err
	}
	_ = rows.Close()

	finalOrder := make([]string, 0, len(existingIDs))
	seen := make(map[string]struct{}, len(existingIDs))
	for _, rawID := range topicIDs {
		id := strings.TrimSpace(rawID)
		if id == "" {
			continue
		}
		if _, ok := activeSet[id]; !ok {
			continue
		}
		if _, dup := seen[id]; dup {
			continue
		}
		seen[id] = struct{}{}
		finalOrder = append(finalOrder, id)
	}
	for _, id := range existingIDs {
		if _, ok := seen[id]; ok {
			continue
		}
		finalOrder = append(finalOrder, id)
	}

	for idx, id := range finalOrder {
		if _, err := tx.ExecContext(ctx, `UPDATE topics SET sort_order = ? WHERE id = ?`, int64(idx+1), id); err != nil {
			return nil, err
		}
	}

	if err := tx.Commit(); err != nil {
		return nil, err
	}
	return s.ListTopics(ctx)
}

// MarkTopicRead monotonically advances last_read_seq and clears manual_unread without bumping
// updated_at so reading a topic clears its unread badge without reordering the sidebar.
func (s *Store) MarkTopicRead(ctx context.Context, topicID string, upToSeq int64) (Topic, error) {
	if _, err := s.GetTopic(ctx, topicID); err != nil {
		return Topic{}, err
	}
	if upToSeq > 0 {
		_, err := s.db.ExecContext(ctx, `
			UPDATE topics
			SET last_read_seq = CASE WHEN ? > last_read_seq THEN ? ELSE last_read_seq END,
			    manual_unread = 0
			WHERE id = ?`, upToSeq, upToSeq, topicID)
		if err != nil {
			return Topic{}, err
		}
	} else {
		_, err := s.db.ExecContext(ctx, `
			UPDATE topics
			SET last_read_seq = MAX(
				last_read_seq,
				COALESCE((SELECT MAX(seq) FROM messages WHERE topic_id = ? AND status != ?), 0)
			),
			    manual_unread = 0
			WHERE id = ?`, topicID, string(StatusStreaming), topicID)
		if err != nil {
			return Topic{}, err
		}
	}
	return s.GetTopic(ctx, topicID)
}

// MarkTopicUnread marks a topic as unread without bumping updated_at or last_activity_at.
// If the topic has completed public agent/event/schedule messages, last_read_seq is also
// rolled back by 1 below the latest such message so subsequent arrivals increment cleanly.
func (s *Store) MarkTopicUnread(ctx context.Context, topicID string) (Topic, error) {
	if _, err := s.GetTopic(ctx, topicID); err != nil {
		return Topic{}, err
	}
	var latestSeq int64
	if err := s.db.QueryRowContext(ctx, `
		SELECT COALESCE(MAX(seq), 0) FROM messages
		WHERE topic_id = ?
		  AND (channel = '' OR channel = 'public')
		  AND sender_type IN ('agent', 'event', 'schedule')
		  AND status = 'complete'`, topicID).Scan(&latestSeq); err != nil {
		return Topic{}, err
	}
	if latestSeq > 0 {
		_, err := s.db.ExecContext(ctx, `
			UPDATE topics
			SET last_read_seq = CASE WHEN last_read_seq >= ? THEN ? ELSE last_read_seq END,
			    manual_unread = 1
			WHERE id = ?`, latestSeq, latestSeq-1, topicID)
		if err != nil {
			return Topic{}, err
		}
	} else {
		_, err := s.db.ExecContext(ctx, `
			UPDATE topics
			SET manual_unread = 1
			WHERE id = ?`, topicID)
		if err != nil {
			return Topic{}, err
		}
	}
	return s.GetTopic(ctx, topicID)
}

func (s *Store) SetTopicProjects(ctx context.Context, topicID string, projectIDs []string) (Topic, error) {
	if _, err := s.GetTopic(ctx, topicID); err != nil {
		return Topic{}, err
	}
	now := formatSortableTimestamp(time.Now())
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return Topic{}, err
	}
	defer func() { _ = tx.Rollback() }()

	first := ""
	for _, id := range projectIDs {
		first = strings.TrimSpace(id)
		if first != "" {
			break
		}
	}
	if _, err = tx.ExecContext(ctx, `UPDATE topics SET group_name='' WHERE id=? AND `+primaryProject+` IS NOT ?`, topicID, first); err != nil {
		return Topic{}, err
	}
	if _, err := tx.ExecContext(ctx, `DELETE FROM topic_projects WHERE topic_id = ?`, topicID); err != nil {
		return Topic{}, err
	}
	if err := insertTopicProjects(ctx, tx, topicID, projectIDs, now); err != nil {
		return Topic{}, err
	}
	if _, err := tx.ExecContext(ctx, `UPDATE topics SET updated_at = ? WHERE id = ?`, now, topicID); err != nil {
		return Topic{}, err
	}
	if err := tx.Commit(); err != nil {
		return Topic{}, err
	}
	return s.GetTopic(ctx, topicID)
}

func insertTopicProjects(ctx context.Context, tx *sql.Tx, topicID string, projectIDs []string, addedAt string) error {
	seen := make(map[string]struct{}, len(projectIDs))
	pos := 0
	for _, rawPID := range projectIDs {
		pid := strings.TrimSpace(rawPID)
		if pid == "" {
			continue
		}
		if _, dup := seen[pid]; dup {
			continue
		}
		seen[pid] = struct{}{}
		if _, err := tx.ExecContext(ctx,
			`INSERT OR IGNORE INTO topic_projects (topic_id, project_id, position, added_at) VALUES (?, ?, ?, ?)`,
			topicID, pid, pos, addedAt,
		); err != nil {
			return err
		}
		pos++
	}
	return nil
}

func (s *Store) DeleteTopic(ctx context.Context, id string) error {
	res, err := s.db.ExecContext(ctx, `DELETE FROM topics WHERE id = ?`, id)
	if err != nil {
		return err
	}
	n, _ := res.RowsAffected()
	if n == 0 {
		return ErrNotFound
	}
	return nil
}

// --- Messages ---

const messageSelectCols = `
	id, topic_id, seq, channel, sender_type, sender_name, agent_id, recipient_agent_id,
	peer_topic_id, peer_topic_title, peer_direction, content, attachments_json, thinking,
	tool_events_json, action_json, decision_json, approval_id, work_ref_json, work_refs_json, event_meta_json, schedule_meta_json, routing_note, ping_reason, status,
	trigger_message_id, hop_depth, usage_json, error_text, created_at, updated_at`

func (s *Store) CreateMessage(ctx context.Context, m Message) (Message, error) {
	now := time.Now().UTC()
	if strings.TrimSpace(m.ID) == "" {
		m.ID = uuid.NewString()
	}
	if m.Status == "" {
		m.Status = StatusComplete
	}
	if m.Channel == "" {
		m.Channel = ChannelPublic
	}
	if m.ToolEvents == nil {
		m.ToolEvents = []ToolEvent{}
	}
	if m.Attachments == nil {
		m.Attachments = []Attachment{}
	}
	if m.WorkRefs == nil {
		m.WorkRefs = []WorkCardRef{}
	}
	m.CreatedAt = now

	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return Message{}, err
	}
	defer func() { _ = tx.Rollback() }()

	var nextSeq int64
	if err := tx.QueryRowContext(ctx, `SELECT COALESCE(MAX(seq), 0) + 1 FROM messages WHERE topic_id = ?`, m.TopicID).Scan(&nextSeq); err != nil {
		return Message{}, err
	}
	m.Seq = nextSeq

	usageJSON, actionJSON, decisionJSON, workRefJSON, eventMetaJSON, scheduleMetaJSON := "", "", "", "", "", ""
	if m.Usage != nil {
		usageJSON = marshalJSON(m.Usage, "")
	}
	if m.Action != nil {
		actionJSON = marshalJSON(m.Action, "")
	}
	if m.Decision != nil {
		decisionJSON = marshalJSON(m.Decision, "")
	}
	if m.WorkRef != nil {
		workRefJSON = marshalJSON(m.WorkRef, "")
	}
	if m.EventMeta != nil {
		eventMetaJSON = marshalJSON(m.EventMeta, "")
	}
	if m.ScheduleMeta != nil {
		scheduleMetaJSON = marshalJSON(m.ScheduleMeta, "")
	}

	_, err = tx.ExecContext(ctx, `
		INSERT INTO messages (
			id, topic_id, seq, channel, sender_type, sender_name, agent_id, recipient_agent_id,
			peer_topic_id, peer_topic_title, peer_direction, content, attachments_json, thinking,
			tool_events_json, action_json, decision_json, approval_id, work_ref_json, work_refs_json, event_meta_json, schedule_meta_json, routing_note, ping_reason, status,
			trigger_message_id, hop_depth, usage_json, error_text, created_at
		) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		m.ID, m.TopicID, m.Seq, string(m.Channel), string(m.SenderType), m.SenderName, m.AgentID, m.RecipientAgentID,
		m.PeerTopicID, m.PeerTopicTitle, string(m.PeerDirection), m.Content, marshalJSON(m.Attachments, "[]"), m.Thinking,
		marshalJSON(m.ToolEvents, "[]"), actionJSON, decisionJSON, m.ApprovalID, workRefJSON, marshalJSON(m.WorkRefs, "[]"), eventMetaJSON, scheduleMetaJSON, m.RoutingNote, m.PingReason, string(m.Status),
		m.TriggerMessageID, m.HopDepth, usageJSON, m.ErrorText, formatSortableTimestamp(now),
	)
	if err != nil {
		return Message{}, err
	}

	if m.Channel == ChannelPublic {
		if _, err := tx.ExecContext(ctx, `UPDATE topics SET updated_at = ?, last_activity_at = ? WHERE id = ?`, formatSortableTimestamp(now), formatSortableTimestamp(now), m.TopicID); err != nil {
			return Message{}, err
		}
	} else {
		if _, err := tx.ExecContext(ctx, `UPDATE topics SET updated_at = ? WHERE id = ?`, formatSortableTimestamp(now), m.TopicID); err != nil {
			return Message{}, err
		}
	}

	if err := tx.Commit(); err != nil {
		return Message{}, err
	}
	if m.Channel == ChannelPublic && m.Status != StatusStreaming {
		s.NotifyVisiblePublicSeq(m.TopicID, m.Seq)
	}
	return m, nil
}

// NotifyVisiblePublicSeq records the highest visible public-timeline seq for a topic.
func (s *Store) NotifyVisiblePublicSeq(topicID string, seq int64) {
	if topicID == "" || seq <= 0 {
		return
	}
	s.publicSeqMu.Lock()
	if s.publicMaxSeq == nil {
		s.publicMaxSeq = map[string]int64{}
	}
	if seq > s.publicMaxSeq[topicID] {
		s.publicMaxSeq[topicID] = seq
	}
	s.publicSeqMu.Unlock()
}

// LatestVisiblePublicSeq returns the highest seq of any visible public message in a topic
// (excluding still-empty streaming placeholders). Always reconciles against SQLite so
// hot-handover draining predecessors observe messages created by the active successor.
func (s *Store) LatestVisiblePublicSeq(topicID string) int64 {
	if topicID == "" {
		return 0
	}

	var maxSeq int64
	_ = s.db.QueryRow(`
		SELECT COALESCE(MAX(seq), 0)
		FROM messages
		WHERE topic_id = ?
		  AND channel = 'public'
		  AND (status != 'streaming' OR content != '' OR thinking != '' OR (tool_events_json != '' AND tool_events_json != '[]'))`,
		topicID,
	).Scan(&maxSeq)
	s.publicSeqMu.Lock()
	if s.publicMaxSeq == nil {
		s.publicMaxSeq = map[string]int64{}
	}
	if maxSeq > s.publicMaxSeq[topicID] {
		s.publicMaxSeq[topicID] = maxSeq
	}
	got := s.publicMaxSeq[topicID]
	s.publicSeqMu.Unlock()
	return got
}

// LatestPublicInterjectionSeq returns the highest seq of any external or human public
// message (user, event, or schedule) in a topic. In-progress agent segments split on
// these interjections rather than on concurrent sibling agent messages, preventing two
// simultaneously streaming agents from fragmenting each other.
func (s *Store) LatestPublicInterjectionSeq(topicID string) int64 {
	if topicID == "" {
		return 0
	}
	var maxSeq int64
	_ = s.db.QueryRow(`
		SELECT COALESCE(MAX(seq), 0)
		FROM messages
		WHERE topic_id = ?
		  AND channel = 'public'
		  AND sender_type IN ('user', 'event', 'schedule')`,
		topicID,
	).Scan(&maxSeq)
	return maxSeq
}

// DeleteMessage removes an unused empty streaming message (for example a steer segment
// opened right at turn EOF before any output was produced).
func (s *Store) DeleteMessage(ctx context.Context, messageID string) error {
	if strings.TrimSpace(messageID) == "" {
		return nil
	}
	_, err := s.db.ExecContext(ctx, `DELETE FROM messages WHERE id = ?`, messageID)
	return err
}

func (s *Store) GetMessage(ctx context.Context, id string) (Message, error) {
	row := s.db.QueryRowContext(ctx, `SELECT `+messageSelectCols+` FROM messages WHERE id = ?`, id)
	m, err := scanMessage(row)
	if errors.Is(err, sql.ErrNoRows) {
		return Message{}, ErrNotFound
	}
	return m, err
}

func (s *Store) UpdateMessage(ctx context.Context, m Message) error {
	usageJSON, actionJSON, decisionJSON := "", "", ""
	if m.Usage != nil {
		usageJSON = marshalJSON(m.Usage, "")
	}
	if m.Action != nil {
		actionJSON = marshalJSON(m.Action, "")
	}
	if m.Decision != nil {
		decisionJSON = marshalJSON(m.Decision, "")
	}
	if m.ToolEvents == nil {
		m.ToolEvents = []ToolEvent{}
	}
	if m.Attachments == nil {
		m.Attachments = []Attachment{}
	}
	if m.Status != StatusStreaming {
		nowStr := formatSortableTimestamp(time.Now())
		_, err := s.db.ExecContext(ctx, `
			UPDATE messages SET
				content = ?, attachments_json = ?, thinking = ?, tool_events_json = ?, action_json = ?, decision_json = ?,
				routing_note = ?, ping_reason = ?, status = ?, usage_json = ?, error_text = ?, updated_at = ?
			WHERE id = ?`,
			m.Content, marshalJSON(m.Attachments, "[]"), m.Thinking, marshalJSON(m.ToolEvents, "[]"), actionJSON, decisionJSON,
			m.RoutingNote, m.PingReason, string(m.Status), usageJSON, m.ErrorText, nowStr, m.ID,
		)
		return err
	}
	_, err := s.db.ExecContext(ctx, `
		UPDATE messages SET
			content = ?, attachments_json = ?, thinking = ?, tool_events_json = ?, action_json = ?, decision_json = ?,
			routing_note = ?, ping_reason = ?, status = ?, usage_json = ?, error_text = ?
		WHERE id = ?`,
		m.Content, marshalJSON(m.Attachments, "[]"), m.Thinking, marshalJSON(m.ToolEvents, "[]"), actionJSON, decisionJSON,
		m.RoutingNote, m.PingReason, string(m.Status), usageJSON, m.ErrorText, m.ID,
	)
	return err
}

// UpdateStreamingProgress persists only the changed partial columns for an active
// streaming message so crash recovery and hot-handover reads retain mid-turn progress.
// It is guarded by status = 'streaming' so it never overwrites a finalized message.
func (s *Store) UpdateStreamingProgress(ctx context.Context, messageID, content, thinking string, toolEvents []ToolEvent, updateContent, updateThinking, updateTools bool) error {
	if messageID == "" {
		return nil
	}
	sets := make([]string, 0, 3)
	args := make([]any, 0, 5)
	if updateContent {
		sets = append(sets, "content = ?")
		args = append(args, content)
	}
	if updateThinking {
		sets = append(sets, "thinking = ?")
		args = append(args, thinking)
	}
	if updateTools {
		if toolEvents == nil {
			toolEvents = []ToolEvent{}
		}
		sets = append(sets, "tool_events_json = ?")
		args = append(args, marshalJSON(toolEvents, "[]"))
	}
	if len(sets) == 0 {
		return nil
	}
	args = append(args, messageID, string(StatusStreaming))
	_, err := s.db.ExecContext(ctx, `UPDATE messages SET `+strings.Join(sets, ", ")+` WHERE id = ? AND status = ?`, args...)
	return err
}

// PromoteMessageToTail moves a still-empty streaming message to MAX(seq)+1 and refreshes
// its created_at so it sits after any messages posted while it was silent.
func (s *Store) PromoteMessageToTail(ctx context.Context, messageID string) (Message, error) {
	now := time.Now().UTC()
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return Message{}, err
	}
	defer func() { _ = tx.Rollback() }()

	var topicID string
	var currentSeq int64
	if err := tx.QueryRowContext(ctx, `SELECT topic_id, seq FROM messages WHERE id = ?`, messageID).Scan(&topicID, &currentSeq); err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return Message{}, ErrNotFound
		}
		return Message{}, err
	}

	var maxSeq int64
	if err := tx.QueryRowContext(ctx, `SELECT COALESCE(MAX(seq), 0) FROM messages WHERE topic_id = ?`, topicID).Scan(&maxSeq); err != nil {
		return Message{}, err
	}
	if currentSeq < maxSeq {
		nextSeq := maxSeq + 1
		if _, err := tx.ExecContext(ctx, `UPDATE messages SET seq = ?, created_at = ? WHERE id = ?`, nextSeq, formatSortableTimestamp(now), messageID); err != nil {
			return Message{}, err
		}
	}
	if err := tx.Commit(); err != nil {
		return Message{}, err
	}
	return s.GetMessage(ctx, messageID)
}

// SealMessageSegment finalizes a completed segment strictly in place without changing
// its seq or created_at, keeping prior work chronologically anchored above later interjections.
func (s *Store) SealMessageSegment(ctx context.Context, m Message) (Message, error) {
	now := time.Now().UTC()
	if m.ToolEvents == nil {
		m.ToolEvents = []ToolEvent{}
	}
	if m.Attachments == nil {
		m.Attachments = []Attachment{}
	}
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return Message{}, err
	}
	defer func() { _ = tx.Rollback() }()

	var currentSeq int64
	var channelRaw, workRefsRaw, createdAtRaw string
	if err := tx.QueryRowContext(ctx, `SELECT seq, channel, work_refs_json, created_at FROM messages WHERE id = ?`, m.ID).Scan(&currentSeq, &channelRaw, &workRefsRaw, &createdAtRaw); err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return Message{}, ErrNotFound
		}
		return Message{}, err
	}
	m.WorkRefs = mergeStoredWorkRefs(workRefsRaw, m.WorkRefs)
	m.Seq = currentSeq
	m.Status = StatusComplete
	m.UpdatedAt = now
	if parsed, pErr := time.Parse(time.RFC3339Nano, createdAtRaw); pErr == nil {
		m.CreatedAt = parsed
	}

	if _, err := tx.ExecContext(ctx, `
		UPDATE messages SET
			content = ?, attachments_json = ?, thinking = ?, tool_events_json = ?,
			work_refs_json = ?, routing_note = ?, status = ?, updated_at = ?
		WHERE id = ?`,
		m.Content, marshalJSON(m.Attachments, "[]"), m.Thinking, marshalJSON(m.ToolEvents, "[]"),
		marshalJSON(m.WorkRefs, "[]"), m.RoutingNote, string(StatusComplete), formatSortableTimestamp(now), m.ID,
	); err != nil {
		return Message{}, err
	}
	if channelRaw == "" || channelRaw == string(ChannelPublic) {
		if _, err := tx.ExecContext(ctx, `UPDATE topics SET updated_at = ?, last_activity_at = ? WHERE id = ?`, formatSortableTimestamp(now), formatSortableTimestamp(now), m.TopicID); err != nil {
			return Message{}, err
		}
	} else {
		if _, err := tx.ExecContext(ctx, `UPDATE topics SET updated_at = ? WHERE id = ?`, formatSortableTimestamp(now), m.TopicID); err != nil {
			return Message{}, err
		}
	}
	if err := tx.Commit(); err != nil {
		return Message{}, err
	}
	if m.Channel == ChannelPublic {
		s.NotifyVisiblePublicSeq(m.TopicID, m.Seq)
	}
	return m, nil
}

func mergeStoredWorkRefs(workRefsRaw string, next []WorkCardRef) []WorkCardRef {
	var storedRefs []WorkCardRef
	if workRefsRaw != "" && workRefsRaw != "[]" {
		unmarshalJSON(workRefsRaw, &storedRefs)
	}
	if len(storedRefs) == 0 {
		return next
	}
	merged := append([]WorkCardRef(nil), storedRefs...)
	for _, r := range next {
		merged = upsertWorkCardRefSlice(merged, r)
	}
	return merged
}

// FinalizeMessage persists a completed/errored/interrupted message.
// If the message had never emitted any content before newer messages arrived (!PreserveSeq and
// empty persisted content/thinking/toolEvents), it is atomically promoted to MAX(seq)+1 so
// silent starts do not strand empty bubbles in the past while preserving unread accounting.
// Messages that already produced output at their seq stay anchored at their original position.
func (s *Store) FinalizeMessage(ctx context.Context, m Message) (Message, error) {
	now := time.Now().UTC()
	usageJSON, actionJSON, decisionJSON := "", "", ""
	if m.Usage != nil {
		usageJSON = marshalJSON(m.Usage, "")
	}
	if m.Action != nil {
		actionJSON = marshalJSON(m.Action, "")
	}
	if m.Decision != nil {
		decisionJSON = marshalJSON(m.Decision, "")
	}
	if m.ToolEvents == nil {
		m.ToolEvents = []ToolEvent{}
	}
	if m.Attachments == nil {
		m.Attachments = []Attachment{}
	}

	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return Message{}, err
	}
	defer func() { _ = tx.Rollback() }()

	var currentSeq int64
	var channelRaw, workRefsRaw, prevContent, prevThinking, prevToolsRaw, createdAtRaw string
	if err := tx.QueryRowContext(ctx, `SELECT seq, channel, work_refs_json, content, thinking, tool_events_json, created_at FROM messages WHERE id = ?`, m.ID).
		Scan(&currentSeq, &channelRaw, &workRefsRaw, &prevContent, &prevThinking, &prevToolsRaw, &createdAtRaw); err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return Message{}, ErrNotFound
		}
		return Message{}, err
	}

	m.WorkRefs = mergeStoredWorkRefs(workRefsRaw, m.WorkRefs)

	var maxSeq int64
	if err := tx.QueryRowContext(ctx, `SELECT COALESCE(MAX(seq), 0) FROM messages WHERE topic_id = ?`, m.TopicID).Scan(&maxSeq); err != nil {
		return Message{}, err
	}

	wasEmptyInDB := prevContent == "" && prevThinking == "" && (prevToolsRaw == "" || prevToolsRaw == "[]")
	finalSeq := currentSeq
	createdAt := now
	if !m.PreserveSeq && currentSeq < maxSeq && wasEmptyInDB {
		finalSeq = maxSeq + 1
	} else if parsed, pErr := time.Parse(time.RFC3339Nano, createdAtRaw); pErr == nil {
		createdAt = parsed
	}
	m.Seq = finalSeq
	m.CreatedAt = createdAt
	updatedAtStr := ""
	if m.Status != StatusStreaming {
		m.UpdatedAt = now
		updatedAtStr = formatSortableTimestamp(now)
	}

	_, err = tx.ExecContext(ctx, `
		UPDATE messages SET
			seq = ?, content = ?, attachments_json = ?, thinking = ?, tool_events_json = ?, action_json = ?, decision_json = ?,
			work_refs_json = ?, routing_note = ?, ping_reason = ?, status = ?, usage_json = ?, error_text = ?, created_at = ?,
			updated_at = CASE WHEN ? != '' THEN ? ELSE updated_at END
		WHERE id = ?`,
		m.Seq, m.Content, marshalJSON(m.Attachments, "[]"), m.Thinking, marshalJSON(m.ToolEvents, "[]"), actionJSON, decisionJSON,
		marshalJSON(m.WorkRefs, "[]"), m.RoutingNote, m.PingReason, string(m.Status), usageJSON, m.ErrorText, formatSortableTimestamp(createdAt),
		updatedAtStr, updatedAtStr, m.ID,
	)
	if err != nil {
		return Message{}, err
	}

	if (channelRaw == "" || channelRaw == string(ChannelPublic)) && (m.Status == StatusComplete || m.Status == StatusError) {
		if _, err := tx.ExecContext(ctx, `UPDATE topics SET updated_at = ?, last_activity_at = ? WHERE id = ?`, formatSortableTimestamp(now), formatSortableTimestamp(now), m.TopicID); err != nil {
			return Message{}, err
		}
	} else {
		if _, err := tx.ExecContext(ctx, `UPDATE topics SET updated_at = ? WHERE id = ?`, formatSortableTimestamp(now), m.TopicID); err != nil {
			return Message{}, err
		}
	}

	if err := tx.Commit(); err != nil {
		return Message{}, err
	}
	if m.Channel == ChannelPublic {
		s.NotifyVisiblePublicSeq(m.TopicID, m.Seq)
	}
	return m, nil
}

func upsertWorkCardRefSlice(refs []WorkCardRef, next WorkCardRef) []WorkCardRef {
	for i := range refs {
		if (next.WorkID != "" && refs[i].WorkID == next.WorkID) || (next.Slug != "" && refs[i].Slug == next.Slug) {
			refs[i] = next
			return refs
		}
	}
	return append(refs, next)
}

// UpsertMessageWorkRef attaches or updates a work card reference directly on an existing message
// (used when an agent publishes or iterates a work mid-turn so the card stays anchored to its reply).
func (s *Store) UpsertMessageWorkRef(ctx context.Context, messageID string, ref WorkCardRef) (Message, error) {
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return Message{}, err
	}
	defer func() { _ = tx.Rollback() }()

	var workRefsRaw string
	if err := tx.QueryRowContext(ctx, `SELECT work_refs_json FROM messages WHERE id = ?`, messageID).Scan(&workRefsRaw); err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return Message{}, ErrNotFound
		}
		return Message{}, err
	}

	var refs []WorkCardRef
	if workRefsRaw != "" && workRefsRaw != "[]" {
		unmarshalJSON(workRefsRaw, &refs)
	}
	refs = upsertWorkCardRefSlice(refs, ref)

	if _, err := tx.ExecContext(ctx, `UPDATE messages SET work_refs_json = ? WHERE id = ?`, marshalJSON(refs, "[]"), messageID); err != nil {
		return Message{}, err
	}

	updated, err := scanMessage(tx.QueryRowContext(ctx, `SELECT `+messageSelectCols+` FROM messages WHERE id = ?`, messageID))
	if err != nil {
		return Message{}, err
	}
	if err := tx.Commit(); err != nil {
		return Message{}, err
	}
	return updated, nil
}

func (s *Store) ListMessages(ctx context.Context, topicID string, afterSeq int64) ([]Message, error) {
	rows, err := s.db.QueryContext(ctx, `SELECT `+messageSelectCols+` FROM messages WHERE topic_id = ? AND seq > ? ORDER BY seq ASC`, topicID, afterSeq)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	out := []Message{}
	for rows.Next() {
		m, err := scanMessage(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, m)
	}
	return out, rows.Err()
}

// ListRecentMessages returns up to `limit` latest messages of a topic in ascending seq order.
func (s *Store) ListRecentMessages(ctx context.Context, topicID string, limit int) ([]Message, error) {
	if limit <= 0 {
		limit = 10
	}
	rows, err := s.db.QueryContext(ctx, `SELECT `+messageSelectCols+` FROM messages WHERE topic_id = ? ORDER BY seq DESC LIMIT ?`, topicID, limit)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	out := []Message{}
	for rows.Next() {
		m, err := scanMessage(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, m)
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	for l, r := 0, len(out)-1; l < r; l, r = l+1, r-1 {
		out[l], out[r] = out[r], out[l]
	}
	return out, nil
}

// LatestPublicMessagesByTopic returns the latest non-empty completed public message per topic.
func (s *Store) LatestPublicMessagesByTopic(ctx context.Context) (map[string]Message, error) {
	rows, err := s.db.QueryContext(ctx, `
		SELECT `+messageSelectCols+`
		FROM (
			SELECT *, ROW_NUMBER() OVER (PARTITION BY topic_id ORDER BY seq DESC) AS rn
			FROM messages
			WHERE (channel = '' OR channel = 'public')
			  AND status != 'streaming'
			  AND TRIM(content) != ''
		)
		WHERE rn = 1`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	out := map[string]Message{}
	for rows.Next() {
		m, err := scanMessage(rows)
		if err != nil {
			return nil, err
		}
		out[m.TopicID] = m
	}
	return out, rows.Err()
}

// RecentCrossTopicMessage is a lightweight cross-topic public message slice used by the
// companion organizer to detect delta activity and extract living memories / follow-ups.
type RecentCrossTopicMessage struct {
	MessageID   string
	TopicID     string
	TopicTitle  string
	Seq         int64
	SenderType  SenderType
	SenderName  string
	AgentID     string
	Content     string
	CreatedAt   time.Time
	UpdatedAt   time.Time
	EffectiveAt time.Time
}

const publicMessageEffectiveTSExpr = `COALESCE(NULLIF(m.updated_at, ''), m.created_at)`

// HasUserMessageSince reports whether any topic received a user message after since.
func (s *Store) HasUserMessageSince(ctx context.Context, since time.Time) (bool, error) {
	sinceStr := ""
	if !since.IsZero() {
		sinceStr = formatSortableTimestamp(since)
	}
	var count int
	var err error
	if sinceStr == "" {
		err = s.db.QueryRowContext(ctx, `
			SELECT COUNT(1) FROM messages m
			WHERE m.sender_type = 'user' AND (m.channel = '' OR m.channel = 'public') AND TRIM(m.content) != ''`,
		).Scan(&count)
	} else {
		err = s.db.QueryRowContext(ctx, `
			SELECT COUNT(1) FROM messages m
			WHERE m.sender_type = 'user' AND (m.channel = '' OR m.channel = 'public')
			  AND TRIM(m.content) != '' AND `+publicMessageEffectiveTSExpr+` > ?`,
			sinceStr,
		).Scan(&count)
	}
	if err != nil {
		return false, err
	}
	return count > 0, nil
}

// CountCompletedPublicMessagesSince counts non-empty completed public messages (user or agent)
// across all topics whose effective completion time (updated_at fallback created_at) is after since.
func (s *Store) CountCompletedPublicMessagesSince(ctx context.Context, since time.Time) (int, error) {
	var count int
	var err error
	if since.IsZero() {
		err = s.db.QueryRowContext(ctx, `
			SELECT COUNT(1) FROM messages m
			WHERE (m.channel = '' OR m.channel = 'public')
			  AND m.status != 'streaming'
			  AND m.sender_type IN ('user', 'agent')
			  AND TRIM(m.content) != ''`,
		).Scan(&count)
	} else {
		err = s.db.QueryRowContext(ctx, `
			SELECT COUNT(1) FROM messages m
			WHERE (m.channel = '' OR m.channel = 'public')
			  AND m.status != 'streaming'
			  AND m.sender_type IN ('user', 'agent')
			  AND TRIM(m.content) != ''
			  AND `+publicMessageEffectiveTSExpr+` > ?`,
			formatSortableTimestamp(since),
		).Scan(&count)
	}
	return count, err
}

func scanCrossTopicMessages(rows *sql.Rows) ([]RecentCrossTopicMessage, error) {
	out := []RecentCrossTopicMessage{}
	for rows.Next() {
		var item RecentCrossTopicMessage
		var senderRaw, createdRaw, updatedRaw, effectiveRaw string
		if err := rows.Scan(
			&item.MessageID, &item.TopicID, &item.TopicTitle, &item.Seq,
			&senderRaw, &item.SenderName, &item.AgentID, &item.Content,
			&createdRaw, &updatedRaw, &effectiveRaw,
		); err != nil {
			return nil, err
		}
		item.SenderType = SenderType(senderRaw)
		item.CreatedAt = parseStoredTime(createdRaw)
		if strings.TrimSpace(updatedRaw) != "" {
			item.UpdatedAt = parseStoredTime(updatedRaw)
		}
		item.EffectiveAt = parseStoredTime(effectiveRaw)
		if item.EffectiveAt.IsZero() {
			item.EffectiveAt = item.CreatedAt
		}
		out = append(out, item)
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	return out, nil
}

// ListRecentPublicMessagesSince returns up to limit non-empty completed public messages
// across all topics in chronological (oldest-first) order.
// When since is non-zero, it consumes the oldest batch strictly after since (ASC LIMIT)
// so watermarks advance incrementally without ever skipping middle messages.
// When since is zero (initial lookback / manual fallback), it takes the latest limit messages
// and reverses them to chronological order.
func (s *Store) ListRecentPublicMessagesSince(ctx context.Context, since time.Time, limit int) ([]RecentCrossTopicMessage, error) {
	if limit <= 0 {
		limit = 40
	}
	var rows *sql.Rows
	var err error
	reverseResult := false
	if since.IsZero() {
		reverseResult = true
		rows, err = s.db.QueryContext(ctx, `
			SELECT m.id, m.topic_id, COALESCE(t.title, ''), m.seq, m.sender_type, m.sender_name, m.agent_id, m.content,
			       m.created_at, m.updated_at, `+publicMessageEffectiveTSExpr+` AS effective_ts
			FROM messages m
			LEFT JOIN topics t ON t.id = m.topic_id
			WHERE (m.channel = '' OR m.channel = 'public')
			  AND m.status != 'streaming'
			  AND m.sender_type IN ('user', 'agent')
			  AND TRIM(m.content) != ''
			ORDER BY effective_ts DESC, m.id DESC
			LIMIT ?`, limit)
	} else {
		rows, err = s.db.QueryContext(ctx, `
			SELECT m.id, m.topic_id, COALESCE(t.title, ''), m.seq, m.sender_type, m.sender_name, m.agent_id, m.content,
			       m.created_at, m.updated_at, `+publicMessageEffectiveTSExpr+` AS effective_ts
			FROM messages m
			LEFT JOIN topics t ON t.id = m.topic_id
			WHERE (m.channel = '' OR m.channel = 'public')
			  AND m.status != 'streaming'
			  AND m.sender_type IN ('user', 'agent')
			  AND TRIM(m.content) != ''
			  AND `+publicMessageEffectiveTSExpr+` > ?
			ORDER BY effective_ts ASC, m.id ASC
			LIMIT ?`, formatSortableTimestamp(since), limit)
	}
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	out, err := scanCrossTopicMessages(rows)
	if err != nil {
		return nil, err
	}
	if reverseResult {
		for l, r := 0, len(out)-1; l < r; l, r = l+1, r-1 {
			out[l], out[r] = out[r], out[l]
		}
	}
	return out, nil
}

// ListLatestPublicMessagesForTopic returns up to limit most recently finalized non-empty
// public messages (user or agent) for a single topic, ordered oldest-first within the slice.
func (s *Store) ListLatestPublicMessagesForTopic(ctx context.Context, topicID string, limit int) ([]RecentCrossTopicMessage, error) {
	topicID = strings.TrimSpace(topicID)
	if topicID == "" {
		return nil, nil
	}
	if limit <= 0 {
		limit = 2
	}
	rows, err := s.db.QueryContext(ctx, `
		SELECT m.id, m.topic_id, COALESCE(t.title, ''), m.seq, m.sender_type, m.sender_name, m.agent_id, m.content,
		       m.created_at, m.updated_at, `+publicMessageEffectiveTSExpr+` AS effective_ts
		FROM messages m
		LEFT JOIN topics t ON t.id = m.topic_id
		WHERE m.topic_id = ?
		  AND (m.channel = '' OR m.channel = 'public')
		  AND m.status != 'streaming'
		  AND m.sender_type IN ('user', 'agent')
		  AND TRIM(m.content) != ''
		ORDER BY effective_ts DESC, m.seq DESC
		LIMIT ?`, topicID, limit)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	out, err := scanCrossTopicMessages(rows)
	if err != nil {
		return nil, err
	}
	for l, r := 0, len(out)-1; l < r; l, r = l+1, r-1 {
		out[l], out[r] = out[r], out[l]
	}
	return out, nil
}

func (s *Store) GetAgentSession(ctx context.Context, topicID, agentID string) (AgentSession, error) {
	var sess AgentSession
	var updatedRaw string
	err := s.db.QueryRowContext(ctx, `
		SELECT topic_id, agent_id, cli_session_id, last_seen_seq, last_effort, last_context_hash, updated_at
		FROM agent_sessions WHERE topic_id = ? AND agent_id = ?`, topicID, agentID,
	).Scan(&sess.TopicID, &sess.AgentID, &sess.CLISessionID, &sess.LastSeenSeq, &sess.LastEffort, &sess.LastContextHash, &updatedRaw)
	if errors.Is(err, sql.ErrNoRows) {
		return AgentSession{TopicID: topicID, AgentID: agentID}, nil
	}
	if err != nil {
		return AgentSession{}, err
	}
	sess.UpdatedAt, _ = time.Parse(time.RFC3339Nano, updatedRaw)
	return sess, nil
}

func (s *Store) UpsertAgentSession(ctx context.Context, sess AgentSession) error {
	now := formatSortableTimestamp(time.Now())
	_, err := s.db.ExecContext(ctx, `
		INSERT INTO agent_sessions (topic_id, agent_id, cli_session_id, last_seen_seq, last_effort, last_context_hash, updated_at)
		VALUES (?, ?, ?, ?, ?, ?, ?)
		ON CONFLICT(topic_id, agent_id) DO UPDATE SET
			cli_session_id = CASE WHEN excluded.cli_session_id != '' THEN excluded.cli_session_id ELSE agent_sessions.cli_session_id END,
			last_seen_seq = MAX(agent_sessions.last_seen_seq, excluded.last_seen_seq),
			last_effort = excluded.last_effort,
			last_context_hash = CASE WHEN excluded.last_context_hash != '' THEN excluded.last_context_hash ELSE agent_sessions.last_context_hash END,
			updated_at = excluded.updated_at`,
		sess.TopicID, sess.AgentID, sess.CLISessionID, sess.LastSeenSeq, strings.TrimSpace(sess.LastEffort), sess.LastContextHash, now,
	)
	return err
}

// ClearAllAgentSessions clears all persisted CLI session bindings for an agent across
// every topic (used when the agent switches harness or independently bound account).
func (s *Store) ClearAllAgentSessions(ctx context.Context, agentID string) error {
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback() }()

	if _, err := tx.ExecContext(ctx, `DELETE FROM agent_seen_messages WHERE agent_id = ?`, agentID); err != nil {
		return err
	}
	if _, err := tx.ExecContext(ctx, `DELETE FROM agent_sessions WHERE agent_id = ?`, agentID); err != nil {
		return err
	}
	return tx.Commit()
}

// ClearAgentSession resets both the persisted CLI session binding and all exact
// delivered-message markers for (topicID, agentID) so the next turn rebuilds
// full topic context from scratch.
func (s *Store) ClearAgentSession(ctx context.Context, topicID, agentID string) error {
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback() }()

	if _, err := tx.ExecContext(ctx,
		`DELETE FROM agent_seen_messages WHERE topic_id = ? AND agent_id = ?`,
		topicID, agentID,
	); err != nil {
		return err
	}
	if _, err := tx.ExecContext(ctx,
		`DELETE FROM agent_sessions WHERE topic_id = ? AND agent_id = ?`,
		topicID, agentID,
	); err != nil {
		return err
	}
	return tx.Commit()
}

// ListSeenMessageIDs returns the exact set of message IDs already delivered to
// (topicID, agentID) in its current CLI session.
func (s *Store) ListSeenMessageIDs(ctx context.Context, topicID, agentID string) (map[string]bool, error) {
	rows, err := s.db.QueryContext(ctx,
		`SELECT message_id FROM agent_seen_messages WHERE topic_id = ? AND agent_id = ?`,
		topicID, agentID,
	)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	out := map[string]bool{}
	for rows.Next() {
		var id string
		if err := rows.Scan(&id); err != nil {
			return nil, err
		}
		out[id] = true
	}
	return out, rows.Err()
}

// MarkMessagesSeen atomically records that the given message IDs have been delivered
// to (topicID, agentID). Empty IDs are skipped; duplicates are ignored idempotently.
func (s *Store) MarkMessagesSeen(ctx context.Context, topicID, agentID string, messageIDs []string) error {
	if len(messageIDs) == 0 {
		return nil
	}
	now := formatSortableTimestamp(time.Now())
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback() }()

	stmt, err := tx.PrepareContext(ctx, `
		INSERT OR IGNORE INTO agent_seen_messages (topic_id, agent_id, message_id, seen_at)
		VALUES (?, ?, ?, ?)`)
	if err != nil {
		return err
	}
	defer stmt.Close()

	for _, id := range messageIDs {
		id = strings.TrimSpace(id)
		if id == "" {
			continue
		}
		if _, err := stmt.ExecContext(ctx, topicID, agentID, id, now); err != nil {
			return err
		}
	}
	return tx.Commit()
}

// --- Settings ---

func (s *Store) GetSetting(ctx context.Context, key string) (string, error) {
	var val string
	err := s.db.QueryRowContext(ctx, `SELECT value FROM settings WHERE key = ?`, key).Scan(&val)
	if errors.Is(err, sql.ErrNoRows) {
		return "", nil
	}
	return val, err
}

func (s *Store) SetSetting(ctx context.Context, key, value string) error {
	now := formatSortableTimestamp(time.Now())
	_, err := s.db.ExecContext(ctx, `
		INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)
		ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
		key, value, now,
	)
	return err
}

// DeleteSetting removes a setting key if present.
func (s *Store) DeleteSetting(ctx context.Context, key string) error {
	_, err := s.db.ExecContext(ctx, `DELETE FROM settings WHERE key = ?`, key)
	return err
}

// ConsumeSetting atomically reads and deletes a setting key inside a single transaction.
// Returns ("", false, nil) when the key does not exist.
func (s *Store) ConsumeSetting(ctx context.Context, key string) (string, bool, error) {
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return "", false, err
	}
	defer func() { _ = tx.Rollback() }()

	var val string
	err = tx.QueryRowContext(ctx, `SELECT value FROM settings WHERE key = ?`, key).Scan(&val)
	if errors.Is(err, sql.ErrNoRows) {
		return "", false, nil
	}
	if err != nil {
		return "", false, err
	}
	if _, err := tx.ExecContext(ctx, `DELETE FROM settings WHERE key = ?`, key); err != nil {
		return "", false, err
	}
	if err := tx.Commit(); err != nil {
		return "", false, err
	}
	return val, true, nil
}

// --- Scanners ---

type scanner interface {
	Scan(dest ...any) error
}

func scanAgent(r scanner) (Agent, error) {
	var a Agent
	var aliasesRaw, profileRaw, createdRaw, updatedRaw string
	var customName, avail int
	err := r.Scan(
		&a.ID, &a.Name, &a.DisplayName, &customName, &a.Avatar, &a.Color, &a.Adapter, &a.AccountID, &a.Model, &a.ReasoningEffort, &a.CodexServiceTier,
		&aliasesRaw, &profileRaw, &avail, &a.SortOrder, &createdRaw, &updatedRaw,
	)
	if err != nil {
		return Agent{}, err
	}
	a.CustomName = customName != 0
	a.Aliases = []string{}
	unmarshalJSON(aliasesRaw, &a.Aliases)
	a.Profile = unmarshalAgentProfile(profileRaw)
	a.Available = avail != 0
	a.CreatedAt, _ = time.Parse(time.RFC3339Nano, createdRaw)
	a.UpdatedAt, _ = time.Parse(time.RFC3339Nano, updatedRaw)
	return a, nil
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
		&t.LeadAgentID, &endlessMode, &t.EndlessRounds, &t.EndlessGoal, &t.EndlessGoalSource, &t.SourceTopicID, &t.SourceMessageID, &t.SpawnDepth, &prefRaw, &effortsRaw, &pinned, &t.SortOrder, &archivedRaw, &t.DMCountUsed, &createdRaw, &updatedRaw, &lastActivityRaw,
	)
	if err != nil {
		return Topic{}, err
	}
	t.Status = TopicStatus(statusRaw)
	t.EndlessMode = endlessMode != 0
	t.PreferredAgentIDs = []string{}
	t.AgentEfforts = map[string]string{}
	t.Projects = []Project{}
	t.Tags = []string{}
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

func scanMessage(r scanner) (Message, error) {
	var m Message
	var channelRaw, peerDirRaw, senderRaw, statusRaw, attachmentsRaw, toolsRaw, actionRaw, decisionRaw, workRefRaw, workRefsRaw, eventMetaRaw, scheduleMetaRaw, usageRaw, createdRaw, updatedRaw string
	err := r.Scan(
		&m.ID, &m.TopicID, &m.Seq, &channelRaw, &senderRaw, &m.SenderName, &m.AgentID, &m.RecipientAgentID,
		&m.PeerTopicID, &m.PeerTopicTitle, &peerDirRaw, &m.Content, &attachmentsRaw, &m.Thinking,
		&toolsRaw, &actionRaw, &decisionRaw, &m.ApprovalID, &workRefRaw, &workRefsRaw, &eventMetaRaw, &scheduleMetaRaw, &m.RoutingNote, &m.PingReason, &statusRaw,
		&m.TriggerMessageID, &m.HopDepth, &usageRaw, &m.ErrorText, &createdRaw, &updatedRaw,
	)
	if err != nil {
		return Message{}, err
	}
	if channelRaw == "" {
		m.Channel = ChannelPublic
	} else {
		m.Channel = MessageChannel(channelRaw)
	}
	m.PeerDirection = PeerDirection(peerDirRaw)
	m.SenderType = SenderType(senderRaw)
	m.Status = MessageStatus(statusRaw)
	if attachmentsRaw != "" && attachmentsRaw != "[]" {
		unmarshalJSON(attachmentsRaw, &m.Attachments)
	}
	m.ToolEvents = []ToolEvent{}
	unmarshalJSON(toolsRaw, &m.ToolEvents)
	if actionRaw != "" {
		var act ActionIntent
		unmarshalJSON(actionRaw, &act)
		m.Action = &act
	}
	if decisionRaw != "" {
		var dec DecisionCard
		unmarshalJSON(decisionRaw, &dec)
		m.Decision = &dec
	}
	if workRefRaw != "" {
		var wr WorkCardRef
		unmarshalJSON(workRefRaw, &wr)
		m.WorkRef = &wr
	}
	if workRefsRaw != "" && workRefsRaw != "[]" {
		unmarshalJSON(workRefsRaw, &m.WorkRefs)
	}
	if eventMetaRaw != "" {
		var em EventMeta
		unmarshalJSON(eventMetaRaw, &em)
		m.EventMeta = &em
	}
	if scheduleMetaRaw != "" {
		var sm ScheduleMeta
		unmarshalJSON(scheduleMetaRaw, &sm)
		m.ScheduleMeta = &sm
	}
	if usageRaw != "" {
		var u Usage
		unmarshalJSON(usageRaw, &u)
		m.Usage = &u
	}
	m.CreatedAt, _ = time.Parse(time.RFC3339Nano, createdRaw)
	if strings.TrimSpace(updatedRaw) != "" {
		m.UpdatedAt, _ = time.Parse(time.RFC3339Nano, updatedRaw)
	}
	return m, nil
}

func boolToInt(v bool) int {
	if v {
		return 1
	}
	return 0
}
