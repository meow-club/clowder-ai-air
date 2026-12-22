package server

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/engine"
	"github.com/meow-club/clowder-ai-air/internal/friends"
	"github.com/meow-club/clowder-ai-air/internal/relay"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

type friendPairFixture struct {
	hub           *relay.Hub
	srvA          *Server
	stA           *store.Store
	rmA           *relay.Manager
	fmA           *friends.Manager
	srvB          *Server
	stB           *store.Store
	rmB           *relay.Manager
	fmB           *friends.Manager
	friendID      string
	friendAddedAt string
}

func newFriendPairFixture(t *testing.T) *friendPairFixture {
	t.Helper()
	hub := relay.NewHub("", nil, "test-1.0")
	hubSrv := httptest.NewServer(hub.Handler())
	t.Cleanup(hubSrv.Close)

	srvA, stA, rmA, fmA := setupFriendsTestServer(t, hubSrv.URL, "政东")
	srvB, stB, rmB, fmB := setupFriendsTestServer(t, hubSrv.URL, "泽丰")
	ctx := context.Background()
	inv, err := fmB.CreateInvite(ctx)
	if err != nil {
		t.Fatalf("create invite: %v", err)
	}
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) && !rmB.Status().Connected {
		time.Sleep(20 * time.Millisecond)
	}
	if _, _, err := fmA.AddByInvite(ctx, inv.Code, ""); err != nil {
		t.Fatalf("add friend: %v", err)
	}
	for time.Now().Before(deadline) && !rmA.Status().Connected {
		time.Sleep(20 * time.Millisecond)
	}
	friendID := rmB.Identity().DeviceID()
	f, ok := fmA.GetFriend(friendID)
	if !ok {
		t.Fatalf("friend not stored after add")
	}
	return &friendPairFixture{
		hub: hub, srvA: srvA, stA: stA, rmA: rmA, fmA: fmA,
		srvB: srvB, stB: stB, rmB: rmB, fmB: fmB,
		friendID: friendID, friendAddedAt: f.AddedAt,
	}
}

func (fx *friendPairFixture) request(method, path string, body any, mutateCtx func(context.Context) context.Context) *httptest.ResponseRecorder {
	var rdr *bytes.Reader
	if body != nil {
		raw, _ := json.Marshal(body)
		rdr = bytes.NewReader(raw)
	} else {
		rdr = bytes.NewReader(nil)
	}
	req := httptest.NewRequest(method, path, rdr)
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	if mutateCtx != nil {
		req = req.WithContext(mutateCtx(req.Context()))
	}
	rec := httptest.NewRecorder()
	fx.srvA.Handler().ServeHTTP(rec, req)
	return rec
}

func (fx *friendPairFixture) trusted(method, path string, body any) *httptest.ResponseRecorder {
	return fx.request(method, path, body, WithTrustedDesktopBridge)
}

func (fx *friendPairFixture) remote(method, path string, body any) *httptest.ResponseRecorder {
	return fx.request(method, path, body, relay.WithRemoteTunnel)
}

func (fx *friendPairFixture) plain(method, path string, body any) *httptest.ResponseRecorder {
	return fx.request(method, path, body, nil)
}

func (fx *friendPairFixture) createWorkTopic(t *testing.T, title string) store.Topic {
	t.Helper()
	tp, err := fx.stA.CreateTopic(context.Background(), store.Topic{Title: title}, nil)
	if err != nil {
		t.Fatalf("create topic: %v", err)
	}
	return tp
}

func (fx *friendPairFixture) sendPending(t *testing.T, body map[string]any) (string, map[string]any) {
	t.Helper()
	rec := fx.plain(http.MethodPost, "/api/v1/friends/send", body)
	if rec.Code != http.StatusAccepted {
		t.Fatalf("friend send pending status = %d body=%s", rec.Code, rec.Body.String())
	}
	var out map[string]any
	if err := json.Unmarshal(rec.Body.Bytes(), &out); err != nil {
		t.Fatalf("decode 202 body: %v", err)
	}
	if out["status"] != "pending_approval" || out["delivered"] != false {
		t.Fatalf("unexpected 202 body: %v", out)
	}
	approvalID, _ := out["approvalId"].(string)
	if approvalID == "" {
		t.Fatalf("missing approvalId in 202 body: %v", out)
	}
	return approvalID, out
}

func decodeFriendSendPayload(t *testing.T, a store.Approval) map[string]any {
	t.Helper()
	var payload map[string]any
	if err := json.Unmarshal([]byte(a.PayloadJSON), &payload); err != nil {
		t.Fatalf("decode approval payload: %v (%s)", err, a.PayloadJSON)
	}
	return payload
}

func friendTestDeliveryState(a store.Approval) string {
	raw := strings.TrimSpace(a.ExecResultJSON)
	if raw == "" {
		return ""
	}
	var payload struct {
		DeliveryState string `json:"deliveryState"`
	}
	if json.Unmarshal([]byte(raw), &payload) != nil {
		return ""
	}
	return strings.TrimSpace(payload.DeliveryState)
}

func TestFriendOwnerChannelGatesSensitiveWrites(t *testing.T) {
	fx := newFriendPairFixture(t)
	friendPath := "/api/v1/friends/" + fx.friendID

	// Sensitive friend patches require a trusted owner channel.
	for _, body := range []map[string]any{
		{"replyPolicy": "ask_before_send"},
		{"shareNote": "只聊公开接口"},
		{"exposedCatIds": []string{"banban"}},
		{"name": "混合请求", "replyPolicy": "auto"},
		{"name": "混合请求", "shareNote": "混合"},
		{"name": "混合请求", "exposedCatIds": []string{}},
	} {
		rec := fx.plain(http.MethodPatch, friendPath, body)
		if rec.Code != http.StatusForbidden {
			t.Fatalf("plain sensitive PATCH %v status = %d body=%s", body, rec.Code, rec.Body.String())
		}
	}
	// Non-sensitive friend metadata stays compatible over plain HTTP.
	rec := fx.plain(http.MethodPatch, friendPath, map[string]any{"name": "新备注"})
	if rec.Code != http.StatusOK {
		t.Fatalf("plain alias PATCH status = %d body=%s", rec.Code, rec.Body.String())
	}
	// Both trusted channels can write sensitive fields.
	rec = fx.trusted(http.MethodPatch, friendPath, map[string]any{"replyPolicy": "ask_before_send", "shareNote": "仅分享接口结论"})
	if rec.Code != http.StatusOK {
		t.Fatalf("trusted bridge PATCH status = %d body=%s", rec.Code, rec.Body.String())
	}
	rec = fx.remote(http.MethodPatch, friendPath, map[string]any{"exposedCatIds": []string{"banban"}})
	if rec.Code != http.StatusOK {
		t.Fatalf("paired phone tunnel PATCH status = %d body=%s", rec.Code, rec.Body.String())
	}
	// Invalid policy values and overlong notes are rejected with 400.
	if rec := fx.trusted(http.MethodPatch, friendPath, map[string]any{"replyPolicy": "bad"}); rec.Code != http.StatusBadRequest {
		t.Fatalf("invalid replyPolicy status = %d body=%s", rec.Code, rec.Body.String())
	}
	if rec := fx.trusted(http.MethodPatch, friendPath, map[string]any{"shareNote": strings.Repeat("猫", friends.MaxShareNoteRunes+1)}); rec.Code != http.StatusBadRequest {
		t.Fatalf("overlong shareNote status = %d body=%s", rec.Code, rec.Body.String())
	}
	if rec := fx.trusted(http.MethodPatch, friendPath, map[string]any{"exposedCatIds": []string{"missing-cat"}}); rec.Code != http.StatusBadRequest {
		t.Fatalf("unknown exposed cat status = %d body=%s", rec.Code, rec.Body.String())
	}
	rec = fx.remote(http.MethodPatch, friendPath, map[string]any{"exposedCatIds": []string{}})
	if rec.Code != http.StatusOK {
		t.Fatalf("clear override status = %d body=%s", rec.Code, rec.Body.String())
	}

	// Global profile sensitive fields require a trusted channel too.
	for _, body := range []map[string]any{
		{"defaultCatId": "banban"},
		{"exposedCatIds": []string{"banban"}},
		{"displayName": "混合", "defaultCatId": "banban"},
		{"displayName": "混合", "exposedCatIds": []string{"banban"}},
	} {
		rec := fx.plain(http.MethodPatch, "/api/v1/friends/profile", body)
		if rec.Code != http.StatusForbidden {
			t.Fatalf("plain sensitive profile PATCH %v status = %d body=%s", body, rec.Code, rec.Body.String())
		}
	}
	if rec := fx.plain(http.MethodPatch, "/api/v1/friends/profile", map[string]any{"displayName": "只改名字"}); rec.Code != http.StatusOK {
		t.Fatalf("plain displayName profile PATCH status = %d body=%s", rec.Code, rec.Body.String())
	}
	if rec := fx.trusted(http.MethodPatch, "/api/v1/friends/profile", map[string]any{"defaultCatId": "banban", "exposedCatIds": []string{"banban"}}); rec.Code != http.StatusOK {
		t.Fatalf("trusted profile PATCH status = %d body=%s", rec.Code, rec.Body.String())
	}
	if rec := fx.remote(http.MethodPatch, "/api/v1/friends/profile", map[string]any{"exposedCatIds": []string{"banban"}}); rec.Code != http.StatusOK {
		t.Fatalf("tunnel profile PATCH status = %d body=%s", rec.Code, rec.Body.String())
	}

	// Plain approve propose cannot forge a friend.send approval.
	for _, mutate := range []func(context.Context) context.Context{nil, WithTrustedDesktopBridge, relay.WithRemoteTunnel} {
		rec := fx.request(http.MethodPost, "/api/v1/approvals", map[string]any{
			"topicId": "topic-x", "kind": "action", "actionType": engine.FriendSendActionType,
			"title": "伪造", "summary": "伪造", "payload": map[string]any{},
		}, mutate)
		if rec.Code != http.StatusForbidden {
			t.Fatalf("propose friend.send status = %d body=%s", rec.Code, rec.Body.String())
		}
	}
}

func TestFriendApproval202LockDeliveredAndResolveGate(t *testing.T) {
	fx := newFriendPairFixture(t)
	workTopic := fx.createWorkTopic(t, "Q4 联调与周会安排")
	rec := fx.plain(http.MethodPost, "/api/v1/friends/send", map[string]any{
		"friend": "泽丰", "cat": "斑斑", "text": "  好的小糯！\r\n周四 20:00 见～  ",
		"topicId": workTopic.ID, "agentId": "banban",
	})
	if rec.Code != http.StatusAccepted {
		t.Fatalf("send status = %d body=%s", rec.Code, rec.Body.String())
	}
	var out map[string]any
	if err := json.Unmarshal(rec.Body.Bytes(), &out); err != nil {
		t.Fatalf("decode 202: %v", err)
	}
	if out["status"] != "pending_approval" || out["delivered"] != false || out["friendDeviceId"] != fx.friendID || out["topicId"] != workTopic.ID {
		t.Fatalf("unexpected 202 response: %v", out)
	}
	approvalID, _ := out["approvalId"].(string)
	ctx := context.Background()
	created, err := fx.stA.GetApproval(ctx, approvalID)
	if err != nil {
		t.Fatalf("get approval: %v", err)
	}
	if created.Kind != store.ApprovalKindAction || created.ActionType != engine.FriendSendActionType ||
		created.WakePolicy != store.ApprovalWakeOnReject || !created.AllowNote || created.Status != store.ApprovalPending {
		t.Fatalf("unexpected approval metadata: %+v", created)
	}
	if created.Title != "发送消息给「泽丰」" {
		t.Fatalf("approval title = %q", created.Title)
	}
	if !strings.Contains(created.Summary, "目标猫「斑斑」") || !strings.Contains(created.Summary, workTopic.Title) {
		t.Fatalf("approval summary = %q", created.Summary)
	}
	previewByLabel := map[string]string{}
	for _, row := range created.Preview {
		previewByLabel[row.Label] = row.Value
	}
	if previewByLabel["好友设备"] != shortFriendDeviceID(fx.friendID) || previewByLabel["目标猫"] != "斑斑" ||
		previewByLabel["来源话题"] != workTopic.Title || previewByLabel["待发原稿"] != "好的小糯！\n周四 20:00 见～" {
		t.Fatalf("unexpected approval preview: %+v", previewByLabel)
	}
	payload := decodeFriendSendPayload(t, created)
	if payload["friendDeviceId"] != fx.friendID || payload["friendAddedAt"] != fx.friendAddedAt ||
		payload["targetCat"] != "斑斑" || payload["text"] != "好的小糯！\n周四 20:00 见～" ||
		payload["topicId"] != workTopic.ID || payload["agentId"] != "banban" {
		t.Fatalf("unexpected locked payload: %v", payload)
	}
	threadID, _ := payload["threadId"].(string)
	if !friends.IsSafeIdentifier(threadID) {
		t.Fatalf("locked threadId invalid: %q", threadID)
	}

	// Plain HTTP cannot settle a friend.send approval.
	rec = fx.plain(http.MethodPost, "/api/v1/approvals/"+approvalID+"/resolve", map[string]any{"decision": "approve"})
	if rec.Code != http.StatusForbidden {
		t.Fatalf("plain resolve status = %d body=%s", rec.Code, rec.Body.String())
	}
	pending, _ := fx.stA.GetApproval(ctx, approvalID)
	if pending.Status != store.ApprovalPending {
		t.Fatalf("plain resolve mutated approval: %+v", pending)
	}

	// Trusted desktop bridge settles it and delivers the original normalized text.
	rec = fx.trusted(http.MethodPost, "/api/v1/approvals/"+approvalID+"/resolve", map[string]any{"decision": "approve", "decidedBy": "主人"})
	if rec.Code != http.StatusOK {
		t.Fatalf("trusted resolve status = %d body=%s", rec.Code, rec.Body.String())
	}
	var settled store.Approval
	if err := json.Unmarshal(rec.Body.Bytes(), &settled); err != nil {
		t.Fatalf("decode resolve response: %v", err)
	}
	if settled.Status != store.ApprovalApproved || settled.ExecStatus != store.ApprovalExecSucceeded ||
		friendTestDeliveryState(settled) != "delivered" || !strings.Contains(settled.ExecSummary, "已送达") {
		t.Fatalf("unexpected settled approval: %+v", settled)
	}
	msgs, err := fx.stA.ListMessages(ctx, workTopic.ID, 0)
	if err != nil {
		t.Fatalf("list A topic messages: %v", err)
	}
	foundOutbound := false
	for _, m := range msgs {
		if m.Channel == store.ChannelDM && strings.Contains(m.Content, "好的小糯！\n周四 20:00 见～") {
			foundOutbound = true
		}
	}
	if !foundOutbound {
		t.Fatalf("expected outbound DM trace with locked text, got %+v", msgs)
	}
	// Receiver B persisted the inbound friend message in its dedicated friend topic.
	deadline := time.Now().Add(3 * time.Second)
	delivered := false
	for time.Now().Before(deadline) && !delivered {
		tp, terr := fx.stB.GetTopicByExternalKey(ctx, store.FriendTopicExternalKey(fx.rmA.Identity().DeviceID()))
		if terr == nil && tp.ID != "" {
			if bMsgs, lerr := fx.stB.ListMessages(ctx, tp.ID, 0); lerr == nil {
				for _, m := range bMsgs {
					if strings.Contains(m.Content, "好的小糯！") {
						delivered = true
					}
				}
			}
		}
		if !delivered {
			time.Sleep(30 * time.Millisecond)
		}
	}
	if !delivered {
		t.Fatalf("friend B did not persist delivered message")
	}
}

func TestFriendApprovalRejectStopsOutbound(t *testing.T) {
	fx := newFriendPairFixture(t)
	workTopic := fx.createWorkTopic(t, "外发拒绝")
	approvalID, _ := fx.sendPending(t, map[string]any{
		"friend": "泽丰", "cat": "斑斑", "text": "不要发出去", "topicId": workTopic.ID, "agentId": "banban",
	})
	rec := fx.trusted(http.MethodPost, "/api/v1/approvals/"+approvalID+"/resolve", map[string]any{"decision": "reject", "reason": "改成周五再发"})
	if rec.Code != http.StatusOK {
		t.Fatalf("reject status = %d body=%s", rec.Code, rec.Body.String())
	}
	var settled store.Approval
	if err := json.Unmarshal(rec.Body.Bytes(), &settled); err != nil {
		t.Fatalf("decode reject response: %v", err)
	}
	if settled.Status != store.ApprovalRejected || settled.ExecStatus != store.ApprovalExecNone || settled.DecisionReason != "改成周五再发" {
		t.Fatalf("unexpected reject settlement: %+v", settled)
	}
	msgs, _ := fx.stA.ListMessages(context.Background(), workTopic.ID, 0)
	for _, m := range msgs {
		if m.Channel == store.ChannelDM {
			t.Fatalf("rejected approval must not send outbound trace: %+v", m)
		}
	}
	// Note-less rejection also settles cleanly with no delivery.
	approvalID2, _ := fx.sendPending(t, map[string]any{
		"friend": fx.friendID, "cat": "斑斑", "text": "无附言拒绝", "topicId": workTopic.ID, "agentId": "banban",
	})
	rec = fx.trusted(http.MethodPost, "/api/v1/approvals/"+approvalID2+"/resolve", map[string]any{"decision": "reject"})
	if rec.Code != http.StatusOK {
		t.Fatalf("note-less reject status = %d body=%s", rec.Code, rec.Body.String())
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &settled); err != nil || settled.Status != store.ApprovalRejected || settled.ExecStatus != store.ApprovalExecNone {
		t.Fatalf("unexpected note-less reject settlement: %+v err=%v", settled, err)
	}
}

func TestFriendApprovalDeliveryStateOfflineAndUnknown(t *testing.T) {
	t.Run("offline", func(t *testing.T) {
		fx := newFriendPairFixture(t)
		workTopic := fx.createWorkTopic(t, "离线送达")
		approvalID, _ := fx.sendPending(t, map[string]any{
			"friend": "泽丰", "cat": "斑斑", "text": "离线测试", "topicId": workTopic.ID, "agentId": "banban",
		})
		fx.rmB.Close()
		deadline := time.Now().Add(3 * time.Second)
		for time.Now().Before(deadline) && fx.hub.OnlineDeviceCount() > 1 {
			time.Sleep(25 * time.Millisecond)
		}
		rec := fx.trusted(http.MethodPost, "/api/v1/approvals/"+approvalID+"/resolve", map[string]any{"decision": "approve"})
		if rec.Code != http.StatusOK {
			t.Fatalf("resolve offline status = %d body=%s", rec.Code, rec.Body.String())
		}
		var settled store.Approval
		if err := json.Unmarshal(rec.Body.Bytes(), &settled); err != nil {
			t.Fatalf("decode offline resolve: %v", err)
		}
		if settled.ExecStatus != store.ApprovalExecFailed || friendTestDeliveryState(settled) != "offline" {
			t.Fatalf("offline delivery state mismatch: exec=%s result=%s", settled.ExecStatus, settled.ExecResultJSON)
		}
		if !strings.Contains(settled.ExecError, "未送达") && !strings.Contains(settled.ExecError, "online") {
			t.Fatalf("offline exec error = %q", settled.ExecError)
		}
	})

	t.Run("unknown", func(t *testing.T) {
		fx := newFriendPairFixture(t)
		ctx := context.Background()
		workTopic := fx.createWorkTopic(t, "送达未知")
		approvalID, _ := fx.sendPending(t, map[string]any{
			"friend": "泽丰", "cat": "斑斑", "text": "未知结果测试", "topicId": workTopic.ID, "agentId": "banban",
		})
		// The peer receives the full packet body, then the connection drops before
		// the ACK arrives; relay is offline. Outcome must be unknown, not offline.
		var receivedBody atomic.Bool
		fake := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			_, _ = io.Copy(io.Discard, r.Body)
			receivedBody.Store(true)
			if hj, ok := w.(http.Hijacker); ok {
				if conn, _, err := hj.Hijack(); err == nil {
					_ = conn.Close()
					return
				}
			}
			http.Error(w, "drop after body", http.StatusInternalServerError)
		}))
		defer fake.Close()
		addr := strings.TrimPrefix(fake.URL, "http://")
		on, zero := true, 0
		if _, err := fx.fmA.UpdateProfile(ctx, nil, nil, nil, &on, &zero, nil); err != nil {
			t.Fatalf("enable sender LAN: %v", err)
		}
		rec := fx.trusted(http.MethodPatch, "/api/v1/friends/"+fx.friendID, map[string]any{"manualLanAddrs": []string{addr}})
		if rec.Code != http.StatusOK {
			t.Fatalf("set manual lan status = %d body=%s", rec.Code, rec.Body.String())
		}
		fx.rmB.Close()
		deadline := time.Now().Add(3 * time.Second)
		for time.Now().Before(deadline) && fx.hub.OnlineDeviceCount() > 1 {
			time.Sleep(25 * time.Millisecond)
		}
		rec = fx.trusted(http.MethodPost, "/api/v1/approvals/"+approvalID+"/resolve", map[string]any{"decision": "approve"})
		if rec.Code != http.StatusOK {
			t.Fatalf("resolve unknown status = %d body=%s", rec.Code, rec.Body.String())
		}
		var settled store.Approval
		if err := json.Unmarshal(rec.Body.Bytes(), &settled); err != nil {
			t.Fatalf("decode unknown resolve: %v", err)
		}
		if !receivedBody.Load() {
			t.Fatalf("fake LAN peer never received packet body")
		}
		if settled.ExecStatus != store.ApprovalExecSucceeded || friendTestDeliveryState(settled) != "unknown" {
			t.Fatalf("unknown must not be ExecFailed and must save deliveryState unknown: exec=%s result=%s", settled.ExecStatus, settled.ExecResultJSON)
		}
		if strings.TrimSpace(settled.ExecSummary) == "" {
			t.Fatalf("unknown exec summary must not be empty")
		}
		msgs, _ := fx.stA.ListMessages(ctx, workTopic.ID, 0)
		receiptFound := false
		for _, m := range msgs {
			if m.SenderType == store.SenderSystem && strings.Contains(m.Content, settled.Title) {
				receiptFound = true
			}
			if m.Channel == store.ChannelDM && strings.Contains(m.Content, "未知结果测试") {
				t.Fatalf("unknown delivery must not record a delivered outbound trace: %+v", m)
			}
		}
		if !receiptFound {
			t.Fatalf("missing approval receipt in topic: %+v", msgs)
		}
	})

	t.Run("unknown after ack body truncated", func(t *testing.T) {
		fx := newFriendPairFixture(t)
		ctx := context.Background()
		workTopic := fx.createWorkTopic(t, "ACK 正文截断")
		approvalID, _ := fx.sendPending(t, map[string]any{
			"friend": "泽丰", "cat": "斑斑", "text": "ACK截断测试", "topicId": workTopic.ID, "agentId": "banban",
		})
		// The peer receives the full packet body and answers HTTP 200 headers, then
		// drops the connection mid-ACK body; relay is offline. Outcome must be
		// unknown so the engine neither steers nor wakes the proposing cat.
		var receivedBody atomic.Bool
		fake := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			_, _ = io.Copy(io.Discard, r.Body)
			receivedBody.Store(true)
			w.Header().Set("Content-Length", "128")
			w.WriteHeader(http.StatusOK)
			if fl, ok := w.(http.Flusher); ok {
				fl.Flush()
			}
			if hj, ok := w.(http.Hijacker); ok {
				if conn, buf, err := hj.Hijack(); err == nil {
					_, _ = buf.WriteString(`{"partial":`)
					_ = buf.Flush()
					_ = conn.Close()
					return
				}
			}
			http.Error(w, "drop mid ack", http.StatusInternalServerError)
		}))
		defer fake.Close()
		addr := strings.TrimPrefix(fake.URL, "http://")
		on, zero := true, 0
		if _, err := fx.fmA.UpdateProfile(ctx, nil, nil, nil, &on, &zero, nil); err != nil {
			t.Fatalf("enable sender LAN: %v", err)
		}
		rec := fx.trusted(http.MethodPatch, "/api/v1/friends/"+fx.friendID, map[string]any{"manualLanAddrs": []string{addr}})
		if rec.Code != http.StatusOK {
			t.Fatalf("set manual lan status = %d body=%s", rec.Code, rec.Body.String())
		}
		fx.rmB.Close()
		deadline := time.Now().Add(3 * time.Second)
		for time.Now().Before(deadline) && fx.hub.OnlineDeviceCount() > 1 {
			time.Sleep(25 * time.Millisecond)
		}
		rec = fx.trusted(http.MethodPost, "/api/v1/approvals/"+approvalID+"/resolve", map[string]any{"decision": "approve"})
		if rec.Code != http.StatusOK {
			t.Fatalf("resolve unknown status = %d body=%s", rec.Code, rec.Body.String())
		}
		var settled store.Approval
		if err := json.Unmarshal(rec.Body.Bytes(), &settled); err != nil {
			t.Fatalf("decode unknown resolve: %v", err)
		}
		if !receivedBody.Load() {
			t.Fatalf("fake LAN peer never received packet body")
		}
		if settled.ExecStatus != store.ApprovalExecSucceeded || friendTestDeliveryState(settled) != "unknown" {
			t.Fatalf("truncated ACK must settle as deliveryState unknown: exec=%s result=%s", settled.ExecStatus, settled.ExecResultJSON)
		}
		msgs, _ := fx.stA.ListMessages(ctx, workTopic.ID, 0)
		receiptFound := false
		for _, m := range msgs {
			if m.SenderType == store.SenderSystem && strings.Contains(m.Content, settled.Title) {
				receiptFound = true
			}
			if m.Channel == store.ChannelDM && strings.Contains(m.Content, "ACK截断测试") {
				t.Fatalf("unknown delivery must not record a delivered outbound trace: %+v", m)
			}
		}
		if !receiptFound {
			t.Fatalf("missing approval receipt in topic: %+v", msgs)
		}
	})

	t.Run("local pre-send failure", func(t *testing.T) {
		fx := newFriendPairFixture(t)
		ctx := context.Background()
		workTopic := fx.createWorkTopic(t, "发前本地拦截")
		approvalID, _ := fx.sendPending(t, map[string]any{
			"friend": "泽丰", "cat": "斑斑", "text": "发前拦截", "topicId": workTopic.ID, "agentId": "banban",
		})
		// Narrow the friend override to banban, then rotate the sender's global
		// exposed cats to yanyan so the intersection becomes empty before execute.
		rec := fx.trusted(http.MethodPatch, "/api/v1/friends/"+fx.friendID, map[string]any{"exposedCatIds": []string{"banban"}})
		if rec.Code != http.StatusOK {
			t.Fatalf("set friend exposed cat status = %d body=%s", rec.Code, rec.Body.String())
		}
		if _, err := fx.stA.CreateAgent(ctx, store.Agent{
			ID: "yanyan", Name: "砚砚", DisplayName: "砚砚", Adapter: "mock", Available: true,
		}); err != nil {
			t.Fatalf("create yanyan agent: %v", err)
		}
		defCat := "yanyan"
		exposed := []string{"yanyan"}
		if _, err := fx.fmA.UpdateProfile(ctx, nil, &defCat, &exposed, nil, nil, nil); err != nil {
			t.Fatalf("rotate exposed cats: %v", err)
		}
		settled := fx.resolveTrustedApproval(t, approvalID)
		if settled.ExecStatus != store.ApprovalExecFailed {
			t.Fatalf("local pre-send failure must settle as ExecFailed: %+v", settled)
		}
		if state := friendTestDeliveryState(settled); state == "unknown" || state == "delivered" {
			t.Fatalf("local pre-send failure misclassified as %q: %s", state, settled.ExecResultJSON)
		}
		if strings.TrimSpace(settled.ExecError) == "" {
			t.Fatalf("local pre-send failure must record ExecError: %+v", settled)
		}
	})
}

func TestFriendApprovalExecutionLocksTargets(t *testing.T) {
	t.Run("archived topic", func(t *testing.T) {
		fx := newFriendPairFixture(t)
		workTopic := fx.createWorkTopic(t, "归档话题")
		approvalID, _ := fx.sendPending(t, map[string]any{
			"friend": "泽丰", "cat": "斑斑", "text": "归档后不发", "topicId": workTopic.ID, "agentId": "banban",
		})
		tp, _ := fx.stA.GetTopic(context.Background(), workTopic.ID)
		tp.Archived = true
		if _, err := fx.stA.UpdateTopic(context.Background(), tp); err != nil {
			t.Fatalf("archive topic: %v", err)
		}
		settled := fx.resolveTrustedApproval(t, approvalID)
		if settled.ExecStatus != store.ApprovalExecFailed || !strings.Contains(settled.ExecError, "终止本次外发") {
			t.Fatalf("archived topic should terminate outbound: %+v", settled)
		}
	})

	t.Run("removed friend", func(t *testing.T) {
		fx := newFriendPairFixture(t)
		workTopic := fx.createWorkTopic(t, "删除好友")
		approvalID, _ := fx.sendPending(t, map[string]any{
			"friend": "泽丰", "cat": "斑斑", "text": "删好友后不发", "topicId": workTopic.ID, "agentId": "banban",
		})
		if _, err := fx.fmA.RemoveFriend(context.Background(), fx.friendID); err != nil {
			t.Fatalf("remove friend: %v", err)
		}
		settled := fx.resolveTrustedApproval(t, approvalID)
		if settled.ExecStatus != store.ApprovalExecFailed || !strings.Contains(settled.ExecError, "好友") {
			t.Fatalf("removed friend should terminate outbound: %+v", settled)
		}
	})

	t.Run("readded friend", func(t *testing.T) {
		fx := newFriendPairFixture(t)
		workTopic := fx.createWorkTopic(t, "重加好友")
		approvalID, _ := fx.sendPending(t, map[string]any{
			"friend": "泽丰", "cat": "斑斑", "text": "重加后不发", "topicId": workTopic.ID, "agentId": "banban",
		})
		time.Sleep(1100 * time.Millisecond)
		inv, err := fx.fmB.CreateInvite(context.Background())
		if err != nil {
			t.Fatalf("new invite: %v", err)
		}
		if _, _, err := fx.fmA.AddByInvite(context.Background(), inv.Code, ""); err != nil {
			t.Fatalf("re-add friend: %v", err)
		}
		f, _ := fx.fmA.GetFriend(fx.friendID)
		if f.AddedAt == fx.friendAddedAt {
			t.Fatalf("re-add should refresh addedAt: %q", f.AddedAt)
		}
		if f.ReplyPolicy != friends.ReplyPolicyAskBeforeSend {
			t.Fatalf("re-add must preserve local replyPolicy, got %q", f.ReplyPolicy)
		}
		settled := fx.resolveTrustedApproval(t, approvalID)
		if settled.ExecStatus != store.ApprovalExecFailed || !strings.Contains(settled.ExecError, "重新添加") {
			t.Fatalf("re-added friend should terminate outbound: %+v", settled)
		}
	})

	t.Run("target cat gone", func(t *testing.T) {
		fx := newFriendPairFixture(t)
		workTopic := fx.createWorkTopic(t, "目标猫失效")
		approvalID, _ := fx.sendPending(t, map[string]any{
			"friend": "泽丰", "cat": "斑斑", "text": "目标猫没了", "topicId": workTopic.ID, "agentId": "banban",
		})
		ctx := context.Background()
		if _, err := fx.stB.CreateAgent(ctx, store.Agent{
			ID: "yanyan", Name: "砚砚", DisplayName: "砚砚", Adapter: "mock", Available: true,
		}); err != nil {
			t.Fatalf("create B second cat: %v", err)
		}
		newDefault := "yanyan"
		newExposed := []string{"yanyan"}
		if _, err := fx.fmB.UpdateProfile(ctx, nil, &newDefault, &newExposed, nil, nil, nil); err != nil {
			t.Fatalf("update B profile: %v", err)
		}
		if _, err := fx.fmA.Probe(ctx, "泽丰"); err != nil {
			t.Fatalf("probe B: %v", err)
		}
		f, _ := fx.fmA.GetFriend(fx.friendID)
		if !friendCatExists(f, "砚砚") || friendCatExists(f, "斑斑") {
			t.Fatalf("probe should refresh friend cats to only 砚砚: %+v", f.Cats)
		}
		settled := fx.resolveTrustedApproval(t, approvalID)
		if settled.ExecStatus != store.ApprovalExecFailed || !strings.Contains(settled.ExecError, "目标猫") {
			t.Fatalf("missing target cat should terminate outbound: %+v", settled)
		}
	})

	t.Run("thread mismatch", func(t *testing.T) {
		fx := newFriendPairFixture(t)
		topic1 := fx.createWorkTopic(t, "原线程话题")
		topic2 := fx.createWorkTopic(t, "另一个话题")
		ctx := context.Background()
		setPolicy := func(policy string) {
			t.Helper()
			rec := fx.trusted(http.MethodPatch, "/api/v1/friends/"+fx.friendID, map[string]any{"replyPolicy": policy})
			if rec.Code != http.StatusOK {
				t.Fatalf("set policy %s status = %d body=%s", policy, rec.Code, rec.Body.String())
			}
		}
		// Seed a real thread route from topic1 by temporarily switching to auto.
		setPolicy("auto")
		rec := fx.plain(http.MethodPost, "/api/v1/friends/send", map[string]any{
			"friend": fx.friendID, "cat": "斑斑", "text": "seed thread", "topicId": topic1.ID, "agentId": "banban",
		})
		if rec.Code != http.StatusOK {
			t.Fatalf("auto seed send status = %d body=%s", rec.Code, rec.Body.String())
		}
		var sent friends.SendResult
		if err := json.Unmarshal(rec.Body.Bytes(), &sent); err != nil || !sent.Delivered || sent.ThreadID == "" {
			t.Fatalf("unexpected auto seed result: %+v err=%v", sent, err)
		}
		setPolicy("ask_before_send")

		// Entry resolution rejects an explicit thread bound to another source topic.
		if rec := fx.plain(http.MethodPost, "/api/v1/friends/send", map[string]any{
			"friend": fx.friendID, "cat": "斑斑", "text": "入口线程错配", "topicId": topic2.ID, "agentId": "banban", "threadId": sent.ThreadID,
		}); rec.Code != http.StatusBadRequest {
			t.Fatalf("mismatched source topic should be rejected at entry: %d body=%s", rec.Code, rec.Body.String())
		}

		// Create the approval on topic1, then re-bind its locked new thread to topic2
		// before execution; Execute must still reject the mismatch.
		approvalID, _ := fx.sendPending(t, map[string]any{
			"friend": fx.friendID, "cat": "斑斑", "text": "线程不符", "topicId": topic1.ID, "agentId": "banban",
		})
		created, _ := fx.stA.GetApproval(ctx, approvalID)
		payload := decodeFriendSendPayload(t, created)
		lockedThread, _ := payload["threadId"].(string)
		if !friends.IsSafeIdentifier(lockedThread) {
			t.Fatalf("approval must lock a threadId, got %v", payload["threadId"])
		}
		setPolicy("auto")
		rec = fx.plain(http.MethodPost, "/api/v1/friends/send", map[string]any{
			"friend": fx.friendID, "cat": "斑斑", "text": "rebind thread", "topicId": topic2.ID, "agentId": "banban", "threadId": lockedThread,
		})
		if rec.Code != http.StatusOK {
			t.Fatalf("rebind auto send status = %d body=%s", rec.Code, rec.Body.String())
		}
		setPolicy("ask_before_send")
		settled := fx.resolveTrustedApproval(t, approvalID)
		if settled.ExecStatus != store.ApprovalExecFailed || !strings.Contains(settled.ExecError, "线程") {
			t.Fatalf("thread mismatch should terminate outbound: %+v", settled)
		}
	})
}

func (fx *friendPairFixture) resolveTrustedApproval(t *testing.T, approvalID string) store.Approval {
	t.Helper()
	rec := fx.trusted(http.MethodPost, "/api/v1/approvals/"+approvalID+"/resolve", map[string]any{"decision": "approve"})
	if rec.Code != http.StatusOK {
		t.Fatalf("trusted resolve status = %d body=%s", rec.Code, rec.Body.String())
	}
	var settled store.Approval
	if err := json.Unmarshal(rec.Body.Bytes(), &settled); err != nil {
		t.Fatalf("decode resolve response: %v", err)
	}
	return settled
}

func TestFriendSendTopicValidationAndIndependentCliTopic(t *testing.T) {
	fx := newFriendPairFixture(t)
	ctx := context.Background()

	if rec := fx.plain(http.MethodPost, "/api/v1/friends/send", map[string]any{
		"friend": "泽丰", "text": "不存在话题", "topicId": "missing-topic", "agentId": "banban",
	}); rec.Code != http.StatusBadRequest {
		t.Fatalf("missing topic send status = %d body=%s", rec.Code, rec.Body.String())
	}
	archived := fx.createWorkTopic(t, "归档拒绝")
	archived.Archived = true
	if _, err := fx.stA.UpdateTopic(ctx, archived); err != nil {
		t.Fatalf("archive: %v", err)
	}
	if rec := fx.plain(http.MethodPost, "/api/v1/friends/send", map[string]any{
		"friend": "泽丰", "text": "归档话题", "topicId": archived.ID, "agentId": "banban",
	}); rec.Code != http.StatusBadRequest {
		t.Fatalf("archived topic send status = %d body=%s", rec.Code, rec.Body.String())
	}
	endless := fx.createWorkTopic(t, "无穷拒绝")
	endless.EndlessMode = true
	if _, err := fx.stA.UpdateTopic(ctx, endless); err != nil {
		t.Fatalf("set endless: %v", err)
	}
	if rec := fx.plain(http.MethodPost, "/api/v1/friends/send", map[string]any{
		"friend": "泽丰", "text": "无穷话题", "topicId": endless.ID, "agentId": "banban",
	}); rec.Code != http.StatusBadRequest {
		t.Fatalf("endless topic send status = %d body=%s", rec.Code, rec.Body.String())
	}

	// No source topic: reuse/create the dedicated friend topic instead of downgrading to direct send.
	approvalID, out := fx.sendPending(t, map[string]any{
		"friend": "泽丰", "text": "独立 CLI 调用", "agentId": "banban",
	})
	topicID, _ := out["topicId"].(string)
	tp, err := fx.stA.GetTopic(ctx, topicID)
	if err != nil || !store.IsFriendTopicExternalKey(tp.ExternalKey) || tp.ExternalKey != store.FriendTopicExternalKey(fx.friendID) {
		t.Fatalf("independent CLI should use dedicated friend topic, got topic=%+v err=%v", tp, err)
	}
	created, _ := fx.stA.GetApproval(ctx, approvalID)
	if payload := decodeFriendSendPayload(t, created); payload["topicId"] != tp.ID {
		t.Fatalf("approval payload topicId = %v, want %q", payload["topicId"], tp.ID)
	}
}

func TestFriendApprovalConcurrentResolveSendsOnce(t *testing.T) {
	fx := newFriendPairFixture(t)
	workTopic := fx.createWorkTopic(t, "并发审批")
	approvalID, _ := fx.sendPending(t, map[string]any{
		"friend": "泽丰", "cat": "斑斑", "text": "并发只发一次", "topicId": workTopic.ID, "agentId": "banban",
	})
	const workers = 8
	var wg sync.WaitGroup
	codes := make(chan int, workers)
	start := make(chan struct{})
	for i := 0; i < workers; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			<-start
			rec := fx.trusted(http.MethodPost, "/api/v1/approvals/"+approvalID+"/resolve", map[string]any{"decision": "approve"})
			codes <- rec.Code
		}()
	}
	close(start)
	wg.Wait()
	close(codes)
	for code := range codes {
		if code != http.StatusOK {
			t.Fatalf("concurrent resolve status = %d", code)
		}
	}
	ctx := context.Background()
	settled, err := fx.stA.GetApproval(ctx, approvalID)
	if err != nil {
		t.Fatalf("get approval: %v", err)
	}
	if settled.Status != store.ApprovalApproved || settled.ExecStatus != store.ApprovalExecSucceeded || friendTestDeliveryState(settled) != "delivered" {
		t.Fatalf("unexpected settled approval after concurrent resolve: %+v", settled)
	}
	msgs, err := fx.stA.ListMessages(ctx, workTopic.ID, 0)
	if err != nil {
		t.Fatalf("list messages: %v", err)
	}
	dmCount := 0
	for _, m := range msgs {
		if m.Channel == store.ChannelDM && strings.Contains(m.Content, "并发只发一次") {
			dmCount++
		}
	}
	if dmCount != 1 {
		t.Fatalf("concurrent approvals must execute once, outbound DM count=%d", dmCount)
	}
}
