package library

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"sort"
	"strconv"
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
	return nil
}

// SyncPluginMCP reconciles only generated entries. All transports go through
// clowder mcp plugin so project/agent identity is resolved at invocation time.
func (m *Manager) SyncPluginMCP(servers []MCPServer) {
	m.mu.Lock()
	defer m.mu.Unlock()
	lib, fresh, err := m.loadLocked()
	if err != nil {
		return
	}
	const marker = "clowder:plugin-v2"
	previous := map[string]MCPServer{}
	keep := lib.MCP[:0]
	for _, s := range lib.MCP {
		if s.Note == marker && len(s.Args) == 5 && s.Args[0] == "mcp" && s.Args[1] == "plugin" {
			previous[s.Name] = s
		} else {
			keep = append(keep, s)
		}
	}
	if len(servers) == 0 && len(previous) == 0 {
		return
	}
	targets := m.targets()
	for _, s := range servers {
		if slices.ContainsFunc(keep, func(k MCPServer) bool { return k.Name == s.Name }) {
			continue
		}
		s.Note = marker
		if prev, ok := previous[s.Name]; ok {
			s.Disabled, s.Agents, s.PausedAgents = prev.Disabled, prev.Agents, prev.PausedAgents
		} else {
			for _, t := range targets {
				if t.Installed && t.MCPPath != "" {
					s.Agents = append(s.Agents, t.ID)
				}
			}
		}
		keep = append(keep, s)
	}
	lib.MCP = keep
	if m.materializeFreshBuiltinsLocked(lib, fresh) != nil || m.saveLocked(lib) != nil {
		return
	}
	m.syncMCP(lib, targets, &SyncResult{})
	_ = m.saveLocked(lib)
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
		desired := map[string]MCPServer{}
		for _, srv := range lib.MCP {
			if srv.Disabled {
				continue
			}
			for _, member := range g.members {
				if slices.Contains(srv.Agents, member.ID) {
					desired[srv.Name] = srv
					break
				}
			}
		}

		ownedSet := map[string]bool{}
		for _, member := range g.members {
			for _, name := range lib.Applied[member.ID].MCP {
				ownedSet[name] = true
			}
		}
		// Never adopt a user's same-name server just because a plugin was enabled.
		for name, srv := range desired {
			if srv.Note != "clowder:plugin-v2" || ownedSet[name] {
				continue
			}
			for _, file := range append([]string{t.MCPPath}, t.MCPAlso...) {
				if slices.ContainsFunc(readAgentMCPServers(file, t.MCPFormat), func(s MCPServer) bool { return s.Name == name }) {
					delete(desired, name)
				}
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
// Surgical TOML MCP writer (Codex, Grok) — preserves all comments & formatting
// ============================================================================

type tomlSection struct {
	header string // raw header line (trimmed)
	key    string // parsed dotted table key without brackets, e.g. mcp_servers.obscura
	start  int    // inclusive line index
	end    int    // exclusive line index
}

func parseTOMLSections(lines []string) []tomlSection {
	var sections []tomlSection
	for i, raw := range lines {
		trim := strings.TrimSpace(raw)
		if !strings.HasPrefix(trim, "[") || strings.HasPrefix(trim, "[[") {
			continue
		}
		// Strip trailing inline comment outside quotes
		hdr := stripTOMLComment(trim)
		if !strings.HasSuffix(hdr, "]") {
			continue
		}
		inner := strings.TrimSpace(hdr[1 : len(hdr)-1])
		if inner == "" {
			continue
		}
		if len(sections) > 0 {
			sections[len(sections)-1].end = i
		}
		sections = append(sections, tomlSection{
			header: trim,
			key:    inner,
			start:  i,
			end:    len(lines),
		})
	}
	return sections
}

func stripTOMLComment(line string) string {
	inSingle, inDouble, escaped := false, false, false
	for i := 0; i < len(line); i++ {
		c := line[i]
		if escaped {
			escaped = false
			continue
		}
		if c == '\\' && inDouble {
			escaped = true
			continue
		}
		if c == '\'' && !inDouble {
			inSingle = !inSingle
			continue
		}
		if c == '"' && !inSingle {
			inDouble = !inDouble
			continue
		}
		if c == '#' && !inSingle && !inDouble {
			return strings.TrimSpace(line[:i])
		}
	}
	return strings.TrimSpace(line)
}

func tomlMCPServerName(tableKey string) (name string, isSubtable bool, ok bool) {
	rest, found := strings.CutPrefix(tableKey, "mcp_servers.")
	if !found || rest == "" {
		return "", false, false
	}
	// Handle quoted server name: mcp_servers."my.server" or mcp_servers."my.server".env
	if strings.HasPrefix(rest, `"`) {
		end := 1
		for end < len(rest) {
			if rest[end] == '\\' {
				end += 2
				continue
			}
			if rest[end] == '"' {
				break
			}
			end++
		}
		if end >= len(rest) {
			return "", false, false
		}
		unquoted, err := strconv.Unquote(rest[:end+1])
		if err != nil {
			return "", false, false
		}
		tail := rest[end+1:]
		if tail == "" {
			return unquoted, false, true
		}
		if strings.HasPrefix(tail, ".") {
			return unquoted, true, true
		}
		return "", false, false
	}
	parts := strings.Split(rest, ".")
	return parts[0], len(parts) > 1, true
}

func formatTOMLKeyPart(k string) string {
	if regexp.MustCompile(`^[A-Za-z0-9_-]+$`).MatchString(k) {
		return k
	}
	return strconv.Quote(k)
}

func renderTOMLMCPBlock(format mcpFormat, s MCPServer) ([]string, error) {
	if format == fmtCodex && s.Transport == "sse" {
		return nil, errors.New("Codex does not support SSE MCP servers (use http or stdio)")
	}
	var lines []string
	lines = append(lines, fmt.Sprintf("[mcp_servers.%s]", formatTOMLKeyPart(s.Name)))
	if s.Remote() {
		lines = append(lines, fmt.Sprintf("url = %s", strconv.Quote(s.URL)))
		if format == fmtCodex {
			plain := map[string]string{}
			envHeaders := map[string]string{}
			var bearerVar string
			for k, v := range s.Headers {
				if strings.EqualFold(k, "Authorization") {
					if m := envRefBearer.FindStringSubmatch(v); m != nil {
						bearerVar = m[1]
						continue
					}
				}
				if m := envRefWhole.FindStringSubmatch(v); m != nil {
					envHeaders[k] = m[1]
					continue
				}
				plain[k] = v
			}
			if len(plain) > 0 {
				lines = append(lines, "http_headers = "+renderTOMLInlineTable(plain))
			}
			if bearerVar != "" {
				lines = append(lines, fmt.Sprintf("bearer_token_env_var = %s", strconv.Quote(bearerVar)))
			}
			if len(envHeaders) > 0 {
				lines = append(lines, "env_http_headers = "+renderTOMLInlineTable(envHeaders))
			}
		} else if len(s.Headers) > 0 {
			lines = append(lines, "headers = "+renderTOMLInlineTable(s.Headers))
		}
	} else {
		lines = append(lines, fmt.Sprintf("command = %s", strconv.Quote(s.Command)))
		lines = append(lines, "args = "+renderTOMLStringArray(s.Args))
		if format == fmtCodex {
			plain := map[string]string{}
			var envVars []string
			if s.Note == "clowder:plugin-v2" {
				envVars = []string{"CLOWDER_AGENT_ID", "CLOWDER_PROJECT_PATH", "CLOWDER_TOPIC_ID"}
			}
			for k, v := range s.Env {
				if m := envRefWhole.FindStringSubmatch(v); m != nil && m[1] == k {
					envVars = append(envVars, k)
					continue
				}
				plain[k] = v
			}
			sort.Strings(envVars)
			if len(plain) > 0 {
				lines = append(lines, "env = "+renderTOMLInlineTable(plain))
			}
			if len(envVars) > 0 {
				lines = append(lines, "env_vars = "+renderTOMLStringArray(envVars))
			}
		} else if len(s.Env) > 0 {
			lines = append(lines, "env = "+renderTOMLInlineTable(s.Env))
		}
	}
	if format == fmtCodex {
		if s.StartupTimeout > 0 {
			lines = append(lines, fmt.Sprintf("startup_timeout_sec = %d", s.StartupTimeout))
		}
		if s.CallTimeout > 0 {
			lines = append(lines, fmt.Sprintf("tool_timeout_sec = %d", s.CallTimeout))
		}
	}
	return lines, nil
}

func renderTOMLStringArray(items []string) string {
	if len(items) == 0 {
		return "[]"
	}
	quoted := make([]string, len(items))
	for i, it := range items {
		quoted[i] = strconv.Quote(it)
	}
	return "[" + strings.Join(quoted, ", ") + "]"
}

func renderTOMLInlineTable(m map[string]string) string {
	keys := make([]string, 0, len(m))
	for k := range m {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	parts := make([]string, 0, len(keys))
	for _, k := range keys {
		parts = append(parts, fmt.Sprintf("%s = %s", formatTOMLKeyPart(k), strconv.Quote(m[k])))
	}
	return "{ " + strings.Join(parts, ", ") + " }"
}

func (m *Manager) syncTOMLMCPFile(path string, format mcpFormat, desired map[string]MCPServer, owned map[string]bool) ([]string, bool, error) {
	raw, err := os.ReadFile(path)
	existed := err == nil
	if err != nil && !os.IsNotExist(err) {
		return nil, false, err
	}
	if !existed && len(desired) == 0 {
		return nil, false, nil
	}

	orig := string(raw)
	useCRLF := strings.Contains(orig, "\r\n")
	norm := strings.ReplaceAll(orig, "\r\n", "\n")

	var lines []string
	if strings.TrimSpace(norm) != "" {
		lines = strings.Split(strings.TrimRight(norm, "\n"), "\n")
	}

	// Render desired blocks first so unsupported servers (e.g. Codex SSE) fail gracefully per-server.
	desiredBlocks := map[string][]string{}
	var written []string
	names := make([]string, 0, len(desired))
	for name := range desired {
		names = append(names, name)
	}
	sort.Strings(names)
	for _, name := range names {
		blk, rerr := renderTOMLMCPBlock(format, desired[name])
		if rerr != nil {
			continue
		}
		desiredBlocks[name] = blk
		written = append(written, name)
	}

	sections := parseTOMLSections(lines)
	// Determine which line ranges to remove/replace:
	// - Any [mcp_servers.<name>] or [mcp_servers.<name>.*] where name is in desiredBlocks OR owned.
	removeLine := make([]bool, len(lines))
	insertAt := map[int][]string{} // section start line -> replacement lines
	placed := map[string]bool{}

	for _, sec := range sections {
		name, isSub, ok := tomlMCPServerName(sec.key)
		if !ok {
			continue
		}
		_, isDesired := desiredBlocks[name]
		isOwned := owned[name]
		if !isDesired && !isOwned {
			continue
		}
		for i := sec.start; i < sec.end; i++ {
			removeLine[i] = true
		}
		if isDesired && !isSub && !placed[name] {
			// Preserve trailing blank line if section originally had one
			blk := append([]string(nil), desiredBlocks[name]...)
			if sec.end > sec.start && strings.TrimSpace(lines[sec.end-1]) == "" {
				blk = append(blk, "")
			}
			insertAt[sec.start] = blk
			placed[name] = true
		}
	}

	var outLines []string
	for i := 0; i < len(lines); i++ {
		if blk, ok := insertAt[i]; ok {
			outLines = append(outLines, blk...)
		}
		if !removeLine[i] {
			outLines = append(outLines, lines[i])
		}
	}

	// Append newly added servers that weren't in the file yet.
	for _, name := range written {
		if placed[name] {
			continue
		}
		if len(outLines) > 0 && strings.TrimSpace(outLines[len(outLines)-1]) != "" {
			outLines = append(outLines, "")
		}
		outLines = append(outLines, desiredBlocks[name]...)
	}

	// Collapse excessive consecutive blank lines caused by removals.
	var compact []string
	blankRun := 0
	for _, l := range outLines {
		if strings.TrimSpace(l) == "" {
			blankRun++
			if blankRun <= 1 {
				compact = append(compact, "")
			}
		} else {
			blankRun = 0
			compact = append(compact, l)
		}
	}
	next := strings.TrimRight(strings.Join(compact, "\n"), "\n")
	if next != "" {
		next += "\n"
	}
	if useCRLF && next != "" {
		next = strings.ReplaceAll(next, "\n", "\r\n")
	}

	if next == orig {
		return written, false, nil
	}
	if existed {
		_ = m.backupFile(path)
	}
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		return nil, false, err
	}
	if err := atomicWriteFile(path, []byte(next), 0o600); err != nil {
		return nil, false, err
	}
	return written, true, nil
}

// ============================================================================
// DeepSeek Harness (dsh) cordis.patch.yml surgical block editor
// ============================================================================

type dshPatchDoc struct {
	head  []string
	items [][]string
}

func parseDshPatchFile(raw string) (*dshPatchDoc, error) {
	doc := &dshPatchDoc{}
	norm := strings.TrimRight(strings.ReplaceAll(raw, "\r\n", "\n"), "\n")
	if strings.TrimSpace(norm) == "" {
		return doc, nil
	}
	for _, line := range strings.Split(norm, "\n") {
		trim := strings.TrimSpace(line)
		switch {
		case strings.HasPrefix(line, "- ") || line == "-":
			doc.items = append(doc.items, []string{line})
		case len(doc.items) == 0:
			if trim != "[]" {
				doc.head = append(doc.head, line)
			}
		default:
			doc.items[len(doc.items)-1] = append(doc.items[len(doc.items)-1], line)
		}
	}
	return doc, nil
}

// dshManagedItemName returns the MCP serverName if a top-level patch item is managed by clowder or magpie.
func dshManagedItemName(item []string) (serverName string, managed bool) {
	joined := strings.Join(item, "\n")
	if !strings.Contains(joined, "@deepseek-ai/dsh-mcp-client") {
		return "", false
	}
	isMarked := strings.Contains(joined, "# clowder") ||
		strings.Contains(joined, "# magpie") ||
		strings.Contains(joined, "id: clowder-mcp-") ||
		strings.Contains(joined, "id: magpie-mcp-")
	if !isMarked {
		return "", false
	}
	for _, line := range item {
		trim := strings.TrimSpace(line)
		if rest, ok := strings.CutPrefix(trim, "serverName:"); ok {
			rest = strings.TrimSpace(rest)
			rest = strings.Trim(rest, `"'`)
			return rest, true
		}
	}
	return "", true
}

func renderDshMCPItem(s MCPServer) ([]string, error) {
	if !dshNameRe.MatchString(s.Name) {
		return nil, fmt.Errorf("DeepSeek Harness requires server name matching [A-Za-z0-9_-]{1,32}: %q", s.Name)
	}
	if s.Transport == "sse" {
		return nil, errors.New("DeepSeek Harness does not support SSE MCP servers")
	}
	lines := []string{
		"- insert:",
		"    # clowder",
		fmt.Sprintf("    - id: clowder-mcp-%s", s.Name),
		`      name: "@deepseek-ai/dsh-mcp-client"`,
		"      config:",
		fmt.Sprintf("        serverName: %s", strconv.Quote(s.Name)),
	}
	if s.Remote() {
		lines = append(lines, `        transport: "streamable-http"`)
		lines = append(lines, fmt.Sprintf("        url: %s", strconv.Quote(s.URL)))
		if len(s.Headers) > 0 {
			lines = append(lines, "        headers:")
			keys := sortedKeys(s.Headers)
			for _, k := range keys {
				lines = append(lines, fmt.Sprintf("          %s: %s", yamlKey(k), formatDshYAMLVal(s.Headers[k])))
			}
		}
	} else {
		lines = append(lines, `        transport: "stdio"`)
		lines = append(lines, fmt.Sprintf("        command: %s", strconv.Quote(s.Command)))
		if len(s.Args) == 0 {
			lines = append(lines, "        args: []")
		} else {
			quoted := make([]string, len(s.Args))
			for i, a := range s.Args {
				quoted[i] = strconv.Quote(a)
			}
			lines = append(lines, "        args: [ "+strings.Join(quoted, ", ")+" ]")
		}
		if len(s.Env) > 0 {
			lines = append(lines, "        env:")
			keys := sortedKeys(s.Env)
			for _, k := range keys {
				lines = append(lines, fmt.Sprintf("          %s: %s", yamlKey(k), formatDshYAMLVal(s.Env[k])))
			}
		}
	}
	if s.CallTimeout > 0 {
		lines = append(lines, fmt.Sprintf("        toolCallTimeoutMs: %d", s.CallTimeout*1000))
	}
	return lines, nil
}

func formatDshYAMLVal(v string) string {
	if m := envRefWhole.FindStringSubmatch(v); m != nil {
		return "!!js process.env." + m[1]
	}
	if envRefAny.MatchString(v) {
		// Compose JS expression concatenating literals and (process.env.VAR ?? "")
		var parts []string
		last := 0
		for _, loc := range envRefAny.FindAllStringSubmatchIndex(v, -1) {
			if loc[0] > last {
				parts = append(parts, strconv.Quote(v[last:loc[0]]))
			}
			varName := v[loc[2]:loc[3]]
			parts = append(parts, fmt.Sprintf("(process.env.%s ?? \"\")", varName))
			last = loc[1]
		}
		if last < len(v) {
			parts = append(parts, strconv.Quote(v[last:]))
		}
		return "!!js " + strconv.Quote(strings.Join(parts, " + "))
	}
	return strconv.Quote(v)
}

func yamlKey(k string) string {
	if regexp.MustCompile(`^[A-Za-z_][A-Za-z0-9_-]*$`).MatchString(k) {
		return k
	}
	return strconv.Quote(k)
}

func (m *Manager) syncDshMCPFile(path string, desired map[string]MCPServer, owned map[string]bool) ([]string, bool, error) {
	raw, err := os.ReadFile(path)
	existed := err == nil
	if err != nil && !os.IsNotExist(err) {
		return nil, false, err
	}
	if !existed && len(desired) == 0 {
		return nil, false, nil
	}

	orig := string(raw)
	doc, err := parseDshPatchFile(orig)
	if err != nil {
		return nil, false, err
	}

	desiredItems := map[string][]string{}
	var written []string
	names := make([]string, 0, len(desired))
	for n := range desired {
		names = append(names, n)
	}
	sort.Strings(names)
	for _, n := range names {
		blk, rerr := renderDshMCPItem(desired[n])
		if rerr != nil {
			continue
		}
		desiredItems[n] = blk
		written = append(written, n)
	}

	var nextItems [][]string
	placed := map[string]bool{}
	for _, item := range doc.items {
		srvName, managed := dshManagedItemName(item)
		if !managed {
			nextItems = append(nextItems, item)
			continue
		}
		if blk, ok := desiredItems[srvName]; ok {
			if !placed[srvName] {
				nextItems = append(nextItems, blk)
				placed[srvName] = true
			}
			continue
		}
		// If it was owned by clowder/magpie and no longer desired, drop it.
		if owned[srvName] {
			continue
		}
		nextItems = append(nextItems, item)
	}
	for _, n := range written {
		if !placed[n] {
			nextItems = append(nextItems, desiredItems[n])
		}
	}

	var outLines []string
	outLines = append(outLines, doc.head...)
	for _, item := range nextItems {
		outLines = append(outLines, item...)
	}
	var next string
	if len(nextItems) == 0 && existed {
		if len(doc.head) > 0 {
			next = strings.Join(doc.head, "\n") + "\n[]\n"
		} else {
			next = "[]\n"
		}
	} else if len(outLines) > 0 {
		next = strings.Join(outLines, "\n") + "\n"
	}

	if next == orig {
		return written, false, nil
	}
	if existed {
		_ = m.backupFile(path)
	}
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		return nil, false, err
	}
	if err := atomicWriteFile(path, []byte(next), 0o600); err != nil {
		return nil, false, err
	}
	return written, true, nil
}

// ============================================================================
// Discovery: find MCP servers present in local agent configs not yet in library
// ============================================================================

func (m *Manager) discoverUnmanagedMCP(lib *Library, targets []*Target) []DiscoveredMCP {
	known := map[string]bool{}
	for _, s := range lib.MCP {
		known[s.Name] = true
	}
	seen := map[string]bool{} // path -> scanned
	var out []DiscoveredMCP

	for _, t := range targets {
		if !t.Installed || t.MCPPath == "" {
			continue
		}
		cleanPath := filepath.Clean(t.MCPPath)
		if seen[cleanPath] {
			continue
		}
		seen[cleanPath] = true

		found := readAgentMCPServers(t.MCPPath, t.MCPFormat)
		for _, srv := range found {
			if known[srv.Name] {
				continue
			}
			// Skip Codex internal synthetic entries
			if t.ID == "codex" && (srv.Name == "computer-use" || srv.Name == "node_repl") {
				continue
			}
			out = append(out, DiscoveredMCP{
				Name:      srv.Name,
				AgentID:   t.ID,
				AgentName: t.Name,
				Transport: srv.Transport,
				Command:   srv.Command,
				Args:      srv.Args,
				Env:       srv.Env,
				URL:       srv.URL,
				Headers:   srv.Headers,
			})
		}
	}
	sort.Slice(out, func(i, j int) bool {
		if out[i].Name != out[j].Name {
			return out[i].Name < out[j].Name
		}
		return out[i].AgentID < out[j].AgentID
	})
	return out
}

func readAgentMCPServers(path string, format mcpFormat) []MCPServer {
	raw, err := os.ReadFile(path)
	if err != nil || len(raw) == 0 {
		return nil
	}
	switch format {
	case fmtCodex, fmtGrok:
		return readTOMLMCPServers(string(raw))
	case fmtDsh:
		return nil
	default:
		return readJSONMCPServers(raw, format)
	}
}

func readJSONMCPServers(raw []byte, format mcpFormat) []MCPServer {
	var root map[string]any
	if err := json.Unmarshal(stripJSONComments(raw), &root); err != nil {
		return nil
	}
	var cur any = root
	for _, k := range jsonMCPKeyPath(format) {
		mp, ok := cur.(map[string]any)
		if !ok {
			return nil
		}
		cur = mp[k]
	}
	servers, ok := cur.(map[string]any)
	if !ok {
		return nil
	}
	var out []MCPServer
	for name, val := range servers {
		mp, ok := val.(map[string]any)
		if !ok {
			continue
		}
		srv := MCPServer{Name: name}
		if u := firstString(mp, "serverUrl", "httpUrl", "url"); u != "" {
			srv.URL = u
			t := strings.ToLower(firstString(mp, "type", "transport"))
			if t == "sse" || (format == fmtGemini && mp["httpUrl"] == nil && mp["url"] != nil && t != "http") {
				srv.Transport = "sse"
			} else {
				srv.Transport = "http"
			}
			srv.Headers = toStringMap(mp["headers"])
		} else {
			srv.Transport = "stdio"
			if cmdList, ok := mp["command"].([]any); ok && len(cmdList) > 0 {
				if c, ok := cmdList[0].(string); ok {
					srv.Command = c
				}
				for _, a := range cmdList[1:] {
					if as, ok := a.(string); ok {
						srv.Args = append(srv.Args, as)
					}
				}
			} else {
				srv.Command = firstString(mp, "command")
				srv.Args = toStringSlice(mp["args"])
			}
			if env := toStringMap(mp["env"]); len(env) > 0 {
				srv.Env = env
			} else if env := toStringMap(mp["environment"]); len(env) > 0 {
				srv.Env = env
			}
		}
		if srv.Command != "" || srv.URL != "" {
			out = append(out, srv)
		}
	}
	return out
}

func readTOMLMCPServers(raw string) []MCPServer {
	lines := strings.Split(strings.ReplaceAll(raw, "\r\n", "\n"), "\n")
	sections := parseTOMLSections(lines)
	var out []MCPServer
	for _, sec := range sections {
		name, isSub, ok := tomlMCPServerName(sec.key)
		if !ok || isSub {
			continue
		}
		srv := MCPServer{Name: name}
		for i := sec.start + 1; i < sec.end; i++ {
			line := stripTOMLComment(lines[i])
			if line == "" {
				continue
			}
			k, v, hasEq := strings.Cut(line, "=")
			if !hasEq {
				continue
			}
			k = strings.TrimSpace(k)
			v = strings.TrimSpace(v)
			switch k {
			case "command":
				if uq, err := strconv.Unquote(v); err == nil {
					srv.Command = uq
					srv.Transport = "stdio"
				}
			case "url":
				if uq, err := strconv.Unquote(v); err == nil {
					srv.URL = uq
					srv.Transport = "http"
				}
			case "args":
				srv.Args = parseSimpleTOMLStringArray(v)
			}
		}
		if srv.Command != "" || srv.URL != "" {
			out = append(out, srv)
		}
	}
	return out
}

func parseSimpleTOMLStringArray(v string) []string {
	v = strings.TrimSpace(v)
	if !strings.HasPrefix(v, "[") || !strings.HasSuffix(v, "]") {
		return nil
	}
	var out []string
	_ = json.Unmarshal([]byte(v), &out)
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
