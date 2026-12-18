//go:build windows

package procutil

import (
	"context"
	"errors"
	"os"
	"os/exec"
	"strconv"
	"syscall"
	"time"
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
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	tk := CommandContext(ctx, "taskkill", "/T", "/F", "/PID", strconv.Itoa(pid))
	tkErr := tk.Run()
	killErr := cmd.Process.Kill()
	if errors.Is(killErr, os.ErrProcessDone) {
		return nil
	}
	// On Windows Go reports EINVAL after Wait releases the handle.
	const taskkillNotFound = 128
	if errors.Is(killErr, syscall.EINVAL) && tk.ProcessState != nil && tk.ProcessState.ExitCode() == taskkillNotFound {
		return nil
	}
	if killErr != nil {
		return killErr
	}
	return tkErr
}
