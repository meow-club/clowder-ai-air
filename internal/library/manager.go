package library

import (
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/i18n"
	"github.com/meow-club/clowder-ai-air/internal/procutil"
)

// Manager owns all reads, writes, and synchronization for one Clowder Library directory.
type Manager struct {
	mu             sync.Mutex
	problems       []Problem
	dir            string // e.g. ~/.clowder-l/library
	homeDir        string // user home dir (overridable in tests)
	magpieDir      string // default ~/.config/magpie (overridable in tests)
	usePATH        bool   // whether DetectTargets checks PATH (false in isolated tests)
	clowderBin     string
	onRouterChange func()
	routerStatsFn  func() map[string]MCPRouterServerInfo
	localeMu       sync.RWMutex
	localeFn       func() i18n.Locale
}

// SetClowderBin sets the executable path used when writing managed stdio entries such as clowder-router.
func (m *Manager) SetClowderBin(bin string) {
	m.mu.Lock()
	m.clowderBin = strings.TrimSpace(bin)
	m.mu.Unlock()
}

// SetRouterHooks registers callbacks so the MCP router runtime stays synchronized with library mutations
// and can report cached server tool counts into View().
func (m *Manager) SetRouterHooks(onChange func(), statsFn func() map[string]MCPRouterServerInfo) {
	m.mu.Lock()
	m.onRouterChange = onChange
	m.routerStatsFn = statsFn
	m.mu.Unlock()
}

// SetLocaleResolver wires the instance locale used for fresh/restored built-in instruction templates.
// Without a resolver the manager keeps the canonical zh-CN templates (deterministic for tests/CLI).
func (m *Manager) SetLocaleResolver(fn func() i18n.Locale) {
	m.localeMu.Lock()
	m.localeFn = fn
	m.localeMu.Unlock()
}

func (m *Manager) resolvedLocale() i18n.Locale {
	m.localeMu.RLock()
	fn := m.localeFn
	m.localeMu.RUnlock()
	if fn != nil {
		if loc := i18n.NormalizeLocale(string(fn())); loc != "" {
			return loc
		}
	}
	return i18n.LocaleZhCN
}

// Options customizes Manager paths (mostly for testing).
type Options struct {
	HomeDir     string
	MagpieDir   string
	DisablePATH bool
}

// DefaultDirForDB returns the library directory sibling to the Clowder SQLite DB file.
func DefaultDirForDB(dbPath string) string {
	if strings.TrimSpace(dbPath) == "" {
		return filepath.Join(procutil.HostHomeDir(), ".clowder-l", "library")
	}
	return filepath.Join(filepath.Dir(filepath.Clean(dbPath)), "library")
}

// NewManager creates a Library Manager rooted at dir.
func NewManager(dir string, opts ...Options) *Manager {
	home := procutil.HostHomeDir()
	var opt Options
	if len(opts) > 0 {
		opt = opts[0]
	}
	if opt.HomeDir != "" {
		home = opt.HomeDir
	}
	magpieDir := opt.MagpieDir
	if magpieDir == "" {
		magpieDir = filepath.Join(home, ".config", "magpie")
	}
	return &Manager{
		dir:       filepath.Clean(dir),
		homeDir:   filepath.Clean(home),
		magpieDir: filepath.Clean(magpieDir),
		usePATH:   !opt.DisablePATH,
	}
}

func (m *Manager) Dir() string { return m.dir }

func (m *Manager) metaPath() string { return filepath.Join(m.dir, "library.json") }

func (m *Manager) targets() []*Target {
	return DetectTargets(m.homeDir, m.usePATH)
}

func (m *Manager) loadLocked() (*Library, bool, error) {
	lib := &Library{
		Version:   1,
		SkillMode: "link",
		Instructions: Instructions{
			Agents: []string{},
		},
		MCP:      []MCPServer{},
		Skills:   []Skill{},
		Projects: []*Project{},
		Applied:  map[string]Applied{},
	}
	raw, err := os.ReadFile(m.metaPath())
	if err != nil {
		if os.IsNotExist(err) {
			lib.Instructions.Sets = defaultFreshInstructionSets(m.resolvedLocale())
			return lib, true, nil
		}
		return nil, false, fmt.Errorf("read library.json: %w", err)
	}
	if len(strings.TrimSpace(string(raw))) == 0 {
		lib.Instructions.Sets = defaultFreshInstructionSets(m.resolvedLocale())
		return lib, true, nil
	}
	if err := json.Unmarshal(raw, lib); err != nil {
		return nil, false, fmt.Errorf("parse library.json: %w", err)
	}
	if lib.SkillMode != "copy" {
		lib.SkillMode = "link"
	}
	if lib.Instructions.Agents == nil {
		lib.Instructions.Agents = []string{}
	}
	if lib.MCP == nil {
		lib.MCP = []MCPServer{}
	}
	if lib.Skills == nil {
		lib.Skills = []Skill{}
	}
	if lib.Projects == nil {
		lib.Projects = []*Project{}
	}
	if lib.Applied == nil {
		lib.Applied = map[string]Applied{}
	}
	// Legacy library.json without a "sets" field used to inherit the fresh defaults from
	// the pre-initialized struct; keep that behavior without resolving the locale on every read.
	if lib.Instructions.Sets == nil {
		lib.Instructions.Sets = defaultFreshInstructionSets(m.resolvedLocale())
	}
	ensureDefaultSet(lib)
	return lib, false, nil
}

func (m *Manager) materializeFreshBuiltinsLocked(lib *Library, isFresh bool) error {
	if !isFresh {
		return nil
	}
	for _, s := range lib.Instructions.Sets {
		tpl, ok := LookupBuiltinInstructionTemplate(s.ID)
		if !ok {
			continue
		}
		if _, err := os.Stat(m.setFilePath(s.ID)); os.IsNotExist(err) {
			if err := m.writeSetText(s.ID, tpl.ForLocale(m.resolvedLocale()).DefaultText); err != nil {
				return err
			}
		}
	}
	return nil
}

func (m *Manager) saveLocked(lib *Library) error {
	if err := os.MkdirAll(m.dir, 0o755); err != nil {
		return err
	}
	lib.Version = 1
	b, err := json.MarshalIndent(lib, "", "  ")
	if err != nil {
		return err
	}
	b = append(b, '\n')
	return atomicWriteFile(m.metaPath(), b, 0o644)
}

func (m *Manager) syncLocked(lib *Library, targets []*Target) SyncResult {
	res := SyncResult{SyncedAt: time.Now().UTC()}
	m.syncInstructions(lib, targets, &res)
	m.syncMCP(lib, targets, &res)
	m.syncSkills(lib, targets, &res)
	m.syncProjects(lib, &res)
	m.problems = res.Problems
	return res
}

func (m *Manager) mutateAndSync(fn func(lib *Library) error) (SyncResult, error) {
	m.mu.Lock()
	defer m.mu.Unlock()

	lib, isFresh, err := m.loadLocked()
	if err != nil {
		return SyncResult{}, err
	}
	if err := fn(lib); err != nil {
		return SyncResult{}, err
	}
	if err := m.materializeFreshBuiltinsLocked(lib, isFresh); err != nil {
		return SyncResult{}, err
	}
	if err := m.saveLocked(lib); err != nil {
		return SyncResult{}, err
	}
	res := m.syncLocked(lib, m.targets())
	if err := m.saveLocked(lib); err != nil {
		return res, err
	}
	return res, nil
}

func resourceAgents(ids []string, all bool) []string {
	if all {
		return []string{}
	}
	return uniqueSortedStrings(ids)
}

func problemEqual(a, b Problem) bool {
	return a.Scope == b.Scope &&
		a.Kind == b.Kind &&
		a.Item == b.Item &&
		a.Code == b.Code &&
		a.Path == b.Path &&
		a.Error == b.Error &&
		slices.Equal(a.Agents, b.Agents)
}

// SyncIfMissingForAllAgents only reconciles new assignments after detection.
func (m *Manager) SyncIfMissingForAllAgents() (ids []string, res SyncResult, err error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	defer func() {
		if err != nil {
			m.problems = append(res.Problems, Problem{Kind: "library", Error: err.Error()})
		}
	}()
	lib, _, err := m.loadLocked()
	if err != nil {
		return nil, res, err
	}
	var servers []MCPServer
	var skills []string
	for _, srv := range lib.MCP {
		if srv.AllAgents && !srv.Disabled {
			servers = append(servers, srv)
		}
	}
	for _, sk := range lib.Skills {
		if sk.AllAgents {
			skills = append(skills, sk.Name)
		}
	}
	if len(servers)+len(skills) == 0 {
		return nil, res, nil
	}
	targets := m.targets()
	for _, t := range targets {
		if !t.Installed {
			continue
		}
		ap := lib.Applied[t.ID]
		missingMCP := t.MCPPath != "" && slices.ContainsFunc(servers, func(s MCPServer) bool {
			return !slices.Contains(ap.MCP, s.Name) && validateMCPForFormat(t.MCPFormat, s) == nil
		})
		missingSkill := t.SkillsDir != "" && slices.ContainsFunc(skills, func(name string) bool { return !slices.Contains(ap.Skills, name) })
		if missingMCP || missingSkill {
			ids = append(ids, t.ID)
		}
	}
	if len(ids) == 0 {
		return nil, res, nil
	}
	previous := m.problems
	res = m.syncLocked(lib, targets)
	if res.Changed == 0 {
		// A user-owned skill remains a visible conflict, but only notify on a new warning.
		if len(res.Problems) == 0 || slices.EqualFunc(previous, res.Problems, problemEqual) {
			ids = nil
		}
		return ids, res, nil
	}
	return ids, res, m.saveLocked(lib)
}

// Sync synchronizes the entire library to all installed agents and configured projects.
func (m *Manager) Sync() (SyncResult, error) {
	return m.mutateAndSync(func(_ *Library) error { return nil })
}

// View returns the complete read-only snapshot for Web UI and CLI.
func (m *Manager) View() (View, error) {
	m.mu.Lock()
	defer m.mu.Unlock()

	lib, isFresh, err := m.loadLocked()
	if err != nil {
		return View{}, err
	}
	allTargets := m.targets()
	_, magpieErr := os.Stat(filepath.Join(m.magpieDir, "library.json"))
	loc := m.resolvedLocale()

	return View{
		Problems:              slices.Clone(m.problems),
		Dir:                   m.dir,
		SkillMode:             lib.SkillMode,
		Targets:               buildTargetInfoViews(allTargets, lib),
		InstrAgents:           nonNilStrings(lib.Instructions.Agents),
		InstrExtras:           cloneStringMap(lib.Instructions.Extras),
		InstrSets:             m.buildInstrSetViews(lib, isFresh, loc),
		BuiltinInstrTemplates: BuiltinInstructionTemplates(),
		MCP:                   buildMCPViews(lib),
		MCPRouter:             m.buildRouterViewLocked(lib, allTargets),
		DiscoveredMCP:         m.discoverUnmanagedMCP(lib, allTargets),
		Skills:                m.buildSkillViews(lib),
		Projects:              buildProjectViews(lib),
		MagpieDir:             m.magpieDir,
		MagpieDetected:        magpieErr == nil,
	}, nil
}

func buildTargetInfoViews(allTargets []*Target, lib *Library) []TargetInfo {
	targetInfos := make([]TargetInfo, 0, len(allTargets))
	for _, t := range allTargets {
		if t.Installed {
			info := t.ToInfo()
			info.AppliedMCP = lib.Applied[t.ID].MCP
			targetInfos = append(targetInfos, info)
		}
	}
	return targetInfos
}

func (m *Manager) buildInstrSetViews(lib *Library, isFresh bool, loc i18n.Locale) []InstrSetView {
	sets := make([]InstrSetView, 0, len(lib.Instructions.Sets))
	for _, s := range lib.Instructions.Sets {
		text := m.readSetTextForState(s.ID, isFresh)
		name := s.Name
		if s.ID == DefaultSetID && (strings.TrimSpace(name) == "" || name == "默认全局指令" || name == "Default Global Instructions") {
			name = i18n.Pick(loc, "默认全局指令", "Default Global Instructions")
		}
		tpl, isBuiltin := LookupBuiltinInstructionTemplate(s.ID)
		if isBuiltin {
			name = localizedBuiltinSetName(name, tpl, loc)
		}
		sets = append(sets, InstrSetView{
			ID:      s.ID,
			Name:    name,
			On:      s.On,
			Agents:  nonNilStrings(s.Agents),
			Picked:  s.Picked,
			Text:    text,
			Lines:   countNonEmptyLines(text),
			Builtin: isBuiltin,
		})
	}
	return sets
}

// localizedBuiltinSetName localizes untouched built-in set names for display without rewriting
// persisted metadata, while preserving any custom name the user has typed.
func localizedBuiltinSetName(stored string, tpl BuiltinInstrTemplate, loc i18n.Locale) string {
	name := strings.TrimSpace(stored)
	if name == "" || name == tpl.Name || (strings.TrimSpace(tpl.NameEn) != "" && name == tpl.NameEn) {
		return tpl.ForLocale(loc).Name
	}
	return stored
}

func (m *Manager) buildSkillViews(lib *Library) []SkillView {
	skills := make([]SkillView, 0, len(lib.Skills))
	for _, sk := range lib.Skills {
		p := m.skillPath(sk.Name)
		_, liveDesc, hasMD := readSkillMeta(p)
		desc := sk.Description
		if liveDesc != "" {
			desc = liveDesc
		}
		skills = append(skills, SkillView{
			Name:        sk.Name,
			Description: desc,
			Agents:      nonNilStrings(sk.Agents),
			AllAgents:   sk.AllAgents,
			PluginID:    sk.PluginID,
			Source:      sk.Source,
			Path:        p,
			HasSkillMD:  hasMD,
			UpdatedAt:   sk.UpdatedAt,
		})
	}
	sort.Slice(skills, func(i, j int) bool { return skills[i].Name < skills[j].Name })
	return skills
}

func buildMCPViews(lib *Library) []MCPServer {
	mcpList := make([]MCPServer, len(lib.MCP))
	copy(mcpList, lib.MCP)
	for i := range mcpList {
		mcpList[i].Agents = nonNilStrings(mcpList[i].Agents)
	}
	sort.Slice(mcpList, func(i, j int) bool { return mcpList[i].Name < mcpList[j].Name })
	return mcpList
}

func buildProjectViews(lib *Library) []ProjectView {
	projects := make([]ProjectView, 0, len(lib.Projects))
	for _, p := range lib.Projects {
		fi, serr := os.Stat(p.Dir)
		exists := serr == nil && fi.IsDir()
		_, inGit := gitOf(p.Dir)
		projects = append(projects, ProjectView{
			Dir:         p.Dir,
			Name:        filepath.Base(p.Dir),
			Exists:      exists,
			InGit:       inGit,
			Copy:        p.Copy,
			Instr:       p.Instr,
			InstrAgents: nonNilStrings(p.InstrAgents),
			Skills:      cloneStringSliceMap(p.Skills),
			Servers:     cloneStringSliceMap(p.Servers),
			PlacedCount: len(p.Placed) + len(p.MadeFiles) + len(p.InstrFiles),
		})
	}
	return projects
}

// ============================================================================
// Atomic file & backup utilities
// ============================================================================

func atomicWriteFile(path string, data []byte, perm os.FileMode) error {
	return procutil.WriteFileAtomic(path, data, perm)
}

func (m *Manager) backupFile(path string) error {
	data, err := os.ReadFile(path)
	if err != nil {
		return err
	}
	ts := time.Now().Format("2006-01-02_15-04-05")
	dst := filepath.Join(m.dir, "backups", ts, filepath.Base(path))
	if err := os.MkdirAll(filepath.Dir(dst), 0o755); err != nil {
		return err
	}
	return os.WriteFile(dst, data, 0o600)
}

func (m *Manager) backupDir(src string, sub ...string) error {
	if fi, err := os.Stat(src); err != nil || !fi.IsDir() {
		return err
	}
	ts := time.Now().Format("2006-01-02_15-04-05")
	parts := append([]string{m.dir, "backups", ts}, sub...)
	dst := filepath.Join(parts...)
	return copyDirContents(src, dst)
}

func nonNilStrings(in []string) []string {
	out := make([]string, len(in))
	copy(out, in)
	return out
}

func cloneStringSliceMap(in map[string][]string) map[string][]string {
	out := make(map[string][]string, len(in))
	for k, v := range in {
		out[k] = nonNilStrings(v)
	}
	return out
}

func uniqueSortedStrings(in []string) []string {
	if len(in) == 0 {
		return []string{}
	}
	seen := map[string]bool{}
	out := make([]string, 0, len(in))
	for _, s := range in {
		s = strings.TrimSpace(s)
		if s == "" || seen[s] {
			continue
		}
		seen[s] = true
		out = append(out, s)
	}
	sort.Strings(out)
	return out
}

func generateShortID() string {
	var b [5]byte
	_, _ = rand.Read(b[:])
	return hex.EncodeToString(b[:])
}
