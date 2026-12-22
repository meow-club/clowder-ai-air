package server

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"strings"

	"github.com/meow-club/clowder-ai-air/internal/engine"
	"github.com/meow-club/clowder-ai-air/internal/friends"
	"github.com/meow-club/clowder-ai-air/internal/i18n"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

// SetFriendsManager wires the Cat Friends cross-machine manager onto the HTTP server and engine.
func (s *Server) SetFriendsManager(mgr *friends.Manager) {
	s.reservedPortsMu.Lock()
	s.friends = mgr
	reserved := append([]int(nil), s.reservedPorts...)
	s.reservedPortsMu.Unlock()
	if mgr == nil {
		return
	}
	if len(reserved) > 0 {
		mgr.SetReservedPorts(reserved...)
	}
	if s.engine != nil {
		mgr.SetIncomingHandler(func(ctx context.Context, msg friends.IncomingMessage) (friends.IncomingResult, error) {
			var matchedTopicID string
			var matchedOrigin bool
			if msg.MatchedRoute != nil {
				matchedTopicID = msg.MatchedRoute.LocalTopicID
				matchedOrigin = msg.MatchedRoute.Origin
			}
			out, err := s.engine.DeliverFriendIncoming(ctx, engine.FriendIncomingDelivery{
				FriendDeviceID: msg.Friend.DeviceID,
				FriendName:     msg.Friend.Name,
				FromCatName:    msg.FromCatName,
				TargetAgentID:  msg.TargetCatID,
				TargetCatName:  msg.TargetCatName,
				Via:            string(msg.Via),
				ThreadID:       msg.ThreadID,
				Hop:            msg.Hop,
				Text:           msg.Text,
				MatchedTopicID: matchedTopicID,
				MatchedOrigin:  matchedOrigin,
			})
			if err != nil {
				return friends.IncomingResult{}, err
			}
			// Keep dedicated friend topic pointer in sync if message landed in it.
			if tp, gerr := s.store.GetTopic(ctx, out.TopicID); gerr == nil && store.IsFriendTopicExternalKey(tp.ExternalKey) {
				_ = mgr.BindFriendTopic(msg.Friend.DeviceID, tp.ID)
			}
			return friends.IncomingResult{
				LocalTopicID: out.TopicID,
				LocalAgentID: out.AgentID,
				TargetCat:    out.TargetCatName,
			}, nil
		})
		mgr.SetUpdatedObserver(func(snap friends.SnapshotView) {
			s.engine.Broker().Publish(engine.GlobalTopicKey, engine.SSEEvent{
				Type: "friends_updated",
				Data: snap,
			})
		})
		s.engine.SetFriendsPromptResolver(func(loc i18n.Locale) string {
			if !mgr.HasFriends() {
				return ""
			}
			return engine.BuildFriendsSystemPrompt(loc)
		})
		s.engine.SetFriendShareNoteResolver(func(deviceID string) string {
			if f, ok := mgr.GetFriend(deviceID); ok {
				return f.ShareNote
			}
			return ""
		})
	}
}

// PauseFriendsLAN releases the isolated LAN direct listener before hot handover transfers
// control to the successor so the new process can immediately bind the configured fixed port.
func (s *Server) PauseFriendsLAN() {
	if s.friends != nil {
		s.friends.Close()
	}
}

// ResumeFriendsLAN re-starts the isolated LAN direct listener if a hot handover rolls back.
func (s *Server) ResumeFriendsLAN() {
	if s.friends != nil {
		s.friends.Start()
	}
}

func (s *Server) handleGetFriends(w http.ResponseWriter, r *http.Request) {
	if s.friends == nil {
		writeJSON(w, http.StatusOK, friends.SnapshotView{
			ExposedCats: []friends.FriendCat{},
			DetectedLAN: []string{},
			Friends:     []friends.FriendView{},
		})
		return
	}
	writeJSON(w, http.StatusOK, s.friends.Snapshot(r.Context()))
}

func (s *Server) handlePatchFriendsProfile(w http.ResponseWriter, r *http.Request) {
	if s.friends == nil {
		writeErr(w, http.StatusServiceUnavailable, errors.New("friends manager unavailable"))
		return
	}
	var body struct {
		DisplayName   *string   `json:"displayName"`
		DefaultCatID  *string   `json:"defaultCatId"`
		ExposedCatIDs *[]string `json:"exposedCatIds"`
		LANEnabled    *bool     `json:"lanEnabled"`
		LANPort       *int      `json:"lanPort"`
		ExtraLANAddrs *[]string `json:"extraLanAddrs"`
	}
	if err := decodeJSON(r, &body); err != nil {
		writeDecodeErr(w, err, "invalid json body")
		return
	}
	if (body.DefaultCatID != nil || body.ExposedCatIDs != nil) && !isTrustedFriendOwnerChannel(r.Context()) {
		writeFriendOwnerForbidden(w)
		return
	}
	if body.DisplayName != nil {
		if err := store.CheckMaxRunes("displayName", *body.DisplayName, store.MaxTitleRunes); err != nil {
			writeErr(w, http.StatusBadRequest, err)
			return
		}
	}
	snap, err := s.friends.UpdateProfile(
		r.Context(),
		body.DisplayName,
		body.DefaultCatID,
		body.ExposedCatIDs,
		body.LANEnabled,
		body.LANPort,
		body.ExtraLANAddrs,
	)
	if err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	writeJSON(w, http.StatusOK, snap)
}

func (s *Server) handleCreateFriendInvite(w http.ResponseWriter, r *http.Request) {
	if s.friends == nil {
		writeErr(w, http.StatusServiceUnavailable, errors.New("friends manager unavailable"))
		return
	}
	inv, err := s.friends.CreateInvite(r.Context())
	if err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	writeJSON(w, http.StatusOK, inv)
}

func (s *Server) handleAddFriend(w http.ResponseWriter, r *http.Request) {
	if s.friends == nil {
		writeErr(w, http.StatusServiceUnavailable, errors.New("friends manager unavailable"))
		return
	}
	var body struct {
		Code  string `json:"code"`
		Alias string `json:"alias,omitempty"`
	}
	if err := decodeJSON(r, &body); err != nil {
		writeDecodeErr(w, err, "invalid json body")
		return
	}
	if err := store.CheckMaxRunes("alias", body.Alias, store.MaxTitleRunes); err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	fv, via, err := s.friends.AddByInvite(r.Context(), body.Code, body.Alias)
	if err != nil {
		status := http.StatusBadRequest
		if errors.Is(err, friends.ErrFriendOffline) {
			status = http.StatusBadGateway
		}
		writeErr(w, status, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"friend":   fv,
		"via":      via,
		"snapshot": s.friends.Snapshot(r.Context()),
	})
}

func (s *Server) handleUpdateFriend(w http.ResponseWriter, r *http.Request) {
	if s.friends == nil {
		writeErr(w, http.StatusServiceUnavailable, errors.New("friends manager unavailable"))
		return
	}
	id := strings.TrimSpace(r.PathValue("id"))
	var body struct {
		Name           *string   `json:"name"`
		ManualLANAddrs *[]string `json:"manualLanAddrs"`
		ReplyPolicy    *string   `json:"replyPolicy"`
		ShareNote      *string   `json:"shareNote"`
		ExposedCatIDs  *[]string `json:"exposedCatIds"`
	}
	if err := decodeJSON(r, &body); err != nil {
		writeDecodeErr(w, err, "invalid json body")
		return
	}
	sensitive := body.ReplyPolicy != nil || body.ShareNote != nil || body.ExposedCatIDs != nil
	if sensitive && !isTrustedFriendOwnerChannel(r.Context()) {
		writeFriendOwnerForbidden(w)
		return
	}
	if body.Name != nil {
		if err := store.CheckMaxRunes("name", *body.Name, store.MaxTitleRunes); err != nil {
			writeErr(w, http.StatusBadRequest, err)
			return
		}
	}
	snap, err := s.friends.UpdateFriendFields(r.Context(), id, body.Name, body.ManualLANAddrs, body.ReplyPolicy, body.ShareNote, body.ExposedCatIDs)
	if err != nil {
		writeFriendUpdateError(w, err)
		return
	}
	// If friend already has a dedicated topic, keep its title synced when renamed.
	if body.Name != nil && strings.TrimSpace(*body.Name) != "" {
		if tp, terr := s.store.GetTopicByExternalKey(r.Context(), store.FriendTopicExternalKey(id)); terr == nil && tp.ID != "" {
			tp.Title = "好友 · " + strings.TrimSpace(*body.Name)
			if updated, uerr := s.store.UpdateTopic(r.Context(), tp); uerr == nil && s.engine != nil {
				s.engine.Broker().Publish(engine.GlobalTopicKey, engine.SSEEvent{Type: "topic_updated", Data: updated})
			}
		}
	}
	writeJSON(w, http.StatusOK, snap)
}

func writeFriendUpdateError(w http.ResponseWriter, err error) {
	if errors.Is(err, friends.ErrFriendNotFound) {
		writeErr(w, http.StatusNotFound, err)
		return
	}
	writeErr(w, http.StatusBadRequest, err)
}

func (s *Server) handleRemoveFriend(w http.ResponseWriter, r *http.Request) {
	if s.friends == nil {
		writeErr(w, http.StatusServiceUnavailable, errors.New("friends manager unavailable"))
		return
	}
	id := strings.TrimSpace(r.PathValue("id"))
	snap, err := s.friends.RemoveFriend(r.Context(), id)
	if err != nil {
		if errors.Is(err, friends.ErrFriendNotFound) {
			writeErr(w, http.StatusNotFound, err)
			return
		}
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	writeJSON(w, http.StatusOK, snap)
}

func (s *Server) handleProbeFriend(w http.ResponseWriter, r *http.Request) {
	if s.friends == nil {
		writeErr(w, http.StatusServiceUnavailable, errors.New("friends manager unavailable"))
		return
	}
	id := strings.TrimSpace(r.PathValue("id"))
	fv, err := s.friends.Probe(r.Context(), id)
	if err != nil {
		if errors.Is(err, friends.ErrFriendNotFound) {
			writeErr(w, http.StatusNotFound, err)
			return
		}
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"friend":   fv,
		"snapshot": s.friends.Snapshot(r.Context()),
	})
}

func (s *Server) handleEnsureFriendTopic(w http.ResponseWriter, r *http.Request) {
	if s.friends == nil || s.engine == nil {
		writeErr(w, http.StatusServiceUnavailable, errors.New("friends manager unavailable"))
		return
	}
	id := strings.TrimSpace(r.PathValue("id"))
	f, ok := s.friends.GetFriend(id)
	if !ok {
		writeErr(w, http.StatusNotFound, friends.ErrFriendNotFound)
		return
	}
	_, defCatID := s.friends.ExposedCatsForFriend(r.Context(), f.DeviceID)
	tp, err := s.engine.EnsureFriendTopic(r.Context(), f.DeviceID, f.Name, defCatID)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err)
		return
	}
	_ = s.friends.BindFriendTopic(f.DeviceID, tp.ID)
	writeJSON(w, http.StatusOK, tp)
}

func (s *Server) handleSendFriendMessage(w http.ResponseWriter, r *http.Request) {
	if s.friends == nil || s.engine == nil {
		writeErr(w, http.StatusServiceUnavailable, errors.New("friends manager unavailable"))
		return
	}
	ctx := r.Context()
	var body struct {
		Friend   string `json:"friend"`
		Cat      string `json:"cat,omitempty"`
		Text     string `json:"text"`
		ThreadID string `json:"threadId,omitempty"`
		TopicID  string `json:"topicId,omitempty"`
		AgentID  string `json:"agentId,omitempty"`
	}
	if err := decodeJSON(r, &body); err != nil {
		writeDecodeErr(w, err, "invalid json body")
		return
	}

	text := normalizeFriendSendText(body.Text)
	if text == "" {
		writeErr(w, http.StatusBadRequest, errors.New("消息内容不能为空"))
		return
	}

	f, ok := s.friends.FindFriend(strings.TrimSpace(body.Friend))
	if !ok {
		writeErr(w, http.StatusNotFound, friends.ErrFriendNotFound)
		return
	}
	if len(f.ExposedCatIDs) > 0 {
		if exposed, _ := s.friends.ExposedCatsForFriend(ctx, f.DeviceID); len(exposed) == 0 {
			writeErr(w, http.StatusBadRequest, fmt.Errorf("%w: 当前未向 %s 开放任何接待猫，请主人重新选择开放猫", friends.ErrNoExposedCat, f.Name))
			return
		}
	}

	topicID := strings.TrimSpace(body.TopicID)
	var sourceTopic store.Topic
	if topicID != "" {
		tp, terr := s.store.GetTopic(ctx, topicID)
		if terr != nil {
			writeErr(w, http.StatusBadRequest, fmt.Errorf("无效的话题 %q: %w", topicID, terr))
			return
		}
		if tp.Archived || tp.EndlessMode {
			writeErr(w, http.StatusBadRequest, errors.New("目标话题已归档或处于无穷模式，无法发起好友外发"))
			return
		}
		if store.IsFriendTopicExternalKey(tp.ExternalKey) && strings.TrimSpace(tp.ExternalKey) != store.FriendTopicExternalKey(f.DeviceID) {
			writeErr(w, http.StatusBadRequest, errors.New("目标话题不属于该好友"))
			return
		}
		sourceTopic = tp
		topicID = tp.ID
	} else {
		_, defCatID := s.friends.ExposedCatsForFriend(ctx, f.DeviceID)
		tp, terr := s.engine.EnsureFriendTopic(ctx, f.DeviceID, f.Name, defCatID)
		if terr != nil {
			writeErr(w, http.StatusInternalServerError, terr)
			return
		}
		_ = s.friends.BindFriendTopic(f.DeviceID, tp.ID)
		sourceTopic = tp
		topicID = tp.ID
	}

	isFriendTopic := store.IsFriendTopicExternalKey(sourceTopic.ExternalKey)
	agentID := strings.TrimSpace(body.AgentID)
	if agentID == "" && isFriendTopic {
		if _, defCatID := s.friends.ExposedCatsForFriend(ctx, f.DeviceID); defCatID != "" {
			agentID = defCatID
		}
	}
	var fromCatName string
	if agentID != "" && s.store != nil {
		if agents, err := s.store.ListAgents(ctx); err == nil {
			for _, a := range agents {
				if a.ID == agentID {
					fromCatName = a.DisplayName
					if strings.TrimSpace(fromCatName) == "" {
						fromCatName = a.Name
					}
					break
				}
			}
		}
	}

	targetCat := strings.TrimSpace(body.Cat)
	if targetCat != "" && len(f.Cats) > 0 {
		matched := ""
		for _, c := range f.Cats {
			if strings.EqualFold(c.ID, targetCat) || strings.EqualFold(c.Name, targetCat) {
				matched = c.Name
				break
			}
		}
		if matched == "" {
			writeErr(w, http.StatusBadRequest, fmt.Errorf("对方未开放猫 %q", targetCat))
			return
		}
		targetCat = matched
	}
	if targetCat == "" {
		for _, c := range f.Cats {
			if c.IsDefault {
				targetCat = c.Name
				break
			}
		}
		if targetCat == "" && len(f.Cats) > 0 {
			targetCat = f.Cats[0].Name
		}
	}

	req := friends.SendRequest{
		FriendQuery:   f.DeviceID,
		TargetCat:     targetCat,
		Text:          text,
		ThreadID:      strings.TrimSpace(body.ThreadID),
		LocalTopicID:  topicID,
		LocalAgentID:  agentID,
		LocalCatName:  fromCatName,
		IsFriendTopic: isFriendTopic,
	}
	if friends.EffectiveReplyPolicy(f) == friends.ReplyPolicyAuto {
		res, err := s.executeFriendSend(ctx, friendSendExecution{
			FriendDeviceID: f.DeviceID,
			TopicID:        topicID,
			AgentID:        agentID,
			FromCatName:    fromCatName,
			TargetCat:      targetCat,
			Text:           text,
			ThreadID:       req.ThreadID,
			IsFriendTopic:  isFriendTopic,
		})
		writeFriendSendResult(w, res, err)
		return
	}

	threadID, terr := s.friends.ResolveOutgoingThread(f.DeviceID, req)
	if terr != nil {
		writeErr(w, http.StatusBadRequest, terr)
		return
	}
	payload := friendSendApprovalPayload{
		FriendDeviceID: f.DeviceID,
		FriendAddedAt:  f.AddedAt,
		TargetCat:      targetCat,
		Text:           text,
		TopicID:        topicID,
		AgentID:        agentID,
		ThreadID:       threadID,
	}
	rawPayload, merr := json.Marshal(payload)
	if merr != nil {
		writeErr(w, http.StatusInternalServerError, merr)
		return
	}
	allowNote := true
	created, aerr := s.engine.CreateApproval(ctx, engine.CreateApprovalInput{
		TopicID:     topicID,
		FromAgentID: agentID,
		Kind:        store.ApprovalKindAction,
		ActionType:  engine.FriendSendActionType,
		Payload:     rawPayload,
		AllowNote:   &allowNote,
		WakePolicy:  store.ApprovalWakeOnReject,
	})
	if aerr != nil {
		if errors.Is(aerr, store.ErrNotFound) {
			writeErr(w, http.StatusNotFound, aerr)
			return
		}
		writeErr(w, http.StatusBadRequest, aerr)
		return
	}
	writeJSON(w, http.StatusAccepted, map[string]any{
		"status":         "pending_approval",
		"approvalId":     created.ID,
		"friendDeviceId": f.DeviceID,
		"topicId":        topicID,
		"delivered":      false,
	})
}
