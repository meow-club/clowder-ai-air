package library

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/procutil"
)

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
	return m.ImportSkillsWithReplace(ctx, source, agents, all, nil)
}

// ImportSkillsWithReplace imports skills from source after checking for existing names in the
// library under m.mu. Existing skills require explicit authorization in replaceNames, are backed
// up losslessly before swap, and preserve their existing Agents/AllAgents distribution scope.
func (m *Manager) ImportSkillsWithReplace(ctx context.Context, source string, agents []string, all bool, replaceNames []string) ([]Skill, SyncResult, error) {
	cleanedAgents := resourceAgents(agents, all)
	candidates, cleanup, err := m.prepareSkillImport(ctx, source)
	if err != nil {
		return nil, SyncResult{}, err
	}
	if cleanup != nil {
		defer cleanup()
	}

	replaceSet := map[string]bool{}
	for _, n := range replaceNames {
		n = strings.TrimSpace(n)
		if n != "" {
			replaceSet[n] = true
		}
	}

	// P1-2: Reject duplicate normalized skill names within the same import batch before any write.
	seenBatch := map[string]string{}
	for _, cand := range candidates {
		if prevDir, dup := seenBatch[cand.Name]; dup {
			return nil, SyncResult{}, fmt.Errorf("duplicate skill name %q in import batch (%s and %s)", cand.Name, prevDir, cand.SrcDir)
		}
		seenBatch[cand.Name] = cand.SrcDir
	}

	m.mu.Lock()
	defer m.mu.Unlock()

	lib, isFresh, err := m.loadLocked()
	if err != nil {
		return nil, SyncResult{}, err
	}

	existingByName := map[string]int{}
	for i := range lib.Skills {
		existingByName[lib.Skills[i].Name] = i
	}

	var conflicts []string
	for _, cand := range candidates {
		_, inLib := existingByName[cand.Name]
		_, onDiskErr := os.Lstat(m.skillPath(cand.Name))
		existsOnDisk := onDiskErr == nil
		if (inLib || existsOnDisk) && !replaceSet[cand.Name] {
			conflicts = append(conflicts, cand.Name)
		}
	}
	if len(conflicts) > 0 {
		return nil, SyncResult{}, &SkillExistsError{Existing: uniqueSortedStrings(conflicts)}
	}

	if err := os.MkdirAll(m.skillsRoot(), 0o755); err != nil {
		return nil, SyncResult{}, err
	}

	// P2-1: Stage and back up the entire batch before swapping any live directory.
	type preparedImport struct {
		cand         stagedSkillCandidate
		dst          string
		stageDir     string
		oldDir       string
		existsOnDisk bool
		swapped      bool
	}
	prepared := make([]preparedImport, 0, len(candidates))
	cleanupStages := func() {
		for i := range prepared {
			if prepared[i].stageDir != "" {
				_ = removeAllForce(prepared[i].stageDir)
			}
		}
	}
	rollbackSwaps := func() []string {
		var errs []string
		for i := len(prepared) - 1; i >= 0; i-- {
			p := &prepared[i]
			if !p.swapped {
				continue
			}
			if err := procutil.RenameWithRetry(p.dst, p.stageDir); err != nil {
				errs = append(errs, fmt.Sprintf("revert %s: %v", p.cand.Name, err))
				continue
			}
			if p.existsOnDisk && p.oldDir != "" {
				if err := procutil.RenameWithRetry(p.oldDir, p.dst); err != nil {
					errs = append(errs, fmt.Sprintf("restore %s: %v", p.cand.Name, err))
					continue
				}
			}
			p.swapped = false
		}
		return errs
	}

	var backupRoot string
	for _, cand := range candidates {
		dst := m.skillPath(cand.Name)
		_, onDiskErr := os.Lstat(dst)
		existsOnDisk := onDiskErr == nil
		if existsOnDisk {
			if backupRoot == "" {
				backupRoot = m.backupRootDir()
			}
			backupDst := filepath.Join(backupRoot, "library-skills", cand.Name)
			if err := backupTreeRaw(dst, backupDst); err != nil {
				cleanupStages()
				return nil, SyncResult{}, fmt.Errorf("backup existing library skill %s: %w", cand.Name, err)
			}
		}
		stageDir := filepath.Join(m.skillsRoot(), ".clowder-stage-"+cand.Name+"-"+generateShortID())
		if err := copyDirContents(cand.SrcDir, stageDir); err != nil {
			_ = removeAllForce(stageDir)
			cleanupStages()
			return nil, SyncResult{}, fmt.Errorf("copy skill %s: %w", cand.Name, err)
		}
		oldDir := ""
		if existsOnDisk {
			oldDir = filepath.Join(m.skillsRoot(), ".clowder-old-"+cand.Name+"-"+generateShortID())
		}
		prepared = append(prepared, preparedImport{
			cand:         cand,
			dst:          dst,
			stageDir:     stageDir,
			oldDir:       oldDir,
			existsOnDisk: existsOnDisk,
		})
	}

	for i := range prepared {
		p := &prepared[i]
		if p.existsOnDisk {
			if err := procutil.RenameWithRetry(p.dst, p.oldDir); err != nil {
				rbErrs := rollbackSwaps()
				cleanupStages()
				if len(rbErrs) > 0 {
					return nil, SyncResult{}, fmt.Errorf("replace library skill %s: %w (rollback issues: %s)", p.cand.Name, err, strings.Join(rbErrs, "; "))
				}
				return nil, SyncResult{}, fmt.Errorf("replace library skill %s: %w", p.cand.Name, err)
			}
		}
		if err := procutil.RenameWithRetry(p.stageDir, p.dst); err != nil {
			var rbErrs []string
			if p.existsOnDisk {
				if rErr := procutil.RenameWithRetry(p.oldDir, p.dst); rErr != nil {
					rbErrs = append(rbErrs, fmt.Sprintf("restore %s: %v", p.cand.Name, rErr))
				}
			}
			rbErrs = append(rbErrs, rollbackSwaps()...)
			cleanupStages()
			if len(rbErrs) > 0 {
				return nil, SyncResult{}, fmt.Errorf("commit library skill %s: %w (rollback issues: %s)", p.cand.Name, err, strings.Join(rbErrs, "; "))
			}
			return nil, SyncResult{}, fmt.Errorf("commit library skill %s: %w", p.cand.Name, err)
		}
		p.swapped = true
	}

	now := time.Now().UTC().Format(time.RFC3339)
	imported := make([]Skill, 0, len(prepared))
	for i := range prepared {
		cand := prepared[i].cand
		if idx, inLib := existingByName[cand.Name]; inLib {
			// Preserve existing distribution scope when re-importing an existing skill.
			lib.Skills[idx].Description = cand.Description
			lib.Skills[idx].Source = cand.Source
			lib.Skills[idx].Subpath = cand.Subpath
			lib.Skills[idx].UpdatedAt = now
			imported = append(imported, lib.Skills[idx])
		} else {
			sk := Skill{
				Name:        cand.Name,
				Description: cand.Description,
				Agents:      append([]string(nil), cleanedAgents...),
				AllAgents:   all,
				Source:      cand.Source,
				Subpath:     cand.Subpath,
				UpdatedAt:   now,
			}
			lib.Skills = append(lib.Skills, sk)
			imported = append(imported, sk)
		}
	}

	if err := m.materializeFreshBuiltinsLocked(lib, isFresh); err != nil {
		rbErrs := rollbackSwaps()
		cleanupStages()
		if len(rbErrs) > 0 {
			return nil, SyncResult{}, fmt.Errorf("%w (rollback issues: %s)", err, strings.Join(rbErrs, "; "))
		}
		return nil, SyncResult{}, err
	}
	if err := m.saveLocked(lib); err != nil {
		rbErrs := rollbackSwaps()
		cleanupStages()
		if len(rbErrs) > 0 {
			return nil, SyncResult{}, fmt.Errorf("%w (rollback issues: %s)", err, strings.Join(rbErrs, "; "))
		}
		return nil, SyncResult{}, err
	}
	for i := range prepared {
		if prepared[i].oldDir != "" {
			_ = removeAllForce(prepared[i].oldDir)
		}
	}
	res := m.syncLocked(lib, m.targets())
	if err := m.saveLocked(lib); err != nil {
		return imported, res, err
	}
	return imported, res, nil
}

func newUnmanagedProblem(g *skillDirGroup, name, dst, msg string) Problem {
	return Problem{
		Scope:  g.primary.ID,
		Kind:   "skill",
		Item:   name,
		Code:   ProblemCodeSkillUnmanaged,
		Path:   dst,
		Agents: nonNilStrings(g.memberIDs()),
		Error:  msg,
	}
}

// TakeoverSkill backs up unmanaged skill entries for the requested agents and replaces them
// with Clowder-managed entries, then runs a single sync pass for the batch.
func (m *Manager) TakeoverSkill(name string, agents []string) ([]SkillBackup, SyncResult, error) {
	name = strings.TrimSpace(name)
	if err := validateSkillName(name); err != nil {
		return nil, SyncResult{}, err
	}
	reqAgents := uniqueSortedStrings(agents)
	if len(reqAgents) == 0 {
		return nil, SyncResult{}, errors.New("at least one agent is required")
	}

	m.mu.Lock()
	defer m.mu.Unlock()

	lib, isFresh, err := m.loadLocked()
	if err != nil {
		return nil, SyncResult{}, err
	}
	var sk *Skill
	for i := range lib.Skills {
		if lib.Skills[i].Name == name {
			sk = &lib.Skills[i]
			break
		}
	}
	if sk == nil {
		return nil, SyncResult{}, fmt.Errorf("skill %q not found", name)
	}
	src := m.skillPath(name)
	if fi, err := os.Stat(src); err != nil || !fi.IsDir() {
		return nil, SyncResult{}, fmt.Errorf("skill %q folder missing from library", name)
	}

	targets := m.targets()
	groups := groupSkillTargets(targets)
	groupByAgent := map[string]*skillDirGroup{}
	for _, g := range groups {
		for _, member := range g.members {
			groupByAgent[member.ID] = g
		}
	}

	// Deduplicate requested agents by canonical skills directory.
	var selected []*skillDirGroup
	seenDir := map[string]bool{}
	for _, id := range reqAgents {
		g, ok := groupByAgent[id]
		if !ok {
			return nil, SyncResult{}, fmt.Errorf("agent %q is not installed or does not support skills", id)
		}
		key := procutil.PathKey(g.primary.SkillsDir)
		if seenDir[key] {
			continue
		}
		seenDir[key] = true
		inScope := sk.AllAgents
		if !inScope {
			for _, member := range g.members {
				if slices.Contains(sk.Agents, member.ID) {
					inScope = true
					break
				}
			}
		}
		if !inScope {
			return nil, SyncResult{}, fmt.Errorf("skill %q is not assigned to agent %q", name, id)
		}
		selected = append(selected, g)
	}

	copyMode := lib.SkillMode == "copy"
	backupRoot := m.backupRootDir()
	var backups []SkillBackup
	takeoverProblems := map[string]Problem{}

	for _, g := range selected {
		dst := filepath.Join(g.primary.SkillsDir, name)
		members := g.memberIDs()
		probKey := g.primary.ID + "\x00" + name

		fi, err := os.Lstat(dst)
		if os.IsNotExist(err) {
			continue
		}
		if err != nil {
			takeoverProblems[probKey] = newUnmanagedProblem(g, name, dst, fmt.Sprintf("inspect failed: %v", err))
			continue
		}
		if m.isManagedSkillEntry(dst, name) {
			continue
		}

		backupDst := filepath.Join(backupRoot, "skills", g.primary.ID, name)
		linkTarget, isLink := readDirLink(dst)
		if isLink {
			// P1-3: Top-level symlink / junction / dangling link: require non-empty target,
			// back up target text only (never recurse external dir), and swap via same-volume
			// oldPath so rollback restores the exact original link without symlink privileges.
			if strings.TrimSpace(linkTarget) == "" {
				takeoverProblems[probKey] = newUnmanagedProblem(g, name, dst, "backup link failed: link target is empty or unreadable")
				continue
			}
		} else if !fi.IsDir() {
			takeoverProblems[probKey] = newUnmanagedProblem(g, name, dst, "existing entry is not a directory or link; stop distributing instead")
			continue
		}

		staged := filepath.Join(filepath.Dir(dst), ".clowder-stage-"+name+"-"+generateShortID())
		if err := stageSkillEntry(src, staged, copyMode); err != nil {
			takeoverProblems[probKey] = newUnmanagedProblem(g, name, dst, fmt.Sprintf("stage managed skill failed: %v", err))
			continue
		}
		if isLink {
			if err := writeBackupLinkTarget(backupDst, linkTarget); err != nil {
				_ = removeAllForce(staged)
				takeoverProblems[probKey] = newUnmanagedProblem(g, name, dst, fmt.Sprintf("backup link failed: %v", err))
				continue
			}
		} else {
			if err := backupTreeRaw(dst, backupDst); err != nil {
				_ = removeAllForce(staged)
				takeoverProblems[probKey] = newUnmanagedProblem(g, name, dst, fmt.Sprintf("backup failed: %v", err))
				continue
			}
		}
		oldPath := filepath.Join(filepath.Dir(dst), ".clowder-old-"+name+"-"+generateShortID())
		if err := procutil.RenameWithRetry(dst, oldPath); err != nil {
			_ = removeAllForce(staged)
			takeoverProblems[probKey] = newUnmanagedProblem(g, name, dst, fmt.Sprintf("move existing entry failed: %v", err))
			continue
		}
		if err := procutil.RenameWithRetry(staged, dst); err != nil {
			msg := fmt.Sprintf("place managed entry failed: %v", err)
			if restoreErr := procutil.RenameWithRetry(oldPath, dst); restoreErr != nil {
				msg = fmt.Sprintf("place managed entry failed: %v (rollback failed, original kept at %s: %v)", err, oldPath, restoreErr)
			}
			_ = removeAllForce(staged)
			takeoverProblems[probKey] = newUnmanagedProblem(g, name, dst, msg)
			continue
		}
		if isLink {
			// Detach the moved link/junction itself; never recurse into its external target.
			_ = os.Remove(oldPath)
		} else {
			_ = removeAllForce(oldPath)
		}
		backups = append(backups, SkillBackup{
			Agent:  g.primary.ID,
			Agents: nonNilStrings(members),
			Path:   backupDst,
		})
	}

	if err := m.materializeFreshBuiltinsLocked(lib, isFresh); err != nil {
		return backups, SyncResult{}, err
	}
	res := m.syncLocked(lib, targets)
	if len(takeoverProblems) > 0 {
		merged := make([]Problem, 0, len(res.Problems)+len(takeoverProblems))
		replaced := map[string]bool{}
		for _, p := range res.Problems {
			key := p.Scope + "\x00" + p.Item
			if tp, ok := takeoverProblems[key]; ok {
				merged = append(merged, tp)
				replaced[key] = true
				continue
			}
			merged = append(merged, p)
		}
		for key, tp := range takeoverProblems {
			if !replaced[key] {
				merged = append(merged, tp)
			}
		}
		res.Problems = merged
		m.problems = res.Problems
	}
	if err := m.saveLocked(lib); err != nil {
		return backups, res, err
	}
	return backups, res, nil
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
