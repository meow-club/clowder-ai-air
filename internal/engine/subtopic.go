package engine

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/meow-club/clowder-ai-air/internal/store"
)

const (
	MaxAgentSpawnPerRound = 5
	MaxAgentSpawnDepth    = 3
	maxSourceMsgRunes     = 1200
	maxLineageRelations   = 18
)

// TopicLineageContext carries lightweight semantic provenance and tag-family
// relations injected into the agent's L0 system prompt (no full parent history copy).
type TopicLineageContext struct {
	SourceTopicTitle string
	SourceAuthor     string
	SourceMessage    string
	Relations        []store.TopicRelation
}

// SpawnSubtopicRequest describes creating a child/related topic from an existing source topic.
type SpawnSubtopicRequest struct {
	SourceTopicID     string            `json:"sourceTopicId"`
	SourceMessageID   string            `json:"sourceMessageId,omitempty"`
	Title             string            `json:"title"`
	Tags              []string          `json:"tags,omitempty"`
	Targets           []string          `json:"targets,omitempty"`
	Prompt            string            `json:"prompt,omitempty"`
	LeadAgentID       *string           `json:"leadAgentId,omitempty"`
	ProjectIDs        []string          `json:"projectIds,omitempty"`
	PreferredAgentIDs []string          `json:"preferredAgentIds,omitempty"`
	AgentEfforts      map[string]string `json:"agentEfforts,omitempty"`
	FromAgent         bool              `json:"fromAgent,omitempty"`
	FromAgentID       string            `json:"fromAgentId,omitempty"`
}

// SpawnSubtopicResult returns the created subtopic, optionally updated source topic
// (when auto-tagging an untagged source topic), and any initial awakened agents.
type SpawnSubtopicResult struct {
	Topic       store.Topic  `json:"topic"`
	SourceTopic *store.Topic `json:"sourceTopic,omitempty"`
	WokeTargets []string     `json:"wokeTargets,omitempty"`
}

// ArchiveSubtreeResult reports topics archived together along with cross-line topics
// safely skipped because they remain attached to other active tag lines.
type ArchiveSubtreeResult struct {
	ArchivedIDs []string `json:"archivedIds"`
	SkippedIDs  []string `json:"skippedIds,omitempty"`
}

func (e *Engine) resetSpawnQuota(topicID string) {
	if topicID == "" {
		return
	}
	e.mu.Lock()
	if e.spawnUsed != nil {
		delete(e.spawnUsed, topicID)
	}
	e.mu.Unlock()
}

func (e *Engine) consumeSpawnQuota(topicID string) (int, error) {
	e.mu.Lock()
	defer e.mu.Unlock()
	if e.spawnUsed == nil {
		e.spawnUsed = make(map[string]int)
	}
	used := e.spawnUsed[topicID]
	if used >= MaxAgentSpawnPerRound {
		return used, fmt.Errorf("本轮自动派生子话题已达上限（%d 个），请先收拢现有支线或等待人类下一轮指示", MaxAgentSpawnPerRound)
	}
	e.spawnUsed[topicID] = used + 1
	return used + 1, nil
}

func (e *Engine) buildTopicLineage(ctx context.Context, tp store.Topic) TopicLineageContext {
	var out TopicLineageContext
	rels, err := e.store.ListRelatedTopics(ctx, tp)
	if err == nil && len(rels) > 0 {
		if len(rels) > maxLineageRelations {
			rels = rels[:maxLineageRelations]
		}
		out.Relations = rels
	}
	if strings.TrimSpace(tp.SourceTopicID) != "" {
		if src, sErr := e.store.GetTopic(ctx, tp.SourceTopicID); sErr == nil {
			out.SourceTopicTitle = src.Title
		}
	}
	if strings.TrimSpace(tp.SourceMessageID) != "" {
		if srcMsg, mErr := e.store.GetMessage(ctx, tp.SourceMessageID); mErr == nil && srcMsg.TopicID == tp.SourceTopicID && srcMsg.Channel != store.ChannelDM {
			out.SourceAuthor = strings.TrimSpace(srcMsg.SenderName)
			if out.SourceAuthor == "" && srcMsg.SenderType == store.SenderUser {
				out.SourceAuthor = "用户"
			}
			body := strings.TrimSpace(srcMsg.Content)
			if utf8.RuneCountInString(body) > maxSourceMsgRunes {
				body = truncateRunes(body, maxSourceMsgRunes) + "…"
			}
			out.SourceMessage = body
		}
	}
	return out
}

// ListSubtopicRelations returns all active topics related to topicID via multi-level tags or spawn provenance.
func (e *Engine) ListSubtopicRelations(ctx context.Context, topicID string) ([]store.TopicRelation, error) {
	tp, err := e.store.GetTopic(ctx, topicID)
	if err != nil {
		return nil, err
	}
	return e.store.ListRelatedTopics(ctx, tp)
}

// SpawnSubtopic creates a subtopic inheriting workspace/lead/effort context from sourceTopic,
// auto-extends the multi-level tag hierarchy when tags are omitted, enforces agent spawn guardrails,
// broadcasts SSE updates, and optionally triggers an initial prompt on target agent(s).
func (e *Engine) SpawnSubtopic(ctx context.Context, req SpawnSubtopicRequest) (SpawnSubtopicResult, error) {
	srcID := strings.TrimSpace(req.SourceTopicID)
	if srcID == "" {
		return SpawnSubtopicResult{}, errors.New("sourceTopicId is required")
	}
	src, err := e.store.GetTopic(ctx, srcID)
	if err != nil {
		return SpawnSubtopicResult{}, err
	}

	title := strings.TrimSpace(req.Title)
	if title == "" {
		title = "新子话题"
	}

	if actor, ok := store.ActorFromContext(ctx); ok && actor.Kind == "agent" {
		if actor.TopicID != src.ID {
			return SpawnSubtopicResult{}, errors.New("outside delegated topic")
		}
		req.FromAgent, req.FromAgentID = true, actor.ID
		for _, id := range req.ProjectIDs {
			found := false
			for _, p := range src.Projects {
				if p.ID == id {
					found = true
					break
				}
			}
			if !found {
				return SpawnSubtopicResult{}, errors.New("outside delegated projects")
			}
		}
	}
	nextDepth := 0
	if req.FromAgent {
		if src.SpawnDepth >= MaxAgentSpawnDepth {
			return SpawnSubtopicResult{}, fmt.Errorf("已达猫自主派生嵌套深度上限（%d 层），请勿继续递归拆分", MaxAgentSpawnDepth)
		}
		if _, qErr := e.consumeSpawnQuota(src.ID); qErr != nil {
			return SpawnSubtopicResult{}, qErr
		}
		nextDepth = src.SpawnDepth + 1
	}

	// Determine tags: explicit tags win; otherwise extend source topic's primary tag
	// (and auto-tag an untagged source topic with its own short title so both form a clean tree).
	var updatedSource *store.Topic
	tags := store.NormalizeTagPaths(req.Tags)
	if len(tags) == 0 {
		var baseTag string
		if len(src.Tags) > 0 {
			baseTag = src.Tags[0]
		} else {
			baseTag = store.SuggestChildTag("", src.Title)
			if baseTag != "" {
				if taggedSrc, tErr := e.store.AddTopicTag(ctx, src.ID, baseTag); tErr == nil {
					src = taggedSrc
					updatedSource = &taggedSrc
					e.publishTopicUpdated(taggedSrc)
				}
			}
		}
		childTag := store.SuggestChildTag(baseTag, title)
		if childTag != "" {
			tags = []string{childTag}
		}
	}

	// Inherit projects, lead, preferred agents, and efforts unless explicitly specified.
	pids := req.ProjectIDs
	if len(pids) == 0 && len(src.Projects) > 0 {
		pids = make([]string, 0, len(src.Projects))
		for _, p := range src.Projects {
			pids = append(pids, p.ID)
		}
	}
	leadID := src.LeadAgentID
	if req.LeadAgentID != nil {
		leadID = strings.TrimSpace(*req.LeadAgentID)
	}
	prefIDs := req.PreferredAgentIDs
	if prefIDs == nil {
		prefIDs = append([]string(nil), src.PreferredAgentIDs...)
	}
	efforts := req.AgentEfforts
	if efforts == nil && len(src.AgentEfforts) > 0 {
		efforts = make(map[string]string, len(src.AgentEfforts))
		for k, v := range src.AgentEfforts {
			efforts[k] = v
		}
	}

	titleSource := store.TitleSourceManual
	if req.FromAgent {
		titleSource = store.TitleSourceAgent
	}
	created, err := e.store.CreateTopic(ctx, store.Topic{
		Title:             title,
		TitleSource:       titleSource,
		Status:            store.TopicIdle,
		LeadAgentID:       leadID,
		Tags:              tags,
		SourceTopicID:     src.ID,
		SourceMessageID:   strings.TrimSpace(req.SourceMessageID),
		SpawnDepth:        nextDepth,
		PreferredAgentIDs: prefIDs,
		AgentEfforts:      efforts,
	}, pids)
	if err != nil {
		return SpawnSubtopicResult{}, err
	}
	e.publishTopicUpdated(created)

	res := SpawnSubtopicResult{
		Topic:       created,
		SourceTopic: updatedSource,
	}

	// Optionally trigger initial execution in the newly spawned subtopic.
	promptText := strings.TrimSpace(req.Prompt)
	if promptText != "" {
		resolvedTargets, tErr := e.resolveSpawnTargets(ctx, req.Targets, created, req.FromAgentID)
		if tErr != nil {
			return res, tErr
		}
		if len(resolvedTargets) > 0 {
			senderName := "你"
			if req.FromAgent && strings.TrimSpace(req.FromAgentID) != "" {
				if a, aErr := e.store.GetAgent(ctx, strings.TrimSpace(req.FromAgentID)); aErr == nil && a.DisplayName != "" {
					senderName = a.DisplayName + "（派生任务）"
				} else {
					senderName = strings.TrimSpace(req.FromAgentID) + "（派生任务）"
				}
			}
			msg, mErr := e.store.CreateMessage(ctx, store.Message{
				TopicID:    created.ID,
				SenderType: store.SenderUser,
				SenderName: senderName,
				Content:    promptText,
				Status:     store.StatusComplete,
			})
			if mErr != nil {
				return res, mErr
			}
			e.broker.Publish(created.ID, SSEEvent{Type: "message_created", Data: msg})
			routingNote := "子话题初始化"
			if req.FromAgent {
				routingNote = "由父话题自主派生"
			}
			mode := ModeExecute
			if len(resolvedTargets) > 1 {
				mode = ModeIdeate
			}
			_ = e.dispatchTargets(created.ID, resolvedTargets, mode, msg, false, "", routingNote, 0, "")
			if refreshed, gErr := e.store.GetTopic(ctx, created.ID); gErr == nil {
				res.Topic = refreshed
				e.publishTopicUpdated(refreshed)
			}
			res.WokeTargets = resolvedTargets
		}
	}
	return res, nil
}

func (e *Engine) resolveSpawnTargets(ctx context.Context, rawTargets []string, tp store.Topic, fallbackAgentID string) ([]string, error) {
	allAgents, err := e.listResolvedAgents(ctx)
	if err != nil {
		return nil, err
	}
	callable := make(map[string]store.Agent, len(allAgents))
	for _, a := range allAgents {
		if a.IsCallable() {
			callable[a.ID] = a
		}
	}
	var out []string
	seen := make(map[string]struct{})
	add := func(id string) {
		if _, ok := callable[id]; !ok {
			return
		}
		if _, dup := seen[id]; dup {
			return
		}
		seen[id] = struct{}{}
		out = append(out, id)
	}
	for _, raw := range rawTargets {
		for _, tok := range strings.Split(raw, ",") {
			tok = strings.TrimSpace(strings.TrimPrefix(tok, "@"))
			if tok == "" {
				continue
			}
			if _, ok := callable[tok]; ok {
				add(tok)
				continue
			}
			// Match by display name or alias.
			for _, a := range allAgents {
				if !a.IsCallable() {
					continue
				}
				if strings.EqualFold(a.Name, tok) || strings.EqualFold(a.DisplayName, tok) {
					add(a.ID)
					break
				}
				for _, al := range a.Aliases {
					if strings.EqualFold(al, tok) {
						add(a.ID)
						break
					}
				}
			}
		}
	}
	if len(out) > 0 {
		return out, nil
	}
	// Fallback: lead -> caller agent -> first preferred -> first callable.
	if tp.LeadAgentID != "" {
		add(tp.LeadAgentID)
	}
	if len(out) == 0 && strings.TrimSpace(fallbackAgentID) != "" {
		add(strings.TrimSpace(fallbackAgentID))
	}
	if len(out) == 0 {
		for _, id := range tp.PreferredAgentIDs {
			add(id)
			if len(out) > 0 {
				break
			}
		}
	}
	if len(out) == 0 {
		for _, a := range allAgents {
			if a.IsCallable() {
				add(a.ID)
				break
			}
		}
	}
	return out, nil
}

// ArchiveTopicSubtree archives rootTopicID (and/or explicitTagPrefix) together with all
// exclusively-owned descendant topics using one shared ArchivedAt timestamp, skipping any
// cross-mounted topic that remains attached to another unrelated active tag line.
func (e *Engine) ArchiveTopicSubtree(ctx context.Context, rootTopicID, explicitTagPrefix string) (ArchiveSubtreeResult, error) {
	archiveIDs, skippedIDs, err := e.store.ListSubtreeArchiveTargets(ctx, rootTopicID, explicitTagPrefix)
	if err != nil {
		return ArchiveSubtreeResult{}, err
	}
	now := time.Now().UTC()
	archived := make([]string, 0, len(archiveIDs))
	for _, id := range archiveIDs {
		e.cancelSlots(id, "")
		e.CancelEndlessTimer(id)
		tp, err := e.store.MarkTopicRead(ctx, id, 0)
		if err != nil {
			continue
		}
		batchTS := now
		tp.Archived = true
		tp.ArchivedAt = &batchTS
		tp.Pinned = false
		tp.EndlessMode = false
		tp.NeedsReplyNote = ""
		tp.Status = store.TopicIdle
		tp.StatusNote = ""
		updated, err := e.store.UpdateTopic(ctx, tp)
		if err != nil {
			return ArchiveSubtreeResult{ArchivedIDs: archived, SkippedIDs: skippedIDs}, err
		}
		e.publishTopicUpdated(updated)
		archived = append(archived, updated.ID)
	}
	return ArchiveSubtreeResult{
		ArchivedIDs: archived,
		SkippedIDs:  skippedIDs,
	}, nil
}

// UnarchiveTopics restores one or more archived topics back to active state and publishes SSE updates.
func (e *Engine) UnarchiveTopics(ctx context.Context, topicIDs []string) ([]store.Topic, error) {
	restored := make([]store.Topic, 0, len(topicIDs))
	seen := make(map[string]struct{}, len(topicIDs))
	for _, rawID := range topicIDs {
		id := strings.TrimSpace(rawID)
		if id == "" {
			continue
		}
		if _, dup := seen[id]; dup {
			continue
		}
		seen[id] = struct{}{}
		tp, err := e.UnarchiveTopic(ctx, id)
		if err != nil {
			continue
		}
		restored = append(restored, tp)
	}
	return restored, nil
}
