package store

import (
	"context"
	"errors"
	"fmt"
	"path/filepath"
	"sync"
	"testing"
)

func TestEnsureProjectConcurrentSamePath(t *testing.T) {
	t.Parallel()
	st, err := Open(filepath.Join(t.TempDir(), "clowder.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()

	ctx := context.Background()
	targetDir := filepath.Join(t.TempDir(), "shared-repo")

	const workers = 16
	variants := []string{
		targetDir,
		targetDir + string(filepath.Separator),
		filepath.Join(targetDir, "."),
		" " + targetDir + " ",
	}

	start := make(chan struct{})
	results := make([]Project, workers)
	errs := make([]error, workers)

	var wg sync.WaitGroup
	wg.Add(workers)
	for i := 0; i < workers; i++ {
		i := i
		go func() {
			defer wg.Done()
			<-start
			results[i], errs[i] = st.EnsureProject(ctx, fmt.Sprintf("repo-%d", i), variants[i%len(variants)])
		}()
	}
	close(start)
	wg.Wait()

	wantPath := filepath.Clean(targetDir)
	var firstID string
	for i := 0; i < workers; i++ {
		if errs[i] != nil {
			t.Fatalf("worker %d EnsureProject failed: %v", i, errs[i])
		}
		if results[i].ID == "" || results[i].Path != wantPath {
			t.Fatalf("worker %d unexpected project: %+v", i, results[i])
		}
		if firstID == "" {
			firstID = results[i].ID
		} else if results[i].ID != firstID {
			t.Fatalf("worker %d got project ID %q, want %q", i, results[i].ID, firstID)
		}
	}

	projects, err := st.ListProjects(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if len(projects) != 1 || projects[0].ID != firstID || projects[0].Path != wantPath {
		t.Fatalf("expected exactly 1 project row for %q, got %+v", wantPath, projects)
	}
}

func TestEnsureProjectInvalidPath(t *testing.T) {
	t.Parallel()
	st, err := Open(filepath.Join(t.TempDir(), "clowder.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()

	for _, raw := range []string{
		"", "   ", ".", "./",
		`\\192.0.2.1\share`,
		`//192.0.2.1/share`,
		`/\192.0.2.1/share`,
		`\/192.0.2.1\share`,
		`\\?\C:\Windows`,
		`\\.\pipe\foo`,
		`\??\C:\Windows`,
		`/??/C:/Windows`,
		`file://192.0.2.1/share`,
		`file:////192.0.2.1/share`,
		`file:///\\192.0.2.1\share`,
	} {
		if _, err := st.EnsureProject(context.Background(), "bad", raw); !errors.Is(err, ErrInvalidProjectPath) {
			t.Fatalf("EnsureProject(%q) err=%v want ErrInvalidProjectPath", raw, err)
		}
	}
	projects, err := st.ListProjects(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if len(projects) != 0 {
		t.Fatalf("expected 0 stored projects after rejecting invalid/UNC paths, got %+v", projects)
	}
}
