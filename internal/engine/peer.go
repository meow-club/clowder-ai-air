package engine

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"path/filepath"
	"sort"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/meow-club/clowder-ai-air/internal/i18n"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

const (
	MaxCrossTopicDMHops   = 4
	maxLiveTailRunes      = 240
	maxRecentToolsPerSlot = 4
	maxConcurrentHints    = 5
	// AgentSilentThreshold is the minimum duration without any genuine CLI protocol
	// event before surfacing an objective "no new output" hint.
	AgentSilentThreshold = 2 * time.Minute
)

// FormatSilentDuration returns an objective silence label (e.g. "已 5m 无新输出")
// when an active agent has not emitted any real CLI protocol event for at least threshold.
// Returns "" when below threshold or no reference timestamp is available.
func FormatSilentDuration(now time.Time, startedAt time.Time, lastEventAt *time.Time, threshold time.Duration) string {
	ref := startedAt
	if lastEventAt != nil && !lastEventAt.IsZero() {
		ref = *lastEventAt
	}
	if ref.IsZero() || threshold <= 0 {
		return ""
	}
	elapsed := now.Sub(ref)
	if elapsed < threshold {
		return ""
	}
	totalMins := int(elapsed / time.Minute)
	if totalMins < 60 {
		return fmt.Sprintf("已 %dm 无新输出", totalMins)
	}
	hrs := totalMins / 60
	rem := totalMins % 60
	if rem > 0 {
		return fmt.Sprintf("已 %dh%dm 无新输出", hrs, rem)
	}
	return fmt.Sprintf("已 %dh 无新输出", hrs)
}

// ActiveAgentSnapshot captures what an active agent in a topic is doing right now.
type ActiveAgentSnapshot struct {
	AgentID     string               `json:"agentId"`
	DisplayName string               `json:"displayName"`
	Channel     store.MessageChannel `json:"channel"`
	Activity    string               `json:"activity,omitempty"`
	RecentTools []string             `json:"recentTools,omitempty"`
	LiveTail    string               `json:"liveTail,omitempty"`
	StartedAt   time.Time            `json:"startedAt,omitempty"`
	LastEventAt *time.Time           `json:"lastEventAt,omitempty"`
}

// PeerMessageSummary is a compact message view returned by peer list / peek.
type PeerMessageSummary struct {
	Seq              int64                `json:"seq"`
	Sender           string               `json:"sender"`
	AgentID          string               `json:"agentId,omitempty"`
	RecipientAgentID string               `json:"recipientAgentId,omitempty"`
	Channel          store.MessageChannel `json:"channel"`
	PeerTopicID      string               `json:"peerTopicId,omitempty"`
	PeerTopicTitle   string               `json:"peerTopicTitle,omitempty"`
	PeerDirection    store.PeerDirection  `json:"peerDirection,omitempty"`
	Content          string               `json:"content"`
	Status           store.MessageStatus  `json:"status"`
	CreatedAt        time.Time            `json:"createdAt"`
}

// PeerTopicSummary summarizes another topic for cross-topic awareness.
type PeerTopicSummary struct {
	TopicID      string                `json:"topicId"`
	Title        string                `json:"title"`
	Status       store.TopicStatus     `json:"status"`
	StatusNote   string                `json:"statusNote,omitempty"`
	Projects     []string              `json:"projects,omitempty"`
	ProjectPaths []string              `json:"projectPaths,omitempty"`
	SameProject  bool                  `json:"sameProject"`
	IsCurrent    bool                  `json:"isCurrent,omitempty"`
	LeadAgentID  string                `json:"leadAgentId,omitempty"`
	ActiveAgents []ActiveAgentSnapshot `json:"activeAgents,omitempty"`
	LastMessage  *PeerMessageSummary   `json:"lastMessage,omitempty"`
	UpdatedAt    time.Time             `json:"updatedAt"`
}

// ListPeerTopicsOptions controls filtering and ordering for ListPeerTopics.
type ListPeerTopicsOptions struct {
	CurrentTopicID  string
	OnlyActive      bool
	OnlySameProject bool
	IncludeCurrent  bool
	Limit           int
}

// TopicPeek provides live status and recent visible messages for a single topic.
type TopicPeek struct {
	TopicID        string                `json:"topicId"`
	Title          string                `json:"title"`
	Status         store.TopicStatus     `json:"status"`
	StatusNote     string                `json:"statusNote,omitempty"`
	Projects       []string              `json:"projects,omitempty"`
	ProjectPaths   []string              `json:"projectPaths,omitempty"`
	LeadAgentID    string                `json:"leadAgentId,omitempty"`
	ActiveAgents   []ActiveAgentSnapshot `json:"activeAgents,omitempty"`
	RecentMessages []PeerMessageSummary  `json:"recentMessages,omitempty"`
	UpdatedAt      time.Time             `json:"updatedAt"`
}

// ConcurrentPeerHint describes an active peer topic sharing a project directory with the current topic.
type ConcurrentPeerHint struct {
	TopicID      string
	Title        string
	ActiveAgents []ActiveAgentSnapshot
}

type slotActivitySnapshot struct {
	agentID     string
	channel     store.MessageChannel
	activity    string
	recentTools []string
	liveTail    string
	startedAt   time.Time
	lastEventAt time.Time
}

func (e *Engine) snapshotActiveByTopic() map[string][]slotActivitySnapshot {
	e.mu.Lock()
	defer e.mu.Unlock()
	if len(e.slots) == 0 {
		return nil
	}
	byTopic := map[string][]slotActivitySnapshot{}
	for k, s := range e.slots {
		if !s.busy {
			continue
		}
		var toolsCopy []string
		if len(s.recentTools) > 0 {
			toolsCopy = append([]string(nil), s.recentTools...)
		}
		ch := s.activeChannel
		if ch == "" {
			ch = store.ChannelPublic
		}
		byTopic[k.topicID] = append(byTopic[k.topicID], slotActivitySnapshot{
			agentID:     k.agentID,
			channel:     ch,
			activity:    s.lastActivity,
			recentTools: toolsCopy,
			liveTail:    s.liveTail,
			startedAt:   s.startedAt,
			lastEventAt: s.lastEventAt,
		})
	}
	for tid := range byTopic {
		sort.Slice(byTopic[tid], func(i, j int) bool {
			return byTopic[tid][i].agentID < byTopic[tid][j].agentID
		})
	}
	return byTopic
}

func (e *Engine) materializeActiveAgents(snaps []slotActivitySnapshot, agentNames map[string]string, includeDetail bool) []ActiveAgentSnapshot {
	if len(snaps) == 0 {
		return nil
	}
	out := make([]ActiveAgentSnapshot, 0, len(snaps))
	for _, s := range snaps {
		name := agentNames[s.agentID]
		if name == "" {
			name = s.agentID
		}
		item := ActiveAgentSnapshot{
			AgentID:     s.agentID,
			DisplayName: name,
			Channel:     s.channel,
			Activity:    s.activity,
			StartedAt:   s.startedAt,
		}
		if !s.lastEventAt.IsZero() {
			ts := s.lastEventAt
			item.LastEventAt = &ts
		}
		if includeDetail {
			item.RecentTools = s.recentTools
			item.LiveTail = s.liveTail
		}
		out = append(out, item)
	}
	return out
}

// ListPeerTopics returns topics across the current Clowder instance with real-time active agent
// snapshots, prioritized by (same project + active) > active > same project > recent.
func (e *Engine) ListPeerTopics(ctx context.Context, opts ListPeerTopicsOptions) ([]PeerTopicSummary, error) {
	topics, err := e.store.ListTopics(ctx)
	if err != nil {
		return nil, err
	}
	agents, err := e.listResolvedAgents(ctx)
	if err != nil {
		return nil, err
	}
	latestMsgs, err := e.store.LatestPublicMessagesByTopic(ctx)
	if err != nil {
		return nil, err
	}

	agentNames := make(map[string]string, len(agents))
	for _, a := range agents {
		agentNames[a.ID] = a.DisplayName
	}

	currentPaths := map[string]struct{}{}
	if curID := strings.TrimSpace(opts.CurrentTopicID); curID != "" {
		for _, t := range topics {
			if t.ID == curID {
				for _, p := range t.Projects {
					if cp := cleanProjectPath(p.Path); cp != "" {
						currentPaths[cp] = struct{}{}
					}
				}
				break
			}
		}
	}

	activeByTopic := e.snapshotActiveByTopic()

	summaries := make([]PeerTopicSummary, 0, len(topics))
	for _, t := range topics {
		isCurrent := opts.CurrentTopicID != "" && t.ID == opts.CurrentTopicID
		if isCurrent && !opts.IncludeCurrent {
			continue
		}

		activeAgents := e.materializeActiveAgents(activeByTopic[t.ID], agentNames, false)
		sameProject := false
		projNames := make([]string, 0, len(t.Projects))
		projPaths := make([]string, 0, len(t.Projects))
		for _, p := range t.Projects {
			if p.Name != "" {
				projNames = append(projNames, p.Name)
			}
			if p.Path != "" {
				projPaths = append(projPaths, p.Path)
			}
			if _, ok := currentPaths[cleanProjectPath(p.Path)]; ok {
				sameProject = true
			}
		}

		if opts.OnlyActive && len(activeAgents) == 0 {
			continue
		}
		if opts.OnlySameProject && !sameProject {
			continue
		}

		status := t.Status
		if len(activeAgents) > 0 {
			status = store.TopicWorking
		}

		var lastSummary *PeerMessageSummary
		if m, ok := latestMsgs[t.ID]; ok {
			s := summarizePeerMessage(m, agentNames, 140)
			lastSummary = &s
		}

		summaries = append(summaries, PeerTopicSummary{
			TopicID:      t.ID,
			Title:        t.Title,
			Status:       status,
			StatusNote:   t.StatusNote,
			Projects:     projNames,
			ProjectPaths: projPaths,
			SameProject:  sameProject,
			IsCurrent:    isCurrent,
			LeadAgentID:  t.LeadAgentID,
			ActiveAgents: activeAgents,
			LastMessage:  lastSummary,
			UpdatedAt:    t.UpdatedAt,
		})
	}

	sort.SliceStable(summaries, func(i, j int) bool {
		pi := peerTopicRank(summaries[i])
		pj := peerTopicRank(summaries[j])
		if pi != pj {
			return pi < pj
		}
		return summaries[i].UpdatedAt.After(summaries[j].UpdatedAt)
	})

	limit := opts.Limit
	if limit <= 0 {
		limit = 20
	}
	if limit > 100 {
		limit = 100
	}
	if len(summaries) > limit {
		summaries = summaries[:limit]
	}
	return summaries, nil
}

func peerTopicRank(s PeerTopicSummary) int {
	active := len(s.ActiveAgents) > 0
	switch {
	case s.SameProject && active:
		return 0
	case active:
		return 1
	case s.SameProject:
		return 2
	default:
		return 3
	}
}

// PeekTopic returns live execution snapshots and recent visible messages for a target topic.
func (e *Engine) PeekTopic(ctx context.Context, topicID, viewerAgentID, viewerTopicID string, limit int) (TopicPeek, error) {
	tp, err := e.store.GetTopic(ctx, topicID)
	if err != nil {
		return TopicPeek{}, err
	}
	agents, err := e.listResolvedAgents(ctx)
	if err != nil {
		return TopicPeek{}, err
	}
	agentNames := make(map[string]string, len(agents))
	for _, a := range agents {
		agentNames[a.ID] = a.DisplayName
	}

	if limit <= 0 {
		limit = 8
	}
	if limit > 30 {
		limit = 30
	}
	// Fetch extra rows so filtering out private DMs or empty streaming placeholders still yields up to `limit`.
	rawMsgs, err := e.store.ListRecentMessages(ctx, topicID, limit*3)
	if err != nil {
		return TopicPeek{}, err
	}

	visible := make([]PeerMessageSummary, 0, limit)
	for _, m := range rawMsgs {
		if m.Status == store.StatusStreaming && strings.TrimSpace(m.Content) == "" {
			continue
		}
		if strings.TrimSpace(m.Content) == "" {
			continue
		}
		if m.Channel == store.ChannelDM && !dmVisibleToPeerViewer(m, viewerAgentID, viewerTopicID) {
			continue
		}
		visible = append(visible, summarizePeerMessage(m, agentNames, 500))
	}
	if len(visible) > limit {
		visible = visible[len(visible)-limit:]
	}

	activeByTopic := e.snapshotActiveByTopic()
	activeAgents := e.materializeActiveAgents(activeByTopic[tp.ID], agentNames, true)
	status := tp.Status
	if len(activeAgents) > 0 {
		status = store.TopicWorking
	}

	projNames := make([]string, 0, len(tp.Projects))
	projPaths := make([]string, 0, len(tp.Projects))
	for _, p := range tp.Projects {
		if p.Name != "" {
			projNames = append(projNames, p.Name)
		}
		if p.Path != "" {
			projPaths = append(projPaths, p.Path)
		}
	}

	return TopicPeek{
		TopicID:        tp.ID,
		Title:          tp.Title,
		Status:         status,
		StatusNote:     tp.StatusNote,
		Projects:       projNames,
		ProjectPaths:   projPaths,
		LeadAgentID:    tp.LeadAgentID,
		ActiveAgents:   activeAgents,
		RecentMessages: visible,
		UpdatedAt:      tp.UpdatedAt,
	}, nil
}

// SameProjectActivePeers returns currently running sibling topics that share at least one project
// directory with currentTopic. Zero SQL queries are issued when no other topic is active.
func (e *Engine) SameProjectActivePeers(ctx context.Context, currentTopic store.Topic, agentNames map[string]string) []ConcurrentPeerHint {
	if len(currentTopic.Projects) == 0 {
		return nil
	}
	activeByTopic := e.snapshotActiveByTopic()
	if len(activeByTopic) == 0 {
		return nil
	}

	otherActiveIDs := make([]string, 0, len(activeByTopic))
	for tid := range activeByTopic {
		if tid != currentTopic.ID {
			otherActiveIDs = append(otherActiveIDs, tid)
		}
	}
	if len(otherActiveIDs) == 0 {
		return nil
	}
	sort.Strings(otherActiveIDs)

	curPaths := map[string]struct{}{}
	for _, p := range currentTopic.Projects {
		if cp := cleanProjectPath(p.Path); cp != "" {
			curPaths[cp] = struct{}{}
		}
	}
	if len(curPaths) == 0 {
		return nil
	}

	var hints []ConcurrentPeerHint
	for _, tid := range otherActiveIDs {
		tp, err := e.store.GetTopic(ctx, tid)
		if err != nil || tp.Archived {
			continue
		}
		shared := false
		for _, p := range tp.Projects {
			if _, ok := curPaths[cleanProjectPath(p.Path)]; ok {
				shared = true
				break
			}
		}
		if !shared {
			continue
		}
		hints = append(hints, ConcurrentPeerHint{
			TopicID:      tp.ID,
			Title:        tp.Title,
			ActiveAgents: e.materializeActiveAgents(activeByTopic[tid], agentNames, false),
		})
		if len(hints) >= maxConcurrentHints {
			break
		}
	}
	return hints
}

func dmVisibleToPeerViewer(m store.Message, viewerAgentID, viewerTopicID string) bool {
	if viewerAgentID == "" {
		return false
	}
	// Viewing own topic: normal visibility rule.
	if viewerTopicID == "" || viewerTopicID == m.TopicID {
		return dmVisibleToAgent(m, viewerAgentID)
	}
	// Viewing another topic: only cross-topic DMs exchanged directly with (viewerTopicID, viewerAgentID).
	if m.PeerTopicID != viewerTopicID {
		return false
	}
	if m.PeerDirection == store.PeerDirIn {
		return m.AgentID == viewerAgentID
	}
	if m.PeerDirection == store.PeerDirOut {
		return m.RecipientAgentID == viewerAgentID
	}
	return false
}

// dmVisibleToAgent determines whether an agent inside m.TopicID should see DM message m.
func dmVisibleToAgent(m store.Message, agentID string) bool {
	if agentID == "" {
		return false
	}
	switch m.PeerDirection {
	case store.PeerDirOut:
		// Outbound cross-topic DM copy stored in sender's topic: only sender in this topic owns it.
		return m.AgentID == agentID
	case store.PeerDirIn:
		// Inbound cross-topic DM stored in recipient's topic: only recipient in this topic owns it.
		return m.RecipientAgentID == agentID
	default:
		// Same-topic DM: visible to both sender and recipient.
		return m.AgentID == agentID || m.RecipientAgentID == agentID
	}
}

func summarizePeerMessage(m store.Message, agentNames map[string]string, maxRunes int) PeerMessageSummary {
	sender := "用户"
	if m.SenderType == store.SenderUser && m.SenderName != "" {
		sender = m.SenderName
	} else if m.SenderType == store.SenderAgent {
		if n := agentNames[m.AgentID]; n != "" {
			sender = n
		} else if m.AgentID != "" {
			sender = m.AgentID
		}
	} else if m.SenderType == store.SenderSystem {
		sender = "系统"
	}
	ch := m.Channel
	if ch == "" {
		ch = store.ChannelPublic
	}
	return PeerMessageSummary{
		Seq:              m.Seq,
		Sender:           sender,
		AgentID:          m.AgentID,
		RecipientAgentID: m.RecipientAgentID,
		Channel:          ch,
		PeerTopicID:      m.PeerTopicID,
		PeerTopicTitle:   m.PeerTopicTitle,
		PeerDirection:    m.PeerDirection,
		Content:          truncateHeadTail(strings.TrimSpace(m.Content), maxRunes),
		Status:           m.Status,
		CreatedAt:        m.CreatedAt,
	}
}

func cleanProjectPath(p string) string {
	p = strings.TrimSpace(p)
	if p == "" {
		return ""
	}
	return filepath.Clean(p)
}

func summarizeToolActivity(toolName, rawInput string) string {
	name := strings.TrimSpace(toolName)
	if name == "" {
		name = "工具"
	}
	raw := strings.TrimSpace(rawInput)
	if raw == "" {
		return name
	}
	var obj map[string]any
	if err := json.Unmarshal([]byte(raw), &obj); err == nil {
		for _, k := range []string{"Role", "role", "subagent_type", "agentPath"} {
			if v, ok := obj[k].(string); ok && strings.TrimSpace(v) != "" {
				return fmt.Sprintf("子代理: %s", truncateRunes(strings.TrimSpace(v), 44))
			}
		}
		for _, k := range []string{"file_path", "path", "filepath", "file", "target_file", "Path", "TargetFile"} {
			if v, ok := obj[k].(string); ok && strings.TrimSpace(v) != "" {
				return fmt.Sprintf("%s: %s", name, truncateRunes(filepath.Base(strings.TrimSpace(v)), 40))
			}
		}
		for _, k := range []string{"command", "cmd", "CommandLine", "pattern", "query", "url", "description"} {
			if v, ok := obj[k].(string); ok && strings.TrimSpace(v) != "" {
				compact := strings.Join(strings.Fields(v), " ")
				return fmt.Sprintf("%s: %s", name, truncateRunes(compact, 48))
			}
		}
	}
	return name
}

func tailRunes(s string, max int) string {
	s = strings.TrimSpace(s)
	if max <= 0 || utf8.RuneCountInString(s) <= max {
		return s
	}
	runes := []rune(s)
	return "…" + string(runes[len(runes)-max:])
}

func isSubagentToolName(toolName string) bool {
	norm := strings.ToLower(strings.TrimSpace(toolName))
	norm = strings.TrimPrefix(norm, "run ")
	norm = strings.ReplaceAll(norm, "-", "_")
	norm = strings.ReplaceAll(norm, " ", "_")
	return norm == "invoke_subagent" ||
		norm == "agent" ||
		norm == "task" ||
		norm == "subagent" ||
		norm == "sub_agent" ||
		norm == "spawn_agent" ||
		norm == "spawnagent" ||
		strings.HasPrefix(norm, "subagent:") ||
		strings.HasPrefix(norm, "collab_")
}

func lastNonEmptyLine(s string) string {
	lines := strings.Split(strings.ReplaceAll(s, "\r\n", "\n"), "\n")
	for i := len(lines) - 1; i >= 0; i-- {
		if t := strings.TrimSpace(lines[i]); t != "" {
			return t
		}
	}
	return ""
}

func (e *Engine) SendPeerDM(ctx context.Context, in PeerDMInput) (PeerDMResult, error) {
	content := strings.TrimSpace(in.Content)
	if content == "" {
		return PeerDMResult{}, errors.New("DM content cannot be empty")
	}

	targetTopicID := strings.TrimSpace(in.TopicID)
	fromTopicID := strings.TrimSpace(in.FromTopicID)
	if fromTopicID == "" {
		fromTopicID = targetTopicID
	}
	isCrossTopic := fromTopicID != targetTopicID

	toTopic, err := e.store.GetTopic(ctx, targetTopicID)
	if err != nil {
		return PeerDMResult{}, err
	}
	if toTopic.Archived {
		return PeerDMResult{}, errors.New("目标话题已归档，无法发送私聊（如需查阅请使用 clowder peer peek）")
	}
	var fromTopic store.Topic
	if isCrossTopic {
		fromTopic, err = e.store.GetTopic(ctx, fromTopicID)
		if err != nil {
			return PeerDMResult{}, err
		}
	} else {
		fromTopic = toTopic
	}

	agents, err := e.listResolvedAgents(ctx)
	if err != nil {
		return PeerDMResult{}, err
	}

	fromID := resolveSingleAgent(in.FromAgentID, agents)
	if fromID == "" {
		return PeerDMResult{}, fmt.Errorf("unknown sender agent %q", in.FromAgentID)
	}
	toID := resolveSingleAgent(in.ToAgentID, agents)
	if toID == "" {
		return PeerDMResult{}, fmt.Errorf("unknown target agent %q", in.ToAgentID)
	}
	if !isCrossTopic && fromID == toID {
		return PeerDMResult{}, errors.New("cannot send a peer DM to yourself in the same topic")
	}

	if fromTopic.DMCountUsed >= MaxDMsPerTurn {
		return PeerDMResult{}, fmt.Errorf("%w（单轮最多 %d 条，请回到主对话汇报或使用 \"$CLOWDER_BIN\" ping 主动 @ 人类）", ErrDMQuotaReached, MaxDMsPerTurn)
	}
	if isCrossTopic && toTopic.DMCountUsed >= MaxDMsPerTurn {
		return PeerDMResult{}, fmt.Errorf("%w（目标话题本轮私聊配额已达上限 %d 条，请稍后再试或回到主对话汇报）", ErrDMQuotaReached, MaxDMsPerTurn)
	}

	// Cross-topic hop fuse: prevent unbounded A <-> B ping-pong across topics.
	senderHop := 0
	e.mu.Lock()
	if s := e.slots[slotKey{topicID: fromTopic.ID, agentID: fromID}]; s != nil && s.busy {
		senderHop = s.hopDepth
	}
	e.mu.Unlock()
	nextHop := 0
	if isCrossTopic {
		if senderHop >= MaxCrossTopicDMHops {
			return PeerDMResult{}, fmt.Errorf("%w（跨话题自动接力已达 %d 跳上限，请回到主对话汇报或联系人类）", ErrDMQuotaReached, MaxCrossTopicDMHops)
		}
		nextHop = senderHop + 1
	}

	fromTopic.DMCountUsed++
	if _, err := e.store.UpdateTopic(ctx, fromTopic); err != nil {
		return PeerDMResult{}, err
	}
	if isCrossTopic {
		toTopic.DMCountUsed++
		if _, err := e.store.UpdateTopic(ctx, toTopic); err != nil {
			return PeerDMResult{}, err
		}
	}

	var fromAgent, toAgent store.Agent
	for _, a := range agents {
		if a.ID == fromID {
			fromAgent = a
		}
		if a.ID == toID {
			toAgent = a
		}
	}

	// Record that the sender actively sent a DM to (toTopic, toID) during this turn so we don't duplicate on turn end.
	e.mu.Lock()
	if s := e.slots[slotKey{topicID: fromTopic.ID, agentID: fromID}]; s != nil && s.busy {
		if s.dmSentTargets == nil {
			s.dmSentTargets = map[slotKey]bool{}
		}
		s.dmSentTargets[slotKey{topicID: toTopic.ID, agentID: toID}] = true
	}
	e.mu.Unlock()

	var outMsg *store.Message
	if isCrossTopic {
		createdOut, err := e.store.CreateMessage(ctx, store.Message{
			TopicID:          fromTopic.ID,
			Channel:          store.ChannelDM,
			SenderType:       store.SenderAgent,
			SenderName:       fromAgent.DisplayName,
			AgentID:          fromID,
			RecipientAgentID: toID,
			PeerTopicID:      toTopic.ID,
			PeerTopicTitle:   toTopic.Title,
			PeerDirection:    store.PeerDirOut,
			Content:          content,
			Status:           store.StatusComplete,
			HopDepth:         nextHop,
		})
		if err != nil {
			return PeerDMResult{}, err
		}
		e.broker.Publish(fromTopic.ID, SSEEvent{Type: "message_created", Data: createdOut})
		outMsg = &createdOut
	}

	inRecord := store.Message{
		TopicID:          toTopic.ID,
		Channel:          store.ChannelDM,
		SenderType:       store.SenderAgent,
		SenderName:       fromAgent.DisplayName,
		AgentID:          fromID,
		RecipientAgentID: toID,
		Content:          content,
		Status:           store.StatusComplete,
		HopDepth:         nextHop,
	}
	if isCrossTopic {
		inRecord.PeerTopicID = fromTopic.ID
		inRecord.PeerTopicTitle = fromTopic.Title
		inRecord.PeerDirection = store.PeerDirIn
	}
	dmMsg, err := e.store.CreateMessage(ctx, inRecord)
	if err != nil {
		return PeerDMResult{}, err
	}
	e.broker.Publish(toTopic.ID, SSEEvent{Type: "message_created", Data: dmMsg})

	dmLoc := e.resolvedLocale(ctx)
	var steerText string
	if isCrossTopic {
		if i18n.IsEnglish(dmLoc) {
			steerText = fmt.Sprintf(
				"[Cross-topic DM · from %s (@%s) in topic \"%s\" (%s)]\n%s\n\n(To reply without cluttering either main chat, run: \"$CLOWDER_BIN\" peer send %s --topic %s \"your reply\")",
				fromAgent.DisplayName, fromAgent.ID, fromTopic.Title, fromTopic.ID, content, fromAgent.ID, fromTopic.ID,
			)
		} else {
			steerText = fmt.Sprintf(
				"[跨话题私聊 · 来自话题「%s」(%s) 的 %s (@%s)]\n%s\n\n（如需回复且不刷屏两边主对话，请运行：\"$CLOWDER_BIN\" peer send %s --topic %s \"你的回复\"）",
				fromTopic.Title, fromTopic.ID, fromAgent.DisplayName, fromAgent.ID, content, fromAgent.ID, fromTopic.ID,
			)
		}
	} else {
		if i18n.IsEnglish(dmLoc) {
			steerText = fmt.Sprintf(
				"[Peer DM · from %s (@%s)]\n%s\n\n(To reply briefly without cluttering main chat, run: \"$CLOWDER_BIN\" peer send %s \"your reply\")",
				fromAgent.DisplayName, fromAgent.ID, content, fromAgent.ID,
			)
		} else {
			steerText = fmt.Sprintf(
				"[同伴私聊 · 来自 %s (@%s)]\n%s\n\n（如需简短回复且不刷屏主对话，请运行：\"$CLOWDER_BIN\" peer send %s \"你的回复\"）",
				fromAgent.DisplayName, fromAgent.ID, content, fromAgent.ID,
			)
		}
	}

	replyToTopicID := ""
	replyToTopicTitle := ""
	if isCrossTopic {
		replyToTopicID = fromTopic.ID
		replyToTopicTitle = fromTopic.Title
	}

	if e.isAgentActive(toTopic.ID, toID) {
		if ok, _ := e.trySteerActive(toTopic.ID, toID, steerText, dmMsg.ID, nil); ok {
			return PeerDMResult{
				Message:    dmMsg,
				OutMessage: outMsg,
				Delivered:  "steered",
				ToAgentID:  toAgent.ID,
				CrossTopic: isCrossTopic,
			}, nil
		}
		// Adapter does not support Steer or turn just closed -> enqueue quiet DM follow-up.
		if err := e.enqueue(queuedTask{
			topicID:           toTopic.ID,
			agentID:           toID,
			trigger:           dmMsg,
			hopDepth:          nextHop,
			replyChannel:      store.ChannelDM,
			replyToAgentID:    fromID,
			replyToTopicID:    replyToTopicID,
			replyToTopicTitle: replyToTopicTitle,
		}); err != nil {
			return PeerDMResult{}, err
		}
		return PeerDMResult{
			Message:    dmMsg,
			OutMessage: outMsg,
			Delivered:  "queued",
			ToAgentID:  toAgent.ID,
			CrossTopic: isCrossTopic,
		}, nil
	}

	if err := e.enqueue(queuedTask{
		topicID:           toTopic.ID,
		agentID:           toID,
		trigger:           dmMsg,
		hopDepth:          nextHop,
		replyChannel:      store.ChannelDM,
		replyToAgentID:    fromID,
		replyToTopicID:    replyToTopicID,
		replyToTopicTitle: replyToTopicTitle,
	}); err != nil {
		return PeerDMResult{}, err
	}
	return PeerDMResult{
		Message:    dmMsg,
		OutMessage: outMsg,
		Delivered:  "woken",
		ToAgentID:  toAgent.ID,
		CrossTopic: isCrossTopic,
	}, nil
}

// PingHuman lets an agent explicitly @ the human via `$CLOWDER_BIN ping "<reason>"`,
// actively moving the topic into `needs_reply` ("待我回复").
// Normal agent replies without PingHuman stay in `idle` with an unread badge.

func (e *Engine) isAgentInActiveDMTurn(topicID, agentID string) bool {
	if strings.TrimSpace(agentID) == "" {
		return false
	}
	e.mu.Lock()
	defer e.mu.Unlock()
	s := e.slots[slotKey{topicID: topicID, agentID: strings.TrimSpace(agentID)}]
	return s != nil && s.busy && s.activeChannel == store.ChannelDM
}

// SetTopicTitle updates a topic title on behalf of an agent (when fromAgentID != "")
// or manually (when fromAgentID == ""). Agent updates never overwrite a manually set
// title, returning applied=false in that case.
