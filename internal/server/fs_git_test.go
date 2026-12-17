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
	"strings"
	"testing"

	"github.com/meow-club/clowder-ai-air/internal/engine"
	"github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

func setupTopicServerWithRepo(t *testing.T, repoDir string) (*httptest.Server, store.Topic, func()) {
	t.Helper()
	st, err := store.Open(filepath.Join(t.TempDir(), "test.db"))
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	reg := runtime.NewDefaultRegistry()
	eng := engine.New(st, reg)
	srv := New(st, eng, reg)
	ts := httptest.NewServer(srv.ownerHandler())

	proj, err := st.EnsureProject(context.Background(), filepath.Base(repoDir), repoDir)
	if err != nil {
		t.Fatalf("ensure project: %v", err)
	}
	tp, err := st.CreateTopic(context.Background(), store.Topic{Title: "FS Git Test"}, []string{proj.ID})
	if err != nil {
		t.Fatalf("create topic: %v", err)
	}
	cleanup := func() {
		ts.Close()
		_ = srv.Close()
		_ = st.Close()
	}
	return ts, tp, cleanup
}

func TestHTTPTopicFSCreateAndSearch(t *testing.T) {
	root := t.TempDir()
	outside := t.TempDir()
	if err := os.MkdirAll(filepath.Join(root, ".github", "workflows"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(root, "internal", "server"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, ".gitignore"), []byte("bin/\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, ".github", "workflows", "ci.yml"), []byte("name: ci\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, "internal", "server", "handler.go"), []byte("package server\n"), 0o644); err != nil {
		t.Fatal(err)
	}

	ts, tp, cleanup := setupTopicServerWithRepo(t, root)
	defer cleanup()

	// 1. Create folder & file inside root.
	createReq := func(payload map[string]any) *http.Response {
		b, _ := json.Marshal(payload)
		resp, err := http.Post(ts.URL+"/api/v1/topics/"+tp.ID+"/fs/create", "application/json", bytes.NewReader(b))
		if err != nil {
			t.Fatalf("post fs/create: %v", err)
		}
		return resp
	}

	r1 := createReq(map[string]any{"parentPath": root, "name": "docs", "isDir": true})
	if r1.StatusCode != http.StatusCreated {
		t.Fatalf("expected 201 for dir create, got %d", r1.StatusCode)
	}
	_ = r1.Body.Close()

	r2 := createReq(map[string]any{"parentPath": filepath.Join(root, "docs"), "name": "notes.md", "isDir": false})
	if r2.StatusCode != http.StatusCreated {
		t.Fatalf("expected 201 for file create, got %d", r2.StatusCode)
	}
	_ = r2.Body.Close()

	// Duplicate returns 409.
	rDup := createReq(map[string]any{"parentPath": filepath.Join(root, "docs"), "name": "notes.md", "isDir": false})
	if rDup.StatusCode != http.StatusConflict {
		t.Fatalf("expected 409 for duplicate create, got %d", rDup.StatusCode)
	}
	_ = rDup.Body.Close()

	// Traversal & outside root rejected.
	rTrav := createReq(map[string]any{"parentPath": root, "name": "../escape.txt", "isDir": false})
	if rTrav.StatusCode != http.StatusBadRequest {
		t.Fatalf("expected 400 for traversal, got %d", rTrav.StatusCode)
	}
	_ = rTrav.Body.Close()

	rOut := createReq(map[string]any{"parentPath": outside, "name": "nope.txt", "isDir": false})
	if rOut.StatusCode != http.StatusForbidden {
		t.Fatalf("expected 403 for outside root, got %d", rOut.StatusCode)
	}
	_ = rOut.Body.Close()

	// 2. Search without hidden skips dotfiles; search with hidden=1 finds them.
	sResp, err := http.Get(ts.URL + "/api/v1/topics/" + tp.ID + "/fs/search?q=ci")
	if err != nil || sResp.StatusCode != http.StatusOK {
		t.Fatalf("search failed: err=%v status=%v", err, sResp.StatusCode)
	}
	var sOut struct {
		Results []fsSearchHit `json:"results"`
	}
	_ = json.NewDecoder(sResp.Body).Decode(&sOut)
	_ = sResp.Body.Close()
	if len(sOut.Results) != 0 {
		t.Fatalf("expected 0 results for hidden ci.yml when hidden=0, got %+v", sOut.Results)
	}

	sRespHidden, err := http.Get(ts.URL + "/api/v1/topics/" + tp.ID + "/fs/search?q=ci&hidden=1")
	if err != nil || sRespHidden.StatusCode != http.StatusOK {
		t.Fatalf("hidden search failed: err=%v status=%v", err, sRespHidden.StatusCode)
	}
	var sOutHidden struct {
		Results []fsSearchHit `json:"results"`
	}
	_ = json.NewDecoder(sRespHidden.Body).Decode(&sOutHidden)
	_ = sRespHidden.Body.Close()
	if len(sOutHidden.Results) != 1 || sOutHidden.Results[0].RelPath != ".github/workflows/ci.yml" {
		t.Fatalf("expected .github/workflows/ci.yml hit, got %+v", sOutHidden.Results)
	}

	// Normal nested search finds handler.go.
	sHandler, err := http.Get(ts.URL + "/api/v1/topics/" + tp.ID + "/fs/search?q=handler")
	if err != nil || sHandler.StatusCode != http.StatusOK {
		t.Fatalf("handler search failed: err=%v status=%v", err, sHandler.StatusCode)
	}
	var sHandlerOut struct {
		Results []fsSearchHit `json:"results"`
	}
	_ = json.NewDecoder(sHandler.Body).Decode(&sHandlerOut)
	_ = sHandler.Body.Close()
	if len(sHandlerOut.Results) != 1 || sHandlerOut.Results[0].RelPath != "internal/server/handler.go" {
		t.Fatalf("expected handler.go hit, got %+v", sHandlerOut.Results)
	}
}

func TestHTTPTopicGitStatusAndDiff(t *testing.T) {
	if _, err := exec.LookPath("git"); err != nil {
		t.Skip("git not installed")
	}

	repo := t.TempDir()
	run := func(args ...string) {
		t.Helper()
		cmd := exec.Command("git", append([]string{"-C", repo}, args...)...)
		cmd.Env = append(os.Environ(),
			"GIT_AUTHOR_NAME=Test",
			"GIT_AUTHOR_EMAIL=test@example.com",
			"GIT_COMMITTER_NAME=Test",
			"GIT_COMMITTER_EMAIL=test@example.com",
		)
		if out, err := cmd.CombinedOutput(); err != nil {
			t.Fatalf("git %v failed: %v\n%s", args, err, string(out))
		}
	}

	run("init", "-b", "main")
	if err := os.WriteFile(filepath.Join(repo, "README.md"), []byte("# Hello\nline2\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	run("add", "README.md")
	run("commit", "-m", "init")

	// Modify tracked file + add untracked file.
	if err := os.WriteFile(filepath.Join(repo, "README.md"), []byte("# Hello\nline2\nline3\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(repo, "new_notes.md"), []byte("alpha\nbeta\n"), 0o644); err != nil {
		t.Fatal(err)
	}

	ts, tp, cleanup := setupTopicServerWithRepo(t, repo)
	defer cleanup()

	resp, err := http.Get(ts.URL + "/api/v1/topics/" + tp.ID + "/git/status")
	if err != nil || resp.StatusCode != http.StatusOK {
		t.Fatalf("git status failed: err=%v status=%v", err, resp.StatusCode)
	}
	var statusOut struct {
		Repos []gitRepoStatus `json:"repos"`
	}
	_ = json.NewDecoder(resp.Body).Decode(&statusOut)
	_ = resp.Body.Close()
	if len(statusOut.Repos) != 1 || !statusOut.Repos[0].IsGitRepo || statusOut.Repos[0].Branch != "main" {
		t.Fatalf("unexpected repo status: %+v", statusOut.Repos)
	}
	if len(statusOut.Repos[0].Files) != 2 {
		t.Fatalf("expected 2 changed files, got %+v", statusOut.Repos[0].Files)
	}

	// Fetch tracked diff.
	diffResp, err := http.Get(ts.URL + "/api/v1/topics/" + tp.ID + "/git/diff?repo=" + url.QueryEscape(repo) + "&path=README.md")
	if err != nil || diffResp.StatusCode != http.StatusOK {
		t.Fatalf("git diff failed: err=%v status=%v", err, diffResp.StatusCode)
	}
	var diffOut struct {
		Diff string `json:"diff"`
	}
	_ = json.NewDecoder(diffResp.Body).Decode(&diffOut)
	_ = diffResp.Body.Close()
	if !strings.Contains(diffOut.Diff, "+line3") {
		t.Fatalf("expected +line3 in diff, got:\n%s", diffOut.Diff)
	}

	// Fetch untracked diff.
	uResp, err := http.Get(ts.URL + "/api/v1/topics/" + tp.ID + "/git/diff?repo=" + url.QueryEscape(repo) + "&path=new_notes.md")
	if err != nil || uResp.StatusCode != http.StatusOK {
		t.Fatalf("untracked diff failed: err=%v status=%v", err, uResp.StatusCode)
	}
	var uOut struct {
		Diff      string `json:"diff"`
		Untracked bool   `json:"untracked"`
	}
	_ = json.NewDecoder(uResp.Body).Decode(&uOut)
	_ = uResp.Body.Close()
	if !uOut.Untracked || !strings.Contains(uOut.Diff, "+alpha") {
		t.Fatalf("expected untracked diff with +alpha, got %+v", uOut)
	}

	// Traversal rejected.
	badDiff, err := http.Get(ts.URL + "/api/v1/topics/" + tp.ID + "/git/diff?repo=" + url.QueryEscape(repo) + "&path=../secret")
	if err != nil || badDiff.StatusCode != http.StatusBadRequest {
		t.Fatalf("expected 400 on traversal diff, got err=%v status=%v", err, badDiff.StatusCode)
	}
	_ = badDiff.Body.Close()
}
