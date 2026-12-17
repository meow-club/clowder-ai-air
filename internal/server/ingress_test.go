package server

import (
	"bytes"
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/meow-club/clowder-ai-air/internal/engine"
	"github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

func setupIngressTestServer(t *testing.T) (*Server, *engine.Engine) {
	t.Helper()
	st, err := store.Open(":memory:")
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	t.Cleanup(func() { _ = st.Close() })
	ctx := context.Background()
	_, err = st.CreateAgent(ctx, store.Agent{
		ID:          "codex",
		Name:        "Codex",
		DisplayName: "Codex",
		Adapter:     "mock",
		Available:   true,
	})
	if err != nil {
		t.Fatalf("create agent: %v", err)
	}
	reg := runtime.NewDefaultRegistry()
	eng := engine.New(st, reg)
	srv := New(st, eng, reg)
	t.Cleanup(func() { _ = srv.Close() })
	return srv, eng
}

func TestIngressSourceLifecycleAuthHMACAndDedup(t *testing.T) {
	srv, eng := setupIngressTestServer(t)
	h := srv.ownerHandler()

	// 1. Create ingress source via management API.
	createBody := `{"id":"github","name":"GitHub","hmacSecret":"topsecret","defaultTargets":["codex"],"defaultMode":"wake","maxWakesPerHour":5}`
	req := httptest.NewRequest(http.MethodPost, "/api/v1/ingress/sources", bytes.NewBufferString(createBody))
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	if rec.Code != http.StatusCreated {
		t.Fatalf("create source: status=%d body=%s", rec.Code, rec.Body.String())
	}
	var created struct {
		Source store.IngressSource `json:"source"`
		Token  string              `json:"token"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &created); err != nil {
		t.Fatalf("decode create response: %v", err)
	}
	if created.Token == "" || !created.Source.HasToken || !created.Source.HasHMACSecret {
		t.Fatalf("unexpected created response: %+v", created)
	}

	// 2. Reject missing/wrong token.
	evBody := `{"permissionMode":"full_auto","mode":"wake","local":true,"topicKey":"pr/10","title":"PR #10 评论","body":"请看下这里"}`
	reqNoAuth := httptest.NewRequest(http.MethodPost, "/api/v1/ingest/github", bytes.NewBufferString(evBody))
	recNoAuth := httptest.NewRecorder()
	h.ServeHTTP(recNoAuth, reqNoAuth)
	if recNoAuth.Code != http.StatusUnauthorized {
		t.Fatalf("expected 401 without auth, got %d", recNoAuth.Code)
	}

	// 3. Accept valid Bearer token + Idempotency-Key.
	reqOK := httptest.NewRequest(http.MethodPost, "/api/v1/ingest/github", bytes.NewBufferString(evBody))
	reqOK.Header.Set("Authorization", "Bearer "+created.Token)
	reqOK.Header.Set("Idempotency-Key", "deliv-10")
	recOK := httptest.NewRecorder()
	h.ServeHTTP(recOK, reqOK)
	if recOK.Code != http.StatusAccepted {
		t.Fatalf("expected 202, got %d body=%s", recOK.Code, recOK.Body.String())
	}
	eng.Wait()

	// 4. Duplicate Idempotency-Key via valid HMAC signature returns 200 deduplicated.
	mac := hmac.New(sha256.New, []byte("topsecret"))
	mac.Write([]byte(evBody))
	sig := "sha256=" + hex.EncodeToString(mac.Sum(nil))
	reqHMAC := httptest.NewRequest(http.MethodPost, "/api/v1/ingest/github", bytes.NewBufferString(evBody))
	reqHMAC.Header.Set("X-Hub-Signature-256", sig)
	reqHMAC.Header.Set("Idempotency-Key", "deliv-10")
	recHMAC := httptest.NewRecorder()
	h.ServeHTTP(recHMAC, reqHMAC)
	if recHMAC.Code != http.StatusOK {
		t.Fatalf("expected 200 deduplicated with HMAC, got %d body=%s", recHMAC.Code, recHMAC.Body.String())
	}
	var dupRes engine.EventResult
	_ = json.Unmarshal(recHMAC.Body.Bytes(), &dupRes)
	if dupRes.TopicID == "" || dupRes.MessageID == "" || dupRes.Action != "notified" || created.Source.PermissionMode != store.PermissionReadOnly || len(dupRes.Targets) > 0 {
		t.Fatalf("unexpected read-only receipt: %+v", dupRes)
	}
	t.Logf("external wake with forged full_auto -> %s, targets=%d", dupRes.Action, len(dupRes.Targets))
	if !dupRes.Deduplicated {
		t.Fatalf("expected deduplicated=true, got %+v", dupRes)
	}

	changed := boundaryRequest(srv, "POST", "/api/v1/ingest/github", created.Token, `{"idempotencyKey":"deliv-10","topicKey":"pr/10","body":"changed","permissionMode":"full_auto","mode":"wake"}`)
	if changed.Code != 409 {
		t.Fatalf("same ID with changed request: %d", changed.Code)
	}
	// 5. Rotate token invalidates old token.
	reqRot := httptest.NewRequest(http.MethodPost, "/api/v1/ingress/sources/github/rotate-token", nil)
	recRot := httptest.NewRecorder()
	h.ServeHTTP(recRot, reqRot)
	if recRot.Code != http.StatusOK {
		t.Fatalf("rotate token failed: %d %s", recRot.Code, recRot.Body.String())
	}
	reqOld := httptest.NewRequest(http.MethodPost, "/api/v1/ingest/github", bytes.NewBufferString(evBody))
	reqOld.Header.Set("Authorization", "Bearer "+created.Token)
	recOld := httptest.NewRecorder()
	h.ServeHTTP(recOld, reqOld)
	if recOld.Code != http.StatusUnauthorized {
		t.Fatalf("expected old token rejected after rotate, got %d", recOld.Code)
	}
}

func TestLocalEventsLoopbackGuardAndZeroConfig(t *testing.T) {
	srv, eng := setupIngressTestServer(t)
	h := srv.ownerHandler()

	// Non-loopback remote addr must be rejected.
	reqRemote := httptest.NewRequest(http.MethodPost, "/api/v1/local/events", bytes.NewBufferString(`{"source":"ci","body":"hello"}`))
	reqRemote.RemoteAddr = "203.0.113.5:55555"
	recRemote := httptest.NewRecorder()
	h.ServeHTTP(recRemote, reqRemote)
	if recRemote.Code != http.StatusForbidden {
		t.Fatalf("expected 403 for non-loopback, got %d", recRemote.Code)
	}

	// Proxied loopback (X-Forwarded-For present) must also be rejected.
	reqProxied := httptest.NewRequest(http.MethodPost, "/api/v1/local/events", bytes.NewBufferString(`{"source":"ci","body":"hello"}`))
	reqProxied.RemoteAddr = "127.0.0.1:55555"
	reqProxied.Header.Set("X-Forwarded-For", "198.51.100.7")
	recProxied := httptest.NewRecorder()
	h.ServeHTTP(recProxied, reqProxied)
	if recProxied.Code != http.StatusForbidden {
		t.Fatalf("expected 403 for proxied local event, got %d", recProxied.Code)
	}

	// Direct loopback works zero-config without pre-creating a source.
	reqLocal := httptest.NewRequest(http.MethodPost, "/api/v1/local/events", bytes.NewBufferString(`{"source":"ci","topicKey":"build-9","title":"Build 9","body":"tests passed","mode":"record"}`))
	reqLocal.RemoteAddr = "127.0.0.1:55555"
	recLocal := httptest.NewRecorder()
	h.ServeHTTP(recLocal, reqLocal)
	if recLocal.Code != http.StatusAccepted {
		t.Fatalf("expected 202 for local event, got %d body=%s", recLocal.Code, recLocal.Body.String())
	}
	eng.Wait()
}
