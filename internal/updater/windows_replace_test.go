package updater

import (
	"archive/zip"
	"errors"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"syscall"
	"testing"
)

func TestInstallDesktopFromZipWindowsLockRollbackAndRetry(t *testing.T) {
	if runtime.GOOS != "windows" {
		t.Skip("windows-only lock retry test")
	}
	dir := t.TempDir()
	desktop, cli := filepath.Join(dir, "clowder-desktop.exe"), filepath.Join(dir, "clowder.exe")
	for name, content := range map[string]string{"clowder-desktop.exe": "old-desktop", "clowder.exe": "old-cli"} {
		if err := os.WriteFile(filepath.Join(dir, name), []byte(content), 0o755); err != nil {
			t.Fatal(err)
		}
	}
	zipPath := buildDesktopZip(t, "new-desktop", "new-cli")
	inst := &DesktopInstall{Kind: DesktopKindWinDir, Path: desktop, CLIBinPath: cli}
	lock, err := os.Open(cli)
	if err != nil {
		t.Fatal(err)
	}
	err = installDesktopFromZip(zipPath, inst)
	if err == nil || !strings.Contains(err.Error(), "请关闭") || !strings.Contains(err.Error(), "后重试") {
		t.Fatalf("expected gentle close-and-retry hint, got: %v", err)
	}
	var errno syscall.Errno
	if !errors.As(err, &errno) {
		t.Fatalf("expected original syscall error to remain traceable, got: %v", err)
	}
	assertDir(t, dir, map[string]string{"clowder-desktop.exe": "old-desktop", "clowder.exe": "old-cli"})
	if err := lock.Close(); err != nil {
		t.Fatal(err)
	}
	if err := installDesktopFromZip(zipPath, inst); err != nil {
		t.Fatalf("retry after releasing lock failed: %v", err)
	}
	assertDir(t, dir, map[string]string{"clowder-desktop.exe": "new-desktop", "clowder.exe": "new-cli"})
}

func TestNsisUninstallDeletesOnlyWrittenArtifacts(t *testing.T) {
	srcBytes, err := os.ReadFile(filepath.Join("..", "..", "build", "desktop", "windows", "nsis", "project.nsi"))
	if err != nil {
		t.Fatal(err)
	}
	src := string(srcBytes)
	for _, banned := range []string{`RMDir /r`, `$AppData`} {
		if strings.Contains(src, banned) {
			t.Fatalf("uninstall script must not contain %q", banned)
		}
	}
	for _, want := range []string{`Delete "$INSTDIR\${PRODUCT_EXECUTABLE}"`, `Delete "$INSTDIR\clowder.exe"`, `Delete "$SMPROGRAMS\${INFO_PRODUCTNAME}.lnk"`, `Delete "$DESKTOP\${INFO_PRODUCTNAME}.lnk"`, `!insertmacro wails.deleteUninstaller`, `RMDir "$INSTDIR"`} {
		if !strings.Contains(src, want) {
			t.Fatalf("uninstall script missing %q", want)
		}
	}
}

func buildDesktopZip(t *testing.T, desktop, cli string) string {
	t.Helper()
	path := filepath.Join(t.TempDir(), "Clowder-AI_windows_amd64.zip")
	f, err := os.Create(path)
	if err != nil {
		t.Fatal(err)
	}
	zw := zip.NewWriter(f)
	for name, content := range map[string]string{"clowder-desktop.exe": desktop, "clowder.exe": cli} {
		w, err := zw.Create(name)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := w.Write([]byte(content)); err != nil {
			t.Fatal(err)
		}
	}
	if err := errors.Join(zw.Close(), f.Close()); err != nil {
		t.Fatal(err)
	}
	return path
}

func assertDir(t *testing.T, dir string, want map[string]string) {
	t.Helper()
	entries, err := os.ReadDir(dir)
	if err != nil {
		t.Fatal(err)
	}
	if len(entries) != len(want) {
		t.Fatalf("unexpected entries in %s: %v", dir, entries)
	}
	for name, content := range want {
		if got, err := os.ReadFile(filepath.Join(dir, name)); err != nil || string(got) != content {
			t.Fatalf("%s = %q err=%v, want %q", name, got, err, content)
		}
	}
}
