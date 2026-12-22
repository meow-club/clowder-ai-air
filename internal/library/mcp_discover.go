package library

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"sort"
	"strconv"
	"strings"

	"github.com/meow-club/clowder-ai-air/internal/procutil"
)

// ============================================================================
// Discovery: find MCP servers present in local agent configs, classify built-in
// residuals, and aggregate same-named external servers across agents.
// ============================================================================

type parsedMCPServer struct {
	Server          MCPServer
	ParseIncomplete bool
}

var builtinMCPSubcommands = map[string]string{
	"clowder-browser":    "browser",
	"clowder-memory":     "memory",
	"clowder-artifacts":  "artifacts",
	"clowder-web-search": "web-search",
}

var builtinAutoInjectedEnvKeys = map[string]bool{
	"CLOWDER_AGENT_ID":  true,
	"CLOWDER_API_URL":   true,
	"CLOWDER_DATA_PATH": true,
	"CLOWDER_TOPIC_ID":  true,
}

func isBuiltinMCPName(name string) bool {
	_, ok := builtinMCPSubcommands[name]
	return ok
}

// isBuiltinMCPResidual matches only authentic Clowder built-in MCP entries:
// exact built-in name + stdio + clowder executable name + `mcp <subcommand>`.
// Third-party servers reusing the same name are intentionally left external.
func (m *Manager) isBuiltinMCPResidual(srv MCPServer) bool {
	expectedSub, ok := builtinMCPSubcommands[srv.Name]
	if !ok {
		return false
	}
	t := strings.ToLower(strings.TrimSpace(srv.Transport))
	if t != "" && t != "stdio" {
		return false
	}
	if strings.TrimSpace(srv.Command) == "" || len(srv.Args) < 2 {
		return false
	}
	if srv.Args[0] != "mcp" || srv.Args[1] != expectedSub {
		return false
	}
	return m.isClowderExecutable(srv.Command)
}

func (m *Manager) isClowderExecutable(cmd string) bool {
	base := strings.ToLower(strings.TrimSuffix(filepath.Base(strings.TrimSpace(cmd)), ".exe"))
	switch base {
	case "clowder", "clowder-ai-air", "clowder-l":
		return true
	}
	if m != nil && strings.TrimSpace(m.clowderBin) != "" {
		curBase := strings.ToLower(strings.TrimSuffix(filepath.Base(strings.TrimSpace(m.clowderBin)), ".exe"))
		if curBase != "" && base == curBase {
			return true
		}
	}
	return false
}

func (m *Manager) isStaleClowderBin(cmd string) bool {
	cmd = strings.TrimSpace(cmd)
	if cmd == "" {
		return true
	}
	if filepath.IsAbs(cmd) {
		if _, err := os.Stat(cmd); err != nil {
			return true
		}
		if cur := m.resolvedClowderBin(); cur != "" && filepath.IsAbs(cur) {
			if _, err := os.Stat(cur); err == nil && !procutil.SamePath(cmd, cur) {
				return true
			}
		}
	}
	return false
}

// groupMCPTargetsByPathKey groups installed targets by normalized physical path
// key so twin targets (e.g. agy + antigravity) are discovered and reported once.
func groupMCPTargetsByPathKey(targets []*Target) []*mcpFileGroup {
	var groups []*mcpFileGroup
	byPath := map[string]*mcpFileGroup{}
	for _, t := range targets {
		if !t.Installed || t.MCPPath == "" {
			continue
		}
		key := procutil.PathKey(t.MCPPath)
		g, ok := byPath[key]
		if !ok {
			g = &mcpFileGroup{primary: t}
			byPath[key] = g
			groups = append(groups, g)
		}
		g.members = append(g.members, t)
	}
	return groups
}

func (m *Manager) discoverMCPState(lib *Library, targets []*Target) ([]DiscoveredMCP, []DiscoveredMCPGroup, []BuiltinMCPResidual) {
	libByName := make(map[string]MCPServer, len(lib.MCP))
	for _, s := range lib.MCP {
		libByName[s.Name] = s
	}

	var discovered []DiscoveredMCP
	residualMap := map[string]*BuiltinMCPResidual{}
	extByName := map[string][]discoveredEntry{}
	libDiffByName := map[string][]discoveredEntry{}

	for _, g := range groupMCPTargetsByPathKey(targets) {
		t := g.primary
		found := m.readAgentMCPServersCached(t.MCPPath, t.MCPFormat)
		for _, item := range found {
			srv := item.Server
			if strings.EqualFold(srv.Name, RouterEntryName) {
				continue
			}
			if t.ID == "codex" && (srv.Name == "computer-use" || srv.Name == "node_repl") {
				continue
			}

			libSrv, inLib := libByName[srv.Name]
			if inLib {
				// Surface local entries that still differ from the library definition
				// instead of silently hiding them behind the library name filter.
				normLib := normalizeForCompare(libSrv)
				normExt := normalizeForCompare(srv)
				if item.ParseIncomplete || mcpConfigFingerprint(normLib, false) != mcpConfigFingerprint(normExt, item.ParseIncomplete) {
					libDiffByName[srv.Name] = append(libDiffByName[srv.Name], discoveredEntry{
						AgentID:         t.ID,
						AgentName:       t.Name,
						Server:          srv,
						ParseIncomplete: item.ParseIncomplete,
					})
				}
				continue
			}

			if m.isBuiltinMCPResidual(srv) {
				res, ok := residualMap[srv.Name]
				if !ok {
					sample := strings.TrimSpace(strings.Join(append([]string{srv.Command}, srv.Args...), " "))
					res = &BuiltinMCPResidual{
						Name:          srv.Name,
						SampleCommand: sample,
					}
					residualMap[srv.Name] = res
				}
				if !slices.Contains(res.Agents, t.ID) {
					res.Agents = append(res.Agents, t.ID)
				}
				if m.isStaleClowderBin(srv.Command) {
					res.StalePath = true
				}
				continue
			}

			discovered = append(discovered, DiscoveredMCP{
				Name:            srv.Name,
				AgentID:         t.ID,
				AgentName:       t.Name,
				Transport:       normalizeTransport(srv),
				Command:         srv.Command,
				Args:            slices.Clone(srv.Args),
				Env:             redactKVMap(srv.Env),
				URL:             srv.URL,
				Headers:         redactKVMap(srv.Headers),
				ParseIncomplete: item.ParseIncomplete,
			})
			extByName[srv.Name] = append(extByName[srv.Name], discoveredEntry{
				AgentID:         t.ID,
				AgentName:       t.Name,
				Server:          srv,
				ParseIncomplete: item.ParseIncomplete,
			})
		}
	}

	sort.Slice(discovered, func(i, j int) bool {
		if discovered[i].Name != discovered[j].Name {
			return discovered[i].Name < discovered[j].Name
		}
		return discovered[i].AgentID < discovered[j].AgentID
	})

	residuals := make([]BuiltinMCPResidual, 0, len(residualMap))
	for _, r := range residualMap {
		sort.Strings(r.Agents)
		residuals = append(residuals, *r)
	}
	sort.Slice(residuals, func(i, j int) bool { return residuals[i].Name < residuals[j].Name })

	var groups []DiscoveredMCPGroup
	for name, entries := range extByName {
		groups = append(groups, buildDiscoveredMCPGroup(name, entries, nil))
	}
	for name, entries := range libDiffByName {
		libSrv := libByName[name]
		groups = append(groups, buildDiscoveredMCPGroup(name, entries, &libSrv))
	}
	sort.Slice(groups, func(i, j int) bool {
		if groups[i].InLibrary != groups[j].InLibrary {
			return !groups[i].InLibrary
		}
		return groups[i].Name < groups[j].Name
	})

	return discovered, groups, residuals
}

type discoveredEntry struct {
	AgentID         string
	AgentName       string
	Server          MCPServer
	ParseIncomplete bool
}

func buildDiscoveredMCPGroup(name string, entries []discoveredEntry, libSrv *MCPServer) DiscoveredMCPGroup {
	grp := DiscoveredMCPGroup{
		Name:      name,
		InLibrary: libSrv != nil,
	}
	byFP := map[string]*DiscoveredMCPVariant{}
	var order []string
	allAgents := map[string]bool{}

	if libSrv != nil {
		norm := normalizeForCompare(*libSrv)
		fp := mcpConfigFingerprint(norm, false)
		v := buildVariant(fp, *libSrv, false)
		v.SameAsLibrary = true
		byFP[fp] = &v
		order = append(order, fp)
		grp.Transport = v.Transport
	}

	for _, e := range entries {
		allAgents[e.AgentID] = true
		norm := normalizeForCompare(e.Server)
		fp := mcpConfigFingerprint(norm, e.ParseIncomplete)
		v, ok := byFP[fp]
		if !ok {
			nv := buildVariant(fp, e.Server, e.ParseIncomplete)
			byFP[fp] = &nv
			v = byFP[fp]
			order = append(order, fp)
		}
		if !slices.Contains(v.Agents, e.AgentID) {
			v.Agents = append(v.Agents, e.AgentID)
		}
		if e.ParseIncomplete {
			grp.ParseIncomplete = true
		}
		if grp.Transport == "" {
			grp.Transport = v.Transport
		}
	}

	for _, fp := range order {
		v := byFP[fp]
		sort.Strings(v.Agents)
		grp.Variants = append(grp.Variants, *v)
	}
	grp.Agents = make([]string, 0, len(allAgents))
	for id := range allAgents {
		grp.Agents = append(grp.Agents, id)
	}
	sort.Strings(grp.Agents)
	if libSrv != nil {
		grp.HasDiff = true
	} else {
		grp.HasDiff = len(grp.Variants) > 1
	}
	return grp
}

func buildVariant(fp string, srv MCPServer, parseIncomplete bool) DiscoveredMCPVariant {
	return DiscoveredMCPVariant{
		ID:              fp,
		Transport:       normalizeTransport(srv),
		Command:         srv.Command,
		Args:            slices.Clone(srv.Args),
		URL:             srv.URL,
		EnvKeys:         sortedKeysOrNil(srv.Env),
		EnvSummary:      redactKVMap(srv.Env),
		HeaderKeys:      sortedKeysOrNil(srv.Headers),
		HeaderSummary:   redactKVMap(srv.Headers),
		ParseIncomplete: parseIncomplete,
	}
}

func normalizeForCompare(srv MCPServer) MCPServer {
	cp := cloneMCPServer(srv)
	cp.Transport = normalizeTransport(cp)
	if cp.Local && (cp.Name == "clowder-memory" || cp.Name == "clowder-artifacts") && len(cp.Env) > 0 {
		for k := range builtinAutoInjectedEnvKeys {
			delete(cp.Env, k)
		}
	}
	// Also strip auto-injected env keys when comparing residual/external entries against library builtins.
	if (cp.Name == "clowder-memory" || cp.Name == "clowder-artifacts") && len(cp.Env) > 0 {
		for k, v := range cp.Env {
			if builtinAutoInjectedEnvKeys[k] && v == "${"+k+"}" {
				delete(cp.Env, k)
			}
		}
	}
	return cp
}

func mcpConfigFingerprint(srv MCPServer, parseIncomplete bool) string {
	h := sha256.New()
	write := func(s string) {
		_, _ = h.Write([]byte(s))
		_, _ = h.Write([]byte{0})
	}
	write(normalizeTransport(srv))
	write(srv.Command)
	for _, a := range srv.Args {
		write("arg:" + a)
	}
	write("url:" + srv.URL)
	for _, k := range sortedKeys(srv.Env) {
		write("env:" + k + "=" + srv.Env[k])
	}
	for _, k := range sortedKeys(srv.Headers) {
		write("hdr:" + k + "=" + srv.Headers[k])
	}
	if parseIncomplete {
		write("incomplete:1")
	}
	return "v_" + hex.EncodeToString(h.Sum(nil)[:8])
}

func sortedKeysOrNil(m map[string]string) []string {
	if len(m) == 0 {
		return nil
	}
	return sortedKeys(m)
}

// redactKVMap strips literal secret values while keeping pure environment variable references (e.g. ${API_KEY}).
func redactKVMap(m map[string]string) map[string]string {
	if len(m) == 0 {
		return nil
	}
	out := make(map[string]string, len(m))
	for k, v := range m {
		if v == "" {
			out[k] = ""
			continue
		}
		if envRefWhole.MatchString(v) || envRefBearer.MatchString(v) {
			out[k] = v
			continue
		}
		out[k] = "••••"
	}
	return out
}

func (m *Manager) readAgentMCPServersCached(path string, format mcpFormat) []parsedMCPServer {
	if m.mcpFileCache == nil {
		return readAgentMCPServersParsed(path, format)
	}
	key := string(format) + "\x00" + procutil.PathKey(path)
	srvs, _ := m.mcpFileCache.getOrLoad(key, path, func() ([]parsedMCPServer, bool) {
		return readAgentMCPServersParsed(path, format), true
	})
	return srvs
}

func (m *Manager) invalidateMCPFileCache(path string, format mcpFormat) {
	if m.mcpFileCache == nil {
		return
	}
	m.mcpFileCache.delete(string(format) + "\x00" + procutil.PathKey(path))
}

func readAgentMCPServersParsed(path string, format mcpFormat) []parsedMCPServer {
	raw, err := os.ReadFile(path)
	if err != nil || len(raw) == 0 {
		return nil
	}
	switch format {
	case fmtCodex, fmtGrok:
		return readTOMLMCPServersParsed(string(raw))
	case fmtDsh:
		return readDshMCPServersParsed(string(raw))
	default:
		return readJSONMCPServersParsed(raw, format)
	}
}

func readJSONMCPServersParsed(raw []byte, format mcpFormat) []parsedMCPServer {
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
	var out []parsedMCPServer
	for name, val := range servers {
		mp, ok := val.(map[string]any)
		if !ok {
			continue
		}
		item := parsedMCPServer{Server: MCPServer{Name: name}}
		srv := &item.Server
		if u := firstString(mp, "serverUrl", "httpUrl", "url"); u != "" {
			srv.URL = u
			t := strings.ToLower(firstString(mp, "type", "transport"))
			if t == "sse" || (format == fmtGemini && mp["httpUrl"] == nil && mp["url"] != nil && t != "http") {
				srv.Transport = "sse"
			} else {
				srv.Transport = "http"
			}
			if rawHdr, exists := mp["headers"]; exists {
				hdr, inc := toStringMapChecked(rawHdr)
				srv.Headers = hdr
				if inc {
					item.ParseIncomplete = true
				}
			}
		} else {
			srv.Transport = "stdio"
			if cmdList, ok := mp["command"].([]any); ok && len(cmdList) > 0 {
				if c, ok := cmdList[0].(string); ok {
					srv.Command = c
				} else {
					item.ParseIncomplete = true
				}
				for _, a := range cmdList[1:] {
					if as, ok := a.(string); ok {
						srv.Args = append(srv.Args, as)
					} else {
						item.ParseIncomplete = true
					}
				}
			} else {
				srv.Command = firstString(mp, "command")
				if rawArgs, exists := mp["args"]; exists {
					args, inc := toStringSliceChecked(rawArgs)
					srv.Args = args
					if inc {
						item.ParseIncomplete = true
					}
				}
			}
			if rawEnv, exists := mp["env"]; exists {
				env, inc := toStringMapChecked(rawEnv)
				if len(env) > 0 {
					srv.Env = env
				}
				if inc {
					item.ParseIncomplete = true
				}
			} else if rawEnv, exists := mp["environment"]; exists {
				env, inc := toStringMapChecked(rawEnv)
				if len(env) > 0 {
					srv.Env = env
				}
				if inc {
					item.ParseIncomplete = true
				}
			}
		}
		if srv.Command != "" || srv.URL != "" {
			out = append(out, item)
		}
	}
	return out
}

func toStringSliceChecked(v any) ([]string, bool) {
	if v == nil {
		return nil, false
	}
	arr, ok := v.([]any)
	if !ok {
		return nil, true
	}
	var out []string
	inc := false
	for _, item := range arr {
		if s, ok := item.(string); ok {
			out = append(out, s)
		} else {
			inc = true
		}
	}
	return out, inc
}

func toStringMapChecked(v any) (map[string]string, bool) {
	if v == nil {
		return nil, false
	}
	mp, ok := v.(map[string]any)
	if !ok {
		return nil, true
	}
	out := make(map[string]string, len(mp))
	inc := false
	for k, val := range mp {
		if s, ok := val.(string); ok {
			out[k] = s
		} else {
			inc = true
		}
	}
	return out, inc
}

// ============================================================================
// TOML MCP Reader (Codex / Grok): supports env, env_vars, headers,
// http_headers, env_http_headers, bearer_token_env_var, and subtables.
// ============================================================================

func readTOMLMCPServersParsed(raw string) []parsedMCPServer {
	lines := strings.Split(strings.ReplaceAll(raw, "\r\n", "\n"), "\n")
	sections := parseTOMLSections(lines)
	byName := map[string]*parsedMCPServer{}
	var order []string

	getOrCreate := func(name string) *parsedMCPServer {
		if it, ok := byName[name]; ok {
			return it
		}
		it := &parsedMCPServer{Server: MCPServer{Name: name}}
		byName[name] = it
		order = append(order, name)
		return it
	}

	for _, sec := range sections {
		name, isSub, ok := tomlMCPServerName(sec.key)
		if !ok {
			continue
		}
		item := getOrCreate(name)
		srv := &item.Server
		if isSub {
			subName := tomlMCPSubtableName(sec.key, name)
			parseTOMLMCPSubtable(lines[sec.start+1:sec.end], subName, item)
			continue
		}
		parseTOMLMCPMainTable(lines[sec.start+1:sec.end], srv, item)
	}

	out := make([]parsedMCPServer, 0, len(order))
	for _, name := range order {
		it := byName[name]
		if it.Server.Command != "" || it.Server.URL != "" {
			out = append(out, *it)
		}
	}
	return out
}

func tomlMCPSubtableName(tableKey, serverName string) string {
	rest, _ := strings.CutPrefix(tableKey, "mcp_servers.")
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
		if end+1 < len(rest) && rest[end+1] == '.' {
			return strings.TrimSpace(rest[end+2:])
		}
		return ""
	}
	if rest, ok := strings.CutPrefix(rest, serverName+"."); ok {
		return strings.TrimSpace(rest)
	}
	return ""
}

func ensureEnvMap(srv *MCPServer) map[string]string {
	if srv.Env == nil {
		srv.Env = map[string]string{}
	}
	return srv.Env
}

func ensureHeadersMap(srv *MCPServer) map[string]string {
	if srv.Headers == nil {
		srv.Headers = map[string]string{}
	}
	return srv.Headers
}

func parseTOMLMCPSubtable(lines []string, subName string, item *parsedMCPServer) {
	var target map[string]string
	isEnvRef := false
	switch subName {
	case "env":
		target = ensureEnvMap(&item.Server)
	case "headers", "http_headers":
		target = ensureHeadersMap(&item.Server)
	case "env_http_headers":
		target = ensureHeadersMap(&item.Server)
		isEnvRef = true
	default:
		return
	}
	for _, rawLine := range lines {
		line := stripTOMLComment(rawLine)
		if line == "" {
			continue
		}
		k, v, hasEq := strings.Cut(line, "=")
		if !hasEq {
			item.ParseIncomplete = true
			continue
		}
		key, kok := parseTOMLKey(strings.TrimSpace(k))
		val, vok := parseTOMLString(strings.TrimSpace(v))
		if !kok || !vok {
			item.ParseIncomplete = true
			continue
		}
		if isEnvRef {
			target[key] = "${" + val + "}"
		} else {
			target[key] = val
		}
	}
}

func parseTOMLMCPMainTable(lines []string, srv *MCPServer, item *parsedMCPServer) {
	for i := 0; i < len(lines); i++ {
		line := stripTOMLComment(lines[i])
		if line == "" {
			continue
		}
		k, v, hasEq := strings.Cut(line, "=")
		if !hasEq {
			item.ParseIncomplete = true
			continue
		}
		k = strings.TrimSpace(k)
		v = strings.TrimSpace(v)
		// Join multi-line array or inline table values when brackets/braces are unbalanced.
		if (strings.HasPrefix(v, "[") && !strings.HasSuffix(v, "]")) ||
			(strings.HasPrefix(v, "{") && !strings.HasSuffix(v, "}")) {
			wantClose := byte(']')
			if strings.HasPrefix(v, "{") {
				wantClose = '}'
			}
			for i+1 < len(lines) {
				i++
				next := stripTOMLComment(lines[i])
				if next == "" {
					continue
				}
				v += " " + next
				if strings.HasSuffix(strings.TrimSpace(next), string(wantClose)) {
					break
				}
			}
		}

		switch k {
		case "command":
			if uq, ok := parseTOMLString(v); ok {
				srv.Command = uq
				srv.Transport = "stdio"
			} else {
				item.ParseIncomplete = true
			}
		case "url":
			if uq, ok := parseTOMLString(v); ok {
				srv.URL = uq
				srv.Transport = "http"
			} else {
				item.ParseIncomplete = true
			}
		case "args":
			arr, ok := parseTOMLStringArray(v)
			if ok {
				srv.Args = arr
			} else {
				item.ParseIncomplete = true
			}
		case "env":
			tbl, ok := parseTOMLInlineTable(v)
			if ok {
				dst := ensureEnvMap(srv)
				for ek, ev := range tbl {
					dst[ek] = ev
				}
			} else {
				item.ParseIncomplete = true
			}
		case "env_vars":
			arr, ok := parseTOMLStringArray(v)
			if ok {
				dst := ensureEnvMap(srv)
				for _, ev := range arr {
					if _, exists := dst[ev]; !exists {
						dst[ev] = "${" + ev + "}"
					}
				}
			} else {
				item.ParseIncomplete = true
			}
		case "headers", "http_headers":
			tbl, ok := parseTOMLInlineTable(v)
			if ok {
				dst := ensureHeadersMap(srv)
				for hk, hv := range tbl {
					dst[hk] = hv
				}
			} else {
				item.ParseIncomplete = true
			}
		case "env_http_headers":
			tbl, ok := parseTOMLInlineTable(v)
			if ok {
				dst := ensureHeadersMap(srv)
				for hk, envName := range tbl {
					dst[hk] = "${" + envName + "}"
				}
			} else {
				item.ParseIncomplete = true
			}
		case "bearer_token_env_var":
			if envName, ok := parseTOMLString(v); ok && envName != "" {
				dst := ensureHeadersMap(srv)
				dst["Authorization"] = "Bearer ${" + envName + "}"
			} else {
				item.ParseIncomplete = true
			}
		}
	}
}

func parseTOMLString(v string) (string, bool) {
	v = strings.TrimSpace(v)
	if len(v) >= 2 && v[0] == '\'' && v[len(v)-1] == '\'' {
		return v[1 : len(v)-1], true
	}
	if len(v) >= 2 && v[0] == '"' && v[len(v)-1] == '"' {
		uq, err := strconv.Unquote(v)
		if err == nil {
			return uq, true
		}
	}
	return "", false
}

func parseTOMLKey(k string) (string, bool) {
	k = strings.TrimSpace(k)
	if k == "" {
		return "", false
	}
	if s, ok := parseTOMLString(k); ok {
		return s, true
	}
	for i := 0; i < len(k); i++ {
		c := k[i]
		if !((c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') || c == '_' || c == '-') {
			return "", false
		}
	}
	return k, true
}

func parseTOMLStringArray(v string) ([]string, bool) {
	v = strings.TrimSpace(v)
	if !strings.HasPrefix(v, "[") || !strings.HasSuffix(v, "]") {
		return nil, false
	}
	inner := strings.TrimSpace(v[1 : len(v)-1])
	if inner == "" {
		return nil, true
	}
	parts, ok := splitTOMLCommaList(inner)
	if !ok {
		return nil, false
	}
	out := make([]string, 0, len(parts))
	for _, p := range parts {
		s, sok := parseTOMLString(p)
		if !sok {
			return nil, false
		}
		out = append(out, s)
	}
	return out, true
}

func parseTOMLInlineTable(v string) (map[string]string, bool) {
	v = strings.TrimSpace(v)
	if !strings.HasPrefix(v, "{") || !strings.HasSuffix(v, "}") {
		return nil, false
	}
	inner := strings.TrimSpace(v[1 : len(v)-1])
	if inner == "" {
		return map[string]string{}, true
	}
	parts, ok := splitTOMLCommaList(inner)
	if !ok {
		return nil, false
	}
	out := make(map[string]string, len(parts))
	for _, p := range parts {
		k, val, hasEq := strings.Cut(p, "=")
		if !hasEq {
			return nil, false
		}
		pk, kok := parseTOMLKey(k)
		pv, vok := parseTOMLString(val)
		if !kok || !vok {
			return nil, false
		}
		out[pk] = pv
	}
	return out, true
}

func splitTOMLCommaList(s string) ([]string, bool) {
	var parts []string
	start := 0
	inSingle, inDouble, escaped := false, false, false
	for i := 0; i < len(s); i++ {
		c := s[i]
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
		if c == ',' && !inSingle && !inDouble {
			p := strings.TrimSpace(s[start:i])
			if p != "" {
				parts = append(parts, p)
			}
			start = i + 1
		}
	}
	if inSingle || inDouble {
		return nil, false
	}
	tail := strings.TrimSpace(s[start:])
	if tail != "" {
		parts = append(parts, tail)
	}
	return parts, true
}

// ============================================================================
// DeepSeek Harness (dsh) cordis.patch.yml read-only MCP discovery
// ============================================================================

func readDshMCPServersParsed(raw string) []parsedMCPServer {
	doc, err := parseDshPatchFile(raw)
	if err != nil {
		return nil
	}
	var out []parsedMCPServer
	for _, item := range doc.items {
		joined := strings.Join(item, "\n")
		if !strings.Contains(joined, "@deepseek-ai/dsh-mcp-client") {
			continue
		}
		parsed, ok := parseDshMCPItem(item)
		if ok {
			out = append(out, parsed)
		}
	}
	return out
}

func parseDshMCPItem(item []string) (parsedMCPServer, bool) {
	var p parsedMCPServer
	srv := &p.Server
	section := ""
	sectionIndent := -1

	for _, rawLine := range item {
		if strings.TrimSpace(rawLine) == "" || strings.HasPrefix(strings.TrimSpace(rawLine), "#") {
			continue
		}
		indent := len(rawLine) - len(strings.TrimLeft(rawLine, " "))
		trim := strings.TrimSpace(rawLine)

		if section != "" && indent <= sectionIndent {
			section = ""
			sectionIndent = -1
		}

		k, v, hasColon := strings.Cut(trim, ":")
		if !hasColon {
			continue
		}
		k = strings.TrimSpace(k)
		v = strings.TrimSpace(v)

		if section == "env" || section == "headers" {
			key, kok := parseYAMLKey(k)
			val, inc := parseDshYAMLVal(v)
			if !kok || inc {
				p.ParseIncomplete = true
				continue
			}
			if section == "env" {
				ensureEnvMap(srv)[key] = val
			} else {
				ensureHeadersMap(srv)[key] = val
			}
			continue
		}

		switch k {
		case "serverName":
			srv.Name, _ = parseYAMLString(v)
		case "transport":
			t, _ := parseYAMLString(v)
			switch strings.ToLower(t) {
			case "streamable-http", "http":
				srv.Transport = "http"
			case "sse":
				srv.Transport = "sse"
			default:
				srv.Transport = "stdio"
			}
		case "command":
			srv.Command, _ = parseYAMLString(v)
		case "url":
			srv.URL, _ = parseYAMLString(v)
		case "args":
			args, ok := parseTOMLStringArray(v)
			if ok {
				srv.Args = args
			} else if v != "[]" {
				p.ParseIncomplete = true
			}
		case "env":
			if v == "" {
				section = "env"
				sectionIndent = indent
			} else {
				p.ParseIncomplete = true
			}
		case "headers":
			if v == "" {
				section = "headers"
				sectionIndent = indent
			} else {
				p.ParseIncomplete = true
			}
		}
	}

	if srv.Name == "" || (srv.Command == "" && srv.URL == "") {
		return p, false
	}
	if srv.Transport == "" {
		srv.Transport = normalizeTransport(*srv)
	}
	return p, true
}

func parseYAMLKey(k string) (string, bool) {
	k = strings.TrimSpace(k)
	if k == "" {
		return "", false
	}
	if s, ok := parseYAMLString(k); ok {
		return s, true
	}
	return k, true
}

func parseYAMLString(v string) (string, bool) {
	v = strings.TrimSpace(v)
	if len(v) >= 2 && v[0] == '"' && v[len(v)-1] == '"' {
		if uq, err := strconv.Unquote(v); err == nil {
			return uq, true
		}
	}
	if len(v) >= 2 && v[0] == '\'' && v[len(v)-1] == '\'' {
		return v[1 : len(v)-1], true
	}
	return v, true
}

func parseDshYAMLVal(v string) (string, bool) {
	v = strings.TrimSpace(v)
	if rest, ok := strings.CutPrefix(v, "!!js"); ok {
		expr := strings.TrimSpace(rest)
		if varName, ok := strings.CutPrefix(expr, "process.env."); ok && isSimpleEnvIdent(varName) {
			return "${" + varName + "}", false
		}
		return "", true
	}
	s, ok := parseYAMLString(v)
	return s, !ok
}

func isSimpleEnvIdent(s string) bool {
	if s == "" {
		return false
	}
	for i := 0; i < len(s); i++ {
		c := s[i]
		isAlpha := (c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z') || c == '_'
		isDigit := c >= '0' && c <= '9'
		if i == 0 && !isAlpha {
			return false
		}
		if !isAlpha && !isDigit {
			return false
		}
	}
	return true
}

// Unused import guard helper.
var _ = fmt.Sprintf
