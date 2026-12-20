package server

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/engine"
	"github.com/meow-club/clowder-ai-air/internal/scheduler"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

func (s *Server) registerBuiltinApprovalHandlers() {
	if s.engine == nil {
		return
	}
	s.engine.RegisterApprovalHandler(providerImport{s})
	s.engine.RegisterApprovalHandler(&scheduleCreateApprovalHandler{server: s})
	s.engine.RegisterApprovalHandler(&scheduleUpdateApprovalHandler{server: s})
	s.engine.RegisterApprovalHandler(&scheduleDeleteApprovalHandler{server: s})
}

// --- HTTP Handlers ---

type createApprovalRequest struct {
	TopicID         string                     `json:"topicId"`
	SourceMessageID string                     `json:"sourceMessageId"`
	FromAgentID     string                     `json:"fromAgentId"`
	Kind            store.ApprovalKind         `json:"kind"`
	ActionType      string                     `json:"actionType"`
	ActionLabel     string                     `json:"actionLabel"`
	Title           string                     `json:"title"`
	Summary         string                     `json:"summary"`
	Payload         json.RawMessage            `json:"payload"`
	Preview         []store.ApprovalPreviewRow `json:"preview"`
	Options         []store.ApprovalOption     `json:"options"`
	AllowNote       *bool                      `json:"allowNote"`
	WakePolicy      store.ApprovalWakePolicy   `json:"wakePolicy"`
}

type resolveApprovalRequest struct {
	Decision  string `json:"decision"` // "approve" | "reject" | "choose"
	Option    string `json:"option"`
	Reason    string `json:"reason"`
	DecidedBy string `json:"decidedBy"`
}

type cancelApprovalRequest struct {
	Reason string `json:"reason"`
}

func (s *Server) handleGetInbox(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	pending, err := s.store.ListApprovals(ctx, store.ApprovalFilter{Status: "pending", Limit: 200})
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err)
		return
	}
	handled, err := s.store.ListApprovals(ctx, store.ApprovalFilter{Status: "handled", Limit: 100})
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err)
		return
	}
	topics, err := s.store.ListTopics(ctx)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err)
		return
	}
	attention := make([]store.Topic, 0)
	for _, tp := range topics {
		if tp.Archived {
			continue
		}
		if tp.Status == store.TopicNeedsReply || tp.Status == store.TopicError {
			attention = append(attention, tp)
		}
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"pendingApprovals": pending,
		"handledApprovals": handled,
		"attentionTopics":  attention,
	})
}

func (s *Server) handleListApprovals(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	limit := 200
	if raw := strings.TrimSpace(q.Get("limit")); raw != "" {
		if v, err := strconv.Atoi(raw); err == nil && v > 0 && v <= 500 {
			limit = v
		}
	}
	list, err := s.store.ListApprovals(r.Context(), store.ApprovalFilter{
		TopicID: strings.TrimSpace(q.Get("topicId")),
		Status:  strings.TrimSpace(q.Get("status")),
		Kind:    store.ApprovalKind(strings.TrimSpace(q.Get("kind"))),
		Limit:   limit,
	})
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"approvals": list})
}

func (s *Server) handleCreateApproval(w http.ResponseWriter, r *http.Request) {
	var body createApprovalRequest
	if err := decodeJSON(r, &body); err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	if strings.TrimSpace(body.ActionType) == (providerImport{}).ActionType() {
		body.Kind = store.ApprovalKindAction
		body.Title, body.Summary, body.ActionLabel = "", "", ""
		body.Preview, body.Options = nil, nil
	}
	created, err := s.engine.CreateApproval(r.Context(), engine.CreateApprovalInput{
		TopicID:         body.TopicID,
		SourceMessageID: body.SourceMessageID,
		FromAgentID:     body.FromAgentID,
		Kind:            body.Kind,
		ActionType:      body.ActionType,
		ActionLabel:     body.ActionLabel,
		Title:           body.Title,
		Summary:         body.Summary,
		Payload:         body.Payload,
		Preview:         body.Preview,
		Options:         body.Options,
		AllowNote:       body.AllowNote,
		WakePolicy:      body.WakePolicy,
	})
	if err != nil {
		if errors.Is(err, store.ErrNotFound) {
			writeErr(w, http.StatusNotFound, err)
			return
		}
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	writeJSON(w, http.StatusCreated, created)
}

func (s *Server) handleResolveApproval(w http.ResponseWriter, r *http.Request) {
	id := strings.TrimSpace(r.PathValue("id"))
	var body resolveApprovalRequest
	if err := decodeJSON(r, &body); err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	settled, err := s.engine.ResolveApproval(r.Context(), engine.ResolveApprovalInput{
		ApprovalID: id,
		Decision:   body.Decision,
		Option:     body.Option,
		Reason:     body.Reason,
		DecidedBy:  body.DecidedBy,
	})
	if err != nil {
		if errors.Is(err, store.ErrNotFound) {
			writeErr(w, http.StatusNotFound, errors.New("审批单不存在"))
			return
		}
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	writeJSON(w, http.StatusOK, settled)
}

func (s *Server) handleCancelApproval(w http.ResponseWriter, r *http.Request) {
	id := strings.TrimSpace(r.PathValue("id"))
	var body cancelApprovalRequest
	_ = decodeJSON(r, &body)
	settled, err := s.engine.CancelApproval(r.Context(), id, body.Reason)
	if err != nil {
		if errors.Is(err, store.ErrNotFound) {
			writeErr(w, http.StatusNotFound, errors.New("审批单不存在"))
			return
		}
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	writeJSON(w, http.StatusOK, settled)
}

// --- Built-in Side-Effect Action Handlers: Recurring Schedules ---

type scheduleCreatePayload struct {
	Name            string                  `json:"name"`
	CronExpr        string                  `json:"cronExpr"`
	Timezone        string                  `json:"timezone,omitempty"`
	Prompt          string                  `json:"prompt"`
	CheckCmd        string                  `json:"checkCmd,omitempty"`
	CheckTimeoutSec *int                    `json:"checkTimeoutSec,omitempty"`
	AgentIDs        []string                `json:"agentIds,omitempty"`
	ProjectPaths    []string                `json:"projectPaths,omitempty"`
	TopicMode       store.ScheduleTopicMode `json:"topicMode,omitempty"`
	TopicID         string                  `json:"topicId,omitempty"`
	FreshSession    *bool                   `json:"freshSession,omitempty"`
	Enabled         *bool                   `json:"enabled,omitempty"`
}

type scheduleCreateApprovalHandler struct {
	server *Server
}

func (h *scheduleCreateApprovalHandler) ActionType() string  { return "schedule.create" }
func (h *scheduleCreateApprovalHandler) ActionLabel() string { return "定时任务" }
func (h *scheduleCreateApprovalHandler) DefaultWakePolicy() store.ApprovalWakePolicy {
	return store.ApprovalWakeOnReject
}

func (h *scheduleCreateApprovalHandler) Validate(_ context.Context, topic store.Topic, raw json.RawMessage) (engine.ApprovalValidation, error) {
	p, err := normalizeScheduleCreatePayload(topic, raw)
	if err != nil {
		return engine.ApprovalValidation{}, err
	}
	norm, _ := json.Marshal(p)
	topicDesc := describeScheduleCreateTopic(topic, p)
	preview := buildScheduleCreatePreview(p, topicDesc)
	return engine.ApprovalValidation{
		Title:             fmt.Sprintf("新建定时任务「%s」", p.Name),
		Summary:           fmt.Sprintf("周期 %s（%s），%s", p.CronExpr, p.Timezone, topicDesc),
		Preview:           preview,
		NormalizedPayload: norm,
	}, nil
}

func normalizeScheduleCreatePayload(topic store.Topic, raw json.RawMessage) (scheduleCreatePayload, error) {
	var p scheduleCreatePayload
	if err := json.Unmarshal(raw, &p); err != nil {
		return scheduleCreatePayload{}, fmt.Errorf("定时任务提案参数格式无效: %w", err)
	}
	p.Name = strings.TrimSpace(p.Name)
	if p.Name == "" {
		return scheduleCreatePayload{}, errors.New("定时任务名称不能为空")
	}
	p.CronExpr = strings.TrimSpace(p.CronExpr)
	if p.CronExpr == "" {
		return scheduleCreatePayload{}, errors.New("Cron 表达式不能为空")
	}
	if strings.TrimSpace(p.Timezone) == "" {
		p.Timezone = "Asia/Shanghai"
	}
	if _, err := scheduler.ComputeNextRun(p.CronExpr, p.Timezone, time.Now().UTC()); err != nil {
		return scheduleCreatePayload{}, fmt.Errorf("Cron 表达式无效: %w", err)
	}
	p.Prompt = strings.TrimSpace(p.Prompt)
	if p.Prompt == "" {
		return scheduleCreatePayload{}, errors.New("定时任务执行指令不能为空")
	}
	p.CheckCmd = strings.TrimSpace(p.CheckCmd)
	checkTimeout := scheduler.DefaultCheckTimeoutSec
	if p.CheckTimeoutSec != nil {
		checkTimeout = scheduler.NormalizeCheckTimeout(*p.CheckTimeoutSec)
	}
	p.CheckTimeoutSec = &checkTimeout
	if p.TopicMode != store.ScheduleTopicNew {
		p.TopicMode = store.ScheduleTopicReuse
	}
	if p.TopicMode == store.ScheduleTopicReuse && strings.TrimSpace(p.TopicID) == "" && topic.ID != "" {
		p.TopicID = topic.ID
	}
	if len(p.ProjectPaths) == 0 && len(topic.Projects) > 0 {
		for _, pr := range topic.Projects {
			if strings.TrimSpace(pr.Path) != "" {
				p.ProjectPaths = append(p.ProjectPaths, pr.Path)
			}
		}
	}
	enabled := p.Enabled == nil || *p.Enabled
	p.Enabled = &enabled
	fresh := p.FreshSession == nil || *p.FreshSession
	p.FreshSession = &fresh
	return p, nil
}

func describeScheduleCreateTopic(topic store.Topic, p scheduleCreatePayload) string {
	if p.TopicMode != store.ScheduleTopicReuse {
		return "每次触发新建话题"
	}
	if p.TopicID == topic.ID && strings.TrimSpace(topic.Title) != "" {
		return "复用当前话题 · " + topic.Title
	}
	if p.TopicID != "" {
		return "复用话题 · " + p.TopicID
	}
	return "复用固定话题"
}

func buildScheduleCreatePreview(p scheduleCreatePayload, topicDesc string) []store.ApprovalPreviewRow {
	promptClip := p.Prompt
	if len([]rune(promptClip)) > 120 {
		promptClip = string([]rune(promptClip)[:120]) + "…"
	}
	effect := "批准后写入本地调度器并立即启用"
	if p.Enabled != nil && !*p.Enabled {
		effect = "批准后写入本地调度器（默认暂停）"
	}
	preview := []store.ApprovalPreviewRow{
		{Label: "触发周期", Value: fmt.Sprintf("%s (%s)", p.CronExpr, p.Timezone), Mono: true},
		{Label: "承载话题", Value: topicDesc},
	}
	if p.CheckCmd != "" {
		preview = append(preview, store.ApprovalPreviewRow{Label: "前置脚本", Value: p.CheckCmd, Mono: true})
		if len(p.ProjectPaths) > 0 {
			preview = append(preview, store.ApprovalPreviewRow{Label: "工作目录", Value: p.ProjectPaths[0], Mono: true})
		}
		checkTimeout := scheduler.DefaultCheckTimeoutSec
		if p.CheckTimeoutSec != nil {
			checkTimeout = *p.CheckTimeoutSec
		}
		preview = append(preview, store.ApprovalPreviewRow{
			Label: "脚本门禁",
			Value: fmt.Sprintf("超时 %ds · 退出码 0 唤醒并附输出 / 1 跳过 / 其他报错", checkTimeout),
		})
	}
	return append(preview,
		store.ApprovalPreviewRow{Label: "执行指令", Value: promptClip},
		store.ApprovalPreviewRow{Label: "副作用范围", Value: effect},
	)
}

func (h *scheduleCreateApprovalHandler) Execute(ctx context.Context, a store.Approval) (any, string, error) {
	var p scheduleCreatePayload
	if err := json.Unmarshal([]byte(a.PayloadJSON), &p); err != nil {
		return nil, "", fmt.Errorf("解析提案参数失败: %w", err)
	}
	enabled := p.Enabled == nil || *p.Enabled
	fresh := p.FreshSession == nil || *p.FreshSession
	var nextPtr *time.Time
	next, err := scheduler.ComputeNextRun(p.CronExpr, p.Timezone, time.Now().UTC())
	if err != nil {
		return nil, "", err
	}
	if enabled {
		nextPtr = &next
	}
	checkTimeout := scheduler.DefaultCheckTimeoutSec
	if p.CheckTimeoutSec != nil {
		checkTimeout = scheduler.NormalizeCheckTimeout(*p.CheckTimeoutSec)
	}
	created, err := h.server.store.CreateSchedule(ctx, store.Schedule{
		Name:            p.Name,
		CronExpr:        p.CronExpr,
		Timezone:        p.Timezone,
		Prompt:          p.Prompt,
		CheckCmd:        strings.TrimSpace(p.CheckCmd),
		CheckTimeoutSec: checkTimeout,
		AgentIDs:        p.AgentIDs,
		ProjectPaths:    p.ProjectPaths,
		TopicMode:       p.TopicMode,
		TopicID:         p.TopicID,
		FreshSession:    fresh,
		Enabled:         enabled,
		NextRunAt:       nextPtr,
	})
	if err != nil {
		return nil, "", err
	}
	h.server.publishSchedulesChanged()
	summary := fmt.Sprintf("已创建定时任务「%s」（ID: %s）", created.Name, created.ID)
	if created.NextRunAt != nil {
		summary += fmt.Sprintf("，下次触发：%s", created.NextRunAt.Local().Format("01-02 15:04"))
	}
	return created, summary, nil
}

type scheduleUpdatePayload struct {
	ScheduleID      string                   `json:"scheduleId"`
	Name            *string                  `json:"name,omitempty"`
	CronExpr        *string                  `json:"cronExpr,omitempty"`
	Timezone        *string                  `json:"timezone,omitempty"`
	Prompt          *string                  `json:"prompt,omitempty"`
	CheckCmd        *string                  `json:"checkCmd,omitempty"`
	CheckTimeoutSec *int                     `json:"checkTimeoutSec,omitempty"`
	Enabled         *bool                    `json:"enabled,omitempty"`
	TopicMode       *store.ScheduleTopicMode `json:"topicMode,omitempty"`
	FreshSession    *bool                    `json:"freshSession,omitempty"`
}

type scheduleUpdateApprovalHandler struct {
	server *Server
}

func (h *scheduleUpdateApprovalHandler) ActionType() string  { return "schedule.update" }
func (h *scheduleUpdateApprovalHandler) ActionLabel() string { return "定时任务" }
func (h *scheduleUpdateApprovalHandler) DefaultWakePolicy() store.ApprovalWakePolicy {
	return store.ApprovalWakeOnReject
}

func (h *scheduleUpdateApprovalHandler) Validate(ctx context.Context, _ store.Topic, raw json.RawMessage) (engine.ApprovalValidation, error) {
	var p scheduleUpdatePayload
	if err := json.Unmarshal(raw, &p); err != nil {
		return engine.ApprovalValidation{}, fmt.Errorf("更新定时任务参数无效: %w", err)
	}
	p.ScheduleID = strings.TrimSpace(p.ScheduleID)
	if p.ScheduleID == "" {
		return engine.ApprovalValidation{}, errors.New("必须提供 scheduleId")
	}
	cur, err := h.server.store.GetSchedule(ctx, p.ScheduleID)
	if err != nil {
		return engine.ApprovalValidation{}, fmt.Errorf("未找到定时任务 %q: %w", p.ScheduleID, err)
	}
	nextCron := cur.CronExpr
	if p.CronExpr != nil && strings.TrimSpace(*p.CronExpr) != "" {
		nextCron = strings.TrimSpace(*p.CronExpr)
	}
	nextTZ := cur.Timezone
	if p.Timezone != nil && strings.TrimSpace(*p.Timezone) != "" {
		nextTZ = strings.TrimSpace(*p.Timezone)
	}
	if _, err := scheduler.ComputeNextRun(nextCron, nextTZ, time.Now().UTC()); err != nil {
		return engine.ApprovalValidation{}, fmt.Errorf("Cron 表达式无效: %w", err)
	}
	preview := []store.ApprovalPreviewRow{
		{Label: "目标任务", Value: fmt.Sprintf("%s (%s)", cur.Name, cur.ID)},
	}
	if p.Name != nil && strings.TrimSpace(*p.Name) != cur.Name {
		preview = append(preview, store.ApprovalPreviewRow{Label: "名称变更", Value: fmt.Sprintf("%s → %s", cur.Name, strings.TrimSpace(*p.Name))})
	}
	if nextCron != cur.CronExpr || nextTZ != cur.Timezone {
		preview = append(preview, store.ApprovalPreviewRow{Label: "周期变更", Value: fmt.Sprintf("%s → %s (%s)", cur.CronExpr, nextCron, nextTZ), Mono: true})
	}
	if p.Enabled != nil && *p.Enabled != cur.Enabled {
		if *p.Enabled {
			preview = append(preview, store.ApprovalPreviewRow{Label: "启停状态", Value: "暂停 → 启用"})
		} else {
			preview = append(preview, store.ApprovalPreviewRow{Label: "启停状态", Value: "启用 → 暂停"})
		}
	}
	if p.Prompt != nil && strings.TrimSpace(*p.Prompt) != cur.Prompt {
		clip := strings.TrimSpace(*p.Prompt)
		if len([]rune(clip)) > 100 {
			clip = string([]rune(clip)[:100]) + "…"
		}
		preview = append(preview, store.ApprovalPreviewRow{Label: "新指令", Value: clip})
	}
	if p.CheckCmd != nil && strings.TrimSpace(*p.CheckCmd) != cur.CheckCmd {
		nextCheck := strings.TrimSpace(*p.CheckCmd)
		if nextCheck == "" {
			preview = append(preview, store.ApprovalPreviewRow{Label: "前置脚本", Value: "移除前置条件（恢复直接唤醒）"})
		} else {
			preview = append(preview, store.ApprovalPreviewRow{Label: "前置脚本", Value: nextCheck, Mono: true})
		}
	}
	if p.CheckTimeoutSec != nil {
		normTimeout := scheduler.NormalizeCheckTimeout(*p.CheckTimeoutSec)
		p.CheckTimeoutSec = &normTimeout
		if normTimeout != cur.CheckTimeoutSec {
			preview = append(preview, store.ApprovalPreviewRow{
				Label: "脚本超时",
				Value: fmt.Sprintf("%ds → %ds", cur.CheckTimeoutSec, normTimeout),
			})
		}
	}
	norm, _ := json.Marshal(p)
	return engine.ApprovalValidation{
		Title:             fmt.Sprintf("修改定时任务「%s」", cur.Name),
		Summary:           fmt.Sprintf("更新定时任务 %s 的配置参数", cur.ID),
		Preview:           preview,
		NormalizedPayload: norm,
	}, nil
}

func (h *scheduleUpdateApprovalHandler) Execute(ctx context.Context, a store.Approval) (any, string, error) {
	var p scheduleUpdatePayload
	if err := json.Unmarshal([]byte(a.PayloadJSON), &p); err != nil {
		return nil, "", err
	}
	cur, err := h.server.store.GetSchedule(ctx, p.ScheduleID)
	if err != nil {
		return nil, "", err
	}
	if p.Name != nil && strings.TrimSpace(*p.Name) != "" {
		cur.Name = strings.TrimSpace(*p.Name)
	}
	if p.CronExpr != nil && strings.TrimSpace(*p.CronExpr) != "" {
		cur.CronExpr = strings.TrimSpace(*p.CronExpr)
	}
	if p.Timezone != nil && strings.TrimSpace(*p.Timezone) != "" {
		cur.Timezone = strings.TrimSpace(*p.Timezone)
	}
	if p.Prompt != nil && strings.TrimSpace(*p.Prompt) != "" {
		cur.Prompt = strings.TrimSpace(*p.Prompt)
	}
	if p.CheckCmd != nil {
		cur.CheckCmd = strings.TrimSpace(*p.CheckCmd)
		if cur.CheckCmd == "" {
			cur.LastCheckStatus = ""
			cur.LastCheckSummary = ""
		}
	}
	if p.CheckTimeoutSec != nil {
		cur.CheckTimeoutSec = scheduler.NormalizeCheckTimeout(*p.CheckTimeoutSec)
	}
	if p.Enabled != nil {
		cur.Enabled = *p.Enabled
	}
	if p.TopicMode != nil {
		cur.TopicMode = *p.TopicMode
	}
	if p.FreshSession != nil {
		cur.FreshSession = *p.FreshSession
	}
	if cur.Enabled {
		next, err := scheduler.ComputeNextRun(cur.CronExpr, cur.Timezone, time.Now().UTC())
		if err != nil {
			return nil, "", err
		}
		cur.NextRunAt = &next
	} else {
		cur.NextRunAt = nil
	}
	updated, err := h.server.store.UpdateSchedule(ctx, cur)
	if err != nil {
		return nil, "", err
	}
	h.server.publishSchedulesChanged()
	return updated, fmt.Sprintf("已更新定时任务「%s」", updated.Name), nil
}

type scheduleDeletePayload struct {
	ScheduleID string `json:"scheduleId"`
}

type scheduleDeleteApprovalHandler struct {
	server *Server
}

func (h *scheduleDeleteApprovalHandler) ActionType() string  { return "schedule.delete" }
func (h *scheduleDeleteApprovalHandler) ActionLabel() string { return "定时任务" }
func (h *scheduleDeleteApprovalHandler) DefaultWakePolicy() store.ApprovalWakePolicy {
	return store.ApprovalWakeOnReject
}

func (h *scheduleDeleteApprovalHandler) Validate(ctx context.Context, _ store.Topic, raw json.RawMessage) (engine.ApprovalValidation, error) {
	var p scheduleDeletePayload
	if err := json.Unmarshal(raw, &p); err != nil {
		return engine.ApprovalValidation{}, fmt.Errorf("删除定时任务参数无效: %w", err)
	}
	p.ScheduleID = strings.TrimSpace(p.ScheduleID)
	if p.ScheduleID == "" {
		return engine.ApprovalValidation{}, errors.New("必须提供 scheduleId")
	}
	cur, err := h.server.store.GetSchedule(ctx, p.ScheduleID)
	if err != nil {
		return engine.ApprovalValidation{}, fmt.Errorf("未找到定时任务 %q: %w", p.ScheduleID, err)
	}
	norm, _ := json.Marshal(p)
	return engine.ApprovalValidation{
		Title:   fmt.Sprintf("删除定时任务「%s」", cur.Name),
		Summary: fmt.Sprintf("永久移除定时任务（%s · %s）", cur.CronExpr, cur.ID),
		Preview: []store.ApprovalPreviewRow{
			{Label: "目标任务", Value: cur.Name},
			{Label: "原周期", Value: cur.CronExpr, Mono: true},
			{Label: "副作用范围", Value: "批准后立即删除该定时任务，不再自动触发"},
		},
		NormalizedPayload: norm,
	}, nil
}

func (h *scheduleDeleteApprovalHandler) Execute(ctx context.Context, a store.Approval) (any, string, error) {
	var p scheduleDeletePayload
	if err := json.Unmarshal([]byte(a.PayloadJSON), &p); err != nil {
		return nil, "", err
	}
	if err := h.server.store.DeleteSchedule(ctx, p.ScheduleID); err != nil {
		return nil, "", err
	}
	h.server.publishSchedulesChanged()
	return map[string]any{"deleted": true, "scheduleId": p.ScheduleID}, fmt.Sprintf("已删除定时任务 %s", p.ScheduleID), nil
}
