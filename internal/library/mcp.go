package library

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"sort"
	"strings"
	"time"
)

var (
	mcpNameRe    = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$`)
	dshNameRe    = regexp.MustCompile(`^[A-Za-z0-9_-]{1,32}$`)
	envRefWhole  = regexp.MustCompile(`^\$\{([A-Za-z_][A-Za-z0-9_]*)\}$`)
	envRefBearer = regexp.MustCompile(`^Bearer \$\{([A-Za-z_][A-Za-z0-9_]*)\}$`)
	envRefAny    = regexp.MustCompile(`\$\{([A-Za-z_][A-Za-z0-9_]*)\}`)
)

func validateServerName(name string) error {
	name = strings.TrimSpace(name)
	if !mcpNameRe.MatchString(name) {
		return fmt.Errorf("invalid MCP server name %q (use letters, digits, ., _, -; max 64 chars)", name)
	}
	if strings.EqualFold(name, RouterEntryName) {
		return fmt.Errorf("MCP server name %q is reserved for Clowder MCP Router", RouterEntryName)
	}
	return nil
}

// syncMCP syncs all library MCP servers to installed targets, only touching entries owned by Clowder.
func (m *Manager) syncMCP(lib *Library, targets []*Target, res *SyncResult) {
	if lib.Applied == nil {
		lib.Applied = map[string]Applied{}
	}

	// Group installed targets by primary MCP file path so twins (agy + antigravity) write once.
	type fileGroup struct {
		primary *Target
		members []*Target
	}
	var groups []*fileGroup
	byPath := map[string]*fileGroup{}
	for _, t := range targets {
		if !t.Installed || t.MCPPath == "" {
			continue
		}
		key := filepath.Clean(t.MCPPath)
		g, ok := byPath[key]
		if !ok {
			g = &fileGroup{primary: t}
			byPath[key] = g
			groups = append(groups, g)
		}
		g.members = append(g.members, t)
	}

	for _, g := range groups {
		t := g.primary
		memberIDs := make([]string, 0, len(g.members))
		for _, member := range g.members {
			memberIDs = append(memberIDs, member.ID)
		}
		agentMode := EffectiveAgentRouterMode(lib, t.ID, memberIDs...)
		useRouter := lib.MCPRouter && agentMode != AgentRouterModeDirect

		desired := map[string]MCPServer{}
		hasRouted := false
		for _, srv := range lib.MCP {
			if srv.Disabled {
				continue
			}
			assigned := false
			for _, member := range g.members {
				if srv.AllAgents || slices.Contains(srv.Agents, member.ID) {
					assigned = true
					break
				}
			}
			if !assigned {
				continue
			}
			if useRouter && srv.EffectiveRouteMode() == RouteModeRouter {
				hasRouted = true
				continue
			}
			desired[srv.Name] = srv
		}
		if hasRouted {
			desired[RouterEntryName] = MCPServer{
				Name:      RouterEntryName,
				Transport: "stdio",
				Command:   m.resolvedClowderBin(),
				Args:      []string{"mcp", "router", "--agent", t.ID},
				Local:     true,
			}
		}

		ownedSet := map[string]bool{}
		for _, member := range g.members {
			for _, name := range lib.Applied[member.ID].MCP {
				ownedSet[name] = true
			}
		}
		if len(desired) == 0 && len(ownedSet) == 0 {
			continue
		}

		allPaths := append([]string{t.MCPPath}, t.MCPAlso...)
		var writtenNames []string
		wroteOK := true
		for i, p := range allPaths {
			w, changed, err := m.syncMCPFile(p, t.MCPFormat, desired, ownedSet, t.ID == "claude")
			if err != nil {
				wroteOK = false
				res.Problems = append(res.Problems, Problem{
					Scope: t.ID,
					Kind:  "mcp",
					Item:  p,
					Error: err.Error(),
				})
				continue
			}
			if changed {
				res.Changed++
			}
			if i == 0 {
				writtenNames = w
			}
		}

		if wroteOK {
			sort.Strings(writtenNames)
			for _, member := range g.members {
				ap := lib.Applied[member.ID]
				ap.MCP = append([]string(nil), writtenNames...)
				lib.Applied[member.ID] = ap
			}
		}
	}
}

func (m *Manager) syncMCPFile(path string, format mcpFormat, desired map[string]MCPServer, owned map[string]bool, useClaudeLock bool) (written []string, changed bool, err error) {
	if useClaudeLock {
		unlock, lerr := acquireMkdirLock(path, 5*time.Second)
		if lerr != nil {
			return nil, false, lerr
		}
		defer unlock()
	}

	switch format {
	case fmtCodex, fmtGrok:
		return m.syncTOMLMCPFile(path, format, desired, owned)
	case fmtDsh:
		return m.syncDshMCPFile(path, desired, owned)
	default:
		return m.syncJSONMCPFile(path, format, desired, owned)
	}
}

// ============================================================================
// JSON MCP writer (Claude, Gemini, Antigravity, Devin, Pi, ZCode, Cursor, OpenCode, CodeBuddy, WorkBuddy)
// ============================================================================

func jsonMCPKeyPath(format mcpFormat) []string {
	switch format {
	case fmtZCode:
		return []string{"mcp", "servers"}
	case fmtOpenCode:
		return []string{"mcp"}
	default:
		return []string{"mcpServers"}
	}
}

func (m *Manager) syncJSONMCPFile(path string, format mcpFormat, desired map[string]MCPServer, owned map[string]bool) ([]string, bool, error) {
	raw, err := os.ReadFile(path)
	existed := err == nil
	if err != nil && !os.IsNotExist(err) {
		return nil, false, err
	}
	if !existed && len(desired) == 0 {
		return nil, false, nil
	}

	root := map[string]any{}
	if existed && len(strings.TrimSpace(string(raw))) > 0 {
		cleaned := stripJSONComments(raw)
		if err := json.Unmarshal(cleaned, &root); err != nil {
			return nil, false, fmt.Errorf("parse %s: %w", path, err)
		}
		if root == nil {
			root = map[string]any{}
		}
	}

	keyPath := jsonMCPKeyPath(format)
	servers := ensureNestedMap(root, keyPath)

	didChange := false
	// Remove servers previously owned by Clowder that are no longer desired.
	for name := range owned {
		if _, want := desired[name]; !want {
			if _, exists := servers[name]; exists {
				delete(servers, name)
				didChange = true
			}
		}
	}

	// Upsert desired servers, merging over existing entry to preserve user-added keys.
	var written []string
	names := make([]string, 0, len(desired))
	for name := range desired {
		names = append(names, name)
	}
	sort.Strings(names)
	for _, name := range names {
		srv := desired[name]
		entry, ok := buildJSONMCPEntry(format, srv)
		if !ok {
			continue
		}
		existing, _ := servers[name].(map[string]any)
		merged := mergeJSONMCPEntry(existing, entry, format)
		if !jsonEqual(existing, merged) {
			servers[name] = merged
			didChange = true
		}
		written = append(written, name)
	}

	if !didChange {
		return written, false, nil
	}

	if existed {
		_ = m.backupFile(path)
	}
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		return nil, false, err
	}
	out, err := json.MarshalIndent(root, "", "  ")
	if err != nil {
		return nil, false, err
	}
	out = append(out, '\n')
	if err := atomicWriteFile(path, out, 0o600); err != nil {
		return nil, false, err
	}
	return written, true, nil
}

func buildJSONMCPEntry(format mcpFormat, s MCPServer) (map[string]any, bool) {
	e := map[string]any{}
	args := s.Args
	if args == nil {
		args = []string{}
	}
	switch format {
	case fmtClaude, fmtZCode:
		e["type"] = normalizeTransport(s)
		if s.Remote() {
			e["url"] = s.URL
			if len(s.Headers) > 0 {
				e["headers"] = cloneStringMap(s.Headers)
			}
		} else {
			e["command"] = s.Command
			e["args"] = args
			env := s.Env
			if env == nil {
				env = map[string]string{}
			}
			e["env"] = cloneStringMap(env)
		}
		if format == fmtClaude && s.CallTimeout > 0 {
			e["timeout"] = s.CallTimeout * 1000
		}
	case fmtGemini:
		if s.Remote() {
			if s.Transport == "http" {
				e["httpUrl"] = s.URL
			} else {
				e["url"] = s.URL
			}
			if len(s.Headers) > 0 {
				e["headers"] = cloneStringMap(s.Headers)
			}
		} else {
			e["command"] = s.Command
			e["args"] = args
			if len(s.Env) > 0 {
				e["env"] = cloneStringMap(s.Env)
			}
		}
		if s.CallTimeout > 0 {
			e["timeout"] = s.CallTimeout * 1000
		}
	case fmtAntigravity:
		if s.Remote() {
			if s.Transport == "sse" {
				e["type"] = "sse"
			}
			e["serverUrl"] = s.URL
			if len(s.Headers) > 0 {
				e["headers"] = cloneStringMap(s.Headers)
			}
		} else {
			e["command"] = s.Command
			e["args"] = args
			if len(s.Env) > 0 {
				e["env"] = cloneStringMap(s.Env)
			}
		}
	case fmtDevin, fmtKimi:
		e["transport"] = normalizeTransport(s)
		if s.Remote() {
			e["url"] = s.URL
			if len(s.Headers) > 0 {
				e["headers"] = cloneStringMap(s.Headers)
			}
		} else {
			e["command"] = s.Command
			e["args"] = args
			if len(s.Env) > 0 {
				e["env"] = cloneStringMap(s.Env)
			}
		}
		if format == fmtKimi && s.CallTimeout > 0 {
			e["toolTimeoutMs"] = s.CallTimeout * 1000
		}
	case fmtOpenCode:
		if s.Remote() {
			e["type"] = "remote"
			e["url"] = s.URL
			if len(s.Headers) > 0 {
				e["headers"] = cloneStringMap(s.Headers)
			}
		} else {
			e["type"] = "local"
			cmd := append([]string{s.Command}, args...)
			e["command"] = cmd
			if len(s.Env) > 0 {
				e["environment"] = cloneStringMap(s.Env)
			}
		}
		e["enabled"] = true
	default: // fmtPiNative, fmtCursor
		if s.Remote() {
			e["url"] = s.URL
			if len(s.Headers) > 0 {
				e["headers"] = cloneStringMap(s.Headers)
			}
		} else {
			e["command"] = s.Command
			e["args"] = args
			if len(s.Env) > 0 {
				e["env"] = cloneStringMap(s.Env)
			}
		}
	}
	return e, true
}

func ownedJSONKeys(format mcpFormat) []string {
	switch format {
	case fmtGemini:
		return []string{"type", "httpUrl", "url", "headers", "command", "args", "env"}
	case fmtAntigravity:
		return []string{"type", "serverUrl", "url", "headers", "command", "args", "env"}
	case fmtOpenCode:
		return []string{"type", "url", "headers", "command", "environment", "enabled"}
	default:
		return []string{"type", "transport", "url", "headers", "command", "args", "env"}
	}
}

func mergeJSONMCPEntry(existing, fresh map[string]any, format mcpFormat) map[string]any {
	out := map[string]any{}
	for k, v := range existing {
		out[k] = v
	}
	for _, k := range ownedJSONKeys(format) {
		delete(out, k)
	}
	for k, v := range fresh {
		out[k] = v
	}
	return out
}

// ============================================================================
// Helpers
// ============================================================================

func normalizeTransport(s MCPServer) string {
	switch strings.ToLower(strings.TrimSpace(s.Transport)) {
	case "http", "streamable-http":
		return "http"
	case "sse":
		return "sse"
	default:
		if s.URL != "" && s.Command == "" {
			return "http"
		}
		return "stdio"
	}
}

func ensureNestedMap(root map[string]any, keys []string) map[string]any {
	cur := root
	for _, k := range keys {
		next, ok := cur[k].(map[string]any)
		if !ok || next == nil {
			next = map[string]any{}
			cur[k] = next
		}
		cur = next
	}
	return cur
}

func cloneStringMap(m map[string]string) map[string]string {
	if m == nil {
		return nil
	}
	out := make(map[string]string, len(m))
	for k, v := range m {
		out[k] = v
	}
	return out
}

func sortedKeys(m map[string]string) []string {
	keys := make([]string, 0, len(m))
	for k := range m {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	return keys
}

func jsonEqual(a, b any) bool {
	if a == nil && b == nil {
		return true
	}
	ba, ea := json.Marshal(a)
	bb, eb := json.Marshal(b)
	return ea == nil && eb == nil && string(ba) == string(bb)
}

func firstString(m map[string]any, keys ...string) string {
	for _, k := range keys {
		if v, ok := m[k].(string); ok && strings.TrimSpace(v) != "" {
			return strings.TrimSpace(v)
		}
	}
	return ""
}

func toStringSlice(v any) []string {
	arr, ok := v.([]any)
	if !ok {
		return nil
	}
	var out []string
	for _, item := range arr {
		if s, ok := item.(string); ok {
			out = append(out, s)
		}
	}
	return out
}

func toStringMap(v any) map[string]string {
	mp, ok := v.(map[string]any)
	if !ok {
		return nil
	}
	out := make(map[string]string, len(mp))
	for k, val := range mp {
		if s, ok := val.(string); ok {
			out[k] = s
		}
	}
	return out
}

// stripJSONComments strips // and /* */ comments while preserving string literals (for JSONC like Gemini settings.json).
func stripJSONComments(src []byte) []byte {
	var out []byte
	inStr := false
	escaped := false
	for i := 0; i < len(src); i++ {
		c := src[i]
		if inStr {
			out = append(out, c)
			if escaped {
				escaped = false
			} else if c == '\\' {
				escaped = true
			} else if c == '"' {
				inStr = false
			}
			continue
		}
		if c == '"' {
			inStr = true
			out = append(out, c)
			continue
		}
		if c == '/' && i+1 < len(src) {
			if src[i+1] == '/' {
				i += 2
				for i < len(src) && src[i] != '\n' {
					i++
				}
				if i < len(src) {
					out = append(out, '\n')
				}
				continue
			}
			if src[i+1] == '*' {
				i += 2
				for i+1 < len(src) && !(src[i] == '*' && src[i+1] == '/') {
					i++
				}
				i++
				continue
			}
		}
		out = append(out, c)
	}
	return out
}

// acquireMkdirLock implements proper-lockfile-compatible mkdir locking (e.g. for ~/.claude.json).
func acquireMkdirLock(targetPath string, timeout time.Duration) (func(), error) {
	realPath := targetPath
	if r, err := filepath.EvalSymlinks(targetPath); err == nil {
		realPath = r
	}
	lockDir := realPath + ".lock"
	deadline := time.Now().Add(timeout)
	for {
		err := os.Mkdir(lockDir, 0o700)
		if err == nil {
			return func() { _ = os.Remove(lockDir) }, nil
		}
		if fi, statErr := os.Stat(lockDir); statErr == nil && time.Since(fi.ModTime()) > 10*time.Second {
			_ = os.Remove(lockDir)
			continue
		}
		if time.Now().After(deadline) {
			return nil, fmt.Errorf("timeout waiting for lock %s", lockDir)
		}
		time.Sleep(40 * time.Millisecond)
	}
}
