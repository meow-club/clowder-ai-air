package server

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	goruntime "runtime"
	"testing"

	"github.com/meow-club/clowder-ai-air/internal/engine"
	"github.com/meow-club/clowder-ai-air/internal/procutil"
	"github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

func mustRunGit(t *testing.T, dir string, args ...string) {
	t.Helper()
	cmd := exec.Command("git", append([]string{"-C", dir}, args...)...)
	cmd.Env = append(os.Environ(),
		"GIT_AUTHOR_NAME=Tester",
		"GIT_AUTHOR_EMAIL=tester@example.com",
		"GIT_COMMITTER_NAME=Tester",
		"GIT_COMMITTER_EMAIL=tester@example.com",
	)
	out, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("git %v in %s failed: %v\n%s", args, dir, err, string(out))
	}
}

func TestTopicWorktreesDiscoveryAttributionAndRemove(t *testing.T) {
	base := t.TempDir()
	mainRepo := filepath.Join(base, "demo-repo")
	if err := os.MkdirAll(mainRepo, 0o755); err != nil {
		t.Fatal(err)
	}
	mustRunGit(t, mainRepo, "init", "-b", "main")
	if err := os.WriteFile(filepath.Join(mainRepo, "README.md"), []byte("hello\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	mustRunGit(t, mainRepo, "add", "README.md")
	mustRunGit(t, mainRepo, "commit", "-m", "initial")

	// 1. Clean merged worktree (points to main HEAD, no edits -> removable)
	wtMerged := filepath.Join(base, "demo-repo-merged")
	mustRunGit(t, mainRepo, "worktree", "add", wtMerged, "-b", "fix/already-merged", "main")

	// 2. Unmerged worktree with a new commit (pending -> not removable)
	wtPending := filepath.Join(base, "demo-repo-pending")
	mustRunGit(t, mainRepo, "worktree", "add", wtPending, "-b", "feat/worktree-panel", "main")
	pendingFile := filepath.Join(wtPending, "panel.txt")
	if err := os.WriteFile(pendingFile, []byte("new feature\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	mustRunGit(t, wtPending, "add", "panel.txt")
	mustRunGit(t, wtPending, "commit", "-m", "add panel")

	// 3. Dirty worktree (same commit as main, uncommitted change -> pending, not removable)
	wtDirty := filepath.Join(base, "demo-repo-dirty")
	mustRunGit(t, mainRepo, "worktree", "add", wtDirty, "-b", "feat/dirty-wip", "main")
	if err := os.WriteFile(filepath.Join(wtDirty, "draft.txt"), []byte("wip\n"), 0o644); err != nil {
		t.Fatal(err)
	}

	st, err := store.Open(":memory:")
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()

	ctx := context.Background()
	ag, err := st.CreateAgent(ctx, store.Agent{
		ID:          "claude",
		Name:        "claude",
		DisplayName: "Claude",
		Adapter:     "claude",
		Available:   true,
	})
	if err != nil {
		t.Fatal(err)
	}
	proj, err := st.EnsureProject(ctx, "demo-repo", mainRepo)
	if err != nil {
		t.Fatal(err)
	}
	tp, err := st.CreateTopic(ctx, store.Topic{Title: "Worktree 面板开发"}, []string{proj.ID})
	if err != nil {
		t.Fatal(err)
	}

	// Persist an agent message with a tool_use touching pendingFile to verify automatic attribution.
	toolInputJSON, _ := json.Marshal(map[string]string{"file_path": pendingFile})
	_, err = st.CreateMessage(ctx, store.Message{
		TopicID:    tp.ID,
		SenderType: store.SenderAgent,
		AgentID:    ag.ID,
		Content:    "已在 feat/worktree-panel 完成更新",
		Status:     store.StatusComplete,
		ToolEvents: []store.ToolEvent{{
			ID:       "tu-1",
			Type:     "tool_use",
			ToolName: "Edit",
			Input:    string(toolInputJSON),
			Status:   "ok",
		}},
	})
	if err != nil {
		t.Fatal(err)
	}

	reg := runtime.NewDefaultRegistry()
	eng := engine.New(st, reg)
	srv := New(st, eng, reg)
	defer srv.Close()
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	// GET /api/v1/topics/{id}/worktrees
	resp, err := http.Get(ts.URL + "/api/v1/topics/" + tp.ID + "/worktrees")
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("expected 200, got %d", resp.StatusCode)
	}
	var payload struct {
		Repos []projectWorktreesView `json:"repos"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&payload); err != nil {
		t.Fatal(err)
	}
	if len(payload.Repos) != 1 || !payload.Repos[0].IsGitRepo {
		t.Fatalf("unexpected repos payload: %+v", payload.Repos)
	}
	wts := payload.Repos[0].Worktrees
	if len(wts) != 4 {
		t.Fatalf("expected 4 worktrees (3 derived + 1 main), got %d: %+v", len(wts), wts)
	}

	byBranch := map[string]worktreeEntryView{}
	for _, w := range wts {
		byBranch[w.Branch] = w
	}

	if !byBranch["main"].IsMain || byBranch["main"].Lifecycle != "main" || byBranch["main"].Removable {
		t.Fatalf("unexpected main worktree: %+v", byBranch["main"])
	}
	if byBranch["fix/already-merged"].Lifecycle != "merged" || !byBranch["fix/already-merged"].Removable {
		t.Fatalf("expected merged worktree to be removable: %+v", byBranch["fix/already-merged"])
	}
	if byBranch["feat/dirty-wip"].Lifecycle != "dirty" || byBranch["feat/dirty-wip"].Removable {
		t.Fatalf("expected dirty worktree to be pending and non-removable: %+v", byBranch["feat/dirty-wip"])
	}
	pendingWT := byBranch["feat/worktree-panel"]
	if pendingWT.Lifecycle != "unmerged" || pendingWT.Removable {
		t.Fatalf("expected unmerged worktree pending: %+v", pendingWT)
	}
	if pendingWT.TopicID != tp.ID || !pendingWT.IsCurrentTopic || len(pendingWT.Agents) != 1 || pendingWT.Agents[0].AgentID != "claude" {
		t.Fatalf("expected automatic topic+agent attribution on feat/worktree-panel, got: %+v", pendingWT)
	}

	// Verify file preview inside linked worktree is permitted.
	fileResp, err := http.Get(ts.URL + "/api/v1/topics/" + tp.ID + "/file?path=" + url.QueryEscape(pendingFile))
	if err != nil {
		t.Fatal(err)
	}
	fileResp.Body.Close()
	if fileResp.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 previewing worktree file, got %d", fileResp.StatusCode)
	}

	alias := filepath.Join(t.TempDir(), "repo-alias")
	if err := os.Symlink(mainRepo, alias); err != nil {
		if goruntime.GOOS != "windows" {
			t.Fatal(err)
		}
		if out, err := procutil.Command("cmd", "/c", "mklink", "/J", alias, mainRepo).CombinedOutput(); err != nil {
			t.Fatal(string(out), err)
		}
	}
	// Attempt to remove main, dirty, and merged in one call: only merged should be removed!
	reqBody, _ := json.Marshal(map[string]any{
		"projectId": proj.ID,
		"paths":     []string{alias, wtDirty, wtMerged},
	})
	rmResp, err := http.Post(ts.URL+"/api/v1/topics/"+tp.ID+"/worktrees/remove", "application/json", bytes.NewReader(reqBody))
	if err != nil {
		t.Fatal(err)
	}
	defer rmResp.Body.Close()
	if rmResp.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 from remove, got %d", rmResp.StatusCode)
	}
	var rmPayload struct {
		Removed []string `json:"removed"`
		Failed  []struct {
			Path  string `json:"path"`
			Error string `json:"error"`
		} `json:"failed"`
		Repos []projectWorktreesView `json:"repos"`
	}
	if err := json.NewDecoder(rmResp.Body).Decode(&rmPayload); err != nil {
		t.Fatal(err)
	}
	if len(rmPayload.Removed) != 1 || canonicalPath(rmPayload.Removed[0]) != canonicalPath(wtMerged) {
		t.Fatalf("expected only merged worktree removed, got removed=%v failed=%+v", rmPayload.Removed, rmPayload.Failed)
	}
	if len(rmPayload.Failed) != 2 {
		t.Fatalf("expected 2 failures (main + dirty), got %+v", rmPayload.Failed)
	}
	if _, statErr := os.Stat(wtMerged); !os.IsNotExist(statErr) {
		t.Fatalf("expected removed worktree dir to be gone, stat err=%v", statErr)
	}
	if len(rmPayload.Repos) != 1 || len(rmPayload.Repos[0].Worktrees) != 3 {
		t.Fatalf("expected 3 remaining worktrees after removal, got %+v", rmPayload.Repos)
	}
}

func TestParentRepoDiscoveryAndAccess(t *testing.T) {
	base := t.TempDir()
	for _, name := range []string{"one", "two"} {
		mustRunGit(t, base, "init", "-b", "main", name)
		mustRunGit(t, filepath.Join(base, name), "commit", "--allow-empty", "-m", "start")
	}
	one := filepath.Join(base, "one")
	outside := filepath.Join(t.TempDir(), "external")
	for _, path := range []string{outside, filepath.Join(base, "inside")} {
		mustRunGit(t, one, "worktree", "add", "--detach", path)
	}
	projects := []store.Project{{ID: "parent", Path: base}}
	s := new(Server)
	if roots := s.topicWorktreeRoots(t.Context(), store.Topic{Projects: projects}); len(roots) != 0 {
		t.Fatal(roots)
	}
	views := s.inspectRepos(t.Context(), projects, "topic")
	if len(views) != 2 || len(views[0].Worktrees) != 3 {
		t.Fatal(views)
	}
	for _, w := range views[0].Worktrees {
		if w.Browsable == (canonicalPath(w.Path) == canonicalPath(outside)) {
			t.Fatal(w)
		}
	}
	projects = append(projects, store.Project{ID: "exact", Path: one})
	if repos, err := discoverRepos(t.Context(), projects); err != nil || len(repos) != 2 || repos[0].project.ID != "exact" {
		t.Fatal(repos)
	}
}

func TestRepoDiscoveryIsolatesFailures(t *testing.T) {
	base := t.TempDir()
	projects := []store.Project{{Path: base}}
	if repos, err := discoverRepos(t.Context(), projects); err != nil || len(repos) != 0 {
		t.Fatal(repos, err)
	}
	mustRunGit(t, base, "init", "-b", "main", "valid")
	broken := filepath.Join(base, "broken")
	if err := os.Mkdir(broken, 0755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(broken, ".git"), []byte("gitdir: missing"), 0600); err != nil {
		t.Fatal(err)
	}
	if repos, err := discoverRepos(t.Context(), projects); err == nil || len(repos) != 1 || filepath.Base(repos[0].path) != "valid" {
		t.Fatal(repos, err)
	}
}

func TestWorktreeContainerVisibility(t *testing.T) {
	parent := t.TempDir()
	dir := filepath.Join(parent, "worktrees")
	if err := os.MkdirAll(filepath.Join(dir, "left"), 0755); err != nil {
		t.Fatal(err)
	}
	projects := []store.Project{{ID: "parent", Path: parent}}
	check := func(n int) {
		t.Helper()
		repos, err := discoverRepos(t.Context(), projects)
		if err != nil {
			t.Fatal(err)
		}
		items := untrackedEntries(repos)
		if len(items) != n || n > 0 && items[0].Name != "left" {
			t.Fatal(items)
		}
	}
	check(0)
	repo := filepath.Join(parent, "repo")
	mustRunGit(t, parent, "init", "-b", "main", repo)
	mustRunGit(t, repo, "commit", "--allow-empty", "-m", "base")
	mustRunGit(t, repo, "worktree", "add", "-b", "feature", filepath.Join(dir, "registered"))
	projects = append(projects, store.Project{ID: "exact", Path: repo})
	check(1)
	mustRunGit(t, parent, "init", "-b", "main", dir)
	check(0)
}
