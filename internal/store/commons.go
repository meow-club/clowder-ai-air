package store

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"time"

	"modernc.org/sqlite"
	sqlite3 "modernc.org/sqlite/lib"
)

// PublicCommonsDescription labels the legacy workspace.db as the shared public
// collaboration area. Writes there are intended only for the local trusted
// Clowder process/operator; remote or read-only consumers must use the
// read-only entrypoints or isolated project workspaces.
const PublicCommonsDescription = "public collaboration workspace (shared by all projects; local trusted writes only)"

// CommonsOptions selects either the shared public workspace (empty Project) or
// an isolated, SHA-256-hashed project SQLite workspace.
type CommonsOptions struct {
	Project  string
	ReadOnly bool
	Snapshot bool
}

type commonsWorkspace struct {
	dir         string
	path        string
	snapshotDir string
	project     string
}

func commonsPaths(dataPath string) (dir, path string, err error) {
	if strings.TrimSpace(dataPath) == "" {
		return "", "", errors.New("missing instance data path")
	}
	dir, err = filepath.Abs(dataPath + ".commons")
	if err != nil {
		return "", "", err
	}
	// workspace.db is the shared public collaboration workspace. Project SQLite
	// files are stored separately under projects/<sha256>.db.
	return dir, filepath.Join(dir, "workspace.db"), nil
}

func projectCommonsPaths(dataPath, project string) (dir, path, snapshotDir string, err error) {
	project = strings.TrimSpace(project)
	if project == "" {
		return "", "", "", errors.New("missing project identifier")
	}
	dir, _, err = commonsPaths(dataPath)
	if err != nil {
		return "", "", "", err
	}
	sum := sha256.Sum256([]byte(project))
	hashed := hex.EncodeToString(sum[:])
	projectsDir := filepath.Join(dir, "projects")
	return dir, filepath.Join(projectsDir, hashed+".db"), filepath.Join(projectsDir, hashed+".snapshots"), nil
}

// ProjectCommonsPath returns the hashed SQLite path for an isolated project.
func ProjectCommonsPath(dataPath, project string) (string, error) {
	_, path, _, err := projectCommonsPaths(dataPath, project)
	return path, err
}

func resolveCommonsWorkspace(dataPath, project string) (commonsWorkspace, error) {
	project = strings.TrimSpace(project)
	if project == "" {
		dir, path, err := commonsPaths(dataPath)
		if err != nil {
			return commonsWorkspace{}, err
		}
		return commonsWorkspace{dir: dir, path: path, snapshotDir: dir}, nil
	}
	dir, path, snapshotDir, err := projectCommonsPaths(dataPath, project)
	if err != nil {
		return commonsWorkspace{}, err
	}
	return commonsWorkspace{dir: dir, path: path, snapshotDir: snapshotDir, project: project}, nil
}

func ensureDistinctCommons(dataPath, sharedPath string) error {
	if info, err := os.Lstat(sharedPath); err == nil && !info.Mode().IsRegular() {
		return errors.New("workspace must be a regular file")
	} else if err != nil && !errors.Is(err, os.ErrNotExist) {
		return err
	}

	if business, err := os.Stat(dataPath); err == nil {
		if shared, err := os.Stat(sharedPath); err == nil && os.SameFile(business, shared) {
			return errors.New("workspace and business database must be separate files")
		}
	}
	return nil
}

func ensureCommonsDirectory(path string) error {
	if err := os.MkdirAll(path, 0700); err != nil {
		return err
	}
	info, err := os.Lstat(path)
	if err != nil {
		return err
	}
	if info.Mode()&os.ModeSymlink != 0 {
		return fmt.Errorf("workspace directory must not be a symlink: %s", path)
	}
	if !info.IsDir() {
		return fmt.Errorf("workspace path is not a directory: %s", path)
	}
	return nil
}

func checkCommonsDirectory(path string) error {
	info, err := os.Lstat(path)
	if err != nil {
		return err
	}
	if info.Mode()&os.ModeSymlink != 0 {
		return fmt.Errorf("workspace directory must not be a symlink: %s", path)
	}
	if !info.IsDir() {
		return fmt.Errorf("workspace path is not a directory: %s", path)
	}
	return nil
}

func prepareCommonsWrite(dataPath string, ws commonsWorkspace) error {
	if err := ensureCommonsDirectory(ws.dir); err != nil {
		return err
	}
	if ws.project != "" {
		if err := ensureCommonsDirectory(filepath.Dir(ws.path)); err != nil {
			return err
		}
		if err := ensureCommonsDirectory(ws.snapshotDir); err != nil {
			return err
		}
	}
	return ensureDistinctCommons(dataPath, ws.path)
}

func prepareCommonsRead(dataPath string, ws commonsWorkspace) error {
	if err := checkCommonsDirectory(ws.dir); err != nil {
		return err
	}
	if ws.project != "" {
		if err := checkCommonsDirectory(filepath.Dir(ws.path)); err != nil {
			return err
		}
	}
	if err := ensureDistinctCommons(dataPath, ws.path); err != nil {
		return err
	}
	info, err := os.Stat(ws.path)
	if err != nil {
		return err
	}
	if !info.Mode().IsRegular() {
		return fmt.Errorf("workspace database must be a regular file: %s", ws.path)
	}
	return nil
}

func sqliteFileURI(p string) string {
	slashed := filepath.ToSlash(p)
	// Normalize Windows drive-letter and UNC backslashes even when exercised on Unix tests.
	if strings.HasPrefix(slashed, `\\`) || (len(slashed) >= 3 && ((slashed[0] >= 'A' && slashed[0] <= 'Z') || (slashed[0] >= 'a' && slashed[0] <= 'z')) && slashed[1] == ':' && slashed[2] == '\\') {
		slashed = strings.ReplaceAll(slashed, `\`, "/")
	}
	if strings.HasPrefix(slashed, "//") {
		rest := strings.TrimPrefix(slashed, "//")
		host, restPath, _ := strings.Cut(rest, "/")
		u := url.URL{Scheme: "file", Host: host, Path: "/" + restPath}
		return u.String()
	}
	if !strings.HasPrefix(slashed, "/") {
		slashed = "/" + slashed
	}
	u := url.URL{Scheme: "file", Path: slashed}
	return u.String()
}

// CommonsSchema reads the table and view DDL definitions from the shared public
// collaboration workspace without creating the database or triggering snapshots.
func CommonsSchema(ctx context.Context, dataPath string) ([]string, error) {
	return commonsSchema(ctx, dataPath, "")
}

// ProjectCommonsSchema reads schema DDL from one isolated hashed project
// workspace without creating files or taking snapshots.
func ProjectCommonsSchema(ctx context.Context, dataPath, project string) ([]string, error) {
	return commonsSchema(ctx, dataPath, project)
}

func commonsSchema(ctx context.Context, dataPath, project string) ([]string, error) {
	if strings.TrimSpace(dataPath) == "" {
		return nil, nil
	}
	ws, err := resolveCommonsWorkspace(dataPath, project)
	if err != nil {
		return nil, err
	}
	if info, err := os.Lstat(ws.path); err == nil {
		if info.Mode()&os.ModeSymlink != 0 {
			return nil, fmt.Errorf("workspace database must not be a symlink: %s", ws.path)
		}
	} else if !errors.Is(err, os.ErrNotExist) {
		return nil, err
	}
	info, err := os.Stat(ws.path)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil, nil
		}
		return nil, err
	}
	if err = prepareCommonsRead(dataPath, ws); err != nil {
		return nil, err
	}
	if info.Size() == 0 {
		return nil, nil
	}

	db, err := sql.Open("sqlite", sqliteFileURI(ws.path)+"?mode=ro&_pragma=busy_timeout(1000)&_pragma=query_only(ON)")
	if err != nil {
		return nil, err
	}
	defer db.Close()

	rows, err := db.QueryContext(ctx, `
		SELECT sql FROM sqlite_schema
		WHERE type IN ('table', 'view')
		  AND sql IS NOT NULL
		  AND name NOT LIKE 'sqlite_%'
		ORDER BY CASE type WHEN 'table' THEN 0 ELSE 1 END, name`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	var ddls []string
	for rows.Next() {
		var ddl string
		if err = rows.Scan(&ddl); err != nil {
			return nil, err
		}
		ddl = strings.TrimSpace(ddl)
		if ddl != "" {
			ddls = append(ddls, ddl)
		}
	}
	if err = rows.Err(); err != nil {
		return nil, err
	}
	return ddls, nil
}

// RunCommons preserves the legacy entrypoint for the shared public
// collaboration workspace. Writes are local trusted use; read-only callers
// must use RunCommonsWithOptions with ReadOnly or RunCommonsReadOnly.
func RunCommons(ctx context.Context, dataPath, query string, snapshot bool, out io.Writer) error {
	return RunCommonsWithOptions(ctx, dataPath, query, CommonsOptions{Snapshot: snapshot}, out)
}

// RunProjectCommons operates on an isolated hashed project SQLite workspace.
func RunProjectCommons(ctx context.Context, dataPath, project, query string, snapshot bool, out io.Writer) error {
	return RunCommonsWithOptions(ctx, dataPath, query, CommonsOptions{Project: project, Snapshot: snapshot}, out)
}

// RunCommonsReadOnly runs a read-only SELECT/WITH statement against the
// shared public workspace (empty project) or a project workspace.
func RunCommonsReadOnly(ctx context.Context, dataPath, project, query string, out io.Writer) error {
	return RunCommonsWithOptions(ctx, dataPath, query, CommonsOptions{Project: project, ReadOnly: true}, out)
}

// RunProjectCommonsReadOnly runs a read-only statement against a project.
func RunProjectCommonsReadOnly(ctx context.Context, dataPath, project, query string, out io.Writer) error {
	return RunCommonsReadOnly(ctx, dataPath, project, query, out)
}

func RunCommonsWithOptions(ctx context.Context, dataPath, query string, opts CommonsOptions, out io.Writer) error {
	if actor, ok := ActorFromContext(ctx); ok && actor.Kind != "owner" {
		if actor.Kind != "agent" || !opts.ReadOnly {
			return os.ErrPermission
		}
		if opts.Project != "" {
			allowed := false
			for _, root := range actor.ProjectRoots {
				if root == opts.Project {
					allowed = true
					break
				}
			}
			if !allowed {
				return os.ErrPermission
			}
		}
	}
	if opts.ReadOnly && opts.Snapshot {
		return errors.New("read-only workspace access cannot create snapshots")
	}
	ws, err := resolveCommonsWorkspace(dataPath, opts.Project)
	if err != nil {
		return err
	}
	if opts.ReadOnly {
		return runCommonsReadOnly(ctx, dataPath, query, ws, out)
	}
	return runCommonsWrite(ctx, dataPath, query, opts.Snapshot, ws, out)
}

func runCommonsWrite(ctx context.Context, dataPath, query string, snapshot bool, ws commonsWorkspace, out io.Writer) error {
	if err := prepareCommonsWrite(dataPath, ws); err != nil {
		return err
	}
	db, err := sql.Open("sqlite", sqliteFileURI(ws.path)+"?_txlock=immediate&_pragma=busy_timeout(5000)&_pragma=journal_mode(WAL)&_pragma=foreign_keys(ON)")
	if err != nil {
		return err
	}
	defer db.Close()
	conn, err := openCommons(ctx, db)
	if err != nil {
		return fmt.Errorf("open workspace: %w", err)
	}
	defer conn.Close()

	if snapshot {
		name, err := snapshotCommons(ctx, db, ws.snapshotDir, "")
		if err != nil {
			return err
		}
		_, err = fmt.Fprintln(out, name)
		return err
	}
	// Serialize the daily snapshot check and the SQL script under the same
	// writer lock. Deferred read-to-write upgrades can fail with BUSY_SNAPSHOT.
	tx, err := conn.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	if err = dailySnapshot(ctx, db, tx, ws.snapshotDir, time.Now()); err != nil {
		return err
	}

	// The authorizer runs on the pinned SQLite connection for every statement.
	setPolicy := func(policy sqlite.AuthorizerFn) error {
		return conn.Raw(func(driver any) error {
			return driver.(sqlite.AuthorizerRegisterer).RegisterAuthorizer(policy)
		})
	}
	if err = setPolicy(func(action sqlite.AuthorizerActionCode, _, _, _, _ string) sqlite.AuthorizerReturnCode {
		switch action {
		case sqlite.AuthAttach, sqlite.AuthDetach, sqlite.AuthTransaction:
			return sqlite.AuthorizerDeny
		}
		return sqlite.AuthorizerOK
	}); err != nil {
		return err
	}
	err = queryCommons(ctx, tx, query, out)
	resetErr := setPolicy(nil)
	if err != nil {
		return err
	}
	if resetErr != nil {
		return resetErr
	}
	return tx.Commit()
}

func runCommonsReadOnly(ctx context.Context, dataPath, query string, ws commonsWorkspace, out io.Writer) error {
	if strings.TrimSpace(query) == "" || strings.ContainsRune(query, 0) {
		return errors.New("invalid read-only query")
	}
	if err := prepareCommonsRead(dataPath, ws); err != nil {
		return err
	}
	db, err := sql.Open("sqlite", sqliteFileURI(ws.path)+"?mode=ro&_pragma=busy_timeout(5000)&_pragma=query_only(ON)&_pragma=foreign_keys(ON)")
	if err != nil {
		return err
	}
	defer db.Close()
	conn, err := openCommons(ctx, db)
	if err != nil {
		return fmt.Errorf("open workspace read-only: %w", err)
	}
	defer conn.Close()

	tx, err := conn.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()

	setPolicy := func(policy sqlite.AuthorizerFn) error {
		return conn.Raw(func(driver any) error {
			return driver.(sqlite.AuthorizerRegisterer).RegisterAuthorizer(policy)
		})
	}
	if err = setPolicy(readOnlyCommonsPolicy); err != nil {
		return err
	}
	err = queryCommons(ctx, tx, query, out)
	resetErr := setPolicy(nil)
	if err != nil {
		return err
	}
	if resetErr != nil {
		return resetErr
	}
	return tx.Commit()
}

func readOnlyCommonsPolicy(action sqlite.AuthorizerActionCode, _, arg2, _, _ string) sqlite.AuthorizerReturnCode {
	switch int(action) {
	case sqlite3.SQLITE_SELECT, sqlite3.SQLITE_READ, sqlite3.SQLITE_RECURSIVE:
		return sqlite.AuthorizerOK
	case sqlite3.SQLITE_FUNCTION:
		switch strings.ToLower(strings.TrimSpace(arg2)) {
		case "load_extension", "writefile", "readfile", "edit", "fts3_tokenizer", "zipfile", "eval":
			return sqlite.AuthorizerDeny
		}
		return sqlite.AuthorizerOK
	default:
		return sqlite.AuthorizerDeny
	}
}

func openCommons(ctx context.Context, db *sql.DB) (*sql.Conn, error) {
	deadline := time.Now().Add(5 * time.Second)
	for {
		conn, err := db.Conn(ctx)
		var e *sqlite.Error
		if !errors.As(err, &e) || e.Code() != sqlite3.SQLITE_BUSY || time.Now().After(deadline) {
			return conn, err
		}
		select {
		case <-ctx.Done():
			return nil, ctx.Err()
		case <-time.After(20 * time.Millisecond):
		}
	}
}

func dailySnapshot(ctx context.Context, db *sql.DB, tx *sql.Tx, dir string, now time.Time) error {
	// Keep one automatic snapshot per weekday, leaving manual copies alone.
	daily := filepath.Join(dir, now.Format("Mon")+".db")
	if info, err := os.Lstat(daily); err == nil {
		if info.Mode()&os.ModeSymlink != 0 {
			return fmt.Errorf("snapshot path must not be a symlink: %s", daily)
		}
		if !info.Mode().IsRegular() {
			return fmt.Errorf("daily snapshot path is not a regular file: %s", daily)
		}
	} else if !errors.Is(err, os.ErrNotExist) {
		return err
	}
	info, err := os.Stat(daily)
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		return err
	}
	if info != nil && info.ModTime().Format(time.DateOnly) == now.Format(time.DateOnly) {
		return nil
	}
	var populated bool
	err = tx.QueryRowContext(ctx, "SELECT EXISTS(SELECT 1 FROM sqlite_schema)").Scan(&populated)
	if err != nil || !populated {
		return err
	}
	_, err = snapshotCommons(ctx, db, dir, daily)
	return err
}

func queryCommons(ctx context.Context, tx *sql.Tx, query string, out io.Writer) error {
	rows, err := tx.QueryContext(ctx, query)
	if err != nil {
		return err
	}
	defer rows.Close()
	columns, err := rows.Columns()
	if err != nil {
		return err
	}
	enc := json.NewEncoder(out)
	if err = enc.Encode(columns); err != nil {
		return err
	}
	values := make([]any, len(columns))
	dest := make([]any, len(columns))
	for i := range values {
		dest[i] = &values[i]
	}
	for rows.Next() {
		if err = rows.Scan(dest...); err != nil {
			return err
		}
		if err = enc.Encode(values); err != nil {
			return err
		}
	}
	return rows.Err()
}

// Publish only complete SQLite snapshots, including committed WAL changes.
func snapshotCommons(ctx context.Context, db *sql.DB, dir, daily string) (string, error) {
	if daily != "" {
		if info, err := os.Lstat(daily); err == nil {
			if info.Mode()&os.ModeSymlink != 0 {
				return "", fmt.Errorf("snapshot path must not be a symlink: %s", daily)
			}
		} else if !errors.Is(err, os.ErrNotExist) {
			return "", err
		}
	}
	f, err := os.CreateTemp(dir, "snapshot-*.db")
	if err != nil {
		return "", err
	}
	name := f.Name()
	if err = f.Close(); err == nil {
		_, err = db.ExecContext(ctx, "VACUUM INTO ?", name)
	}
	if err == nil && daily != "" {
		err = os.Rename(name, daily)
		if err == nil {
			return daily, nil
		}
	}
	if err != nil {
		os.Remove(name)
		return "", fmt.Errorf("snapshot workspace: %w", err)
	}
	return name, nil
}
