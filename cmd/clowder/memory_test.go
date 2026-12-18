package main

import (
	"bytes"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"

	"github.com/meow-club/clowder-ai-air/internal/memory"
)

func TestMCPCLIMemoryStdioBridge(t *testing.T) {
	var gotPath, gotTopic, gotAgent string
	var gotBody string
	ts := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotPath = r.URL.Path
		gotTopic = r.Header.Get(memory.HeaderTopicID)
		gotAgent = r.Header.Get(memory.HeaderAgentID)
		b, _ := io.ReadAll(r.Body)
		gotBody = string(b)
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"jsonrpc":"2.0","id":1,"result":{"content":[{"type":"text","text":"[]"}]}}`))
	}))
	defer ts.Close()
	t.Setenv("CLOWDER_TOPIC_ID", "cli-topic")
	t.Setenv("CLOWDER_AGENT_ID", "cli-agent")
	var out bytes.Buffer
	input := `{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"memory_search","arguments":{}}}` + "\n"
	if err := runMCPCLI([]string{"memory", "--api", ts.URL}, "", strings.NewReader(input), &out); err != nil {
		t.Fatalf("runMCPCLI memory: %v", err)
	}
	if gotPath != "/api/v1/memory/mcp" || gotTopic != "cli-topic" || gotAgent != "cli-agent" || !strings.Contains(gotBody, "memory_search") {
		t.Fatalf("bridge relay wrong: path=%s topic=%s agent=%s body=%s", gotPath, gotTopic, gotAgent, gotBody)
	}
	if !strings.Contains(out.String(), `"text":"[]"`) {
		t.Fatalf("unexpected bridge output: %s", out.String())
	}
	// External shared use without host context must not send context headers.
	t.Setenv("CLOWDER_TOPIC_ID", "")
	t.Setenv("CLOWDER_AGENT_ID", "")
	out.Reset()
	if err := runMCPCLI([]string{"memory", "--api", ts.URL}, "", strings.NewReader(input), &out); err != nil {
		t.Fatalf("runMCPCLI memory external: %v", err)
	}
	if gotTopic != "" || gotAgent != "" {
		t.Fatalf("external bridge should have no context headers: topic=%q agent=%q", gotTopic, gotAgent)
	}
}

func TestMemoryCLIWorkflow(t *testing.T) {
	var mu sync.Mutex
	lastTool := ""
	lastArgs := map[string]any{}
	lastHeaders := http.Header{}
	lastAccess := map[string]any{}
	ts := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch {
		case r.URL.Path == "/api/v1/memory/status":
			_, _ = w.Write([]byte(`{"installed":false,"config":{"enabled":false,"providerBindingID":"","model":"","hourlyTokens":32000,"dailyTokens":180000},"providers":[],"revocations":[],"mcp":{"command":"clowder","args":["mcp","memory"]}}`))
		case r.URL.Path == "/api/v1/memory/mcp":
			var req struct {
				Method string `json:"method"`
				Params struct {
					Name      string         `json:"name"`
					Arguments map[string]any `json:"arguments"`
				} `json:"params"`
			}
			_ = json.NewDecoder(r.Body).Decode(&req)
			mu.Lock()
			lastTool = req.Params.Name
			lastArgs = req.Params.Arguments
			lastHeaders = r.Header.Clone()
			mu.Unlock()
			text := "[]"
			switch req.Params.Name {
			case "memory_save":
				text = `{"id":"m-new","scope":"global","kind":"fact","text":"saved"}`
			case "memory_search":
				text = `[{"id":"m1","scope":"project","kind":"fact","text":"hello memory"}]`
			case "memory_forget":
				text = `{"ok":true,"id":"m1","forgotten":true}`
			case "memory_context":
				text = `{"identity":{"agent":"cli-agent","project":"/tmp/p"}}`
			}
			b, _ := json.Marshal(map[string]any{
				"jsonrpc": "2.0", "id": 1,
				"result": map[string]any{"content": []map[string]string{{"type": "text", "text": text}}},
			})
			_, _ = w.Write(b)
		case r.URL.Path == "/api/v1/memory/items":
			_, _ = w.Write([]byte(`{"items":[{"id":"m1","scope":"project","kind":"fact","text":"hello memory","projectId":"/tmp/p","agentId":"","updatedAt":"2025-01-02T03:04:05Z"}]}`))
		case r.URL.Path == "/api/v1/memory/dreams":
			_, _ = w.Write([]byte(`{"runs":[{"id":"r1","createdAt":"2025-01-02T03:04:05Z","summary":"去重合并 1 条","rolledBack":false}]}`))
		case r.URL.Path == "/api/v1/memory/dreams/r1/rollback":
			_, _ = w.Write([]byte(`{"ok":true}`))
		case r.URL.Path == "/api/v1/memory/access":
			var body map[string]any
			_ = json.NewDecoder(r.Body).Decode(&body)
			mu.Lock()
			lastAccess = body
			mu.Unlock()
			_, _ = w.Write([]byte(`{"ok":true}`))
		case r.URL.Path == "/api/v1/memory/enable-mcp":
			_, _ = w.Write([]byte(`{"view":{},"sync":{},"status":{"installed":true}}`))
		case r.URL.Path == "/api/v1/memory/uninstall":
			_, _ = w.Write([]byte(`{"view":{},"sync":{},"status":{"installed":false}}`))
		default:
			http.NotFound(w, r)
		}
	}))
	defer ts.Close()
	t.Setenv("CLOWDER_TOPIC_ID", "cli-topic")
	t.Setenv("CLOWDER_AGENT_ID", "cli-agent")

	run := func(args ...string) string {
		t.Helper()
		var out bytes.Buffer
		if err := runMemoryCLI(append([]string{"--api", ts.URL}, args...), "", &out); err != nil {
			t.Fatalf("runMemoryCLI %v: %v", args, err)
		}
		return out.String()
	}
	if out := run("status", "--json"); !strings.Contains(out, `"hourlyTokens":32000`) {
		t.Fatalf("status output: %s", out)
	}
	if out := run("search", "hello"); !strings.Contains(out, "hello memory") {
		t.Fatalf("search output: %s", out)
	}
	mu.Lock()
	if lastTool != "memory_search" || lastHeaders.Get(memory.HeaderTopicID) != "cli-topic" || lastHeaders.Get(memory.HeaderAgentID) != "cli-agent" {
		t.Fatalf("search MCP call wrong: tool=%s headers=%v", lastTool, lastHeaders)
	}
	mu.Unlock()
	if out := run("save", "--kind", "fact", "--tags", "a,b", "remember this"); !strings.Contains(out, "saved") {
		t.Fatalf("save output: %s", out)
	}
	mu.Lock()
	if lastTool != "memory_save" || lastArgs["text"] != "remember this" || lastArgs["kind"] != "fact" {
		t.Fatalf("save MCP args wrong: %s %v", lastTool, lastArgs)
	}
	mu.Unlock()
	if out := run("forget", "m1"); !strings.Contains(out, "forgotten") {
		t.Fatalf("forget output: %s", out)
	}
	if out := run("context"); !strings.Contains(out, "cli-agent") {
		t.Fatalf("context output: %s", out)
	}
	if out := run("items", "--json"); !strings.Contains(out, "hello memory") {
		t.Fatalf("items output: %s", out)
	}
	if out := run("dreams"); !strings.Contains(out, "去重合并 1 条") {
		t.Fatalf("dreams output: %s", out)
	}
	if out := run("rollback", "r1"); !strings.Contains(out, `"ok":true`) {
		t.Fatalf("rollback output: %s", out)
	}
	if out := run("enable-mcp"); !strings.Contains(out, `"installed":true`) {
		t.Fatalf("enable-mcp output: %s", out)
	}
	if out := run("uninstall"); !strings.Contains(out, `"installed":false`) {
		t.Fatalf("uninstall output: %s", out)
	}
	if out := run("access", "--project", "/tmp/p", "--agent", "cli-agent", "--revoked", "true"); !strings.Contains(out, `"ok":true`) {
		t.Fatalf("access output: %s", out)
	}
	mu.Lock()
	if lastAccess["projectId"] != "/tmp/p" || lastAccess["agentId"] != "cli-agent" || lastAccess["revoked"] != true {
		t.Fatalf("access body wrong: %v", lastAccess)
	}
	mu.Unlock()
	// Help mentions both standalone CLI and stdio bridge.
	if out := run("--help"); !strings.Contains(out, "clowder mcp memory") {
		t.Fatalf("help missing stdio bridge usage: %s", out)
	}
}

func TestMemoryCLISearchTrailingJSONFlag(t *testing.T) {
	var lastArgs map[string]any
	var lastPath, lastRawQuery string
	ts := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Path {
		case "/api/v1/memory/mcp":
			var req struct {
				Params struct {
					Name      string         `json:"name"`
					Arguments map[string]any `json:"arguments"`
				} `json:"params"`
			}
			_ = json.NewDecoder(r.Body).Decode(&req)
			lastPath, lastRawQuery, lastArgs = r.URL.Path, r.URL.RawQuery, req.Params.Arguments
			text, _ := json.Marshal([]map[string]any{{
				"id": "m1", "scope": "project", "projectId": "/tmp/p", "kind": "fact", "text": "审查命中",
			}})
			b, _ := json.Marshal(map[string]any{
				"jsonrpc": "2.0", "id": 1,
				"result": map[string]any{"content": []map[string]string{{"type": "text", "text": string(text)}}},
			})
			_, _ = w.Write(b)
		case "/api/v1/memory/items":
			lastPath, lastRawQuery = r.URL.Path, r.URL.RawQuery
			_, _ = w.Write([]byte(`{"items":[{"id":"m1","scope":"project","kind":"fact","text":"审查命中"}]}`))
		default:
			http.NotFound(w, r)
		}
	}))
	defer ts.Close()
	run := func(args ...string) string {
		t.Helper()
		var out bytes.Buffer
		if err := runMemoryCLI(append([]string{"--api", ts.URL}, args...), "", &out); err != nil {
			t.Fatalf("runMemoryCLI %v: %v", args, err)
		}
		return strings.TrimSpace(out.String())
	}

	out := run("search", "代码审查", "--json")
	var items []map[string]any
	if err := json.Unmarshal([]byte(out), &items); err != nil || len(items) != 1 || items[0]["id"] != "m1" {
		t.Fatalf("trailing --json must return JSON array, got %q (err=%v)", out, err)
	}
	if lastPath != "/api/v1/memory/mcp" || lastArgs["query"] != "代码审查" {
		t.Fatalf("trailing --json leaked into query or wrong endpoint: path=%s args=%v", lastPath, lastArgs)
	}
	if lastRawQuery != "" {
		t.Fatalf("unexpected MCP query string: %q", lastRawQuery)
	}

	out = run("search", "--kind", "fact", "代码审查", "--scope", "project", "--limit", "3", "--json")
	if err := json.Unmarshal([]byte(out), &items); err != nil || len(items) != 1 {
		t.Fatalf("interspersed flags output not JSON: %q (err=%v)", out, err)
	}
	if lastArgs["query"] != "代码审查" || lastArgs["kind"] != "fact" || lastArgs["scope"] != "project" || lastArgs["limit"] != float64(3) {
		t.Fatalf("interspersed flags parsed wrong: %v", lastArgs)
	}

	out = run("items", "审查", "--json")
	var itemsResp struct {
		Items []map[string]any `json:"items"`
	}
	if err := json.Unmarshal([]byte(out), &itemsResp); err != nil || len(itemsResp.Items) != 1 || itemsResp.Items[0]["id"] != "m1" {
		t.Fatalf("items trailing --json must return raw JSON: %q (err=%v)", out, err)
	}
	if lastPath != "/api/v1/memory/items" || !strings.Contains(lastRawQuery, "q=") {
		t.Fatalf("items query flag parsing wrong: path=%s query=%s", lastPath, lastRawQuery)
	}
}
