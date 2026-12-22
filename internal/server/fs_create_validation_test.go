package server

import (
	"bytes"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"syscall"
	"testing"
)

func TestParseRelativeFSSegmentsForOS(t *testing.T) {
	t.Parallel()

	t.Run("valid names allowed on all platforms", func(t *testing.T) {
		validCases := []struct {
			raw  string
			want []string
		}{
			{raw: ".env", want: []string{".env"}},
			{raw: ".gitignore", want: []string{".gitignore"}},
			{raw: ".github/workflows/ci.yml", want: []string{".github", "workflows", "ci.yml"}},
			{raw: "a.b.c", want: []string{"a.b.c"}},
			{raw: "README.md", want: []string{"README.md"}},
			{raw: "sub/dir/file.txt", want: []string{"sub", "dir", "file.txt"}},
			{raw: "docs/", want: []string{"docs"}},
			{raw: "hello world.txt", want: []string{"hello world.txt"}},
			{raw: "COM10.txt", want: []string{"COM10.txt"}},
			{raw: "NULL.md", want: []string{"NULL.md"}},
			{raw: "CONSOLE", want: []string{"CONSOLE"}},
			{raw: ".con", want: []string{".con"}},
			{raw: "中文文件 (1).md", want: []string{"中文文件 (1).md"}},
		}
		for _, goos := range []string{"windows", "darwin", "linux"} {
			for _, tc := range validCases {
				got, err := parseRelativeFSSegmentsForOS(tc.raw, goos)
				if err != nil {
					t.Errorf("goos=%s raw=%q unexpected err: %v", goos, tc.raw, err)
					continue
				}
				if !reflect.DeepEqual(got, tc.want) {
					t.Errorf("goos=%s raw=%q got=%v want=%v", goos, tc.raw, got, tc.want)
				}
			}
		}
	})

	t.Run("common invalid inputs rejected on all platforms", func(t *testing.T) {
		commonBad := []string{
			"",
			"   ",
			".",
			"..",
			"../escape.txt",
			"sub/../escape.txt",
			"/abs/path",
			`\abs\path`,
			"/",
			`\`,
			"bad\x00name.txt",
			"sub/bad\x00.txt",
		}
		for _, goos := range []string{"windows", "darwin", "linux"} {
			for _, raw := range commonBad {
				if got, err := parseRelativeFSSegmentsForOS(raw, goos); err == nil {
					t.Errorf("goos=%s raw=%q expected error, got %v", goos, raw, got)
				}
			}
		}
	})

	t.Run("windows rejects Win32 invalid chars, ADS, trailing dot/space, control chars, and reserved device names", func(t *testing.T) {
		winBad := []string{
			// Invalid Win32 characters & ADS colons
			"star*",
			"bad?dir",
			"a|b.txt",
			`a"b.txt`,
			"a<b.txt",
			"a>b.txt",
			"a:b.txt",
			"a:b",
			"file.txt:$DATA",
			"sub/a:b.txt",
			"bad*/child.txt",
			// Drive-rooted or drive-relative
			`C:\escape.txt`,
			"C:/escape.txt",
			"C:escape.txt",
			// Control characters (< 0x20)
			"bad\x01name.txt",
			"bad\x1fname.txt",
			"bad\nname.txt",
			"bad\rname.txt",
			"bad\tname.txt",
			"foo.txt\n",
			// Trailing dot / space on final or intermediate segments
			"x.",
			"x ",
			"trail. ",
			"trail .",
			"x..",
			"...",
			"dir./a.txt",
			"dir /a.txt",
			"sub/x.",
			"sub/x ",
			"x /",
			"docs/ ",
			`dir\ `,
			// Reserved Windows device names (bare, extended, mixed-case, nested)
			"CON",
			"con",
			"PRN",
			"AUX",
			"NUL",
			"COM1",
			"COM9",
			"LPT1",
			"LPT9",
			"CON.txt",
			"nul.a.b",
			"com1.log",
			"LPT9.tar.gz",
			"CON .txt",
			"CON.",
			"sub/CON.txt",
			"CON/a.txt",
			"sub/nul.a.b/file.txt",
		}
		for _, raw := range winBad {
			if got, err := parseRelativeFSSegmentsForOS(raw, "windows"); err == nil {
				t.Errorf("windows raw=%q expected error, got %v", raw, got)
			}
		}
	})

	t.Run("unix preserves existing behavior for Windows-only restrictions", func(t *testing.T) {
		unixAllowed := []struct {
			raw  string
			want []string
		}{
			{raw: "a:b.txt", want: []string{"a:b.txt"}},
			{raw: "CON.txt", want: []string{"CON.txt"}},
			{raw: "NUL", want: []string{"NUL"}},
			{raw: "x.", want: []string{"x."}},
			{raw: "star*", want: []string{"star*"}},
			{raw: "  notes.md  ", want: []string{"notes.md"}},
		}
		for _, goos := range []string{"darwin", "linux"} {
			for _, tc := range unixAllowed {
				got, err := parseRelativeFSSegmentsForOS(tc.raw, goos)
				if err != nil {
					t.Errorf("goos=%s raw=%q unexpected err: %v", goos, tc.raw, err)
					continue
				}
				if !reflect.DeepEqual(got, tc.want) {
					t.Errorf("goos=%s raw=%q got=%v want=%v", goos, tc.raw, got, tc.want)
				}
			}
		}
	})
}

func TestClassifyFSCreateErrorNoPathLeak(t *testing.T) {
	t.Parallel()

	secretPath := filepath.Join("secret-host-root", "nested", "target.txt")
	cases := []struct {
		name       string
		err        error
		isDir      bool
		wantStatus int
	}{
		{
			name:       "already exists file",
			err:        &os.PathError{Op: "open", Path: secretPath, Err: os.ErrExist},
			isDir:      false,
			wantStatus: http.StatusConflict,
		},
		{
			name:       "permission denied",
			err:        &os.PathError{Op: "open", Path: secretPath, Err: os.ErrPermission},
			isDir:      false,
			wantStatus: http.StatusForbidden,
		},
		{
			name:       "EINVAL maps to 400",
			err:        &os.PathError{Op: "open", Path: secretPath, Err: syscall.EINVAL},
			isDir:      false,
			wantStatus: http.StatusBadRequest,
		},
		{
			name:       "ENAMETOOLONG maps to 400",
			err:        &os.PathError{Op: "mkdir", Path: secretPath, Err: syscall.ENAMETOOLONG},
			isDir:      true,
			wantStatus: http.StatusBadRequest,
		},
		{
			name:       "ENOTDIR maps to 400",
			err:        &os.PathError{Op: "mkdir", Path: secretPath, Err: syscall.ENOTDIR},
			isDir:      true,
			wantStatus: http.StatusBadRequest,
		},
		{
			name:       "unknown IO error maps to 500 without leaking host path",
			err:        &os.PathError{Op: "open", Path: secretPath, Err: errors.New("simulated io failure")},
			isDir:      false,
			wantStatus: http.StatusInternalServerError,
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			status, safeErr := classifyFSCreateError(tc.err, tc.isDir)
			if status != tc.wantStatus {
				t.Fatalf("status=%d want %d (err=%v)", status, tc.wantStatus, safeErr)
			}
			if safeErr == nil {
				t.Fatalf("expected non-nil error")
			}
			if strings.Contains(safeErr.Error(), "secret-host-root") || strings.Contains(safeErr.Error(), secretPath) {
				t.Fatalf("error leaked host path: %v", safeErr)
			}
		})
	}
}

func TestHTTPTopicFSCreateErrorSanitization(t *testing.T) {
	t.Parallel()

	root := t.TempDir()
	blocker := filepath.Join(root, "blocker")
	if err := os.WriteFile(blocker, []byte("file"), 0o644); err != nil {
		t.Fatal(err)
	}

	ts, tp, cleanup := setupTopicServerWithRepo(t, root)
	defer cleanup()

	postCreate := func(name string, isDir bool) (int, []byte) {
		t.Helper()
		b, _ := json.Marshal(map[string]any{
			"parentPath": root,
			"name":       name,
			"isDir":      isDir,
		})
		resp, err := http.Post(ts.URL+"/api/v1/topics/"+tp.ID+"/fs/create", "application/json", bytes.NewReader(b))
		if err != nil {
			t.Fatalf("post fs/create: %v", err)
		}
		defer resp.Body.Close()
		body, _ := io.ReadAll(resp.Body)
		return resp.StatusCode, body
	}

	// Creating under an existing regular file should return 400 and never leak root path.
	for _, tc := range []struct {
		name  string
		isDir bool
	}{
		{name: "blocker/child.txt", isDir: false},
		{name: "blocker/subdir", isDir: true},
	} {
		status, body := postCreate(tc.name, tc.isDir)
		if status != http.StatusBadRequest {
			t.Fatalf("name=%q isDir=%v: got status %d want 400 body=%s", tc.name, tc.isDir, status, string(body))
		}
		assertJSONErrorNoPathLeak(t, "fs/create under regular file", body, root, blocker)
	}

	// Invalid inputs return 400 without leaking root path.
	for _, badName := range []string{"", "   ", "../escape.txt", "/abs/file.txt", "nul\x00byte.txt"} {
		status, body := postCreate(badName, false)
		if status != http.StatusBadRequest {
			t.Fatalf("name=%q: got status %d want 400 body=%s", badName, status, string(body))
		}
		assertJSONErrorNoPathLeak(t, "fs/create invalid name", body, root)
	}
}
