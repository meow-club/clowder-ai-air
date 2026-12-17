package store

import (
	"bytes"
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"io"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func commonsTestRows(t *testing.T, raw string) [][]any {
	t.Helper()
	dec := json.NewDecoder(strings.NewReader(raw))
	var columns []string
	if err := dec.Decode(&columns); err != nil {
		t.Fatalf("decode columns: %v (output %q)", err, raw)
	}
	var rows [][]any
	for {
		var row []any
		err := dec.Decode(&row)
		if errors.Is(err, io.EOF) {
			break
		}
		if err != nil {
			t.Fatalf("decode row: %v (output %q)", err, raw)
		}
		rows = append(rows, row)
	}
	return rows
}

func TestCommonsSecurityProjectIsolationSameTableName(t *testing.T) {
	ctx := context.Background()
	dataPath := filepath.Join(t.TempDir(), "business.db")
	values := map[string]string{
		"alpha": "alpha-value",
		"beta":  "beta-value",
	}
	for _, project := range []string{"alpha", "beta"} {
		value := values[project]
		if err := RunProjectCommons(ctx, dataPath, project, "CREATE TABLE items (name TEXT NOT NULL)", false, io.Discard); err != nil {
			t.Fatalf("create %s table: %v", project, err)
		}
		insert := "INSERT INTO items (name) VALUES ('" + value + "')"
		if err := RunProjectCommons(ctx, dataPath, project, insert, false, io.Discard); err != nil {
			t.Fatalf("insert %s row: %v", project, err)
		}
	}

	alphaPath, err := ProjectCommonsPath(dataPath, "alpha")
	if err != nil {
		t.Fatalf("alpha path: %v", err)
	}
	betaPath, err := ProjectCommonsPath(dataPath, "beta")
	if err != nil {
		t.Fatalf("beta path: %v", err)
	}
	if alphaPath == betaPath {
		t.Fatalf("project paths must differ: %s", alphaPath)
	}
	if strings.Contains(filepath.Base(alphaPath), "alpha") || strings.Contains(filepath.Base(betaPath), "beta") {
		t.Fatalf("project database names must be hashed, got %q and %q", filepath.Base(alphaPath), filepath.Base(betaPath))
	}

	for project, want := range values {
		var out bytes.Buffer
		if err := RunProjectCommonsReadOnly(ctx, dataPath, project, "SELECT name FROM items", &out); err != nil {
			t.Fatalf("read %s: %v", project, err)
		}
		rows := commonsTestRows(t, out.String())
		if len(rows) != 1 || len(rows[0]) != 1 || rows[0][0] != want {
			t.Fatalf("%s read rows = %#v, want %q", project, rows, want)
		}
		for other, otherValue := range values {
			if other != project && strings.Contains(out.String(), otherValue) {
				t.Fatalf("%s query leaked %s value: %q", project, other, out.String())
			}
		}
	}

	if err := RunCommons(ctx, dataPath, "CREATE TABLE items (name TEXT NOT NULL)", false, io.Discard); err != nil {
		t.Fatalf("create public table: %v", err)
	}
	if err := RunCommons(ctx, dataPath, "INSERT INTO items (name) VALUES ('public-value')", false, io.Discard); err != nil {
		t.Fatalf("insert public row: %v", err)
	}
	var publicOut bytes.Buffer
	if err := RunCommonsReadOnly(ctx, dataPath, "", "SELECT name FROM items", &publicOut); err != nil {
		t.Fatalf("read public workspace: %v", err)
	}
	publicRows := commonsTestRows(t, publicOut.String())
	if len(publicRows) != 1 || len(publicRows[0]) != 1 || publicRows[0][0] != "public-value" {
		t.Fatalf("public read rows = %#v", publicRows)
	}
	if strings.Contains(publicOut.String(), "alpha-value") || strings.Contains(publicOut.String(), "beta-value") {
		t.Fatalf("public workspace leaked project data: %q", publicOut.String())
	}
}

func TestCommonsSecurityReadOnlyRejectsBypassAndWrites(t *testing.T) {
	ctx := context.Background()
	dataPath := filepath.Join(t.TempDir(), "business.db")
	project := "readonly-project"

	if err := RunProjectCommons(ctx, dataPath, project, "CREATE TABLE items (name TEXT NOT NULL)", false, io.Discard); err != nil {
		t.Fatalf("create table: %v", err)
	}
	if err := RunProjectCommons(ctx, dataPath, project, "INSERT INTO items (name) VALUES ('safe')", false, io.Discard); err != nil {
		t.Fatalf("insert row: %v", err)
	}

	var out bytes.Buffer
	if err := RunProjectCommonsReadOnly(ctx, dataPath, project, "SELECT name FROM items;", &out); err != nil {
		t.Fatalf("valid read-only query failed: %v", err)
	}
	rows := commonsTestRows(t, out.String())
	if len(rows) != 1 || len(rows[0]) != 1 || rows[0][0] != "safe" {
		t.Fatalf("initial read-only rows = %#v", rows)
	}

	out.Reset()
	if err := RunProjectCommonsReadOnly(ctx, dataPath, project, "SELECT ';' AS marker", &out); err != nil {
		t.Fatalf("semicolon in string literal should be allowed: %v", err)
	}
	rows = commonsTestRows(t, out.String())
	if len(rows) != 1 || len(rows[0]) != 1 || rows[0][0] != ";" {
		t.Fatalf("semicolon literal rows = %#v", rows)
	}

	stolenSnapshot := filepath.Join(t.TempDir(), "stolen.db")
	badQueries := []string{
		"INSERT INTO items (name) VALUES ('bad')",
		"UPDATE items SET name = 'bad'",
		"DELETE FROM items",
		"CREATE TABLE other (x TEXT)",
		"DROP TABLE items",
		"ATTACH DATABASE '" + stolenSnapshot + "' AS other",
		"PRAGMA query_only=off",
		"SELECT 1; INSERT INTO items (name) VALUES ('bad')",
		"SELECT 1; ATTACH DATABASE '" + stolenSnapshot + "' AS other",
		"VACUUM INTO '" + stolenSnapshot + "'",
		"WITH x AS (SELECT 1) DELETE FROM items",
		"WITH x AS (SELECT 1) INSERT INTO items SELECT 'bad' FROM x",
		"SELECT load_extension('x')",
	}
	for _, query := range badQueries {
		out.Reset()
		if err := RunProjectCommonsReadOnly(ctx, dataPath, project, query, &out); err == nil {
			t.Fatalf("read-only query unexpectedly succeeded: %s (output %q)", query, out.String())
		}
	}

	if _, err := os.Stat(stolenSnapshot); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("read-only attempt created snapshot %s: %v", stolenSnapshot, err)
	}

	out.Reset()
	if err := RunProjectCommonsReadOnly(ctx, dataPath, project, "SELECT name FROM items", &out); err != nil {
		t.Fatalf("final read-only query failed: %v", err)
	}
	rows = commonsTestRows(t, out.String())
	if len(rows) != 1 || len(rows[0]) != 1 || rows[0][0] != "safe" {
		t.Fatalf("read-only attempts mutated rows: %#v", rows)
	}

	if err := RunCommonsWithOptions(ctx, dataPath, "SELECT 1", CommonsOptions{
		Project:  project,
		ReadOnly: true,
		Snapshot: true,
	}, io.Discard); err == nil {
		t.Fatal("read-only snapshot combination must be rejected")
	}
}

func TestCommonsSecuritySnapshotsAndSymlinkAliases(t *testing.T) {
	ctx := context.Background()
	dataPath := filepath.Join(t.TempDir(), "business.db")
	project := "snapshot-project"

	if err := RunProjectCommons(ctx, dataPath, project, "CREATE TABLE items (name TEXT NOT NULL)", false, io.Discard); err != nil {
		t.Fatalf("create project table: %v", err)
	}
	if err := RunProjectCommons(ctx, dataPath, project, "INSERT INTO items (name) VALUES ('snapshot-value')", false, io.Discard); err != nil {
		t.Fatalf("insert project row: %v", err)
	}

	var out bytes.Buffer
	if err := RunProjectCommons(ctx, dataPath, project, "", true, &out); err != nil {
		t.Fatalf("project snapshot: %v", err)
	}
	projectSnapshot := strings.TrimSpace(out.String())
	if projectSnapshot == "" {
		t.Fatal("project snapshot path is empty")
	}
	if info, err := os.Stat(projectSnapshot); err != nil || info.Size() == 0 {
		t.Fatalf("project snapshot missing or empty: info=%v err=%v", info, err)
	}

	snapDB, err := sql.Open("sqlite", sqliteFileURI(projectSnapshot)+"?mode=ro&_pragma=query_only(ON)")
	if err != nil {
		t.Fatalf("open project snapshot: %v", err)
	}
	var snapValue string
	if err := snapDB.QueryRowContext(ctx, "SELECT name FROM items").Scan(&snapValue); err != nil {
		snapDB.Close()
		t.Fatalf("query project snapshot: %v", err)
	}
	if err := snapDB.Close(); err != nil {
		t.Fatalf("close project snapshot: %v", err)
	}
	if snapValue != "snapshot-value" {
		t.Fatalf("project snapshot value = %q", snapValue)
	}

	if err := RunCommons(ctx, dataPath, "CREATE TABLE public_items (name TEXT NOT NULL)", false, io.Discard); err != nil {
		t.Fatalf("create public table: %v", err)
	}
	if err := RunCommons(ctx, dataPath, "INSERT INTO public_items (name) VALUES ('public-snapshot')", false, io.Discard); err != nil {
		t.Fatalf("insert public row: %v", err)
	}
	out.Reset()
	if err := RunCommons(ctx, dataPath, "", true, &out); err != nil {
		t.Fatalf("public snapshot: %v", err)
	}
	publicSnapshot := strings.TrimSpace(out.String())
	if publicSnapshot == "" || publicSnapshot == projectSnapshot {
		t.Fatalf("unexpected public snapshot path %q", publicSnapshot)
	}
	if info, err := os.Stat(publicSnapshot); err != nil || info.Size() == 0 {
		t.Fatalf("public snapshot missing or empty: info=%v err=%v", info, err)
	}

	businessFile := filepath.Join(t.TempDir(), "business-real.db")
	businessContent := []byte("business database bytes")
	if err := os.WriteFile(businessFile, businessContent, 0600); err != nil {
		t.Fatalf("write business file: %v", err)
	}

	aliasData := filepath.Join(t.TempDir(), "app.db")
	_, aliasProjectPath, _, err := projectCommonsPaths(aliasData, "aliased")
	if err != nil {
		t.Fatalf("alias project path: %v", err)
	}
	if err := os.MkdirAll(filepath.Dir(aliasProjectPath), 0700); err != nil {
		t.Fatalf("create alias dirs: %v", err)
	}
	if err := os.Symlink(businessFile, aliasProjectPath); err == nil {
		if err := RunProjectCommons(ctx, aliasData, "aliased", "SELECT 1", false, io.Discard); err == nil {
			t.Fatal("write open through project symlink alias unexpectedly succeeded")
		}
		if err := RunProjectCommonsReadOnly(ctx, aliasData, "aliased", "SELECT 1", io.Discard); err == nil {
			t.Fatal("read-only open through project symlink alias unexpectedly succeeded")
		}
		if _, err := ProjectCommonsSchema(ctx, aliasData, "aliased"); err == nil {
			t.Fatal("schema read through project symlink alias unexpectedly succeeded")
		}
		got, err := os.ReadFile(businessFile)
		if err != nil {
			t.Fatalf("read business file after symlink attempts: %v", err)
		}
		if !bytes.Equal(got, businessContent) {
			t.Fatalf("business file was modified through symlink alias: %q", got)
		}
	} else {
		t.Logf("skipping symlink alias check: %v", err)
	}

	hardData := businessFile
	_, hardProjectPath, _, err := projectCommonsPaths(hardData, "hardlink-alias")
	if err != nil {
		t.Fatalf("hardlink project path: %v", err)
	}
	if err := os.MkdirAll(filepath.Dir(hardProjectPath), 0700); err != nil {
		t.Fatalf("create hardlink dirs: %v", err)
	}
	if err := os.Link(businessFile, hardProjectPath); err == nil {
		if err := RunProjectCommons(ctx, hardData, "hardlink-alias", "SELECT 1", false, io.Discard); err == nil {
			t.Fatal("write open through project hardlink alias unexpectedly succeeded")
		}
		if err := RunProjectCommonsReadOnly(ctx, hardData, "hardlink-alias", "SELECT 1", io.Discard); err == nil {
			t.Fatal("read-only open through project hardlink alias unexpectedly succeeded")
		}
		got, err := os.ReadFile(businessFile)
		if err != nil {
			t.Fatalf("read business file after hardlink attempts: %v", err)
		}
		if !bytes.Equal(got, businessContent) {
			t.Fatalf("business file was modified through hardlink alias: %q", got)
		}
	} else {
		t.Logf("skipping hardlink alias check: %v", err)
	}
}
