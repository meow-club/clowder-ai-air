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
)

// SendMessage synchronously delivers a plain-text message to a friend's cat (LAN first when enabled,
// relay fallback). Every response must pass strict E2EE signature + ReqID + Accepted verification.
func (m *Manager) SendMessage(ctx context.Context, req SendRequest) (SendResult, error) {
	id, err := m.identity()
	if err != nil {
		return SendResult{}, err
	}
	text := strings.TrimSpace(req.Text)
	if text == "" {
		return SendResult{}, errors.New("消息内容不能为空")
	}
	var f Friend
	var ok bool
	if deviceID := strings.TrimSpace(req.FriendDeviceID); deviceID != "" {
		// Canonical lookup for locked sends (e.g. approval execution): never
		// resolve through nickname/prefix matching that can collide with IDs.
		f, ok = m.store.getFriend(deviceID)
	} else {
		f, ok = m.store.findFriend(req.FriendQuery)
	}
	if !ok {
		query := strings.TrimSpace(req.FriendDeviceID)
		if query == "" {
			query = req.FriendQuery
		}
		return SendResult{}, fmt.Errorf("%w: %s", ErrFriendNotFound, query)
	}
	if exposed, _ := m.ExposedCatsForFriend(ctx, f.DeviceID); len(exposed) == 0 && len(f.ExposedCatIDs) > 0 {
		return SendResult{}, fmt.Errorf("%w: 当前未向 %s 开放任何接待猫，请主人重新选择开放猫", ErrNoExposedCat, f.Name)
	}
	peerPubRaw, err := relay.DecodeB64U(f.SignPub)
	if err != nil {
		return SendResult{}, err
	}

	threadID, hop, origin, err := m.resolveOutgoingThread(f.DeviceID, req)
	if err != nil {
		return SendResult{}, err
	}
	reqID, packet, err := m.sealOutgoingMessagePacket(ctx, id, f.DeviceID, peerPubRaw, req, text, threadID, hop)
	if err != nil {
		return SendResult{}, err
	}

	var verifiedAck messageAckPayload
	verifyResp := func(respRaw []byte) error {
		opened, oerr := OpenPacket(id, respRaw, peerPubRaw)
		if oerr != nil || opened.Kind != KindReply {
			return ErrInvalidReply
		}
		var ack messageAckPayload
		if err := json.Unmarshal(opened.Plaintext, &ack); err != nil || ack.ReqID != reqID || !ack.Accepted {
			return ErrInvalidReply
		}
		verifiedAck = ack
		return nil
	}

	_, via, latency, activeAddr, err := m.dispatchPacket(ctx, f.DeviceID, candidateLANAddrs(f), packet, false, verifyResp)
	if err != nil {
		if errors.Is(err, ErrFriendOffline) {
			m.recordLiveState(f.DeviceID, ViaOffline, 0, "", false)
			m.notifyUpdated()
			return SendResult{
				Delivered:      false,
				Offline:        true,
				FriendDeviceID: f.DeviceID,
				FriendName:     f.Name,
				TargetCat:      strings.TrimSpace(req.TargetCat),
				ThreadID:       threadID,
				Via:            ViaOffline,
				Error:          fmt.Sprintf("%s 当前离线，消息未送达", f.Name),
			}, ErrFriendOffline
		}
		return SendResult{}, err
	}

	return m.finalizeOutgoingSend(f, req, threadID, hop, origin, verifiedAck, via, latency, activeAddr), nil
}

func (m *Manager) resolveOutgoingThread(friendDeviceID string, req SendRequest) (threadID string, hop int, origin bool, err error) {
	threadID = strings.TrimSpace(req.ThreadID)
	if threadID != "" && !IsSafeIdentifier(threadID) {
		return "", 0, false, errors.New("无效的 threadId")
	}
	hop = req.Hop
	origin = !req.IsFriendTopic
	if threadID != "" {
		if existing, found := m.store.findThread(threadID); found {
			if existing.FriendDeviceID != "" && existing.FriendDeviceID != friendDeviceID {
				return "", 0, false, errors.New("线程归属与该好友不一致")
			}
			if existing.LocalTopicID != "" && req.LocalTopicID != "" && existing.LocalTopicID != req.LocalTopicID {
				return "", 0, false, errors.New("线程来源话题与当前话题不一致")
			}
			if hop <= 0 {
				hop = existing.LastHop + 1
			}
			origin = existing.Origin
		}
	} else if req.IsFriendTopic && req.LocalTopicID != "" {
		if existing, found := m.store.findLatestThreadForTopic(req.LocalTopicID, friendDeviceID); found && !existing.Origin {
			threadID = existing.ThreadID
			if hop <= 0 {
				hop = existing.LastHop + 1
			}
			origin = false
		}
	}
	if threadID == "" {
		threadID, err = newReqID("ft_")
		if err != nil {
			return "", 0, false, err
		}
		if hop <= 0 {
			hop = 1
		}
	}
	if hop <= 0 {
		hop = 1
	}
	if hop > MaxFriendHops {
		return "", 0, false, fmt.Errorf("%w (上限 %d 跳)", ErrHopLimitReached, MaxFriendHops)
	}
	return threadID, hop, origin, nil
}

// ResolveOutgoingThread returns the thread ID that an outgoing message would use
// right now so an approval can lock it before execution.
func (m *Manager) ResolveOutgoingThread(friendDeviceID string, req SendRequest) (string, error) {
	threadID, _, _, err := m.resolveOutgoingThread(friendDeviceID, req)
	return threadID, err
}

// ValidateLockedThread verifies that an existing thread route still belongs to
// the locked friend and source topic. Unknown (not yet created) threads are allowed.
func (m *Manager) ValidateLockedThread(threadID, friendDeviceID, topicID string) error {
	tid := strings.TrimSpace(threadID)
	if !IsSafeIdentifier(tid) {
		return errors.New("无效的 threadId")
	}
	existing, found := m.store.findThread(tid)
	if !found {
		return nil
	}
	if existing.FriendDeviceID != "" && existing.FriendDeviceID != friendDeviceID {
		return errors.New("线程归属与该好友不一致")
	}
	if existing.LocalTopicID != "" && topicID != "" && existing.LocalTopicID != topicID {
		return errors.New("线程来源话题与当前话题不一致")
	}
	return nil
}

func (m *Manager) sealOutgoingMessagePacket(
	ctx context.Context,
	id *relay.IdentityKey,
	friendDeviceID string,
	peerPubRaw []byte,
	req SendRequest,
	text, threadID string,
	hop int,
) (string, []byte, error) {
	reqID, err := newReqID("fm_")
	if err != nil {
		return "", nil, err
	}
	st := m.store.snapshot()
	myCats, _ := m.ExposedCatsForFriend(ctx, friendDeviceID)
	fromCat := resolveSenderCatName(req.LocalCatName, req.LocalAgentID, myCats)
	payloadBytes, err := json.Marshal(messagePayload{
		ReqID:          reqID,
		ThreadID:       threadID,
		Hop:            hop,
		FromCatName:    sanitizeDisplayLabel(fromCat, 48),
		ToCatName:      sanitizeDisplayLabel(req.TargetCat, 48),
		Text:           text,
		SenderName:     st.Profile.DisplayName,
		SenderLANAddrs: m.localLANAddrs(),
		SenderCats:     myCats,
	})
	if err != nil {
		return "", nil, err
	}
	packet, err := SealPacket(id, friendDeviceID, peerPubRaw, KindMessage, payloadBytes)
	if err != nil {
		return "", nil, err
	}
	return reqID, packet, nil
}

func (m *Manager) finalizeOutgoingSend(
	f Friend,
	req SendRequest,
	threadID string,
	hop int,
	origin bool,
	verifiedAck messageAckPayload,
	via TransportVia,
	latency time.Duration,
	activeAddr string,
) SendResult {
	targetCat := sanitizeDisplayLabel(verifiedAck.TargetCat, 48)
	if targetCat == "" {
		targetCat = strings.TrimSpace(req.TargetCat)
	}
	if targetCat == "" && len(f.Cats) > 0 {
		targetCat = f.Cats[0].Name
	}
	_ = m.store.syncPeerInfo(f.DeviceID, "", verifiedAck.LANAddrs, sanitizeFriendCats(verifiedAck.Cats), true)

	if req.LocalTopicID != "" {
		_ = m.store.saveThread(ThreadRoute{
			ThreadID:       threadID,
			FriendDeviceID: f.DeviceID,
			LocalTopicID:   req.LocalTopicID,
			LocalAgentID:   req.LocalAgentID,
			FriendCatName:  targetCat,
			Origin:         origin,
			LastHop:        hop,
		})
	}

	m.recordLiveState(f.DeviceID, via, latency, activeAddr, via == ViaRelay)
	m.notifyUpdated()

	return SendResult{
		Delivered:      true,
		FriendDeviceID: f.DeviceID,
		FriendName:     f.Name,
		TargetCat:      targetCat,
		ThreadID:       threadID,
		Via:            via,
		LatencyMS:      latency.Milliseconds(),
	}
}

func candidateLANAddrs(f Friend) []string {
	combined := make([]string, 0, len(f.ManualLANAddrs)+len(f.LANAddrs))
	combined = append(combined, f.ManualLANAddrs...)
	combined = append(combined, f.LANAddrs...)
	return cleanAddrList(combined)
}

func (m *Manager) dispatchPacket(
	ctx context.Context,
	targetDeviceID string,
	lanAddrs []string,
	rawPacket []byte,
	waitForRelay bool,
	verifyResp func([]byte) error,
) ([]byte, TransportVia, time.Duration, string, error) {
	st := m.store.snapshot()
	lanUncertain := false
	lanDur := time.Duration(0)
	lanAddr := ""
	if st.Profile.LANEnabled && len(lanAddrs) > 0 {
		resp, dur, addr, uncertain, err := tryLANAddrs(ctx, lanAddrs, rawPacket, verifyResp)
		if err == nil {
			return resp, ViaLAN, dur, addr, nil
		}
		var httpErr *lanHTTPError
		if errors.As(err, &httpErr) && httpErr.isClowder && (httpErr.status == http.StatusForbidden || httpErr.status == http.StatusTooManyRequests || httpErr.status == http.StatusBadRequest) {
			if uncertain {
				// An earlier candidate may already have processed the packet; a later
				// explicit rejection cannot turn that into a certain failure.
				return nil, ViaLAN, dur, addr, fmt.Errorf("%w: %v", ErrDeliveryUnknown, err)
			}
			return nil, ViaLAN, dur, addr, err
		}
		if uncertain {
			// The packet may have reached the peer; a later relay failure must not
			// downgrade this into a certain "offline" that triggers a resend.
			lanUncertain = true
			lanDur = dur
			lanAddr = addr
		}
	}

	if m.relayMgr == nil {
		if lanUncertain {
			return nil, ViaLAN, lanDur, lanAddr, fmt.Errorf("%w: relay manager unavailable", ErrDeliveryUnknown)
		}
		return nil, ViaOffline, 0, "", ErrFriendOffline
	}
	if waitForRelay && !m.relayMgr.Status().Connected {
		waitDeadline := time.Now().Add(3 * time.Second)
		for time.Now().Before(waitDeadline) && ctx.Err() == nil {
			if m.relayMgr.Status().Connected {
				break
			}
			time.Sleep(60 * time.Millisecond)
		}
	}

	start := time.Now()
	rctx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	resp, err := m.relayMgr.SendPeer(rctx, targetDeviceID, json.RawMessage(rawPacket))
	dur := time.Since(start)
	if err != nil {
		if errors.Is(err, relay.ErrPeerOffline) || errors.Is(err, relay.ErrRelayDisconnected) {
			if lanUncertain {
				return nil, ViaLAN, lanDur, lanAddr, fmt.Errorf("%w: relay unavailable after uncertain LAN attempt", ErrDeliveryUnknown)
			}
			return nil, ViaOffline, 0, "", ErrFriendOffline
		}
		if lanUncertain {
			return nil, ViaLAN, lanDur, lanAddr, fmt.Errorf("%w: %v", ErrDeliveryUnknown, err)
		}
		// The relay request failed without an explicit peer/relay-offline verdict;
		// the packet may already have been forwarded.
		return nil, ViaRelay, dur, "", fmt.Errorf("%w: %v", ErrDeliveryUnknown, err)
	}
	if verifyResp != nil {
		if verr := verifyResp([]byte(resp)); verr != nil {
			if lanUncertain {
				return nil, ViaLAN, lanDur, lanAddr, fmt.Errorf("%w: %v", ErrDeliveryUnknown, verr)
			}
			return nil, ViaRelay, dur, "", fmt.Errorf("%w: %v", ErrDeliveryUnknown, verr)
		}
	}
	return []byte(resp), ViaRelay, dur, "", nil
}

func (m *Manager) handleLANPacket(ctx context.Context, raw []byte) ([]byte, int, error) {
	resp, err := m.handleIncomingPacket(ctx, raw, ViaLAN)
	if err != nil {
		status := http.StatusForbidden
		if errors.Is(err, ErrHopLimitReached) {
			status = http.StatusTooManyRequests
		}
		return nil, status, err
	}
	return resp, http.StatusOK, nil
}

func (m *Manager) handleRelayPacket(ctx context.Context, fromDeviceID string, payload json.RawMessage) (json.RawMessage, error) {
	resp, err := m.handleIncomingPacket(ctx, []byte(payload), ViaRelay)
	if err != nil {
		return nil, err
	}
	return json.RawMessage(resp), nil
}

func (m *Manager) handleRelayPeerStatus(deviceID string, online bool, deviceName string) {
	m.mu.Lock()
	cur := m.live[deviceID]
	cur.RelayOnline = online
	if !online && cur.Status == ViaRelay {
		cur.Status = ViaOffline
		cur.LatencyMS = 0
	} else if online && (cur.Status == "" || cur.Status == ViaOffline) {
		cur.Status = ViaRelay
	}
	cur.CheckedAt = time.Now().UTC().Format(time.RFC3339)
	m.live[deviceID] = cur
	m.mu.Unlock()

	if clean := sanitizeDisplayLabel(deviceName, 64); clean != "" {
		_ = m.store.syncPeerInfo(deviceID, clean, nil, nil, false)
	}
	m.notifyUpdated()
}

func (m *Manager) recordLiveState(deviceID string, via TransportVia, latency time.Duration, activeAddr string, relayOnline bool) {
	m.mu.Lock()
	cur := m.live[deviceID]
	cur.Status = via
	cur.LatencyMS = latency.Milliseconds()
	cur.ActiveAddr = activeAddr
	if relayOnline {
		cur.RelayOnline = true
	} else if via == ViaOffline {
		cur.RelayOnline = false
	}
	cur.CheckedAt = time.Now().UTC().Format(time.RFC3339)
	m.live[deviceID] = cur
	m.mu.Unlock()
}

// runDeduped deduplicates incoming message deliveries by (fromDeviceID, reqID), coalescing
// concurrent duplicates and returning the cached signed reply for subsequent retries.
func (m *Manager) runDeduped(key string, fn func() ([]byte, error)) ([]byte, error) {
	if key == "" {
		return fn()
	}
	now := time.Now()
	m.dedupMu.Lock()
	if ent, ok := m.recentReplies[key]; ok {
		if now.Before(ent.expiresAt) {
			m.dedupMu.Unlock()
			return ent.reply, ent.err
		}
		delete(m.recentReplies, key)
	}
	if fl, ok := m.inFlight[key]; ok {
		m.dedupMu.Unlock()
		<-fl.done
		return fl.reply, fl.err
	}
	fl := &dedupFlight{done: make(chan struct{})}
	m.inFlight[key] = fl
	m.dedupMu.Unlock()

	reply, err := fn()

	m.dedupMu.Lock()
	fl.reply = reply
	fl.err = err
	close(fl.done)
	delete(m.inFlight, key)
	if err == nil {
		if len(m.recentReplies) >= dedupCacheMaxItems {
			cutoff := time.Now()
			for k, v := range m.recentReplies {
				if cutoff.After(v.expiresAt) {
					delete(m.recentReplies, k)
				}
			}
			for k := range m.recentReplies {
				if len(m.recentReplies) < dedupCacheMaxItems {
					break
				}
				delete(m.recentReplies, k)
			}
		}
		m.recentReplies[key] = dedupEntry{reply: reply, err: nil, expiresAt: time.Now().Add(dedupCacheTTL)}
	}
	m.dedupMu.Unlock()
	return reply, err
}

func (m *Manager) handleIncomingPacket(ctx context.Context, raw []byte, via TransportVia) ([]byte, error) {
	id, err := m.identity()
	if err != nil {
		return nil, err
	}

	var peek struct {
		Kind         string `json:"kind"`
		FromDeviceID string `json:"fromDeviceId"`
	}
	if err := json.Unmarshal(raw, &peek); err != nil {
		return nil, errors.New("invalid packet")
	}

	if peek.Kind == KindHandshake {
		return m.handleHandshake(ctx, id, raw, via)
	}

	friend, ok := m.store.getFriend(peek.FromDeviceID)
	if !ok {
		return nil, ErrUnauthorizedPeer
	}
	expectedPub, err := relay.DecodeB64U(friend.SignPub)
	if err != nil {
		return nil, ErrUnauthorizedPeer
	}
	opened, err := OpenPacket(id, raw, expectedPub)
	if err != nil {
		return nil, err
	}

	switch opened.Kind {
	case KindPing:
		var req pingPayload
		if err := json.Unmarshal(opened.Plaintext, &req); err != nil {
			return nil, errors.New("invalid ping payload")
		}
		_ = m.store.syncPeerInfo(friend.DeviceID, sanitizeDisplayLabel(req.DeviceName, 64), req.LANAddrs, sanitizeFriendCats(req.Cats), false)
		m.recordLiveState(friend.DeviceID, via, 0, "", via == ViaRelay)
		m.notifyUpdated()
		st := m.store.snapshot()
		myCats, _ := m.ExposedCatsForFriend(ctx, friend.DeviceID)
		repBytes, err := json.Marshal(pingPayload{
			ReqID:      req.ReqID,
			Name:       st.Profile.DisplayName,
			DeviceName: m.relayMgr.Status().DeviceName,
			LANAddrs:   m.localLANAddrs(),
			Cats:       myCats,
		})
		if err != nil {
			return nil, err
		}
		return SealPacket(id, friend.DeviceID, expectedPub, KindReply, repBytes)

	case KindMessage:
		var req messagePayload
		if err := json.Unmarshal(opened.Plaintext, &req); err != nil {
			return nil, errors.New("invalid message payload")
		}
		if req.Hop > MaxFriendHops {
			return nil, ErrHopLimitReached
		}
		if req.ThreadID != "" && !IsSafeIdentifier(req.ThreadID) {
			return nil, errors.New("invalid threadId")
		}
		if req.ReqID != "" && !IsSafeIdentifier(req.ReqID) {
			return nil, errors.New("invalid reqId")
		}
		dedupKey := ""
		if req.ReqID != "" {
			dedupKey = friend.DeviceID + ":" + req.ReqID
		}
		return m.runDeduped(dedupKey, func() ([]byte, error) {
			return m.processIncomingMessage(ctx, id, friend, expectedPub, req, via)
		})

	default:
		return nil, fmt.Errorf("unsupported packet kind %q", opened.Kind)
	}
}

func (m *Manager) processIncomingMessage(
	ctx context.Context,
	id *relay.IdentityKey,
	friend Friend,
	expectedPub []byte,
	req messagePayload,
	via TransportVia,
) ([]byte, error) {
	_ = m.store.syncPeerInfo(friend.DeviceID, "", req.SenderLANAddrs, sanitizeFriendCats(req.SenderCats), true)
	if refreshed, exists := m.store.getFriend(friend.DeviceID); exists {
		friend = refreshed
	}

	var matched *ThreadRoute
	if req.ThreadID != "" {
		if tr, found := m.store.findThread(req.ThreadID); found && tr.FriendDeviceID == friend.DeviceID {
			cp := tr
			matched = &cp
		}
	}
	targetCatID, targetCatName, terr := m.resolveTargetCatForFriend(ctx, friend, req.ToCatName, matched)
	if terr != nil {
		return nil, terr
	}

	m.mu.RLock()
	handler := m.onMessage
	m.mu.RUnlock()

	fromCatClean := sanitizeDisplayLabel(req.FromCatName, 48)
	var res IncomingResult
	if handler != nil {
		var herr error
		res, herr = handler(ctx, IncomingMessage{
			Friend:        friend,
			FromCatName:   fromCatClean,
			TargetCatID:   targetCatID,
			TargetCatName: targetCatName,
			Text:          req.Text,
			ThreadID:      req.ThreadID,
			Hop:           req.Hop,
			Via:           via,
			MatchedRoute:  matched,
		})
		if herr != nil {
			return nil, herr
		}
	}

	localTopicID := res.LocalTopicID
	localAgentID := res.LocalAgentID
	if localAgentID == "" {
		localAgentID = targetCatID
	}
	if res.TargetCat != "" {
		if exposed, _ := m.ExposedCatsForFriend(ctx, friend.DeviceID); len(exposed) > 0 {
			for _, c := range exposed {
				if strings.EqualFold(c.Name, res.TargetCat) || strings.EqualFold(c.ID, res.TargetCat) {
					targetCatName = c.Name
					break
				}
			}
		} else {
			targetCatName = res.TargetCat
		}
	}
	if req.ThreadID != "" && localTopicID != "" {
		origin := false
		if matched != nil {
			origin = matched.Origin
		}
		_ = m.store.saveThread(ThreadRoute{
			ThreadID:       req.ThreadID,
			FriendDeviceID: friend.DeviceID,
			LocalTopicID:   localTopicID,
			LocalAgentID:   localAgentID,
			FriendCatName:  fromCatClean,
			Origin:         origin,
			LastHop:        req.Hop,
		})
	}

	m.recordLiveState(friend.DeviceID, via, 0, "", via == ViaRelay)
	m.notifyUpdated()

	myCats, _ := m.ExposedCatsForFriend(ctx, friend.DeviceID)
	ackBytes, err := json.Marshal(messageAckPayload{
		ReqID:     req.ReqID,
		Accepted:  true,
		TargetCat: targetCatName,
		LANAddrs:  m.localLANAddrs(),
		Cats:      myCats,
	})
	if err != nil {
		return nil, err
	}
	return SealPacket(id, friend.DeviceID, expectedPub, KindReply, ackBytes)
}

func sanitizeFriendCats(in []FriendCat) []FriendCat {
	if in == nil {
		return nil
	}
	out := make([]FriendCat, 0, len(in))
	for _, c := range in {
		name := sanitizeDisplayLabel(c.Name, 32)
		if name == "" {
			continue
		}
		out = append(out, FriendCat{
			ID:        sanitizeDisplayLabel(c.ID, 48),
			Name:      name,
			Role:      sanitizeDisplayLabel(c.Role, 64),
			Color:     sanitizeDisplayLabel(c.Color, 24),
			Avatar:    sanitizeDisplayLabel(c.Avatar, 128),
			Adapter:   sanitizeDisplayLabel(c.Adapter, 32),
			IsDefault: c.IsDefault,
		})
	}
	return out
}

func resolveSenderCatName(requestedName, requestedAgentID string, exposed []FriendCat) string {
	if len(exposed) == 0 {
		return sanitizeDisplayLabel(requestedName, 48)
	}
	if aid := strings.TrimSpace(requestedAgentID); aid != "" {
		for _, c := range exposed {
			if c.ID == aid {
				return c.Name
			}
		}
	}
	if name := strings.TrimSpace(requestedName); name != "" {
		for _, c := range exposed {
			if strings.EqualFold(c.Name, name) || strings.EqualFold(c.ID, name) {
				return c.Name
			}
		}
	}
	// Never expose a hidden cat's identity: fall back to the friend's default exposed cat.
	return exposed[0].Name
}

func (m *Manager) resolveTargetCatForFriend(ctx context.Context, friend Friend, requested string, matched *ThreadRoute) (string, string, error) {
	exposed, defID := m.ExposedCatsForFriend(ctx, friend.DeviceID)
	if len(exposed) == 0 {
		if len(friend.ExposedCatIDs) > 0 {
			return "", "", fmt.Errorf("%w: 当前未向该好友开放任何接待猫，请主人重新选择开放猫", ErrNoExposedCat)
		}
		return "", "", nil
	}
	callable, known := m.agentCallableMap(ctx)
	isUsable := func(id string) bool { return !known || callable[id] }

	q := strings.TrimSpace(requested)
	if q != "" {
		for _, c := range exposed {
			if isUsable(c.ID) && (strings.EqualFold(c.ID, q) || strings.EqualFold(c.Name, q)) {
				return c.ID, c.Name, nil
			}
		}
		// Never silently substitute another cat when the requested cat is not exposed.
		return "", "", fmt.Errorf("%w: %q", ErrTargetCatNotExposed, q)
	}
	// Matched work-topic replies prefer the originating cat when it is still exposed.
	if matched != nil && strings.TrimSpace(matched.LocalAgentID) != "" {
		for _, c := range exposed {
			if c.ID == matched.LocalAgentID && isUsable(c.ID) {
				return c.ID, c.Name, nil
			}
		}
	}
	for _, c := range exposed {
		if (c.IsDefault || c.ID == defID) && isUsable(c.ID) {
			return c.ID, c.Name, nil
		}
	}
	for _, c := range exposed {
		if isUsable(c.ID) {
			return c.ID, c.Name, nil
		}
	}
	return "", "", fmt.Errorf("%w: 当前没有可调用的接待猫", ErrNoExposedCat)
}
