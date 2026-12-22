package server

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/engine"
	"github.com/meow-club/clowder-ai-air/internal/friends"
	"github.com/meow-club/clowder-ai-air/internal/relay"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

func TestFriendSendApproval(t *testing.T) {
	ctx := context.Background()
	hub := relay.NewHub("", nil, "test-1.0")
	hs := httptest.NewServer(hub.Handler())
	defer hs.Close()
	srv, st, _, fm := setupFriendsTestServer(t, hs.URL, "A")
	_, peerStore, rm, peer := setupFriendsTestServer(t, hs.URL, "B")
	inv, err := peer.CreateInvite(ctx)
	if err != nil {
		t.Fatal(err)
	}
	for deadline := time.Now().Add(5 * time.Second); !rm.Status().Connected && time.Now().Before(deadline); {
		time.Sleep(20 * time.Millisecond)
	}
	if _, _, err = fm.AddByInvite(ctx, inv.Code, ""); err != nil {
		t.Fatal(err)
	}
	id := rm.Identity().DeviceID()
	post := func(path string, body any, status int) []byte {
		t.Helper()
		raw, err := json.Marshal(body)
		if err != nil {
			t.Fatal(err)
		}
		rr := httptest.NewRecorder()
		srv.Handler().ServeHTTP(rr, httptest.NewRequest("POST", "/api/v1/"+path, bytes.NewReader(raw)))
		if rr.Code != status {
			t.Fatalf("%s: %d %s", path, rr.Code, rr.Body.String())
		}
		return rr.Body.Bytes()
	}
	send := func(topic string) store.Approval {
		t.Helper()
		raw := post("friends/send", map[string]string{"friend": id, "text": "hello", "topicId": topic}, 202)
		var pending struct {
			Status, ApprovalID string
			Delivered          *bool
		}
		if json.Unmarshal(raw, &pending) != nil || pending.Status != "pending_approval" || pending.Delivered == nil || *pending.Delivered {
			t.Fatalf("bad response %s", raw)
		}
		a, err := st.GetApproval(ctx, pending.ApprovalID)
		if err != nil {
			t.Fatal(err)
		}
		return a
	}
	approve := func(a store.Approval, want store.ApprovalExecStatus) {
		t.Helper()
		got, err := srv.engine.ResolveApproval(ctx, engine.ResolveApprovalInput{ApprovalID: a.ID, Decision: "approve"})
		if err != nil || got.ExecStatus != want {
			t.Fatalf("approval: %v %s %s", err, got.ExecStatus, got.ExecError)
		}
	}
	countDM := func(topic string) int {
		msgs, err := st.ListMessages(ctx, topic, 0)
		if err != nil {
			t.Fatal(err)
		}
		n := 0
		for _, m := range msgs {
			if m.Channel == store.ChannelDM {
				n++
			}
		}
		return n
	}
	a := send("")
	tp, err := st.GetTopic(ctx, a.TopicID)
	if err != nil || tp.ExternalKey != store.FriendTopicExternalKey(id) || countDM(tp.ID) != 0 {
		t.Fatalf("pending: %v %+v", err, tp)
	}
	if topics, err := peerStore.ListTopics(ctx); err != nil || len(topics) > 0 {
		t.Fatalf("premature delivery: %v %+v", err, topics)
	}
	text := "first\nsecond"
	payload := friendSendPayload{FriendDeviceID: id, Text: text, TargetCat: "banban"}
	request := map[string]any{"topicId": tp.ID, "actionType": "friend.send", "kind": "decision", "title": "fake", "summary": "fake", "actionLabel": "fake", "wakePolicy": "always", "options": []store.ApprovalOption{{Label: "fake"}}, "preview": []store.ApprovalPreviewRow{{Value: "fake"}}, "payload": payload}
	var card store.Approval
	if err = json.Unmarshal(post("approvals", request, 201), &card); err != nil {
		t.Fatal(err)
	}
	if card.Kind != store.ApprovalKindAction || card.WakePolicy != store.ApprovalWakeOnReject || len(card.Options) != 0 || strings.Contains(card.Title+card.Summary+card.ActionLabel, "fake") || len(card.Preview) != 3 || !strings.Contains(card.Preview[0].Value, id) || card.Preview[1].Value != "banban" || card.Preview[2].Value != text || !card.Preview[2].Mono {
		t.Fatalf("forged preview: %+v", card)
	}
	payload.Text = strings.Repeat("猫", 2001)
	request["payload"] = payload
	post("approvals", request, 400)
	payload.Text = text
	payload.FriendDeviceID = id[:8]
	request["payload"] = payload
	post("approvals", request, 400)
	approve(a, store.ApprovalExecSucceeded)
	if countDM(tp.ID) != 1 {
		t.Fatal("missing outbound record")
	}
	for _, deleted := range []bool{false, true} {
		work, err := st.CreateTopic(ctx, store.Topic{Title: "work"}, nil)
		if err != nil {
			t.Fatal(err)
		}
		pending := send(work.ID)
		if deleted {
			err = st.DeleteTopic(ctx, work.ID)
		} else {
			work.Archived = true
			_, err = st.UpdateTopic(ctx, work)
		}
		if err != nil {
			t.Fatal(err)
		}
		if _, _, err = (friendSendHandler{srv}).Execute(ctx, pending); err == nil {
			t.Fatal("sent from inactive topic")
		}
	}
	rm.Close()
	for deadline := time.Now().Add(3 * time.Second); hub.OnlineDeviceCount() > 1 && time.Now().Before(deadline); {
		time.Sleep(25 * time.Millisecond)
	}
	approve(card, store.ApprovalExecFailed)
	if countDM(tp.ID) != 1 {
		t.Fatal("failed send wrote DM")
	}
	if _, err = fm.RemoveFriend(ctx, id); err != nil {
		t.Fatal(err)
	}
	if _, _, err = (friendSendHandler{srv}).Execute(ctx, a); !errors.Is(err, friends.ErrFriendNotFound) {
		t.Fatalf("removed recipient: %v", err)
	}
}
