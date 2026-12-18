//go:build windows

package opener

import (
	"path/filepath"
	"testing"
)

func TestWindowsExplorerPaths(t *testing.T) {
	for raw, want := range map[string]string{
		"C:/":                  `explorer.exe "C:\"`,
		"D:/a b/../我的, 文件.txt": `explorer.exe /select,"D:\我的, 文件.txt"`,
		"//server/share/a b":   `explorer.exe /select,"\\server\share\a b"`,
	} {
		if got := explorerCommandLine(filepath.Clean(raw)); got != want {
			t.Errorf("%q: got %q, want %q", raw, got, want)
		}
	}
	if err := openOS("https://example.org/\x00ignored"); err == nil {
		t.Fatal("ShellExecute accepted embedded NUL")
	}
}
