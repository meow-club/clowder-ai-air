package library

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"sort"
	"strings"
	"sync"
	"time"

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
			Sets:   defaultFreshInstructionSets(),
		},
		MCP:      []MCPServer{},
		Skills:   []Skill{},
		Projects: []*Project{},
		Applied:  map[string]Applied{},
	}
	raw, err := os.ReadFile(m.metaPath())
	if err != nil {
		if os.IsNotExist(err) {
			return lib, true, nil
		}
		return nil, false, fmt.Errorf("read library.json: %w", err)
	}
	if len(strings.TrimSpace(string(raw))) == 0 {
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
			if err := m.writeSetText(s.ID, tpl.DefaultText); err != nil {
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
		if len(res.Problems) == 0 || slices.Equal(previous, res.Problems) {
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
	targetInfos := make([]TargetInfo, 0, len(allTargets))
	for _, t := range allTargets {
		if t.Installed {
			info := t.ToInfo()
			info.AppliedMCP = lib.Applied[t.ID].MCP
			targetInfos = append(targetInfos, info)
		}
	}

	// Build instruction set views
	sets := make([]InstrSetView, 0, len(lib.Instructions.Sets))
	for _, s := range lib.Instructions.Sets {
		text := m.readSetTextForState(s.ID, isFresh)
		name := s.Name
		if s.ID == DefaultSetID && strings.TrimSpace(name) == "" {
			name = "默认全局指令"
		}
		_, isBuiltin := LookupBuiltinInstructionTemplate(s.ID)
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

	// Build skill views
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
			Source:      sk.Source,
			Path:        p,
			HasSkillMD:  hasMD,
			UpdatedAt:   sk.UpdatedAt,
		})
	}
	sort.Slice(skills, func(i, j int) bool { return skills[i].Name < skills[j].Name })

	// Build MCP list
	mcpList := make([]MCPServer, len(lib.MCP))
	copy(mcpList, lib.MCP)
	for i := range mcpList {
		mcpList[i].Agents = nonNilStrings(mcpList[i].Agents)
	}
	sort.Slice(mcpList, func(i, j int) bool { return mcpList[i].Name < mcpList[j].Name })

	// Build project views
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

	_, magpieErr := os.Stat(filepath.Join(m.magpieDir, "library.json"))

	return View{
		Problems:              slices.Clone(m.problems),
		Dir:                   m.dir,
		SkillMode:             lib.SkillMode,
		Targets:               targetInfos,
		InstrAgents:           nonNilStrings(lib.Instructions.Agents),
		InstrExtras:           cloneStringMap(lib.Instructions.Extras),
		InstrSets:             sets,
		BuiltinInstrTemplates: BuiltinInstructionTemplates(),
		MCP:                   mcpList,
		MCPRouter:             m.buildRouterViewLocked(lib, allTargets),
		DiscoveredMCP:         m.discoverUnmanagedMCP(lib, allTargets),
		Skills:                skills,
		Projects:              projects,
		MagpieDir:             m.magpieDir,
		MagpieDetected:        magpieErr == nil,
	}, nil
}

// ============================================================================
// Instructions Mutations
// ============================================================================

func (m *Manager) SetInstructionAgents(agents []string) (SyncResult, error) {
	cleaned := uniqueSortedStrings(agents)
	return m.mutateAndSync(func(lib *Library) error {
		lib.Instructions.Agents = cleaned
		return nil
	})
}

func (m *Manager) CreateInstructionSet(name, text string, agents []string, on bool) (InstrSet, SyncResult, error) {
	name = strings.TrimSpace(name)
	if name == "" {
		return InstrSet{}, SyncResult{}, errors.New("instruction set name is required")
	}
	id := generateShortID()
	var created InstrSet
	res, err := m.mutateAndSync(func(lib *Library) error {
		for _, s := range lib.Instructions.Sets {
			if s.ID == id {
				id = generateShortID()
			}
		}
		if err := m.writeSetText(id, text); err != nil {
			return err
		}
		picked := len(agents) > 0
		created = InstrSet{
			ID:     id,
			Name:   name,
			On:     on,
			Agents: uniqueSortedStrings(agents),
			Picked: picked,
		}
		lib.Instructions.Sets = append(lib.Instructions.Sets, created)
		return nil
	})
	return created, res, err
}

type UpdateInstrSetInput struct {
	Name   *string
	Text   *string
	On     *bool
	Agents *[]string
	Picked *bool
}

func (m *Manager) UpdateInstructionSet(id string, in UpdateInstrSetInput) (SyncResult, error) {
	if strings.TrimSpace(id) == "" {
		id = DefaultSetID
	}
	return m.mutateAndSync(func(lib *Library) error {
		idx := -1
		for i, s := range lib.Instructions.Sets {
			if s.ID == id {
				idx = i
				break
			}
		}
		if idx < 0 {
			return fmt.Errorf("instruction set %q not found", id)
		}
		s := &lib.Instructions.Sets[idx]
		if in.Name != nil {
			s.Name = strings.TrimSpace(*in.Name)
		}
		if in.On != nil {
			s.On = *in.On
		}
		if in.Agents != nil {
			s.Agents = uniqueSortedStrings(*in.Agents)
			if in.Picked == nil {
				s.Picked = true
			}
		}
		if in.Picked != nil {
			s.Picked = *in.Picked
			if !s.Picked {
				s.Agents = nil
			}
		}
		if in.Text != nil {
			if err := m.writeSetText(id, *in.Text); err != nil {
				return err
			}
		}
		return nil
	})
}

func (m *Manager) DeleteInstructionSet(id string) (SyncResult, error) {
	if id == "" || id == DefaultSetID {
		return SyncResult{}, errors.New("cannot delete the default instruction set")
	}
	return m.mutateAndSync(func(lib *Library) error {
		idx := -1
		for i, s := range lib.Instructions.Sets {
			if s.ID == id {
				idx = i
				break
			}
		}
		if idx < 0 {
			return fmt.Errorf("instruction set %q not found", id)
		}
		_ = m.backupFile(m.setFilePath(id))
		_ = os.Remove(m.setFilePath(id))
		lib.Instructions.Sets = slices.Delete(lib.Instructions.Sets, idx, idx+1)
		return nil
	})
}

// RestoreBuiltinInstructionSet adds a built-in starter instruction set if missing,
// or resets its markdown text back to the built-in template (backing up any existing content first).
func (m *Manager) RestoreBuiltinInstructionSet(id string) (InstrSet, SyncResult, error) {
	tpl, ok := LookupBuiltinInstructionTemplate(id)
	if !ok {
		return InstrSet{}, SyncResult{}, fmt.Errorf("unknown built-in instruction template %q", id)
	}
	var restored InstrSet
	res, err := m.mutateAndSync(func(lib *Library) error {
		_ = m.backupFile(m.setFilePath(tpl.ID))
		if err := m.writeSetText(tpl.ID, tpl.DefaultText); err != nil {
			return err
		}
		for i := range lib.Instructions.Sets {
			if lib.Instructions.Sets[i].ID == tpl.ID {
				if strings.TrimSpace(lib.Instructions.Sets[i].Name) == "" {
					lib.Instructions.Sets[i].Name = tpl.Name
				}
				lib.Instructions.Sets[i].On = true
				restored = lib.Instructions.Sets[i]
				return nil
			}
		}
		restored = InstrSet{
			ID:   tpl.ID,
			Name: tpl.Name,
			On:   true,
		}
		lib.Instructions.Sets = append(lib.Instructions.Sets, restored)
		return nil
	})
	return restored, res, err
}

// UpsertManagedInstructionSet creates or updates an instruction set with a stable explicit ID
// (e.g. synced companion living memories) and synchronizes it to external CLIs.
func (m *Manager) UpsertManagedInstructionSet(id, name, text string, agents []string, on bool) (SyncResult, error) {
	id = strings.TrimSpace(id)
	if id == "" || id == DefaultSetID {
		return SyncResult{}, errors.New("managed instruction set id is required")
	}
	name = strings.TrimSpace(name)
	if name == "" {
		name = id
	}
	return m.mutateAndSync(func(lib *Library) error {
		if err := m.writeSetText(id, text); err != nil {
			return err
		}
		picked := len(agents) > 0
		sortedAgents := uniqueSortedStrings(agents)
		for i := range lib.Instructions.Sets {
			if lib.Instructions.Sets[i].ID == id {
				lib.Instructions.Sets[i].Name = name
				lib.Instructions.Sets[i].On = on
				lib.Instructions.Sets[i].Picked = picked
				if picked {
					lib.Instructions.Sets[i].Agents = sortedAgents
				} else {
					lib.Instructions.Sets[i].Agents = nil
				}
				return nil
			}
		}
		set := InstrSet{
			ID:     id,
			Name:   name,
			On:     on,
			Picked: picked,
		}
		if picked {
			set.Agents = sortedAgents
		}
		lib.Instructions.Sets = append(lib.Instructions.Sets, set)
		return nil
	})
}

// RemoveManagedInstructionSet removes a managed instruction set if present and re-syncs external CLIs.
func (m *Manager) RemoveManagedInstructionSet(id string) (SyncResult, error) {
	id = strings.TrimSpace(id)
	if id == "" || id == DefaultSetID {
		return SyncResult{}, nil
	}
	return m.mutateAndSync(func(lib *Library) error {
		idx := -1
		for i, s := range lib.Instructions.Sets {
			if s.ID == id {
				idx = i
				break
			}
		}
		if idx < 0 {
			return nil
		}
		_ = m.backupFile(m.setFilePath(id))
		_ = os.Remove(m.setFilePath(id))
		lib.Instructions.Sets = slices.Delete(lib.Instructions.Sets, idx, idx+1)
		return nil
	})
}

// ============================================================================
// MCP Mutations
// ============================================================================

func (m *Manager) UpsertMCP(srv MCPServer) (SyncResult, error) {
	return m.upsertMCP(srv, false)
}

// UpsertBuiltinMCP keeps the user's scope when reinstalling a bundled server.
func (m *Manager) UpsertBuiltinMCP(srv MCPServer) (SyncResult, error) {
	srv.AllAgents = true
	return m.upsertMCP(srv, true)
}

func (m *Manager) upsertMCP(srv MCPServer, builtin bool) (SyncResult, error) {
	srv.Name = strings.TrimSpace(srv.Name)
	if err := validateServerName(srv.Name); err != nil {
		return SyncResult{}, err
	}
	srv.Transport = normalizeTransport(srv)
	if srv.Remote() {
		srv.URL = strings.TrimSpace(srv.URL)
		if srv.URL == "" {
			return SyncResult{}, errors.New("URL is required for http/sse MCP server")
		}
		srv.Command = ""
		srv.Args = nil
		srv.Env = nil
	} else {
		srv.Command = strings.TrimSpace(srv.Command)
		if srv.Command == "" {
			return SyncResult{}, errors.New("command is required for stdio MCP server")
		}
		srv.URL = ""
		srv.Headers = nil
	}
	if normRoute, err := NormalizeRouteMode(srv.RouteMode); err != nil {
		return SyncResult{}, err
	} else {
		srv.RouteMode = normRoute
	}
	srv.Agents = resourceAgents(srv.Agents, srv.AllAgents)

	res, err := m.mutateAndSync(func(lib *Library) error {
		for i, existing := range lib.MCP {
			if existing.Name == srv.Name {
				if builtin {
					srv.AllAgents, srv.Agents = existing.AllAgents, existing.Agents
					if !srv.AllAgents && existing.Disabled && len(srv.Agents) == 0 {
						srv.Agents = existing.PausedAgents
					}
					if srv.RouteMode == "" {
						srv.RouteMode = existing.RouteMode
					}
				}
				lib.MCP[i] = srv
				return nil
			}
		}
		lib.MCP = append(lib.MCP, srv)
		return nil
	})
	if err == nil {
		m.notifyRouterChanged()
	}
	return res, err
}

func (m *Manager) SetMCPAgents(name string, agents []string, all bool) (SyncResult, error) {
	cleaned := resourceAgents(agents, all)
	res, err := m.mutateAndSync(func(lib *Library) error {
		for i := range lib.MCP {
			if lib.MCP[i].Name == name {
				lib.MCP[i].AllAgents = all
				lib.MCP[i].Agents = cleaned
				lib.MCP[i].PausedAgents = nil
				if all || len(cleaned) > 0 {
					lib.MCP[i].Disabled = false
				}
				return nil
			}
		}
		return fmt.Errorf("MCP server %q not found", name)
	})
	if err == nil {
		m.notifyRouterChanged()
	}
	return res, err
}

func (m *Manager) ToggleMCP(name string, enabled bool) (SyncResult, error) {
	res, err := m.mutateAndSync(func(lib *Library) error {
		for i := range lib.MCP {
			if lib.MCP[i].Name != name {
				continue
			}
			s := &lib.MCP[i]
			if !enabled {
				if !s.Disabled {
					s.PausedAgents = append([]string(nil), s.Agents...)
					s.Disabled = true
				}
			} else {
				s.Disabled = false
				if !s.AllAgents && len(s.Agents) == 0 && len(s.PausedAgents) > 0 {
					s.Agents = append([]string(nil), s.PausedAgents...)
				}
				s.PausedAgents = nil
			}
			return nil
		}
		return fmt.Errorf("MCP server %q not found", name)
	})
	if err == nil {
		m.notifyRouterChanged()
	}
	return res, err
}

func (m *Manager) DeleteMCP(name string) (SyncResult, error) {
	res, err := m.mutateAndSync(func(lib *Library) error {
		idx := -1
		for i, s := range lib.MCP {
			if s.Name == name {
				idx = i
				break
			}
		}
		if idx < 0 {
			return fmt.Errorf("MCP server %q not found", name)
		}
		lib.MCP = slices.Delete(lib.MCP, idx, idx+1)
		for _, p := range lib.Projects {
			delete(p.Servers, name)
		}
		return nil
	})
	if err == nil {
		m.notifyRouterChanged()
	}
	return res, err
}

// ============================================================================
// Skills Mutations
// ============================================================================

func (m *Manager) ImportSkills(ctx context.Context, source string, agents []string, all bool) ([]Skill, SyncResult, error) {
	cleanedAgents := resourceAgents(agents, all)
	imported, err := m.importSkillFromSource(ctx, source, cleanedAgents)
	if err != nil {
		return nil, SyncResult{}, err
	}
	res, err := m.mutateAndSync(func(lib *Library) error {
		for idx := range imported {
			imported[idx].AllAgents = all
			sk := imported[idx]
			found := false
			for i := range lib.Skills {
				if lib.Skills[i].Name == sk.Name {
					lib.Skills[i].Agents = cleanedAgents
					lib.Skills[i].AllAgents = all
					lib.Skills[i].Description = sk.Description
					lib.Skills[i].Source = sk.Source
					lib.Skills[i].Subpath = sk.Subpath
					lib.Skills[i].UpdatedAt = sk.UpdatedAt
					found = true
					break
				}
			}
			if !found {
				lib.Skills = append(lib.Skills, sk)
			}
		}
		return nil
	})
	return imported, res, err
}

func (m *Manager) SetSkillAgents(name string, agents []string, all bool) (SyncResult, error) {
	cleaned := resourceAgents(agents, all)
	return m.mutateAndSync(func(lib *Library) error {
		for i := range lib.Skills {
			if lib.Skills[i].Name == name {
				lib.Skills[i].AllAgents = all
				lib.Skills[i].Agents = cleaned
				return nil
			}
		}
		return fmt.Errorf("skill %q not found", name)
	})
}

func (m *Manager) SetSkillMode(mode string) (SyncResult, error) {
	if mode != "link" && mode != "copy" {
		return SyncResult{}, fmt.Errorf("invalid skill mode %q (expected link or copy)", mode)
	}
	return m.mutateAndSync(func(lib *Library) error {
		lib.SkillMode = mode
		return nil
	})
}

func (m *Manager) DeleteSkill(name string, noBackup bool) (SyncResult, error) {
	return m.mutateAndSync(func(lib *Library) error {
		idx := -1
		for i, s := range lib.Skills {
			if s.Name == name {
				idx = i
				break
			}
		}
		if idx < 0 {
			return fmt.Errorf("skill %q not found", name)
		}
		lib.Skills = slices.Delete(lib.Skills, idx, idx+1)
		for _, p := range lib.Projects {
			delete(p.Skills, name)
		}
		src := m.skillPath(name)
		if !noBackup {
			_ = m.backupDir(src, "skills", name)
		}
		_ = os.RemoveAll(src)
		return nil
	})
}

func (m *Manager) ReadSkillContent(name string) (string, error) {
	if err := validateSkillName(name); err != nil {
		return "", err
	}
	b, err := os.ReadFile(filepath.Join(m.skillPath(name), "SKILL.md"))
	if err != nil {
		return "", err
	}
	return string(b), nil
}

// ============================================================================
// Project Mutations
// ============================================================================

func (m *Manager) AddProject(dir string) (*Project, SyncResult, error) {
	abs, err := filepath.Abs(expandHome(strings.TrimSpace(dir), m.homeDir))
	if err != nil {
		return nil, SyncResult{}, err
	}
	abs = filepath.Clean(abs)
	if abs == filepath.Clean(m.homeDir) {
		return nil, SyncResult{}, errors.New("cannot register home directory as a project")
	}
	fi, err := os.Stat(abs)
	if err != nil || !fi.IsDir() {
		return nil, SyncResult{}, fmt.Errorf("directory %q does not exist", abs)
	}
	var proj *Project
	res, err := m.mutateAndSync(func(lib *Library) error {
		for _, p := range lib.Projects {
			if filepath.Clean(p.Dir) == abs {
				proj = p
				return nil
			}
		}
		proj = &Project{
			Dir:     abs,
			Skills:  map[string][]string{},
			Servers: map[string][]string{},
		}
		lib.Projects = append(lib.Projects, proj)
		return nil
	})
	return proj, res, err
}

func (m *Manager) RemoveProject(dir string) (SyncResult, error) {
	abs, err := filepath.Abs(expandHome(strings.TrimSpace(dir), m.homeDir))
	if err != nil {
		return SyncResult{}, err
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	lib, isFresh, err := m.loadLocked()
	if err != nil {
		return SyncResult{}, err
	}
	res, err := m.removeProject(lib, abs)
	if err != nil {
		return SyncResult{}, err
	}
	if err := m.materializeFreshBuiltinsLocked(lib, isFresh); err != nil {
		return res, err
	}
	if err := m.saveLocked(lib); err != nil {
		return res, err
	}
	return res, nil
}

func (m *Manager) SetProjectInstructions(dir, instr string, agents []string) (SyncResult, error) {
	abs, err := filepath.Abs(expandHome(strings.TrimSpace(dir), m.homeDir))
	if err != nil {
		return SyncResult{}, err
	}
	cleanedAgents := uniqueSortedStrings(agents)
	return m.mutateAndSync(func(lib *Library) error {
		p := findOrAddProject(lib, abs)
		p.Instr = instr
		p.InstrAgents = cleanedAgents
		return nil
	})
}

func (m *Manager) SetProjectSkill(dir, skillName string, agents []string) (SyncResult, error) {
	abs, err := filepath.Abs(expandHome(strings.TrimSpace(dir), m.homeDir))
	if err != nil {
		return SyncResult{}, err
	}
	cleanedAgents := uniqueSortedStrings(agents)
	return m.mutateAndSync(func(lib *Library) error {
		p := findOrAddProject(lib, abs)
		if p.Skills == nil {
			p.Skills = map[string][]string{}
		}
		if len(cleanedAgents) == 0 {
			delete(p.Skills, skillName)
		} else {
			p.Skills[skillName] = cleanedAgents
		}
		return nil
	})
}

func (m *Manager) SetProjectMCP(dir, serverName string, agents []string) (SyncResult, error) {
	abs, err := filepath.Abs(expandHome(strings.TrimSpace(dir), m.homeDir))
	if err != nil {
		return SyncResult{}, err
	}
	cleanedAgents := uniqueSortedStrings(agents)
	return m.mutateAndSync(func(lib *Library) error {
		p := findOrAddProject(lib, abs)
		if p.Servers == nil {
			p.Servers = map[string][]string{}
		}
		if len(cleanedAgents) == 0 {
			delete(p.Servers, serverName)
		} else {
			p.Servers[serverName] = cleanedAgents
		}
		return nil
	})
}

func findOrAddProject(lib *Library, absDir string) *Project {
	absDir = filepath.Clean(absDir)
	for _, p := range lib.Projects {
		if filepath.Clean(p.Dir) == absDir {
			return p
		}
	}
	p := &Project{
		Dir:     absDir,
		Skills:  map[string][]string{},
		Servers: map[string][]string{},
	}
	lib.Projects = append(lib.Projects, p)
	return p
}

// ============================================================================
// Lossless Importer & Takeover from Magpie (~/.config/magpie)
// ============================================================================

type magpieLibraryJSON struct {
	Instructions struct {
		Agents []string `json:"agents"`
		Sets   []struct {
			ID     string   `json:"id"`
			Name   string   `json:"name"`
			File   string   `json:"file"`
			On     bool     `json:"on"`
			Agents []string `json:"agents"`
			Picked bool     `json:"picked"`
		} `json:"sets"`
		Active string `json:"active"`
		Each   bool   `json:"each"`
	} `json:"instructions"`
	MCP []struct {
		Name           string            `json:"name"`
		Transport      string            `json:"transport"`
		Command        string            `json:"command"`
		Args           []string          `json:"args"`
		Env            map[string]string `json:"env"`
		URL            string            `json:"url"`
		Headers        map[string]string `json:"headers"`
		Agents         []string          `json:"agents"`
		StartupTimeout int               `json:"startupTimeout"`
		CallTimeout    int               `json:"callTimeout"`
		Local          bool              `json:"local"`
		Hidden         bool              `json:"hidden"`
		Paused         []string          `json:"paused"`
		Note           string            `json:"note"`
	} `json:"mcp"`
	Skills []struct {
		Name   string   `json:"name"`
		Agents []string `json:"agents"`
		From   string   `json:"from"`
		Source *struct {
			Kind string `json:"kind"`
			Repo string `json:"repo"`
			Dir  string `json:"dir"`
			Path string `json:"path"`
		} `json:"source"`
	} `json:"skills"`
	CopySkills bool `json:"copySkills"`
	Projects   []struct {
		Dir         string              `json:"dir"`
		Copy        bool                `json:"copy"`
		Instr       string              `json:"instr"`
		InstrAgents []string            `json:"instrAgents"`
		Skills      map[string][]string `json:"skills"`
		Servers     map[string][]string `json:"servers"`
	} `json:"projects"`
	Applied map[string]struct {
		Instructions bool     `json:"instructions"`
		MCP          []string `json:"mcp"`
		Skills       []string `json:"skills"`
	} `json:"applied"`
}

// ImportFromMagpie imports instructions, MCP servers, skills, projects, and applied ownership
// from a Magpie config directory (defaults to ~/.config/magpie).
// When takeover is true (and dryRun is false), immediately runs Sync() to replace Magpie markers/symlinks.
func (m *Manager) ImportFromMagpie(sourceDir string, dryRun, takeover bool) (ImportMagpieResult, error) {
	if strings.TrimSpace(sourceDir) == "" {
		sourceDir = m.magpieDir
	} else {
		sourceDir = filepath.Clean(expandHome(sourceDir, m.homeDir))
	}

	raw, err := os.ReadFile(filepath.Join(sourceDir, "library.json"))
	if err != nil {
		return ImportMagpieResult{}, fmt.Errorf("read Magpie library.json in %s: %w", sourceDir, err)
	}
	var src magpieLibraryJSON
	if err := json.Unmarshal(raw, &src); err != nil {
		return ImportMagpieResult{}, fmt.Errorf("parse Magpie library.json: %w", err)
	}

	res := ImportMagpieResult{
		SourceDir: sourceDir,
		DryRun:    dryRun,
	}

	magpieLibDir := filepath.Join(sourceDir, "library")
	knownTargets := targetMap(m.targets())
	filterKnown := func(ids []string) []string {
		var out []string
		for _, id := range ids {
			if _, ok := knownTargets[id]; ok {
				out = append(out, id)
			}
		}
		return uniqueSortedStrings(out)
	}

	// Count / preview sets
	setsToImport := src.Instructions.Sets
	if len(setsToImport) == 0 {
		setsToImport = append(setsToImport, struct {
			ID     string   `json:"id"`
			Name   string   `json:"name"`
			File   string   `json:"file"`
			On     bool     `json:"on"`
			Agents []string `json:"agents"`
			Picked bool     `json:"picked"`
		}{ID: DefaultSetID, Name: "默认全局指令", On: true})
	}
	res.SetsImported = len(setsToImport)
	res.MCPImported = len(src.MCP)
	res.ProjectsImported = len(src.Projects)

	for _, sk := range src.Skills {
		skSrc := filepath.Join(magpieLibDir, "skills", sk.Name)
		if fi, serr := os.Stat(skSrc); serr == nil && fi.IsDir() {
			res.SkillsImported++
		} else {
			res.Skipped = append(res.Skipped, "skill:"+sk.Name+" (missing folder)")
		}
	}

	if dryRun {
		return res, nil
	}

	m.mu.Lock()
	defer m.mu.Unlock()

	lib, _, err := m.loadLocked()
	if err != nil {
		return res, err
	}

	if src.CopySkills {
		lib.SkillMode = "copy"
	}

	// 1. Import Instructions
	lib.Instructions.Agents = filterKnown(src.Instructions.Agents)
	var nextSets []InstrSet
	for _, s := range setsToImport {
		var textPath string
		if s.File != "" {
			textPath = s.File
		} else if s.ID == "" || s.ID == DefaultSetID {
			textPath = filepath.Join(magpieLibDir, "instructions.md")
		} else {
			textPath = filepath.Join(magpieLibDir, "instruction-sets", s.ID+".md")
		}
		contentBytes, _ := os.ReadFile(textPath)
		setID := s.ID
		if setID == "" {
			setID = DefaultSetID
		}
		if err := m.writeSetText(setID, string(contentBytes)); err != nil {
			return res, fmt.Errorf("write instruction set %s: %w", setID, err)
		}
		name := strings.TrimSpace(s.Name)
		if setID == DefaultSetID && name == "" {
			name = "默认全局指令"
		}
		on := s.On
		if !src.Instructions.Each {
			active := src.Instructions.Active
			if active == "" {
				active = DefaultSetID
			}
			on = setID == active
		}
		nextSets = append(nextSets, InstrSet{
			ID:     setID,
			Name:   name,
			On:     on,
			Agents: filterKnown(s.Agents),
			Picked: s.Picked,
		})
	}
	lib.Instructions.Sets = nextSets
	ensureDefaultSet(lib)

	// 2. Import MCP servers (merge by name)
	existingMCP := map[string]int{}
	for i, s := range lib.MCP {
		existingMCP[s.Name] = i
	}
	for _, s := range src.MCP {
		srv := MCPServer{
			Name:           s.Name,
			Transport:      normalizeTransport(MCPServer{Transport: s.Transport, Command: s.Command, URL: s.URL}),
			Command:        s.Command,
			Args:           append([]string(nil), s.Args...),
			Env:            cloneStringMap(s.Env),
			URL:            s.URL,
			Headers:        cloneStringMap(s.Headers),
			Agents:         filterKnown(s.Agents),
			StartupTimeout: s.StartupTimeout,
			CallTimeout:    s.CallTimeout,
			Local:          s.Local,
			Disabled:       s.Hidden,
			PausedAgents:   filterKnown(s.Paused),
			Note:           s.Note,
		}
		if idx, ok := existingMCP[srv.Name]; ok {
			lib.MCP[idx] = srv
		} else {
			existingMCP[srv.Name] = len(lib.MCP)
			lib.MCP = append(lib.MCP, srv)
		}
	}

	// 3. Import Skills (copy full folder into Clowder library)
	existingSkills := map[string]int{}
	for i, sk := range lib.Skills {
		existingSkills[sk.Name] = i
	}
	now := time.Now().UTC().Format(time.RFC3339)
	for _, sk := range src.Skills {
		skSrc := filepath.Join(magpieLibDir, "skills", sk.Name)
		fi, serr := os.Stat(skSrc)
		if serr != nil || !fi.IsDir() {
			continue
		}
		dst := m.skillPath(sk.Name)
		_ = os.RemoveAll(dst)
		if err := copyDirContents(skSrc, dst); err != nil {
			res.Skipped = append(res.Skipped, fmt.Sprintf("skill:%s (%v)", sk.Name, err))
			continue
		}
		_, desc, _ := readSkillMeta(dst)
		srcStr := sk.From
		if sk.Source != nil {
			if sk.Source.Repo != "" {
				srcStr = sk.Source.Repo
			} else if sk.Source.Dir != "" {
				srcStr = sk.Source.Dir
			}
		}
		item := Skill{
			Name:        sk.Name,
			Description: desc,
			Agents:      filterKnown(sk.Agents),
			Source:      srcStr,
			UpdatedAt:   now,
		}
		if idx, ok := existingSkills[item.Name]; ok {
			lib.Skills[idx] = item
		} else {
			existingSkills[item.Name] = len(lib.Skills)
			lib.Skills = append(lib.Skills, item)
		}
	}

	// 4. Import Projects
	for _, sp := range src.Projects {
		if strings.TrimSpace(sp.Dir) == "" {
			continue
		}
		p := findOrAddProject(lib, sp.Dir)
		p.Copy = sp.Copy
		if sp.Instr != "" {
			p.Instr = sp.Instr
			p.InstrAgents = filterKnown(sp.InstrAgents)
		}
		if len(sp.Skills) > 0 {
			if p.Skills == nil {
				p.Skills = map[string][]string{}
			}
			for k, v := range sp.Skills {
				if filtered := filterKnown(v); len(filtered) > 0 {
					p.Skills[k] = filtered
				}
			}
		}
		if len(sp.Servers) > 0 {
			if p.Servers == nil {
				p.Servers = map[string][]string{}
			}
			for k, v := range sp.Servers {
				if filtered := filterKnown(v); len(filtered) > 0 {
					p.Servers[k] = filtered
				}
			}
		}
	}

	// 5. Adopt Magpie's Applied ownership records so Clowder can cleanly take over
	// and withdraw previously Magpie-managed items without touching user entries.
	if lib.Applied == nil {
		lib.Applied = map[string]Applied{}
	}
	for agentID, ap := range src.Applied {
		if _, ok := knownTargets[agentID]; !ok {
			continue
		}
		cur := lib.Applied[agentID]
		if ap.Instructions {
			cur.Instructions = true
		}
		cur.MCP = uniqueSortedStrings(append(cur.MCP, ap.MCP...))
		cur.Skills = uniqueSortedStrings(append(cur.Skills, ap.Skills...))
		lib.Applied[agentID] = cur
	}

	if err := m.saveLocked(lib); err != nil {
		return res, err
	}
	if takeover {
		res.Sync = m.syncLocked(lib, m.targets())
		if err := m.saveLocked(lib); err != nil {
			return res, err
		}
	}
	return res, nil
}

// ============================================================================
// Atomic file & backup utilities
// ============================================================================

func atomicWriteFile(path string, data []byte, perm os.FileMode) error {
	dir := filepath.Dir(path)
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return err
	}
	tmp, err := os.CreateTemp(dir, ".clowder-tmp-*")
	if err != nil {
		return err
	}
	tmpName := tmp.Name()
	if _, err := tmp.Write(data); err != nil {
		_ = tmp.Close()
		_ = os.Remove(tmpName)
		return err
	}
	if err := tmp.Chmod(perm); err != nil {
		_ = tmp.Close()
		_ = os.Remove(tmpName)
		return err
	}
	if err := tmp.Close(); err != nil {
		_ = os.Remove(tmpName)
		return err
	}
	if err := procutil.RenameWithRetry(tmpName, path); err != nil {
		_ = os.Remove(tmpName)
		return err
	}
	return nil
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
