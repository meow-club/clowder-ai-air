package friends

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"strings"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/relay"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

// GetCard returns this host's permanent Friend ID (XXXX-XXXX-XXXX-XXXX) and permanent
// self-contained offline card (clowder-card://...), with QR SVGs for sharing.
func (m *Manager) GetCard(ctx context.Context) (FriendCard, error) {
	id, err := m.identity()
	if err != nil {
		return FriendCard{}, err
	}
	st := m.store.snapshot()
	cats, _ := m.LocalExposedCats(ctx)
	lanAddrs := m.localLANAddrs()
	relayURL := m.relayMgr.EffectiveRelayURL()

	devID := id.DeviceID()
	friendID := FormatFriendID(devID)
	cardCode, err := EncodePermanentCard(CardPayload{
		DeviceID: devID,
		SignPub:  relay.B64U(id.PublicBytes()),
		Name:     st.Profile.DisplayName,
		RelayURL: relayURL,
		LANAddrs: lanAddrs,
	})
	if err != nil {
		return FriendCard{}, err
	}

	mode := "id"
	primaryCode := friendID
	if relayURL == "" {
		mode = "card"
		primaryCode = cardCode
	}

	qrSVG, qrHasCenter, _ := relay.RenderRoundedQRSVG(primaryCode, mode == "id")
	cardQRSVG := qrSVG
	if mode == "id" {
		cardQRSVG, _, _ = relay.RenderRoundedQRSVG(cardCode, false)
	}
	if lanAddrs == nil {
		lanAddrs = []string{}
	}
	if cats == nil {
		cats = []FriendCat{}
	}

	m.reconcileRelayDemand()

	return FriendCard{
		FriendID:       friendID,
		DeviceID:       devID,
		Fingerprint:    relay.FormatFingerprint(devID),
		CardCode:       cardCode,
		Mode:           mode,
		QRSVG:          qrSVG,
		QRHasCenter:    qrHasCenter,
		CardQRSVG:      cardQRSVG,
		DisplayName:    st.Profile.DisplayName,
		Avatar:         st.Profile.Avatar,
		LANAddrs:       lanAddrs,
		RelayURL:       relayURL,
		ExposedCats:    cats,
		AcceptRequests: st.Profile.AcceptsRequests(),
	}, nil
}

func newReqID(prefix string) (string, error) {
	b, err := relay.RandomBytes(12)
	if err != nil {
		return "", err
	}
	return prefix + relay.B64U(b), nil
}

func (m *Manager) resolveCardTarget(ctx context.Context, id *relay.IdentityKey, rawInput string) (CardPayload, error) {
	s := strings.TrimSpace(rawInput)
	if s == "" {
		return CardPayload{}, errors.New("请输入好友猫咖号或离线名片码")
	}
	kind, extracted, ok := ExtractFriendInput(s)
	if !ok {
		return CardPayload{}, errors.New("未能识别猫咖号或名片码（支持 XXXX-XXXX-XXXX-XXXX 或 clowder-card://…）")
	}
	if kind == FriendInputCard {
		return ParsePermanentCard(extracted)
	}

	targetDeviceID, _, ok := NormalizeFriendID(extracted)
	if !ok {
		return CardPayload{}, errors.New("猫咖号格式无效")
	}
	if targetDeviceID == id.DeviceID() {
		return CardPayload{}, ErrSelfFriend
	}
	if m.relayMgr == nil {
		return CardPayload{}, ErrRelayNotReady
	}
	if m.relayMgr.EffectiveRelayURL() == "" && m.relayMgr.Policy().DisablePublicRelay {
		return CardPayload{}, errors.New("当前环境已禁用公网中继，无法通过猫咖号解析对方身份，请改用离线名片码（clowder-card://…）")
	}

	// If we already know this peer's verified public key (existing friend or pending request),
	// reuse it directly without an extra lookup round trip.
	if f, exists := m.store.getFriend(targetDeviceID); exists {
		return CardPayload{
			DeviceID: f.DeviceID,
			SignPub:  f.SignPub,
			Name:     f.Name,
			RelayURL: f.RelayURL,
			LANAddrs: candidateLANAddrs(f),
		}, nil
	}
	if req, exists := m.store.getIncomingRequest(targetDeviceID); exists {
		return CardPayload{
			DeviceID: req.DeviceID,
			SignPub:  req.SignPub,
			Name:     req.Name,
			RelayURL: req.RelayURL,
			LANAddrs: req.LANAddrs,
		}, nil
	}
	if req, exists := m.store.getOutgoingRequest(targetDeviceID); exists {
		return CardPayload{
			DeviceID: req.DeviceID,
			SignPub:  req.SignPub,
			Name:     req.Name,
			RelayURL: req.RelayURL,
			LANAddrs: req.LANAddrs,
		}, nil
	}

	return m.lookupPeerCardViaRelay(ctx, id, targetDeviceID)
}

func (m *Manager) lookupPeerCardViaRelay(ctx context.Context, id *relay.IdentityKey, targetDeviceID string) (CardPayload, error) {
	nonceBytes, err := relay.RandomBytes(16)
	if err != nil {
		return CardPayload{}, err
	}
	nonce := relay.B64U(nonceBytes)
	reqPacket, err := SealCardLookup(id, targetDeviceID, KindCardLookup, nonce)
	if err != nil {
		return CardPayload{}, err
	}

	m.relayMgr.SetDemandPeerRelay(true)
	var peerPubRaw []byte
	verifyReply := func(respRaw []byte) error {
		_, pub, oerr := OpenCardLookup(id, respRaw, KindCardReply, targetDeviceID, nonce)
		if oerr != nil {
			return oerr
		}
		peerPubRaw = pub
		return nil
	}
	_, _, _, _, err = m.dispatchPacket(ctx, targetDeviceID, nil, reqPacket, true, verifyReply)
	if err != nil {
		return CardPayload{}, err
	}
	return CardPayload{
		DeviceID: targetDeviceID,
		SignPub:  relay.B64U(peerPubRaw),
		RelayURL: m.relayMgr.EffectiveRelayURL(),
	}, nil
}

// AddByInput sends a signed E2EE friend request to a peer identified by permanent Friend ID
// or permanent offline card. If the peer already requested us (or already has us as a friend),
// friendship is established immediately; otherwise the request enters the peer's approval queue.
func (m *Manager) AddByInput(ctx context.Context, rawInput, alias, note string) (AddFriendResult, error) {
	id, err := m.identity()
	if err != nil {
		return AddFriendResult{}, err
	}
	card, err := m.resolveCardTarget(ctx, id, rawInput)
	if err != nil {
		m.reconcileRelayDemand()
		return AddFriendResult{}, err
	}
	if card.DeviceID == id.DeviceID() {
		return AddFriendResult{}, ErrSelfFriend
	}

	// Mutual add shortcut: if this peer already sent us an incoming request, accept it immediately.
	// If the peer had already withdrawn that request while offline, AcceptRequest cleans up the stale
	// incoming record and returns ErrRequestCancelled, so fall through to send a fresh request.
	if _, hasIncoming := m.store.getIncomingRequest(card.DeviceID); hasIncoming {
		fv, _, aerr := m.AcceptRequest(ctx, card.DeviceID, alias)
		if aerr == nil {
			via := fv.Status
			if via == "" || via == ViaOffline {
				via = ViaRelay
			}
			return AddFriendResult{Status: "accepted", Friend: &fv, Via: via}, nil
		}
		if !errors.Is(aerr, ErrRequestCancelled) {
			return AddFriendResult{}, aerr
		}
	}

	peerPubRaw, err := relay.DecodeB64U(card.SignPub)
	if err != nil {
		return AddFriendResult{}, err
	}

	cleanNote := sanitizeDisplayLabel(note, 120)
	cleanAlias := sanitizeDisplayLabel(alias, 48)

	m.relayMgr.SetDemandPeerRelay(true)
	resp, via, latency, activeAddr, err := m.sendFriendRequestPacket(ctx, id, card, peerPubRaw, cleanNote)
	if err != nil {
		m.reconcileRelayDemand()
		return AddFriendResult{}, err
	}

	if resp.Status == "accepted" {
		existing, wasFriend := m.store.getFriend(card.DeviceID)
		friend := buildFriendFromCardResp(card, resp, cleanAlias, m.relayMgr.EffectiveRelayURL())
		if err := m.store.upsertFriend(friend); err != nil {
			return AddFriendResult{}, err
		}
		if wasFriend && cleanAlias != "" && cleanAlias != existing.Name {
			if _, _, err := m.store.updateFriendMeta(card.DeviceID, &cleanAlias, nil, nil, nil, nil, nil); err != nil {
				return AddFriendResult{}, err
			}
			friend.Name = cleanAlias
		} else if wasFriend && strings.TrimSpace(existing.Name) != "" {
			friend.Name = existing.Name
		}
		_, _, _ = m.store.removeOutgoingRequest(card.DeviceID)
		_, _, _ = m.store.removeIncomingRequest(card.DeviceID)
		m.recordLiveState(card.DeviceID, via, latency, activeAddr, via == ViaRelay)
		m.reconcileRelayDemand()
		m.notifyUpdated()

		snap := m.Snapshot(ctx)
		for i := range snap.Friends {
			if snap.Friends[i].DeviceID == card.DeviceID {
				fv := snap.Friends[i]
				return AddFriendResult{Status: "accepted", Friend: &fv, Via: via}, nil
			}
		}
		fv := FriendView{DeviceID: card.DeviceID, FriendID: FormatFriendID(card.DeviceID), Name: friend.Name, Status: via}
		return AddFriendResult{Status: "accepted", Friend: &fv, Via: via}, nil
	}

	displayName := sanitizeDisplayLabel(resp.Name, 48)
	if displayName == "" {
		displayName = sanitizeDisplayLabel(card.Name, 48)
	}
	if displayName == "" {
		displayName = FormatFriendID(card.DeviceID)
	}
	outReq := FriendRequest{
		DeviceID:    card.DeviceID,
		SignPub:     card.SignPub,
		Name:        displayName,
		DeviceName:  sanitizeDisplayLabel(resp.DeviceName, 64),
		Alias:       cleanAlias,
		Note:        cleanNote,
		RelayURL:    card.RelayURL,
		LANAddrs:    cleanAddrList(card.LANAddrs),
		RequestedAt: time.Now().UTC().Format(time.RFC3339),
	}
	if err := m.store.upsertOutgoingRequest(outReq); err != nil {
		return AddFriendResult{}, err
	}
	m.reconcileRelayDemand()
	m.notifyUpdated()

	rv := buildRequestView(outReq)
	return AddFriendResult{Status: "pending", Request: &rv, Via: via}, nil
}

func (m *Manager) sendFriendRequestPacket(
	ctx context.Context,
	id *relay.IdentityKey,
	card CardPayload,
	peerPubRaw []byte,
	note string,
) (friendRequestRespPayload, TransportVia, time.Duration, string, error) {
	reqID, err := newReqID("fr_")
	if err != nil {
		return friendRequestRespPayload{}, ViaOffline, 0, "", err
	}
	st := m.store.snapshot()
	myCats, _ := m.LocalExposedCats(ctx)
	reqBody, err := json.Marshal(friendRequestPayload{
		ReqID:      reqID,
		Name:       st.Profile.DisplayName,
		Avatar:     st.Profile.Avatar,
		DeviceName: m.relayMgr.Status().DeviceName,
		Note:       note,
		RelayURL:   m.relayMgr.EffectiveRelayURL(),
		LANAddrs:   m.localLANAddrs(),
		Cats:       myCats,
	})
	if err != nil {
		return friendRequestRespPayload{}, ViaOffline, 0, "", err
	}
	packet, err := SealPacket(id, card.DeviceID, peerPubRaw, KindFriendRequest, reqBody)
	if err != nil {
		return friendRequestRespPayload{}, ViaOffline, 0, "", err
	}

	var verifiedResp friendRequestRespPayload
	verifyResp := func(respRaw []byte) error {
		opened, oerr := OpenPacket(id, respRaw, peerPubRaw)
		if oerr != nil || opened.Kind != KindReply {
			return ErrInvalidReply
		}
		var r friendRequestRespPayload
		if err := json.Unmarshal(opened.Plaintext, &r); err != nil || r.ReqID != reqID {
			return ErrInvalidReply
		}
		if r.Status != "pending" && r.Status != "accepted" {
			return ErrInvalidReply
		}
		verifiedResp = r
		return nil
	}

	_, via, latency, activeAddr, err := m.dispatchPacket(ctx, card.DeviceID, card.LANAddrs, packet, true, verifyResp)
	return verifiedResp, via, latency, activeAddr, err
}

func buildFriendFromCardResp(card CardPayload, resp friendRequestRespPayload, alias, fallbackRelayURL string) Friend {
	displayName := sanitizeDisplayLabel(alias, 48)
	if displayName == "" {
		displayName = sanitizeDisplayLabel(resp.Name, 48)
	}
	if displayName == "" {
		displayName = sanitizeDisplayLabel(card.Name, 48)
	}
	if displayName == "" {
		displayName = "猫咖好友"
	}
	lanAddrs := cleanAddrList(append(append([]string(nil), resp.LANAddrs...), card.LANAddrs...))
	relayURL := relay.NormalizeRelayHTTPBase(resp.RelayURL)
	if relayURL == "" {
		relayURL = card.RelayURL
	}
	if relayURL == "" {
		relayURL = fallbackRelayURL
	}
	return Friend{
		DeviceID:   card.DeviceID,
		SignPub:    card.SignPub,
		Name:       displayName,
		Avatar:     store.SanitizeUserAvatarLenient(resp.Avatar),
		DeviceName: sanitizeDisplayLabel(resp.DeviceName, 64),
		RelayURL:   relayURL,
		LANAddrs:   lanAddrs,
		Cats:       sanitizeFriendCats(resp.Cats),
		AddedAt:    time.Now().UTC().Format(time.RFC3339),
	}
}

func isPeerRejectedAccept(err error) bool {
	if err == nil {
		return false
	}
	if errors.Is(err, ErrUnauthorizedPeer) {
		return true
	}
	var httpErr *lanHTTPError
	if errors.As(err, &httpErr) {
		return httpErr.isClowder && httpErr.status == http.StatusForbidden &&
			strings.EqualFold(strings.TrimSpace(httpErr.msg), ErrUnauthorizedPeer.Error())
	}
	return strings.EqualFold(strings.TrimSpace(err.Error()), ErrUnauthorizedPeer.Error())
}

// AcceptRequest approves a pending incoming friend request, promotes the peer to Friends,
// and pushes a signed E2EE acceptance notification. If the peer is online and explicitly
// rejects the accept packet (e.g. because they already cancelled the request), no one-way
// friend record is created and the stale incoming request is removed.
func (m *Manager) AcceptRequest(ctx context.Context, query, alias string) (FriendView, bool, error) {
	id, err := m.identity()
	if err != nil {
		return FriendView{}, false, err
	}
	req, err := m.store.findIncomingRequest(query)
	if err != nil {
		return FriendView{}, false, err
	}
	peerPubRaw, err := relay.DecodeB64U(req.SignPub)
	if err != nil {
		return FriendView{}, false, err
	}

	displayName := sanitizeDisplayLabel(alias, 48)
	if displayName == "" {
		displayName = sanitizeDisplayLabel(req.Name, 48)
	}
	if displayName == "" {
		displayName = "猫咖好友"
	}
	relayURL := relay.NormalizeRelayHTTPBase(req.RelayURL)
	if relayURL == "" && m.relayMgr != nil {
		relayURL = m.relayMgr.EffectiveRelayURL()
	}

	friend := Friend{
		DeviceID:   req.DeviceID,
		SignPub:    req.SignPub,
		Name:       displayName,
		Avatar:     store.SanitizeUserAvatarLenient(req.Avatar),
		DeviceName: sanitizeDisplayLabel(req.DeviceName, 64),
		RelayURL:   relayURL,
		LANAddrs:   cleanAddrList(req.LANAddrs),
		Cats:       sanitizeFriendCats(req.Cats),
		AddedAt:    time.Now().UTC().Format(time.RFC3339),
	}

	// Notify the requester before persisting locally so an online rejection (cancelled request)
	// prevents creating an unwanted one-way friend, while offline peers still allow offline accept.
	synced := false
	var syncVia TransportVia
	var syncLatency time.Duration
	var syncAddr string
	if reqID, rerr := newReqID("fa_"); rerr == nil {
		st := m.store.snapshot()
		myCats, _ := m.LocalExposedCats(ctx)
		if body, merr := json.Marshal(friendAcceptPayload{
			ReqID:      reqID,
			Name:       st.Profile.DisplayName,
			Avatar:     st.Profile.Avatar,
			DeviceName: m.relayMgr.Status().DeviceName,
			RelayURL:   m.relayMgr.EffectiveRelayURL(),
			LANAddrs:   m.localLANAddrs(),
			Cats:       myCats,
		}); merr == nil {
			if packet, serr := SealPacket(id, req.DeviceID, peerPubRaw, KindFriendAccept, body); serr == nil {
				verifyAck := func(respRaw []byte) error {
					opened, oerr := OpenPacket(id, respRaw, peerPubRaw)
					if oerr != nil || opened.Kind != KindReply {
						return ErrInvalidReply
					}
					var ack friendAcceptAckPayload
					if err := json.Unmarshal(opened.Plaintext, &ack); err != nil || ack.ReqID != reqID || !ack.Accepted {
						return ErrInvalidReply
					}
					return nil
				}
				_, via, latency, activeAddr, derr := m.dispatchPacket(ctx, req.DeviceID, req.LANAddrs, packet, false, verifyAck)
				if derr == nil {
					synced = true
					syncVia = via
					syncLatency = latency
					syncAddr = activeAddr
				} else if isPeerRejectedAccept(derr) {
					_, _, _ = m.store.removeIncomingRequest(req.DeviceID)
					m.reconcileRelayDemand()
					m.notifyUpdated()
					return FriendView{}, false, ErrRequestCancelled
				}
			}
		}
	}

	// Guard against a concurrent KindFriendCancel arriving while our accept packet was in flight
	// and the peer appeared offline.
	if !synced {
		_, stillPending := m.store.getIncomingRequest(req.DeviceID)
		_, alreadyFriend := m.store.getFriend(req.DeviceID)
		if !stillPending && !alreadyFriend {
			return FriendView{}, false, ErrRequestCancelled
		}
	}

	existing, wasFriend := m.store.getFriend(req.DeviceID)
	cleanAlias := sanitizeDisplayLabel(alias, 48)
	if err := m.store.upsertFriend(friend); err != nil {
		return FriendView{}, false, err
	}
	if wasFriend && cleanAlias != "" && cleanAlias != existing.Name {
		if _, _, err := m.store.updateFriendMeta(req.DeviceID, &cleanAlias, nil, nil, nil, nil, nil); err != nil {
			return FriendView{}, false, err
		}
		friend.Name = cleanAlias
	} else if wasFriend && strings.TrimSpace(existing.Name) != "" {
		friend.Name = existing.Name
	}
	_, _, _ = m.store.removeIncomingRequest(req.DeviceID)
	_, _, _ = m.store.removeOutgoingRequest(req.DeviceID)
	m.reconcileRelayDemand()
	if synced {
		m.recordLiveState(req.DeviceID, syncVia, syncLatency, syncAddr, syncVia == ViaRelay)
	}

	m.notifyUpdated()
	snap := m.Snapshot(ctx)
	for _, fv := range snap.Friends {
		if fv.DeviceID == req.DeviceID {
			return fv, synced, nil
		}
	}
	return FriendView{DeviceID: req.DeviceID, FriendID: FormatFriendID(req.DeviceID), Name: friend.Name, Status: ViaOffline}, synced, nil
}

// RejectRequest declines and removes a pending incoming friend request and best-effort notifies the requester.
func (m *Manager) RejectRequest(ctx context.Context, query string) (SnapshotView, error) {
	req, err := m.store.findIncomingRequest(query)
	if err != nil {
		return SnapshotView{}, err
	}
	if _, _, err := m.store.removeIncomingRequest(req.DeviceID); err != nil {
		return SnapshotView{}, err
	}
	m.reconcileRelayDemand()

	// Best-effort notify peer asynchronously so their pending UI clears if online.
	if id, err := m.identity(); err == nil {
		if peerPubRaw, perr := relay.DecodeB64U(req.SignPub); perr == nil {
			if reqID, rerr := newReqID("fj_"); rerr == nil {
				if body, merr := json.Marshal(friendRejectPayload{ReqID: reqID}); merr == nil {
					if packet, serr := SealPacket(id, req.DeviceID, peerPubRaw, KindFriendReject, body); serr == nil {
						go func(targetID string, pkt []byte, lanAddrs []string) {
							nctx, cancel := context.WithTimeout(context.Background(), 4*time.Second)
							defer cancel()
							_, _, _, _, _ = m.dispatchPacket(nctx, targetID, lanAddrs, pkt, false, nil)
						}(req.DeviceID, packet, req.LANAddrs)
					}
				}
			}
		}
	}

	snap := m.Snapshot(ctx)
	m.notifyUpdated()
	return snap, nil
}

// CancelRequest withdraws a pending outgoing request (and best-effort notifies the peer),
// or declines a matching incoming request.
func (m *Manager) CancelRequest(ctx context.Context, query string) (SnapshotView, error) {
	req, err := m.store.findOutgoingRequest(query)
	if err == nil {
		if _, _, err := m.store.removeOutgoingRequest(req.DeviceID); err != nil {
			return SnapshotView{}, err
		}
		// Best-effort notify peer asynchronously so their pending incoming request clears if online.
		dispatched := false
		if id, err := m.identity(); err == nil {
			if peerPubRaw, perr := relay.DecodeB64U(req.SignPub); perr == nil {
				if reqID, rerr := newReqID("fc_"); rerr == nil {
					if body, merr := json.Marshal(friendCancelPayload{ReqID: reqID}); merr == nil {
						if packet, serr := SealPacket(id, req.DeviceID, peerPubRaw, KindFriendCancel, body); serr == nil {
							dispatched = true
							go func(targetID string, pkt []byte, lanAddrs []string) {
								defer m.reconcileRelayDemand()
								nctx, cancel := context.WithTimeout(context.Background(), 4*time.Second)
								defer cancel()
								_, _, _, _, _ = m.dispatchPacket(nctx, targetID, lanAddrs, pkt, false, nil)
							}(req.DeviceID, packet, req.LANAddrs)
						}
					}
				}
			}
		}
		if !dispatched {
			m.reconcileRelayDemand()
		}

		snap := m.Snapshot(ctx)
		m.notifyUpdated()
		return snap, nil
	}
	if !errors.Is(err, ErrRequestNotFound) {
		return SnapshotView{}, err
	}
	inReq, err := m.store.findIncomingRequest(query)
	if err != nil {
		return SnapshotView{}, err
	}
	return m.RejectRequest(ctx, inReq.DeviceID)
}

// UpdateFriend updates a friend's local alias or manual LAN addresses.
func (m *Manager) UpdateFriend(ctx context.Context, deviceID string, name *string, manualLANAddrs *[]string) (SnapshotView, error) {
	return m.UpdateFriendFields(ctx, deviceID, name, manualLANAddrs, nil, nil, nil)
}

// UpdateFriendFields validates and updates a friend's local metadata and privacy
// policy in one atomic write and one update broadcast.
func (m *Manager) UpdateFriendFields(ctx context.Context, deviceID string, name *string, manualLANAddrs *[]string, replyPolicy, shareNote *string, exposedCatIDs *[]string) (SnapshotView, error) {
	cleanID := strings.TrimSpace(deviceID)
	if _, ok := m.store.getFriend(cleanID); !ok {
		return SnapshotView{}, ErrFriendNotFound
	}

	var cleanName *string
	if name != nil {
		v := sanitizeDisplayLabel(*name, 48)
		cleanName = &v
	}

	if replyPolicy != nil && *replyPolicy != ReplyPolicyAuto && *replyPolicy != ReplyPolicyAskBeforeSend {
		return SnapshotView{}, fmt.Errorf("invalid replyPolicy %q", *replyPolicy)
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

	_, ok, err := m.store.updateFriendMeta(cleanID, cleanName, manualLANAddrs, nil, replyPolicy, nextNote, nextExposed)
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
	f, err := m.store.findFriendErr(query)
	if err != nil {
		return FriendView{}, err
	}
	peerPubRaw, err := relay.DecodeB64U(f.SignPub)
	if err != nil {
		return FriendView{}, err
	}
	verifiedRep, via, latency, activeAddr, err := m.sendPingPacket(ctx, id, f.DeviceID, peerPubRaw, candidateLANAddrs(f))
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

	_ = m.store.syncPeerInfo(f.DeviceID, sanitizeDisplayLabel(verifiedRep.DeviceName, 64), verifiedRep.Avatar, verifiedRep.LANAddrs, sanitizeFriendCats(verifiedRep.Cats), false)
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

func (m *Manager) sendPingPacket(ctx context.Context, id *relay.IdentityKey, targetDeviceID string, peerPubRaw []byte, lanAddrs []string) (pingPayload, TransportVia, time.Duration, string, error) {
	reqID, err := newReqID("pg_")
	if err != nil {
		return pingPayload{}, ViaOffline, 0, "", err
	}
	st := m.store.snapshot()
	myCats, _ := m.ExposedCatsForFriend(ctx, targetDeviceID)
	body, err := json.Marshal(pingPayload{
		ReqID:      reqID,
		Name:       st.Profile.DisplayName,
		Avatar:     st.Profile.Avatar,
		DeviceName: m.relayMgr.Status().DeviceName,
		LANAddrs:   m.localLANAddrs(),
		Cats:       myCats,
	})
	if err != nil {
		return pingPayload{}, ViaOffline, 0, "", err
	}
	packet, err := SealPacket(id, targetDeviceID, peerPubRaw, KindPing, body)
	if err != nil {
		return pingPayload{}, ViaOffline, 0, "", err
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

	_, via, latency, activeAddr, err := m.dispatchPacket(ctx, targetDeviceID, lanAddrs, packet, false, verifyResp)
	return verifiedRep, via, latency, activeAddr, err
}

// FriendsWithPubKeys returns a copy of all locally trusted friends including their P-256 SignPub keys
// (used internally by cat groups to seal E2EE invites for offline or online friends).
func (m *Manager) FriendsWithPubKeys() []Friend {
	st := m.store.snapshot()
	out := make([]Friend, len(st.Friends))
	copy(out, st.Friends)
	return out
}
