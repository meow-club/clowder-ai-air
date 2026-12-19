package cliupdate

import (
	"bytes"
	"compress/gzip"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	goruntime "runtime"
	"strings"
	"time"
	"unicode"

	"github.com/meow-club/clowder-ai-air/internal/netproxy"
	"github.com/meow-club/clowder-ai-air/internal/procutil"
	"github.com/meow-club/clowder-ai-air/internal/runtime"
)

// InstallScript describes official vendor one-liner installers for Unix shells and Windows PowerShell.
type InstallScript struct {
	Unix          string // e.g. "curl -fsSL https://claude.ai/install.sh | bash"
	Windows       string // e.g. "irm https://claude.ai/install.ps1 | iex"
	Source        string // e.g. "claude.ai"
	EndsWithSetup bool   // true when the vendor installer launches an interactive `setup` command at the end (e.g. Devin)
}

// InstallCapability describes the host-OS-appropriate installation option surfaced to the UI and CLI.
type InstallCapability struct {
	CanInstall    bool   `json:"canInstall"`
	Method        string `json:"method,omitempty"`        // "native" | "script" | "powershell" | "npm" | "bun" | "pnpm" | "brew" | "winget" | "uv" | "pipx" | "manual"
	MethodLabel   string `json:"methodLabel,omitempty"`   // human-readable label (e.g. "官方安装器", "PowerShell 官方脚本", "npm", "uv tool", "手动安装")
	Source        string `json:"source,omitempty"`        // official source domain or registry label
	Command       string `json:"command,omitempty"`       // real shell/PowerShell command for the current OS (never prose)
	TerminalLabel string `json:"terminalLabel,omitempty"` // "PowerShell" | "终端 (bash)" | "终端"
	URL           string `json:"url,omitempty"`           // official download / docs page URL
	URLLabel      string `json:"urlLabel,omitempty"`      // button label (defaults to "官方下载页")
	MissingPrereq string `json:"missingPrereq,omitempty"` // missing prerequisite tool (e.g. "Node.js", "uv", "PowerShell")
	PrereqURL     string `json:"prereqUrl,omitempty"`     // download page for the missing prerequisite
	Note          string `json:"note,omitempty"`          // human-readable explanation (manual install guidance or hints)
}

// freshInstallPlan is the internal executable plan resolved for installing a missing CLI.
type freshInstallPlan struct {
	Cap           InstallCapability
	LockKey       string
	Kind          string // "native" | "cmd" | "script" | "powershell"
	Cmd           []string
	Script        string
	EndsWithSetup bool
	PathFirst     string
	NativeFn      func(ctx context.Context, client *http.Client, report func(step string, pct int)) error
}

type installEnv struct {
	goos        string
	goarch      string
	lookTool    func(name string) (string, bool)
	npmAllowScr func(ctx context.Context, npmBin, pathFirst string) bool
}

func defaultInstallEnv() installEnv {
	return installEnv{
		goos:        goruntime.GOOS,
		goarch:      goruntime.GOARCH,
		lookTool:    resolveInstallerTool,
		npmAllowScr: npmSupportsAllowScripts,
	}
}

func resolveInstallerTool(name string) (string, bool) {
	if p, ok := runtime.ResolveCLIBinary(name); ok && p != "" {
		return p, true
	}
	if p, err := exec.LookPath(name); err == nil && p != "" {
		return p, true
	}
	return "", false
}

// ResolveInstallCapability returns the best OS-aware installation capability for sp on this host.
func ResolveInstallCapability(sp Spec) *InstallCapability {
	plan := resolveFreshInstallPlan(sp, defaultInstallEnv())
	if plan == nil {
		return nil
	}
	cp := plan.Cap
	return &cp
}

func resolveFreshInstallPlan(sp Spec, env installEnv) *freshInstallPlan {
	return resolveFreshInstallPlanContext(context.Background(), sp, env)
}

func resolveFreshInstallPlanContext(ctx context.Context, sp Spec, env installEnv) *freshInstallPlan {
	if ctx == nil {
		ctx = context.Background()
	}
	urlLabel := strings.TrimSpace(sp.InstallURLLabel)
	if urlLabel == "" && strings.TrimSpace(sp.InstallURL) != "" {
		urlLabel = "官方下载页"
	}

	copyCmd, copyTerm := preferredCopyCommand(sp, env)

	// 1. Native Go downloader (zero shell dependency, real byte progress, no Defender false positives).
	if sp.NativeInstall != nil && nativeSupportsOS(sp, env.goos, env.goarch) {
		src := strings.TrimSpace(sp.NativeSource)
		if src == "" && sp.InstallScript != nil {
			src = sp.InstallScript.Source
		}
		return &freshInstallPlan{
			Kind:     "native",
			LockKey:  "install:native:" + sp.ID,
			NativeFn: sp.NativeInstall,
			Cap: InstallCapability{
				CanInstall:    true,
				Method:        "native",
				MethodLabel:   "官方安装器",
				Source:        src,
				Command:       copyCmd,
				TerminalLabel: copyTerm,
				URL:           sp.InstallURL,
				URLLabel:      urlLabel,
				Note:          sp.InstallNote,
			},
		}
	}

	// 2. Python tool managers (uv / pipx) when the CLI is a PyPI tool and manager is already installed.
	// Specs that also ship an official InstallScript (Kimi) keep PyPI only for legacy uv/pipx
	// upgrade detection; fresh installs use the official script, falling through to the
	// script's manual prerequisite hint when its shell is unavailable.
	if sp.PyPI != "" && sp.InstallScript == nil {
		if uvBin, ok := env.lookTool("uv"); ok {
			return &freshInstallPlan{
				Kind:    "cmd",
				LockKey: "uv",
				Cmd:     []string{uvBin, "tool", "install", sp.PyPI},
				Cap: InstallCapability{
					CanInstall:    true,
					Method:        "uv",
					MethodLabel:   "uv tool",
					Source:        "pypi.org",
					Command:       "uv tool install " + sp.PyPI,
					TerminalLabel: terminalLabelForOS(env.goos, false),
					URL:           sp.InstallURL,
					URLLabel:      urlLabel,
					Note:          sp.InstallNote,
				},
			}
		}
		if pipxBin, ok := env.lookTool("pipx"); ok {
			return &freshInstallPlan{
				Kind:    "cmd",
				LockKey: "pipx",
				Cmd:     []string{pipxBin, "install", sp.PyPI},
				Cap: InstallCapability{
					CanInstall:    true,
					Method:        "pipx",
					MethodLabel:   "pipx",
					Source:        "pypi.org",
					Command:       "pipx install " + sp.PyPI,
					TerminalLabel: terminalLabelForOS(env.goos, false),
					URL:           sp.InstallURL,
					URLLabel:      urlLabel,
					Note:          sp.InstallNote,
				},
			}
		}
	}

	// 3. Official vendor installer script (PowerShell on Windows, bash/curl on Unix).
	if sp.InstallScript != nil {
		if env.goos == "windows" {
			if script := strings.TrimSpace(sp.InstallScript.Windows); script != "" {
				if psBin, ok := findPowerShellBin(env.lookTool); ok {
					return &freshInstallPlan{
						Kind:          "powershell",
						LockKey:       "install:script:" + sp.ID,
						Cmd:           []string{psBin},
						Script:        script,
						EndsWithSetup: sp.InstallScript.EndsWithSetup,
						Cap: InstallCapability{
							CanInstall:    true,
							Method:        "powershell",
							MethodLabel:   "PowerShell 官方脚本",
							Source:        firstNonEmptyStr(sp.InstallScript.Source, extractHostFromCommand(script)),
							Command:       script,
							TerminalLabel: "PowerShell",
							URL:           sp.InstallURL,
							URLLabel:      urlLabel,
							Note:          sp.InstallNote,
						},
					}
				}
			}
		} else {
			if script := strings.TrimSpace(sp.InstallScript.Unix); script != "" {
				if shBin, ok := findUnixShellForScript(env.lookTool); ok {
					return &freshInstallPlan{
						Kind:          "script",
						LockKey:       "install:script:" + sp.ID,
						Cmd:           []string{shBin},
						Script:        script,
						EndsWithSetup: sp.InstallScript.EndsWithSetup,
						Cap: InstallCapability{
							CanInstall:    true,
							Method:        "script",
							MethodLabel:   "官方安装脚本",
							Source:        firstNonEmptyStr(sp.InstallScript.Source, extractHostFromCommand(script)),
							Command:       script,
							TerminalLabel: "终端 (bash)",
							URL:           sp.InstallURL,
							URLLabel:      urlLabel,
							Note:          sp.InstallNote,
						},
					}
				}
			}
		}
	}

	// 4. Node.js package managers (bun -> pnpm -> npm) for npm-published CLIs.
	if len(sp.NPM) > 0 {
		pkg := sp.NPM[0]
		if pmName, pmBin, ok := findNodePackageManager(env); ok {
			cmd, displayCmd, pathFirst := buildNodeInstallCmd(ctx, pmName, pmBin, pkg, sp.Scripts, env)
			return &freshInstallPlan{
				Kind:      "cmd",
				LockKey:   pmName,
				Cmd:       cmd,
				PathFirst: pathFirst,
				Cap: InstallCapability{
					CanInstall:    true,
					Method:        pmName,
					MethodLabel:   pmName,
					Source:        "npmjs.org",
					Command:       displayCmd,
					TerminalLabel: terminalLabelForOS(env.goos, false),
					URL:           sp.InstallURL,
					URLLabel:      urlLabel,
					Note:          sp.InstallNote,
				},
			}
		}
	}

	// 5. OS package managers (Homebrew on Unix, WinGet on Windows).
	if env.goos != "windows" && len(sp.Brew) > 0 {
		if brewBin, ok := env.lookTool("brew"); ok {
			pkg := sp.Brew[0]
			args := []string{brewBin, "install", pkg}
			display := "brew install " + pkg
			if sp.BrewCask {
				args = []string{brewBin, "install", "--cask", pkg}
				display = "brew install --cask " + pkg
			}
			return &freshInstallPlan{
				Kind:    "cmd",
				LockKey: "brew",
				Cmd:     args,
				Cap: InstallCapability{
					CanInstall:    true,
					Method:        "brew",
					MethodLabel:   "Homebrew",
					Source:        "Homebrew",
					Command:       display,
					TerminalLabel: "终端",
					URL:           sp.InstallURL,
					URLLabel:      urlLabel,
					Note:          sp.InstallNote,
				},
			}
		}
	}
	if env.goos == "windows" && len(sp.WinGet) > 0 {
		if wingetBin, ok := env.lookTool("winget"); ok {
			pkgID := sp.WinGet[0]
			return &freshInstallPlan{
				Kind:    "cmd",
				LockKey: "winget",
				Cmd: []string{
					wingetBin, "install", "--id", pkgID, "--exact",
					"--accept-package-agreements", "--accept-source-agreements", "--disable-interactivity",
				},
				Cap: InstallCapability{
					CanInstall:    true,
					Method:        "winget",
					MethodLabel:   "WinGet",
					Source:        "WinGet",
					Command:       "winget install --id " + pkgID + " --exact",
					TerminalLabel: "PowerShell",
					URL:           sp.InstallURL,
					URLLabel:      urlLabel,
					Note:          sp.InstallNote,
				},
			}
		}
	}

	// 6. Cannot auto-install right now: identify whether a specific prerequisite is missing
	//    or whether this tool is manual-download only.
	if len(sp.NPM) > 0 {
		npmWord := "npm"
		if env.goos == "windows" {
			npmWord = "npm.cmd"
		}
		fallbackCmd := fmt.Sprintf("%s install -g %s", npmWord, sp.NPM[0])
		if copyCmd != "" {
			fallbackCmd = copyCmd
		}
		term := copyTerm
		if term == "" {
			term = terminalLabelForOS(env.goos, false)
		}
		note := sp.InstallNote
		if note == "" {
			note = "需先安装 Node.js（含 npm），安装后可点击「重新检测」或一键安装"
		}
		return &freshInstallPlan{
			Kind: "manual",
			Cap: InstallCapability{
				CanInstall:    false,
				Method:        "manual",
				MethodLabel:   "缺少 Node.js",
				Source:        "npmjs.org",
				Command:       fallbackCmd,
				TerminalLabel: term,
				URL:           sp.InstallURL,
				URLLabel:      urlLabel,
				MissingPrereq: "Node.js",
				PrereqURL:     "https://nodejs.org",
				Note:          note,
			},
		}
	}

	if sp.PyPI != "" && sp.InstallScript == nil {
		return &freshInstallPlan{
			Kind: "manual",
			Cap: InstallCapability{
				CanInstall:    false,
				Method:        "manual",
				MethodLabel:   "缺少 uv",
				Source:        "pypi.org",
				Command:       "uv tool install " + sp.PyPI,
				TerminalLabel: terminalLabelForOS(env.goos, false),
				URL:           sp.InstallURL,
				URLLabel:      urlLabel,
				MissingPrereq: "uv",
				PrereqURL:     "https://docs.astral.sh/uv/getting-started/installation/",
				Note:          firstNonEmptyStr(sp.InstallNote, "需先安装 Python 工具管理器 uv（或 pipx），安装后即可一键安装"),
			},
		}
	}

	if sp.InstallScript != nil {
		if env.goos == "windows" && strings.TrimSpace(sp.InstallScript.Windows) != "" {
			return &freshInstallPlan{
				Kind: "manual",
				Cap: InstallCapability{
					CanInstall:    false,
					Method:        "manual",
					MethodLabel:   "缺少 PowerShell",
					Source:        sp.InstallScript.Source,
					Command:       sp.InstallScript.Windows,
					TerminalLabel: "PowerShell",
					URL:           sp.InstallURL,
					URLLabel:      urlLabel,
					MissingPrereq: "PowerShell",
					PrereqURL:     "https://learn.microsoft.com/powershell/scripting/install/installing-powershell-on-windows",
					Note:          "未检测到 PowerShell，请安装 PowerShell 后重试或打开官方下载页",
				},
			}
		}
		if env.goos != "windows" && strings.TrimSpace(sp.InstallScript.Unix) != "" {
			return &freshInstallPlan{
				Kind: "manual",
				Cap: InstallCapability{
					CanInstall:    false,
					Method:        "manual",
					MethodLabel:   "缺少 bash / curl",
					Source:        sp.InstallScript.Source,
					Command:       sp.InstallScript.Unix,
					TerminalLabel: "终端 (bash)",
					URL:           sp.InstallURL,
					URLLabel:      urlLabel,
					MissingPrereq: "bash / curl",
					Note:          "当前环境缺少 bash 或 curl，无法执行官方安装脚本",
				},
			}
		}
	}

	// Pure manual install (e.g. external plugins with prose-only installHint).
	note := strings.TrimSpace(sp.InstallNote)
	manualCmd := ""
	manualTerm := ""
	if hint := strings.TrimSpace(sp.InstallHint); hint != "" {
		if looksLikeShellCommand(hint) {
			manualCmd = hint
			manualTerm = terminalLabelForOS(env.goos, false)
		} else if note == "" {
			note = hint
		}
	}
	return &freshInstallPlan{
		Kind: "manual",
		Cap: InstallCapability{
			CanInstall:    false,
			Method:        "manual",
			MethodLabel:   "手动安装",
			Command:       manualCmd,
			TerminalLabel: manualTerm,
			URL:           sp.InstallURL,
			URLLabel:      urlLabel,
			Note:          note,
		},
	}
}

func nativeSupportsOS(sp Spec, goos, goarch string) bool {
	if sp.NativeSupportsOS != nil {
		return sp.NativeSupportsOS(goos, goarch)
	}
	return true
}

func preferredCopyCommand(sp Spec, env installEnv) (cmd string, terminal string) {
	if sp.InstallScript != nil {
		if env.goos == "windows" {
			if s := strings.TrimSpace(sp.InstallScript.Windows); s != "" {
				return s, "PowerShell"
			}
		} else {
			if s := strings.TrimSpace(sp.InstallScript.Unix); s != "" {
				return s, "终端 (bash)"
			}
		}
	}
	if len(sp.NPM) > 0 {
		npmWord := "npm"
		if env.goos == "windows" {
			npmWord = "npm.cmd"
		}
		return fmt.Sprintf("%s install -g %s", npmWord, sp.NPM[0]), terminalLabelForOS(env.goos, false)
	}
	if sp.PyPI != "" {
		return "uv tool install " + sp.PyPI, terminalLabelForOS(env.goos, false)
	}
	if env.goos != "windows" && len(sp.Brew) > 0 {
		if sp.BrewCask {
			return "brew install --cask " + sp.Brew[0], "终端"
		}
		return "brew install " + sp.Brew[0], "终端"
	}
	if env.goos == "windows" && len(sp.WinGet) > 0 {
		return "winget install --id " + sp.WinGet[0] + " --exact", "PowerShell"
	}
	return "", ""
}

func terminalLabelForOS(goos string, isBash bool) string {
	if goos == "windows" {
		return "PowerShell"
	}
	if isBash {
		return "终端 (bash)"
	}
	return "终端"
}

func findPowerShellBin(look func(string) (string, bool)) (string, bool) {
	for _, name := range []string{"powershell.exe", "powershell", "pwsh.exe", "pwsh"} {
		if p, ok := look(name); ok && p != "" {
			return p, true
		}
	}
	return "", false
}

func findUnixShellForScript(look func(string) (string, bool)) (string, bool) {
	if _, hasCurl := look("curl"); !hasCurl {
		return "", false
	}
	if bash, ok := look("bash"); ok && bash != "" {
		return bash, true
	}
	if sh, ok := look("sh"); ok && sh != "" {
		return sh, true
	}
	return "", false
}

func findNodePackageManager(env installEnv) (name, bin string, ok bool) {
	for _, cand := range []string{"bun", "pnpm", "npm"} {
		if p, found := env.lookTool(cand); found && p != "" {
			return cand, p, true
		}
	}
	return "", "", false
}

func buildNodeInstallCmd(ctx context.Context, pmName, pmBin, pkg string, scripts bool, env installEnv) (cmd []string, display string, pathFirst string) {
	pathFirst = filepath.Dir(pmBin)
	displayBin := pmName
	if env.goos == "windows" && (strings.EqualFold(filepath.Ext(pmBin), ".cmd") || pmName == "npm") {
		displayBin = pmName + ".cmd"
	}
	switch pmName {
	case "bun":
		cmd = []string{pmBin, "add", "-g"}
		disp := []string{displayBin, "add", "-g"}
		if scripts {
			cmd = append(cmd, "--trust")
			disp = append(disp, "--trust")
		}
		cmd = append(cmd, pkg)
		disp = append(disp, pkg)
		return cmd, strings.Join(disp, " "), pathFirst
	case "pnpm":
		cmd = []string{pmBin, "add", "-g"}
		disp := []string{displayBin, "add", "-g"}
		if scripts {
			cmd = append(cmd, "--allow-build="+pkg)
			disp = append(disp, "--allow-build="+pkg)
		}
		cmd = append(cmd, pkg)
		disp = append(disp, pkg)
		return cmd, strings.Join(disp, " "), pathFirst
	default:
		cmd = []string{pmBin, "install", "-g"}
		disp := []string{displayBin, "install", "-g"}
		if scripts && env.npmAllowScr != nil {
			sctx, cancel := context.WithTimeout(ctx, 4*time.Second)
			allow := env.npmAllowScr(sctx, pmBin, pathFirst)
			cancel()
			if allow {
				cmd = append(cmd, "--allow-scripts="+pkg)
				disp = append(disp, "--allow-scripts="+pkg)
			}
		}
		cmd = append(cmd, pkg)
		disp = append(disp, pkg)
		return cmd, strings.Join(disp, " "), pathFirst
	}
}

// looksLikeShellCommand reports whether s looks like an executable terminal command
// rather than a natural-language sentence (such as Chinese installation instructions).
func looksLikeShellCommand(s string) bool {
	s = strings.TrimSpace(s)
	if s == "" || strings.ContainsAny(s, "\r\n") {
		return false
	}
	for _, r := range s {
		if unicode.Is(unicode.Han, r) {
			return false
		}
	}
	first, _, _ := strings.Cut(s, " ")
	first = strings.ToLower(strings.TrimSpace(first))
	switch first {
	case "curl", "wget", "irm", "iwr", "powershell", "pwsh",
		"npm", "npm.cmd", "pnpm", "pnpm.cmd", "bun", "yarn", "npx",
		"brew", "winget", "scoop", "choco", "uv", "pipx", "pip", "pip3",
		"cargo", "go", "sh", "bash":
		return true
	default:
		return false
	}
}

func extractHostFromCommand(cmd string) string {
	idx := strings.Index(cmd, "https://")
	if idx < 0 {
		idx = strings.Index(cmd, "http://")
	}
	if idx < 0 {
		return ""
	}
	rest := cmd[idx:]
	if end := strings.IndexAny(rest, " \t'\"|&;)"); end > 0 {
		rest = rest[:end]
	}
	if u, err := url.Parse(rest); err == nil && u.Hostname() != "" {
		return u.Hostname()
	}
	return ""
}

func firstNonEmptyStr(vals ...string) string {
	for _, v := range vals {
		if s := strings.TrimSpace(v); s != "" {
			return s
		}
	}
	return ""
}

// ---- Install execution helpers ----

func buildInstallEnv(pathFirst string) []string {
	env := prependPathEnv(os.Environ(), pathFirst)
	env = netproxy.ApplyProxyEnv(env, "https://downloads.claude.ai")
	return append(env,
		"NONINTERACTIVE=1",
		"CODEX_NON_INTERACTIVE=1",
		"CI=1",
		"HOMEBREW_NO_ENV_HINTS=1",
		"HOMEBREW_NO_AUTO_UPDATE=1",
		"NO_COLOR=1",
	)
}

var installSetupTailWait = 4 * time.Second

func (m *Manager) executeFreshInstall(ctx context.Context, sp Spec, plan *freshInstallPlan, report func(step string, pct int)) ([]byte, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	switch plan.Kind {
	case "native":
		if plan.NativeFn == nil {
			return nil, errors.New("未配置原生安装器")
		}
		return nil, plan.NativeFn(ctx, m.downloadClient, report)

	case "cmd":
		if len(plan.Cmd) == 0 {
			return nil, errors.New("安装命令为空")
		}
		report("正在运行 "+filepath.Base(plan.Cmd[0])+"…", 0)
		env := buildInstallEnv(plan.PathFirst)
		return m.runCmdFn(ctx, plan.Cmd, env)

	case "script", "powershell":
		return m.runInstallerScript(ctx, sp, plan, report)

	default:
		return nil, errors.New("当前工具不支持自动安装，请按页面指引手动安装")
	}
}

func (m *Manager) runInstallerScript(ctx context.Context, sp Spec, plan *freshInstallPlan, report func(step string, pct int)) ([]byte, error) {
	if m.runScriptFn != nil {
		return m.runScriptFn(ctx, plan.Kind, plan.Cmd[0], plan.Script, plan.EndsWithSetup, buildInstallEnv(plan.PathFirst))
	}
	env := buildInstallEnv(plan.PathFirst)
	var cmd *exec.Cmd
	if plan.Kind == "powershell" {
		report("正在运行 PowerShell 官方安装脚本…", 0)
		// Pass script via stdin rather than `-Command <script>` so Windows Defender does not
		// flag `irm <url> | iex` on the command line (same mitigation as Magpie).
		cmd = procutil.CommandContextTree(ctx, plan.Cmd[0], "-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", "-")
		psBody := "$OutputEncoding = [Console]::OutputEncoding = [System.Text.Encoding]::UTF8;\n" + plan.Script + "\n"
		cmd.Stdin = strings.NewReader(psBody)
	} else {
		report("正在运行官方安装脚本…", 0)
		cmd = procutil.CommandContextTree(ctx, plan.Cmd[0], "-c", plan.Script)
		cmd.Stdin = nil
	}
	if home, err := os.UserHomeDir(); err == nil && home != "" {
		cmd.Dir = home
	}
	cmd.Env = env

	if !plan.EndsWithSetup {
		return cmd.CombinedOutput()
	}

	// Installers like Devin run an interactive `setup` command at the end.
	// Start them in their own process tree and stop the trailing interactive setup once the binary lands.
	var out bytes.Buffer
	cmd.Stdout = &out
	cmd.Stderr = &out
	if err := cmd.Start(); err != nil {
		return nil, err
	}

	done := make(chan error, 1)
	go func() {
		done <- cmd.Wait()
	}()

	tick := time.NewTicker(time.Second)
	defer tick.Stop()
	var tailTimer <-chan time.Time
	killedForInstalled := false

	for {
		select {
		case err := <-done:
			if killedForInstalled {
				return out.Bytes(), nil
			}
			return out.Bytes(), err
		case <-ctx.Done():
			<-done
			return out.Bytes(), ctx.Err()
		case <-tailTimer:
			killedForInstalled = true
			_ = procutil.KillProcessTree(cmd)
			<-done
			return out.Bytes(), nil
		case <-tick.C:
			if tailTimer != nil {
				continue
			}
			runtime.HydrateProcessPATH(true)
			if bin, ok := m.resolveBinFn(sp); ok && strings.TrimSpace(bin) != "" {
				report("安装包已就位，正在收尾…", 90)
				tailTimer = time.After(installSetupTailWait)
			}
		}
	}
}

// ---- Native Claude Code installer (mirrors Anthropic official install.sh / install.ps1) ----

var (
	claudeReleasesBase = "https://downloads.claude.ai/claude-code-releases"
	claudeVersionRe    = regexp.MustCompile(`^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$`)
	claudeSHA256Re     = regexp.MustCompile(`^[0-9a-f]{64}$`)
	claudeRunInstallFn = defaultRunClaudeInstallBinary
)

func claudeReleasePlatform(goos, goarch string, musl bool) (string, error) {
	arch := map[string]string{"amd64": "x64", "arm64": "arm64"}[goarch]
	if arch == "" {
		return "", fmt.Errorf("Claude Code 暂不支持 %s/%s 架构", goos, goarch)
	}
	switch goos {
	case "darwin":
		return "darwin-" + arch, nil
	case "linux":
		if musl {
			return "linux-" + arch + "-musl", nil
		}
		return "linux-" + arch, nil
	case "windows":
		return "win32-" + arch, nil
	default:
		return "", fmt.Errorf("Claude Code 暂不支持 %s 系统", goos)
	}
}

func isLinuxMusl() bool {
	if goruntime.GOOS != "linux" {
		return false
	}
	matches, _ := filepath.Glob("/lib/ld-musl-*.so*")
	if len(matches) > 0 {
		return true
	}
	matches2, _ := filepath.Glob("/usr/lib/ld-musl-*.so*")
	return len(matches2) > 0
}

func installClaudeNative(ctx context.Context, client *http.Client, report func(step string, pct int)) error {
	if client == nil {
		client = &http.Client{Transport: netproxy.NewTransport()}
	}
	platform, err := claudeReleasePlatform(goruntime.GOOS, goruntime.GOARCH, isLinuxMusl())
	if err != nil {
		return err
	}

	report("获取 Claude Code 最新版本…", 2)
	base := strings.TrimRight(claudeReleasesBase, "/")
	verBytes, err := httpGetSmall(ctx, client, base+"/latest", 256)
	if err != nil {
		return fmt.Errorf("获取最新版本失败：%w", err)
	}
	ver := strings.TrimSpace(string(verBytes))
	if !claudeVersionRe.MatchString(ver) {
		return fmt.Errorf("无法解析 Claude Code 最新版本（响应异常，请检查网络或代理能否访问 downloads.claude.ai）")
	}

	report(fmt.Sprintf("读取 %s 校验清单…", ver), 5)
	manifestBytes, err := httpGetSmall(ctx, client, fmt.Sprintf("%s/%s/manifest.json", base, ver), 1<<20)
	if err != nil {
		return fmt.Errorf("读取版本清单失败：%w", err)
	}
	var manifest struct {
		Platforms map[string]struct {
			Binary   string `json:"binary"`
			Checksum string `json:"checksum"`
			Size     int64  `json:"size"`
		} `json:"platforms"`
	}
	if err := json.Unmarshal(manifestBytes, &manifest); err != nil {
		return fmt.Errorf("解析版本清单失败：%w", err)
	}
	p, ok := manifest.Platforms[platform]
	if !ok {
		return fmt.Errorf("Claude Code %s 暂无 %s 平台的官方安装包", ver, platform)
	}
	if !claudeSHA256Re.MatchString(strings.ToLower(p.Checksum)) {
		return fmt.Errorf("版本清单缺少有效的 SHA-256 校验值")
	}
	if p.Size <= 0 || p.Size > 1<<30 {
		return fmt.Errorf("版本清单文件大小异常")
	}
	binName := p.Binary
	if binName == "" || strings.ContainsAny(binName, `/\`) {
		binName = exeName("claude")
	}
	dlURL := fmt.Sprintf("%s/%s/%s/%s", base, ver, platform, binName)

	tmpDir, err := os.MkdirTemp("", "clowder-claude-install-*")
	if err != nil {
		return fmt.Errorf("创建临时目录失败：%w", err)
	}
	defer os.RemoveAll(tmpDir)
	tmpBin := filepath.Join(tmpDir, exeName("claude"))

	if err := downloadFileWithSHA256(ctx, client, dlURL, tmpBin, p.Size, strings.ToLower(p.Checksum), func(done, total int64) {
		pct := 5
		if total > 0 {
			pct = 5 + int(done*80/total)
			if pct > 85 {
				pct = 85
			}
			report(fmt.Sprintf("下载中 %d%% (%s / %s)", int(done*100/total), formatMB(done), formatMB(total)), pct)
		} else {
			report(fmt.Sprintf("下载中 (%s)…", formatMB(done)), 25)
		}
	}); err != nil {
		return err
	}

	if goruntime.GOOS != "windows" {
		if err := os.Chmod(tmpBin, 0o755); err != nil {
			return fmt.Errorf("设置可执行权限失败：%w", err)
		}
	}

	report("校验完成，正在安装到系统目录…", 90)
	out, err := claudeRunInstallFn(ctx, tmpBin, tmpDir)
	if err != nil {
		tail := lastNonEmptyLines(string(out), 3)
		if tail != "" {
			return fmt.Errorf("官方安装程序执行失败：%s（%s）", err.Error(), tail)
		}
		return fmt.Errorf("官方安装程序执行失败：%w", err)
	}
	return nil
}

func defaultRunClaudeInstallBinary(ctx context.Context, binPath, workDir string) ([]byte, error) {
	cmd := procutil.CommandContextTree(ctx, binPath, "install")
	cmd.Dir = workDir
	cmd.Stdin = nil
	cmd.Env = buildInstallEnv("")
	return cmd.CombinedOutput()
}

// ---- Native Grok Build installer for macOS / Linux (mirrors https://x.ai/cli/install.sh) ----

var grokInstallVersionRe = regexp.MustCompile(`^[0-9]+\.[0-9]+\.[0-9]+(-[A-Za-z0-9._]+)?$`)

const grokMaxBinaryBytes = 512 << 20

func grokReleasePlatform(goos, goarch string) (string, error) {
	var sys, arch string
	switch goos {
	case "darwin":
		sys = "macos"
	case "linux":
		sys = "linux"
	default:
		return "", fmt.Errorf("Grok 原生下载器仅用于 macOS/Linux")
	}
	switch goarch {
	case "amd64":
		arch = "x86_64"
	case "arm64":
		arch = "aarch64"
	default:
		return "", fmt.Errorf("Grok 暂不支持 %s 架构", goarch)
	}
	return sys + "-" + arch, nil
}

func installGrokNative(ctx context.Context, client *http.Client, report func(step string, pct int)) error {
	if client == nil {
		client = &http.Client{Transport: netproxy.NewTransport()}
	}
	platform, err := grokReleasePlatform(goruntime.GOOS, goruntime.GOARCH)
	if err != nil {
		return err
	}
	home, err := os.UserHomeDir()
	if err != nil || home == "" {
		return errors.New("无法确定用户主目录")
	}

	report("获取 Grok 最新版本…", 3)
	var base, ver string
	var lastErr error
	for _, b := range grokReleaseBases {
		b = strings.TrimRight(b, "/")
		raw, gErr := httpGetSmall(ctx, client, b+"/stable", 256)
		if gErr != nil {
			lastErr = gErr
			continue
		}
		v := strings.TrimSpace(strings.SplitN(strings.ReplaceAll(string(raw), "\r", ""), "\n", 2)[0])
		if !grokInstallVersionRe.MatchString(v) {
			lastErr = fmt.Errorf("响应版本格式异常：%q", v)
			continue
		}
		base, ver = b, v
		break
	}
	if ver == "" {
		if lastErr == nil {
			lastErr = errors.New("无可用发布源")
		}
		return fmt.Errorf("获取 Grok 最新版本失败：%w", lastErr)
	}

	grokHome := strings.TrimSpace(os.Getenv("GROK_HOME"))
	if grokHome == "" {
		grokHome = filepath.Join(home, ".grok")
	}
	downloadsDir := filepath.Join(grokHome, "downloads")
	binDir := strings.TrimSpace(os.Getenv("GROK_BIN_DIR"))
	if binDir == "" {
		binDir = filepath.Join(grokHome, "bin")
	}
	if err := os.MkdirAll(downloadsDir, 0o755); err != nil {
		return err
	}
	if err := os.MkdirAll(binDir, 0o755); err != nil {
		return err
	}

	finalBin := filepath.Join(downloadsDir, "grok-"+platform)
	tmpBin := fmt.Sprintf("%s.tmp.%d", finalBin, os.Getpid())
	defer os.Remove(tmpBin)

	artifact := fmt.Sprintf("%s/grok-%s-%s", base, ver, platform)
	dlProgress := func(done, total int64) {
		if total > 0 {
			pct := 5 + int(done*80/total)
			if pct > 85 {
				pct = 85
			}
			report(fmt.Sprintf("下载 Grok %s · %d%% (%s / %s)", ver, int(done*100/total), formatMB(done), formatMB(total)), pct)
		} else {
			report(fmt.Sprintf("下载 Grok %s (%s)…", ver, formatMB(done)), 35)
		}
	}
	if err := downloadGrokArtifact(ctx, client, artifact+".gz", tmpBin, true, dlProgress); err != nil {
		if ctx.Err() != nil {
			return fmt.Errorf("下载 Grok %s 失败：%w", ver, err)
		}
		if err2 := downloadGrokArtifact(ctx, client, artifact, tmpBin, false, dlProgress); err2 != nil {
			return fmt.Errorf("下载 Grok %s 失败：%w", ver, err2)
		}
	}
	if err := os.Chmod(tmpBin, 0o755); err != nil {
		return err
	}

	report("验证下载文件…", 88)
	vctx, cancel := context.WithTimeout(ctx, 20*time.Second)
	vcmd := procutil.CommandContextTree(vctx, tmpBin, "--version")
	vErr := vcmd.Run()
	cancel()
	if vErr != nil {
		return fmt.Errorf("下载的 Grok %s 无法在当前环境运行：%w", ver, vErr)
	}

	if err := os.Rename(tmpBin, finalBin); err != nil {
		return err
	}

	target := finalBin
	if filepath.Dir(binDir) == filepath.Dir(downloadsDir) {
		target = filepath.Join("..", filepath.Base(downloadsDir), filepath.Base(finalBin))
	}
	for _, name := range []string{"grok", "agent"} {
		link := filepath.Join(binDir, name)
		_ = os.Remove(link)
		if err := os.Symlink(target, link); err != nil {
			if copyErr := copyExecutableFile(finalBin, link); copyErr != nil {
				return fmt.Errorf("写入 %s 失败：%w", link, copyErr)
			}
		}
	}
	ensureGrokInstallerConfig(filepath.Join(grokHome, "config.toml"))
	return nil
}

func downloadGrokArtifact(ctx context.Context, client *http.Client, dlURL, destPath string, gzipped bool, onProgress func(done, total int64)) error {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, dlURL, nil)
	if err != nil {
		return err
	}
	req.Header.Set("User-Agent", "clowder-ai")
	resp, err := client.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return fmt.Errorf("%s 返回 %s", dlURL, resp.Status)
	}

	total := resp.ContentLength
	pr := &countingReader{r: resp.Body, total: total, onProgress: onProgress}
	var src io.Reader = pr
	if gzipped {
		zr, err := gzip.NewReader(pr)
		if err != nil {
			return err
		}
		defer zr.Close()
		src = zr
	}

	f, err := os.OpenFile(destPath, os.O_CREATE|os.O_TRUNC|os.O_WRONLY, 0o755)
	if err != nil {
		return err
	}
	n, err := io.Copy(f, io.LimitReader(src, grokMaxBinaryBytes+1))
	if cerr := f.Close(); err == nil {
		err = cerr
	}
	if err != nil {
		return err
	}
	if n == 0 {
		return errors.New("下载文件为空")
	}
	if n > grokMaxBinaryBytes {
		return errors.New("下载文件超过安全大小限制")
	}
	return nil
}

func ensureGrokInstallerConfig(path string) {
	b, err := os.ReadFile(path)
	switch {
	case errors.Is(err, os.ErrNotExist):
		_ = os.WriteFile(path, []byte("[cli]\ninstaller = \"internal\"\n"), 0o644)
	case err == nil && !regexp.MustCompile(`(?m)^\[cli\]`).Match(b):
		if f, err := os.OpenFile(path, os.O_APPEND|os.O_WRONLY, 0o644); err == nil {
			_, _ = f.WriteString("\n[cli]\ninstaller = \"internal\"\n")
			_ = f.Close()
		}
	}
}

func copyExecutableFile(src, dst string) error {
	in, err := os.Open(src)
	if err != nil {
		return err
	}
	defer in.Close()
	out, err := os.OpenFile(dst, os.O_CREATE|os.O_TRUNC|os.O_WRONLY, 0o755)
	if err != nil {
		return err
	}
	if _, err := io.Copy(out, in); err != nil {
		_ = out.Close()
		return err
	}
	return out.Close()
}

// ---- HTTP download & progress helpers ----

func httpGetSmall(ctx context.Context, client *http.Client, endpoint string, limit int64) ([]byte, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, endpoint, nil)
	if err != nil {
		return nil, err
	}
	req.Header.Set("User-Agent", "clowder-ai")
	resp, err := client.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("%s 返回 %s", endpoint, resp.Status)
	}
	b, err := io.ReadAll(io.LimitReader(resp.Body, limit+1))
	if err != nil {
		return nil, err
	}
	if int64(len(b)) > limit {
		return nil, fmt.Errorf("%s 响应超过预期大小", endpoint)
	}
	return b, nil
}

func downloadFileWithSHA256(ctx context.Context, client *http.Client, endpoint, dest string, expectedSize int64, expectedSHA256 string, onProgress func(done, total int64)) error {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, endpoint, nil)
	if err != nil {
		return err
	}
	req.Header.Set("User-Agent", "clowder-ai")
	resp, err := client.Do(req)
	if err != nil {
		return fmt.Errorf("下载请求失败：%w", err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return fmt.Errorf("下载失败：%s", resp.Status)
	}

	limit := expectedSize
	if limit <= 0 {
		limit = 512 << 20
		if resp.ContentLength > limit {
			return fmt.Errorf("download exceeds %d bytes", limit)
		}
	}
	out, err := os.OpenFile(dest, os.O_CREATE|os.O_TRUNC|os.O_WRONLY, 0o755)
	if err != nil {
		return err
	}
	h := sha256.New()
	total := expectedSize
	if total <= 0 && resp.ContentLength > 0 {
		total = resp.ContentLength
	}
	pr := &countingReader{r: resp.Body, total: total, onProgress: onProgress}
	n, err := io.Copy(io.MultiWriter(out, h), io.LimitReader(pr, limit+1))
	if cerr := out.Close(); err == nil {
		err = cerr
	}
	if err != nil {
		return fmt.Errorf("下载中断：%w", err)
	}
	if expectedSize <= 0 && n > limit {
		return fmt.Errorf("download exceeds %d bytes", limit)
	}
	if expectedSize > 0 && n != expectedSize {
		return fmt.Errorf("下载文件不完整（已收到 %d 字节，预期 %d 字节）", n, expectedSize)
	}
	if expectedSHA256 != "" {
		got := hex.EncodeToString(h.Sum(nil))
		if !strings.EqualFold(got, expectedSHA256) {
			return errors.New("安装包 SHA-256 校验未通过，已中止安装")
		}
	}
	return nil
}

type countingReader struct {
	r          io.Reader
	total      int64
	done       int64
	lastEmitAt time.Time
	onProgress func(done, total int64)
}

func (c *countingReader) Read(p []byte) (int, error) {
	n, err := c.r.Read(p)
	if n > 0 {
		c.done += int64(n)
		if c.onProgress != nil {
			now := time.Now()
			if c.lastEmitAt.IsZero() || now.Sub(c.lastEmitAt) >= 220*time.Millisecond || (c.total > 0 && c.done >= c.total) {
				c.lastEmitAt = now
				c.onProgress(c.done, c.total)
			}
		}
	}
	return n, err
}

func formatMB(b int64) string {
	mb := float64(b) / (1024 * 1024)
	if mb < 10 {
		return fmt.Sprintf("%.1f MB", mb)
	}
	return fmt.Sprintf("%.0f MB", mb)
}
