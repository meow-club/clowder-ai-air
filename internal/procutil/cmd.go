package procutil

import (
	"context"
	"os"
	"os/exec"
	"strings"
)

// Command creates an *exec.Cmd configured via HideWindow so background
// subprocesses never flash console windows on Windows.
func Command(name string, args ...string) *exec.Cmd {
	cmd := exec.Command(name, args...)
	cmd.Env = SafeEnv(os.Environ())
	HideWindow(cmd)
	return cmd
}

// CommandContext creates a context-bound *exec.Cmd configured via HideWindow
// so background subprocesses never flash console windows on Windows.
func CommandContext(ctx context.Context, name string, args ...string) *exec.Cmd {
	cmd := exec.CommandContext(ctx, name, args...)
	cmd.Env = SafeEnv(os.Environ())
	HideWindow(cmd)
	return cmd
}

// allowedInheritedEnv is an explicit allowlist for environment variables
// inherited by child processes. It intentionally excludes credentials/tokens,
// proxy variables (which may contain credentials), and loader/language path or
// startup injection variables such as LD_PRELOAD, DYLD_INSERT_LIBRARIES,
// NODE_OPTIONS, PYTHONPATH, PYTHONSTARTUP, GIT_* and GO*.
var allowedInheritedEnv = map[string]struct{}{
	// Executable resolution and temporary paths.
	"PATH":   {},
	"TMPDIR": {},
	"TEMP":   {},
	"TMP":    {},

	// Minimal user/home configuration needed by CLI runtimes.
	"HOME":            {},
	"USERPROFILE":     {},
	"HOMEDRIVE":       {},
	"HOMEPATH":        {},
	"USER":            {},
	"LOGNAME":         {},
	"APPDATA":         {},
	"LOCALAPPDATA":    {},
	"XDG_CONFIG_HOME": {},
	"XDG_CACHE_HOME":  {},
	"XDG_DATA_HOME":   {},
	"XDG_RUNTIME_DIR": {},

	// OS/system variables (Windows needs these to start processes and find
	// system DLLs).
	"OS":                      {},
	"SYSTEMROOT":              {},
	"SYSTEMDRIVE":             {},
	"WINDIR":                  {},
	"COMSPEC":                 {},
	"PATHEXT":                 {},
	"NUMBER_OF_PROCESSORS":    {},
	"PROCESSOR_ARCHITECTURE":  {},
	"PROCESSOR_IDENTIFIER":    {},
	"PROCESSOR_LEVEL":         {},
	"PROCESSOR_REVISION":      {},
	"PROGRAMDATA":             {},
	"PROGRAMFILES":            {},
	"PROGRAMFILES(X86)":       {},
	"PROGRAMW6432":            {},
	"COMMONPROGRAMDATA":       {},
	"COMMONPROGRAMFILES":      {},
	"COMMONPROGRAMFILES(X86)": {},
	"COMMONPROGRAMW6432":      {},

	// Locale / human language settings.
	"LANG":              {},
	"LANGUAGE":          {},
	"LC_ALL":            {},
	"LC_CTYPE":          {},
	"LC_MESSAGES":       {},
	"LC_NUMERIC":        {},
	"LC_TIME":           {},
	"LC_COLLATE":        {},
	"LC_MONETARY":       {},
	"LC_PAPER":          {},
	"LC_NAME":           {},
	"LC_ADDRESS":        {},
	"LC_TELEPHONE":      {},
	"LC_MEASUREMENT":    {},
	"LC_IDENTIFICATION": {},
}

// SafeEnv returns the subset of env that may be inherited by child processes.
// Matching is case-insensitive so Windows variables such as SystemRoot and
// Path are recognized consistently. The returned slice is always non-nil so
// assigning it to exec.Cmd.Env cannot accidentally fall back to inheriting
// the full parent environment.
func SafeEnv(env []string) []string {
	safe := make([]string, 0, len(env))
	for _, entry := range env {
		if entry == "" || strings.IndexByte(entry, 0) >= 0 {
			continue
		}
		idx := strings.IndexByte(entry, '=')
		if idx <= 0 {
			continue
		}
		key := entry[:idx]
		if _, ok := allowedInheritedEnv[strings.ToUpper(key)]; !ok {
			continue
		}
		safe = append(safe, entry)
	}
	return safe
}
