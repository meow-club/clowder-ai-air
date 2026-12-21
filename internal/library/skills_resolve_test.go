package library

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/procutil"
)

func setupResolveTestManager(t *testing.T, createTargets ...string) (*Manager, string) {
	t.Helper()
	home := t.TempDir()
	libDir := filepath.Join(t.TempDir(), "library")
	for _, id := range createTargets {
		switch id {
		case "codex":
			_ = os.MkdirAll(filepath.Join(home, ".codex", "skills"), 0o755)
		case "claude":
			_ = os.MkdirAll(filepath.Join(home, ".claude", "skills"), 0o755)
		case "agy":
			_ = os.MkdirAll(filepath.Join(home, ".gemini", "antigravity-cli"), 0o755)
			_ = os.MkdirAll(filepath.Join(home, ".gemini", "config", "skills"), 0o755)
		case "antigravity":
			_ = os.MkdirAll(filepath.Join(home, ".gemini", "antigravity"), 0o755)
			_ = os.MkdirAll(filepath.Join(home, ".gemini", "config", "skills"), 0o755)
		}
	}
	return NewManager(libDir, Options{HomeDir: home, DisablePATH: true}), home
}

func seedLibrarySkill(t *testing.T, m *Manager, name, content string, agents []string, all bool) {
	t.Helper()
	dir := m.skillPath(name)
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "SKILL.md"), []byte(content), 0o644); err != nil {
		t.Fatal(err)
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	lib, _, err := m.loadLocked()
	if err != nil {
		t.Fatal(err)
	}
	lib.Skills = append(lib.Skills, Skill{
		Name:      name,
		Agents:    agents,
		AllAgents: all,
	})
	if err := m.saveLocked(lib); err != nil {
		t.Fatal(err)
	}
}

func seedUnmanagedSkill(t *testing.T, skillsDir, name, extraFile string) string {
	t.Helper()
	dst := filepath.Join(skillsDir, name)
	if err := os.MkdirAll(filepath.Join(dst, ".git"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dst, "SKILL.md"), []byte("user-"+name), 0o644); err != nil {
		t.Fatal(err)
	}
	if extraFile != "" {
		if err := os.WriteFile(filepath.Join(dst, extraFile), []byte("secret"), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.WriteFile(filepath.Join(dst, ".git", "HEAD"), []byte("ref: refs/heads/main\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	return dst
}

func TestResolveSkillConflictsTakeoverBatchAndDedup(t *testing.T) {
	m, home := setupResolveTestManager(t, "codex", "claude")
	codexSkills := filepath.Join(home, ".codex", "skills")
	claudeSkills := filepath.Join(home, ".claude", "skills")

	var items []SkillConflictItem
	for i := 0; i < 50; i++ {
		name := fmt.Sprintf("skill-%02d", i)
		seedLibrarySkill(t, m, name, fmt.Sprintf("---\nname: %s\n---\nlib\n", name), []string{"codex", "claude"}, false)
		seedUnmanagedSkill(t, codexSkills, name, ".hidden")
		if i%2 == 0 {
			seedUnmanagedSkill(t, claudeSkills, name, "")
			items = append(items, SkillConflictItem{Name: name, Agents: []string{"claude"}})
		}
		items = append(items,
			SkillConflictItem{Name: name, Agents: []string{"codex"}},
			SkillConflictItem{Name: name, Agents: []string{"codex"}}, // duplicate
		)
	}
	items = append(items, SkillConflictItem{Name: "skill-00", Agents: []string{"gemini"}}) // uninstalled -> skipped

	// Verify read-only listing does not run sync.
	listed, err := m.ListUnmanagedSkillConflicts()
	if err != nil {
		t.Fatalf("ListUnmanagedSkillConflicts: %v", err)
	}
	if len(listed) != 75 {
		t.Fatalf("expected 75 conflicts, got %d", len(listed))
	}

	backups, results, res, err := m.ResolveSkillConflicts(SkillResolveActionTakeover, items)
	if err != nil {
		t.Fatalf("ResolveSkillConflicts takeover: %v", err)
	}
	if len(backups) != 75 {
		t.Fatalf("expected 75 backups, got %d", len(backups))
	}
	if len(res.Problems) != 0 {
		t.Fatalf("expected 0 sync problems, got %+v", res.Problems)
	}
	// Check single batch backup root directory.
	roots := map[string]bool{}
	for _, b := range backups {
		roots[filepath.Dir(filepath.Dir(filepath.Dir(b.Path)))] = true
	}
	if len(roots) != 1 {
		t.Fatalf("expected single backup root for batch, got %v", roots)
	}
	// Check hidden and .git files preserved in backup.
	sampleBackup := backups[0].Path
	if _, err := os.Stat(filepath.Join(sampleBackup, "content", ".git", "HEAD")); err != nil {
		t.Fatalf("expected .git/HEAD preserved in backup: %v", err)
	}
	var skipped int
	for _, r := range results {
		if r.Status == SkillResolveStatusSkipped {
			skipped++
		}
	}
	if skipped != 1 {
		t.Fatalf("expected 1 skipped item (uninstalled gemini), got %d", skipped)
	}

	// Re-running on resolved conflicts should skip cleanly.
	_, results2, _, err := m.ResolveSkillConflicts(SkillResolveActionTakeover, []SkillConflictItem{{Name: "skill-00", Agents: []string{"codex"}}})
	if err != nil {
		t.Fatalf("re-resolve: %v", err)
	}
	if len(results2) != 1 || results2[0].Status != SkillResolveStatusSkipped {
		t.Fatalf("expected skipped on already managed conflict, got %+v", results2)
	}
}

func TestResolveSkillConflictsStopSameAsAndAllAgents(t *testing.T) {
	// Only agy is installed; antigravity is NOT installed, but shares SameAs twin.
	m, home := setupResolveTestManager(t, "agy", "codex", "claude")
	agySkills := filepath.Join(home, ".gemini", "config", "skills")
	codexSkills := filepath.Join(home, ".codex", "skills")

	seedLibrarySkill(t, m, "alpha", "lib", nil, true)
	seedLibrarySkill(t, m, "beta", "lib", []string{"agy", "antigravity", "claude"}, false)
	seedUnmanagedSkill(t, agySkills, "alpha", "")
	seedUnmanagedSkill(t, codexSkills, "alpha", "")
	seedUnmanagedSkill(t, agySkills, "beta", "")

	// Stop alpha for both agy and codex in the same batch (in-memory accumulation).
	// Stop beta for agy -> must also remove twin "antigravity".
	_, results, _, err := m.ResolveSkillConflicts(SkillResolveActionStop, []SkillConflictItem{
		{Name: "alpha", Agents: []string{"agy"}},
		{Name: "alpha", Agents: []string{"codex"}},
		{Name: "beta", Agents: []string{"agy"}},
	})
	if err != nil {
		t.Fatalf("ResolveSkillConflicts stop: %v", err)
	}
	for _, r := range results {
		if r.Status != SkillResolveStatusOK {
			t.Fatalf("expected ok result, got %+v", r)
		}
	}
	if !slices.Equal(results[0].Agents, []string{"agy", "antigravity"}) {
		t.Fatalf("expected effective twin agents [agy antigravity], got %v", results[0].Agents)
	}

	view, err := m.View()
	if err != nil {
		t.Fatalf("View: %v", err)
	}
	byName := map[string]SkillView{}
	for _, sk := range view.Skills {
		byName[sk.Name] = sk
	}
	alpha := byName["alpha"]
	if alpha.AllAgents {
		t.Fatalf("alpha should switch from allAgents to fixed")
	}
	if !slices.Equal(alpha.Agents, []string{"claude"}) {
		t.Fatalf("expected alpha agents [claude], got %v", alpha.Agents)
	}
	beta := byName["beta"]
	if !slices.Equal(beta.Agents, []string{"claude"}) {
		t.Fatalf("expected beta twin antigravity removed leaving [claude], got %v", beta.Agents)
	}
	// Original local unmanaged directory must remain untouched.
	if _, err := os.Stat(filepath.Join(agySkills, "alpha", "SKILL.md")); err != nil {
		t.Fatalf("expected local alpha dir preserved: %v", err)
	}
}

func TestResolveSkillConflictsJunctionTargetPreserved(t *testing.T) {
	m, home := setupResolveTestManager(t, "codex")
	codexSkills := filepath.Join(home, ".codex", "skills")
	extTarget := filepath.Join(t.TempDir(), "external-skill")
	if err := os.MkdirAll(extTarget, 0o755); err != nil {
		t.Fatal(err)
	}
	extMarker := filepath.Join(extTarget, "keep-me.txt")
	if err := os.WriteFile(extMarker, []byte("intact"), 0o644); err != nil {
		t.Fatal(err)
	}

	seedLibrarySkill(t, m, "linked-skill", "lib-ver", []string{"codex"}, false)
	dst := filepath.Join(codexSkills, "linked-skill")
	if err := procutil.LinkDir(extTarget, dst); err != nil {
		t.Fatalf("LinkDir failed: %v", err)
	}

	backups, results, _, err := m.ResolveSkillConflicts(SkillResolveActionTakeover, []SkillConflictItem{
		{Name: "linked-skill", Agents: []string{"codex"}},
	})
	if err != nil {
		t.Fatalf("takeover junction: %v", err)
	}
	if len(results) != 1 || results[0].Status != SkillResolveStatusOK {
		t.Fatalf("expected ok, got %+v", results)
	}
	if len(backups) != 1 {
		t.Fatalf("expected 1 backup, got %d", len(backups))
	}
	if b, err := os.ReadFile(filepath.Join(backups[0].Path, skillBackupLinkFile)); err != nil || strings.TrimSpace(string(b)) == "" {
		t.Fatalf("expected link-target.txt in backup: err=%v body=%q", err, string(b))
	}
	if _, err := os.Stat(extMarker); err != nil {
		t.Fatalf("external junction target file must remain intact: %v", err)
	}
}

func TestResolveSkillConflictsWindowsLinkFallbackAndSwitchBack(t *testing.T) {
	origLink := linkSkillDirFn
	defer func() { linkSkillDirFn = origLink }()

	// Simulate Windows environment where symlink/junction creation fails.
	linkSkillDirFn = func(_, _ string) error {
		return errors.New("link unavailable (simulated)")
	}

	for _, count := range []int{50, 200} {
		t.Run(fmt.Sprintf("%d-skills", count), func(t *testing.T) {
			m, home := setupResolveTestManager(t, "codex")
			codexSkills := filepath.Join(home, ".codex", "skills")
			items := make([]SkillConflictItem, 0, count)
			for i := 0; i < count; i++ {
				name := fmt.Sprintf("bench-%03d", i)
				seedLibrarySkill(t, m, name, fmt.Sprintf("v1-%d", i), []string{"codex"}, false)
				seedUnmanagedSkill(t, codexSkills, name, "")
				items = append(items, SkillConflictItem{Name: name, Agents: []string{"codex"}})
			}

			start := time.Now()
			backups, _, res, err := m.ResolveSkillConflicts(SkillResolveActionTakeover, items)
			elapsed := time.Since(start)
			if err != nil {
				t.Fatalf("takeover %d skills: %v", count, err)
			}
			if len(backups) != count || len(res.Problems) != 0 {
				t.Fatalf("unexpected backups=%d problems=%d", len(backups), len(res.Problems))
			}

			// Re-sync in link mode while link is still failing: must reuse managed copies (0 changes).
			syncStart := time.Now()
			res2, err := m.Sync()
			syncElapsed := time.Since(syncStart)
			if err != nil {
				t.Fatalf("re-sync: %v", err)
			}
			if res2.Changed != 0 {
				t.Fatalf("expected 0 recopies when hash matches in link fallback mode, got %d", res2.Changed)
			}
			t.Logf("count=%d takeover=%s resync_noop=%s", count, elapsed, syncElapsed)

			// Update source content on one skill -> must copy updated content.
			updatedName := "bench-000"
			if err := os.WriteFile(filepath.Join(m.skillPath(updatedName), "SKILL.md"), []byte("v2-updated"), 0o644); err != nil {
				t.Fatal(err)
			}
			res3, err := m.Sync()
			if err != nil {
				t.Fatalf("sync after update: %v", err)
			}
			if res3.Changed != 1 {
				t.Fatalf("expected exactly 1 changed skill after content update, got %d", res3.Changed)
			}
			got, _ := os.ReadFile(filepath.Join(codexSkills, updatedName, "SKILL.md"))
			if string(got) != "v2-updated" {
				t.Fatalf("expected updated content, got %q", string(got))
			}

			// Restore link capability -> sync must switch managed copy back to link/junction!
			linkSkillDirFn = origLink
			res4, err := m.Sync()
			if err != nil {
				t.Fatalf("sync after link restored: %v", err)
			}
			if res4.Changed != count {
				t.Fatalf("expected %d skills switched back to links, got %d", count, res4.Changed)
			}
			if _, isLink := procutil.ReadLink(filepath.Join(codexSkills, updatedName)); !isLink {
				t.Fatalf("expected %s to switch back to link/junction", updatedName)
			}
			// Reset to failing for next subtest iteration.
			linkSkillDirFn = func(_, _ string) error {
				return errors.New("link unavailable (simulated)")
			}
		})
	}
}

func TestResolveSkillConflictsBadRequest(t *testing.T) {
	m, _ := setupResolveTestManager(t, "codex")
	if _, _, _, err := m.ResolveSkillConflicts("invalid", []SkillConflictItem{{Name: "a", Agents: []string{"codex"}}}); err == nil {
		t.Fatal("expected error for invalid action")
	}
	if _, _, _, err := m.ResolveSkillConflicts(SkillResolveActionTakeover, nil); err == nil {
		t.Fatal("expected error for empty items")
	}
	if _, _, _, err := m.ResolveSkillConflicts(SkillResolveActionStop, []SkillConflictItem{{Name: "../bad", Agents: []string{"codex"}}}); err == nil {
		t.Fatal("expected error for invalid skill name")
	}
}
