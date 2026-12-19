package engine

import (
	"context"
	"encoding/json"
	"fmt"
	"sort"
	"strings"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/applog"
	"github.com/meow-club/clowder-ai-air/internal/i18n"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

const (
	// PlannedRestartSettingKey is the one-shot short-TTL settings key used to carry
	// active public turns across a planned cold restart/update (no extra SQLite table).
	PlannedRestartSettingKey = "planned_restart_handover"

	// PlannedRestartTTL bounds how long a planned-restart handover manifest stays valid.
	PlannedRestartTTL = 5 * time.Minute

	plannedRestartManifestVersion = 1
	defaultPlannedRestartStagger  = 250 * time.Millisecond
)

// PlannedRestartTurn records one active local public agent turn interrupted by a
// planned cold restart/update so the successor instance can safely resume it.
type PlannedRestartTurn struct {
	TopicID              string `json:"topicId"`
	AgentID              string `json:"agentId"`
	InterruptedMessageID string `json:"interruptedMessageId,omitempty"`
	ReturnToAgentID      string `json:"returnToAgentId,omitempty"`
	HopDepth             int    `json:"hopDepth,omitempty"`
}

// PlannedRestartManifest is the one-shot handover snapshot persisted into the
// existing `settings` table right before a planned cold restart/update.
type PlannedRestartManifest struct {
	Version   int                  `json:"version"`
	Reason    string               `json:"reason,omitempty"`
	CreatedAt time.Time            `json:"createdAt"`
	ExpiresAt time.Time            `json:"expiresAt"`
	Turns     []PlannedRestartTurn `json:"turns"`
}

// IsExpired reports whether the planned-restart manifest is past its TTL at now.
func (m PlannedRestartManifest) IsExpired(now time.Time) bool {
	if !m.ExpiresAt.IsZero() {
		return now.After(m.ExpiresAt)
	}
	if !m.CreatedAt.IsZero() {
		return now.After(m.CreatedAt.Add(PlannedRestartTTL))
	}
	return true
}

func plannedRestartCancelMessage(loc i18n.Locale) string {
	return i18n.Pick(
		loc,
		"服务更新重启中，新版本启动后将自动续接",
		"Service restarting for update; will auto-resume after restart",
	)
}

func plannedRestartRoutingNote(loc i18n.Locale) string {
	return i18n.Pick(loc, "重启自动续接", "Auto-resumed after restart")
}

func plannedRestartContinuationContent(loc i18n.Locale, agentDisplayName string) string {
	name := strings.TrimSpace(agentDisplayName)
	if name == "" {
		name = "Agent"
	}
	return i18n.Pick(
		loc,
		fmt.Sprintf(
			"服务更新重启完成，自动续接 @%s 被中断的回合：请先核对当前工作区文件、历史消息与已产生结果，不要重复执行已完成或带副作用的操作（如提交、删除、发版），直接从断点继续完成剩余工作；若已完成请简短汇报。",
			name,
		),
		fmt.Sprintf(
			"Service restart completed; automatically resuming @%s's interrupted turn. First check the current workspace files, conversation history, and existing outputs. Do not repeat completed or side-effectful operations (such as commits, deletions, or releases). Continue directly from where you left off, or report briefly if the work is already complete.",
			name,
		),
	)
}

// SetPlannedRestartStagger overrides the delay between dispatching multiple resumed
// turns after a planned restart (used in deterministic tests).
func (e *Engine) SetPlannedRestartStagger(d time.Duration) {
	e.mu.Lock()
	if d < 0 {
		d = 0
	}
	e.plannedRestartStagger = d
	e.mu.Unlock()
}

// PreparePlannedRestart synchronously flushes all active streams, snapshots currently
// running local public turns (excluding upstream hot-handover slots), persists a
// one-shot short-TTL manifest into `settings`, and marks the engine so subsequent
// shutdown cancellation records a clear planned-restart interruption reason.
func (e *Engine) PreparePlannedRestart(ctx context.Context, reason string) (PlannedRestartManifest, error) {
	if ctx == nil {
		ctx = context.Background()
	}
	e.FlushActiveStreams()

	now := time.Now().UTC()
	trimmedReason := strings.TrimSpace(reason)

	e.mu.Lock()
	turns := make([]PlannedRestartTurn, 0, len(e.slots))
	for k, s := range e.slots {
		if s == nil || !s.busy {
			continue
		}
		if normalizeChannel(s.activeChannel) != store.ChannelPublic {
			continue
		}
		turns = append(turns, PlannedRestartTurn{
			TopicID:              k.topicID,
			AgentID:              k.agentID,
			InterruptedMessageID: s.activeMsgID,
			ReturnToAgentID:      s.activeReturnTo,
			HopDepth:             s.hopDepth,
		})
	}
	sort.Slice(turns, func(i, j int) bool {
		if turns[i].TopicID != turns[j].TopicID {
			return turns[i].TopicID < turns[j].TopicID
		}
		return turns[i].AgentID < turns[j].AgentID
	})
	e.plannedRestartActive = true
	e.plannedRestartReason = trimmedReason
	e.mu.Unlock()

	manifest := PlannedRestartManifest{
		Version:   plannedRestartManifestVersion,
		Reason:    trimmedReason,
		CreatedAt: now,
		ExpiresAt: now.Add(PlannedRestartTTL),
		Turns:     turns,
	}
	raw, err := json.Marshal(manifest)
	if err != nil {
		return PlannedRestartManifest{}, fmt.Errorf("marshal planned restart manifest: %w", err)
	}
	if err := e.store.SetSetting(ctx, PlannedRestartSettingKey, string(raw)); err != nil {
		return PlannedRestartManifest{}, fmt.Errorf("persist planned restart manifest: %w", err)
	}
	applog.Info("engine", "planned_restart.prepared", "reason", trimmedReason, "turns", len(turns))
	return manifest, nil
}

// ClearPlannedRestart removes any pending planned-restart manifest and resets the
// engine's planned-restart shutdown flag (used when a scheduled relaunch fails).
func (e *Engine) ClearPlannedRestart(ctx context.Context) error {
	if ctx == nil {
		ctx = context.Background()
	}
	e.mu.Lock()
	e.plannedRestartActive = false
	e.plannedRestartReason = ""
	e.mu.Unlock()
	return e.store.DeleteSetting(ctx, PlannedRestartSettingKey)
}

// ConsumePlannedRestartManifest atomically reads and deletes the one-shot planned
// restart manifest from `settings`. Expired manifests are discarded and return ok=false.
func ConsumePlannedRestartManifest(ctx context.Context, st *store.Store) (PlannedRestartManifest, bool, error) {
	if st == nil {
		return PlannedRestartManifest{}, false, nil
	}
	if ctx == nil {
		ctx = context.Background()
	}
	raw, found, err := st.ConsumeSetting(ctx, PlannedRestartSettingKey)
	if err != nil || !found {
		return PlannedRestartManifest{}, false, err
	}
	if strings.TrimSpace(raw) == "" {
		return PlannedRestartManifest{}, false, nil
	}
	var manifest PlannedRestartManifest
	if err := json.Unmarshal([]byte(raw), &manifest); err != nil {
		return PlannedRestartManifest{}, false, fmt.Errorf("decode planned restart manifest: %w", err)
	}
	if manifest.IsExpired(time.Now().UTC()) {
		applog.Info("engine", "planned_restart.expired", "reason", manifest.Reason, "turns", len(manifest.Turns))
		return PlannedRestartManifest{}, false, nil
	}
	return manifest, true, nil
}

// RecoverPlannedRestartTurns asynchronously resumes eligible interrupted public turns
// from a consumed planned-restart manifest with slight staggering so server startup is
// never blocked. Single turn failures are logged and never abort other turns.
func (e *Engine) RecoverPlannedRestartTurns(ctx context.Context, manifest PlannedRestartManifest, skipTopicIDs []string) {
	if len(manifest.Turns) == 0 {
		return
	}
	if ctx == nil {
		ctx = context.Background()
	}

	skipTopics := make(map[string]bool, len(skipTopicIDs))
	for _, id := range skipTopicIDs {
		if id = strings.TrimSpace(id); id != "" {
			skipTopics[id] = true
		}
	}

	seen := make(map[slotKey]bool, len(manifest.Turns))
	deduped := make([]PlannedRestartTurn, 0, len(manifest.Turns))
	manifestInterruptedMsgIDs := make(map[string]bool, len(manifest.Turns))
	for _, turn := range manifest.Turns {
		turn.TopicID = strings.TrimSpace(turn.TopicID)
		turn.AgentID = strings.TrimSpace(turn.AgentID)
		turn.InterruptedMessageID = strings.TrimSpace(turn.InterruptedMessageID)
		turn.ReturnToAgentID = strings.TrimSpace(turn.ReturnToAgentID)
		if turn.InterruptedMessageID != "" {
			manifestInterruptedMsgIDs[turn.InterruptedMessageID] = true
		}
		if turn.TopicID == "" || turn.AgentID == "" {
			continue
		}
		key := slotKey{topicID: turn.TopicID, agentID: turn.AgentID}
		if seen[key] {
			continue
		}
		seen[key] = true
		deduped = append(deduped, turn)
	}
	if len(deduped) == 0 {
		return
	}

	e.mu.Lock()
	if e.shuttingDown {
		e.mu.Unlock()
		return
	}
	stagger := e.plannedRestartStagger
	shutdownCh := e.shutdownCh
	e.wg.Add(1)
	e.mu.Unlock()

	go func() {
		defer e.wg.Done()
		batchCreatedMsgIDs := make(map[string]bool, len(deduped))
		dispatched := 0
		for _, turn := range deduped {
			if dispatched > 0 && stagger > 0 {
				timer := time.NewTimer(stagger)
				select {
				case <-timer.C:
				case <-shutdownCh:
					timer.Stop()
					return
				case <-ctx.Done():
					timer.Stop()
					return
				}
			}
			if e.recoverOnePlannedRestartTurn(ctx, manifest, turn, skipTopics, manifestInterruptedMsgIDs, batchCreatedMsgIDs) {
				dispatched++
			}
		}
	}()
}

func (e *Engine) hasSlotBusyOrQueued(topicID, agentID string) bool {
	key := slotKey{topicID: topicID, agentID: agentID}
	e.mu.Lock()
	defer e.mu.Unlock()
	if s := e.slots[key]; s != nil && (s.busy || len(s.queue) > 0) {
		return true
	}
	return len(e.remoteSlots[key]) > 0
}

func (e *Engine) hasPendingQueueTarget(ctx context.Context, topicID, agentID string) bool {
	qs, err := e.store.GetTopicQueueState(ctx, topicID)
	if err != nil {
		return false
	}
	for _, item := range qs.Items {
		for _, target := range item.PendingTargets {
			if target == agentID {
				return true
			}
		}
	}
	return false
}

func isSupersedingAfterRestart(m store.Message, agentID string) bool {
	if m.Channel != store.ChannelPublic {
		return false
	}
	if m.SenderType == store.SenderAgent && m.AgentID == agentID {
		return true
	}
	switch m.SenderType {
	case store.SenderUser, store.SenderEvent, store.SenderSchedule, store.SenderSystem:
		return true
	}
	return false
}

func (e *Engine) recoverOnePlannedRestartTurn(
	ctx context.Context,
	manifest PlannedRestartManifest,
	turn PlannedRestartTurn,
	skipTopics map[string]bool,
	manifestInterruptedMsgIDs map[string]bool,
	batchCreatedMsgIDs map[string]bool,
) bool {
	e.mu.Lock()
	stopping := e.shuttingDown
	e.mu.Unlock()
	if stopping || ctx.Err() != nil {
		return false
	}

	if skipTopics[turn.TopicID] {
		return false
	}

	tp, err := e.store.GetTopic(ctx, turn.TopicID)
	if err != nil || tp.Archived {
		return false
	}

	ag, err := e.getResolvedAgent(ctx, turn.AgentID)
	if err != nil || !ag.IsCallable() {
		return false
	}

	if e.hasSlotBusyOrQueued(turn.TopicID, turn.AgentID) {
		return false
	}
	if e.hasPendingQueueTarget(ctx, turn.TopicID, turn.AgentID) {
		return false
	}

	loc := e.resolvedLocale(ctx)

	msgs, err := e.store.ListMessages(ctx, turn.TopicID, 0)
	if err != nil {
		applog.Warn("engine", "planned_restart.list_messages_failed", "topic", applog.ShortID(turn.TopicID), "agent", turn.AgentID, "err", err)
		return false
	}

	var interruptedMsg *store.Message
	if turn.InterruptedMessageID != "" {
		for i := range msgs {
			if msgs[i].ID == turn.InterruptedMessageID {
				interruptedMsg = &msgs[i]
				break
			}
		}
	}

	if interruptedMsg != nil {
		for _, m := range msgs {
			if m.Seq <= interruptedMsg.Seq {
				continue
			}
			if manifestInterruptedMsgIDs[m.ID] || batchCreatedMsgIDs[m.ID] {
				continue
			}
			if isSupersedingAfterRestart(m, turn.AgentID) {
				return false
			}
		}
		if interruptedMsg.Status == store.StatusInterrupted && strings.TrimSpace(interruptedMsg.ErrorText) == "" {
			stamped := *interruptedMsg
			stamped.ErrorText = plannedRestartCancelMessage(loc)
			_ = e.store.UpdateMessage(ctx, stamped)
		}
	} else if !manifest.CreatedAt.IsZero() {
		for _, m := range msgs {
			if !m.CreatedAt.After(manifest.CreatedAt) {
				continue
			}
			if manifestInterruptedMsgIDs[m.ID] || batchCreatedMsgIDs[m.ID] {
				continue
			}
			if isSupersedingAfterRestart(m, turn.AgentID) {
				return false
			}
		}
	}

	routingNote := plannedRestartRoutingNote(loc)
	sysMsg, err := e.store.CreateMessage(ctx, store.Message{
		TopicID:     turn.TopicID,
		Channel:     store.ChannelPublic,
		SenderType:  store.SenderSystem,
		SenderName:  i18n.Pick(loc, "系统", "System"),
		Content:     plannedRestartContinuationContent(loc, ag.DisplayName),
		RoutingNote: routingNote,
		Status:      store.StatusComplete,
		HopDepth:    turn.HopDepth,
	})
	if err != nil {
		applog.Warn("engine", "planned_restart.create_msg_failed", "topic", applog.ShortID(turn.TopicID), "agent", turn.AgentID, "err", err)
		return false
	}
	batchCreatedMsgIDs[sysMsg.ID] = true
	e.broker.Publish(turn.TopicID, SSEEvent{Type: "message_created", Data: sysMsg})

	e.updateTopicStatus(
		turn.TopicID,
		store.TopicWorking,
		i18n.Pick(
			loc,
			fmt.Sprintf("%s 重启后自动续接中", ag.DisplayName),
			fmt.Sprintf("%s auto-resuming after restart", ag.DisplayName),
		),
	)

	if err := e.enqueue(queuedTask{
		topicID:         turn.TopicID,
		agentID:         turn.AgentID,
		trigger:         sysMsg,
		returnToAgentID: turn.ReturnToAgentID,
		routingNote:     routingNote,
		hopDepth:        turn.HopDepth,
	}); err != nil {
		applog.Warn("engine", "planned_restart.enqueue_failed", "topic", applog.ShortID(turn.TopicID), "agent", turn.AgentID, "err", err)
		return false
	}
	applog.Info("engine", "planned_restart.resumed", "topic", applog.ShortID(turn.TopicID), "agent", turn.AgentID, "returnTo", turn.ReturnToAgentID)
	return true
}
