package engine

import (
	"fmt"
	goruntime "runtime"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/meow-club/clowder-ai-air/internal/i18n"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

// TurnPromptResult captures the rendered turn prompt along with exact delivery
// metadata so the engine only marks messages that were actually observed.
type TurnPromptResult struct {
	Prompt              string
	DeliveredMessageIDs []string
	OmittedHistoryCount int
	ActivePeers         []string
}

// BuildTurnPrompt formats optional same-project concurrent peer hints, incremental cross-agent
// history, optional critique tag, explicit handoff goal, and trigger content.
func BuildTurnPrompt(
	self store.Agent,
	agentNames map[string]string,
	unseenHistory []store.Message,
	trigger store.Message,
	critique bool,
	handoffGoal string,
	concurrentPeers ...ConcurrentPeerHint,
) string {
	return BuildTurnPromptDetailed(
		self,
		agentNames,
		unseenHistory,
		nil,
		true,
		trigger,
		critique,
		handoffGoal,
		concurrentPeers...,
	).Prompt
}

// BuildTurnPromptDetailedForLocale renders the turn prompt in the specified locale.
func BuildTurnPromptDetailedForLocale(
	self store.Agent,
	agentNames map[string]string,
	allMessages []store.Message,
	seenIDs map[string]bool,
	hasSession bool,
	trigger store.Message,
	critique bool,
	handoffGoal string,
	loc i18n.Locale,
	concurrentPeers ...ConcurrentPeerHint,
) TurnPromptResult {
	return buildTurnPromptWithLimitAndLocale(
		self,
		agentNames,
		allMessages,
		seenIDs,
		hasSession,
		trigger,
		critique,
		handoffGoal,
		maxHistoryRunes,
		maxPerMsgRunes,
		loc,
		concurrentPeers...,
	)
}

// BuildTurnPromptDetailed formats a turn prompt using exact per-message seen IDs instead of a
// single monotonic watermark, adds explicit truncation notices (counted in runes, not bytes),
// preserves the agent's own earlier replies during cold/rebuilt sessions, and surfaces
// currently-streaming sibling agents in the same topic.
func BuildTurnPromptDetailed(
	self store.Agent,
	agentNames map[string]string,
	allMessages []store.Message,
	seenIDs map[string]bool,
	hasSession bool,
	trigger store.Message,
	critique bool,
	handoffGoal string,
	concurrentPeers ...ConcurrentPeerHint,
) TurnPromptResult {
	return buildTurnPromptWithLimit(
		self,
		agentNames,
		allMessages,
		seenIDs,
		hasSession,
		trigger,
		critique,
		handoffGoal,
		maxHistoryRunes,
		maxPerMsgRunes,
		concurrentPeers...,
	)
}

func buildTurnPromptWithLimit(
	self store.Agent,
	agentNames map[string]string,
	allMessages []store.Message,
	seenIDs map[string]bool,
	hasSession bool,
	trigger store.Message,
	critique bool,
	handoffGoal string,
	historyBudgetRunes int,
	perMsgBudgetRunes int,
	concurrentPeers ...ConcurrentPeerHint,
) TurnPromptResult {
	var b strings.Builder
	var result TurnPromptResult

	writeConcurrentPeersZh(&b, concurrentPeers)

	filtered, activePeers := filterTurnHistoryMessages(self.ID, agentNames, allMessages, seenIDs, hasSession, trigger.ID)
	result.ActivePeers = activePeers
	result.DeliveredMessageIDs = collectDeliveredMessageIDs(filtered, trigger.ID)

	if len(filtered) > 0 {
		result.OmittedHistoryCount = writeTurnHistorySectionZh(&b, self.ID, agentNames, allMessages, filtered, hasSession, trigger, historyBudgetRunes, perMsgBudgetRunes)
	}
	if len(result.ActivePeers) > 0 {
		fmt.Fprintf(&b, "[本话题并发状态] %s 正在回复中（尚未完成；本轮双方各自结束后系统不会自动续聊，如需对方审校、汇合或继续推进，请显式 handoff 给对方）。\n\n", strings.Join(result.ActivePeers, "、"))
	}
	if critique {
		fmt.Fprintf(&b, "[模式提示] 用户开启了 #critique：请直指问题、隐患与反例，不要客套。\n\n")
	}
	if strings.TrimSpace(handoffGoal) != "" {
		fmt.Fprintf(&b, "[明确交接目标] %s\n\n", strings.TrimSpace(handoffGoal))
	}

	writeTurnTriggerSectionZh(&b, self.ID, agentNames, trigger)
	result.Prompt = b.String()
	return result
}

func writeConcurrentPeersZh(b *strings.Builder, concurrentPeers []ConcurrentPeerHint) {
	if len(concurrentPeers) == 0 {
		return
	}
	b.WriteString("[同项目并发提醒] 当前另有话题正在操作相同项目目录，改动公共文件前建议先查看进展或私聊对齐：\n")
	for _, peer := range concurrentPeers {
		title := strings.TrimSpace(peer.Title)
		if title == "" {
			title = "未命名话题"
		}
		var parts []string
		for _, a := range peer.ActiveAgents {
			label := a.DisplayName
			if label == "" {
				label = a.AgentID
			}
			if a.Activity != "" {
				parts = append(parts, fmt.Sprintf("%s（`%s`：%s）", label, a.AgentID, a.Activity))
			} else {
				parts = append(parts, fmt.Sprintf("%s（`%s`）", label, a.AgentID))
			}
		}
		fmt.Fprintf(b, "- 话题「%s」（ID: `%s`）：%s 正在干活\n", title, peer.TopicID, strings.Join(parts, "、"))
	}
	b.WriteString("（看详情：`\"$CLOWDER_BIN\" peer peek <话题ID>`；跨话题私聊：`\"$CLOWDER_BIN\" peer send <成员ID> --topic <话题ID> \"消息\"`）\n\n")
}

func filterTurnHistoryMessages(
	selfID string,
	agentNames map[string]string,
	allMessages []store.Message,
	seenIDs map[string]bool,
	hasSession bool,
	triggerID string,
) (filtered []store.Message, activePeers []string) {
	activePeerSeen := map[string]bool{}
	for _, m := range allMessages {
		if m.ID == triggerID {
			continue
		}
		if m.Status == store.StatusStreaming {
			if m.Channel != store.ChannelDM && m.SenderType == store.SenderAgent && m.AgentID != "" && m.AgentID != selfID {
				label := m.AgentID
				if n, ok := agentNames[m.AgentID]; ok && n != "" {
					label = n
				}
				if !activePeerSeen[label] {
					activePeerSeen[label] = true
					activePeers = append(activePeers, label)
				}
			}
			continue
		}
		if m.Channel == store.ChannelDM && !dmVisibleToAgent(m, selfID) {
			continue
		}
		if hasSession && m.Channel != store.ChannelDM && m.SenderType == store.SenderAgent && m.AgentID == selfID {
			continue
		}
		if seenIDs != nil && seenIDs[m.ID] {
			continue
		}
		if strings.TrimSpace(m.Content) == "" && len(m.Attachments) == 0 && m.WorkRef == nil && !isTerminalAgentMessage(m) {
			continue
		}
		filtered = append(filtered, m)
	}
	return filtered, activePeers
}

func collectDeliveredMessageIDs(filtered []store.Message, triggerID string) []string {
	delivered := make([]string, 0, len(filtered)+1)
	for _, m := range filtered {
		if m.ID != "" {
			delivered = append(delivered, m.ID)
		}
	}
	if triggerID != "" {
		delivered = append(delivered, triggerID)
	}
	return delivered
}

func writeTurnHistorySectionZh(
	b *strings.Builder,
	selfID string,
	agentNames map[string]string,
	allMessages []store.Message,
	filtered []store.Message,
	hasSession bool,
	trigger store.Message,
	historyBudgetRunes int,
	perMsgBudgetRunes int,
) int {
	msgByID := make(map[string]store.Message, len(allMessages))
	for _, m := range allMessages {
		if m.ID != "" {
			msgByID[m.ID] = m
		}
	}
	refTime := trigger.CreatedAt
	if refTime.IsZero() {
		refTime = time.Now()
	}

	var entries []string
	totalRunes := 0
	for i := len(filtered) - 1; i >= 0; i-- {
		entry := formatHistoryEntry(filtered[i], selfID, agentNames, msgByID, refTime, perMsgBudgetRunes)
		entryRunes := utf8.RuneCountInString(entry)
		sepRunes := 0
		if len(entries) > 0 {
			sepRunes = 2
		}
		if historyBudgetRunes > 0 && totalRunes+sepRunes+entryRunes > historyBudgetRunes && len(entries) > 0 {
			break
		}
		entries = append(entries, entry)
		totalRunes += sepRunes + entryRunes
	}
	for l, r := 0, len(entries)-1; l < r; l, r = l+1, r-1 {
		entries[l], entries[r] = entries[r], entries[l]
	}
	omitted := len(filtered) - len(entries)
	joined := strings.Join(entries, "\n\n")
	switch {
	case omitted > 0:
		fmt.Fprintf(
			b,
			"[对话历史 - 显示最近 %d 条，另有 %d 条更早消息因篇幅未展开；如需查阅完整记录可运行 \"$CLOWDER_BIN\" session read \"clowder:$CLOWDER_TOPIC_ID\"]\n%s\n[/对话历史]\n\n",
			len(entries), omitted, joined,
		)
	case !hasSession:
		fmt.Fprintf(b, "[对话历史 - 本话题此前 %d 条消息]\n%s\n[/对话历史]\n\n", len(entries), joined)
	default:
		fmt.Fprintf(b, "[对话历史 - 自你上次发言后的 %d 条消息]\n%s\n[/对话历史]\n\n", len(entries), joined)
	}
	return omitted
}

func writeTurnTriggerSectionZh(b *strings.Builder, selfID string, agentNames map[string]string, trigger store.Message) {
	switch trigger.SenderType {
	case store.SenderEvent:
		b.WriteString(formatExternalEventPrompt(trigger))
	case store.SenderSchedule:
		label := "定时任务"
		if trigger.ScheduleMeta != nil && strings.TrimSpace(trigger.ScheduleMeta.ScheduleName) != "" {
			label = "定时任务 · " + strings.TrimSpace(trigger.ScheduleMeta.ScheduleName)
		}
		if strings.TrimSpace(trigger.Content) != "" {
			fmt.Fprintf(b, "[%s]\n%s", label, strings.TrimSpace(trigger.Content))
		} else {
			fmt.Fprintf(b, "[%s]", label)
		}
		if trigger.ScheduleMeta != nil && strings.TrimSpace(trigger.ScheduleMeta.CheckOutput) != "" {
			fmt.Fprintf(b, "\n\n[前置检查输出]\n%s", strings.TrimSpace(trigger.ScheduleMeta.CheckOutput))
		}
	default:
		sender := resolveTriggerSenderZh(selfID, agentNames, trigger)
		if strings.TrimSpace(trigger.Content) != "" {
			fmt.Fprintf(b, "[%s]\n%s", sender, trigger.Content)
		} else {
			fmt.Fprintf(b, "[%s]", sender)
		}
	}
	if attBlock := formatAttachmentBlock(trigger.Attachments); attBlock != "" {
		fmt.Fprintf(b, "\n\n%s", attBlock)
	}
	if trigger.Channel == store.ChannelDM {
		if trigger.PeerTopicID != "" {
			fmt.Fprintf(b, "\n\n[跨话题私聊回复说明] 这是来自其他话题的私聊，你的回复仅记录在两边私聊折叠区，不会打扰主对话，也无法在私聊回合触发公屏 handoff；请简明直接回应。")
		} else {
			fmt.Fprintf(b, "\n\n[私聊回复说明] 这是同伴发来的私聊，你的回复仅记录在私聊折叠区，不会打扰主对话，也无法在私聊回合触发公屏 handoff 或自动唤醒对方开启新一轮主线；请简明直接回应，勿在私聊中静默吞掉公屏主线交付。")
		}
	}
}

func resolveTriggerSenderZh(selfID string, agentNames map[string]string, trigger store.Message) string {
	if trigger.Channel == store.ChannelDM && trigger.SenderType == store.SenderAgent {
		fromName := trigger.AgentID
		if n, ok := agentNames[trigger.AgentID]; ok {
			fromName = n
		}
		if trigger.PeerTopicID != "" {
			peerTitle := strings.TrimSpace(trigger.PeerTopicTitle)
			if peerTitle == "" {
				peerTitle = trigger.PeerTopicID
			}
			return fmt.Sprintf("来自话题「%s」(%s) 的 %s（跨话题私聊）", peerTitle, trigger.PeerTopicID, fromName)
		}
		return fromName + "（私聊）"
	}
	if trigger.SenderName != "" && trigger.SenderType == store.SenderUser {
		return trigger.SenderName
	}
	if trigger.SenderType == store.SenderSystem {
		return "系统"
	}
	if trigger.SenderType == store.SenderAgent {
		if trigger.AgentID == selfID {
			return "你上一轮的阶段汇报"
		}
		if n, ok := agentNames[trigger.AgentID]; ok {
			return n + "（交接）"
		}
		return trigger.AgentID + "（交接）"
	}
	return "用户"
}

func formatMessageSpeaker(m store.Message, selfID string, agentNames map[string]string) string {
	if m.Channel == store.ChannelDM {
		fromName := m.AgentID
		if n, ok := agentNames[m.AgentID]; ok && n != "" {
			fromName = n
		}
		toName := m.RecipientAgentID
		if n, ok := agentNames[m.RecipientAgentID]; ok && n != "" {
			toName = n
		}
		peerLabel := strings.TrimSpace(m.PeerTopicTitle)
		if peerLabel == "" {
			peerLabel = m.PeerTopicID
		}
		switch m.PeerDirection {
		case store.PeerDirOut:
			return fmt.Sprintf("跨话题私聊 %s→[%s]%s", fromName, peerLabel, toName)
		case store.PeerDirIn:
			return fmt.Sprintf("跨话题私聊 [%s]%s→%s", peerLabel, fromName, toName)
		default:
			return fmt.Sprintf("私聊 %s→%s", fromName, toName)
		}
	}
	if m.SenderName != "" && m.SenderType == store.SenderUser {
		return m.SenderName
	}
	if m.SenderType == store.SenderAgent {
		who := m.AgentID
		if n, ok := agentNames[m.AgentID]; ok && n != "" {
			who = n
		}
		if selfID != "" && m.AgentID == selfID {
			who += "（你之前的发言）"
		}
		return who
	}
	if m.SenderType == store.SenderSystem {
		return "系统"
	}
	if m.SenderType == store.SenderEvent {
		return formatExternalEventLabel(m)
	}
	if m.SenderType == store.SenderSchedule {
		if m.ScheduleMeta != nil && strings.TrimSpace(m.ScheduleMeta.ScheduleName) != "" {
			return "定时任务 · " + strings.TrimSpace(m.ScheduleMeta.ScheduleName)
		}
		return "定时任务"
	}
	return "用户"
}

func formatHistoryHeader(
	m store.Message,
	selfID string,
	agentNames map[string]string,
	msgByID map[string]store.Message,
	refTime time.Time,
) string {
	parts := make([]string, 0, 5)
	if m.Seq > 0 {
		parts = append(parts, fmt.Sprintf("#%d", m.Seq))
	}
	if !m.CreatedAt.IsZero() {
		local := m.CreatedAt.Local()
		refLocal := refTime.Local()
		if local.Year() == refLocal.Year() && local.YearDay() == refLocal.YearDay() {
			parts = append(parts, local.Format("15:04"))
		} else {
			parts = append(parts, local.Format("01-02 15:04"))
		}
	}
	parts = append(parts, formatMessageSpeaker(m, selfID, agentNames))
	if m.TriggerMessageID != "" {
		if ref, ok := msgByID[m.TriggerMessageID]; ok {
			refWho := formatMessageSpeaker(ref, "", agentNames)
			if ref.Seq > 0 {
				parts = append(parts, fmt.Sprintf("回复 #%d %s", ref.Seq, refWho))
			} else {
				parts = append(parts, fmt.Sprintf("回复 %s", refWho))
			}
		}
	}
	if status := formatHistoryStatusLabel(m, i18n.LocaleZhCN); status != "" {
		parts = append(parts, status)
	}
	if m.Status == store.StatusComplete && m.Action != nil && (m.Action.Action == "handoff" || m.Action.Action == "parallel") && len(m.Action.Targets) > 0 {
		targetNames := make([]string, 0, len(m.Action.Targets))
		for _, id := range m.Action.Targets {
			if n, ok := agentNames[id]; ok && n != "" {
				targetNames = append(targetNames, n)
			} else if id != "" {
				targetNames = append(targetNames, id)
			}
		}
		if len(targetNames) > 0 {
			verb := "交接"
			if m.Action.Action == "parallel" {
				verb = "并行"
			}
			parts = append(parts, fmt.Sprintf("%s→%s", verb, strings.Join(targetNames, "、")))
		}
	}
	return "[" + strings.Join(parts, " · ") + "]"
}

func isTerminalAgentMessage(m store.Message) bool {
	return m.SenderType == store.SenderAgent && (m.Status == store.StatusInterrupted || m.Status == store.StatusError)
}

func interruptedReasonKey(errText string) string {
	raw := strings.TrimSpace(errText)
	if raw == "" {
		return ""
	}
	if raw == strings.TrimSpace(plannedRestartCancelMessage(i18n.LocaleZhCN)) || raw == strings.TrimSpace(plannedRestartCancelMessage(i18n.LocaleEn)) {
		return "planned_restart"
	}
	if strings.HasPrefix(raw, "热重启排空超时（") && strings.HasSuffix(raw, "），已中断执行") {
		return "drain_timeout"
	}
	return ""
}

func historyErrorKindLabel(kind RuntimeErrorKind, loc i18n.Locale) string {
	if i18n.IsEnglish(loc) {
		switch kind {
		case ErrorKindSessionExpired:
			return "session expired"
		case ErrorKindTransient:
			return "transient upstream error"
		case ErrorKindRateLimit:
			return "rate limit"
		case ErrorKindQuotaExhausted:
			return "quota exhausted"
		case ErrorKindAuth:
			return "authentication"
		case ErrorKindInvalidModel:
			return "model configuration or context limit"
		case ErrorKindPermission:
			return "CLI unavailable or permission denied"
		}
		return ""
	}
	switch kind {
	case ErrorKindSessionExpired:
		return "会话已过期"
	case ErrorKindTransient:
		return "上游临时波动"
	case ErrorKindRateLimit:
		return "上游限流"
	case ErrorKindQuotaExhausted:
		return "配额或额度已用尽"
	case ErrorKindAuth:
		return "登录或鉴权失效"
	case ErrorKindInvalidModel:
		return "模型配置或上下文受限"
	case ErrorKindPermission:
		return "CLI 不可用或权限受限"
	}
	return ""
}

func formatHistoryStatusLabel(m store.Message, loc i18n.Locale) string {
	if !isTerminalAgentMessage(m) {
		return ""
	}
	if m.Status == store.StatusError {
		kind := ClassifyRuntimeError(nil, m.ErrorText).Kind
		if detail := historyErrorKindLabel(kind, loc); detail != "" {
			return i18n.Pick(loc, "失败（"+detail+"）", "Failed ("+detail+")")
		}
		return i18n.Pick(loc, "失败", "Failed")
	}
	reason := ""
	switch interruptedReasonKey(m.ErrorText) {
	case "planned_restart":
		reason = i18n.Pick(loc, "计划重启", "planned restart")
	case "drain_timeout":
		reason = i18n.Pick(loc, "排空超时", "drain timeout")
	}
	partial := strings.TrimSpace(m.Content) != ""
	if i18n.IsEnglish(loc) {
		switch {
		case reason != "" && partial:
			return "Interrupted (" + reason + "), partial reply, do not reassign solely for this reason"
		case reason != "":
			return "Interrupted (" + reason + "), do not reassign solely for this reason"
		case partial:
			return "Interrupted, partial reply, do not reassign solely for this reason"
		default:
			return "Interrupted, do not reassign solely for this reason"
		}
	}
	switch {
	case reason != "" && partial:
		return "已中断（" + reason + "），以下为未完成内容，勿仅因中断重派"
	case reason != "":
		return "已中断（" + reason + "），勿仅因中断重派"
	case partial:
		return "已中断，以下为未完成内容，勿仅因中断重派"
	default:
		return "已中断，勿仅因中断重派"
	}
}

func formatHistoryEntry(
	m store.Message,
	selfID string,
	agentNames map[string]string,
	msgByID map[string]store.Message,
	refTime time.Time,
	perMsgBudgetRunes int,
) string {
	lines := make([]string, 0, 4)
	lines = append(lines, formatHistoryHeader(m, selfID, agentNames, msgByID, refTime))
	if strings.TrimSpace(m.Content) != "" {
		body := strings.Trim(truncateHeadTail(m.Content, perMsgBudgetRunes), "\r\n")
		if body != "" {
			if m.SenderType == store.SenderEvent {
				lines = append(lines, formatExternalEventHistoryBody(body, i18n.LocaleZhCN))
			} else {
				lines = append(lines, body)
			}
		}
	}
	if m.SenderType == store.SenderSchedule && m.ScheduleMeta != nil && strings.TrimSpace(m.ScheduleMeta.CheckOutput) != "" {
		outBudget := perMsgBudgetRunes / 2
		if outBudget < 400 {
			outBudget = 400
		}
		out := strings.Trim(truncateHeadTail(strings.TrimSpace(m.ScheduleMeta.CheckOutput), outBudget), "\r\n")
		if out != "" {
			lines = append(lines, "[前置检查输出]\n"+out)
		}
	}
	if brief := formatAttachmentBrief(m.Attachments); brief != "" {
		lines = append(lines, brief)
	}
	if m.WorkRef != nil {
		lines = append(lines, fmt.Sprintf("[发布作品：%s（slug=%s, v%d）]", m.WorkRef.Title, m.WorkRef.Slug, m.WorkRef.Version))
	}
	return strings.Join(lines, "\n")
}

func formatEndlessGoalPrefix(topic store.Topic, self store.Agent, trigger store.Message) string {
	if !topic.EndlessMode || trigger.Channel == store.ChannelDM {
		return ""
	}
	goal := strings.TrimSpace(topic.EndlessGoal)
	if goal != "" {
		lockNote := "首轮已起草，仅人类可修改，你仅只读遵循"
		if topic.EndlessGoalSource == store.EndlessGoalSourceManual {
			lockNote = "人类已锁定，仅只读遵循，不可自行改写"
		}
		return fmt.Sprintf("[无穷模式 · 本话题唯一目标（%s）]\n%s", lockNote, goal)
	}
	if strings.TrimSpace(topic.LeadAgentID) != "" && self.ID == topic.LeadAgentID {
		cliCmd := cliCommandForOS(goruntime.GOOS)
		return fmt.Sprintf("[无穷模式 · 首次起草本话题唯一目标]\n当前尚未设定持久目标。请结合上下文调用 `%s topic goal \"目标文本\"`（多行可用 stdin 传 `-`，建议 3–6 行精炼写清：目标、禁止滑向的红线、检验标准）。提交后该目标将每轮开头自动注入全员且对你只读，之后仅人类可查看和修改。", cliCmd)
	}
	return ""
}

func formatTopicTitleHint(topic store.Topic, trigger store.Message) string {
	if trigger.Channel == store.ChannelDM || topic.TitleSource == store.TitleSourceManual {
		return ""
	}
	cliCmd := cliCommandForOS(goruntime.GOOS)
	title := strings.TrimSpace(topic.Title)
	if isPlaceholderOrAutoTitle(topic) {
		if title == "" {
			title = "新话题"
		}
		return fmt.Sprintf("[话题标题] 当前标题为「%s」（自动占位）。请在本轮调用 `%s topic title \"简短准确标题\"`（建议 4–16 字）为其命名。", title, cliCmd)
	}
	if title == "" {
		return ""
	}
	return fmt.Sprintf("[话题标题] 当前标题为「%s」（仅当讨论重心已明显切换时，调用 `%s topic title \"新标题\"` 刷新；否则无需调用）。", title, cliCmd)
}

func isPlaceholderTitle(raw string) bool {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" || trimmed == "新话题" || trimmed == "未命名话题" {
		return true
	}
	low := strings.ToLower(trimmed)
	return low == "new topic" || low == "untitled topic"
}

func isPlaceholderOrAutoTitle(topic store.Topic) bool {
	if topic.TitleSource == store.TitleSourceAuto {
		return true
	}
	if topic.TitleSource != "" {
		return false
	}
	trimmed := strings.TrimSpace(topic.Title)
	return isPlaceholderTitle(trimmed) || strings.HasSuffix(trimmed, "…")
}
