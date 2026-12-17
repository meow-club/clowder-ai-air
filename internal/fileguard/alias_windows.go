package fileguard

import (
	"golang.org/x/sys/windows"
	"strings"
)

// GetLongPathName expands DOS aliases without treating an arbitrary symlink
// target as an allowed lexical path. EvalSymlinks still runs independently.
func expandShortName(p string) string {
	if !strings.Contains(p, "~") {
		return p
	}
	src, err := windows.UTF16PtrFromString(p)
	if err != nil {
		return p
	}
	buf := make([]uint16, windows.MAX_PATH)
	n, err := windows.GetLongPathName(src, &buf[0], uint32(len(buf)))
	if err == nil && n > uint32(len(buf)) && n <= 32768 {
		buf = make([]uint16, n)
		n, err = windows.GetLongPathName(src, &buf[0], uint32(len(buf)))
	}
	if err != nil || n == 0 || n >= uint32(len(buf)) {
		return p
	}
	return windows.UTF16ToString(buf[:n])
}
