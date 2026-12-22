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
)

const (
	defaultStallProbeDelay     = 10 * time.Minute
	defaultStallWarnLead       = 10 * time.Minute
	defaultStallStopAfter      = 30 * time.Minute
	defaultStallReclaim        = 5 * time.Second
	stallProbeSteerTimeout     = 6 * time.Second
	stallProbePromptZH         = "系统检测到本轮长时间没有新进展。请检查正在执行的后台任务及子命令。如遇交互等待或已确认卡住，请安全终止该子命令，改用非交互方式继续。若任务正常运行，请简短报告实际进展并继续。不要重复执行已完成的操作。"
	stallProbePromptEN         = "The system detected no new progress for this turn for a long time. Please check any running background tasks and subcommands. If a subcommand is waiting for interaction or confirmed stuck, terminate it safely and continue in a non-interactive way. If the task is running normally, briefly report actual progress and continue. Do not repeat operations that already completed."
	stallRecoveryMarker        = "stall_recovery=1"
	stallPhaseProbing          = "probing"
	stallPhaseProbed           = "probed"
	stallPhaseProbeUnsupported = "probe_unsupported"
	stallPhaseProbeFailed      = "probe_failed"
	stallPhaseWarning          = "warning"
	stallPhaseStopping         = "stopping"
	stallPhaseStopFailed       = "stop_failed"
)

var (
	// ErrStallTargetMismatch reports that the target slot is no longer running
	// the given message turn (HTTP 409 Conflict).
	ErrStallTargetMismatch = errors.New("target agent turn is no longer running for this message")
	// ErrStallInvalidArgs reports malformed extend-wait input (HTTP 400).
	ErrStallInvalidArgs = errors.New("agentId and messageId are required")
	// ErrStallInvalidMinutes reports an out-of-range extend-wait duration (HTTP 400).
	ErrStallInvalidMinutes = errors.New("minutes must be between 1 and 120")
)

// StallOptions tunes the per-turn stall watchdog. Zero fields keep defaults;
// Now is injectable for deterministic tests (set once before turns start).
type StallOptions struct {
	ProbeDelay     time.Duration
	WarnLead       time.Duration
	StopAfter      time.Duration
	ReclaimTimeout time.Duration
	Tick           time.Duration
	Now            func() time.Time
}

func defaultStallOptions() StallOptions {
	return (StallOptions{}).normalized()
}

func (o StallOptions) normalized() StallOptions {
	if o.ProbeDelay <= 0 {
		o.ProbeDelay = defaultStallProbeDelay
	}
	if o.WarnLead <= 0 {
		o.WarnLead = defaultStallWarnLead
	}
	if o.StopAfter <= 0 {
		o.StopAfter = defaultStallStopAfter
	}
	if o.ReclaimTimeout <= 0 {
		o.ReclaimTimeout = defaultStallReclaim
	}
	return o
}

// SetStallOptions overrides stall watchdog thresholds/clock (primarily for tests).
// Call before starting turns: each turn snapshots its config at start.
func (e *Engine) SetStallOptions(opts StallOptions) {
	e.mu.Lock()
	e.stall = e.stall.merge(opts).normalized()
	e.mu.Unlock()
}

func (o StallOptions) merge(override StallOptions) StallOptions {
	if override.ProbeDelay > 0 {
		o.ProbeDelay = override.ProbeDelay
	}
	if override.WarnLead > 0 {
		o.WarnLead = override.WarnLead
	}
	if override.StopAfter > 0 {
		o.StopAfter = override.StopAfter
	}
	if override.ReclaimTimeout > 0 {
		o.ReclaimTimeout = override.ReclaimTimeout
	}
	if override.Tick > 0 {
		o.Tick = override.Tick
	}
	if override.Now != nil {
		o.Now = override.Now
	}
	return o
}

func stallTimeFrom(cfg StallOptions) time.Time {
	now := time.Now()
	if cfg.Now != nil {
		now = cfg.Now()
	}
	if now.IsZero() {
		now = time.Now()
	}
	return now.UTC()
}

func (e *Engine) stallNowLocked() time.Time {
	return stallTimeFrom(e.stall)
}

func (e *Engine) stallTickInterval() time.Duration {
	e.mu.Lock()
	tick := e.stall.Tick
	e.mu.Unlock()
	if tick <= 0 {
		return streamPersistInterval
	}
	return tick
}

func hasStallRecoveryMarker(note string) bool {
	return strings.Contains(note, stallRecoveryMarker)
}

func appendStallRecoveryMarker(note string) string {
	if hasStallRecoveryMarker(note) {
		return note
	}
	note = strings.TrimSpace(note)
	if note == "" {
		return stallRecoveryMarker
	}
	return note + "；" + stallRecoveryMarker
}

// inheritStallRecoveryMarker preserves the stall recovery budget marker across
// trigger-message chains (including normal handoffs from a recovery turn).
func inheritStallRecoveryMarker(note, triggerNote string) string {
	if hasStallRecoveryMarker(note) {
		return note
	}
	if hasStallRecoveryMarker(triggerNote) {
		return appendStallRecoveryMarker(note)
	}
	return note
}

func formatStallSilence(d time.Duration) string {
	if d < 0 {
		d = 0
	}
	totalMins := int(d / time.Minute)
	if totalMins < 1 {
		secs := int(d / time.Second)
		if secs < 1 {
			secs = 1
		}
		return fmt.Sprintf("%ds", secs)
	}
	if totalMins < 60 {
		return fmt.Sprintf("%dm", totalMins)
	}
	hrs := totalMins / 60
	rem := totalMins % 60
	if rem > 0 {
		return fmt.Sprintf("%dh%dm", hrs, rem)
	}
	return fmt.Sprintf("%dh", hrs)
}

func (s *agentSlot) lastProgressTime() time.Time {
	if s == nil {
		return time.Time{}
	}
	nano := s.stall.lastProgressAt.Load()
	if nano <= 0 {
		return time.Time{}
	}
	return time.Unix(0, nano).UTC()
}

func (s *agentSlot) resetStallLocked(now time.Time, opts StallOptions, stopEpoch uint64) {
	s.resetStallFields(now, now.Add(opts.StopAfter), stopEpoch)
}

func (s *agentSlot) clearStallLocked() {
	s.resetStallFields(time.Time{}, time.Time{}, 0)
}

func (s *agentSlot) resetStallFields(now, deadline time.Time, stopEpoch uint64) {
	st := &s.stall
	st.turnSeq++
	st.handleSeq = 0
	st.lastProgressAt.Store(0)
	if !now.IsZero() {
		st.lastProgressAt.Store(now.UnixNano())
	}
	st.phase = ""
	st.deadline = deadline
	st.note = ""
	st.probeSent = false
	st.probeGen++
	st.probeResult = ""
	st.probeNote = ""
	st.stopRequested = false
	st.stopAt = time.Time{}
	st.stopFailed = false
	st.manualCanceled = false
	st.stopEpoch = stopEpoch
}

// agentStatusPayloadLocked builds a unified active-agent SSE payload carrying
// the pure in-memory stall telemetry. Caller must hold e.mu.
func (e *Engine) agentStatusPayloadLocked(topicID, agentID, status, messageID string, extra map[string]any) map[string]any {
	data := map[string]any{
		"agentId": agentID,
		"status":  status,
	}
	if messageID != "" {
		data["messageId"] = messageID
	}
	if status != "idle" {
		if s := e.slots[slotKey{topicID: topicID, agentID: agentID}]; s != nil && s.busy {
			if !s.startedAt.IsZero() {
				data["startedAt"] = s.startedAt.Format(time.RFC3339Nano)
			}
			if !s.lastEventAt.IsZero() {
				data["lastEventAt"] = s.lastEventAt.Format(time.RFC3339Nano)
			}
			if lp := s.lastProgressTime(); !lp.IsZero() {
				data["lastProgressAt"] = lp.Format(time.RFC3339Nano)
			}
			data["stallPhase"] = s.stall.phase
			data["stallNote"] = s.stall.note
			if !s.stall.deadline.IsZero() {
				data["stallDeadlineAt"] = s.stall.deadline.Format(time.RFC3339Nano)
			}
		}
	}
	for k, v := range extra {
		data[k] = v
	}
	return data
}

// noteStallProgressLocked records genuine progress against the stall clock.
// The hot stream path only advances the atomic timestamp and rolling deadline;
// full stall-state clearing runs only when the turn was actually stalled.
// Caller must hold e.mu. Returns a non-nil edge recovery payload when needed.
func (tr *turnRunner) noteStallProgressLocked(s *agentSlot) map[string]any {
	if s == nil || !s.busy || tr.ctx.Err() != nil {
		return nil
	}
	st := &s.stall
	now := tr.e.stallNowLocked()
	st.lastProgressAt.Store(now.UnixNano())
	if st.stopRequested {
		return nil
	}
	wasStalled := st.phase != "" || st.probeSent || st.probeResult != ""
	st.deadline = now.Add(tr.e.stall.StopAfter)
	if !wasStalled {
		return nil
	}
	st.phase = ""
	st.note = ""
	st.probeSent = false
	st.probeResult = ""
	st.probeNote = ""
	st.probeGen++
	return tr.e.agentStatusPayloadLocked(tr.task.topicID, tr.agent.ID, "working", s.activeMsgID, nil)
}

func (tr *turnRunner) publishStallStatus(payload map[string]any) {
	if payload == nil || tr == nil || tr.e == nil {
		return
	}
	tr.e.broker.Publish(tr.task.topicID, SSEEvent{Type: "agent_status", Data: payload})
}

func (tr *turnRunner) stallStopReason(opts StallOptions, silent time.Duration) string {
	limit := formatStallSilence(opts.StopAfter)
	silence := formatStallSilence(silent)
	if i18n.IsEnglish(tr.turnLocale) {
		return fmt.Sprintf("No real progress for %s (limit %s); stopped automatically", silence, limit)
	}
	return fmt.Sprintf("长时间无真实进展（已连续静默 %s，超过自动止损时限 %s），已自动停止执行", silence, limit)
}

// formatStallPhaseNote is the single formatter for live stall telemetry and
// recovery summaries (zh/en). Clock times are never hardcoded here; the UI
// localizes stallDeadlineAt (RFC3339) itself.
func formatStallPhaseNote(phase, probeNote string, silent time.Duration, en bool) string {
	loc := i18n.LocaleZhCN
	if en {
		loc = i18n.LocaleEn
	}
	switch phase {
	case stallPhaseProbing:
		return i18n.Pick(loc, "已发送主动探活提示，等待回应", "Sent a mid-turn probe; waiting for a response")
	case stallPhaseProbed:
		return i18n.Pick(loc, "已发送探活提示，暂未收到真实进展", "Probe sent; no real progress yet")
	case stallPhaseProbeUnsupported:
		return i18n.Pick(loc, "当前适配器不支持回合中探活，仍会按止损时限自动停止", "This adapter cannot be probed mid-turn; automatic stop still applies")
	case stallPhaseProbeFailed:
		note := strings.TrimSpace(probeNote)
		if note != "" {
			return i18n.Pick(loc, "主动唤醒发送失败："+note, "Probe failed: "+note)
		}
		return i18n.Pick(loc, "主动唤醒发送失败", "Probe send failed")
	case stallPhaseWarning:
		label := formatStallSilence(silent)
		return fmt.Sprintf(i18n.Pick(loc,
			"已连续 %s 无真实进展，即将自动停止，可延长等待",
			"No real progress for %s; auto-stop is approaching, extend the wait if still working"), label)
	case stallPhaseStopping:
		return i18n.Pick(loc, "已到达自动止损时限，正在停止原回合并请求清理进程", "Stall deadline reached; stopping the turn and requesting process-tree cleanup")
	case stallPhaseStopFailed:
		// Terminal honest state: retry via /cancel is an idempotent force-kill retry;
		// PR 2 keeps manual-check guidance instead of a fake retry button.
		return i18n.Pick(loc, "已请求自动停止，但进程未在时限内完成回收，请人工检查", "Auto-stop requested but process cleanup did not finish in time; inspect manually")
	case "":
		return i18n.Pick(loc, "止损前未触发探活", "not triggered before stop")
	default:
		return i18n.Pick(loc, "已发送探活提示，暂未收到真实进展", "Probe sent; no real progress yet")
	}
}

func (tr *turnRunner) phaseNote(phase string, silent time.Duration, probeNote string) string {
	return formatStallPhaseNote(phase, probeNote, silent, i18n.IsEnglish(tr.turnLocale))
}

// checkStall runs from the existing per-turn flush ticker (no extra poller).
func (tr *turnRunner) checkStall() {
	if tr == nil || tr.e == nil || tr.slot == nil {
		return
	}
	e := tr.e
	key := slotKey{topicID: tr.task.topicID, agentID: tr.task.agentID}

	// Lock-free fast path: options are snapshotted at turn start, and only the
	// atomic progress timestamp is read. Active streaming turns return here.
	cfg := tr.stallCfg
	now := stallTimeFrom(cfg)
	if lastNano := tr.slot.stall.lastProgressAt.Load(); lastNano > 0 {
		silence := now.Sub(time.Unix(0, lastNano).UTC())
		trigger := cfg.ProbeDelay
		if cfg.StopAfter < trigger {
			trigger = cfg.StopAfter
		}
		if warnAt := cfg.StopAfter - cfg.WarnLead; warnAt < trigger {
			if warnAt < 0 {
				warnAt = 0
			}
			trigger = warnAt
		}
		if silence >= 0 && silence < trigger {
			return
		}
	}

	archiveChecked := false
	stopEpoch := uint64(0)
	for {
		e.mu.Lock()
		cfg = tr.stallCfg
		now = e.stallNowLocked()
		s := e.slots[key]
		if s == nil || s != tr.slot || !s.busy || s.stall.turnSeq != tr.turnSeq {
			e.mu.Unlock()
			return
		}
		st := &s.stall
		if st.manualCanceled {
			e.mu.Unlock()
			return
		}
		if st.stopRequested {
			if !st.stopFailed && now.Sub(st.stopAt) >= cfg.ReclaimTimeout {
				st.stopFailed = true
				st.phase = stallPhaseStopFailed
				st.note = tr.phaseNote(stallPhaseStopFailed, 0, "")
				payload := e.agentStatusPayloadLocked(tr.task.topicID, tr.agent.ID, "working", s.activeMsgID, nil)
				e.mu.Unlock()
				tr.publishStallStatus(payload)
				return
			}
			e.mu.Unlock()
			return
		}
		if tr.ctx.Err() != nil || e.draining || e.shuttingDown {
			e.mu.Unlock()
			return
		}
		lastProg := s.lastProgressTime()
		if lastProg.IsZero() {
			lastProg = s.startedAt
		}
		if st.deadline.IsZero() {
			st.deadline = lastProg.Add(cfg.StopAfter)
		}
		if !now.Before(st.deadline) {
			if !archiveChecked {
				// Recheck archive outside e.mu before committing auto-stop.
				archiveChecked = true
				stopEpoch = st.stopEpoch
				topicID := tr.task.topicID
				e.mu.Unlock()
				tp, err := e.store.GetTopic(context.Background(), topicID)
				if err != nil || tp.Archived {
					return
				}
				continue
			}
			if stopEpoch != e.topicStopEpoch[tr.task.topicID] || st.stopEpoch != e.topicStopEpoch[tr.task.topicID] {
				st.manualCanceled = true
				e.mu.Unlock()
				return
			}
			silentFor := now.Sub(lastProg)
			if silentFor < 0 {
				silentFor = 0
			}
			st.stopRequested = true
			st.stopAt = now
			st.phase = stallPhaseStopping
			st.note = tr.phaseNote(stallPhaseStopping, silentFor, st.probeNote)
			s.cancelReason = tr.stallStopReason(cfg, silentFor)
			st.probeGen++
			stopCancel := s.active
			payload := e.agentStatusPayloadLocked(tr.task.topicID, tr.agent.ID, "working", s.activeMsgID, nil)
			e.mu.Unlock()
			tr.publishStallStatus(payload)
			if stopCancel != nil {
				stopCancel()
			}
			applog.Info("engine", "stall.stop", "topic", applog.ShortID(tr.task.topicID), "agent", tr.agent.ID, "silent", silentFor.String())
			return
		}

		silentFor := now.Sub(lastProg)
		if silentFor < 0 {
			silentFor = 0
		}
		var (
			publishData map[string]any
			launchProbe bool
			probeHandle runtime.RunHandle
			probeGen    uint64
		)

		// Probe once per silence segment at ProbeDelay.
		changed := false
		if !st.probeSent && silentFor >= cfg.ProbeDelay {
			st.probeSent = true
			st.probeGen++
			st.phase = stallPhaseProbing
			st.note = tr.phaseNote(stallPhaseProbing, silentFor, "")
			st.probeResult = stallPhaseProbing
			st.probeNote = ""
			probeGen = st.probeGen
			probeHandle = s.handle
			if probeHandle == nil {
				st.phase = stallPhaseProbeFailed
				st.probeResult = stallPhaseProbeFailed
				st.probeNote = "尚未绑定运行句柄"
				st.note = tr.phaseNote(stallPhaseProbeFailed, silentFor, st.probeNote)
			} else {
				launchProbe = true
				e.wg.Add(1)
			}
			changed = true
		}

		// Warning when within WarnLead of the deadline; re-arms after extend-wait.
		if !now.Before(st.deadline.Add(-cfg.WarnLead)) && st.phase != stallPhaseWarning {
			st.phase = stallPhaseWarning
			st.note = tr.phaseNote(stallPhaseWarning, silentFor, st.probeNote)
			changed = true
		}

		if changed {
			publishData = e.agentStatusPayloadLocked(tr.task.topicID, tr.agent.ID, "working", s.activeMsgID, nil)
		}
		if launchProbe {
			go e.runStallProbe(key, st.turnSeq, st.handleSeq, probeHandle, s.activeMsgID, probeGen, tr.turnLocale)
		}
		e.mu.Unlock()

		tr.publishStallStatus(publishData)
		return
	}
}

func (e *Engine) runStallProbe(key slotKey, turnSeq, handleSeq uint64, handle runtime.RunHandle, msgID string, gen uint64, loc i18n.Locale) {
	defer e.wg.Done()
	e.mu.Lock()
	s := e.slots[key]
	allowed := s != nil && s.busy && s.stall.turnSeq == turnSeq && s.stall.handleSeq == handleSeq && s.handle == handle &&
		s.activeMsgID == msgID && s.stall.probeGen == gen &&
		(s.stall.phase == stallPhaseProbing || s.stall.phase == stallPhaseWarning) &&
		!s.stall.manualCanceled && !s.stall.stopRequested
	e.mu.Unlock()
	if !allowed {
		return
	}

	prompt := stallProbePromptZH
	if i18n.IsEnglish(loc) {
		prompt = stallProbePromptEN
	}
	probeCtx, cancel := context.WithTimeout(context.Background(), stallProbeSteerTimeout)
	err := handle.Steer(probeCtx, prompt)
	cancel()

	phase := stallPhaseProbed
	note := ""
	switch {
	case err == nil:
		phase = stallPhaseProbed
	case errors.Is(err, runtime.ErrSteerUnsupported):
		phase = stallPhaseProbeUnsupported
	default:
		phase = stallPhaseProbeFailed
		note = singleLineErr(err.Error())
	}
	if len(note) > 120 {
		note = truncateRunes(note, 120)
	}

	e.mu.Lock()
	s = e.slots[key]
	if s == nil || !s.busy || s.stall.turnSeq != turnSeq || s.stall.handleSeq != handleSeq || s.stall.probeGen != gen || s.activeMsgID != msgID {
		e.mu.Unlock()
		return
	}
	st := &s.stall
	st.probeResult = phase
	st.probeNote = note
	var payload map[string]any
	if st.phase == stallPhaseProbing && !st.stopRequested && !st.manualCanceled {
		st.phase = phase
		st.note = formatStallPhaseNote(phase, note, 0, i18n.IsEnglish(loc))
		payload = e.agentStatusPayloadLocked(key.topicID, key.agentID, "working", s.activeMsgID, nil)
	}
	e.mu.Unlock()
	if payload != nil {
		e.broker.Publish(key.topicID, SSEEvent{Type: "agent_status", Data: payload})
	}
}

// ExtendWaitInput describes a pure in-memory extension of the current turn's
// stall deadline.
type ExtendWaitInput struct {
	TopicID   string `json:"topicId"`
	AgentID   string `json:"agentId"`
	MessageID string `json:"messageId"`
	Minutes   int    `json:"minutes"`
}

// ExtendWaitResult is returned by POST /api/v1/topics/{id}/extend-wait.
type ExtendWaitResult struct {
	OK              bool      `json:"ok"`
	AgentID         string    `json:"agentId"`
	MessageID       string    `json:"messageId"`
	StallDeadlineAt time.Time `json:"stallDeadlineAt"`
}

// ExtendAgentWait extends the current stall deadline by minutes for the active
// turn bound to (agentID, messageID). It never persists state or patches the DB.
func (e *Engine) ExtendAgentWait(ctx context.Context, in ExtendWaitInput) (ExtendWaitResult, error) {
	agentID := strings.TrimSpace(in.AgentID)
	messageID := strings.TrimSpace(in.MessageID)
	if agentID == "" || messageID == "" {
		return ExtendWaitResult{}, ErrStallInvalidArgs
	}
	if in.Minutes <= 0 || in.Minutes > 120 {
		return ExtendWaitResult{}, ErrStallInvalidMinutes
	}
	topicID := strings.TrimSpace(in.TopicID)
	if topicID == "" {
		return ExtendWaitResult{}, ErrStallInvalidArgs
	}
	if _, err := e.store.GetTopic(ctx, topicID); err != nil {
		return ExtendWaitResult{}, err
	}

	key := slotKey{topicID: topicID, agentID: agentID}
	extend := time.Duration(in.Minutes) * time.Minute

	e.mu.Lock()
	s := e.slots[key]
	if s == nil || !s.busy || s.activeMsgID == "" || s.activeMsgID != messageID ||
		s.stall.stopRequested || s.stall.manualCanceled || s.stall.phase == stallPhaseStopFailed {
		e.mu.Unlock()
		return ExtendWaitResult{}, ErrStallTargetMismatch
	}
	now := e.stallNowLocked()
	base := s.stall.deadline
	if base.Before(now) {
		base = now
	}
	if base.IsZero() {
		base = now
	}
	s.stall.deadline = base.Add(extend)
	if s.stall.phase == stallPhaseWarning {
		s.stall.phase = ""
		s.stall.note = ""
	}
	deadline := s.stall.deadline
	payload := e.agentStatusPayloadLocked(topicID, agentID, "working", messageID, nil)
	e.mu.Unlock()

	e.broker.Publish(topicID, SSEEvent{Type: "agent_status", Data: payload})
	return ExtendWaitResult{
		OK:              true,
		AgentID:         agentID,
		MessageID:       messageID,
		StallDeadlineAt: deadline,
	}, nil
}
