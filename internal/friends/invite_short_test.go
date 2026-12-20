package friends

import (
	"context"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"regexp"
	"strings"
	"testing"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/relay"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

func TestShortInviteFormatAndExtraction(t *testing.T) {
	re := regexp.MustCompile(`^CAT-[23456789ABCDEFGHJKMNPQRSTUVWXYZ]{4}-[23456789ABCDEFGHJKMNPQRSTUVWXYZ]{4}$`)
	for i := 0; i < 64; i++ {
		code, err := GenerateShortInviteCode()
		if err != nil {
			t.Fatalf("GenerateShortInviteCode failed: %v", err)
		}
		if !re.MatchString(code) {
			t.Fatalf("unexpected short code format: %q", code)
		}
		if strings.ContainsAny(code[4:], "0O1IL") {
			t.Fatalf("ambiguous char found in short code: %q", code)
		}
	}

	cases := []struct {
		raw      string
		wantKind InviteInputKind
		wantNorm string
	}{
		{"CAT-7K9P-X3M2", InviteInputShort, "CAT-7K9P-X3M2"},
		{"来我的猫咖串门，粘贴邀请码：cat 7k9p·x3m2 谢谢", InviteInputShort, "CAT-7K9P-X3M2"},
		{"  clowder-f2://abc_123-XYZ  ", InviteInputCompact, "clowder-f2://abc_123-XYZ"},
		{"粘贴这串：clowder-friend://v1?d=eyJ2IjoxfQ", InviteInputLegacy, "clowder-friend://v1?d=eyJ2IjoxfQ"},
	}
	for _, tc := range cases {
		kind, norm, ok := ExtractInviteInput(tc.raw)
		if !ok || kind != tc.wantKind || norm != tc.wantNorm {
			t.Fatalf("ExtractInviteInput(%q) = (%q, %q, %v), want (%q, %q, true)", tc.raw, kind, norm, ok, tc.wantKind, tc.wantNorm)
		}
	}
}

func TestP256CompressionAndCompactInviteAndEnvelope(t *testing.T) {
	id, err := relay.GenerateIdentityKey()
	if err != nil {
		t.Fatal(err)
	}
	pub65 := id.PublicBytes()
	pub33, err := CompressP256PublicKey(pub65)
	if err != nil {
		t.Fatalf("CompressP256PublicKey failed: %v", err)
	}
	if len(pub33) != 33 {
		t.Fatalf("expected 33 bytes, got %d", len(pub33))
	}
	roundtrip, err := DecompressP256PublicKey(pub33)
	if err != nil {
		t.Fatalf("DecompressP256PublicKey failed: %v", err)
	}
	if string(roundtrip) != string(pub65) {
		t.Fatalf("decompressed public key does not match original")
	}

	payload := InvitePayload{
		Version:  1,
		DeviceID: id.DeviceID(),
		SignPub:  relay.B64U(pub65),
		Name:     "政东的猫咖",
		RelayURL: relay.DefaultRelayHTTPBase(),
		LANAddrs: []string{"192.168.1.9:18991"},
		Code:     "one-time-secret-ticket",
	}

	compact, err := EncodeCompactInviteCode(payload)
	if err != nil {
		t.Fatalf("EncodeCompactInviteCode failed: %v", err)
	}
	if !strings.HasPrefix(compact, CompactInvitePrefix) {
		t.Fatalf("expected %s prefix, got %q", CompactInvitePrefix, compact)
	}
	if len(compact) > 220 {
		t.Fatalf("compact offline code unexpectedly long (%d chars): %s", len(compact), compact)
	}
	parsedCompact, err := ParseInviteCode("复制这串离线码：" + compact)
	if err != nil {
		t.Fatalf("ParseInviteCode(compact) failed: %v", err)
	}
	if parsedCompact.DeviceID != payload.DeviceID || parsedCompact.SignPub != payload.SignPub || parsedCompact.Code != payload.Code {
		t.Fatalf("compact roundtrip mismatch: got %+v", parsedCompact)
	}

	shortCode := "CAT-7K9P-X3M2"
	lid, blob, err := SealInviteEnvelope(shortCode, payload)
	if err != nil {
		t.Fatalf("SealInviteEnvelope failed: %v", err)
	}
	if len(lid) != 32 {
		t.Fatalf("expected 32-char lookupID, got %q", lid)
	}
	opened, err := OpenInviteEnvelope(shortCode, blob)
	if err != nil {
		t.Fatalf("OpenInviteEnvelope failed: %v", err)
	}
	if opened.DeviceID != payload.DeviceID || opened.Code != payload.Code {
		t.Fatalf("envelope roundtrip mismatch: got %+v", opened)
	}
	if _, err := OpenInviteEnvelope("CAT-7K9P-X3M3", blob); err == nil {
		t.Fatalf("expected decryption failure with wrong short code")
	}
}

func TestShortInviteEndToEndHandshakeAndBurnAfterUse(t *testing.T) {
	hub := relay.NewHub("", nil, "test")
	ts := httptest.NewServer(hub.Handler())
	defer ts.Close()

	dir := t.TempDir()
	relayA, err := relay.NewManager(filepath.Join(dir, "relayA.json"), http.NotFoundHandler(), "test")
	if err != nil {
		t.Fatal(err)
	}
	relayB, err := relay.NewManager(filepath.Join(dir, "relayB.json"), http.NotFoundHandler(), "test")
	if err != nil {
		t.Fatal(err)
	}
	relayURL := ts.URL
	if _, err := relayA.UpdateConfig(nil, &relayURL, nil, nil); err != nil {
		t.Fatal(err)
	}
	if _, err := relayB.UpdateConfig(nil, &relayURL, nil, nil); err != nil {
		t.Fatal(err)
	}

	catsA := func(context.Context) ([]store.Agent, error) {
		return []store.Agent{{ID: "banban", Name: "斑斑", DisplayName: "斑斑", Available: true}}, nil
	}
	catsB := func(context.Context) ([]store.Agent, error) {
		return []store.Agent{{ID: "yanyan", Name: "砚砚", DisplayName: "砚砚", Available: true}}, nil
	}

	mgrA, err := NewManager(filepath.Join(dir, "friendsA.json"), relayA, catsA)
	if err != nil {
		t.Fatal(err)
	}
	mgrB, err := NewManager(filepath.Join(dir, "friendsB.json"), relayB, catsB)
	if err != nil {
		t.Fatal(err)
	}
	// Disable LAN on both so handshake goes deterministically via relay.
	off := false
	nameA := "政东的猫咖"
	nameB := "泽丰的猫咖"
	if _, err := mgrA.UpdateProfile(context.Background(), &nameA, nil, nil, &off, nil, nil); err != nil {
		t.Fatal(err)
	}
	if _, err := mgrB.UpdateProfile(context.Background(), &nameB, nil, nil, &off, nil, nil); err != nil {
		t.Fatal(err)
	}
	mgrA.Start()
	mgrB.Start()
	defer mgrA.Close()
	defer mgrB.Close()
	defer relayA.Close()
	defer relayB.Close()

	inv, err := mgrA.CreateInvite(context.Background())
	if err != nil {
		t.Fatalf("CreateInvite failed: %v", err)
	}
	if inv.Mode != "short" || !strings.HasPrefix(inv.Code, "CAT-") || inv.ShortCode != inv.Code {
		t.Fatalf("expected short mode CAT- code, got mode=%q code=%q", inv.Mode, inv.Code)
	}
	if !strings.HasPrefix(inv.OfflineCode, CompactInvitePrefix) {
		t.Fatalf("expected compact offline backup code, got %q", inv.OfflineCode)
	}
	if inv.QRSVG == "" || !inv.QRHasCenter {
		t.Fatalf("expected rounded QR SVG with center badge reservation")
	}

	// Wait briefly for relayA's outbound WS to finish registering on hub.
	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		if relayA.Status().Connected {
			break
		}
		time.Sleep(30 * time.Millisecond)
	}
	if !relayA.Status().Connected {
		t.Fatalf("relayA failed to connect to test hub")
	}

	// Host B pastes a full chat sentence containing the short code in lowercase.
	chatMsg := "来我的猫咖串门，粘贴邀请码：" + strings.ToLower(inv.Code) + " 即可！"
	fv, via, err := mgrB.AddByInvite(context.Background(), chatMsg, "")
	if err != nil {
		t.Fatalf("AddByInvite via short code failed: %v", err)
	}
	if via != ViaRelay {
		t.Fatalf("expected ViaRelay, got %q", via)
	}
	if fv.Name != "政东的猫咖" || len(fv.Cats) != 1 || fv.Cats[0].Name != "斑斑" {
		t.Fatalf("unexpected friend view after handshake: %+v", fv)
	}

	// Blind envelope on relay should be deleted asynchronously after consumption.
	lid, _ := DeriveShortInviteLookupID(inv.Code)
	deleted := false
	for i := 0; i < 30; i++ {
		_, gerr := relayB.GetBlindInvite(context.Background(), lid)
		if gerr == relay.ErrInviteNotFound {
			deleted = true
			break
		}
		time.Sleep(30 * time.Millisecond)
	}
	if !deleted {
		t.Fatalf("expected blind invite envelope to be burned on relay after handshake")
	}

	// Reusing the same short code must fail.
	if _, _, err := mgrB.AddByInvite(context.Background(), inv.Code, ""); err == nil {
		t.Fatalf("expected second AddByInvite with consumed short code to fail")
	}
}
