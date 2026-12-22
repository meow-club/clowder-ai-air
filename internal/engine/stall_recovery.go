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

type stallSnapshot struct {
	AutoStopped    bool
	ManualCanceled bool
	StopRequested  bool
	StopFailed     bool
	StopEpoch      uint64
	LastProgressAt time.Time
	SilentFor      time.Duration
	LastActivity   string
	ProbeResult    string
	ProbeNote      string
}

type stallRecoveryInfo struct {
	AgentID           string
	AgentName         string
	OriginalMessageID string
	SilentFor         time.Duration
	LastProgressAt    time.Time
	LastActivity      string
	ProbeResult       string
	ProbeNote         string
	StopRequested     bool
	StopFailed        bool
	StopEpoch         uint64
	BudgetUsed        bool
}

func (tr *turnRunner) captureStallSnapshot() stallSnapshot {
	e := tr.e
	e.mu.Lock()
	defer e.mu.Unlock()
	s := tr.slot
	if s == nil {
		return stallSnapshot{}
	}
	cfg := e.stallConfigLocked()
	now := e.stallNowLocked(cfg)
	last := s.lastProgressTime()
	if last.IsZero() {
		last = s.startedAt
	}
	snap := stallSnapshot{
		AutoStopped:    s.stallStopRequested && s.stallAutoStopped,
		ManualCanceled: s.stallManualCanceled,
		StopRequested:  s.stallStopRequested,
		StopFailed:     s.stallStopFailed,
		StopEpoch:      s.stallStopEpoch,
		LastProgressAt: last,
		LastActivity:   s.lastActivity,
		ProbeResult:    s.stallProbeResult,
		ProbeNote:      s.stallProbeNote,
	}
	if snap.ProbeResult == "" && s.stallProbeSent {
		snap.ProbeResult = stallPhaseProbing
	}
	if !last.IsZero() {
		snap.SilentFor = now.Sub(last)
		if snap.SilentFor < 0 {
			snap.SilentFor = 0
		}
	}
	return snap
}

func (tr *turnRunner) buildStallRecoveryInfo(snap stallSnapshot, msgID string) stallRecoveryInfo {
	used := hasStallRecoveryMarker(tr.task.routingNote) || hasStallRecoveryMarker(tr.task.trigger.RoutingNote)
	name := strings.TrimSpace(tr.agent.DisplayName)
	if name == "" {
		name = tr.agent.ID
	}
	return stallRecoveryInfo{
		AgentID:           tr.agent.ID,
		AgentName:         name,
		OriginalMessageID: msgID,
		SilentFor:         snap.SilentFor,
		LastProgressAt:    snap.LastProgressAt,
		LastActivity:      snap.LastActivity,
		ProbeResult:       snap.ProbeResult,
		ProbeNote:         snap.ProbeNote,
		StopRequested:     snap.StopRequested,
		StopFailed:        snap.StopFailed,
		StopEpoch:         snap.StopEpoch,
		BudgetUsed:        used,
	}
}

func (tr *turnRunner) handleStallAfterFinalize(msg store.Message) {
	if tr == nil || tr.e == nil || tr.slot == nil {
		return
	}
	snap := tr.captureStallSnapshot()
	if !snap.AutoStopped || snap.ManualCanceled {
		return
	}
	info := tr.buildStallRecoveryInfo(snap, msg.ID)
	if tr.task.parallel != nil {
		e := tr.e
		e.mu.Lock()
		if tr.task.parallel != nil {
			tr.task.parallel.stallInfos = append(tr.task.parallel.stallInfos, info)
		}
		e.mu.Unlock()
		return
	}
	if tr.channel == store.ChannelDM {
		return
	}
	tr.e.recoverFromStall(tr.task.topicID, tr.task.returnToAgentID, []stallRecoveryInfo{info}, msg.HopDepth)
}

func (e *Engine) resolveStallRecoveryTarget(ctx context.Context, tp store.Topic, preferred string, excluded map[string]bool) string {
	candidates := []string{strings.TrimSpace(preferred), strings.TrimSpace(tp.LeadAgentID)}
	for _, id := range candidates {
		if id == "" || strings.EqualFold(id, "human") || excluded[id] {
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

func (e *Engine) markStallErrorInbox(topicID, agentName, reason string, loc i18n.Locale) {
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
}

func (e *Engine) recoverFromStall(topicID, preferredReturn string, infos []stallRecoveryInfo, memberHop int) {
	if len(infos) == 0 {
		return
	}
	ctx := context.Background()
	tp, err := e.store.GetTopic(ctx, topicID)
	if err != nil || tp.Archived {
		return
	}
	stopEpoch := infos[0].StopEpoch
	e.mu.Lock()
	stopped := e.shuttingDown || e.draining || e.topicStopEpoch[topicID] != stopEpoch
	e.mu.Unlock()
	if stopped {
		return
	}

	loc := e.resolvedLocale(ctx)
	excluded := map[string]bool{}
	names := make([]string, 0, len(infos))
	budgetUsed := false
	for _, info := range infos {
		excluded[info.AgentID] = true
		names = append(names, info.AgentName)
		if info.BudgetUsed {
			budgetUsed = true
		}
	}
	agentLabel := strings.Join(names, "、")

	if budgetUsed {
		e.markStallErrorInbox(topicID, agentLabel, i18n.Pick(loc, "同一任务链已自动异常接管过 1 次，不再自动派发", "automatic stall recovery was already used once for this task chain"), loc)
		return
	}
	if qs, qErr := e.store.GetTopicQueueState(ctx, topicID); qErr == nil && qs.Paused {
		e.markStallErrorInbox(topicID, agentLabel, i18n.Pick(loc, "待发队列已被人工暂停，未自动派发", "pending queue is paused; no auto-dispatch"), loc)
		return
	}
	target := e.resolveStallRecoveryTarget(ctx, tp, preferredReturn, excluded)
	if target == "" {
		e.markStallErrorInbox(topicID, agentLabel, i18n.Pick(loc, "无可用接管人，已交人类收件箱", "no valid takeover target; delivered to human inbox"), loc)
		return
	}

	summary := formatStallRecoverySummary(infos, loc)
	goal := formatStallRecoveryGoal(infos, loc)
	summaryMsg, cErr := e.store.CreateMessage(ctx, store.Message{
		TopicID:     topicID,
		Channel:     store.ChannelPublic,
		SenderType:  store.SenderSystem,
		SenderName:  i18n.Pick(loc, "自动止损", "Auto-stop"),
		Content:     summary,
		RoutingNote: stallRecoveryMarker,
		Status:      store.StatusComplete,
		HopDepth:    memberHop,
	})
	if cErr != nil || summaryMsg.ID == "" {
		e.markStallErrorInbox(topicID, agentLabel, i18n.Pick(loc, "生成异常摘要失败", "failed to create recovery summary"), loc)
		return
	}
	e.broker.Publish(topicID, SSEEvent{Type: "message_created", Data: summaryMsg})
	hop := memberHop + 1
	if dErr := e.dispatchHandoffReturnWithNote(topicID, target, i18n.Pick(loc, "自动止损", "Auto-stop"), goal, summaryMsg, hop, stallRecoveryMarker); dErr != nil {
		e.markStallErrorInbox(topicID, agentLabel, i18n.Pick(loc, "异常交回派发失败", "failed to dispatch recovery handoff"), loc)
		return
	}
	applog.Info("engine", "stall.recovery", "topic", applog.ShortID(topicID), "members", agentLabel, "to", target, "msg", applog.ShortID(summaryMsg.ID))
}

// finishParallelGroupWithStall handles a completed parallel group that contains
// one or more stall-stopped members. It emits one combined summary and at most
// one takeover dispatch (deduped with the normal parallel return).
func (e *Engine) finishParallelGroupWithStall(ctx context.Context, g *parallelGroup, tp store.Topic, stalls []stallRecoveryInfo, statuses []store.MessageStatus) *store.Message {
	baseContent, hop := formatParallelSummary(g.targets, statuses), g.hopDepth
	loc := e.resolvedLocale(ctx)
	excluded := map[string]bool{}
	names := make([]string, 0, len(stalls))
	budgetUsed := false
	for _, info := range stalls {
		excluded[info.AgentID] = true
		names = append(names, info.AgentName)
		if info.BudgetUsed {
			budgetUsed = true
		}
	}
	agentLabel := strings.Join(names, "、")

	target := e.resolveStallRecoveryTarget(ctx, tp, g.thenNotify, excluded)
	paused := false
	if qs, qErr := e.store.GetTopicQueueState(ctx, tp.ID); qErr == nil && qs.Paused {
		paused = true
	}
	dispatch := target != "" && !budgetUsed && !paused
	abnormal := formatStallRecoverySummary(stalls, loc)
	content := baseContent
	routingNote := ""
	if dispatch {
		content = fmt.Sprintf("%s。交由 @%s 汇总收口并核查异常成员。\n\n%s", baseContent, target, abnormal)
		routingNote = stallRecoveryMarker
	} else {
		content = baseContent + "\n\n" + abnormal
	}
	msg, err := e.store.CreateMessage(ctx, store.Message{
		TopicID:     tp.ID,
		SenderType:  store.SenderSystem,
		Content:     content,
		Status:      store.StatusComplete,
		RoutingNote: routingNote,
		HopDepth:    hop,
	})
	if err != nil || msg.ID == "" {
		return nil
	}
	e.broker.Publish(tp.ID, SSEEvent{Type: "message_created", Data: msg})
	if !dispatch {
		reason := i18n.Pick(loc, "无可用接管人，已交人类收件箱", "no valid takeover target; delivered to human inbox")
		if budgetUsed {
			reason = i18n.Pick(loc, "同一任务链已自动异常接管过 1 次，不再自动派发", "automatic stall recovery was already used once for this task chain")
		} else if paused {
			reason = i18n.Pick(loc, "待发队列已被人工暂停，未自动派发", "pending queue is paused; no auto-dispatch")
		}
		e.markStallErrorInbox(tp.ID, agentLabel, reason, loc)
		m := msg
		return &m
	}
	goal := formatStallRecoveryGoal(stalls, loc)
	hop++
	if dErr := e.dispatchHandoffReturnWithNote(tp.ID, target, i18n.Pick(loc, "自动止损", "Auto-stop"), goal, msg, hop, stallRecoveryMarker); dErr != nil {
		e.markStallErrorInbox(tp.ID, agentLabel, i18n.Pick(loc, "异常交回派发失败", "failed to dispatch recovery handoff"), loc)
		m := msg
		return &m
	}
	applog.Info("engine", "stall.recovery_parallel", "topic", applog.ShortID(tp.ID), "members", agentLabel, "to", target, "msg", applog.ShortID(msg.ID))
	return nil
}

func describeStallProbe(info stallRecoveryInfo, en bool) string {
	note := strings.TrimSpace(info.ProbeNote)
	switch info.ProbeResult {
	case stallPhaseProbing, stallPhaseProbed:
		if en {
			if note != "" {
				return note
			}
			return "probe sent, no real progress observed yet"
		}
		if note != "" {
			return note
		}
		return "已发送探活提示，仍未观察到真实进展"
	case stallPhaseProbeUnsupported:
		if en {
			return "adapter does not support mid-turn probing"
		}
		return "当前适配器不支持回合中探活"
	case stallPhaseProbeFailed:
		if en {
			if note != "" {
				return "probe failed: " + note
			}
			return "probe failed"
		}
		if note != "" {
			return "探活发送失败：" + note
		}
		return "探活发送失败"
	case "":
		if en {
			return "not triggered before stop"
		}
		return "止损前未触发探活"
	default:
		return info.ProbeResult
	}
}

func describeStallStop(info stallRecoveryInfo, en bool) string {
	if info.StopFailed {
		if en {
			return "process reclamation timed out and only finished later; check for leftover child processes"
		}
		return "进程回收曾超时，之后才完成回收，请检查是否有残留子进程"
	}
	if en {
		return "original turn cancelled and process tree reclaimed"
	}
	return "已取消原回合并回收进程树"
}

func formatStallRecoverySummary(infos []stallRecoveryInfo, loc i18n.Locale) string {
	en := i18n.IsEnglish(loc)
	var b strings.Builder
	if en {
		b.WriteString("[Stall Auto-stop Summary]\n")
	} else {
		b.WriteString("[自动止损异常摘要]\n")
	}
	for _, info := range infos {
		lastProgress := "—"
		if !info.LastProgressAt.IsZero() {
			lastProgress = info.LastProgressAt.Format(time.RFC3339Nano)
		}
		activity := strings.TrimSpace(info.LastActivity)
		if activity == "" {
			if en {
				activity = "unknown"
			} else {
				activity = "未知"
			}
		}
		if en {
			fmt.Fprintf(&b, "- Member: %s (@%s)\n", info.AgentName, info.AgentID)
			fmt.Fprintf(&b, "  - Silent for: %s (last real progress: %s)\n", formatStallSilence(info.SilentFor), lastProgress)
			fmt.Fprintf(&b, "  - Last activity: %s\n", activity)
			fmt.Fprintf(&b, "  - Probe result: %s\n", describeStallProbe(info, true))
			fmt.Fprintf(&b, "  - Stop result: %s\n", describeStallStop(info, true))
			fmt.Fprintf(&b, "  - Original message ID: %s\n", info.OriginalMessageID)
		} else {
			fmt.Fprintf(&b, "- 成员：%s (@%s)\n", info.AgentName, info.AgentID)
			fmt.Fprintf(&b, "  - 连续静默：%s（最后真实进展：%s）\n", formatStallSilence(info.SilentFor), lastProgress)
			fmt.Fprintf(&b, "  - 最后活动：%s\n", activity)
			fmt.Fprintf(&b, "  - 探活结果：%s\n", describeStallProbe(info, false))
			fmt.Fprintf(&b, "  - 终止结果：%s\n", describeStallStop(info, false))
			fmt.Fprintf(&b, "  - 原消息 ID：%s\n", info.OriginalMessageID)
		}
	}
	if en {
		b.WriteString("\nBefore deciding next steps, inspect the member's worktree, Git state, and any side effects already produced (background processes, file edits, commits). Do NOT copy the original task and rerun it blindly.")
	} else {
		b.WriteString("\n要求：请先核查该成员工位、Git 状态与已执行的副作用（后台进程、文件改动、提交等），确认现状后再决定下一步；严禁直接复制原任务重跑。")
	}
	return strings.TrimSpace(b.String())
}

func formatStallRecoveryGoal(infos []stallRecoveryInfo, loc i18n.Locale) string {
	en := i18n.IsEnglish(loc)
	summary := formatStallRecoverySummary(infos, loc)
	if en {
		return fmt.Sprintf("A member stalled without real progress and was auto-stopped. Take over and verify:\n\n%s\n\nBefore deciding next steps, inspect the member's worktree, Git state, and any side effects already produced (background processes, file edits, commits). Do NOT copy the original task and rerun it blindly.", summary)
	}
	return fmt.Sprintf("成员长时间无真实进展并已自动止损，请接管核查：\n\n%s\n\n请先核查该成员工位、Git 状态与已执行的副作用（后台进程、文件改动、提交等），确认现状后再决定下一步；严禁直接复制原任务重跑。", summary)
}
