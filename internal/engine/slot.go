package engine

import (
	"context"
	"errors"
	"fmt"
	"sort"
	"strings"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/applog"
	"github.com/meow-club/clowder-ai-air/internal/i18n"
	"github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

type slotKey struct {
	topicID string
	agentID string
}

type queuedTask struct {
	topicID             string
	agentID             string
	trigger             store.Message
	critique            bool
	handoffGoal         string
	effortOverride      string
	parallel            *parallelGroup
	returnToAgentID     string
	routingNote         string
	hopDepth            int
	replyChannel        store.MessageChannel
	replyToAgentID      string
	replyToTopicID      string
	replyToTopicTitle   string
	endlessRound        int
	endlessFreshSession bool
	prioritize          bool
	done                chan store.MessageStatus
}

type parallelGroup struct {
	topicID, thenNotify               string
	hopDepth                          int
	targets                           []string
	outcomes                          map[string]store.MessageStatus
	stopEpoch                         uint64
	suppressReturn, voided, finalized bool
}

func (e *Engine) finishLocked(t queuedTask, status store.MessageStatus, suppress bool) {
	if g := t.parallel; g != nil && !g.voided && !g.finalized {
		g.suppressReturn = g.suppressReturn || suppress
		g.outcomes[t.agentID] = status
		e.finalizeParallelLocked(g)
	}
	if t.done == nil {
		return
	}
	select {
	case t.done <- status:
	default:
	}
}

func formatParallelSummary(targets []string, statuses []store.MessageStatus) string {
	parts := make([]string, 0, len(targets))
	for i, id := range targets {
		label := "失败"
		if i < len(statuses) {
			switch statuses[i] {
			case store.StatusComplete:
				label = "成功"
			case store.StatusInterrupted:
				label = "取消"
			}
		}
		parts = append(parts, "@"+id+" "+label)
	}
	return "并行结果：" + strings.Join(parts, "；")
}

type agentSlot struct {
	queue            []queuedTask
	active           context.CancelFunc
	handle           runtime.RunHandle
	handleReady      chan struct{}
	activeChannel    store.MessageChannel
	activeMsgID      string
	activeSeg        *runSegment
	activeParallel   *parallelGroup
	activeReturnTo   string
	dmSentTargets    map[slotKey]bool
	pingReason       string
	pendingAction    *store.ActionIntent
	proposedApproval bool
	cancelReason     string
	cancelTopicNote  string
	startedAt        time.Time
	lastEventAt      time.Time
	lastActivity     string
	recentTools      []string
	recentPaths      []string
	liveTail         string
	hopDepth         int
	busy             bool
}

// Engine is the single orchestrator for ADR 003 (explicit actions + deterministic local fallback),
// per-(topic, agent) slot scheduling, mid-turn Steer & peer DM delivery,
// 4-state topic transitions, and SSE broadcast.
// TurnAccountBinding describes the account credentials and provenance resolved for one agent turn.

func (e *Engine) isAgentActive(topicID, agentID string) bool {
	e.mu.Lock()
	defer e.mu.Unlock()
	key := slotKey{topicID: topicID, agentID: agentID}
	if s := e.slots[key]; s != nil && s.busy {
		return true
	}
	return len(e.remoteSlots[key]) > 0
}

type steerContext struct {
	senderName string
	preview    string
}

func summarizeSteerPreview(content string, attachments []store.Attachment) string {
	collapsed := strings.Join(strings.Fields(strings.TrimSpace(content)), " ")
	if collapsed != "" {
		runes := []rune(collapsed)
		if len(runes) > 84 {
			return string(runes[:83]) + "…"
		}
		return collapsed
	}
	if len(attachments) > 0 {
		return fmt.Sprintf("[%d 个附件]", len(attachments))
	}
	return ""
}

// trySteerActive attempts a live mid-turn Steer() on an active agent run (local or
// draining remotely in a predecessor instance) without holding e.mu across I/O.
// On success, it marks ONLY the steered message ID as seen so concurrent peer messages are never skipped.
func (e *Engine) trySteerActive(topicID, agentID, steerText, seenMsgID string, steerMeta *steerContext, attachments ...runtime.Attachment) (bool, error) {
	if e.hasRemoteSlot(topicID, agentID) {
		return e.trySteerRemote(topicID, agentID, steerText, seenMsgID, steerMeta, attachments...)
	}
	return e.trySteerLocal(topicID, agentID, steerText, seenMsgID, steerMeta, attachments...)
}

func (e *Engine) trySteerLocal(topicID, agentID, steerText, seenMsgID string, steerMeta *steerContext, attachments ...runtime.Attachment) (bool, error) {
	key := slotKey{topicID: topicID, agentID: agentID}
	e.mu.Lock()
	if e.shuttingDown {
		e.mu.Unlock()
		return false, errors.New("engine is shutting down")
	}
	s := e.slots[key]
	var h runtime.RunHandle
	var seg *runSegment
	var readyCh <-chan struct{}
	if s != nil && s.busy {
		h = s.handle
		seg = s.activeSeg
		readyCh = s.handleReady
	}
	e.mu.Unlock()

	if h == nil && readyCh != nil {
		waitTimer := time.NewTimer(3 * time.Second)
		select {
		case <-readyCh:
			waitTimer.Stop()
			e.mu.Lock()
			if s := e.slots[key]; s != nil && s.busy {
				h = s.handle
				seg = s.activeSeg
			}
			e.mu.Unlock()
		case <-waitTimer.C:
		}
	}

	if h == nil {
		return false, runtime.ErrSteerClosed
	}

	var steerTok uint64
	if steerMeta != nil && seg != nil {
		steerTok = seg.beginSteer(seenMsgID)
	}
	steerCtx, cancel := context.WithTimeout(context.Background(), 6*time.Second)
	defer cancel()
	if err := h.Steer(steerCtx, steerText, attachments...); err != nil {
		if steerTok != 0 {
			seg.cancelSteer(steerTok)
		}
		if errors.Is(err, runtime.ErrSteerUnsupported) {
			applog.Debug("engine", "steer.unsupported", "topic", applog.ShortID(topicID), "agent", agentID)
		} else {
			applog.Warn("engine", "steer.fail", "topic", applog.ShortID(topicID), "agent", agentID, "err", err)
		}
		return false, err
	}
	applog.Info("engine", "steer.sent", "topic", applog.ShortID(topicID), "agent", agentID)
	if strings.TrimSpace(seenMsgID) != "" {
		_ = e.store.MarkMessagesSeen(context.Background(), topicID, agentID, []string{seenMsgID})
	}
	if steerMeta != nil && seg != nil {
		seg.commitSteer(steerTok, seenMsgID)
	}
	return true, nil
}

func (e *Engine) commitSteerSegment(topicID, agentID, msgID string) {
	if strings.TrimSpace(msgID) == "" {
		return
	}
	e.mu.Lock()
	var seg *runSegment
	if s := e.slots[slotKey{topicID: topicID, agentID: agentID}]; s != nil && s.busy {
		seg = s.activeSeg
	}
	e.mu.Unlock()
	seg.commitSteer(0, msgID)
}

func toRuntimeAttachments(atts []store.Attachment) []runtime.Attachment {
	if len(atts) == 0 {
		return nil
	}
	out := make([]runtime.Attachment, 0, len(atts))
	for _, a := range atts {
		out = append(out, runtime.Attachment{
			Name:     a.Name,
			MimeType: a.MimeType,
			Size:     a.Size,
			Path:     a.Path,
			IsImage:  a.IsImage,
			IsText:   a.IsText,
			Lines:    a.Lines,
		})
	}
	return out
}

func (e *Engine) interruptSlotForReplace(topicID, agentID string) bool {
	interrupted := false
	e.mu.Lock()
	if s := e.slots[slotKey{topicID: topicID, agentID: agentID}]; s != nil && s.busy && s.active != nil {
		s.active()
		interrupted = true
	}
	e.mu.Unlock()
	if e.hasRemoteSlot(topicID, agentID) {
		e.cancelRemote(topicID, agentID)
		interrupted = true
	}
	if interrupted {
		applog.Info("engine", "turn.replace", "topic", applog.ShortID(topicID), "agent", agentID)
	}
	return interrupted
}

// cancelSlots stops running agent(s) and clears pending queues without touching topic DB state.
// It returns true if at least one matching busy/queued slot was canceled.
func (e *Engine) cancelSlots(topicID, agentID string) bool {
	matched := false
	e.mu.Lock()
	if agentID == "" {
		if e.topicStopEpoch == nil {
			e.topicStopEpoch = map[string]uint64{}
		}
		e.topicStopEpoch[topicID]++
	}
	for k, s := range e.slots {
		if k.topicID != topicID {
			continue
		}
		if agentID != "" && k.agentID != agentID {
			continue
		}
		if s.busy || len(s.queue) > 0 || s.active != nil {
			matched = true
		}
		for _, pending := range s.queue {
			e.finishLocked(pending, store.StatusInterrupted, false)
		}
		s.queue = nil
		if s.active != nil {
			s.active()
		}
	}
	e.mu.Unlock()
	return matched
}

// CancelForDrainTimeout interrupts a locally running turn because a hot-handover
// predecessor exceeded its drain budget. Unlike manual Cancel, it records an explicit
// timeout reason, preserves EndlessMode and persisted queues (pausing pending queues
// so follow-up items wait for confirmation), and surfaces public turns as `needs_reply`
// instead of silently marking the topic "已手动停止".
func (e *Engine) CancelForDrainTimeout(topicID, agentID string, timeout time.Duration) {
	label := formatDrainTimeout(timeout)
	msgReason := fmt.Sprintf("热重启排空超时（%s），已中断执行", label)
	topicNote := fmt.Sprintf("热重启排空超时（%s）已中断，发「继续」可从原会话恢复", label)

	e.mu.Lock()
	var cancels []context.CancelFunc
	hasPublic := false
	for k, s := range e.slots {
		if k.topicID != topicID {
			continue
		}
		if agentID != "" && k.agentID != agentID {
			continue
		}
		if normalizeChannel(s.activeChannel) != store.ChannelDM {
			hasPublic = true
		}
		for _, pending := range s.queue {
			e.finishLocked(pending, store.StatusInterrupted, false)
		}
		s.queue = nil
		s.cancelReason = msgReason
		s.cancelTopicNote = topicNote
		if s.active != nil {
			cancels = append(cancels, s.active)
		}
	}
	e.mu.Unlock()

	if hasPublic {
		ctx := context.Background()
		if qs, err := e.store.GetTopicQueueState(ctx, topicID); err == nil && len(qs.Items) > 0 && !qs.Paused {
			_, _ = e.store.SetTopicQueuePaused(ctx, topicID, true, topicNote)
			e.publishQueueUpdated(topicID)
		}
	}
	for _, cancel := range cancels {
		cancel()
	}
}

// otherActiveAgentIDs returns sorted agent IDs (excluding excludedAgentID)
// that currently hold a busy/queued local slot or active remote slot in topicID.
func (e *Engine) otherActiveAgentIDs(topicID, excludedAgentID string) []string {
	if excludedAgentID == "" {
		return nil
	}
	e.mu.Lock()
	defer e.mu.Unlock()
	seen := map[string]struct{}{}
	for k, s := range e.slots {
		if k.topicID != topicID || k.agentID == excludedAgentID {
			continue
		}
		if s.busy || len(s.queue) > 0 {
			seen[k.agentID] = struct{}{}
		}
	}
	for k, list := range e.remoteSlots {
		if k.topicID != topicID || k.agentID == excludedAgentID || len(list) == 0 {
			continue
		}
		seen[k.agentID] = struct{}{}
	}
	out := make([]string, 0, len(seen))
	for id := range seen {
		out = append(out, id)
	}
	sort.Strings(out)
	return out
}

func (e *Engine) cancelTopic(topicID, agentID string, keepQueue bool) {
	agentID = strings.TrimSpace(agentID)
	canceledLocal := e.cancelSlots(topicID, agentID)
	canceledRemote := e.cancelRemote(topicID, agentID)
	canceledTarget := canceledLocal || canceledRemote
	remainingIDs := e.otherActiveAgentIDs(topicID, agentID)

	ctx := context.Background()
	if !keepQueue && agentID == "" {
		_, _, _ = e.store.ClearTopicQueue(ctx, topicID)
		_, _ = e.store.SetTopicQueuePaused(ctx, topicID, false, "")
		e.publishQueueUpdated(topicID)
	} else if keepQueue && len(remainingIDs) == 0 && (agentID == "" || canceledTarget) {
		if qs, err := e.store.GetTopicQueueState(ctx, topicID); err == nil && len(qs.Items) > 0 && !qs.Paused {
			_, _ = e.store.SetTopicQueuePaused(ctx, topicID, true, "已停止当前运行，排队项已暂挂，点击恢复继续")
			e.publishQueueUpdated(topicID)
		}
	}

	tp, err := e.store.GetTopic(ctx, topicID)
	if err != nil || tp.Archived {
		return
	}
	stopEndless := agentID == "" || (tp.LeadAgentID != "" && tp.LeadAgentID == agentID)
	if agentID != "" && !canceledTarget && !(stopEndless && tp.EndlessMode) {
		return
	}
	if stopEndless {
		tp.EndlessMode = false
		tp.EndlessRounds = 0
	}
	loc := e.resolvedLocale(ctx)
	if len(remainingIDs) > 0 {
		names := make([]string, 0, len(remainingIDs))
		for _, id := range remainingIDs {
			if ag, aErr := e.store.GetAgent(ctx, id); aErr == nil && strings.TrimSpace(ag.DisplayName) != "" {
				names = append(names, ag.DisplayName)
			} else {
				names = append(names, id)
			}
		}
		tp.Status = store.TopicWorking
		tp.StatusNote = i18n.Pick(
			loc,
			fmt.Sprintf("%s 干活中", strings.Join(names, "、")),
			fmt.Sprintf("%s working", strings.Join(names, ", ")),
		)
	} else {
		tp.NeedsReplyNote = ""
		tp.Status = store.TopicIdle
		tp.StatusNote = i18n.Pick(loc, "已手动停止", "Stopped manually")
	}
	if updated, uErr := e.store.UpdateTopic(ctx, tp); uErr == nil {
		e.publishTopicUpdated(updated)
	}
	if stopEndless {
		e.CancelEndlessTimer(topicID)
	}
}

// Cancel stops running agent(s) and clears pending queues when agentID is empty.
func (e *Engine) Cancel(topicID, agentID string) {
	e.cancelTopic(topicID, agentID, false)
}

// RetryAgent re-dispatches an idle agent on the latest non-error trigger message
// in the topic (e.g. immediately after completing an auth sign-in flow) without
// inserting an extra synthetic human message into the chat timeline.

func (e *Engine) dispatchTargets(
	topicID string,
	targets []string,
	mode RoutingMode,
	trigger store.Message,
	critique bool,
	handoffGoal string,
	routingNote string,
	hopDepth int,
	thenNotify string,
) error {
	return e.dispatchTargetsWithPriority(topicID, targets, mode, trigger, critique, handoffGoal, routingNote, hopDepth, thenNotify, nil)
}

func (e *Engine) dispatchTargetsWithPriority(
	topicID string,
	targets []string,
	mode RoutingMode,
	trigger store.Message,
	critique bool,
	handoffGoal string,
	routingNote string,
	hopDepth int,
	thenNotify string,
	prioritizeIDs map[string]bool,
) error {
	return e.dispatchTargetsWithOptions(topicID, targets, mode, trigger, critique, handoffGoal, "", routingNote, hopDepth, thenNotify, prioritizeIDs)
}

func (e *Engine) dispatchTargetsWithOptions(
	topicID string,
	targets []string,
	mode RoutingMode,
	trigger store.Message,
	critique bool,
	handoffGoal string,
	effortOverride string,
	routingNote string,
	hopDepth int,
	thenNotify string,
	prioritizeIDs map[string]bool,
) error {
	if len(targets) == 0 {
		return nil
	}

	effortOverride = strings.TrimSpace(effortOverride)
	loc := e.resolvedLocale(context.Background())
	e.updateTopicStatus(
		topicID,
		store.TopicWorking,
		i18n.Pick(
			loc,
			fmt.Sprintf("%s 干活中", strings.Join(targets, "、")),
			fmt.Sprintf("%s working", strings.Join(targets, ", ")),
		),
	)

	if mode == ModeExecute && len(targets) > 1 {
		e.wg.Add(1)
		go func() {
			defer e.wg.Done()
			for _, agentID := range targets {
				done := make(chan store.MessageStatus, 1)
				if err := e.enqueue(queuedTask{
					topicID:        topicID,
					agentID:        agentID,
					trigger:        trigger,
					critique:       critique,
					handoffGoal:    handoffGoal,
					effortOverride: effortOverride,
					routingNote:    routingNote,
					hopDepth:       hopDepth,
					prioritize:     prioritizeIDs[agentID],
					done:           done,
				}); err != nil {
					e.publishSystemNotice(topicID, fmt.Sprintf("@%s 队列已满，未入队", agentID))
					continue
				}
				<-done
			}
		}()
		return nil
	}

	if len(targets) > 1 && thenNotify != "" {
		unique := make([]string, 0, len(targets))
		seen := map[string]bool{}
		for _, id := range targets {
			if !seen[id] {
				unique = append(unique, id)
				seen[id] = true
			}
		}
		targets = unique
	}
	if len(targets) > 1 && thenNotify != "" {
		e.mu.Lock()
		g := &parallelGroup{
			topicID:    topicID,
			thenNotify: thenNotify,
			hopDepth:   hopDepth,
			targets:    targets,
			outcomes:   map[string]store.MessageStatus{},
			stopEpoch:  e.topicStopEpoch[topicID],
		}
		e.mu.Unlock()
		for _, id := range targets {
			task := queuedTask{
				topicID:        topicID,
				agentID:        id,
				trigger:        trigger,
				critique:       critique,
				handoffGoal:    handoffGoal,
				effortOverride: effortOverride,
				routingNote:    routingNote,
				hopDepth:       hopDepth,
				prioritize:     prioritizeIDs[id],
				parallel:       g,
			}
			if err := e.enqueue(task); err != nil {
				e.mu.Lock()
				e.finishLocked(task, store.StatusError, false)
				e.mu.Unlock()
			}
		}
		return nil
	}
	singleReturnTo := ""
	if len(targets) == 1 && thenNotify != "" && !strings.EqualFold(thenNotify, "human") && thenNotify != targets[0] {
		singleReturnTo = thenNotify
	}
	for _, agentID := range targets {
		if err := e.enqueue(queuedTask{
			topicID:         topicID,
			agentID:         agentID,
			trigger:         trigger,
			critique:        critique,
			handoffGoal:     handoffGoal,
			effortOverride:  effortOverride,
			returnToAgentID: singleReturnTo,
			routingNote:     routingNote,
			hopDepth:        hopDepth,
			prioritize:      prioritizeIDs[agentID],
		}); err != nil {
			return err
		}
	}
	return nil
}

// Reserve the topic until the summary and any follow-up have been dispatched.
func (e *Engine) finalizeParallelLocked(g *parallelGroup) {
	if g.voided || g.finalized || len(g.outcomes) != len(g.targets) {
		return
	}
	g.finalized = true
	e.pendingParallelFinals[g.topicID]++
	e.wg.Add(1)
	go e.finishParallelGroup(g)
}

func (e *Engine) releaseParallelTopic(topicID string) {
	e.mu.Lock()
	e.pendingParallelFinals[topicID]--
	if e.pendingParallelFinals[topicID] == 0 {
		delete(e.pendingParallelFinals, topicID)
	}
	idle := !e.draining && !e.shuttingDown && !e.topicHasBusyLocked(topicID, "")
	e.mu.Unlock()
	if idle {
		e.settleWorkingTopicIfIdle(topicID)
		e.tryDrainTopic(topicID)
	}
}

func (e *Engine) finishParallelGroup(g *parallelGroup) {
	defer e.wg.Done()
	topicID := g.topicID
	defer e.releaseParallelTopic(topicID)
	ctx := context.Background()
	tp, err := e.store.GetTopic(ctx, topicID)
	if err != nil || tp.Archived {
		return
	}
	target := g.thenNotify
	if target == "human" || g.suppressReturn {
		target = ""
	} else if ag, err := e.getResolvedAgent(ctx, target); err != nil || !ag.IsCallable() {
		target = ""
	}
	statuses := make([]store.MessageStatus, len(g.targets))
	for i, id := range g.targets {
		statuses[i] = g.outcomes[id]
	}
	content, hop := formatParallelSummary(g.targets, statuses), g.hopDepth
	if target != "" {
		content = fmt.Sprintf("%s。交由 @%s 汇总收口。", content, target)
		hop++
	}
	e.mu.Lock()
	stopped := e.shuttingDown || e.draining || e.topicStopEpoch[topicID] != g.stopEpoch
	e.mu.Unlock()
	if stopped {
		return
	}
	msg, err := e.store.CreateMessage(ctx, store.Message{TopicID: topicID, SenderType: store.SenderSystem, Content: content, Status: store.StatusComplete, HopDepth: hop})
	if err != nil || msg.ID == "" {
		return
	}
	e.broker.Publish(topicID, SSEEvent{Type: "message_created", Data: msg})
	if target == "" {
		return
	}
	e.dispatchHandoffReturn(topicID, target, "", "汇总各方并行产出并给出结论", msg, hop)
}

func (e *Engine) enqueue(task queuedTask) error {
	key := slotKey{topicID: task.topicID, agentID: task.agentID}

	e.mu.Lock()
	if e.shuttingDown {
		e.mu.Unlock()
		return errors.New("engine is shutting down")
	}
	if g := task.parallel; g != nil && g.stopEpoch != e.topicStopEpoch[task.topicID] {
		e.mu.Unlock()
		return context.Canceled
	}
	s := e.slots[key]
	if s == nil {
		s = &agentSlot{}
		e.slots[key] = s
	}
	if !task.prioritize && len(s.queue) >= MaxQueueDepth {
		e.mu.Unlock()
		return ErrQueueFull
	}
	if task.prioritize && len(s.queue) > 0 {
		s.queue = append([]queuedTask{task}, s.queue...)
	} else {
		s.queue = append(s.queue, task)
	}
	shouldStart := !s.busy
	if shouldStart {
		s.busy = true
		e.wg.Add(1)
	}
	e.mu.Unlock()

	if shouldStart {
		go e.drainSlot(key, s)
	}
	return nil
}

// ActiveTurnInfo returns the active streaming message ID, its channel, and whether
// (topicID, agentID) currently owns an in-flight turn (local or draining in a predecessor).
func (e *Engine) ActiveTurnInfo(topicID, agentID string) (string, store.MessageChannel, bool) {
	if topicID == "" || agentID == "" {
		return "", "", false
	}
	key := slotKey{topicID: topicID, agentID: agentID}
	e.mu.Lock()
	defer e.mu.Unlock()
	if s := e.slots[key]; s != nil && s.busy {
		return s.activeMsgID, normalizeChannel(s.activeChannel), true
	}
	if list := e.remoteSlots[key]; len(list) > 0 {
		for _, rs := range list {
			if rs != nil {
				return rs.messageID, normalizeChannel(rs.channel), true
			}
		}
	}
	return "", "", false
}

// ActiveMessageID returns the currently active public streaming message ID for (topicID, agentID), if any.
func (e *Engine) ActiveMessageID(topicID, agentID string) string {
	msgID, ch, active := e.ActiveTurnInfo(topicID, agentID)
	if !active || ch == store.ChannelDM {
		return ""
	}
	return msgID
}

func (e *Engine) drainSlot(key slotKey, s *agentSlot) {
	defer e.wg.Done()

	for {
		e.mu.Lock()
		if len(s.queue) == 0 {
			s.busy = false
			s.active = nil
			lastMsgID := s.activeMsgID
			s.activeMsgID = ""
			s.activeSeg = nil
			s.activeReturnTo = ""
			onDrained := e.onSlotDrained
			delete(e.slots, key)
			stillBusy := e.topicHasBusyLocked(key.topicID, "")
			skipSettle := e.draining || e.shuttingDown || e.pendingParallelFinals[key.topicID] > 0
			e.mu.Unlock()
			if !stillBusy && !skipSettle {
				e.settleWorkingTopicIfIdle(key.topicID)
			}
			if onDrained != nil {
				onDrained(key.topicID, key.agentID, lastMsgID)
			}
			if !skipSettle {
				e.tryDrainTopic(key.topicID)
			}
			return
		}
		task := s.queue[0]
		s.queue = s.queue[1:]
		runCtx, cancel := context.WithCancel(context.Background())
		readyCh := make(chan struct{})
		s.active = cancel
		s.handle = nil
		s.handleReady = readyCh
		s.activeChannel = task.replyChannel
		s.activeMsgID = ""
		s.activeSeg = nil
		s.activeParallel = task.parallel
		s.activeReturnTo = task.returnToAgentID
		s.dmSentTargets = map[slotKey]bool{}
		s.pingReason = ""
		s.pendingAction = nil
		s.proposedApproval = false
		s.cancelReason = ""
		s.cancelTopicNote = ""
		s.startedAt = time.Now().UTC()
		s.lastEventAt = time.Time{}
		s.lastActivity = "启动中"
		s.recentTools = nil
		s.recentPaths = nil
		s.liveTail = ""
		s.hopDepth = task.hopDepth
		e.mu.Unlock()

		// If any predecessor instance is still draining this (topic, agent) slot,
		// wait until all upstream turns for it finish before starting a new local CLI session.
		aborted := false
		for {
			waitCh := e.remoteSlotDone(key)
			if waitCh == nil {
				break
			}
			select {
			case <-waitCh:
			case <-runCtx.Done():
				cancel()
				aborted = true
			}
			if aborted {
				break
			}
		}
		status, suppress := store.StatusInterrupted, false
		if !aborted {
			status, suppress = e.executeTask(runCtx, s, task)
		}
		cancel()
		e.mu.Lock()
		if s.handleReady != nil {
			select {
			case <-s.handleReady:
			default:
				close(s.handleReady)
			}
			s.handleReady = nil
		}
		e.finishLocked(task, status, suppress)
		s.active = nil
		s.activeParallel = nil
		s.handle = nil
		s.activeReturnTo = ""
		s.dmSentTargets = nil
		s.pingReason = ""
		s.pendingAction = nil
		s.proposedApproval = false
		s.lastEventAt = time.Time{}
		s.lastActivity = ""
		s.recentTools = nil
		s.recentPaths = nil
		s.liveTail = ""
		s.hopDepth = 0
		e.mu.Unlock()
	}
}
