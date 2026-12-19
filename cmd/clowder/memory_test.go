package main

import (
	"bytes"
	"encoding/json"
	"github.com/meow-club/clowder-ai-air/internal/memory"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestMemoryCLIAndStdioBridge(t *testing.T) {
	var gotTool, gotQuery, gotTopic, gotAgent, gotListAgent string
	gotArgs := map[string]any{}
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
			gotTool, gotArgs, gotTopic, gotAgent = req.Params.Name, req.Params.Arguments, r.Header.Get(memory.HeaderTopicID), r.Header.Get(memory.HeaderAgentID)
			_, _ = w.Write([]byte(`{"jsonrpc":"2.0","id":1,"result":{"content":[{"type":"text","text":"[{\"id\":\"m1\"}]"}]}}`))
		case "/api/v1/memory/status":
			_, _ = w.Write([]byte(`{"config":{"dreamIntervalMinutes":60}}`))
		case "/api/v1/memory/items":
			gotQuery, gotListAgent = r.URL.RawQuery, r.Header.Get("X-Clowder-CLI")+":"+r.Header.Get(memory.HeaderAgentID)
			_, _ = w.Write([]byte(`{"items":[{"id":"m1","text":"审查命中"}]}`))
		case "/api/v1/memory/dreams":
			_, _ = w.Write([]byte(`{"runs":[{"id":"r1","summary":"去重合并 1 条"}]}`))
		}
	}))
	defer ts.Close()
	t.Setenv("CLOWDER_TOPIC_ID", "cli-topic")
	t.Setenv("CLOWDER_AGENT_ID", "cli-agent")
	run := func(args ...string) string {
		var out bytes.Buffer
		if err := runMemoryCLI(append([]string{"--api", ts.URL}, args...), "", &out); err != nil {
			t.Fatalf("%v: %v", args, err)
		}
		return strings.TrimSpace(out.String())
	}
	if !strings.Contains(run("status"), `"dreamIntervalMinutes":60`) {
		t.Fatal("status")
	}
	run("search", "代码审查")
	if gotTool != "memory_search" || gotArgs["query"] != "代码审查" || gotTopic != "cli-topic" || gotAgent != "cli-agent" {
		t.Fatalf("search %v %v %v", gotArgs, gotTopic, gotAgent)
	}
	run("search", "--kind", "fact", "代码审查", "--scope", "project", "--limit", "3")
	if gotArgs["kind"] != "fact" || gotArgs["scope"] != "project" || gotArgs["limit"] != float64(3) {
		t.Fatalf("flags %v", gotArgs)
	}
	run("save", "--kind", "rule", "remember this")
	if gotTool != "memory_save" || gotArgs["text"] != "remember this" || gotArgs["kind"] != "rule" {
		t.Fatalf("save %v", gotArgs)
	}
	if s := run("forget", "m1"); !strings.Contains(s, "m1") || gotTool != "memory_forget" {
		t.Fatalf("forget %s", s)
	}
	if s := run("list", "审查", "--scope", "project"); !strings.Contains(s, "审查命中") || !strings.Contains(gotQuery, "scope=project") || gotListAgent != "1:cli-agent" {
		t.Fatalf("list %s %s %s", s, gotQuery, gotListAgent)
	}
	if s := run("dream"); !strings.Contains(s, "去重合并 1 条") {
		t.Fatalf("dream %s", s)
	}
	if h := run("--help"); !strings.Contains(h, "clowder mcp memory") || !strings.Contains(h, "clowder memory list") {
		t.Fatalf("help %s", h)
	}
	var out bytes.Buffer
	if err := runMemoryCLI([]string{"--api", ts.URL, "search", "--bogus", "x"}, "", &out); err == nil {
		t.Fatal("unknown flag accepted")
	}
	var bridgeTopic, bridgeAgent string
	relay := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		bridgeTopic, bridgeAgent = r.Header.Get(memory.HeaderTopicID), r.Header.Get(memory.HeaderAgentID)
		_, _ = w.Write([]byte(`{"jsonrpc":"2.0","id":1,"result":{"content":[{"type":"text","text":"[]"}]}}`))
	}))
	defer relay.Close()
	input := `{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"memory_search","arguments":{}}}` + "\n"
	out.Reset()
	if err := runMCPCLI([]string{"memory", "--api", relay.URL}, "", strings.NewReader(input), &out); err != nil || bridgeTopic != "cli-topic" || bridgeAgent != "cli-agent" {
		t.Fatalf("bridge %v %s %s", err, bridgeTopic, bridgeAgent)
	}
	t.Setenv("CLOWDER_TOPIC_ID", "")
	t.Setenv("CLOWDER_AGENT_ID", "")
	out.Reset()
	if err := runMCPCLI([]string{"memory", "--api", relay.URL}, "", strings.NewReader(input), &out); err != nil || bridgeTopic != "" || bridgeAgent != "" {
		t.Fatalf("external bridge %v", err)
	}
}
