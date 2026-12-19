package procutil

import (
	"os"
	"path/filepath"
	"testing"
)

func TestHostHomeDirPrefersClowderHostHome(t *testing.T) {
	iso := filepath.Join(t.TempDir(), "isolated")
	host := filepath.Join(t.TempDir(), "real-host")

	t.Setenv("HOME", iso)
	t.Setenv("USERPROFILE", iso)
	t.Setenv(HostHomeEnv, "")
	if got := HostHomeDir(); got != iso {
		t.Fatalf("without %s: got %q, want %q", HostHomeEnv, got, iso)
	}

	t.Setenv(HostHomeEnv, "  "+host+"  ")
	if got := HostHomeDir(); got != host {
		t.Fatalf("with %s: got %q, want %q", HostHomeEnv, got, host)
	}
}

func TestRestoreHostHomeEnvRestoresHomeAndWindowsUserProfile(t *testing.T) {
	iso := filepath.Join(t.TempDir(), "isolated")
	host := filepath.Join(t.TempDir(), "real-host")

	t.Setenv("HOME", iso)
	t.Setenv("USERPROFILE", iso)
	t.Setenv(HostHomeEnv, "")
	if got, ok := restoreHostHomeEnvForOS("darwin"); ok || got != "" {
		t.Fatalf("empty %s should be a no-op, got (%q, %v)", HostHomeEnv, got, ok)
	}
	if os.Getenv("HOME") != iso {
		t.Fatalf("HOME mutated on no-op: got %q", os.Getenv("HOME"))
	}

	t.Setenv(HostHomeEnv, host)
	got, ok := restoreHostHomeEnvForOS("darwin")
	if !ok || got != host {
		t.Fatalf("darwin restore: got (%q, %v), want (%q, true)", got, ok, host)
	}
	if os.Getenv("HOME") != host {
		t.Fatalf("HOME not restored on darwin: got %q, want %q", os.Getenv("HOME"), host)
	}
	if os.Getenv("USERPROFILE") != iso {
		t.Fatalf("USERPROFILE unexpectedly changed on darwin: got %q", os.Getenv("USERPROFILE"))
	}

	t.Setenv("HOME", iso)
	t.Setenv("USERPROFILE", iso)
	got, ok = restoreHostHomeEnvForOS("windows")
	if !ok || got != host {
		t.Fatalf("windows restore: got (%q, %v), want (%q, true)", got, ok, host)
	}
	if os.Getenv("HOME") != host || os.Getenv("USERPROFILE") != host {
		t.Fatalf("windows restore mismatch: HOME=%q USERPROFILE=%q want %q", os.Getenv("HOME"), os.Getenv("USERPROFILE"), host)
	}
}
