package server

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"net/http"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/procutil"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

const (
	maxSearchVisitedPerRepo = 8000
	maxSearchResults        = 80
	maxGitDiffBytes         = 256 * 1024
	gitCmdTimeout           = 5 * time.Second
)

type fsSearchHit struct {
	RepoID   string `json:"repoId"`
	RepoName string `json:"repoName"`
	Name     string `json:"name"`
	Path     string `json:"path"`
	RelPath  string `json:"relPath"`
	IsDir    bool   `json:"isDir"`
	Hidden   bool   `json:"hidden,omitempty"`
	score    int
}

type gitChangeFile struct {
	Path       string `json:"path"`
	RelPath    string `json:"relPath"`
	OrigPath   string `json:"origPath,omitempty"`
	Status     string `json:"status"` // M, A, D, R, C, U
	Staged     bool   `json:"staged"`
	Unstaged   bool   `json:"unstaged"`
	Conflicted bool   `json:"conflicted,omitempty"`
	Additions  int    `json:"additions"`
	Deletions  int    `json:"deletions"`
}

type gitRepoStatus struct {
	ProjectID   string          `json:"projectId"`
	ProjectName string          `json:"projectName"`
	ProjectPath string          `json:"projectPath"`
	IsGitRepo   bool            `json:"isGitRepo"`
	Branch      string          `json:"branch,omitempty"`
	Upstream    string          `json:"upstream,omitempty"`
	Ahead       int             `json:"ahead,omitempty"`
	Behind      int             `json:"behind,omitempty"`
	Files       []gitChangeFile `json:"files"`
	Error       string          `json:"error,omitempty"`
}

func (s *Server) handleCreateTopicFS(w http.ResponseWriter, r *http.Request) {
	topicID := strings.TrimSpace(r.PathValue("id"))
	tp, err := s.store.GetTopic(r.Context(), topicID)
	if err != nil {
		if errors.Is(err, store.ErrNotFound) {
			writeErr(w, http.StatusNotFound, err)
			return
		}
		writeErr(w, http.StatusInternalServerError, err)
		return
	}
	if len(tp.Projects) == 0 {
		writeErr(w, http.StatusBadRequest, errors.New("topic has no attached project"))
		return
	}

	var body struct {
		ParentPath string `json:"parentPath"`
		Name       string `json:"name"`
		IsDir      bool   `json:"isDir"`
	}
	if err := decodeJSON(r, &body); err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}

	segments, err := parseRelativeFSSegments(body.Name)
	if err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}

	matchedRoot, resolvedParent, status, err := s.resolveTopicFSParent(r.Context(), tp, body.ParentPath)
	if err != nil {
		writeErr(w, status, err)
		return
	}
	target := filepath.Join(append([]string{resolvedParent}, segments...)...)
	rootEval, err := filepath.EvalSymlinks(matchedRoot)
	if err != nil {
		rootEval = filepath.Clean(matchedRoot)
	}
	if !isPathWithin(target, rootEval) {
		writeErr(w, http.StatusForbidden, errors.New("target path escapes workspace root"))
		return
	}
	if status, err := createFSEntry(target, body.IsDir); err != nil {
		writeErr(w, status, err)
		return
	}

	info, _ := os.Stat(target)
	var modMs int64
	if info != nil {
		modMs = info.ModTime().UnixMilli()
	}
	rel, _ := filepath.Rel(rootEval, target)
	baseName := filepath.Base(target)
	writeJSON(w, http.StatusCreated, map[string]any{
		"entry": treeEntry{
			Name: baseName, Path: target, IsDir: body.IsDir,
			Hidden: isHiddenTreeEntry(baseName), ModTime: modMs,
		},
		"relPath": filepath.ToSlash(rel),
	})
}

func parseRelativeFSSegments(raw string) ([]string, error) {
	trimmed := strings.Trim(strings.TrimSpace(raw), "/\\")
	if trimmed == "" || strings.ContainsRune(trimmed, 0) {
		return nil, errors.New("invalid file or folder name")
	}
	if filepath.IsAbs(raw) || strings.HasPrefix(raw, "/") || strings.HasPrefix(raw, "\\") {
		return nil, errors.New("name must be relative")
	}
	segments := strings.FieldsFunc(trimmed, func(r rune) bool { return r == '/' || r == '\\' })
	if len(segments) == 0 {
		return nil, errors.New("invalid file or folder name")
	}
	for _, seg := range segments {
		if seg == "" || seg == "." || seg == ".." {
			return nil, errors.New("name cannot contain . or ..")
		}
	}
	return segments, nil
}

func (s *Server) resolveTopicFSParent(ctx context.Context, tp store.Topic, parentReq string) (string, string, int, error) {
	parentReq = strings.TrimSpace(parentReq)
	if parentReq == "" {
		parentReq = tp.Projects[0].Path
	}
	if procutil.IsUNCOrDevicePath(parentReq) {
		return "", "", http.StatusBadRequest, errors.New("UNC, device, and remote file:// paths are not supported")
	}
	var matchedRoot, resolvedParent string
	for _, proj := range tp.Projects {
		if res, rErr := resolveWithinRoot(parentReq, proj.Path); rErr == nil {
			matchedRoot, resolvedParent = proj.Path, res
			break
		}
	}
	if resolvedParent == "" {
		for _, wtRoot := range s.topicWorktreeRoots(ctx, tp) {
			if res, rErr := resolveWithinRoot(parentReq, wtRoot); rErr == nil {
				matchedRoot, resolvedParent = wtRoot, res
				break
			}
		}
	}
	if resolvedParent == "" {
		return "", "", http.StatusForbidden, errors.New("parent path is outside attached workspace roots")
	}
	pInfo, err := os.Stat(resolvedParent)
	if err != nil || !pInfo.IsDir() {
		return "", "", http.StatusBadRequest, errors.New("parent path is not a directory")
	}
	return matchedRoot, resolvedParent, 0, nil
}

func createFSEntry(target string, isDir bool) (int, error) {
	if _, statErr := os.Lstat(target); statErr == nil {
		return http.StatusConflict, errors.New("file or folder already exists")
	}
	if isDir {
		if err := os.MkdirAll(target, 0o755); err != nil {
			return http.StatusInternalServerError, err
		}
		return 0, nil
	}
	if err := os.MkdirAll(filepath.Dir(target), 0o755); err != nil {
		return http.StatusInternalServerError, err
	}
	f, err := os.OpenFile(target, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0o644)
	if err != nil {
		if errors.Is(err, os.ErrExist) {
			return http.StatusConflict, errors.New("file already exists")
		}
		return http.StatusInternalServerError, err
	}
	_ = f.Close()
	return 0, nil
}

func (s *Server) handleSearchTopicFS(w http.ResponseWriter, r *http.Request) {
	topicID := strings.TrimSpace(r.PathValue("id"))
	q := strings.TrimSpace(r.URL.Query().Get("q"))
	includeHidden := r.URL.Query().Get("hidden") == "1" || r.URL.Query().Get("hidden") == "true"

	tp, err := s.store.GetTopic(r.Context(), topicID)
	if err != nil {
		if errors.Is(err, store.ErrNotFound) {
			writeErr(w, http.StatusNotFound, err)
			return
		}
		writeErr(w, http.StatusInternalServerError, err)
		return
	}
	if q == "" || len(tp.Projects) == 0 {
		writeJSON(w, http.StatusOK, map[string]any{"results": []fsSearchHit{}, "truncated": false})
		return
	}

	searchRoots := s.resolveTopicFSSearchRoots(r.Context(), tp, strings.TrimSpace(r.URL.Query().Get("root")))
	qLower := strings.ToLower(q)
	hits := make([]fsSearchHit, 0, 32)
	truncated := false
	for _, proj := range searchRoots {
		projHits, projTrunc := searchRepoFS(proj, qLower, includeHidden)
		hits = append(hits, projHits...)
		truncated = truncated || projTrunc
	}

	sortFSSearchHits(hits)
	if len(hits) > maxSearchResults {
		hits = hits[:maxSearchResults]
		truncated = true
	}
	writeJSON(w, http.StatusOK, map[string]any{"results": hits, "truncated": truncated})
}

func (s *Server) resolveTopicFSSearchRoots(ctx context.Context, tp store.Topic, reqRoot string) []store.Project {
	if reqRoot != "" {
		reqCanon := canonicalPath(reqRoot)
		for _, wtRoot := range s.topicWorktreeRoots(ctx, tp) {
			if canonicalPath(wtRoot) == reqCanon {
				return []store.Project{{ID: "wt:" + reqCanon, Name: filepath.Base(wtRoot), Path: wtRoot}}
			}
		}
	}
	return tp.Projects
}

func searchRepoFS(proj store.Project, qLower string, includeHidden bool) ([]fsSearchHit, bool) {
	if procutil.IsUNCOrDevicePath(proj.Path) {
		return nil, false
	}
	root := filepath.Clean(proj.Path)
	visited := 0
	truncated := false
	var hits []fsSearchHit
	_ = filepath.WalkDir(root, func(p string, d fs.DirEntry, walkErr error) error {
		if walkErr != nil || p == root {
			return nil
		}
		visited++
		if visited > maxSearchVisitedPerRepo {
			truncated = true
			return fs.SkipAll
		}
		name := d.Name()
		if alwaysIgnoredTreeEntries[name] {
			if d.IsDir() {
				return filepath.SkipDir
			}
			return nil
		}
		hidden := isHiddenTreeEntry(name)
		if !includeHidden && hidden {
			if d.IsDir() {
				return filepath.SkipDir
			}
			return nil
		}
		rel, relErr := filepath.Rel(root, p)
		if relErr != nil {
			return nil
		}
		relSlash := filepath.ToSlash(rel)
		if score := scoreFSSearchMatch(name, relSlash, qLower); score >= 0 {
			hits = append(hits, fsSearchHit{
				RepoID: proj.ID, RepoName: proj.Name, Name: name,
				Path: p, RelPath: relSlash, IsDir: d.IsDir(), Hidden: hidden, score: score,
			})
		}
		// Never recurse into gigantic VCS/dependency internals during filename search.
		if d.IsDir() && (name == ".git" || name == "node_modules") {
			return filepath.SkipDir
		}
		return nil
	})
	return hits, truncated
}

func scoreFSSearchMatch(name, relSlash, qLower string) int {
	nameLower := strings.ToLower(name)
	switch {
	case nameLower == qLower:
		return 0
	case strings.HasPrefix(nameLower, qLower):
		return 1
	case strings.Contains(nameLower, qLower):
		return 2
	case strings.Contains(strings.ToLower(relSlash), qLower):
		return 3
	default:
		return -1
	}
}

func sortFSSearchHits(hits []fsSearchHit) {
	sort.Slice(hits, func(i, j int) bool {
		if hits[i].score != hits[j].score {
			return hits[i].score < hits[j].score
		}
		if hits[i].IsDir != hits[j].IsDir {
			return !hits[i].IsDir // prefer files when searching
		}
		if len(hits[i].RelPath) != len(hits[j].RelPath) {
			return len(hits[i].RelPath) < len(hits[j].RelPath)
		}
		return strings.ToLower(hits[i].RelPath) < strings.ToLower(hits[j].RelPath)
	})
}

func (s *Server) handleTopicGitStatus(w http.ResponseWriter, r *http.Request) {
	topicID := strings.TrimSpace(r.PathValue("id"))
	tp, err := s.store.GetTopic(r.Context(), topicID)
	if err != nil {
		if errors.Is(err, store.ErrNotFound) {
			writeErr(w, http.StatusNotFound, err)
			return
		}
		writeErr(w, http.StatusInternalServerError, err)
		return
	}

	repos := make([]gitRepoStatus, 0, len(tp.Projects))
	for _, proj := range tp.Projects {
		repos = append(repos, inspectGitRepoStatus(r.Context(), proj))
	}
	writeJSON(w, http.StatusOK, map[string]any{"repos": repos})
}

func countSmallTextLines(path string) int {
	info, err := os.Stat(path)
	if err != nil || info.IsDir() || info.Size() == 0 || info.Size() > 128*1024 {
		return 0
	}
	data, err := os.ReadFile(path)
	if err != nil || len(data) == 0 {
		return 0
	}
	sample := len(data)
	if sample > 4096 {
		sample = 4096
	}
	if bytes.IndexByte(data[:sample], 0) >= 0 {
		return 0
	}
	n := bytes.Count(data, []byte{'\n'})
	if data[len(data)-1] != '\n' {
		n++
	}
	return n
}

func (s *Server) handleTopicGitDiff(w http.ResponseWriter, r *http.Request) {
	topicID := strings.TrimSpace(r.PathValue("id"))
	repoPath := strings.TrimSpace(r.URL.Query().Get("repo"))
	relPath := strings.TrimSpace(r.URL.Query().Get("path"))
	if relPath == "" {
		writeErr(w, http.StatusBadRequest, errors.New("path is required"))
		return
	}

	tp, err := s.store.GetTopic(r.Context(), topicID)
	if err != nil {
		if errors.Is(err, store.ErrNotFound) {
			writeErr(w, http.StatusNotFound, err)
			return
		}
		writeErr(w, http.StatusInternalServerError, err)
		return
	}

	var matchedProj *store.Project
	cleanRepo := filepath.Clean(repoPath)
	for i := range tp.Projects {
		if repoPath == "" && i == 0 {
			matchedProj = &tp.Projects[i]
			break
		}
		if procutil.SamePath(tp.Projects[i].Path, cleanRepo) {
			matchedProj = &tp.Projects[i]
			break
		}
	}
	if matchedProj == nil {
		writeErr(w, http.StatusForbidden, errors.New("repo is not attached to this topic"))
		return
	}
	if procutil.IsUNCOrDevicePath(matchedProj.Path) {
		writeErr(w, http.StatusBadRequest, errors.New("UNC, device, and remote file:// paths are not supported"))
		return
	}

	cleanRel := filepath.Clean(filepath.FromSlash(relPath))
	if filepath.IsAbs(cleanRel) || cleanRel == ".." || strings.HasPrefix(cleanRel, ".."+string(filepath.Separator)) {
		writeErr(w, http.StatusBadRequest, errors.New("invalid relative path"))
		return
	}
	target := filepath.Join(matchedProj.Path, cleanRel)
	if !isPathWithin(target, filepath.Clean(matchedProj.Path)) {
		writeErr(w, http.StatusForbidden, errors.New("path escapes repository root"))
		return
	}
	relSlash := filepath.ToSlash(cleanRel)

	// Check if file is untracked.
	porcelain, _ := runGit(r.Context(), matchedProj.Path, "status", "--porcelain=v1", "--", relSlash)
	isUntracked := strings.HasPrefix(string(porcelain), "??")

	var diffText string
	var truncated bool
	var isBinary bool

	if isUntracked {
		diffText, truncated, isBinary = buildUntrackedDiff(target, relSlash)
	} else {
		// Compare working tree + index against HEAD; fallback for unborn HEAD.
		out, diffErr := runGit(r.Context(), matchedProj.Path, "diff", "--no-color", "HEAD", "--", relSlash)
		if diffErr != nil {
			stagedOut, _ := runGit(r.Context(), matchedProj.Path, "diff", "--no-color", "--cached", "--", relSlash)
			unstagedOut, _ := runGit(r.Context(), matchedProj.Path, "diff", "--no-color", "--", relSlash)
			out = append(stagedOut, unstagedOut...)
		}
		if len(out) > maxGitDiffBytes {
			out = out[:maxGitDiffBytes]
			truncated = true
		}
		if bytes.Contains(out, []byte("\nBinary files ")) || bytes.HasPrefix(out, []byte("Binary files ")) {
			isBinary = true
		}
		diffText = string(out)
	}

	writeJSON(w, http.StatusOK, map[string]any{
		"repoPath":  matchedProj.Path,
		"repoName":  matchedProj.Name,
		"relPath":   relSlash,
		"fullPath":  target,
		"diff":      diffText,
		"truncated": truncated,
		"isBinary":  isBinary,
		"untracked": isUntracked,
	})
}

func buildUntrackedDiff(fullPath, relSlash string) (diffText string, truncated bool, isBinary bool) {
	f, err := os.Open(fullPath)
	if err != nil {
		return "", false, false
	}
	defer f.Close()

	data, err := io.ReadAll(io.LimitReader(f, maxGitDiffBytes+1))
	if err != nil {
		return "", false, false
	}
	if len(data) > maxGitDiffBytes {
		data = data[:maxGitDiffBytes]
		truncated = true
	}
	sample := len(data)
	if sample > 8192 {
		sample = 8192
	}
	if bytes.IndexByte(data[:sample], 0) >= 0 {
		return "", truncated, true
	}

	text := strings.ReplaceAll(string(data), "\r\n", "\n")
	lines := strings.Split(text, "\n")
	if len(lines) > 0 && lines[len(lines)-1] == "" {
		lines = lines[:len(lines)-1]
	}

	var b strings.Builder
	fmt.Fprintf(&b, "--- /dev/null\n+++ b/%s\n@@ -0,0 +1,%d @@\n", relSlash, len(lines))
	for _, line := range lines {
		b.WriteByte('+')
		b.WriteString(line)
		b.WriteByte('\n')
	}
	return b.String(), truncated, false
}
