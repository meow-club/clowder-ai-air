package engine

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/i18n"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

func expandSchedulePath(raw string) string {
	p := strings.TrimSpace(raw)
	if p == "" {
		return ""
	}
	if p == "~" || strings.HasPrefix(p, "~/") {
		if home, err := os.UserHomeDir(); err == nil && home != "" {
			if p == "~" {
				return home
			}
			return filepath.Join(home, strings.TrimPrefix(p, "~/"))
		}
	}
	return p
}

// TriggerSchedule posts a first-party scheduled trigger message into the bound
// (or newly created) topic and wakes or steers the configured agents.
// If checkOutput is non-empty, {{check_output}} placeholders in sched.Prompt are
// replaced inline; otherwise checkOutput is attached in ScheduleMeta.CheckOutput
// so agents receive it automatically without cluttering the topic bubble.
func (e *Engine) TriggerSchedule(ctx context.Context, sched store.Schedule, manual bool, triggerAt time.Time, checkOutput string) (store.Topic, store.Message, error) {
	loc := e.resolvedLocale(ctx)
	name := strings.TrimSpace(sched.Name)
	if name == "" {
		name = i18n.Pick(loc, "定时任务", "Scheduled Task")
	}
	prompt := strings.TrimSpace(sched.Prompt)
	if prompt == "" {
		return store.Topic{}, store.Message{}, errors.New("schedule prompt is required")
	}
	trimmedCheckOut := strings.TrimSpace(checkOutput)
	attachedCheckOut := trimmedCheckOut
	if strings.Contains(prompt, "{{check_output}}") {
		prompt = strings.ReplaceAll(prompt, "{{check_output}}", trimmedCheckOut)
		attachedCheckOut = ""
	}

	agents, err := e.listResolvedAgents(ctx)
	if err != nil {
		return store.Topic{}, store.Message{}, err
	}

	var projectIDs []string
	for _, rawPath := range sched.ProjectPaths {
		p := expandSchedulePath(rawPath)
		if p == "" {
			continue
		}
		if proj, pErr := e.store.EnsureProject(ctx, "", p); pErr == nil {
			projectIDs = append(projectIDs, proj.ID)
		}
	}

	targetIDs := resolveNamedTargets(sched.AgentIDs, agents)

	var tp store.Topic
	var needCreate bool
	if sched.TopicMode == store.ScheduleTopicReuse && strings.TrimSpace(sched.TopicID) != "" {
		existing, gErr := e.store.GetTopic(ctx, strings.TrimSpace(sched.TopicID))
		if gErr == nil {
			tp = existing
			changed := false
			if tp.Archived {
				tp.Archived = false
				tp.ArchivedAt = nil
				changed = true
			}
			if tp.ScheduleID == "" {
				tp.ScheduleID = sched.ID
				changed = true
			}
			if changed {
				if updated, uErr := e.store.UpdateTopic(ctx, tp); uErr == nil {
					tp = updated
					e.publishTopicUpdated(tp)
				}
			}
		} else if errors.Is(gErr, store.ErrNotFound) {
			needCreate = true
		} else {
			return store.Topic{}, store.Message{}, gErr
		}
	} else {
		needCreate = true
	}

	if needCreate {
		title := name
		if sched.TopicMode == store.ScheduleTopicNew {
			title = fmt.Sprintf("%s · %s", name, triggerAt.Local().Format("01-02"))
		}
		created, cErr := e.store.CreateTopic(ctx, store.Topic{
			Title:             title,
			TitleSource:       store.TitleSourceManual,
			ScheduleID:        sched.ID,
			Status:            store.TopicIdle,
			PreferredAgentIDs: targetIDs,
		}, projectIDs)
		if cErr != nil {
			return store.Topic{}, store.Message{}, cErr
		}
		tp = created
	}

	if len(targetIDs) == 0 {
		history, _ := e.store.ListMessages(ctx, tp.ID, 0)
		dec := ResolveExplicitOrFallback(prompt, tp, agents, history, true)
		targetIDs = dec.TargetAgentIDs
	}
	if len(targetIDs) == 0 {
		return tp, store.Message{}, errors.New("没有可用的执行成员")
	}

	// Reset CLI session bindings when reusing a fixed topic with freshSession enabled
	// so each scheduled cycle starts with a clean CLI context window.
	if sched.TopicMode == store.ScheduleTopicReuse && sched.FreshSession && len(e.ActiveAgents(tp.ID)) == 0 {
		for _, aid := range targetIDs {
			_ = e.store.ClearAgentSession(ctx, tp.ID, aid)
		}
	}

	if len(e.ActiveAgents(tp.ID)) == 0 && tp.DMCountUsed > 0 {
		tp.DMCountUsed = 0
		if updated, uErr := e.store.UpdateTopic(ctx, tp); uErr == nil {
			tp = updated
			e.publishTopicUpdated(tp)
		}
	}

	meta := &store.ScheduleMeta{
		ScheduleID:   sched.ID,
		ScheduleName: name,
		CronExpr:     sched.CronExpr,
		Manual:       manual,
		CheckOutput:  attachedCheckOut,
	}
	schedMsg, err := e.store.CreateMessage(ctx, store.Message{
		TopicID:      tp.ID,
		Channel:      store.ChannelPublic,
		SenderType:   store.SenderSchedule,
		SenderName:   name,
		Content:      prompt,
		ScheduleMeta: meta,
		Status:       store.StatusComplete,
	})
	if err != nil {
		return tp, store.Message{}, err
	}

	if fresh, fErr := e.store.GetTopic(ctx, tp.ID); fErr == nil {
		tp = fresh
	}
	e.publishTopicUpdated(tp)
	e.broker.Publish(tp.ID, SSEEvent{Type: "message_created", Data: schedMsg})

	agentNames := make(map[string]string, len(agents))
	for _, a := range agents {
		agentNames[a.ID] = a.DisplayName
	}

	schedPrefix := i18n.Pick(loc, "定时任务", "Scheduled Task")
	steerPayload := fmt.Sprintf("[%s · %s]\n%s", schedPrefix, name, prompt)
	if attachedCheckOut != "" {
		steerPayload += fmt.Sprintf("\n\n[%s]\n%s", i18n.Pick(loc, "前置检查输出", "Pre-check Output"), attachedCheckOut)
	}
	steerMeta := &steerContext{
		senderName: schedPrefix + " · " + name,
		preview:    summarizeSteerPreview(prompt, nil),
	}
	var steeredIDs, queuedIDs []string
	for _, id := range targetIDs {
		if e.isAgentActive(tp.ID, id) {
			if ok, _ := e.trySteerActive(tp.ID, id, steerPayload, schedMsg.ID, steerMeta); ok {
				steeredIDs = append(steeredIDs, id)
				continue
			}
		}
		queuedIDs = append(queuedIDs, id)
	}

	routingMode := ModeIdeate
	if len(targetIDs) == 1 {
		routingMode = ModeExecute
	}
	names := make([]string, 0, len(targetIDs))
	for _, id := range targetIDs {
		if n, ok := agentNames[id]; ok && n != "" {
			names = append(names, n)
		} else {
			names = append(names, id)
		}
	}
	routingNote := fmt.Sprintf("定时唤醒 %s", strings.Join(names, "、"))
	if manual {
		routingNote = fmt.Sprintf("手动触发 %s", strings.Join(names, "、"))
	}
	if len(steeredIDs) > 0 && len(queuedIDs) == 0 {
		routingNote = fmt.Sprintf("定时实时注入给 %s", strings.Join(names, "、"))
	}
	schedMsg.RoutingNote = routingNote
	_ = e.store.UpdateMessage(context.Background(), schedMsg)
	e.broker.Publish(tp.ID, SSEEvent{Type: "message_done", Data: schedMsg})

	if len(queuedIDs) > 0 {
		var idleIDs, busyIDs []string
		qs, qErr := e.store.GetTopicQueueState(ctx, tp.ID)
		queuePaused := qErr == nil && qs.Paused
		for _, id := range queuedIDs {
			if queuePaused || e.isAgentActive(tp.ID, id) {
				busyIDs = append(busyIDs, id)
			} else {
				idleIDs = append(idleIDs, id)
			}
		}
		if len(busyIDs) > 0 {
			_, _ = e.enqueuePersistentEntry(ctx, store.QueueEntry{
				TopicID:         tp.ID,
				SourceType:      store.QueueSourceSchedule,
				SourceMessageID: schedMsg.ID,
				SenderName:      "定时任务 · " + name,
				Content:         fmt.Sprintf("[%s] %s", name, prompt),
				PendingTargets:  busyIDs,
				Mode:            string(routingMode),
				RoutingNote:     routingNote,
				Priority:        0,
			})
		}
		if len(idleIDs) > 0 {
			if err := e.dispatchTargets(tp.ID, idleIDs, routingMode, schedMsg, false, "", routingNote, 0, ""); err != nil {
				return tp, schedMsg, err
			}
		}
	}

	return tp, schedMsg, nil
}
