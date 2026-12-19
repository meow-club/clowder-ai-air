package store

import (
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"testing"
)

// allowedBusinessTables is the explicit allowlist of SQLite tables in Clowder-L's
// main business database.
//
// Clowder-L is a single-process local workbench, not a distributed financial ledger.
// Before adding a new table here:
//  1. Confirm the need cannot be solved by adding a column to an existing table or using in-memory state.
//  2. Never re-introduce a persistent Jobs queue table, Worker state machine, or parallel task ledger
//     that competes with topics / messages / queue_entries (see AGENTS.md ADR 001 / 003 / 017).
//  3. Align via an RFC Issue first (see CONTRIBUTING.md).
var allowedBusinessTables = map[string]string{
	"agent_seen_messages": "per-agent read cursor for incremental prompt building",
	"agent_sessions":      "per-topic per-agent CLI session resume state",
	"agents":              "configured team members",
	"approvals":           "unified structured decisions and gated side-effect approvals (ADR 017)",
	"event_receipts":      "idempotency & rate-limit receipts for external ingress (ADR 009)",
	"ingress_sources":     "external webhook source registry (ADR 009)",
	"messages":            "unified public/dm/event/schedule timeline (ADR 001/006/009)",
	"messages_fts":        "FTS5 full-text search virtual table for messages",
	"projects":            "workspace directories",
	"queue_entries":       "pending user/event/handoff topic queue ledger (ADR 017)",
	"quota_snapshots":     "cached CLI quota snapshots",
	"schedules":           "native cron schedules (ADR 015)",
	"settings":            "key-value instance settings",
	"topic_projects":      "M:N topic-project association (ADR 002)",
	"topic_tags":          "multi-level topic tag paths",
	"topics":              "conversation topics and lightweight lineage/status fields",
	"work_versions":       "immutable version snapshots for published works (ADR 008)",
	"works":               "explicitly published works library (ADR 008)",
}

func isIgnoredInternalTable(name string) bool {
	if strings.HasPrefix(name, "sqlite_") {
		return true
	}
	// SQLite FTS5 shadow tables automatically created for messages_fts.
	for _, suffix := range []string{"_data", "_idx", "_content", "_docsize", "_config"} {
		if name == "messages_fts"+suffix {
			return true
		}
	}
	return false
}

func diffSchemaTables(actual []string, allowlist map[string]string) (unexpected, missing []string) {
	seen := make(map[string]bool, len(actual))
	for _, name := range actual {
		if isIgnoredInternalTable(name) {
			continue
		}
		seen[name] = true
		if _, ok := allowlist[name]; !ok {
			unexpected = append(unexpected, name)
		}
	}
	for name := range allowlist {
		if !seen[name] {
			missing = append(missing, name)
		}
	}
	sort.Strings(unexpected)
	sort.Strings(missing)
	return unexpected, missing
}

func TestStoreSchemaTableAllowlist(t *testing.T) {
	s, err := Open(filepath.Join(t.TempDir(), "clowder.db"))
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	defer s.Close()

	rows, err := s.db.Query(`SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name`)
	if err != nil {
		t.Fatalf("query sqlite_master: %v", err)
	}
	defer rows.Close()

	var actual []string
	for rows.Next() {
		var name string
		if err := rows.Scan(&name); err != nil {
			t.Fatalf("scan table name: %v", err)
		}
		actual = append(actual, name)
	}
	if err := rows.Err(); err != nil {
		t.Fatalf("iterate sqlite_master: %v", err)
	}

	unexpected, missing := diffSchemaTables(actual, allowedBusinessTables)
	if len(unexpected) > 0 {
		t.Errorf(
			"新增 SQLite 业务表 %v 未在白名单登记。Clowder-L 是本机单进程工作台，严格克制表数量与多头状态机（详见 AGENTS.md 与 CONTRIBUTING.md）：请先确认能否复用现有表加列或使用纯内存态；若确需建表，请先通过 RFC 对齐后再更新 internal/store/schema_guard_test.go",
			unexpected,
		)
	}
	if len(missing) > 0 {
		t.Errorf("白名单中包含已不存在的 SQLite 表 %v，请同步清理 internal/store/schema_guard_test.go", missing)
	}
}

func TestDiffSchemaTablesCatchesUnregisteredAndStale(t *testing.T) {
	allow := map[string]string{
		"topics":       "topics",
		"messages_fts": "fts",
		"obsolete":     "removed table",
	}
	actual := []string{
		"sqlite_sequence",
		"topics",
		"messages_fts",
		"messages_fts_data",
		"messages_fts_idx",
		"messages_fts_content",
		"messages_fts_docsize",
		"messages_fts_config",
		"shadow_jobs_queue",
	}

	unexpected, missing := diffSchemaTables(actual, allow)
	if len(unexpected) != 1 || unexpected[0] != "shadow_jobs_queue" {
		t.Fatalf("expected unexpected=[shadow_jobs_queue], got %v", unexpected)
	}
	if len(missing) != 1 || missing[0] != "obsolete" {
		t.Fatalf("expected missing=[obsolete], got %v", missing)
	}
}

func TestStoreNoVariableWidthRFC3339NanoWrites(t *testing.T) {
	entries, err := os.ReadDir(".")
	if err != nil {
		t.Fatalf("readdir: %v", err)
	}
	for _, entry := range entries {
		name := entry.Name()
		if entry.IsDir() || !strings.HasSuffix(name, ".go") || strings.HasSuffix(name, "_test.go") {
			continue
		}
		raw, err := os.ReadFile(name)
		if err != nil {
			t.Fatalf("read %s: %v", name, err)
		}
		if strings.Contains(string(raw), ".Format(time.RFC3339Nano)") {
			t.Errorf("%s uses variable-width .Format(time.RFC3339Nano); use formatSortableTimestamp() so SQLite lexicographic ordering matches nanosecond chronology", name)
		}
	}
}

func TestSortableTimestampColumnsCoverSchema(t *testing.T) {
	s, err := Open(filepath.Join(t.TempDir(), "ts-guard.db"))
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	defer s.Close()

	registered := map[string]map[string]bool{}
	for _, spec := range sortableTimestampColumns {
		if registered[spec.table] == nil {
			registered[spec.table] = map[string]bool{}
		}
		for _, col := range spec.cols {
			registered[spec.table][col] = true
		}
	}

	for table := range allowedBusinessTables {
		if table == "messages_fts" {
			continue
		}
		rows, err := s.db.Query(fmt.Sprintf(`PRAGMA table_info(%s)`, table))
		if err != nil {
			t.Fatalf("PRAGMA table_info(%s): %v", table, err)
		}
		for rows.Next() {
			var cid int
			var colName, colType string
			var notNull, pk int
			var dflt any
			if err := rows.Scan(&cid, &colName, &colType, &notNull, &dflt, &pk); err != nil {
				_ = rows.Close()
				t.Fatalf("scan table_info(%s): %v", table, err)
			}
			if strings.HasSuffix(colName, "_at") && strings.EqualFold(colType, "TEXT") {
				if !registered[table][colName] {
					t.Errorf("timestamp column %s.%s is missing from sortableTimestampColumns in internal/store/store.go", table, colName)
				}
			}
		}
		_ = rows.Close()
	}
}
