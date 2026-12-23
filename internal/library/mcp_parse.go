package library

import (
	"encoding/json"
	"os"
	"strconv"
	"strings"

	"gopkg.in/yaml.v3"
)

type parsedMCPServer struct {
	Server          MCPServer
	ParseIncomplete bool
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
		if item, ok := parseJSONMCPServerEntry(name, val, format); ok {
			out = append(out, item)
		}
	}
	return out
}

func parseJSONMCPServerEntry(name string, val any, format mcpFormat) (parsedMCPServer, bool) {
	mp, ok := val.(map[string]any)
	if !ok {
		return parsedMCPServer{}, false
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
		envKey := "env"
		if _, ok := mp["env"]; !ok {
			if _, ok2 := mp["environment"]; ok2 {
				envKey = "environment"
			}
		}
		if rawEnv, exists := mp[envKey]; exists {
			env, inc := toStringMapChecked(rawEnv)
			if len(env) > 0 {
				srv.Env = env
			}
			if inc {
				item.ParseIncomplete = true
			}
		}
	}
	if srv.Command == "" && srv.URL == "" {
		return parsedMCPServer{}, false
	}
	return item, true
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
// TOML MCP Reader (Codex / Grok)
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
		if isSub {
			subName := tomlMCPSubtableName(sec.key, name)
			parseTOMLMCPSubtable(lines[sec.start+1:sec.end], subName, item)
			continue
		}
		parseTOMLMCPMainTable(lines[sec.start+1:sec.end], &item.Server, item)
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
		// Unknown subtables cannot be round-tripped losslessly by syncTOMLMCPFile.
		item.ParseIncomplete = true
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
		key, kok := parseTOMLKey(k)
		val, vok := parseTOMLString(v)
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
		if (strings.HasPrefix(v, "[") && !strings.HasSuffix(v, "]")) ||
			(strings.HasPrefix(v, "{") && !strings.HasSuffix(v, "}")) {
			wantClose := byte(']')
			if strings.HasPrefix(v, "{") {
				wantClose = '}'
			}
			var sb strings.Builder
			sb.WriteString(v)
			for i+1 < len(lines) {
				i++
				next := stripTOMLComment(lines[i])
				if next == "" {
					continue
				}
				sb.WriteByte(' ')
				sb.WriteString(next)
				if strings.HasSuffix(next, string(wantClose)) {
					break
				}
			}
			v = sb.String()
		}
		applyTOMLMCPField(k, v, srv, item)
	}
}

func applyTOMLMCPField(k, v string, srv *MCPServer, item *parsedMCPServer) {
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
		if arr, ok := parseTOMLStringArray(v); ok {
			srv.Args = arr
		} else {
			item.ParseIncomplete = true
		}
	case "env":
		if tbl, ok := parseTOMLInlineTable(v); ok {
			dst := ensureEnvMap(srv)
			for ek, ev := range tbl {
				dst[ek] = ev
			}
		} else {
			item.ParseIncomplete = true
		}
	case "env_vars":
		if arr, ok := parseTOMLStringArray(v); ok {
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
		if tbl, ok := parseTOMLInlineTable(v); ok {
			dst := ensureHeadersMap(srv)
			for hk, hv := range tbl {
				dst[hk] = hv
			}
		} else {
			item.ParseIncomplete = true
		}
	case "env_http_headers":
		if tbl, ok := parseTOMLInlineTable(v); ok {
			dst := ensureHeadersMap(srv)
			for hk, envName := range tbl {
				dst[hk] = "${" + envName + "}"
			}
		} else {
			item.ParseIncomplete = true
		}
	case "bearer_token_env_var":
		if envName, ok := parseTOMLString(v); ok && envName != "" {
			ensureHeadersMap(srv)["Authorization"] = "Bearer ${" + envName + "}"
		} else {
			item.ParseIncomplete = true
		}
	case "startup_timeout_sec":
		if n, err := strconv.Atoi(strings.TrimSpace(v)); err == nil && n >= 0 {
			srv.StartupTimeout = n
		} else {
			item.ParseIncomplete = true
		}
	case "tool_timeout_sec":
		if n, err := strconv.Atoi(strings.TrimSpace(v)); err == nil && n >= 0 {
			srv.CallTimeout = n
		} else {
			item.ParseIncomplete = true
		}
	default:
		// Unknown TOML fields would be dropped when syncTOMLMCPFile replaces the section.
		item.ParseIncomplete = true
	}
}

func parseTOMLString(v string) (string, bool) {
	v = strings.TrimSpace(v)
	if len(v) >= 2 && v[0] == '\'' && v[len(v)-1] == '\'' {
		return v[1 : len(v)-1], true
	}
	if len(v) >= 2 && v[0] == '"' && v[len(v)-1] == '"' {
		if uq, err := strconv.Unquote(v); err == nil {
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
		if c == ',' && !inSingle && !inDouble && !escaped {
			if p := strings.TrimSpace(s[start:i]); p != "" {
				parts = append(parts, p)
			}
			start = i + 1
			continue
		}
		inSingle, inDouble, escaped = stepTOMLQuote(c, inSingle, inDouble, escaped)
	}
	if inSingle || inDouble {
		return nil, false
	}
	if tail := strings.TrimSpace(s[start:]); tail != "" {
		parts = append(parts, tail)
	}
	return parts, true
}

// ============================================================================
// DeepSeek Harness (dsh) cordis.patch.yml reader using gopkg.in/yaml.v3
// ============================================================================

func readDshMCPServersParsed(raw string) []parsedMCPServer {
	var root yaml.Node
	if err := yaml.Unmarshal([]byte(raw), &root); err != nil || len(root.Content) == 0 {
		return nil
	}
	seq := root.Content[0]
	if seq.Kind != yaml.SequenceNode {
		return nil
	}
	var out []parsedMCPServer
	for _, entry := range seq.Content {
		if entry.Kind != yaml.MappingNode {
			continue
		}
		insertNode := yamlMapValue(entry, "insert")
		if insertNode == nil || insertNode.Kind != yaml.SequenceNode {
			continue
		}
		for _, plugin := range insertNode.Content {
			if parsed, ok := parseDshPluginNode(plugin); ok {
				out = append(out, parsed)
			}
		}
	}
	return out
}

func parseDshMCPItem(item []string) (parsedMCPServer, bool) {
	srvs := readDshMCPServersParsed(strings.Join(item, "\n"))
	if len(srvs) == 0 {
		return parsedMCPServer{}, false
	}
	return srvs[0], true
}

func parseDshPluginNode(plugin *yaml.Node) (parsedMCPServer, bool) {
	var p parsedMCPServer
	if plugin == nil || plugin.Kind != yaml.MappingNode {
		return p, false
	}
	nameNode := yamlMapValue(plugin, "name")
	if nameNode == nil || nameNode.Value != "@deepseek-ai/dsh-mcp-client" {
		return p, false
	}
	cfg := yamlMapValue(plugin, "config")
	if cfg == nil || cfg.Kind != yaml.MappingNode {
		return p, false
	}
	srv := &p.Server
	if n := yamlMapValue(cfg, "serverName"); n != nil {
		srv.Name = strings.TrimSpace(n.Value)
	}
	if n := yamlMapValue(cfg, "transport"); n != nil {
		switch strings.ToLower(strings.TrimSpace(n.Value)) {
		case "streamable-http", "http":
			srv.Transport = "http"
		case "sse":
			srv.Transport = "sse"
		default:
			srv.Transport = "stdio"
		}
	}
	if n := yamlMapValue(cfg, "command"); n != nil {
		srv.Command = n.Value
	}
	if n := yamlMapValue(cfg, "url"); n != nil {
		srv.URL = n.Value
	}
	if n := yamlMapValue(cfg, "args"); n != nil {
		if n.Kind != yaml.SequenceNode {
			p.ParseIncomplete = true
		} else {
			for _, a := range n.Content {
				if a.Kind != yaml.ScalarNode || a.Tag == "!!js" {
					p.ParseIncomplete = true
					continue
				}
				srv.Args = append(srv.Args, a.Value)
			}
		}
	}
	if n := yamlMapValue(cfg, "toolCallTimeoutMs"); n != nil {
		if ms, err := strconv.Atoi(strings.TrimSpace(n.Value)); err == nil && ms >= 0 {
			srv.CallTimeout = ms / 1000
		} else {
			p.ParseIncomplete = true
		}
	}
	if n := yamlMapValue(cfg, "env"); n != nil {
		if mp, inc := yamlKVMap(n); inc {
			p.ParseIncomplete = true
		} else if len(mp) > 0 {
			srv.Env = mp
		}
	}
	if n := yamlMapValue(cfg, "headers"); n != nil {
		if mp, inc := yamlKVMap(n); inc {
			p.ParseIncomplete = true
		} else if len(mp) > 0 {
			srv.Headers = mp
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

func yamlMapValue(mp *yaml.Node, key string) *yaml.Node {
	if mp == nil || mp.Kind != yaml.MappingNode {
		return nil
	}
	for i := 0; i+1 < len(mp.Content); i += 2 {
		if mp.Content[i].Value == key {
			return mp.Content[i+1]
		}
	}
	return nil
}

func yamlKVMap(node *yaml.Node) (map[string]string, bool) {
	if node == nil || node.Kind != yaml.MappingNode {
		return nil, true
	}
	out := make(map[string]string, len(node.Content)/2)
	inc := false
	for i := 0; i+1 < len(node.Content); i += 2 {
		k := node.Content[i].Value
		vn := node.Content[i+1]
		if vn.Tag == "!!js" {
			if decoded, ok := decodeDshJSExpr(vn.Value); ok {
				out[k] = decoded
				continue
			}
			inc = true
			continue
		}
		if vn.Kind != yaml.ScalarNode {
			inc = true
			continue
		}
		out[k] = vn.Value
	}
	return out, inc
}

// decodeDshJSExpr strictly reverses dshYAMLValNode for:
//   - process.env.VAR
//   - "lit" + (process.env.VAR ?? "") + ...
//
// Any other JS expression returns ("", false) so ParseIncomplete stays true.
func decodeDshJSExpr(expr string) (string, bool) {
	s := strings.TrimSpace(expr)
	if varName, ok := strings.CutPrefix(s, "process.env."); ok && isSimpleEnvIdent(varName) {
		return "${" + varName + "}", true
	}
	var out strings.Builder
	hasEnvRef := false
	i := 0
	for {
		for i < len(s) && (s[i] == ' ' || s[i] == '\t' || s[i] == '\n' || s[i] == '\r') {
			i++
		}
		if i >= len(s) {
			return "", false
		}
		switch s[i] {
		case '"':
			end := i + 1
			escaped := false
			for end < len(s) {
				c := s[end]
				if escaped {
					escaped = false
					end++
					continue
				}
				if c == '\\' {
					escaped = true
					end++
					continue
				}
				if c == '"' {
					break
				}
				end++
			}
			if end >= len(s) || s[end] != '"' {
				return "", false
			}
			var lit string
			if err := json.Unmarshal([]byte(s[i:end+1]), &lit); err != nil {
				return "", false
			}
			out.WriteString(lit)
			i = end + 1
		case '(':
			closeIdx := strings.IndexByte(s[i:], ')')
			if closeIdx < 0 {
				return "", false
			}
			inner := strings.TrimSpace(s[i+1 : i+closeIdx])
			rest, ok := strings.CutPrefix(inner, "process.env.")
			if !ok {
				return "", false
			}
			lhs, rhs, ok := strings.Cut(rest, "??")
			if !ok || strings.TrimSpace(rhs) != `""` {
				return "", false
			}
			varName := strings.TrimSpace(lhs)
			if !isSimpleEnvIdent(varName) {
				return "", false
			}
			out.WriteString("${")
			out.WriteString(varName)
			out.WriteByte('}')
			hasEnvRef = true
			i += closeIdx + 1
		default:
			return "", false
		}
		for i < len(s) && (s[i] == ' ' || s[i] == '\t' || s[i] == '\n' || s[i] == '\r') {
			i++
		}
		if i == len(s) {
			break
		}
		if s[i] != '+' {
			return "", false
		}
		i++
	}
	if !hasEnvRef {
		return "", false
	}
	return out.String(), true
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
