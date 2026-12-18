package memory

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"github.com/google/uuid"
	_ "modernc.org/sqlite"
)

// Store owns one independent memory.db connection.
type Store struct {
	db   *sql.DB
	dir  string
	path string
	mu   sync.Mutex // serializes writes and background job mutations
	now  func() time.Time
}

func openStore(dir string) (*Store, error) {
	if strings.TrimSpace(dir) == "" {
		return nil, ErrInvalid
	}
	abs, err := filepath.Abs(dir)
	if err != nil {
		return nil, err
	}
	if err := os.MkdirAll(abs, 0o700); err != nil {
		return nil, err
	}
	path := filepath.Join(abs, "memory.db")
	f, err := os.OpenFile(path, os.O_CREATE|os.O_RDWR, 0o600)
	if err != nil {
		return nil, err
	}
	_ = f.Close()
	slash := filepath.ToSlash(path)
	if !strings.HasPrefix(slash, "/") {
		slash = "/" + slash
	}
	u := url.URL{Scheme: "file", Path: slash, RawQuery: "_pragma=journal_mode(WAL)&_pragma=busy_timeout(5000)&_pragma=foreign_keys(1)&_pragma=synchronous(NORMAL)"}
	db, err := sql.Open("sqlite", u.String())
	if err != nil {
		return nil, err
	}
	db.SetMaxOpenConns(1)
	db.SetMaxIdleConns(1)
	s := &Store{db: db, dir: abs, path: path, now: time.Now}
	var version int
	err = db.QueryRow("PRAGMA user_version").Scan(&version)
	if err == nil {
		switch version {
		case 0:
			_, err = db.Exec("BEGIN IMMEDIATE;" + schemaSQL + "COMMIT;")
		case 1:
		default:
			err = errors.New("unsupported memory database version")
		}
	}
	if err != nil {
		_ = db.Close()
		return nil, err
	}
	return s, nil
}

func (s *Store) Close() error {
	if s == nil || s.db == nil {
		return nil
	}
	return s.db.Close()
}

// write serializes all write transactions on this connection and acquires the
// WAL writer lock before any state used for a decision is read.
func (s *Store) write(ctx context.Context, fn func(*sql.Tx) error) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	if _, err = tx.ExecContext(ctx, "UPDATE settings SET value=value WHERE 0"); err != nil {
		return err
	}
	if err = fn(tx); err != nil {
		return err
	}
	return tx.Commit()
}

type reader interface {
	QueryRowContext(context.Context, string, ...any) *sql.Row
}

func mapSQLiteError(err error) error {
	if err == nil {
		return nil
	}
	msg := strings.ToLower(err.Error())
	if strings.Contains(msg, "unique constraint") {
		return fmt.Errorf("%w: %v", ErrConflict, err)
	}
	return err
}

func (s *Store) readConfig(ctx context.Context, r reader) (Config, error) {
	c := DefaultConfig()
	var raw string
	err := r.QueryRowContext(ctx, "SELECT value FROM settings WHERE key='config'").Scan(&raw)
	if err == sql.ErrNoRows {
		return c, nil
	}
	if err != nil {
		return c, err
	}
	if json.Unmarshal([]byte(raw), &c) != nil {
		return DefaultConfig(), nil
	}
	return c, nil
}

func validateConfig(c Config) error {
	if len(c.ProviderBindingID) > 256 || len(c.Model) > 120 ||
		strings.ContainsAny(c.Model+c.ProviderBindingID, "\r\n\t\x00") ||
		!safe(c.Model) ||
		c.HourlyTokens < 0 || c.DailyTokens < 0 || c.HourlyTokens > 1000000000 || c.DailyTokens > 1000000000 {
		return ErrInvalid
	}
	return nil
}

func (s *Store) config(ctx context.Context) (Config, error) {
	return s.readConfig(ctx, s.db)
}

func (s *Store) setConfig(ctx context.Context, c Config) error {
	if err := validateConfig(c); err != nil {
		return err
	}
	b, err := json.Marshal(c)
	if err != nil {
		return err
	}
	return s.write(ctx, func(tx *sql.Tx) error {
		if _, err := tx.ExecContext(ctx, "INSERT OR REPLACE INTO settings(key,value) VALUES('config',?)", string(b)); err != nil {
			return err
		}
		if !c.Enabled {
			_, err = tx.ExecContext(ctx, "DELETE FROM jobs WHERE kind IN ('extract','dream')")
		}
		return err
	})
}

type Usage struct {
	Hour int `json:"hour"`
	Day  int `json:"day"`
}

func usage(ctx context.Context, r reader, t time.Time) (Usage, error) {
	var u Usage
	err := r.QueryRowContext(ctx, `SELECT
 COALESCE(MAX(CASE WHEN bucket=? THEN tokens END),0),
 COALESCE(MAX(CASE WHEN bucket=? THEN tokens END),0)
 FROM budget`, t.UTC().Format("2006010215"), t.UTC().Format("20060102")).Scan(&u.Hour, &u.Day)
	return u, err
}

// reserve persists estimated prompt + completion tokens before a network call.
// No refunds are issued on timeout because the provider may have charged it.
func (s *Store) reserve(ctx context.Context, n int) error {
	return s.write(ctx, func(tx *sql.Tx) error {
		c, err := s.readConfig(ctx, tx)
		if err != nil {
			return err
		}
		now := s.now().UTC()
		u, err := usage(ctx, tx, now)
		if err != nil {
			return err
		}
		if n <= 0 ||
			(c.HourlyTokens > 0 && n+u.Hour > c.HourlyTokens) ||
			(c.DailyTokens > 0 && n+u.Day > c.DailyTokens) {
			return ErrBudget
		}
		_, err = tx.ExecContext(ctx, `INSERT INTO budget(bucket,tokens) VALUES(?,?),(?,?)
 ON CONFLICT(bucket) DO UPDATE SET tokens=tokens+excluded.tokens`,
			now.Format("2006010215"), n, now.Format("20060102"), n)
		return err
	})
}

func loadMemory(ctx context.Context, db reader, id string) (Memory, error) {
	var data string
	if err := db.QueryRowContext(ctx, "SELECT payload FROM memories WHERE id=?", id).Scan(&data); err != nil {
		return Memory{}, err
	}
	var m Memory
	if err := json.Unmarshal([]byte(data), &m); err != nil {
		return Memory{}, err
	}
	m.ProjectID, m.AgentID = scopeIDs(m.Scope, m.Owner)
	m.UpdatedAt = nowRFC3339(m.Updated)
	return m, nil
}

// put writes one memory row and rebuilds every derived index atomically.
func (s *Store) put(ctx context.Context, tx *sql.Tx, m *Memory) error {
	m.Version++
	m.ProjectID, m.AgentID = scopeIDs(m.Scope, m.Owner)
	if m.Updated == 0 {
		m.Updated = s.now().UnixMilli()
	}
	m.UpdatedAt = nowRFC3339(m.Updated)
	data, err := json.Marshal(m)
	if err != nil {
		return err
	}
	_, err = tx.ExecContext(ctx, `INSERT INTO memories(id,scope,owner,kind,text,fingerprint,archived,updated,version,payload)
 VALUES(?,?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET
 kind=excluded.kind,text=excluded.text,fingerprint=excluded.fingerprint,archived=excluded.archived,
 updated=excluded.updated,version=excluded.version,payload=excluded.payload`,
		m.ID, m.Scope, m.Owner, m.Kind, m.Text, fingerprint(m.Text), m.Archived, m.Updated, m.Version, string(data))
	if err != nil {
		return mapSQLiteError(err)
	}
	return reindex(ctx, tx, *m)
}

func (s *Store) saveTx(ctx context.Context, tx *sql.Tx, a Actor, m Memory) (Memory, error) {
	m.Text = strings.TrimSpace(m.Text)
	if m.Text == "" || len(m.Text) > 4096 || len(m.Why) > 1024 || len(m.Key) > 160 || len(m.Topic) > 256 ||
		!safe(m.Text) || !safe(m.Why) || !safe(m.Topic) || !safe(m.Key) {
		return Memory{}, ErrInvalid
	}
	var err error
	if m.Tags, err = labels(m.Tags); err != nil {
		return Memory{}, err
	}
	if m.Entities, err = labels(m.Entities); err != nil {
		return Memory{}, err
	}
	m.Entities = union(m.Entities, m.Tags)
	if m.ID != "" {
		old, err := loadMemory(ctx, tx, m.ID)
		if err != nil || old.Archived != "" {
			return Memory{}, ErrDenied
		}
		if m.Scope != "" && m.Scope != old.Scope {
			return Memory{}, ErrDenied
		}
		m.Scope = old.Scope
		if o, err := ownerFor(a, m.Scope); err != nil || o != old.Owner {
			return Memory{}, ErrDenied
		}
		if m.Kind == "" {
			m.Kind = old.Kind
		}
		if len(m.Entities) == 0 {
			m.Entities = old.Entities
		}
		if len(m.Tags) == 0 {
			m.Tags = old.Tags
		}
		if m.Key == "" {
			m.Key = old.Key
		}
		m.Version = old.Version
		m.Topic = old.Topic
		m.Source = old.Source
		m.Strength = old.Strength
		m.Observation = old.Observation
	}
	if m.Kind == "" {
		m.Kind = KindFact
	}
	if !validKind(m.Kind) {
		return Memory{}, ErrInvalid
	}
	if m.Scope == "" {
		if a.Project == "" && a.Agent == "" {
			m.Scope = ScopeGlobal
		} else if m.Kind == KindProfile || m.Kind == KindPreference || m.Kind == KindRule {
			m.Scope = ScopeGlobal
		} else if a.Project == "" && a.Agent != "" {
			m.Scope = ScopeAgent
		} else {
			m.Scope = ScopeProject
		}
	}
	if !validScope(m.Scope) {
		return Memory{}, ErrInvalid
	}
	if m.Owner, err = ownerFor(a, m.Scope); err != nil {
		return Memory{}, err
	}
	if m.ID == "" {
		if m.Source != "manual" {
			var erased int
			if err := tx.QueryRowContext(ctx, `SELECT EXISTS(SELECT 1 FROM memories
 WHERE scope=? AND owner=? AND fingerprint=? AND archived='forgotten')`,
				m.Scope, m.Owner, fingerprint(m.Text)).Scan(&erased); err != nil {
				return Memory{}, err
			}
			if erased > 0 {
				return Memory{}, ErrInvalid
			}
			if m.Key != "" {
				var stale bool
				if err := tx.QueryRowContext(ctx, `SELECT EXISTS(SELECT 1 FROM memories
 WHERE scope=? AND owner=? AND kind=? AND archived=''
 AND json_extract(payload,'$.key')=? AND json_extract(payload,'$.observation')>?)`,
					m.Scope, m.Owner, m.Kind, m.Key, m.Observation).Scan(&stale); err != nil {
					return Memory{}, err
				}
				if stale {
					return Memory{}, ErrInvalid
				}
			}
		}
		var id string
		err := tx.QueryRowContext(ctx, `SELECT id FROM memories
 WHERE scope=? AND owner=? AND kind=? AND fingerprint=? AND archived=''`,
			m.Scope, m.Owner, m.Kind, fingerprint(m.Text)).Scan(&id)
		if err == nil {
			old, e := loadMemory(ctx, tx, id)
			if e != nil {
				return Memory{}, e
			}
			old.Strength++
			if m.Observation > old.Observation {
				old.Observation = m.Observation
			}
			old.Tags = union(old.Tags, m.Tags)
			old.Entities = union(old.Entities, m.Entities)
			if m.Why != "" {
				old.Why = m.Why
			}
			if old.Key == "" {
				old.Key = m.Key
			}
			m = old
		} else if err == sql.ErrNoRows {
			m.ID = uuid.NewString()
		} else {
			return Memory{}, err
		}
	}
	m.Updated = s.now().UnixMilli()
	m.ProjectID, m.AgentID = scopeIDs(m.Scope, m.Owner)
	m.UpdatedAt = nowRFC3339(m.Updated)
	if m.Strength < 1 {
		m.Strength = 1
	}
	if err := s.put(ctx, tx, &m); err != nil {
		return Memory{}, err
	}
	return m, nil
}

func registerActor(ctx context.Context, db reader, a Actor) error {
	if err := checkRevoked(ctx, db, a); err != nil {
		return err
	}
	return nil
}

func insertActorTx(ctx context.Context, tx *sql.Tx, a Actor) error {
	if err := checkRevoked(ctx, tx, a); err != nil {
		return err
	}
	_, err := tx.ExecContext(ctx, "INSERT OR IGNORE INTO actors(agent,project) VALUES(?,?)", a.Agent, a.Project)
	return err
}

func (s *Store) Save(ctx context.Context, a Actor, in Input) (Memory, error) {
	a, err := normalizeActor(a)
	if err != nil {
		return Memory{}, err
	}
	a, err = checkIdentity(a, in.Project)
	if err != nil {
		return Memory{}, err
	}
	var out Memory
	err = s.write(ctx, func(tx *sql.Tx) error {
		if err := insertActorTx(ctx, tx, a); err != nil {
			return err
		}
		var e error
		out, e = s.saveTx(ctx, tx, a, Memory{
			ID:       in.ID,
			Scope:    in.Scope,
			Kind:     in.Kind,
			Text:     in.Text,
			Tags:     in.Tags,
			Entities: in.Entities,
			Key:      in.Key,
			Why:      in.Why,
			Source:   "manual",
		})
		return e
	})
	return out, err
}

func checkIdentity(a Actor, requested string) (Actor, error) {
	if req := cleanProject(requested); req != "" && req != a.Project {
		return Actor{}, ErrDenied
	}
	return a, nil
}

func (s *Store) Forget(ctx context.Context, a Actor, id string) error {
	a, err := normalizeActor(a)
	if err != nil {
		return err
	}
	return s.write(ctx, func(tx *sql.Tx) error {
		if err := checkRevoked(ctx, tx, a); err != nil {
			return err
		}
		m, err := loadMemory(ctx, tx, id)
		if err != nil || m.Archived != "" {
			return ErrDenied
		}
		if o, err := ownerFor(a, m.Scope); err != nil || o != m.Owner {
			return ErrDenied
		}
		m.Archived = "forgotten"
		m.Updated = s.now().UnixMilli()
		return s.put(ctx, tx, &m)
	})
}

func (s *Store) DeleteItem(ctx context.Context, id string) error {
	return s.write(ctx, func(tx *sql.Tx) error {
		m, err := loadMemory(ctx, tx, id)
		if err != nil {
			if err == sql.ErrNoRows {
				return ErrNotFound
			}
			return err
		}
		if m.Archived == "forgotten" {
			return nil
		}
		m.Archived = "forgotten"
		m.Updated = s.now().UnixMilli()
		return s.put(ctx, tx, &m)
	})
}

func (s *Store) UpdateItem(ctx context.Context, id, text, kind string) error {
	return s.write(ctx, func(tx *sql.Tx) error {
		m, err := loadMemory(ctx, tx, id)
		if err != nil {
			if err == sql.ErrNoRows {
				return ErrNotFound
			}
			return err
		}
		if m.Archived != "" {
			return ErrNotFound
		}
		text = strings.TrimSpace(text)
		if text == "" || len(text) > 4096 || !safe(text) {
			return ErrInvalid
		}
		if kind == "" {
			kind = m.Kind
		}
		if !validKind(kind) {
			return ErrInvalid
		}
		m.Text = text
		m.Kind = kind
		m.Updated = s.now().UnixMilli()
		m.Strength = max(1, m.Strength)
		return s.put(ctx, tx, &m)
	})
}

func (s *Store) checkRevoked(ctx context.Context, a Actor) error {
	return checkRevoked(ctx, s.db, a)
}

func checkRevoked(ctx context.Context, r reader, a Actor) error {
	if a.Project == "" && a.Agent == "" {
		return nil
	}
	var n int
	err := r.QueryRowContext(ctx, `SELECT count(*) FROM revoked
 WHERE (scope='project' AND owner=?) OR (scope='agent' AND owner=?)`, a.Project, a.Agent).Scan(&n)
	if err != nil {
		return err
	}
	if n != 0 {
		return ErrDenied
	}
	return nil
}

func (s *Store) Revoked(ctx context.Context, a Actor) (bool, error) {
	err := s.checkRevoked(ctx, a)
	if errors.Is(err, ErrDenied) {
		return true, nil
	}
	return false, err
}

// Revoke persists a project- and/or agent-level revocation flag.
func (s *Store) Revoke(ctx context.Context, projectID, agentID string, revoked bool) error {
	projectID = cleanProject(projectID)
	agentID = strings.TrimSpace(agentID)
	if projectID == "" && agentID == "" {
		return ErrInvalid
	}
	if len(projectID) > 2048 || len(agentID) > 128 || !safeID(projectID) || !safeID(agentID) {
		return ErrInvalid
	}
	return s.write(ctx, func(tx *sql.Tx) error {
		apply := func(scope, owner, col string) error {
			if owner == "" {
				return nil
			}
			if !revoked {
				_, err := tx.ExecContext(ctx, "DELETE FROM revoked WHERE scope=? AND owner=?", scope, owner)
				return err
			}
			if _, err := tx.ExecContext(ctx, "INSERT OR IGNORE INTO revoked(scope,owner) VALUES(?,?)", scope, owner); err != nil {
				return err
			}
			_, err := tx.ExecContext(ctx, "DELETE FROM jobs WHERE "+col+"=?", owner)
			return err
		}
		if err := apply(ScopeProject, projectID, "project"); err != nil {
			return err
		}
		return apply(ScopeAgent, agentID, "agent")
	})
}

func (s *Store) Revocations(ctx context.Context) ([]RevocationView, error) {
	rows, err := s.db.QueryContext(ctx, "SELECT scope,owner FROM revoked ORDER BY scope,owner")
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []RevocationView{}
	for rows.Next() {
		var scope, owner string
		if err := rows.Scan(&scope, &owner); err != nil {
			return nil, err
		}
		v := RevocationView{}
		if scope == ScopeProject {
			v.ProjectID = owner
		} else {
			v.AgentID = owner
		}
		out = append(out, v)
	}
	return out, rows.Err()
}

func scanMemories(rows *sql.Rows) ([]Memory, error) {
	defer rows.Close()
	out := []Memory{}
	for rows.Next() {
		var b []byte
		var m Memory
		if err := rows.Scan(&b); err != nil {
			return nil, err
		}
		if err := json.Unmarshal(b, &m); err != nil {
			return nil, err
		}
		m.ProjectID, m.AgentID = scopeIDs(m.Scope, m.Owner)
		m.UpdatedAt = nowRFC3339(m.Updated)
		if m.Tags == nil {
			m.Tags = []string{}
		}
		if m.Entities == nil {
			m.Entities = []string{}
		}
		out = append(out, m)
	}
	return out, rows.Err()
}

func (s *Store) Search(ctx context.Context, a Actor, q Query) ([]Memory, error) {
	a, err := normalizeActor(a)
	if err != nil {
		return nil, err
	}
	a, err = checkIdentity(a, q.Project)
	if err != nil {
		return nil, err
	}
	if q.Limit == 0 {
		q.Limit = 10
	}
	q.Query = strings.TrimSpace(q.Query)
	if q.Limit < 1 || q.Limit > 50 || len(q.Tags) > 16 || len(q.Query) > 8192 ||
		(q.Kind != "" && !validKind(q.Kind)) ||
		(q.Scope != "" && q.Scope != "all" && !validScope(q.Scope)) {
		return nil, ErrInvalid
	}
	if err := s.checkRevoked(ctx, a); errors.Is(err, ErrDenied) {
		return []Memory{}, nil
	} else if err != nil {
		return nil, err
	}
	tx, err := s.db.BeginTx(ctx, &sql.TxOptions{ReadOnly: true})
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()
	var out []Memory
	if q.Query != "" {
		out, err = hybrid(ctx, tx, a, q)
	} else {
		cond, args := visibleCond(a, q)
		rows, qerr := tx.QueryContext(ctx, "SELECT m.payload FROM memories m WHERE "+cond+" ORDER BY m.updated DESC,m.rowid DESC LIMIT ?", append(args, q.Limit)...)
		if qerr != nil {
			err = qerr
		} else {
			out, err = scanMemories(rows)
		}
	}
	if err != nil {
		return nil, err
	}
	_ = tx.Rollback()
	// Re-check revocation after the query snapshot so a concurrent revoke never returns data.
	if err := s.checkRevoked(ctx, a); errors.Is(err, ErrDenied) {
		return []Memory{}, nil
	} else if err != nil {
		return nil, err
	}
	if out == nil {
		out = []Memory{}
	}
	return out, nil
}

// ListAll returns active memories across all scopes for management inspection.
func (s *Store) ListAll(ctx context.Context, q string) ([]ItemView, error) {
	q = strings.TrimSpace(q)
	cond := "m.archived=''"
	args := []any{}
	if q != "" {
		if len(q) > 8192 {
			return nil, ErrInvalid
		}
		fields := strings.Fields(q)
		if len(fields) > 32 {
			fields = fields[:32]
		}
		for _, term := range fields {
			cond += " AND (instr(lower(m.text),lower(?))>0 OR instr(lower(m.payload),lower(?))>0)"
			args = append(args, term, term)
		}
	}
	rows, err := s.db.QueryContext(ctx, "SELECT m.payload FROM memories m WHERE "+cond+" ORDER BY m.updated DESC,m.rowid DESC LIMIT 500", args...)
	if err != nil {
		return nil, err
	}
	mems, err := scanMemories(rows)
	if err != nil {
		return nil, err
	}
	out := make([]ItemView, 0, len(mems))
	for _, m := range mems {
		out = append(out, viewOf(m))
	}
	return out, nil
}

type dreamChange struct {
	Before Memory `json:"before"`
	After  Memory `json:"after"`
	Action string `json:"action"`
}

type dreamRunRecord struct {
	ID         string
	At         int64
	Scope      string
	Owner      string
	Reason     string
	Summary    string
	RolledBack bool
	Changes    []dreamChange
}

func (s *Store) listDreams(ctx context.Context) ([]DreamRunView, error) {
	rows, err := s.db.QueryContext(ctx, `SELECT id,at,summary,rolled_back FROM dream_runs ORDER BY at DESC,rowid DESC LIMIT 100`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []DreamRunView{}
	for rows.Next() {
		var id, summary string
		var at int64
		var rb int
		if err := rows.Scan(&id, &at, &summary, &rb); err != nil {
			return nil, err
		}
		out = append(out, DreamRunView{
			ID:         id,
			CreatedAt:  nowRFC3339(at),
			Summary:    summary,
			RolledBack: rb != 0,
		})
	}
	return out, rows.Err()
}

func (s *Store) recordDream(ctx context.Context, tx *sql.Tx, scope, owner, reason, summary string, changes []dreamChange) error {
	b, err := json.Marshal(changes)
	if err != nil {
		return err
	}
	_, err = tx.ExecContext(ctx, `INSERT INTO dream_runs(id,scope,owner,at,reason,summary,changes,rolled_back)
 VALUES(?,?,?,?,?,?,?,0)`, uuid.NewString(), scope, owner, s.now().UnixMilli(), reason, summary, string(b))
	return err
}

func (s *Store) rollbackDream(ctx context.Context, id string) error {
	return s.write(ctx, func(tx *sql.Tx) error {
		var scope, owner, raw string
		err := tx.QueryRowContext(ctx, "SELECT scope,owner,changes FROM dream_runs WHERE id=? AND rolled_back=0", id).Scan(&scope, &owner, &raw)
		if err != nil {
			if err == sql.ErrNoRows {
				return ErrNotFound
			}
			return err
		}
		var changes []dreamChange
		if err := json.Unmarshal([]byte(raw), &changes); err != nil {
			return err
		}
		for _, ch := range changes {
			cur, err := loadMemory(ctx, tx, ch.After.ID)
			if err != nil {
				if err == sql.ErrNoRows {
					continue
				}
				return err
			}
			// Forgetting is a permanent fence: rollback never revives a forgotten row.
			if cur.Archived == "forgotten" || ch.Before.Archived == "forgotten" {
				continue
			}
			if ch.Before.Archived == "" {
				blocked, err := forgottenFenceMatch(ctx, tx, ch.Before)
				if err != nil {
					return err
				}
				if blocked {
					continue
				}
			}
			if cur.Version != ch.After.Version {
				return ErrConflict
			}
			restored := ch.Before
			restored.Version = cur.Version
			restored.Updated = s.now().UnixMilli()
			if err := s.put(ctx, tx, &restored); err != nil {
				return err
			}
		}
		_, err = tx.ExecContext(ctx, "UPDATE dream_runs SET rolled_back=1 WHERE id=?", id)
		return err
	})
}
