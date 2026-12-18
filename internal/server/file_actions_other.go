//go:build !windows

package server

import (
	"errors"
	"os/exec"
	goruntime "runtime"
)

func revealPathWindows(absPath string, isDir bool) error {
	return errors.New("windows explorer unavailable on this platform")
}

func openExternalURLPlatform(safeURL string) error {
	spec := buildOpenURLSpec(goruntime.GOOS, safeURL)
	return exec.Command(spec.Name, spec.Args...).Start()
}
