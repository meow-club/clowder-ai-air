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
	excludeBlockBeginPrefix = "# >>> clowder: library items placed in "
	excludeBlockBeginSuffix = " (managed by clowder) >>>"
	excludeBlockEnd         = "# <<< clowder <<<"
)

func excludeBlockBegin(projectDir string) string {
	return excludeBlockBeginPrefix + filepath.Clean(projectDir) + excludeBlockBeginSuffix
}

type textRange struct {
	start int
	end   int
}

func findExcludeBlockRanges(norm, projectDir string, samePath func(a, b string) bool) []textRange {
	var ranges []textRange
	for offset := 0; offset < len(norm); {
		rel := strings.Index(norm[offset:], excludeBlockBeginPrefix)
		if rel < 0 {
			break
		}
		start := offset + rel
		if start > 0 && norm[start-1] != '\n' {
			offset = start + len(excludeBlockBeginPrefix)
			continue
		}
		lineEnd := strings.IndexByte(norm[start:], '\n')
		var line string
		if lineEnd < 0 {
			line = norm[start:]
		} else {
			line = norm[start : start+lineEnd]
		}
		if !strings.HasSuffix(line, excludeBlockBeginSuffix) {
			offset = start + len(excludeBlockBeginPrefix)
			continue
		}
		dirPart := strings.TrimSuffix(strings.TrimPrefix(line, excludeBlockBeginPrefix), excludeBlockBeginSuffix)
		if !samePath(dirPart, projectDir) {
			offset = start + len(line)
			continue
		}
		relEnd := strings.Index(norm[start+len(line):], excludeBlockEnd)
		if relEnd < 0 {
			offset = start + len(line)
			continue
		}
		end := start + len(line) + relEnd + len(excludeBlockEnd)
		ranges = append(ranges, textRange{start: start, end: end})
		offset = end
	}
	return ranges
}

func removeTextRange(norm string, r textRange) string {
	before := strings.TrimRight(norm[:r.start], "\n")
	after := strings.TrimLeft(norm[r.end:], "\n")
	switch {
	case before != "" && after != "":
		res := before + "\n\n" + after
		if !strings.HasSuffix(res, "\n") {
			res += "\n"
		}
		return res
	case before != "":
		return before + "\n"
	case after != "":
		return after
	default:
		return ""
	}
}

func replaceGitExcludeBlocks(norm, projectDir, block string, samePath func(a, b string) bool) (string, bool) {
	ranges := findExcludeBlockRanges(norm, projectDir, samePath)
	if len(ranges) == 0 {
		if block == "" {
			return norm, false
		}
		trimmed := strings.TrimRight(norm, "\n")
		if trimmed == "" {
			return block + "\n", true
		}
		return trimmed + "\n\n" + block + "\n", true
	}

	next := norm
	// Remove duplicate trailing blocks from back to front so earlier offsets stay valid.
	stopIdx := 0
	if block != "" {
		stopIdx = 1
	}
	for i := len(ranges) - 1; i >= stopIdx; i-- {
		next = removeTextRange(next, ranges[i])
	}
	if block != "" {
		first := ranges[0]
		next = next[:first.start] + block + next[first.end:]
		if !strings.HasSuffix(next, "\n") {
			next += "\n"
		}
	}
	return next, true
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

	next, changed := replaceGitExcludeBlocks(norm, projectDir, block, sameCanonicalProjectPath)
	if !changed {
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
	// First verify lexical containment (case-insensitively on Windows).
	if !procutil.HasPathPrefix(abs, base) && !procutil.HasPathPrefix(abs, projectDir) {
		return false
	}
	// Resolve symlinks on the nearest existing ancestor directory (NOT the final leaf if the leaf itself is a managed symlink).
	check := filepath.Dir(abs)
	for {
		if realCheck, err := filepath.EvalSymlinks(check); err == nil {
			return procutil.HasPathPrefix(realCheck, base)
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
			if !procutil.SamePath(parent, projectDir) {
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

func sameCanonicalProjectPath(a, b string) bool {
	ka := procutil.CanonicalPathKey(a)
	kb := procutil.CanonicalPathKey(b)
	return ka != "" && ka == kb
}

func dedupeProjects(projects []*Project) []*Project {
	return dedupeProjectsWithKey(projects, procutil.CanonicalPathKey)
}

func dedupeProjectsWithKey(projects []*Project, keyFn func(string) string) []*Project {
	if len(projects) == 0 {
		return []*Project{}
	}
	merged := make([]*Project, 0, len(projects))
	byKey := make(map[string]*Project, len(projects))
	for _, p := range projects {
		if p == nil {
			continue
		}
		key := keyFn(p.Dir)
		if key == "" {
			merged = append(merged, p)
			continue
		}
		if existing, ok := byKey[key]; ok {
			mergeDuplicateProject(existing, p, keyFn)
			continue
		}
		byKey[key] = p
		merged = append(merged, p)
	}
	return merged
}

func mergeDuplicateProject(dst, dup *Project, keyFn func(string) string) {
	dst.Copy = dst.Copy || dup.Copy

	dstInstr := strings.TrimSpace(dst.Instr)
	dupInstr := strings.TrimSpace(dup.Instr)
	switch {
	case dstInstr == "" && dupInstr != "":
		dst.Instr = dup.Instr
	case dstInstr != "" && dupInstr != "" && dstInstr != dupInstr:
		dst.Instr = strings.TrimRight(dst.Instr, "\n") + "\n\n" + strings.TrimLeft(dup.Instr, "\n")
	}

	if len(dst.InstrAgents) > 0 || len(dup.InstrAgents) > 0 {
		dst.InstrAgents = uniqueSortedStrings(append(dst.InstrAgents, dup.InstrAgents...))
	}

	if len(dup.InstrFiles) > 0 {
		idxByKey := make(map[string]int, len(dst.InstrFiles))
		for i, f := range dst.InstrFiles {
			k := keyFn(f.Rel)
			if k == "" {
				k = f.Rel
			}
			idxByKey[k] = i
		}
		for _, f := range dup.InstrFiles {
			k := keyFn(f.Rel)
			if k == "" {
				k = f.Rel
			}
			if i, ok := idxByKey[k]; ok {
				dst.InstrFiles[i].Created = dst.InstrFiles[i].Created || f.Created
				if dst.InstrFiles[i].LastHash == "" {
					dst.InstrFiles[i].LastHash = f.LastHash
				}
			} else {
				idxByKey[k] = len(dst.InstrFiles)
				dst.InstrFiles = append(dst.InstrFiles, f)
			}
		}
	}

	dst.Skills = mergeStringSliceMap(dst.Skills, dup.Skills)
	dst.Servers = mergeStringSliceMap(dst.Servers, dup.Servers)
	dst.WroteMCP = mergeStringSliceMap(dst.WroteMCP, dup.WroteMCP)

	if len(dst.Placed) > 0 || len(dup.Placed) > 0 {
		dst.Placed = uniqueSortedStrings(append(dst.Placed, dup.Placed...))
	}
	if len(dst.MadeDirs) > 0 || len(dup.MadeDirs) > 0 {
		dst.MadeDirs = uniqueSortedStrings(append(dst.MadeDirs, dup.MadeDirs...))
	}
	if len(dst.MadeFiles) > 0 || len(dup.MadeFiles) > 0 {
		dst.MadeFiles = uniqueSortedStrings(append(dst.MadeFiles, dup.MadeFiles...))
	}
}

func mergeStringSliceMap(dst, src map[string][]string) map[string][]string {
	if len(src) == 0 {
		return dst
	}
	if dst == nil {
		dst = make(map[string][]string, len(src))
	}
	for k, v := range src {
		dst[k] = uniqueSortedStrings(append(dst[k], v...))
	}
	return dst
}

func (m *Manager) removeProject(lib *Library, dir string) (SyncResult, error) {
	dir = filepath.Clean(dir)
	idx := -1
	for i, p := range lib.Projects {
		if sameCanonicalProjectPath(p.Dir, dir) {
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
