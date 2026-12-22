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
// Now is injectable for deterministic tests.
type StallOptions struct {
	ProbeDelay     time.Duration
	WarnLead       time.Duration
	StopAfter      time.Duration
	ReclaimTimeout time.Duration
	Tick           time.Duration
	Now            func() time.Time
}

type stallConfig struct {
	ProbeDelay     time.Duration
	WarnLead       time.Duration
	StopAfter      time.Duration
	ReclaimTimeout time.Duration
	Tick           time.Duration
	Now            func() time.Time
}

func defaultStallConfig() stallConfig {
	return stallConfig{
		ProbeDelay:     defaultStallProbeDelay,
		WarnLead:       defaultStallWarnLead,
		StopAfter:      defaultStallStopAfter,
		ReclaimTimeout: defaultStallReclaim,
	}
}

func (c stallConfig) normalized() stallConfig {
	if c.ProbeDelay <= 0 {
		c.ProbeDelay = defaultStallProbeDelay
	}
	if c.WarnLead <= 0 {
		c.WarnLead = defaultStallWarnLead
	}
	if c.StopAfter <= 0 {
		c.StopAfter = defaultStallStopAfter
	}
	if c.ReclaimTimeout <= 0 {
		c.ReclaimTimeout = defaultStallReclaim
	}
	return c
}

// SetStallOptions overrides stall watchdog thresholds/clock (primarily for tests).
func (e *Engine) SetStallOptions(opts StallOptions) {
	e.mu.Lock()
	cfg := e.stall
	if opts.ProbeDelay > 0 {
		cfg.ProbeDelay = opts.ProbeDelay
	}
	if opts.WarnLead > 0 {
		cfg.WarnLead = opts.WarnLead
	}
	if opts.StopAfter > 0 {
		cfg.StopAfter = opts.StopAfter
	}
	if opts.ReclaimTimeout > 0 {
		cfg.ReclaimTimeout = opts.ReclaimTimeout
	}
	if opts.Tick > 0 {
		cfg.Tick = opts.Tick
	}
	if opts.Now != nil {
		cfg.Now = opts.Now
	}
	e.stall = cfg.normalized()
	e.mu.Unlock()
}

func (e *Engine) stallConfigLocked() stallConfig {
	return e.stall.normalized()
}

func (e *Engine) stallNowLocked(cfg stallConfig) time.Time {
	var now time.Time
	if cfg.Now != nil {
		now = cfg.Now()
	} else {
		now = time.Now()
	}
	if now.IsZero() {
		now = time.Now()
	}
	return now.UTC()
}

func (e *Engine) stallNow() time.Time {
	e.mu.Lock()
	cfg := e.stallConfigLocked()
	now := e.stallNowLocked(cfg)
	e.mu.Unlock()
	return now
}

func (e *Engine) stallTickInterval() time.Duration {
	e.mu.Lock()
	tick := e.stallConfigLocked().Tick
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
	nano := s.lastProgressAt.Load()
	if nano <= 0 {
		return time.Time{}
	}
	return time.Unix(0, nano).UTC()
}

func (s *agentSlot) resetStallLocked(now time.Time, cfg stallConfig, stopEpoch uint64) {
	s.turnSeq++
	s.handleSeq = 0
	s.lastProgressAt.Store(now.UnixNano())
	s.stallPhase = ""
	s.stallDeadlineAt = now.Add(cfg.StopAfter)
	s.stallNote = ""
	s.stallProbeSent = false
	s.stallProbeGen++
	s.stallProbeResult = ""
	s.stallProbeNote = ""
	s.stallWarned = false
	s.stallStopRequested = false
	s.stallStopAt = time.Time{}
	s.stallStopFailed = false
	s.stallAutoStopped = false
	s.stallManualCanceled = false
	s.stallStopEpoch = stopEpoch
}

func (s *agentSlot) clearStallLocked() {
	s.lastProgressAt.Store(0)
	s.stallPhase = ""
	s.stallDeadlineAt = time.Time{}
	s.stallNote = ""
	s.stallProbeSent = false
	s.stallProbeGen++
	s.stallProbeResult = ""
	s.stallProbeNote = ""
	s.stallWarned = false
	s.stallStopRequested = false
	s.stallStopAt = time.Time{}
	s.stallStopFailed = false
	s.stallAutoStopped = false
	s.stallManualCanceled = false
	s.stallStopEpoch = 0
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
			data["stallPhase"] = s.stallPhase
			data["stallNote"] = s.stallNote
			if !s.stallDeadlineAt.IsZero() {
				data["stallDeadlineAt"] = s.stallDeadlineAt.Format(time.RFC3339Nano)
			}
		}
	}
	for k, v := range extra {
		data[k] = v
	}
	return data
}

// noteStallProgressLocked records genuine progress against the stall clock and
// clears any active stall state. Caller must hold e.mu. The returned payload is
// a non-nil edge recovery broadcast when stall state was previously active.
func (tr *turnRunner) noteStallProgressLocked(s *agentSlot) map[string]any {
	if s == nil || !s.busy || tr.ctx.Err() != nil {
		return nil
	}
	e := tr.e
	cfg := e.stallConfigLocked()
	now := e.stallNowLocked(cfg)
	s.lastProgressAt.Store(now.UnixNano())
	if s.stallStopRequested {
		return nil
	}
	wasStalled := s.stallPhase != "" || s.stallProbeSent || s.stallWarned || s.stallProbeResult != ""
	s.stallDeadlineAt = now.Add(cfg.StopAfter)
	s.stallPhase = ""
	s.stallNote = ""
	s.stallProbeSent = false
	s.stallProbeResult = ""
	s.stallProbeNote = ""
	s.stallWarned = false
	s.stallProbeGen++
	if !wasStalled {
		return nil
	}
	return e.agentStatusPayloadLocked(tr.task.topicID, tr.agent.ID, "working", s.activeMsgID, nil)
}

func (tr *turnRunner) noteRealProgress() {
	if tr == nil || tr.e == nil || tr.slot == nil {
		return
	}
	tr.e.mu.Lock()
	payload := tr.noteStallProgressLocked(tr.slot)
	tr.e.mu.Unlock()
	if payload != nil {
		tr.e.broker.Publish(tr.task.topicID, SSEEvent{Type: "agent_status", Data: payload})
	}
}

func (tr *turnRunner) publishStallStatus(payload map[string]any) {
	if payload == nil || tr == nil || tr.e == nil {
		return
	}
	tr.e.broker.Publish(tr.task.topicID, SSEEvent{Type: "agent_status", Data: payload})
}

func (tr *turnRunner) stallProbePrompt() string {
	if i18n.IsEnglish(tr.turnLocale) {
		return stallProbePromptEN
	}
	return stallProbePromptZH
}

func (tr *turnRunner) stallStopReason(cfg stallConfig, silent time.Duration) string {
	limit := formatStallSilence(cfg.StopAfter)
	silence := formatStallSilence(silent)
	if i18n.IsEnglish(tr.turnLocale) {
		return fmt.Sprintf("No real progress for %s (limit %s); stopped automatically", silence, limit)
	}
	return fmt.Sprintf("长时间无真实进展（已连续静默 %s，超过自动止损时限 %s），已自动停止执行", silence, limit)
}

func (tr *turnRunner) stallNoteForPhase(phase string, cfg stallConfig, deadline time.Time, silent time.Duration, probeResult string, probeNote string) string {
	en := i18n.IsEnglish(tr.turnLocale)
	switch phase {
	case stallPhaseProbing:
		if en {
			return "Sent a mid-turn probe; waiting for a response"
		}
		return "已发送主动探活提示，等待回应"
	case stallPhaseProbed:
		if en {
			return "Probe sent; no real progress yet"
		}
		return "已发送探活提示，暂未收到真实进展"
	case stallPhaseProbeUnsupported:
		if en {
			return "This adapter cannot be probed mid-turn; automatic stop still applies"
		}
		return "当前适配器不支持回合中探活，仍会按止损时限自动停止"
	case stallPhaseProbeFailed:
		if en {
			if strings.TrimSpace(probeNote) != "" {
				return "Probe failed: " + probeNote
			}
			return "Probe send failed"
		}
		if strings.TrimSpace(probeNote) != "" {
			return "主动唤醒发送失败：" + probeNote
		}
		return "主动唤醒发送失败"
	case stallPhaseWarning:
		silence := formatStallSilence(silent)
		at := deadline.Format("15:04")
		if en {
			return fmt.Sprintf("No real progress for %s; auto-stop scheduled around %s", silence, at)
		}
		return fmt.Sprintf("已连续 %s 无真实进展，预计 %s 自动停止，可延长等待", silence, at)
	case stallPhaseStopping:
		if en {
			return "Stall deadline reached; stopping the turn and reclaiming its process tree"
		}
		return "已到达自动止损时限，正在停止原回合并回收进程"
	case stallPhaseStopFailed:
		if en {
			return "Auto-stop requested but process reclamation did not finish in time; manual check required"
		}
		return "已请求自动停止，但进程未在时限内完成回收，请人工检查"
	}
	if en {
		return "Probe sent; no real progress yet"
	}
	return "已发送探活提示，暂未收到真实进展"
}

// checkStall runs from the existing per-turn flush ticker (no extra poller).
func (tr *turnRunner) checkStall() {
	if tr == nil || tr.e == nil || tr.slot == nil {
		return
	}
	e := tr.e
	key := slotKey{topicID: tr.task.topicID, agentID: tr.task.agentID}

	// First pass: gather state and decide whether an archived-topic recheck is needed.
	e.mu.Lock()
	cfg := e.stallConfigLocked()
	now := e.stallNowLocked(cfg)
	s := e.slots[key]
	if s == nil || s != tr.slot || !s.busy || s.turnSeq != tr.turnSeq {
		e.mu.Unlock()
		return
	}
	if s.stallManualCanceled {
		e.mu.Unlock()
		return
	}
	if s.stallStopRequested {
		if !s.stallStopFailed && now.Sub(s.stallStopAt) >= cfg.ReclaimTimeout {
			s.stallStopFailed = true
			s.stallPhase = stallPhaseStopFailed
			s.stallNote = tr.stallNoteForPhase(stallPhaseStopFailed, cfg, s.stallDeadlineAt, 0, s.stallProbeResult, s.stallProbeNote)
			payload := e.agentStatusPayloadLocked(tr.task.topicID, tr.agent.ID, "working", s.activeMsgID, nil)
			e.mu.Unlock()
			tr.publishStallStatus(payload)
			return
		}
		e.mu.Unlock()
		return
	}
	if tr.ctx.Err() != nil {
		e.mu.Unlock()
		return
	}
	if e.draining || e.shuttingDown {
		e.mu.Unlock()
		return
	}
	lastProg := s.lastProgressTime()
	if lastProg.IsZero() {
		lastProg = s.startedAt
	}
	if s.stallDeadlineAt.IsZero() {
		s.stallDeadlineAt = lastProg.Add(cfg.StopAfter)
	}
	deadlinePassed := !now.Before(s.stallDeadlineAt)
	epoch := s.stallStopEpoch
	e.mu.Unlock()

	if deadlinePassed {
		// Recheck archive outside e.mu before committing auto-stop.
		tp, err := e.store.GetTopic(context.Background(), tr.task.topicID)
		if err != nil || tp.Archived {
			return
		}
	}

	e.mu.Lock()
	cfg = e.stallConfigLocked()
	now = e.stallNowLocked(cfg)
	s = e.slots[key]
	if s == nil || s != tr.slot || !s.busy || s.turnSeq != tr.turnSeq || tr.ctx.Err() != nil ||
		s.stallManualCanceled || s.stallStopRequested || e.draining || e.shuttingDown {
		e.mu.Unlock()
		return
	}
	lastProg = s.lastProgressTime()
	if lastProg.IsZero() {
		lastProg = s.startedAt
	}
	if s.stallDeadlineAt.IsZero() {
		s.stallDeadlineAt = lastProg.Add(cfg.StopAfter)
	}
	silentFor := now.Sub(lastProg)
	if silentFor < 0 {
		silentFor = 0
	}

	var (
		publishData    map[string]any
		launchProbe    bool
		probeHandle    runtime.RunHandle
		probeMsgID     string
		probeGen       uint64
		probeTurnSeq   uint64
		probeHandleSeq uint64
		stopCancel     context.CancelFunc
	)

	if !now.Before(s.stallDeadlineAt) {
		if epoch != e.topicStopEpoch[tr.task.topicID] || s.stallStopEpoch != e.topicStopEpoch[tr.task.topicID] {
			s.stallManualCanceled = true
			e.mu.Unlock()
			return
		}
		s.stallStopRequested = true
		s.stallStopAt = now
		s.stallAutoStopped = true
		s.stallPhase = stallPhaseStopping
		s.stallNote = tr.stallNoteForPhase(stallPhaseStopping, cfg, s.stallDeadlineAt, silentFor, s.stallProbeResult, s.stallProbeNote)
		s.cancelReason = tr.stallStopReason(cfg, silentFor)
		s.stallProbeGen++
		stopCancel = s.active
		publishData = e.agentStatusPayloadLocked(tr.task.topicID, tr.agent.ID, "working", s.activeMsgID, nil)
		e.mu.Unlock()
		tr.publishStallStatus(publishData)
		if stopCancel != nil {
			stopCancel()
		}
		applog.Info("engine", "stall.stop", "topic", applog.ShortID(tr.task.topicID), "agent", tr.agent.ID, "silent", silentFor.String())
		return
	}

	// Probe once per silence segment at ProbeDelay.
	changed := false
	if !s.stallProbeSent && silentFor >= cfg.ProbeDelay {
		s.stallProbeSent = true
		s.stallProbeGen++
		s.stallPhase = stallPhaseProbing
		s.stallNote = tr.stallNoteForPhase(stallPhaseProbing, cfg, s.stallDeadlineAt, silentFor, "", "")
		s.stallProbeResult = stallPhaseProbing
		s.stallProbeNote = ""
		probeGen = s.stallProbeGen
		probeTurnSeq = s.turnSeq
		probeHandleSeq = s.handleSeq
		probeMsgID = s.activeMsgID
		probeHandle = s.handle
		if probeHandle == nil {
			s.stallPhase = stallPhaseProbeFailed
			s.stallProbeResult = stallPhaseProbeFailed
			s.stallProbeNote = "尚未绑定运行句柄"
			s.stallNote = tr.stallNoteForPhase(stallPhaseProbeFailed, cfg, s.stallDeadlineAt, silentFor, s.stallProbeResult, s.stallProbeNote)
			launchProbe = false
		} else {
			launchProbe = true
			e.wg.Add(1)
		}
		changed = true
	}

	// Warning when within WarnLead of the deadline; re-arms after extend-wait.
	if !now.Before(s.stallDeadlineAt.Add(-cfg.WarnLead)) && s.stallPhase != stallPhaseWarning {
		s.stallPhase = stallPhaseWarning
		s.stallWarned = true
		s.stallNote = tr.stallNoteForPhase(stallPhaseWarning, cfg, s.stallDeadlineAt, silentFor, s.stallProbeResult, s.stallProbeNote)
		changed = true
	}

	if changed {
		publishData = e.agentStatusPayloadLocked(tr.task.topicID, tr.agent.ID, "working", s.activeMsgID, nil)
	}
	e.mu.Unlock()

	tr.publishStallStatus(publishData)
	if launchProbe {
		go e.runStallProbe(key, probeTurnSeq, probeHandleSeq, probeHandle, probeMsgID, probeGen, tr.turnLocale)
	}
}

func (e *Engine) runStallProbe(key slotKey, turnSeq, handleSeq uint64, handle runtime.RunHandle, msgID string, gen uint64, loc i18n.Locale) {
	defer e.wg.Done()
	e.mu.Lock()
	s := e.slots[key]
	allowed := s != nil && s.busy && s.turnSeq == turnSeq && s.handleSeq == handleSeq && s.handle == handle &&
		s.activeMsgID == msgID && s.stallProbeGen == gen && s.stallPhase == stallPhaseProbing &&
		!s.stallManualCanceled && !s.stallStopRequested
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
	if s == nil || !s.busy || s.turnSeq != turnSeq || s.handleSeq != handleSeq || s.stallProbeGen != gen || s.activeMsgID != msgID {
		e.mu.Unlock()
		return
	}
	s.stallProbeResult = phase
	s.stallProbeNote = note
	var payload map[string]any
	if s.stallPhase == stallPhaseProbing && !s.stallStopRequested && !s.stallManualCanceled {
		s.stallPhase = phase
		s.stallNote = formatStallProbeResultNote(phase, note, loc)
		payload = e.agentStatusPayloadLocked(key.topicID, key.agentID, "working", s.activeMsgID, nil)
	}
	e.mu.Unlock()
	if payload != nil {
		e.broker.Publish(key.topicID, SSEEvent{Type: "agent_status", Data: payload})
	}
}

func formatStallProbeResultNote(phase, note string, loc i18n.Locale) string {
	en := i18n.IsEnglish(loc)
	switch phase {
	case stallPhaseProbed:
		if en {
			return "Probe sent; waiting for real progress"
		}
		return "已发送探活提示，暂未收到真实进展"
	case stallPhaseProbeUnsupported:
		if en {
			return "This adapter cannot be probed mid-turn; automatic stop still applies"
		}
		return "当前适配器不支持回合中探活，仍会按止损时限自动停止"
	case stallPhaseProbeFailed:
		if en {
			if note != "" {
				return "Probe failed: " + note
			}
			return "Probe send failed"
		}
		if note != "" {
			return "主动唤醒发送失败：" + note
		}
		return "主动唤醒发送失败"
	default:
		return ""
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
		s.stallStopRequested || s.stallManualCanceled || s.stallPhase == stallPhaseStopFailed {
		e.mu.Unlock()
		return ExtendWaitResult{}, ErrStallTargetMismatch
	}
	cfg := e.stallConfigLocked()
	now := e.stallNowLocked(cfg)
	base := s.stallDeadlineAt
	if base.Before(now) {
		base = now
	}
	if base.IsZero() {
		base = now
	}
	s.stallDeadlineAt = base.Add(extend)
	s.stallWarned = false
	if s.stallPhase == stallPhaseWarning {
		s.stallPhase = ""
		s.stallNote = ""
	}
	deadline := s.stallDeadlineAt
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
