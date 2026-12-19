package engine

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"sync"

	"github.com/meow-club/clowder-ai-air/internal/i18n"
	"github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

type DeliveryMode string

const (
	DeliveryAuto      DeliveryMode = "auto"
	DeliveryQueue     DeliveryMode = "queue"
	DeliverySteer     DeliveryMode = "steer"
	DeliveryInterrupt DeliveryMode = "interrupt"
)

func normalizeDeliveryMode(m DeliveryMode) DeliveryMode {
	switch DeliveryMode(strings.ToLower(strings.TrimSpace(string(m)))) {
	case DeliveryQueue:
		return DeliveryQueue
	case DeliverySteer:
		return DeliverySteer
	case DeliveryInterrupt:
		return DeliveryInterrupt
	default:
		return DeliveryAuto
	}
}

type QueueEntryView struct {
	store.QueueEntry
	CanRecall bool `json:"canRecall"`
}

type TopicQueueSnapshot struct {
	TopicID          string           `json:"topicId"`
	Revision         int64            `json:"revision"`
	Paused           bool             `json:"paused"`
	PauseReason      string           `json:"pauseReason,omitempty"`
	Items            []QueueEntryView `json:"items"`
	ActiveAgentIDs   []string         `json:"activeAgentIds"`
	SteerableAgents  map[string]bool  `json:"steerableAgents,omitempty"`
}

type DispatchTargetMode string

const (
	DispatchModeNow       DispatchTargetMode = "now"
	DispatchModeSteer     DispatchTargetMode = "steer"
	DispatchModeInterrupt DispatchTargetMode = "interrupt"
	DispatchModeKeep      DispatchTargetMode = "keep"
)

type DispatchTargetAction struct {
	AgentID string             `json:"agentId"`
	Mode    DispatchTargetMode `json:"mode"`
}

type DispatchQueueInput struct {
	Targets []DispatchTargetAction `json:"targets"`
}

type DispatchQueueResult struct {
	Queue          TopicQueueSnapshot `json:"queue"`
	Message        *store.Message     `json:"message,omitempty"`
	SteeredIDs     []string           `json:"steeredAgentIds,omitempty"`
	InterruptedIDs []string           `json:"interruptedAgentIds,omitempty"`
	StartedIDs     []string           `json:"startedAgentIds,omitempty"`
	SkippedIDs     []string           `json:"skippedAgentIds,omitempty"`
}

type RecalledDraft struct {
	Content     string             `json:"content"`
	Attachments []store.Attachment `json:"attachments,omitempty"`
}

type DeleteQueueResult struct {
	Queue    TopicQueueSnapshot `json:"queue"`
	Recalled *RecalledDraft     `json:"recalled,omitempty"`
}

func (e *Engine) topicDrainLock(topicID string) *sync.Mutex {
	e.topicDrainMu.Lock()
	defer e.topicDrainMu.Unlock()
	if e.topicDrainLocks == nil {
		e.topicDrainLocks = map[string]*sync.Mutex{}
	}
	m := e.topicDrainLocks[topicID]
	if m == nil {
		m = &sync.Mutex{}
		e.topicDrainLocks[topicID] = m
	}
	return m
}

func (e *Engine) buildQueueSnapshot(ctx context.Context, topicID string) (TopicQueueSnapshot, error) {
	qs, err := e.store.GetTopicQueueState(ctx, topicID)
	if err != nil {
		return TopicQueueSnapshot{}, err
	}
	items := make([]QueueEntryView, 0, len(qs.Items))
	for _, it := range qs.Items {
		items = append(items, QueueEntryView{
			QueueEntry: it,
			CanRecall:  it.CanRecall(),
		})
	}
	agents, _ := e.listResolvedAgents(ctx)
	steerable := make(map[string]bool, len(agents))
	for _, a := range agents {
		steerable[a.ID] = runtime.AdapterSupportsSteer(a.Adapter)
	}
	active := e.ActiveAgents(topicID)
	if active == nil {
		active = []string{}
	}
	return TopicQueueSnapshot{
		TopicID:         qs.TopicID,
		Revision:        qs.Revision,
		Paused:          qs.Paused,
		PauseReason:     qs.PauseReason,
		Items:           items,
		ActiveAgentIDs:  active,
		SteerableAgents: steerable,
	}, nil
}

func (e *Engine) publishQueueUpdated(topicID string) {
	snap, err := e.buildQueueSnapshot(context.Background(), topicID)
	if err != nil {
		return
	}
	e.broker.Publish(topicID, SSEEvent{Type: "queue_updated", Data: snap})
}

func (e *Engine) GetTopicQueue(ctx context.Context, topicID string) (TopicQueueSnapshot, error) {
	return e.buildQueueSnapshot(ctx, topicID)
}

func (e *Engine) ReorderTopicQueue(ctx context.Context, topicID string, expectedRevision int64, orderedIDs []string) (TopicQueueSnapshot, error) {
	if _, err := e.store.ReorderTopicQueue(ctx, topicID, expectedRevision, orderedIDs); err != nil {
		return TopicQueueSnapshot{}, err
	}
	e.publishQueueUpdated(topicID)
	go e.tryDrainTopic(topicID)
	return e.buildQueueSnapshot(ctx, topicID)
}

func (e *Engine) DeleteTopicQueueEntry(ctx context.Context, topicID, entryID string, recall bool) (DeleteQueueResult, error) {
	mu := e.topicDrainLock(topicID)
	mu.Lock()
	entry, _, err := e.store.DeleteQueueEntry(ctx, topicID, entryID)
	mu.Unlock()
	if err != nil {
		return DeleteQueueResult{}, err
	}
	var recalled *RecalledDraft
	if recall && entry.CanRecall() {
		recalled = &RecalledDraft{
			Content:     entry.Content,
			Attachments: entry.Attachments,
		}
	}
	e.publishQueueUpdated(topicID)
	go e.tryDrainTopic(topicID)
	snap, err := e.buildQueueSnapshot(ctx, topicID)
	if err != nil {
		return DeleteQueueResult{}, err
	}
	return DeleteQueueResult{
		Queue:    snap,
		Recalled: recalled,
	}, nil
}

func (e *Engine) ClearTopicQueue(ctx context.Context, topicID string) (TopicQueueSnapshot, error) {
	mu := e.topicDrainLock(topicID)
	mu.Lock()
	_, _, err := e.store.ClearTopicQueue(ctx, topicID)
	mu.Unlock()
	if err != nil {
		return TopicQueueSnapshot{}, err
	}
	// If queue was paused and is now empty, clear pause state so future entries behave cleanly.
	_, _ = e.store.SetTopicQueuePaused(ctx, topicID, false, "")
	e.publishQueueUpdated(topicID)
	return e.buildQueueSnapshot(ctx, topicID)
}

func (e *Engine) SetTopicQueuePaused(ctx context.Context, topicID string, paused bool, reason string) (TopicQueueSnapshot, error) {
	if _, err := e.store.SetTopicQueuePaused(ctx, topicID, paused, reason); err != nil {
		return TopicQueueSnapshot{}, err
	}
	e.publishQueueUpdated(topicID)
	if !paused {
		go e.tryDrainTopic(topicID)
	}
	return e.buildQueueSnapshot(ctx, topicID)
}

// PausePendingQueuesOnStartup marks every topic with leftover pending queue items as paused
// after a non-handover restart so queued tasks wait for explicit human confirmation.
func (e *Engine) PausePendingQueuesOnStartup(ctx context.Context) []string {
	ids, err := e.store.PausePendingQueuesOnCrash(ctx, "上次服务重启，已自动暂停未执行排队，点击继续恢复")
	if err != nil || len(ids) == 0 {
		return nil
	}
	for _, id := range ids {
		e.publishQueueUpdated(id)
	}
	return ids
}

// ResumePersistedQueues triggers draining for all unpaused topics with pending queue entries
// (called after a clean hot handover).
func (e *Engine) ResumePersistedQueues(ctx context.Context) {
	ids, err := e.store.ListTopicsWithActivePendingQueue(ctx)
	if err != nil {
		return
	}
	for _, id := range ids {
		go e.tryDrainTopic(id)
	}
}

// enqueuePersistentEntry persists a queue entry to SQLite, broadcasts queue_updated,
// and triggers topic draining if not paused.
func (e *Engine) enqueuePersistentEntry(ctx context.Context, entry store.QueueEntry) (store.QueueEntry, error) {
	created, _, err := e.store.EnqueueTopicEntry(ctx, entry)
	if err != nil {
		return store.QueueEntry{}, err
	}
	e.publishQueueUpdated(entry.TopicID)
	go e.tryDrainTopic(entry.TopicID)
	return created, nil
}

// materializeQueueMessage turns a deferred user queue entry into a real public message
// in the messages table the first time any of its targets actually begins execution.
func (e *Engine) materializeQueueMessage(ctx context.Context, entry store.QueueEntry) (store.Message, error) {
	if entry.SourceMessageID != "" {
		msg, err := e.store.GetMessage(ctx, entry.SourceMessageID)
		if err == nil {
			return msg, nil
		}
	}
	senderType := store.SenderUser
	switch entry.SourceType {
	case store.QueueSourceEvent:
		senderType = store.SenderEvent
	case store.QueueSourceSchedule:
		senderType = store.SenderSchedule
	case store.QueueSourceSystem:
		senderType = store.SenderSystem
	}
	msg, err := e.store.CreateMessage(ctx, store.Message{
		TopicID:     entry.TopicID,
		SenderType:  senderType,
		SenderName:  strings.TrimSpace(entry.SenderName),
		Content:     entry.Content,
		Attachments: entry.Attachments,
		RoutingNote: entry.RoutingNote,
		Status:      store.StatusComplete,
		HopDepth:    entry.HopDepth,
	})
	if err != nil {
		return store.Message{}, err
	}

	if senderType == store.SenderUser {
		e.resetSpawnQuota(entry.TopicID)
		if tp, tErr := e.store.GetTopic(ctx, entry.TopicID); tErr == nil {
			tp.DMCountUsed = 0
			tp.NeedsReplyNote = ""
			if tp.Archived {
				tp.Archived = false
				tp.ArchivedAt = nil
			}
			if msg.Seq > tp.LastReadSeq {
				tp.LastReadSeq = msg.Seq
			}
			if tp.Status == store.TopicNeedsReply || tp.Status == store.TopicError {
				tp.Status = store.TopicIdle
				tp.StatusNote = ""
			}
			if tp.TitleSource != store.TitleSourceManual && isPlaceholderTitle(tp.Title) {
				tp.Title = deriveTitleForLocale(entry.Content, entry.Attachments, e.resolvedLocale(ctx))
				tp.TitleSource = store.TitleSourceAuto
			}
			if updated, uErr := e.store.UpdateTopic(ctx, tp); uErr == nil {
				e.publishTopicUpdated(updated)
			}
		}
		e.CancelEndlessTimer(entry.TopicID)
	}
	e.broker.Publish(entry.TopicID, SSEEvent{Type: "message_created", Data: msg})
	return msg, nil
}

// DispatchTopicQueueEntry performs immediate per-target dispatch (steer or interrupt/start)
// for one queued entry without disturbing unrelated agents or other queued items.
func (e *Engine) DispatchTopicQueueEntry(ctx context.Context, topicID, entryID string, in DispatchQueueInput) (DispatchQueueResult, error) {
	if len(in.Targets) == 0 {
		return DispatchQueueResult{}, errors.New("at least one target action is required")
	}

	mu := e.topicDrainLock(topicID)
	mu.Lock()
	defer mu.Unlock()

	entry, err := e.store.GetQueueEntry(ctx, topicID, entryID)
	if err != nil {
		return DispatchQueueResult{}, err
	}
	agents, err := e.listResolvedAgents(ctx)
	if err != nil {
		return DispatchQueueResult{}, err
	}
	agentMap := make(map[string]store.Agent, len(agents))
	for _, a := range agents {
		agentMap[a.ID] = a
	}

	var actionTargets []DispatchTargetAction
	for _, act := range in.Targets {
		id := strings.TrimSpace(act.AgentID)
		if id == "" || act.Mode == DispatchModeKeep {
			continue
		}
		if _, ok := agentMap[id]; !ok {
			return DispatchQueueResult{}, fmt.Errorf("unknown agent %q", id)
		}
		if act.Mode != DispatchModeNow && act.Mode != DispatchModeSteer && act.Mode != DispatchModeInterrupt {
			return DispatchQueueResult{}, fmt.Errorf("invalid dispatch mode %q", act.Mode)
		}
		actionTargets = append(actionTargets, DispatchTargetAction{AgentID: id, Mode: act.Mode})
	}
	if len(actionTargets) == 0 {
		snap, sErr := e.buildQueueSnapshot(ctx, topicID)
		return DispatchQueueResult{Queue: snap}, sErr
	}

	// Defer message materialization until at least one target is actually ready to accept
	// (or for immediate interrupt/start) so an all-skipped steer never leaves an orphan message.
	var triggerMsg store.Message
	materialized := false
	ensureMaterialized := func() (store.Message, error) {
		if materialized {
			return triggerMsg, nil
		}
		m, mErr := e.materializeQueueMessage(ctx, entry)
		if mErr != nil {
			return store.Message{}, mErr
		}
		triggerMsg = m
		materialized = true
		return triggerMsg, nil
	}

	senderLabel := strings.TrimSpace(entry.SenderName)
	if senderLabel == "" {
		senderLabel = "用户"
	}
	loc := e.resolvedLocale(ctx)
	refTopics := e.resolveReferencedTopicHints(ctx, topicID, entry.Content)
	steerPayload, rtAttachments, steerMeta := buildSteerArgsForLocale(senderLabel, entry.Content, entry.Attachments, loc, refTopics...)

	var steeredIDs, interruptedIDs, startedIDs, skippedIDs, consumedIDs []string
	for _, act := range actionTargets {
		busy := e.isAgentActive(topicID, act.AgentID)
		switch act.Mode {
		case DispatchModeNow:
			if busy {
				if ok, _ := e.trySteerActive(topicID, act.AgentID, steerPayload, "", steerMeta, rtAttachments...); ok {
					msg, mErr := ensureMaterialized()
					if mErr != nil {
						return DispatchQueueResult{}, mErr
					}
					_ = e.store.MarkMessagesSeen(ctx, topicID, act.AgentID, []string{msg.ID})
					e.commitSteerSegment(topicID, act.AgentID, msg.ID)
					steeredIDs = append(steeredIDs, act.AgentID)
					consumedIDs = append(consumedIDs, act.AgentID)
					continue
				}
			}
			msg, mErr := ensureMaterialized()
			if mErr != nil {
				return DispatchQueueResult{}, mErr
			}
			if busy {
				if e.interruptSlotForReplace(topicID, act.AgentID) {
					interruptedIDs = append(interruptedIDs, act.AgentID)
				}
			} else {
				startedIDs = append(startedIDs, act.AgentID)
			}
			effortOv, returnTo := handoffMetaFromTrigger(entry.SourceType, msg, act.AgentID)
			if err := e.enqueue(queuedTask{
				topicID:         topicID,
				agentID:         act.AgentID,
				trigger:         msg,
				critique:        entry.Critique,
				handoffGoal:     entry.HandoffGoal,
				effortOverride:  effortOv,
				returnToAgentID: returnTo,
				routingNote:     entry.RoutingNote,
				hopDepth:        entry.HopDepth,
				prioritize:      true,
			}); err == nil {
				consumedIDs = append(consumedIDs, act.AgentID)
			}
		case DispatchModeSteer:
			if busy {
				// Probe live handle directly rather than short-circuiting on static adapter table,
				// so mock runners and plugin adapters that implement Steer work seamlessly.
				if ok, _ := e.trySteerActive(topicID, act.AgentID, steerPayload, "", steerMeta, rtAttachments...); ok {
					msg, mErr := ensureMaterialized()
					if mErr != nil {
						return DispatchQueueResult{}, mErr
					}
					_ = e.store.MarkMessagesSeen(ctx, topicID, act.AgentID, []string{msg.ID})
					e.commitSteerSegment(topicID, act.AgentID, msg.ID)
					steeredIDs = append(steeredIDs, act.AgentID)
					consumedIDs = append(consumedIDs, act.AgentID)
					continue
				}
				skippedIDs = append(skippedIDs, act.AgentID)
			} else {
				msg, mErr := ensureMaterialized()
				if mErr != nil {
					return DispatchQueueResult{}, mErr
				}
				effortOv, returnTo := handoffMetaFromTrigger(entry.SourceType, msg, act.AgentID)
				if err := e.enqueue(queuedTask{
					topicID:         topicID,
					agentID:         act.AgentID,
					trigger:         msg,
					critique:        entry.Critique,
					handoffGoal:     entry.HandoffGoal,
					effortOverride:  effortOv,
					returnToAgentID: returnTo,
					routingNote:     entry.RoutingNote,
					hopDepth:        entry.HopDepth,
					prioritize:      true,
				}); err == nil {
					startedIDs = append(startedIDs, act.AgentID)
					consumedIDs = append(consumedIDs, act.AgentID)
				}
			}
		case DispatchModeInterrupt:
			msg, mErr := ensureMaterialized()
			if mErr != nil {
				return DispatchQueueResult{}, mErr
			}
			if busy {
				if e.interruptSlotForReplace(topicID, act.AgentID) {
					interruptedIDs = append(interruptedIDs, act.AgentID)
				}
			} else {
				startedIDs = append(startedIDs, act.AgentID)
			}
			effortOv, returnTo := handoffMetaFromTrigger(entry.SourceType, msg, act.AgentID)
			if err := e.enqueue(queuedTask{
				topicID:         topicID,
				agentID:         act.AgentID,
				trigger:         msg,
				critique:        entry.Critique,
				handoffGoal:     entry.HandoffGoal,
				effortOverride:  effortOv,
				returnToAgentID: returnTo,
				routingNote:     entry.RoutingNote,
				hopDepth:        entry.HopDepth,
				prioritize:      true,
			}); err == nil {
				consumedIDs = append(consumedIDs, act.AgentID)
			}
		}
	}

	if len(consumedIDs) > 0 {
		if _, _, _, err := e.store.ClaimQueueEntryTargets(ctx, topicID, entry.ID, consumedIDs, triggerMsg.ID); err != nil && !errors.Is(err, store.ErrNotFound) {
			return DispatchQueueResult{}, err
		}
		if len(interruptedIDs) > 0 || len(startedIDs) > 0 {
			working := append(append([]string{}, interruptedIDs...), startedIDs...)
			e.updateTopicStatus(topicID, store.TopicWorking, fmt.Sprintf("%s 干活中", strings.Join(working, "、")))
		}
		formatNames := func(ids []string) string {
			names := make([]string, 0, len(ids))
			for _, id := range ids {
				if a, ok := agentMap[id]; ok && a.DisplayName != "" {
					names = append(names, a.DisplayName)
				} else {
					names = append(names, id)
				}
			}
			return strings.Join(names, "、")
		}
		var parts []string
		if len(steeredIDs) > 0 {
			parts = append(parts, fmt.Sprintf("已实时引导 %s", formatNames(steeredIDs)))
		}
		if len(interruptedIDs) > 0 {
			parts = append(parts, fmt.Sprintf("已打断 %s 并立即执行", formatNames(interruptedIDs)))
		}
		if len(startedIDs) > 0 {
			parts = append(parts, fmt.Sprintf("已立即启动 %s", formatNames(startedIDs)))
		}
		if len(parts) > 0 {
			triggerMsg.RoutingNote = strings.Join(parts, "；")
			_ = e.store.UpdateMessage(context.Background(), triggerMsg)
			e.broker.Publish(topicID, SSEEvent{Type: "message_done", Data: triggerMsg})
		}
	}

	e.publishQueueUpdated(topicID)
	snap, err := e.buildQueueSnapshot(ctx, topicID)
	if err != nil {
		return DispatchQueueResult{}, err
	}
	var msgPtr *store.Message
	if materialized {
		msgPtr = &triggerMsg
	}
	return DispatchQueueResult{
		Queue:          snap,
		Message:        msgPtr,
		SteeredIDs:     steeredIDs,
		InterruptedIDs: interruptedIDs,
		StartedIDs:     startedIDs,
		SkippedIDs:     skippedIDs,
	}, nil
}

// tryDrainTopic scans persisted queue_entries for topicID in canonical order and launches
// any target agent that is currently idle and not blocked by an earlier entry for the same agent.
func (e *Engine) tryDrainTopic(topicID string) {
	if topicID == "" {
		return
	}
	e.mu.Lock()
	stopping := e.shuttingDown || e.draining
	e.mu.Unlock()
	if stopping {
		return
	}

	mu := e.topicDrainLock(topicID)
	mu.Lock()
	defer mu.Unlock()

	ctx := context.Background()
	qs, err := e.store.GetTopicQueueState(ctx, topicID)
	if err != nil || qs.Paused || len(qs.Items) == 0 {
		return
	}

	blocked := make(map[string]bool)
	for _, id := range e.ActiveAgents(topicID) {
		blocked[id] = true
	}

	changed := false
	for _, item := range qs.Items {
		if len(item.PendingTargets) == 0 {
			_, _, _ = e.store.DeleteQueueEntry(ctx, topicID, item.ID)
			changed = true
			continue
		}
		var ready []string
		var stillWaiting []string
		for _, agentID := range item.PendingTargets {
			if blocked[agentID] {
				stillWaiting = append(stillWaiting, agentID)
			} else {
				ready = append(ready, agentID)
			}
		}
		// Earlier entries always block later entries targeting the same agent.
		for _, agentID := range stillWaiting {
			blocked[agentID] = true
		}
		if len(ready) == 0 {
			continue
		}

		// For sequential execute mode with multiple targets, drain strictly one target at a time
		// in order, keeping remaining targets queued until the earlier one completes.
		if RoutingMode(item.Mode) == ModeExecute && len(item.PendingTargets) > 1 {
			if blocked[item.PendingTargets[0]] {
				for _, id := range item.PendingTargets {
					blocked[id] = true
				}
				continue
			}
			ready = []string{item.PendingTargets[0]}
			for _, id := range item.PendingTargets[1:] {
				blocked[id] = true
			}
		}

		triggerMsg, mErr := e.materializeQueueMessage(ctx, item)
		if mErr != nil {
			continue
		}
		if _, _, _, cErr := e.store.ClaimQueueEntryTargets(ctx, topicID, item.ID, ready, triggerMsg.ID); cErr != nil {
			continue
		}
		changed = true
		for _, id := range ready {
			blocked[id] = true
		}
		e.updateTopicStatus(topicID, store.TopicWorking, fmt.Sprintf("%s 干活中", strings.Join(ready, "、")))
		for _, agentID := range ready {
			effortOv, returnTo := handoffMetaFromTrigger(item.SourceType, triggerMsg, agentID)
			_ = e.enqueue(queuedTask{
				topicID:         topicID,
				agentID:         agentID,
				trigger:         triggerMsg,
				critique:        item.Critique,
				handoffGoal:     item.HandoffGoal,
				effortOverride:  effortOv,
				returnToAgentID: returnTo,
				routingNote:     item.RoutingNote,
				hopDepth:        item.HopDepth,
			})
		}
	}

	if changed {
		e.publishQueueUpdated(topicID)
	}
}

func handoffMetaFromTrigger(sourceType store.QueueSourceType, trigger store.Message, targetAgentID string) (effortOverride, returnTo string) {
	if sourceType != store.QueueSourceHandoff || trigger.Action == nil {
		return "", ""
	}
	effortOverride = strings.TrimSpace(trigger.Action.Effort)
	if trigger.Action.Action == "handoff" && len(trigger.Action.Targets) == 1 && trigger.Action.Targets[0] == targetAgentID {
		if tn := strings.TrimSpace(trigger.Action.ThenNotify); tn != "" && !strings.EqualFold(tn, "human") && tn != targetAgentID {
			returnTo = tn
		}
	}
	return effortOverride, returnTo
}

func buildSteerArgs(senderLabel, content string, attachments []store.Attachment, referencedTopics ...ReferencedTopicHint) (string, []runtime.Attachment, *steerContext) {
	return buildSteerArgsForLocale(senderLabel, content, attachments, i18n.LocaleZhCN, referencedTopics...)
}

func buildSteerArgsForLocale(senderLabel, content string, attachments []store.Attachment, loc i18n.Locale, referencedTopics ...ReferencedTopicHint) (string, []runtime.Attachment, *steerContext) {
	var steerBuilder strings.Builder
	if i18n.IsEnglish(loc) {
		fmt.Fprintf(&steerBuilder, "[Mid-turn update · from %s]", senderLabel)
	} else {
		fmt.Fprintf(&steerBuilder, "[人类中途补充 · 来自 %s]", senderLabel)
	}
	if content != "" {
		fmt.Fprintf(&steerBuilder, "\n%s", content)
	}
	if attBlock := formatAttachmentBlockForLocale(attachments, loc); attBlock != "" {
		fmt.Fprintf(&steerBuilder, "\n\n%s", attBlock)
	}
	if refBlock := formatReferencedTopicsBlockForLocale(referencedTopics, loc); refBlock != "" {
		fmt.Fprintf(&steerBuilder, "\n\n%s", refBlock)
	}
	rtAttachments := toRuntimeAttachments(attachments)
	if _, refImgs := extractReferencedLocalPaths(content, "", nil, rtAttachments); len(refImgs) > 0 {
		rtAttachments = append(rtAttachments, refImgs...)
	}
	return steerBuilder.String(), rtAttachments, &steerContext{
		senderName: senderLabel,
		preview:    summarizeSteerPreview(content, attachments),
	}
}

// CancelRunningKeepQueue stops currently running agent slot(s) in the topic without deleting
// persisted queue_entries. If no other agents remain active and queued items exist, the topic
// queue is automatically paused so subsequent items do not immediately auto-fire until resumed.
func (e *Engine) CancelRunningKeepQueue(topicID, agentID string) {
	e.cancelTopic(topicID, agentID, true)
}
