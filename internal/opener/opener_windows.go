//go:build windows

package opener

import (
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"syscall"

	"golang.org/x/sys/windows"
)

func openOS(target string) error {
	verb, err := windows.UTF16PtrFromString("open")
	if err != nil {
		return err
	}
	value, err := windows.UTF16PtrFromString(target)
	if err != nil {
		return err
	}
	return windows.ShellExecute(0, verb, value, nil, nil, windows.SW_SHOWNORMAL)
}

// This fixed system action must never be accepted by OpenURL.
func OpenNotificationSettings() error {
	return openOS("ms-settings:notifications")
}

func isWindowsDriveRoot(path string) bool {
	return len(filepath.VolumeName(path)) == 2 && len(path) == 3 && os.IsPathSeparator(path[2])
}

// Explorer uses a non-standard /select, parser. Quote the path separately
// so commas and spaces stay part of the selected item.
func explorerCommandLine(path string) string {
	if isWindowsDriveRoot(path) {
		return fmt.Sprintf(`explorer.exe "%s"`, path)
	}
	return fmt.Sprintf(`explorer.exe /select,"%s"`, path)
}

func revealOS(path string, _ bool) error {
	cmd := exec.Command("explorer.exe")
	cmd.SysProcAttr = &syscall.SysProcAttr{CmdLine: explorerCommandLine(path)}
	if err := cmd.Start(); err != nil {
		return err
	}
	return cmd.Process.Release()
}
