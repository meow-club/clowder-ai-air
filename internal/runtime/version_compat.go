package runtime

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"regexp"
	goruntime "runtime"
	"strconv"
	"strings"
	"sync"

	"github.com/meow-club/clowder-ai-air/internal/procutil"
)

// Harness compatibility states exposed on DetectedHarness.CompatStatus.
const (
	CompatStatusCompatible   = "compatible"
	CompatStatusOutdated     = "outdated"
	CompatStatusIncompatible = "incompatible"
	CompatStatusUnknown      = "unknown"
)

var (
	compatANSIRe    = regexp.MustCompile(`\x1b\[[0-9;?]*[ -/]*[@-~]`)
	compatVersionRe = regexp.MustCompile(`(?:^|[^\w.])v?(\d+\.\d+(?:\.\d+)*(?:-[0-9A-Za-z][0-9A-Za-z.-]*)?)`)

	noopBrowserOnce sync.Once
	noopBrowserDir  string
	noopBrowserPath string
)

// ParseVersion extracts the first semver-like token (without leading "v") from command output.
func ParseVersion(out string) string {
	clean := compatANSIRe.ReplaceAllString(out, " ")
	if m := compatVersionRe.FindStringSubmatch(clean); m != nil {
		return strings.TrimRight(m[1], ".-")
	}
	return ""
}

// CompareVersion compares two semver-like strings, returning -1, 0, or 1.
func CompareVersion(a, b string) int {
	a = strings.TrimPrefix(strings.TrimSpace(a), "v")
	b = strings.TrimPrefix(strings.TrimSpace(b), "v")
	if a == b {
		return 0
	}
	if a == "" {
		return -1
	}
	if b == "" {
		return 1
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
			if p > q {
				return 1
			}
			return -1
		}
	}
	switch {
	case apre == bpre:
		return 0
	case apre == "":
		return 1
	case bpre == "":
		return -1
	default:
		return comparePrerelease(apre, bpre)
	}
}

func comparePrerelease(a, b string) int {
	x, y := strings.Split(a, "."), strings.Split(b, ".")
	for i := 0; i < len(x) && i < len(y); i++ {
		p, e1 := strconv.Atoi(x[i])
		q, e2 := strconv.Atoi(y[i])
		switch {
		case e1 == nil && e2 == nil:
			if p != q {
				if p > q {
					return 1
				}
				return -1
			}
		case x[i] != y[i]:
			if x[i] > y[i] {
				return 1
			}
			return -1
		}
	}
	switch {
	case len(x) > len(y):
		return 1
	case len(x) < len(y):
		return -1
	default:
		return 0
	}
}

// VersionNewer reports whether version a is strictly newer than version b.
func VersionNewer(a, b string) bool {
	a = strings.TrimPrefix(strings.TrimSpace(a), "v")
	b = strings.TrimPrefix(strings.TrimSpace(b), "v")
	if a == "" || b == "" || a == b {
		return false
	}
	return CompareVersion(a, b) > 0
}

// VersionBelow reports whether current is strictly older than minVer.
// Empty current or minVer always returns false so unknown versions are never treated as outdated.
func VersionBelow(current, minVer string) bool {
	c := ParseVersion(current)
	m := ParseVersion(minVer)
	if c == "" || m == "" {
		return false
	}
	return CompareVersion(c, m) < 0
}

// NPMPackageVersion reads the version field from the enclosing package.json when realPath
// resides inside a node_modules/<pkg>/ directory or is a sibling npm bin shim.
func NPMPackageVersion(realPath string, pkgs []string) string {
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

// ShimNamesPackage reports whether a small wrapper script (<= 64 KiB) references
// node_modules/<pkg>/. It stats first so large native binaries (e.g. 300-400 MB) are never read.
func ShimNamesPackage(bin, pkg string) bool {
	st, err := os.Stat(bin)
	if err != nil || st.IsDir() || st.Size() > 64<<10 {
		return false
	}
	b, err := os.ReadFile(bin)
	if err != nil {
		return false
	}
	return strings.Contains(strings.ToLower(strings.ReplaceAll(string(b), `\`, "/")), strings.ToLower("node_modules/"+pkg+"/"))
}

func findNodeModulesForShim(realPath, pkg string) string {
	// Resolve symlinks first so global shims pointing into node_modules match the direct check.
	if resolved, err := filepath.EvalSymlinks(realPath); err == nil && resolved != "" {
		slash := filepath.ToSlash(resolved)
		mark := "/node_modules/" + pkg + "/"
		if i := strings.Index(slash, mark); i >= 0 {
			return filepath.FromSlash(slash[:i] + "/node_modules")
		}
	}
	// For wrapper shims (.cmd / shell scripts), check with a 64 KiB stat cap so custom binaries
	// or huge native executables (codex.exe / claude.exe) are never read into memory.
	if !ShimNamesPackage(realPath, pkg) {
		return ""
	}
	dir := filepath.Dir(realPath)
	candidates := []string{
		filepath.Join(dir, "node_modules"),
		filepath.Join(filepath.Dir(dir), "lib", "node_modules"),
		filepath.Join(filepath.Dir(dir), "node_modules"),
	}
	for _, cand := range candidates {
		if st, err := os.Stat(filepath.Join(cand, filepath.FromSlash(pkg), "package.json")); err == nil && !st.IsDir() {
			return cand
		}
	}
	return ""
}

// IsCoreRPCMethodNotFound reports whether a direct JSON-RPC error returned by a core
// handshake/model-list method indicates -32601 / Method not found (never called on raw stderr).
func IsCoreRPCMethodNotFound(errMsg string) bool {
	lower := strings.ToLower(strings.TrimSpace(errMsg))
	return strings.Contains(lower, "-32601") || strings.Contains(lower, "method not found")
}

// IsProtocolIncompatibleError reports whether raw stderr/RPC error text explicitly proves
// that a CLI binary lacks a required subcommand or flag.
// Network errors, timeouts, 401/auth failures, and generic unrelated method-not-found errors
// MUST return false.
func IsProtocolIncompatibleError(raw string) bool {
	lower := strings.ToLower(strings.TrimSpace(raw))
	if lower == "" {
		return false
	}
	markers := []string{
		`unknown command "app-server"`,
		`unknown command 'app-server'`,
		`unknown command app-server`,
		`unknown option '--input-format'`,
		`unknown option "--input-format"`,
		`unknown option --input-format`,
		`unknown option '--output-format'`,
		`unknown option "--output-format"`,
		`unknown flag: --input-format`,
		`unknown flag: --output-format`,
		`unexpected argument '--stdio'`,
		`unexpected argument "--stdio"`,
		`unexpected argument --stdio`,
		`unknown command "acp"`,
		`unknown command 'acp'`,
		`unknown command acp`,
	}
	for _, m := range markers {
		if strings.Contains(lower, m) {
			return true
		}
	}
	return false
}

// ensureNoopBrowserShim lazily creates a single tiny noop browser script per process.
// Unlike createBrowserInterceptShim (used for interactive login), this never copies
// clowder.exe and never pops up a browser window.
func ensureNoopBrowserShim() (string, string) {
	noopBrowserOnce.Do(func() {
		dir, err := os.MkdirTemp("", "clowder-noop-browser-*")
		if err != nil {
			return
		}
		if goruntime.GOOS == "windows" {
			shim := filepath.Join(dir, "clowder-noop-browser.cmd")
			if err := os.WriteFile(shim, []byte("@echo off\r\nexit /b 0\r\n"), 0o700); err != nil {
				_ = procutil.RemoveAll(dir)
				return
			}
			noopBrowserDir = dir
			noopBrowserPath = shim
			return
		}
		script := []byte("#!/bin/sh\nexit 0\n")
		shim := filepath.Join(dir, "clowder-noop-browser")
		if err := os.WriteFile(shim, script, 0o700); err != nil {
			_ = procutil.RemoveAll(dir)
			return
		}
		if err := os.WriteFile(filepath.Join(dir, "open"), script, 0o700); err != nil {
			_ = procutil.RemoveAll(dir)
			return
		}
		if err := os.WriteFile(filepath.Join(dir, "xdg-open"), script, 0o700); err != nil {
			_ = procutil.RemoveAll(dir)
			return
		}
		noopBrowserDir = dir
		noopBrowserPath = shim
	})
	return noopBrowserDir, noopBrowserPath
}

// NonInteractiveProbeEnv returns os.Environ() hardened against accidental browser OAuth popups
// and interactive terminal prompts.
func NonInteractiveProbeEnv() []string {
	return ApplyNonInteractiveProbeEnv(os.Environ())
}

// ApplyNonInteractiveProbeEnv injects BROWSER=<noop>, NO_BROWSER=1, CI=1, TERM=dumb, NO_COLOR=1
// (and prepends the noop open/xdg-open dir to PATH on Unix) onto a copy of baseEnv.
func ApplyNonInteractiveProbeEnv(baseEnv []string) []string {
	noopDir, noopPath := ensureNoopBrowserShim()
	out := make([]string, 0, len(baseEnv)+6)
	overrides := map[string]bool{
		"BROWSER":    true,
		"NO_BROWSER": true,
		"CI":         true,
		"TERM":       true,
		"NO_COLOR":   true,
	}
	for _, kv := range baseEnv {
		k, _, ok := strings.Cut(kv, "=")
		if ok && overrides[strings.ToUpper(k)] {
			continue
		}
		out = append(out, kv)
	}
	if noopPath != "" {
		out = append(out, "BROWSER="+noopPath)
	}
	out = append(out, "NO_BROWSER=1", "CI=1", "TERM=dumb", "NO_COLOR=1")
	if goruntime.GOOS != "windows" && noopDir != "" {
		out = prependDirOnPath(out, noopDir)
	}
	return out
}

func prependDirOnPath(env []string, dir string) []string {
	if dir == "" {
		return env
	}
	for i, kv := range env {
		k, v, ok := strings.Cut(kv, "=")
		if ok && strings.EqualFold(k, "PATH") {
			if strings.HasPrefix(v, dir+string(os.PathListSeparator)) || v == dir {
				return env
			}
			env[i] = k + "=" + dir + string(os.PathListSeparator) + v
			return env
		}
	}
	return append(env, "PATH="+dir)
}

type probeErrorSink struct {
	mu  sync.Mutex
	err string
}

type probeErrorSinkKey struct{}

func withProbeErrorSink(ctx context.Context) (context.Context, *probeErrorSink) {
	sink := &probeErrorSink{}
	return context.WithValue(ctx, probeErrorSinkKey{}, sink), sink
}

func recordProbeError(ctx context.Context, msg string) {
	if ctx == nil || strings.TrimSpace(msg) == "" {
		return
	}
	sink, ok := ctx.Value(probeErrorSinkKey{}).(*probeErrorSink)
	if !ok || sink == nil {
		return
	}
	sink.mu.Lock()
	if sink.err == "" || (!IsProtocolIncompatibleError(sink.err) && IsProtocolIncompatibleError(msg)) {
		sink.err = strings.TrimSpace(msg)
	}
	sink.mu.Unlock()
}

func (s *probeErrorSink) get() string {
	if s == nil {
		return ""
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.err
}
