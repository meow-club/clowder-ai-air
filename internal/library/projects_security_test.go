package library

import (
	"context"
	"os"
	"path/filepath"
	"testing"
)

func TestLibraryProjectsAndSkillImportRejectUNCWithoutStat(t *testing.T) {
	homeDir := t.TempDir()
	libDir := filepath.Join(homeDir, ".clowder-l", "library")
	mgr := NewManager(libDir, Options{HomeDir: homeDir, DisablePATH: true})

	origStat := libraryPathStat
	var statCalls []string
	libraryPathStat = func(name string) (os.FileInfo, error) {
		statCalls = append(statCalls, name)
		return origStat(name)
	}
	t.Cleanup(func() { libraryPathStat = origStat })

	badPaths := []string{
		`\\192.0.2.1\share`,
		`//192.0.2.1/share`,
		`/\192.0.2.1/share`,
		`\/192.0.2.1\share`,
		`\\?\C:\Windows`,
		`\\.\pipe\foo`,
		`\??\C:\Windows`,
		`file://192.0.2.1/share`,
	}

	for _, raw := range badPaths {
		statCalls = nil
		if _, _, err := mgr.AddProject(raw); err == nil {
			t.Fatalf("AddProject(%q) succeeded, want error", raw)
		}
		if len(statCalls) != 0 {
			t.Fatalf("AddProject(%q) called os.Stat(%v); must reject before filesystem access", raw, statCalls)
		}

		statCalls = nil
		if _, err := mgr.SetProjectInstructions(raw, "hi", []string{"codex"}); err == nil {
			t.Fatalf("SetProjectInstructions(%q) succeeded, want error", raw)
		}
		if len(statCalls) != 0 {
			t.Fatalf("SetProjectInstructions(%q) called os.Stat(%v)", raw, statCalls)
		}

		statCalls = nil
		if _, err := mgr.SetProjectSkill(raw, "demo", []string{"codex"}); err == nil {
			t.Fatalf("SetProjectSkill(%q) succeeded, want error", raw)
		}
		if len(statCalls) != 0 {
			t.Fatalf("SetProjectSkill(%q) called os.Stat(%v)", raw, statCalls)
		}

		statCalls = nil
		if _, err := mgr.SetProjectMCP(raw, "demo", []string{"codex"}); err == nil {
			t.Fatalf("SetProjectMCP(%q) succeeded, want error", raw)
		}
		if len(statCalls) != 0 {
			t.Fatalf("SetProjectMCP(%q) called os.Stat(%v)", raw, statCalls)
		}

		statCalls = nil
		if _, _, _, err := mgr.resolveSkillImportRoot(context.Background(), raw); err == nil {
			t.Fatalf("resolveSkillImportRoot(%q) succeeded, want error", raw)
		}
		if len(statCalls) != 0 {
			t.Fatalf("resolveSkillImportRoot(%q) called os.Stat(%v)", raw, statCalls)
		}
	}

	// Defense-in-depth: legacy library entry with UNC Dir must not trigger os.Stat during sync or removal.
	legacy := &Library{
		Projects: []*Project{
			{Dir: `\\192.0.2.1\legacy-share`},
		},
	}
	statCalls = nil
	res := SyncResult{}
	mgr.syncProject(legacy, legacy.Projects[0], &res)
	if len(statCalls) != 0 {
		t.Fatalf("syncProject called os.Stat(%v) on legacy UNC project", statCalls)
	}
	if len(res.Problems) != 1 {
		t.Fatalf("expected 1 problem for legacy UNC project, got %+v", res.Problems)
	}

	statCalls = nil
	if _, err := mgr.removeProject(legacy, `\\192.0.2.1\legacy-share`); err != nil {
		t.Fatalf("removeProject on legacy UNC project failed: %v", err)
	}
	if len(statCalls) != 0 {
		t.Fatalf("removeProject called os.Stat(%v) on legacy UNC project", statCalls)
	}
	if len(legacy.Projects) != 0 {
		t.Fatalf("expected legacy UNC project to be removed, remaining=%+v", legacy.Projects)
	}
}
