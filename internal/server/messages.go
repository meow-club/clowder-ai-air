package server

import (
	"errors"
	"net/http"
	"strconv"
	"strings"

	"github.com/meow-club/clowder-ai-air/internal/engine"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

func truncateRunes(s string, max int) string {
	if max <= 0 || len(s) <= max {
		return s
	}
	runes := []rune(s)
	if len(runes) <= max {
		return s
	}
	return string(runes[:max]) + "…"
}

func compactMessagesForMobile(msgs []store.Message) []store.Message {
	out := make([]store.Message, 0, len(msgs))
	for _, m := range msgs {
		if m.Channel == store.ChannelDM {
			continue
		}
		cp := m
		if len(cp.Thinking) > 1200 {
			cp.Thinking = truncateRunes(cp.Thinking, 1200)
		}
		if len(cp.ToolEvents) > 0 {
			evs := make([]store.ToolEvent, len(cp.ToolEvents))
			for i, ev := range cp.ToolEvents {
				ev.Input = truncateRunes(ev.Input, 400)
				ev.Output = truncateRunes(ev.Output, 400)
				ev.Images = nil
				evs[i] = ev
			}
			cp.ToolEvents = evs
		}
		out = append(out, cp)
	}
	return out
}

func (s *Server) handleListMessages(w http.ResponseWriter, r *http.Request) {
	topicID := r.PathValue("id")
	if _, err := s.store.GetTopic(r.Context(), topicID); errors.Is(err, store.ErrNotFound) {
		writeErr(w, http.StatusNotFound, err)
		return
	}
	q := r.URL.Query()
	var afterSeq, beforeSeq int64
	var limit int
	if raw := q.Get("afterSeq"); raw != "" {
		afterSeq, _ = strconv.ParseInt(raw, 10, 64)
	}
	if raw := q.Get("beforeSeq"); raw != "" {
		beforeSeq, _ = strconv.ParseInt(raw, 10, 64)
	}
	if raw := q.Get("limit"); raw != "" {
		limit, _ = strconv.Atoi(raw)
	}
	compact := q.Get("compact") == "1" || q.Get("compact") == "true"

	msgs, err := s.store.ListMessages(r.Context(), topicID, afterSeq)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err)
		return
	}
	s.engine.HydrateStreamingMessages(topicID, msgs)
	if compact {
		msgs = compactMessagesForMobile(msgs)
	}
	if beforeSeq > 0 {
		filtered := make([]store.Message, 0, len(msgs))
		for _, m := range msgs {
			if m.Seq < beforeSeq {
				filtered = append(filtered, m)
			}
		}
		msgs = filtered
	}
	hasMore := false
	if limit > 0 && len(msgs) > limit {
		hasMore = true
		msgs = msgs[len(msgs)-limit:]
	}
	var oldestSeq int64
	if len(msgs) > 0 {
		oldestSeq = msgs[0].Seq
	}
	queueSnap, _ := s.engine.GetTopicQueue(r.Context(), topicID)
	resp := map[string]any{
		"messages":          msgs,
		"activeAgents":      s.engine.ActiveAgents(topicID),
		"activeAgentStates": s.engine.ActiveAgentStates(topicID),
		"queue":             queueSnap,
	}
	if limit > 0 || beforeSeq > 0 || compact {
		resp["hasMore"] = hasMore
		resp["oldestSeq"] = oldestSeq
	}
	writeJSON(w, http.StatusOK, resp)
}

func (s *Server) handlePostMessage(w http.ResponseWriter, r *http.Request) {
	topicID := r.PathValue("id")
	var body struct {
		SenderName    string              `json:"senderName"`
		Content       string              `json:"content"`
		AttachmentIDs []string            `json:"attachmentIds"`
		Delivery      engine.DeliveryMode `json:"delivery"`
	}
	if err := decodeJSON(r, &body); err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	var attachments []store.Attachment
	if len(body.AttachmentIDs) > 0 {
		if _, err := s.store.GetTopic(r.Context(), topicID); err != nil {
			if errors.Is(err, store.ErrNotFound) {
				writeErr(w, http.StatusNotFound, err)
				return
			}
			writeErr(w, http.StatusInternalServerError, err)
			return
		}
		var aErr error
		attachments, aErr = s.resolveAndCommitAttachments(topicID, body.AttachmentIDs)
		if aErr != nil {
			writeErr(w, http.StatusBadRequest, aErr)
			return
		}
	}
	res, err := s.engine.PostUserMessage(r.Context(), engine.PostInput{
		TopicID:     topicID,
		SenderName:  body.SenderName,
		Content:     body.Content,
		Attachments: attachments,
		Delivery:    body.Delivery,
	})
	if errors.Is(err, store.ErrNotFound) {
		writeErr(w, http.StatusNotFound, err)
		return
	}
	if errors.Is(err, engine.ErrQueueFull) {
		writeErr(w, http.StatusTooManyRequests, err)
		return
	}
	if err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	writeJSON(w, http.StatusCreated, res)
}

func (s *Server) handleSendPeerDM(w http.ResponseWriter, r *http.Request) {
	topicID := r.PathValue("id")
	var body struct {
		FromTopicID string `json:"fromTopicId"`
		FromAgentID string `json:"fromAgentId"`
		ToAgentID   string `json:"toAgentId"`
		Content     string `json:"content"`
	}
	if err := decodeJSON(r, &body); err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	res, err := s.engine.SendPeerDM(r.Context(), engine.PeerDMInput{
		TopicID:     topicID,
		FromTopicID: body.FromTopicID,
		FromAgentID: body.FromAgentID,
		ToAgentID:   body.ToAgentID,
		Content:     body.Content,
	})
	if errors.Is(err, store.ErrNotFound) {
		writeErr(w, http.StatusNotFound, err)
		return
	}
	if errors.Is(err, engine.ErrQueueFull) || errors.Is(err, engine.ErrDMQuotaReached) {
		writeErr(w, http.StatusTooManyRequests, err)
		return
	}
	if err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	writeJSON(w, http.StatusCreated, res)
}

func (s *Server) handleListPeerTopics(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	parseBool := func(v string) bool {
		v = strings.ToLower(strings.TrimSpace(v))
		return v == "1" || v == "true" || v == "yes"
	}
	limit := 20
	if raw := strings.TrimSpace(q.Get("limit")); raw != "" {
		if n, err := strconv.Atoi(raw); err == nil && n > 0 {
			limit = n
		}
	}
	topics, err := s.engine.ListPeerTopics(r.Context(), engine.ListPeerTopicsOptions{
		CurrentTopicID:  strings.TrimSpace(q.Get("currentTopicId")),
		OnlyActive:      parseBool(q.Get("active")),
		OnlySameProject: parseBool(q.Get("sameProject")),
		IncludeCurrent:  parseBool(q.Get("includeCurrent")),
		Limit:           limit,
	})
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"topics": topics})
}

func (s *Server) handlePeekPeerTopic(w http.ResponseWriter, r *http.Request) {
	topicID := r.PathValue("id")
	q := r.URL.Query()
	limit := 8
	if raw := strings.TrimSpace(q.Get("limit")); raw != "" {
		if n, err := strconv.Atoi(raw); err == nil && n > 0 {
			limit = n
		}
	}
	peek, err := s.engine.PeekTopic(
		r.Context(),
		topicID,
		strings.TrimSpace(q.Get("viewerAgentId")),
		strings.TrimSpace(q.Get("viewerTopicId")),
		limit,
	)
	if errors.Is(err, store.ErrNotFound) {
		writeErr(w, http.StatusNotFound, err)
		return
	}
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err)
		return
	}
	writeJSON(w, http.StatusOK, peek)
}

func (s *Server) handlePingHuman(w http.ResponseWriter, r *http.Request) {
	topicID := r.PathValue("id")
	var body struct {
		FromAgentID string `json:"fromAgentId"`
		Reason      string `json:"reason"`
	}
	if err := decodeJSON(r, &body); err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	res, err := s.engine.PingHuman(r.Context(), engine.PingHumanInput{
		TopicID:     topicID,
		FromAgentID: body.FromAgentID,
		Reason:      body.Reason,
	})
	if errors.Is(err, store.ErrNotFound) {
		writeErr(w, http.StatusNotFound, err)
		return
	}
	if err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	writeJSON(w, http.StatusOK, res)
}

func (s *Server) handleQueueHandoff(w http.ResponseWriter, r *http.Request) {
	topicID := r.PathValue("id")
	var body struct {
		FromAgentID string   `json:"fromAgentId"`
		Target      string   `json:"target"`
		Targets     []string `json:"targets"`
		Goal        string   `json:"goal"`
		Effort      string   `json:"effort"`
		ThenNotify  string   `json:"thenNotify"`
		Title       string   `json:"title"`
		Parallel    bool     `json:"parallel"`
	}
	if err := decodeJSON(r, &body); err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	targets := append([]string(nil), body.Targets...)
	if strings.TrimSpace(body.Target) != "" {
		targets = append(targets, body.Target)
	}
	res, err := s.engine.QueueHandoff(r.Context(), engine.QueueHandoffInput{
		TopicID:     topicID,
		FromAgentID: body.FromAgentID,
		Targets:     targets,
		Goal:        body.Goal,
		Effort:      body.Effort,
		ThenNotify:  body.ThenNotify,
		Title:       body.Title,
		Parallel:    body.Parallel,
	})
	if errors.Is(err, store.ErrNotFound) {
		writeErr(w, http.StatusNotFound, err)
		return
	}
	if err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	writeJSON(w, http.StatusOK, res)
}

func (s *Server) handleSetTopicTitle(w http.ResponseWriter, r *http.Request) {
	topicID := r.PathValue("id")
	var body struct {
		Title       string `json:"title"`
		FromAgentID string `json:"fromAgentId"`
	}
	if err := decodeJSON(r, &body); err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	updated, applied, err := s.engine.SetTopicTitle(r.Context(), topicID, body.FromAgentID, body.Title)
	if errors.Is(err, store.ErrNotFound) {
		writeErr(w, http.StatusNotFound, err)
		return
	}
	if err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"topic":   updated,
		"applied": applied,
	})
}

func (s *Server) handleSetTopicEndlessGoal(w http.ResponseWriter, r *http.Request) {
	topicID := r.PathValue("id")
	var body struct {
		Goal        string `json:"goal"`
		FromAgentID string `json:"fromAgentId"`
	}
	if err := decodeJSON(r, &body); err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	updated, applied, err := s.engine.SetTopicEndlessGoal(r.Context(), topicID, body.FromAgentID, body.Goal)
	if errors.Is(err, store.ErrNotFound) {
		writeErr(w, http.StatusNotFound, err)
		return
	}
	if err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"topic":   updated,
		"applied": applied,
	})
}

func (s *Server) handleMarkTopicRead(w http.ResponseWriter, r *http.Request) {
	topicID := r.PathValue("id")
	var body struct {
		UpToSeq int64 `json:"upToSeq"`
	}
	_ = decodeJSON(r, &body)
	updated, err := s.engine.MarkTopicRead(r.Context(), topicID, body.UpToSeq)
	if errors.Is(err, store.ErrNotFound) {
		writeErr(w, http.StatusNotFound, err)
		return
	}
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err)
		return
	}
	writeJSON(w, http.StatusOK, updated)
}

func (s *Server) handleMarkTopicUnread(w http.ResponseWriter, r *http.Request) {
	topicID := r.PathValue("id")
	updated, err := s.engine.MarkTopicUnread(r.Context(), topicID)
	if errors.Is(err, store.ErrNotFound) {
		writeErr(w, http.StatusNotFound, err)
		return
	}
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err)
		return
	}
	writeJSON(w, http.StatusOK, updated)
}

func (s *Server) handleDismissNeedsReply(w http.ResponseWriter, r *http.Request) {
	topicID := r.PathValue("id")
	updated, err := s.engine.DismissNeedsReply(r.Context(), topicID)
	if errors.Is(err, store.ErrNotFound) {
		writeErr(w, http.StatusNotFound, err)
		return
	}
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err)
		return
	}
	writeJSON(w, http.StatusOK, updated)
}

func (s *Server) handleResolveDecision(w http.ResponseWriter, r *http.Request) {
	topicID := r.PathValue("id")
	msgID := r.PathValue("msgId")
	var body struct {
		Option     string `json:"option"`
		ResolvedBy string `json:"resolvedBy"`
	}
	if err := decodeJSON(r, &body); err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	msg, err := s.engine.ResolveDecision(r.Context(), topicID, msgID, body.Option, body.ResolvedBy)
	if errors.Is(err, store.ErrNotFound) {
		writeErr(w, http.StatusNotFound, err)
		return
	}
	if err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	writeJSON(w, http.StatusOK, msg)
}

func (s *Server) handlePreviewRouting(w http.ResponseWriter, r *http.Request) {
	topicID := r.PathValue("id")
	var body struct {
		Content string `json:"content"`
	}
	if err := decodeJSON(r, &body); err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	dec, err := s.engine.PreviewRouting(r.Context(), topicID, body.Content)
	if errors.Is(err, store.ErrNotFound) {
		writeErr(w, http.StatusNotFound, err)
		return
	}
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err)
		return
	}
	writeJSON(w, http.StatusOK, dec)
}

func (s *Server) handleCancel(w http.ResponseWriter, r *http.Request) {
	topicID := r.PathValue("id")
	var body struct {
		AgentID   string `json:"agentId"`
		KeepQueue bool   `json:"keepQueue"`
	}
	_ = decodeJSON(r, &body)
	if body.KeepQueue {
		s.engine.CancelRunningKeepQueue(topicID, body.AgentID)
	} else {
		s.engine.Cancel(topicID, body.AgentID)
	}
	queueSnap, _ := s.engine.GetTopicQueue(r.Context(), topicID)
	writeJSON(w, http.StatusOK, map[string]any{"canceled": true, "queue": queueSnap})
}
