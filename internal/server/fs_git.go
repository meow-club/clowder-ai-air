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
	"strconv"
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

	rawName := strings.TrimSpace(body.Name)
	rawName = strings.Trim(rawName, "/\\")
	if rawName == "" || strings.ContainsRune(rawName, 0) {
		writeErr(w, http.StatusBadRequest, errors.New("invalid file or folder name"))
		return
	}
	if filepath.IsAbs(body.Name) || strings.HasPrefix(body.Name, "/") || strings.HasPrefix(body.Name, "\\") {
		writeErr(w, http.StatusBadRequest, errors.New("name must be relative"))
		return
	}
	segments := strings.FieldsFunc(rawName, func(r rune) bool { return r == '/' || r == '\\' })
	if len(segments) == 0 {
		writeErr(w, http.StatusBadRequest, errors.New("invalid file or folder name"))
		return
	}
	for _, seg := range segments {
		if seg == "" || seg == "." || seg == ".." {
			writeErr(w, http.StatusBadRequest, errors.New("name cannot contain . or .."))
			return
		}
	}

	parentReq := strings.TrimSpace(body.ParentPath)
	if parentReq == "" {
		parentReq = tp.Projects[0].Path
	}

	var matchedRoot string
	var resolvedParent string
	for _, proj := range tp.Projects {
		res, rErr := resolveWithinRoot(parentReq, proj.Path)
		if rErr == nil {
			matchedRoot = proj.Path
			resolvedParent = res
			break
		}
	}
	if resolvedParent == "" {
		for _, wtRoot := range s.topicWorktreeRoots(r.Context(), tp) {
			res, rErr := resolveWithinRoot(parentReq, wtRoot)
			if rErr == nil {
				matchedRoot = wtRoot
				resolvedParent = res
				break
			}
		}
	}
	if resolvedParent == "" {
		writeErr(w, http.StatusForbidden, errors.New("parent path is outside attached workspace roots"))
		return
	}
	pInfo, err := os.Stat(resolvedParent)
	if err != nil || !pInfo.IsDir() {
		writeErr(w, http.StatusBadRequest, errors.New("parent path is not a directory"))
		return
	}

	target := filepath.Join(append([]string{resolvedParent}, segments...)...)
	rootEval, err := filepath.EvalSymlinks(matchedRoot)
	if err != nil {
		rootEval = filepath.Clean(matchedRoot)
	}
	if sensitivePath(target) || !isPathWithin(target, rootEval) {
		writeErr(w, http.StatusForbidden, errors.New("target path escapes workspace root"))
		return
	}

	if _, statErr := os.Lstat(target); statErr == nil {
		writeErr(w, http.StatusConflict, errors.New("file or folder already exists"))
		return
	}

	root, err := os.OpenRoot(rootEval)
	if err != nil {
		writeErr(w, 403, err)
		return
	}
	defer root.Close()
	rel, err := filepath.Rel(rootEval, target)
	if err != nil {
		writeErr(w, 403, err)
		return
	}
	if body.IsDir {
		if err := root.MkdirAll(rel, 0o755); err != nil {
			writeErr(w, http.StatusInternalServerError, err)
			return
		}
	} else {
		if err := root.MkdirAll(filepath.Dir(rel), 0o755); err != nil {
			writeErr(w, http.StatusInternalServerError, err)
			return
		}
		f, err := root.OpenFile(rel, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0o644)
		if err != nil {
			if errors.Is(err, os.ErrExist) {
				writeErr(w, http.StatusConflict, errors.New("file already exists"))
				return
			}
			writeErr(w, http.StatusInternalServerError, err)
			return
		}
		_ = f.Close()
	}

	info, _ := os.Stat(target)
	var modMs int64
	if info != nil {
		modMs = info.ModTime().UnixMilli()
	}

	baseName := filepath.Base(target)
	writeJSON(w, http.StatusCreated, map[string]any{
		"entry": treeEntry{
			Name:    baseName,
			Path:    target,
			IsDir:   body.IsDir,
			Hidden:  isHiddenTreeEntry(baseName),
			ModTime: modMs,
		},
		"relPath": filepath.ToSlash(rel),
	})
}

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

	qLower := strings.ToLower(q)
	hits := make([]fsSearchHit, 0, 32)
	truncated := false

	searchRoots := make([]store.Project, 0, len(tp.Projects))
	if reqRoot := strings.TrimSpace(r.URL.Query().Get("root")); reqRoot != "" {
		reqCanon := canonicalPath(reqRoot)
		for _, wtRoot := range s.topicWorktreeRoots(r.Context(), tp) {
			if canonicalPath(wtRoot) == reqCanon {
				searchRoots = append(searchRoots, store.Project{
					ID:   "wt:" + reqCanon,
					Name: filepath.Base(wtRoot),
					Path: wtRoot,
				})
				break
			}
		}
	}
	if len(searchRoots) == 0 {
		searchRoots = tp.Projects
	}

	for _, proj := range searchRoots {
		root := filepath.Clean(proj.Path)
		visited := 0
		_ = filepath.WalkDir(root, func(p string, d fs.DirEntry, walkErr error) error {
			if walkErr != nil {
				return nil
			}
			if p == root {
				return nil
			}
			visited++
			if visited > maxSearchVisitedPerRepo {
				truncated = true
				return fs.SkipAll
			}

			name := d.Name()
			if sensitivePath(name) || alwaysIgnoredTreeEntries[name] {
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
			nameLower := strings.ToLower(name)
			relLower := strings.ToLower(relSlash)

			score := -1
			switch {
			case nameLower == qLower:
				score = 0
			case strings.HasPrefix(nameLower, qLower):
				score = 1
			case strings.Contains(nameLower, qLower):
				score = 2
			case strings.Contains(relLower, qLower):
				score = 3
			}
			if score >= 0 {
				hits = append(hits, fsSearchHit{
					RepoID:   proj.ID,
					RepoName: proj.Name,
					Name:     name,
					Path:     p,
					RelPath:  relSlash,
					IsDir:    d.IsDir(),
					Hidden:   hidden,
					score:    score,
				})
			}

			// Never recurse into gigantic VCS/dependency internals during filename search.
			if d.IsDir() && (name == ".git" || name == "node_modules") {
				return filepath.SkipDir
			}
			return nil
		})
	}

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
	if len(hits) > maxSearchResults {
		hits = hits[:maxSearchResults]
		truncated = true
	}

	writeJSON(w, http.StatusOK, map[string]any{
		"results":   hits,
		"truncated": truncated,
	})
}

type gitChangeFile struct {
	Path      string `json:"path"`
	RelPath   string `json:"relPath"`
	Status    string `json:"status"` // M, A, D, R, U
	Staged    bool   `json:"staged"`
	Unstaged  bool   `json:"unstaged"`
	Additions int    `json:"additions"`
	Deletions int    `json:"deletions"`
}

type gitRepoStatus struct {
	ProjectID   string          `json:"projectId"`
	ProjectName string          `json:"projectName"`
	ProjectPath string          `json:"projectPath"`
	IsGitRepo   bool            `json:"isGitRepo"`
	Branch      string          `json:"branch,omitempty"`
	Files       []gitChangeFile `json:"files"`
	Error       string          `json:"error,omitempty"`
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

func runGit(ctx context.Context, dir string, args ...string) ([]byte, error) {
	tctx, cancel := context.WithTimeout(ctx, gitCmdTimeout)
	defer cancel()
	fullArgs := append([]string{"-C", dir, "--literal-pathspecs", "-c", "core.quotepath=false", "-c", "core.fsmonitor=false"}, args...)
	cmd := procutil.CommandContext(tctx, "git", fullArgs...)
	out := procutil.NewLimitedBuffer(8<<20, cancel)
	cmd.Stdout = out
	cmd.WaitDelay = 2 * time.Second
	err := cmd.Run()
	if out.Overflowed() {
		return nil, errors.New("git output exceeds 8 MiB")
	}
	return out.Bytes(), err
}

func inspectGitRepoStatus(ctx context.Context, proj store.Project) gitRepoStatus {
	res := gitRepoStatus{
		ProjectID:   proj.ID,
		ProjectName: proj.Name,
		ProjectPath: proj.Path,
		Files:       []gitChangeFile{},
	}

	if out, err := runGit(ctx, proj.Path, "rev-parse", "--is-inside-work-tree"); err != nil || strings.TrimSpace(string(out)) != "true" {
		res.IsGitRepo = false
		return res
	}
	res.IsGitRepo = true

	if bOut, err := runGit(ctx, proj.Path, "symbolic-ref", "--short", "HEAD"); err == nil {
		res.Branch = strings.TrimSpace(string(bOut))
	} else if hOut, err2 := runGit(ctx, proj.Path, "rev-parse", "--short", "HEAD"); err2 == nil {
		res.Branch = strings.TrimSpace(string(hOut))
	}

	porcelain, err := runGit(ctx, proj.Path, "status", "--porcelain=v1", "-uall")
	if err != nil {
		res.Error = "无法读取 Git 状态"
		return res
	}

	// Collect per-file additions/deletions from both unstaged & staged numstats.
	type statPair struct{ add, del int }
	stats := map[string]statPair{}
	parseNumstat := func(out []byte) {
		for _, line := range strings.Split(strings.TrimSpace(string(out)), "\n") {
			if line == "" {
				continue
			}
			parts := strings.SplitN(line, "\t", 3)
			if len(parts) != 3 {
				continue
			}
			add, _ := strconv.Atoi(parts[0])
			del, _ := strconv.Atoi(parts[1])
			p := filepath.ToSlash(strings.TrimSpace(parts[2]))
			cur := stats[p]
			cur.add += add
			cur.del += del
			stats[p] = cur
		}
	}
	if out, err := runGit(ctx, proj.Path, "diff", "--numstat"); err == nil {
		parseNumstat(out)
	}
	if out, err := runGit(ctx, proj.Path, "diff", "--cached", "--numstat"); err == nil {
		parseNumstat(out)
	}

	for _, rawLine := range strings.Split(string(porcelain), "\n") {
		if len(rawLine) < 4 {
			continue
		}
		x := rawLine[0]
		y := rawLine[1]
		rel := strings.TrimSpace(rawLine[3:])
		if idx := strings.Index(rel, " -> "); idx >= 0 && (x == 'R' || x == 'C' || y == 'R' || y == 'C') {
			rel = rel[idx+4:]
		}
		rel = strings.Trim(rel, `"`)
		relSlash := filepath.ToSlash(rel)
		if relSlash == "" || sensitivePath(relSlash) {
			continue
		}

		status := "M"
		staged := x != ' ' && x != '?'
		unstaged := y != ' ' && y != '?'
		switch {
		case x == '?' && y == '?':
			status = "U"
			unstaged = true
		case x == 'D' || y == 'D':
			status = "D"
		case x == 'R' || y == 'R':
			status = "R"
		case x == 'A' || y == 'A':
			status = "A"
		default:
			status = "M"
		}

		st := stats[relSlash]
		fullPath := filepath.Join(proj.Path, filepath.FromSlash(relSlash))
		if status == "U" && st.add == 0 {
			st.add = countSmallTextLines(proj.Path, fullPath)
		}

		res.Files = append(res.Files, gitChangeFile{
			Path:      fullPath,
			RelPath:   relSlash,
			Status:    status,
			Staged:    staged,
			Unstaged:  unstaged,
			Additions: st.add,
			Deletions: st.del,
		})
	}

	sort.Slice(res.Files, func(i, j int) bool {
		return strings.ToLower(res.Files[i].RelPath) < strings.ToLower(res.Files[j].RelPath)
	})
	return res
}

func countSmallTextLines(root, path string) int {
	f, err := openGuardedFile(root, path)
	if err != nil {
		return 0
	}
	defer f.Close()
	info, err := f.Stat()
	if err != nil || info.IsDir() || info.Size() == 0 || info.Size() > 128*1024 {
		return 0
	}
	data, err := io.ReadAll(io.LimitReader(f, 128*1024))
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

	if !filepath.IsLocal(cleanRel) || cleanRel == "." || sensitivePath(cleanRel) {
		writeErr(w, 403, os.ErrPermission)
		return
	}
	f, openErr := openGuardedFile(matchedProj.Path, target)
	if openErr == nil {
		defer f.Close()
	} else if !errors.Is(openErr, os.ErrNotExist) {
		writeErr(w, 403, os.ErrPermission)
		return
	}
	// Only individual tracked files, including deletions. A directory pathspec could expose hidden files.
	if f == nil {
		if out, err := runGit(r.Context(), matchedProj.Path, "ls-files", "-z", "--", relSlash); err != nil || string(out) != relSlash+"\x00" {
			writeErr(w, 403, os.ErrPermission)
			return
		}
	}
	// Check if file is untracked.
	porcelain, _ := runGit(r.Context(), matchedProj.Path, "status", "--porcelain=v1", "--", relSlash)
	isUntracked := strings.HasPrefix(string(porcelain), "??")

	var diffText string
	var truncated bool
	var isBinary bool

	if isUntracked {
		if f == nil {
			writeErr(w, 403, os.ErrPermission)
			return
		}
		diffText, truncated, isBinary = buildUntrackedDiff(f, relSlash)
	} else {
		// Compare working tree + index against HEAD; fallback for unborn HEAD.
		out, diffErr := runGit(r.Context(), matchedProj.Path, "diff", "--no-color", "--no-textconv", "--no-ext-diff", "--no-renames", "HEAD", "--", relSlash)
		if diffErr != nil {
			stagedOut, _ := runGit(r.Context(), matchedProj.Path, "diff", "--no-color", "--no-textconv", "--no-ext-diff", "--no-renames", "--cached", "--", relSlash)
			unstagedOut, _ := runGit(r.Context(), matchedProj.Path, "diff", "--no-color", "--no-textconv", "--no-ext-diff", "--no-renames", "--", relSlash)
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

func buildUntrackedDiff(f *os.File, relSlash string) (diffText string, truncated bool, isBinary bool) {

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
