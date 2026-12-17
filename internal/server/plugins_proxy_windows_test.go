package server

import (
	"os"
	"path/filepath"
	"syscall"
	"testing"
)

// Windows runners often expose the profile directory via its 8.3 name.
func TestPluginGrantsWithShortTempPath(t *testing.T) {
	long := filepath.Join(t.TempDir(), "Runner Profile Directory")
	if err := os.Mkdir(long, 0700); err != nil {
		t.Fatal(err)
	}
	p, err := syscall.UTF16PtrFromString(long)
	if err != nil {
		t.Fatal(err)
	}
	var buf [32768]uint16
	n, err := syscall.GetShortPathName(p, &buf[0], uint32(len(buf)))
	if err != nil || n >= uint32(len(buf)) || n == 0 {
		t.Fatalf("GetShortPathName: %d %v", n, err)
	}
	short := syscall.UTF16ToString(buf[:n])
	if filepath.Base(short) == filepath.Base(long) {
		t.Skip("volume does not generate short names")
	}
	t.Setenv("TMP", short)
	t.Setenv("TEMP", short)
	t.Run("short-root", TestPluginSurfaceAndReadGrants)
}
