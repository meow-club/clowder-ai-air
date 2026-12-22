package server

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"

	"github.com/meow-club/clowder-ai-air/internal/companion"
	"github.com/meow-club/clowder-ai-air/internal/engine"
	"github.com/meow-club/clowder-ai-air/internal/library"
	"github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

func TestCompanionHTTPRoundTrip(t *testing.T) {
	tmp := t.TempDir()
	st, err := store.Open(filepath.Join(tmp, "clowder.db"))
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	defer st.Close()

	ctx := context.Background()
	_, _ = st.CreateAgent(ctx, store.Agent{ID: "antigravity", Name: "banban", DisplayName: "斑斑", Adapter: "antigravity", Available: true})
	_, _ = st.CreateAgent(ctx, store.Agent{ID: "codex", Name: "yanyan", DisplayName: "砚砚", Adapter: "codex", Available: true})

	reg := runtime.NewDefaultRegistry()
	eng := engine.New(st, reg)
	srv := New(st, eng, reg)
	lib := library.NewManager(filepath.Join(tmp, "library"), library.Options{HomeDir: filepath.Join(tmp, "home"), DisablePATH: true})
	srv.SetLibraryManager(lib)
	srv.SetCompanionManager(companion.NewManager(filepath.Join(tmp, "companion"), st, eng, reg))

	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	// 1. GET /api/v1/companion initializes 9 presets + daily topic
	resp, err := http.Get(ts.URL + "/api/v1/companion")
	if err != nil || resp.StatusCode != http.StatusOK {
		t.Fatalf("GET companion: err=%v status=%v", err, resp)
	}
	var snap companion.Snapshot
	_ = json.NewDecoder(resp.Body).Decode(&snap)
	resp.Body.Close()
	if snap.Config.TopicID == "" || len(snap.Memories) != 9 || !snap.Config.AutoOrganize {
		t.Fatalf("unexpected initial snapshot: %+v", snap)
	}

	// 2. POST custom memory + lock it + verify agent PATCH returns 423 Locked
	doReq := func(method, url string, body any, headers map[string]string) *http.Response {
		b, _ := json.Marshal(body)
		req, _ := http.NewRequest(method, url, bytes.NewReader(b))
		req.Header.Set("Content-Type", "application/json")
		for k, v := range headers {
			req.Header.Set(k, v)
		}
		r, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatalf("%s %s: %v", method, url, err)
		}
		return r
	}

	r := doReq(http.MethodPost, ts.URL+"/api/v1/companion/memories", map[string]any{
		"title":         "咖啡习惯",
		"prompt":        "记录喝咖啡与犯困规律",
		"maxChars":      160,
		"visibleAgents": []string{"antigravity"},
		"autoUpdate":    false,
	}, nil)
	if r.StatusCode != http.StatusCreated {
		t.Fatalf("expected 201 create memory, got %d", r.StatusCode)
	}
	var created companion.Memory
	_ = json.NewDecoder(r.Body).Decode(&created)
	r.Body.Close()

	rLock := doReq(http.MethodPatch, ts.URL+"/api/v1/companion/memories/"+created.ID, map[string]any{
		"content": "尝试写入锁定项",
	}, map[string]string{"X-Clowder-Actor": "agent"})
	if rLock.StatusCode != http.StatusLocked {
		t.Fatalf("expected 423 Locked for agent edit on locked memory, got %d", rLock.StatusCode)
	}
	rLock.Body.Close()

	// 2b. Verify server-wired companion <-> library managed instruction set sync end-to-end
	rSyncOn := doReq(http.MethodPatch, ts.URL+"/api/v1/companion/memories/"+created.ID, map[string]any{
		"content": "上午喝美式，下午两点后不碰咖啡因。",
		"syncCli": true,
	}, nil)
	if rSyncOn.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 syncCli=true, got %d", rSyncOn.StatusCode)
	}
	rSyncOn.Body.Close()
	libView, err := lib.View()
	if err != nil {
		t.Fatalf("library View: %v", err)
	}
	foundSynced := false
	for _, s := range libView.InstrSets {
		if s.ID == "companion-mem-"+created.ID && strings.Contains(s.Text, "上午喝美式") {
			foundSynced = true
		}
	}
	if !foundSynced {
		t.Fatalf("expected companion memory synced into real library manager, sets=%+v", libView.InstrSets)
	}
	rSyncOff := doReq(http.MethodPatch, ts.URL+"/api/v1/companion/memories/"+created.ID, map[string]any{
		"syncCli": false,
	}, nil)
	if rSyncOff.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 syncCli=false, got %d", rSyncOff.StatusCode)
	}
	rSyncOff.Body.Close()
	libView2, _ := lib.View()
	for _, s := range libView2.InstrSets {
		if s.ID == "companion-mem-"+created.ID {
			t.Fatalf("expected managed library set removed on syncCli=false")
		}
	}

	// 3. Create & close open loop
	rLoop := doReq(http.MethodPost, ts.URL+"/api/v1/companion/loops", map[string]any{
		"title":     "下午三点防甜饮",
		"whenLabel": "今天下午",
	}, nil)
	if rLoop.StatusCode != http.StatusCreated {
		t.Fatalf("expected 201 create loop, got %d", rLoop.StatusCode)
	}
	var lp companion.OpenLoop
	_ = json.NewDecoder(rLoop.Body).Decode(&lp)
	rLoop.Body.Close()

	rDone := doReq(http.MethodPatch, ts.URL+"/api/v1/companion/loops/"+lp.ID, map[string]any{"status": "done"}, nil)
	if rDone.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 patch loop, got %d", rDone.StatusCode)
	}
	rDone.Body.Close()

	// 4. Proactive say posts message and enforces cooldown on immediate repeat
	rSay1 := doReq(http.MethodPost, ts.URL+"/api/v1/companion/say", map[string]any{
		"content": "头还疼吗？",
		"cue":     "头疼回访",
	}, nil)
	if rSay1.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 say, got %d", rSay1.StatusCode)
	}
	var say1 companion.SayResult
	_ = json.NewDecoder(rSay1.Body).Decode(&say1)
	rSay1.Body.Close()
	if !say1.Sent {
		t.Fatalf("expected say1 sent=true, got %+v", say1)
	}

	rSay2 := doReq(http.MethodPost, ts.URL+"/api/v1/companion/say", map[string]any{
		"content": "立刻又说一句",
	}, nil)
	var say2 companion.SayResult
	_ = json.NewDecoder(rSay2.Body).Decode(&say2)
	rSay2.Body.Close()
	if !say2.Gated || say2.Sent {
		t.Fatalf("expected say2 gated=true, got %+v", say2)
	}
}

func TestCompanionOrganizeEndpointRejectsUnreadyMainAgent(t *testing.T) {
	tmp := t.TempDir()
	st, err := store.Open(filepath.Join(tmp, "clowder.db"))
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	defer st.Close()

	ctx := context.Background()
	ds, err := st.CreateAgent(ctx, store.Agent{
		ID:          "deepseek",
		Name:        "jingjing",
		DisplayName: "鲸鲸",
		Adapter:     "deepseek",
		Available:   true,
	})
	if err != nil {
		t.Fatalf("create agent: %v", err)
	}

	reg := runtime.NewDefaultRegistry()
	eng := engine.New(st, reg)
	srv := New(st, eng, reg)
	srv.SetCompanionManager(companion.NewManager(filepath.Join(tmp, "companion"), st, eng, reg))
	srv.ReportAgentAuthFailure(ds, "未登录 DeepSeek 桌面版账号或配置 DEEPSEEK_API_KEY")

	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	for _, endpoint := range []string{"/api/v1/companion/organize?async=1", "/api/v1/companion/organize"} {
		resp, err := http.Post(ts.URL+endpoint, "application/json", nil)
		if err != nil {
			t.Fatalf("POST %s: %v", endpoint, err)
		}
		var body struct {
			Error       string `json:"error"`
			Code        string `json:"code"`
			MainAgentID string `json:"mainAgentId"`
		}
		_ = json.NewDecoder(resp.Body).Decode(&body)
		resp.Body.Close()

		if resp.StatusCode != http.StatusConflict {
			t.Fatalf("POST %s: expected 409 Conflict, got %d (body=%+v)", endpoint, resp.StatusCode, body)
		}
		if body.Code != "main_agent_not_ready" || body.MainAgentID != "deepseek" {
			t.Fatalf("POST %s: unexpected structured error body: %+v", endpoint, body)
		}
		if strings.TrimSpace(body.Error) == "" || strings.Contains(body.Error, "DEEPSEEK_API_KEY") {
			t.Fatalf("POST %s: error message must be friendly and redacted, got %q", endpoint, body.Error)
		}
	}
}
