package library

import (
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"sort"
	"strings"

	"github.com/meow-club/clowder-ai-air/internal/procutil"
)

const (
	excludeBlockEnd = "# <<< clowder <<<"
)

func excludeBlockBegin(projectDir string) string {
	return fmt.Sprintf("# >>> clowder: library items placed in %s (managed by clowder) >>>", filepath.Clean(projectDir))
}

type gitRepoInfo struct {
	Top    string
	Common string
}

// gitOf walks up from dir looking for a .git directory or worktree .git file.
func gitOf(dir string) (gitRepoInfo, bool) {
	for cur := filepath.Clean(dir); ; {
		g := filepath.Join(cur, ".git")
		if fi, err := os.Stat(g); err == nil {
			if fi.IsDir() {
				return gitRepoInfo{Top: cur, Common: g}, true
			}
			if own, ok := readGitDirFile(g); ok {
				common := own
				if b, err := os.ReadFile(filepath.Join(own, "commondir")); err == nil {
					c := strings.TrimSpace(string(b))
					if c != "" {
						if !filepath.IsAbs(c) {
							c = filepath.Join(own, c)
						}
						common = filepath.Clean(c)
					}
				}
				return gitRepoInfo{Top: cur, Common: common}, true
			}
		}
		up := filepath.Dir(cur)
		if up == cur {
			return gitRepoInfo{}, false
		}
		cur = up
	}
}

func readGitDirFile(file string) (string, bool) {
	b, err := os.ReadFile(file)
	if err != nil {
		return "", false
	}
	line, _, _ := strings.Cut(string(b), "\n")
	raw, ok := strings.CutPrefix(strings.TrimSpace(line), "gitdir:")
	if !ok {
		return "", false
	}
	g := strings.TrimSpace(raw)
	if g == "" {
		return "", false
	}
	if !filepath.IsAbs(g) {
		g = filepath.Join(filepath.Dir(file), g)
	}
	return filepath.Clean(g), true
}

// writeProjectGitExclude updates <gitCommon>/info/exclude without touching .gitignore.
func writeProjectGitExclude(projectDir string, relPaths []string) error {
	repo, ok := gitOf(projectDir)
	if !ok {
		return nil
	}
	excludeFile := filepath.Join(repo.Common, "info", "exclude")
	raw, err := os.ReadFile(excludeFile)
	if err != nil && !os.IsNotExist(err) {
		return err
	}

	prefixRel, err := filepath.Rel(repo.Top, filepath.Clean(projectDir))
	if err != nil || strings.HasPrefix(prefixRel, "..") {
		return nil
	}
	var patterns []string
	seen := map[string]bool{}
	for _, rp := range relPaths {
		rp = filepath.ToSlash(filepath.Clean(rp))
		if rp == "" || rp == "." || strings.HasPrefix(rp, "..") {
			continue
		}
		var pat string
		if prefixRel == "." {
			pat = "/" + rp
		} else {
			pat = "/" + filepath.ToSlash(prefixRel) + "/" + rp
		}
		if !seen[pat] {
			seen[pat] = true
			patterns = append(patterns, pat)
		}
	}
	sort.Strings(patterns)

	orig := string(raw)
	useCRLF := strings.Contains(orig, "\r\n")
	norm := strings.ReplaceAll(orig, "\r\n", "\n")

	begin := excludeBlockBegin(projectDir)
	var block string
	if len(patterns) > 0 {
		block = begin + "\n" + strings.Join(patterns, "\n") + "\n" + excludeBlockEnd
	}

	var next string
	if start := strings.Index(norm, begin); start >= 0 {
		if relEnd := strings.Index(norm[start:], excludeBlockEnd); relEnd >= 0 {
			end := start + relEnd + len(excludeBlockEnd)
			if block == "" {
				before := strings.TrimRight(norm[:start], "\n")
				after := strings.TrimLeft(norm[end:], "\n")
				switch {
				case before != "" && after != "":
					next = before + "\n\n" + after + "\n"
				case before != "":
					next = before + "\n"
				case after != "":
					next = after
				default:
					next = ""
				}
			} else {
				next = norm[:start] + block + norm[end:]
				if !strings.HasSuffix(next, "\n") {
					next += "\n"
				}
			}
		}
	} else if block != "" {
		trimmed := strings.TrimRight(norm, "\n")
		if trimmed == "" {
			next = block + "\n"
		} else {
			next = trimmed + "\n\n" + block + "\n"
		}
	} else {
		return nil
	}

	if useCRLF && next != "" {
		next = strings.ReplaceAll(next, "\n", "\r\n")
	}
	if next == orig {
		return nil
	}
	if err := os.MkdirAll(filepath.Dir(excludeFile), 0o755); err != nil {
		return err
	}
	return atomicWriteFile(excludeFile, []byte(next), 0o644)
}

func insideProject(projectDir, target string) bool {
	base := filepath.Clean(projectDir)
	if realBase, err := filepath.EvalSymlinks(base); err == nil {
		base = realBase
	}
	abs := filepath.Clean(target)
	// First verify lexical containment.
	if rel, err := filepath.Rel(base, abs); err != nil || rel == ".." || strings.HasPrefix(rel, ".."+string(filepath.Separator)) {
		// Also check against un-evaluated projectDir in case projectDir itself sits under a symlink (e.g. /var -> /private/var on macOS).
		if rel2, err2 := filepath.Rel(filepath.Clean(projectDir), abs); err2 != nil || rel2 == ".." || strings.HasPrefix(rel2, ".."+string(filepath.Separator)) {
			return false
		}
	}
	// Resolve symlinks on the nearest existing ancestor directory (NOT the final leaf if the leaf itself is a managed symlink).
	check := filepath.Dir(abs)
	for {
		if realCheck, err := filepath.EvalSymlinks(check); err == nil {
			rel, rerr := filepath.Rel(base, realCheck)
			return rerr == nil && rel != ".." && !strings.HasPrefix(rel, ".."+string(filepath.Separator))
		}
		up := filepath.Dir(check)
		if up == check {
			return false
		}
		check = up
	}
}

func (m *Manager) syncProjects(lib *Library, res *SyncResult) {
	for _, p := range lib.Projects {
		m.syncProject(lib, p, res)
	}
}

func (m *Manager) syncProject(lib *Library, p *Project, res *SyncResult) {
	if procutil.IsUNCOrDevicePath(p.Dir) {
		res.Problems = append(res.Problems, Problem{
			Scope: p.Dir, Kind: "project", Error: "UNC, device, and remote file:// paths are not supported",
		})
		return
	}
	fi, err := libraryPathStat(p.Dir)
	if err != nil || !fi.IsDir() {
		res.Problems = append(res.Problems, Problem{
			Scope: p.Dir, Kind: "project", Error: "project directory does not exist",
		})
		return
	}

	m.syncProjectInstructions(p, res)
	m.syncProjectSkills(lib, p, res)
	m.syncProjectMCP(lib, p, res)

	// Collect all clowder-owned paths to keep out of git via .git/info/exclude
	var exclude []string
	exclude = append(exclude, p.Placed...)
	exclude = append(exclude, p.MadeFiles...)
	for _, f := range p.InstrFiles {
		if f.Created {
			exclude = append(exclude, f.Rel)
		}
	}
	if err := writeProjectGitExclude(p.Dir, exclude); err != nil {
		res.Problems = append(res.Problems, Problem{
			Scope: p.Dir, Kind: "project", Item: "info/exclude", Error: err.Error(),
		})
	}
}

func projectInstrFileForAgent(projectDir, agentID string) string {
	order := projectInstrLookupOrder[agentID]
	if len(order) == 0 {
		order = lookupProjectInstrNames(agentID)
	}
	if len(order) == 0 {
		return ""
	}
	for _, rel := range order {
		if _, err := os.Stat(filepath.Join(projectDir, rel)); err == nil {
			return rel
		}
	}
	names := lookupProjectInstrNames(agentID)
	if len(names) == 0 {
		return order[0]
	}
	return names[0]
}

func (m *Manager) syncProjectInstructions(p *Project, res *SyncResult) {
	wantFiles := map[string]bool{}
	body := strings.TrimSpace(p.Instr)
	if body != "" {
		for _, agentID := range p.InstrAgents {
			if rel := projectInstrFileForAgent(p.Dir, agentID); rel != "" {
				wantFiles[rel] = true
			}
		}
	}

	prevByRel := map[string]ProjectInstrFile{}
	for _, f := range p.InstrFiles {
		prevByRel[f.Rel] = f
	}

	// Remove managed block from previously written files that are no longer targeted.
	for rel, rec := range prevByRel {
		if wantFiles[rel] {
			continue
		}
		abs := filepath.Join(p.Dir, rel)
		if !insideProject(p.Dir, abs) {
			continue
		}
		raw, err := os.ReadFile(abs)
		if err != nil {
			continue
		}
		next, changed := applyManagedBlock(string(raw), "", "")
		if !changed {
			continue
		}
		if strings.TrimSpace(next) == "" && rec.Created {
			_ = procutil.Remove(abs)
		} else {
			_ = atomicWriteFile(abs, []byte(next), 0o644)
		}
		res.Changed++
	}

	var nextRecs []ProjectInstrFile
	rels := make([]string, 0, len(wantFiles))
	for rel := range wantFiles {
		rels = append(rels, rel)
	}
	sort.Strings(rels)

	for _, rel := range rels {
		abs := filepath.Join(p.Dir, rel)
		if !insideProject(p.Dir, abs) {
			res.Problems = append(res.Problems, Problem{
				Scope: p.Dir, Kind: "project", Item: rel, Error: "path escapes project root",
			})
			continue
		}
		raw, rerr := os.ReadFile(abs)
		existed := rerr == nil
		if rerr != nil && !os.IsNotExist(rerr) {
			res.Problems = append(res.Problems, Problem{
				Scope: p.Dir, Kind: "project", Item: rel, Error: rerr.Error(),
			})
			continue
		}
		next, changed := applyManagedBlock(string(raw), body, "")
		if changed {
			if err := os.MkdirAll(filepath.Dir(abs), 0o755); err != nil {
				res.Problems = append(res.Problems, Problem{
					Scope: p.Dir, Kind: "project", Item: rel, Error: err.Error(),
				})
				continue
			}
			if err := atomicWriteFile(abs, []byte(next), 0o644); err != nil {
				res.Problems = append(res.Problems, Problem{
					Scope: p.Dir, Kind: "project", Item: rel, Error: err.Error(),
				})
				continue
			}
			res.Changed++
		}
		prev, hadPrev := prevByRel[rel]
		created := !existed || (hadPrev && prev.Created)
		nextRecs = append(nextRecs, ProjectInstrFile{
			Rel:      rel,
			Created:  created,
			LastHash: hashText(body),
		})
	}
	p.InstrFiles = nextRecs
}

type wantProjectSkill struct {
	name      string
	forceCopy bool
}

func (m *Manager) syncProjectSkills(lib *Library, p *Project, res *SyncResult) {
	wanted := collectWantedProjectSkills(lib, p)

	for _, oldRel := range p.Placed {
		if _, still := wanted[oldRel]; still {
			continue
		}
		abs := filepath.Join(p.Dir, filepath.FromSlash(oldRel))
		if !insideProject(p.Dir, abs) {
			continue
		}
		if err := procutil.RemoveAll(abs); err == nil {
			res.Changed++
		}
	}

	madeSet := map[string]bool{}
	for _, d := range p.MadeDirs {
		madeSet[d] = true
	}
	nextPlaced := m.placeProjectSkills(p.Dir, wanted, madeSet, res)
	p.Placed = nextPlaced
	p.MadeDirs = tidyEmptyProjectSkillDirs(p.Dir, madeSet)
}

func collectWantedProjectSkills(lib *Library, p *Project) map[string]wantProjectSkill {
	wanted := map[string]wantProjectSkill{}
	for skillName, agentIDs := range p.Skills {
		for _, agentID := range agentIDs {
			dirRel := lookupProjectSkillsDir(agentID)
			if dirRel == "" {
				continue
			}
			rel := filepath.ToSlash(filepath.Join(dirRel, skillName))
			cur := wanted[rel]
			cur.name = skillName
			// Antigravity ignores symlinks inside <project>/.agents/skills on macOS
			if p.Copy || lib.SkillMode == "copy" || agentID == "agy" || agentID == "antigravity" {
				cur.forceCopy = true
			}
			wanted[rel] = cur
		}
	}
	return wanted
}

func (m *Manager) placeProjectSkills(projectDir string, wanted map[string]wantProjectSkill, madeSet map[string]bool, res *SyncResult) []string {
	rels := make([]string, 0, len(wanted))
	for rel := range wanted {
		rels = append(rels, rel)
	}
	sort.Strings(rels)

	var nextPlaced []string
	for _, rel := range rels {
		w := wanted[rel]
		src := m.skillPath(w.name)
		if fi, err := os.Stat(src); err != nil || !fi.IsDir() {
			res.Problems = append(res.Problems, Problem{Scope: projectDir, Kind: "project", Item: rel, Error: "skill missing from library"})
			continue
		}
		abs := filepath.Join(projectDir, filepath.FromSlash(rel))
		if !insideProject(projectDir, abs) {
			res.Problems = append(res.Problems, Problem{Scope: projectDir, Kind: "project", Item: rel, Error: "path escapes project root"})
			continue
		}
		parentRel := filepath.ToSlash(filepath.Dir(rel))
		if _, err := os.Stat(filepath.Join(projectDir, filepath.FromSlash(parentRel))); os.IsNotExist(err) {
			madeSet[parentRel] = true
		}
		changed, err := m.placeSkill(src, abs, w.name, w.forceCopy)
		if err != nil {
			res.Problems = append(res.Problems, Problem{Scope: projectDir, Kind: "project", Item: rel, Error: err.Error()})
			continue
		}
		if changed {
			res.Changed++
		}
		nextPlaced = append(nextPlaced, rel)
	}
	return nextPlaced
}

func tidyEmptyProjectSkillDirs(projectDir string, madeSet map[string]bool) []string {
	var remainingMade []string
	madeList := make([]string, 0, len(madeSet))
	for d := range madeSet {
		madeList = append(madeList, d)
	}
	sort.Slice(madeList, func(i, j int) bool { return len(madeList[i]) > len(madeList[j]) })
	for _, d := range madeList {
		abs := filepath.Join(projectDir, filepath.FromSlash(d))
		entries, err := os.ReadDir(abs)
		if err == nil && len(entries) == 0 {
			_ = procutil.Remove(abs)
			parent := filepath.Dir(abs)
			if parent != filepath.Clean(projectDir) {
				if pe, perr := os.ReadDir(parent); perr == nil && len(pe) == 0 {
					_ = procutil.Remove(parent)
				}
			}
		} else if err == nil {
			remainingMade = append(remainingMade, d)
		}
	}
	return remainingMade
}

type projectMCPFileTarget struct {
	format  mcpFormat
	desired map[string]MCPServer
}

func (m *Manager) syncProjectMCP(lib *Library, p *Project, res *SyncResult) {
	byRel := collectProjectMCPTargets(lib, p)
	if p.WroteMCP == nil {
		p.WroteMCP = map[string][]string{}
	}
	madeSet := map[string]bool{}
	for _, f := range p.MadeFiles {
		madeSet[f] = true
	}

	rels := make([]string, 0, len(byRel))
	for rel := range byRel {
		rels = append(rels, rel)
	}
	sort.Strings(rels)

	for _, rel := range rels {
		ft := byRel[rel]
		abs := filepath.Join(p.Dir, filepath.FromSlash(rel))
		if !insideProject(p.Dir, abs) {
			res.Problems = append(res.Problems, Problem{Scope: p.Dir, Kind: "project", Item: rel, Error: "path escapes project root"})
			continue
		}
		_, statErr := os.Stat(abs)
		existed := statErr == nil
		owned := map[string]bool{}
		for _, n := range p.WroteMCP[rel] {
			owned[n] = true
		}
		written, changed, err := m.syncMCPFile(abs, ft.format, ft.desired, owned, false)
		if err != nil {
			res.Problems = append(res.Problems, Problem{Scope: p.Dir, Kind: "project", Item: rel, Error: err.Error()})
			continue
		}
		if changed {
			res.Changed++
		}
		if !existed && len(written) > 0 {
			madeSet[rel] = true
		}
		if len(written) > 0 {
			p.WroteMCP[rel] = written
		} else {
			delete(p.WroteMCP, rel)
			if madeSet[rel] && isEmptyMCPFile(abs) {
				_ = procutil.Remove(abs)
				delete(madeSet, rel)
			}
		}
	}

	var nextMade []string
	for f := range madeSet {
		nextMade = append(nextMade, f)
	}
	sort.Strings(nextMade)
	p.MadeFiles = nextMade
}

func collectProjectMCPTargets(lib *Library, p *Project) map[string]*projectMCPFileTarget {
	serverByName := map[string]MCPServer{}
	for _, s := range lib.MCP {
		if !s.Disabled {
			serverByName[s.Name] = s
		}
	}
	byRel := map[string]*projectMCPFileTarget{}
	for srvName, agentIDs := range p.Servers {
		srv, ok := serverByName[srvName]
		if !ok {
			continue
		}
		for _, agentID := range agentIDs {
			spec, ok := lookupProjectMCPFile(agentID)
			if !ok {
				continue
			}
			ft, exists := byRel[spec.Rel]
			if !exists {
				ft = &projectMCPFileTarget{format: spec.Format, desired: map[string]MCPServer{}}
				byRel[spec.Rel] = ft
			}
			ft.desired[srvName] = srv
		}
	}
	for rel := range p.WroteMCP {
		if _, ok := byRel[rel]; !ok {
			byRel[rel] = &projectMCPFileTarget{format: inferProjectMCPFormat(rel), desired: map[string]MCPServer{}}
		}
	}
	return byRel
}

func inferProjectMCPFormat(rel string) mcpFormat {
	for _, spec := range projectMCPFiles {
		if spec.Rel == rel {
			return spec.Format
		}
	}
	for _, sp := range snapshotPluginTargets() {
		if strings.TrimSpace(sp.ProjectMCPPath) == rel {
			if f := mcpFormat(strings.TrimSpace(sp.ProjectMCPFormat)); f != "" {
				return f
			}
			if f := mcpFormat(strings.TrimSpace(sp.MCPFormat)); f != "" {
				return f
			}
			return fmtClaude
		}
	}
	if strings.HasSuffix(rel, ".toml") {
		return fmtCodex
	}
	return fmtClaude
}

func isEmptyMCPFile(path string) bool {
	b, err := os.ReadFile(path)
	if err != nil {
		return false
	}
	s := strings.TrimSpace(string(b))
	if s == "" || s == "{}" {
		return true
	}
	// Strip whitespace for simple empty JSON object checks like {"mcpServers":{}}
	compact := strings.NewReplacer(" ", "", "\n", "", "\t", "", "\r", "").Replace(s)
	return compact == "{}" || compact == `{"mcpServers":{}}` || compact == `{"mcp":{"servers":{}}}` || compact == `{"mcp":{}}`
}

func (m *Manager) removeProject(lib *Library, dir string) (SyncResult, error) {
	dir = filepath.Clean(dir)
	idx := -1
	for i, p := range lib.Projects {
		if filepath.Clean(p.Dir) == dir {
			idx = i
			break
		}
	}
	if idx < 0 {
		return SyncResult{}, fmt.Errorf("project %q not found", dir)
	}
	p := lib.Projects[idx]
	// Clear desired entries and run one cleanup sync pass so all placed files & exclude blocks are removed safely.
	p.Instr = ""
	p.InstrAgents = nil
	p.Skills = nil
	p.Servers = nil
	res := SyncResult{}
	if !procutil.IsUNCOrDevicePath(p.Dir) {
		if fi, err := libraryPathStat(p.Dir); err == nil && fi.IsDir() {
			m.syncProject(lib, p, &res)
		}
	}
	lib.Projects = slices.Delete(lib.Projects, idx, idx+1)
	return res, nil
}
