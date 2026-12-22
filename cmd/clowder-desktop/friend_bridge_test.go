package main

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"io"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/friends"
	"github.com/meow-club/clowder-ai-air/internal/localserver"
)

func decodeBridgeBootstrap(t *testing.T, b *desktopBridge) desktopBridgeBootstrap {
	t.Helper()
	winURL := b.WindowURL("http://127.0.0.1:3030")
	parsed, err := url.Parse(winURL)
	if err != nil {
		t.Fatalf("parse window url: %v", err)
	}
	if !strings.HasPrefix(parsed.Fragment, desktopBridgeHashPrefix) {
		t.Fatalf("unexpected fragment %q", parsed.Fragment)
	}
	raw, err := base64.RawURLEncoding.DecodeString(strings.TrimPrefix(parsed.Fragment, desktopBridgeHashPrefix))
	if err != nil {
		t.Fatalf("decode bootstrap: %v", err)
	}
	var boot desktopBridgeBootstrap
	if err := json.Unmarshal(raw, &boot); err != nil {
		t.Fatalf("unmarshal bootstrap: %v", err)
	}
	return boot
}

func TestDesktopFriendBridgeCapabilitiesAndTrustedForwarding(t *testing.T) {
	t.Setenv("PATH", t.TempDir())
	t.Setenv("HOME", t.TempDir())
	t.Setenv("CLOWDER_HOST_HOME", t.TempDir())

	br, err := startDesktopBridge("http://127.0.0.1:3030", &fakeNotifier{perm: permDefault}, nil)
	if err != nil {
		t.Fatalf("startDesktopBridge: %v", err)
	}
	defer func() { _ = br.Close() }()

	// 1) Attached/no embedded backend: bootstrap false and PATCH is rejected with structured 403.
	if boot := decodeBridgeBootstrap(t, br); boot.CanApproveFriendActions {
		t.Fatalf("attached desktop must report canApproveFriendActions=false")
	}
	doPatch := func(withToken bool, body any) *http.Response {
		t.Helper()
		raw, _ := json.Marshal(body)
		req, err := http.NewRequest(http.MethodPatch, br.baseURL+"/api/v1/friends/profile", bytes.NewReader(raw))
		if err != nil {
			t.Fatalf("new request: %v", err)
		}
		req.Header.Set("Origin", "http://127.0.0.1:3030")
		req.Header.Set("Content-Type", "application/json")
		if withToken {
			req.Header.Set(desktopBridgeTokenHdr, br.token)
		}
		resp, err := (&http.Client{Timeout: 5 * time.Second}).Do(req)
		if err != nil {
			t.Fatalf("PATCH bridge: %v", err)
		}
		return resp
	}
	resp := doPatch(false, map[string]any{"defaultCatId": "banban"})
	resp.Body.Close()
	if resp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("missing bridge token status = %d, want 401", resp.StatusCode)
	}
	resp = doPatch(true, map[string]any{"defaultCatId": "banban"})
	var attachedErr map[string]any
	_ = json.NewDecoder(resp.Body).Decode(&attachedErr)
	resp.Body.Close()
	if resp.StatusCode != http.StatusForbidden || attachedErr["code"] != "attached_external_backend" || attachedErr["canApproveFriendActions"] != false {
		t.Fatalf("attached bridge PATCH = %d body=%v", resp.StatusCode, attachedErr)
	}

	// 2) Embedded localserver attached to the bridge: capabilities flip true and trusted
	// in-process forwarding reaches the real backend handler (bypassing the HTTP 403 gate).
	inst, err := localserver.Start(context.Background(), localserver.Options{
		Addr:             "127.0.0.1:0",
		DataPath:         filepath.Join(t.TempDir(), "clowder.db"),
		Version:          "test-1.0",
		SkipHandoverTake: true,
	})
	if err != nil {
		t.Fatalf("start embedded localserver: %v", err)
	}
	defer func() {
		ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
		defer cancel()
		_ = inst.Close(ctx)
	}()

	br.SetFriendBackend(inst)
	if boot := decodeBridgeBootstrap(t, br); !boot.CanApproveFriendActions {
		t.Fatalf("embedded desktop must report canApproveFriendActions=true")
	}
	resp = doPatch(true, map[string]any{"defaultCatId": "banban", "exposedCatIds": []string{"banban"}})
	resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("trusted bridge profile PATCH status = %d, want 200", resp.StatusCode)
	}

	// CORS preflight must advertise PATCH for the bridge endpoints.
	req, _ := http.NewRequest(http.MethodOptions, br.baseURL+"/api/v1/friends/profile", nil)
	req.Header.Set("Origin", "http://127.0.0.1:3030")
	req.Header.Set("Access-Control-Request-Method", "PATCH")
	resp, err = (&http.Client{Timeout: 5 * time.Second}).Do(req)
	if err != nil {
		t.Fatalf("OPTIONS bridge: %v", err)
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusNoContent || !strings.Contains(resp.Header.Get("Access-Control-Allow-Methods"), "PATCH") {
		t.Fatalf("preflight status=%d methods=%q", resp.StatusCode, resp.Header.Get("Access-Control-Allow-Methods"))
	}

	// 3) System state SSE payload mirrors the same capability.
	shell := &desktopShell{dataPath: filepath.Join(t.TempDir(), "clowder.db")}
	shell.backendCtrl = newDesktopBackendController(
		&backendTarget{URL: inst.URL(), Attached: false, Instance: inst},
		"127.0.0.1:0",
		shell.dataPath,
		"test-1.0",
		nil,
		&shell.quitting,
	)
	ctrl := newDesktopSystemController(shell, nil, nil, br, nil, nil, nil)
	ctrl.queryWorkingFn = func() []string { return nil }
	if st := ctrl.State(); !st.CanApproveFriendActions || st.Mode != "embedded" {
		t.Fatalf("embedded system state capability missing: %+v", st)
	}
	shellAttached := &desktopShell{dataPath: filepath.Join(t.TempDir(), "clowder.db")}
	shellAttached.backendCtrl = newDesktopBackendController(
		&backendTarget{URL: "http://127.0.0.1:4200", Attached: true},
		"127.0.0.1:4200",
		shellAttached.dataPath,
		"test-1.0",
		nil,
		&shellAttached.quitting,
	)
	ctrlAttached := newDesktopSystemController(shellAttached, nil, nil, br, nil, nil, nil)
	ctrlAttached.queryWorkingFn = func() []string { return nil }
	if st := ctrlAttached.State(); st.CanApproveFriendActions || st.Mode != "attached" {
		t.Fatalf("attached system state must report canApproveFriendActions=false: %+v", st)
	}

	// Detaching restores attached behavior.
	br.SetFriendBackend(nil)
	if boot := decodeBridgeBootstrap(t, br); boot.CanApproveFriendActions {
		t.Fatalf("detached desktop must report canApproveFriendActions=false")
	}
	resp = doPatch(true, map[string]any{"defaultCatId": "banban"})
	resp.Body.Close()
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("detached bridge PATCH status = %d, want 403", resp.StatusCode)
	}
}

func TestDesktopFriendBridgeForwardsFriendPatchAndApprovalResolve(t *testing.T) {
	t.Setenv("PATH", t.TempDir())
	t.Setenv("HOME", t.TempDir())
	t.Setenv("CLOWDER_HOST_HOME", t.TempDir())

	dir := t.TempDir()
	dbPath := filepath.Join(dir, "clowder.db")
	rawState, err := json.Marshal(friends.FileState{
		Profile: friends.ProfileConfig{DisplayName: "桥测本机"},
		Friends: []friends.Friend{{
			DeviceID:    "peer-bridge-1",
			Name:        "桥测好友",
			AddedAt:     "2026-01-01T00:00:00Z",
			ReplyPolicy: friends.ReplyPolicyAskBeforeSend,
		}},
	})
	if err != nil {
		t.Fatalf("marshal friends.json: %v", err)
	}
	if err := os.WriteFile(friends.DefaultConfigPathForDB(dbPath), rawState, 0o600); err != nil {
		t.Fatalf("seed friends.json: %v", err)
	}

	inst, err := localserver.Start(context.Background(), localserver.Options{
		Addr:             "127.0.0.1:0",
		DataPath:         dbPath,
		Version:          "test-1.0",
		SkipHandoverTake: true,
	})
	if err != nil {
		t.Fatalf("start embedded localserver: %v", err)
	}
	defer func() {
		ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
		defer cancel()
		_ = inst.Close(ctx)
	}()

	br, err := startDesktopBridge("http://127.0.0.1:3030", &fakeNotifier{perm: permDefault}, nil)
	if err != nil {
		t.Fatalf("startDesktopBridge: %v", err)
	}
	defer func() { _ = br.Close() }()
	br.SetFriendBackend(inst)

	do := func(method, path string, body any, withToken bool) *http.Response {
		t.Helper()
		raw, _ := json.Marshal(body)
		req, err := http.NewRequest(method, br.baseURL+path, bytes.NewReader(raw))
		if err != nil {
			t.Fatalf("new request: %v", err)
		}
		req.Header.Set("Origin", "http://127.0.0.1:3030")
		req.Header.Set("Content-Type", "application/json")
		if withToken {
			req.Header.Set(desktopBridgeTokenHdr, br.token)
		}
		resp, err := (&http.Client{Timeout: 5 * time.Second}).Do(req)
		if err != nil {
			t.Fatalf("%s %s: %v", method, path, err)
		}
		return resp
	}

	// PATCH /api/v1/friends/{id} through the authenticated bridge reaches the trusted backend path.
	resp := do(http.MethodPatch, "/api/v1/friends/peer-bridge-1", map[string]any{"replyPolicy": "auto"}, true)
	var snap friends.SnapshotView
	_ = json.NewDecoder(resp.Body).Decode(&snap)
	resp.Body.Close()
	if resp.StatusCode != http.StatusOK || len(snap.Friends) != 1 || snap.Friends[0].ReplyPolicy != friends.ReplyPolicyAuto {
		t.Fatalf("bridge friend PATCH status=%d snapshot=%+v", resp.StatusCode, snap)
	}

	// POST /api/v1/approvals/{id}/resolve through the bridge reaches the backend (missing id -> 404).
	resp = do(http.MethodPost, "/api/v1/approvals/apr_missing/resolve", map[string]any{"decision": "approve"}, true)
	bodyBytes, _ := io.ReadAll(resp.Body)
	resp.Body.Close()
	if resp.StatusCode != http.StatusNotFound {
		t.Fatalf("bridge approval resolve status=%d body=%s, want 404 from backend", resp.StatusCode, string(bodyBytes))
	}
	if resp = do(http.MethodPost, "/api/v1/approvals/apr_missing/resolve", map[string]any{"decision": "approve"}, false); resp.StatusCode != http.StatusUnauthorized {
		resp.Body.Close()
		t.Fatalf("bridge approval resolve without token status=%d, want 401", resp.StatusCode)
	} else {
		resp.Body.Close()
	}
}
