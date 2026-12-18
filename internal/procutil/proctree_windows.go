//go:build windows

package procutil

import (
	"errors"
	"os"
	"os/exec"
	"strconv"
)

// ConfigureProcessTree prepares cmd so the whole process tree can be terminated
// on Windows without flashing console windows.
func ConfigureProcessTree(cmd *exec.Cmd) {
	HideWindow(cmd)
}

// KillProcessTree terminates cmd and all of its descendants. taskkill /T /F is
// used while the parent is still alive so descendants cannot escape by reparenting.
func KillProcessTree(cmd *exec.Cmd) error {
	if cmd == nil || cmd.Process == nil {
		return nil
	}
	pid := cmd.Process.Pid
	if pid <= 0 {
		return nil
	}
	tk := Command("taskkill", "/T", "/F", "/PID", strconv.Itoa(pid))
	tkErr := tk.Run()
	killErr := cmd.Process.Kill()
	if errors.Is(killErr, os.ErrProcessDone) {
		killErr = nil
	}
	if killErr != nil {
		return killErr
	}
	return tkErr
}
