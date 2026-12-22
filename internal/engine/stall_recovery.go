package engine

import (
	"context"
	"fmt"
	"strings"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/applog"
	"github.com/meow-club/clowder-ai-air/internal/i18n"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

type stallRecoveryInfo struct {
	AgentID           string        `json:"agentId,omitempty"`
	AgentName         string        `json:"agentName,omitempty"`
	OriginalMessageID string        `json:"originalMessageId,omitempty"`
	SilentFor         time.Duration `json:"silentFor,omitempty"`
	LastProgressAt    time.Time     `json:"lastProgressAt,omitempty"`
	LastActivity      string        `json:"lastActivity,omitempty"`
	ProbeResult       string        `json:"probeResult,omitempty"`
	ProbeNote         string        `json:"probeNote,omitempty"`
	StopFailed        bool          `json:"stopFailed,omitempty"`
	StopEpoch         uint64        `json:"stopEpoch,omitempty"`
	BudgetUsed        bool          `json:"budgetUsed,omitempty"`
}

type stallRecoveryRequest struct {
	topicID           string
	preferred         string
	infos             []stallRecoveryInfo
	hop               int
	baseLine          string
	finishingAgentID  string
	errMsg            store.Message
	deferBlockedInbox bool
}

type stallRecoveryResult struct {
	Outcome          handoffReturnOutcome
	Target           string
	SummaryMessageID string
	Reason           string
}

func isExplicitHumanTarget(id string) bool {
	return strings.EqualFold(strings.TrimSpace(id), "human")
}

func (tr *turnRunner) captureStallRecoveryInfo(msgID string) (stallRecoveryInfo, bool) {
	e := tr.e
	e.mu.Lock()
	defer e.mu.Unlock()
	s := tr.slot
	if s == nil {
		return stallRecoveryInfo{}, false
	}
	st := &s.stall
	// stopRequested is only set by the stall watchdog; manual stops mark manualCanceled.
	if !st.stopRequested || st.manualCanceled {
		return stallRecoveryInfo{}, false
	}
	now := e.stallNowLocked()
	last := s.lastProgressTime()
	if last.IsZero() {
		last = s.startedAt
	}
	name := strings.TrimSpace(tr.agent.DisplayName)
	if name == "" {
		name = tr.agent.ID
	}
	info := stallRecoveryInfo{
		AgentID:           tr.agent.ID,
		AgentName:         name,
		OriginalMessageID: msgID,
		LastProgressAt:    last,
		LastActivity:      s.lastActivity,
		ProbeResult:       st.probeResult,
		ProbeNote:         st.probeNote,
		StopFailed:        st.stopFailed,
		StopEpoch:         st.stopEpoch,
		BudgetUsed:        hasStallRecoveryMarker(tr.task.routingNote) || hasStallRecoveryMarker(tr.task.trigger.RoutingNote),
	}
	if info.ProbeResult == "" && st.probeSent {
		info.ProbeResult = stallPhaseProbing
	}
	if !last.IsZero() {
		info.SilentFor = now.Sub(last)
		if info.SilentFor < 0 {
			info.SilentFor = 0
		}
	}
	return info, true
}

func (tr *turnRunner) handleStallAfterFinalize(msg store.Message) {
	if tr == nil || tr.e == nil || tr.slot == nil {
		return
	}
	info, ok := tr.captureStallRecoveryInfo(msg.ID)
	if !ok {
		return
	}
	if tr.task.parallel != nil {
		tr.handleParallelStallAfterFinalize(info, msg)
		return
	}
	if tr.channel == store.ChannelDM {
		return
	}
	tr.e.recoverFromStall(stallRecoveryRequest{
		topicID:          tr.task.topicID,
		preferred:        tr.task.returnToAgentID,
		infos:            []stallRecoveryInfo{info},
		hop:              msg.HopDepth,
		finishingAgentID: tr.agent.ID,
		errMsg:           msg,
	})
}

// handleParallelStallAfterFinalize dispatches the takeover as soon as the first
// member is auto-stopped, without waiting for long-running siblings. The final
// group summary reuses the recovery marker and never dispatches a second wake.
func (tr *turnRunner) handleParallelStallAfterFinalize(info stallRecoveryInfo, msg store.Message) {
	e := tr.e
	g := tr.task.parallel
	e.mu.Lock()
	g.stallInfos = append(g.stallInfos, info)
	if g.stallAttempted {
		e.mu.Unlock()
		return
	}
	g.stallAttempted = true
	parts := make([]string, 0, len(g.targets))
	for _, id := range g.targets {
		label := "进行中"
		if id == tr.agent.ID {
			label = "自动止损"
		} else if st, ok := g.outcomes[id]; ok {
			label = parallelStatusLabel(st)
		}
		parts = append(parts, "@"+id+" "+label)
	}
	baseLine := "并行结果：" + strings.Join(parts, "；")
	preferred, hop := g.thenNotify, g.hopDepth
	e.mu.Unlock()

	res := e.recoverFromStall(stallRecoveryRequest{
		topicID:           tr.task.topicID,
		preferred:         preferred,
		infos:             []stallRecoveryInfo{info},
		hop:               hop,
		baseLine:          baseLine,
		finishingAgentID:  tr.agent.ID,
		errMsg:            msg,
		deferBlockedInbox: true,
	})
	e.mu.Lock()
	if res.SummaryMessageID != "" {
		g.stallSummaryMsgID = res.SummaryMessageID
	}
	if res.Outcome != handoffReturnNone {
		g.stallRecovery = true
		g.stallDispatched = true
		g.stallOutcome = res.Outcome
		g.stallTarget = res.Target
		g.stallBlockedReason = ""
	} else {
		g.stallBlockedReason = res.Reason
	}
	e.mu.Unlock()
}

func (e *Engine) resolveStallRecoveryTarget(ctx context.Context, tp store.Topic, preferred string, excluded map[string]bool) string {
	preferred = strings.TrimSpace(preferred)
	if isExplicitHumanTarget(preferred) {
		// An explicit human target means manual takeover: never fall back to the lead.
		return ""
	}
	for _, id := range []string{preferred, strings.TrimSpace(tp.LeadAgentID)} {
		if id == "" || excluded[id] {
			continue
		}
		ag, err := e.getResolvedAgent(ctx, id)
		if err != nil || !ag.IsCallable() {
			continue
		}
		return ag.ID
	}
	return ""
}

func (e *Engine) markStallErrorInbox(ctx context.Context, topicID, agentID, agentName, reason string, loc i18n.Locale, errMsg store.Message) {
	if ctx == nil {
		ctx = context.Background()
	}
	note := e.setStallErrorInboxState(topicID, agentName, reason, loc)
	e.maybeNotifySpawnReturnOnError(ctx, topicID, agentID, errMsg, note)
}

func (e *Engine) setStallErrorInboxState(topicID, agentName, reason string, loc i18n.Locale) string {
	note := i18n.Pick(
		loc,
		fmt.Sprintf("%s 长时间无真实进展已自动停止：%s，请人工检查后继续", agentName, reason),
		fmt.Sprintf("%s auto-stopped after no real progress: %s; inspect and continue manually", agentName, reason),
	)
	if len([]rune(note)) > 160 {
		note = truncateRunes(note, 160)
	}
	e.updateTopicStatus(topicID, store.TopicError, note)
	applog.Warn("engine", "stall.error_inbox", "topic", applog.ShortID(topicID), "agent", agentName, "reason", reason)
	return note
}

// formatStallRecoveryNote builds the compact structured routing metadata stored
// on persisted recovery summary messages so reconnecting clients can restore the
// outcome without parsing localized prose. The leading stall_recovery=1 token is
// also the task-chain takeover budget marker.
func formatStallRecoveryNote(outcome handoffReturnOutcome, target string, infos []stallRecoveryInfo) string {
	if outcome == "" {
		outcome = handoffReturnNone
	}
	agents := make([]string, 0, len(infos))
	msgs := make([]string, 0, len(infos))
	for _, info := range infos {
		if id := strings.TrimSpace(info.AgentID); id != "" {
			agents = append(agents, id)
		}
		if id := strings.TrimSpace(info.OriginalMessageID); id != "" {
			msgs = append(msgs, id)
		}
	}
	parts := []string{stallRecoveryMarker, "outcome=" + string(outcome)}
	if t := strings.TrimSpace(target); t != "" {
		parts = append(parts, "target="+t)
	}
	if len(agents) > 0 {
		parts = append(parts, "agent="+strings.Join(agents, ","))
	}
	if len(msgs) > 0 {
		parts = append(parts, "msg="+strings.Join(msgs, ","))
	}
	return strings.Join(parts, ";")
}

func stallRecoveryIdentity(infos []stallRecoveryInfo) (agentID, messageID string) {
	for _, info := range infos {
		if agentID == "" {
			agentID = strings.TrimSpace(info.AgentID)
		}
		if messageID == "" {
			messageID = strings.TrimSpace(info.OriginalMessageID)
		}
		if agentID != "" && messageID != "" {
			break
		}
	}
	return agentID, messageID
}

func (e *Engine) updateStallSummaryNote(ctx context.Context, msg store.Message, outcome handoffReturnOutcome, target string, infos []stallRecoveryInfo) store.Message {
	note := formatStallRecoveryNote(outcome, target, infos)
	if msg.RoutingNote == note {
		return msg
	}
	msg.RoutingNote = note
	if err := e.store.UpdateMessage(ctx, msg); err != nil {
		applog.Warn("engine", "stall.summary_note_failed", "topic", applog.ShortID(msg.TopicID), "msg", applog.ShortID(msg.ID), "err", err)
	}
	return msg
}

// mergeStallRecoveryRoutingNote keeps any pre-existing human-readable routing
// note on the original stalled message while replacing older stall-recovery
// markers with the single structured token set.
func mergeStallRecoveryRoutingNote(existing string, outcome handoffReturnOutcome, target string, infos []stallRecoveryInfo) string {
	structured := formatStallRecoveryNote(outcome, target, infos)
	existing = strings.TrimSpace(existing)
	if existing == "" {
		return structured
	}
	segments := strings.FieldsFunc(existing, func(r rune) bool { return r == '；' || r == ';' })
	kept := make([]string, 0, len(segments))
	for _, seg := range segments {
		seg = strings.TrimSpace(seg)
		if seg == "" || strings.HasPrefix(seg, stallRecoveryMarker) {
			continue
		}
		if strings.HasPrefix(seg, "outcome=") || strings.HasPrefix(seg, "target=") || strings.HasPrefix(seg, "agent=") || strings.HasPrefix(seg, "msg=") {
			continue
		}
		kept = append(kept, seg)
	}
	if len(kept) == 0 {
		return structured
	}
	return strings.Join(kept, "；") + "；" + structured
}

// persistStallRecoveryNote stores the structured stall recovery outcome on an
// existing persisted message (0 new tables/columns) so reconnecting clients can
// restore blocked/none outcomes from the original turn.
func (e *Engine) persistStallRecoveryNote(ctx context.Context, msg store.Message, outcome handoffReturnOutcome, target string, infos []stallRecoveryInfo) {
	if msg.ID == "" {
		return
	}
	note := mergeStallRecoveryRoutingNote(msg.RoutingNote, outcome, target, infos)
	if msg.RoutingNote == note {
		return
	}
	msg.RoutingNote = note
	if err := e.store.UpdateMessage(ctx, msg); err != nil {
		applog.Warn("engine", "stall.original_note_failed", "topic", applog.ShortID(msg.TopicID), "msg", applog.ShortID(msg.ID), "err", err)
	}
}

// publishStallRecovery emits the structured live takeover result. Reconnect
// recovery is rebuilt from persisted state: summary message (structured routing
// note), target reply triggerMessageId / queue entry sourceMessageId, or topic
// error. blocked/none outcomes without a persisted summary omit summaryMessageId
// instead of sending an empty string.
func (e *Engine) publishStallRecovery(topicID, summaryMsgID, agentID, messageID, target string, outcome handoffReturnOutcome, reason string) {
	data := map[string]any{
		"topicId":       topicID,
		"outcome":       string(outcome),
		"targetAgentId": target,
		"agentId":       agentID,
		"messageId":     messageID,
		"reason":        reason,
	}
	if summaryMsgID != "" {
		data["summaryMessageId"] = summaryMsgID
	}
	e.broker.Publish(topicID, SSEEvent{Type: "stall_recovery", Data: data})
}

func (e *Engine) recoverFromStall(req stallRecoveryRequest) stallRecoveryResult {
	result := stallRecoveryResult{Outcome: handoffReturnNone}
	if len(req.infos) == 0 {
		return result
	}
	ctx := context.Background()
	tp, err := e.store.GetTopic(ctx, req.topicID)
	if err != nil || tp.Archived {
		return result
	}
	stopEpoch := req.infos[0].StopEpoch
	e.mu.Lock()
	stopped := e.shuttingDown || e.draining || e.topicStopEpoch[req.topicID] != stopEpoch
	e.mu.Unlock()
	if stopped {
		return result
	}

	loc := e.resolvedLocale(ctx)
	excluded := map[string]bool{}
	names := make([]string, 0, len(req.infos))
	budgetUsed := false
	for _, info := range req.infos {
		excluded[info.AgentID] = true
		names = append(names, info.AgentName)
		if info.BudgetUsed {
			budgetUsed = true
		}
	}
	agentLabel := strings.Join(names, "、")
	stalledAgentID, stalledMessageID := stallRecoveryIdentity(req.infos)

	preferred := strings.TrimSpace(req.preferred)
	blockedReason, target := "", ""
	switch {
	case budgetUsed:
		blockedReason = i18n.Pick(loc, "同一任务链已自动异常接管过 1 次，不再自动派发", "automatic stall recovery was already used once for this task chain")
	case isExplicitHumanTarget(preferred):
		blockedReason = i18n.Pick(loc, "已显式交回人工处理，未自动唤醒成员", "explicitly handed back to human; no automatic wake")
	case e.topicQueuePaused(ctx, req.topicID):
		blockedReason = i18n.Pick(loc, "待发队列已被人工暂停，未自动派发", "pending queue is paused; no auto-dispatch")
	default:
		target = e.resolveStallRecoveryTarget(ctx, tp, preferred, excluded)
		if target == "" {
			blockedReason = i18n.Pick(loc, "无可用接管人，已交人类收件箱", "no valid takeover target; delivered to human inbox")
		}
	}

	if blockedReason != "" {
		result.Reason = blockedReason
		if req.deferBlockedInbox {
			return result
		}
		e.markStallErrorInbox(ctx, req.topicID, req.finishingAgentID, agentLabel, blockedReason, loc, req.errMsg)
		e.persistStallRecoveryNote(ctx, req.errMsg, handoffReturnNone, "", req.infos)
		e.publishStallRecovery(req.topicID, "", stalledAgentID, stalledMessageID, "", handoffReturnNone, blockedReason)
		return result
	}

	summary := formatStallRecoverySummary(req.infos, loc)
	if req.baseLine != "" {
		summary = req.baseLine + "。\n\n" + summary
	}
	predicted := handoffReturnDispatched
	if qs, qErr := e.store.GetTopicQueueState(ctx, req.topicID); e.isAgentActive(req.topicID, target) || (qErr == nil && qs.Paused) {
		predicted = handoffReturnQueued
	}
	summaryMsg, cErr := e.store.CreateMessage(ctx, store.Message{
		TopicID:     req.topicID,
		Channel:     store.ChannelPublic,
		SenderType:  store.SenderSystem,
		SenderName:  i18n.Pick(loc, "自动止损", "Auto-stop"),
		Content:     summary,
		RoutingNote: formatStallRecoveryNote(predicted, target, req.infos),
		Status:      store.StatusComplete,
		HopDepth:    req.hop,
	})
	if cErr != nil || summaryMsg.ID == "" {
		reason := i18n.Pick(loc, "生成异常摘要失败", "failed to create recovery summary")
		result.Reason = reason
		if req.deferBlockedInbox {
			return result
		}
		e.markStallErrorInbox(ctx, req.topicID, req.finishingAgentID, agentLabel, reason, loc, req.errMsg)
		e.persistStallRecoveryNote(ctx, req.errMsg, handoffReturnNone, target, req.infos)
		e.publishStallRecovery(req.topicID, "", stalledAgentID, stalledMessageID, target, handoffReturnNone, reason)
		return result
	}
	e.broker.Publish(req.topicID, SSEEvent{Type: "message_created", Data: summaryMsg})
	goal := formatStallRecoveryGoal(req.infos, loc)
	outcome, dErr := e.dispatchHandoffReturnWithNote(req.topicID, target, i18n.Pick(loc, "自动止损", "Auto-stop"), goal, summaryMsg, req.hop+1, stallRecoveryMarker)
	if dErr != nil {
		reason := i18n.Pick(loc, "异常交回派发失败", "failed to dispatch recovery handoff")
		result.Reason = reason
		result.SummaryMessageID = summaryMsg.ID
		summaryMsg = e.updateStallSummaryNote(ctx, summaryMsg, handoffReturnNone, target, req.infos)
		if req.deferBlockedInbox {
			return result
		}
		e.markStallErrorInbox(ctx, req.topicID, req.finishingAgentID, agentLabel, reason, loc, summaryMsg)
		e.publishStallRecovery(req.topicID, summaryMsg.ID, stalledAgentID, stalledMessageID, target, handoffReturnNone, reason)
		return result
	}
	res := handoffReturnDispatched
	if outcome == handoffReturnQueued {
		res = handoffReturnQueued
	}
	if res != predicted {
		summaryMsg = e.updateStallSummaryNote(ctx, summaryMsg, res, target, req.infos)
	}
	e.publishStallRecovery(req.topicID, summaryMsg.ID, stalledAgentID, stalledMessageID, target, res, "")
	applog.Info("engine", "stall.recovery", "topic", applog.ShortID(req.topicID), "members", agentLabel, "to", target, "outcome", string(res), "msg", applog.ShortID(summaryMsg.ID))
	return stallRecoveryResult{Outcome: res, Target: target, SummaryMessageID: summaryMsg.ID}
}

func (e *Engine) topicQueuePaused(ctx context.Context, topicID string) bool {
	qs, err := e.store.GetTopicQueueState(ctx, topicID)
	return err == nil && qs.Paused
}

// finishParallelGroupWithStall emits the final parallel archive summary. When a
// takeover was already dispatched early it only archives (with the marker) and
// never issues a second wake; otherwise it records the combined stall summary
// and reports the blocked recovery to the error inbox once the group is done.
func (e *Engine) finishParallelGroupWithStall(
	ctx context.Context,
	g *parallelGroup,
	tp store.Topic,
	stalls []stallRecoveryInfo,
	statuses []store.MessageStatus,
	stallDispatched bool,
	stallOutcome handoffReturnOutcome,
	stallTarget string,
	blockedReason string,
) *store.Message {
	baseContent, hop := formatParallelSummary(g.targets, statuses), g.hopDepth
	loc := e.resolvedLocale(ctx)
	names := make([]string, 0, len(stalls))
	displayNames := make([]string, 0, len(stalls))
	for _, info := range stalls {
		names = append(names, "@"+info.AgentName)
		if name := strings.TrimSpace(info.AgentName); name != "" {
			displayNames = append(displayNames, name)
		} else {
			displayNames = append(displayNames, info.AgentID)
		}
	}
	nameList := strings.Join(names, "、")
	content, note := "", ""
	if stallDispatched {
		if stallOutcome == "" {
			stallOutcome = handoffReturnDispatched
		}
		if len(stalls) > 1 {
			content = fmt.Sprintf("%s。异常成员（%s）已自动止损；首位成员接管详情见上方异常接管记录，后续成员摘要如下。\n\n%s",
				baseContent, nameList, formatStallRecoverySummary(stalls[1:], loc))
		} else {
			content = fmt.Sprintf("%s。异常成员（%s）已自动止损并交回接管，详见上方异常接管记录。", baseContent, nameList)
		}
		note = formatStallRecoveryNote(stallOutcome, stallTarget, stalls)
	} else {
		if blockedReason == "" {
			blockedReason = i18n.Pick(loc, "自动止损后未能自动派发接管", "auto-stop recovery could not dispatch a takeover")
		}
		content = baseContent + "\n\n" + formatStallRecoverySummary(stalls, loc)
		note = formatStallRecoveryNote(handoffReturnNone, "", stalls)
	}
	msg, err := e.store.CreateMessage(ctx, store.Message{
		TopicID:     tp.ID,
		SenderType:  store.SenderSystem,
		Content:     content,
		Status:      store.StatusComplete,
		RoutingNote: note,
		HopDepth:    hop,
	})
	if err != nil || msg.ID == "" {
		return nil
	}
	e.broker.Publish(tp.ID, SSEEvent{Type: "message_created", Data: msg})
	if stallDispatched {
		return nil
	}
	stalledAgentID, stalledMessageID := stallRecoveryIdentity(stalls)
	e.setStallErrorInboxState(tp.ID, strings.Join(displayNames, "、"), blockedReason, loc)
	e.publishStallRecovery(tp.ID, msg.ID, stalledAgentID, stalledMessageID, "", handoffReturnNone, blockedReason)
	m := msg
	return &m
}

func parallelStatusLabel(status store.MessageStatus) string {
	switch status {
	case store.StatusComplete:
		return "成功"
	case store.StatusInterrupted:
		return "取消"
	default:
		return "失败"
	}
}

func describeStallStop(info stallRecoveryInfo, en bool) string {
	if info.StopFailed {
		if en {
			return "process cleanup timed out; the turn ended afterward, so check for leftover child processes"
		}
		return "进程回收曾超时，原回合随后结束，请检查是否有残留子进程"
	}
	if en {
		return "original turn stopped and process-tree cleanup requested"
	}
	return "已中止原回合并请求清理进程树"
}

func formatStallRecoverySummary(infos []stallRecoveryInfo, loc i18n.Locale) string {
	en := i18n.IsEnglish(loc)
	var b strings.Builder
	b.WriteString(i18n.Pick(loc, "[自动止损异常摘要]\n", "[Stall Auto-stop Summary]\n"))
	for _, info := range infos {
		lastProgress := "—"
		if !info.LastProgressAt.IsZero() {
			lastProgress = info.LastProgressAt.Format(time.RFC3339Nano)
		}
		activity := strings.TrimSpace(info.LastActivity)
		if activity == "" {
			activity = i18n.Pick(loc, "未知", "unknown")
		}
		probe := formatStallPhaseNote(info.ProbeResult, info.ProbeNote, 0, en)
		stop := describeStallStop(info, en)
		if en {
			fmt.Fprintf(&b, "- Member: %s (@%s)\n  - Silent for: %s (last real progress: %s)\n  - Last activity: %s\n  - Probe result: %s\n  - Stop result: %s\n  - Original message ID: %s\n",
				info.AgentName, info.AgentID, formatStallSilence(info.SilentFor), lastProgress, activity, probe, stop, info.OriginalMessageID)
		} else {
			fmt.Fprintf(&b, "- 成员：%s (@%s)\n  - 连续静默：%s（最后真实进展：%s）\n  - 最后活动：%s\n  - 探活结果：%s\n  - 终止结果：%s\n  - 原消息 ID：%s\n",
				info.AgentName, info.AgentID, formatStallSilence(info.SilentFor), lastProgress, activity, probe, stop, info.OriginalMessageID)
		}
	}
	b.WriteString(i18n.Pick(loc,
		"\n要求：请先核查该成员工位、Git 状态与已执行的副作用（后台进程、文件改动、提交等），确认现状后再决定下一步；严禁直接复制原任务重跑。",
		"\nBefore deciding next steps, inspect the member's worktree, Git state, and any side effects already produced (background processes, file edits, commits). Do NOT copy the original task and rerun it blindly."))
	return strings.TrimSpace(b.String())
}

func formatStallRecoveryGoal(infos []stallRecoveryInfo, loc i18n.Locale) string {
	summary := formatStallRecoverySummary(infos, loc)
	if i18n.IsEnglish(loc) {
		return "A member stalled without real progress and was auto-stopped. Take over and verify:\n\n" + summary
	}
	return "成员长时间无真实进展并已自动止损，请接管核查：\n\n" + summary
}
