//go:build windows

package server

import "golang.org/x/sys/windows"

// defaultWorkDownloadsDir resolves the user's real Downloads folder, including
// cases where it has been redirected to another drive or location.
func defaultWorkDownloadsDir() (string, error) {
	return windows.KnownFolderPath(windows.FOLDERID_Downloads, windows.KF_FLAG_DEFAULT)
}
