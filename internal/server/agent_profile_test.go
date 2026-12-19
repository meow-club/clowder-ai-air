package server

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"testing"

	"github.com/meow-club/clowder-ai-air/internal/engine"
	"github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

func TestAgentProfileHTTPEndpointAndLockGate(t *testing.T) {
	st, err := store.Open(filepath.Join(t.TempDir(), "profile.db"))
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	defer st.Close()
	reg := runtime.NewDefaultRegistry()
	eng := engine.New(st, reg)
	srv := New(st, eng, reg)
	defer srv.Close()
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	ag, err := st.CreateAgent(context.Background(), store.Agent{
		ID:          "codex",
		Name:        "砚砚",
		DisplayName: "砚砚",
		Adapter:     "mock",
		Available:   true,
	})
	if err != nil {
		t.Fatalf("CreateAgent: %v", err)
	}

	// 1. Agent updates unlocked profile -> 200 OK.
	req, _ := http.NewRequest(http.MethodPatch, ts.URL+"/api/v1/agents/"+ag.ID+"/profile", bytes.NewBufferString(`{
		"summary": "严谨审校手",
		"strengths": "擅长边界条件与回归审查",
		"cautions": "防过度设计",
		"sources": ["PR #14 审查"],
		"byAgent": true
	}`))
	req.Header.Set("X-Clowder-Actor", "agent")
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("PATCH profile: %v", err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("expected 200, got %d", resp.StatusCode)
	}
	var updated store.Agent
	if err := json.NewDecoder(resp.Body).Decode(&updated); err != nil {
		t.Fatalf("decode: %v", err)
	}
	if updated.Profile.Summary != "严谨审校手" || !updated.Profile.AutoUpdate {
		t.Fatalf("unexpected profile: %+v", updated.Profile)
	}

	// 2. Routine PATCH /api/v1/agents/{id} preserves profile.
	cfgReq, _ := http.NewRequest(http.MethodPatch, ts.URL+"/api/v1/agents/"+ag.ID, bytes.NewBufferString(`{
		"model": "gpt-6.3-astra",
		"available": true
	}`))
	cfgResp, err := http.DefaultClient.Do(cfgReq)
	if err != nil {
		t.Fatalf("PATCH agent config: %v", err)
	}
	defer cfgResp.Body.Close()
	if cfgResp.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 on config patch, got %d", cfgResp.StatusCode)
	}
	var afterCfg store.Agent
	if err := json.NewDecoder(cfgResp.Body).Decode(&afterCfg); err != nil {
		t.Fatalf("decode cfg: %v", err)
	}
	if afterCfg.Profile.Summary != "严谨审校手" || afterCfg.Model != "gpt-6.3-astra" {
		t.Fatalf("expected config patch to keep profile intact, got %+v", afterCfg)
	}

	// 3. Human locks profile -> 200 OK.
	lockReq, _ := http.NewRequest(http.MethodPatch, ts.URL+"/api/v1/agents/"+ag.ID+"/profile", bytes.NewBufferString(`{"autoUpdate":false}`))
	lockResp, err := http.DefaultClient.Do(lockReq)
	if err != nil {
		t.Fatalf("lock: %v", err)
	}
	lockResp.Body.Close()
	if lockResp.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 on lock, got %d", lockResp.StatusCode)
	}

	// 4. Agent tries to overwrite locked profile (even trying to flip autoUpdate) -> 423 Locked.
	agentReq, _ := http.NewRequest(http.MethodPatch, ts.URL+"/api/v1/agents/"+ag.ID+"/profile", bytes.NewBufferString(`{"summary":"强改","autoUpdate":true}`))
	agentReq.Header.Set("X-Clowder-Actor", "agent")
	agentResp, err := http.DefaultClient.Do(agentReq)
	if err != nil {
		t.Fatalf("locked agent patch: %v", err)
	}
	agentResp.Body.Close()
	if agentResp.StatusCode != http.StatusLocked {
		t.Fatalf("expected 423 Locked, got %d", agentResp.StatusCode)
	}
}
