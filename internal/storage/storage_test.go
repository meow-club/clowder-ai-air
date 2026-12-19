package storage

import (
	"context"
	"fmt"
	"os"
	"path/filepath"
	"sync"
	"testing"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/procutil"
	"github.com/meow-club/clowder-ai-air/internal/runtime"
)

func TestAllBuiltinHarnessesStorageParity(t *testing.T) {
	dirs := builtinDirs()
	for _, spec := range runtime.BuiltinSpecs() {
		if len(dirs[spec.ID]) == 0 {
			t.Error(spec.ID)
		}
		delete(dirs, spec.ID)
	}
	if len(dirs) > 0 {
		t.Fatal(dirs)
	}
}

func file(t *testing.T, p string) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(p), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(p, []byte("abc"), 0600); err != nil {
		t.Fatal(err)
	}
}

func TestRootsTopAndLimit(t *testing.T) {
	root, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	child := filepath.Join(root, "nested")
	for i := range 14 {
		file(t, filepath.Join(root, fmt.Sprint(i)))
	}
	file(t, filepath.Join(child, "f"))
	roots := []Entry{{Path: root}, {Path: child}, {Path: child}}
	v := scanRoots(t.Context(), Sources{}, roots, 100, nil)
	if v.Bytes != 45 || len(v.Entries) != 2 || v.Entries[0].Bytes != 42 || len(v.Entries[0].TopChildren) != 11 || v.Entries[0].TopChildren[10].Bytes != 12 {
		t.Fatal(v)
	}
	v = scanRoots(t.Context(), Sources{}, roots, 3, nil)
	if !v.Truncated || v.Files != 3 {
		t.Fatal(v)
	}
}

func TestLink(t *testing.T) {
	root, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	file(t, filepath.Join(root, "f"))
	alias := filepath.Join(root, "alias")
	if err := os.Symlink(root, alias); err != nil {
		t.Skip(err)
	}
	v := scanRoots(t.Context(), Sources{}, []Entry{{Path: alias}, {Path: root}}, 10, nil)
	if v.Files != 1 || v.SkippedCount != 2 {
		t.Fatal(v)
	}
}

func TestCleaning(t *testing.T) {
	dir, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	db := filepath.Join(dir, "clowder.db")
	idle := false
	s := Sources{DataPath: db, DSHIdle: func(context.Context) bool { return idle }, Orphan: func(context.Context, string, string) bool { return idle }, RemoveWorktree: func(context.Context, Entry) error {
		if !idle {
			return ErrUnsafe
		}
		return nil
	}}
	t.Setenv("LOCALAPPDATA", dir)
	t.Setenv("XDG_CACHE_HOME", dir)
	t.Setenv("HOME", dir)
	for _, name := range []string{"clowder.db", "clowder.db-wal", "server.log", "server.log.bak", "memory.db", "clowder.db.commons/workspace.db"} {
		p := filepath.Join(dir, name)
		file(t, p)
		fi, _ := os.Lstat(p)
		for _, kind := range []string{"rotated_log", "library_backup", "orphan_topic_dir", "merged_worktree", "dsh_cache"} {
			if s.clean(t.Context(), Entry{Group: "clowder", Path: p, CleanKind: kind, original: fi}) == nil {
				t.Fatal(p)
			}
		}
	}
	for _, e := range []Entry{
		{Group: "clowder", Path: filepath.Join(dir, "server.log.1"), CleanKind: "rotated_log"},
		{Group: "clowder", Path: filepath.Join(dir, "library", "backups"), CleanKind: "library_backup"},
		{Group: "clowder", Path: filepath.Join(db+".works", "wk_1180bc0d-0"), Category: "works", CleanKind: "orphan_topic_dir"},
		{Group: "clowder", Path: cacheDir(), CleanKind: "dsh_cache"},
		{Group: "worktrees", Path: filepath.Join(dir, "tree"), CleanKind: "merged_worktree"},
	} {
		if !procutil.HasPathPrefix(e.Path, dir) {
			t.Fatal("test cache outside temporary directory")
		}
		if e.CleanKind == "rotated_log" {
			file(t, e.Path)
		} else {
			file(t, filepath.Join(e.Path, "f"))
		}
		e.original, _ = os.Lstat(e.Path)
		idle = false
		if e.CleanKind != "rotated_log" && e.CleanKind != "library_backup" && s.clean(t.Context(), e) == nil {
			t.Fatal(e)
		}
		idle = true
		if err := s.clean(t.Context(), e); err != nil {
			t.Fatal(e, err)
		}
	}
}

func TestCancel(t *testing.T) {
	started := make(chan struct{}, 10)
	m := New(func(ctx context.Context, _ func(Snapshot)) (Snapshot, error) {
		started <- struct{}{}
		<-ctx.Done()
		return Snapshot{}, ctx.Err()
	}, func(Snapshot) {})
	if m.Snapshot().Status != "idle" {
		t.Fatal()
	}
	var wg sync.WaitGroup
	for range 10 {
		wg.Go(func() { m.StartScan() })
	}
	wg.Wait()
	select {
	case <-started:
	case <-time.After(time.Second):
		t.Fatal()
	}
	m.CancelScan()
	m.Close()
	if len(started) > 0 || m.Snapshot().Status != "canceled" {
		t.Fatal()
	}
}
