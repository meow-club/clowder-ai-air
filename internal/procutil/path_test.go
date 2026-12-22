package procutil

import "testing"

func TestPathHelpersCrossPlatform(t *testing.T) {
	if !samePathForOS(`C:\Users\CPCli\repo`, `c:/users/cpcli/repo/`, "windows") {
		t.Fatal("expected Windows paths with different drive/letter case and slashes to match")
	}
	if samePathForOS(`/Users/Alice/repo`, `/Users/alice/repo`, "darwin") {
		t.Fatal("expected darwin paths to remain case-sensitive")
	}

	if !hasPathPrefixForOS(`c:\users\cpcli\repo\sub\file.go`, `C:\Users\CPCli\repo`, "windows") {
		t.Fatal("expected Windows subpath with lowercase drive to match root prefix")
	}
	if hasPathPrefixForOS(`C:\Users\CPCli\repo2`, `C:\Users\CPCli\repo`, "windows") {
		t.Fatal("expected sibling directory not to match root prefix")
	}
	if !hasPathPrefixForOS(`C:\foo`, `C:\`, "windows") {
		t.Fatal("expected Windows drive root prefix to match child")
	}
	if !hasPathPrefixForOS(`/tmp/repo/a`, `/tmp/repo`, "linux") {
		t.Fatal("expected linux subpath to match root prefix")
	}
	if hasPathPrefixForOS(`/tmp/repo2`, `/tmp/repo`, "linux") {
		t.Fatal("expected linux sibling directory not to match root prefix")
	}
}

func TestIsUNCOrDevicePath(t *testing.T) {
	t.Parallel()
	blocked := []string{
		`\\192.0.2.1\share`,
		`  \\192.0.2.1\share  `,
		`//192.0.2.1/share`,
		`/\192.0.2.1/share`,
		`\/192.0.2.1\share`,
		`\\?\C:\Windows`,
		`\\?\UNC\192.0.2.1\share`,
		`\\.\pipe\foo`,
		`\\.\PhysicalDrive0`,
		`\??\C:\Windows`,
		`\??\UNC\192.0.2.1\share`,
		`/??/C:/Windows`,
		`\??/C:/Windows`,
		`/??\C:\Windows`,
		`\??`,
		`file://192.0.2.1/share`,
		`FILE://192.0.2.1/share`,
		`file://attacker.example/share/x`,
		`file:////192.0.2.1/share`,
		`file://\\192.0.2.1\share`,
		`file:///\\192.0.2.1\share`,
		`file:///\192.0.2.1/share`,
		`file://localhost/\\192.0.2.1\share`,
		`file://localhost/\??\C:\Windows`,
		`file:///??/C:/Windows`,
		`file:///%5c%5c192.0.2.1%5cshare`,
		`file://192.0.2.1\share`,
	}
	for _, raw := range blocked {
		if !IsUNCOrDevicePath(raw) {
			t.Errorf("IsUNCOrDevicePath(%q) = false, want true", raw)
		}
	}

	allowed := []string{
		"",
		"   ",
		"/",
		"/Users/alice/repo",
		"/tmp/worktree",
		`C:\Users\alice\repo`,
		`C:/Users/alice/repo`,
		"~/repo",
		`~\repo`,
		"relative/path",
		"./local",
		"../sibling",
		"file:///Users/alice/repo/DESIGN.md#L35-L37",
		"file://localhost/Users/alice/repo/AGENTS.md#L8",
		"file:///C:/Users/alice/repo/DESIGN.md#L10-L20",
		"file:///Users/alice/Obsidian%E7%AC%94%E8%AE%B0/my%20note.md",
	}
	for _, raw := range allowed {
		if IsUNCOrDevicePath(raw) {
			t.Errorf("IsUNCOrDevicePath(%q) = true, want false", raw)
		}
	}
}
