package library

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"sort"
	"strings"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/procutil"
)

// CleanupBuiltinMCPResidual backs up each affected agent config file and removes
// only authentic Clowder built-in MCP residual entries matching name.
func (m *Manager) CleanupBuiltinMCPResidual(name string) (MCPCleanupResult, error) {
	name = strings.TrimSpace(name)
	if !isBuiltinMCPName(name) {
		return MCPCleanupResult{}, fmt.Errorf("%q is not a built-in Clowder MCP server", name)
	}

	m.mu.Lock()
	defer m.mu.Unlock()

	lib, _, err := m.loadLocked()
	if err != nil {
		return MCPCleanupResult{}, err
	}
	targets := m.targets()
	res := MCPCleanupResult{
		Name: name,
		Sync: SyncResult{SyncedAt: time.Now().UTC()},
	}
	backupRoot := m.backupRootDir()
	appliedChanged := false

	for _, g := range groupMCPTargetsByPathKey(targets) {
		t := g.primary
		found := readAgentMCPServersParsed(t.MCPPath, t.MCPFormat)
		hasResidual := false
		for _, item := range found {
			if item.Server.Name == name && m.isBuiltinMCPResidual(item.Server) {
				hasResidual = true
				break
			}
		}
		if !hasResidual {
			continue
		}

		allPaths := append([]string{t.MCPPath}, t.MCPAlso...)
		var grpErr error
		removedAny := false
		for _, p := range allPaths {
			if _, serr := os.Stat(p); os.IsNotExist(serr) {
				continue
			}
			bpath, berr := backupConfigFileInto(backupRoot, t.ID, p)
			if berr != nil {
				grpErr = fmt.Errorf("backup %s: %w", p, berr)
				break
			}
			if bpath != "" && !slices.Contains(res.BackupPaths, bpath) {
				res.BackupPaths = append(res.BackupPaths, bpath)
			}
			changed, rerr := removeMCPServerEntry(p, t.MCPFormat, name, t.ID == "claude")
			if rerr != nil {
				grpErr = rerr
				break
			}
			if changed {
				removedAny = true
			}
			m.invalidateMCPFileCache(p, t.MCPFormat)
		}

		if grpErr != nil {
			if res.Failed == nil {
				res.Failed = map[string]string{}
			}
			res.Failed[t.ID] = grpErr.Error()
			res.Sync.Problems = append(res.Sync.Problems, Problem{
				Scope: t.ID,
				Kind:  "mcp",
				Item:  name,
				Path:  t.MCPPath,
				Error: grpErr.Error(),
			})
			continue
		}
		if removedAny {
			res.Removed = append(res.Removed, t.ID)
			res.Sync.Changed++
			// Drop stale Applied marker if the server isn't registered in library.
			if !slices.ContainsFunc(lib.MCP, func(s MCPServer) bool { return s.Name == name }) {
				for _, member := range g.members {
					if ap, ok := lib.Applied[member.ID]; ok && slices.Contains(ap.MCP, name) {
						ap.MCP = slices.DeleteFunc(ap.MCP, func(n string) bool { return n == name })
						lib.Applied[member.ID] = ap
						appliedChanged = true
					}
				}
			}
		}
	}

	sort.Strings(res.Removed)
	sort.Strings(res.BackupPaths)
	if appliedChanged {
		if err := m.saveLocked(lib); err != nil {
			return res, err
		}
	}
	m.writeSeq++
	return res, nil
}

// TakeoverDiscoveredMCP imports a discovered external MCP server directly from
// sourceAgentID's config file on disk (so literal env/header secrets never pass
// through the browser) and writes it only to targetAgents after backing up each file.
func (m *Manager) TakeoverDiscoveredMCP(name, sourceAgentID string, targetAgents []string) (MCPTakeoverResult, error) {
	name = strings.TrimSpace(name)
	sourceAgentID = strings.TrimSpace(sourceAgentID)
	if err := validateServerName(name); err != nil {
		return MCPTakeoverResult{}, err
	}
	if sourceAgentID == "" {
		return MCPTakeoverResult{}, errors.New("sourceAgentId is required")
	}
	selected := uniqueSortedStrings(targetAgents)
	if len(selected) == 0 {
		return MCPTakeoverResult{}, errors.New("at least one target agent must be selected")
	}

	res, err := m.takeoverDiscoveredMCPLocked(name, sourceAgentID, selected)
	if err == nil {
		m.notifyRouterChanged()
	}
	return res, err
}

func (m *Manager) takeoverDiscoveredMCPLocked(name, sourceAgentID string, selected []string) (MCPTakeoverResult, error) {
	m.mu.Lock()
	defer m.mu.Unlock()

	lib, isFresh, err := m.loadLocked()
	if err != nil {
		return MCPTakeoverResult{}, err
	}
	targets := m.targets()
	groups := groupMCPTargetsByPathKey(targets)

	var sourceItem *parsedMCPServer
	for _, g := range groups {
		matches := g.primary.ID == sourceAgentID || slices.ContainsFunc(g.members, func(t *Target) bool { return t.ID == sourceAgentID })
		if !matches {
			continue
		}
		for _, item := range readAgentMCPServersParsed(g.primary.MCPPath, g.primary.MCPFormat) {
			if item.Server.Name == name {
				cp := item
				sourceItem = &cp
				break
			}
		}
		break
	}
	if sourceItem == nil {
		return MCPTakeoverResult{}, fmt.Errorf("MCP server %q not found in agent %q", name, sourceAgentID)
	}
	if m.isBuiltinMCPResidual(sourceItem.Server) {
		return MCPTakeoverResult{}, fmt.Errorf("built-in Clowder MCP %q must be added from the Built-in Clowder MCP section", name)
	}
	if sourceItem.ParseIncomplete {
		return MCPTakeoverResult{}, fmt.Errorf("MCP server %q in %q has incomplete config parsing and cannot be auto-applied", name, sourceAgentID)
	}

	srv := cloneMCPServer(sourceItem.Server)
	transport, terr := parseTransport(srv)
	if terr != nil {
		return MCPTakeoverResult{}, terr
	}
	srv.Transport = transport
	if srv.Remote() {
		if err := validateMCPURL(srv.URL); err != nil {
			return MCPTakeoverResult{}, err
		}
		srv.Command = ""
		srv.Args = nil
		srv.Env = nil
	} else {
		if strings.TrimSpace(srv.Command) == "" {
			return MCPTakeoverResult{}, errors.New("command is required for stdio MCP server")
		}
		srv.URL = ""
		srv.Headers = nil
	}
	srv.AllAgents = false
	srv.Agents = selected
	srv.Disabled = false

	// Upsert into library metadata first so future views recognize it as managed.
	updatedExisting := false
	for i := range lib.MCP {
		if lib.MCP[i].Name == name {
			if srv.RouteMode == "" {
				srv.RouteMode = lib.MCP[i].RouteMode
			}
			lib.MCP[i] = srv
			updatedExisting = true
			break
		}
	}
	if !updatedExisting {
		lib.MCP = append(lib.MCP, srv)
	}
	if err := m.materializeFreshBuiltinsLocked(lib, isFresh); err != nil {
		return MCPTakeoverResult{}, err
	}

	res := MCPTakeoverResult{
		Name: name,
		Sync: SyncResult{SyncedAt: time.Now().UTC()},
	}
	backupRoot := m.backupRootDir()
	selectedSet := map[string]bool{}
	for _, id := range selected {
		selectedSet[id] = true
	}

	// Write ONLY to target groups explicitly selected by the user.
	// Unselected agents are left completely untouched.
	for _, g := range groups {
		targeted := false
		for _, member := range g.members {
			if selectedSet[member.ID] {
				targeted = true
				break
			}
		}
		if !targeted {
			continue
		}
		t := g.primary
		allPaths := append([]string{t.MCPPath}, t.MCPAlso...)
		var grpErr error
		if err := validateMCPForFormat(t.MCPFormat, srv); err != nil {
			grpErr = err
		} else {
			for _, p := range allPaths {
				if _, serr := os.Stat(p); serr == nil {
					bpath, berr := backupConfigFileInto(backupRoot, t.ID, p)
					if berr != nil {
						grpErr = fmt.Errorf("backup %s: %w", p, berr)
						break
					}
					if bpath != "" && !slices.Contains(res.BackupPaths, bpath) {
						res.BackupPaths = append(res.BackupPaths, bpath)
					}
				}
				_, changed, serr := m.syncMCPFile(p, t.MCPFormat, map[string]MCPServer{name: srv}, nil, t.ID == "claude")
				if serr != nil {
					grpErr = serr
					break
				}
				if changed {
					res.Sync.Changed++
				}
				m.invalidateMCPFileCache(p, t.MCPFormat)
			}
		}
		if grpErr != nil {
			if res.Failed == nil {
				res.Failed = map[string]string{}
			}
			res.Failed[t.ID] = grpErr.Error()
			res.Sync.Problems = append(res.Sync.Problems, Problem{
				Scope: t.ID,
				Kind:  "mcp",
				Item:  name,
				Path:  t.MCPPath,
				Error: grpErr.Error(),
			})
			continue
		}
		res.Agents = append(res.Agents, t.ID)
		for _, member := range g.members {
			if lib.Applied == nil {
				lib.Applied = map[string]Applied{}
			}
			ap := lib.Applied[member.ID]
			if !slices.Contains(ap.MCP, name) {
				ap.MCP = append(ap.MCP, name)
				sort.Strings(ap.MCP)
				lib.Applied[member.ID] = ap
			}
		}
	}

	sort.Strings(res.Agents)
	sort.Strings(res.BackupPaths)
	if err := m.saveLocked(lib); err != nil {
		return res, err
	}
	m.problems = res.Sync.Problems
	m.writeSeq++
	return res, nil
}

func backupConfigFileInto(backupRoot, agentID, path string) (string, error) {
	data, err := os.ReadFile(path)
	if err != nil {
		if os.IsNotExist(err) {
			return "", nil
		}
		return "", err
	}
	dst := filepath.Join(backupRoot, agentID+"-"+filepath.Base(path))
	if err := os.MkdirAll(backupRoot, 0o755); err != nil {
		return "", err
	}
	if err := os.WriteFile(dst, data, 0o600); err != nil {
		return "", err
	}
	return dst, nil
}

func removeMCPServerEntry(path string, format mcpFormat, name string, useClaudeLock bool) (bool, error) {
	if useClaudeLock {
		unlock, lerr := acquireMkdirLock(path, 5*time.Second)
		if lerr != nil {
			return false, lerr
		}
		defer unlock()
	}
	switch format {
	case fmtCodex, fmtGrok:
		return removeTOMLMCPServerEntry(path, name)
	case fmtDsh:
		return removeDshMCPServerEntry(path, name)
	default:
		return removeJSONMCPServerEntry(path, format, name)
	}
}

func removeJSONMCPServerEntry(path string, format mcpFormat, name string) (bool, error) {
	raw, err := os.ReadFile(path)
	if err != nil {
		if os.IsNotExist(err) {
			return false, nil
		}
		return false, err
	}
	var root map[string]any
	if err := json.Unmarshal(stripJSONComments(raw), &root); err != nil {
		return false, fmt.Errorf("parse %s: %w", path, err)
	}
	var cur any = root
	for _, k := range jsonMCPKeyPath(format) {
		mp, ok := cur.(map[string]any)
		if !ok {
			return false, nil
		}
		cur = mp[k]
	}
	servers, ok := cur.(map[string]any)
	if !ok {
		return false, nil
	}
	if _, exists := servers[name]; !exists {
		return false, nil
	}
	delete(servers, name)
	out, err := json.MarshalIndent(root, "", "  ")
	if err != nil {
		return false, err
	}
	out = append(out, '\n')
	if err := atomicWriteFile(path, out, 0o600); err != nil {
		return false, err
	}
	return true, nil
}

func removeTOMLMCPServerEntry(path, name string) (bool, error) {
	raw, err := os.ReadFile(path)
	if err != nil {
		if os.IsNotExist(err) {
			return false, nil
		}
		return false, err
	}
	orig := string(raw)
	useCRLF := strings.Contains(orig, "\r\n")
	norm := strings.ReplaceAll(orig, "\r\n", "\n")
	var lines []string
	if strings.TrimSpace(norm) != "" {
		lines = strings.Split(strings.TrimRight(norm, "\n"), "\n")
	}
	outLines := mergeTOMLMCPLines(lines, map[string][]string{}, nil, map[string]bool{name: true})
	next := formatTOMLOutput(outLines, useCRLF)
	if next == orig {
		return false, nil
	}
	if err := atomicWriteFile(path, []byte(next), 0o600); err != nil {
		return false, err
	}
	return true, nil
}

func removeDshMCPServerEntry(path, name string) (bool, error) {
	raw, err := os.ReadFile(path)
	if err != nil {
		if os.IsNotExist(err) {
			return false, nil
		}
		return false, err
	}
	orig := string(raw)
	doc, err := parseDshPatchFile(orig)
	if err != nil {
		return false, err
	}
	var nextItems [][]string
	removed := false
	for _, item := range doc.items {
		srvName, managed := dshManagedItemName(item)
		if !managed {
			// Also match an unmarked built-in client block by exact serverName.
			if parsed, ok := parseDshMCPItem(item); ok && parsed.Server.Name == name {
				removed = true
				continue
			}
			nextItems = append(nextItems, item)
			continue
		}
		if srvName == name {
			removed = true
			continue
		}
		nextItems = append(nextItems, item)
	}
	if !removed {
		return false, nil
	}
	var outLines []string
	outLines = append(outLines, doc.head...)
	for _, item := range nextItems {
		outLines = append(outLines, item...)
	}
	var next string
	if len(nextItems) == 0 {
		if len(doc.head) > 0 {
			next = strings.Join(doc.head, "\n") + "\n[]\n"
		} else {
			next = "[]\n"
		}
	} else {
		next = strings.Join(outLines, "\n") + "\n"
	}
	if err := procutil.WriteFileAtomic(path, []byte(next), 0o600); err != nil {
		return false, err
	}
	return true, nil
}
