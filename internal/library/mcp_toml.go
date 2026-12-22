package library

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"sort"
	"strconv"
	"strings"
)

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

func stepTOMLQuote(c byte, inSingle, inDouble, escaped bool) (bool, bool, bool) {
	if escaped {
		return inSingle, inDouble, false
	}
	if c == '\\' && inDouble {
		return inSingle, inDouble, true
	}
	if c == '\'' && !inDouble {
		return !inSingle, inDouble, false
	}
	if c == '"' && !inSingle {
		return inSingle, !inDouble, false
	}
	return inSingle, inDouble, false
}

func stripTOMLComment(line string) string {
	inSingle, inDouble, escaped := false, false, false
	for i := 0; i < len(line); i++ {
		c := line[i]
		if c == '#' && !inSingle && !inDouble && !escaped {
			return strings.TrimSpace(line[:i])
		}
		inSingle, inDouble, escaped = stepTOMLQuote(c, inSingle, inDouble, escaped)
	}
	return strings.TrimSpace(line)
}

func tomlMCPServerName(tableKey string) (name string, isSubtable bool, ok bool) {
	rest, found := strings.CutPrefix(tableKey, "mcp_servers.")
	if !found || rest == "" {
		return "", false, false
	}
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

func validateMCPForFormat(format mcpFormat, s MCPServer) error {
	switch format {
	case fmtCodex:
		if s.Transport == "sse" {
			return errors.New("Codex does not support SSE MCP servers (use http or stdio)")
		}
	case fmtDsh:
		if !dshNameRe.MatchString(s.Name) {
			return fmt.Errorf("DeepSeek Harness requires server name matching [A-Za-z0-9_-]{1,32}: %q", s.Name)
		}
		if s.Transport == "sse" {
			return errors.New("DeepSeek Harness does not support SSE MCP servers")
		}
	}
	return nil
}

func renderTOMLMCPBlock(format mcpFormat, s MCPServer) ([]string, error) {
	if err := validateMCPForFormat(format, s); err != nil {
		return nil, err
	}
	lines := []string{fmt.Sprintf("[mcp_servers.%s]", formatTOMLKeyPart(s.Name))}
	if s.Remote() {
		lines = append(lines, renderTOMLRemoteLines(format, s)...)
	} else {
		lines = append(lines, renderTOMLStdioLines(format, s)...)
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

func renderTOMLRemoteLines(format mcpFormat, s MCPServer) []string {
	lines := []string{fmt.Sprintf("url = %s", strconv.Quote(s.URL))}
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
	return lines
}

func renderTOMLStdioLines(format mcpFormat, s MCPServer) []string {
	lines := []string{
		fmt.Sprintf("command = %s", strconv.Quote(s.Command)),
		"args = " + renderTOMLStringArray(s.Args),
	}
	if format == fmtCodex {
		plain := map[string]string{}
		var envVars []string
		for k, v := range s.Env {
			if m := envRefWhole.FindStringSubmatch(v); m != nil && m[1] == k {
				envVars = append(envVars, k)
				continue
			}
			plain[k] = v
		}
		if s.Local && (s.Name == "clowder-memory" || s.Name == "clowder-artifacts") {
			for _, key := range []string{"CLOWDER_AGENT_ID", "CLOWDER_API_URL", "CLOWDER_DATA_PATH", "CLOWDER_TOPIC_ID"} {
				delete(plain, key)
				if !slices.Contains(envVars, key) {
					envVars = append(envVars, key)
				}
			}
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
	return lines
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

	desiredBlocks, written := renderDesiredTOMLBlocks(format, desired)
	outLines := mergeTOMLMCPLines(lines, desiredBlocks, written, owned)
	next := formatTOMLOutput(outLines, useCRLF)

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

func renderDesiredTOMLBlocks(format mcpFormat, desired map[string]MCPServer) (map[string][]string, []string) {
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
	return desiredBlocks, written
}

func mergeTOMLMCPLines(lines []string, desiredBlocks map[string][]string, written []string, owned map[string]bool) []string {
	sections := parseTOMLSections(lines)
	removeLine := make([]bool, len(lines))
	insertAt := map[int][]string{}
	placed := map[string]bool{}

	for _, sec := range sections {
		name, isSub, ok := tomlMCPServerName(sec.key)
		if !ok {
			continue
		}
		_, isDesired := desiredBlocks[name]
		if !isDesired && !owned[name] {
			continue
		}
		for i := sec.start; i < sec.end; i++ {
			removeLine[i] = true
		}
		if isDesired && !isSub && !placed[name] {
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
	for _, name := range written {
		if placed[name] {
			continue
		}
		if len(outLines) > 0 && strings.TrimSpace(outLines[len(outLines)-1]) != "" {
			outLines = append(outLines, "")
		}
		outLines = append(outLines, desiredBlocks[name]...)
	}
	return outLines
}

func formatTOMLOutput(outLines []string, useCRLF bool) string {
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
	return next
}
