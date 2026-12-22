package library

import (
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"net/url"
	"os"
	"path/filepath"
	"slices"
	"sort"
	"strings"

	"github.com/meow-club/clowder-ai-air/internal/procutil"
)

// ============================================================================
// Discovery: classify built-in residuals, aggregate external MCP servers,
// and redact credentials before leaving the backend.
// ============================================================================

const redactedPlaceholder = "••••"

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

func (m *Manager) discoverMCPState(lib *Library, targets []*Target) ([]DiscoveredMCP, []DiscoveredMCPGroup, []BuiltinMCPResidual) {
	libByName := make(map[string]MCPServer, len(lib.MCP))
	for _, s := range lib.MCP {
		libByName[s.Name] = s
	}

	var discovered []DiscoveredMCP
	residualMap := map[string]*BuiltinMCPResidual{}
	extByName := map[string][]discoveredEntry{}
	libDiffByName := map[string][]discoveredEntry{}
	seenDiscovered := map[string]bool{}

	for _, g := range groupMCPTargets(targets) {
		t := g.primary
		allPaths := append([]string{t.MCPPath}, t.MCPAlso...)
		for _, p := range allPaths {
			found := m.readAgentMCPServersCached(p, t.MCPFormat)
			for _, item := range found {
				srv := item.Server
				if strings.EqualFold(srv.Name, RouterEntryName) {
					continue
				}
				if t.ID == "codex" && (srv.Name == "computer-use" || srv.Name == "node_repl") {
					continue
				}

				if libSrv, inLib := libByName[srv.Name]; inLib {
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
						sample := strings.TrimSpace(strings.Join(append([]string{srv.Command}, redactArgs(srv.Args)...), " "))
						res = &BuiltinMCPResidual{
							Name:          srv.Name,
							Agents:        []string{},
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

				discKey := t.ID + "\x00" + srv.Name + "\x00" + mcpConfigFingerprint(normalizeForCompare(srv), item.ParseIncomplete)
				if !seenDiscovered[discKey] {
					seenDiscovered[discKey] = true
					discovered = append(discovered, DiscoveredMCP{
						Name:            srv.Name,
						AgentID:         t.ID,
						AgentName:       t.Name,
						Transport:       normalizeTransport(srv),
						Command:         srv.Command,
						Args:            redactArgs(srv.Args),
						Env:             redactKVMap(srv.Env),
						URL:             redactURL(srv.URL),
						Headers:         redactKVMap(srv.Headers),
						ParseIncomplete: item.ParseIncomplete,
					})
				}
				extByName[srv.Name] = append(extByName[srv.Name], discoveredEntry{
					AgentID:         t.ID,
					AgentName:       t.Name,
					Server:          srv,
					ParseIncomplete: item.ParseIncomplete,
				})
			}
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
		Agents:    []string{},
		Variants:  []DiscoveredMCPVariant{},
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
		if v.Agents == nil {
			v.Agents = []string{}
		}
		sort.Strings(v.Agents)
		grp.Variants = append(grp.Variants, *v)
	}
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
		Agents:          []string{},
		Transport:       normalizeTransport(srv),
		Command:         srv.Command,
		Args:            redactArgs(srv.Args),
		URL:             redactURL(srv.URL),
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
	if srv.StartupTimeout > 0 {
		write("st:" + itoa(srv.StartupTimeout))
	}
	if srv.CallTimeout > 0 {
		write("ct:" + itoa(srv.CallTimeout))
	}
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

func itoa(n int) string {
	if n == 0 {
		return "0"
	}
	var buf [20]byte
	i := len(buf)
	for n > 0 {
		i--
		buf[i] = byte('0' + n%10)
		n /= 10
	}
	return string(buf[i:])
}

func sortedKeysOrNil(m map[string]string) []string {
	if len(m) == 0 {
		return nil
	}
	return sortedKeys(m)
}

func isSensitiveKey(k string) bool {
	lk := strings.ToLower(k)
	for _, kw := range []string{"key", "token", "secret", "pass", "pwd", "auth", "sig", "credential", "bearer", "session", "cookie"} {
		if strings.Contains(lk, kw) {
			return true
		}
	}
	return false
}

func redactSecretValue(v string) string {
	if v == "" {
		return ""
	}
	if envRefWhole.MatchString(v) || envRefBearer.MatchString(v) {
		return v
	}
	return redactedPlaceholder
}

// redactKVMap strips literal secret values while keeping pure env references.
func redactKVMap(m map[string]string) map[string]string {
	if len(m) == 0 {
		return nil
	}
	out := make(map[string]string, len(m))
	for k, v := range m {
		out[k] = redactSecretValue(v)
	}
	return out
}

// redactURL masks URL userinfo and sensitive query parameter values.
func redactURL(raw string) string {
	if raw == "" {
		return ""
	}
	u, err := url.Parse(raw)
	if err != nil {
		return raw
	}
	if u.User != nil {
		u.User = url.User(redactedPlaceholder)
	}
	if u.RawQuery != "" {
		q := u.Query()
		changed := false
		for k, vals := range q {
			if !isSensitiveKey(k) {
				continue
			}
			for i, v := range vals {
				vals[i] = redactSecretValue(v)
			}
			q[k] = vals
			changed = true
		}
		if changed {
			u.RawQuery = q.Encode()
		}
	}
	return u.String()
}

// redactArgs masks sensitive CLI flags (--token=..., --api-key xxx, KEY=VAL).
func redactArgs(args []string) []string {
	if len(args) == 0 {
		return nil
	}
	out := slices.Clone(args)
	for i := 0; i < len(out); i++ {
		a := out[i]
		if k, v, ok := strings.Cut(a, "="); ok && isSensitiveKey(k) {
			out[i] = k + "=" + redactSecretValue(v)
			continue
		}
		if strings.HasPrefix(a, "-") && isSensitiveKey(a) && i+1 < len(out) && !strings.HasPrefix(out[i+1], "-") {
			out[i+1] = redactSecretValue(out[i+1])
			i++
		}
	}
	return out
}

func redactMCPServerForView(srv MCPServer) MCPServer {
	cp := cloneMCPServer(srv)
	cp.Args = redactArgs(cp.Args)
	cp.URL = redactURL(cp.URL)
	cp.Env = redactKVMap(cp.Env)
	cp.Headers = redactKVMap(cp.Headers)
	return cp
}

// preserveRedactedMCPSecrets restores existing literal secrets when an edit
// round-trips redacted placeholder values back from the UI. If any placeholder
// cannot be matched unambiguously back to an existing secret, it returns an
// error so masked values are never written to real configuration.
func preserveRedactedMCPSecrets(next *MCPServer, existing MCPServer) error {
	if next == nil {
		return nil
	}
	if err := restoreRedactedMap(next.Env, existing.Env, "env"); err != nil {
		return err
	}
	if err := restoreRedactedMap(next.Headers, existing.Headers, "header"); err != nil {
		return err
	}
	if err := restoreRedactedArgs(next.Args, existing.Args); err != nil {
		return err
	}
	if err := restoreRedactedURL(&next.URL, existing.URL); err != nil {
		return err
	}
	return nil
}

func restoreRedactedMap(next, existing map[string]string, label string) error {
	for k, v := range next {
		if v == redactedPlaceholder {
			orig, ok := existing[k]
			if !ok || orig == "" || strings.Contains(orig, redactedPlaceholder) {
				return fmt.Errorf("%s %q contains a redacted placeholder; please re-enter the credential", label, k)
			}
			next[k] = orig
			continue
		}
		if strings.Contains(v, redactedPlaceholder) {
			return fmt.Errorf("%s %q contains a redacted placeholder; please re-enter the credential", label, k)
		}
	}
	return nil
}

func restoreRedactedArgs(next, existing []string) error {
	if len(next) == 0 {
		return nil
	}
	eqOrig := map[string][]string{}
	flagOrig := map[string][]string{}
	for i := 0; i < len(existing); i++ {
		a := existing[i]
		if k, v, ok := strings.Cut(a, "="); ok && isSensitiveKey(k) {
			eqOrig[k] = append(eqOrig[k], v)
			continue
		}
		if strings.HasPrefix(a, "-") && isSensitiveKey(a) && i+1 < len(existing) && !strings.HasPrefix(existing[i+1], "-") {
			flagOrig[a] = append(flagOrig[a], existing[i+1])
			i++
		}
	}
	eqCount := map[string]int{}
	flagCount := map[string]int{}
	for i := 0; i < len(next); i++ {
		a := next[i]
		if k, _, ok := strings.Cut(a, "="); ok && isSensitiveKey(k) {
			eqCount[k]++
			continue
		}
		if strings.HasPrefix(a, "-") && isSensitiveKey(a) && i+1 < len(next) && !strings.HasPrefix(next[i+1], "-") {
			flagCount[a]++
			i++
		}
	}
	eqIdx := map[string]int{}
	flagIdx := map[string]int{}
	for i := 0; i < len(next); i++ {
		a := next[i]
		if k, v, ok := strings.Cut(a, "="); ok && isSensitiveKey(k) {
			idx := eqIdx[k]
			eqIdx[k] = idx + 1
			if v == redactedPlaceholder {
				origs := eqOrig[k]
				if eqCount[k] != len(origs) || idx >= len(origs) || origs[idx] == "" || strings.Contains(origs[idx], redactedPlaceholder) {
					return fmt.Errorf("arg %q contains a redacted placeholder; please re-enter the credential", k)
				}
				next[i] = k + "=" + origs[idx]
				continue
			}
		} else if a == redactedPlaceholder {
			if i > 0 && strings.HasPrefix(next[i-1], "-") && isSensitiveKey(next[i-1]) {
				flag := next[i-1]
				idx := flagIdx[flag]
				flagIdx[flag] = idx + 1
				origs := flagOrig[flag]
				if flagCount[flag] == len(origs) && idx < len(origs) && origs[idx] != "" && !strings.Contains(origs[idx], redactedPlaceholder) {
					next[i] = origs[idx]
					continue
				}
			}
			return fmt.Errorf("arg at position %d contains a redacted placeholder; please re-enter the credential", i)
		} else if i > 0 && strings.HasPrefix(next[i-1], "-") && isSensitiveKey(next[i-1]) && !strings.HasPrefix(a, "-") {
			flagIdx[next[i-1]]++
		}
		if strings.Contains(next[i], redactedPlaceholder) {
			return fmt.Errorf("arg at position %d contains a redacted placeholder; please re-enter the credential", i)
		}
	}
	return nil
}

func containsRedactedToken(s string) bool {
	return strings.Contains(s, redactedPlaceholder) || strings.Contains(strings.ToLower(s), "%e2%80%a2")
}

func restoreRedactedURL(nextURL *string, existingURL string) error {
	raw := *nextURL
	if !containsRedactedToken(raw) {
		return nil
	}
	nu, err := url.Parse(raw)
	if err != nil {
		return fmt.Errorf("url contains a redacted placeholder that cannot be restored; please re-enter the URL")
	}
	eu, eerr := url.Parse(existingURL)
	if eerr != nil {
		return fmt.Errorf("url contains a redacted placeholder that cannot be restored; please re-enter the URL")
	}
	if nu.User != nil && nu.User.Username() == redactedPlaceholder {
		if eu.User == nil {
			return fmt.Errorf("url credentials contain a redacted placeholder; please re-enter the URL")
		}
		nu.User = eu.User
	}
	if nu.RawQuery != "" {
		nq := nu.Query()
		eq := eu.Query()
		changed := false
		for k, vals := range nq {
			for i, v := range vals {
				if v != redactedPlaceholder {
					continue
				}
				evals, ok := eq[k]
				if !ok || i >= len(evals) || evals[i] == "" || evals[i] == redactedPlaceholder {
					return fmt.Errorf("url query parameter %q contains a redacted placeholder; please re-enter the credential", k)
				}
				vals[i] = evals[i]
				changed = true
			}
			nq[k] = vals
		}
		if changed {
			nu.RawQuery = nq.Encode()
		}
	}
	restored := nu.String()
	if containsRedactedToken(restored) {
		return fmt.Errorf("url still contains a redacted placeholder; please re-enter the URL")
	}
	*nextURL = restored
	return nil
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
