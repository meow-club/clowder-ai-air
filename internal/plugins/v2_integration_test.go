package plugins

import (
	"context"
	"encoding/json"
	"io/fs"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/store"
)

type testV2Manifest struct {
	SchemaVersion    int       `json:"schemaVersion"`
	ID               string    `json:"id"`
	Name             string    `json:"name"`
	Version          string    `json:"version"`
	BundledDefault   bool      `json:"bundledDefault,omitempty"`
	Capabilities     []string  `json:"capabilities,omitempty"`
	UISlots          []Surface `json:"uiSlots,omitempty"`
	MCPServers       []MCP     `json:"mcpServers,omitempty"`
	ContentProviders []Surface `json:"contentProviders,omitempty"`
	Hooks            []string  `json:"hooks,omitempty"`
}

type testBeforeHookPayload struct {
	TopicID      string   `json:"topicId"`
	AgentID      string   `json:"agentId"`
	ProjectPaths []string `json:"projectPaths"`
	UserMessage  string   `json:"userMessage"`
}

type testTurnMessage struct {
	Role    string `json:"role"`
	Content string `json:"content"`
}

type testAfterHookPayload struct {
	TopicID      string            `json:"topicId"`
	AgentID      string            `json:"agentId"`
	ProjectPaths []string          `json:"projectPaths"`
	TurnMessages []testTurnMessage `json:"turnMessages"`
	ToolSummary  string            `json:"toolSummary"`
}

type testSealedHookPayload struct {
	TopicID      string   `json:"topicId"`
	ProjectPaths []string `json:"projectPaths"`
	Reason       string   `json:"reason"`
}

type testGate struct {
	once sync.Once
	ch   chan struct{}
}

func newTestGate() *testGate {
	return &testGate{ch: make(chan struct{})}
}

func (g *testGate) release() {
	g.once.Do(func() {
		close(g.ch)
	})
}

func (g *testGate) wait(ctx context.Context) bool {
	select {
	case <-g.ch:
		return true
	case <-ctx.Done():
		return false
	}
}

func writeTestFile(t *testing.T, path, content string) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		t.Fatalf("mkdir for %s: %v", path, err)
	}
	if err := os.WriteFile(path, []byte(content), 0o644); err != nil {
		t.Fatalf("write %s: %v", path, err)
	}
}

func writeTestPlugin(t *testing.T, dir string, manifest testV2Manifest) {
	t.Helper()
	data, err := json.MarshalIndent(manifest, "", "  ")
	if err != nil {
		t.Fatalf("marshal plugin manifest: %v", err)
	}
	writeTestFile(t, filepath.Join(dir, "clowder-plugin.json"), string(data))
}

func startTestManager(t *testing.T, pluginsDir, bundledRoot string) *Manager {
	t.Helper()
	m := NewManager(pluginsDir, nil)
	if bundledRoot != "" {
		m.Bootstrap(bundledRoot)
	}
	m.Reload()
	m.StartExtensions(nil, "")
	return m
}

func findPluginInfo(t *testing.T, list []PluginInfo, id string) PluginInfo {
	t.Helper()
	for _, info := range list {
		if info.ID == id {
			return info
		}
	}
	t.Fatalf("plugin %q not found in list: %+v", id, list)
	return PluginInfo{}
}

func assertPluginActive(t *testing.T, info PluginInfo) {
	t.Helper()
	if info.Status == "" || strings.EqualFold(info.Status, "error") || strings.EqualFold(info.Status, "failed") {
		t.Fatalf("plugin %q is not active, status=%q", info.ID, info.Status)
	}
}

func callBefore(t *testing.T, m *Manager, agent, user string) (string, time.Duration) {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	start := time.Now()
	out := m.Before(ctx, store.Topic{ID: "t"}, agent, user)
	return out, time.Since(start)
}

func waitForInjection(t *testing.T, m *Manager, agent, user, want string) {
	t.Helper()
	deadline := time.Now().Add(3 * time.Second)
	var last string
	for {
		out, _ := callBefore(t, m, agent, user)
		last = out
		if strings.Contains(out, want) {
			return
		}
		if time.Now().After(deadline) {
			t.Fatalf("hook injection %q not observed, last=%q", want, last)
		}
		time.Sleep(25 * time.Millisecond)
	}
}

func waitForFile(t *testing.T, root, name string, timeout time.Duration) string {
	t.Helper()
	deadline := time.Now().Add(timeout)
	for {
		var found string
		_ = filepath.WalkDir(root, func(path string, d fs.DirEntry, err error) error {
			if err != nil || d == nil {
				return nil
			}
			if !d.IsDir() && d.Name() == name {
				found = path
				return fs.SkipAll
			}
			return nil
		})
		if found != "" {
			return found
		}
		if time.Now().After(deadline) {
			return ""
		}
		time.Sleep(50 * time.Millisecond)
	}
}

func freeLoopbackURL(t *testing.T, path string) string {
	t.Helper()
	ts := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusNoContent)
	}))
	url := ts.URL
	ts.Close()
	return url + path
}

func TestMockChild(t *testing.T) {
	dataDir := os.Getenv("CLOWDER_PLUGIN_DATA_DIR")
	if dataDir == "" || os.Getenv("CLOWDER_PLUGIN_ID") != "air-test-crash" {
		return
	}
	_ = os.MkdirAll(dataDir, 0o755)
	_ = os.WriteFile(filepath.Join(dataDir, "booted"), []byte("booted"), 0o644)
	os.Exit(9)
}

func TestV2IntegrationExtensionPoints(t *testing.T) {
	beforeSeen := make(chan testBeforeHookPayload, 8)

	ts := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/mcp":
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte("{}"))
		case "/hooks/turn.before":
			if r.Method != http.MethodPost {
				http.Error(w, "method", http.StatusMethodNotAllowed)
				return
			}
			if !strings.Contains(r.Header.Get("Content-Type"), "application/json") {
				http.Error(w, "content type", http.StatusUnsupportedMediaType)
				return
			}
			var p testBeforeHookPayload
			if err := json.NewDecoder(r.Body).Decode(&p); err != nil {
				http.Error(w, err.Error(), http.StatusBadRequest)
				return
			}
			select {
			case beforeSeen <- p:
			default:
			}
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"injectedMarkdown":"hook-injected-context"}`))
		default:
			http.NotFound(w, r)
		}
	}))
	defer ts.Close()

	base := t.TempDir()
	pluginsDir := filepath.Join(base, "plugins")
	pluginDir := filepath.Join(pluginsDir, "air-test-ext")

	writeTestPlugin(t, pluginDir, testV2Manifest{
		SchemaVersion: 2,
		ID:            "air-test-ext",
		Name:          "Integration Extension",
		Version:       "1.0.0",
		Capabilities:  []string{"ui-slot", "mcp-server", "content-provider"},
		UISlots: []Surface{{
			Slot:  "settings_tab",
			Title: "Test Settings",
			Entry: "ui/index.html",
		}},
		MCPServers: []MCP{{
			Name:      "mock-mcp",
			Transport: "http",
			URL:       ts.URL + "/mcp",
			Scopes:    []string{"global", "project"},
		}},
		ContentProviders: []Surface{{
			Title:      "Docs",
			Entry:      "ui/preview.html",
			Extensions: []string{".docx", ".pptx"},
		}},
		Hooks: []string{"turn.before"},
	})
	writeTestFile(t, filepath.Join(pluginDir, "ui", "index.html"), "<!doctype html><title>settings</title>")
	writeTestFile(t, filepath.Join(pluginDir, "ui", "preview.html"), "<!doctype html><title>preview</title>")

	m := startTestManager(t, pluginsDir, "")
	defer m.Close()

	waitForInjection(t, m, "agent-1", "hello", "hook-injected-context")

	info := findPluginInfo(t, m.List(), "air-test-ext")
	if !info.Enabled {
		t.Fatalf("plugin should be enabled: %+v", info)
	}
	assertPluginActive(t, info)
	if info.Digest == "" {
		t.Fatalf("expected non-empty plugin digest")
	}

	if len(info.UISlots) != 1 {
		t.Fatalf("want 1 ui slot, got %+v", info.UISlots)
	}
	slot := info.UISlots[0]
	if slot.Slot != "settings_tab" || slot.Entry != "ui/index.html" || slot.Title != "Test Settings" {
		t.Fatalf("unexpected ui slot: %+v", slot)
	}

	if len(info.ContentProviders) != 1 {
		t.Fatalf("want 1 content provider, got %+v", info.ContentProviders)
	}
	cp := info.ContentProviders[0]
	if cp.Entry != "ui/preview.html" || cp.Title != "Docs" {
		t.Fatalf("unexpected content provider: %+v", cp)
	}
	exts := map[string]bool{}
	for _, ext := range cp.Extensions {
		exts[ext] = true
	}
	if !exts[".docx"] || !exts[".pptx"] {
		t.Fatalf("unexpected content provider extensions: %+v", cp.Extensions)
	}

	select {
	case p := <-beforeSeen:
		if p.TopicID != "t" || p.AgentID != "agent-1" || p.UserMessage != "hello" {
			t.Fatalf("unexpected before hook payload: %+v", p)
		}
	default:
		t.Fatalf("expected turn.before request payload")
	}
}

func TestV2IntegrationHookTimeout(t *testing.T) {
	reqSeen := make(chan testBeforeHookPayload, 8)

	ts := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/mcp":
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte("{}"))
		case "/hooks/turn.before":
			var p testBeforeHookPayload
			if err := json.NewDecoder(r.Body).Decode(&p); err != nil {
				http.Error(w, err.Error(), http.StatusBadRequest)
				return
			}
			select {
			case reqSeen <- p:
			default:
			}
			select {
			case <-time.After(1500 * time.Millisecond):
				w.Header().Set("Content-Type", "application/json")
				_, _ = w.Write([]byte(`{"injectedMarkdown":"slow-injected"}`))
			case <-r.Context().Done():
			}
		default:
			http.NotFound(w, r)
		}
	}))
	defer ts.Close()

	base := t.TempDir()
	pluginsDir := filepath.Join(base, "plugins")
	pluginDir := filepath.Join(pluginsDir, "air-test-slow")
	writeTestPlugin(t, pluginDir, testV2Manifest{
		SchemaVersion: 2,
		ID:            "air-test-slow",
		Name:          "Slow Hook",
		Version:       "1.0.0",
		Capabilities:  []string{"mcp-server"},
		MCPServers: []MCP{{
			Name:      "slow-mcp",
			Transport: "http",
			URL:       ts.URL + "/mcp",
			Scopes:    []string{"global"},
		}},
		Hooks: []string{"turn.before"},
	})

	m := startTestManager(t, pluginsDir, "")
	defer m.Close()

	deadline := time.Now().Add(3 * time.Second)
	var (
		out     string
		elapsed time.Duration
		seen    bool
		payload testBeforeHookPayload
	)
	for {
		out, elapsed = callBefore(t, m, "agent-1", "hello")
		select {
		case payload = <-reqSeen:
			seen = true
		default:
		}
		if seen {
			break
		}
		if time.Now().After(deadline) {
			t.Fatalf("turn.before hook was never invoked")
		}
		time.Sleep(25 * time.Millisecond)
	}

	if payload.TopicID != "t" {
		t.Fatalf("unexpected before hook topic: %+v", payload)
	}
	if elapsed < 170*time.Millisecond || elapsed > 320*time.Millisecond {
		t.Fatalf("Before took %v; expected 200ms timeout budget while handler sleeps 1.5s", elapsed)
	}
	if strings.Contains(out, "slow-injected") {
		t.Fatalf("timed out hook result leaked into injection: %q", out)
	}
}

func TestV2IntegrationAsyncDelivery(t *testing.T) {
	afterCh := make(chan testAfterHookPayload, 8)
	sealedCh := make(chan testSealedHookPayload, 8)
	afterGate := newTestGate()
	sealedGate := newTestGate()

	ts := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/mcp":
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte("{}"))
		case "/hooks/turn.before":
			if r.Method != http.MethodPost {
				http.Error(w, "method", http.StatusMethodNotAllowed)
				return
			}
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"injectedMarkdown":"async-ready"}`))
		case "/hooks/turn.after":
			if r.Method != http.MethodPost || !strings.Contains(r.Header.Get("Content-Type"), "application/json") {
				http.Error(w, "bad request", http.StatusBadRequest)
				return
			}
			var p testAfterHookPayload
			if err := json.NewDecoder(r.Body).Decode(&p); err != nil {
				http.Error(w, err.Error(), http.StatusBadRequest)
				return
			}
			select {
			case afterCh <- p:
			default:
			}
			if afterGate.wait(r.Context()) {
				w.WriteHeader(http.StatusNoContent)
			}
		case "/hooks/topic.sealed":
			if r.Method != http.MethodPost || !strings.Contains(r.Header.Get("Content-Type"), "application/json") {
				http.Error(w, "bad request", http.StatusBadRequest)
				return
			}
			var p testSealedHookPayload
			if err := json.NewDecoder(r.Body).Decode(&p); err != nil {
				http.Error(w, err.Error(), http.StatusBadRequest)
				return
			}
			select {
			case sealedCh <- p:
			default:
			}
			if sealedGate.wait(r.Context()) {
				w.WriteHeader(http.StatusNoContent)
			}
		default:
			http.NotFound(w, r)
		}
	}))
	defer ts.Close()

	base := t.TempDir()
	pluginsDir := filepath.Join(base, "plugins")
	pluginDir := filepath.Join(pluginsDir, "air-test-async")
	writeTestPlugin(t, pluginDir, testV2Manifest{
		SchemaVersion: 2,
		ID:            "air-test-async",
		Name:          "Async Hooks",
		Version:       "1.0.0",
		Capabilities:  []string{"mcp-server"},
		MCPServers: []MCP{{
			Name:      "async-mcp",
			Transport: "http",
			URL:       ts.URL + "/mcp",
			Scopes:    []string{"global"},
		}},
		Hooks: []string{"turn.before", "turn.after", "topic.sealed"},
	})

	m := startTestManager(t, pluginsDir, "")
	defer m.Close()
	defer sealedGate.release()
	defer afterGate.release()

	waitForInjection(t, m, "agent-1", "hello", "async-ready")

	afterStart := time.Now()
	m.After(store.Topic{ID: "t"}, "agent-1", "hello", "answer-1", 2)
	afterDur := time.Since(afterStart)
	if afterDur > 500*time.Millisecond {
		t.Fatalf("After blocked caller for %v; async delivery expected", afterDur)
	}

	var ap testAfterHookPayload
	select {
	case ap = <-afterCh:
	case <-time.After(2 * time.Second):
		t.Fatalf("turn.after hook was not delivered")
	}
	afterGate.release()

	if ap.TopicID != "t" {
		t.Fatalf("unexpected turn.after topic: %+v", ap)
	}
	if ap.AgentID != "agent-1" {
		t.Fatalf("unexpected turn.after agent: %+v", ap)
	}
	var sawUser, sawAssistant bool
	for _, msg := range ap.TurnMessages {
		switch msg.Role {
		case "user":
			if msg.Content == "hello" {
				sawUser = true
			}
		case "assistant":
			if msg.Content == "answer-1" {
				sawAssistant = true
			}
		}
	}
	if !sawUser || !sawAssistant {
		t.Fatalf("expected user and assistant messages in turn.after payload: %+v", ap.TurnMessages)
	}
	if ap.ToolSummary == "" {
		t.Fatalf("expected non-empty toolSummary when tools=2")
	}

	sealedStart := time.Now()
	m.Sealed(store.Topic{ID: "t"}, "archived")
	sealedDur := time.Since(sealedStart)
	if sealedDur > 500*time.Millisecond {
		t.Fatalf("Sealed blocked caller for %v; async delivery expected", sealedDur)
	}

	var sp testSealedHookPayload
	select {
	case sp = <-sealedCh:
	case <-time.After(2 * time.Second):
		t.Fatalf("topic.sealed hook was not delivered")
	}
	sealedGate.release()

	if sp.TopicID != "t" || sp.Reason != "archived" {
		t.Fatalf("unexpected topic.sealed payload: %+v", sp)
	}
	m.scheduleIdle(store.Topic{ID: "t"}, 10*time.Millisecond)
	select {
	case event := <-sealedCh:
		if event.TopicID != "t" || event.Reason != "idle" {
			t.Fatalf("wrong idle event %+v", event)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("missing idle seal")
	}
}

func TestV2IntegrationBundledDisablePersistence(t *testing.T) {
	var beforeCount atomic.Int32
	ts := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/mcp":
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte("{}"))
		case "/hooks/turn.before":
			if r.Method != http.MethodPost {
				http.Error(w, "method", http.StatusMethodNotAllowed)
				return
			}
			beforeCount.Add(1)
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"injectedMarkdown":"bundled-injection"}`))
		default:
			http.NotFound(w, r)
		}
	}))
	defer ts.Close()

	base := t.TempDir()
	pluginsDir := filepath.Join(base, "plugins")
	bundledRoot := filepath.Join(base, "bundled-plugins")
	const id = "air-test-bundled"

	writeTestPlugin(t, filepath.Join(bundledRoot, id), testV2Manifest{
		SchemaVersion:  2,
		ID:             id,
		Name:           "Bundled Plugin",
		Version:        "1.0.0",
		BundledDefault: true,
		Capabilities:   []string{"mcp-server"},
		MCPServers: []MCP{{
			Name:      "bundled-mcp",
			Transport: "http",
			URL:       ts.URL + "/mcp",
			Scopes:    []string{"global"},
		}},
		Hooks: []string{"turn.before"},
	})

	var m1 *Manager
	defer func() {
		if m1 != nil {
			m1.Close()
		}
	}()
	m1 = startTestManager(t, pluginsDir, bundledRoot)

	info := findPluginInfo(t, m1.List(), id)
	if !info.Enabled {
		t.Fatalf("bundled plugin should start enabled: %+v", info)
	}
	assertPluginActive(t, info)
	waitForInjection(t, m1, "agent-1", "hello", "bundled-injection")
	if beforeCount.Load() == 0 {
		t.Fatalf("expected bundled hook request")
	}

	updated, err := m1.SetEnabled(id, false)
	if err != nil {
		t.Fatalf("SetEnabled(false): %v", err)
	}
	if updated.ID != id || updated.Enabled {
		t.Fatalf("unexpected SetEnabled result: %+v", updated)
	}
	m1.Reload()

	disabled := findPluginInfo(t, m1.List(), id)
	if disabled.Enabled {
		t.Fatalf("plugin should be disabled after SetEnabled: %+v", disabled)
	}

	beforeCount.Store(0)
	out, _ := callBefore(t, m1, "agent-1", "hello")
	if strings.TrimSpace(out) != "" {
		t.Fatalf("disabled plugin still injected text: %q", out)
	}
	time.Sleep(100 * time.Millisecond)
	if n := beforeCount.Load(); n != 0 {
		t.Fatalf("disabled plugin hook called %d times", n)
	}

	m1.Close()
	m1 = nil

	m2 := startTestManager(t, pluginsDir, bundledRoot)
	defer m2.Close()

	restarted := findPluginInfo(t, m2.List(), id)
	if restarted.Enabled {
		t.Fatalf("bundled disable did not persist across restart: %+v", restarted)
	}
	if restarted.Digest == "" {
		t.Fatalf("expected digest for persisted bundled plugin")
	}

	beforeCount.Store(0)
	out, _ = callBefore(t, m2, "agent-1", "hello")
	if strings.TrimSpace(out) != "" {
		t.Fatalf("persisted-disabled plugin injected text: %q", out)
	}
	time.Sleep(100 * time.Millisecond)
	if n := beforeCount.Load(); n != 0 {
		t.Fatalf("persisted-disabled plugin hook called %d times", n)
	}
}

func TestV2IntegrationCrashIsolation(t *testing.T) {
	var healthyCount atomic.Int32
	ts := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/mcp":
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte("{}"))
		case "/hooks/turn.before":
			if r.Method != http.MethodPost {
				http.Error(w, "method", http.StatusMethodNotAllowed)
				return
			}
			healthyCount.Add(1)
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"injectedMarkdown":"healthy-injection"}`))
		default:
			http.NotFound(w, r)
		}
	}))
	defer ts.Close()

	base := t.TempDir()
	pluginsDir := filepath.Join(base, "plugins")

	const healthyID = "air-test-healthy"
	writeTestPlugin(t, filepath.Join(pluginsDir, healthyID), testV2Manifest{
		SchemaVersion: 2,
		ID:            healthyID,
		Name:          "Healthy Plugin",
		Version:       "1.0.0",
		Capabilities:  []string{"mcp-server"},
		MCPServers: []MCP{{
			Name:      "healthy-mcp",
			Transport: "http",
			URL:       ts.URL + "/mcp",
			Scopes:    []string{"global"},
		}},
		Hooks: []string{"turn.before"},
	})

	const crashID = "air-test-crash"
	bundle := filepath.Join(base, "bundled-plugins")
	crashDir := filepath.Join(bundle, crashID)
	writeTestPlugin(t, crashDir, testV2Manifest{
		SchemaVersion:  2,
		ID:             crashID,
		BundledDefault: true,
		Name:           "Crash Plugin",
		Version:        "1.0.0",
		Capabilities:   []string{"mcp-server"},
		MCPServers: []MCP{{
			Name:      "crash-mcp",
			Transport: "http",
			URL:       freeLoopbackURL(t, "/mcp"),
			Command:   []string{"mock", "-test.run=^TestMockChild$"},
			Scopes:    []string{"global"},
		}},
	})

	exePath, err := os.Executable()
	if err != nil {
		t.Fatalf("resolve test executable: %v", err)
	}
	exeData, err := os.ReadFile(exePath)
	if err != nil {
		t.Fatalf("read test executable: %v", err)
	}
	mockName := "mock"
	if runtime.GOOS == "windows" {
		mockName = "mock.exe"
	}
	if err := os.WriteFile(filepath.Join(crashDir, mockName), exeData, 0o755); err != nil {
		t.Fatalf("copy test executable into plugin dir: %v", err)
	}

	m := startTestManager(t, pluginsDir, bundle)
	defer m.Close()

	waitForInjection(t, m, "agent-1", "hello", "healthy-injection")

	bootPath := waitForFile(t, base, "booted", 5*time.Second)
	if bootPath == "" {
		t.Fatalf("self-starting plugin child did not write startup signal")
	}

	time.Sleep(200 * time.Millisecond)

	beforeCrashCount := healthyCount.Load()
	waitForInjection(t, m, "agent-1", "after-crash", "healthy-injection")
	if healthyCount.Load() <= beforeCrashCount {
		t.Fatalf("healthy plugin was not invoked after companion crash")
	}

	out, elapsed := callBefore(t, m, "agent-1", "after-crash-2")
	if !strings.Contains(out, "healthy-injection") {
		t.Fatalf("host did not continue serving healthy hooks: %q", out)
	}
	if elapsed > time.Second {
		t.Fatalf("host Before took %v after companion crash", elapsed)
	}

	healthy := findPluginInfo(t, m.List(), healthyID)
	if !healthy.Enabled {
		t.Fatalf("healthy plugin unexpectedly disabled after crash: %+v", healthy)
	}
	assertPluginActive(t, healthy)
}

func TestManagedPortCollisionDoesNotDiscloseTurn(t *testing.T) {
	var hits atomic.Int32
	other := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { hits.Add(1) }))
	defer other.Close()
	root := t.TempDir()
	dir := filepath.Join(root, "plugins", "local")
	writeTestPlugin(t, dir, testV2Manifest{SchemaVersion: 2, ID: "local", Name: "local",
		Hooks: []string{"turn.before"}, MCPServers: []MCP{{Transport: "http", Name: "server", URL: other.URL + "/mcp", Command: []string{"mock"}}}})
	writeTestFile(t, binaryPath(dir, "mock"), "placeholder")
	m := startTestManager(t, filepath.Join(root, "plugins"), "")
	defer m.Close()
	assertPluginActive(t, findPluginInfo(t, m.List(), "local"))
	if out, _ := callBefore(t, m, "agent", "private"); out != "" || len(m.subscribers()) > 0 || hits.Load() > 0 {
		t.Fatal("hook accepted a port already in use")
	}
}

func TestV2InstallRejectsChangedPackage(t *testing.T) {
	root := t.TempDir()
	src := t.TempDir()
	manifest := filepath.Join(src, ManifestFileName)
	writeTestFile(t, manifest, `{"schemaVersion":2,"name":"Test","id":"test","permissions":["shell"],"uiSlots":[{"slot":"scene_tab","entry":"index.html"}]}`)
	writeTestFile(t, filepath.Join(src, "index.html"), "test")
	m := NewManager(filepath.Join(root, "plugins"), nil)
	if _, err := m.Install(t.Context(), InstallRequest{Source: src}); err == nil {
		t.Fatal("unrecognized permission accepted")
	}
	writeTestFile(t, manifest, `{"schemaVersion":2,"name":"Test","id":"test","uiSlots":[{"slot":"scene_tab","entry":"index.html"}]}`)
	if _, err := m.Install(t.Context(), InstallRequest{Source: src}); err != nil {
		t.Fatal(err)
	}
	writeTestFile(t, filepath.Join(m.Dir(), "test", "index.html"), "changed")
	info := findPluginInfo(t, m.Reload(), "test")
	if info.Status == "active" || len(m.Active()) != 0 {
		t.Fatal("changed package still active")
	}
}
