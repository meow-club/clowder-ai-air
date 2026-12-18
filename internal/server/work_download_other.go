//go:build !windows

package server

import (
	"errors"
	"os"
	"path/filepath"
)

func defaultWorkDownloadsDir() (string, error) {
	home, err := os.UserHomeDir()
	if err != nil {
		return "", err
	}
	if home == "" {
		return "", errors.New("home directory unavailable")
	}
	return filepath.Join(home, "Downloads"), nil
}
