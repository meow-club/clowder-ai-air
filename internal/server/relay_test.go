package server

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"

	"github.com/meow-club/clowder-ai-air/internal/relay"
)

func TestServerRelayAPIAndPairingLifecycle(t *testing.T) {
	srv, _ := newTestSecurityServer(t)
	cfgPath := filepath.Join(t.TempDir(), "relay.json")
	mgr, err := relay.NewManager(cfgPath, srv.Handler(), "test-1.0")
	if err != nil {
		t.Fatalf("new relay manager: %v", err)
	}
	srv.SetRelayManager(mgr)
	h := srv.Handler()

	// 1. Initial status returns generated deviceId & fingerprint, disabled by default.
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/v1/relay/status", nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("GET status: %d %s", rec.Code, rec.Body.String())
	}
	var st relay.StatusView
	if err := json.Unmarshal(rec.Body.Bytes(), &st); err != nil {
		t.Fatalf("decode status: %v", err)
	}
	if st.Enabled || st.DeviceID == "" || st.Fingerprint == "" {
		t.Fatalf("unexpected initial status: %+v", st)
	}

	// 2. Enabling without relayUrl returns 400.
	rec = httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest(http.MethodPut, "/api/v1/relay/config", bytes.NewBufferString(`{"enabled":true}`)))
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("expected 400 when enabling without relayUrl, got %d", rec.Code)
	}

	// 3. Configure relayUrl + token + deviceName (disabled so no real network dial).
	hub := relay.NewHub("tok123", nil, "test-1.0")
	hubSrv := httptest.NewServer(hub.Handler())
	defer hubSrv.Close()

	cfgBody, _ := json.Marshal(map[string]any{
		"enabled":    true,
		"relayUrl":   hubSrv.URL,
		"token":      "tok123",
		"deviceName": "办公室 Mac Mini",
	})
	rec = httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest(http.MethodPut, "/api/v1/relay/config", bytes.NewReader(cfgBody)))
	if rec.Code != http.StatusOK {
		t.Fatalf("PUT config: %d %s", rec.Code, rec.Body.String())
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &st); err != nil {
		t.Fatalf("decode updated status: %v", err)
	}
	if !st.Enabled || !st.HasToken || st.DeviceName != "办公室 Mac Mini" || st.RelayURL != hubSrv.URL {
		t.Fatalf("unexpected updated status: %+v", st)
	}

	// 4. Create one-time QR pairing ticket.
	rec = httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/api/v1/relay/pair", nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("POST pair: %d %s", rec.Code, rec.Body.String())
	}
	var pair relay.ActivePairing
	if err := json.Unmarshal(rec.Body.Bytes(), &pair); err != nil {
		t.Fatalf("decode pair: %v", err)
	}
	if !strings.HasPrefix(pair.URL, hubSrv.URL+"/#pair=") || !strings.Contains(pair.QRSVG, "<svg") {
		t.Fatalf("unexpected pairing response: url=%q", pair.URL)
	}

	// 5. Revoking non-existent client returns 404.
	rec = httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest(http.MethodDelete, "/api/v1/relay/clients/nonexistent", nil))
	if rec.Code != http.StatusNotFound {
		t.Fatalf("expected 404 for nonexistent client, got %d", rec.Code)
	}
}
