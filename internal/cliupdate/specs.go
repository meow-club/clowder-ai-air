package cliupdate

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	goruntime "runtime"
	"strconv"
	"strings"
	"sync"
	"time"
	"unicode/utf16"

	"github.com/meow-club/clowder-ai-air/internal/procutil"
	"github.com/meow-club/clowder-ai-air/internal/runtime"
)

// Spec defines how a built-in CLI harness is published, detected for install method,
// checked for latest version, and upgraded in place.
// Every ID in runtime.BuiltinSpecs() MUST have a matching Spec in BuiltinSpecs()
// (enforced by TestAllBuiltinHarnessesCLIUpdateParity).
type Spec struct {
	ID          string
	Label       string
	Binary      string
	Color       string
	IconURL     string
	InstallHint string

	// Package ecosystems where this CLI is published (primary first).
	NPM      []string
	Brew     []string
	BrewCask bool
	WinGet   []string
	PyPI     string // uv tool / pipx package name (e.g. "kimi-cli")
	Scripts  bool   // npm package requires postinstall scripts to install native binary
	Target   bool   // vendor self-updater accepts explicit target version argument

	// Fresh-install metadata (used when the CLI is not yet installed).
	InstallURL       string
	InstallURLLabel  string
	InstallNote      string
	InstallScript    *InstallScript
	NativeInstall    func(ctx context.Context, client *http.Client, report func(step string, pct int)) error
	NativeSupportsOS func(goos, goarch string) bool
	NativeSource     string

	// SkipVersionProbe avoids invoking `<bin> --version` when doing so can hang or boot an agent.
	SkipVersionProbe bool

	// ResolveBinary overrides default runtime.ResolveCLIBinary lookup when needed.
	ResolveBinary func() (string, bool)

	// SelfCmd returns the vendor self-updater command when the resolved binary came from
	// the vendor's own installer; nil when not a self-updatable installation.
	SelfCmd       func(bin, realSlash string) []string
	configureSelf func(*InstallPlan, string, string)

	// LinePackage picks the npm package corresponding to an installed version line
	// (e.g. OpenCode 1.x -> opencode-ai, 2.x -> @opencode/cli).
	LinePackage func(version string) string

	// LatestFunc overrides registry lookup for self-updaters not published on npm/PyPI.
	LatestFunc func(ctx context.Context, client *http.Client) (string, error)
}

// BuiltinSpecs returns update specs for every built-in CLI harness in canonical
// runtime.BuiltinSpecs() order.
func BuiltinSpecs() []Spec {
	base := runtime.BuiltinSpecs()
	byID := builtinSpecDefs()
	out := make([]Spec, 0, len(base))
	for _, b := range base {
		sp, ok := byID[b.ID]
		if !ok {
			continue
		}
		sp.ID = b.ID
		sp.Label = b.Label
		sp.Binary = b.Binary
		sp.Color = b.Color
		sp.SkipVersionProbe = b.SkipVersionProbe
		sp.ResolveBinary = b.ResolveBinary
		out = append(out, sp)
	}
	return out
}

var (
	pluginSpecsMu sync.RWMutex
	pluginSpecs   []Spec
)

// RegisterPluginSpecs replaces externally registered plugin CLI update specs.
// Built-in CLI IDs cannot be shadowed.
func RegisterPluginSpecs(specs []Spec) {
	builtins := map[string]bool{}
	for _, b := range runtime.BuiltinSpecs() {
		builtins[strings.ToLower(strings.TrimSpace(b.ID))] = true
	}
	seen := map[string]bool{}
	cleaned := make([]Spec, 0, len(specs))
	for _, sp := range specs {
		id := strings.ToLower(strings.TrimSpace(sp.ID))
		if id == "" || builtins[id] || seen[id] {
			continue
		}
		seen[id] = true
		sp.ID = id
		cleaned = append(cleaned, sp)
	}
	pluginSpecsMu.Lock()
	pluginSpecs = cleaned
	pluginSpecsMu.Unlock()
}

// AllSpecs returns built-in CLI update specs followed by active plugin CLI update specs.
func AllSpecs() []Spec {
	builtins := BuiltinSpecs()
	pluginSpecsMu.RLock()
	extra := make([]Spec, len(pluginSpecs))
	copy(extra, pluginSpecs)
	pluginSpecsMu.RUnlock()
	if len(extra) == 0 {
		return builtins
	}
	out := make([]Spec, 0, len(builtins)+len(extra))
	out = append(out, builtins...)
	out = append(out, extra...)
	return out
}

func builtinSpecDefs() map[string]Spec {
	return map[string]Spec{
		"claude": {
			NPM:         []string{"@anthropic-ai/claude-code"},
			Brew:        []string{"claude-code", "claude-code@latest"},
			BrewCask:    true,
			WinGet:      []string{"Anthropic.ClaudeCode"},
			Scripts:     true,
			InstallHint: "curl -fsSL https://claude.ai/install.sh | bash",
			InstallURL:  "https://code.claude.com/docs/en/setup",
			InstallScript: &InstallScript{
				Unix:    "curl -fsSL https://claude.ai/install.sh | bash",
				Windows: "irm https://claude.ai/install.ps1 | iex",
				Source:  "claude.ai",
			},
			NativeInstall: installClaudeNative,
			NativeSupportsOS: func(goos, goarch string) bool {
				_, err := claudeReleasePlatform(goos, goarch, false)
				return err == nil
			},
			NativeSource: "downloads.claude.ai",
			SelfCmd: func(bin, realSlash string) []string {
				lower := strings.ToLower(realSlash)
				if strings.Contains(lower, "/.local/share/claude/versions/") ||
					strings.Contains(lower, "/.claude/local/") ||
					strings.HasSuffix(lower, "/.local/bin/claude.exe") {
					return []string{bin, "update"}
				}
				return nil
			},
		},
		"codex": {
			NPM:         []string{"@openai/codex"},
			Brew:        []string{"codex"},
			BrewCask:    true,
			WinGet:      []string{"OpenAI.Codex"},
			InstallHint: "npm install -g @openai/codex",
			InstallURL:  "https://github.com/openai/codex",
			InstallScript: &InstallScript{
				Unix:    "curl -fsSL https://chatgpt.com/codex/install.sh | sh",
				Windows: "irm https://chatgpt.com/codex/install.ps1 | iex",
				Source:  "chatgpt.com",
			},
			SelfCmd: func(bin, realSlash string) []string {
				lower := strings.ToLower(realSlash)
				if strings.HasSuffix(lower, "/programs/openai/codex/bin/codex.exe") {
					home, _ := os.UserHomeDir()
					if info, err := os.Stat(filepath.Join(home, ".codex", "packages", "standalone")); home != "" && err == nil && info.IsDir() {
						return []string{bin, "update"}
					}
				}
				if strings.Contains(lower, "/.codex/packages/standalone/") {
					return []string{bin, "update"}
				}
				return nil
			},
		},
		"antigravity": {
			// Antigravity CLI installs into %LOCALAPPDATA%/agy/bin/agy.exe (Windows)
			// or ~/.local/bin/agy (Unix) and supports `agy update` self-upgrades.
			InstallHint: "curl -fsSL https://antigravity.google/cli/install.sh | bash",
			InstallURL:  "https://antigravity.google/download",
			InstallScript: &InstallScript{
				Unix:    "curl -fsSL https://antigravity.google/cli/install.sh | bash",
				Windows: "irm https://antigravity.google/cli/install.ps1 | iex",
				Source:  "antigravity.google",
			},
			SelfCmd: func(bin, realSlash string) []string {
				lower := strings.ToLower(realSlash)
				if strings.HasSuffix(lower, "/agy/bin/agy.exe") ||
					strings.HasSuffix(lower, "/.local/bin/agy") {
					return []string{bin, "update"}
				}
				return nil
			},
			LatestFunc: fetchAntigravityLatest,
		},
		"pi": {
			NPM:         []string{"@earendil-works/pi-coding-agent", "@mariozechner/pi-coding-agent"},
			Brew:        []string{"pi-coding-agent"},
			InstallHint: "npm install -g @earendil-works/pi-coding-agent",
			InstallURL:  "https://github.com/badlogic/pi-mono",
			SelfCmd: func(bin, realSlash string) []string {
				lower := strings.ToLower(realSlash)
				if strings.Contains(lower, "/.pi/agent/bin/") || strings.Contains(lower, "/.pi/agent/install/") {
					return []string{bin, "update", "self"}
				}
				return nil
			},
		},
		"kimi": {
			PyPI:        "kimi-cli",
			InstallHint: "curl -fsSL https://code.kimi.com/kimi-code/install.sh | bash",
			InstallURL:  "https://code.kimi.com",
			InstallScript: &InstallScript{
				Unix:    "curl -fsSL https://code.kimi.com/kimi-code/install.sh | bash",
				Windows: "irm https://code.kimi.com/kimi-code/install.ps1 | iex",
				Source:  "code.kimi.com",
			},
			SelfCmd: func(bin, realSlash string) []string {
				if !runtime.IsKimiNativeInstallPath(realSlash) {
					return nil
				}
				return []string{bin, "upgrade", "--yes"}
			},
			LatestFunc: fetchKimiLatest,
		},
		"opencode": {
			NPM:         []string{"@opencode/cli", "opencode-ai"},
			Brew:        []string{"opencode", "opencode-v2"},
			Scripts:     true,
			Target:      true,
			InstallHint: "curl -fsSL https://opencode.ai/v2/install | bash",
			InstallURL:  "https://opencode.ai/docs",
			InstallScript: &InstallScript{
				Unix:   "curl -fsSL https://opencode.ai/v2/install | bash",
				Source: "opencode.ai",
			},
			LinePackage: func(v string) string {
				v = strings.TrimPrefix(strings.TrimSpace(v), "v")
				if v == "" {
					return ""
				}
				majorStr, _, _ := strings.Cut(v, ".")
				n, err := strconv.Atoi(majorStr)
				if err != nil {
					return ""
				}
				if n < 2 {
					return "opencode-ai"
				}
				return "@opencode/cli"
			},
			SelfCmd: func(bin, realSlash string) []string {
				if strings.Contains(strings.ToLower(realSlash), "/.opencode/bin/") {
					return []string{bin, "upgrade"}
				}
				return nil
			},
		},
		"deepseek": {
			NPM:         []string{"@deepseek-ai/dsh"},
			InstallHint: "npm install -g @deepseek-ai/dsh",
			InstallURL:  "https://github.com/deepseek-ai",
		},
		"grok": {
			Brew:        []string{"grok-build"},
			InstallHint: "curl -fsSL https://x.ai/cli/install.sh | sh",
			InstallURL:  "https://x.ai/cli",
			InstallScript: &InstallScript{
				Unix:    "curl -fsSL https://x.ai/cli/install.sh | sh",
				Windows: "irm https://x.ai/cli/install.ps1 | iex",
				Source:  "x.ai",
			},
			NativeInstall: installGrokNative,
			NativeSupportsOS: func(goos, goarch string) bool {
				_, err := grokReleasePlatform(goos, goarch)
				return err == nil
			},
			NativeSource: "x.ai",
			SelfCmd: func(bin, realSlash string) []string {
				lower := strings.ToLower(realSlash)
				if strings.Contains(lower, "/.grok/bin/") || strings.Contains(lower, "/.grok/downloads/") {
					return []string{bin, "update"}
				}
				return nil
			},
			LatestFunc: fetchGrokLatest,
		},
		"devin": {
			configureSelf: configureDevin,
			LatestFunc:    fetchDevinLatest,
			InstallHint:   "curl -fsSL https://cli.devin.ai/install.sh | bash",
			InstallURL:    "https://cli.devin.ai",
			InstallScript: &InstallScript{
				Unix:          "curl -fsSL https://cli.devin.ai/install.sh | bash",
				Windows:       "irm https://static.devin.ai/cli/setup.ps1 | iex",
				Source:        "cli.devin.ai",
				EndsWithSetup: true,
			},
			SelfCmd: func(bin, realSlash string) []string {
				lower := strings.ToLower(realSlash)
				if strings.Contains(lower, "/devin/cli/_versions/") || strings.Contains(lower, "/.local/share/devin/cli/") ||
					strings.Contains(lower, "/appdata/local/devin/cli/") {
					return []string{bin, "update"}
				}
				return nil
			},
		},
		"gemini": {
			NPM:         []string{"@google/gemini-cli"},
			Brew:        []string{"gemini-cli"},
			InstallHint: "npm install -g @google/gemini-cli",
			InstallURL:  "https://github.com/google-gemini/gemini-cli",
		},
	}
}

// InstallPlan describes how an installed CLI can be checked and upgraded.
type InstallPlan struct {
	Via       string   // "self" | "brew" | "winget" | "npm" | "bun" | "pnpm" | "uv" | "pipx"
	ViaLabel  string   // human-readable label (e.g. "官方安装", "Homebrew Cask", "WinGet", "npm · mise")
	Pkg       string   // npm / brew / winget / pypi package name
	Cask      bool     // Homebrew cask vs formula
	BrewBin   string   // resolved brew binary path
	WinGetBin string   // resolved winget binary path
	Prefix    string   // npm global prefix
	PathFirst string   // bin directory to prepend on PATH (e.g. matching node dir)
	Cmd       []string // command + args to execute upgrade
	ReshimCmd []string // optional post-upgrade reshim (mise / asdf)

	// Native upgrades expose a copyable fallback without executing it.
	DisplayCmd string
	UpgradeFn  func(context.Context, *http.Client, func(string, int)) error
	LatestFn   func(ctx context.Context, client *http.Client) (string, error)
}

// CommandString formats the upgrade command as a user would type it.
func (p *InstallPlan) CommandString() string {
	if p == nil {
		return ""
	}
	if len(p.Cmd) == 0 {
		return p.DisplayCmd
	}
	parts := make([]string, len(p.Cmd))
	parts[0] = filepath.Base(p.Cmd[0])
	copy(parts[1:], p.Cmd[1:])
	for i, s := range parts {
		if strings.ContainsAny(s, " \t") {
			parts[i] = strconv.Quote(s)
		}
	}
	cmdStr := strings.Join(parts, " ")
	if len(p.ReshimCmd) > 0 {
		rParts := make([]string, len(p.ReshimCmd))
		rParts[0] = filepath.Base(p.ReshimCmd[0])
		copy(rParts[1:], p.ReshimCmd[1:])
		cmdStr += " && " + strings.Join(rParts, " ")
	}
	return cmdStr
}

var (
	brewPathRe = regexp.MustCompile(`/(Cellar|Caskroom)/([^/]+)/`)
	ansiRe     = regexp.MustCompile(`\x1b\[[0-9;?]*[ -/]*[@-~]`)
	versionRe  = regexp.MustCompile(`(?:^|[^\w.])v?(\d+\.\d+(?:\.\d+)*(?:-[0-9A-Za-z][0-9A-Za-z.-]*)?)`)
)

// ParseVersion extracts the first semver-like token from command output.
func ParseVersion(out string) string {
	clean := ansiRe.ReplaceAllString(out, " ")
	if m := versionRe.FindStringSubmatch(clean); m != nil {
		return strings.TrimRight(m[1], ".-")
	}
	return ""
}

// Newer reports whether version a is strictly newer than version b.
func Newer(a, b string) bool {
	a = strings.TrimPrefix(strings.TrimSpace(a), "v")
	b = strings.TrimPrefix(strings.TrimSpace(b), "v")
	if a == "" || b == "" || a == b {
		return false
	}
	an, apre, _ := strings.Cut(a, "-")
	bn, bpre, _ := strings.Cut(b, "-")
	x, y := strings.Split(an, "."), strings.Split(bn, ".")
	for i := 0; i < len(x) || i < len(y); i++ {
		var p, q int
		if i < len(x) {
			p, _ = strconv.Atoi(x[i])
		}
		if i < len(y) {
			q, _ = strconv.Atoi(y[i])
		}
		if p != q {
			return p > q
		}
	}
	switch {
	case apre == bpre:
		return false
	case apre == "":
		return true
	case bpre == "":
		return false
	default:
		return preNewer(apre, bpre)
	}
}

func preNewer(a, b string) bool {
	x, y := strings.Split(a, "."), strings.Split(b, ".")
	for i := 0; i < len(x) && i < len(y); i++ {
		p, e1 := strconv.Atoi(x[i])
		q, e2 := strconv.Atoi(y[i])
		switch {
		case e1 == nil && e2 == nil:
			if p != q {
				return p > q
			}
		case x[i] != y[i]:
			return x[i] > y[i]
		}
	}
	return len(x) > len(y)
}

// ResolveSpecBinary locates a CLI binary using the Spec's override or standard runtime resolver.
func ResolveSpecBinary(sp Spec) (string, bool) {
	if sp.ResolveBinary != nil {
		return sp.ResolveBinary()
	}
	if sp.Binary != "" {
		return runtime.ResolveCLIBinary(sp.Binary)
	}
	return "", false
}

// resolveRealAndShim resolves symlinks and version-manager shims (mise / asdf) to the real binary path.
func resolveRealAndShim(ctx context.Context, bin string) (realPath string, reshim []string, mgrTag string) {
	slashBin := filepath.ToSlash(bin)
	lowerBin := strings.ToLower(slashBin)
	base := filepath.Base(bin)

	// Unwrap mise / asdf shim directories when encountered.
	// On Windows, shims have `.exe`/`.cmd`/`.bat` suffixes that `mise which` rejects.
	toolName := stripShimExt(base)
	if strings.Contains(lowerBin, "/mise/shims/") {
		if miseBin, ok := runtime.ResolveCLIBinary("mise"); ok {
			reshim = []string{miseBin, "reshim"}
			mgrTag = "mise"
			if out, err := runShortOutput(ctx, miseBin, "which", toolName); err == nil {
				if p := strings.TrimSpace(out); p != "" && fileExists(p) {
					bin = p
				}
			}
		}
	} else if strings.Contains(lowerBin, "/.asdf/shims/") {
		if asdfBin, ok := runtime.ResolveCLIBinary("asdf"); ok {
			reshim = []string{asdfBin, "reshim"}
			mgrTag = "asdf"
			if out, err := runShortOutput(ctx, asdfBin, "which", toolName); err == nil {
				if p := strings.TrimSpace(out); p != "" && fileExists(p) {
					bin = p
				}
			}
		}
	}

	real := bin
	if r, err := filepath.EvalSymlinks(bin); err == nil && r != "" {
		real = r
	}
	if abs, err := filepath.Abs(real); err == nil && abs != "" {
		real = abs
	}

	lowerReal := strings.ToLower(filepath.ToSlash(real))
	if mgrTag == "" {
		switch {
		case strings.Contains(lowerReal, "/mise/installs/"):
			mgrTag = "mise"
			if miseBin, ok := runtime.ResolveCLIBinary("mise"); ok {
				reshim = []string{miseBin, "reshim"}
			}
		case strings.Contains(lowerReal, "/.asdf/installs/"):
			mgrTag = "asdf"
			if asdfBin, ok := runtime.ResolveCLIBinary("asdf"); ok {
				reshim = []string{asdfBin, "reshim"}
			}
		case strings.Contains(lowerReal, "/.nvm/versions/"):
			mgrTag = "nvm"
		case strings.Contains(lowerReal, "/fnm/"):
			mgrTag = "fnm"
		}
	}
	return real, reshim, mgrTag
}

// DetectInstallPlan inspects where bin actually resides and determines how to upgrade it.
// Returns nil when the installation method cannot be safely determined.
func DetectInstallPlan(ctx context.Context, sp Spec, bin string, installedVer string) (realPath string, plan *InstallPlan) {
	realPath, reshim, mgrTag := resolveRealAndShim(ctx, bin)
	realSlash := filepath.ToSlash(realPath)

	// 1. Vendor self-updater (highest priority when binary lives in vendor installer directory).
	if sp.SelfCmd != nil {
		if cmd := sp.SelfCmd(bin, realSlash); len(cmd) > 0 {
			pkg := ""
			if sp.LinePackage != nil && installedVer != "" {
				pkg = sp.LinePackage(installedVer)
			} else if len(sp.NPM) > 0 {
				pkg = sp.NPM[0]
			}
			plan := &InstallPlan{
				Via:      "self",
				ViaLabel: "官方安装",
				Pkg:      pkg,
				Cmd:      cmd,
				LatestFn: sp.LatestFunc,
			}
			if sp.configureSelf != nil {
				sp.configureSelf(plan, realPath, installedVer)
			}
			return realPath, plan
		}
	}

	// 2. Homebrew Formula or Cask (must come before node_modules since brew formulae can bundle node_modules).
	if m := brewPathRe.FindStringSubmatch(realSlash); m != nil && containsString(sp.Brew, m[2]) {
		if p := planFromBrew(realSlash, m); p != nil {
			return realPath, p
		}
	}

	// 2b. Windows Package Manager (WinGet) installed under .../Microsoft/WinGet/Packages/<ID>_...
	if len(sp.WinGet) > 0 {
		if p := planFromWinGet(realSlash, sp.WinGet); p != nil {
			return realPath, p
		}
	}

	// 3. Node package managers (npm, bun, pnpm).
	for _, pkg := range sp.NPM {
		if p := planFromNodeModules(ctx, pkg, sp.Scripts, bin, realSlash, reshim, mgrTag); p != nil {
			return realPath, p
		}
	}

	// 4. Python tool managers (uv tool / pipx) e.g. kimi-cli.
	if sp.PyPI != "" {
		if p := planFromPythonTool(sp.PyPI, bin, realSlash); p != nil {
			return realPath, p
		}
	}

	return realPath, nil
}

func planFromBrew(realSlash string, m []string) *InstallPlan {
	idx := strings.Index(realSlash, m[0])
	if idx < 0 {
		return nil
	}
	prefix := realSlash[:idx]
	brewBin := filepath.FromSlash(prefix + "/bin/brew")
	if !fileExists(brewBin) {
		var ok bool
		if brewBin, ok = runtime.ResolveCLIBinary("brew"); !ok {
			return nil
		}
	}
	cask := m[1] == "Caskroom"
	cmd := []string{brewBin, "upgrade", m[2]}
	label := "Homebrew"
	if cask {
		cmd = []string{brewBin, "upgrade", "--cask", m[2]}
		label = "Homebrew Cask"
	}
	return &InstallPlan{
		Via:      "brew",
		ViaLabel: label,
		Pkg:      m[2],
		Cask:     cask,
		BrewBin:  brewBin,
		Cmd:      cmd,
	}
}

var resolveWinGetBinFn = func() (string, bool) {
	return runtime.ResolveCLIBinary("winget")
}

func planFromWinGet(realSlash string, pkgIDs []string) *InstallPlan {
	lower := strings.ToLower(realSlash)
	const marker = "/microsoft/winget/packages/"
	idx := strings.Index(lower, marker)
	if idx < 0 {
		return nil
	}
	rest := lower[idx+len(marker):]
	for _, id := range pkgIDs {
		idLower := strings.ToLower(strings.TrimSpace(id))
		if idLower == "" {
			continue
		}
		if strings.HasPrefix(rest, idLower+"_") || strings.HasPrefix(rest, idLower+"/") {
			wingetBin, ok := resolveWinGetBinFn()
			if !ok {
				return nil
			}
			return &InstallPlan{
				Via:       "winget",
				ViaLabel:  "WinGet",
				Pkg:       id,
				WinGetBin: wingetBin,
				Cmd: []string{
					wingetBin, "upgrade", "--id", id, "--exact",
					"--accept-package-agreements", "--accept-source-agreements", "--disable-interactivity",
				},
			}
		}
	}
	return nil
}

func planFromNodeModules(ctx context.Context, pkg string, scripts bool, bin, realSlash string, reshim []string, mgrTag string) *InstallPlan {
	mark := "/node_modules/" + pkg + "/"
	realNative := filepath.FromSlash(realSlash)
	modules := ""
	if i := strings.Index(realSlash, mark); i >= 0 {
		modules = realSlash[:i] + "/node_modules"
	} else if cand := findNodeModulesForShim(realNative, pkg); cand != "" {
		modules = cand
	} else if cand := findNodeModulesForShim(bin, pkg); cand != "" {
		modules = cand
	} else if !bunxNamesPackage(realNative, pkg) && !bunxNamesPackage(bin, pkg) {
		return nil
	}

	lower := strings.ToLower(realSlash + "|" + filepath.ToSlash(bin))
	switch {
	case strings.Contains(lower, "/.bun/") || (modules == "" && bunxNamesPackage(bin, pkg)):
		bunBin := filepath.Join(filepath.Dir(bin), exeName("bun"))
		if !fileExists(bunBin) {
			var ok bool
			if bunBin, ok = runtime.ResolveCLIBinary("bun"); !ok {
				return nil
			}
		}
		cmd := []string{bunBin, "add", "-g"}
		if scripts {
			cmd = append(cmd, "--trust")
		}
		cmd = append(cmd, pkg+"@latest")
		return &InstallPlan{
			Via:      "bun",
			ViaLabel: "bun",
			Pkg:      pkg,
			Cmd:      cmd,
		}
	case strings.Contains(lower, "/pnpm/") || strings.Contains(lower, "/.pnpm/"):
		pnpmBin, ok := runtime.ResolveCLIBinary("pnpm")
		if !ok {
			return nil
		}
		cmd := []string{pnpmBin, "add", "-g"}
		if scripts {
			cmd = append(cmd, "--allow-build="+pkg)
		}
		cmd = append(cmd, pkg+"@latest")
		return &InstallPlan{
			Via:      "pnpm",
			ViaLabel: "pnpm",
			Pkg:      pkg,
			Cmd:      cmd,
		}
	case strings.Contains(lower, "/.volta/") || strings.Contains(lower, "/yarn/") || strings.Contains(lower, "/.yarn/"):
		return nil
	}

	if modules == "" {
		return nil
	}
	modDir := filepath.FromSlash(modules)
	prefix := filepath.Dir(modDir)
	npmBin := filepath.Join(prefix, "npm.cmd")
	if goruntime.GOOS != "windows" {
		if filepath.Base(prefix) != "lib" {
			return nil
		}
		prefix = filepath.Dir(prefix)
		npmBin = filepath.Join(prefix, "bin", "npm")
	}
	if !isDirWritable(modDir) {
		return nil
	}
	pathFirst := ""
	if fileExists(npmBin) {
		pathFirst = filepath.Dir(npmBin)
	} else {
		var ok bool
		if npmBin, ok = runtime.ResolveCLIBinary("npm"); !ok {
			return nil
		}
	}

	cmd := []string{npmBin, "install", "-g", "--prefix", prefix}
	if scripts && npmSupportsAllowScripts(ctx, npmBin, pathFirst) {
		cmd = append(cmd, "--allow-scripts="+pkg)
	}
	cmd = append(cmd, pkg+"@latest")

	label := "npm"
	if mgrTag != "" {
		label = "npm · " + mgrTag
	}
	return &InstallPlan{
		Via:       "npm",
		ViaLabel:  label,
		Pkg:       pkg,
		Prefix:    prefix,
		PathFirst: pathFirst,
		Cmd:       cmd,
		ReshimCmd: reshim,
	}
}

func planFromPythonTool(pkg, bin, realSlash string) *InstallPlan {
	lower := strings.ToLower(realSlash + "|" + filepath.ToSlash(bin))
	switch {
	case strings.Contains(lower, "/uv/tools/") || strings.Contains(lower, "/.local/share/uv/"):
		uvBin, ok := runtime.ResolveCLIBinary("uv")
		if !ok {
			return nil
		}
		return &InstallPlan{
			Via:      "uv",
			ViaLabel: "uv tool",
			Pkg:      pkg,
			Cmd:      []string{uvBin, "tool", "upgrade", pkg},
		}
	case strings.Contains(lower, "/pipx/venvs/"):
		pipxBin, ok := runtime.ResolveCLIBinary("pipx")
		if !ok {
			return nil
		}
		return &InstallPlan{
			Via:      "pipx",
			ViaLabel: "pipx",
			Pkg:      pkg,
			Cmd:      []string{pipxBin, "upgrade", pkg},
		}
	}
	// Some uv tool installs put a Python script in ~/.local/bin/<name> whose shebang points into /uv/tools/<pkg>/
	if scriptHasMarker(bin, "/uv/tools/"+pkg+"/") || scriptHasMarker(bin, "\\uv\\tools\\"+pkg+"\\") {
		if uvBin, ok := runtime.ResolveCLIBinary("uv"); ok {
			return &InstallPlan{
				Via:      "uv",
				ViaLabel: "uv tool",
				Pkg:      pkg,
				Cmd:      []string{uvBin, "tool", "upgrade", pkg},
			}
		}
	}
	if scriptHasMarker(bin, "/pipx/venvs/"+pkg+"/") {
		if pipxBin, ok := runtime.ResolveCLIBinary("pipx"); ok {
			return &InstallPlan{
				Via:      "pipx",
				ViaLabel: "pipx",
				Pkg:      pkg,
				Cmd:      []string{pipxBin, "upgrade", pkg},
			}
		}
	}
	return nil
}

// npmPackageVersion reads the version field from the enclosing package.json when realPath
// resides inside a node_modules/<pkg>/ directory or is a sibling npm bin shim.
func npmPackageVersion(realPath string, pkgs []string) string {
	slash := filepath.ToSlash(realPath)
	for _, pkg := range pkgs {
		mark := "/node_modules/" + pkg + "/"
		var pkgJSON string
		if i := strings.Index(slash, mark); i >= 0 {
			pkgJSON = filepath.FromSlash(slash[:i] + mark + "package.json")
		} else if modDir := findNodeModulesForShim(realPath, pkg); modDir != "" {
			pkgJSON = filepath.Join(filepath.FromSlash(modDir), filepath.FromSlash(pkg), "package.json")
		} else {
			continue
		}
		raw, err := os.ReadFile(pkgJSON)
		if err != nil {
			continue
		}
		var meta struct {
			Version string `json:"version"`
		}
		if json.Unmarshal(raw, &meta) == nil && meta.Version != "" {
			if v := ParseVersion(" " + meta.Version); v != "" {
				return v
			}
		}
	}
	return ""
}

func npmSupportsAllowScripts(ctx context.Context, npmBin, pathFirst string) bool {
	cmd := procutil.CommandContextTree(ctx, npmBin, "--version")
	cmd.Env = prependPathEnv(os.Environ(), pathFirst)
	out, err := cmd.Output()
	if err != nil {
		return false
	}
	v := ParseVersion(string(out))
	majorStr, _, _ := strings.Cut(v, ".")
	major, err := strconv.Atoi(majorStr)
	return err == nil && major >= 12
}

// ---- Registry latest-version fetchers ----

var (
	grokReleaseBases = []string{
		"https://x.ai/cli/",
		"https://storage.googleapis.com/grok-build-public-artifacts/cli/",
	}
	npmDefaultRegistry      = "https://registry.npmjs.org"
	pypiBaseURL             = "https://pypi.org/pypi"
	kimiLatestURL           = "https://code.kimi.com/kimi-code/latest"
	antigravityManifestBase = "https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests"
)

func fetchNPMLatest(ctx context.Context, client *http.Client, pkg string) (string, error) {
	registry := strings.TrimRight(resolveNPMRegistry(), "/")
	escaped := url.PathEscape(pkg)
	// Scoped packages like @anthropic-ai/claude-code accept both %2F and raw / on npm registries;
	// keep @ and / clean for maximum mirror compatibility.
	escaped = strings.ReplaceAll(escaped, "%40", "@")
	escaped = strings.ReplaceAll(escaped, "%2F", "/")
	endpoint := fmt.Sprintf("%s/%s/latest", registry, escaped)

	req, err := http.NewRequestWithContext(ctx, http.MethodGet, endpoint, nil)
	if err != nil {
		return "", err
	}
	req.Header.Set("Accept", "application/json")
	req.Header.Set("User-Agent", "clowder-ai")

	resp, err := client.Do(req)
	if err != nil {
		return "", err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return "", fmt.Errorf("npm registry returned %s", resp.Status)
	}
	body, err := io.ReadAll(io.LimitReader(resp.Body, 256<<10))
	if err != nil {
		return "", err
	}
	var payload struct {
		Version string `json:"version"`
	}
	if err := json.Unmarshal(body, &payload); err != nil {
		return "", err
	}
	v := ParseVersion(" " + payload.Version)
	if v == "" {
		return "", errors.New("npm registry response missing version")
	}
	return v, nil
}

func resolveNPMRegistry() string {
	for _, key := range []string{"NPM_CONFIG_REGISTRY", "npm_config_registry"} {
		if v := strings.TrimSpace(os.Getenv(key)); v != "" {
			return v
		}
	}
	home, err := os.UserHomeDir()
	if err == nil && home != "" {
		if raw, err := os.ReadFile(filepath.Join(home, ".npmrc")); err == nil {
			for _, line := range strings.Split(string(raw), "\n") {
				line = strings.TrimSpace(line)
				if line == "" || strings.HasPrefix(line, "#") || strings.HasPrefix(line, ";") {
					continue
				}
				k, v, ok := strings.Cut(line, "=")
				if ok && strings.EqualFold(strings.TrimSpace(k), "registry") {
					v = strings.Trim(strings.TrimSpace(v), `"'`)
					if strings.HasPrefix(v, "http://") || strings.HasPrefix(v, "https://") {
						return v
					}
				}
			}
		}
	}
	return npmDefaultRegistry
}

func fetchBrewLatest(ctx context.Context, brewBin, pkg string, cask bool) (string, error) {
	args := []string{"info", "--json=v2", pkg}
	if cask {
		args = []string{"info", "--json=v2", "--cask", pkg}
	}
	cmd := procutil.CommandContextTree(ctx, brewBin, args...)
	cmd.Env = append(os.Environ(), "HOMEBREW_NO_AUTO_UPDATE=1", "HOMEBREW_NO_ENV_HINTS=1")
	out, err := cmd.Output()
	if err != nil {
		return "", err
	}
	var res struct {
		Formulae []struct {
			Versions struct {
				Stable string `json:"stable"`
			} `json:"versions"`
		} `json:"formulae"`
		Casks []struct {
			Version string `json:"version"`
		} `json:"casks"`
	}
	if err := json.Unmarshal(out, &res); err != nil {
		return "", err
	}
	raw := ""
	if len(res.Formulae) > 0 {
		raw = res.Formulae[0].Versions.Stable
	} else if len(res.Casks) > 0 {
		raw, _, _ = strings.Cut(res.Casks[0].Version, ",")
	}
	v := ParseVersion(" " + raw)
	if v == "" {
		return "", errors.New("brew info missing version")
	}
	return v, nil
}

func fetchWinGetLatest(ctx context.Context, wingetBin, pkgID string) (string, error) {
	cmd := procutil.CommandContextTree(ctx, wingetBin, "list", "--id", pkgID, "--exact", "--accept-source-agreements", "--disable-interactivity")
	out, err := cmd.Output()
	if err != nil {
		return "", err
	}
	return parseWinGetListLatest(string(out), pkgID)
}

func parseWinGetListLatest(out, pkgID string) (string, error) {
	clean := ansiRe.ReplaceAllString(out, " ")
	for _, line := range strings.Split(clean, "\n") {
		fields := strings.Fields(strings.TrimSpace(line))
		for i, f := range fields {
			if !strings.EqualFold(f, pkgID) {
				continue
			}
			rest := fields[i+1:]
			if len(rest) == 0 {
				continue
			}
			installed := ParseVersion(" " + rest[0])
			if len(rest) >= 2 {
				if avail := ParseVersion(" " + rest[1]); avail != "" {
					return avail, nil
				}
			}
			if installed != "" {
				return installed, nil
			}
		}
	}
	return "", errors.New("winget list missing package version")
}

func fetchPyPILatest(ctx context.Context, client *http.Client, pkg string) (string, error) {
	endpoint := fmt.Sprintf("%s/%s/json", strings.TrimRight(pypiBaseURL, "/"), url.PathEscape(pkg))
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, endpoint, nil)
	if err != nil {
		return "", err
	}
	req.Header.Set("Accept", "application/json")
	req.Header.Set("User-Agent", "clowder-ai")

	resp, err := client.Do(req)
	if err != nil {
		return "", err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return "", fmt.Errorf("pypi returned %s", resp.Status)
	}
	body, err := io.ReadAll(io.LimitReader(resp.Body, 512<<10))
	if err != nil {
		return "", err
	}
	var payload struct {
		Info struct {
			Version string `json:"version"`
		} `json:"info"`
	}
	if err := json.Unmarshal(body, &payload); err != nil {
		return "", err
	}
	v := ParseVersion(" " + payload.Info.Version)
	if v == "" {
		return "", errors.New("pypi response missing version")
	}
	return v, nil
}

func fetchGrokLatest(ctx context.Context, client *http.Client) (string, error) {
	channel := readGrokChannel()
	var lastErr error
	for _, base := range grokReleaseBases {
		req, err := http.NewRequestWithContext(ctx, http.MethodGet, base+channel, nil)
		if err != nil {
			lastErr = err
			continue
		}
		req.Header.Set("User-Agent", "clowder-ai")
		resp, err := client.Do(req)
		if err != nil {
			lastErr = err
			continue
		}
		body, readErr := io.ReadAll(io.LimitReader(resp.Body, 256))
		resp.Body.Close()
		if resp.StatusCode != http.StatusOK {
			lastErr = fmt.Errorf("grok release channel returned %s", resp.Status)
			continue
		}
		if readErr != nil {
			lastErr = readErr
			continue
		}
		raw := strings.TrimSpace(string(body))
		v := ParseVersion(" " + raw)
		if v != "" {
			return v, nil
		}
		lastErr = fmt.Errorf("grok release channel returned non-version %q", raw)
	}
	if lastErr == nil {
		lastErr = errors.New("grok release channel unavailable")
	}
	return "", lastErr
}

func fetchKimiLatest(ctx context.Context, client *http.Client) (string, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, kimiLatestURL, nil)
	if err != nil {
		return "", err
	}
	req.Header.Set("User-Agent", "clowder-ai")
	resp, err := client.Do(req)
	if err != nil {
		return "", err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return "", fmt.Errorf("kimi release channel returned %s", resp.Status)
	}
	body, err := io.ReadAll(io.LimitReader(resp.Body, 256))
	if err != nil {
		return "", err
	}
	raw := strings.TrimSpace(string(body))
	v := ParseVersion(" " + raw)
	if v == "" || v != raw {
		return "", fmt.Errorf("kimi release channel returned non-version %q", raw)
	}
	return v, nil
}

func antigravityManifestPlatform(goos, goarch string, musl bool) (string, error) {
	if goarch != "amd64" && goarch != "arm64" {
		return "", fmt.Errorf("antigravity unsupported arch %s", goarch)
	}
	switch goos {
	case "windows", "darwin":
		return goos + "_" + goarch, nil
	case "linux":
		if musl {
			return "linux_" + goarch + "_musl", nil
		}
		return "linux_" + goarch, nil
	default:
		return "", fmt.Errorf("antigravity unsupported os %s", goos)
	}
}

func fetchAntigravityLatest(ctx context.Context, client *http.Client) (string, error) {
	platform, err := antigravityManifestPlatform(goruntime.GOOS, goruntime.GOARCH, isLinuxMusl())
	if err != nil {
		return "", err
	}
	endpoint := fmt.Sprintf("%s/%s.json", strings.TrimRight(antigravityManifestBase, "/"), platform)
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, endpoint, nil)
	if err != nil {
		return "", err
	}
	req.Header.Set("Accept", "application/json")
	req.Header.Set("User-Agent", "clowder-ai")
	resp, err := client.Do(req)
	if err != nil {
		return "", err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return "", fmt.Errorf("antigravity manifest returned %s", resp.Status)
	}
	body, err := io.ReadAll(io.LimitReader(resp.Body, 64<<10))
	if err != nil {
		return "", err
	}
	var payload struct {
		Version string `json:"version"`
	}
	if err := json.Unmarshal(body, &payload); err != nil {
		return "", err
	}
	raw := strings.TrimSpace(payload.Version)
	v := ParseVersion(" " + raw)
	if v == "" {
		return "", errors.New("antigravity manifest missing version")
	}
	return v, nil
}

func readGrokChannel() string {
	dir := strings.TrimSpace(os.Getenv("GROK_HOME"))
	if dir == "" {
		if home, err := os.UserHomeDir(); err == nil && home != "" {
			dir = filepath.Join(home, ".grok")
		}
	}
	if dir == "" {
		return "stable"
	}
	raw, err := os.ReadFile(filepath.Join(dir, "config.toml"))
	if err != nil {
		return "stable"
	}
	inCLI := false
	for _, line := range strings.Split(string(raw), "\n") {
		line = strings.TrimSpace(line)
		if strings.HasPrefix(line, "[") {
			inCLI = strings.EqualFold(line, "[cli]")
			continue
		}
		if !inCLI {
			continue
		}
		k, v, ok := strings.Cut(line, "=")
		if ok && strings.EqualFold(strings.TrimSpace(k), "channel") {
			v = strings.Trim(strings.TrimSpace(v), `"'`)
			if v == "alpha" || v == "enterprise" || v == "stable" {
				return v
			}
		}
	}
	return "stable"
}

// ---- helpers ----

func containsString(list []string, target string) bool {
	for _, item := range list {
		if item == target {
			return true
		}
	}
	return false
}

func exeName(name string) string {
	if goruntime.GOOS == "windows" {
		return name + ".exe"
	}
	return name
}

func fileExists(p string) bool {
	st, err := os.Stat(p)
	return err == nil && !st.IsDir()
}

func dirExists(p string) bool {
	st, err := os.Stat(p)
	return err == nil && st.IsDir()
}

func isDirWritable(dir string) bool {
	f, err := os.CreateTemp(dir, ".clowder-write-check-*")
	if err != nil {
		return false
	}
	name := f.Name()
	_ = f.Close()
	_ = os.Remove(name)
	return true
}

func stripShimExt(name string) string {
	ext := strings.ToLower(filepath.Ext(name))
	switch ext {
	case ".exe", ".cmd", ".bat":
		return strings.TrimSuffix(name, filepath.Ext(name))
	default:
		return name
	}
}

func findNodeModulesForShim(shimPath, pkg string) string {
	if strings.TrimSpace(shimPath) == "" {
		return ""
	}
	matched := shimNamesPackage(shimPath, pkg)
	if !matched && filepath.Ext(shimPath) == "" {
		matched = shimNamesPackage(shimPath+".cmd", pkg)
	}
	if !matched {
		return ""
	}
	dir := filepath.Dir(shimPath)
	candidates := []string{
		filepath.Join(dir, "node_modules"),
		filepath.Join(filepath.Dir(dir), "lib", "node_modules"),
	}
	for _, cand := range candidates {
		if dirExists(filepath.Join(cand, filepath.FromSlash(pkg))) {
			return filepath.ToSlash(cand)
		}
	}
	return ""
}

func shimNamesPackage(bin, pkg string) bool {
	st, err := os.Stat(bin)
	if err != nil || st.IsDir() || st.Size() > 64<<10 {
		return false
	}
	b, err := os.ReadFile(bin)
	if err != nil {
		return false
	}
	return strings.Contains(strings.ReplaceAll(string(b), `\`, "/"), "node_modules/"+pkg+"/")
}

func bunxNamesPackage(bin, pkg string) bool {
	if !strings.EqualFold(filepath.Ext(bin), ".exe") {
		return false
	}
	b, err := os.ReadFile(strings.TrimSuffix(bin, filepath.Ext(bin)) + ".bunx")
	if err != nil || len(b) > 64<<10 {
		return false
	}
	u := make([]uint16, 0, len(b)/2)
	for i := 0; i+1 < len(b); i += 2 {
		u = append(u, uint16(b[i])|uint16(b[i+1])<<8)
	}
	named := strings.ReplaceAll(string(utf16.Decode(u)), `\`, "/")
	return strings.Contains(named, "node_modules/"+pkg+"/")
}

func scriptHasMarker(bin, marker string) bool {
	st, err := os.Stat(bin)
	if err != nil || st.IsDir() || st.Size() > 64<<10 {
		return false
	}
	b, err := os.ReadFile(bin)
	if err != nil {
		return false
	}
	return strings.Contains(string(b), marker)
}

func runShortOutput(ctx context.Context, bin string, args ...string) (string, error) {
	cctx, cancel := context.WithTimeout(ctx, 4*time.Second)
	defer cancel()
	cmd := procutil.CommandContextTree(cctx, bin, args...)
	out, err := cmd.Output()
	return string(out), err
}

func prependPathEnv(env []string, dir string) []string {
	if dir == "" {
		return env
	}
	out := make([]string, len(env))
	copy(out, env)
	replaced := false
	for i, kv := range out {
		if k, v, ok := strings.Cut(kv, "="); ok && strings.EqualFold(k, "PATH") {
			out[i] = k + "=" + dir + string(os.PathListSeparator) + v
			replaced = true
			break
		}
	}
	if !replaced {
		out = append(out, "PATH="+dir)
	}
	return out
}

func lastNonEmptyLines(out string, n int) string {
	clean := ansiRe.ReplaceAllString(out, "")
	lines := strings.Split(clean, "\n")
	var keep []string
	for i := len(lines) - 1; i >= 0 && len(keep) < n; i-- {
		if l := strings.TrimSpace(lines[i]); l != "" {
			keep = append([]string{l}, keep...)
		}
	}
	return strings.Join(keep, "\n")
}
