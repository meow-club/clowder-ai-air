package server

import (
	"bytes"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	goruntime "runtime"
	"strings"
	"testing"
	"unicode/utf8"

	"github.com/meow-club/clowder-ai-air/internal/engine"
	"github.com/meow-club/clowder-ai-air/internal/i18n"
	"github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

func TestMain(m *testing.M) {
	if os.Getenv("CLOWDER_FAKE_GH") == "1" {
		os.Exit(runFakeGH())
	}
	restore := i18n.SetHostLocaleForTest(i18n.LocaleZhCN)
	code := m.Run()
	restore()
	os.Exit(code)
}

func runFakeGH() int {
	root := os.Getenv("CLOWDER_FAKE_GH_DIR")
	if root == "" {
		return 2
	}
	modeBytes, _ := os.ReadFile(filepath.Join(root, "mode"))
	mode := strings.TrimSpace(string(modeBytes))
	args := os.Args[1:]
	if len(args) < 2 {
		return 2
	}
	if args[0] == "auth" && args[1] == "status" {
		if mode == "logout" {
			return 1
		}
		fmt.Fprintln(os.Stdout, "github.com")
		return 0
	}
	if args[0] != "issue" || args[1] != "create" {
		return 3
	}
	get := func(key string) string {
		for i, v := range args {
			if v == key && i+1 < len(args) {
				return args[i+1]
			}
		}
		return ""
	}
	title := get("--title")
	repo := get("-R")
	bodyFile := get("--body-file")
	if repo != "meow-club/clowder-ai-air" || title == "" || bodyFile == "" {
		return 4
	}
	data, err := os.ReadFile(bodyFile)
	if err != nil || len(data) == 0 || !utf8.Valid(data) || bytes.HasPrefix(data, []byte{0xEF, 0xBB, 0xBF}) {
		return 5
	}
	call, _ := json.Marshal(map[string]any{
		"args": args,
		"body": string(data),
		"file": bodyFile,
	})
	_ = os.WriteFile(filepath.Join(root, "call.json"), call, 0o600)
	switch mode {
	case "fail":
		fmt.Fprintln(os.Stderr, "ghp_FAKESECRETCLI123456789012345678901234567890")
		return 1
	case "invalid":
		fmt.Fprintln(os.Stdout, "https://github.com/wrong/repo/issues/123")
		return 0
	default:
		fmt.Fprintln(os.Stdout, "https://github.com/meow-club/clowder-ai-air/issues/987654")
		return 0
	}
}

type fakeGHFixture struct {
	root string
}

func (f fakeGHFixture) setMode(t *testing.T, mode string) {
	t.Helper()
	if err := os.WriteFile(filepath.Join(f.root, "mode"), []byte(mode), 0o600); err != nil {
		t.Fatalf("write fake gh mode: %v", err)
	}
}

func (f fakeGHFixture) call(t *testing.T) (map[string]any, bool) {
	t.Helper()
	raw, err := os.ReadFile(filepath.Join(f.root, "call.json"))
	if err != nil {
		if os.IsNotExist(err) {
			return nil, false
		}
		t.Fatalf("read fake gh call: %v", err)
	}
	var out map[string]any
	if err := json.Unmarshal(raw, &out); err != nil {
		t.Fatalf("decode fake gh call: %v", err)
	}
	return out, true
}

func isolateFeedbackHome(t *testing.T) string {
	t.Helper()
	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("USERPROFILE", home)
	t.Setenv("APPDATA", filepath.Join(home, "AppData", "Roaming"))
	t.Setenv("LOCALAPPDATA", filepath.Join(home, "AppData", "Local"))
	t.Setenv("npm_config_cache", "")
	t.Setenv("NPM_CONFIG_PREFIX", "")
	t.Setenv("PNPM_HOME", "")
	t.Setenv("GROK_HOME", "")
	return home
}

func installFakeGH(t *testing.T, mode string) fakeGHFixture {
	t.Helper()
	root := t.TempDir()
	fixture := fakeGHFixture{root: root}
	fixture.setMode(t, mode)
	binDir := filepath.Join(root, "bin")
	if err := os.MkdirAll(binDir, 0o755); err != nil {
		t.Fatalf("mkdir fake gh bin: %v", err)
	}
	ext := ""
	if goruntime.GOOS == "windows" {
		ext = ".exe"
	}
	dest := filepath.Join(binDir, "gh"+ext)
	exe, err := os.Executable()
	if err != nil {
		t.Fatalf("resolve test executable: %v", err)
	}
	if err := os.Link(exe, dest); err != nil {
		raw, readErr := os.ReadFile(exe)
		if readErr != nil {
			t.Fatalf("read test executable: %v", readErr)
		}
		if writeErr := os.WriteFile(dest, raw, 0o755); writeErr != nil {
			t.Fatalf("write fake gh executable: %v", writeErr)
		}
	}
	_ = os.Chmod(dest, 0o755)
	isolateFeedbackHome(t)
	t.Setenv("PATH", binDir)
	t.Setenv("CLOWDER_FAKE_GH", "1")
	t.Setenv("CLOWDER_FAKE_GH_DIR", root)
	return fixture
}

func newFeedbackTestServer(t *testing.T) (*Server, string) {
	t.Helper()
	dir := t.TempDir()
	dbPath := filepath.Join(dir, "clowder.db")
	st, err := store.Open(dbPath)
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	t.Cleanup(func() { _ = st.Close() })
	reg := runtime.NewDefaultRegistry()
	eng := engine.New(st, reg)
	srv := New(st, eng, reg)
	srv.SetVersion("v2.0.0")
	srv.SetFeedbackDataPath(dbPath)
	t.Cleanup(func() { _ = srv.Close() })
	return srv, dir
}

func doFeedbackRequest(t *testing.T, ts *httptest.Server, method, path string, body any) (int, map[string]any) {
	t.Helper()
	var reader *bytes.Reader
	if body == nil {
		reader = bytes.NewReader(nil)
	} else {
		raw, err := json.Marshal(body)
		if err != nil {
			t.Fatalf("marshal request: %v", err)
		}
		reader = bytes.NewReader(raw)
	}
	req, err := http.NewRequest(method, ts.URL+path, reader)
	if err != nil {
		t.Fatalf("new request: %v", err)
	}
	req.Header.Set("Content-Type", "application/json")
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("%s %s: %v", method, path, err)
	}
	defer resp.Body.Close()
	var out map[string]any
	_ = json.NewDecoder(resp.Body).Decode(&out)
	return resp.StatusCode, out
}

func feedbackRecordFromResponse(t *testing.T, resp map[string]any) map[string]any {
	t.Helper()
	rec, ok := resp["record"].(map[string]any)
	if !ok {
		t.Fatalf("expected record object in response: %v", resp)
	}
	if _, dup := resp["url"]; dup {
		t.Fatalf("response duplicated record fields at top level: %v", resp)
	}
	return rec
}

func TestFeedbackStatusAndSubmitWithFakeGH(t *testing.T) {
	fixture := installFakeGH(t, "ok")
	srv, dir := newFeedbackTestServer(t)
	logPath := filepath.Join(dir, "server.log")
	logData := strings.Join([]string{
		`2026-12-18 11:30:58.335 INF [app] Clowder AI dev listening on http://127.0.0.1:49327 (db: E:\work\clowder.db)`,
		`2026-12-18 11:31:00.000 WRN [http] request.slow method=GET path=/api token=ghp_LOGFAKESECRET12345678901234567890`,
		`2026-12-18 11:31:01.000 ERR [engine] failed reading C:\Users\张三\我的 项目\config.json Authorization: Bearer LOGSECRET123456789`,
	}, "\n") + "\n"
	if err := os.WriteFile(logPath, []byte(logData), 0o644); err != nil {
		t.Fatalf("write log fixture: %v", err)
	}
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	code, status := doFeedbackRequest(t, ts, http.MethodGet, "/api/v1/feedback/status", nil)
	if code != http.StatusOK {
		t.Fatalf("status code = %d body=%v", code, status)
	}
	if status["version"] != "v2.0.0" || status["os"] != goruntime.GOOS {
		t.Fatalf("unexpected env status: %v", status)
	}
	if status["ghInstalled"] != true || status["ghLoggedIn"] != true {
		t.Fatalf("expected gh installed+logged in, got %v", status)
	}
	if _, hasLog := status["logSummary"]; hasLog {
		t.Fatalf("status must not read or include server log summary by default: %v", status)
	}
	code, logResp := doFeedbackRequest(t, ts, http.MethodGet, "/api/v1/feedback/log-summary", nil)
	if code != http.StatusOK {
		t.Fatalf("log summary code = %d body=%v", code, logResp)
	}
	logSummary, _ := logResp["logSummary"].(string)
	if logSummary == "" {
		t.Fatalf("expected sanitized log summary")
	}
	for _, bad := range []string{
		"LOGFAKESECRET", "LOGSECRET", "ghp_", "Bearer LOG",
		`C:\Users\张三`, "我的 项目", "E:\\work\\clowder.db",
	} {
		if strings.Contains(logSummary, bad) {
			t.Fatalf("log summary leaked %q: %s", bad, logSummary)
		}
	}
	if strings.Contains(logSummary, "INF [app]") {
		t.Fatalf("log summary should only contain errors/warnings: %s", logSummary)
	}
	if !strings.Contains(logSummary, "WRN [http]") || !strings.Contains(logSummary, "ERR [engine]") {
		t.Fatalf("expected WRN/ERR lines in summary: %s", logSummary)
	}
	if recs, ok := status["records"].([]any); !ok || len(recs) != 0 {
		t.Fatalf("expected empty records array, got %#v", status["records"])
	}

	title := `崩溃 Bearer title-secret-123456789 ghp_TITLESECRET12345678901234567890`
	description := strings.Join([]string{
		`点击按钮后崩溃，发生在 C:\Users\张三\我的 项目\secret.txt`,
		`另一次打开 C:\Users\李四\我的 项目 后报错`,
		`路径 C:\Users\alice\app.log then normal prose 仍保留`,
		`路径 C:\Users\alice\app 后点击崩溃仍保留`,
		"路径 /Users/alice/app.log\n下一行描述保持完整",
		`另见 /Users/alice/private/app.log 与 github_pat_11ABCDEFG0123456789_abcdefghijklmnopqrstuvwxyz`,
		`配置 {"apiKey":"sk-proj-SECRET1234567890ABCDE","token":"plain-token-value"} 和 password=supersecret`,
		`配置 api_key="fake-value-12345" 和 token='my private value'`,
		`另试 api_key: "colon-secret-value" 与 token := "assign secret value"`,
	}, "\n")
	code, submit := doFeedbackRequest(t, ts, http.MethodPost, "/api/v1/feedback/submit", map[string]any{
		"type":               "bug",
		"title":              title,
		"description":        description,
		"analysisTopicId":    "topic-123",
		"analysisTopicTitle": "反馈分析：崩溃 sk-proj-TITLESECRET1234567890",
	})
	if code != http.StatusOK {
		t.Fatalf("submit code = %d body=%v", code, submit)
	}
	if submit["historySaved"] != true {
		t.Fatalf("expected historySaved=true: %v", submit)
	}
	record := feedbackRecordFromResponse(t, submit)
	if record["url"] != "https://github.com/meow-club/clowder-ai-air/issues/987654" {
		t.Fatalf("unexpected submit url: %v", submit)
	}
	if n, ok := record["number"].(float64); !ok || int(n) != 987654 {
		t.Fatalf("unexpected submit number: %v", record["number"])
	}
	if record["title"] == title || strings.Contains(fmt.Sprint(submit), "TITLESECRET") {
		t.Fatalf("response leaked unredacted title: %v", submit)
	}

	call, ok := fixture.call(t)
	if !ok {
		t.Fatalf("expected fake gh call.json")
	}
	args, _ := call["args"].([]any)
	joinedArgs := fmt.Sprint(args)
	if !strings.Contains(joinedArgs, "issue") || !strings.Contains(joinedArgs, "create") ||
		!strings.Contains(joinedArgs, "meow-club/clowder-ai-air") {
		t.Fatalf("unexpected gh args: %v", args)
	}
	bodyText, _ := call["body"].(string)
	if !utf8.ValidString(bodyText) || strings.HasPrefix(bodyText, "\ufeff") {
		t.Fatalf("body must be UTF-8 without BOM")
	}
	for _, bad := range []string{
		"title-secret-123456789", "TITLESECRET", "LOGFAKESECRET",
		"github_pat_11ABCDEFG", "sk-proj-SECRET", "plain-token-value", "supersecret",
		"fake-value-12345", "my private value", "colon-secret-value", "assign secret value",
		`C:\Users\张三`, "我的 项目", "/Users/alice/private", "E:\\work\\clowder.db",
	} {
		if strings.Contains(bodyText, bad) {
			t.Fatalf("issue body leaked %q:\n%s", bad, bodyText)
		}
	}
	for _, want := range []string{"[REDACTED]", "[本地路径]", "### 标题", "### 问题类型", "Bug", "### 问题描述", "### 环境", "v2.0.0", feedbackOSLabel(goruntime.GOOS)} {
		if !strings.Contains(bodyText, want) {
			t.Fatalf("issue body missing %q:\n%s", want, bodyText)
		}
	}
	if !strings.Contains(bodyText, "后报错") {
		t.Fatalf("trailing prose after spaced path should stay intact:\n%s", bodyText)
	}
	if !strings.Contains(bodyText, "then normal prose 仍保留") {
		t.Fatalf("normal prose after path should stay intact:\n%s", bodyText)
	}
	if !strings.Contains(bodyText, "后点击崩溃仍保留") {
		t.Fatalf("Chinese prose after path should stay intact:\n%s", bodyText)
	}
	if !strings.Contains(bodyText, "下一行描述保持完整") {
		t.Fatalf("next line after path must not be swallowed:\n%s", bodyText)
	}
	if strings.Contains(bodyText, "request.slow") || strings.Contains(bodyText, "failed reading") {
		t.Fatalf("server log lines must not be included in default GitHub submission:\n%s", bodyText)
	}
	tmpFile, _ := call["file"].(string)
	if tmpFile == "" {
		t.Fatalf("missing temp body file path")
	}
	if _, err := os.Stat(tmpFile); !os.IsNotExist(err) {
		t.Fatalf("expected temp body file cleaned up, stat err=%v", err)
	}

	historyRaw, err := os.ReadFile(filepath.Join(dir, "feedback.json"))
	if err != nil {
		t.Fatalf("read feedback history: %v", err)
	}
	if strings.Contains(string(historyRaw), "TITLESECRET") || strings.Contains(string(historyRaw), "sk-proj-SECRET") {
		t.Fatalf("history file leaked unredacted data: %s", historyRaw)
	}
	var history feedbackHistoryFile
	if err := json.Unmarshal(historyRaw, &history); err != nil {
		t.Fatalf("decode feedback history: %v", err)
	}
	if len(history.Records) != 1 || history.Records[0].Number != 987654 ||
		history.Records[0].AnalysisTopicID != "topic-123" {
		t.Fatalf("unexpected history records: %+v", history.Records)
	}

	// Explicitly unchecked environment must be omitted from every report path.
	code, submit2 := doFeedbackRequest(t, ts, http.MethodPost, "/api/v1/feedback/submit", map[string]any{
		"type":           "feature",
		"title":          "希望支持快捷键",
		"description":    "希望可以自定义打开反馈的快捷键。",
		"includeVersion": false,
		"includeOS":      false,
	})
	if code != http.StatusOK {
		t.Fatalf("second submit code = %d body=%v", code, submit2)
	}
	call2, ok := fixture.call(t)
	if !ok {
		t.Fatalf("expected second fake gh call")
	}
	body2, _ := call2["body"].(string)
	if strings.Contains(body2, "v2.0.0") || strings.Contains(body2, "Windows") ||
		strings.Contains(body2, "### 环境") {
		t.Fatalf("unchecked environment leaked into body:\n%s", body2)
	}
	if !strings.Contains(body2, "功能建议") {
		t.Fatalf("expected feature type label in body:\n%s", body2)
	}

	code, status2 := doFeedbackRequest(t, ts, http.MethodGet, "/api/v1/feedback/status", nil)
	if code != http.StatusOK {
		t.Fatalf("second status code = %d", code)
	}
	recs, _ := status2["records"].([]any)
	if len(recs) != 2 {
		t.Fatalf("expected 2 records in status, got %d", len(recs))
	}
}

func TestFeedbackHandlersRejectNonLoopbackRequests(t *testing.T) {
	srv, _ := newFeedbackTestServer(t)
	handler := srv.Handler()
	t.Setenv("PATH", t.TempDir())
	for _, ep := range [][2]string{
		{http.MethodGet, "/api/v1/feedback/status"},
		{http.MethodGet, "/api/v1/feedback/log-summary"},
		{http.MethodPost, "/api/v1/feedback/submit"},
	} {
		for _, src := range []struct{ remote, header string }{
			{remote: "192.168.1.50:51234"},
			{remote: "127.0.0.1:54321", header: "X-Forwarded-For"},
			{remote: "127.0.0.1:54321", header: "Forwarded"},
			{remote: "127.0.0.1:54321", header: "X-Real-IP"},
		} {
			req := httptest.NewRequest(ep[0], ep[1], strings.NewReader("{"))
			req.Host = "127.0.0.1"
			req.RemoteAddr = src.remote
			if src.header != "" {
				req.Header.Set(src.header, "203.0.113.5")
			}
			rec := httptest.NewRecorder()
			handler.ServeHTTP(rec, req)
			if rec.Code != http.StatusForbidden {
				t.Fatalf("%s %s %s status = %d body=%s", ep[0], ep[1], src.remote, rec.Code, rec.Body.String())
			}
		}
	}
}

func TestFeedbackSubmitFailureDoesNotRecordOrLeakGHOutput(t *testing.T) {
	fixture := installFakeGH(t, "fail")
	srv, dir := newFeedbackTestServer(t)
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	code, resp := doFeedbackRequest(t, ts, http.MethodPost, "/api/v1/feedback/submit", map[string]any{
		"type":        "bug",
		"title":       "提交失败测试",
		"description": "确认失败时不会落记录，也不泄漏 gh 原始输出。",
	})
	if code == http.StatusOK {
		t.Fatalf("expected failed submit status, got 200 body=%v", resp)
	}
	respText := fmt.Sprint(resp)
	if strings.Contains(respText, "FAKESECRET") || strings.Contains(respText, "ghp_FAKE") {
		t.Fatalf("response leaked gh stderr: %v", resp)
	}
	if _, ok := fixture.call(t); !ok {
		t.Fatalf("expected fake gh issue create invocation")
	}
	call, _ := fixture.call(t)
	tmpFile, _ := call["file"].(string)
	if _, err := os.Stat(tmpFile); !os.IsNotExist(err) {
		t.Fatalf("expected temp file cleaned after failed submit, err=%v", err)
	}
	if _, err := os.Stat(filepath.Join(dir, "feedback.json")); !os.IsNotExist(err) {
		t.Fatalf("failed submit must not persist a feedback record, err=%v", err)
	}
	code, status := doFeedbackRequest(t, ts, http.MethodGet, "/api/v1/feedback/status", nil)
	if code != http.StatusOK {
		t.Fatalf("status code = %d", code)
	}
	if recs, _ := status["records"].([]any); len(recs) != 0 {
		t.Fatalf("expected no records after failure, got %v", status["records"])
	}

	fixture.setMode(t, "invalid")
	_ = os.Remove(filepath.Join(fixture.root, "call.json"))
	code, resp = doFeedbackRequest(t, ts, http.MethodPost, "/api/v1/feedback/submit", map[string]any{
		"type":        "bug",
		"title":       "错误链接测试",
		"description": "gh 返回错误仓库链接时不应记录也不应返回该链接。",
	})
	if code == http.StatusOK {
		t.Fatalf("expected invalid URL submit failure, got 200 body=%v", resp)
	}
	if strings.Contains(fmt.Sprint(resp), "wrong/repo") || strings.Contains(fmt.Sprint(resp), "issues/123") {
		t.Fatalf("invalid gh output leaked to response: %v", resp)
	}
	if _, err := os.Stat(filepath.Join(dir, "feedback.json")); !os.IsNotExist(err) {
		t.Fatalf("invalid URL submit must not persist a record, err=%v", err)
	}
}

func TestFeedbackStatusGHDetectionAndValidation(t *testing.T) {
	t.Run("logged out", func(t *testing.T) {
		installFakeGH(t, "logout")
		srv, _ := newFeedbackTestServer(t)
		ts := httptest.NewServer(srv.Handler())
		defer ts.Close()
		code, status := doFeedbackRequest(t, ts, http.MethodGet, "/api/v1/feedback/status", nil)
		if code != http.StatusOK || status["ghInstalled"] != true || status["ghLoggedIn"] != false {
			t.Fatalf("unexpected logout status: code=%d body=%v", code, status)
		}
	})

	t.Run("gh missing", func(t *testing.T) {
		isolateFeedbackHome(t)
		emptyBin := t.TempDir()
		t.Setenv("PATH", emptyBin)
		t.Setenv("CLOWDER_FAKE_GH", "")
		srv, _ := newFeedbackTestServer(t)
		ts := httptest.NewServer(srv.Handler())
		defer ts.Close()
		code, status := doFeedbackRequest(t, ts, http.MethodGet, "/api/v1/feedback/status", nil)
		if code != http.StatusOK || status["ghInstalled"] != false || status["ghLoggedIn"] != false {
			t.Fatalf("unexpected missing-gh status: code=%d body=%v", code, status)
		}
	})

	t.Run("validation before gh/temp file", func(t *testing.T) {
		fixture := installFakeGH(t, "ok")
		srv, dir := newFeedbackTestServer(t)
		ts := httptest.NewServer(srv.Handler())
		defer ts.Close()
		cases := []map[string]any{
			{"type": "bug", "title": "   ", "description": "有效描述"},
			{"type": "bug", "title": "有效标题", "description": "  "},
			{"type": "unknown", "title": "有效标题", "description": "有效描述"},
		}
		for _, body := range cases {
			code, resp := doFeedbackRequest(t, ts, http.MethodPost, "/api/v1/feedback/submit", body)
			if code != http.StatusBadRequest {
				t.Fatalf("expected 400 for %v, got %d body=%v", body, code, resp)
			}
		}
		if _, ok := fixture.call(t); ok {
			t.Fatalf("gh must not be invoked for invalid feedback")
		}
		if _, err := os.Stat(filepath.Join(dir, "feedback.json")); !os.IsNotExist(err) {
			t.Fatalf("invalid feedback must not persist a record")
		}
	})
}

func TestFeedbackLogSummaryIsLimitedAndRedacted(t *testing.T) {
	installFakeGH(t, "ok")
	srv, dir := newFeedbackTestServer(t)
	var lines []string
	lines = append(lines, `2026-12-18 11:30:58.335 INF [app] Clowder AI dev listening on http://127.0.0.1:49327 (db: E:\work\clowder.db)`)
	for i := 0; i < 8; i++ {
		lines = append(lines, fmt.Sprintf(`2026-12-18 11:31:0%d.000 WRN [http] retry %d token=ghp_LIMITSECRET12345678901234567890 path=/Users/alice/private/%d.log`, i, i, i))
	}
	lines = append(lines, `2026-12-18 11:31:09.000 ERR [engine] final failure {"apiKey":"sk-LIMITSECRET1234567890"}`)
	if err := os.WriteFile(filepath.Join(dir, "server.log"), []byte(strings.Join(lines, "\n")+"\n"), 0o644); err != nil {
		t.Fatalf("write log: %v", err)
	}
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()
	code, status := doFeedbackRequest(t, ts, http.MethodGet, "/api/v1/feedback/status", nil)
	if code != http.StatusOK {
		t.Fatalf("status code = %d", code)
	}
	if _, hasLog := status["logSummary"]; hasLog {
		t.Fatalf("status must not include log summary: %v", status)
	}
	code, logResp := doFeedbackRequest(t, ts, http.MethodGet, "/api/v1/feedback/log-summary", nil)
	if code != http.StatusOK {
		t.Fatalf("log summary code = %d", code)
	}
	summary, _ := logResp["logSummary"].(string)
	summaryLines := strings.Split(strings.TrimSpace(summary), "\n")
	if len(summaryLines) == 0 || len(summaryLines) > feedbackLogLineLimit {
		t.Fatalf("expected limited log summary lines, got %d: %q", len(summaryLines), summary)
	}
	if strings.Contains(summary, "INF [app]") {
		t.Fatalf("info line must not be included in summary: %s", summary)
	}
	for _, bad := range []string{"LIMITSECRET", "ghp_", "sk-LIMIT", "/Users/alice/private"} {
		if strings.Contains(summary, bad) {
			t.Fatalf("summary leaked %q: %s", bad, summary)
		}
	}
	if !strings.Contains(summary, "final failure") {
		t.Fatalf("expected latest error line in summary: %s", summary)
	}
}

func TestFeedbackHistoryIsCappedAtLimit(t *testing.T) {
	installFakeGH(t, "ok")
	srv, dir := newFeedbackTestServer(t)
	records := make([]feedbackRecord, 0, feedbackRecordsLimit+10)
	for i := 0; i < feedbackRecordsLimit+10; i++ {
		records = append(records, feedbackRecord{
			Number:    100 + i,
			URL:       fmt.Sprintf("https://github.com/meow-club/clowder-ai-air/issues/%d", 100+i),
			Title:     fmt.Sprintf("record %d", i),
			Type:      "bug",
			CreatedAt: "2026-12-18T00:00:00Z",
		})
	}
	raw, _ := json.Marshal(feedbackHistoryFile{Records: records})
	if err := os.WriteFile(filepath.Join(dir, "feedback.json"), raw, 0o600); err != nil {
		t.Fatalf("seed history: %v", err)
	}
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()
	code, status := doFeedbackRequest(t, ts, http.MethodGet, "/api/v1/feedback/status", nil)
	if code != http.StatusOK {
		t.Fatalf("status code = %d", code)
	}
	if got, _ := status["records"].([]any); len(got) != feedbackRecordsLimit {
		t.Fatalf("expected status records capped at %d, got %d", feedbackRecordsLimit, len(got))
	}
	code, _ = doFeedbackRequest(t, ts, http.MethodPost, "/api/v1/feedback/submit", map[string]any{
		"type":        "bug",
		"title":       "capped record",
		"description": "ensure persisted history stays capped",
	})
	if code != http.StatusOK {
		t.Fatalf("submit code = %d", code)
	}
	historyRaw, err := os.ReadFile(filepath.Join(dir, "feedback.json"))
	if err != nil {
		t.Fatalf("read history: %v", err)
	}
	var history feedbackHistoryFile
	if err := json.Unmarshal(historyRaw, &history); err != nil {
		t.Fatalf("decode history: %v", err)
	}
	if len(history.Records) != feedbackRecordsLimit || history.Records[0].Number != 987654 {
		t.Fatalf("expected capped history with newest first, got len=%d first=%+v", len(history.Records), history.Records[0])
	}
}

func TestFeedbackHistoryWriteFailureStillReturnsIssueLink(t *testing.T) {
	installFakeGH(t, "ok")
	srv, dir := newFeedbackTestServer(t)
	blocker := filepath.Join(dir, "blocker")
	if err := os.WriteFile(blocker, []byte("not a directory"), 0o600); err != nil {
		t.Fatalf("write blocker: %v", err)
	}
	srv.SetFeedbackDataPath(filepath.Join(blocker, "clowder.db"))
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	code, resp := doFeedbackRequest(t, ts, http.MethodPost, "/api/v1/feedback/submit", map[string]any{
		"type":        "bug",
		"title":       "历史写入失败",
		"description": "Issue 创建成功后本地历史写入失败，仍应返回真实链接。",
	})
	if code != http.StatusOK {
		t.Fatalf("submit code = %d body=%v", code, resp)
	}
	if resp["historySaved"] != false {
		t.Fatalf("expected historySaved=false: %v", resp)
	}
	record := feedbackRecordFromResponse(t, resp)
	if record["url"] != "https://github.com/meow-club/clowder-ai-air/issues/987654" {
		t.Fatalf("expected real issue link despite history failure: %v", record)
	}
	text := fmt.Sprint(resp)
	if strings.Contains(text, blocker) || strings.Contains(text, "not a directory") {
		t.Fatalf("response leaked local history error: %v", resp)
	}
}
