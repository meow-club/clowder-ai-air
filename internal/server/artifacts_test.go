package server

import (
	"bytes"
	"encoding/json"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/meow-club/clowder-ai-air/internal/engine"
	"github.com/meow-club/clowder-ai-air/internal/library"
	"github.com/meow-club/clowder-ai-air/internal/relay"
	"github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

func TestArtifactsMCP(t *testing.T) {
	home := t.TempDir()
	db := filepath.Join(home, "test.db")
	st, err := store.Open(db)
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()
	reg := runtime.NewDefaultRegistry()
	eng := engine.New(st, reg)
	eng.SetCLIEnv("http://127.0.0.1:3030", "clowder", db)
	srv := New(st, eng, reg)
	defer srv.Close()
	srv.SetLibraryManager(library.NewManager(filepath.Join(home, "library"), library.Options{HomeDir: home, DisablePATH: true}))
	h := srv.Handler()
	const endpoint = "/api/v1/artifacts/mcp"
	for _, method := range []string{"POST", "PUT"} {
		for _, source := range []string{"remote", "tunnel", "origin"} {
			if method == "PUT" && source == "origin" {
				continue
			}
			req := httptest.NewRequest(method, endpoint, nil)
			req.RemoteAddr = "127.0.0.1:1234"
			switch source {
			case "remote":
				req.RemoteAddr = "192.0.2.1:1234"
			case "tunnel":
				req = req.WithContext(relay.WithRemoteTunnel(req.Context()))
			case "origin":
				req.Header.Set("Origin", "http://127.0.0.1:3030")
			}
			rec := httptest.NewRecorder()
			srv.handleArtifactsMCP(rec, req)
			if rec.Code != 403 {
				t.Errorf("%s %s: %d", method, source, rec.Code)
			}
		}
	}
	topic := "missing"
	do := func(method string, body any) *httptest.ResponseRecorder {
		t.Helper()
		b, err := json.Marshal(body)
		if err != nil {
			t.Fatal(err)
		}
		req := httptest.NewRequest(method, endpoint, bytes.NewReader(b))
		req.Host = "127.0.0.1:3030"
		req.RemoteAddr = "127.0.0.1:1234"
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("X-Clowder-Topic-Id", topic)
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, req)
		if rec.Code >= 400 {
			t.Fatal(rec.Code, rec.Body.String())
		}
		return rec
	}
	type obj = map[string]any
	for _, method := range []string{"initialize", "ping", "tools/list", "notifications/initialized"} {
		rec := do("POST", obj{"jsonrpc": "2.0", "method": method, "id": 1})
		if method == "notifications/initialized" {
			if rec.Code != 202 {
				t.Fatal(rec.Code)
			}
		} else if !strings.Contains(rec.Body.String(), `"result"`) {
			t.Fatal(rec.Body.String())
		}
	}
	call := func(name string, args obj, wantError bool) obj {
		t.Helper()
		rec := do("POST", obj{"jsonrpc": "2.0", "method": "tools/call", "id": 1, "params": obj{"name": name, "arguments": args}})
		var rpc struct {
			Result struct {
				IsError bool
				Content []struct{ Text string }
			}
		}
		if err := json.Unmarshal(rec.Body.Bytes(), &rpc); err != nil || len(rpc.Result.Content) != 1 || rpc.Result.IsError != wantError {
			t.Fatalf("%s: %.500s", name, rec.Body.String())
		}
		var out obj
		if !wantError {
			if err := json.Unmarshal([]byte(rpc.Result.Content[0].Text), &out); err != nil {
				t.Fatal(err)
			}
		}
		return out
	}
	for _, a := range []obj{{}, {"html": "a", "file_path": db}, {"file_path": home}, {"file_path": "relative"}, {"html": strings.Repeat("x", maxWorkHTMLBytes+1)}} {
		call("publish_artifact", a, true)
	}
	// JSON escaping expands this nearly 2 MiB page beyond 6 MiB on the wire.
	page := strings.Repeat("<p>x</p>", (maxWorkHTMLBytes-1)/8)
	call("publish_artifact", obj{"html": page}, false)
	large := do("POST", obj{"jsonrpc": "2.0", "id": 2, "method": "tools/call", "params": obj{"name": "publish_artifact", "arguments": obj{"html": strings.Repeat("<", maxWorkHTMLBytes)}}})
	var rejected struct {
		JSONRPC string
		Error   *struct{ Code int }
	}
	if err := json.Unmarshal(large.Body.Bytes(), &rejected); err != nil || rejected.JSONRPC != "2.0" || rejected.Error == nil {
		t.Fatal("expected JSON-RPC error", err)
	}
	publishFile := func(name, content string, fail bool) obj {
		t.Helper()
		path := filepath.Join(t.TempDir(), name)
		if err := os.WriteFile(path, []byte(content), 0600); err != nil {
			t.Fatal(err)
		}
		return call("publish_artifact", obj{"file_path": path}, fail)
	}
	snapshot := publishFile("preview", "<!doctype html><p>preview</p>", false)
	raw := httptest.NewRecorder()
	h.ServeHTTP(raw, httptest.NewRequest("GET", snapshot["url"].(string), nil))
	if raw.Code != 200 || snapshot["kind"] != "html" {
		t.Fatal(raw.Code, snapshot)
	}
	assertWorksHTMLCSP(t, raw.Header().Get("Content-Security-Policy"))
	publishFile("preview", "<!doctype html>"+strings.Repeat("x", maxWorkHTMLBytes), true)
	doc := publishFile("report.json", "[42]", false)
	if call("read_artifact", obj{"id": doc["id"]}, false)["text"] != "[42]" {
		t.Fatal("missing JSON text")
	}
	one := publishFile("index.html", "one", false)
	two := publishFile("index.html", "two", false)
	if one["id"] == two["id"] {
		t.Fatal("implicit file slug collision")
	}
	first := call("publish_artifact", obj{"html": "first", "title": "样例", "name": "test.txt"}, false)
	if first["topicId"] != nil || first["messageId"] != nil {
		t.Fatal(first)
	}
	second := call("publish_artifact", obj{"html": "other", "title": "样例"}, false)
	if first["slug"] == second["slug"] {
		t.Fatal("default slug collision")
	}
	path := filepath.Join(home, "成品.html")
	if err := os.WriteFile(path, bytes.Repeat([]byte("a"), maxWorkHTMLBytes), 0600); err != nil {
		t.Fatal(err)
	}
	next := call("publish_artifact", obj{"file_path": path, "slug": first["slug"]}, false)
	if next["version"] != float64(2) || next["id"] != first["id"] {
		t.Fatal(next)
	}
	old := call("read_artifact", obj{"id": first["slug"], "version": 1}, false)
	if old["text"] != "first" || old["fileName"] != "test.html" {
		t.Fatal(old)
	}
	if call("read_artifact", obj{"id": first["id"]}, false)["truncated"] != true {
		t.Fatal("no truncation")
	}
	opened := ""
	srv.openURLFn = func(target string) error { opened = target; return nil }
	call("open_artifact", obj{"id": first["id"], "version": 99}, true)
	if opened != "" {
		t.Fatal(opened)
	}
	call("open_artifact", obj{"id": first["id"], "version": 1}, false)
	if opened != first["localUrl"] {
		t.Fatal(opened)
	}
	project, err := st.EnsureProject(t.Context(), "demo", home)
	if err != nil {
		t.Fatal(err)
	}
	tp, err := st.CreateTopic(t.Context(), store.Topic{Title: "test"}, []string{project.ID})
	if err != nil {
		t.Fatal(err)
	}
	topic = tp.ID
	card := call("publish_artifact", obj{"html": "topic"}, false)
	msg, err := st.GetMessage(t.Context(), card["messageId"].(string))
	if err != nil || msg.WorkRef == nil || msg.WorkRef.WorkID != card["id"] {
		t.Fatal(err, msg)
	}
	if len(call("list_artifacts", obj{"current_topic": true}, false)["artifacts"].([]any)) != 1 {
		t.Fatal("topic filter")
	}
	if err := os.MkdirAll(filepath.Join(home, ".codex"), 0755); err != nil {
		t.Fatal(err)
	}
	for _, enabled := range []bool{true, false} {
		rec := do("PUT", obj{"enabled": enabled})
		var result struct {
			View library.View `json:"view"`
		}
		if err := json.Unmarshal(rec.Body.Bytes(), &result); err != nil {
			t.Fatal(err)
		}
		if enabled && (len(result.View.MCP) != 1 || !result.View.MCP[0].AllAgents || len(result.View.MCP[0].Agents) != 0) {
			t.Fatal(rec.Body.String())
		}
		config, err := os.ReadFile(filepath.Join(home, ".codex", "config.toml"))
		if err != nil && (enabled || !os.IsNotExist(err)) {
			t.Fatal(err)
		}
		if strings.Contains(string(config), "clowder-artifacts") != enabled {
			t.Fatalf("enabled=%v config=%s", enabled, config)
		}
		if strings.Contains(rec.Body.String(), "clowder-artifacts") != enabled {
			t.Fatal(rec.Body.String())
		}
	}
	root, err := eng.WorksRootDir()
	if err != nil {
		t.Fatal(err)
	}
	call("delete_artifact", obj{"id": first["slug"]}, false)
	call("read_artifact", obj{"id": first["id"]}, true)
	if _, err := os.Stat(filepath.Join(root, first["id"].(string))); !os.IsNotExist(err) {
		t.Fatal(err)
	}
}
