package main

import (
	"context"
	"flag"
	"fmt"
	"io"
	"os"
	"strings"

	"github.com/meow-club/clowder-ai-air/internal/store"
)

func runDBCLI(args []string, defaultDB string, in io.Reader, out io.Writer) error {
	if data := os.Getenv("CLOWDER_DATA_PATH"); data != "" {
		defaultDB = data
	}
	fs := flag.NewFlagSet("db", flag.ContinueOnError)
	data := fs.String("data", defaultDB, "same business database path as the Clowder server")
	project := fs.String("project", "", "isolated project identifier (SHA-256 hashed SQLite); empty selects the shared public collaboration workspace")
	readOnly := fs.Bool("read-only", false, "run read-only queries; writes, ATTACH, PRAGMA, and snapshots are denied")
	snapshot := fs.Bool("snapshot", false, "save a standalone copy of the selected workspace database")
	fs.Usage = func() {
		fmt.Fprintln(fs.Output(), "usage: clowder db [--data PATH] [--project ID] [--read-only] 'SQL' | - | --snapshot")
		fmt.Fprintln(fs.Output(), "Without --project, operates on the "+store.PublicCommonsDescription+".")
		fmt.Fprintln(fs.Output(), "With --project, operates on an isolated hashed project SQLite workspace.")
		fs.PrintDefaults()
	}
	if err := fs.Parse(args); err != nil {
		return err
	}
	if *readOnly && *snapshot {
		fs.Usage()
		return fmt.Errorf("--read-only cannot be combined with --snapshot")
	}
	var query string
	switch {
	case *snapshot && fs.NArg() == 0:
	case !*snapshot && fs.NArg() == 1:
		query = fs.Arg(0)
		if query == "-" {
			raw, err := io.ReadAll(in)
			if err != nil {
				return err
			}
			query = string(raw)
		}
		if strings.TrimSpace(query) == "" || strings.ContainsRune(query, 0) {
			return fmt.Errorf("expected non-empty SQL without NUL bytes")
		}
	default:
		fs.Usage()
		return fmt.Errorf("provide one SQL argument, - for stdin, or --snapshot")
	}
	actor := cliActor()
	if actor.Kind == "agent" {
		*readOnly = true
	}
	return store.RunCommonsWithOptions(store.WithActor(context.Background(), actor), *data, query, store.CommonsOptions{
		Project:  *project,
		ReadOnly: *readOnly,
		Snapshot: *snapshot,
	}, out)
}
