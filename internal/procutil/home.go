package procutil

import (
	"os"
	"path/filepath"
	"runtime"
	"strings"
)

// HostHomeEnv is injected by Clowder when an isolated agent runtime (such as
// Antigravity multi-account isolation) redirects HOME to an account profile dir.
const HostHomeEnv = "CLOWDER_HOST_HOME"

// HostHomeDir returns the real host user home directory, preferring
// CLOWDER_HOST_HOME when HOME has been redirected to an isolated profile dir.
func HostHomeDir() string {
	if v := strings.TrimSpace(os.Getenv(HostHomeEnv)); v != "" {
		return filepath.Clean(v)
	}
	home, _ := os.UserHomeDir()
	return home
}

// RestoreHostHomeEnv restores HOME (and USERPROFILE on Windows) to
// CLOWDER_HOST_HOME when Clowder itself is invoked from inside an isolated
// agent process. This keeps os.UserHomeDir, os.UserCacheDir, os.UserConfigDir,
// and child processes spawned by Clowder (such as clowder serve/reload/update)
// anchored to the real host home instead of polluting the isolated profile.
func RestoreHostHomeEnv() (string, bool) {
	return restoreHostHomeEnvForOS(runtime.GOOS)
}

func restoreHostHomeEnvForOS(goos string) (string, bool) {
	host := strings.TrimSpace(os.Getenv(HostHomeEnv))
	if host == "" {
		return "", false
	}
	host = filepath.Clean(host)
	_ = os.Setenv("HOME", host)
	if goos == "windows" {
		_ = os.Setenv("USERPROFILE", host)
	}
	return host, true
}
