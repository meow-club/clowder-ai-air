package engine

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/applog"
	"github.com/meow-club/clowder-ai-air/internal/i18n"
	"github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

func (e *Engine) PreviewRouting(ctx context.Context, topicID, content string) (RoutingDecision, error) {
	tp, err := e.store.GetTopic(ctx, topicID)
	if err != nil {
		return RoutingDecision{}, err
	}
	agents, err := e.listResolvedAgents(ctx)
	if err != nil {
		return RoutingDecision{}, err
	}
	history, err := e.store.ListMessages(ctx, topicID, 0)
	if err != nil {
		return RoutingDecision{}, err
	}
	if blocked := findUnavailableMentions(content, agents); len(blocked) > 0 {
		return RoutingDecision{}, unavailableMentionError(blocked)
	}
	active := e.ActiveAgents(topicID)
	activeSet := map[string]bool{}
	for _, id := range active {
		activeSet[id] = true
	}

	dec := ResolveExplicitOrFallback(content, tp, agents, history, true)
	if !dec.Explicit && len(active) > 0 {
		dec.TargetAgentIDs = active
		dec.Mode = ModeIdeate
		dec.Layer = "layer1_steer"
		dec.Reason = "将实时插话给正在干活的成员"
	}
	for _, id := range dec.TargetAgentIDs {
		if activeSet[id] {
			dec.SteeredAgentIDs = append(dec.SteeredAgentIDs, id)
		}
	}
	return dec, nil
}

func (e *Engine) PostUserMessage(ctx context.Context, in PostInput) (PostResult, error) {
	content := strings.TrimSpace(in.Content)
	if content == "" && len(in.Attachments) == 0 {
		return PostResult{}, errors.New("message content cannot be empty")
	}

	tp, err := e.store.GetTopic(ctx, in.TopicID)
	if err != nil {
		return PostResult{}, err
	}
	agents, err := e.listResolvedAgents(ctx)
	if err != nil {
		return PostResult{}, err
	}
	history, err := e.store.ListMessages(ctx, in.TopicID, 0)
	if err != nil {
		return PostResult{}, err
	}
	if blocked := findUnavailableMentions(content, agents); len(blocked) > 0 {
		return PostResult{}, unavailableMentionError(blocked)
	}

	delivery := normalizeDeliveryMode(in.Delivery)

	// Layer 1: explicit @mention, implicit targeting of active agent(s), or local fallback.
	active := e.ActiveAgents(in.TopicID)
	routing := ResolveExplicitOrFallback(content, tp, agents, history, true)
	if !routing.Explicit && len(active) > 0 {
		reason := "实时插话给正在干活的成员"
		layer := "layer1_steer"
		if delivery == DeliveryQueue {
			reason = "排入待发队列，不打断当前回合"
			layer = "layer1_queue"
		} else if delivery == DeliveryInterrupt {
			reason = "打断当前回合并立刻执行"
			layer = "layer1_interrupt"
		}
		routing = RoutingDecision{
			TargetAgentIDs: active,
			Mode:           ModeIdeate,
			Critique:       hasTag(content, "critique"),
			Explicit:       false,
			Layer:          layer,
			Reason:         reason,
		}
	}

	// Explicit queue delivery: keep message deferred in SQLite queue_entries whenever the
	// queue is paused, any target is currently busy, or an earlier queued item already
	// blocks any target. This keeps the chat timeline clean (no seq inversion / zero ghost
	// messages on recall) until the first target actually starts running.
	if delivery == DeliveryQueue && len(routing.TargetAgentIDs) > 0 {
		qs, qErr := e.store.GetTopicQueueState(ctx, in.TopicID)
		shouldDefer := false
		if qErr == nil && qs.Paused {
			shouldDefer = true
		}
		if !shouldDefer {
			for _, id := range routing.TargetAgentIDs {
				if e.isAgentActive(in.TopicID, id) {
					shouldDefer = true
					break
				}
			}
		}
		if !shouldDefer && qErr == nil && len(qs.Items) > 0 {
			queuedSet := map[string]bool{}
			for _, it := range qs.Items {
				for _, tid := range it.PendingTargets {
					queuedSet[tid] = true
				}
			}
			for _, id := range routing.TargetAgentIDs {
				if queuedSet[id] {
					shouldDefer = true
					break
				}
			}
		}
		if shouldDefer {
			entry, enqErr := e.enqueuePersistentEntry(ctx, store.QueueEntry{
				TopicID:        in.TopicID,
				SourceType:     store.QueueSourceUser,
				SenderName:     strings.TrimSpace(in.SenderName),
				Content:        content,
				Attachments:    in.Attachments,
				PendingTargets: routing.TargetAgentIDs,
				Mode:           string(routing.Mode),
				Critique:       routing.Critique,
				Priority:       0,
			})
			if enqErr != nil {
				return PostResult{}, enqErr
			}
			if touched, tErr := e.store.TouchTopicActivity(ctx, in.TopicID); tErr == nil {
				e.publishTopicUpdated(touched)
			}
			snap, _ := e.buildQueueSnapshot(ctx, in.TopicID)
			return PostResult{
				Routing:     routing,
				Queued:      true,
				QueuedEntry: &entry,
				Queue:       &snap,
			}, nil
		}
	}

	userMsg, err := e.store.CreateMessage(ctx, store.Message{
		TopicID:     in.TopicID,
		SenderType:  store.SenderUser,
		SenderName:  strings.TrimSpace(in.SenderName),
		Content:     content,
		Attachments: in.Attachments,
		Status:      store.StatusComplete,
	})
	if err != nil {
		return PostResult{}, err
	}

	// Reset peer DM budget, agent spawn quota, and active human-attention flags on every human message;
	// auto-unarchive if the user replies inside an archived topic;
	// advance read watermark to this message and auto-title on first message.
	e.resetSpawnQuota(in.TopicID)
	tp.DMCountUsed = 0
	tp.NeedsReplyNote = ""
	if tp.Archived {
		tp.Archived = false
		tp.ArchivedAt = nil
	}
	if userMsg.Seq > tp.LastReadSeq {
		tp.LastReadSeq = userMsg.Seq
	}
	if tp.Status == store.TopicNeedsReply || tp.Status == store.TopicError {
		tp.Status = store.TopicIdle
		tp.StatusNote = ""
	}
	if tp.EndlessMode && tp.EndlessRounds == 0 && strings.TrimSpace(tp.LeadAgentID) != "" {
		tp.EndlessRounds = 1
	}
	loc := e.resolvedLocale(ctx)
	if len(history) == 0 && tp.TitleSource != store.TitleSourceManual && isPlaceholderTitle(tp.Title) {
		tp.Title = deriveTitleForLocale(content, in.Attachments, loc)
		tp.TitleSource = store.TitleSourceAuto
	}
	if updated, uErr := e.store.UpdateTopic(ctx, tp); uErr == nil {
		tp = updated
		e.publishTopicUpdated(tp)
	}
	e.CancelEndlessTimer(in.TopicID)

	e.broker.Publish(in.TopicID, SSEEvent{Type: "message_created", Data: userMsg})

	if len(routing.TargetAgentIDs) == 0 {
		e.updateTopicStatus(in.TopicID, store.TopicIdle, i18n.Pick(e.resolvedLocale(ctx), "暂无可用成员", "No available members"))
		return PostResult{Message: userMsg, Routing: routing}, nil
	}

	routingNote := ""

	agentNames := map[string]string{}
	agentAdapters := map[string]string{}
	for _, a := range agents {
		agentNames[a.ID] = a.DisplayName
		agentAdapters[a.ID] = a.Adapter
	}
	senderLabel := strings.TrimSpace(in.SenderName)
	if senderLabel == "" {
		senderLabel = i18n.Pick(loc, "用户", "User")
	}
	refTopics := e.resolveReferencedTopicHints(ctx, in.TopicID, content)
	steerPayload, rtAttachments, steerMeta := buildSteerArgsForLocale(senderLabel, content, in.Attachments, loc, refTopics...)

	var steeredIDs []string
	var interruptedIDs []string
	var immediateTargets []string
	var persistentQueueTargets []string
	prioritizeTargets := map[string]bool{}
	for _, targetID := range routing.TargetAgentIDs {
		if e.isAgentActive(in.TopicID, targetID) {
			switch delivery {
			case DeliveryInterrupt:
				if e.interruptSlotForReplace(in.TopicID, targetID) {
					interruptedIDs = append(interruptedIDs, targetID)
					prioritizeTargets[targetID] = true
				}
				immediateTargets = append(immediateTargets, targetID)
				continue
			case DeliverySteer:
				// Explicit steer never silently escalates to a destructive interrupt;
				// unsupported adapters fall back cleanly into the visible persistent queue.
				if ok, _ := e.trySteerActive(in.TopicID, targetID, steerPayload, userMsg.ID, steerMeta, rtAttachments...); ok {
					steeredIDs = append(steeredIDs, targetID)
					continue
				}
				persistentQueueTargets = append(persistentQueueTargets, targetID)
				continue
			default: // DeliveryAuto
				ok, steerErr := e.trySteerActive(in.TopicID, targetID, steerPayload, userMsg.ID, steerMeta, rtAttachments...)
				if ok {
					steeredIDs = append(steeredIDs, targetID)
					continue
				}
				shouldInterrupt := errors.Is(steerErr, runtime.ErrSteerUnsupported) ||
					(errors.Is(steerErr, runtime.ErrSteerClosed) && !runtime.AdapterSupportsSteer(agentAdapters[targetID]) && e.isAgentActive(in.TopicID, targetID))
				if shouldInterrupt && e.interruptSlotForReplace(in.TopicID, targetID) {
					interruptedIDs = append(interruptedIDs, targetID)
					prioritizeTargets[targetID] = true
				}
			}
		}
		immediateTargets = append(immediateTargets, targetID)
	}

	if len(steeredIDs) > 0 || len(interruptedIDs) > 0 || len(persistentQueueTargets) > 0 {
		routing.SteeredAgentIDs = steeredIDs
		routing.InterruptedAgentIDs = interruptedIDs
		formatNames := func(ids []string) string {
			names := make([]string, 0, len(ids))
			for _, id := range ids {
				if n, ok := agentNames[id]; ok && n != "" {
					names = append(names, n)
				} else {
					names = append(names, id)
				}
			}
			return strings.Join(names, "、")
		}
		var noteParts []string
		if len(steeredIDs) > 0 {
			noteParts = append(noteParts, fmt.Sprintf("已实时插话给 %s", formatNames(steeredIDs)))
		}
		if len(interruptedIDs) > 0 {
			noteParts = append(noteParts, fmt.Sprintf("已打断 %s 当前回合并转入新消息", formatNames(interruptedIDs)))
		}
		if len(persistentQueueTargets) > 0 {
			noteParts = append(noteParts, fmt.Sprintf("%s 不支持回合中引导，已自动排入队列", formatNames(persistentQueueTargets)))
		}
		userMsg.RoutingNote = strings.Join(noteParts, "；")
		_ = e.store.UpdateMessage(context.Background(), userMsg)
		e.broker.Publish(in.TopicID, SSEEvent{Type: "message_done", Data: userMsg})
	}

	var queuedEntry *store.QueueEntry
	if len(persistentQueueTargets) > 0 {
		if entry, enqErr := e.enqueuePersistentEntry(ctx, store.QueueEntry{
			TopicID:         in.TopicID,
			SourceType:      store.QueueSourceUser,
			SourceMessageID: userMsg.ID,
			SenderName:      strings.TrimSpace(in.SenderName),
			Content:         content,
			Attachments:     in.Attachments,
			PendingTargets:  persistentQueueTargets,
			Mode:            string(routing.Mode),
			Critique:        routing.Critique,
			Priority:        0,
		}); enqErr == nil {
			queuedEntry = &entry
		}
	}

	if len(immediateTargets) > 0 {
		if err := e.dispatchTargetsWithPriority(in.TopicID, immediateTargets, routing.Mode, userMsg, routing.Critique, "", routingNote, 0, "", prioritizeTargets); err != nil {
			return PostResult{}, err
		}
	}
	res := PostResult{Message: userMsg, Routing: routing, QueuedEntry: queuedEntry}
	if queuedEntry != nil {
		if snap, err := e.buildQueueSnapshot(ctx, in.TopicID); err == nil {
			res.Queue = &snap
		}
	}
	return res, nil
}

// SendPeerDM delivers a private agent-to-agent message inside the topic's DM channel,
// or across topics when FromTopicID differs from TopicID.
// Active recipients receive a live mid-turn Steer() (falling back to queue if unsupported);
// idle recipients are woken in a quiet DM turn that never pollutes the public timeline.

func (e *Engine) PingHuman(ctx context.Context, in PingHumanInput) (PingHumanResult, error) {
	tp, err := e.store.GetTopic(ctx, in.TopicID)
	if err != nil {
		return PingHumanResult{}, err
	}
	if tp.Archived {
		return PingHumanResult{}, errors.New("话题已归档，无法 @ 人类")
	}
	if tp.EndlessMode {
		return PingHumanResult{}, errors.New("当前话题处于无穷模式，禁止请求人类介入或暂停，请自行判断决策并继续推进")
	}
	reason := strings.TrimSpace(in.Reason)
	if reason == "" {
		reason = "需要你回复"
	}

	var fromID string
	var fromLabel string
	if strings.TrimSpace(in.FromAgentID) != "" {
		agents, err := e.listResolvedAgents(ctx)
		if err != nil {
			return PingHumanResult{}, err
		}
		fromID = resolveSingleAgent(in.FromAgentID, agents)
		if fromID == "" {
			return PingHumanResult{}, fmt.Errorf("unknown sender agent %q", in.FromAgentID)
		}
		for _, a := range agents {
			if a.ID == fromID {
				fromLabel = a.DisplayName
				break
			}
		}
	}

	loc := e.resolvedLocale(ctx)
	note := i18n.Pick(
		loc,
		fmt.Sprintf("@了你：%s", truncateHeadTail(reason, 48)),
		fmt.Sprintf("Mentioned you: %s", truncateHeadTail(reason, 48)),
	)
	if fromLabel != "" {
		note = i18n.Pick(
			loc,
			fmt.Sprintf("%s @了你：%s", fromLabel, truncateHeadTail(reason, 48)),
			fmt.Sprintf("%s mentioned you: %s", fromLabel, truncateHeadTail(reason, 48)),
		)
	}

	// Attach reason to the sender's currently running turn so the finished message also carries `pingReason`.
	if fromID != "" {
		e.mu.Lock()
		if s := e.slots[slotKey{topicID: in.TopicID, agentID: fromID}]; s != nil && s.busy {
			s.pingReason = reason
		}
		e.mu.Unlock()
	}

	tp.NeedsReplyNote = note
	if len(e.ActiveAgents(in.TopicID)) == 0 {
		tp.Status = store.TopicNeedsReply
		tp.StatusNote = note
	}
	updated, err := e.store.UpdateTopic(ctx, tp)
	if err != nil {
		return PingHumanResult{}, err
	}
	e.publishTopicUpdated(updated)
	applog.Info("engine", "human.ping", "topic", applog.ShortID(in.TopicID), "agent", fromID, "reason", applog.Clip(reason, 120))
	return PingHumanResult{Topic: updated, Reason: reason}, nil
}

// QueueHandoff records an explicit handoff / parallel action on the sender's currently
// active public turn so it fires deterministically on turn completion regardless of
// trailing prose or segment splits (`$CLOWDER_BIN handoff`).
func (e *Engine) QueueHandoff(ctx context.Context, in QueueHandoffInput) (QueueHandoffResult, error) {
	tp, err := e.store.GetTopic(ctx, strings.TrimSpace(in.TopicID))
	if err != nil {
		return QueueHandoffResult{}, err
	}
	if tp.Archived {
		return QueueHandoffResult{}, errors.New("话题已归档，无法交接")
	}

	agents, err := e.listResolvedAgents(ctx)
	if err != nil {
		return QueueHandoffResult{}, err
	}
	fromID := resolveSingleAgent(in.FromAgentID, agents)
	if fromID == "" {
		return QueueHandoffResult{}, fmt.Errorf("unknown sender agent %q", in.FromAgentID)
	}

	var rawTargets []string
	for _, item := range in.Targets {
		for _, part := range strings.Split(item, ",") {
			if p := strings.TrimSpace(part); p != "" {
				rawTargets = append(rawTargets, p)
			}
		}
	}
	targets := resolveUniqueTargets(rawTargets, fromID, agents)
	if len(targets) == 0 {
		return QueueHandoffResult{}, errors.New("未找到可用的交接目标成员（不能交接给自己或离线成员）")
	}

	actionKind := "handoff"
	if in.Parallel || len(targets) > 1 {
		actionKind = "parallel"
	} else {
		targets = targets[:1]
	}

	thenNotify := strings.TrimSpace(in.ThenNotify)
	if actionKind == "parallel" {
		if thenNotify == "" || strings.EqualFold(thenNotify, "human") {
			thenNotify = "human"
		} else if id := resolveSingleAgent(thenNotify, agents); id != "" {
			thenNotify = id
		} else {
			return QueueHandoffResult{}, fmt.Errorf("unknown thenNotify target %q", in.ThenNotify)
		}
	} else if thenNotify != "" {
		if strings.EqualFold(thenNotify, "human") {
			thenNotify = ""
		} else if id := resolveSingleAgent(thenNotify, agents); id != "" {
			if id == targets[0] {
				return QueueHandoffResult{}, errors.New("单棒交接的 --then 不能指向目标成员自己")
			}
			thenNotify = id
		} else {
			return QueueHandoffResult{}, fmt.Errorf("unknown thenNotify target %q", in.ThenNotify)
		}
	}

	act := store.ActionIntent{
		Action:     actionKind,
		Targets:    targets,
		Goal:       strings.TrimSpace(in.Goal),
		Effort:     strings.TrimSpace(in.Effort),
		ThenNotify: thenNotify,
		Title:      strings.TrimSpace(in.Title),
	}

	e.mu.Lock()
	s := e.slots[slotKey{topicID: tp.ID, agentID: fromID}]
	if s == nil || !s.busy {
		hasRemote := len(e.remoteSlots[slotKey{topicID: tp.ID, agentID: fromID}]) > 0
		e.mu.Unlock()
		if hasRemote {
			inCopy := in
			inCopy.TopicID = tp.ID
			inCopy.FromAgentID = fromID
			if res, handled, rErr := e.tryQueueHandoffRemote(ctx, inCopy, fromID); handled {
				return res, rErr
			}
		}
		return QueueHandoffResult{}, errNotInActiveTurn
	}
	if s.activeChannel == store.ChannelDM {
		e.mu.Unlock()
		return QueueHandoffResult{}, errors.New("私聊（dm）回合不能直接触发公屏交接，请先通过 peer send 回复或回到主对话")
	}
	s.pendingAction = &act
	e.mu.Unlock()

	return QueueHandoffResult{
		FromAgentID: fromID,
		Action:      act,
	}, nil
}

// DismissNeedsReply clears an active `needs_reply` or `error` state back to `idle` (or `working` if busy).
func (e *Engine) DismissNeedsReply(ctx context.Context, topicID string) (store.Topic, error) {
	tp, err := e.store.GetTopic(ctx, topicID)
	if err != nil {
		return store.Topic{}, err
	}
	tp.NeedsReplyNote = ""
	if tp.Status == store.TopicNeedsReply || tp.Status == store.TopicError {
		if len(e.ActiveAgents(topicID)) > 0 {
			tp.Status = store.TopicWorking
		} else {
			tp.Status = store.TopicIdle
			tp.StatusNote = ""
		}
	}
	updated, err := e.store.UpdateTopic(ctx, tp)
	if err != nil {
		return store.Topic{}, err
	}
	e.publishTopicUpdated(updated)
	return updated, nil
}

// MarkTopicRead advances the human's read watermark without affecting `needs_reply` or sidebar sort order.
func (e *Engine) MarkTopicRead(ctx context.Context, topicID string, upToSeq int64) (store.Topic, error) {
	updated, err := e.store.MarkTopicRead(ctx, topicID, upToSeq)
	if err != nil {
		return store.Topic{}, err
	}
	e.publishTopicUpdated(updated)
	return updated, nil
}

// MarkTopicUnread marks a topic as unread without affecting `needs_reply` or sidebar sort order.
func (e *Engine) MarkTopicUnread(ctx context.Context, topicID string) (store.Topic, error) {
	updated, err := e.store.MarkTopicUnread(ctx, topicID)
	if err != nil {
		return store.Topic{}, err
	}
	e.publishTopicUpdated(updated)
	return updated, nil
}

// ResolveDecision handles a human clicking an option on an inline DecisionCard (Layer 1).
func (e *Engine) ResolveDecision(ctx context.Context, topicID, messageID, option, resolvedBy string) (store.Message, error) {
	option = strings.TrimSpace(option)
	if option == "" {
		return store.Message{}, errors.New("option is required")
	}
	msg, err := e.store.GetMessage(ctx, messageID)
	if err != nil {
		return store.Message{}, err
	}
	if msg.TopicID != topicID || msg.Decision == nil {
		return store.Message{}, store.ErrNotFound
	}
	if msg.Decision.Resolved != "" {
		return msg, nil
	}

	msg.Decision.Resolved = option
	msg.Decision.ResolvedBy = resolvedBy
	msg.Decision.ResolvedAt = time.Now().UTC()
	if err := e.store.UpdateMessage(ctx, msg); err != nil {
		return store.Message{}, err
	}
	e.broker.Publish(topicID, SSEEvent{Type: "message_done", Data: msg})

	// Reset DM budget and active needs_reply flag since human made a decision.
	if tp, err := e.store.GetTopic(ctx, topicID); err == nil {
		tp.DMCountUsed = 0
		tp.NeedsReplyNote = ""
		if tp.Archived {
			tp.Archived = false
			tp.ArchivedAt = nil
		}
		if msg.Seq > tp.LastReadSeq {
			tp.LastReadSeq = msg.Seq
		}
		if updated, uErr := e.store.UpdateTopic(ctx, tp); uErr == nil {
			e.publishTopicUpdated(updated)
		}
	}

	// Special handling for legacy "stop here" decision cards.
	if option == "先停在这里" {
		e.updateTopicStatus(topicID, store.TopicIdle, i18n.Pick(e.resolvedLocale(ctx), "已暂停自动接力", "Auto-handoff paused"))
		return msg, nil
	}

	// Record a concise human decision message and wake the waiting agent.
	resumeTarget := msg.Decision.ResumeAgentID
	if resumeTarget == "" {
		resumeTarget = msg.AgentID
	}
	confirmMsg, err := e.store.CreateMessage(ctx, store.Message{
		TopicID:    topicID,
		SenderType: store.SenderUser,
		SenderName: resolvedBy,
		Content:    fmt.Sprintf("已拍板：%s（针对「%s」）", option, msg.Decision.Question),
		Status:     store.StatusComplete,
	})
	if err != nil {
		return msg, nil
	}
	_, _ = e.store.MarkTopicRead(ctx, topicID, confirmMsg.Seq)
	e.broker.Publish(topicID, SSEEvent{Type: "message_created", Data: confirmMsg})

	if resumeTarget != "" {
		_ = e.dispatchTargets(topicID, []string{resumeTarget}, ModeExecute, confirmMsg, false, "用户已拍板，请按此决定继续推进", "", 0, "")
	} else {
		e.updateTopicStatus(topicID, store.TopicIdle, "")
	}
	return msg, nil
}

// interruptSlotForReplace cancels the currently running turn for (topicID, agentID)
// (local or draining remote) without resetting topic EndlessMode, clearing pending queue items,
// or setting "已手动停止", so a human replacement message runs immediately after unwind.

func (e *Engine) RetryAgent(ctx context.Context, topicID, agentID string) error {
	agentID = strings.TrimSpace(agentID)
	if agentID == "" {
		return errors.New("agentId is required")
	}
	if _, err := e.store.GetTopic(ctx, topicID); err != nil {
		return err
	}
	agent, err := e.store.GetResolvedAgent(ctx, agentID)
	if err != nil {
		return err
	}
	if e.isAgentActive(topicID, agent.ID) {
		return errors.New("该成员正在回复中")
	}
	msgs, err := e.store.ListMessages(ctx, topicID, 0)
	if err != nil {
		return err
	}
	var trigger store.Message
	for i := len(msgs) - 1; i >= 0; i-- {
		m := msgs[i]
		if m.Channel != store.ChannelPublic || m.Status == store.StatusError || m.Status == store.StatusStreaming {
			continue
		}
		if m.SenderType == store.SenderAgent && m.AgentID == agent.ID {
			continue
		}
		trigger = m
		break
	}
	return e.dispatchTargets(topicID, []string{agent.ID}, ModeExecute, trigger, false, "", "登录后重新执行", 0, "")
}

// ArchiveTopic stops any active agents in the topic, clears pending attention/pin/unread flags,
// and marks the topic as archived while preserving all messages, attachments, sessions, and search index.

func (e *Engine) SetTopicTitle(ctx context.Context, topicID, fromAgentID, rawTitle string) (store.Topic, bool, error) {
	tp, err := e.store.GetTopic(ctx, topicID)
	if err != nil {
		return store.Topic{}, false, err
	}
	if tp.Archived {
		return store.Topic{}, false, errors.New("话题已归档，无法修改标题")
	}
	nextTitle := sanitizeTopicTitle(rawTitle)
	if nextTitle == "" {
		return store.Topic{}, false, errors.New("标题不能为空或占位文本")
	}
	if strings.TrimSpace(fromAgentID) != "" {
		if e.isAgentInActiveDMTurn(topicID, fromAgentID) {
			return tp, false, errors.New("私聊（dm）回合不能修改话题标题")
		}
		if tp.TitleSource == store.TitleSourceManual {
			return tp, false, nil
		}
		if tp.Title == nextTitle && tp.TitleSource == store.TitleSourceAgent {
			return tp, false, nil
		}
		tp.Title = nextTitle
		tp.TitleSource = store.TitleSourceAgent
	} else {
		tp.Title = nextTitle
		tp.TitleSource = store.TitleSourceManual
	}
	updated, err := e.store.UpdateTopic(ctx, tp)
	if err != nil {
		return store.Topic{}, false, err
	}
	e.publishTopicUpdated(updated)
	return updated, true, nil
}

// SetTopicEndlessGoal writes the topic's endless-mode goal. When fromAgentID != "",
// the goal can only be drafted once while empty (and only by the topic lead when set),
// remaining read-only for all agents afterwards.
func (e *Engine) SetTopicEndlessGoal(ctx context.Context, topicID, fromAgentID, rawGoal string) (store.Topic, bool, error) {
	tp, err := e.store.GetTopic(ctx, topicID)
	if err != nil {
		return store.Topic{}, false, err
	}
	if tp.Archived {
		return store.Topic{}, false, errors.New("话题已归档，无法设定目标")
	}
	if !tp.EndlessMode {
		return store.Topic{}, false, errors.New("当前话题未开启无穷模式")
	}
	nextGoal := sanitizeEndlessGoal(rawGoal)
	if nextGoal == "" {
		return store.Topic{}, false, errors.New("目标内容不能为空")
	}
	agentID := strings.TrimSpace(fromAgentID)
	if agentID != "" {
		if e.isAgentInActiveDMTurn(topicID, agentID) {
			return tp, false, errors.New("私聊（dm）回合不能设定无穷模式目标")
		}
		if strings.TrimSpace(tp.EndlessGoal) != "" || strings.TrimSpace(tp.EndlessGoalSource) != "" {
			return tp, false, nil
		}
		if strings.TrimSpace(tp.LeadAgentID) != "" && agentID != strings.TrimSpace(tp.LeadAgentID) {
			return tp, false, errors.New("仅本话题统筹成员可首次起草无穷模式目标")
		}
		updated, ok, err := e.store.SetTopicEndlessGoalIfEmpty(ctx, topicID, nextGoal, store.EndlessGoalSourceAgent)
		if err != nil {
			return store.Topic{}, false, err
		}
		if !ok {
			latest, gErr := e.store.GetTopic(ctx, topicID)
			if gErr == nil {
				return latest, false, nil
			}
			return tp, false, nil
		}
		e.publishTopicUpdated(updated)
		return updated, true, nil
	}
	tp.EndlessGoal = nextGoal
	tp.EndlessGoalSource = store.EndlessGoalSourceManual
	updated, err := e.store.UpdateTopic(ctx, tp)
	if err != nil {
		return store.Topic{}, false, err
	}
	e.publishTopicUpdated(updated)
	return updated, true, nil
}

func sanitizeEndlessGoal(raw string) string {
	s := strings.ReplaceAll(raw, "\r\n", "\n")
	s = strings.TrimSpace(s)
	if s == "" {
		return ""
	}
	const maxRunes = 2000
	runes := []rune(s)
	if len(runes) > maxRunes {
		s = strings.TrimSpace(string(runes[:maxRunes]))
	}
	return s
}

func (e *Engine) maybeApplyAgentTopicTitle(topicID, rawTitle string) {
	_, _, _ = e.SetTopicTitle(context.Background(), topicID, "agent", rawTitle)
}

func sanitizeTopicTitle(raw string) string {
	var line string
	for _, part := range strings.Split(strings.ReplaceAll(raw, "\r\n", "\n"), "\n") {
		p := strings.TrimSpace(part)
		if p != "" {
			line = p
			break
		}
	}
	line = strings.Join(strings.Fields(line), " ")
	line = strings.TrimSpace(strings.Trim(line, "#*`\"'"))
	for _, pair := range [][2]string{{"「", "」"}, {"《", "》"}, {"【", "】"}} {
		if strings.HasPrefix(line, pair[0]) && strings.HasSuffix(line, pair[1]) {
			line = strings.TrimSpace(strings.TrimSuffix(strings.TrimPrefix(line, pair[0]), pair[1]))
		}
	}
	if isPlaceholderTitle(line) {
		return ""
	}
	runes := []rune(line)
	if len(runes) > 36 {
		return string(runes[:36]) + "…"
	}
	return line
}

func deriveTitle(content string, attachments []store.Attachment) string {
	return deriveTitleForLocale(content, attachments, i18n.LocaleZhCN)
}

func deriveTitleForLocale(content string, attachments []store.Attachment, loc i18n.Locale) string {
	line := strings.TrimSpace(strings.Split(content, "\n")[0])
	runes := []rune(line)
	if len(runes) > 28 {
		return string(runes[:28]) + "…"
	}
	if len(runes) > 0 {
		return line
	}
	if len(attachments) > 0 {
		first := attachments[0]
		prefix := i18n.Pick(loc, "文件", "File")
		if first.IsImage {
			prefix = i18n.Pick(loc, "图片", "Image")
		}
		base := strings.TrimSpace(first.Name)
		if base == "" {
			base = prefix
		}
		title := prefix + " · " + base
		if len(attachments) > 1 {
			if i18n.IsEnglish(loc) {
				title = fmt.Sprintf("%s +%d", title, len(attachments)-1)
			} else {
				title = fmt.Sprintf("%s 等 %d 个", title, len(attachments))
			}
		}
		tr := []rune(title)
		if len(tr) > 28 {
			return string(tr[:28]) + "…"
		}
		return title
	}
	return i18n.Pick(loc, "新话题", "New Topic")
}
