package store

import (
	"context"
	"database/sql"
	"fmt"
	"strings"
	"time"
)

// columnMigrationStatements holds idempotent ALTER/INDEX/backfill statements
// executed in strict historical order on existing Clowder-L SQLite databases.
var columnMigrationStatements = []string{
	`ALTER TABLE topics ADD COLUMN external_key TEXT NOT NULL DEFAULT ''`,
	`ALTER TABLE topics ADD COLUMN schedule_id TEXT NOT NULL DEFAULT ''`,
	`CREATE INDEX IF NOT EXISTS idx_topics_schedule_id ON topics(schedule_id) WHERE schedule_id != ''`,
	`ALTER TABLE messages ADD COLUMN schedule_meta_json TEXT NOT NULL DEFAULT ''`,
	`ALTER TABLE topics ADD COLUMN title_source TEXT NOT NULL DEFAULT ''`,
	`CREATE UNIQUE INDEX IF NOT EXISTS idx_topics_external_key ON topics(external_key) WHERE external_key != ''`,
	`ALTER TABLE topics ADD COLUMN lead_agent_id TEXT NOT NULL DEFAULT ''`,
	`ALTER TABLE topics ADD COLUMN endless_mode INTEGER NOT NULL DEFAULT 0`,
	`ALTER TABLE topics ADD COLUMN endless_rounds INTEGER NOT NULL DEFAULT 0`,
	`ALTER TABLE topics ADD COLUMN endless_goal TEXT NOT NULL DEFAULT ''`,
	`ALTER TABLE topics ADD COLUMN endless_goal_source TEXT NOT NULL DEFAULT ''`,
	`ALTER TABLE topics ADD COLUMN agent_efforts_json TEXT NOT NULL DEFAULT '{}'`,
	`ALTER TABLE topics ADD COLUMN dm_count_used INTEGER NOT NULL DEFAULT 0`,
	`ALTER TABLE topics ADD COLUMN queue_paused INTEGER NOT NULL DEFAULT 0`,
	`ALTER TABLE topics ADD COLUMN queue_pause_reason TEXT NOT NULL DEFAULT ''`,
	`ALTER TABLE topics ADD COLUMN queue_revision INTEGER NOT NULL DEFAULT 0`,
	`ALTER TABLE topics ADD COLUMN needs_reply_note TEXT NOT NULL DEFAULT ''`,
	`ALTER TABLE topics ADD COLUMN last_read_seq INTEGER NOT NULL DEFAULT 0`,
	`ALTER TABLE topics ADD COLUMN manual_unread INTEGER NOT NULL DEFAULT 0`,
	`ALTER TABLE topics ADD COLUMN sort_order INTEGER NOT NULL DEFAULT 0`,
	`ALTER TABLE topics ADD COLUMN archived_at TEXT NOT NULL DEFAULT ''`,
	`ALTER TABLE topics ADD COLUMN last_activity_at TEXT NOT NULL DEFAULT ''`,
	`UPDATE topics
		SET last_activity_at = COALESCE(
			(SELECT m.created_at FROM messages m WHERE m.topic_id = topics.id AND (m.channel = '' OR m.channel = 'public') ORDER BY m.seq DESC LIMIT 1),
			NULLIF(updated_at, ''),
			created_at
		)
		WHERE last_activity_at = ''`,
	`ALTER TABLE topics ADD COLUMN source_topic_id TEXT NOT NULL DEFAULT ''`,
	`ALTER TABLE topics ADD COLUMN source_message_id TEXT NOT NULL DEFAULT ''`,
	`ALTER TABLE topics ADD COLUMN spawn_depth INTEGER NOT NULL DEFAULT 0`,
	`ALTER TABLE agents ADD COLUMN custom_name INTEGER NOT NULL DEFAULT 0`,
	`ALTER TABLE agents ADD COLUMN avatar TEXT NOT NULL DEFAULT ''`,
	`ALTER TABLE agents ADD COLUMN account_id TEXT NOT NULL DEFAULT ''`,
	`ALTER TABLE agents ADD COLUMN reasoning_effort TEXT NOT NULL DEFAULT ''`,
	`ALTER TABLE agents ADD COLUMN codex_service_tier TEXT NOT NULL DEFAULT ''`,
	`ALTER TABLE agent_sessions ADD COLUMN last_effort TEXT NOT NULL DEFAULT ''`,
	`ALTER TABLE agent_sessions ADD COLUMN last_context_hash TEXT NOT NULL DEFAULT ''`,
	`ALTER TABLE agents ADD COLUMN sort_order INTEGER NOT NULL DEFAULT 0`,
	`ALTER TABLE agents ADD COLUMN profile_json TEXT NOT NULL DEFAULT ''`,
	`ALTER TABLE messages ADD COLUMN channel TEXT NOT NULL DEFAULT 'public'`,
	`ALTER TABLE messages ADD COLUMN recipient_agent_id TEXT NOT NULL DEFAULT ''`,
	`ALTER TABLE messages ADD COLUMN peer_topic_id TEXT NOT NULL DEFAULT ''`,
	`ALTER TABLE messages ADD COLUMN peer_topic_title TEXT NOT NULL DEFAULT ''`,
	`ALTER TABLE messages ADD COLUMN peer_direction TEXT NOT NULL DEFAULT ''`,
	`ALTER TABLE messages ADD COLUMN ping_reason TEXT NOT NULL DEFAULT ''`,
	`ALTER TABLE messages ADD COLUMN attachments_json TEXT NOT NULL DEFAULT '[]'`,
	`ALTER TABLE messages ADD COLUMN work_ref_json TEXT NOT NULL DEFAULT ''`,
	`ALTER TABLE messages ADD COLUMN work_refs_json TEXT NOT NULL DEFAULT '[]'`,
	`ALTER TABLE messages ADD COLUMN event_meta_json TEXT NOT NULL DEFAULT ''`,
	`ALTER TABLE messages ADD COLUMN approval_id TEXT NOT NULL DEFAULT ''`,
	`ALTER TABLE messages ADD COLUMN updated_at TEXT NOT NULL DEFAULT ''`,
	`ALTER TABLE projects ADD COLUMN topic_groups_json TEXT NOT NULL DEFAULT '[]'`,
	`ALTER TABLE topics ADD COLUMN group_name TEXT NOT NULL DEFAULT ''`,
	`ALTER TABLE topic_projects ADD COLUMN position INTEGER NOT NULL DEFAULT 0`,
	`ALTER TABLE schedules ADD COLUMN check_cmd TEXT NOT NULL DEFAULT ''`,
	`ALTER TABLE schedules ADD COLUMN check_timeout_sec INTEGER NOT NULL DEFAULT 30`,
	`ALTER TABLE schedules ADD COLUMN last_check_at TEXT NOT NULL DEFAULT ''`,
	`ALTER TABLE schedules ADD COLUMN last_check_status TEXT NOT NULL DEFAULT ''`,
	`ALTER TABLE schedules ADD COLUMN last_check_summary TEXT NOT NULL DEFAULT ''`,
	`ALTER TABLE agents DROP COLUMN restrictions_json`,
	`ALTER TABLE agents DROP COLUMN role`,
	`ALTER TABLE agents DROP COLUMN persona`,
}

func (s *Store) migrate(ctx context.Context) error {
	if err := s.migrateBaseSchema(ctx); err != nil {
		return err
	}
	s.migrateColumnAdditions(ctx)
	s.migrateLegacyStatusesAndAgents(ctx)
	if err := s.migrateSearchFTS(ctx); err != nil {
		return err
	}
	if err := s.migrateSeenMessagesBackfill(ctx); err != nil {
		return err
	}
	if err := s.migrateAgentCustomNames(ctx); err != nil {
		return err
	}
	return s.migrateSortableTimestamps(ctx)
}

func (s *Store) migrateBaseSchema(ctx context.Context) error {
	if _, err := s.db.ExecContext(ctx, coreSchemaSQL); err != nil {
		return fmt.Errorf("migrate schema: %w", err)
	}
	if _, err := s.db.ExecContext(ctx, featureSchemaSQL); err != nil {
		return fmt.Errorf("migrate schema: %w", err)
	}
	return nil
}

func (s *Store) migrateColumnAdditions(ctx context.Context) {
	for _, stmt := range columnMigrationStatements {
		_, _ = s.db.ExecContext(ctx, stmt)
	}
}

func (s *Store) migrateLegacyStatusesAndAgents(ctx context.Context) {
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
			if err := normalizeSortableTimestampColumn(ctx, tx, spec.table, col); err != nil {
				return err
			}
		}
	}

	if err := tx.Commit(); err != nil {
		return fmt.Errorf("commit sortable timestamp migration: %w", err)
	}
	return nil
}

func normalizeSortableTimestampColumn(ctx context.Context, tx *sql.Tx, table, col string) error {
	// Whole-second UTC: "2026-12-19T12:03:30Z" -> "2026-12-19T12:03:30.000000000Z"
	if _, err := tx.ExecContext(ctx, fmt.Sprintf(`
		UPDATE %s
		SET %s = substr(%s, 1, 19) || '.000000000Z'
		WHERE length(%s) = 20 AND substr(%s, 20, 1) = 'Z'`,
		table, col, col, col, col,
	)); err != nil {
		return fmt.Errorf("normalize whole-second %s.%s: %w", table, col, err)
	}
	// Trimmed fractional UTC: "2026-12-19T12:03:30.59Z" -> "2026-12-19T12:03:30.590000000Z"
	if _, err := tx.ExecContext(ctx, fmt.Sprintf(`
		UPDATE %s
		SET %s = substr(%s, 1, length(%s) - 1) || substr('000000000', 1, 30 - length(%s)) || 'Z'
		WHERE length(%s) BETWEEN 22 AND 29 AND substr(%s, 20, 1) = '.' AND substr(%s, -1, 1) = 'Z'`,
		table, col, col, col, col, col, col, col,
	)); err != nil {
		return fmt.Errorf("normalize fractional %s.%s: %w", table, col, err)
	}
	// Fallback for any remaining non-canonical timestamps (e.g. non-UTC timezone offsets).
	rows, err := tx.QueryContext(ctx, fmt.Sprintf(`
		SELECT rowid, %s FROM %s
		WHERE %s != '' AND NOT (length(%s) = 30 AND substr(%s, 20, 1) = '.' AND substr(%s, 30, 1) = 'Z')`,
		col, table, col, col, col, col,
	))
	if err != nil {
		return fmt.Errorf("scan non-canonical %s.%s: %w", table, col, err)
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
		if _, err := tx.ExecContext(ctx, fmt.Sprintf(`UPDATE %s SET %s = ? WHERE rowid = ?`, table, col), f.fixed, f.rowid); err != nil {
			return fmt.Errorf("update fallback %s.%s rowid=%d: %w", table, col, f.rowid, err)
		}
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
