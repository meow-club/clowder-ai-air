package library

import (
	"archive/tar"
	"compress/gzip"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"slices"
	"sort"
	"strings"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/netproxy"
	"github.com/meow-club/clowder-ai-air/internal/procutil"
)

const (
	skillCopyMarker      = ".clowder-library"
	legacyMagpieCopyMark = ".magpie-library"
)

var skillNameRe = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$`)

func validateSkillName(name string) error {
	name = strings.TrimSpace(name)
	if !skillNameRe.MatchString(name) {
		return fmt.Errorf("invalid skill name %q", name)
	}
	return nil
}

func (m *Manager) skillsRoot() string {
	return filepath.Join(m.dir, "skills")
}

func (m *Manager) skillPath(name string) string {
	return filepath.Join(m.skillsRoot(), name)
}

// readSkillMeta parses YAML frontmatter name and description from SKILL.md if present.
func readSkillMeta(skillDir string) (name, description string, hasSkillMD bool) {
	p := filepath.Join(skillDir, "SKILL.md")
	b, err := os.ReadFile(p)
	if err != nil {
		return "", "", false
	}
	hasSkillMD = true
	text := strings.ReplaceAll(string(b), "\r\n", "\n")
	if !strings.HasPrefix(text, "---\n") {
		return "", firstParagraph(text), true
	}
	rest := text[4:]
	end := strings.Index(rest, "\n---")
	if end < 0 {
		return "", firstParagraph(text), true
	}
	fm := rest[:end]
	lines := strings.Split(fm, "\n")
	for i := 0; i < len(lines); i++ {
		line := lines[i]
		k, v, ok := strings.Cut(line, ":")
		if !ok {
			continue
		}
		k = strings.TrimSpace(k)
		v = strings.TrimSpace(v)
		switch k {
		case "name":
			name = trimYAMLQuotes(v)
		case "description":
			if v == "|" || v == ">" || v == "|-" || v == ">-" || v == "" {
				var block []string
				for i+1 < len(lines) && (strings.HasPrefix(lines[i+1], " ") || strings.HasPrefix(lines[i+1], "\t") || strings.TrimSpace(lines[i+1]) == "") {
					i++
					trimmed := strings.TrimSpace(lines[i])
					if trimmed != "" {
						block = append(block, trimmed)
					}
				}
				description = strings.Join(block, " ")
			} else {
				description = trimYAMLQuotes(v)
			}
		}
	}
	if description == "" {
		body := strings.TrimSpace(rest[end+4:])
		description = firstParagraph(body)
	}
	return name, description, true
}

func trimYAMLQuotes(s string) string {
	s = strings.TrimSpace(s)
	if len(s) >= 2 && ((s[0] == '"' && s[len(s)-1] == '"') || (s[0] == '\'' && s[len(s)-1] == '\'')) {
		return s[1 : len(s)-1]
	}
	return s
}

func firstParagraph(s string) string {
	for _, line := range strings.Split(s, "\n") {
		t := strings.TrimSpace(strings.TrimLeft(line, "#"))
		if t != "" {
			if len([]rune(t)) > 160 {
				return string([]rune(t)[:160]) + "…"
			}
			return t
		}
	}
	return ""
}

type skillDirGroup struct {
	primary *Target
	members []*Target
}

func (m *Manager) syncSkills(lib *Library, targets []*Target, res *SyncResult) {
	if lib.Applied == nil {
		lib.Applied = map[string]Applied{}
	}
	copyMode := lib.SkillMode == "copy"
	for _, g := range groupSkillTargets(targets) {
		m.syncSkillGroup(lib, g, copyMode, res)
	}
}

func (g *skillDirGroup) memberIDs() []string {
	ids := make([]string, 0, len(g.members))
	for _, member := range g.members {
		ids = append(ids, member.ID)
	}
	return uniqueSortedStrings(ids)
}

func groupSkillTargets(targets []*Target) []*skillDirGroup {
	// Group installed targets by canonical skills directory so twins (agy + antigravity) sync once.
	var groups []*skillDirGroup
	byDir := map[string]*skillDirGroup{}
	for _, t := range targets {
		if !t.Installed || t.SkillsDir == "" {
			continue
		}
		key := procutil.PathKey(t.SkillsDir)
		g, ok := byDir[key]
		if !ok {
			g = &skillDirGroup{primary: t}
			byDir[key] = g
			groups = append(groups, g)
		}
		g.members = append(g.members, t)
	}
	return groups
}

func (m *Manager) syncSkillGroup(lib *Library, g *skillDirGroup, copyMode bool, res *SyncResult) {
	t := g.primary
	desired := map[string]bool{}
	for _, sk := range lib.Skills {
		for _, member := range g.members {
			if sk.AllAgents || slices.Contains(sk.Agents, member.ID) {
				desired[sk.Name] = true
				break
			}
		}
	}
	owned := map[string]bool{}
	for _, member := range g.members {
		for _, name := range lib.Applied[member.ID].Skills {
			owned[name] = true
		}
	}
	if len(desired) == 0 && len(owned) == 0 {
		return
	}
	if len(desired) > 0 {
		if err := ensureWritableSkillsDir(t.SkillsDir); err != nil {
			res.Problems = append(res.Problems, Problem{Scope: t.ID, Kind: "skill", Item: t.SkillsDir, Error: err.Error()})
			return
		}
	}
	for name := range owned {
		if desired[name] {
			continue
		}
		dst := filepath.Join(t.SkillsDir, name)
		if m.isManagedSkillEntry(dst, name) {
			if err := os.RemoveAll(dst); err != nil {
				res.Problems = append(res.Problems, Problem{Scope: t.ID, Kind: "skill", Item: name, Error: err.Error()})
			} else {
				res.Changed++
			}
		}
	}
	placed := m.placeDesiredSkills(g, desired, copyMode, res)
	for _, member := range g.members {
		ap := lib.Applied[member.ID]
		ap.Skills = append([]string(nil), placed...)
		lib.Applied[member.ID] = ap
	}
}

func (m *Manager) placeDesiredSkills(g *skillDirGroup, desired map[string]bool, copyMode bool, res *SyncResult) []string {
	t := g.primary
	agents := g.memberIDs()
	names := make([]string, 0, len(desired))
	for name := range desired {
		names = append(names, name)
	}
	sort.Strings(names)
	var placed []string
	for _, name := range names {
		src := m.skillPath(name)
		if fi, err := os.Stat(src); err != nil || !fi.IsDir() {
			res.Problems = append(res.Problems, Problem{Scope: t.ID, Kind: "skill", Item: name, Error: "skill folder missing from library"})
			continue
		}
		changed, err := m.placeSkill(src, filepath.Join(t.SkillsDir, name), name, copyMode)
		if err != nil {
			prob := Problem{Scope: t.ID, Kind: "skill", Item: name, Error: err.Error()}
			var uerr *unmanagedSkillError
			if errors.As(err, &uerr) {
				prob.Code = ProblemCodeSkillUnmanaged
				prob.Path = uerr.Path
				prob.Agents = nonNilStrings(agents)
			}
			res.Problems = append(res.Problems, prob)
			continue
		}
		if changed {
			res.Changed++
		}
		placed = append(placed, name)
	}
	return placed
}

func (m *Manager) isManagedSkillEntry(dst, name string) bool {
	fi, err := os.Lstat(dst)
	if err != nil {
		return false
	}
	if fi.Mode()&os.ModeSymlink != 0 {
		target, err := os.Readlink(dst)
		if err != nil {
			return false
		}
		if !filepath.IsAbs(target) {
			target = filepath.Join(filepath.Dir(dst), target)
		}
		clean := filepath.Clean(target)
		if procutil.SamePath(target, m.skillPath(name)) {
			return true
		}
		// Seamless takeover of legacy .clowder-v2 and Magpie skill symlinks
		if strings.Contains(clean, filepath.Join(".clowder-v2", "library", "skills", name)) {
			return true
		}
		if m.magpieDir != "" && procutil.SamePath(target, filepath.Join(m.magpieDir, "library", "skills", name)) {
			return true
		}
		if strings.Contains(clean, filepath.Join("magpie", "library", "skills", name)) {
			return true
		}
		return false
	}
	if fi.IsDir() {
		if _, err := os.Stat(filepath.Join(dst, skillCopyMarker)); err == nil {
			return true
		}
		if _, err := os.Stat(filepath.Join(dst, legacyMagpieCopyMark)); err == nil {
			return true
		}
	}
	return false
}

func (m *Manager) placeSkill(src, dst, name string, asCopy bool) (bool, error) {
	if err := ensureWritableSkillsDir(filepath.Dir(dst)); err != nil {
		return false, err
	}
	fi, err := os.Lstat(dst)
	exists := err == nil
	if err != nil && !os.IsNotExist(err) {
		return false, err
	}

	if exists {
		if !m.isManagedSkillEntry(dst, name) {
			return false, &unmanagedSkillError{Path: dst}
		}
		if !asCopy && fi.Mode()&os.ModeSymlink != 0 {
			if cur, rerr := os.Readlink(dst); rerr == nil && procutil.SamePath(cur, src) {
				return false, nil
			}
			_ = os.Remove(dst)
		} else if asCopy && fi.IsDir() && fi.Mode()&os.ModeSymlink == 0 {
			// Check hash marker to avoid redundant recopies
			wantHash, _ := hashDir(src)
			if curMark, rerr := os.ReadFile(filepath.Join(dst, skillCopyMarker)); rerr == nil && strings.Contains(string(curMark), "hash "+wantHash) {
				return false, nil
			}
			if err := os.RemoveAll(dst); err != nil {
				return false, err
			}
		} else {
			if err := os.RemoveAll(dst); err != nil {
				return false, err
			}
		}
	}

	if !asCopy {
		if err := os.Symlink(src, dst); err != nil {
			// Fall back to copy if symlink fails (e.g. restricted filesystem)
			asCopy = true
		} else {
			return true, nil
		}
	}

	if err := copyDirContents(src, dst); err != nil {
		return false, err
	}
	h, _ := hashDir(src)
	marker := fmt.Sprintf("copied from %s\nhash %s\n", src, h)
	if err := os.WriteFile(filepath.Join(dst, skillCopyMarker), []byte(marker), 0o644); err != nil {
		return false, err
	}
	return true, nil
}

func readDirLink(dir string) (string, bool) {
	fi, err := os.Lstat(dir)
	if err != nil {
		return "", false
	}
	if fi.Mode()&os.ModeSymlink != 0 {
		target, _ := os.Readlink(dir)
		return target, true
	}
	// Windows NTFS junctions may surface without ModeSymlink on some versions;
	// fall back to os.Readlink to detect any reparse link cleanly.
	if target, err := os.Readlink(dir); err == nil && target != "" {
		return target, true
	}
	return "", false
}

func probeDirWritable(dir string) error {
	f, err := os.CreateTemp(dir, ".clowder-write-probe-*")
	if err != nil {
		return err
	}
	name := f.Name()
	_ = f.Close()
	_ = os.Remove(name)
	return nil
}

// ensureWritableSkillsDir ensures dir exists as a writable directory.
// If dir itself is a symlink or junction pointing to a missing or unwritable target
// (for example, legacy installers linking ~/.claude/skills into read-only Program Files),
// it safely detaches only the link itself without touching the target directory and
// recreates dir as a regular writable directory. Writable user symlinks are preserved.
func ensureWritableSkillsDir(dir string) error {
	if target, isLink := readDirLink(dir); isLink {
		if err := probeDirWritable(dir); err == nil {
			return nil
		}
		if err := os.Remove(dir); err != nil {
			return fmt.Errorf("skills directory %s links to unwritable %q and could not be replaced: %w", dir, target, err)
		}
	}
	return os.MkdirAll(dir, 0o755)
}

func hashDir(root string) (string, error) {
	h := sha256.New()
	var files []string
	err := filepath.WalkDir(root, func(p string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if d.Name() == ".DS_Store" || d.Name() == skillCopyMarker || d.Name() == legacyMagpieCopyMark || d.Name() == ".git" {
			if d.IsDir() {
				return filepath.SkipDir
			}
			return nil
		}
		if !d.IsDir() {
			files = append(files, p)
		}
		return nil
	})
	if err != nil {
		return "", err
	}
	sort.Strings(files)
	for _, p := range files {
		rel, _ := filepath.Rel(root, p)
		_, _ = io.WriteString(h, rel+"\x00")
		if b, rerr := os.ReadFile(p); rerr == nil {
			h.Write(b)
		}
		_, _ = io.WriteString(h, "\x00")
	}
	return hex.EncodeToString(h.Sum(nil)[:8]), nil
}

func copyDirContents(src, dst string) error {
	if err := os.MkdirAll(dst, 0o755); err != nil {
		return err
	}
	return filepath.WalkDir(src, func(p string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		name := d.Name()
		if name == ".DS_Store" || name == ".git" || name == skillCopyMarker || name == legacyMagpieCopyMark {
			if d.IsDir() {
				return filepath.SkipDir
			}
			return nil
		}
		rel, err := filepath.Rel(src, p)
		if err != nil {
			return err
		}
		if rel == "." {
			return nil
		}
		target := filepath.Join(dst, rel)
		if d.IsDir() {
			return os.MkdirAll(target, 0o755)
		}
		info, err := d.Info()
		if err != nil {
			return err
		}
		// Resolve symlinks inside skill dirs cleanly
		if info.Mode()&os.ModeSymlink != 0 {
			realSrc, rerr := filepath.EvalSymlinks(p)
			if rerr != nil {
				return nil
			}
			rfi, serr := os.Stat(realSrc)
			if serr != nil {
				return nil
			}
			if rfi.IsDir() {
				return copyDirContents(realSrc, target)
			}
			p = realSrc
			info = rfi
		}
		return copyFile(p, target, info.Mode().Perm())
	})
}

func copyFile(src, dst string, mode fs.FileMode) error {
	if err := os.MkdirAll(filepath.Dir(dst), 0o755); err != nil {
		return err
	}
	in, err := os.Open(src)
	if err != nil {
		return err
	}
	defer in.Close()
	if mode == 0 {
		mode = 0o644
	}
	out, err := os.OpenFile(dst, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, mode)
	if err != nil {
		return err
	}
	if _, err := io.Copy(out, in); err != nil {
		_ = out.Close()
		return err
	}
	return out.Close()
}

const (
	skillBackupLinksFile  = "links.json"
	skillBackupContentDir = "content"
	skillBackupLinkFile   = "link-target.txt"
)

type backupLinkRecord struct {
	Rel    string `json:"rel"`
	Target string `json:"target"`
}

func (m *Manager) backupRootDir() string {
	ts := time.Now().Format("2006-01-02_15-04-05")
	return filepath.Join(m.dir, "backups", ts+"-"+generateShortID())
}

// writeBackupLinkTarget records a top-level symlink or junction target without following it.
func writeBackupLinkTarget(dst, target string) error {
	if strings.TrimSpace(target) == "" {
		return errors.New("link target is empty or unreadable")
	}
	tmp := dst + ".tmp-" + generateShortID()
	if err := os.MkdirAll(tmp, 0o755); err != nil {
		return err
	}
	content := target + "\n"
	if err := os.WriteFile(filepath.Join(tmp, skillBackupLinkFile), []byte(content), 0o600); err != nil {
		_ = removeAllForce(tmp)
		return err
	}
	if err := os.MkdirAll(filepath.Dir(dst), 0o755); err != nil {
		_ = removeAllForce(tmp)
		return err
	}
	if err := procutil.RenameWithRetry(tmp, dst); err != nil {
		_ = removeAllForce(tmp)
		return err
	}
	return nil
}

// backupTreeRaw creates a lossless backup of a directory without filtering .git,
// hidden files, or marker files, and without following symlinks or junctions.
// Directory contents are stored under <dst>/content/ and any link metadata is
// stored at <dst>/links.json so user files are never overwritten.
// Writes to a temporary sibling directory first and atomically renames into place.
func backupTreeRaw(src, dst string) error {
	if target, isLink := readDirLink(src); isLink {
		return writeBackupLinkTarget(dst, target)
	}
	fi, err := os.Lstat(src)
	if err != nil {
		return err
	}
	if !fi.IsDir() {
		return fmt.Errorf("backup source is not a directory: %s", src)
	}
	if err := os.MkdirAll(filepath.Dir(dst), 0o755); err != nil {
		return err
	}
	tmp := dst + ".tmp-" + generateShortID()
	contentDst := filepath.Join(tmp, skillBackupContentDir)
	if err := os.MkdirAll(contentDst, 0o755); err != nil {
		return err
	}
	var links []backupLinkRecord
	if err := copyTreeRawRecursive(src, src, contentDst, &links); err != nil {
		_ = removeAllForce(tmp)
		return err
	}
	if len(links) > 0 {
		b, err := json.MarshalIndent(links, "", "  ")
		if err != nil {
			_ = removeAllForce(tmp)
			return err
		}
		b = append(b, '\n')
		if err := os.WriteFile(filepath.Join(tmp, skillBackupLinksFile), b, 0o600); err != nil {
			_ = removeAllForce(tmp)
			return err
		}
	}
	if err := procutil.RenameWithRetry(tmp, dst); err != nil {
		_ = removeAllForce(tmp)
		return err
	}
	return nil
}

func copyTreeRawRecursive(root, src, dst string, links *[]backupLinkRecord) error {
	entries, err := os.ReadDir(src)
	if err != nil {
		return err
	}
	for _, entry := range entries {
		srcPath := filepath.Join(src, entry.Name())
		dstPath := filepath.Join(dst, entry.Name())
		rel, _ := filepath.Rel(root, srcPath)

		if target, isLink := readDirLink(srcPath); isLink {
			if err := os.Symlink(target, dstPath); err != nil {
				*links = append(*links, backupLinkRecord{Rel: filepath.ToSlash(rel), Target: target})
			}
			continue
		}
		fi, err := os.Lstat(srcPath)
		if err != nil {
			return err
		}
		if fi.IsDir() {
			if err := os.MkdirAll(dstPath, 0o755); err != nil {
				return err
			}
			if err := copyTreeRawRecursive(root, srcPath, dstPath, links); err != nil {
				return err
			}
			continue
		}
		if fi.Mode().IsRegular() {
			if err := copyFile(srcPath, dstPath, fi.Mode().Perm()); err != nil {
				return err
			}
			continue
		}
		// Preserve non-regular metadata record without hanging on special files.
		*links = append(*links, backupLinkRecord{Rel: filepath.ToSlash(rel), Target: "mode:" + fi.Mode().String()})
	}
	return nil
}

// removeAllForce removes a directory tree, clearing read-only bits on Windows if needed
// (for example, .git/objects/* pack/object files).
func removeAllForce(path string) error {
	err := os.RemoveAll(path)
	if err == nil {
		return nil
	}
	_ = filepath.WalkDir(path, func(p string, d fs.DirEntry, walkErr error) error {
		if walkErr != nil {
			return nil
		}
		if target, isLink := readDirLink(p); isLink && target != "" {
			return nil
		}
		if fi, statErr := os.Lstat(p); statErr == nil {
			_ = os.Chmod(p, fi.Mode()|0o200)
		}
		return nil
	})
	return os.RemoveAll(path)
}

// stageSkillEntry prepares a managed skill symlink or copy in a sibling path next to dst.
func stageSkillEntry(src, staged string, asCopy bool) error {
	if !asCopy {
		if err := os.Symlink(src, staged); err == nil {
			return nil
		}
		// Fall back to copy if symlink creation fails (e.g. restricted Windows privilege).
	}
	if err := copyDirContents(src, staged); err != nil {
		_ = removeAllForce(staged)
		return err
	}
	h, _ := hashDir(src)
	marker := fmt.Sprintf("copied from %s\nhash %s\n", src, h)
	if err := os.WriteFile(filepath.Join(staged, skillCopyMarker), []byte(marker), 0o644); err != nil {
		_ = removeAllForce(staged)
		return err
	}
	return nil
}

type stagedSkillCandidate struct {
	Name        string
	Description string
	Source      string
	Subpath     string
	SrcDir      string
}

// prepareSkillImport fetches/scans the source outside m.mu and returns discovered skills.
func (m *Manager) prepareSkillImport(ctx context.Context, source string) ([]stagedSkillCandidate, func(), error) {
	source = strings.TrimSpace(source)
	if source == "" {
		return nil, nil, errors.New("skill source is required")
	}

	scanRoot, resolvedSource, cleanup, err := m.resolveSkillImportRoot(ctx, source)
	if err != nil {
		return nil, nil, err
	}

	foundDirs := discoverSkillDirs(scanRoot)
	if len(foundDirs) == 0 {
		if cleanup != nil {
			cleanup()
		}
		return nil, nil, fmt.Errorf("no SKILL.md found in %s", source)
	}
	sort.Strings(foundDirs)

	var candidates []stagedSkillCandidate
	for _, dir := range foundDirs {
		metaName, desc, _ := readSkillMeta(dir)
		skillName := filepath.Base(dir)
		if dir == scanRoot && metaName != "" {
			skillName = metaName
		}
		skillName = sanitizeSkillName(skillName)
		if err := validateSkillName(skillName); err != nil {
			continue
		}
		rel, _ := filepath.Rel(scanRoot, dir)
		if rel == "." {
			rel = ""
		}
		candidates = append(candidates, stagedSkillCandidate{
			Name:        skillName,
			Description: desc,
			Source:      resolvedSource,
			Subpath:     rel,
			SrcDir:      dir,
		})
	}
	if len(candidates) == 0 {
		if cleanup != nil {
			cleanup()
		}
		return nil, nil, fmt.Errorf("no valid skills could be imported from %s", source)
	}
	return candidates, cleanup, nil
}

func (m *Manager) resolveSkillImportRoot(ctx context.Context, source string) (scanRoot, resolvedSource string, cleanup func(), err error) {
	expanded := expandHome(source, m.homeDir)
	if fi, err := os.Stat(expanded); err == nil && fi.IsDir() {
		return expanded, expanded, nil, nil
	}
	gitURL := normalizeGitSource(source)
	if gitURL == "" {
		return "", "", nil, fmt.Errorf("source %q not found locally and not a valid git/GitHub repo", source)
	}
	tmpDir, err := os.MkdirTemp("", "clowder-skill-import-*")
	if err != nil {
		return "", "", nil, err
	}
	if err := fetchSkillRepo(ctx, gitURL, tmpDir); err != nil {
		_ = os.RemoveAll(tmpDir)
		return "", "", nil, err
	}
	return tmpDir, gitURL, func() { _ = os.RemoveAll(tmpDir) }, nil
}

func discoverSkillDirs(scanRoot string) []string {
	if _, err := os.Stat(filepath.Join(scanRoot, "SKILL.md")); err == nil {
		return []string{scanRoot}
	}
	var foundDirs []string
	_ = filepath.WalkDir(scanRoot, func(p string, d fs.DirEntry, err error) error {
		if err != nil {
			return nil
		}
		if d.IsDir() {
			base := d.Name()
			if base == ".git" || base == "node_modules" || strings.HasPrefix(base, ".") && p != scanRoot {
				return filepath.SkipDir
			}
			return nil
		}
		if d.Name() == "SKILL.md" {
			foundDirs = append(foundDirs, filepath.Dir(p))
		}
		return nil
	})
	return foundDirs
}

var skillGitHubCodeloadBase = "https://codeload.github.com"

func parseGitHubRepoURL(raw string) (owner, repo string, ok bool) {
	u, err := url.Parse(strings.TrimSpace(raw))
	if err != nil || u == nil || u.User != nil {
		return "", "", false
	}
	if !strings.EqualFold(u.Scheme, "https") && !strings.EqualFold(u.Scheme, "http") {
		return "", "", false
	}
	if !strings.EqualFold(u.Host, "github.com") {
		return "", "", false
	}
	parts := strings.Split(strings.Trim(u.Path, "/"), "/")
	if len(parts) != 2 {
		return "", "", false
	}
	owner = strings.TrimSpace(parts[0])
	repo = strings.TrimSuffix(strings.TrimSpace(parts[1]), ".git")
	if owner == "" || repo == "" || strings.Contains(owner, "..") || strings.Contains(repo, "..") {
		return "", "", false
	}
	return owner, repo, true
}

func fetchSkillRepo(ctx context.Context, gitURL, destDir string) error {
	if owner, repo, ok := parseGitHubRepoURL(gitURL); ok {
		httpErr := downloadGitHubTarballForSkill(ctx, owner, repo, destDir)
		if httpErr == nil {
			return nil
		}
		_ = os.RemoveAll(destDir)
		_ = os.MkdirAll(destDir, 0o755)
		if _, lookErr := exec.LookPath("git"); lookErr != nil {
			return fmt.Errorf("download %s: %w (git not installed for fallback)", gitURL, httpErr)
		}
		if gitErr := gitCloneSkillRepo(ctx, gitURL, destDir); gitErr != nil {
			return fmt.Errorf("download %s failed (http: %v; git fallback: %v)", gitURL, httpErr, gitErr)
		}
		return nil
	}
	return gitCloneSkillRepo(ctx, gitURL, destDir)
}

func gitCloneSkillRepo(ctx context.Context, gitURL, destDir string) error {
	cloneCtx, cancel := context.WithTimeout(ctx, 60*time.Second)
	defer cancel()
	cmd := procutil.CommandContext(cloneCtx, "git", "clone", "--depth", "1", gitURL, destDir)
	env := os.Environ()
	if strings.HasPrefix(strings.ToLower(gitURL), "http://") || strings.HasPrefix(strings.ToLower(gitURL), "https://") {
		env = netproxy.ApplyProxyEnv(env, gitURL)
	}
	cmd.Env = append(env, "GIT_TERMINAL_PROMPT=0")
	if out, err := cmd.CombinedOutput(); err != nil {
		return fmt.Errorf("git clone %s: %v (%s)", gitURL, err, strings.TrimSpace(string(out)))
	}
	return nil
}

func downloadGitHubTarballForSkill(ctx context.Context, owner, repo, destDir string) error {
	tctx, cancel := context.WithTimeout(ctx, 60*time.Second)
	defer cancel()
	tarURL := strings.TrimRight(skillGitHubCodeloadBase, "/") + "/" + url.PathEscape(owner) + "/" + url.PathEscape(repo) + "/tar.gz/HEAD"
	client := netproxy.NewHTTPClient(60 * time.Second)
	req, err := http.NewRequestWithContext(tctx, http.MethodGet, tarURL, nil)
	if err != nil {
		return err
	}
	resp, err := client.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return fmt.Errorf("HTTP %d", resp.StatusCode)
	}
	gr, err := gzip.NewReader(io.LimitReader(resp.Body, 64*1024*1024))
	if err != nil {
		return err
	}
	defer gr.Close()
	absDest, err := filepath.Abs(destDir)
	if err != nil {
		return err
	}
	tr := tar.NewReader(gr)
	for {
		hdr, err := tr.Next()
		if err == io.EOF {
			break
		}
		if err != nil {
			return err
		}
		target := filepath.Join(absDest, filepath.FromSlash(hdr.Name))
		if !procutil.HasPathPrefix(target, absDest) {
			return fmt.Errorf("tar path escapes destination: %s", hdr.Name)
		}
		switch hdr.Typeflag {
		case tar.TypeDir:
			if err := os.MkdirAll(target, 0o755); err != nil {
				return err
			}
		case tar.TypeReg:
			if err := os.MkdirAll(filepath.Dir(target), 0o755); err != nil {
				return err
			}
			out, err := os.OpenFile(target, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, os.FileMode(hdr.Mode)&0o755|0o644)
			if err != nil {
				return err
			}
			_, copyErr := io.Copy(out, io.LimitReader(tr, 32*1024*1024))
			closeErr := out.Close()
			if copyErr != nil {
				return copyErr
			}
			if closeErr != nil {
				return closeErr
			}
		}
	}
	entries, err := os.ReadDir(absDest)
	if err == nil && len(entries) == 1 && entries[0].IsDir() {
		inner := filepath.Join(absDest, entries[0].Name())
		tmpInner := filepath.Join(absDest, fmt.Sprintf(".clowder-unwrap-%d", time.Now().UnixNano()))
		if os.Rename(inner, tmpInner) == nil {
			inner = tmpInner
		}
		subEntries, _ := os.ReadDir(inner)
		for _, se := range subEntries {
			_ = os.Rename(filepath.Join(inner, se.Name()), filepath.Join(absDest, se.Name()))
		}
		_ = os.RemoveAll(inner)
	}
	return nil
}

func normalizeGitSource(s string) string {
	s = strings.TrimSpace(s)
	if strings.HasPrefix(s, "https://") || strings.HasPrefix(s, "http://") || strings.HasPrefix(s, "git@") || strings.HasPrefix(s, "ssh://") {
		return s
	}
	if strings.HasPrefix(s, "github:") {
		s = strings.TrimPrefix(s, "github:")
	}
	// owner/repo shorthand
	if regexp.MustCompile(`^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$`).MatchString(s) {
		return "https://github.com/" + s + ".git"
	}
	return ""
}

func sanitizeSkillName(s string) string {
	s = strings.TrimSpace(strings.ToLower(s))
	s = regexp.MustCompile(`[^a-z0-9._-]+`).ReplaceAllString(s, "-")
	s = strings.Trim(s, "-.")
	if len(s) > 64 {
		s = s[:64]
	}
	return s
}

func expandHome(p, homeDir string) string {
	if p == "~" {
		return homeDir
	}
	if strings.HasPrefix(p, "~/") {
		return filepath.Join(homeDir, p[2:])
	}
	return p
}
