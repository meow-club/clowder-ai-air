package library

import (
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"

	"gopkg.in/yaml.v3"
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

func dshPluginNodeMeta(plugin, entry *yaml.Node) (serverName string, isMCPClient, managed bool) {
	if plugin == nil || plugin.Kind != yaml.MappingNode {
		return "", false, false
	}
	nameNode := yamlMapValue(plugin, "name")
	if nameNode == nil || nameNode.Value != "@deepseek-ai/dsh-mcp-client" {
		return "", false, false
	}
	if cfg := yamlMapValue(plugin, "config"); cfg != nil && cfg.Kind == yaml.MappingNode {
		if sn := yamlMapValue(cfg, "serverName"); sn != nil {
			serverName = strings.TrimSpace(sn.Value)
		}
	}
	if idNode := yamlMapValue(plugin, "id"); idNode != nil {
		idVal := strings.TrimSpace(idNode.Value)
		if strings.HasPrefix(idVal, "clowder-mcp-") || strings.HasPrefix(idVal, "magpie-mcp-") {
			managed = true
		}
	}
	comments := plugin.HeadComment + "\n"
	if entry != nil {
		comments += entry.HeadComment
	}
	if strings.Contains(comments, "# clowder") || strings.Contains(comments, "# magpie") {
		managed = true
	}
	return serverName, true, managed
}

func renderDshPluginNode(s MCPServer) (*yaml.Node, error) {
	lines, err := renderDshMCPItem(s)
	if err != nil {
		return nil, err
	}
	var doc yaml.Node
	if err := yaml.Unmarshal([]byte(strings.Join(lines, "\n")+"\n"), &doc); err != nil || len(doc.Content) == 0 {
		return nil, fmt.Errorf("render dsh plugin node %q: %w", s.Name, err)
	}
	seq := doc.Content[0]
	if seq.Kind != yaml.SequenceNode || len(seq.Content) == 0 {
		return nil, fmt.Errorf("render dsh plugin node %q: unexpected yaml root", s.Name)
	}
	insertNode := yamlMapValue(seq.Content[0], "insert")
	if insertNode == nil || insertNode.Kind != yaml.SequenceNode || len(insertNode.Content) == 0 {
		return nil, fmt.Errorf("render dsh plugin node %q: missing insert sequence", s.Name)
	}
	return insertNode.Content[0], nil
}

func newDshInsertEntry(plugin *yaml.Node) *yaml.Node {
	return &yaml.Node{
		Kind: yaml.MappingNode,
		Content: []*yaml.Node{
			{Kind: yaml.ScalarNode, Value: "insert"},
			{Kind: yaml.SequenceNode, Content: []*yaml.Node{plugin}},
		},
	}
}

func (m *Manager) collectDshUnmanagedNames(seq *yaml.Node, opts mcpSyncOpts) map[string]bool {
	unmanaged := map[string]bool{}
	if opts.allowOverwriteUnmanaged || seq == nil {
		return unmanaged
	}
	for _, entry := range seq.Content {
		if entry.Kind != yaml.MappingNode {
			continue
		}
		insertNode := yamlMapValue(entry, "insert")
		if insertNode == nil || insertNode.Kind != yaml.SequenceNode {
			continue
		}
		for _, plugin := range insertNode.Content {
			srvName, isMCP, managed := dshPluginNodeMeta(plugin, entry)
			if !isMCP || srvName == "" || managed || strings.EqualFold(srvName, RouterEntryName) {
				continue
			}
			if isBuiltinMCPName(srvName) {
				if parsed, ok := parseDshPluginNode(plugin); ok && m.isBuiltinMCPResidual(parsed.Server) {
					continue
				}
			}
			unmanaged[srvName] = true
		}
	}
	return unmanaged
}

func (m *Manager) detectDshUnmanagedConflicts(path string, desired map[string]MCPServer) []unmanagedMCPConflict {
	raw, err := os.ReadFile(path)
	if err != nil || strings.TrimSpace(string(raw)) == "" {
		return nil
	}
	var doc yaml.Node
	if err := yaml.Unmarshal(raw, &doc); err != nil || len(doc.Content) == 0 || doc.Content[0].Kind != yaml.SequenceNode {
		return nil
	}
	unmanaged := m.collectDshUnmanagedNames(doc.Content[0], mcpSyncOpts{})
	if len(unmanaged) == 0 {
		return nil
	}
	names := make([]string, 0, len(desired))
	for n := range desired {
		names = append(names, n)
	}
	sort.Strings(names)
	var conflicts []unmanagedMCPConflict
	for _, n := range names {
		if !unmanaged[n] {
			continue
		}
		if validateMCPForFormat(fmtDsh, desired[n]) != nil {
			continue
		}
		conflicts = append(conflicts, unmanagedMCPConflict{name: n, path: path})
	}
	return conflicts
}

func (m *Manager) syncDshMCPFile(path string, desired map[string]MCPServer, owned map[string]bool, opts mcpSyncOpts) (mcpFileSyncResult, error) {
	raw, err := os.ReadFile(path)
	existed := err == nil
	if err != nil && !os.IsNotExist(err) {
		return mcpFileSyncResult{}, err
	}
	if !existed && len(desired) == 0 {
		return mcpFileSyncResult{}, nil
	}

	orig := string(raw)
	var doc yaml.Node
	if strings.TrimSpace(orig) != "" {
		if err := yaml.Unmarshal([]byte(orig), &doc); err != nil {
			return mcpFileSyncResult{}, err
		}
	}
	if len(doc.Content) == 0 {
		doc.Kind = yaml.DocumentNode
		doc.Content = []*yaml.Node{{Kind: yaml.SequenceNode}}
	}
	seq := doc.Content[0]
	if seq.Kind != yaml.SequenceNode {
		return mcpFileSyncResult{}, fmt.Errorf("parse %s: expected YAML sequence", path)
	}

	unmanaged := m.collectDshUnmanagedNames(seq, opts)
	desiredNodes := map[string]*yaml.Node{}
	var written []string
	var conflicts []unmanagedMCPConflict
	names := make([]string, 0, len(desired))
	for n := range desired {
		names = append(names, n)
	}
	sort.Strings(names)
	for _, n := range names {
		node, rerr := renderDshPluginNode(desired[n])
		if rerr != nil {
			continue
		}
		if unmanaged[n] {
			conflicts = append(conflicts, unmanagedMCPConflict{name: n, path: path})
			continue
		}
		desiredNodes[n] = node
		written = append(written, n)
	}

	placed := map[string]bool{}
	didChange := false
	keptEntries := make([]*yaml.Node, 0, len(seq.Content)+len(written))

	for _, entry := range seq.Content {
		if entry.Kind != yaml.MappingNode {
			keptEntries = append(keptEntries, entry)
			continue
		}
		insertNode := yamlMapValue(entry, "insert")
		if insertNode == nil || insertNode.Kind != yaml.SequenceNode {
			keptEntries = append(keptEntries, entry)
			continue
		}
		nextPlugins := make([]*yaml.Node, 0, len(insertNode.Content))
		for _, plugin := range insertNode.Content {
			srvName, isMCP, managed := dshPluginNodeMeta(plugin, entry)
			if !isMCP {
				nextPlugins = append(nextPlugins, plugin)
				continue
			}
			if wantNode, ok := desiredNodes[srvName]; ok {
				if !placed[srvName] {
					nextPlugins = append(nextPlugins, wantNode)
					placed[srvName] = true
				}
				didChange = true
				continue
			}
			if managed && owned[srvName] {
				didChange = true
				continue
			}
			nextPlugins = append(nextPlugins, plugin)
		}
		if len(nextPlugins) == 0 {
			didChange = true
			continue
		}
		insertNode.Content = nextPlugins
		keptEntries = append(keptEntries, entry)
	}

	for _, n := range written {
		if !placed[n] {
			keptEntries = append(keptEntries, newDshInsertEntry(desiredNodes[n]))
			didChange = true
		}
	}

	if !didChange {
		return mcpFileSyncResult{written: written, conflicts: conflicts}, nil
	}
	seq.Content = keptEntries

	var next string
	if len(keptEntries) == 0 && existed {
		next = "[]\n"
	} else {
		outBytes, merr := yaml.Marshal(&doc)
		if merr != nil {
			return mcpFileSyncResult{}, merr
		}
		next = string(outBytes)
	}

	if next == orig {
		return mcpFileSyncResult{written: written, conflicts: conflicts}, nil
	}
	if existed {
		_ = m.backupFile(path)
	}
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		return mcpFileSyncResult{}, err
	}
	if err := atomicWriteFile(path, []byte(next), 0o600); err != nil {
		return mcpFileSyncResult{}, err
	}
	return mcpFileSyncResult{written: written, changed: true, conflicts: conflicts}, nil
}
