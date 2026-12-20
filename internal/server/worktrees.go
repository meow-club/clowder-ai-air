package server

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"sort"
	"strings"
	"sync"

	"github.com/meow-club/clowder-ai-air/internal/engine"
	"github.com/meow-club/clowder-ai-air/internal/procutil"
	"github.com/meow-club/clowder-ai-air/internal/storage"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

type worktreeAgentView struct {
	AgentID     string `json:"agentId"`
	DisplayName string `json:"displayName"`
	Adapter     string `json:"adapter"`
	Working     bool   `json:"working"`
	Activity    string `json:"activity,omitempty"`
}

type worktreeEntryView struct {
	Browsable      bool                `json:"browsable"`
	Path           string              `json:"path"`
	DirName        string              `json:"dirName"`
	Branch         string              `json:"branch"`
	Head           string              `json:"head,omitempty"`
	IsMain         bool                `json:"isMain"`
	Lifecycle      string              `json:"lifecycle"` // main | working | dirty | unmerged | merged | locked | check_failed
	Removable      bool                `json:"removable"`
	Prunable       bool                `json:"prunable,omitempty"`
	TopicID        string              `json:"topicId,omitempty"`
	TopicTitle     string              `json:"topicTitle,omitempty"`
	IsCurrentTopic bool                `json:"isCurrentTopic,omitempty"`
	Activity       string              `json:"activity,omitempty"`
	Agents         []worktreeAgentView `json:"agents"`
}

type projectWorktreesView struct {
	RepoName    string              `json:"repoName"`
	RepoPath    string              `json:"repoPath"`
	ProjectID   string              `json:"projectId"`
	ProjectName string              `json:"projectName"`
	ProjectPath string              `json:"projectPath"`
	IsGitRepo   bool                `json:"isGitRepo"`
	MainBranch  string              `json:"mainBranch,omitempty"`
	Worktrees   []worktreeEntryView `json:"worktrees"`
	Error       string              `json:"error,omitempty"`
}

type parsedWorktree struct {
	Path     string
	Head     string
	Branch   string
	Locked   bool
	Detached bool
	Bare     bool
	Prunable bool
	IsMain   bool
}

func canonicalPath(p string) string {
	p = strings.TrimSpace(p)
	if p == "" {
		return ""
	}
	clean := filepath.Clean(p)
	if eval, err := filepath.EvalSymlinks(clean); err == nil && eval != "" {
		return procutil.PathKey(eval)
	}
	// If leaf doesn't exist (e.g., prunable or just removed), resolve parent symlinks so macOS /var -> /private/var still matches.
	parent := filepath.Dir(clean)
	if parent != clean {
		if evalParent, err := filepath.EvalSymlinks(parent); err == nil && evalParent != "" {
			return procutil.PathKey(filepath.Join(evalParent, filepath.Base(clean)))
		}
	}
	return procutil.PathKey(clean)
}

func parseGitWorktreePorcelain(raw string) []parsedWorktree {
	lines := strings.Split(strings.ReplaceAll(raw, "\r\n", "\n"), "\n")
	var list []parsedWorktree
	var cur *parsedWorktree
	flush := func() {
		if cur == nil || cur.Path == "" {
			cur = nil
			return
		}
		if !cur.Bare {
			if cur.Branch == "" {
				if len(cur.Head) >= 7 {
					cur.Branch = cur.Head[:7]
				} else if cur.Head != "" {
					cur.Branch = cur.Head
				} else {
					cur.Branch = "HEAD"
				}
			}
			list = append(list, *cur)
		}
		cur = nil
	}

	for _, line := range lines {
		line = strings.TrimSpace(line)
		if line == "" {
			flush()
			continue
		}
		switch {
		case strings.HasPrefix(line, "worktree "):
			flush()
			p := strings.TrimSpace(strings.TrimPrefix(line, "worktree "))
			cur = &parsedWorktree{Path: filepath.Clean(p)}
		case cur == nil:
			continue
		case strings.HasPrefix(line, "HEAD "):
			cur.Head = strings.TrimSpace(strings.TrimPrefix(line, "HEAD "))
		case strings.HasPrefix(line, "branch "):
			b := strings.TrimSpace(strings.TrimPrefix(line, "branch "))
			cur.Branch = strings.TrimPrefix(b, "refs/heads/")
		case line == "detached":
			cur.Detached = true
		case line == "bare":
			cur.Bare = true
		case line == "locked" || strings.HasPrefix(line, "locked "):
			cur.Locked = true
		case line == "prunable" || strings.HasPrefix(line, "prunable "):
			cur.Prunable = true
		}
	}
	flush()

	// Identify main worktree: `.git` is a directory (linked worktrees have a `.git` file).
	foundMain := false
	for i := range list {
		if info, err := os.Stat(filepath.Join(list[i].Path, ".git")); err == nil && info.IsDir() {
			list[i].IsMain = true
			foundMain = true
			break
		}
	}
	if !foundMain && len(list) > 0 {
		list[0].IsMain = true
	}
	return list
}

func listProjectGitWorktrees(ctx context.Context, projectPath string) (isGit bool, entries []parsedWorktree, err error) {
	out, gErr := runGit(ctx, projectPath, "rev-parse", "--is-inside-work-tree")
	if gErr != nil {
		if _, err := os.Lstat(filepath.Join(projectPath, ".git")); !os.IsNotExist(err) {
			return false, nil, gErr
		}
	}
	if gErr != nil || strings.TrimSpace(string(out)) != "true" {
		return false, nil, nil
	}
	out, gErr = runGit(ctx, projectPath, "worktree", "list", "--porcelain")
	if gErr != nil {
		return true, nil, gErr
	}
	return true, parseGitWorktreePorcelain(string(out)), nil
}

func formatAgentWorktreeActivity(displayName, rawActivity string) string {
	act := strings.TrimSpace(rawActivity)
	act = strings.TrimPrefix(act, "调用 ")
	if act == "" || act == "启动中" {
		return fmt.Sprintf("%s 正在处理", displayName)
	}
	if strings.HasPrefix(act, "正在") {
		return fmt.Sprintf("%s %s", displayName, act)
	}
	return fmt.Sprintf("%s · %s", displayName, act)
}

type worktreeAttrBucket struct {
	agents          []worktreeAgentView
	seenAgent       map[string]int
	topicID         string
	topicTitle      string
	topicHasWorking bool
	isCurrent       bool
	workingActs     []string
}

// Only exact attachments inherit sibling file access, as in topicWorktreeRoots.
type discoveredRepo struct {
	project store.Project
	path    string
	list    []parsedWorktree
	exact   bool
}

func discoverRepos(ctx context.Context, projects []store.Project) ([]discoveredRepo, error) {
	var failures []error
	var repos []discoveredRepo
	seen := map[string]int{}
	for _, p := range projects {
		add := func(path string, exact bool) bool {
			if ctx.Err() != nil {
				return false
			}
			git, list, err := listProjectGitWorktrees(ctx, path)
			if err != nil {
				failures = append(failures, err)
				return false
			}
			if !git {
				return false
			}
			var main string
			match := false
			key := canonicalPath(path)
			for _, w := range list {
				if w.IsMain {
					main = w.Path
				}
				if !w.Prunable && (exact || w.IsMain) && canonicalPath(w.Path) == key {
					match = true
				}
			}
			if !match || main == "" {
				return false
			}
			k := canonicalPath(main)
			r := discoveredRepo{p, main, list, exact}
			if i, ok := seen[k]; ok {
				if exact && !repos[i].exact {
					repos[i] = r
				}
			} else {
				seen[k] = len(repos)
				repos = append(repos, r)
			}
			return true
		}
		if add(p.Path, true) {
			continue
		}
		children, err := os.ReadDir(p.Path)
		if err != nil {
			failures = append(failures, err)
		}
		for _, d := range children {
			if !d.IsDir() || d.Type()&os.ModeSymlink != 0 {
				continue
			}
			path := filepath.Join(p.Path, d.Name())
			if _, err := os.Lstat(filepath.Join(path, ".git")); err == nil {
				add(path, false)
			} else if !os.IsNotExist(err) {
				failures = append(failures, err)
			}
		}
	}
	return repos, errors.Join(failures...)
}

type repoInspection struct {
	repos      []discoveredRepo
	authorized []string
	signals    func() ([]engine.WorktreeAgentSignal, error)
	signalErr  error
}

func (s *Server) prepareRepos(ctx context.Context, projects []store.Project, currentTopicID string) (repoInspection, error) {
	repos, err := discoverRepos(ctx, projects)
	var paths, authorized []string
	for _, p := range projects {
		if currentTopicID != "" {
			authorized = append(authorized, canonicalPath(p.Path))
		}
		paths = append(paths, p.Path)
	}
	for _, r := range repos {
		for _, w := range r.list {
			paths = append(paths, w.Path)
		}
	}
	inspection := repoInspection{repos: repos, authorized: authorized}
	if s.engine != nil && len(repos) > 0 {
		inspection.signals, inspection.signalErr = s.engine.PrepareWorktreeSignals(ctx, paths)
	}
	return inspection, err
}

func (s *Server) inspectRepos(ctx context.Context, projects []store.Project, currentTopicID string) []projectWorktreesView {
	inspection, _ := s.prepareRepos(ctx, projects, currentTopicID)
	return inspection.views(ctx, currentTopicID, nil)
}

func (inspection repoInspection) views(ctx context.Context, currentTopicID string, target *storage.Entry) []projectWorktreesView {
	var signals []engine.WorktreeAgentSignal
	signalErr := inspection.signalErr
	if inspection.signals != nil {
		signals, signalErr = inspection.signals()
	}
	views := make([]projectWorktreesView, 0, len(inspection.repos))
	for _, r := range inspection.repos {
		onlyPath := ""
		if target != nil {
			if target.ProjectID != r.project.ID || !procutil.SamePath(target.RepoPath, r.path) {
				continue
			}
			onlyPath = target.Path
			_, fresh, err := listProjectGitWorktrees(ctx, r.path)
			if err != nil || len(fresh) == 0 || !procutil.SamePath(fresh[0].Path, r.path) {
				continue
			}
			r.list = fresh
		}
		proj, rawList := r.project, r.list
		res := projectWorktreesView{ProjectID: proj.ID, ProjectName: proj.Name, ProjectPath: proj.Path, RepoPath: r.path, RepoName: filepath.Base(r.path), IsGitRepo: true}
		var mainWT parsedWorktree
		canonByIdx := make([]string, len(rawList))
		for i, w := range rawList {
			if w.IsMain {
				mainWT = w
			}
			canonByIdx[i] = canonicalPath(w.Path)
		}
		res.MainBranch = mainWT.Branch
		buckets := attributeWorktreeSignals(rawList, canonByIdx, mainWT, signals, currentTopicID)
		entries := make([]worktreeEntryView, len(rawList))
		var wg sync.WaitGroup
		slots := make(chan struct{}, 4)
		for i, w := range rawList {
			if onlyPath != "" && !w.IsMain && !procutil.SamePath(w.Path, onlyPath) {
				continue
			}
			slots <- struct{}{}
			wg.Go(func() {
				defer func() { <-slots }()
				e := buildWorktreeEntryView(ctx, w, mainWT, buckets[i], signalErr)
				if currentTopicID != "" && !w.Prunable {
					e.Browsable = r.exact
					for _, root := range inspection.authorized {
						if isPathWithin(canonByIdx[i], root) {
							e.Browsable = true
							break
						}
					}
				}
				entries[i] = e
			})
		}
		wg.Wait()
		filtered := entries[:0]
		for _, e := range entries {
			if e.Path != "" {
				filtered = append(filtered, e)
			}
		}
		entries = filtered
		sortWorktreeEntries(entries)
		res.Worktrees = entries
		views = append(views, res)
	}
	return views
}

func attributeWorktreeSignals(
	rawList []parsedWorktree,
	canonByIdx []string,
	mainWT parsedWorktree,
	signals []engine.WorktreeAgentSignal,
	currentTopicID string,
) []worktreeAttrBucket {
	buckets := make([]worktreeAttrBucket, len(rawList))
	for i := range buckets {
		buckets[i].seenAgent = map[string]int{}
	}
	mainDirName := filepath.Base(mainWT.Path)

	for _, sig := range signals {
		targetIdx := matchSignalToWorktree(rawList, canonByIdx, mainWT.Branch, mainDirName, sig)
		if targetIdx < 0 {
			continue
		}
		mergeSignalIntoWorktreeBucket(&buckets[targetIdx], sig, currentTopicID)
	}
	return buckets
}

func matchSignalToWorktree(
	rawList []parsedWorktree,
	canonByIdx []string,
	mainBranch, mainDirName string,
	sig engine.WorktreeAgentSignal,
) int {
	matchPath := func(candidate string, allowMain bool) int {
		c := canonicalPath(candidate)
		if c == "" {
			return -1
		}
		bestIdx, bestLen := -1, -1
		for i, wtCanon := range canonByIdx {
			if (!allowMain && rawList[i].IsMain) || wtCanon == "" {
				continue
			}
			if isPathWithin(c, wtCanon) && len(wtCanon) > bestLen {
				bestIdx, bestLen = i, len(wtCanon)
			}
		}
		return bestIdx
	}

	// 1. Prefer most recent path matching any derived worktree.
	for p := len(sig.Paths) - 1; p >= 0; p-- {
		if idx := matchPath(sig.Paths[p], false); idx >= 0 {
			return idx
		}
	}
	// 2. Secondary fallback: explicit dir name or branch name mentioned in agent output.
	for h := len(sig.TextHints) - 1; h >= 0; h-- {
		txt := sig.TextHints[h]
		if txt == "" {
			continue
		}
		for i, w := range rawList {
			if w.IsMain {
				continue
			}
			dirBase := filepath.Base(w.Path)
			if dirBase != "" && dirBase != mainDirName && len(dirBase) >= 4 && strings.Contains(txt, dirBase) {
				return i
			}
			if !w.Detached && w.Branch != "" && len(w.Branch) >= 4 && w.Branch != mainBranch && strings.Contains(txt, w.Branch) {
				return i
			}
		}
	}
	// 3. If actively working and no derived worktree matched, attribute to main worktree.
	if sig.Working {
		for p := len(sig.Paths) - 1; p >= 0; p-- {
			if idx := matchPath(sig.Paths[p], true); idx >= 0 {
				return idx
			}
		}
	}
	return -1
}

func mergeSignalIntoWorktreeBucket(b *worktreeAttrBucket, sig engine.WorktreeAgentSignal, currentTopicID string) {
	if existingIdx, exists := b.seenAgent[sig.AgentID]; exists {
		if sig.Working && !b.agents[existingIdx].Working {
			b.agents[existingIdx].Working = true
			b.agents[existingIdx].Activity = sig.Activity
		}
	} else {
		b.seenAgent[sig.AgentID] = len(b.agents)
		b.agents = append(b.agents, worktreeAgentView{
			AgentID:     sig.AgentID,
			DisplayName: sig.DisplayName,
			Adapter:     sig.Adapter,
			Working:     sig.Working,
			Activity:    sig.Activity,
		})
	}
	if sig.Working {
		b.workingActs = append(b.workingActs, formatAgentWorktreeActivity(sig.DisplayName, sig.Activity))
	}

	// Choose topic ownership: working current topic > working peer topic > idle current topic > newest idle topic.
	isCur := currentTopicID != "" && sig.TopicID == currentTopicID
	shouldReplaceTopic := false
	switch {
	case b.topicID == "":
		shouldReplaceTopic = true
	case sig.Working && !b.topicHasWorking:
		shouldReplaceTopic = true
	case sig.Working && b.topicHasWorking && isCur && !b.isCurrent:
		shouldReplaceTopic = true
	case !b.topicHasWorking && !sig.Working && isCur && !b.isCurrent:
		shouldReplaceTopic = true
	}
	if shouldReplaceTopic {
		b.topicID = sig.TopicID
		b.topicTitle = sig.TopicTitle
		b.topicHasWorking = sig.Working
		b.isCurrent = isCur
	}
}

func buildWorktreeEntryView(
	ctx context.Context,
	w parsedWorktree,
	mainWT parsedWorktree,
	b worktreeAttrBucket,
	signalErr error,
) worktreeEntryView {
	agents := b.agents
	if agents == nil {
		agents = []worktreeAgentView{}
	}
	// Keep working agents first.
	sort.Slice(agents, func(a, c int) bool {
		if agents[a].Working != agents[c].Working {
			return agents[a].Working
		}
		return agents[a].DisplayName < agents[c].DisplayName
	})

	hasWorking := len(b.workingActs) > 0
	activity := ""
	if len(b.workingActs) == 1 {
		activity = b.workingActs[0]
	} else if len(b.workingActs) > 1 {
		names := make([]string, 0, len(agents))
		for _, ag := range agents {
			if ag.Working {
				names = append(names, ag.DisplayName)
			}
		}
		activity = fmt.Sprintf("%s 正在并行处理", strings.Join(names, " · "))
	}

	lifecycle, removable := classifyWorktreeLifecycle(ctx, w, mainWT, hasWorking, signalErr)
	return worktreeEntryView{
		Path:           w.Path,
		DirName:        filepath.Base(w.Path),
		Branch:         w.Branch,
		Head:           w.Head,
		IsMain:         w.IsMain,
		Lifecycle:      lifecycle,
		Removable:      removable,
		Prunable:       w.Prunable,
		TopicID:        b.topicID,
		TopicTitle:     b.topicTitle,
		IsCurrentTopic: b.isCurrent,
		Activity:       activity,
		Agents:         agents,
	}
}

func classifyWorktreeLifecycle(
	ctx context.Context,
	w parsedWorktree,
	mainWT parsedWorktree,
	hasWorking bool,
	signalErr error,
) (string, bool) {
	if w.IsMain {
		return "main", false
	}
	if signalErr != nil {
		return "check_failed", false
	}
	if w.Locked {
		return "locked", false
	}
	if w.Prunable {
		return "merged", !hasWorking
	}
	statusOut, stErr := runGit(ctx, w.Path, "--no-optional-locks", "status", "--porcelain=v1", "--untracked-files=normal")
	if stErr != nil {
		return "check_failed", false
	}
	if hasWorking {
		return "working", false
	}
	if strings.TrimSpace(string(statusOut)) != "" {
		return "dirty", false
	}
	_, mergeErr := runGit(ctx, mainWT.Path, "merge-base", "--is-ancestor", w.Head, mainWT.Head)
	var exitErr *exec.ExitError
	if mergeErr == nil {
		return "merged", true
	}
	if errors.As(mergeErr, &exitErr) && exitErr.ExitCode() == 1 {
		return "unmerged", false
	}
	return "check_failed", false
}

func sortWorktreeEntries(entries []worktreeEntryView) {
	// Order: derived worktrees (current topic -> working -> pending -> merged -> branch name), then main at bottom.
	lifecycleRank := func(lc string) int {
		switch lc {
		case "working":
			return 0
		case "pending", "dirty", "unmerged":
			return 1
		case "merged":
			return 2
		default:
			return 3
		}
	}
	sort.Slice(entries, func(i, j int) bool {
		if entries[i].IsMain != entries[j].IsMain {
			return !entries[i].IsMain
		}
		if entries[i].IsCurrentTopic != entries[j].IsCurrentTopic {
			return entries[i].IsCurrentTopic
		}
		ri, rj := lifecycleRank(entries[i].Lifecycle), lifecycleRank(entries[j].Lifecycle)
		if ri != rj {
			return ri < rj
		}
		return strings.ToLower(entries[i].Branch) < strings.ToLower(entries[j].Branch)
	})
}

func (s *Server) topicWorktreeRoots(ctx context.Context, tp store.Topic) []string {
	var roots []string
	seen := map[string]bool{}
	for _, proj := range tp.Projects {
		isGit, list, err := listProjectGitWorktrees(ctx, proj.Path)
		if !isGit || err != nil {
			continue
		}
		// Only inherit sibling worktrees when proj.Path itself is a git worktree root.
		// Otherwise a non-git subfolder nested under an unrelated ancestor .git (e.g. ~/.git)
		// would widen file-access roots to the entire ancestor directory.
		projCanon := canonicalPath(proj.Path)
		isWorktreeRoot := false
		for _, w := range list {
			if !w.Prunable && w.Path != "" && canonicalPath(w.Path) == projCanon {
				isWorktreeRoot = true
				break
			}
		}
		if !isWorktreeRoot {
			continue
		}
		for _, w := range list {
			if w.Prunable || w.Path == "" {
				continue
			}
			c := canonicalPath(w.Path)
			if c != "" && !seen[c] {
				seen[c] = true
				roots = append(roots, w.Path)
			}
		}
	}
	return roots
}

func (s *Server) handleTopicWorktrees(w http.ResponseWriter, r *http.Request) {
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

	repos := s.inspectRepos(r.Context(), tp.Projects, tp.ID)
	writeJSON(w, http.StatusOK, map[string]any{"repos": repos})
}

func (s *Server) handleRemoveTopicWorktrees(w http.ResponseWriter, r *http.Request) {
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

	var body struct {
		ProjectID string   `json:"projectId"`
		Path      string   `json:"path"`
		Paths     []string `json:"paths"`
	}
	if err := decodeJSON(r, &body); err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	reqPaths := collectNonEmptyPaths(body.Path, body.Paths)
	if len(reqPaths) == 0 {
		writeErr(w, http.StatusBadRequest, errors.New("path or paths is required"))
		return
	}
	targetProj := findTopicProject(tp.Projects, body.ProjectID)
	if targetProj == nil {
		writeErr(w, http.StatusForbidden, errors.New("project is not attached to this topic"))
		return
	}

	// Re-inspect live state on server before removing anything.
	var current projectWorktreesView
	for _, repo := range s.inspectRepos(r.Context(), []store.Project{*targetProj}, tp.ID) {
		for _, wt := range repo.Worktrees {
			if procutil.SamePath(wt.Path, reqPaths[0]) {
				current = repo
				break
			}
		}
	}
	if !current.IsGitRepo {
		writeErr(w, http.StatusBadRequest, errors.New("project is not a git repository"))
		return
	}
	removed, failed := removeTopicWorktreeBatch(r.Context(), current.RepoPath, current, reqPaths)

	// Return fresh worktree list for all attached projects.
	repos := s.inspectRepos(r.Context(), tp.Projects, tp.ID)
	writeJSON(w, http.StatusOK, map[string]any{"removed": removed, "failed": failed, "repos": repos})
}

type worktreeRemoveFailure struct {
	Path  string `json:"path"`
	Error string `json:"error"`
}

func collectNonEmptyPaths(single string, many []string) []string {
	out := make([]string, 0, len(many)+1)
	if p := strings.TrimSpace(single); p != "" {
		out = append(out, p)
	}
	for _, p := range many {
		if p = strings.TrimSpace(p); p != "" {
			out = append(out, p)
		}
	}
	return out
}

func findTopicProject(projects []store.Project, projectID string) *store.Project {
	for i := range projects {
		if projectID == "" || projects[i].ID == projectID {
			return &projects[i]
		}
	}
	return nil
}

func removeTopicWorktreeBatch(ctx context.Context, fallbackMain string, current projectWorktreesView, reqPaths []string) ([]string, []worktreeRemoveFailure) {
	mainPath := fallbackMain
	byCanon := map[string]worktreeEntryView{}
	for _, wt := range current.Worktrees {
		if wt.IsMain {
			mainPath = wt.Path
		}
		byCanon[canonicalPath(wt.Path)] = wt
	}

	removed := []string{}
	failed := []worktreeRemoveFailure{}
	pruned := false
	for _, rawPath := range reqPaths {
		wt, ok := byCanon[canonicalPath(rawPath)]
		if !ok {
			failed = append(failed, worktreeRemoveFailure{Path: rawPath, Error: "未找到该 worktree"})
			continue
		}
		if wt.IsMain {
			failed = append(failed, worktreeRemoveFailure{Path: wt.Path, Error: "不能移除主仓"})
			continue
		}
		if !wt.Removable {
			failed = append(failed, worktreeRemoveFailure{Path: wt.Path, Error: "该 worktree 仍有活跃成员或未合并改动，暂不可移除"})
			continue
		}
		if wt.Prunable && pruned {
			removed = append(removed, wt.Path)
			continue
		}
		if err := removeWorktree(ctx, mainPath, current.MainBranch, wt); err != nil {
			failed = append(failed, worktreeRemoveFailure{Path: wt.Path, Error: err.Error()})
			continue
		}
		pruned = pruned || wt.Prunable
		removed = append(removed, wt.Path)
	}
	return removed, failed
}

func removeWorktree(ctx context.Context, mainPath, mainBranch string, wt worktreeEntryView) error {
	if wt.IsMain || !wt.Removable {
		return errors.New("worktree is not removable")
	}
	if wt.Prunable {
		_, err := runGit(ctx, mainPath, "worktree", "prune")
		return err
	}
	if _, err := runGit(ctx, mainPath, "worktree", "remove", wt.Path); err != nil {
		return fmt.Errorf("git worktree remove: %w", err)
	}
	if wt.Branch != "" && wt.Branch != mainBranch && !strings.HasPrefix(wt.Branch, "HEAD") {
		_, _ = runGit(ctx, mainPath, "branch", "-d", wt.Branch)
	}
	return nil
}
