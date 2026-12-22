package server

import (
	"bytes"
	"context"
	"encoding/json"
	"net"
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
	t.Parallel()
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
	// New friends default to ask_before_send; switch to auto through the trusted owner channel.
	policyBody, _ := json.Marshal(map[string]any{"replyPolicy": "auto"})
	policyReq := httptest.NewRequest(http.MethodPatch, "/api/v1/friends/"+rmB.Identity().DeviceID(), bytes.NewReader(policyBody))
	policyReq = policyReq.WithContext(WithTrustedDesktopBridge(policyReq.Context()))
	recPolicy := httptest.NewRecorder()
	srvA.Handler().ServeHTTP(recPolicy, policyReq)
	if recPolicy.Code != http.StatusOK {
		t.Fatalf("set auto policy failed: %d %s", recPolicy.Code, recPolicy.Body.String())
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
	t.Parallel()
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
	exposedCats := []string{"banban", "origin"}
	if _, err := fmA.UpdateProfile(ctx, nil, &defCat, &exposedCats, nil, nil, nil); err != nil {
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

func TestFriendsPatchProfileRejectsReservedAndOccupiedLANPorts(t *testing.T) {
	t.Parallel()
	srv, _, _, fm := setupFriendsTestServer(t, "", "政东")

	// Simulate reserved main HTTP port and an unrelated occupied port.
	mainLn, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("listen main: %v", err)
	}
	defer mainLn.Close()
	mainPort := mainLn.Addr().(*net.TCPAddr).Port

	otherLn, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("listen other: %v", err)
	}
	defer otherLn.Close()
	otherPort := otherLn.Addr().(*net.TCPAddr).Port

	srv.SetReservedPorts(mainPort)

	patchProfile := func(payload map[string]any) *httptest.ResponseRecorder {
		body, _ := json.Marshal(payload)
		rec := httptest.NewRecorder()
		srv.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodPatch, "/api/v1/friends/profile", bytes.NewReader(body)))
		return rec
	}

	// Enable LAN on auto port 0 first.
	recInit := patchProfile(map[string]any{"lanEnabled": true, "lanPort": 0})
	if recInit.Code != http.StatusOK {
		t.Fatalf("init lan profile failed: %d %s", recInit.Code, recInit.Body.String())
	}
	var snapInit friends.SnapshotView
	if err := json.Unmarshal(recInit.Body.Bytes(), &snapInit); err != nil || !snapInit.LANListening || snapInit.EffectivePort <= 0 {
		t.Fatalf("unexpected init snapshot: %+v err=%v", snapInit, err)
	}

	// 1) Setting lanPort to reserved main port returns 400 and leaves active listener intact.
	recMain := patchProfile(map[string]any{"lanPort": mainPort})
	if recMain.Code != http.StatusBadRequest {
		t.Fatalf("expected 400 for reserved main port %d, got %d %s", mainPort, recMain.Code, recMain.Body.String())
	}
	if !strings.Contains(recMain.Body.String(), "主服务端口冲突") {
		t.Fatalf("expected clear conflict message, got %s", recMain.Body.String())
	}
	snapAfterMain := fm.Snapshot(context.Background())
	if snapAfterMain.Profile.LANPort != 0 || !snapAfterMain.LANListening || snapAfterMain.EffectivePort != snapInit.EffectivePort {
		t.Fatalf("expected state unchanged after main port conflict: %+v", snapAfterMain)
	}

	// 2) Setting lanPort to another occupied port returns 400 and keeps previous listener running.
	recOther := patchProfile(map[string]any{"lanPort": otherPort})
	if recOther.Code != http.StatusBadRequest {
		t.Fatalf("expected 400 for occupied port %d, got %d %s", otherPort, recOther.Code, recOther.Body.String())
	}
	snapAfterOther := fm.Snapshot(context.Background())
	if snapAfterOther.Profile.LANPort != 0 || !snapAfterOther.LANListening || snapAfterOther.EffectivePort != snapInit.EffectivePort {
		t.Fatalf("expected state unchanged after occupied port rejection: %+v", snapAfterOther)
	}

	// 3) Setting lanPort to a valid free port returns 200 and binds that port.
	freeLn, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("probe free port: %v", err)
	}
	freePort := freeLn.Addr().(*net.TCPAddr).Port
	_ = freeLn.Close()

	recFree := patchProfile(map[string]any{"lanPort": freePort})
	if recFree.Code != http.StatusOK {
		t.Fatalf("expected 200 for free port %d, got %d %s", freePort, recFree.Code, recFree.Body.String())
	}
	var snapFree friends.SnapshotView
	if err := json.Unmarshal(recFree.Body.Bytes(), &snapFree); err != nil || snapFree.Profile.LANPort != freePort || snapFree.EffectivePort != freePort || !snapFree.LANListening {
		t.Fatalf("unexpected snapshot after setting free port %d: %+v err=%v", freePort, snapFree, err)
	}

	// 4) Switching back to 0 (auto-assign) succeeds cleanly.
	recZero := patchProfile(map[string]any{"lanPort": 0})
	if recZero.Code != http.StatusOK {
		t.Fatalf("expected 200 for auto port 0, got %d %s", recZero.Code, recZero.Body.String())
	}
}
