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
	officialHub := relay.NewHub("", nil, "official-1.0")
	officialSrv := httptest.NewServer(officialHub.Handler())
	defer officialSrv.Close()
	origDefault := relay.DefaultOfficialRelayURL
	relay.DefaultOfficialRelayURL = officialSrv.URL
	t.Cleanup(func() { relay.DefaultOfficialRelayURL = origDefault })

	srv, _ := newTestSecurityServer(t)
	cfgPath := filepath.Join(t.TempDir(), "relay.json")
	mgr, err := relay.NewManager(cfgPath, srv.Handler(), "test-1.0")
	if err != nil {
		t.Fatalf("new relay manager: %v", err)
	}
	defer mgr.Close()
	srv.SetRelayManager(mgr)
	h := srv.Handler()

	// 1. Initial status returns generated deviceId & fingerprint, disabled by default, with official relay ready.
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/v1/relay/status", nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("GET status: %d %s", rec.Code, rec.Body.String())
	}
	var st relay.StatusView
	if err := json.Unmarshal(rec.Body.Bytes(), &st); err != nil {
		t.Fatalf("decode status: %v", err)
	}
	if st.Enabled || st.DeviceID == "" || st.Fingerprint == "" || st.UsingCustom || st.RelayURL != officialSrv.URL || st.DefaultRelayURL != officialSrv.URL {
		t.Fatalf("unexpected initial status: %+v", st)
	}

	// 2. Enabling without relayUrl succeeds immediately using the built-in official relay.
	rec = httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest(http.MethodPut, "/api/v1/relay/config", bytes.NewBufferString(`{"enabled":true}`)))
	if rec.Code != http.StatusOK {
		t.Fatalf("expected 200 when enabling with built-in official relay, got %d %s", rec.Code, rec.Body.String())
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &st); err != nil {
		t.Fatalf("decode zero-config status: %v", err)
	}
	if !st.Enabled || st.UsingCustom || st.RelayURL != officialSrv.URL {
		t.Fatalf("unexpected zero-config enabled status: %+v", st)
	}

	// 2b. Pairing works immediately on the official relay without any custom relay setup.
	rec = httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/api/v1/relay/pair", nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("POST pair on official relay: %d %s", rec.Code, rec.Body.String())
	}
	var officialPair relay.ActivePairing
	if err := json.Unmarshal(rec.Body.Bytes(), &officialPair); err != nil {
		t.Fatalf("decode official pair: %v", err)
	}
	if !strings.HasPrefix(officialPair.URL, officialSrv.URL+"/#pair=") || !strings.Contains(officialPair.QRSVG, "<svg") {
		t.Fatalf("unexpected official pairing response: url=%q", officialPair.URL)
	}

	// 3. Configure custom relayUrl + token + deviceName.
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
	if !st.Enabled || !st.UsingCustom || !st.HasToken || st.DeviceName != "办公室 Mac Mini" || st.RelayURL != hubSrv.URL || st.CustomRelayURL != hubSrv.URL {
		t.Fatalf("unexpected updated status: %+v", st)
	}

	// 4. Create one-time QR pairing ticket on custom relay.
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

	// 4b. Resetting relayUrl to empty restores the official relay and clears custom token.
	rec = httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest(http.MethodPut, "/api/v1/relay/config", bytes.NewBufferString(`{"relayUrl":""}`)))
	if rec.Code != http.StatusOK {
		t.Fatalf("PUT reset config: %d %s", rec.Code, rec.Body.String())
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &st); err != nil {
		t.Fatalf("decode reset status: %v", err)
	}
	if st.UsingCustom || st.CustomRelayURL != "" || st.HasToken || st.RelayURL != officialSrv.URL {
		t.Fatalf("expected reset to official relay, got %+v", st)
	}

	// 5. Revoking non-existent client returns 404.
	rec = httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest(http.MethodDelete, "/api/v1/relay/clients/nonexistent", nil))
	if rec.Code != http.StatusNotFound {
		t.Fatalf("expected 404 for nonexistent client, got %d", rec.Code)
	}
}
