package fileguard

import (
	"errors"
	"io"
	"os"
	"path/filepath"
	"testing"
)

func TestSensitivePath(t *testing.T) {
	cases := []struct {
		path string
		want bool
	}{
		{".env", true},
		{"/repo/.env.local", true},
		{`C:\repo\.env.production`, true},
		{"/repo/prod.env", true},
		{"/repo/server.key", true},
		{"/repo/certs/cert.pem", true},
		{`C:\repo\keys\id_rsa`, true},
		{"/repo/id_rsa.pub", true},
		{"/repo/id_ed25519", true},
		{"/repo/.ssh/config", true},
		{"/repo/.git/config", true},
		{"/repo/session.token", true},
		{"/repo/accounts.json", true},
		{"/repo/secrets/db.txt", true},
		{"/repo/secrets.json", true},
		{"/repo/.secrets", true},
		{"/repo/server.key:$DATA", true},
		{"/repo/README.md", false},
		{"/repo/main.go", false},
		{"/repo/.gitignore", false},
		{"/repo/environment.go", false},
		{"/repo/config.example.json", false},
		{"/repo/my.key.txt", false},
		{"/repo/account.json", false},
		{"/repo/secret_notes.md", false},
		{`C:\repo\docs\环境.md`, false},
	}
	for _, tc := range cases {
		tc := tc
		t.Run(tc.path, func(t *testing.T) {
			if got := Sensitive(tc.path); got != tc.want {
				t.Fatalf("Sensitive(%q) = %v, want %v", tc.path, got, tc.want)
			}
		})
	}
}

func TestGuardPath(t *testing.T) {
	parent := t.TempDir()
	root := filepath.Join(parent, "root")
	if err := os.MkdirAll(filepath.Join(root, "nested"), 0o755); err != nil {
		t.Fatal(err)
	}
	normal := filepath.Join(root, "file.txt")
	if err := os.WriteFile(normal, []byte("hello"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, "nested", "child.txt"), []byte("child"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, ".env"), []byte("SECRET=1"), 0o644); err != nil {
		t.Fatal(err)
	}
	outside := filepath.Join(parent, "outside.txt")
	if err := os.WriteFile(outside, []byte("outside"), 0o644); err != nil {
		t.Fatal(err)
	}

	rootEval, err := filepath.EvalSymlinks(root)
	if err != nil {
		t.Fatal(err)
	}
	normalEval, err := filepath.EvalSymlinks(normal)
	if err != nil {
		t.Fatal(err)
	}

	got, err := Resolve(root, "file.txt")
	if err != nil {
		t.Fatalf("Resolve relative file: %v", err)
	}
	if got != normalEval {
		t.Fatalf("Resolve relative file = %q, want %q", got, normalEval)
	}

	got, err = Resolve(root, normal)
	if err != nil {
		t.Fatalf("Resolve absolute file: %v", err)
	}
	if got != normalEval {
		t.Fatalf("Resolve absolute file = %q, want %q", got, normalEval)
	}

	got, err = Resolve(root, filepath.Join("nested", "..", "file.txt"))
	if err != nil {
		t.Fatalf("Resolve clean traversal: %v", err)
	}
	if got != normalEval {
		t.Fatalf("Resolve clean traversal = %q, want %q", got, normalEval)
	}

	got, err = Resolve(root, ".")
	if err != nil {
		t.Fatalf("Resolve root dir: %v", err)
	}
	if got != rootEval {
		t.Fatalf("Resolve root dir = %q, want %q", got, rootEval)
	}

	got, err = Resolve(root, "nested")
	if err != nil {
		t.Fatalf("Resolve nested dir: %v", err)
	}
	nestedEval, err := filepath.EvalSymlinks(filepath.Join(root, "nested"))
	if err != nil {
		t.Fatal(err)
	}
	if got != nestedEval {
		t.Fatalf("Resolve nested dir = %q, want %q", got, nestedEval)
	}

	if _, err := Resolve(root, outside); !errors.Is(err, os.ErrPermission) {
		t.Fatalf("Resolve outside absolute err = %v, want os.ErrPermission", err)
	}
	if _, err := Resolve(root, filepath.Join("..", "outside.txt")); !errors.Is(err, os.ErrPermission) {
		t.Fatalf("Resolve traversal err = %v, want os.ErrPermission", err)
	}
	if _, err := Resolve(root, ".env"); !errors.Is(err, os.ErrPermission) {
		t.Fatalf("Resolve sensitive err = %v, want os.ErrPermission", err)
	}
	if _, err := Resolve(root, ".env.missing"); !errors.Is(err, os.ErrPermission) {
		t.Fatalf("Resolve missing sensitive err = %v, want os.ErrPermission", err)
	}
	if _, err := Resolve(root, "missing.txt"); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("Resolve missing err = %v, want os.ErrNotExist", err)
	}
	if _, err := Resolve(root, ""); !errors.Is(err, os.ErrInvalid) {
		t.Fatalf("Resolve empty err = %v, want os.ErrInvalid", err)
	}
	if _, err := Resolve(root, "file.txt\x00"); !errors.Is(err, os.ErrInvalid) {
		t.Fatalf("Resolve NUL err = %v, want os.ErrInvalid", err)
	}

	t.Run("symlink escape", func(t *testing.T) {
		link := filepath.Join(root, "escape-link")
		if err := os.Symlink(outside, link); err != nil {
			t.Skipf("symlink unavailable: %v", err)
		}
		if _, err := Resolve(root, "escape-link"); !errors.Is(err, os.ErrPermission) {
			t.Fatalf("Resolve escaping symlink err = %v, want os.ErrPermission", err)
		}
	})

	t.Run("symlink to sensitive", func(t *testing.T) {
		link := filepath.Join(root, "env-link")
		if err := os.Symlink(filepath.Join(root, ".env"), link); err != nil {
			t.Skipf("symlink unavailable: %v", err)
		}
		if _, err := Resolve(root, "env-link"); !errors.Is(err, os.ErrPermission) {
			t.Fatalf("Resolve sensitive symlink err = %v, want os.ErrPermission", err)
		}
	})

	t.Run("symlink inside root", func(t *testing.T) {
		link := filepath.Join(root, "inside-link")
		if err := os.Symlink(normal, link); err != nil {
			t.Skipf("symlink unavailable: %v", err)
		}
		got, err := Resolve(root, "inside-link")
		if err != nil {
			t.Fatalf("Resolve inside symlink: %v", err)
		}
		if got != normalEval {
			t.Fatalf("Resolve inside symlink = %q, want %q", got, normalEval)
		}
	})

	t.Run("dangling symlink", func(t *testing.T) {
		link := filepath.Join(root, "dangling-link")
		if err := os.Symlink(filepath.Join(root, "does-not-exist"), link); err != nil {
			t.Skipf("symlink unavailable: %v", err)
		}
		if _, err := Resolve(root, "dangling-link"); err == nil {
			t.Fatal("Resolve dangling symlink succeeded")
		}
	})

	t.Run("symlinked root alias", func(t *testing.T) {
		rootLink := filepath.Join(parent, "root-link")
		if err := os.Symlink(root, rootLink); err != nil {
			t.Skipf("symlink unavailable: %v", err)
		}
		got, err := Resolve(rootLink, "file.txt")
		if err != nil {
			t.Fatalf("Resolve via root symlink: %v", err)
		}
		if got != normalEval {
			t.Fatalf("Resolve via root symlink = %q, want %q", got, normalEval)
		}
		got, err = Resolve(rootLink, normal)
		if err != nil {
			t.Fatalf("Resolve canonical path under symlinked root: %v", err)
		}
		if got != normalEval {
			t.Fatalf("Resolve canonical path under symlinked root = %q, want %q", got, normalEval)
		}
	})
}

func TestOpenGuardedFile(t *testing.T) {
	parent := t.TempDir()
	root := filepath.Join(parent, "root")
	if err := os.MkdirAll(filepath.Join(root, "nested"), 0o755); err != nil {
		t.Fatal(err)
	}
	normal := filepath.Join(root, "file.txt")
	if err := os.WriteFile(normal, []byte("hello"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, ".env"), []byte("SECRET=1"), 0o644); err != nil {
		t.Fatal(err)
	}
	outside := filepath.Join(parent, "outside.txt")
	if err := os.WriteFile(outside, []byte("outside"), 0o644); err != nil {
		t.Fatal(err)
	}

	f, err := Open(root, "file.txt")
	if err != nil {
		t.Fatalf("Open regular: %v", err)
	}
	data, readErr := io.ReadAll(f)
	closeErr := f.Close()
	if readErr != nil {
		t.Fatalf("read opened file: %v", readErr)
	}
	if closeErr != nil {
		t.Fatalf("close opened file: %v", closeErr)
	}
	if string(data) != "hello" {
		t.Fatalf("opened file content = %q, want hello", data)
	}

	f, err = Open(root, normal)
	if err != nil {
		t.Fatalf("Open absolute regular: %v", err)
	}
	_ = f.Close()

	for _, name := range []string{"nested", "."} {
		_, err := Open(root, name)
		if err == nil {
			t.Fatalf("Open(%q) succeeded for directory", name)
		}
		if !errors.Is(err, os.ErrPermission) || !errors.Is(err, errGuardedNotRegular) {
			t.Fatalf("Open(%q) err = %v, want permission + not-regular", name, err)
		}
	}

	if _, err := Open(root, ".env"); !errors.Is(err, os.ErrPermission) {
		t.Fatalf("Open sensitive err = %v, want os.ErrPermission", err)
	}
	if _, err := Open(root, outside); !errors.Is(err, os.ErrPermission) {
		t.Fatalf("Open outside err = %v, want os.ErrPermission", err)
	}
	if _, err := Open(root, "missing.txt"); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("Open missing err = %v, want os.ErrNotExist", err)
	}

	t.Run("symlink escape", func(t *testing.T) {
		link := filepath.Join(root, "escape-link")
		if err := os.Symlink(outside, link); err != nil {
			t.Skipf("symlink unavailable: %v", err)
		}
		if _, err := Open(root, "escape-link"); !errors.Is(err, os.ErrPermission) {
			t.Fatalf("Open escaping symlink err = %v, want os.ErrPermission", err)
		}
	})

	t.Run("symlink inside root", func(t *testing.T) {
		link := filepath.Join(root, "inside-link")
		if err := os.Symlink(normal, link); err != nil {
			t.Skipf("symlink unavailable: %v", err)
		}
		f, err := Open(root, "inside-link")
		if err != nil {
			t.Fatalf("Open inside symlink: %v", err)
		}
		_ = f.Close()
	})

	t.Run("size ceiling", func(t *testing.T) {
		large := filepath.Join(root, "large.bin")
		if err := os.WriteFile(large, nil, 0o644); err != nil {
			t.Fatal(err)
		}
		if err := os.Truncate(large, maxGuardedFileBytes+1); err != nil {
			t.Skipf("truncate unavailable: %v", err)
		}
		_, err := Open(root, "large.bin")
		if !errors.Is(err, errGuardedTooLarge) {
			t.Fatalf("Open large err = %v, want errGuardedTooLarge", err)
		}
	})
}

func TestSecurityManagedDirectoryLinks(t *testing.T) {
	for _, suffix := range []string{".attachments", ".works", ".visuals"} {
		root := filepath.Join(t.TempDir(), "air.db"+suffix)
		if err := os.Symlink(t.TempDir(), root); err != nil {
			t.Fatal(err)
		}
		if _, err := ManagedDir(root, "topic"); !errors.Is(err, os.ErrPermission) {
			t.Fatalf("root link %s: %v", suffix, err)
		}
		parent := t.TempDir()
		if err := os.Symlink(t.TempDir(), filepath.Join(parent, "topic")); err != nil {
			t.Fatal(err)
		}
		if _, err := ManagedDir(parent, "topic"); !errors.Is(err, os.ErrPermission) {
			t.Fatalf("topic link %s: %v", suffix, err)
		}
	}
}
