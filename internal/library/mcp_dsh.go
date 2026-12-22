package library

import (
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
)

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
	if err := validateMCPForFormat(fmtDsh, s); err != nil {
		return nil, err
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
			for _, k := range sortedKeys(s.Headers) {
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
			for _, k := range sortedKeys(s.Env) {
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
			// If an unmarked client block shares serverName with a desired managed server,
			// replace it in place so taking over never creates duplicate DSH entries.
			if parsed, ok := parseDshMCPItem(item); ok {
				if blk, want := desiredItems[parsed.Server.Name]; want {
					if !placed[parsed.Server.Name] {
						nextItems = append(nextItems, blk)
						placed[parsed.Server.Name] = true
					}
					continue
				}
			}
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
