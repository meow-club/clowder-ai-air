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

const (
	friendDeliveryDelivered = "delivered"
	friendDeliveryOffline   = "offline"
	friendDeliveryUnknown   = "unknown"
)

type friendSendApprovalPayload struct {
	FriendDeviceID string `json:"friendDeviceId"`
	FriendAddedAt  string `json:"friendAddedAt"`
	TargetCat      string `json:"targetCat"`
	Text           string `json:"text"`
	TopicID        string `json:"topicId"`
	AgentID        string `json:"agentId"`
	ThreadID       string `json:"threadId"`
}

type friendDeliveryResult struct {
	DeliveryState  string `json:"deliveryState"`
	FriendDeviceID string `json:"friendDeviceId,omitempty"`
	FriendName     string `json:"friendName,omitempty"`
	TargetCat      string `json:"targetCat,omitempty"`
	ThreadID       string `json:"threadId,omitempty"`
	TopicID        string `json:"topicId,omitempty"`
	Via            string `json:"via,omitempty"`
	LatencyMS      int64  `json:"latencyMs,omitempty"`
	Offline        bool   `json:"offline,omitempty"`
	Error          string `json:"error,omitempty"`
}

type friendSendExecution struct {
	FriendDeviceID string
	TopicID        string
	AgentID        string
	FromCatName    string
	TargetCat      string
	Text           string
	ThreadID       string
	IsFriendTopic  bool
}

func normalizeFriendSendText(raw string) string {
	s := strings.ReplaceAll(raw, "\r\n", "\n")
	s = strings.ReplaceAll(s, "\r", "\n")
	return strings.TrimSpace(s)
}

func normalizeFriendSendApprovalPayload(raw json.RawMessage) (friendSendApprovalPayload, error) {
	var p friendSendApprovalPayload
	if err := json.Unmarshal(raw, &p); err != nil {
		return friendSendApprovalPayload{}, fmt.Errorf("外发审批参数格式无效: %w", err)
	}
	p.FriendDeviceID = strings.TrimSpace(p.FriendDeviceID)
	p.FriendAddedAt = strings.TrimSpace(p.FriendAddedAt)
	p.TargetCat = strings.TrimSpace(p.TargetCat)
	p.Text = normalizeFriendSendText(p.Text)
	p.TopicID = strings.TrimSpace(p.TopicID)
	p.AgentID = strings.TrimSpace(p.AgentID)
	p.ThreadID = strings.TrimSpace(p.ThreadID)
	if p.FriendDeviceID == "" || p.TopicID == "" {
		return friendSendApprovalPayload{}, errors.New("外发审批缺少必要参数")
	}
	if p.Text == "" {
		return friendSendApprovalPayload{}, errors.New("消息内容不能为空")
	}
	if !friends.IsSafeIdentifier(p.ThreadID) {
		return friendSendApprovalPayload{}, errors.New("无效的 threadId")
	}
	return p, nil
}

func shortFriendDeviceID(id string) string {
	s := strings.TrimSpace(id)
	runes := []rune(s)
	if len(runes) <= 12 {
		return s
	}
	return string(runes[:12]) + "…"
}

func friendCatExists(f friends.Friend, targetCat string) bool {
	q := strings.TrimSpace(targetCat)
	if q == "" {
		return true
	}
	for _, c := range f.Cats {
		if strings.EqualFold(strings.TrimSpace(c.Name), q) || strings.EqualFold(strings.TrimSpace(c.ID), q) {
			return true
		}
	}
	return false
}

type friendSendApprovalHandler struct {
	server *Server
}

func (h *friendSendApprovalHandler) ActionType() string  { return engine.FriendSendActionType }
func (h *friendSendApprovalHandler) ActionLabel() string { return "外发消息" }
func (h *friendSendApprovalHandler) DefaultWakePolicy() store.ApprovalWakePolicy {
	return store.ApprovalWakeOnReject
}

func (h *friendSendApprovalHandler) checkLocalAgent(ctx context.Context, agentID string) error {
	id := strings.TrimSpace(agentID)
	if id == "" {
		return nil
	}
	agents, err := h.server.store.ListAgents(ctx)
	if err != nil {
		return err
	}
	for _, a := range agents {
		if a.ID == id {
			return nil
		}
	}
	return fmt.Errorf("目标猫 %q 已失效", id)
}

func (h *friendSendApprovalHandler) Validate(ctx context.Context, topic store.Topic, raw json.RawMessage) (engine.ApprovalValidation, error) {
	p, err := normalizeFriendSendApprovalPayload(raw)
	if err != nil {
		return engine.ApprovalValidation{}, err
	}
	if p.TopicID != topic.ID {
		return engine.ApprovalValidation{}, errors.New("外发审批与目标话题不一致")
	}
	if h.server.friends == nil {
		return engine.ApprovalValidation{}, errors.New("friends manager unavailable")
	}
	f, ok := h.server.friends.GetFriend(p.FriendDeviceID)
	if !ok {
		return engine.ApprovalValidation{}, friends.ErrFriendNotFound
	}
	if p.FriendAddedAt == "" || f.AddedAt != p.FriendAddedAt {
		return engine.ApprovalValidation{}, errors.New("好友记录已变更，请重新发起外发")
	}
	if !friendCatExists(f, p.TargetCat) {
		return engine.ApprovalValidation{}, fmt.Errorf("目标猫 %q 已失效", p.TargetCat)
	}
	if err := h.checkLocalAgent(ctx, p.AgentID); err != nil {
		return engine.ApprovalValidation{}, err
	}
	norm, err := json.Marshal(p)
	if err != nil {
		return engine.ApprovalValidation{}, err
	}
	displayCat := p.TargetCat
	if displayCat == "" {
		displayCat = "默认接待猫"
	}
	topicTitle := strings.TrimSpace(topic.Title)
	if topicTitle == "" {
		topicTitle = topic.ID
	}
	preview := []store.ApprovalPreviewRow{
		{Label: "好友设备", Value: shortFriendDeviceID(p.FriendDeviceID), Mono: true},
		{Label: "目标猫", Value: displayCat},
		{Label: "来源话题", Value: topicTitle},
		{Label: "待发原稿", Value: p.Text},
	}
	return engine.ApprovalValidation{
		Title:             fmt.Sprintf("发送消息给「%s」", strings.TrimSpace(f.Name)),
		Summary:           fmt.Sprintf("目标猫「%s」 · 来源话题「%s」", displayCat, topicTitle),
		Preview:           preview,
		NormalizedPayload: norm,
	}, nil
}

func (h *friendSendApprovalHandler) Execute(ctx context.Context, a store.Approval) (any, string, error) {
	p, err := normalizeFriendSendApprovalPayload(json.RawMessage(a.PayloadJSON))
	if err != nil {
		return nil, "", err
	}
	s := h.server
	if s.friends == nil {
		return nil, "", errors.New("friends manager unavailable")
	}
	f, ok := s.friends.GetFriend(p.FriendDeviceID)
	if !ok {
		return nil, "", fmt.Errorf("%w: 好友已删除，终止本次外发", friends.ErrFriendNotFound)
	}
	if p.FriendAddedAt == "" || f.AddedAt != p.FriendAddedAt {
		return nil, "", errors.New("好友已重新添加，原外发已终止")
	}
	tp, terr := s.store.GetTopic(ctx, p.TopicID)
	if terr != nil {
		return nil, "", fmt.Errorf("原话题已失效，终止本次外发: %w", terr)
	}
	if tp.Archived || tp.EndlessMode {
		return nil, "", errors.New("原话题已归档或处于无穷模式，终止本次外发")
	}
	if store.IsFriendTopicExternalKey(tp.ExternalKey) && strings.TrimSpace(tp.ExternalKey) != store.FriendTopicExternalKey(p.FriendDeviceID) {
		return nil, "", errors.New("原话题不属于该好友，终止本次外发")
	}
	if !friendCatExists(f, p.TargetCat) {
		return nil, "", fmt.Errorf("目标猫 %q 已失效，终止本次外发", p.TargetCat)
	}
	if exposed, _ := s.friends.ExposedCatsForFriend(ctx, p.FriendDeviceID); len(exposed) == 0 && len(f.ExposedCatIDs) > 0 {
		return nil, "", fmt.Errorf("%w: 当前未向 %s 开放任何接待猫，请主人重新选择开放猫", friends.ErrNoExposedCat, f.Name)
	}
	if err := h.checkLocalAgent(ctx, p.AgentID); err != nil {
		return nil, "", fmt.Errorf("%w，终止本次外发", err)
	}
	if err := s.friends.ValidateLockedThread(p.ThreadID, p.FriendDeviceID, p.TopicID); err != nil {
		return nil, "", fmt.Errorf("%w，终止本次外发", err)
	}

	fromCatName := ""
	if p.AgentID != "" {
		if agents, aerr := s.store.ListAgents(ctx); aerr == nil {
			for _, ag := range agents {
				if ag.ID == p.AgentID {
					fromCatName = strings.TrimSpace(ag.DisplayName)
					if fromCatName == "" {
						fromCatName = strings.TrimSpace(ag.Name)
					}
					break
				}
			}
		}
	}

	res, sendErr := s.executeFriendSend(ctx, friendSendExecution{
		FriendDeviceID: p.FriendDeviceID,
		TopicID:        p.TopicID,
		AgentID:        p.AgentID,
		FromCatName:    fromCatName,
		TargetCat:      p.TargetCat,
		Text:           p.Text,
		ThreadID:       p.ThreadID,
		IsFriendTopic:  store.IsFriendTopicExternalKey(tp.ExternalKey),
	})

	if sendErr == nil && res.Delivered {
		targetCat := res.TargetCat
		if targetCat == "" {
			targetCat = p.TargetCat
		}
		result := friendDeliveryResult{
			DeliveryState:  friendDeliveryDelivered,
			FriendDeviceID: p.FriendDeviceID,
			FriendName:     res.FriendName,
			TargetCat:      targetCat,
			ThreadID:       p.ThreadID,
			TopicID:        p.TopicID,
			Via:            string(res.Via),
			LatencyMS:      res.LatencyMS,
		}
		return result, formatFriendDeliveredSummary(res, targetCat), nil
	}

	if errors.Is(sendErr, friends.ErrFriendOffline) {
		errText := strings.TrimSpace(res.Error)
		if errText == "" {
			errText = fmt.Sprintf("%s 当前离线，消息未送达", f.Name)
		}
		result := friendDeliveryResult{
			DeliveryState:  friendDeliveryOffline,
			FriendDeviceID: p.FriendDeviceID,
			FriendName:     f.Name,
			TargetCat:      p.TargetCat,
			ThreadID:       p.ThreadID,
			TopicID:        p.TopicID,
			Via:            string(res.Via),
			Offline:        true,
			Error:          errText,
		}
		return result, "好友当前离线，消息未送达", fmt.Errorf("%s（%w）", errText, sendErr)
	}

	// Only genuinely ambiguous transport outcomes are recorded as unknown. Local
	// pre-send validation failures and explicit peer rejections surface as errors
	// so the approval settles as ExecFailed instead of hiding behind "unknown".
	if sendErr != nil && !errors.Is(sendErr, friends.ErrDeliveryUnknown) && !errors.Is(sendErr, friends.ErrInvalidReply) {
		return nil, "", sendErr
	}

	errText := ""
	if sendErr != nil {
		errText = sendErr.Error()
	}
	result := friendDeliveryResult{
		DeliveryState:  friendDeliveryUnknown,
		FriendDeviceID: p.FriendDeviceID,
		FriendName:     f.Name,
		TargetCat:      p.TargetCat,
		ThreadID:       p.ThreadID,
		TopicID:        p.TopicID,
		Error:          errText,
	}
	return result, "送达结果未知，严禁自动重发", nil
}

func formatFriendDeliveredSummary(res friends.SendResult, targetCat string) string {
	cat := strings.TrimSpace(targetCat)
	if cat == "" {
		cat = "默认接待猫"
	}
	viaText := "腾讯云中继"
	switch res.Via {
	case friends.ViaLAN:
		viaText = "内网直连"
	case friends.ViaOffline:
		viaText = "未知链路"
	}
	if res.LatencyMS > 0 {
		return fmt.Sprintf("已送达 %s · %s（%s %dms）", res.FriendName, cat, viaText, res.LatencyMS)
	}
	return fmt.Sprintf("已送达 %s · %s（%s）", res.FriendName, cat, viaText)
}

func (s *Server) executeFriendSend(ctx context.Context, in friendSendExecution) (friends.SendResult, error) {
	res, err := s.friends.SendMessage(ctx, friends.SendRequest{
		FriendDeviceID: in.FriendDeviceID,
		TargetCat:      in.TargetCat,
		Text:           in.Text,
		ThreadID:       in.ThreadID,
		LocalTopicID:   in.TopicID,
		LocalAgentID:   in.AgentID,
		LocalCatName:   in.FromCatName,
		IsFriendTopic:  in.IsFriendTopic,
	})
	if s.engine != nil && strings.TrimSpace(in.TopicID) != "" && (err == nil || errors.Is(err, friends.ErrFriendOffline)) {
		friendDeviceID := strings.TrimSpace(res.FriendDeviceID)
		if friendDeviceID == "" {
			friendDeviceID = in.FriendDeviceID
		}
		friendName := res.FriendName
		if friendName == "" && s.friends != nil {
			if f, ok := s.friends.GetFriend(friendDeviceID); ok {
				friendName = f.Name
			}
		}
		targetCat := res.TargetCat
		if targetCat == "" {
			targetCat = in.TargetCat
		}
		_, _ = s.engine.RecordFriendOutbound(ctx, engine.FriendOutboundRecord{
			TopicID:        in.TopicID,
			FromAgentID:    in.AgentID,
			FromCatName:    in.FromCatName,
			FriendDeviceID: friendDeviceID,
			FriendName:     friendName,
			TargetCatName:  targetCat,
			Via:            string(res.Via),
			LatencyMS:      res.LatencyMS,
			ThreadID:       res.ThreadID,
			Text:           in.Text,
			Offline:        res.Offline || errors.Is(err, friends.ErrFriendOffline),
			ErrorText:      res.Error,
		})
	}
	return res, err
}

func writeFriendSendResult(w http.ResponseWriter, res friends.SendResult, err error) {
	if err != nil {
		if errors.Is(err, friends.ErrFriendOffline) {
			writeJSON(w, http.StatusConflict, res)
			return
		}
		if errors.Is(err, friends.ErrFriendNotFound) {
			writeErr(w, http.StatusNotFound, err)
			return
		}
		if errors.Is(err, friends.ErrHopLimitReached) {
			writeErr(w, http.StatusTooManyRequests, err)
			return
		}
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	writeJSON(w, http.StatusOK, res)
}
