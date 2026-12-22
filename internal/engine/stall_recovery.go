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
	AgentID           string
	AgentName         string
	OriginalMessageID string
	SilentFor         time.Duration
	LastProgressAt    time.Time
	LastActivity      string
	ProbeResult       string
	ProbeNote         string
	StopFailed        bool
	StopEpoch         uint64
	BudgetUsed        bool
}

type stallRecoveryOutcome string

const (
	stallRecoveryDispatched stallRecoveryOutcome = "dispatched"
	stallRecoveryQueued     stallRecoveryOutcome = "queued"
	stallRecoveryNone       stallRecoveryOutcome = "none"
)

type stallRecoveryRequest struct {
	topicID          string
	preferred        string
	infos            []stallRecoveryInfo
	hop              int
	baseLine         string
	finishingAgentID string
	errMsg           store.Message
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
		tr.handleParallelStallAfterFinalize(info)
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
func (tr *turnRunner) handleParallelStallAfterFinalize(info stallRecoveryInfo) {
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

	outcome := e.recoverFromStall(stallRecoveryRequest{
		topicID:   tr.task.topicID,
		preferred: preferred,
		infos:     []stallRecoveryInfo{info},
		hop:       hop,
		baseLine:  baseLine,
	})
	if outcome != stallRecoveryNone {
		e.mu.Lock()
		g.stallDispatched = true
		e.mu.Unlock()
	}
}

func (e *Engine) resolveStallRecoveryTarget(ctx context.Context, tp store.Topic, preferred string, excluded map[string]bool) string {
	preferred = strings.TrimSpace(preferred)
	if strings.EqualFold(preferred, "human") {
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
	e.maybeNotifySpawnReturnOnError(ctx, topicID, agentID, errMsg, note)
}

// publishStallRecovery emits the structured live takeover result. Reconnect
// recovery is rebuilt from persisted state: summary message (routing marker),
// target reply triggerMessageId / queue entry sourceMessageId, or topic error.
func (e *Engine) publishStallRecovery(topicID, summaryMsgID, target string, outcome stallRecoveryOutcome, reason string) {
	e.broker.Publish(topicID, SSEEvent{Type: "stall_recovery", Data: map[string]any{
		"topicId":          topicID,
		"outcome":          string(outcome),
		"targetAgentId":    target,
		"summaryMessageId": summaryMsgID,
		"reason":           reason,
	}})
}

func (e *Engine) recoverFromStall(req stallRecoveryRequest) stallRecoveryOutcome {
	if len(req.infos) == 0 {
		return stallRecoveryNone
	}
	ctx := context.Background()
	tp, err := e.store.GetTopic(ctx, req.topicID)
	if err != nil || tp.Archived {
		return stallRecoveryNone
	}
	stopEpoch := req.infos[0].StopEpoch
	e.mu.Lock()
	stopped := e.shuttingDown || e.draining || e.topicStopEpoch[req.topicID] != stopEpoch
	e.mu.Unlock()
	if stopped {
		return stallRecoveryNone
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

	preferred := strings.TrimSpace(req.preferred)
	blockedReason, target := "", ""
	switch {
	case budgetUsed:
		blockedReason = i18n.Pick(loc, "同一任务链已自动异常接管过 1 次，不再自动派发", "automatic stall recovery was already used once for this task chain")
	case strings.EqualFold(preferred, "human"):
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
		e.markStallErrorInbox(ctx, req.topicID, req.finishingAgentID, agentLabel, blockedReason, loc, req.errMsg)
		e.publishStallRecovery(req.topicID, "", "", stallRecoveryNone, blockedReason)
		return stallRecoveryNone
	}

	summary := formatStallRecoverySummary(req.infos, loc)
	if req.baseLine != "" {
		summary = req.baseLine + "。\n\n" + summary
	}
	summaryMsg, cErr := e.store.CreateMessage(ctx, store.Message{
		TopicID:     req.topicID,
		Channel:     store.ChannelPublic,
		SenderType:  store.SenderSystem,
		SenderName:  i18n.Pick(loc, "自动止损", "Auto-stop"),
		Content:     summary,
		RoutingNote: stallRecoveryMarker,
		Status:      store.StatusComplete,
		HopDepth:    req.hop,
	})
	if cErr != nil || summaryMsg.ID == "" {
		reason := i18n.Pick(loc, "生成异常摘要失败", "failed to create recovery summary")
		e.markStallErrorInbox(ctx, req.topicID, req.finishingAgentID, agentLabel, reason, loc, req.errMsg)
		e.publishStallRecovery(req.topicID, "", target, stallRecoveryNone, reason)
		return stallRecoveryNone
	}
	e.broker.Publish(req.topicID, SSEEvent{Type: "message_created", Data: summaryMsg})
	goal := formatStallRecoveryGoal(req.infos, loc)
	outcome, dErr := e.dispatchHandoffReturnWithNote(req.topicID, target, i18n.Pick(loc, "自动止损", "Auto-stop"), goal, summaryMsg, req.hop+1, stallRecoveryMarker)
	if dErr != nil {
		reason := i18n.Pick(loc, "异常交回派发失败", "failed to dispatch recovery handoff")
		e.markStallErrorInbox(ctx, req.topicID, req.finishingAgentID, agentLabel, reason, loc, summaryMsg)
		e.publishStallRecovery(req.topicID, summaryMsg.ID, target, stallRecoveryNone, reason)
		return stallRecoveryNone
	}
	res := stallRecoveryDispatched
	if outcome == handoffReturnQueued {
		res = stallRecoveryQueued
	}
	e.publishStallRecovery(req.topicID, summaryMsg.ID, target, res, "")
	applog.Info("engine", "stall.recovery", "topic", applog.ShortID(req.topicID), "members", agentLabel, "to", target, "outcome", string(res), "msg", applog.ShortID(summaryMsg.ID))
	return res
}

func (e *Engine) topicQueuePaused(ctx context.Context, topicID string) bool {
	qs, err := e.store.GetTopicQueueState(ctx, topicID)
	return err == nil && qs.Paused
}

// finishParallelGroupWithStall emits the final parallel archive summary. When a
// takeover was already dispatched early it only archives (with the marker) and
// never issues a second wake; otherwise it records the combined stall summary.
func (e *Engine) finishParallelGroupWithStall(ctx context.Context, g *parallelGroup, tp store.Topic, stalls []stallRecoveryInfo, statuses []store.MessageStatus, stallDispatched bool) *store.Message {
	baseContent, hop := formatParallelSummary(g.targets, statuses), g.hopDepth
	loc := e.resolvedLocale(ctx)
	content := baseContent
	if stallDispatched {
		names := make([]string, 0, len(stalls))
		for _, info := range stalls {
			names = append(names, "@"+info.AgentName)
		}
		content = fmt.Sprintf("%s。异常成员（%s）已自动止损并交回接管，详见上方异常接管记录。", baseContent, strings.Join(names, "、"))
	} else {
		content = baseContent + "\n\n" + formatStallRecoverySummary(stalls, loc)
	}
	msg, err := e.store.CreateMessage(ctx, store.Message{
		TopicID:     tp.ID,
		SenderType:  store.SenderSystem,
		Content:     content,
		Status:      store.StatusComplete,
		RoutingNote: stallRecoveryMarker,
		HopDepth:    hop,
	})
	if err != nil || msg.ID == "" {
		return nil
	}
	e.broker.Publish(tp.ID, SSEEvent{Type: "message_created", Data: msg})
	if stallDispatched {
		return nil
	}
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
			return "process cleanup timed out and only finished later; check for leftover child processes"
		}
		return "进程回收曾超时，之后才完成回收，请检查是否有残留子进程"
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
