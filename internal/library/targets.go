package library

import (
	"os"
	"path/filepath"
	goruntime "runtime"
	"sort"
	"strings"
	"sync"

	"github.com/meow-club/clowder-ai-air/internal/procutil"
	"github.com/meow-club/clowder-ai-air/internal/runtime"
)

type mcpFormat string

const (
	fmtClaude      mcpFormat = "claude"      // mcpServers.{name} with type/command/args/env or type/url/headers
	fmtCodex       mcpFormat = "codex"       // TOML [mcp_servers.{name}]
	fmtGemini      mcpFormat = "gemini"      // mcpServers.{name} with httpUrl for http
	fmtAntigravity mcpFormat = "antigravity" // mcpServers.{name} with serverUrl for remote
	fmtDevin       mcpFormat = "devin"       // mcpServers.{name} with transport: stdio|http|sse
	fmtKimi        mcpFormat = "kimi"        // mcpServers.{name} with transport/url/headers/command/args/env + toolTimeoutMs
	fmtDsh         mcpFormat = "dsh"         // YAML patch list cordis.patch.yml @deepseek-ai/dsh-mcp-client
	fmtPiNative    mcpFormat = "pi"          // mcpServers.{name} command/args/env or url/headers
	fmtGrok        mcpFormat = "grok"        // TOML [mcp_servers.{name}]
	fmtZCode       mcpFormat = "zcode"       // mcp.servers.{name} with type/command/args/env
	fmtCursor      mcpFormat = "cursor"      // mcpServers.{name} command/args/env or url/headers
	fmtOpenCode    mcpFormat = "opencode"    // mcp.{name} with type: local|remote
)

// Target describes one local AI agent / CLI and where it reads instructions, MCP, and skills.
type Target struct {
	ID               string
	Name             string
	IconURL          string
	Installed        bool
	InstructionsPath string
	OverridePath     string
	InstructionsJSON string // non-empty JSON dot path (e.g. WorkBuddy personalization.customPrompt)
	Frontmatter      string // prepended when creating file (e.g. Cursor .mdc)
	MCPPath          string
	MCPAlso          []string
	MCPFormat        mcpFormat
	SkillsDir        string
	SameAs           []string // twin targets sharing the exact same files (e.g. agy <-> antigravity)
}

// PluginTargetSpec declares a library sync target contributed by an external CLI plugin.
type PluginTargetSpec struct {
	ID               string
	Name             string
	IconURL          string
	Binaries         []string
	ResolveBinary    func() (string, bool)
	ConfigDirEnv     string
	ConfigDirUnix    string // e.g. "~/.chrys"
	ConfigDirWindows string // e.g. "%APPDATA%/chrys"
	InstructionsPath string // relative to configDir unless starting with "~/" or absolute
	MCPPath          string // relative to configDir unless starting with "~/" or absolute
	MCPPathWhenEnv   string // optional override when ConfigDirEnv is set (e.g. ".cac.json" inside env dir)
	MCPFormat        string // "claude" | "codex" | "gemini" | "antigravity" | "devin" | "kimi" | "dsh" | "pi" | "grok" | "zcode" | "cursor" | "opencode"
	SkillsDir        string // relative to configDir unless starting with "~/" or absolute

	ProjectSkillsDir  string
	ProjectMCPPath    string
	ProjectMCPFormat  string
	ProjectInstrNames []string
}

var (
	pluginTargetsMu sync.RWMutex
	pluginTargets   []PluginTargetSpec
)

// RegisterPluginTargets replaces the active set of plugin-provided library targets.
// Built-in targets cannot be shadowed by plugins.
func RegisterPluginTargets(specs []PluginTargetSpec) {
	builtins := map[string]bool{}
	for _, id := range TargetOrder {
		builtins[id] = true
	}
	seen := map[string]bool{}
	cleaned := make([]PluginTargetSpec, 0, len(specs))
	for _, sp := range specs {
		id := strings.ToLower(strings.TrimSpace(sp.ID))
		if id == "" || builtins[id] || seen[id] {
			continue
		}
		seen[id] = true
		sp.ID = id
		cleaned = append(cleaned, sp)
	}
	pluginTargetsMu.Lock()
	pluginTargets = cleaned
	pluginTargetsMu.Unlock()
}

func snapshotPluginTargets() []PluginTargetSpec {
	pluginTargetsMu.RLock()
	defer pluginTargetsMu.RUnlock()
	if len(pluginTargets) == 0 {
		return nil
	}
	out := make([]PluginTargetSpec, len(pluginTargets))
	copy(out, pluginTargets)
	return out
}

func lookupProjectSkillsDir(agentID string) string {
	if rel, ok := projectSkillsDirs[agentID]; ok {
		return rel
	}
	for _, sp := range snapshotPluginTargets() {
		if sp.ID == agentID && strings.TrimSpace(sp.ProjectSkillsDir) != "" {
			return strings.TrimSpace(sp.ProjectSkillsDir)
		}
	}
	return ""
}

func lookupProjectMCPFile(agentID string) (projectMCPSpec, bool) {
	if spec, ok := projectMCPFiles[agentID]; ok {
		return spec, true
	}
	for _, sp := range snapshotPluginTargets() {
		if sp.ID == agentID && strings.TrimSpace(sp.ProjectMCPPath) != "" {
			fmtName := mcpFormat(strings.TrimSpace(sp.ProjectMCPFormat))
			if fmtName == "" {
				fmtName = mcpFormat(strings.TrimSpace(sp.MCPFormat))
			}
			if fmtName == "" {
				fmtName = fmtClaude
			}
			return projectMCPSpec{Rel: strings.TrimSpace(sp.ProjectMCPPath), Format: fmtName}, true
		}
	}
	return projectMCPSpec{}, false
}

func lookupProjectInstrNames(agentID string) []string {
	if names := projectInstrNames[agentID]; len(names) > 0 {
		return names
	}
	for _, sp := range snapshotPluginTargets() {
		if sp.ID == agentID && len(sp.ProjectInstrNames) > 0 {
			return sp.ProjectInstrNames
		}
	}
	return nil
}

func resolvePluginTargetPath(homeDir, configDir, raw string, usePATH bool) string {
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return ""
	}
	expanded := expandPluginPathVars(homeDir, raw, usePATH)
	if filepath.IsAbs(expanded) {
		return filepath.Clean(expanded)
	}
	if configDir == "" {
		return filepath.Clean(filepath.Join(homeDir, filepath.FromSlash(expanded)))
	}
	return filepath.Clean(filepath.Join(configDir, filepath.FromSlash(expanded)))
}

func expandPluginPathVars(homeDir, raw string, usePATH bool) string {
	s := strings.TrimSpace(raw)
	if s == "~" {
		return homeDir
	}
	if strings.HasPrefix(s, "~/") || strings.HasPrefix(s, `~\`) {
		return filepath.Join(homeDir, filepath.FromSlash(s[2:]))
	}
	// Expand Windows-style %VAR% placeholders.
	if strings.Contains(s, "%") {
		repl := func(token, fallback string) {
			if !strings.Contains(s, token) {
				return
			}
			val := ""
			if usePATH {
				val = strings.TrimSpace(os.Getenv(strings.Trim(token, "%")))
			}
			if val == "" {
				val = fallback
			}
			s = strings.ReplaceAll(s, token, val)
		}
		repl("%APPDATA%", filepath.Join(homeDir, "AppData", "Roaming"))
		repl("%LOCALAPPDATA%", filepath.Join(homeDir, "AppData", "Local"))
		repl("%USERPROFILE%", homeDir)
		repl("%HOME%", homeDir)
	}
	return filepath.FromSlash(s)
}

type projectMCPSpec struct {
	Rel    string
	Format mcpFormat
}

var projectSkillsDirs = map[string]string{
	"claude":      ".claude/skills",
	"codex":       ".agents/skills",
	"gemini":      ".agents/skills",
	"agy":         ".agents/skills",
	"antigravity": ".agents/skills",
	"dsh":         ".agents/skills",
	"pi":          ".agents/skills",
	"kimi":        ".agents/skills",
	"grok":        ".agents/skills",
	"devin":       ".agents/skills",
	"cursor":      ".agents/skills",
	"opencode":    ".agents/skills",
	"codebuddy":   ".codebuddy/skills",
}

var projectMCPFiles = map[string]projectMCPSpec{
	"claude":      {".mcp.json", fmtClaude},
	"codex":       {".codex/config.toml", fmtCodex},
	"gemini":      {".gemini/settings.json", fmtGemini},
	"agy":         {".agents/mcp_config.json", fmtAntigravity},
	"antigravity": {".agents/mcp_config.json", fmtAntigravity},
	"pi":          {".pi/mcp.json", fmtPiNative},
	"kimi":        {".kimi/mcp.json", fmtKimi},
	"zcode":       {".zcode/config.json", fmtZCode},
	"codebuddy":   {".mcp.json", fmtClaude},
	"cursor":      {".cursor/mcp.json", fmtCursor},
	"opencode":    {"opencode.json", fmtOpenCode},
}

var projectInstrNames = map[string][]string{
	"claude":    {"CLAUDE.md", ".claude/CLAUDE.md"},
	"codex":     {"AGENTS.md", "AGENTS.override.md"},
	"pi":        {"AGENTS.md", "AGENTS.override.md", "CLAUDE.md"},
	"kimi":      {"AGENTS.md"},
	"opencode":  {"AGENTS.md", "CLAUDE.md"},
	"gemini":    {"GEMINI.md"},
	"devin":     {"AGENTS.md"},
	"dsh":       {"AGENTS.md"},
	"codebuddy": {"CODEBUDDY.md"},
	"cursor":    {"AGENTS.md"},
	"grok":      {"AGENTS.md"},
}

var projectInstrLookupOrder = map[string][]string{
	"codex": {"AGENTS.override.md", "AGENTS.md"},
	"pi":    {"AGENTS.override.md", "AGENTS.md", "CLAUDE.md"},
}

const cursorFrontmatter = "---\ndescription: Clowder Library instructions\nalwaysApply: true\n---\n\n"

// TargetOrder defines canonical display ordering for targets.
var TargetOrder = []string{
	"claude", "codex", "agy", "antigravity", "gemini", "devin", "dsh",
	"pi", "kimi", "grok", "zcode", "codebuddy", "workbuddy", "cursor", "opencode",
}

// TargetIDForRuntimeSpec maps a runtime.BuiltinSpecs() ID to its canonical library Target ID.
// Every built-in CLI in runtime.BuiltinSpecs() MUST map to a detected Target (enforced by
// TestAllBuiltinHarnessesLibraryParity).
func TargetIDForRuntimeSpec(specID string) string {
	switch strings.ToLower(strings.TrimSpace(specID)) {
	case "deepseek":
		return "dsh"
	default:
		return strings.ToLower(strings.TrimSpace(specID))
	}
}

// DetectTargets probes supported local agents and their config paths.
// When usePATH is true (normal production mode), built-in and plugin CLI targets use the
// single runtime.IsAdapterInstalled / ResolveBinary source of truth (matching Settings ->
// CLI Tools) and desktop-only apps probe real installed app bundles/executables rather than
// stale config directories. When usePATH is false (isolated unit tests), host binary/app
// probing is disabled and presence is inferred solely from synthetic directories in homeDir.
// If homeDir is empty, procutil.HostHomeDir() is used (preferring CLOWDER_HOST_HOME).
func DetectTargets(homeDir string, usePATH bool) []*Target {
	if homeDir == "" {
		homeDir = procutil.HostHomeDir()
	}
	hasBin := func(names ...string) bool {
		if !usePATH {
			return false
		}
		for _, n := range names {
			if _, ok := runtime.ResolveCLIBinary(n); ok {
				return true
			}
		}
		return false
	}
	hasRuntimeAdapter := func(specID string) bool {
		if !usePATH {
			return false
		}
		return runtime.IsAdapterInstalled(specID)
	}
	hasDir := func(p string) bool {
		fi, err := os.Stat(p)
		return err == nil && fi.IsDir()
	}
	hasFile := func(p string) bool {
		fi, err := os.Stat(p)
		return err == nil && !fi.IsDir()
	}
	hasDesktopApp := func(macAppNames []string, winRelPaths []string) bool {
		if !usePATH {
			return false
		}
		includeSystem := runtime.PathIncludesSystemDirs(os.Getenv("PATH"))
		switch goruntime.GOOS {
		case "darwin":
			for _, app := range macAppNames {
				if homeDir != "" && hasDir(filepath.Join(homeDir, "Applications", app)) {
					return true
				}
				if includeSystem && hasDir(filepath.Join("/Applications", app)) {
					return true
				}
			}
		case "windows":
			var roots []string
			if local := strings.TrimSpace(os.Getenv("LOCALAPPDATA")); local != "" {
				roots = append(roots, local)
			} else if homeDir != "" {
				roots = append(roots, filepath.Join(homeDir, "AppData", "Local"))
			}
			if includeSystem {
				if pf := strings.TrimSpace(os.Getenv("ProgramFiles")); pf != "" {
					roots = append(roots, pf)
				} else {
					roots = append(roots, `C:\Program Files`)
				}
				if pf86 := strings.TrimSpace(os.Getenv("ProgramFiles(x86)")); pf86 != "" {
					roots = append(roots, pf86)
				} else {
					roots = append(roots, `C:\Program Files (x86)`)
				}
			}
			for _, root := range roots {
				for _, rel := range winRelPaths {
					if hasFile(filepath.Join(root, filepath.FromSlash(rel))) {
						return true
					}
				}
			}
		}
		return false
	}
	targetInstalled := func(liveInstalled, isolatedDirFixture bool) bool {
		if usePATH {
			return liveInstalled
		}
		return isolatedDirFixture
	}

	var out []*Target

	// 1. Claude Code
	{
		dir := filepath.Join(homeDir, ".claude")
		mcp := filepath.Join(homeDir, ".claude.json")
		if env := strings.TrimSpace(os.Getenv("CLAUDE_CONFIG_DIR")); env != "" && usePATH {
			dir = env
			mcp = filepath.Join(env, ".claude.json")
		}
		installed := targetInstalled(hasRuntimeAdapter("claude"), hasDir(dir) || hasFile(mcp))
		out = append(out, &Target{
			ID:               "claude",
			Name:             "Claude Code",
			Installed:        installed,
			InstructionsPath: filepath.Join(dir, "CLAUDE.md"),
			MCPPath:          mcp,
			MCPFormat:        fmtClaude,
			SkillsDir:        filepath.Join(dir, "skills"),
		})
	}

	// 2. Codex
	{
		dir := filepath.Join(homeDir, ".codex")
		if env := strings.TrimSpace(os.Getenv("CODEX_HOME")); env != "" && usePATH {
			dir = env
		}
		installed := targetInstalled(hasRuntimeAdapter("codex"), hasDir(dir))
		out = append(out, &Target{
			ID:               "codex",
			Name:             "Codex",
			Installed:        installed,
			InstructionsPath: filepath.Join(dir, "AGENTS.md"),
			OverridePath:     filepath.Join(dir, "AGENTS.override.md"),
			MCPPath:          filepath.Join(dir, "config.toml"),
			MCPFormat:        fmtCodex,
			SkillsDir:        filepath.Join(dir, "skills"),
		})
	}

	// 3. Antigravity CLI (agy) & 4. Antigravity App (share ~/.gemini/config)
	{
		cfgDir := filepath.Join(homeDir, ".gemini", "config")
		agyInstalled := targetInstalled(
			hasRuntimeAdapter("antigravity"),
			hasDir(filepath.Join(homeDir, ".gemini", "antigravity-cli")),
		)
		appInstalled := targetInstalled(
			hasDesktopApp(
				[]string{"Antigravity.app", "Antigravity IDE.app"},
				[]string{"Programs/Antigravity/Antigravity.exe", "Antigravity/Antigravity.exe"},
			) || hasBin("antigravity"),
			hasDir(filepath.Join(homeDir, ".antigravity")) || hasDir(filepath.Join(homeDir, ".gemini", "antigravity")),
		)
		out = append(out, &Target{
			ID:               "agy",
			Name:             "Antigravity CLI",
			Installed:        agyInstalled,
			InstructionsPath: filepath.Join(cfgDir, "GEMINI.md"),
			MCPPath:          filepath.Join(cfgDir, "mcp_config.json"),
			MCPFormat:        fmtAntigravity,
			SkillsDir:        filepath.Join(cfgDir, "skills"),
			SameAs:           []string{"antigravity"},
		})
		out = append(out, &Target{
			ID:               "antigravity",
			Name:             "Antigravity",
			Installed:        appInstalled,
			InstructionsPath: filepath.Join(cfgDir, "GEMINI.md"),
			MCPPath:          filepath.Join(cfgDir, "mcp_config.json"),
			MCPFormat:        fmtAntigravity,
			SkillsDir:        filepath.Join(cfgDir, "skills"),
			SameAs:           []string{"agy"},
		})
	}

	// 5. Gemini CLI
	{
		dir := filepath.Join(homeDir, ".gemini")
		installed := targetInstalled(
			hasRuntimeAdapter("gemini"),
			hasFile(filepath.Join(dir, "settings.json")) || hasFile(filepath.Join(dir, "GEMINI.md")),
		)
		out = append(out, &Target{
			ID:               "gemini",
			Name:             "Gemini CLI",
			Installed:        installed,
			InstructionsPath: filepath.Join(dir, "GEMINI.md"),
			MCPPath:          filepath.Join(dir, "settings.json"),
			MCPFormat:        fmtGemini,
			SkillsDir:        filepath.Join(dir, "skills"),
		})
	}

	// 6. Devin CLI
	{
		dir := filepath.Join(homeDir, ".config", "devin")
		installed := targetInstalled(hasRuntimeAdapter("devin"), hasDir(dir))
		out = append(out, &Target{
			ID:               "devin",
			Name:             "Devin",
			Installed:        installed,
			InstructionsPath: firstExisting(dir, "AGENTS.md", "AGENT.md"),
			MCPPath:          filepath.Join(dir, "mcp_config.json"),
			MCPFormat:        fmtDevin,
			SkillsDir:        filepath.Join(dir, "skills"),
		})
	}

	// 7. DeepSeek Harness (dsh)
	{
		dir := filepath.Join(homeDir, ".dsh")
		if env := strings.TrimSpace(os.Getenv("DSH_HOME")); env != "" && usePATH {
			dir = env
		}
		patchFiles := dshPatchFiles(dir)
		installed := targetInstalled(hasRuntimeAdapter("deepseek"), hasDir(dir))
		var primaryMCP string
		var alsoMCP []string
		if len(patchFiles) > 0 {
			primaryMCP = patchFiles[0]
			alsoMCP = patchFiles[1:]
		}
		out = append(out, &Target{
			ID:               "dsh",
			Name:             "DeepSeek Harness",
			Installed:        installed,
			InstructionsPath: filepath.Join(dir, "AGENTS.md"),
			MCPPath:          primaryMCP,
			MCPAlso:          alsoMCP,
			MCPFormat:        fmtDsh,
			SkillsDir:        filepath.Join(dir, "skills"),
		})
	}

	// 8. Pi
	{
		dir := filepath.Join(homeDir, ".pi", "agent")
		if env := strings.TrimSpace(os.Getenv("PI_CODING_AGENT_DIR")); env != "" && usePATH {
			dir = env
		}
		installed := targetInstalled(hasRuntimeAdapter("pi"), hasDir(dir))
		out = append(out, &Target{
			ID:               "pi",
			Name:             "Pi",
			Installed:        installed,
			InstructionsPath: firstExisting(dir, "AGENTS.md", "AGENTS.MD", "CLAUDE.md", "CLAUDE.MD"),
			OverridePath:     filepath.Join(dir, "AGENTS.override.md"),
			MCPPath:          filepath.Join(dir, "mcp.json"),
			MCPFormat:        fmtPiNative,
			SkillsDir:        filepath.Join(dir, "skills"),
		})
	}

	// 9. Kimi Code (2.x ~/.kimi-code or legacy kimi-cli ~/.kimi)
	{
		dir := filepath.Join(homeDir, ".kimi")
		if env := strings.TrimSpace(os.Getenv("KIMI_CODE_HOME")); env != "" && usePATH {
			dir = env
		} else if hasDir(filepath.Join(homeDir, ".kimi-code")) {
			dir = filepath.Join(homeDir, ".kimi-code")
		} else if env := strings.TrimSpace(os.Getenv("KIMI_SHARE_DIR")); env != "" && usePATH {
			dir = env
		}
		installed := targetInstalled(
			hasRuntimeAdapter("kimi"),
			hasDir(dir) || hasDir(filepath.Join(homeDir, ".kimi-code")) || hasDir(filepath.Join(homeDir, ".kimi")),
		)
		out = append(out, &Target{
			ID:               "kimi",
			Name:             "Kimi Code",
			Installed:        installed,
			InstructionsPath: filepath.Join(dir, "AGENTS.md"),
			MCPPath:          filepath.Join(dir, "mcp.json"),
			MCPFormat:        fmtKimi,
			SkillsDir:        filepath.Join(dir, "skills"),
		})
	}

	// 10. Grok Build
	{
		dir := filepath.Join(homeDir, ".grok")
		if env := strings.TrimSpace(os.Getenv("GROK_HOME")); env != "" && usePATH {
			dir = env
		}
		installed := targetInstalled(hasRuntimeAdapter("grok"), hasDir(dir))
		out = append(out, &Target{
			ID:               "grok",
			Name:             "Grok Build",
			Installed:        installed,
			InstructionsPath: filepath.Join(dir, "AGENTS.md"),
			MCPPath:          filepath.Join(dir, "config.toml"),
			MCPFormat:        fmtGrok,
			SkillsDir:        filepath.Join(dir, "skills"),
		})
	}

	// 11. ZCode
	{
		dir := filepath.Join(homeDir, ".zcode")
		installed := targetInstalled(
			hasBin("zcode") || hasDesktopApp(
				[]string{"ZCode.app"},
				[]string{"Programs/ZCode/ZCode.exe", "ZCode/ZCode.exe"},
			),
			hasDir(dir),
		)
		out = append(out, &Target{
			ID:               "zcode",
			Name:             "ZCode",
			Installed:        installed,
			InstructionsPath: filepath.Join(dir, "AGENTS.md"),
			MCPPath:          filepath.Join(dir, "cli", "config.json"),
			MCPFormat:        fmtZCode,
			SkillsDir:        filepath.Join(dir, "skills"),
		})
	}

	// 12. CodeBuddy
	{
		dir := filepath.Join(homeDir, ".codebuddy")
		if env := strings.TrimSpace(os.Getenv("CODEBUDDY_CONFIG_DIR")); env != "" && usePATH {
			dir = env
		}
		installed := targetInstalled(
			hasBin("codebuddy") || hasDesktopApp(
				[]string{"CodeBuddy.app", "CodeBuddy IDE.app"},
				[]string{
					"Programs/CodeBuddy/CodeBuddy.exe",
					"Programs/CodeBuddy IDE/CodeBuddy IDE.exe",
					"CodeBuddy/CodeBuddy.exe",
				},
			),
			hasDir(dir),
		)
		out = append(out, &Target{
			ID:               "codebuddy",
			Name:             "CodeBuddy",
			Installed:        installed,
			InstructionsPath: firstExisting(dir, "CODEBUDDY.md", "CODEBUDDY.mdc"),
			MCPPath:          codebuddyMCPPath(dir, homeDir),
			MCPFormat:        fmtClaude,
			SkillsDir:        filepath.Join(dir, "skills"),
		})
	}

	// 13. WorkBuddy
	{
		dir := filepath.Join(homeDir, ".workbuddy")
		if env := strings.TrimSpace(os.Getenv("WORKBUDDY_CONFIG_DIR")); env != "" && usePATH {
			dir = env
		}
		installed := targetInstalled(
			hasDesktopApp(
				[]string{"WorkBuddy.app"},
				[]string{"Programs/WorkBuddy/WorkBuddy.exe", "WorkBuddy/WorkBuddy.exe"},
			) || hasBin("workbuddy"),
			hasDir(dir),
		)
		out = append(out, &Target{
			ID:               "workbuddy",
			Name:             "WorkBuddy",
			Installed:        installed,
			InstructionsPath: filepath.Join(dir, "app", "app-config.json"),
			InstructionsJSON: "personalization.customPrompt",
			MCPPath:          filepath.Join(dir, "mcp.json"),
			MCPFormat:        fmtClaude,
			SkillsDir:        filepath.Join(dir, "skills"),
		})
	}

	// 14. Cursor
	{
		dir := filepath.Join(homeDir, ".cursor")
		installed := targetInstalled(
			hasBin("cursor") || hasDesktopApp(
				[]string{"Cursor.app"},
				[]string{"Programs/cursor/Cursor.exe", "cursor/Cursor.exe"},
			),
			hasDir(dir),
		)
		out = append(out, &Target{
			ID:               "cursor",
			Name:             "Cursor",
			Installed:        installed,
			InstructionsPath: filepath.Join(dir, "rules", "clowder.mdc"),
			Frontmatter:      cursorFrontmatter,
			MCPPath:          filepath.Join(dir, "mcp.json"),
			MCPFormat:        fmtCursor,
			SkillsDir:        filepath.Join(dir, "skills"),
		})
	}

	// 15. OpenCode
	{
		dir := filepath.Join(homeDir, ".config", "opencode")
		installed := targetInstalled(hasRuntimeAdapter("opencode"), hasDir(dir))
		out = append(out, &Target{
			ID:               "opencode",
			Name:             "OpenCode",
			Installed:        installed,
			InstructionsPath: filepath.Join(dir, "AGENTS.md"),
			MCPPath:          filepath.Join(dir, "opencode.json"),
			MCPFormat:        fmtOpenCode,
			SkillsDir:        filepath.Join(dir, "skills"),
		})
	}

	// Dynamic external plugin targets
	for _, sp := range snapshotPluginTargets() {
		envOverridden := false
		var dir string
		if sp.ConfigDirEnv != "" && usePATH {
			if env := strings.TrimSpace(os.Getenv(sp.ConfigDirEnv)); env != "" {
				dir = env
				envOverridden = true
			}
		}
		if dir == "" {
			rawDir := sp.ConfigDirUnix
			if goruntime.GOOS == "windows" && strings.TrimSpace(sp.ConfigDirWindows) != "" {
				rawDir = sp.ConfigDirWindows
			}
			if strings.TrimSpace(rawDir) != "" {
				dir = expandPluginPathVars(homeDir, rawDir, usePATH)
			}
		}
		mcpRaw := sp.MCPPath
		if envOverridden && strings.TrimSpace(sp.MCPPathWhenEnv) != "" {
			mcpRaw = sp.MCPPathWhenEnv
		}
		instrPath := resolvePluginTargetPath(homeDir, dir, sp.InstructionsPath, usePATH)
		mcpPath := resolvePluginTargetPath(homeDir, dir, mcpRaw, usePATH)
		skillsDir := resolvePluginTargetPath(homeDir, dir, sp.SkillsDir, usePATH)
		liveInstalled := false
		if usePATH {
			if sp.ResolveBinary != nil {
				p, ok := sp.ResolveBinary()
				liveInstalled = ok && p != ""
			} else if _, ok := runtime.FindSpec(sp.ID); ok {
				liveInstalled = runtime.IsAdapterInstalled(sp.ID)
			} else {
				liveInstalled = hasBin(sp.Binaries...)
			}
		}
		installed := targetInstalled(liveInstalled, (dir != "" && hasDir(dir)) || (mcpPath != "" && hasFile(mcpPath)))
		fmtKind := mcpFormat(strings.TrimSpace(sp.MCPFormat))
		if fmtKind == "" && mcpPath != "" {
			fmtKind = fmtClaude
		}
		name := strings.TrimSpace(sp.Name)
		if name == "" {
			name = sp.ID
		}
		out = append(out, &Target{
			ID:               sp.ID,
			Name:             name,
			IconURL:          sp.IconURL,
			Installed:        installed,
			InstructionsPath: instrPath,
			MCPPath:          mcpPath,
			MCPFormat:        fmtKind,
			SkillsDir:        skillsDir,
		})
	}

	return out
}

func firstExisting(dir string, names ...string) string {
	for _, n := range names {
		p := filepath.Join(dir, n)
		if _, err := os.Stat(p); err == nil {
			return p
		}
	}
	return filepath.Join(dir, names[0])
}

func codebuddyMCPPath(dir, homeDir string) string {
	candidates := []string{
		filepath.Join(dir, ".mcp.json"),
		filepath.Join(dir, "mcp.json"),
		filepath.Join(homeDir, ".codebuddy.json"),
	}
	for _, c := range candidates {
		if _, err := os.Stat(c); err == nil {
			return c
		}
	}
	return candidates[0]
}

func dshPatchFiles(dshDir string) []string {
	profilesDir := filepath.Join(dshDir, "profiles")
	entries, err := os.ReadDir(profilesDir)
	if err != nil {
		// fallback default profile path if dsh exists without profiles yet
		return []string{filepath.Join(dshDir, "profiles", "desktop", "cordis.patch.yml")}
	}
	var files []string
	for _, e := range entries {
		if !e.IsDir() {
			continue
		}
		p := filepath.Join(profilesDir, e.Name(), "cordis.patch.yml")
		if _, err := os.Stat(p); err == nil {
			files = append(files, p)
		}
	}
	sort.Strings(files)
	if len(files) == 0 {
		return []string{filepath.Join(dshDir, "profiles", "desktop", "cordis.patch.yml")}
	}
	return files
}

// TargetInfo builds the public TargetInfo for one Target.
func (t *Target) ToInfo() TargetInfo {
	info := TargetInfo{
		ID:               t.ID,
		Name:             t.Name,
		IconURL:          t.IconURL,
		Installed:        t.Installed,
		InstructionsPath: t.InstructionsPath,
		OverridePath:     t.OverridePath,
		MCPPath:          t.MCPPath,
		MCPFormat:        string(t.MCPFormat),
		SkillsDir:        t.SkillsDir,
		SameAs:           t.SameAs,
		ProjectSkills:    lookupProjectSkillsDir(t.ID),
		CanInstructions:  t.InstructionsPath != "",
		CanMCP:           t.MCPPath != "",
		CanSkills:        t.SkillsDir != "",
	}
	if spec, ok := lookupProjectMCPFile(t.ID); ok {
		info.ProjectMCP = spec.Rel
	}
	if names := lookupProjectInstrNames(t.ID); len(names) > 0 {
		info.ProjectInstr = names[0]
	}
	if t.OverridePath != "" {
		if fi, err := os.Stat(t.OverridePath); err == nil && !fi.IsDir() {
			info.OverrideExists = true
		}
	}
	if t.Installed && t.InstructionsPath != "" {
		if raw, err := readTargetInstrText(t); err == nil && raw != "" {
			own, managed := splitManagedBlock(raw)
			info.ManagedInstr = managed != ""
			info.OwnInstrLines = countNonEmptyLines(own)
		}
	}
	return info
}

func targetMap(targets []*Target) map[string]*Target {
	m := make(map[string]*Target, len(targets))
	for _, t := range targets {
		m[t.ID] = t
	}
	return m
}

func installedTargets(targets []*Target) []*Target {
	var out []*Target
	for _, t := range targets {
		if t.Installed {
			out = append(out, t)
		}
	}
	return out
}
