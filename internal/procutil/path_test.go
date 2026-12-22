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
		`file://localhost/??/C:/Windows`,
		`file:///??/C:/Windows`,
		`file:///%5c%5c192.0.2.1%5cshare`,
		`file://192.0.2.1\share`,
		`file://C:\\192.0.2.1\share`,
		`file://C:\Users\alice`,
		`file://C://192.0.2.1/share`,
		`file://C:/\\192.0.2.1\share`,
		`file://C:/%5c%5c192.0.2.1%5cshare`,
		`file://C:/??/C:/Windows`,
		`file://C:80/share`,
		`file://1:/share`,
		`file://ab:/share`,
		`file://user@C:/Users/alice`,
		`file://user@localhost/tmp`,
		`file://C:`,
		`file://?/C:/Windows`,
		`file://`,
		`file://localhost//192.0.2.1/share`,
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
		"file://localhost/C:/Users/alice/repo/DESIGN.md#L10-L20",
		"file://C:/Users/alice/repo/DESIGN.md#L10-L20",
		"file://c:/Users/alice/repo/DESIGN.md#L10-L20",
		"FILE://C:/Users/alice/repo",
		"file://C:/",
		"file://C:/Users/RUNNER~1/AppData/Local/Temp/repo",
		"file:///Users/alice/Obsidian%E7%AC%94%E8%AE%B0/my%20note.md",
	}
	for _, raw := range allowed {
		if IsUNCOrDevicePath(raw) {
			t.Errorf("IsUNCOrDevicePath(%q) = true, want false", raw)
		}
	}
}

func TestParseLocalFileURI(t *testing.T) {
	t.Parallel()
	cases := []struct {
		raw      string
		wantPath string
		wantFrag string
	}{
		{
			raw:      "file:///Users/alice/repo/DESIGN.md#L35-L37",
			wantPath: "/Users/alice/repo/DESIGN.md",
			wantFrag: "L35-L37",
		},
		{
			raw:      "file://localhost/Users/alice/repo/AGENTS.md#L8",
			wantPath: "/Users/alice/repo/AGENTS.md",
			wantFrag: "L8",
		},
		{
			raw:      "file:///C:/Users/alice/repo/DESIGN.md#L10-L20",
			wantPath: "C:/Users/alice/repo/DESIGN.md",
			wantFrag: "L10-L20",
		},
		{
			raw:      "file://localhost/C:/Users/alice/repo/DESIGN.md#L10-L20",
			wantPath: "C:/Users/alice/repo/DESIGN.md",
			wantFrag: "L10-L20",
		},
		{
			raw:      "file://C:/Users/alice/repo/DESIGN.md#L10-L20",
			wantPath: "C:/Users/alice/repo/DESIGN.md",
			wantFrag: "L10-L20",
		},
		{
			raw:      "file://c:/Users/alice/My%20Repo/a.txt",
			wantPath: "c:/Users/alice/My Repo/a.txt",
			wantFrag: "",
		},
		{
			raw:      "FILE://D:/",
			wantPath: "D:/",
			wantFrag: "",
		},
	}
	for _, tc := range cases {
		gotPath, gotFrag, ok := ParseLocalFileURI(tc.raw)
		if !ok || gotPath != tc.wantPath || gotFrag != tc.wantFrag {
			t.Errorf("ParseLocalFileURI(%q) = (%q, %q, %v), want (%q, %q, true)",
				tc.raw, gotPath, gotFrag, ok, tc.wantPath, tc.wantFrag)
		}
	}

	rejected := []string{
		"",
		"/Users/alice/repo",
		"https://example.com/a",
		"file://",
		"file://C:",
		"file://192.0.2.1/share",
		"file:////192.0.2.1/share",
		`file:///\\192.0.2.1\share`,
		`file://C:\\192.0.2.1\share`,
		`file://C://192.0.2.1/share`,
		`file://C:/\\192.0.2.1\share`,
		`file://C:/??/C:/Windows`,
		"file://C:80/share",
		"file://user@C:/Users/alice",
		"file://?/C:/Windows",
	}
	for _, raw := range rejected {
		if p, f, ok := ParseLocalFileURI(raw); ok {
			t.Errorf("ParseLocalFileURI(%q) = (%q, %q, true), want ok=false", raw, p, f)
		}
	}
}
