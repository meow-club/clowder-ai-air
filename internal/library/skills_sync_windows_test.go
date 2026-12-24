package library

import (
	"context"
	"os"
	"path/filepath"
	"slices"
	"testing"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/procutil"
)

func TestCopyHashWindowsJunction(t *testing.T) {
	m, _ := setupTestEnv(t)
	root, target := t.TempDir(), t.TempDir()
	link := filepath.Join(root, "nested")
	if err := procutil.CreateWindowsJunction(target, link); err != nil {
		t.Fatal(err)
	}
	file := filepath.Join(target, "script")
	past := time.Now().Add(-time.Hour)
	write := func(body string) string {
		t.Helper()
		if err := os.WriteFile(file, []byte(body), 0644); err != nil {
			t.Fatal(err)
		}
		if err := os.Chtimes(file, past, past); err != nil {
			t.Fatal(err)
		}
		h, e := m.copyHash(root)
		if e != nil {
			t.Fatal(e)
		}
		return h
	}
	first := write("one")
	if write("two") == first {
		t.Fatal("junction content change missed")
	}
	dst := t.TempDir()
	if err := copyDirContents(root, dst); err != nil {
		t.Fatal(err)
	}
	if b, e := os.ReadFile(filepath.Join(dst, "nested", "script")); e != nil || string(b) != "two" {
		t.Fatal(string(b), e)
	}
	if err := os.RemoveAll(target); err != nil {
		t.Fatal(err)
	}
	if h, e := m.copyHash(root); e == nil || h != "" {
		t.Fatal("broken junction", h, e)
	}
	if err := procutil.Remove(link); err != nil {
		t.Fatal(err)
	}
	if err := procutil.CreateWindowsJunction(root, link); err != nil {
		t.Fatal(err)
	}
	defer procutil.Remove(link)
	if err := copyDirContents(root, t.TempDir()); err == nil {
		t.Fatal("copied cyclic junction")
	}
	if h, e := m.copyHash(root); e == nil || h != "" {
		t.Fatal("cyclic junction", h, e)
	}
}

func TestRetryLockedSkillRemoval(t *testing.T) {
	m, home := setupTestEnv(t)
	src := filepath.Join(t.TempDir(), "demo")
	writeTestSkillDir(t, src, "---\nname: demo\ndescription: demo\n---\n", nil)
	if _, err := m.SetSkillMode("copy"); err != nil {
		t.Fatal(err)
	}
	if _, _, err := m.ImportSkills(context.Background(), src, []string{"claude"}, false); err != nil {
		t.Fatal(err)
	}
	dst := filepath.Join(home, ".claude", "skills", "demo")
	f, err := os.Open(filepath.Join(dst, "SKILL.md"))
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()
	r, err := m.SetSkillAgents("demo", nil, false)
	if err != nil || len(r.Problems) != 1 || !slices.Contains(r.Problems[0].Agents, "claude") || r.Problems[0].Item != "demo" {
		t.Fatal(err, r.Problems)
	}
	check := func(want bool) {
		t.Helper()
		lib, _, e := m.loadLocked()
		if e != nil {
			t.Fatal(e)
		}
		if slices.Contains(lib.Applied["claude"].Skills, "demo") != want {
			t.Fatal(lib.Applied["claude"])
		}
	}
	check(true)
	if err := f.Close(); err != nil {
		t.Fatal(err)
	}
	r, err = m.Sync()
	if err != nil || len(r.Problems) != 0 {
		t.Fatal(err, r.Problems)
	}
	check(false)
	if _, err := os.Stat(dst); !os.IsNotExist(err) {
		t.Fatal("residue", err)
	}
}
