package server

import (
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/meow-club/clowder-ai-air/internal/storage"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

func TestWorktreePRProofAndRemoval(t *testing.T) {
	ctx := t.Context()
	repo := t.TempDir()
	mustRunGit(t, repo, "init", "-b", "main")
	mustRunGit(t, repo, "commit", "--allow-empty", "-m", "base")
	mustRunGit(t, repo, "remote", "add", "origin", "git@github.com:meow-club/clowder-ai-air.git")
	tree := filepath.Join(t.TempDir(), "squashed")
	mustRunGit(t, repo, "worktree", "add", "-b", "feature", tree)
	mustRunGit(t, tree, "commit", "--allow-empty", "-m", "feature")
	mustRunGit(t, repo, "commit", "--allow-empty", "-m", "squash")
	s := new(Server)
	views := s.inspectRepos(ctx, []store.Project{{Path: repo, ID: "project"}}, "topic")
	if len(views) != 1 || !views[0].GitHub {
		t.Fatal(views)
	}
	v := views[0]
	wt := v.Worktrees[0]
	key := v.prKey(wt)
	if key.Head == "" || wt.Removable {
		t.Fatal(wt)
	}
	raw, err := os.ReadFile("testdata/worktree_pr.json")
	if err != nil {
		t.Fatal(err)
	}
	// Captured from GitHub for #129. Substitute only the isolated repository's OIDs.
	sample := strings.NewReplacer("ab6c32a30b1537a1b982d8bfe12970737d8935b4", key.Head, "06abeaf23d40e826f86a007d78f5e54a2b51a4bc", v.Worktrees[1].Head).Replace(string(raw))
	for _, bad := range []string{
		strings.Replace(sample, "meow-club/", "other/", 1),
		strings.Replace(sample, "main", "release", 1),
		strings.Replace(sample, "true", "false", 1),
		strings.Replace(sample, "headRefOid", "otherOid", 1),
		strings.Replace(sample, v.Worktrees[1].Head, key.Head, 1),
		strings.Replace(sample, "{\"data\"", "{\"errors\":[{}],\"data\"", 1),
	} {
		if p, _ := decodeProofs(ctx, []byte(bad), []storage.PRKey{key}); len(p) != 0 {
			t.Fatal(p)
		}
	}
	unpublished := key
	unpublished.Head = strings.Repeat("1", 40)
	batch := strings.Replace(sample, `"c0":`, `"c1":null,"c0":`, 1)
	proofs, err := decodeProofs(ctx, []byte(batch), []storage.PRKey{key, unpublished})
	if len(proofs) != 1 {
		t.Fatal(err, proofs)
	}
	if err != nil || proofs[key].Number != 129 || !applyProof(ctx, v, &wt, key, proofs[key]) || !wt.Removable {
		t.Fatal(err, wt)
	}
	changed := v.Worktrees[0]
	changed.Head = v.Worktrees[1].Head
	if applyProof(ctx, v, &changed, key, proofs[key]) {
		t.Fatal("changed HEAD allowed")
	}
	var branch storage.BranchResult
	if err := removeWorktree(ctx, repo, "main", wt, &branch); err != nil || branch.BranchStatus != "deleted" {
		t.Fatal(err, branch)
	}
	if _, err := runGit(ctx, repo, "show-ref", "--verify", "refs/heads/feature"); err == nil {
		t.Fatal("feature survived")
	}
}

func TestWorktreeVerifyRemoteForbidden(t *testing.T) {
	r := httptest.NewRequest(http.MethodPost, "/api/v1/topics/t/worktrees/verify", nil)
	w := httptest.NewRecorder()
	new(Server).handleVerifyWorktrees(w, r)
	if w.Code != http.StatusForbidden {
		t.Fatal(w.Code)
	}
}

func TestWorktreeBranchMovedOrDetached(t *testing.T) {
	ctx := t.Context()
	repo := t.TempDir()
	mustRunGit(t, repo, "init", "-b", "main")
	mustRunGit(t, repo, "commit", "--allow-empty", "-m", "first")
	old, err := runGit(ctx, repo, "rev-parse", "HEAD")
	if err != nil {
		t.Fatal(err)
	}
	mustRunGit(t, repo, "commit", "--allow-empty", "-m", "later")
	mustRunGit(t, repo, "branch", "feature")
	w := worktreeEntryView{Head: strings.TrimSpace(string(old)), Branch: "feature"}
	var result storage.BranchResult
	finishBranch(ctx, repo, "main", w, &result)
	if result.BranchStatus != "kept" || result.BranchReason == "" {
		t.Fatal(result)
	}
	newHead, err := runGit(ctx, repo, "rev-parse", "HEAD")
	if err != nil {
		t.Fatal(err)
	}
	w.Detached = true
	w.Head = strings.TrimSpace(string(newHead))
	finishBranch(ctx, repo, "main", w, &storage.BranchResult{})
	if ref, err := runGit(ctx, repo, "rev-parse", "refs/heads/feature"); err != nil || string(ref) != string(newHead) {
		t.Fatal(string(ref), err)
	}
}
