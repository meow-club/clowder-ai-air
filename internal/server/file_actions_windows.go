//go:build windows

package server

import (
	"fmt"
	"os/exec"
	"strings"
	"syscall"

	"golang.org/x/sys/windows"
)

// revealPathWindows invokes explorer.exe with an explicit raw command line so paths
// containing spaces or commas work reliably with Explorer's non-standard `/select,` parser.
func revealPathWindows(absPath string, isDir bool) error {
	safe := strings.ReplaceAll(absPath, `"`, "")
	cmd := exec.Command("explorer.exe")
	if isWindowsDriveRoot(safe) {
		cmd.SysProcAttr = &syscall.SysProcAttr{
			CmdLine: fmt.Sprintf(`explorer.exe "%s"`, safe),
		}
	} else {
		cmd.SysProcAttr = &syscall.SysProcAttr{
			CmdLine: fmt.Sprintf(`explorer.exe /select,"%s"`, safe),
		}
	}
	return cmd.Start()
}

func openExternalURLPlatform(safeURL string) error {
	verbPtr, err := windows.UTF16PtrFromString("open")
	if err != nil {
		return err
	}
	urlPtr, err := windows.UTF16PtrFromString(safeURL)
	if err != nil {
		return err
	}
	return windows.ShellExecute(0, verbPtr, urlPtr, nil, nil, windows.SW_SHOWNORMAL)
}
