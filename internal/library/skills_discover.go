package library

import (
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"slices"
	"sort"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/meow-club/clowder-ai-air/internal/procutil"
)

const (
	maxSkillDigestFiles  = 200
	maxSkillDigestBytes  = 4 << 20
	maxSkillPreviewBytes = 64 << 10
	maxSkillPreviewFiles = 100
)

type skillDigestResult struct {
	id         string
	fileCount  int
	totalBytes int64
	incomplete bool
}

type discoveredSkillEntry struct {
	name         string
	group        *skillDirGroup
	path         string
	resolvedPath string
	digest       skillDigestResult
}

func shouldSkipSkillWalkDir(name string) bool {
	return name == ".git" || name == "node_modules"
}

func shouldSkipSkillMarker(name string) bool {
	return name == skillCopyMarker || name == legacyMagpieCopyMark
}

func resolveSkillDirPath(path string) string {
	cur := filepath.Clean(path)
	for i := 0; i < 8; i++ {
		target, isLink := procutil.ReadLink(cur)
		if !isLink || target == "" {
			break
		}
		if !filepath.IsAbs(target) {
			target = filepath.Join(filepath.Dir(cur), target)
		}
		next := filepath.Clean(target)
		if next == cur {
			break
		}
		cur = next
	}
	if resolved, err := filepath.EvalSymlinks(cur); err == nil && resolved != "" {
		return filepath.Clean(resolved)
	}
	return cur
}

func (m *Manager) skillDirDigestCached(dir string) skillDigestResult {
	resolved := resolveSkillDirPath(dir)
	if m.skillDigestCache != nil {
		key := procutil.PathKey(resolved)
		skillMD := filepath.Join(resolved, "SKILL.md")
		stampTarget := skillMD
		if _, err := os.Stat(skillMD); err != nil {
			stampTarget = ""
		}
		if stampTarget != "" {
			if cached, ok := m.skillDigestCache.getOrLoad(key, stampTarget, func() (skillDigestResult, bool) {
				return computeSkillDirDigest(resolved), true
			}); ok {
				return cached
			}
		}
	}
	return computeSkillDirDigest(resolved)
}

func computeSkillDirDigest(root string) skillDigestResult {
	h := sha256.New()
	var count int
	var total int64
	incomplete := false

	err := filepath.WalkDir(root, func(p string, d fs.DirEntry, walkErr error) error {
		if walkErr != nil {
			incomplete = true
			return nil
		}
		if p == root {
			return nil
		}
		base := d.Name()
		if d.IsDir() {
			if shouldSkipSkillWalkDir(base) {
				return filepath.SkipDir
			}
			return nil
		}
		if shouldSkipSkillMarker(base) {
			return nil
		}
		if d.Type()&os.ModeSymlink != 0 {
			incomplete = true
			return nil
		}
		rel, rerr := filepath.Rel(root, p)
		if rerr != nil {
			incomplete = true
			return nil
		}
		count++
		if count > maxSkillDigestFiles {
			incomplete = true
			return fs.SkipAll
		}
		info, ierr := d.Info()
		if ierr != nil {
			incomplete = true
			return nil
		}
		total += info.Size()
		if total > maxSkillDigestBytes {
			incomplete = true
			return fs.SkipAll
		}
		_, _ = io.WriteString(h, filepath.ToSlash(rel))
		_, _ = h.Write([]byte{0})
		f, ferr := os.Open(p)
		if ferr != nil {
			incomplete = true
			return nil
		}
		n, cerr := io.Copy(h, io.LimitReader(f, maxSkillDigestBytes-total+info.Size()+1))
		_ = f.Close()
		if cerr != nil {
			incomplete = true
			return nil
		}
		_, _ = h.Write([]byte{byte(n), 0})
		return nil
	})
	if err != nil && !errors.Is(err, fs.SkipAll) {
		incomplete = true
	}
	prefix := "sd_"
	if incomplete {
		prefix = "si_"
	}
	return skillDigestResult{
		id:         prefix + hex.EncodeToString(h.Sum(nil)[:8]),
		fileCount:  count,
		totalBytes: total,
		incomplete: incomplete,
	}
}

func (m *Manager) discoverSkillEntries(targets []*Target) map[string][]discoveredSkillEntry {
	byName := map[string][]discoveredSkillEntry{}
	for _, g := range groupSkillTargets(targets) {
		entries, err := os.ReadDir(g.primary.SkillsDir)
		if err != nil {
			continue
		}
		for _, ent := range entries {
			name := ent.Name()
			if strings.HasPrefix(name, ".") || validateSkillName(name) != nil {
				continue
			}
			full := filepath.Join(g.primary.SkillsDir, name)
			// Follow symlinks/junctions to verify it points to a directory.
			fi, serr := os.Stat(full)
			if serr != nil || !fi.IsDir() {
				continue
			}
			if m.isManagedSkillEntry(full, name) {
				continue
			}
			byName[name] = append(byName[name], discoveredSkillEntry{
				name:         name,
				group:        g,
				path:         full,
				resolvedPath: resolveSkillDirPath(full),
			})
		}
	}
	return byName
}

func (m *Manager) discoverSkillGroups(lib *Library, targets []*Target) []DiscoveredSkillGroup {
	libByName := make(map[string]Skill, len(lib.Skills))
	for _, sk := range lib.Skills {
		libByName[sk.Name] = sk
	}

	byName := m.discoverSkillEntries(targets)
	var groups []DiscoveredSkillGroup

	for name, entries := range byName {
		_, inLib := libByName[name]
		if inLib {
			libDir := m.skillPath(name)
			libResolved := resolveSkillDirPath(libDir)
			var differing []discoveredSkillEntry
			for _, e := range entries {
				// Zero-IO fast path: symlink/junction pointing at the exact same physical dir.
				if procutil.SamePath(e.resolvedPath, libResolved) {
					continue
				}
				e.digest = m.skillDirDigestCached(e.resolvedPath)
				differing = append(differing, e)
			}
			if len(differing) == 0 {
				continue
			}
			libDigest := m.skillDirDigestCached(libResolved)
			var finalDiff []discoveredSkillEntry
			for _, e := range differing {
				if e.digest.incomplete || libDigest.incomplete || e.digest.id != libDigest.id {
					finalDiff = append(finalDiff, e)
				}
			}
			if len(finalDiff) == 0 {
				continue
			}
			groups = append(groups, m.buildDiscoveredSkillGroup(name, finalDiff, libResolved, &libDigest))
			continue
		}

		// External-only skill: compute digests across shared physical dirs once.
		m.populateEntryDigests(entries)
		groups = append(groups, m.buildDiscoveredSkillGroup(name, entries, "", nil))
	}

	sort.Slice(groups, func(i, j int) bool {
		if groups[i].InLibrary != groups[j].InLibrary {
			return !groups[i].InLibrary
		}
		return groups[i].Name < groups[j].Name
	})
	return groups
}

func (m *Manager) populateEntryDigests(entries []discoveredSkillEntry) {
	if len(entries) == 0 {
		return
	}
	byPhysical := map[string]skillDigestResult{}
	for i := range entries {
		key := procutil.PathKey(entries[i].resolvedPath)
		if d, ok := byPhysical[key]; ok {
			entries[i].digest = d
			continue
		}
		d := m.skillDirDigestCached(entries[i].resolvedPath)
		byPhysical[key] = d
		entries[i].digest = d
	}
}

func (m *Manager) buildDiscoveredSkillGroup(name string, entries []discoveredSkillEntry, libDir string, libDigest *skillDigestResult) DiscoveredSkillGroup {
	grp := DiscoveredSkillGroup{
		Name:      name,
		InLibrary: libDigest != nil,
		Agents:    []string{},
		Variants:  []DiscoveredSkillVariant{},
	}
	byID := map[string]*DiscoveredSkillVariant{}
	var order []string
	allAgents := map[string]bool{}

	if libDigest != nil {
		_, desc, hasMD := m.readSkillMetaCached(libDir)
		v := DiscoveredSkillVariant{
			ID:                libDigest.id,
			Agents:            []string{},
			Description:       desc,
			HasSkillMD:        hasMD,
			FileCount:         libDigest.fileCount,
			TotalBytes:        libDigest.totalBytes,
			CompareIncomplete: libDigest.incomplete,
			SameAsLibrary:     true,
		}
		byID[v.ID] = &v
		order = append(order, v.ID)
		if libDigest.incomplete {
			grp.CompareIncomplete = true
		}
	}

	for _, e := range entries {
		agentID := e.group.primary.ID
		allAgents[agentID] = true
		v, ok := byID[e.digest.id]
		if !ok {
			_, desc, hasMD := m.readSkillMetaCached(e.resolvedPath)
			nv := DiscoveredSkillVariant{
				ID:                e.digest.id,
				Agents:            []string{},
				Description:       desc,
				HasSkillMD:        hasMD,
				FileCount:         e.digest.fileCount,
				TotalBytes:        e.digest.totalBytes,
				CompareIncomplete: e.digest.incomplete,
			}
			byID[nv.ID] = &nv
			v = byID[nv.ID]
			order = append(order, nv.ID)
		}
		if !slices.Contains(v.Agents, agentID) {
			v.Agents = append(v.Agents, agentID)
		}
		if e.digest.incomplete {
			grp.CompareIncomplete = true
		}
	}

	for _, id := range order {
		v := byID[id]
		if v.Agents == nil {
			v.Agents = []string{}
		}
		sort.Strings(v.Agents)
		grp.Variants = append(grp.Variants, *v)
	}
	for id := range allAgents {
		grp.Agents = append(grp.Agents, id)
	}
	sort.Strings(grp.Agents)
	if libDigest != nil {
		grp.HasDiff = true
	} else {
		grp.HasDiff = len(grp.Variants) > 1
	}
	return grp
}

func (m *Manager) findDiscoveredSkillEntry(targets []*Target, name, agentID, variantID string) (*discoveredSkillEntry, error) {
	byName := m.discoverSkillEntries(targets)
	entries := byName[name]
	if len(entries) == 0 {
		return nil, fmt.Errorf("discovered skill %q not found", name)
	}
	m.populateEntryDigests(entries)
	for i := range entries {
		e := &entries[i]
		matchesAgent := e.group.primary.ID == agentID || slices.ContainsFunc(e.group.members, func(t *Target) bool { return t.ID == agentID })
		if matchesAgent && e.digest.id == variantID {
			cp := *e
			return &cp, nil
		}
	}
	return nil, fmt.Errorf("selected variant %q for skill %q not found in agent %q (config may have changed; refresh and retry)", variantID, name, agentID)
}

// GetDiscoveredSkillPreview reads SKILL.md and a bounded file list for an external discovered skill.
// It resolves the directory strictly from a fresh local scan and never accepts caller-supplied paths.
func (m *Manager) GetDiscoveredSkillPreview(name, agentID, variantID string) (DiscoveredSkillPreview, error) {
	name = strings.TrimSpace(name)
	agentID = strings.TrimSpace(agentID)
	variantID = strings.TrimSpace(variantID)
	if err := validateSkillName(name); err != nil {
		return DiscoveredSkillPreview{}, err
	}
	if agentID == "" || variantID == "" {
		return DiscoveredSkillPreview{}, errors.New("agent and variantId are required")
	}

	entry, err := m.findDiscoveredSkillEntry(m.targets(), name, agentID, variantID)
	if err != nil {
		return DiscoveredSkillPreview{}, err
	}

	files := listSkillPreviewFiles(entry.resolvedPath)
	preview := DiscoveredSkillPreview{
		Name:      name,
		Agent:     entry.group.primary.ID,
		VariantID: entry.digest.id,
		Files:     files,
	}
	mdPath := filepath.Join(entry.resolvedPath, "SKILL.md")
	f, ferr := os.Open(mdPath)
	if ferr != nil {
		if os.IsNotExist(ferr) {
			return preview, nil
		}
		return DiscoveredSkillPreview{}, ferr
	}
	defer f.Close()

	buf, rerr := io.ReadAll(io.LimitReader(f, maxSkillPreviewBytes+1))
	if rerr != nil {
		return DiscoveredSkillPreview{}, rerr
	}
	preview.HasSkillMD = true
	if len(buf) > maxSkillPreviewBytes {
		buf = truncateUTF8(buf[:maxSkillPreviewBytes])
		preview.Truncated = true
	}
	preview.Content = string(buf)
	return preview, nil
}

func truncateUTF8(b []byte) []byte {
	for len(b) > 0 && !utf8.Valid(b) {
		b = b[:len(b)-1]
	}
	return b
}

func listSkillPreviewFiles(root string) []string {
	files := []string{}
	_ = filepath.WalkDir(root, func(p string, d fs.DirEntry, err error) error {
		if err != nil || p == root {
			return nil
		}
		base := d.Name()
		if d.IsDir() {
			if shouldSkipSkillWalkDir(base) {
				return filepath.SkipDir
			}
			return nil
		}
		if shouldSkipSkillMarker(base) {
			return nil
		}
		if len(files) >= maxSkillPreviewFiles {
			return fs.SkipAll
		}
		if rel, rerr := filepath.Rel(root, p); rerr == nil {
			files = append(files, filepath.ToSlash(rel))
		}
		return nil
	})
	sort.Strings(files)
	return files
}

// TakeoverDiscoveredSkill imports an unregistered external skill directory from sourceAgent
// (verifying variantID against a fresh disk scan), backs up existing unmanaged directories on
// checked targets using backupTreeRaw, and atomically replaces them while leaving unchecked
// agents untouched. Never calls bare ImportSkills.
func (m *Manager) TakeoverDiscoveredSkill(name, sourceAgent, variantID string, targetAgents []string) (SkillTakeoverResult, error) {
	name = strings.TrimSpace(name)
	sourceAgent = strings.TrimSpace(sourceAgent)
	variantID = strings.TrimSpace(variantID)
	if err := validateSkillName(name); err != nil {
		return SkillTakeoverResult{}, err
	}
	if sourceAgent == "" || variantID == "" {
		return SkillTakeoverResult{}, errors.New("sourceAgent and variantId are required")
	}
	selected := uniqueSortedStrings(targetAgents)
	if len(selected) == 0 {
		return SkillTakeoverResult{}, errors.New("at least one target agent must be selected")
	}

	m.mu.Lock()
	defer m.mu.Unlock()

	lib, isFresh, err := m.loadLocked()
	if err != nil {
		return SkillTakeoverResult{}, err
	}
	if slices.ContainsFunc(lib.Skills, func(s Skill) bool { return s.Name == name }) {
		return SkillTakeoverResult{}, fmt.Errorf("skill %q already exists in library; local diff view is read-only", name)
	}

	targets := m.targets()
	entry, err := m.findDiscoveredSkillEntry(targets, name, sourceAgent, variantID)
	if err != nil {
		return SkillTakeoverResult{}, err
	}
	if entry.digest.incomplete {
		return SkillTakeoverResult{}, fmt.Errorf("skill %q in %q exceeded comparison limits and cannot be auto-adopted", name, sourceAgent)
	}

	// Copy chosen variant into library root atomically.
	if err := os.MkdirAll(m.skillsRoot(), 0o755); err != nil {
		return SkillTakeoverResult{}, err
	}
	libDst := m.skillPath(name)
	tmpLib := libDst + ".tmp-" + generateShortID()
	if err := copyDirContents(entry.resolvedPath, tmpLib); err != nil {
		_ = removeAllForce(tmpLib)
		return SkillTakeoverResult{}, fmt.Errorf("copy skill to library: %w", err)
	}
	if err := procutil.RenameWithRetry(tmpLib, libDst); err != nil {
		_ = removeAllForce(tmpLib)
		return SkillTakeoverResult{}, fmt.Errorf("place skill in library: %w", err)
	}

	_, desc, _ := readSkillMeta(libDst)
	lib.Skills = append(lib.Skills, Skill{
		Name:        name,
		Description: desc,
		Agents:      selected,
		AllAgents:   false,
		Source:      "local",
		UpdatedAt:   time.Now().UTC().Format(time.RFC3339),
	})
	if err := m.materializeFreshBuiltinsLocked(lib, isFresh); err != nil {
		return SkillTakeoverResult{}, err
	}

	res := SkillTakeoverResult{
		Name: name,
		Sync: SyncResult{SyncedAt: time.Now().UTC()},
	}
	selectedSet := map[string]bool{}
	for _, id := range selected {
		selectedSet[id] = true
	}
	copyMode := lib.SkillMode == "copy"
	backupRoot := ""

	for _, g := range groupSkillTargets(targets) {
		targeted := slices.ContainsFunc(g.members, func(t *Target) bool { return selectedSet[t.ID] })
		if !targeted {
			continue
		}
		dst := filepath.Join(g.primary.SkillsDir, name)
		fi, lerr := os.Lstat(dst)
		var gerr error
		if lerr == nil && !m.isManagedSkillEntry(dst, name) {
			if backupRoot == "" {
				backupRoot = m.backupRootDir()
			}
			bDst := filepath.Join(backupRoot, g.primary.ID, name)
			if berr := backupTreeRaw(dst, bDst); berr != nil {
				gerr = fmt.Errorf("backup %s: %w", dst, berr)
			} else if perr := m.replaceUnmanagedSkillAtomic(libDst, dst, name, copyMode, fi); perr != nil {
				gerr = perr
			} else {
				res.Sync.Changed++
			}
		} else {
			changed, perr := m.placeSkill(libDst, dst, name, copyMode)
			if perr != nil {
				gerr = perr
			} else if changed {
				res.Sync.Changed++
			}
		}

		if gerr != nil {
			if res.Failed == nil {
				res.Failed = map[string]string{}
			}
			res.Failed[g.primary.ID] = gerr.Error()
			res.Sync.Problems = append(res.Sync.Problems, Problem{
				Scope:  g.primary.ID,
				Kind:   "skill",
				Item:   name,
				Path:   dst,
				Agents: g.memberIDs(),
				Error:  gerr.Error(),
			})
			continue
		}
		res.Agents = append(res.Agents, g.primary.ID)
		for _, member := range g.members {
			if lib.Applied == nil {
				lib.Applied = map[string]Applied{}
			}
			ap := lib.Applied[member.ID]
			if !slices.Contains(ap.Skills, name) {
				ap.Skills = append(ap.Skills, name)
				sort.Strings(ap.Skills)
				lib.Applied[member.ID] = ap
			}
		}
	}

	sort.Strings(res.Agents)
	res.BackupDir = backupRoot
	if err := m.saveLocked(lib); err != nil {
		return res, err
	}
	m.problems = res.Sync.Problems
	m.writeSeq++
	return res, nil
}

func (m *Manager) replaceUnmanagedSkillAtomic(src, dst, name string, asCopy bool, _ os.FileInfo) error {
	if err := ensureWritableSkillsDir(filepath.Dir(dst)); err != nil {
		return err
	}
	tmp := filepath.Join(filepath.Dir(dst), ".clowder-takeover-"+name+"-"+generateShortID())
	linked := false
	if !asCopy {
		if err := linkSkillDirFn(src, tmp); err == nil {
			linked = true
		}
	}
	if !linked {
		if err := copyDirContents(src, tmp); err != nil {
			_ = removeAllForce(tmp)
			return err
		}
		h, _ := hashDir(src)
		marker := fmt.Sprintf("copied from %s\nhash %s\n", src, h)
		if err := os.WriteFile(filepath.Join(tmp, skillCopyMarker), []byte(marker), 0o644); err != nil {
			_ = removeAllForce(tmp)
			return err
		}
	}
	if err := removeSkillEntry(dst); err != nil {
		_ = removeAllForce(tmp)
		return err
	}
	if err := procutil.RenameWithRetry(tmp, dst); err != nil {
		_ = removeAllForce(tmp)
		return err
	}
	return nil
}
