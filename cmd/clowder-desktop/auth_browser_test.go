package main

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"

	"github.com/meow-club/clowder-ai-air/internal/plugins"
	"github.com/meow-club/clowder-ai-air/internal/updater"
)

func TestNormalizeAuthBrowserRequestAndHelpers(t *testing.T) {
	req, origin, host, err := normalizeAuthBrowserRequest(authBrowserRequest{
		LoginURL:        "https://forge.example.com/project/download",
		StorageKeys:     []string{"token", " token "},
		ReadyStorageKey: "token",
	})
	if err != nil {
		t.Fatalf("normalizeAuthBrowserRequest: %v", err)
	}
	if origin != "https://forge.example.com" || host != "forge.example.com" {
		t.Fatalf("unexpected origin=%q host=%q", origin, host)
	}
	if req.CookieURL != "https://forge.example.com/" {
		t.Fatalf("expected default cookieURL, got %q", req.CookieURL)
	}
	js := buildAuthProbeJS(origin, req.StorageKeys, req.ReadyStorageKey)
	if !strings.Contains(js, "https://forge.example.com") || !strings.Contains(js, `"token"`) {
		t.Fatalf("unexpected probe js: %s", js)
	}
	if !cookieMatchesHost(".example.com", "forge.example.com") || !cookieMatchesHost("forge.example.com", "forge.example.com") {
		t.Fatal("expected cookieMatchesHost to match domain and parent domain")
	}
	if cookieMatchesHost("evil-example.com", "forge.example.com") {
		t.Fatal("expected cookieMatchesHost to reject unrelated domain")
	}
	if !hasRequiredAuthCookie([]plugins.AppUpdateCookie{{Name: "sid", Value: "v"}}, "SID") {
		t.Fatal("expected case-insensitive cookie name match")
	}
	if hasRequiredAuthCookie([]plugins.AppUpdateCookie{{Name: "other", Value: "v"}}, "sid") {
		t.Fatal("expected missing required cookie to return false")
	}
}

func TestDesktopUpdaterPluginAuthRequiredAndInteractiveCapture(t *testing.T) {
	nodePath := findNodeForDesktopTest(t)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/api/v1/update/channel":
			_ = json.NewEncoder(w).Encode(map[string]string{"channel": "stable"})
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer srv.Close()

	pluginsDir := filepath.Join(t.TempDir(), "plugins")
	pluginDir := filepath.Join(pluginsDir, "custom-upd")
	if err := os.MkdirAll(pluginDir, 0o755); err != nil {
		t.Fatal(err)
	}
	hookScript := `
let raw = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", c => raw += c);
process.stdin.on("end", () => {
  const req = JSON.parse(raw || "{}");
  const creds = (req.payload && req.payload.credentials) || {};
  if (!creds.storage || !creds.storage.token) {
    process.stdout.write(JSON.stringify({ ok: true, result: { authRequired: true, authMessage: "请登录内网" } }));
    return;
  }
  process.stdout.write(JSON.stringify({
    ok: true,
    result: {
      release: {
        id: "1",
        tag_name: "v2.99.0",
        name: "v2.99.0",
        body: "new notes",
        assets: []
      }
    }
  }));
});
`
	if err := os.WriteFile(filepath.Join(pluginDir, "hook.js"), []byte(hookScript), 0o644); err != nil {
		t.Fatal(err)
	}
	prov := plugins.ActiveAppUpdateProvider{
		PluginID:   "custom-upd",
		PluginDir:  pluginDir,
		PluginsDir: pluginsDir,
		Spec: plugins.HostAppUpdateSpec{
			Provider:   "CustomForge",
			SourceName: "内网发布源",
			ReleaseURL: "https://forge.example.com/download",
			Auth: &plugins.HostAppUpdateAuthSpec{
				LoginURL:        "https://forge.example.com/download",
				StorageKeys:     []string{"token"},
				ReadyStorageKey: "token",
				Label:           "登录内网检查更新",
			},
		},
		Hook: &plugins.HookSpec{
			Command:        []string{nodePath, "hook.js"},
			TimeoutSeconds: 10,
			Actions:        []string{"app_update_check", "app_update_download"},
		},
	}

	u := newDesktopUpdater(nil, nil, srv.URL, nil, nil, nil, "v2.0.0")
	u.appUpdateProviderFn = func() (plugins.ActiveAppUpdateProvider, bool) { return prov, true }
	captureCalls := 0
	u.captureAuthFn = func(_ context.Context, _ plugins.ActiveAppUpdateProvider) (*plugins.AppUpdateAuthSession, error) {
		captureCalls++
		return &plugins.AppUpdateAuthSession{
			Cookies: []plugins.AppUpdateCookie{{Name: "sso", Value: "cookie-1"}},
			Storage: map[string]string{"token": "jwt-ok"},
		}, nil
	}

	// 1. Silent check should NOT pop browser; it should report auth_required cleanly.
	stSilent := u.CheckSync(false)
	if stSilent.State != updater.UpdateStateAuthRequired || !stSilent.AuthRequired || stSilent.AuthLabel != "登录内网检查更新" {
		t.Fatalf("unexpected silent status: %+v", stSilent)
	}
	if captureCalls != 0 {
		t.Fatalf("silent check must not launch interactive login, got %d calls", captureCalls)
	}

	// 2. Interactive check pops browser once, saves creds, and immediately finds v2.99.0.
	stInteractive := u.CheckSync(true)
	if captureCalls != 1 {
		t.Fatalf("expected 1 interactive capture call, got %d", captureCalls)
	}
	if stInteractive.State != updater.UpdateStateAvailable || !stInteractive.Available || stInteractive.LatestVersion != "v2.99.0" {
		t.Fatalf("unexpected interactive status: %+v", stInteractive)
	}
	if stInteractive.SourceName != "内网发布源" || stInteractive.AuthRequired {
		t.Fatalf("unexpected source metadata: %+v", stInteractive)
	}
}

func findNodeForDesktopTest(t *testing.T) string {
	t.Helper()
	candidates := []string{"node"}
	if runtime.GOOS == "windows" {
		candidates = []string{"node.exe", "node"}
	}
	for _, dir := range filepath.SplitList(os.Getenv("PATH")) {
		for _, c := range candidates {
			full := filepath.Join(dir, c)
			if st, err := os.Stat(full); err == nil && !st.IsDir() {
				return full
			}
		}
	}
	t.Fatal("node not found in PATH")
	return ""
}
