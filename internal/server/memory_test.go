package server

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/accounts"
	"github.com/meow-club/clowder-ai-air/internal/engine"
	"github.com/meow-club/clowder-ai-air/internal/library"
	"github.com/meow-club/clowder-ai-air/internal/memory"
	"github.com/meow-club/clowder-ai-air/internal/relay"
	"github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

func TestMemoryHTTPContractMCPDreamAndPersistence(t *testing.T) {
	root := t.TempDir()
	dbPath := filepath.Join(root, "clowder.db")
	st, err := store.Open(dbPath)
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()
	ctx := context.Background()
	projA := filepath.Join(root, "proj-a")
	proj, err := st.EnsureProject(ctx, "proj-a", projA)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := st.CreateAgent(ctx, store.Agent{ID: "agent-a", Name: "agent-a", DisplayName: "Agent A", Adapter: "mock", Available: true}); err != nil {
		t.Fatal(err)
	}
	topic, err := st.CreateTopic(ctx, store.Topic{Title: "Memory 测试话题"}, []string{proj.ID})
	if err != nil {
		t.Fatal(err)
	}

	const apiKey = "sk-server-pool-secret-1234"
	var mu sync.Mutex
	var llmCalls int
	var llmAuths []string
	var llmBodies []string
	llmSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/chat/completions" {
			http.Error(w, "not found", http.StatusNotFound)
			return
		}
		raw, _ := io.ReadAll(r.Body)
		mu.Lock()
		llmCalls++
		llmAuths = append(llmAuths, r.Header.Get("Authorization"))
		llmBodies = append(llmBodies, string(raw))
		mu.Unlock()
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"choices":[{"message":{"role":"assistant","content":"{\"proposals\":[]}"}}]}`))
	}))
	defer llmSrv.Close()

	vaultPath := filepath.Join(root, "accounts.json")
	vault := accounts.VaultFile{
		Version: 1,
		Providers: []accounts.APIProvider{{
			ID:        "mock",
			Preset:    "custom",
			Name:      "Memory Mock",
			Protocol:  accounts.ProviderProtocolOpenAI,
			BaseURL:   llmSrv.URL,
			Models:    []string{"mock-model"},
			CreatedAt: time.Now().UTC(),
			UpdatedAt: time.Now().UTC(),
			Keys: []accounts.APIProviderKey{{
				ID:        "key1",
				Alias:     "默认 Key",
				APIKey:    apiKey,
				Active:    true,
				CreatedAt: time.Now().UTC(),
				UpdatedAt: time.Now().UTC(),
			}},
		}},
	}
	vb, _ := json.Marshal(vault)
	if err := os.WriteFile(vaultPath, vb, 0o600); err != nil {
		t.Fatal(err)
	}
	acctMgr := accounts.NewManager(vaultPath)
	home := t.TempDir()
	_ = os.MkdirAll(filepath.Join(home, ".claude"), 0o755)
	_ = os.MkdirAll(filepath.Join(home, ".codex"), 0o755)
	libMgr := library.NewManager(filepath.Join(home, ".clowder-l", "library"), library.Options{HomeDir: home, DisablePATH: true})

	reg := runtime.NewDefaultRegistry()
	eng := engine.New(st, reg)
	srv := New(st, eng, reg)
	srv.SetLibraryManager(libMgr)
	srv.SetAccountsManager(acctMgr)
	srv.SetBrowserEnv("http://127.0.0.1:3030", "/usr/local/bin/clowder")
	closed := false
	defer func() {
		if !closed {
			_ = srv.Close()
		}
	}()
	h := srv.Handler()

	doReq := func(method, path string, body any, headers map[string]string, remoteAddr, origin string) *httptest.ResponseRecorder {
		t.Helper()
		var buf bytes.Buffer
		if body != nil {
			_ = json.NewEncoder(&buf).Encode(body)
		}
		req := httptest.NewRequest(method, path, &buf)
		req.Host = "127.0.0.1:3030"
		if remoteAddr == "" {
			remoteAddr = "127.0.0.1:54321"
		}
		req.RemoteAddr = remoteAddr
		if body != nil {
			req.Header.Set("Content-Type", "application/json")
		}
		for k, v := range headers {
			req.Header.Set(k, v)
		}
		if origin != "" {
			req.Header.Set("Origin", origin)
		}
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, req)
		return rec
	}
	mcpReq := func(actorHeaders map[string]string, tool string, args any) map[string]any {
		t.Helper()
		rec := doReq(http.MethodPost, "/api/v1/memory/mcp", map[string]any{
			"jsonrpc": "2.0",
			"id":      1,
			"method":  "tools/call",
			"params":  map[string]any{"name": tool, "arguments": args},
		}, actorHeaders, "", "")
		if rec.Code != http.StatusOK {
			t.Fatalf("mcp %s status=%d body=%s", tool, rec.Code, rec.Body.String())
		}
		var resp map[string]any
		_ = json.Unmarshal(rec.Body.Bytes(), &resp)
		return resp
	}
	mcpTextOf := func(resp map[string]any) (string, bool) {
		t.Helper()
		if e, ok := resp["error"]; ok {
			t.Fatalf("unexpected rpc error: %v", e)
		}
		res := resp["result"].(map[string]any)
		content := res["content"].([]any)
		text := content[0].(map[string]any)["text"].(string)
		isErr, _ := res["isError"].(bool)
		return text, isErr
	}
	actorHeaders := map[string]string{memory.HeaderTopicID: topic.ID, memory.HeaderAgentID: "agent-a"}

	// 1. Default status, provider masking, and contract field shapes.
	rec := doReq(http.MethodGet, "/api/v1/memory/status", nil, nil, "", "")
	if rec.Code != http.StatusOK {
		t.Fatalf("status: %d %s", rec.Code, rec.Body.String())
	}
	if strings.Contains(rec.Body.String(), apiKey) {
		t.Fatalf("status leaked api key: %s", rec.Body.String())
	}
	var status struct {
		Installed   bool                    `json:"installed"`
		Config      memory.Config           `json:"config"`
		Providers   []memory.ProviderOption `json:"providers"`
		Revocations []memory.RevocationView `json:"revocations"`
		MCP         struct {
			Command string   `json:"command"`
			Args    []string `json:"args"`
		} `json:"mcp"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &status); err != nil {
		t.Fatal(err)
	}
	if status.Installed || status.Config.Enabled {
		t.Fatalf("default status should be not installed and auto off: %+v", status)
	}
	if len(status.Providers) != 1 || status.Providers[0].BindingID != "provkey:mock:key1" || !strings.Contains(status.Providers[0].Label, "sk-••••1234") {
		t.Fatalf("providers not masked/dynamic: %+v", status.Providers)
	}
	if status.MCP.Command != "/usr/local/bin/clowder" || len(status.MCP.Args) != 2 || status.MCP.Args[0] != "mcp" || status.MCP.Args[1] != "memory" {
		t.Fatalf("mcp info wrong: %+v", status.MCP)
	}
	if status.Revocations == nil {
		t.Fatal("revocations must be JSON array")
	}

	// 2. PUT config persists and returns status shape.
	newCfg := memory.Config{Enabled: true, ProviderBindingID: "provkey:mock:key1", Model: "mock-model", HourlyTokens: 100000, DailyTokens: 1000000}
	rec = doReq(http.MethodPut, "/api/v1/memory/config", newCfg, nil, "", "")
	if rec.Code != http.StatusOK || strings.Contains(rec.Body.String(), apiKey) {
		t.Fatalf("PUT config: %d %s", rec.Code, rec.Body.String())
	}
	var updatedStatus struct {
		Config memory.Config `json:"config"`
	}
	_ = json.Unmarshal(rec.Body.Bytes(), &updatedStatus)
	if updatedStatus.Config != newCfg {
		t.Fatalf("PUT config did not apply/return status: %+v", updatedStatus.Config)
	}
	// Invalid config payload / non-2xx {error:...}
	rec = doReq(http.MethodPut, "/api/v1/memory/config", map[string]any{"enabled": true, "hourlyTokens": -1}, nil, "", "")
	if rec.Code == http.StatusOK || !strings.Contains(rec.Body.String(), `"error"`) {
		t.Fatalf("expected config validation error, got %d %s", rec.Code, rec.Body.String())
	}

	// 3. MCP save/search/context with trusted topic/agent headers resolving project; external context global only.
	text, isErr := mcpTextOf(mcpReq(actorHeaders, "memory_save", map[string]any{
		"text": "项目约定: 使用 SQLite", "kind": "fact", "scope": "project", "tags": []string{"db"},
	}))
	if isErr || !strings.Contains(text, "项目约定") {
		t.Fatalf("mcp project save failed: isErr=%v text=%s", isErr, text)
	}
	var saved memory.Memory
	_ = json.Unmarshal([]byte(text), &saved)
	if saved.ID == "" || saved.Scope != memory.ScopeProject || saved.ProjectID != projA {
		t.Fatalf("saved memory metadata wrong: %+v", saved)
	}
	text, isErr = mcpTextOf(mcpReq(nil, "memory_save", map[string]any{"text": "外部共享全局事实 HTML", "kind": "fact"}))
	if isErr || !strings.Contains(text, `"scope":"global"`) {
		t.Fatalf("no-context global save failed: %s", text)
	}
	text, isErr = mcpTextOf(mcpReq(actorHeaders, "memory_save", map[string]any{"text": "成员私有: 偏好简洁", "kind": "preference", "scope": "agent"}))
	if isErr || !strings.Contains(text, `"scope":"agent"`) {
		t.Fatalf("agent save failed: %s", text)
	}
	// Forged project in tool args must be rejected.
	_, isErr = mcpTextOf(mcpReq(actorHeaders, "memory_save", map[string]any{"text": "越权", "project": filepath.Join(root, "other")}))
	if !isErr {
		t.Fatal("forged project MCP save should be denied")
	}
	// Save duplicates for Auto Dream.
	for _, txt := range []string{"缓存使用 Redis 集群", "缓存使用Redis集群。"} {
		if _, isErr = mcpTextOf(mcpReq(actorHeaders, "memory_save", map[string]any{"text": txt, "kind": "fact", "scope": "project"})); isErr {
			t.Fatalf("duplicate save failed: %s", txt)
		}
	}
	// 4. Management items query all scopes, update, delete.
	rec = doReq(http.MethodGet, "/api/v1/memory/items?q=SQLite", nil, nil, "", "")
	if rec.Code != http.StatusOK {
		t.Fatalf("items: %d %s", rec.Code, rec.Body.String())
	}
	var itemsResp struct {
		Items []memory.ItemView `json:"items"`
	}
	_ = json.Unmarshal(rec.Body.Bytes(), &itemsResp)
	if len(itemsResp.Items) != 1 || itemsResp.Items[0].ProjectID != projA || itemsResp.Items[0].AgentID != "" || itemsResp.Items[0].Scope != memory.ScopeProject {
		t.Fatalf("items query wrong: %+v", itemsResp.Items)
	}
	if _, err := time.Parse(time.RFC3339, itemsResp.Items[0].UpdatedAt); err != nil {
		t.Fatalf("updatedAt not RFC3339: %q", itemsResp.Items[0].UpdatedAt)
	}
	rec = doReq(http.MethodGet, "/api/v1/memory/items", nil, nil, "", "")
	_ = json.Unmarshal(rec.Body.Bytes(), &itemsResp)
	scopes := map[string]bool{}
	for _, it := range itemsResp.Items {
		scopes[it.Scope] = true
	}
	if !scopes[memory.ScopeGlobal] || !scopes[memory.ScopeProject] || !scopes[memory.ScopeAgent] {
		t.Fatalf("management query must include all scopes: %+v", itemsResp.Items)
	}
	rec = doReq(http.MethodPut, "/api/v1/memory/items/"+saved.ID, map[string]any{"text": "项目约定: 使用独立 memory.db", "kind": "reference"}, nil, "", "")
	if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), `"ok":true`) {
		t.Fatalf("update item: %d %s", rec.Code, rec.Body.String())
	}
	rec = doReq(http.MethodPut, "/api/v1/memory/items/"+saved.ID, map[string]any{"text": "api key: " + apiKey, "kind": "fact"}, nil, "", "")
	if rec.Code == http.StatusOK || !strings.Contains(rec.Body.String(), `"error"`) {
		t.Fatalf("secret update must fail: %d %s", rec.Code, rec.Body.String())
	}
	rec = doReq(http.MethodDelete, "/api/v1/memory/items/"+saved.ID, nil, nil, "", "")
	if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), `"ok":true`) {
		t.Fatalf("delete item: %d %s", rec.Code, rec.Body.String())
	}

	// 5. Three-layer revocation via HTTP immediately empties MCP search/context including global.
	rec = doReq(http.MethodPost, "/api/v1/memory/access", map[string]any{"agentId": "agent-a", "revoked": true}, nil, "", "")
	if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), `"ok":true`) {
		t.Fatalf("revoke access: %d %s", rec.Code, rec.Body.String())
	}
	rec = doReq(http.MethodGet, "/api/v1/memory/status", nil, nil, "", "")
	_ = json.Unmarshal(rec.Body.Bytes(), &status)
	if len(status.Revocations) != 1 || status.Revocations[0].AgentID != "agent-a" || status.Revocations[0].ProjectID != "" {
		t.Fatalf("revocations status wrong: %+v", status.Revocations)
	}
	text, isErr = mcpTextOf(mcpReq(actorHeaders, "memory_search", map[string]any{"query": "全局"}))
	if isErr || strings.TrimSpace(text) != "[]" {
		t.Fatalf("revoked search must be empty: isErr=%v %s", isErr, text)
	}
	text, isErr = mcpTextOf(mcpReq(actorHeaders, "memory_context", map[string]any{}))
	if isErr || strings.TrimSpace(text) != "{}" {
		t.Fatalf("revoked context must be empty: %s", text)
	}
	rec = doReq(http.MethodPost, "/api/v1/memory/access", map[string]any{"agentId": "agent-a", "revoked": false}, nil, "", "")
	if rec.Code != http.StatusOK {
		t.Fatalf("restore access: %d %s", rec.Code, rec.Body.String())
	}
	text, isErr = mcpTextOf(mcpReq(actorHeaders, "memory_search", map[string]any{"query": "全局"}))
	if isErr || !strings.Contains(text, "外部共享全局事实") {
		t.Fatalf("restored search should see global: %s", text)
	}
	// Project revocation endpoint works independently (accepting both path and registered project UUID).
	rec = doReq(http.MethodPost, "/api/v1/memory/access", map[string]any{"projectId": proj.ID, "revoked": true}, nil, "", "")
	if rec.Code != http.StatusOK {
		t.Fatalf("revoke project by uuid: %d %s", rec.Code, rec.Body.String())
	}
	text, _ = mcpTextOf(mcpReq(actorHeaders, "memory_search", map[string]any{"query": "全局"}))
	if strings.TrimSpace(text) != "[]" {
		t.Fatalf("project revocation by uuid must empty search: %s", text)
	}
	rec = doReq(http.MethodPost, "/api/v1/memory/access", map[string]any{"projectId": projA, "revoked": false}, nil, "", "")
	if rec.Code != http.StatusOK {
		t.Fatalf("restore project by path: %d %s", rec.Code, rec.Body.String())
	}
	text, _ = mcpTextOf(mcpReq(actorHeaders, "memory_search", map[string]any{"query": "全局"}))
	if !strings.Contains(text, "外部共享全局事实") {
		t.Fatalf("restored project should see global again: %s", text)
	}

	// 6. Loopback and Origin enforcement.
	if rec := doReq(http.MethodPost, "/api/v1/memory/mcp", map[string]any{"jsonrpc": "2.0", "id": 1, "method": "ping"}, nil, "10.0.0.5:1234", ""); rec.Code != http.StatusForbidden {
		t.Fatalf("non-loopback MCP must be 403, got %d %s", rec.Code, rec.Body.String())
	}
	if rec := doReq(http.MethodPost, "/api/v1/memory/mcp", map[string]any{"jsonrpc": "2.0", "id": 1, "method": "ping"}, nil, "", "https://evil.example.com"); rec.Code != http.StatusForbidden {
		t.Fatalf("foreign origin MCP must be 403, got %d %s", rec.Code, rec.Body.String())
	}
	if rec := doReq(http.MethodPost, "/api/v1/memory/mcp", map[string]any{"jsonrpc": "2.0", "id": 1, "method": "ping"}, nil, "", "http://localhost:5173"); rec.Code != http.StatusForbidden {
		t.Fatalf("browser origin MCP must be 403, got %d %s", rec.Code, rec.Body.String())
	}
	rec = doReq(http.MethodPost, "/api/v1/memory/mcp", map[string]any{"jsonrpc": "2.0", "id": 1, "method": "ping"}, nil, "", "")
	if rec.Code != http.StatusOK {
		t.Fatalf("loopback no-origin MCP ping failed: %d %s", rec.Code, rec.Body.String())
	}

	// 7. enable-mcp / uninstall library integration.
	rec = doReq(http.MethodPost, "/api/v1/memory/enable-mcp", nil, nil, "", "")
	if rec.Code != http.StatusOK {
		t.Fatalf("enable-mcp: %d %s", rec.Code, rec.Body.String())
	}
	var enableResp struct {
		View   library.View `json:"view"`
		Sync   any          `json:"sync"`
		Status struct {
			Installed bool `json:"installed"`
		} `json:"status"`
	}
	_ = json.Unmarshal(rec.Body.Bytes(), &enableResp)
	if !enableResp.Status.Installed || enableResp.Sync == nil {
		t.Fatalf("enable-mcp response wrong: %s", rec.Body.String())
	}
	foundMCP := false
	for _, m := range enableResp.View.MCP {
		if m.Name == "clowder-memory" && m.Transport == "stdio" && m.Command == "/usr/local/bin/clowder" &&
			len(m.Args) == 2 && m.Args[0] == "mcp" && m.Args[1] == "memory" {
			foundMCP = true
		}
	}
	if !foundMCP {
		t.Fatalf("clowder-memory missing after enable-mcp: %+v", enableResp.View.MCP)
	}
	rec = doReq(http.MethodGet, "/api/v1/memory/status", nil, nil, "", "")
	_ = json.Unmarshal(rec.Body.Bytes(), &status)
	if !status.Installed {
		t.Fatal("status.installed should be true after enable-mcp")
	}

	// 8. Archive triggers Auto Dream through accounts provider pool and mock LLM; rollback restores duplicates.
	if _, err := eng.ArchiveTopic(ctx, topic.ID); err != nil {
		t.Fatalf("archive topic: %v", err)
	}
	var runs []memory.DreamRunView
	if !waitForServer(t, 4*time.Second, func() bool {
		rr := doReq(http.MethodGet, "/api/v1/memory/dreams", nil, nil, "", "")
		if rr.Code != http.StatusOK {
			return false
		}
		var res struct {
			Runs []memory.DreamRunView `json:"runs"`
		}
		_ = json.Unmarshal(rr.Body.Bytes(), &res)
		runs = res.Runs
		return len(runs) > 0
	}) {
		t.Fatal("archive dream did not produce a dream run")
	}
	if runs[0].ID == "" || runs[0].Summary == "" || runs[0].RolledBack {
		t.Fatalf("unexpected dream run: %+v", runs[0])
	}
	if _, err := time.Parse(time.RFC3339, runs[0].CreatedAt); err != nil {
		t.Fatalf("dream createdAt not RFC3339: %q", runs[0].CreatedAt)
	}
	mu.Lock()
	if llmCalls == 0 || llmAuths[0] != "Bearer "+apiKey || strings.Contains(llmBodies[0], apiKey) {
		t.Fatalf("accounts provider pool LLM call wrong: calls=%d auth=%v body=%s", llmCalls, llmAuths, llmBodies)
	}
	mu.Unlock()
	rec = doReq(http.MethodGet, "/api/v1/memory/items?q=Redis", nil, nil, "", "")
	_ = json.Unmarshal(rec.Body.Bytes(), &itemsResp)
	if len(itemsResp.Items) != 1 {
		t.Fatalf("dream should hide one duplicate from management active items: %+v", itemsResp.Items)
	}
	rec = doReq(http.MethodPost, "/api/v1/memory/dreams/"+runs[0].ID+"/rollback", nil, nil, "", "")
	if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), `"ok":true`) {
		t.Fatalf("dream rollback: %d %s", rec.Code, rec.Body.String())
	}
	rec = doReq(http.MethodGet, "/api/v1/memory/items?q=Redis", nil, nil, "", "")
	_ = json.Unmarshal(rec.Body.Bytes(), &itemsResp)
	if len(itemsResp.Items) != 2 {
		t.Fatalf("rollback should restore both duplicates: %+v", itemsResp.Items)
	}
	rec = doReq(http.MethodPost, "/api/v1/memory/dreams/missing/rollback", nil, nil, "", "")
	if rec.Code == http.StatusOK || !strings.Contains(rec.Body.String(), `"error"`) {
		t.Fatalf("missing dream rollback should fail: %d %s", rec.Code, rec.Body.String())
	}
	rec = doReq(http.MethodGet, "/api/v1/memory/dreams", nil, nil, "", "")
	var dreamsResp struct {
		Runs []memory.DreamRunView `json:"runs"`
	}
	_ = json.Unmarshal(rec.Body.Bytes(), &dreamsResp)
	if len(dreamsResp.Runs) == 0 || !dreamsResp.Runs[0].RolledBack {
		t.Fatalf("dream rolledBack flag not visible: %+v", dreamsResp.Runs)
	}

	// 9. uninstall removes library MCP and flips installed false.
	rec = doReq(http.MethodPost, "/api/v1/memory/uninstall", nil, nil, "", "")
	if rec.Code != http.StatusOK {
		t.Fatalf("uninstall: %d %s", rec.Code, rec.Body.String())
	}
	_ = json.Unmarshal(rec.Body.Bytes(), &enableResp)
	if enableResp.Status.Installed {
		t.Fatal("status.installed should be false after uninstall")
	}
	for _, m := range enableResp.View.MCP {
		if m.Name == "clowder-memory" {
			t.Fatalf("clowder-memory still present after uninstall: %+v", m)
		}
	}

	// 10. Config/items persist across server restart on the same data dir.
	if err := srv.Close(); err != nil {
		t.Fatalf("close srv: %v", err)
	}
	closed = true
	srv2 := New(st, nil, runtime.NewDefaultRegistry())
	srv2.SetAccountsManager(acctMgr)
	srv2.SetLibraryManager(libMgr)
	defer srv2.Close()
	if srv2.memoryService().WorkerRunning() {
		t.Fatal("memory worker must stay deferred on New() until StartScheduler() for hot handover safety")
	}
	srv2.StartScheduler()
	if !srv2.memoryService().WorkerRunning() {
		t.Fatal("StartScheduler() must resume memory worker when config.Enabled=true")
	}
	srv2.SetDraining()
	if srv2.memoryService().WorkerRunning() {
		t.Fatal("SetDraining() must pause memory worker immediately during handover drain")
	}
	rec = func() *httptest.ResponseRecorder {
		req := httptest.NewRequest(http.MethodGet, "/api/v1/memory/status", nil)
		req.Host = "127.0.0.1:3030"
		req.RemoteAddr = "127.0.0.1:54321"
		rr := httptest.NewRecorder()
		srv2.Handler().ServeHTTP(rr, req)
		return rr
	}()
	if rec.Code != http.StatusOK {
		t.Fatalf("restart status: %d %s", rec.Code, rec.Body.String())
	}
	_ = json.Unmarshal(rec.Body.Bytes(), &status)
	if status.Config != newCfg {
		t.Fatalf("config not restored after restart: %+v", status.Config)
	}
	req := httptest.NewRequest(http.MethodGet, "/api/v1/memory/items", nil)
	req.Host = "127.0.0.1:3030"
	req.RemoteAddr = "127.0.0.1:54321"
	rr := httptest.NewRecorder()
	srv2.Handler().ServeHTTP(rr, req)
	if rr.Code != http.StatusOK || !strings.Contains(rr.Body.String(), "外部共享全局事实") {
		t.Fatalf("items not restored after restart: %d %s", rr.Code, rr.Body.String())
	}
}

func waitForServer(t *testing.T, timeout time.Duration, fn func() bool) bool {
	t.Helper()
	deadline := time.Now().Add(timeout)
	for time.Now().Before(deadline) {
		if fn() {
			return true
		}
		time.Sleep(25 * time.Millisecond)
	}
	return fn()
}

func TestMemoryEndpointsRejectRemoteRelayAndKeepLocalWebAccess(t *testing.T) {
	srv, _ := newTestSecurityServer(t)
	h := srv.Handler()
	do := func(method, path, body string, remote bool, host, origin string) *httptest.ResponseRecorder {
		t.Helper()
		req := httptest.NewRequest(method, path, strings.NewReader(body))
		req.Host = host
		req.RemoteAddr = "127.0.0.1:54321"
		if body != "" {
			req.Header.Set("Content-Type", "application/json")
		}
		if origin != "" {
			req.Header.Set("Origin", origin)
		}
		if remote {
			req = req.WithContext(relay.WithRemoteTunnel(req.Context()))
		}
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, req)
		return rec
	}

	// Entire /api/v1/memory namespace, including MCP and management, must reject relay-forwarded requests.
	remoteCases := []struct {
		method string
		path   string
		body   string
	}{
		{http.MethodPost, "/api/v1/memory/mcp", `{"jsonrpc":"2.0","id":1,"method":"ping"}`},
		{http.MethodGet, "/api/v1/memory/status", ""},
		{http.MethodPut, "/api/v1/memory/config", `{}`},
		{http.MethodPost, "/api/v1/memory/enable-mcp", ""},
		{http.MethodPost, "/api/v1/memory/uninstall", ""},
		{http.MethodGet, "/api/v1/memory/items", ""},
		{http.MethodPut, "/api/v1/memory/items/m1", `{"text":"x"}`},
		{http.MethodDelete, "/api/v1/memory/items/m1", ""},
		{http.MethodGet, "/api/v1/memory/dreams", ""},
		{http.MethodPost, "/api/v1/memory/dreams/r1/rollback", ""},
		{http.MethodPost, "/api/v1/memory/access", `{"agentId":"a","revoked":true}`},
		{http.MethodGet, "/api/v1/%6demory/status", ""},
		{http.MethodGet, "/api/v1/memory/unknown", ""},
	}
	for _, tc := range remoteCases {
		rec := do(tc.method, tc.path, tc.body, true, "127.0.0.1:3030", "")
		if rec.Code != http.StatusForbidden {
			t.Fatalf("remote %s %s: expected 403, got %d (%s)", tc.method, tc.path, rec.Code, rec.Body.String())
		}
	}

	// Local same-origin Web management remains allowed with CORS headers.
	origin := "http://127.0.0.1:3030"
	for _, path := range []string{"/api/v1/memory/status", "/api/v1/memory/items", "/api/v1/memory/dreams"} {
		rec := do(http.MethodGet, path, "", false, "127.0.0.1:3030", origin)
		if rec.Code != http.StatusOK {
			t.Fatalf("local same-origin %s: expected 200, got %d (%s)", path, rec.Code, rec.Body.String())
		}
		if got := rec.Header().Get("Access-Control-Allow-Origin"); got != origin {
			t.Fatalf("local same-origin %s ACAO=%q want %q", path, got, origin)
		}
	}

	// Local stdio MCP (loopback, no Origin) remains allowed; browser/foreign origins stay blocked.
	if rec := do(http.MethodPost, "/api/v1/memory/mcp", `{"jsonrpc":"2.0","id":1,"method":"ping"}`, false, "127.0.0.1:3030", ""); rec.Code != http.StatusOK {
		t.Fatalf("local stdio MCP ping: expected 200, got %d (%s)", rec.Code, rec.Body.String())
	}
	if rec := do(http.MethodPost, "/api/v1/memory/mcp", `{"jsonrpc":"2.0","id":1,"method":"ping"}`, false, "127.0.0.1:3030", origin); rec.Code != http.StatusForbidden {
		t.Fatalf("browser-origin MCP: expected 403, got %d (%s)", rec.Code, rec.Body.String())
	}
	if rec := do(http.MethodGet, "/api/v1/memory/status", "", false, "rebind.evil.example:3030", ""); rec.Code != http.StatusForbidden {
		t.Fatalf("DNS-rebinding Host memory request: expected 403, got %d (%s)", rec.Code, rec.Body.String())
	}
	if rec := do(http.MethodGet, "/api/v1/memory/status", "", false, "127.0.0.1:3030", "https://evil.example.com"); rec.Code != http.StatusForbidden {
		t.Fatalf("foreign-origin memory management: expected 403, got %d (%s)", rec.Code, rec.Body.String())
	}
}

var _ = errors.Is
