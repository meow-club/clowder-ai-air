package updater

import (
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/procutil"
)

const (
	retiredDirName = ".clowder-old"
	retiredSlots   = 64
)

func retiredDirForApp(appPath string) string {
	return filepath.Join(filepath.Dir(appPath), retiredDirName)
}

// RetireMacAppBundle moves an existing macOS .app bundle into a sibling `.clowder-old/<slot>`
// directory on the same volume instead of deleting it immediately. On macOS, deleting a
// running app bundle's binary causes syspolicyd to reject child processes spawned by that
// running instance (breaking in-flight agents and `open -n` during hot handover).
func RetireMacAppBundle(appPath string) (string, error) {
	RemoveRetiredMacApps(appPath)
	dir := retiredDirForApp(appPath)
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return "", err
	}
	dst := pickRetiredSlot(dir)
	if err := os.Rename(appPath, dst); err != nil {
		return "", err
	}
	return dst, nil
}

func pickRetiredSlot(dir string) string {
	for n := range retiredSlots {
		p := filepath.Join(dir, strconv.Itoa(n))
		if _, err := os.Lstat(p); errors.Is(err, os.ErrNotExist) {
			return p
		}
	}
	return filepath.Join(dir, fmt.Sprintf("%d-%d", os.Getpid(), time.Now().UnixNano()))
}

// RetireWindowsBinary moves an existing Windows binary (which may still be executing)
// into a fresh, non-colliding slot under a sibling `.clowder-old/` directory on the same
// volume. Unlike a fixed `<exe>.old` path, multiple consecutive updates before restart
// never collide with a still-locked previous generation, and any unlocked older slots
// (including legacy `<exe>.old` files) are opportunistically swept away.
func RetireWindowsBinary(targetPath string) (string, error) {
	CleanRetiredWindowsFiles(filepath.Dir(targetPath), filepath.Base(targetPath))
	dst, err := retireWindowsBinary(targetPath)
	if err != nil {
		return "", replaceFailureError(targetPath, err, nil)
	}
	return dst, nil
}

func retireWindowsBinary(targetPath string) (string, error) {
	dir := filepath.Dir(targetPath)
	base := filepath.Base(targetPath)
	retireDir := filepath.Join(dir, retiredDirName)
	if err := os.MkdirAll(retireDir, 0o755); err != nil {
		return "", err
	}
	dst := pickRetiredFileSlot(retireDir, base)
	if err := procutil.RenameWithRetry(targetPath, dst); err != nil {
		_ = os.Remove(retireDir) // succeeds only when empty
		return "", err
	}
	return dst, nil
}

func pickRetiredFileSlot(retireDir, base string) string {
	for n := range retiredSlots {
		p := filepath.Join(retireDir, fmt.Sprintf("%s.%d.old", base, n))
		if _, err := os.Lstat(p); errors.Is(err, os.ErrNotExist) {
			return p
		}
	}
	return filepath.Join(retireDir, fmt.Sprintf("%s.%d-%d.old", base, os.Getpid(), time.Now().UnixNano()))
}

// CleanRetiredWindowsFiles best-effort removes unlocked retired binaries from
// `<dir>/.clowder-old/` as well as legacy `<dir>/<name>.old` files left by older
// updaters. Locked files (still held by running processes) are silently skipped,
// and `.clowder-old/` is removed once empty.
func CleanRetiredWindowsFiles(dir string, legacyNames ...string) {
	if strings.TrimSpace(dir) == "" {
		return
	}
	for _, name := range legacyNames {
		name = strings.TrimSpace(name)
		if name != "" {
			_ = os.Remove(filepath.Join(dir, name+".old"))
		}
	}
	// Also sweep any legacy *.exe.old directly in dir when no explicit names were passed.
	if len(legacyNames) == 0 {
		if entries, err := os.ReadDir(dir); err == nil {
			for _, e := range entries {
				if !e.IsDir() && strings.HasSuffix(strings.ToLower(e.Name()), ".exe.old") {
					_ = os.Remove(filepath.Join(dir, e.Name()))
				}
			}
		}
	}
	retireDir := filepath.Join(dir, retiredDirName)
	entries, err := os.ReadDir(retireDir)
	if err != nil {
		return
	}
	for _, e := range entries {
		if e.IsDir() {
			continue
		}
		_ = os.Remove(filepath.Join(retireDir, e.Name()))
	}
	_ = os.Remove(retireDir) // succeeds only when empty
}

// RemoveRetiredMacApps removes any bundles in `.clowder-old/` next to appPath that no
// process is currently executing from, and removes `.clowder-old/` once empty.
func RemoveRetiredMacApps(appPath string) {
	if runtime.GOOS != "darwin" || appPath == "" {
		return
	}
	dir := retiredDirForApp(appPath)
	entries, err := os.ReadDir(dir)
	if err != nil {
		return
	}
	for _, e := range entries {
		if !e.IsDir() {
			continue
		}
		p := filepath.Join(dir, e.Name())
		if !macAppBundleInUse(p) {
			_ = os.RemoveAll(p)
		}
	}
	_ = os.Remove(dir) // succeeds only when empty
}

// macAppBundleInUse reports whether any live process has an executable open inside
// bundle/Contents/MacOS. Conservative on lsof errors (returns true so we never delete
// an active bundle).
var macAppBundleInUse = func(bundlePath string) bool {
	macosDir := filepath.Join(bundlePath, "Contents", "MacOS")
	entries, err := os.ReadDir(macosDir)
	if errors.Is(err, os.ErrNotExist) {
		return false
	}
	if err != nil {
		return true
	}
	args := []string{"-F", "p", "--"}
	for _, e := range entries {
		if e.Type().IsRegular() {
			args = append(args, filepath.Join(macosDir, e.Name()))
		}
	}
	if len(args) == 3 {
		return false
	}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	out, err := exec.CommandContext(ctx, "/usr/sbin/lsof", args...).Output()
	// lsof exits 1 with empty stdout when no process has any of the files open.
	var exitErr *exec.ExitError
	return ctx.Err() != nil || !errors.As(err, &exitErr) || exitErr.ExitCode() != 1 || len(out) != 0
}

// LaunchDesktopBeside starts a second instance of the installed desktop app beside
// the currently running one so it can take over the listening socket via hot handover.
func LaunchDesktopBeside(install *DesktopInstall, extraArgs ...string) error {
	if install == nil {
		return errors.New("desktop install target is nil")
	}
	switch install.Kind {
	case DesktopKindMacApp:
		args := []string{"-n", "-a", install.Path}
		if len(extraArgs) > 0 {
			args = append(args, "--args")
			args = append(args, extraArgs...)
		}
		return exec.Command("open", args...).Start()
	case DesktopKindLinuxBin:
		cmd := exec.Command(install.Path, extraArgs...)
		cmd.Stdin = nil
		cmd.Stdout = nil
		cmd.Stderr = nil
		if err := cmd.Start(); err != nil {
			return err
		}
		_ = cmd.Process.Release()
		return nil
	default:
		return errors.New("launching desktop beside running instance is unsupported on this platform")
	}
}
