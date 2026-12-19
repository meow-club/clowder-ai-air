package server

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	goruntime "runtime"
	"strings"
	"testing"

	"github.com/meow-club/clowder-ai-air/internal/engine"
	"github.com/meow-club/clowder-ai-air/internal/opener"
	"github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

func TestParseFileRefSpecCrossPlatform(t *testing.T) {
	tests := []struct {
		name      string
		raw       string
		wantPath  string
		wantStart int
		wantEnd   int
	}{
		{
			name:      "posix file URI with line range",
			raw:       "file:///Users/alice/repo/DESIGN.md#L35-L37",
			wantPath:  filepath.Clean("/Users/alice/repo/DESIGN.md"),
			wantStart: 35,
			wantEnd:   37,
		},
		{
			name:      "file URI with localhost host",
			raw:       "file://localhost/Users/alice/repo/AGENTS.md#L8",
			wantPath:  filepath.Clean("/Users/alice/repo/AGENTS.md"),
			wantStart: 8,
			wantEnd:   0,
		},
		{
			name:      "file URI with percent-encoded UTF-8 and spaces",
			raw:       "file:///Users/alice/Obsidian%E7%AC%94%E8%AE%B0/my%20note.md#L12-L20",
			wantPath:  filepath.Clean("/Users/alice/Obsidian笔记/my note.md"),
			wantStart: 12,
			wantEnd:   20,
		},
		{
			name:      "windows file URI strips leading slash before drive letter",
			raw:       "file:///C:/Users/alice/repo/DESIGN.md#L10-L20",
			wantPath:  filepath.Clean("C:/Users/alice/repo/DESIGN.md"),
			wantStart: 10,
			wantEnd:   20,
		},
		{
			name:      "windows path with line and col keeps drive letter",
			raw:       `C:\Users\alice\repo\main.go:42:7`,
			wantPath:  filepath.Clean(`C:\Users\alice\repo\main.go`),
			wantStart: 42,
			wantEnd:   0,
		},
		{
			name:      "relative path with backslashes",
			raw:       `internal\engine\engine.go:100-120`,
			wantPath:  filepath.Clean("internal/engine/engine.go"),
			wantStart: 100,
			wantEnd:   120,
		},
		{
			name:      "bare filename with colon line",
			raw:       "LeadRoster.tsx:457",
			wantPath:  filepath.Clean("LeadRoster.tsx"),
			wantStart: 457,
			wantEnd:   0,
		},
		{
			name:      "colon L-prefixed single line and range",
			raw:       "web/src/components/LeadRoster.tsx:L457-L460",
			wantPath:  filepath.Clean("web/src/components/LeadRoster.tsx"),
			wantStart: 457,
			wantEnd:   460,
		},
		{
			name:      "colon L-prefixed line with column",
			raw:       "web/src/components/LeadRoster.tsx:L457:12",
			wantPath:  filepath.Clean("web/src/components/LeadRoster.tsx"),
			wantStart: 457,
			wantEnd:   0,
		},
		{
			name:      "hash fragment with line and column suffix",
			raw:       "file:///Users/alice/repo/LeadRoster.tsx#L457C12",
			wantPath:  filepath.Clean("/Users/alice/repo/LeadRoster.tsx"),
			wantStart: 457,
			wantEnd:   0,
		},
		{
			name:      "hash fragment range with column suffixes",
			raw:       "file:///Users/alice/repo/LeadRoster.tsx#L457C1-L460C20",
			wantPath:  filepath.Clean("/Users/alice/repo/LeadRoster.tsx"),
			wantStart: 457,
			wantEnd:   460,
		},
		{
			name:      "hash fragment with colon column",
			raw:       "web/src/components/LeadRoster.tsx#L457:12",
			wantPath:  filepath.Clean("web/src/components/LeadRoster.tsx"),
			wantStart: 457,
			wantEnd:   0,
		},
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			gotPath, gotStart, gotEnd := parseFileRefSpec(tc.raw)
			if gotPath != tc.wantPath || gotStart != tc.wantStart || gotEnd != tc.wantEnd {
				t.Fatalf("parseFileRefSpec(%q) = (%q, %d, %d), want (%q, %d, %d)",
					tc.raw, gotPath, gotStart, gotEnd, tc.wantPath, tc.wantStart, tc.wantEnd)
			}
		})
	}
}

func TestTopicFileRichPreviewAndLocalActionsEndpoints(t *testing.T) {
	tmp := t.TempDir()
	dbPath := filepath.Join(tmp, "clowder.db")
	repoDir := filepath.Join(tmp, "repo")
	outsideDir := filepath.Join(tmp, "outside")
	if err := os.MkdirAll(filepath.Join(repoDir, "docs"), 0755); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(outsideDir, 0755); err != nil {
		t.Fatal(err)
	}

	if err := os.WriteFile(filepath.Join(repoDir, "docs", "spec.pdf"), []byte("%PDF-1.4\n%%EOF\n"), 0644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(repoDir, "docs", "demo.html"), []byte("<!doctype html><h1>Hi</h1>"), 0644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(repoDir, "docs", "clip.mp4"), []byte("fake-mp4-bytes"), 0644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(repoDir, "docs", "note.go"), []byte("package docs\n"), 0644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(repoDir, "docs", "tool.exe"), []byte("MZ\x00\x00"), 0644); err != nil {
		t.Fatal(err)
	}
	outsideFile := filepath.Join(outsideDir, "memo.md")
	if err := os.WriteFile(outsideFile, []byte("# Outside\n"), 0644); err != nil {
		t.Fatal(err)
	}

	st, err := store.Open(dbPath)
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()

	reg := runtime.NewDefaultRegistry()
	eng := engine.New(st, reg)
	eng.SetCLIEnv("http://127.0.0.1:3030", "/usr/local/bin/clowder", dbPath)
	srv := New(st, eng, reg)
	defer srv.Close()

	var revealed []string
	var opened []string
	srv.revealFileFn = func(p string) error {
		revealed = append(revealed, p)
		return nil
	}
	srv.openFileFn = func(p string) error {
		opened = append(opened, p)
		return nil
	}

	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	ctx := context.Background()
	proj, err := st.EnsureProject(ctx, "repo", repoDir)
	if err != nil {
		t.Fatal(err)
	}
	tp, err := st.CreateTopic(ctx, store.Topic{Title: "File Actions Test"}, []string{proj.ID})
	if err != nil {
		t.Fatal(err)
	}

	// 1. Health includes host OS.
	hResp, err := http.Get(ts.URL + "/api/v1/health")
	if err != nil {
		t.Fatal(err)
	}
	var health struct {
		OS string `json:"os"`
	}
	_ = json.NewDecoder(hResp.Body).Decode(&health)
	hResp.Body.Close()
	if health.OS != goruntime.GOOS {
		t.Fatalf("expected health os=%q, got %q", goruntime.GOOS, health.OS)
	}

	// 2. PDF preview metadata + raw application/pdf.
	resp, err := http.Get(ts.URL + "/api/v1/topics/" + tp.ID + "/file?path=" + url.QueryEscape("docs/spec.pdf"))
	if err != nil {
		t.Fatal(err)
	}
	var pdfMeta struct {
		PreviewKind string `json:"previewKind"`
		MimeType    string `json:"mimeType"`
		RawURL      string `json:"rawUrl"`
		DownloadURL string `json:"downloadUrl"`
	}
	_ = json.NewDecoder(resp.Body).Decode(&pdfMeta)
	resp.Body.Close()
	if resp.StatusCode != http.StatusOK || pdfMeta.PreviewKind != "pdf" || pdfMeta.MimeType != "application/pdf" || pdfMeta.RawURL == "" || pdfMeta.DownloadURL == "" {
		t.Fatalf("unexpected pdf metadata: status=%d %+v", resp.StatusCode, pdfMeta)
	}

	rawPDF, err := http.Get(ts.URL + pdfMeta.RawURL)
	if err != nil {
		t.Fatal(err)
	}
	rawPDF.Body.Close()
	if rawPDF.StatusCode != http.StatusOK || rawPDF.Header.Get("Content-Type") != "application/pdf" {
		t.Fatalf("expected 200 application/pdf, got %d %q", rawPDF.StatusCode, rawPDF.Header.Get("Content-Type"))
	}

	// 3. HTML preview provides sandboxUrl with strict CSP.
	resp, err = http.Get(ts.URL + "/api/v1/topics/" + tp.ID + "/file?path=" + url.QueryEscape("docs/demo.html"))
	if err != nil {
		t.Fatal(err)
	}
	var htmlMeta struct {
		PreviewKind string `json:"previewKind"`
		SandboxURL  string `json:"sandboxUrl"`
	}
	_ = json.NewDecoder(resp.Body).Decode(&htmlMeta)
	resp.Body.Close()
	if resp.StatusCode != http.StatusOK || htmlMeta.PreviewKind != "html" || htmlMeta.SandboxURL == "" {
		t.Fatalf("unexpected html metadata: status=%d %+v", resp.StatusCode, htmlMeta)
	}
	rawHTML, err := http.Get(ts.URL + htmlMeta.SandboxURL)
	if err != nil {
		t.Fatal(err)
	}
	rawHTML.Body.Close()
	if rawHTML.StatusCode != http.StatusOK {
		t.Fatalf("expected sandboxed HTML response, got %d csp=%q", rawHTML.StatusCode, rawHTML.Header.Get("Content-Security-Policy"))
	}
	assertWorksHTMLCSP(t, rawHTML.Header.Get("Content-Security-Policy"))

	// 4. Directory preview returns entries.
	resp, err = http.Get(ts.URL + "/api/v1/topics/" + tp.ID + "/file?path=" + url.QueryEscape("docs"))
	if err != nil {
		t.Fatal(err)
	}
	var dirMeta struct {
		PreviewKind string      `json:"previewKind"`
		IsDir       bool        `json:"isDir"`
		Entries     []treeEntry `json:"entries"`
	}
	_ = json.NewDecoder(resp.Body).Decode(&dirMeta)
	resp.Body.Close()
	if resp.StatusCode != http.StatusOK || !dirMeta.IsDir || dirMeta.PreviewKind != "dir" || len(dirMeta.Entries) < 4 {
		t.Fatalf("unexpected dir preview: status=%d %+v", resp.StatusCode, dirMeta)
	}

	// 5. ?download=1 works for non-image allowed files and sets Content-Disposition attachment.
	dlResp, err := http.Get(ts.URL + "/api/v1/topics/" + tp.ID + "/file?path=" + url.QueryEscape("docs/note.go") + "&download=1")
	if err != nil {
		t.Fatal(err)
	}
	dlBody, _ := io.ReadAll(dlResp.Body)
	dlResp.Body.Close()
	if dlResp.StatusCode != http.StatusOK || !strings.Contains(dlResp.Header.Get("Content-Disposition"), "attachment") || string(dlBody) != "package docs\n" {
		t.Fatalf("unexpected download response: status=%d cd=%q body=%q", dlResp.StatusCode, dlResp.Header.Get("Content-Disposition"), string(dlBody))
	}

	// 6. Outside workspace file preview and download both succeed.
	outResp, err := http.Get(ts.URL + "/api/v1/topics/" + tp.ID + "/file?path=" + url.QueryEscape(outsideFile))
	if err != nil {
		t.Fatal(err)
	}
	var outMeta struct {
		Content     string `json:"content"`
		DownloadURL string `json:"downloadUrl"`
	}
	_ = json.NewDecoder(outResp.Body).Decode(&outMeta)
	outResp.Body.Close()
	if outResp.StatusCode != http.StatusOK || outMeta.Content != "# Outside\n" || outMeta.DownloadURL == "" {
		t.Fatalf("expected 200 outside file preview, got %d %+v", outResp.StatusCode, outMeta)
	}
	outDLResp, err := http.Get(ts.URL + outMeta.DownloadURL)
	if err != nil {
		t.Fatal(err)
	}
	outDLBody, _ := io.ReadAll(outDLResp.Body)
	outDLResp.Body.Close()
	if outDLResp.StatusCode != http.StatusOK || string(outDLBody) != "# Outside\n" {
		t.Fatalf("expected 200 outside file download, got %d %q", outDLResp.StatusCode, string(outDLBody))
	}

	// 7. POST /file/reveal accepts file:// URI with line range AND existing absolute path outside workspace on loopback.
	postJSON := func(endpoint string, payload any) *http.Response {
		b, _ := json.Marshal(payload)
		r, err := http.Post(ts.URL+endpoint, "application/json", bytes.NewReader(b))
		if err != nil {
			t.Fatal(err)
		}
		return r
	}
	noteAbs := filepath.Join(repoDir, "docs", "note.go")
	fileURI := (&url.URL{Scheme: "file", Path: "/" + strings.TrimPrefix(filepath.ToSlash(noteAbs), "/"), Fragment: "L1-L1"}).String()
	r1 := postJSON("/api/v1/topics/"+tp.ID+"/file/reveal", map[string]string{"path": fileURI})
	r1.Body.Close()
	if r1.StatusCode != http.StatusOK || len(revealed) != 1 {
		t.Fatalf("expected reveal 200 for file URI, got %d revealed=%v", r1.StatusCode, revealed)
	}

	r2 := postJSON("/api/v1/topics/"+tp.ID+"/file/reveal", map[string]string{"path": outsideFile})
	r2.Body.Close()
	if r2.StatusCode != http.StatusOK || len(revealed) != 2 {
		t.Fatalf("expected loopback reveal 200 for existing outside file, got %d revealed=%v", r2.StatusCode, revealed)
	}

	// 8. POST /file/open opens regular file and blocks executable (.exe).
	r3 := postJSON("/api/v1/topics/"+tp.ID+"/file/open", map[string]string{"path": "docs/spec.pdf"})
	r3.Body.Close()
	if r3.StatusCode != http.StatusOK || len(opened) != 1 {
		t.Fatalf("expected open 200 for pdf, got %d opened=%v", r3.StatusCode, opened)
	}

	r4 := postJSON("/api/v1/topics/"+tp.ID+"/file/open", map[string]string{"path": "docs/tool.exe"})
	r4.Body.Close()
	if r4.StatusCode != http.StatusForbidden || len(opened) != 1 {
		t.Fatalf("expected open 403 for .exe, got %d opened=%v", r4.StatusCode, opened)
	}

	// 9. Remote non-loopback request is rejected for reveal/open.
	req := httptest.NewRequest(http.MethodPost, "/api/v1/topics/"+tp.ID+"/file/reveal", strings.NewReader(`{"path":"docs/note.go"}`))
	req.RemoteAddr = "192.168.1.99:54321"
	req.Header.Set("Content-Type", "application/json")
	rec := httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, req)
	if rec.Code != http.StatusForbidden {
		t.Fatalf("expected 403 for remote reveal, got %d", rec.Code)
	}
}

func TestLocalOpenURLEndpoint(t *testing.T) {
	tmp := t.TempDir()
	st, err := store.Open(filepath.Join(tmp, "clowder.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()

	reg := runtime.NewDefaultRegistry()
	eng := engine.New(st, reg)
	srv := New(st, eng, reg)
	defer srv.Close()

	var opened []string
	srv.openURLFn = func(u string) error {
		if u == "https://example.org/busy" {
			return opener.ErrBrowserProfileInUse
		}
		opened = append(opened, u)
		return nil
	}

	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	post := func(raw string) int {
		t.Helper()
		b, _ := json.Marshal(map[string]string{"url": raw})
		resp, err := http.Post(ts.URL+"/api/v1/local/open-url", "application/json", bytes.NewReader(b))
		if err != nil {
			t.Fatal(err)
		}
		defer resp.Body.Close()
		if raw == "https://example.org/busy" {
			var body struct{ Code string }
			if err := json.NewDecoder(resp.Body).Decode(&body); err != nil || body.Code != "browser_profile_in_use" {
				t.Fatalf("unexpected launch failure: %+v %v", body, err)
			}
		}
		return resp.StatusCode
	}
	if code := post("https://example.org/busy"); code != http.StatusInternalServerError {
		t.Fatalf("unexpected status %d", code)
	}

	if code := post("https://github.com/org/repo"); code != http.StatusOK {
		t.Fatalf("expected 200 for https, got %d", code)
	}
	if code := post("mailto:hi@example.com"); code != http.StatusOK {
		t.Fatalf("expected 200 for mailto, got %d", code)
	}
	for _, bad := range []string{"javascript:alert(1)", "file:///tmp/a", "data:text/html,hi", "https://example.org/\x00", "tel:", ""} {
		if code := post(bad); code != http.StatusBadRequest {
			t.Fatalf("expected 400 for %q, got %d", bad, code)
		}
	}
	if len(opened) != 2 {
		t.Fatalf("expected 2 opened URLs, got %v", opened)
	}

	// Non-loopback rejected
	req := httptest.NewRequest(http.MethodPost, "/api/v1/local/open-url", strings.NewReader(`{"url":"https://example.com"}`))
	req.RemoteAddr = "10.0.0.5:12345"
	req.Header.Set("Content-Type", "application/json")
	rec := httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, req)
	if rec.Code != http.StatusForbidden {
		t.Fatalf("expected 403 for remote open-url, got %d", rec.Code)
	}
}
