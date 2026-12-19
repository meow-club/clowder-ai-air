package main

import (
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestMigrationCLI(t *testing.T) {
	type reqLog struct {
		sig  string
		body map[string]any
	}
	calls := make(chan reqLog, 10)
	ts := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method == http.MethodGet && r.URL.Path == "/api/v1/agents" {
			calls <- reqLog{sig: r.Method + " " + r.URL.Path}
			io.WriteString(w, `{"agents":[{"id":"cat","name":"cat","displayName":"Cat","adapter":"codex","model":"gpt-5","available":true,"accountId":"acct-1","profile":{"summary":"keep"}}]}`)
			return
		}
		var b map[string]any
		if err := json.NewDecoder(r.Body).Decode(&b); err != nil {
			t.Error(err)
		}
		calls <- reqLog{sig: r.Method + " " + r.URL.Path, body: b}
		io.WriteString(w, "{}")
	}))
	defer ts.Close()
	t.Setenv("CLOWDER_API_URL", ts.URL)

	// project add & migrate start
	if err := runProjectCLI([]string{"add", t.TempDir()}, "", io.Discard); err != nil {
		t.Fatal(err)
	}
	if got := <-calls; got.sig != "POST /api/v1/projects" {
		t.Fatal(got)
	}
	if err := runMigrateCLI([]string{"start", t.TempDir()}, "", io.Discard); err != nil {
		t.Fatal(err)
	}
	if got := <-calls; got.sig != "POST /api/v1/migration/start" {
		t.Fatal(got)
	}

	// agent create via JSON defaults available=true and customName=true
	if err := runAgentCLI([]string{"create", `{"name":"cat","adapter":"codex"}`}, "", nil, io.Discard); err != nil {
		t.Fatal(err)
	}
	got := <-calls
	if got.sig != "POST /api/v1/agents" || got.body["available"] != true || got.body["customName"] != true {
		t.Fatalf("unexpected create JSON request: %+v", got)
	}

	for arg, want := range map[string]string{"inherit": "", "priority": "priority", "default": "default"} {
		if err := runAgentCLI([]string{"update", "cat", "--codex-service-tier", arg}, "", nil, io.Discard); err != nil {
			t.Fatal(err)
		}
		<-calls // existing member
		if got := <-calls; got.body["codexServiceTier"] != want {
			t.Fatal(got)
		}
	}
	// agent create via flags defaults available=true and customName=true
	if err := runAgentCLI([]string{"create", "--name", "mimi", "--adapter", "claude", "--model", "claude-opus-4-6"}, "", nil, io.Discard); err != nil {
		t.Fatal(err)
	}
	got = <-calls
	if got.sig != "POST /api/v1/agents" || got.body["name"] != "mimi" || got.body["adapter"] != "claude" || got.body["model"] != "claude-opus-4-6" || got.body["available"] != true || got.body["customName"] != true {
		t.Fatalf("unexpected create flags request: %+v", got)
	}

	// agent create via stdin '-'
	if err := runAgentCLI([]string{"create", "-"}, "", strings.NewReader(`{"name":"stdin-cat","adapter":"codex","available":false}`), io.Discard); err != nil {
		t.Fatal(err)
	}
	got = <-calls
	if got.sig != "POST /api/v1/agents" || got.body["name"] != "stdin-cat" || got.body["available"] != false || got.body["customName"] != true {
		t.Fatalf("unexpected create stdin request: %+v", got)
	}

	// agent update via flags does GET -> merge -> PATCH keeping model, available, accountId and dropping profile
	if err := runAgentCLI([]string{"update", "cat", "--display-name", "NewCat"}, "", nil, io.Discard); err != nil {
		t.Fatal(err)
	}
	getCall := <-calls
	patchCall := <-calls
	if getCall.sig != "GET /api/v1/agents" {
		t.Fatalf("expected GET before PATCH, got %+v", getCall)
	}
	if patchCall.sig != "PATCH /api/v1/agents/cat" ||
		patchCall.body["displayName"] != "NewCat" ||
		patchCall.body["model"] != "gpt-5" ||
		patchCall.body["available"] != true ||
		patchCall.body["accountId"] != "acct-1" {
		t.Fatalf("unexpected merged PATCH body: %+v", patchCall)
	}
	if _, hasProfile := patchCall.body["profile"]; hasProfile {
		t.Fatalf("PATCH body should omit profile: %+v", patchCall.body)
	}
}
