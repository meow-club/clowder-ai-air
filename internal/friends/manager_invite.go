package friends

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"strings"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/relay"
)

// CreateInvite generates a 24h single-use invite code (preferring a 13-char CAT-XXXX-XXXX
// blind-encrypted relay short code with automatic fallback to a compact clowder-f2:// offline code)
// and ensures relay connectivity for incoming handshakes.
func (m *Manager) CreateInvite(ctx context.Context) (ActiveInvite, error) {
	id, err := m.identity()
	if err != nil {
		return ActiveInvite{}, err
	}
	randBytes, err := relay.RandomBytes(16)
	if err != nil {
		return ActiveInvite{}, err
	}
	secretCode := relay.B64U(randBytes)

	st := m.store.snapshot()
	cats, _ := m.LocalExposedCats(ctx)
	lanAddrs := m.localLANAddrs()
	relayURL := m.relayMgr.EffectiveRelayURL()

	payload := InvitePayload{
		Version:    1,
		DeviceID:   id.DeviceID(),
		SignPub:    relay.B64U(id.PublicBytes()),
		Name:       st.Profile.DisplayName,
		DeviceName: m.relayMgr.Status().DeviceName,
		RelayURL:   relayURL,
		LANAddrs:   lanAddrs,
		Code:       secretCode,
		Cats:       cats,
	}
	offlineCode, err := EncodeCompactInviteCode(payload)
	if err != nil {
		return ActiveInvite{}, err
	}

	shortCode, relayID, deleteToken, mode, primaryCode := m.tryPublishBlindShortInvite(ctx, relayURL, payload, offlineCode)
	exp, prevRelayID, prevDeleteToken := m.store.setInviteTicket(secretCode, DefaultInviteTTL, relayID, deleteToken)
	m.reconcileRelayDemand()
	if prevRelayID != "" && prevDeleteToken != "" && prevRelayID != relayID {
		go func(rid, rtok string) {
			_ = m.relayMgr.DeleteBlindInvite(context.Background(), rid, rtok)
		}(prevRelayID, prevDeleteToken)
	}

	qrSVG, qrHasCenter, _ := relay.RenderRoundedQRSVG(primaryCode, mode == "short")
	offlineQRSVG := qrSVG
	if mode == "short" {
		offlineQRSVG, _, _ = relay.RenderRoundedQRSVG(offlineCode, false)
	}
	if lanAddrs == nil {
		lanAddrs = []string{}
	}
	if cats == nil {
		cats = []FriendCat{}
	}
	return ActiveInvite{
		Code:         primaryCode,
		ShortCode:    shortCode,
		OfflineCode:  offlineCode,
		Mode:         mode,
		QRSVG:        qrSVG,
		QRHasCenter:  qrHasCenter,
		OfflineQRSVG: offlineQRSVG,
		ExpiresAt:    exp.UTC().Format(time.RFC3339),
		DeviceID:     id.DeviceID(),
		Fingerprint:  relay.FormatFingerprint(id.DeviceID()),
		DisplayName:  st.Profile.DisplayName,
		LANAddrs:     lanAddrs,
		RelayURL:     relayURL,
		ExposedCats:  cats,
	}, nil
}

func (m *Manager) tryPublishBlindShortInvite(ctx context.Context, relayURL string, payload InvitePayload, offlineCode string) (shortCode, relayID, deleteToken, mode, primaryCode string) {
	mode = "offline"
	primaryCode = offlineCode
	if relayURL == "" {
		return
	}
	cand, gerr := GenerateShortInviteCode()
	if gerr != nil {
		return
	}
	lid, blob, serr := SealInviteEnvelope(cand, payload)
	if serr != nil {
		return
	}
	delBytes, derr := relay.RandomBytes(16)
	if derr != nil {
		return
	}
	delTok := relay.B64U(delBytes)
	delSum := sha256.Sum256([]byte(delTok))
	delHash := hex.EncodeToString(delSum[:])
	if perr := m.relayMgr.PutBlindInvite(ctx, lid, blob, delHash, DefaultInviteTTL); perr != nil {
		log.Printf("friends: blind short invite unavailable, falling back to compact offline code: %v", perr)
		return
	}
	return cand, lid, delTok, "short", cand
}

func (m *Manager) resolveInvitePayload(ctx context.Context, rawCode string) (InvitePayload, error) {
	s := strings.TrimSpace(rawCode)
	if s == "" {
		return InvitePayload{}, errors.New("邀请码不能为空")
	}
	if kind, extracted, ok := ExtractInviteInput(s); ok && kind == InviteInputShort {
		if m.relayMgr == nil {
			return InvitePayload{}, ErrRelayNotReady
		}
		if m.relayMgr.EffectiveRelayURL() == "" && m.relayMgr.Policy().DisablePublicRelay {
			return InvitePayload{}, errors.New("当前环境已禁用公网中继，无法解析短邀请码，请改用离线邀请码")
		}
		lookupID, err := DeriveShortInviteLookupID(extracted)
		if err != nil {
			return InvitePayload{}, err
		}
		blob, err := m.relayMgr.GetBlindInvite(ctx, lookupID)
		if err != nil {
			switch {
			case errors.Is(err, relay.ErrInviteNotFound):
				return InvitePayload{}, errors.New("邀请码不存在、已过期或已被使用")
			case errors.Is(err, relay.ErrInviteRateLimited):
				return InvitePayload{}, errors.New("邀请码查询过于频繁，请稍后再试")
			default:
				return InvitePayload{}, fmt.Errorf("无法从中继解析短邀请码（请检查网络或改用离线码）: %w", err)
			}
		}
		return OpenInviteEnvelope(extracted, blob)
	}
	return ParseInviteCode(s)
}

func newReqID(prefix string) (string, error) {
	b, err := relay.RandomBytes(12)
	if err != nil {
		return "", err
	}
	return prefix + relay.B64U(b), nil
}

// AddByInvite parses a peer's single-use invite code, completes a signed E2EE handshake,
// and stores the friend locally.
func (m *Manager) AddByInvite(ctx context.Context, rawCode string, alias string) (FriendView, TransportVia, error) {
	id, err := m.identity()
	if err != nil {
		return FriendView{}, ViaOffline, err
	}
	inv, err := m.resolveInvitePayload(ctx, rawCode)
	if err != nil {
		return FriendView{}, ViaOffline, err
	}
	if inv.DeviceID == id.DeviceID() {
		return FriendView{}, ViaOffline, ErrSelfFriend
	}
	peerPubRaw, err := relay.DecodeB64U(inv.SignPub)
	if err != nil {
		return FriendView{}, ViaOffline, err
	}

	m.relayMgr.SetDemandPeerRelay(true)
	verifiedResp, via, latency, activeAddr, err := m.performInviteHandshake(ctx, id, inv, peerPubRaw)
	if err != nil {
		m.reconcileRelayDemand()
		return FriendView{}, ViaOffline, err
	}

	friend := buildFriendFromHandshake(inv, verifiedResp, alias, m.relayMgr.EffectiveRelayURL())
	if err := m.store.upsertFriend(friend); err != nil {
		return FriendView{}, ViaOffline, err
	}

	m.recordLiveState(inv.DeviceID, via, latency, activeAddr, via == ViaRelay)
	m.reconcileRelayDemand()
	m.notifyUpdated()

	snap := m.Snapshot(ctx)
	for _, fv := range snap.Friends {
		if fv.DeviceID == inv.DeviceID {
			return fv, via, nil
		}
	}
	return FriendView{DeviceID: inv.DeviceID, Name: friend.Name, Status: via}, via, nil
}

func (m *Manager) performInviteHandshake(ctx context.Context, id *relay.IdentityKey, inv InvitePayload, peerPubRaw []byte) (handshakeRespPayload, TransportVia, time.Duration, string, error) {
	reqID, err := newReqID("hs_")
	if err != nil {
		return handshakeRespPayload{}, ViaOffline, 0, "", err
	}
	st := m.store.snapshot()
	myCats, _ := m.ExposedCatsForFriend(ctx, inv.DeviceID)
	reqBody, err := json.Marshal(handshakeReqPayload{
		ReqID:      reqID,
		Code:       inv.Code,
		Name:       st.Profile.DisplayName,
		DeviceName: m.relayMgr.Status().DeviceName,
		RelayURL:   m.relayMgr.EffectiveRelayURL(),
		LANAddrs:   m.localLANAddrs(),
		Cats:       myCats,
	})
	if err != nil {
		return handshakeRespPayload{}, ViaOffline, 0, "", err
	}
	packet, err := SealPacket(id, inv.DeviceID, peerPubRaw, KindHandshake, reqBody)
	if err != nil {
		return handshakeRespPayload{}, ViaOffline, 0, "", err
	}

	var verifiedResp handshakeRespPayload
	verifyResp := func(respRaw []byte) error {
		opened, oerr := OpenPacket(id, respRaw, peerPubRaw)
		if oerr != nil || opened.Kind != KindReply {
			return ErrInvalidReply
		}
		var r handshakeRespPayload
		if err := json.Unmarshal(opened.Plaintext, &r); err != nil || r.ReqID != reqID {
			return ErrInvalidReply
		}
		verifiedResp = r
		return nil
	}

	_, via, latency, activeAddr, err := m.dispatchPacket(ctx, inv.DeviceID, inv.LANAddrs, packet, true, verifyResp)
	return verifiedResp, via, latency, activeAddr, err
}

func buildFriendFromHandshake(inv InvitePayload, verifiedResp handshakeRespPayload, alias, fallbackRelayURL string) Friend {
	displayName := sanitizeDisplayLabel(alias, 48)
	if displayName == "" {
		displayName = sanitizeDisplayLabel(verifiedResp.Name, 48)
	}
	if displayName == "" {
		displayName = sanitizeDisplayLabel(inv.Name, 48)
	}
	if displayName == "" {
		displayName = "猫咖好友"
	}
	cats := sanitizeFriendCats(verifiedResp.Cats)
	if cats == nil {
		cats = sanitizeFriendCats(inv.Cats)
	}
	lanAddrs := cleanAddrList(append(append([]string(nil), verifiedResp.LANAddrs...), inv.LANAddrs...))
	relayURL := relay.NormalizeRelayHTTPBase(verifiedResp.RelayURL)
	if relayURL == "" {
		relayURL = inv.RelayURL
	}
	if relayURL == "" {
		relayURL = fallbackRelayURL
	}
	return Friend{
		DeviceID:    inv.DeviceID,
		SignPub:     inv.SignPub,
		Name:        displayName,
		DeviceName:  sanitizeDisplayLabel(verifiedResp.DeviceName, 64),
		RelayURL:    relayURL,
		LANAddrs:    lanAddrs,
		Cats:        cats,
		AddedAt:     time.Now().UTC().Format(time.RFC3339),
		ReplyPolicy: ReplyPolicyAskBeforeSend,
	}
}

// UpdateFriend updates a friend's local alias or manual LAN addresses.
func (m *Manager) UpdateFriend(ctx context.Context, deviceID string, name *string, manualLANAddrs *[]string) (SnapshotView, error) {
	var cleanName *string
	if name != nil {
		v := sanitizeDisplayLabel(*name, 48)
		cleanName = &v
	}
	_, ok, err := m.store.updateFriendMeta(deviceID, cleanName, manualLANAddrs, nil, nil)
	if err != nil {
		return SnapshotView{}, err
	}
	if !ok {
		return SnapshotView{}, ErrFriendNotFound
	}
	snap := m.Snapshot(ctx)
	m.notifyUpdated()
	return snap, nil
}

// UpdateFriendPolicy validates and updates one or more local-only privacy fields
// for a friend. Only trusted owner channels may call this via the HTTP API.
func (m *Manager) UpdateFriendPolicy(ctx context.Context, deviceID string, replyPolicy *string, shareNote *string, exposedCatIDs *[]string) (SnapshotView, error) {
	return m.UpdateFriendFields(ctx, deviceID, nil, nil, replyPolicy, shareNote, exposedCatIDs)
}

// UpdateFriendFields validates and updates a friend's local metadata and privacy
// policy in one atomic write and one update broadcast.
func (m *Manager) UpdateFriendFields(ctx context.Context, deviceID string, name *string, manualLANAddrs *[]string, replyPolicy *string, shareNote *string, exposedCatIDs *[]string) (SnapshotView, error) {
	cleanID := strings.TrimSpace(deviceID)
	if _, ok := m.store.getFriend(cleanID); !ok {
		return SnapshotView{}, ErrFriendNotFound
	}

	var cleanName *string
	if name != nil {
		v := sanitizeDisplayLabel(*name, 48)
		cleanName = &v
	}

	var nextReply *string
	if replyPolicy != nil {
		v := strings.ToLower(strings.TrimSpace(*replyPolicy))
		if v != ReplyPolicyAuto && v != ReplyPolicyAskBeforeSend {
			return SnapshotView{}, fmt.Errorf("无效的外发消息方式 %q（仅支持 %s / %s）", *replyPolicy, ReplyPolicyAskBeforeSend, ReplyPolicyAuto)
		}
		nextReply = &v
	}

	var nextNote *string
	if shareNote != nil {
		v, err := NormalizeShareNote(*shareNote)
		if err != nil {
			return SnapshotView{}, err
		}
		nextNote = &v
	}

	var nextExposed *[]string
	if exposedCatIDs != nil {
		global, _ := m.LocalExposedCats(ctx)
		allowed := make(map[string]bool, len(global))
		for _, c := range global {
			allowed[c.ID] = true
		}
		clean := make([]string, 0, len(*exposedCatIDs))
		seen := make(map[string]bool, len(*exposedCatIDs))
		for _, raw := range *exposedCatIDs {
			id := strings.TrimSpace(raw)
			if id == "" {
				continue
			}
			if !allowed[id] {
				return SnapshotView{}, fmt.Errorf("开放猫 %q 不在全局开放名单中", id)
			}
			if seen[id] {
				continue
			}
			seen[id] = true
			clean = append(clean, id)
		}
		if len(clean) == 0 {
			clean = nil // empty override inherits the global exposed list
		}
		nextExposed = &clean
	}

	_, ok, err := m.store.updateFriendFields(cleanID, cleanName, manualLANAddrs, nextReply, nextNote, nextExposed)
	if err != nil {
		return SnapshotView{}, err
	}
	if !ok {
		return SnapshotView{}, ErrFriendNotFound
	}
	snap := m.Snapshot(ctx)
	m.notifyUpdated()
	return snap, nil
}

// RemoveFriend removes a friend locally, immediately invalidating their public key for future packets.
func (m *Manager) RemoveFriend(ctx context.Context, deviceID string) (SnapshotView, error) {
	removed, err := m.store.removeFriend(deviceID)
	if err != nil {
		return SnapshotView{}, err
	}
	if !removed {
		return SnapshotView{}, ErrFriendNotFound
	}
	m.mu.Lock()
	delete(m.live, deviceID)
	m.mu.Unlock()
	m.reconcileRelayDemand()
	snap := m.Snapshot(ctx)
	m.notifyUpdated()
	return snap, nil
}

// Probe actively checks the best reachable route (LAN direct first when enabled, blind relay fallback)
// and refreshes the friend's exposed cats and LAN addresses.
func (m *Manager) Probe(ctx context.Context, query string) (FriendView, error) {
	id, err := m.identity()
	if err != nil {
		return FriendView{}, err
	}
	f, ok := m.store.findFriend(query)
	if !ok {
		return FriendView{}, ErrFriendNotFound
	}
	peerPubRaw, err := relay.DecodeB64U(f.SignPub)
	if err != nil {
		return FriendView{}, err
	}
	reqID, err := newReqID("pg_")
	if err != nil {
		return FriendView{}, err
	}
	st := m.store.snapshot()
	myCats, _ := m.ExposedCatsForFriend(ctx, f.DeviceID)
	body, err := json.Marshal(pingPayload{
		ReqID:      reqID,
		Name:       st.Profile.DisplayName,
		DeviceName: m.relayMgr.Status().DeviceName,
		LANAddrs:   m.localLANAddrs(),
		Cats:       myCats,
	})
	if err != nil {
		return FriendView{}, err
	}
	packet, err := SealPacket(id, f.DeviceID, peerPubRaw, KindPing, body)
	if err != nil {
		return FriendView{}, err
	}

	var verifiedRep pingPayload
	verifyResp := func(respRaw []byte) error {
		opened, oerr := OpenPacket(id, respRaw, peerPubRaw)
		if oerr != nil || opened.Kind != KindReply {
			return ErrInvalidReply
		}
		var rep pingPayload
		if err := json.Unmarshal(opened.Plaintext, &rep); err != nil || rep.ReqID != reqID {
			return ErrInvalidReply
		}
		verifiedRep = rep
		return nil
	}

	_, via, latency, activeAddr, err := m.dispatchPacket(ctx, f.DeviceID, candidateLANAddrs(f), packet, false, verifyResp)
	if err != nil {
		if errors.Is(err, ErrFriendOffline) {
			m.recordLiveState(f.DeviceID, ViaOffline, 0, "", false)
			m.notifyUpdated()
			snap := m.Snapshot(ctx)
			for _, fv := range snap.Friends {
				if fv.DeviceID == f.DeviceID {
					return fv, nil
				}
			}
		}
		return FriendView{}, err
	}

	_ = m.store.syncPeerInfo(f.DeviceID, sanitizeDisplayLabel(verifiedRep.DeviceName, 64), verifiedRep.LANAddrs, sanitizeFriendCats(verifiedRep.Cats), false)
	m.recordLiveState(f.DeviceID, via, latency, activeAddr, via == ViaRelay)
	m.notifyUpdated()

	snap := m.Snapshot(ctx)
	for _, fv := range snap.Friends {
		if fv.DeviceID == f.DeviceID {
			return fv, nil
		}
	}
	return FriendView{}, ErrFriendNotFound
}

func (m *Manager) handleHandshake(ctx context.Context, id *relay.IdentityKey, raw []byte, via TransportVia) ([]byte, error) {
	opened, err := OpenPacket(id, raw, nil)
	if err != nil {
		return nil, err
	}
	var req handshakeReqPayload
	if err := json.Unmarshal(opened.Plaintext, &req); err != nil {
		return nil, errors.New("invalid handshake payload")
	}
	consumed, relayID, deleteToken := m.store.consumeInviteCode(req.Code)
	if !consumed {
		return nil, errors.New("邀请码无效、已过期或已被使用")
	}
	if relayID != "" && deleteToken != "" && m.relayMgr != nil {
		go func(rid, rtok string) {
			_ = m.relayMgr.DeleteBlindInvite(context.Background(), rid, rtok)
		}(relayID, deleteToken)
	}

	name := sanitizeDisplayLabel(req.Name, 48)
	if name == "" {
		name = sanitizeDisplayLabel(req.DeviceName, 48)
	}
	if name == "" {
		name = "猫咖好友"
	}
	relayURL := relay.NormalizeRelayHTTPBase(req.RelayURL)
	if relayURL == "" {
		relayURL = m.relayMgr.EffectiveRelayURL()
	}

	friend := Friend{
		DeviceID:    opened.FromDeviceID,
		SignPub:     relay.B64U(opened.FromSignPub),
		Name:        name,
		DeviceName:  sanitizeDisplayLabel(req.DeviceName, 64),
		RelayURL:    relayURL,
		LANAddrs:    cleanAddrList(req.LANAddrs),
		Cats:        sanitizeFriendCats(req.Cats),
		AddedAt:     time.Now().UTC().Format(time.RFC3339),
		ReplyPolicy: ReplyPolicyAskBeforeSend,
	}
	if err := m.store.upsertFriend(friend); err != nil {
		return nil, err
	}

	m.recordLiveState(friend.DeviceID, via, 0, "", via == ViaRelay)
	m.reconcileRelayDemand()
	m.notifyUpdated()

	st := m.store.snapshot()
	myCats, _ := m.ExposedCatsForFriend(ctx, friend.DeviceID)
	respBytes, err := json.Marshal(handshakeRespPayload{
		ReqID:      req.ReqID,
		Name:       st.Profile.DisplayName,
		DeviceName: m.relayMgr.Status().DeviceName,
		RelayURL:   m.relayMgr.EffectiveRelayURL(),
		LANAddrs:   m.localLANAddrs(),
		Cats:       myCats,
	})
	if err != nil {
		return nil, err
	}
	return SealPacket(id, friend.DeviceID, opened.FromSignPub, KindReply, respBytes)
}
