package opener

import (
	"errors"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
)

func TestValidateURL(t *testing.T) {
	for _, target := range []string{"https://example.org/a%20b?x=1&y=2#top", "http://127.0.0.1:8080/", "mailto:hi@example.org", "tel:+8612345"} {
		got, err := ValidateURL(" " + target + " ")
		if err != nil || got != target {
			t.Errorf("ValidateURL(%q) = %q, %v", target, got, err)
		}
	}
	for _, raw := range []string{
		"", "https:///missing-host", "http://:8080", "mailto:", "tel:",
		"javascript:alert(1)", "file:///tmp/a", "data:text/html,hi", "ms-settings:notifications",
		"https://example.org/\x00", "https://example.org/\n", "tel:1\t2",
		"https://example.org/" + strings.Repeat("x", 4096),
	} {
		if err := OpenURL(raw, URLOptions{}); err == nil {
			t.Errorf("accepted %q", raw)
		}
	}
	if err := OpenURL("https://example.org/", URLOptions{BrowserID: "unregistered"}); !errors.Is(err, errors.ErrUnsupported) {
		t.Errorf("unavailable browser: %v", err)
	}
}

func TestFileSafety(t *testing.T) {
	dir := t.TempDir()
	for _, name := range []string{"run.exe", "setup.BAT", "script.ps1", "bad.cmd", "Foo.app", "launch.command", "install.msi", "bad.reg"} {
		file := filepath.Join(dir, name)
		if err := os.WriteFile(file, nil, 0600); err != nil {
			t.Fatal(err)
		}
		if err := OpenFile(file); !errors.Is(err, os.ErrPermission) {
			t.Errorf("%s: %v", name, err)
		}
	}
	for _, name := range []string{"DESIGN.md", "shot.png", "report.pdf", "demo.mp4", "main.go"} {
		if IsBlockedDefaultOpenExt(name) {
			t.Errorf("blocked %q", name)
		}
	}
	for _, action := range []func(string) error{OpenFile, RevealPath} {
		for _, path := range []string{"", ".", "relative.txt", dir + "\x00ignored"} {
			if err := action(path); err == nil {
				t.Errorf("accepted path %q", path)
			}
		}
		if err := action(filepath.Join(dir, "missing.txt")); !errors.Is(err, os.ErrNotExist) {
			t.Errorf("missing file: %v", err)
		}
	}
}

func TestPOSIXCommands(t *testing.T) {
	const file = "/home/我的文档/a b,#.pdf"
	const address = "https://example.org/?q=x&y=2#top"
	for _, tc := range []struct{ got, want []string }{
		{openCommand("darwin", file).Args, []string{"open", file}},
		{openCommand("darwin", address).Args, []string{"open", address}},
		{revealCommand("darwin", file, false).Args, []string{"open", "-R", file}},
		{openCommand("linux", address).Args, []string{"xdg-open", address}},
		{openCommand("linux", file).Args, []string{"xdg-open", file}},
		{revealCommand("linux", file, false).Args, []string{"xdg-open", "/home/我的文档"}},
		{revealCommand("linux", "/home/我的文档", true).Args, []string{"xdg-open", "/home/我的文档"}},
	} {
		if !slices.Equal(tc.got, tc.want) {
			t.Errorf("got %q, want %q", tc.got, tc.want)
		}
	}
	args := showItemsArgs(file)
	if !slices.Contains(args, "org.freedesktop.FileManager1.ShowItems") || !slices.Contains(args, "['file:///home/%E6%88%91%E7%9A%84%E6%96%87%E6%A1%A3/a%20b,%23.pdf']") {
		t.Errorf("unexpected D-Bus arguments: %q", args)
	}
}
