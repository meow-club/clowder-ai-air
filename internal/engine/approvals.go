package engine

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"

	"github.com/meow-club/clowder-ai-air/internal/applog"
	"github.com/meow-club/clowder-ai-air/internal/i18n"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

// ApprovalActionHandler defines a server-side gated side-effect executor.
// Built-in subsystems (e.g. schedules) and future plugins / memory writers register
// handlers here so every gated mutation shares one approval lifecycle, UI, receipt,
// and audit history without adapter bloat.
type ApprovalActionHandler interface {
	ActionType() string
	ActionLabel() string
	DefaultWakePolicy() store.ApprovalWakePolicy
	Validate(ctx context.Context, topic store.Topic, payload json.RawMessage) (ApprovalValidation, error)
	Execute(ctx context.Context, approval store.Approval) (result any, summary string, err error)
}

// ApprovalValidation carries normalized metadata produced by a handler before persisting.
type ApprovalValidation struct {
	Title             string
	Summary           string
	Preview           []store.ApprovalPreviewRow
	NormalizedPayload json.RawMessage
}

// CreateApprovalInput is the unified request to create either a structured decision
// (`kind=decision`) or a gated side-effect proposal (`kind=action`).
type CreateApprovalInput struct {
	TopicID         string
	SourceMessageID string
	FromAgentID     string
	Kind            store.ApprovalKind
	ActionType      string
	ActionLabel     string
	Title           string
	Summary         string
	Payload         json.RawMessage
	Preview         []store.ApprovalPreviewRow
	Options         []store.ApprovalOption
	AllowNote       *bool
	WakePolicy      store.ApprovalWakePolicy
}

// ResolveApprovalInput represents a human resolving an approval from either the Inbox
// drawer or the in-topic approval card.
//
// For `kind == decision`, `Decision == "reject"` encodes two distinct outcomes:
//   - non-empty `Reason`: user submitted a custom response instead of preset options
//     (writes a custom-response receipt and wakes the proposing agent);
//   - empty `Reason`: user skipped the decision card (writes a skipped receipt and
//     clears the pending item without waking the agent so it does not race with the
//     user's next chat message).
type ResolveApprovalInput struct {
	ApprovalID string
	Decision   string // "approve" | "reject" | "choose"
	Option     string // option ID or label (for decision kind)
	Reason     string // rejection reason, custom decision response, or optional human note
	DecidedBy  string
}

// RegisterApprovalHandler registers or replaces a server-side action executor.
func (e *Engine) RegisterApprovalHandler(h ApprovalActionHandler) {
	if h == nil || strings.TrimSpace(h.ActionType()) == "" {
		return
	}
	e.approvalHandlersMu.Lock()
	if e.approvalHandlers == nil {
		e.approvalHandlers = map[string]ApprovalActionHandler{}
	}
	e.approvalHandlers[strings.TrimSpace(h.ActionType())] = h
	e.approvalHandlersMu.Unlock()
}

func (e *Engine) lookupApprovalHandler(actionType string) (ApprovalActionHandler, bool) {
	e.approvalHandlersMu.RLock()
	defer e.approvalHandlersMu.RUnlock()
	h, ok := e.approvalHandlers[strings.TrimSpace(actionType)]
	return h, ok
}

// CreateApproval validates and persists a structured decision or action proposal,
// anchors an inline card message into the topic timeline, and broadcasts `approval_updated`.
func (e *Engine) CreateApproval(ctx context.Context, in CreateApprovalInput) (store.Approval, error) {
	topicID := strings.TrimSpace(in.TopicID)
	if topicID == "" {
		return store.Approval{}, errors.New("topicId 不能为空")
	}
	tp, err := e.store.GetTopic(ctx, topicID)
	if err != nil {
		return store.Approval{}, err
	}
	if tp.Archived {
		return store.Approval{}, errors.New("话题已归档，无法发起审批或拍板")
	}
	if tp.EndlessMode {
		return store.Approval{}, errors.New("当前话题处于无穷模式，禁止请求人类审批或拍板，请自行决策继续推进")
	}

	var fromID, fromName string
	if strings.TrimSpace(in.FromAgentID) != "" {
		agents, err := e.listResolvedAgents(ctx)
		if err != nil {
			return store.Approval{}, err
		}
		fromID = resolveSingleAgent(in.FromAgentID, agents)
		if fromID == "" {
			return store.Approval{}, fmt.Errorf("unknown sender agent %q", in.FromAgentID)
		}
		for _, a := range agents {
			if a.ID == fromID {
				fromName = a.DisplayName
				break
			}
		}
	}

	sourceMsgID := strings.TrimSpace(in.SourceMessageID)
	if sourceMsgID == "" && fromID != "" {
		e.mu.Lock()
		if s := e.slots[slotKey{topicID: topicID, agentID: fromID}]; s != nil && s.busy && s.activeMsgID != "" {
			sourceMsgID = s.activeMsgID
		}
		e.mu.Unlock()
	}

	kind := in.Kind
	if kind == "" {
		if len(in.Options) > 0 || strings.TrimSpace(in.ActionType) == "" || strings.TrimSpace(in.ActionType) == "decision.choice" {
			kind = store.ApprovalKindDecision
		} else {
			kind = store.ApprovalKindAction
		}
	}

	actionType := strings.TrimSpace(in.ActionType)
	actionLabel := strings.TrimSpace(in.ActionLabel)
	title := strings.TrimSpace(in.Title)
	summary := strings.TrimSpace(in.Summary)
	preview := in.Preview
	payloadJSON := "{}"
	if len(in.Payload) > 0 {
		payloadJSON = strings.TrimSpace(string(in.Payload))
	}
	options := make([]store.ApprovalOption, 0, len(in.Options))
	wakePolicy := in.WakePolicy
	allowNote := true
	if in.AllowNote != nil {
		allowNote = *in.AllowNote
	}

	switch kind {
	case store.ApprovalKindDecision:
		if actionType == "" {
			actionType = "decision.choice"
		}
		if actionLabel == "" {
			actionLabel = "方案拍板"
		}
		if title == "" {
			return store.Approval{}, errors.New("拍板问题标题不能为空")
		}
		if len(in.Options) == 0 {
			options = []store.ApprovalOption{
				{ID: "opt-1", Label: "同意", Recommended: true},
				{ID: "opt-2", Label: "暂不推进"},
			}
		} else {
			for i, o := range in.Options {
				lbl := strings.TrimSpace(o.Label)
				if lbl == "" {
					continue
				}
				oid := strings.TrimSpace(o.ID)
				if oid == "" {
					oid = fmt.Sprintf("opt-%d", i+1)
				}
				options = append(options, store.ApprovalOption{
					ID:          oid,
					Label:       lbl,
					Description: strings.TrimSpace(o.Description),
					Recommended: o.Recommended,
				})
			}
			if len(options) == 0 {
				return store.Approval{}, errors.New("至少需要一个有效选项")
			}
		}
		if wakePolicy == "" {
			wakePolicy = store.ApprovalWakeAlways
		}
		normalized, err := e.normalizeDecisionPayload(ctx, payloadJSON)
		if err != nil {
			return store.Approval{}, err
		}
		payloadJSON = normalized

	case store.ApprovalKindAction:
		if actionType == "" {
			return store.Approval{}, errors.New("副作用提案必须指定 actionType")
		}
		if handler, ok := e.lookupApprovalHandler(actionType); ok {
			val, vErr := handler.Validate(ctx, tp, json.RawMessage(payloadJSON))
			if vErr != nil {
				return store.Approval{}, vErr
			}
			if title == "" {
				title = strings.TrimSpace(val.Title)
			}
			if summary == "" {
				summary = strings.TrimSpace(val.Summary)
			}
			if len(preview) == 0 {
				preview = val.Preview
			}
			if len(val.NormalizedPayload) > 0 {
				payloadJSON = string(val.NormalizedPayload)
			}
			if actionLabel == "" {
				actionLabel = handler.ActionLabel()
			}
			if wakePolicy == "" {
				wakePolicy = handler.DefaultWakePolicy()
			}
		}
		if title == "" {
			return store.Approval{}, errors.New("审批标题不能为空")
		}
		if actionLabel == "" {
			actionLabel = defaultActionLabel(actionType)
		}
		if wakePolicy == "" {
			wakePolicy = store.ApprovalWakeOnReject
		}

	default:
		return store.Approval{}, fmt.Errorf("不支持的审批类型 %q", kind)
	}

	created, err := e.store.CreateApproval(ctx, store.Approval{
		TopicID:         topicID,
		SourceMessageID: sourceMsgID,
		AgentID:         fromID,
		AgentName:       fromName,
		Kind:            kind,
		ActionType:      actionType,
		ActionLabel:     actionLabel,
		Title:           title,
		Summary:         summary,
		PayloadJSON:     payloadJSON,
		Preview:         preview,
		Options:         options,
		AllowNote:       allowNote,
		Status:          store.ApprovalPending,
		ExecStatus:      store.ApprovalExecNone,
		WakePolicy:      wakePolicy,
	})
	if err != nil {
		return store.Approval{}, err
	}

	// Anchor an inline card message into the topic timeline so the human can act
	// directly in context and Inbox jumps land cleanly on the exact card.
	cardMsg, msgErr := e.store.CreateMessage(ctx, store.Message{
		TopicID:          topicID,
		Channel:          store.ChannelPublic,
		SenderType:       store.SenderSystem,
		SenderName:       fromName,
		AgentID:          fromID,
		ApprovalID:       created.ID,
		TriggerMessageID: sourceMsgID,
		Content:          "",
		Status:           store.StatusComplete,
	})
	if msgErr == nil {
		if linkErr := e.store.SetApprovalCardMessage(ctx, created.ID, cardMsg.ID); linkErr == nil {
			created.CardMessageID = cardMsg.ID
		}
		e.broker.Publish(topicID, SSEEvent{Type: "message_created", Data: cardMsg})
	}
	if fromID != "" {
		e.mu.Lock()
		if s := e.slots[slotKey{topicID: topicID, agentID: fromID}]; s != nil && s.busy {
			s.proposedApproval = true
		}
		e.mu.Unlock()
	}

	// Surface topic attention status (same lifecycle rule as PingHuman).
	notePrefix := "待审批"
	if kind == store.ApprovalKindDecision {
		notePrefix = "待拍板"
	}
	note := fmt.Sprintf("%s：%s", notePrefix, truncateHeadTail(title, 48))
	if fromName != "" {
		note = fmt.Sprintf("%s · %s：%s", fromName, notePrefix, truncateHeadTail(title, 44))
	}
	tp.NeedsReplyNote = note
	if len(e.ActiveAgents(topicID)) == 0 {
		tp.Status = store.TopicNeedsReply
		tp.StatusNote = note
	}
	if updatedTopic, uErr := e.store.UpdateTopic(ctx, tp); uErr == nil {
		e.publishTopicUpdated(updatedTopic)
	}

	e.publishApprovalUpdated(created)
	applog.Info("engine", "approval.created",
		"id", created.ID,
		"topic", applog.ShortID(topicID),
		"agent", fromID,
		"kind", string(created.Kind),
		"action", created.ActionType,
	)
	return created, nil
}

// normalizeDecisionPayload validates the decision card payload, strips any
// client-supplied workRefs, resolves `works` references against the works
// library and pins each to its latest published version at card creation time.
func (e *Engine) normalizeDecisionPayload(ctx context.Context, payloadJSON string) (string, error) {
	raw := strings.TrimSpace(payloadJSON)
	if raw == "" {
		raw = "{}"
	}
	var obj map[string]json.RawMessage
	if err := json.Unmarshal([]byte(raw), &obj); err != nil || obj == nil {
		return "", errors.New("拍板卡 payload 必须是 JSON 对象")
	}
	delete(obj, "workRefs")

	if rawWorks, hasWorks := obj["works"]; hasWorks {
		if trimmed := strings.TrimSpace(string(rawWorks)); trimmed == "null" {
			return "", errors.New("拍板卡 works 必须是作品标识字符串数组")
		}
		var works []string
		if err := json.Unmarshal(rawWorks, &works); err != nil {
			return "", errors.New("拍板卡 works 必须是作品标识字符串数组")
		}
		seen := make(map[string]bool, len(works))
		refs := make([]store.WorkCardRef, 0, len(works))
		for _, rawKey := range works {
			key := strings.TrimSpace(rawKey)
			if key == "" {
				return "", errors.New("挂载作品标识不能为空")
			}
			work, err := e.store.GetWork(ctx, key)
			if err != nil {
				if errors.Is(err, store.ErrNotFound) {
					return "", fmt.Errorf("挂载作品 %q 不存在", key)
				}
				return "", fmt.Errorf("查询挂载作品 %q: %w", key, err)
			}
			if work.Latest == nil || work.Latest.Version <= 0 {
				return "", fmt.Errorf("挂载作品 %q 尚无可用版本", key)
			}
			if seen[work.ID] {
				continue
			}
			seen[work.ID] = true
			refs = append(refs, store.NewWorkCardRef(work, *work.Latest))
		}
		delete(obj, "works")
		if len(refs) > 0 {
			refsJSON, err := json.Marshal(refs)
			if err != nil {
				return "", err
			}
			obj["workRefs"] = refsJSON
		}
	}
	encoded, err := json.Marshal(obj)
	if err != nil {
		return "", err
	}
	return string(encoded), nil
}

// ResolveApproval atomically settles a pending approval, runs its registered server-side
// executor (if approved), writes a concise structured receipt back to the origin topic,
// and delivers it via live Steer or agent wake according to wakePolicy.
func (e *Engine) ResolveApproval(ctx context.Context, in ResolveApprovalInput) (store.Approval, error) {
	id := strings.TrimSpace(in.ApprovalID)
	if id == "" {
		return store.Approval{}, errors.New("approvalId 不能为空")
	}
	cur, err := e.store.GetApproval(ctx, id)
	if err != nil {
		return store.Approval{}, err
	}
	if cur.Status != store.ApprovalPending {
		return cur, nil
	}

	decision := strings.ToLower(strings.TrimSpace(in.Decision))
	reason := strings.TrimSpace(in.Reason)
	if len([]rune(reason)) > 500 {
		reason = string([]rune(reason)[:500])
	}
	decidedBy := strings.TrimSpace(in.DecidedBy)
	if decidedBy == "" {
		decidedBy = "用户"
	}

	var nextStatus store.ApprovalStatus
	var chosenOption string

	switch decision {
	case "approve", "choose":
		nextStatus = store.ApprovalApproved
		if cur.Kind == store.ApprovalKindDecision {
			optInput := strings.TrimSpace(in.Option)
			if optInput == "" && len(cur.Options) > 0 {
				// Pick recommended or first option when approving without explicit option.
				picked := cur.Options[0]
				for _, o := range cur.Options {
					if o.Recommended {
						picked = o
						break
					}
				}
				chosenOption = picked.Label
			} else if len(cur.Options) > 0 {
				matched := ""
				for _, o := range cur.Options {
					if o.ID == optInput || o.Label == optInput {
						matched = o.Label
						break
					}
				}
				if matched == "" {
					return store.Approval{}, fmt.Errorf("未知选项 %q", optInput)
				}
				chosenOption = matched
			} else {
				chosenOption = optInput
			}
		}
	case "reject":
		nextStatus = store.ApprovalRejected
	default:
		return store.Approval{}, fmt.Errorf("不支持的决议类型 %q（仅支持 approve / reject / choose）", in.Decision)
	}

	settled, changed, err := e.store.ResolveApprovalCAS(ctx, id, nextStatus, chosenOption, reason, decidedBy)
	if err != nil {
		return store.Approval{}, err
	}
	if !changed {
		// Another request won the CAS race; return canonical settled state without double execution.
		return settled, nil
	}

	// Execute registered server-side side effect ONLY after CAS approval succeeds.
	if settled.Status == store.ApprovalApproved && settled.Kind == store.ApprovalKindAction {
		if handler, ok := e.lookupApprovalHandler(settled.ActionType); ok {
			resVal, execSummary, execErr := handler.Execute(ctx, settled)
			if execErr != nil {
				if updated, uErr := e.store.UpdateApprovalExecution(ctx, settled.ID, store.ApprovalExecFailed, "", "", execErr.Error()); uErr == nil {
					settled = updated
				}
				applog.Warn("engine", "approval.exec_failed", "id", settled.ID, "action", settled.ActionType, "err", execErr)
			} else {
				resJSON := ""
				if resVal != nil {
					if raw, mErr := json.Marshal(resVal); mErr == nil {
						resJSON = string(raw)
					}
				}
				if updated, uErr := e.store.UpdateApprovalExecution(ctx, settled.ID, store.ApprovalExecSucceeded, resJSON, execSummary, ""); uErr == nil {
					settled = updated
				}
				applog.Info("engine", "approval.exec_succeeded", "id", settled.ID, "action", settled.ActionType)
			}
		}
	}

	e.publishApprovalUpdated(settled)
	e.reconcileTopicAfterApprovalChange(ctx, settled.TopicID)

	// Dual-channel receipt back to origin topic + proposing agent.
	loc := e.resolvedLocale(ctx)
	receiptText := formatApprovalReceiptForLocale(settled, loc)
	receiptMsg, msgErr := e.store.CreateMessage(ctx, store.Message{
		TopicID:          settled.TopicID,
		Channel:          store.ChannelPublic,
		SenderType:       store.SenderSystem,
		SenderName:       decidedBy,
		TriggerMessageID: settled.CardMessageID,
		Content:          receiptText,
		Status:           store.StatusComplete,
	})
	if msgErr == nil {
		_, _ = e.store.MarkTopicRead(ctx, settled.TopicID, receiptMsg.Seq)
		if fresh, fErr := e.store.GetTopic(ctx, settled.TopicID); fErr == nil {
			e.publishTopicUpdated(fresh)
		}
		e.broker.Publish(settled.TopicID, SSEEvent{Type: "message_created", Data: receiptMsg})

		if targetAgent := strings.TrimSpace(settled.AgentID); targetAgent != "" {
			e.deliverApprovalReceiptToAgent(settled, receiptMsg, receiptText, targetAgent)
		}
	}

	applog.Info("engine", "approval.resolved",
		"id", settled.ID,
		"topic", applog.ShortID(settled.TopicID),
		"status", string(settled.Status),
		"exec", string(settled.ExecStatus),
	)
	return settled, nil
}

// CancelApproval cancels a still-pending approval (e.g. withdrawn by agent or human).
func (e *Engine) CancelApproval(ctx context.Context, approvalID, reason string) (store.Approval, error) {
	id := strings.TrimSpace(approvalID)
	if id == "" {
		return store.Approval{}, errors.New("approvalId 不能为空")
	}
	settled, changed, err := e.store.CancelApprovalCAS(ctx, id, reason)
	if err != nil {
		return store.Approval{}, err
	}
	if changed {
		e.publishApprovalUpdated(settled)
		e.reconcileTopicAfterApprovalChange(ctx, settled.TopicID)
	}
	return settled, nil
}

func (e *Engine) publishApprovalUpdated(a store.Approval) {
	ev := SSEEvent{Type: "approval_updated", Data: a}
	if a.TopicID != "" {
		e.broker.Publish(a.TopicID, ev)
	}
	e.broker.Publish(GlobalTopicKey, ev)
}

func (e *Engine) reconcileTopicAfterApprovalChange(ctx context.Context, topicID string) {
	tp, err := e.store.GetTopic(ctx, topicID)
	if err != nil {
		return
	}
	rem, err := e.store.CountPendingApprovalsByTopic(ctx, topicID)
	if err != nil {
		return
	}
	if rem > 0 {
		return
	}
	if tp.Status == store.TopicError {
		return
	}
	tp.NeedsReplyNote = ""
	if tp.Status == store.TopicNeedsReply {
		if len(e.ActiveAgents(topicID)) > 0 {
			tp.Status = store.TopicWorking
		} else {
			tp.Status = store.TopicIdle
			tp.StatusNote = ""
		}
	}
	if updated, uErr := e.store.UpdateTopic(ctx, tp); uErr == nil {
		e.publishTopicUpdated(updated)
	}
}

func (e *Engine) deliverApprovalReceiptToAgent(settled store.Approval, receiptMsg store.Message, receiptText, targetAgent string) {
	// 1. If the proposing agent is actively running in this topic right now, push via Steer.
	if ok, _ := e.trySteerActive(settled.TopicID, targetAgent, receiptText, receiptMsg.ID, nil); ok {
		return
	}
	// 2. Otherwise wake according to wakePolicy.
	shouldWake := false
	switch settled.WakePolicy {
	case store.ApprovalWakeAlways:
		shouldWake = true
	case store.ApprovalWakeOnReject:
		shouldWake = settled.Status == store.ApprovalRejected || settled.ExecStatus == store.ApprovalExecFailed
	case store.ApprovalWakeNever:
		shouldWake = false
	default:
		shouldWake = settled.Kind == store.ApprovalKindDecision
	}
	// Empty-reason reject on a decision card means "Skip": clear the pending
	// card and leave a receipt in history without waking the agent to guess.
	if settled.Kind == store.ApprovalKindDecision &&
		settled.Status == store.ApprovalRejected &&
		strings.TrimSpace(settled.DecisionReason) == "" {
		shouldWake = false
	}
	if !shouldWake {
		return
	}
	loc := e.resolvedLocale(context.Background())
	note := i18n.Pick(loc, "人类已完成审批/拍板，请按回执结果继续处理", "The user has resolved the approval/decision—proceed according to the receipt.")
	if settled.Status == store.ApprovalRejected {
		if settled.Kind == store.ApprovalKindDecision {
			note = i18n.Pick(loc, "人类未选预设方案并给出了自定义回复，请按人类意见调整方案", "The user provided a custom response instead of the preset options—revise your plan based on their feedback.")
		} else {
			note = i18n.Pick(loc, "人类拒绝了你的提案，请根据拒绝原因调整方案", "The user rejected your proposal—adjust your plan based on their reason.")
		}
	}
	_ = e.dispatchTargets(settled.TopicID, []string{targetAgent}, ModeExecute, receiptMsg, false, note, "", 0, "")
}

func formatApprovalReceipt(a store.Approval) string {
	return formatApprovalReceiptForLocale(a, i18n.LocaleZhCN)
}

func formatApprovalReceiptForLocale(a store.Approval, loc i18n.Locale) string {
	if i18n.IsEnglish(loc) {
		var parts []string
		if a.Kind == store.ApprovalKindDecision {
			if a.Status == store.ApprovalApproved {
				parts = append(parts, fmt.Sprintf("[Decision Receipt] Selected \"%s\" (for \"%s\")", a.ChosenOption, a.Title))
				if a.DecisionReason != "" {
					parts = append(parts, "Note: "+a.DecisionReason)
				}
				return strings.Join(parts, " · ")
			}
			if strings.TrimSpace(a.DecisionReason) != "" {
				return fmt.Sprintf("[Decision Receipt] Custom response (for \"%s\"): %s", a.Title, strings.TrimSpace(a.DecisionReason))
			}
			return fmt.Sprintf("[Decision Receipt] Skipped \"%s\"", a.Title)
		}

		if a.Status == store.ApprovalApproved {
			parts = append(parts, fmt.Sprintf("[Approval Receipt] Approved \"%s\" (%s)", a.Title, a.ActionType))
			switch a.ExecStatus {
			case store.ApprovalExecSucceeded:
				if a.ExecSummary != "" {
					parts = append(parts, "Result: "+a.ExecSummary)
				} else {
					parts = append(parts, "Executed on server")
				}
			case store.ApprovalExecFailed:
				parts = append(parts, "Execution failed: "+a.ExecError)
			}
		} else {
			parts = append(parts, fmt.Sprintf("[Approval Receipt] Rejected \"%s\" (%s)", a.Title, a.ActionType))
			if a.DecisionReason != "" {
				parts = append(parts, "Reason: "+a.DecisionReason)
			}
		}
		return strings.Join(parts, " · ")
	}

	var parts []string
	if a.Kind == store.ApprovalKindDecision {
		if a.Status == store.ApprovalApproved {
			parts = append(parts, fmt.Sprintf("【拍板回执】已选定「%s」（针对「%s」）", a.ChosenOption, a.Title))
			if a.DecisionReason != "" {
				parts = append(parts, "附言："+a.DecisionReason)
			}
			return strings.Join(parts, " · ")
		}
		if strings.TrimSpace(a.DecisionReason) != "" {
			return fmt.Sprintf("【拍板回执】自定义回复（针对「%s」）：%s", a.Title, strings.TrimSpace(a.DecisionReason))
		}
		return fmt.Sprintf("【拍板回执】已跳过「%s」", a.Title)
	}

	if a.Status == store.ApprovalApproved {
		parts = append(parts, fmt.Sprintf("【审批回执】已批准「%s」（%s）", a.Title, a.ActionType))
		switch a.ExecStatus {
		case store.ApprovalExecSucceeded:
			if a.ExecSummary != "" {
				parts = append(parts, "执行结果："+a.ExecSummary)
			} else {
				parts = append(parts, "服务端已执行完成")
			}
		case store.ApprovalExecFailed:
			parts = append(parts, "执行失败："+a.ExecError)
		}
	} else {
		parts = append(parts, fmt.Sprintf("【审批回执】已拒绝「%s」（%s）", a.Title, a.ActionType))
		if a.DecisionReason != "" {
			parts = append(parts, "原因："+a.DecisionReason)
		}
	}
	return strings.Join(parts, " · ")
}

func defaultActionLabel(actionType string) string {
	switch {
	case strings.HasPrefix(actionType, "schedule."):
		return "定时任务"
	case strings.HasPrefix(actionType, "memory."):
		return "长期记忆"
	case strings.HasPrefix(actionType, "plugin."):
		return "插件动作"
	default:
		return "系统审批"
	}
}
