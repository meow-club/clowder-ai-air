package friends

import (
	"context"
	"errors"
	"net"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"sync"
	"testing"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/relay"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

func setupTestHost(t *testing.T, relayURL string, hostName string, lanEnabled bool, cats []store.Agent) (*relay.Manager, *Manager) {
	t.Helper()
	dir := t.TempDir()
	rm, err := relay.NewManager(filepath.Join(dir, "relay.json"), http.NotFoundHandler(), "test-1.0")
	if err != nil {
		t.Fatalf("new relay manager: %v", err)
	}
	// Configure relay URL with phone remote disabled to verify demand-driven peer relay.
	disabled := false
	urlCopy := relayURL
	nameCopy := hostName
	if _, err := rm.UpdateConfig(&disabled, &urlCopy, nil, &nameCopy); err != nil {
		t.Fatalf("configure relay: %v", err)
	}

	fm, err := NewManager(filepath.Join(dir, "friends.json"), rm, func(ctx context.Context) ([]store.Agent, error) {
		return cats, nil
	})
	if err != nil {
		t.Fatalf("new friends manager: %v", err)
	}
	portZero := 0
	if _, err := fm.UpdateProfile(context.Background(), &hostName, nil, nil, &lanEnabled, &portZero, nil); err != nil {
		t.Fatalf("update profile: %v", err)
	}
	fm.Start()
	t.Cleanup(func() {
		fm.Close()
		rm.Close()
	})
	return rm, fm
}

func waitConnected(t *testing.T, rm *relay.Manager) {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		if rm.Status().Connected {
			return
		}
		time.Sleep(25 * time.Millisecond)
	}
	t.Fatalf("relay did not connect: %+v", rm.Status())
}

func TestFriendsEndToEndRelayLANOfflineRevocationAndHops(t *testing.T) {
	hub := relay.NewHub("", nil, "test-1.0")
	hubSrv := httptest.NewServer(hub.Handler())
	defer hubSrv.Close()

	catsA := []store.Agent{
		{ID: "banban", Name: "斑斑", DisplayName: "斑斑", Color: "#3186FF", Available: true},
		{ID: "yanyan", Name: "砚砚", DisplayName: "砚砚", Color: "#171715", Available: true},
	}
	catsB := []store.Agent{
		{ID: "zf-banban", Name: "斑斑", DisplayName: "斑斑", Color: "#3186FF", Available: true},
		{ID: "zf-yanyan", Name: "砚砚", DisplayName: "砚砚", Color: "#171715", Available: true},
	}

	rmA, fmA := setupTestHost(t, hubSrv.URL, "政东", false, catsA)
	rmB, fmB := setupTestHost(t, hubSrv.URL, "泽丰", false, catsB)

	// Expose both cats on B.
	exposeB := []string{"zf-banban", "zf-yanyan"}
	if _, err := fmB.UpdateProfile(context.Background(), nil, nil, &exposeB, nil, nil, nil); err != nil {
		t.Fatalf("expose B cats: %v", err)
	}

	ctx := context.Background()
	var mu sync.Mutex
	var receivedB []IncomingMessage
	var receivedA []IncomingMessage

	fmB.SetIncomingHandler(func(ctx context.Context, msg IncomingMessage) (IncomingResult, error) {
		mu.Lock()
		receivedB = append(receivedB, msg)
		mu.Unlock()
		return IncomingResult{LocalTopicID: "topic-b-friend", LocalAgentID: msg.TargetCatID, TargetCat: msg.TargetCatName}, nil
	})
	fmA.SetIncomingHandler(func(ctx context.Context, msg IncomingMessage) (IncomingResult, error) {
		mu.Lock()
		receivedA = append(receivedA, msg)
		mu.Unlock()
		return IncomingResult{LocalTopicID: "topic-a-work", LocalAgentID: msg.TargetCatID, TargetCat: msg.TargetCatName}, nil
	})

	// 1) B generates one-time invite code (auto-connects relay on demand), A adds B over blind relay.
	inv, err := fmB.CreateInvite(ctx)
	if err != nil {
		t.Fatalf("create invite: %v", err)
	}
	waitConnected(t, rmB)

	fv, via, err := fmA.AddByInvite(ctx, inv.Code, "")
	if err != nil {
		t.Fatalf("add by invite: %v", err)
	}
	if via != ViaRelay {
		t.Fatalf("expected ViaRelay when LAN disabled, got %s", via)
	}
	if fv.Name != "泽丰" || len(fv.Cats) != 2 {
		t.Fatalf("unexpected added friend view: %+v", fv)
	}
	waitConnected(t, rmA)

	// One-time invite code cannot be reused.
	if _, _, err := fmA.AddByInvite(ctx, inv.Code, ""); err == nil {
		t.Fatalf("expected reused invite code to fail")
	}

	// 2) A sends message to B's named cat "砚砚" from work topic -> lands on B, B replies -> matches A's work topic thread.
	resA, err := fmA.SendMessage(ctx, SendRequest{
		FriendQuery:  "泽丰",
		TargetCat:    "砚砚",
		Text:         "PR #50 热区宽度是多少？",
		LocalTopicID: "topic-a-work",
		LocalAgentID: "banban",
		LocalCatName: "斑斑",
	})
	if err != nil {
		t.Fatalf("A->B send failed: %v", err)
	}
	if !resA.Delivered || resA.Via != ViaRelay || resA.TargetCat != "砚砚" {
		t.Fatalf("unexpected send result: %+v", resA)
	}

	mu.Lock()
	if len(receivedB) != 1 || receivedB[0].TargetCatID != "zf-yanyan" || receivedB[0].Text != "PR #50 热区宽度是多少？" {
		mu.Unlock()
		t.Fatalf("unexpected receivedB: %+v", receivedB)
	}
	threadID := receivedB[0].ThreadID
	mu.Unlock()

	// B replies on same thread -> should match A's originating work topic route.
	resB, err := fmB.SendMessage(ctx, SendRequest{
		FriendQuery:  "政东",
		Text:         "22px 透明热区。",
		ThreadID:     threadID,
		LocalTopicID: "topic-b-friend",
		LocalAgentID: "zf-yanyan",
		LocalCatName: "砚砚",
	})
	if err != nil {
		t.Fatalf("B->A reply failed: %v", err)
	}
	if !resB.Delivered {
		t.Fatalf("expected B->A delivered")
	}
	mu.Lock()
	if len(receivedA) != 1 || receivedA[0].MatchedRoute == nil || receivedA[0].MatchedRoute.LocalTopicID != "topic-a-work" {
		mu.Unlock()
		t.Fatalf("expected reply routed back to topic-a-work, got %+v", receivedA)
	}
	mu.Unlock()

	// 3) Enable LAN direct listener on both A and B and point A's manual LAN address at B's loopback port -> must prefer LAN.
	lanOn := true
	portZero := 0
	if _, err := fmA.UpdateProfile(ctx, nil, nil, nil, &lanOn, &portZero, nil); err != nil {
		t.Fatalf("enable LAN on A failed: %v", err)
	}
	snapB, err := fmB.UpdateProfile(ctx, nil, nil, nil, &lanOn, &portZero, nil)
	if err != nil || !snapB.LANListening || snapB.EffectivePort <= 0 {
		t.Fatalf("enable LAN on B failed: snap=%+v err=%v", snapB, err)
	}
	manualLAN := []string{filepath.ToSlash("127.0.0.1:" + itoa(snapB.EffectivePort))}
	if _, err := fmA.UpdateFriend(ctx, rmB.Identity().DeviceID(), nil, &manualLAN); err != nil {
		t.Fatalf("update manual lan addr: %v", err)
	}

	probed, err := fmA.Probe(ctx, "泽丰")
	if err != nil {
		t.Fatalf("probe over LAN failed: %v", err)
	}
	if probed.Status != ViaLAN {
		t.Fatalf("expected ViaLAN when LAN reachable, got %s", probed.Status)
	}

	resLAN, err := fmA.SendMessage(ctx, SendRequest{
		FriendQuery: "泽丰",
		Text:        "走内网测试",
	})
	if err != nil || resLAN.Via != ViaLAN {
		t.Fatalf("expected message via LAN, res=%+v err=%v", resLAN, err)
	}

	// 4) Close B's LAN listener -> automatic fallback to relay.
	lanOff := false
	if _, err := fmB.UpdateProfile(ctx, nil, nil, nil, &lanOff, nil, nil); err != nil {
		t.Fatalf("disable LAN on B: %v", err)
	}
	resFallback, err := fmA.SendMessage(ctx, SendRequest{
		FriendQuery: "泽丰",
		Text:        "内网关闭后切中继",
	})
	if err != nil || resFallback.Via != ViaRelay {
		t.Fatalf("expected fallback to ViaRelay, res=%+v err=%v", resFallback, err)
	}

	// 5) Enforce MaxFriendHops anti-loop fuse.
	if _, err := fmA.SendMessage(ctx, SendRequest{
		FriendQuery: "泽丰",
		Text:        "overflow hop",
		Hop:         MaxFriendHops + 1,
	}); !errors.Is(err, ErrHopLimitReached) {
		t.Fatalf("expected ErrHopLimitReached, got %v", err)
	}

	// 6) Disconnect B completely -> synchronous ErrFriendOffline.
	rmB.Close()
	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		if hub.OnlineDeviceCount() == 1 {
			break
		}
		time.Sleep(25 * time.Millisecond)
	}
	resOff, err := fmA.SendMessage(ctx, SendRequest{
		FriendQuery: "泽丰",
		Text:        "对方离线测试",
	})
	if !errors.Is(err, ErrFriendOffline) || !resOff.Offline || resOff.Delivered {
		t.Fatalf("expected synchronous ErrFriendOffline, res=%+v err=%v", resOff, err)
	}

	// 7) Remove A on B -> when B comes back, A's packets must be rejected.
	if _, err := fmB.RemoveFriend(ctx, rmA.Identity().DeviceID()); err != nil {
		t.Fatalf("remove friend on B: %v", err)
	}
	if _, err := fmB.UpdateProfile(ctx, nil, nil, nil, &lanOn, &portZero, nil); err != nil {
		t.Fatalf("re-enable LAN on B: %v", err)
	}
	snapB2 := fmB.Snapshot(ctx)
	manualLAN2 := []string{"127.0.0.1:" + itoa(snapB2.EffectivePort)}
	_, _ = fmA.UpdateFriend(ctx, rmB.Identity().DeviceID(), nil, &manualLAN2)
	if _, err := fmA.SendMessage(ctx, SendRequest{
		FriendQuery: "泽丰",
		Text:        "被删后不应通过",
	}); err == nil {
		t.Fatalf("expected packet from removed friend to be rejected")
	}
}

func itoa(n int) string {
	if n == 0 {
		return "0"
	}
	var digits []byte
	for n > 0 {
		digits = append([]byte{byte('0' + n%10)}, digits...)
		n /= 10
	}
	return string(digits)
}

func TestFriendsDeliveryHardeningDedupLANPolicyAndHandoverPort(t *testing.T) {
	hub := relay.NewHub("", nil, "test-1.0")
	hubSrv := httptest.NewServer(hub.Handler())
	defer hubSrv.Close()

	_, fmA := setupTestHost(t, hubSrv.URL, "A", true, nil)
	rmB, fmB := setupTestHost(t, hubSrv.URL, "B", false, nil)
	ctx := context.Background()

	inv, err := fmB.CreateInvite(ctx)
	if err != nil {
		t.Fatal(err)
	}
	waitConnected(t, rmB)
	f, _, err := fmA.AddByInvite(ctx, inv.Code, "")
	if err != nil {
		t.Fatal(err)
	}

	var received int
	var mu sync.Mutex
	fmB.SetIncomingHandler(func(ctx context.Context, m IncomingMessage) (IncomingResult, error) {
		mu.Lock()
		received++
		mu.Unlock()
		return IncomingResult{LocalTopicID: "B"}, nil
	})

	// 1) 7 independent work-topic questions without explicit threadId all succeed (each gets hop=1).
	for i := 1; i <= 7; i++ {
		res, err := fmA.SendMessage(ctx, SendRequest{FriendQuery: f.DeviceID, LocalTopicID: "work-1", Text: "independent"})
		if err != nil || !res.Delivered {
			t.Fatalf("independent send #%d failed: res=%+v err=%v", i, res, err)
		}
	}

	// 2) Explicit thread replies enforce MaxFriendHops (6 succeeds, 7 rejected).
	r1, err := fmA.SendMessage(ctx, SendRequest{FriendQuery: f.DeviceID, LocalTopicID: "work-2", Text: "start"})
	if err != nil {
		t.Fatal(err)
	}
	for hop := 2; hop <= MaxFriendHops; hop++ {
		if _, err := fmA.SendMessage(ctx, SendRequest{FriendQuery: f.DeviceID, LocalTopicID: "work-2", ThreadID: r1.ThreadID, Text: "followup"}); err != nil {
			t.Fatalf("hop %d should pass: %v", hop, err)
		}
	}
	if _, err := fmA.SendMessage(ctx, SendRequest{FriendQuery: f.DeviceID, LocalTopicID: "work-2", ThreadID: r1.ThreadID, Text: "too-many"}); !errors.Is(err, ErrHopLimitReached) {
		t.Fatalf("expected ErrHopLimitReached on hop %d, got %v", MaxFriendHops+1, err)
	}

	// 3) Unrelated HTTP 200 "{}" on stale LAN IP must NOT falsely succeed; with relay online it falls back to relay.
	fake200 := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = w.Write([]byte("{}"))
	}))
	defer fake200.Close()
	fakeAddr := fake200.Listener.Addr().String()
	addrs := []string{fakeAddr}
	if _, err := fmA.UpdateFriend(ctx, f.DeviceID, nil, &addrs); err != nil {
		t.Fatal(err)
	}
	mu.Lock()
	before := received
	mu.Unlock()
	resFallback200, err := fmA.SendMessage(ctx, SendRequest{FriendQuery: f.DeviceID, LocalTopicID: "work-3", Text: "hi"})
	mu.Lock()
	after := received
	mu.Unlock()
	if err != nil || !resFallback200.Delivered || resFallback200.Via != ViaRelay || after-before != 1 {
		t.Fatalf("expected fake 200 to fall back to relay with real delivery: res=%+v err=%v delta=%d", resFallback200, err, after-before)
	}

	// 4) Stale LAN 404 falls back cleanly to online relay.
	fake404 := httptest.NewServer(http.NotFoundHandler())
	defer fake404.Close()
	addrs404 := []string{fake404.Listener.Addr().String()}
	if _, err := fmA.UpdateFriend(ctx, f.DeviceID, nil, &addrs404); err != nil {
		t.Fatal(err)
	}
	res404, err := fmA.SendMessage(ctx, SendRequest{FriendQuery: f.DeviceID, LocalTopicID: "work-4", Text: "hi404"})
	if err != nil || !res404.Delivered || res404.Via != ViaRelay {
		t.Fatalf("expected stale LAN 404 to fall back to relay: res=%+v err=%v", res404, err)
	}

	// 5) Two simultaneously reachable LAN listeners on peer trigger exactly 1 incoming callback.
	var arrivals int
	var arrMu sync.Mutex
	fmB.SetIncomingHandler(func(ctx context.Context, m IncomingMessage) (IncomingResult, error) {
		arrMu.Lock()
		arrivals++
		arrMu.Unlock()
		return IncomingResult{LocalTopicID: "B"}, nil
	})
	s1, err := startLANServer(0, fmB.handleLANPacket)
	if err != nil {
		t.Fatal(err)
	}
	defer s1.Close()
	s2, err := startLANServer(0, fmB.handleLANPacket)
	if err != nil {
		t.Fatal(err)
	}
	defer s2.Close()
	twoLAN := []string{"127.0.0.1:" + itoa(s1.port), "127.0.0.1:" + itoa(s2.port)}
	if _, err := fmA.UpdateFriend(ctx, f.DeviceID, nil, &twoLAN); err != nil {
		t.Fatal(err)
	}
	resTwo, err := fmA.SendMessage(ctx, SendRequest{FriendQuery: f.DeviceID, LocalTopicID: "work-5", Text: "once"})
	arrMu.Lock()
	gotArrivals := arrivals
	arrMu.Unlock()
	if err != nil || !resTwo.Delivered || resTwo.Via != ViaLAN || gotArrivals != 1 {
		t.Fatalf("expected 1 LAN delivery across two listeners: res=%+v err=%v arrivals=%d", resTwo, err, gotArrivals)
	}

	// 6) Disabling LANEnabled on sender strictly routes via relay even with reachable manual LAN address.
	lanOff := false
	if _, err := fmA.UpdateProfile(ctx, nil, nil, nil, &lanOff, nil, nil); err != nil {
		t.Fatal(err)
	}
	resNoLAN, err := fmA.SendMessage(ctx, SendRequest{FriendQuery: f.DeviceID, LocalTopicID: "work-6", Text: "relay-only"})
	if err != nil || !resNoLAN.Delivered || resNoLAN.Via != ViaRelay {
		t.Fatalf("expected relay-only when LANEnabled=false, got res=%+v err=%v", resNoLAN, err)
	}

	// 7) With LAN enabled, fake 200 and peer offline on relay must fail (never report delivered=true).
	lanOn := true
	if _, err := fmA.UpdateProfile(ctx, nil, nil, nil, &lanOn, nil, nil); err != nil {
		t.Fatal(err)
	}
	if _, err := fmA.UpdateFriend(ctx, f.DeviceID, nil, &addrs); err != nil {
		t.Fatal(err)
	}
	rmB.Close()
	offDeadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(offDeadline) && hub.OnlineDeviceCount() > 1 {
		time.Sleep(20 * time.Millisecond)
	}
	resFakeOff, err := fmA.SendMessage(ctx, SendRequest{FriendQuery: f.DeviceID, LocalTopicID: "work-7", Text: "must-fail"})
	if err == nil || resFakeOff.Delivered {
		t.Fatalf("unrelated 200 with peer offline must fail, got res=%+v err=%v", resFakeOff, err)
	}

	// 8) Hot handover overlap preserves fixed LAN port once old instance closes.
	cfgFile := filepath.Join(t.TempDir(), "friends.json")
	oldMgr, err := NewManager(cfgFile, nil, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer oldMgr.Close()
	zero := 0
	snapOld, err := oldMgr.UpdateProfile(ctx, nil, nil, nil, &lanOn, &zero, nil)
	if err != nil || snapOld.EffectivePort == 0 {
		t.Fatalf("init old manager port: snap=%+v err=%v", snapOld, err)
	}
	fixedPort := snapOld.EffectivePort
	if _, err := oldMgr.UpdateProfile(ctx, nil, nil, nil, nil, &fixedPort, nil); err != nil {
		t.Fatal(err)
	}
	newMgr, err := NewManager(cfgFile, nil, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer newMgr.Close()
	newMgr.Start()
	oldMgr.Close()
	portDeadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(portDeadline) {
		if newMgr.Snapshot(ctx).EffectivePort == fixedPort {
			break
		}
		time.Sleep(30 * time.Millisecond)
	}
	if got := newMgr.Snapshot(ctx).EffectivePort; got != fixedPort {
		t.Fatalf("expected overlapping successor to bind fixed port %d, got %d", fixedPort, got)
	}
}

func TestStartLANServerUsesLoopbackUnderGoTest(t *testing.T) {
	if got := lanListenHostFor(false); got != "0.0.0.0" {
		t.Fatalf("lanListenHostFor(false) = %q, want 0.0.0.0", got)
	}
	if got := lanListenHostFor(true); got != "127.0.0.1" {
		t.Fatalf("lanListenHostFor(true) = %q, want 127.0.0.1", got)
	}
	srv, err := startLANServer(0, func(context.Context, []byte) ([]byte, int, error) {
		return []byte("{}"), 200, nil
	})
	if err != nil {
		t.Fatalf("startLANServer: %v", err)
	}
	defer srv.Close()
	tcpAddr, ok := srv.ln.Addr().(*net.TCPAddr)
	if !ok || !tcpAddr.IP.IsLoopback() {
		t.Fatalf("expected loopback listener under go test, got %v", srv.ln.Addr())
	}
}
