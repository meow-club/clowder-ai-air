package engine

import (
	"context"
	"encoding/json"
	"errors"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/handoff"
	"github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

type remoteSlot struct {
	upstreamID int
	messageID  string
	channel    store.MessageChannel
	client     *handoff.BridgeClient
	done       chan struct{}
	doneOnce   sync.Once
}

func (rs *remoteSlot) closeDone() {
	if rs != nil {
		rs.doneOnce.Do(func() {
			close(rs.done)
		})
	}
}

type upstreamBridge struct {
	id     int
	sock   string
	client *handoff.BridgeClient
	slots  map[slotKey]*remoteSlot
}

// LocalActiveSlots returns a snapshot of locally executing (topicID, agentID, messageID) slots.
func (e *Engine) LocalActiveSlots() []handoff.ActiveSlot {
	e.mu.Lock()
	defer e.mu.Unlock()
	return e.localActiveSlotsLocked()
}

func (e *Engine) localActiveSlotsLocked() []handoff.ActiveSlot {
	out := make([]handoff.ActiveSlot, 0, len(e.slots))
	for k, s := range e.slots {
		if s != nil && s.busy {
			out = append(out, handoff.ActiveSlot{
				TopicID:   k.topicID,
				AgentID:   k.agentID,
				MessageID: s.activeMsgID,
				Channel:   string(normalizeChannel(s.activeChannel)),
			})
		}
	}
	sortActiveSlots(out)
	return out
}

// ActiveSlots returns a snapshot of all currently executing (topicID, agentID, messageID) slots,
// including turns still draining in upstream predecessor instances.
func (e *Engine) ActiveSlots() []handoff.ActiveSlot {
	e.mu.Lock()
	defer e.mu.Unlock()
	out := e.localActiveSlotsLocked()
	for k, list := range e.remoteSlots {
		for _, rs := range list {
			if rs == nil {
				continue
			}
			out = append(out, handoff.ActiveSlot{
				TopicID:   k.topicID,
				AgentID:   k.agentID,
				MessageID: rs.messageID,
				Channel:   string(normalizeChannel(rs.channel)),
			})
		}
	}
	sortActiveSlots(out)
	return out
}

// SnapshotHandover atomically captures both locally executing slots and any still-draining
// upstream bridges so chained hot handovers preserve multi-generation in-flight turns.
func (e *Engine) SnapshotHandover() ([]handoff.ActiveSlot, []handoff.UpstreamBridge) {
	e.mu.Lock()
	defer e.mu.Unlock()
	local := e.localActiveSlotsLocked()
	var upstreams []handoff.UpstreamBridge
	for _, up := range e.upstreams {
		if up == nil {
			continue
		}
		if up.sock == "" && len(up.slots) == 0 {
			continue
		}
		slots := make([]handoff.ActiveSlot, 0, len(up.slots))
		for k, rs := range up.slots {
			if rs == nil {
				continue
			}
			slots = append(slots, handoff.ActiveSlot{
				TopicID:   k.topicID,
				AgentID:   k.agentID,
				MessageID: rs.messageID,
				Channel:   string(normalizeChannel(rs.channel)),
			})
		}
		if len(slots) == 0 {
			continue
		}
		sortActiveSlots(slots)
		upstreams = append(upstreams, handoff.UpstreamBridge{
			BridgeSock:  up.sock,
			ActiveSlots: slots,
		})
	}
	return local, upstreams
}

func sortActiveSlots(slots []handoff.ActiveSlot) {
	sort.Slice(slots, func(i, j int) bool {
		if slots[i].TopicID != slots[j].TopicID {
			return slots[i].TopicID < slots[j].TopicID
		}
		if slots[i].AgentID != slots[j].AgentID {
			return slots[i].AgentID < slots[j].AgentID
		}
		return slots[i].MessageID < slots[j].MessageID
	})
}

// ActiveTopicIDs returns sorted unique topic IDs currently executing (locally or draining remotely).
func (e *Engine) ActiveTopicIDs() []string {
	e.mu.Lock()
	defer e.mu.Unlock()
	seen := map[string]struct{}{}
	for k, s := range e.slots {
		if s != nil && s.busy {
			seen[k.topicID] = struct{}{}
		}
	}
	for k, list := range e.remoteSlots {
		if len(list) > 0 {
			seen[k.topicID] = struct{}{}
		}
	}
	out := make([]string, 0, len(seen))
	for id := range seen {
		out = append(out, id)
	}
	sort.Strings(out)
	return out
}

// EnterDrainMode puts the engine into handover drain mode: in-flight turns keep
// running to completion, SSE events are mirrored via bridge, completed slots
// emit slot_drained, and follow-up handoff/parallel hops are delegated to the successor.
func (e *Engine) EnterDrainMode(bridge *handoff.BridgeServer) {
	e.mu.Lock()
	e.draining = true
	e.onSlotDrained = func(topicID, agentID, msgID string) {
		if bridge != nil {
			bridge.Emit(handoff.BridgeEvent{
				Kind:      "slot_drained",
				TopicID:   topicID,
				AgentID:   agentID,
				MessageID: msgID,
			})
		}
	}
	e.onDelegate = func(topicID, speakerID, replyMsgID string) {
		if bridge != nil {
			bridge.Emit(handoff.BridgeEvent{
				Kind:       "delegate",
				TopicID:    topicID,
				SpeakerID:  speakerID,
				ReplyMsgID: replyMsgID,
			})
		}
	}
	e.mu.Unlock()

	e.FlushActiveStreams()

	if bridge != nil {
		e.broker.SetTap(func(topicID string, ev SSEEvent) {
			raw, err := json.Marshal(ev.Data)
			if err != nil {
				return
			}
			bridge.Emit(handoff.BridgeEvent{
				Kind:      "sse",
				TopicID:   topicID,
				EventType: ev.Type,
				EventData: raw,
			})
		})
	}
}

// ExitDrainMode reverts EnterDrainMode if a handover fails before the successor takes over.
func (e *Engine) ExitDrainMode() {
	e.broker.SetTap(nil)
	e.mu.Lock()
	e.draining = false
	e.onSlotDrained = nil
	e.onDelegate = nil
	e.mu.Unlock()
}

// NewDrainBridgeHandler returns a handoff.BridgeHandler backed by this engine
// so the successor can forward Steer and Cancel requests to draining turns.
func (e *Engine) NewDrainBridgeHandler() handoff.BridgeHandler {
	return engineBridgeHandler{eng: e}
}

type engineBridgeHandler struct {
	eng *Engine
}

func (h engineBridgeHandler) Steer(_ context.Context, req handoff.SteerRequest) handoff.SteerResponse {
	atts := make([]runtime.Attachment, 0, len(req.Attachments))
	for _, a := range req.Attachments {
		atts = append(atts, runtime.Attachment{
			Name:     a.Name,
			MimeType: a.MimeType,
			Size:     a.Size,
			Path:     a.Path,
			IsImage:  a.IsImage,
			IsText:   a.IsText,
			Lines:    a.Lines,
		})
	}
	var meta *steerContext
	if strings.TrimSpace(req.SteerPreview) != "" || strings.TrimSpace(req.SteerSender) != "" {
		meta = &steerContext{
			senderName: req.SteerSender,
			preview:    req.SteerPreview,
		}
	}
	ok, err := h.eng.trySteerLocal(req.TopicID, req.AgentID, req.Text, req.SeenMsgID, meta, atts...)
	if ok {
		return handoff.SteerResponse{OK: true}
	}
	resp := handoff.SteerResponse{OK: false}
	if err != nil {
		resp.Error = err.Error()
		if errors.Is(err, runtime.ErrSteerUnsupported) {
			resp.Unsupported = true
		}
		if errors.Is(err, runtime.ErrSteerClosed) {
			resp.Closed = true
		}
	}
	return resp
}

func (h engineBridgeHandler) Cancel(_ context.Context, req handoff.CancelRequest) {
	h.eng.cancelSlots(req.TopicID, req.AgentID)
}

func (h engineBridgeHandler) QueueHandoff(ctx context.Context, req handoff.HandoffRequest) handoff.HandoffResponse {
	res, err := h.eng.QueueHandoff(ctx, QueueHandoffInput{
		TopicID:     req.TopicID,
		FromAgentID: req.FromAgentID,
		Targets:     req.Targets,
		Goal:        req.Goal,
		ThenNotify:  req.ThenNotify,
		Title:       req.Title,
		Parallel:    req.Parallel,
	})
	if err != nil {
		return handoff.HandoffResponse{
			OK:     false,
			Closed: errors.Is(err, errNotInActiveTurn),
			Error:  err.Error(),
		}
	}
	return handoff.HandoffResponse{
		OK:          true,
		FromAgentID: res.FromAgentID,
		Action:      res.Action.Action,
		Targets:     res.Action.Targets,
		Goal:        res.Action.Goal,
		ThenNotify:  res.Action.ThenNotify,
		Title:       res.Action.Title,
	}
}

// AttachPredecessor tracks active slots still draining in a single predecessor instance
// and streams live SSE / slot_drained / delegate events from the bridge until EOF.
func (e *Engine) AttachPredecessor(ctx context.Context, slots []handoff.ActiveSlot, client *handoff.BridgeClient) {
	if len(slots) == 0 && client == nil {
		return
	}
	e.attachBridge(ctx, slots, client.SockPath(), client)
}

// AttachUpstreams tracks active slots still draining across one or more upstream
// predecessor instances and subscribes to each bridge synchronously before returning.
func (e *Engine) AttachUpstreams(ctx context.Context, bridges []handoff.UpstreamBridge) {
	for _, b := range bridges {
		if b.BridgeSock == "" && len(b.ActiveSlots) == 0 {
			continue
		}
		var bc *handoff.BridgeClient
		if b.BridgeSock != "" {
			bc = handoff.NewBridgeClient(b.BridgeSock)
		}
		e.attachBridge(ctx, b.ActiveSlots, b.BridgeSock, bc)
	}
}

func (e *Engine) attachBridge(ctx context.Context, slots []handoff.ActiveSlot, sock string, client *handoff.BridgeClient) {
	e.mu.Lock()
	if e.remoteSlots == nil {
		e.remoteSlots = map[slotKey][]*remoteSlot{}
	}
	e.nextUpstreamID++
	up := &upstreamBridge{
		id:     e.nextUpstreamID,
		sock:   sock,
		client: client,
		slots:  map[slotKey]*remoteSlot{},
	}
	for _, sl := range slots {
		key := slotKey{topicID: sl.TopicID, agentID: sl.AgentID}
		if _, exists := up.slots[key]; exists {
			continue
		}
		rs := &remoteSlot{
			upstreamID: up.id,
			messageID:  sl.MessageID,
			channel:    normalizeChannel(store.MessageChannel(sl.Channel)),
			client:     client,
			done:       make(chan struct{}),
		}
		up.slots[key] = rs
		e.remoteSlots[key] = append(e.remoteSlots[key], rs)
	}
	e.upstreams = append(e.upstreams, up)
	e.mu.Unlock()

	if client == nil {
		return
	}

	doneCh, err := client.SubscribeEvents(ctx, func(ev handoff.BridgeEvent) {
		e.handleBridgeEvent(up, ev)
	})
	if err != nil {
		client.Close()
		if ctx.Err() != nil {
			e.detachUpstream(up)
			return
		}
		e.finishUpstreamDrain(up)
		return
	}

	go func() {
		defer client.Close()
		<-doneCh
		if ctx.Err() != nil {
			e.detachUpstream(up)
			return
		}
		e.finishUpstreamDrain(up)
	}()
}

func (e *Engine) handleBridgeEvent(up *upstreamBridge, ev handoff.BridgeEvent) {
	switch ev.Kind {
	case "sse":
		if ev.TopicID == "" || ev.EventType == "" {
			return
		}
		if ev.EventType == "agent_status" && len(ev.EventData) > 0 {
			var statusEv struct {
				AgentID   string `json:"agentId"`
				Status    string `json:"status"`
				MessageID string `json:"messageId"`
			}
			if json.Unmarshal(ev.EventData, &statusEv) == nil && statusEv.Status == "working" && statusEv.AgentID != "" && statusEv.MessageID != "" {
				key := slotKey{topicID: ev.TopicID, agentID: statusEv.AgentID}
				e.mu.Lock()
				if up != nil {
					if rs := up.slots[key]; rs != nil {
						rs.messageID = statusEv.MessageID
					}
				}
				e.mu.Unlock()
			}
		}
		sseEv := SSEEvent{
			Type: ev.EventType,
			Data: ev.EventData,
		}
		if e.isDraining() {
			e.broker.PublishNoTap(ev.TopicID, sseEv)
		} else {
			e.broker.Publish(ev.TopicID, sseEv)
		}
	case "slot_drained":
		key := slotKey{topicID: ev.TopicID, agentID: ev.AgentID}
		removed := e.removeUpstreamSlot(up, key, ev.MessageID)
		if e.isDraining() && removed {
			if onDrained := e.getOnSlotDrained(); onDrained != nil {
				onDrained(ev.TopicID, ev.AgentID, ev.MessageID)
			}
		}
	case "delegate":
		if e.isDraining() {
			if onDel := e.getOnDelegate(); onDel != nil {
				onDel(ev.TopicID, ev.SpeakerID, ev.ReplyMsgID)
				return
			}
		}
		if !e.markDelegateSeen(ev.ReplyMsgID) {
			return
		}
		go e.handleDelegatedPostCompletion(ev.TopicID, ev.SpeakerID, ev.ReplyMsgID)
	}
}

func (e *Engine) removeUpstreamSlot(up *upstreamBridge, key slotKey, msgID string) bool {
	e.mu.Lock()
	var target *remoteSlot
	if up != nil {
		target = up.slots[key]
		if target != nil {
			delete(up.slots, key)
		}
	}
	// If a slot_drained relay arrives from a direct predecessor while the slot is tracked
	// under an older upstream bridge, match it by (key, msgID) across upstreams.
	if target == nil && msgID != "" {
		for _, other := range e.upstreams {
			if other == nil {
				continue
			}
			if cand := other.slots[key]; cand != nil && cand.messageID == msgID {
				target = cand
				delete(other.slots, key)
				break
			}
		}
	}
	if target != nil {
		list := e.remoteSlots[key]
		filtered := list[:0]
		for _, item := range list {
			if item != target {
				filtered = append(filtered, item)
			}
		}
		if len(filtered) == 0 {
			delete(e.remoteSlots, key)
		} else {
			e.remoteSlots[key] = filtered
		}
	}
	e.mu.Unlock()

	if target != nil {
		target.closeDone()
		go e.tryDrainTopic(key.topicID)
		return true
	}
	return false
}

func (e *Engine) markDelegateSeen(replyMsgID string) bool {
	if replyMsgID == "" {
		return true
	}
	e.mu.Lock()
	defer e.mu.Unlock()
	if e.seenDelegates == nil {
		e.seenDelegates = map[string]struct{}{}
	}
	if _, seen := e.seenDelegates[replyMsgID]; seen {
		return false
	}
	if len(e.seenDelegates) >= 256 {
		e.seenDelegates = map[string]struct{}{}
	}
	e.seenDelegates[replyMsgID] = struct{}{}
	return true
}

func (e *Engine) handleDelegatedPostCompletion(topicID, speakerID, replyMsgID string) {
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()
	speaker, err := e.store.GetResolvedAgent(ctx, speakerID)
	if err != nil {
		return
	}
	reply, err := e.store.GetMessage(ctx, replyMsgID)
	if err != nil {
		return
	}
	allAgents, err := e.listResolvedAgents(ctx)
	if err != nil {
		return
	}
	e.handlePostCompletion(topicID, speaker, reply, allAgents)
}

func (e *Engine) detachUpstream(up *upstreamBridge) {
	_, _ = e.clearUpstream(up)
}

func (e *Engine) finishUpstreamDrain(up *upstreamBridge) {
	abandonedSlots, abandonedTopics := e.clearUpstream(up)
	if len(abandonedSlots) == 0 {
		return
	}
	// Mark only the specific streaming messages owned by this disconnected upstream;
	// siblings running locally or on healthy upstream bridges remain untouched.
	interruptedTopics := e.store.MarkSpecificStreamingMessagesInterrupted(context.Background(), abandonedSlots)
	interruptedSet := make(map[string]struct{}, len(interruptedTopics))
	for _, topicID := range interruptedTopics {
		interruptedSet[topicID] = struct{}{}
		if tp, err := e.store.GetTopic(context.Background(), topicID); err == nil {
			e.publishTopicUpdated(tp)
		}
	}
	// If all abandoned slots had already finalized before bridge EOF, settle any working
	// topic cleanly when no other local or remote slot remains active.
	for _, topicID := range abandonedTopics {
		if _, ok := interruptedSet[topicID]; ok {
			continue
		}
		e.settleWorkingTopicIfIdle(topicID)
	}
}

func (e *Engine) clearUpstream(up *upstreamBridge) (abandonedSlots []store.InterruptedSlot, abandonedTopics []string) {
	if up == nil {
		return nil, nil
	}
	e.mu.Lock()
	topicSeen := map[string]struct{}{}
	var toClose []*remoteSlot
	for k, rs := range up.slots {
		msgID := ""
		if rs != nil {
			msgID = rs.messageID
			toClose = append(toClose, rs)
		}
		abandonedSlots = append(abandonedSlots, store.InterruptedSlot{
			TopicID:   k.topicID,
			AgentID:   k.agentID,
			MessageID: msgID,
		})
		if _, ok := topicSeen[k.topicID]; !ok {
			topicSeen[k.topicID] = struct{}{}
			abandonedTopics = append(abandonedTopics, k.topicID)
		}
		list := e.remoteSlots[k]
		filtered := list[:0]
		for _, item := range list {
			if item != rs {
				filtered = append(filtered, item)
			}
		}
		if len(filtered) == 0 {
			delete(e.remoteSlots, k)
		} else {
			e.remoteSlots[k] = filtered
		}
		delete(up.slots, k)
	}
	nextUpstreams := e.upstreams[:0]
	for _, item := range e.upstreams {
		if item != up {
			nextUpstreams = append(nextUpstreams, item)
		}
	}
	e.upstreams = nextUpstreams
	e.mu.Unlock()

	for _, rs := range toClose {
		rs.closeDone()
	}
	return abandonedSlots, abandonedTopics
}

func (e *Engine) remoteSlotDone(key slotKey) <-chan struct{} {
	e.mu.Lock()
	defer e.mu.Unlock()
	list := e.remoteSlots[key]
	if len(list) == 0 {
		return nil
	}
	return list[0].done
}

func (e *Engine) hasRemoteSlot(topicID, agentID string) bool {
	e.mu.Lock()
	defer e.mu.Unlock()
	if agentID != "" {
		return len(e.remoteSlots[slotKey{topicID: topicID, agentID: agentID}]) > 0
	}
	for k, list := range e.remoteSlots {
		if k.topicID == topicID && len(list) > 0 {
			return true
		}
	}
	return false
}

func (e *Engine) trySteerRemote(topicID, agentID, steerText, seenMsgID string, steerMeta *steerContext, attachments ...runtime.Attachment) (bool, error) {
	key := slotKey{topicID: topicID, agentID: agentID}
	e.mu.Lock()
	list := e.remoteSlots[key]
	clients := make([]*handoff.BridgeClient, 0, len(list))
	for _, rs := range list {
		if rs != nil && rs.client != nil {
			clients = append(clients, rs.client)
		}
	}
	e.mu.Unlock()
	if len(clients) == 0 {
		return false, runtime.ErrSteerClosed
	}

	reqAtts := make([]handoff.SteerAttachment, 0, len(attachments))
	for _, a := range attachments {
		reqAtts = append(reqAtts, handoff.SteerAttachment{
			Name:     a.Name,
			MimeType: a.MimeType,
			Size:     a.Size,
			Path:     a.Path,
			IsImage:  a.IsImage,
			IsText:   a.IsText,
			Lines:    a.Lines,
		})
	}

	var steerSender, steerPreview string
	if steerMeta != nil {
		steerSender = steerMeta.senderName
		steerPreview = steerMeta.preview
	}

	var lastErr error = runtime.ErrSteerClosed
	for _, bc := range clients {
		ctx, cancel := context.WithTimeout(context.Background(), 6*time.Second)
		resp, err := bc.Steer(ctx, handoff.SteerRequest{
			TopicID:      topicID,
			AgentID:      agentID,
			Text:         steerText,
			SeenMsgID:    seenMsgID,
			SteerSender:  steerSender,
			SteerPreview: steerPreview,
			Attachments:  reqAtts,
		})
		cancel()
		if err != nil {
			lastErr = runtime.ErrSteerClosed
			continue
		}
		if resp.OK {
			return true, nil
		}
		if resp.Unsupported {
			return false, runtime.ErrSteerUnsupported
		}
		if resp.Closed {
			lastErr = runtime.ErrSteerClosed
			continue
		}
		if resp.Error != "" {
			return false, errors.New(resp.Error)
		}
	}
	return false, lastErr
}

func (e *Engine) cancelRemote(topicID, agentID string) bool {
	e.mu.Lock()
	seen := map[*handoff.BridgeClient]struct{}{}
	var clients []*handoff.BridgeClient
	for k, list := range e.remoteSlots {
		if k.topicID != topicID || (agentID != "" && k.agentID != agentID) {
			continue
		}
		for _, rs := range list {
			if rs == nil || rs.client == nil {
				continue
			}
			if _, ok := seen[rs.client]; !ok {
				seen[rs.client] = struct{}{}
				clients = append(clients, rs.client)
			}
		}
	}
	e.mu.Unlock()

	for _, bc := range clients {
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		_ = bc.Cancel(ctx, handoff.CancelRequest{TopicID: topicID, AgentID: agentID})
		cancel()
	}
	return len(clients) > 0
}

func (e *Engine) tryQueueHandoffRemote(ctx context.Context, in QueueHandoffInput, fromID string) (QueueHandoffResult, bool, error) {
	key := slotKey{topicID: strings.TrimSpace(in.TopicID), agentID: fromID}
	e.mu.Lock()
	list := e.remoteSlots[key]
	clients := make([]*handoff.BridgeClient, 0, len(list))
	for _, rs := range list {
		if rs != nil && rs.client != nil {
			clients = append(clients, rs.client)
		}
	}
	e.mu.Unlock()
	if len(clients) == 0 {
		return QueueHandoffResult{}, false, nil
	}

	req := handoff.HandoffRequest{
		TopicID:     key.topicID,
		FromAgentID: fromID,
		Targets:     in.Targets,
		Goal:        in.Goal,
		ThenNotify:  in.ThenNotify,
		Title:       in.Title,
		Parallel:    in.Parallel,
	}
	var lastErr error
	for _, bc := range clients {
		callCtx, cancel := context.WithTimeout(ctx, 6*time.Second)
		resp, err := bc.QueueHandoff(callCtx, req)
		cancel()
		if err != nil {
			lastErr = err
			continue
		}
		if resp.OK {
			return QueueHandoffResult{
				FromAgentID: resp.FromAgentID,
				Action: store.ActionIntent{
					Action:     resp.Action,
					Targets:    resp.Targets,
					Goal:       resp.Goal,
					ThenNotify: resp.ThenNotify,
					Title:      resp.Title,
				},
			}, true, nil
		}
		if resp.Closed {
			continue
		}
		if resp.Error != "" {
			return QueueHandoffResult{}, true, errors.New(resp.Error)
		}
	}
	if lastErr != nil {
		return QueueHandoffResult{}, false, nil
	}
	return QueueHandoffResult{}, false, nil
}

func (e *Engine) isDraining() bool {
	e.mu.Lock()
	defer e.mu.Unlock()
	return e.draining
}

func (e *Engine) getOnSlotDrained() func(topicID, agentID, msgID string) {
	e.mu.Lock()
	defer e.mu.Unlock()
	return e.onSlotDrained
}

func (e *Engine) getOnDelegate() func(topicID, speakerID, replyMsgID string) {
	e.mu.Lock()
	defer e.mu.Unlock()
	return e.onDelegate
}
