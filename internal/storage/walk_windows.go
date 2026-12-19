//go:build windows

package storage

import (
	"os"
	"path/filepath"
	"strings"
	"syscall"

	"golang.org/x/sys/windows"
)

func link(fi os.FileInfo) bool {
	return fi.Sys().(*syscall.Win32FileAttributeData).FileAttributes&windows.FILE_ATTRIBUTE_REPARSE_POINT != 0
}

func device(p string, _ os.FileInfo) string           { return strings.ToUpper(filepath.VolumeName(p)) }
func duplicate(_ os.FileInfo, _ map[uint64]bool) bool { return false }
func volume(p string) (Volume, error) {
	v := Volume{Name: filepath.VolumeName(p)}
	root, err := windows.UTF16PtrFromString(v.Name + "\\")
	if err != nil {
		return v, err
	}
	err = windows.GetDiskFreeSpaceEx(root, &v.Free, &v.Total, nil)
	return v, err
}
