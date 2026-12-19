package server

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/engine"
	"github.com/meow-club/clowder-ai-air/internal/friends"
	"github.com/meow-club/clowder-ai-air/internal/relay"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

func setupFriendsTestServer(t *testing.T, relayURL, hostName string) (*Server, *store.Store, *relay.Manager, *friends.Manager) {
	t.Helper()
	dir := t.TempDir()
	srv, st := newTestSecurityServer(t)

	// Ensure a callable mock cat exists.
	_, err := st.CreateAgent(context.Background(), store.Agent{
		ID:          "banban",
		Name:        "斑斑",
		DisplayName: "斑斑",
		Color:       "#3186FF",
		Adapter:     "mock",
		Available:   true,
	})
	if err != nil {
		if _, gerr := st.GetAgent(context.Background(), "banban"); gerr != nil {
			t.Fatalf("create mock agent: %v", err)
		}
	}

	rm, err := relay.NewManager(filepath.Join(dir, "relay.json"), srv.Handler(), "test-1.0")
	if err != nil {
		t.Fatalf("new relay: %v", err)
	}
	disabled := false
	urlCopy := relayURL
	nameCopy := hostName
	if _, err := rm.UpdateConfig(&disabled, &urlCopy, nil, &nameCopy); err != nil {
		t.Fatalf("config relay: %v", err)
	}
	srv.SetRelayManager(rm)

	fm, err := friends.NewManager(filepath.Join(dir, "friends.json"), rm, st.ListAgents)
	if err != nil {
		t.Fatalf("new friends: %v", err)
	}
	lanOff := false
	portZero := 0
	if _, err := fm.UpdateProfile(context.Background(), &hostName, nil, nil, &lanOff, &portZero, nil); err != nil {
		t.Fatalf("profile: %v", err)
	}
	srv.SetFriendsManager(fm)
	fm.Start()
	t.Cleanup(func() {
		fm.Close()
		rm.Close()
		_ = srv.Close()
	})
	return srv, st, rm, fm
}

func TestFriendsHTTPFlowTopicRoutingAndOfflineSync(t *testing.T) {
	hub := relay.NewHub("", nil, "test-1.0")
	hubSrv := httptest.NewServer(hub.Handler())
	defer hubSrv.Close()

	srvA, stA, rmA, _ := setupFriendsTestServer(t, hubSrv.URL, "政东")
	srvB, stB, rmB, _ := setupFriendsTestServer(t, hubSrv.URL, "泽丰")

	// 1) B creates invite via HTTP API.
	recInv := httptest.NewRecorder()
	srvB.Handler().ServeHTTP(recInv, httptest.NewRequest(http.MethodPost, "/api/v1/friends/invite", strings.NewReader("{}")))
	if recInv.Code != http.StatusOK {
		t.Fatalf("invite failed: %d %s", recInv.Code, recInv.Body.String())
	}
	var inv friends.ActiveInvite
	if err := json.Unmarshal(recInv.Body.Bytes(), &inv); err != nil || inv.Code == "" {
		t.Fatalf("decode invite: %v body=%s", err, recInv.Body.String())
	}

	// Wait for B's on-demand relay connection.
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) && !rmB.Status().Connected {
		time.Sleep(20 * time.Millisecond)
	}

	// 2) A adds B via HTTP API.
	addBody, _ := json.Marshal(map[string]string{"code": inv.Code})
	recAdd := httptest.NewRecorder()
	srvA.Handler().ServeHTTP(recAdd, httptest.NewRequest(http.MethodPost, "/api/v1/friends/add", bytes.NewReader(addBody)))
	if recAdd.Code != http.StatusOK {
		t.Fatalf("add friend failed: %d %s", recAdd.Code, recAdd.Body.String())
	}
	for time.Now().Before(deadline) && !rmA.Status().Connected {
		time.Sleep(20 * time.Millisecond)
	}

	// 3) Create a work topic on A and send a cross-machine message to B.
	workTopic, err := stA.CreateTopic(context.Background(), store.Topic{Title: "架构讨论"}, nil)
	if err != nil {
		t.Fatalf("create work topic: %v", err)
	}
	sendBody, _ := json.Marshal(map[string]string{
		"friend":  "泽丰",
		"text":    "你好，帮看下内网端口设计",
		"topicId": workTopic.ID,
		"agentId": "banban",
	})
	recSend := httptest.NewRecorder()
	srvA.Handler().ServeHTTP(recSend, httptest.NewRequest(http.MethodPost, "/api/v1/friends/send", bytes.NewReader(sendBody)))
	if recSend.Code != http.StatusOK {
		t.Fatalf("send failed: %d %s", recSend.Code, recSend.Body.String())
	}
	var sendRes friends.SendResult
	if err := json.Unmarshal(recSend.Body.Bytes(), &sendRes); err != nil || !sendRes.Delivered {
		t.Fatalf("unexpected send result: %+v err=%v", sendRes, err)
	}

	// Verify A's work topic recorded a collapsible DM trace.
	msgsA, err := stA.ListMessages(context.Background(), workTopic.ID, 0)
	if err != nil || len(msgsA) == 0 || msgsA[0].Channel != store.ChannelDM {
		t.Fatalf("expected outbound DM trace in A work topic, got %+v err=%v", msgsA, err)
	}

	// Verify B auto-created a dedicated friend topic for A.
	friendTopicB, err := stB.GetTopicByExternalKey(context.Background(), store.FriendTopicExternalKey(rmA.Identity().DeviceID()))
	if err != nil || friendTopicB.ID == "" {
		t.Fatalf("expected dedicated friend topic on B, err=%v", err)
	}
	msgsB, err := stB.ListMessages(context.Background(), friendTopicB.ID, 0)
	if err != nil || len(msgsB) == 0 || msgsB[0].EventMeta == nil || msgsB[0].EventMeta.EventType != engine.FriendEventType {
		t.Fatalf("expected friend_message event in B friend topic, got %+v err=%v", msgsB, err)
	}

	// 4) Take B offline -> A gets synchronous 409 with offline=true.
	rmB.Close()
	offDeadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(offDeadline) && hub.OnlineDeviceCount() > 1 {
		time.Sleep(25 * time.Millisecond)
	}
	recOff := httptest.NewRecorder()
	srvA.Handler().ServeHTTP(recOff, httptest.NewRequest(http.MethodPost, "/api/v1/friends/send", bytes.NewReader(sendBody)))
	if recOff.Code != http.StatusConflict {
		t.Fatalf("expected 409 offline conflict, got %d %s", recOff.Code, recOff.Body.String())
	}
	var offRes friends.SendResult
	if err := json.Unmarshal(recOff.Body.Bytes(), &offRes); err != nil || !offRes.Offline || offRes.Delivered {
		t.Fatalf("expected offline SendResult, got %+v err=%v", offRes, err)
	}
}

func TestFriendsWorkReplyWakesOriginatingCat(t *testing.T) {
	hub := relay.NewHub("", nil, "test-1.0")
	hubSrv := httptest.NewServer(hub.Handler())
	defer hubSrv.Close()

	_, stA, rmA, fmA := setupFriendsTestServer(t, hubSrv.URL, "政东")
	_, _, rmB, fmB := setupFriendsTestServer(t, hubSrv.URL, "泽丰")
	ctx := context.Background()

	origin, err := stA.CreateAgent(ctx, store.Agent{
		ID:          "origin",
		Name:        "砚砚",
		DisplayName: "砚砚",
		Adapter:     "mock",
		Available:   true,
	})
	if err != nil {
		t.Fatalf("create origin agent: %v", err)
	}
	defCat := "banban"
	if _, err := fmA.UpdateProfile(ctx, nil, &defCat, nil, nil, nil, nil); err != nil {
		t.Fatalf("set default cat: %v", err)
	}

	inv, err := fmB.CreateInvite(ctx)
	if err != nil {
		t.Fatal(err)
	}
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) && !rmB.Status().Connected {
		time.Sleep(20 * time.Millisecond)
	}
	if _, _, err := fmA.AddByInvite(ctx, inv.Code, ""); err != nil {
		t.Fatal(err)
	}
	for time.Now().Before(deadline) && !rmA.Status().Connected {
		time.Sleep(20 * time.Millisecond)
	}

	workTopic, err := stA.CreateTopic(ctx, store.Topic{Title: "架构对齐"}, nil)
	if err != nil {
		t.Fatal(err)
	}
	out, err := fmA.SendMessage(ctx, friends.SendRequest{
		FriendQuery:  "泽丰",
		LocalTopicID: workTopic.ID,
		LocalAgentID: origin.ID,
		LocalCatName: origin.DisplayName,
		Text:         "帮忙核对一下",
	})
	if err != nil || !out.Delivered {
		t.Fatalf("send failed: out=%+v err=%v", out, err)
	}
	if _, err := fmB.SendMessage(ctx, friends.SendRequest{
		FriendQuery: "政东",
		ThreadID:    out.ThreadID,
		Text:        "已核对完成",
	}); err != nil {
		t.Fatalf("reply failed: %v", err)
	}

	msgs, err := stA.ListMessages(ctx, workTopic.ID, 0)
	if err != nil || len(msgs) == 0 {
		t.Fatalf("expected reply in originating work topic, got %+v err=%v", msgs, err)
	}
	if msgs[0].RecipientAgentID != origin.ID || msgs[0].Channel != store.ChannelDM {
		t.Fatalf("expected reply delivered to origin cat %q on dm channel, got recipient=%q channel=%s", origin.ID, msgs[0].RecipientAgentID, msgs[0].Channel)
	}
}
