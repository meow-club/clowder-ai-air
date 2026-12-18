package memory

import (
	"bytes"
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

type fakePool struct {
	mu      sync.Mutex
	binding string
	cfg     ProviderConfig
}

func (p *fakePool) ProviderBindings() []ProviderOption {
	p.mu.Lock()
	defer p.mu.Unlock()
	models := append([]string{}, p.cfg.Models...)
	if models == nil {
		models = []string{}
	}
	return []ProviderOption{{BindingID: p.binding, Label: "Mock · 默认 Key · sk-••••1234", Models: models}}
}

func (p *fakePool) ResolveProviderBinding(id string) (ProviderConfig, error) {
	p.mu.Lock()
	defer p.mu.Unlock()
	if id != p.binding {
		return ProviderConfig{}, errors.New("not found")
	}
	return p.cfg, nil
}

func (p *fakePool) setConfig(cfg ProviderConfig) {
	p.mu.Lock()
	p.cfg = cfg
	p.mu.Unlock()
}

func chatResponseJSON(content any) string {
	var text string
	if s, ok := content.(string); ok {
		text = s
	} else {
		b, _ := json.Marshal(content)
		text = string(b)
	}
	b, _ := json.Marshal(map[string]any{
		"choices": []any{map[string]any{
			"message": map[string]any{"role": "assistant", "content": text},
		}},
	})
	return string(b)
}

func waitFor(t *testing.T, timeout time.Duration, fn func() bool) bool {
	t.Helper()
	deadline := time.Now().Add(timeout)
	for time.Now().Before(deadline) {
		if fn() {
			return true
		}
		time.Sleep(20 * time.Millisecond)
	}
	return fn()
}

func mustOpen(t *testing.T, dir string, opts ...Option) *Service {
	t.Helper()
	svc, err := NewService(dir, opts...)
	if err != nil {
		t.Fatalf("NewService: %v", err)
	}
	t.Cleanup(func() { _ = svc.Close() })
	return svc
}

func TestDefaultOffPersistenceAndStatus(t *testing.T) {
	dir := t.TempDir()
	svc := mustOpen(t, dir)
	if svc.WorkerRunning() {
		t.Fatal("default config must not start background worker")
	}
	if _, err := os.Stat(filepath.Join(dir, "memory.db")); err != nil {
		t.Fatalf("memory.db not created: %v", err)
	}
	ctx := context.Background()
	st, err := svc.Status(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if !st.Installed || st.Config.Enabled || st.Config.HourlyTokens <= 0 || st.Config.DailyTokens <= 0 {
		t.Fatalf("unexpected default status: %+v", st)
	}
	if len(st.MCP.Args) != 2 || st.MCP.Args[0] != "mcp" || st.MCP.Args[1] != "memory" {
		t.Fatalf("unexpected mcp info: %+v", st.MCP)
	}
	actor := Actor{Agent: "agent-a", Project: filepath.Join(dir, "proj-a")}
	saved, err := svc.Save(ctx, actor, Input{Text: "偏好简洁的中文回复", Kind: KindPreference})
	if err != nil {
		t.Fatalf("save: %v", err)
	}
	if saved.Scope != ScopeGlobal || saved.ID == "" {
		t.Fatalf("unexpected saved memory: %+v", saved)
	}
	cfg := DefaultConfig()
	cfg.Enabled = true
	cfg.ProviderBindingID = "provkey:p:k"
	cfg.Model = "model-a"
	cfg.HourlyTokens = 1234
	cfg.DailyTokens = 5678
	if _, err := svc.SetConfig(ctx, cfg); err != nil {
		t.Fatalf("SetConfig: %v", err)
	}
	if !svc.WorkerRunning() {
		t.Fatal("enabled config should start the single worker")
	}
	if _, err := svc.SetConfig(ctx, DefaultConfig()); err != nil {
		t.Fatalf("disable SetConfig: %v", err)
	}
	if svc.WorkerRunning() {
		t.Fatal("disabled config must cancel the worker")
	}
	if err := svc.Close(); err != nil {
		t.Fatal(err)
	}
	if svc.WorkerRunning() {
		t.Fatal("closed service must not keep worker")
	}
	svc2 := mustOpen(t, dir)
	st2, err := svc2.Status(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if st2.Config.HourlyTokens != DefaultConfig().HourlyTokens || st2.Config.Enabled {
		t.Fatalf("expected disabled config persisted/restored after Close, got %+v", st2.Config)
	}
	items, err := svc2.ListItems(ctx, "")
	if err != nil || len(items) != 1 || items[0].Text != "偏好简洁的中文回复" {
		t.Fatalf("expected persisted item, err=%v items=%+v", err, items)
	}
	if items[0].UpdatedAt == "" || !strings.Contains(items[0].UpdatedAt, "T") {
		t.Fatalf("updatedAt not RFC3339: %q", items[0].UpdatedAt)
	}
}

func TestScopeIsolationRevocationAndPersistence(t *testing.T) {
	dir := t.TempDir()
	svc := mustOpen(t, dir)
	ctx := context.Background()
	projA := filepath.Join(dir, "proj-a")
	projB := filepath.Join(dir, "proj-b")
	a := Actor{Agent: "agent-a", Project: projA}
	b := Actor{Agent: "agent-b", Project: projB}
	c := Actor{Agent: "agent-a", Project: projB} // same agent, different project

	global, err := svc.Save(ctx, a, Input{Text: "全局约定 alpha-global", Kind: KindFact, Scope: ScopeGlobal})
	if err != nil {
		t.Fatal(err)
	}
	projAItem, err := svc.Save(ctx, a, Input{Text: "项目 A 约定 alpha-proj", Kind: KindFact, Scope: ScopeProject})
	if err != nil {
		t.Fatal(err)
	}
	agentAItem, err := svc.Save(ctx, a, Input{Text: "成员 A 约定 alpha-agent", Kind: KindFact, Scope: ScopeAgent})
	if err != nil {
		t.Fatal(err)
	}
	projBItem, err := svc.Save(ctx, b, Input{Text: "项目 B 约定 beta-proj", Kind: KindFact, Scope: ScopeProject})
	if err != nil {
		t.Fatal(err)
	}
	agentBItem, err := svc.Save(ctx, b, Input{Text: "成员 B 约定 beta-agent", Kind: KindFact, Scope: ScopeAgent})
	if err != nil {
		t.Fatal(err)
	}

	find := func(list []Memory, id string) bool {
		for _, m := range list {
			if m.ID == id {
				return true
			}
		}
		return false
	}
	listA, err := svc.Search(ctx, a, Query{Limit: 50})
	if err != nil {
		t.Fatal(err)
	}
	if !find(listA, global.ID) || !find(listA, projAItem.ID) || !find(listA, agentAItem.ID) ||
		find(listA, projBItem.ID) || find(listA, agentBItem.ID) {
		t.Fatalf("project A visibility wrong: %+v", listA)
	}
	listC, err := svc.Search(ctx, c, Query{Limit: 50})
	if err != nil {
		t.Fatal(err)
	}
	if !find(listC, global.ID) || !find(listC, projBItem.ID) || !find(listC, agentAItem.ID) ||
		find(listC, projAItem.ID) || find(listC, agentBItem.ID) {
		t.Fatalf("mixed actor visibility wrong: %+v", listC)
	}

	// Scope / project forging and cross-id operations are denied.
	if _, err := svc.Save(ctx, a, Input{Text: "forge", Kind: KindFact, Scope: ScopeProject, Project: projB}); !errors.Is(err, ErrDenied) {
		t.Fatalf("expected forged project denied, got %v", err)
	}
	if _, err := svc.Save(ctx, Actor{}, Input{Text: "external project", Kind: KindFact, Scope: ScopeProject}); !errors.Is(err, ErrDenied) {
		t.Fatalf("expected external project scope denied, got %v", err)
	}
	if _, err := svc.Save(ctx, Actor{}, Input{Text: "external agent", Kind: KindFact, Scope: ScopeAgent}); !errors.Is(err, ErrDenied) {
		t.Fatalf("expected external agent scope denied, got %v", err)
	}
	if ext, err := svc.Save(ctx, Actor{}, Input{Text: "外部共享全局记忆", Kind: KindFact}); err != nil || ext.Scope != ScopeGlobal {
		t.Fatalf("expected external global save, err=%v mem=%+v", err, ext)
	}
	if _, err := svc.Save(ctx, a, Input{ID: projBItem.ID, Text: "跨项目改写"}); !errors.Is(err, ErrDenied) {
		t.Fatalf("expected cross-project update denied, got %v", err)
	}
	if _, err := svc.Save(ctx, a, Input{ID: agentBItem.ID, Text: "跨成员改写"}); !errors.Is(err, ErrDenied) {
		t.Fatalf("expected cross-agent update denied, got %v", err)
	}
	if err := svc.Forget(ctx, a, projBItem.ID); !errors.Is(err, ErrDenied) {
		t.Fatalf("expected cross-project forget denied, got %v", err)
	}

	// Revoke agent A: all MCP-visible search results become empty, including global; save/forget denied.
	if err := svc.SetAccess(ctx, "", "agent-a", true); err != nil {
		t.Fatalf("revoke agent: %v", err)
	}
	revokedList, err := svc.Search(ctx, a, Query{Limit: 50})
	if err != nil || len(revokedList) != 0 {
		t.Fatalf("revoked agent search must be empty: err=%v list=%+v", err, revokedList)
	}
	if _, err := svc.Save(ctx, a, Input{Text: "撤销后仍尝试保存", Kind: KindFact}); !errors.Is(err, ErrDenied) {
		t.Fatalf("revoked save should deny: %v", err)
	}
	if err := svc.Forget(ctx, a, global.ID); !errors.Is(err, ErrDenied) {
		t.Fatalf("revoked forget should deny: %v", err)
	}
	// Actor C shares agent A so is revoked too; actor B is unaffected.
	if list, _ := svc.Search(ctx, c, Query{}); len(list) != 0 {
		t.Fatalf("agent-a under another project should also be revoked: %+v", list)
	}
	if list, _ := svc.Search(ctx, b, Query{Limit: 50}); len(list) < 2 {
		t.Fatalf("unrelated actor B should remain visible: %+v", list)
	}
	st, _ := svc.Status(ctx)
	if len(st.Revocations) != 1 || st.Revocations[0].AgentID != "agent-a" || st.Revocations[0].ProjectID != "" {
		t.Fatalf("revocations not persisted in status: %+v", st.Revocations)
	}
	// Restore agent A, then revoke project A.
	if err := svc.SetAccess(ctx, "", "agent-a", false); err != nil {
		t.Fatal(err)
	}
	if list, _ := svc.Search(ctx, a, Query{Limit: 50}); len(list) != 4 {
		t.Fatalf("restored agent should see 4 visible memories: %+v", list)
	}
	if err := svc.SetAccess(ctx, projA, "", true); err != nil {
		t.Fatalf("revoke project: %v", err)
	}
	if list, _ := svc.Search(ctx, a, Query{Limit: 50}); len(list) != 0 {
		t.Fatalf("revoked project search must be empty including global: %+v", list)
	}
	if list, _ := svc.Search(ctx, c, Query{Limit: 50}); len(list) < 3 {
		t.Fatalf("other project with same agent should not be revoked by project A: %+v", list)
	}
	if err := svc.Close(); err != nil {
		t.Fatal(err)
	}
	// Reopen: project revocation persists.
	svc2 := mustOpen(t, dir)
	if list, _ := svc2.Search(ctx, a, Query{Limit: 50}); len(list) != 0 {
		t.Fatalf("project revocation must persist across reopen: %+v", list)
	}
	if err := svc2.SetAccess(ctx, projA, "", false); err != nil {
		t.Fatal(err)
	}
	if list, _ := svc2.Search(ctx, a, Query{Limit: 50}); len(list) != 4 {
		t.Fatalf("project restore failed after reopen: %+v", list)
	}
}

func TestSecretsRejectedAndSanitized(t *testing.T) {
	dir := t.TempDir()
	events := make(chan Event, 4)
	svc := mustOpen(t, dir, WithEvents(events))
	ctx := context.Background()
	actor := Actor{Agent: "agent-a", Project: filepath.Join(dir, "p")}
	secret := "sk-live-supersecret123456"
	if _, err := svc.Save(ctx, actor, Input{Text: "api key: " + secret, Kind: KindFact}); !errors.Is(err, ErrInvalid) {
		t.Fatalf("expected secret save rejected, got %v", err)
	}
	good, err := svc.Save(ctx, actor, Input{Text: "构建使用 go test", Kind: KindFact})
	if err != nil {
		t.Fatal(err)
	}
	if err := svc.UpdateItem(ctx, good.ID, "token: "+secret, KindFact); !errors.Is(err, ErrInvalid) {
		t.Fatalf("expected secret update rejected, got %v", err)
	}
	ev := Event{Kind: "turn", TopicID: "topic-1", AgentID: actor.Agent, Project: actor.Project, Channel: "public", UserText: "token: " + secret, AssistantText: "password= " + secret}
	san := sanitizeEvent(ev)
	if strings.Contains(san.UserText+san.AssistantText, secret) {
		t.Fatalf("sanitizeEvent leaked secret: %+v", san)
	}
	st, err := svc.ensureOpen()
	if err != nil {
		t.Fatal(err)
	}
	if err := st.write(ctx, func(tx *sql.Tx) error { return nil }); err != nil {
		t.Fatal(err)
	}
	// Queue the sanitized event while automation is off, then inspect raw DB bytes.
	_ = st.write(ctx, func(tx *sql.Tx) error {
		return enqueueTx(ctx, st, tx, "extract", actor, san, nil)
	})
	for _, suffix := range []string{"", "-wal"} {
		raw, _ := os.ReadFile(filepath.Join(dir, "memory.db"+suffix))
		if bytes.Contains(raw, []byte(secret)) {
			t.Fatalf("secret leaked into memory.db%s", suffix)
		}
	}
}

func TestHybridRecallGraphAndIndexes(t *testing.T) {
	dir := t.TempDir()
	svc := mustOpen(t, dir)
	ctx := context.Background()
	project := filepath.Join(dir, "proj")
	actor := Actor{Agent: "agent-a", Project: project}
	m1, err := svc.Save(ctx, actor, Input{
		Text:     "PostgreSQL database listens on port 5432",
		Kind:     KindReference,
		Scope:    ScopeProject,
		Tags:     []string{"alpha"},
		Entities: []string{"postgres", "alpha"},
	})
	if err != nil {
		t.Fatal(err)
	}
	m2, err := svc.Save(ctx, actor, Input{
		Text:     "The alpha team runs nightly backups with pgBackRest",
		Kind:     KindProcedure,
		Scope:    ScopeProject,
		Tags:     []string{"alpha"},
		Entities: []string{"alpha", "backup"},
	})
	if err != nil {
		t.Fatal(err)
	}
	res, err := svc.Search(ctx, actor, Query{Query: "PostgreSQL", Limit: 10})
	if err != nil {
		t.Fatal(err)
	}
	var has1, has2 bool
	for _, m := range res {
		if m.ID == m1.ID {
			has1 = true
		}
		if m.ID == m2.ID {
			has2 = true
		}
	}
	if !has1 || !has2 {
		t.Fatalf("hybrid graph recall should include seed and entity-linked memory: %+v", res)
	}
	st, _ := svc.ensureOpen()
	var fts, emb, ents, edges int
	_ = st.db.QueryRow(`SELECT count(*) FROM memories_fts`).Scan(&fts)
	_ = st.db.QueryRow(`SELECT count(*) FROM memory_embeddings`).Scan(&emb)
	_ = st.db.QueryRow(`SELECT count(*) FROM memory_entities`).Scan(&ents)
	_ = st.db.QueryRow(`SELECT count(*) FROM memory_edges`).Scan(&edges)
	if fts < 2 || emb < 2 || ents < 2 || edges < 1 {
		t.Fatalf("derived index rows missing: fts=%d emb=%d ents=%d edges=%d", fts, emb, ents, edges)
	}
	if m2.Scope != ScopeProject || m2.ProjectID != project || m2.AgentID != "" {
		t.Fatalf("unexpected item metadata: %+v", m2)
	}

	// Forget/delete must remove all derived index dependencies and never appear in recall.
	if err := svc.Forget(ctx, actor, m1.ID); err != nil {
		t.Fatalf("forget: %v", err)
	}
	for _, table := range []string{"memories_fts", "memory_embeddings", "memory_entities", "memory_edges"} {
		var n int
		col := "memory_id"
		if table == "memories_fts" {
			col = "rowid"
		}
		if err := st.db.QueryRow("SELECT count(*) FROM "+table+" WHERE "+col+"=(SELECT rowid FROM memories WHERE id=?)", m1.ID).Scan(&n); err != nil {
			t.Fatalf("count %s: %v", table, err)
		}
		if n != 0 {
			t.Fatalf("forgotten memory left %d derived rows in %s", n, table)
		}
	}
	if res, err := svc.Search(ctx, actor, Query{Query: "PostgreSQL", Limit: 10}); err != nil {
		t.Fatal(err)
	} else {
		for _, m := range res {
			if m.ID == m1.ID {
				t.Fatalf("forgotten memory recalled: %+v", res)
			}
		}
	}
	if err := svc.DeleteItem(ctx, m2.ID); err != nil {
		t.Fatalf("delete item: %v", err)
	}
	for _, table := range []string{"memories_fts", "memory_embeddings", "memory_entities", "memory_edges"} {
		var n int
		col := "memory_id"
		if table == "memories_fts" {
			col = "rowid"
		}
		if err := st.db.QueryRow("SELECT count(*) FROM "+table+" WHERE "+col+"=(SELECT rowid FROM memories WHERE id=?)", m2.ID).Scan(&n); err != nil {
			t.Fatalf("count %s after delete: %v", table, err)
		}
		if n != 0 {
			t.Fatalf("deleted memory left %d derived rows in %s", n, table)
		}
	}
}

func mcpCallRaw(t *testing.T, svc *Service, actor Actor, remoteAddr, origin, method string, params any, id any) (int, map[string]any) {
	t.Helper()
	reqBody := map[string]any{"jsonrpc": "2.0", "method": method}
	if id != nil {
		reqBody["id"] = id
	}
	if params != nil {
		reqBody["params"] = params
	}
	b, _ := json.Marshal(reqBody)
	req := httptest.NewRequest(http.MethodPost, "/api/v1/memory/mcp", bytes.NewReader(b))
	req.Header.Set("Content-Type", "application/json")
	if remoteAddr == "" {
		remoteAddr = "127.0.0.1:54321"
	}
	req.RemoteAddr = remoteAddr
	if origin != "" {
		req.Header.Set("Origin", origin)
	}
	rec := httptest.NewRecorder()
	svc.ServeMCP(rec, req, actor)
	var resp map[string]any
	if rec.Body.Len() > 0 {
		_ = json.Unmarshal(rec.Body.Bytes(), &resp)
	}
	return rec.Code, resp
}

func mcpToolText(t *testing.T, svc *Service, actor Actor, name string, args any) (string, bool) {
	t.Helper()
	code, resp := mcpCallRaw(t, svc, actor, "", "", "tools/call", map[string]any{"name": name, "arguments": args}, 1)
	if code != http.StatusOK {
		t.Fatalf("tools/call status=%d resp=%v", code, resp)
	}
	if rpcErr, ok := resp["error"]; ok {
		t.Fatalf("unexpected rpc error: %v", rpcErr)
	}
	res := resp["result"].(map[string]any)
	content := res["content"].([]any)
	text := content[0].(map[string]any)["text"].(string)
	isErr, _ := res["isError"].(bool)
	return text, isErr
}

func TestMCPFourToolsAndRevocation(t *testing.T) {
	dir := t.TempDir()
	svc := mustOpen(t, dir)
	ctx := context.Background()
	projA := filepath.Join(dir, "proj-a")
	projB := filepath.Join(dir, "proj-b")
	a := Actor{Agent: "agent-a", Project: projA}
	b := Actor{Agent: "agent-b", Project: projB}

	code, resp := mcpCallRaw(t, svc, a, "", "", "initialize", map[string]any{"protocolVersion": "2025-03-26"}, 1)
	if code != http.StatusOK || resp["result"].(map[string]any)["protocolVersion"] == nil {
		t.Fatalf("initialize failed: %d %v", code, resp)
	}
	code, _ = mcpCallRaw(t, svc, a, "", "", "notifications/initialized", nil, nil)
	if code != http.StatusAccepted {
		t.Fatalf("expected 202 for notification, got %d", code)
	}
	code, resp = mcpCallRaw(t, svc, a, "", "", "tools/list", nil, 2)
	tools := resp["result"].(map[string]any)["tools"].([]any)
	if code != http.StatusOK || len(tools) != 4 {
		t.Fatalf("expected 4 tools, got %d: %v", len(tools), resp)
	}
	want := []string{"memory_search", "memory_save", "memory_forget", "memory_context"}
	for i, raw := range tools {
		if got := raw.(map[string]any)["name"]; got != want[i] {
			t.Fatalf("tool[%d]=%v want %s", i, got, want[i])
		}
	}

	text, isErr := mcpToolText(t, svc, a, "memory_save", map[string]any{"text": "项目约定: 使用 SQLite", "kind": "fact", "scope": "project", "tags": []string{"db"}})
	if isErr || !strings.Contains(text, "项目约定") {
		t.Fatalf("mcp save failed: isErr=%v text=%s", isErr, text)
	}
	var saved Memory
	if err := json.Unmarshal([]byte(text), &saved); err != nil || saved.ID == "" || saved.Scope != ScopeProject {
		t.Fatalf("bad save result: %v %+v", err, saved)
	}
	other, err := svc.Save(ctx, b, Input{Text: "B 项目私有约定", Kind: KindFact, Scope: ScopeProject})
	if err != nil {
		t.Fatal(err)
	}
	if _, isErr = mcpToolText(t, svc, a, "memory_save", map[string]any{"text": "forged", "project": projB}); !isErr {
		t.Fatal("forged project save must be denied")
	}
	if _, isErr = mcpToolText(t, svc, Actor{}, "memory_save", map[string]any{"text": "no ctx", "scope": "project"}); !isErr {
		t.Fatal("no-context project save must be denied")
	}
	if text, isErr = mcpToolText(t, svc, Actor{}, "memory_save", map[string]any{"text": "外部共享事实", "kind": "fact"}); isErr || !strings.Contains(text, `"scope":"global"`) {
		t.Fatalf("no-context global save should work: %s", text)
	}
	if _, isErr = mcpToolText(t, svc, a, "memory_forget", map[string]any{"id": other.ID}); !isErr {
		t.Fatal("cross-project forget must be denied")
	}
	text, isErr = mcpToolText(t, svc, a, "memory_search", map[string]any{"query": "SQLite", "scope": "project"})
	if isErr || !strings.Contains(text, saved.ID) || strings.Contains(text, other.ID) {
		t.Fatalf("search result wrong: %s", text)
	}
	text, isErr = mcpToolText(t, svc, a, "memory_context", map[string]any{})
	var ctxObj struct {
		Identity Actor `json:"identity"`
	}
	if isErr || json.Unmarshal([]byte(text), &ctxObj) != nil || ctxObj.Identity.Agent != "agent-a" || ctxObj.Identity.Project != projA {
		t.Fatalf("context wrong: %s", text)
	}
	if err := svc.SetAccess(ctx, "", "agent-a", true); err != nil {
		t.Fatal(err)
	}
	text, isErr = mcpToolText(t, svc, a, "memory_search", map[string]any{"query": "SQLite"})
	if isErr || strings.TrimSpace(text) != "[]" {
		t.Fatalf("revoked search must be empty [], got isErr=%v text=%s", isErr, text)
	}
	text, isErr = mcpToolText(t, svc, a, "memory_context", map[string]any{})
	if isErr || strings.TrimSpace(text) != "{}" {
		t.Fatalf("revoked context must be empty {}, got %s", text)
	}
	if _, isErr = mcpToolText(t, svc, a, "memory_save", map[string]any{"text": "revoked save", "scope": "global"}); !isErr {
		t.Fatal("revoked save must fail")
	}
	if err := svc.SetAccess(ctx, "", "agent-a", false); err != nil {
		t.Fatal(err)
	}
	// Project revocation also empties search and context, including global entries.
	if err := svc.SetAccess(ctx, projA, "", true); err != nil {
		t.Fatal(err)
	}
	text, isErr = mcpToolText(t, svc, a, "memory_search", map[string]any{"query": "外部"})
	if isErr || strings.TrimSpace(text) != "[]" {
		t.Fatalf("project-revoked search must be empty [], got isErr=%v text=%s", isErr, text)
	}
	text, isErr = mcpToolText(t, svc, a, "memory_context", map[string]any{})
	if isErr || strings.TrimSpace(text) != "{}" {
		t.Fatalf("project-revoked context must be empty {}, got isErr=%v text=%s", isErr, text)
	}
	if _, isErr = mcpToolText(t, svc, a, "memory_search", map[string]any{"query": "外部", "project": projB}); !isErr {
		t.Fatal("forged project search under project revocation must be denied")
	}
	if err := svc.SetAccess(ctx, projA, "", false); err != nil {
		t.Fatal(err)
	}
	if text, _ = mcpToolText(t, svc, a, "memory_forget", map[string]any{"id": saved.ID}); !strings.Contains(text, `"forgotten":true`) {
		t.Fatalf("forget failed: %s", text)
	}
	if text, _ = mcpToolText(t, svc, a, "memory_search", map[string]any{"query": "SQLite", "scope": "project"}); strings.Contains(text, saved.ID) {
		t.Fatalf("forgotten memory still searchable: %s", text)
	}

	// Loopback and Origin enforcement.
	if code, _ := mcpCallRaw(t, svc, a, "10.0.0.9:1234", "", "ping", nil, 1); code != http.StatusForbidden {
		t.Fatalf("non-loopback must be 403, got %d", code)
	}
	if code, _ := mcpCallRaw(t, svc, a, "", "https://evil.example.com", "ping", nil, 1); code != http.StatusForbidden {
		t.Fatalf("foreign origin must be 403, got %d", code)
	}
	if code, _ := mcpCallRaw(t, svc, a, "", "http://localhost:5173", "ping", nil, 1); code != http.StatusForbidden {
		t.Fatalf("browser origin must be 403 for MCP, got %d", code)
	}
}

func TestMockLLMIncrementalExtractionBudgetAndBackoff(t *testing.T) {
	dir := t.TempDir()
	proj := filepath.Join(dir, "proj-a")
	actor := Actor{Agent: "agent-a", Project: proj}
	ctx := context.Background()
	const apiKey = "test-secret-key-1234"
	const leakSecret = "sk-live-abcdef123456"

	var mu sync.Mutex
	calls := 0
	var bodies []string
	var auths []string
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/chat/completions" {
			http.Error(w, "not found", 404)
			return
		}
		raw, _ := io.ReadAll(r.Body)
		mu.Lock()
		calls++
		call := calls
		bodies = append(bodies, string(raw))
		auths = append(auths, r.Header.Get("Authorization"))
		mu.Unlock()
		var analysis Analysis
		if call == 1 {
			analysis = Analysis{
				Summary: "第一轮摘要",
				Facts: []Fact{
					{Text: "项目 A 使用独立 memory.db", Kind: KindFact, Tags: []string{"db"}},
					{Text: "api key: " + leakSecret, Kind: KindFact},
				},
			}
		} else {
			analysis = Analysis{Summary: "第二轮摘要", Facts: []Fact{{Text: "增量事实：端口 8080", Kind: KindFact}}}
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(chatResponseJSON(analysis)))
	}))
	defer server.Close()

	pool := &fakePool{binding: "provkey:mock:key1"}
	pool.setConfig(ProviderConfig{
		BindingID: "provkey:mock:key1",
		Label:     "Mock",
		BaseURL:   server.URL,
		APIKey:    apiKey,
		Protocol:  "openai-completions",
		Models:    []string{"mock-model"},
	})
	events := make(chan Event, 8)
	svc := mustOpen(t, dir, WithEvents(events), WithProviderPool(pool))
	cfg := Config{Enabled: true, ProviderBindingID: "provkey:mock:key1", Model: "mock-model", HourlyTokens: 100000, DailyTokens: 1000000}
	if _, err := svc.SetConfig(ctx, cfg); err != nil {
		t.Fatal(err)
	}
	events <- Event{Kind: "turn", TopicID: "topic-1", AgentID: actor.Agent, Project: actor.Project, Channel: "public", MessageID: "m1", UserText: "记住 token: " + leakSecret, AssistantText: "好的，已记录"}
	if !waitFor(t, 4*time.Second, func() bool {
		items, _ := svc.ListItems(ctx, "")
		for _, it := range items {
			if strings.Contains(it.Text, "第一轮摘要") {
				return true
			}
		}
		return false
	}) {
		t.Fatal("mock extraction did not persist summary/facts")
	}
	mu.Lock()
	gotCalls := calls
	body1 := bodies[0]
	auth1 := auths[0]
	mu.Unlock()
	if gotCalls != 1 || auth1 != "Bearer "+apiKey {
		t.Fatalf("unexpected llm call count/auth: calls=%d auth=%q", gotCalls, auth1)
	}
	if strings.Contains(body1, leakSecret) {
		t.Fatalf("secret was forwarded to LLM prompt: %s", body1)
	}
	if !strings.Contains(body1, "[redacted]") {
		t.Fatalf("expected redacted marker in prompt: %s", body1)
	}
	items, _ := svc.ListItems(ctx, "")
	texts := []string{}
	for _, it := range items {
		texts = append(texts, it.Text)
	}
	joined := strings.Join(texts, "\n")
	if !strings.Contains(joined, "项目 A 使用独立 memory.db") || !strings.Contains(joined, "第一轮摘要") || strings.Contains(joined, leakSecret) {
		t.Fatalf("unexpected extracted items: %s", joined)
	}
	for _, it := range items {
		if it.Scope != ScopeProject || it.ProjectID != proj || it.AgentID != "" {
			t.Fatalf("auto extraction must stay in project scope: %+v", it)
		}
	}
	// Second turn must only send the incremental turn text, not the first turn.
	events <- Event{Kind: "turn", TopicID: "topic-1", AgentID: actor.Agent, Project: actor.Project, Channel: "public", MessageID: "m2", UserText: "第二个增量问题", AssistantText: "第二个增量回答"}
	if !waitFor(t, 4*time.Second, func() bool {
		items, _ := svc.ListItems(ctx, "")
		for _, it := range items {
			if strings.Contains(it.Text, "增量事实：端口 8080") {
				return true
			}
		}
		return false
	}) {
		t.Fatal("second incremental extraction did not persist")
	}
	mu.Lock()
	if calls != 2 {
		t.Fatalf("expected 2 LLM calls, got %d", calls)
	}
	body2 := bodies[1]
	mu.Unlock()
	if !strings.Contains(body2, "第二个增量问题") || strings.Contains(body2, "记住 token") || strings.Contains(body2, "第一轮摘要") {
		t.Fatalf("incremental prompt leaked previous/redacted content: %s", body2)
	}
	// DM event and revoked events must not trigger LLM calls.
	events <- Event{Kind: "turn", TopicID: "topic-1", AgentID: actor.Agent, Project: actor.Project, Channel: "dm", MessageID: "m3", AssistantText: "私聊不应提炼"}
	time.Sleep(150 * time.Millisecond)
	if err := svc.SetAccess(ctx, "", "agent-a", true); err != nil {
		t.Fatal(err)
	}
	events <- Event{Kind: "turn", TopicID: "topic-1", AgentID: actor.Agent, Project: actor.Project, Channel: "public", MessageID: "m4", AssistantText: "撤权后不应提炼"}
	time.Sleep(200 * time.Millisecond)
	mu.Lock()
	if calls != 2 {
		t.Fatalf("DM/revoked events should not call LLM, calls=%d", calls)
	}
	mu.Unlock()
	if err := svc.SetAccess(ctx, "", "agent-a", false); err != nil {
		t.Fatal(err)
	}

	// Disabled automation must have zero worker goroutines and zero calls.
	dirOff := t.TempDir()
	eventsOff := make(chan Event, 4)
	poolOff := &fakePool{binding: "provkey:mock:key1"}
	poolOff.setConfig(ProviderConfig{BindingID: "provkey:mock:key1", BaseURL: server.URL, APIKey: apiKey, Protocol: "openai-completions"})
	svcOff := mustOpen(t, dirOff, WithEvents(eventsOff), WithProviderPool(poolOff))
	eventsOff <- Event{Kind: "turn", TopicID: "t", AgentID: actor.Agent, Project: proj, Channel: "public", MessageID: "off1", AssistantText: "off"}
	time.Sleep(150 * time.Millisecond)
	if svcOff.WorkerRunning() || len(eventsOff) == 0 {
		t.Fatalf("disabled service must not start worker or drain events: running=%v len=%d", svcOff.WorkerRunning(), len(eventsOff))
	}
	mu.Lock()
	if calls != 2 {
		t.Fatalf("disabled service must not call LLM, calls=%d", calls)
	}
	mu.Unlock()

	// Budget exhausted: job stays queued at 0 attempts with future due, zero LLM calls.
	dirBudget := t.TempDir()
	eventsBudget := make(chan Event, 4)
	poolBudget := &fakePool{binding: "provkey:mock:key1"}
	poolBudget.setConfig(ProviderConfig{BindingID: "provkey:mock:key1", BaseURL: server.URL, APIKey: apiKey, Protocol: "openai-completions"})
	svcBudget := mustOpen(t, dirBudget, WithEvents(eventsBudget), WithProviderPool(poolBudget))
	if _, err := svcBudget.SetConfig(ctx, Config{Enabled: true, ProviderBindingID: "provkey:mock:key1", Model: "mock-model", HourlyTokens: 1, DailyTokens: 1}); err != nil {
		t.Fatal(err)
	}
	eventsBudget <- Event{Kind: "turn", TopicID: "t", AgentID: actor.Agent, Project: proj, Channel: "public", MessageID: "b1", AssistantText: "budget"}
	if !waitFor(t, 3*time.Second, func() bool {
		st, err := svcBudget.ensureOpen()
		if err != nil {
			return false
		}
		var state string
		var attempts int
		var due int64
		if st.db.QueryRow(`SELECT state,attempts,due FROM jobs WHERE kind='extract' ORDER BY seq DESC LIMIT 1`).Scan(&state, &attempts, &due) != nil {
			return false
		}
		return state == "queued" && attempts == 0 && due > time.Now().UnixMilli()+1000
	}) {
		t.Fatal("budget exhausted job did not back off with attempts=0")
	}
	mu.Lock()
	if calls != 2 {
		t.Fatalf("budget exhausted must not call LLM, calls=%d", calls)
	}
	mu.Unlock()

	// Failure backoff: first response 500, job retries after ~1s and then succeeds.
	dirFail := t.TempDir()
	eventsFail := make(chan Event, 4)
	var failMu sync.Mutex
	failCalls := 0
	failSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		failMu.Lock()
		failCalls++
		n := failCalls
		failMu.Unlock()
		if n == 1 {
			http.Error(w, "boom", http.StatusInternalServerError)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(chatResponseJSON(Analysis{Summary: "重试成功摘要", Facts: []Fact{{Text: "重试成功事实", Kind: KindFact}}})))
	}))
	defer failSrv.Close()
	poolFail := &fakePool{binding: "provkey:mock:key1"}
	poolFail.setConfig(ProviderConfig{BindingID: "provkey:mock:key1", BaseURL: failSrv.URL, APIKey: apiKey, Protocol: "openai-completions"})
	svcFail := mustOpen(t, dirFail, WithEvents(eventsFail), WithProviderPool(poolFail))
	if _, err := svcFail.SetConfig(ctx, Config{Enabled: true, ProviderBindingID: "provkey:mock:key1", Model: "mock-model", HourlyTokens: 100000, DailyTokens: 1000000}); err != nil {
		t.Fatal(err)
	}
	eventsFail <- Event{Kind: "turn", TopicID: "t", AgentID: actor.Agent, Project: proj, Channel: "public", MessageID: "f1", AssistantText: "retry"}
	if !waitFor(t, 3*time.Second, func() bool {
		st, err := svcFail.ensureOpen()
		if err != nil {
			return false
		}
		var state string
		var attempts int
		var due int64
		if st.db.QueryRow(`SELECT state,attempts,due FROM jobs WHERE kind='extract' ORDER BY seq DESC LIMIT 1`).Scan(&state, &attempts, &due) != nil {
			return false
		}
		return state == "queued" && attempts == 1 && due > time.Now().UnixMilli()
	}) {
		t.Fatal("failure did not enter exponential backoff")
	}
	if !waitFor(t, 4*time.Second, func() bool {
		items, _ := svcFail.ListItems(ctx, "")
		for _, it := range items {
			if strings.Contains(it.Text, "重试成功事实") {
				return true
			}
		}
		return false
	}) {
		t.Fatal("retry after backoff did not persist")
	}
	failMu.Lock()
	if failCalls < 2 {
		t.Fatalf("expected retry call, got %d", failCalls)
	}
	failMu.Unlock()
}

func TestDreamLLMRollbackAndForgottenFence(t *testing.T) {
	dir := t.TempDir()
	projA := filepath.Join(dir, "proj-a")
	projB := filepath.Join(dir, "proj-b")
	actorA := Actor{Agent: "agent-a", Project: projA}
	actorB := Actor{Agent: "agent-b", Project: projB}
	ctx := context.Background()

	var mu sync.Mutex
	dreamCalls := 0
	var dreamBodies []string
	var propOlder, propNewer, propM1, propM2 string
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		raw, _ := io.ReadAll(r.Body)
		mu.Lock()
		dreamCalls++
		dreamBodies = append(dreamBodies, string(raw))
		proposals := []Proposal{}
		if propM1 != "" {
			proposals = []Proposal{
				{Older: "missing-id", Newer: propNewer, Reason: "duplicate"},
				{Older: propOlder, Newer: propNewer, Reason: "duplicate"},
				{Older: propM1, Newer: propM2, Reason: "superseded"},
			}
		}
		mu.Unlock()
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(chatResponseJSON(map[string]any{"proposals": proposals})))
	}))
	defer server.Close()

	pool := &fakePool{binding: "provkey:mock:key1"}
	pool.setConfig(ProviderConfig{
		BindingID: "provkey:mock:key1",
		BaseURL:   server.URL,
		APIKey:    "test-secret-key-1234",
		Protocol:  "openai-completions",
	})
	events := make(chan Event, 8)
	var nowMs atomic.Int64
	nowMs.Store(time.Now().UnixMilli())
	svc := mustOpen(t, dir, WithEvents(events), WithProviderPool(pool), WithNow(func() time.Time {
		return time.UnixMilli(nowMs.Load())
	}), WithTopicResolver(func(_ context.Context, topicID string) (TopicContext, error) {
		if topicID == "topic-a" {
			return TopicContext{Project: projA, Agent: "agent-a"}, nil
		}
		return TopicContext{}, nil
	}))
	cfg := Config{Enabled: true, ProviderBindingID: "provkey:mock:key1", Model: "mock-model", HourlyTokens: 100000, DailyTokens: 1000000}
	if _, err := svc.SetConfig(ctx, cfg); err != nil {
		t.Fatal(err)
	}
	m1, err := svc.Save(ctx, actorA, Input{Text: "部署端口: 8081", Kind: KindRule, Scope: ScopeProject, Key: "deploy.port"})
	if err != nil {
		t.Fatal(err)
	}
	m2, err := svc.Save(ctx, actorA, Input{Text: "部署端口: 8080", Kind: KindRule, Scope: ScopeProject, Key: "deploy.port"})
	if err != nil {
		t.Fatal(err)
	}
	m3, err := svc.Save(ctx, actorA, Input{Text: "数据库使用 SQLite", Kind: KindFact, Scope: ScopeProject, Entities: []string{"sqlite", "db"}})
	if err != nil {
		t.Fatal(err)
	}
	m4, err := svc.Save(ctx, actorA, Input{Text: "数据库使用SQLite。", Kind: KindFact, Scope: ScopeProject})
	if err != nil {
		t.Fatal(err)
	}
	otherProj, err := svc.Save(ctx, actorB, Input{Text: "数据库使用 SQLite", Kind: KindFact, Scope: ScopeProject})
	if err != nil {
		t.Fatal(err)
	}
	mu.Lock()
	propOlder = otherProj.ID
	propNewer = m3.ID
	propM1, propM2 = m1.ID, m2.ID
	mu.Unlock()

	// Archive event triggers an archived dream for the resolved project scope.
	events <- Event{Kind: "archive", TopicID: "topic-a"}
	if !waitFor(t, 4*time.Second, func() bool {
		runs, _ := svc.ListDreams(ctx)
		return len(runs) >= 1
	}) {
		t.Fatal("archive notification did not run dream")
	}
	runs, err := svc.ListDreams(ctx)
	if err != nil || len(runs) == 0 {
		t.Fatalf("ListDreams: %v %+v", err, runs)
	}
	run := runs[0]
	if run.Summary == "" || run.RolledBack || run.CreatedAt == "" {
		t.Fatalf("bad dream run view: %+v", run)
	}
	mu.Lock()
	if dreamCalls != 1 || !strings.Contains(dreamBodies[0], m1.ID) || strings.Contains(dreamBodies[0], otherProj.ID) {
		t.Fatalf("dream LLM must be scoped to batch: calls=%d body=%s", dreamCalls, dreamBodies[0])
	}
	mu.Unlock()
	// Same-key older rule superseded, near duplicate fact merged, other project untouched.
	st, _ := svc.ensureOpen()
	archivedOf := func(id string) string {
		var payload string
		if err := st.db.QueryRow("SELECT payload FROM memories WHERE id=?", id).Scan(&payload); err != nil {
			t.Fatal(err)
		}
		var m Memory
		_ = json.Unmarshal([]byte(payload), &m)
		return m.Archived
	}
	if archivedOf(m1.ID) != "superseded" {
		t.Fatalf("older rule should be superseded, got %q", archivedOf(m1.ID))
	}
	if archivedOf(m2.ID) != "" {
		t.Fatalf("newer rule should stay active, got %q", archivedOf(m2.ID))
	}
	a3, a4 := archivedOf(m3.ID), archivedOf(m4.ID)
	if !(a3 == "duplicate" && a4 == "" || a4 == "duplicate" && a3 == "") {
		t.Fatalf("duplicate memories not consolidated: m3=%q m4=%q", a3, a4)
	}
	if archivedOf(otherProj.ID) != "" {
		t.Fatalf("other project memory must stay active, got %q", archivedOf(otherProj.ID))
	}
	if err := svc.RollbackDream(ctx, run.ID); err != nil {
		t.Fatalf("rollback: %v", err)
	}
	for _, id := range []string{m1.ID, m3.ID, m4.ID} {
		if archivedOf(id) != "" {
			t.Fatalf("rollback did not restore %s, archived=%q", id, archivedOf(id))
		}
	}
	runs, _ = svc.ListDreams(ctx)
	if len(runs) == 0 || !runs[0].RolledBack {
		t.Fatalf("rollback flag not persisted: %+v", runs)
	}
	if err := svc.RollbackDream(ctx, run.ID); !errors.Is(err, ErrNotFound) {
		t.Fatalf("double rollback should be not found, got %v", err)
	}
	if err := svc.RollbackDream(ctx, "missing-run"); !errors.Is(err, ErrNotFound) {
		t.Fatalf("missing run rollback should be not found, got %v", err)
	}

	// Second dream: forget a changed duplicate before rollback; rollback must never revive it.
	nowMs.Store(time.Now().Add(2 * time.Minute).UnixMilli())
	m5, err := svc.Save(ctx, actorA, Input{Text: "缓存使用 Redis 集群", Kind: KindFact, Scope: ScopeProject})
	if err != nil {
		t.Fatal(err)
	}
	m6, err := svc.Save(ctx, actorA, Input{Text: "缓存使用Redis集群。", Kind: KindFact, Scope: ScopeProject})
	if err != nil {
		t.Fatal(err)
	}
	svc.SetIdleMinutes(1)
	nowMs.Store(time.Now().Add(12 * time.Minute).UnixMilli())
	if err := svc.TriggerIdleDream(ctx); err != nil {
		t.Fatalf("TriggerIdleDream: %v", err)
	}
	if !waitFor(t, 4*time.Second, func() bool {
		rr, _ := svc.ListDreams(ctx)
		return len(rr) >= 2
	}) {
		t.Fatal("idle dream did not run")
	}
	runs2, _ := svc.ListDreams(ctx)
	run2 := runs2[0]
	var dupID, keeperID string
	if a5, a6 := archivedOf(m5.ID), archivedOf(m6.ID); a6 == "duplicate" && a5 == "" {
		dupID, keeperID = m6.ID, m5.ID
	} else if a5 == "duplicate" && a6 == "" {
		dupID, keeperID = m5.ID, m6.ID
	} else {
		t.Fatalf("second dream did not mark duplicate: m5=%q m6=%q", a5, a6)
	}
	if err := svc.DeleteItem(ctx, dupID); err != nil {
		t.Fatalf("forget duplicate: %v", err)
	}
	if archivedOf(dupID) != "forgotten" {
		t.Fatalf("delete should archive forgotten, got %q", archivedOf(dupID))
	}
	if err := svc.RollbackDream(ctx, run2.ID); err != nil {
		t.Fatalf("rollback second run: %v", err)
	}
	if archivedOf(dupID) != "forgotten" {
		t.Fatalf("rollback revived forgotten memory: %q", archivedOf(dupID))
	}
	if archivedOf(keeperID) != "" {
		t.Fatalf("rollback should restore keeper, got %q", archivedOf(keeperID))
	}
	items, _ := svc.ListItems(ctx, "")
	for _, it := range items {
		if it.ID == dupID {
			t.Fatalf("forgotten memory reappeared in management items: %+v", it)
		}
	}
}

func TestStdioBridgeForwardsTrustedHeaders(t *testing.T) {
	var gotTopic, gotAgent, gotPath string
	ts := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotPath = r.URL.Path
		gotTopic = r.Header.Get(HeaderTopicID)
		gotAgent = r.Header.Get(HeaderAgentID)
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"jsonrpc":"2.0","id":1,"result":{"content":[{"type":"text","text":"[]"}]}}`))
	}))
	defer ts.Close()
	t.Setenv("CLOWDER_TOPIC_ID", "topic-123")
	t.Setenv("CLOWDER_AGENT_ID", "agent-x")
	var out bytes.Buffer
	input := `{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"memory_search","arguments":{}}}` + "\n"
	if err := ServeStdio(strings.NewReader(input), &out, ts.URL); err != nil {
		t.Fatalf("ServeStdio: %v", err)
	}
	if gotPath != "/api/v1/memory/mcp" || gotTopic != "topic-123" || gotAgent != "agent-x" {
		t.Fatalf("bridge headers/path wrong: path=%s topic=%s agent=%s", gotPath, gotTopic, gotAgent)
	}
	if !strings.Contains(out.String(), `"text":"[]"`) {
		t.Fatalf("bridge output wrong: %s", out.String())
	}
}

func TestServiceOpenFailureDegradesGracefully(t *testing.T) {
	dir := t.TempDir()
	bad := filepath.Join(dir, "not-a-dir")
	if err := os.WriteFile(bad, []byte("x"), 0o600); err != nil {
		t.Fatal(err)
	}
	svc, err := NewService(filepath.Join(bad, "memory"))
	if err == nil {
		t.Fatal("expected open failure")
	}
	if svc == nil {
		t.Fatal("service should still be returned for degraded handling")
	}
	if _, serr := svc.Status(context.Background()); serr == nil {
		t.Fatal("degraded service should report error")
	}
	if cerr := svc.Close(); cerr != nil {
		t.Fatalf("close degraded service: %v", cerr)
	}
}

func TestModelEndpointValidationAndPathCompletion(t *testing.T) {
	cases := []struct {
		name     string
		raw      string
		protocol string
		want     string
		wantErr  bool
	}{
		{"openai lan ip", "http://192.168.1.20:8000/v1", "openai-completions", "http://192.168.1.20:8000/v1/chat/completions", false},
		{"openai private 10", "http://10.0.0.5:8080", "openai-completions", "http://10.0.0.5:8080/chat/completions", false},
		{"openai internal host query", "http://llm-gateway.internal:8000/v1?api-version=2024-06-01&foo=a%2Fb&empty=&plus=a+b", "openai-completions", "http://llm-gateway.internal:8000/v1/chat/completions?api-version=2024-06-01&foo=a%2Fb&empty=&plus=a+b", false},
		{"openai complete path query", "https://llm.internal/v1/chat/completions?api-version=2024-06-01", "openai-completions", "https://llm.internal/v1/chat/completions?api-version=2024-06-01", false},
		{"anthropic lan ip", "http://192.168.0.9:9000", "anthropic-messages", "http://192.168.0.9:9000/v1/messages", false},
		{"anthropic v1 query", "http://10.1.2.3:9000/v1?api-version=2023-06-01&beta=true", "anthropic-messages", "http://10.1.2.3:9000/v1/messages?api-version=2023-06-01&beta=true", false},
		{"anthropic complete path", "https://api.example.internal/v1/messages?api-version=2023-06-01", "anthropic-messages", "https://api.example.internal/v1/messages?api-version=2023-06-01", false},
		{"uppercase scheme", "HTTP://host.example/v1", "openai-completions", "http://host.example/v1/chat/completions", false},
		{"empty", "", "openai-completions", "", true},
		{"missing scheme", "//192.168.1.2/v1", "openai-completions", "", true},
		{"ftp scheme", "ftp://192.168.1.2/v1", "openai-completions", "", true},
		{"missing host", "http:///v1", "openai-completions", "", true},
		{"port only host", "http://:8080/v1", "openai-completions", "", true},
		{"userinfo", "http://user:pass@192.168.1.2/v1", "openai-completions", "", true},
		{"fragment", "http://192.168.1.2/v1#frag", "openai-completions", "", true},
		{"empty fragment", "http://192.168.1.2/v1#", "openai-completions", "", true},
		{"bad port", "http://192.168.1.2:bad/v1", "openai-completions", "", true},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got, err := modelEndpoint(tc.raw, tc.protocol)
			if tc.wantErr {
				if !errors.Is(err, errModelURL) || got != "" {
					t.Fatalf("modelEndpoint(%q) = %q, %v; want errModelURL", tc.raw, got, err)
				}
				return
			}
			if err != nil {
				t.Fatalf("modelEndpoint(%q): %v", tc.raw, err)
			}
			if got != tc.want {
				t.Fatalf("modelEndpoint(%q) = %q, want %q", tc.raw, got, tc.want)
			}
		})
	}
}

func TestModelHTTPUsesNetProxy(t *testing.T) {
	for _, key := range []string{"HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY", "http_proxy", "https_proxy", "all_proxy", "no_proxy"} {
		t.Setenv(key, "")
	}
	type captured struct {
		path, rawQuery, host string
	}
	var mu sync.Mutex
	capturedReqs := map[string]captured{}
	hits := map[string]int{}
	newProxy := func(name, answer string) *httptest.Server {
		return httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			mu.Lock()
			hits[name]++
			capturedReqs[name] = captured{path: r.URL.Path, rawQuery: r.URL.RawQuery, host: r.Host}
			mu.Unlock()
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(chatResponseJSON(answer)))
		}))
	}
	proxy1 := newProxy("proxy1", "via-proxy-1")
	defer proxy1.Close()
	proxy2 := newProxy("proxy2", "via-proxy-2")
	defer proxy2.Close()

	var directHits atomic.Int32
	target := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		directHits.Add(1)
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(chatResponseJSON("direct")))
	}))
	defer target.Close()

	ctx, cancel := context.WithTimeout(context.Background(), 8*time.Second)
	defer cancel()

	t.Setenv("HTTP_PROXY", proxy1.URL)
	got, err := chatComplete(ctx, ProviderConfig{
		BaseURL:  "http://model.invalid/v1?api-version=2024-06-01&foo=a%2Fb",
		APIKey:   "test-key",
		Protocol: "openai-completions",
	}, "mock-model", "sys", "hi")
	if err != nil {
		t.Fatalf("chatComplete via proxy1: %v", err)
	}
	if got != "via-proxy-1" {
		t.Fatalf("proxy1 response = %q", got)
	}
	mu.Lock()
	req1 := capturedReqs["proxy1"]
	hits1, hits2 := hits["proxy1"], hits["proxy2"]
	mu.Unlock()
	if hits1 != 1 || hits2 != 0 {
		t.Fatalf("proxy hits after first call: %d/%d", hits1, hits2)
	}
	if req1.path != "/v1/chat/completions" || req1.rawQuery != "api-version=2024-06-01&foo=a%2Fb" || req1.host != "model.invalid" {
		t.Fatalf("unexpected proxied request: %+v", req1)
	}

	// netproxy reads proxy env per request, so switching HTTP_PROXY takes effect
	// without recreating the package-level modelHTTP client.
	t.Setenv("HTTP_PROXY", proxy2.URL)
	got, err = chatComplete(ctx, ProviderConfig{
		BaseURL:  "http://model.invalid/v1",
		APIKey:   "test-key",
		Protocol: "openai-completions",
	}, "mock-model", "sys", "hi")
	if err != nil {
		t.Fatalf("chatComplete via proxy2: %v", err)
	}
	if got != "via-proxy-2" {
		t.Fatalf("proxy2 response = %q", got)
	}
	mu.Lock()
	hits1, hits2 = hits["proxy1"], hits["proxy2"]
	mu.Unlock()
	if hits1 != 1 || hits2 != 1 {
		t.Fatalf("proxy hits after env switch: %d/%d", hits1, hits2)
	}

	// Loopback targets remain direct even when HTTP_PROXY is configured.
	got, err = chatComplete(ctx, ProviderConfig{
		BaseURL:  target.URL,
		APIKey:   "test-key",
		Protocol: "openai-completions",
	}, "mock-model", "sys", "hi")
	if err != nil {
		t.Fatalf("chatComplete loopback: %v", err)
	}
	if got != "direct" || directHits.Load() != 1 {
		t.Fatalf("loopback should bypass proxy: reply=%q directHits=%d", got, directHits.Load())
	}
	mu.Lock()
	hits1, hits2 = hits["proxy1"], hits["proxy2"]
	mu.Unlock()
	if hits1 != 1 || hits2 != 1 {
		t.Fatalf("loopback request must not hit proxy: hits=%d/%d", hits1, hits2)
	}
}

func TestStoreWALSingleConnectionConcurrentAccess(t *testing.T) {
	dir := t.TempDir()
	st, err := openStore(dir)
	if err != nil {
		t.Fatalf("openStore: %v", err)
	}
	defer func() {
		if err := st.Close(); err != nil {
			t.Errorf("close store: %v", err)
		}
	}()
	var journal string
	if err := st.db.QueryRow("PRAGMA journal_mode").Scan(&journal); err != nil || !strings.EqualFold(journal, "wal") {
		t.Fatalf("journal_mode = %q, err=%v; want wal", journal, err)
	}
	var busyTimeout, foreignKeys, synchronous int
	if err := st.db.QueryRow("PRAGMA busy_timeout").Scan(&busyTimeout); err != nil || busyTimeout <= 0 {
		t.Fatalf("busy_timeout = %d, err=%v", busyTimeout, err)
	}
	if err := st.db.QueryRow("PRAGMA foreign_keys").Scan(&foreignKeys); err != nil || foreignKeys != 1 {
		t.Fatalf("foreign_keys = %d, err=%v", foreignKeys, err)
	}
	if err := st.db.QueryRow("PRAGMA synchronous").Scan(&synchronous); err != nil || synchronous != 1 {
		t.Fatalf("synchronous = %d, err=%v; want NORMAL(1)", synchronous, err)
	}
	if got := st.db.Stats().MaxOpenConnections; got != 1 {
		t.Fatalf("MaxOpenConnections = %d, want 1", got)
	}

	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	actor := Actor{Agent: "agent-a", Project: filepath.Join(dir, "proj")}
	var wg sync.WaitGroup
	errCh := make(chan error, 16)
	for w := 0; w < 4; w++ {
		wg.Add(1)
		go func(w int) {
			defer wg.Done()
			for i := 0; i < 8; i++ {
				if _, err := st.Save(ctx, actor, Input{
					Text:  fmt.Sprintf("并发写入 worker %d 条目 %d", w, i),
					Kind:  KindFact,
					Scope: ScopeProject,
					Tags:  []string{"concurrent"},
				}); err != nil {
					errCh <- fmt.Errorf("save: %w", err)
					return
				}
			}
		}(w)
	}
	for r := 0; r < 2; r++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for i := 0; i < 8; i++ {
				if _, err := st.Search(ctx, actor, Query{Query: "并发", Limit: 5}); err != nil {
					errCh <- fmt.Errorf("search hybrid: %w", err)
					return
				}
				if _, err := st.Search(ctx, actor, Query{Limit: 5}); err != nil {
					errCh <- fmt.Errorf("search recent: %w", err)
					return
				}
				if _, err := st.ListAll(ctx, ""); err != nil {
					errCh <- fmt.Errorf("list: %w", err)
					return
				}
			}
		}()
	}
	wg.Wait()
	close(errCh)
	var firstErr error
	for err := range errCh {
		if firstErr == nil {
			firstErr = err
		}
	}
	if firstErr != nil {
		t.Fatalf("concurrent store access failed: %v", firstErr)
	}
}

func TestZeroTokenBudgetsMeanUnlimited(t *testing.T) {
	dir := t.TempDir()
	ctx := context.Background()
	svc := mustOpen(t, dir)
	if _, err := svc.SetConfig(ctx, Config{
		Enabled:           false,
		ProviderBindingID: "provkey:mock:key1",
		Model:             "mock-model",
		HourlyTokens:      0,
		DailyTokens:       0,
	}); err != nil {
		t.Fatalf("SetConfig: %v", err)
	}
	st, err := svc.ensureOpen()
	if err != nil {
		t.Fatal(err)
	}
	if err := st.reserve(ctx, 50000); err != nil {
		t.Fatalf("0/0 token budgets must mean unlimited, got %v", err)
	}
	// Hourly=0 (unlimited) + Daily=100000 should allow 50000 total (100000 total with previous) then reject next.
	if _, err := svc.SetConfig(ctx, Config{
		Enabled:           false,
		ProviderBindingID: "provkey:mock:key1",
		Model:             "mock-model",
		HourlyTokens:      0,
		DailyTokens:       100000,
	}); err != nil {
		t.Fatalf("SetConfig: %v", err)
	}
	if err := st.reserve(ctx, 40000); err != nil {
		t.Fatalf("within daily cap should pass, got %v", err)
	}
	if err := st.reserve(ctx, 20000); !errors.Is(err, ErrBudget) {
		t.Fatalf("exceeding daily cap should return ErrBudget, got %v", err)
	}
}

func TestDeferredAutoPauseAndResumeLifecycle(t *testing.T) {
	dir := t.TempDir()
	ctx := context.Background()
	// First persist Enabled=true.
	svc1 := mustOpen(t, dir)
	if _, err := svc1.SetConfig(ctx, Config{
		Enabled:           true,
		ProviderBindingID: "provkey:mock:key1",
		Model:             "mock-model",
		HourlyTokens:      10000,
		DailyTokens:       100000,
	}); err != nil {
		t.Fatal(err)
	}
	if !svc1.WorkerRunning() {
		t.Fatal("expected worker running after SetConfig(Enabled=true)")
	}
	if err := svc1.Close(); err != nil {
		t.Fatal(err)
	}

	// Reopen with WithDeferredAuto (as Server does before StartScheduler / handover ack).
	svc2, err := NewService(dir, WithDeferredAuto())
	if err != nil {
		t.Fatal(err)
	}
	defer svc2.Close()
	if svc2.WorkerRunning() {
		t.Fatal("WithDeferredAuto must not start worker before ResumeAuto")
	}
	// ResumeAuto starts worker cleanly.
	if err := svc2.ResumeAuto(ctx); err != nil {
		t.Fatal(err)
	}
	if !svc2.WorkerRunning() {
		t.Fatal("ResumeAuto must start worker when Enabled=true")
	}
	// PauseAuto stops worker cleanly without closing DB (used during hot handover drain).
	svc2.PauseAuto()
	if svc2.WorkerRunning() {
		t.Fatal("PauseAuto must stop worker")
	}
	// Store remains readable/writable while paused.
	if _, err := svc2.Status(ctx); err != nil {
		t.Fatalf("Status while paused failed: %v", err)
	}
}

func TestScheduleIdleDeduplicatesQueuedDreamJobs(t *testing.T) {
	dir := t.TempDir()
	ctx := context.Background()
	var nowMs atomic.Int64
	base := time.Date(2026, 12, 18, 10, 0, 0, 0, time.UTC)
	nowMs.Store(base.UnixMilli())
	svc := mustOpen(t, dir, WithNow(func() time.Time { return time.UnixMilli(nowMs.Load()) }))
	actor := Actor{Agent: "agent-a", Project: filepath.Join(dir, "proj-a")}
	if _, err := svc.Save(ctx, actor, Input{Text: "项目构建使用 go test", Kind: KindFact, Scope: ScopeProject}); err != nil {
		t.Fatal(err)
	}
	// Keep automation paused so worker does not drain jobs during this check.
	svc.PauseAuto()
	if _, err := svc.SetConfig(ctx, Config{
		Enabled:           true,
		ProviderBindingID: "provkey:mock:key1",
		Model:             "mock-model",
		HourlyTokens:      10000,
		DailyTokens:       100000,
	}); err != nil {
		t.Fatal(err)
	}
	// Advance past idle cutoff and invoke TriggerIdleDream across 3 distinct minutes.
	nowMs.Store(base.Add(45 * time.Minute).UnixMilli())
	if err := svc.TriggerIdleDream(ctx); err != nil {
		t.Fatal(err)
	}
	nowMs.Store(base.Add(46 * time.Minute).UnixMilli())
	if err := svc.TriggerIdleDream(ctx); err != nil {
		t.Fatal(err)
	}
	nowMs.Store(base.Add(47 * time.Minute).UnixMilli())
	if err := svc.TriggerIdleDream(ctx); err != nil {
		t.Fatal(err)
	}
	st, err := svc.ensureOpen()
	if err != nil {
		t.Fatal(err)
	}
	var count int
	if err := st.db.QueryRow(`SELECT count(*) FROM jobs WHERE kind='dream' AND state IN ('queued','running')`).Scan(&count); err != nil {
		t.Fatal(err)
	}
	if count != 1 {
		t.Fatalf("scheduleIdle should enqueue at most 1 active dream job per scope, got %d", count)
	}
}

func TestSecretDetectionAvoidsEngineeringFalsePositives(t *testing.T) {
	allowed := []string{
		"构建命令使用 CGO_ENABLED=0 GOOS=windows go build ./cmd/clowder",
		"参考文档 https://github.com/meow-club/clowder-ai-air/issues?tab=issues&page=1",
		"项目约定：不要把 token 写入日志文件，每小时 token 预算保持在 32000",
		"基线提交为 c0d1a585e86f1653ce89facd3ca750a8821852f1",
		"默认模型偏好 anthropic/claude-sonnet-4-5-20250929-thinking-budget",
	}
	for _, text := range allowed {
		if !safe(text) {
			t.Errorf("safe(%q) = false, want true", text)
		}
	}
	rejected := []string{
		"OPENAI_API_KEY=sk-1234567890abcdef",
		"DB_PASSWORD=mysecretvalue",
		"api key: super-secret-val",
		"密码：12345678",
		"token=abc12345",
		"Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.signature123",
		"opaque token aB3dE6gH9jK2mN5pQ8sT1vW4yZ7cF0iL3oR6uX9aB2",
	}
	for _, text := range rejected {
		if safe(text) {
			t.Errorf("safe(%q) = true, want false", text)
		}
	}
}

var _ = fmt.Sprintf
