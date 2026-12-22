package library

import (
	"encoding/json"
	"os"
	"path/filepath"
	"slices"
	"sort"
	"strconv"
	"strings"
)

// ============================================================================
// Discovery: find MCP servers present in local agent configs not yet in library
// ============================================================================

func (m *Manager) discoverUnmanagedMCP(lib *Library, targets []*Target) []DiscoveredMCP {
	known := map[string]bool{}
	for _, s := range lib.MCP {
		known[s.Name] = true
	}
	seen := map[string]bool{}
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

		found := m.readAgentMCPServersCached(t.MCPPath, t.MCPFormat)
		for _, srv := range found {
			if known[srv.Name] || strings.EqualFold(srv.Name, RouterEntryName) {
				continue
			}
			if t.ID == "codex" && (srv.Name == "computer-use" || srv.Name == "node_repl") {
				continue
			}
			out = append(out, DiscoveredMCP{
				Name:      srv.Name,
				AgentID:   t.ID,
				AgentName: t.Name,
				Transport: srv.Transport,
				Command:   srv.Command,
				Args:      slices.Clone(srv.Args),
				Env:       cloneStringMap(srv.Env),
				URL:       srv.URL,
				Headers:   cloneStringMap(srv.Headers),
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

func (m *Manager) readAgentMCPServersCached(path string, format mcpFormat) []MCPServer {
	if format == fmtDsh {
		return nil
	}
	if m.mcpFileCache == nil {
		return readAgentMCPServers(path, format)
	}
	key := string(format) + "\x00" + filepath.Clean(path)
	srvs, _ := m.mcpFileCache.getOrLoad(key, path, func() ([]MCPServer, bool) {
		return readAgentMCPServers(path, format), true
	})
	return srvs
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
