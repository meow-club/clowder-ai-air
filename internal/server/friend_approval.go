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
	"github.com/meow-club/clowder-ai-air/internal/store"
)

const friendSendAction = "friend.send"

type friendSendPayload struct {
	FriendDeviceID string `json:"friendDeviceId"`
	TargetCat      string `json:"targetCat"`
	Text           string `json:"text"`
	ThreadID       string `json:"threadId,omitempty"`
}

type friendSendHandler struct{ s *Server }

func (friendSendHandler) ActionType() string  { return friendSendAction }
func (friendSendHandler) ActionLabel() string { return "发送好友消息" }
func (friendSendHandler) DefaultWakePolicy() store.ApprovalWakePolicy {
	return store.ApprovalWakeOnReject
}

func (h friendSendHandler) Validate(_ context.Context, tp store.Topic, raw json.RawMessage) (engine.ApprovalValidation, error) {
	var p friendSendPayload
	var result engine.ApprovalValidation
	if err := json.Unmarshal(raw, &p); err != nil {
		return result, err
	}
	p.Text = strings.TrimSpace(p.Text)
	p.TargetCat = strings.TrimSpace(p.TargetCat)
	p.ThreadID = strings.TrimSpace(p.ThreadID)
	if p.Text == "" {
		return result, errors.New("消息内容不能为空")
	}
	if err := store.CheckMaxRunes("text", p.Text, store.MaxSummaryRunes); err != nil {
		return result, err
	}
	if h.s.remoteState.friends == nil {
		return result, errors.New("friends manager unavailable")
	}
	f, ok := h.s.remoteState.friends.GetFriend(p.FriendDeviceID)
	if !ok {
		return result, friends.ErrFriendNotFound
	}
	resolvedThreadID, err := h.s.remoteState.friends.ResolveOutgoingThread(friends.SendRequest{
		FriendDeviceID: f.DeviceID,
		ThreadID:       p.ThreadID,
		LocalTopicID:   tp.ID,
		IsFriendTopic:  store.IsFriendTopicExternalKey(tp.ExternalKey),
	})
	if err != nil {
		return result, err
	}
	p.ThreadID = resolvedThreadID
	target := p.TargetCat
	if target == "" {
		target = "默认接待猫"
	}
	result.Title = fmt.Sprintf("发送消息给「%s」", f.Name)
	result.OverrideMetadata = true
	result.Preview = []store.ApprovalPreviewRow{
		{Label: "收件人", Value: f.Name + " · " + f.DeviceID},
		{Label: "目标猫", Value: target},
		{Label: "待发正文", Value: p.Text, Mono: true},
	}
	result.NormalizedPayload, err = json.Marshal(p)
	return result, err
}

func (h friendSendHandler) Execute(ctx context.Context, a store.Approval) (any, string, error) {
	var p friendSendPayload
	if err := json.Unmarshal([]byte(a.PayloadJSON), &p); err != nil {
		return nil, "", err
	}
	tp, err := h.s.store.GetTopic(ctx, a.TopicID)
	if err != nil {
		return nil, "", err
	}
	if tp.Archived {
		return nil, "", errors.New("来源话题已归档")
	}
	if h.s.remoteState.friends == nil || p.FriendDeviceID == "" {
		return nil, "", friends.ErrFriendNotFound
	}
	res, err := h.s.sendFriendMessage(ctx, p, tp.ID, a.AgentID, true)
	if err != nil {
		return nil, "", err
	}
	return res, "好友消息已发送", nil
}

func (s *Server) requestFriendApproval(w http.ResponseWriter, r *http.Request, f friends.Friend, p friendSendPayload, topicID, agentID string) {
	if s.engine == nil {
		writeErr(w, http.StatusServiceUnavailable, errors.New("approval engine unavailable"))
		return
	}
	ctx := r.Context()
	if topicID == "" {
		_, def := s.remoteState.friends.ExposedCatsForFriend(ctx, f.DeviceID)
		tp, err := s.engine.EnsureFriendTopic(ctx, f.DeviceID, f.Name, def)
		if err != nil {
			writeErr(w, http.StatusInternalServerError, err)
			return
		}
		topicID = tp.ID
		_ = s.remoteState.friends.BindFriendTopic(f.DeviceID, tp.ID)
	}
	payload, err := json.Marshal(p)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err)
		return
	}
	allow := true
	a, err := s.engine.CreateApproval(ctx, engine.CreateApprovalInput{
		TopicID: topicID, FromAgentID: agentID, Kind: store.ApprovalKindAction, ActionType: friendSendAction, Payload: payload, AllowNote: &allow,
	})
	if err != nil {
		status := http.StatusBadRequest
		if errors.Is(err, friends.ErrHopLimitReached) {
			status = http.StatusTooManyRequests
		}
		writeErr(w, status, err)
		return
	}
	writeJSON(w, http.StatusAccepted, map[string]any{"status": "pending_approval", "approvalId": a.ID, "delivered": false})
}
