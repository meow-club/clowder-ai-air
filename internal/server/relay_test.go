package server

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strconv"
	"strings"
	"testing"

	"github.com/meow-club/clowder-ai-air/internal/relay"
	"github.com/meow-club/clowder-ai-air/internal/store"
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

	// 5. Renaming or revoking non-existent client returns 404; empty name returns 400.
	rec = httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest(http.MethodPatch, "/api/v1/relay/clients/nonexistent", bytes.NewBufferString(`{"name":"我的主力机"}`)))
	if rec.Code != http.StatusNotFound {
		t.Fatalf("expected 404 for renaming nonexistent client, got %d", rec.Code)
	}
	rec = httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest(http.MethodPatch, "/api/v1/relay/clients/nonexistent", bytes.NewBufferString(`{"name":"   "}`)))
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("expected 400 for empty client name, got %d", rec.Code)
	}
	rec = httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest(http.MethodDelete, "/api/v1/relay/clients/nonexistent", nil))
	if rec.Code != http.StatusNotFound {
		t.Fatalf("expected 404 for nonexistent client, got %d", rec.Code)
	}
}

func TestListMessagesCompactAndPagination(t *testing.T) {
	srv, st := newTestSecurityServer(t)
	h := srv.Handler()
	ctx := t.Context()

	tp, err := st.CreateTopic(ctx, store.Topic{Title: "Mobile Perf"}, nil)
	if err != nil {
		t.Fatalf("create topic: %v", err)
	}
	huge := strings.Repeat("x", 1500)
	for i := 0; i < 4; i++ {
		msg := store.Message{
			TopicID:    tp.ID,
			Channel:    store.ChannelPublic,
			SenderType: store.SenderAgent,
			SenderName: "斑斑",
			Content:    "reply",
			Thinking:   huge,
			ToolEvents: []store.ToolEvent{{ID: "t1", Type: "tool_use", ToolName: "run", Input: huge, Output: huge}},
			Status:     store.StatusComplete,
		}
		if _, err := st.CreateMessage(ctx, msg); err != nil {
			t.Fatalf("create msg %d: %v", i, err)
		}
	}
	// Also insert a DM message that compact mode must strip.
	dm := store.Message{
		TopicID:    tp.ID,
		Channel:    store.ChannelDM,
		SenderType: store.SenderAgent,
		Content:    "secret dm",
		Status:     store.StatusComplete,
	}
	if _, err := st.CreateMessage(ctx, dm); err != nil {
		t.Fatalf("create dm: %v", err)
	}

	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/v1/topics/"+tp.ID+"/messages?compact=1&limit=2", nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("compact list: %d %s", rec.Code, rec.Body.String())
	}
	var page1 struct {
		Messages  []store.Message `json:"messages"`
		HasMore   bool            `json:"hasMore"`
		OldestSeq int64           `json:"oldestSeq"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &page1); err != nil {
		t.Fatalf("decode page1: %v", err)
	}
	if len(page1.Messages) != 2 || !page1.HasMore || page1.OldestSeq <= 0 {
		t.Fatalf("unexpected page1: len=%d hasMore=%v oldest=%d", len(page1.Messages), page1.HasMore, page1.OldestSeq)
	}
	for _, m := range page1.Messages {
		if m.Channel == store.ChannelDM {
			t.Fatalf("compact mode leaked DM message")
		}
		if len([]rune(m.Thinking)) > 1205 {
			t.Fatalf("expected thinking truncated, got %d runes", len([]rune(m.Thinking)))
		}
		if len(m.ToolEvents) != 1 || len([]rune(m.ToolEvents[0].Output)) > 405 {
			t.Fatalf("expected tool output truncated, got %d runes", len([]rune(m.ToolEvents[0].Output)))
		}
	}

	// Fetch older page via beforeSeq.
	rec2 := httptest.NewRecorder()
	h.ServeHTTP(rec2, httptest.NewRequest(http.MethodGet, "/api/v1/topics/"+tp.ID+"/messages?compact=1&limit=2&beforeSeq="+strconv.FormatInt(page1.OldestSeq, 10), nil))
	if rec2.Code != http.StatusOK {
		t.Fatalf("older page: %d %s", rec2.Code, rec2.Body.String())
	}
	var page2 struct {
		Messages []store.Message `json:"messages"`
		HasMore  bool            `json:"hasMore"`
	}
	if err := json.Unmarshal(rec2.Body.Bytes(), &page2); err != nil {
		t.Fatalf("decode page2: %v", err)
	}
	if len(page2.Messages) != 2 || page2.HasMore {
		t.Fatalf("unexpected page2: len=%d hasMore=%v", len(page2.Messages), page2.HasMore)
	}
}
