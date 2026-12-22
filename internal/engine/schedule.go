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
	"github.com/meow-club/clowder-ai-air/internal/procutil"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

var schedulePathStat = os.Stat

// ValidateScheduleProjectPaths cleans, expands ~, deduplicates (case-insensitively on Windows),
// and verifies that every non-empty configured project path exists and is a directory.
// UNC, device namespace, and remote file:// paths are rejected before any filesystem stat.
// Empty/whitespace-only entries are ignored; an empty list returns (nil, nil).
func ValidateScheduleProjectPaths(paths []string) ([]string, error) {
	if len(paths) == 0 {
		return nil, nil
	}
	out := make([]string, 0, len(paths))
	seen := make(map[string]struct{}, len(paths))
	for _, raw := range paths {
		trimmed := strings.TrimSpace(raw)
		if trimmed == "" {
			continue
		}
		if procutil.IsUNCOrDevicePath(trimmed) {
			return nil, fmt.Errorf("不支持 UNC、设备或远端 file:// 工作目录路径：%s", trimmed)
		}
		p := procutil.ExpandHomePath(trimmed)
		if p == "" || p == "." {
			return nil, fmt.Errorf("配置的工作目录无效：%s", trimmed)
		}
		if procutil.IsUNCOrDevicePath(p) {
			return nil, fmt.Errorf("不支持 UNC、设备或远端 file:// 工作目录路径：%s", trimmed)
		}
		if !filepath.IsAbs(p) {
			return nil, fmt.Errorf("配置的工作目录必须是绝对路径：%s", trimmed)
		}
		if procutil.IsFilesystemRoot(p) || filepath.Dir(p) == p {
			return nil, fmt.Errorf("不能将文件系统根目录或盘符根配置为工作目录：%s", p)
		}
		st, err := schedulePathStat(p)
		if err != nil {
			if errors.Is(err, os.ErrNotExist) {
				return nil, fmt.Errorf("配置的工作目录不存在：%s", p)
			}
			return nil, fmt.Errorf("无法访问工作目录 %s：%v", p, err)
		}
		if !st.IsDir() {
			return nil, fmt.Errorf("配置的工作目录不是文件夹：%s", p)
		}
		if canon := procutil.CanonicalPath(p); canon != "" {
			if procutil.IsUNCOrDevicePath(canon) {
				return nil, fmt.Errorf("不支持 UNC、设备或远端 file:// 工作目录路径：%s", trimmed)
			}
			if procutil.IsFilesystemRoot(canon) || filepath.Dir(canon) == canon {
				return nil, fmt.Errorf("不能将文件系统根目录或盘符根配置为工作目录：%s", canon)
			}
			p = canon
		}
		key := procutil.CanonicalPathKey(p)
		if _, dup := seen[key]; dup {
			continue
		}
		seen[key] = struct{}{}
		out = append(out, p)
	}
	if len(out) == 0 {
		return nil, nil
	}
	return out, nil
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

	targetIDs := resolveNamedTargets(sched.AgentIDs, agents)
	tp, err := e.resolveScheduleTopic(ctx, sched, name, triggerAt, targetIDs)
	if err != nil {
		return store.Topic{}, store.Message{}, err
	}

	if len(targetIDs) == 0 {
		history, _ := e.store.ListMessages(ctx, tp.ID, 0)
		dec := ResolveExplicitOrFallback(prompt, tp, agents, history, true)
		targetIDs = dec.TargetAgentIDs
	}
	if len(targetIDs) == 0 {
		return tp, store.Message{}, errors.New("没有可用的执行成员")
	}

	tp = e.prepareScheduleTopicBeforeTrigger(ctx, sched, tp, targetIDs)

	schedMsg, err := e.store.CreateMessage(ctx, store.Message{
		TopicID:    tp.ID,
		Channel:    store.ChannelPublic,
		SenderType: store.SenderSchedule,
		SenderName: name,
		Content:    prompt,
		ScheduleMeta: &store.ScheduleMeta{
			ScheduleID:   sched.ID,
			ScheduleName: name,
			CronExpr:     sched.CronExpr,
			Manual:       manual,
			CheckOutput:  attachedCheckOut,
		},
		Status: store.StatusComplete,
	})
	if err != nil {
		return tp, store.Message{}, err
	}

	if fresh, fErr := e.store.GetTopic(ctx, tp.ID); fErr == nil {
		tp = fresh
	}
	e.publishTopicUpdated(tp)
	e.broker.Publish(tp.ID, SSEEvent{Type: "message_created", Data: schedMsg})

	schedMsg, err = e.deliverScheduleMessage(ctx, tp, schedMsg, name, prompt, attachedCheckOut, targetIDs, agents, manual, loc)
	if fresh, fErr := e.store.GetTopic(ctx, tp.ID); fErr == nil {
		tp = fresh
	}
	return tp, schedMsg, err
}

func (e *Engine) resolveScheduleTopic(
	ctx context.Context,
	sched store.Schedule,
	name string,
	triggerAt time.Time,
	targetIDs []string,
) (store.Topic, error) {
	validPaths, err := ValidateScheduleProjectPaths(sched.ProjectPaths)
	if err != nil {
		return store.Topic{}, err
	}
	var projectIDs []string
	for _, p := range validPaths {
		proj, pErr := e.store.EnsureProject(ctx, "", p)
		if pErr != nil {
			return store.Topic{}, fmt.Errorf("绑定工作目录失败 %s：%w", p, pErr)
		}
		projectIDs = append(projectIDs, proj.ID)
	}

	if sched.TopicMode == store.ScheduleTopicReuse && strings.TrimSpace(sched.TopicID) != "" {
		topicID := strings.TrimSpace(sched.TopicID)
		existing, gErr := e.store.GetTopic(ctx, topicID)
		if gErr == nil {
			tp := existing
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
			return tp, nil
		}
		if errors.Is(gErr, store.ErrNotFound) {
			return store.Topic{}, fmt.Errorf("复用话题 %q 不存在或已被删除，请重新选择复用话题或清空后自动创建", topicID)
		}
		return store.Topic{}, gErr
	}

	title := name
	if sched.TopicMode == store.ScheduleTopicNew {
		title = fmt.Sprintf("%s · %s", name, triggerAt.Local().Format("01-02"))
	}
	return e.store.CreateTopic(ctx, store.Topic{
		Title:             title,
		TitleSource:       store.TitleSourceManual,
		ScheduleID:        sched.ID,
		Status:            store.TopicIdle,
		PreferredAgentIDs: targetIDs,
	}, projectIDs)
}

func (e *Engine) prepareScheduleTopicBeforeTrigger(ctx context.Context, sched store.Schedule, tp store.Topic, targetIDs []string) store.Topic {
	if len(e.ActiveAgents(tp.ID)) != 0 {
		return tp
	}
	// Reset CLI session bindings when reusing a fixed topic with freshSession enabled
	// so each scheduled cycle starts with a clean CLI context window.
	if sched.TopicMode == store.ScheduleTopicReuse && sched.FreshSession {
		for _, aid := range targetIDs {
			_ = e.store.ClearAgentSession(ctx, tp.ID, aid)
		}
	}
	if tp.DMCountUsed > 0 {
		tp.DMCountUsed = 0
		if updated, uErr := e.store.UpdateTopic(ctx, tp); uErr == nil {
			tp = updated
			e.publishTopicUpdated(tp)
		}
	}
	return tp
}

func (e *Engine) deliverScheduleMessage(
	ctx context.Context,
	tp store.Topic,
	schedMsg store.Message,
	name, prompt, attachedCheckOut string,
	targetIDs []string,
	agents []store.Agent,
	manual bool,
	loc i18n.Locale,
) (store.Message, error) {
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

	if len(queuedIDs) == 0 {
		return schedMsg, nil
	}
	return schedMsg, e.dispatchScheduleQueuedTargets(ctx, tp.ID, schedMsg, name, prompt, routingMode, routingNote, queuedIDs)
}

func (e *Engine) dispatchScheduleQueuedTargets(
	ctx context.Context,
	topicID string,
	schedMsg store.Message,
	name, prompt string,
	routingMode RoutingMode,
	routingNote string,
	queuedIDs []string,
) error {
	var idleIDs, busyIDs []string
	qs, qErr := e.store.GetTopicQueueState(ctx, topicID)
	queuePaused := qErr == nil && qs.Paused
	for _, id := range queuedIDs {
		if queuePaused || e.isAgentActive(topicID, id) {
			busyIDs = append(busyIDs, id)
		} else {
			idleIDs = append(idleIDs, id)
		}
	}
	if len(busyIDs) > 0 {
		_, _ = e.enqueuePersistentEntry(ctx, store.QueueEntry{
			TopicID:         topicID,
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
		return e.dispatchTargets(topicID, idleIDs, routingMode, schedMsg, false, "", routingNote, 0, "")
	}
	return nil
}
