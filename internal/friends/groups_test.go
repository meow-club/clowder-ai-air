package friends

import (
	"bytes"
	"context"
	"net/http/httptest"
	"os"
	"path/filepath"
	"sync"
	"testing"

	"github.com/meow-club/clowder-ai-air/internal/relay"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

func setupTestGroupPeer(t *testing.T, relayURL, displayName string, cats []store.CatGroupCat) (*GroupManager, *store.Store, *relay.Manager, *[]IncomingMessageEvent, *sync.Mutex) {
	t.Helper()
	dir := t.TempDir()
	st, err := store.Open(filepath.Join(dir, "clowder.db"))
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	t.Cleanup(func() { _ = st.Close() })

	rm, err := relay.NewManager(filepath.Join(dir, "relay.json"), nil, "test-1.0")
	if err != nil {
		t.Fatalf("new relay mgr: %v", err)
	}
	if _, err := rm.UpdateConfig(nil, &relayURL, nil, nil); err != nil {
		t.Fatalf("set relay url: %v", err)
	}
	t.Cleanup(func() { rm.Close() })

	attDir := filepath.Join(dir, "attachments")
	gm := NewGroupManager(st, rm, attDir)
	var mu sync.Mutex
	var received []IncomingMessageEvent
	gm.SetProviders(
		func(ctx context.Context) (string, string, []store.CatGroupCat, error) {
			return displayName, "", cats, nil
		},
		func(deviceID string) bool { return true },
		func(ctx context.Context, groupID, name string) (store.Topic, error) {
			return st.CreateTopic(ctx, store.Topic{
				Title:       name,
				ExternalKey: store.GroupTopicExternalKey(groupID),
				Status:      store.TopicIdle,
			}, nil)
		},
		func(ctx context.Context, topicID, name string) error {
			tp, err := st.GetTopic(ctx, topicID)
			if err != nil {
				return err
			}
			tp.Title = name
			_, err = st.UpdateTopic(ctx, tp)
			return err
		},
		func(ctx context.Context, topicID string) error {
			return st.DeleteTopic(ctx, topicID)
		},
		func(ctx context.Context, ev IncomingMessageEvent) error {
			mu.Lock()
			received = append(received, ev)
			mu.Unlock()
			return nil
		},
	)
	return gm, st, rm, &received, &mu
}

func TestGroupsEndToEndOwnerlessSyncAndEncryptedFile(t *testing.T) {
	t.Parallel()

	hub := relay.NewHub("", nil, "test-groups")
	if err := hub.EnableRooms(t.TempDir()); err != nil {
		t.Fatalf("enable rooms: %v", err)
	}
	defer hub.Close()
	srv := httptest.NewServer(hub.Handler())
	defer srv.Close()

	ctx := context.Background()
	gmA, _, rmA, _, _ := setupTestGroupPeer(t, srv.URL, "政东", []store.CatGroupCat{{ID: "banban", Name: "斑斑·丰"}})
	gmB, _, rmB, recvB, muB := setupTestGroupPeer(t, srv.URL, "老王", []store.CatGroupCat{{ID: "xiaoju", Name: "小橘"}})
	gmC, _, rmC, recvC, muC := setupTestGroupPeer(t, srv.URL, "林溪", []store.CatGroupCat{{ID: "tuanzi", Name: "团子"}})

	trustedPubs := map[string]string{
		rmA.Identity().DeviceID(): relay.B64U(rmA.Identity().PublicBytes()),
		rmB.Identity().DeviceID(): relay.B64U(rmB.Identity().PublicBytes()),
		rmC.Identity().DeviceID(): relay.B64U(rmC.Identity().PublicBytes()),
	}
	lookupPub := func(deviceID string) (string, bool) {
		p, ok := trustedPubs[deviceID]
		return p, ok
	}
	gmA.SetFriendSignPubProvider(lookupPub)
	gmB.SetFriendSignPubProvider(lookupPub)
	gmC.SetFriendSignPubProvider(lookupPub)

	// 1. A creates group and invites offline B.
	viewA, err := gmA.CreateGroup(ctx, "联调小群", []string{"banban"}, []InviteTarget{{
		DeviceID:    rmB.Identity().DeviceID(),
		SignPub:     relay.B64U(rmB.Identity().PublicBytes()),
		DisplayName: "老王",
		Cats:        []store.CatGroupCat{{ID: "xiaoju", Name: "小橘"}},
	}}, srv.URL)
	if err != nil {
		t.Fatalf("create group: %v", err)
	}

	// 2. A uploads an encrypted file and sends a message mentioning @老王/小橘.
	sampleFile := filepath.Join(t.TempDir(), "reconnect.log")
	sampleBytes := []byte("23:01:02 reconnect ok\n23:01:05 peer_ack 18ms\n")
	if err := os.WriteFile(sampleFile, sampleBytes, 0o600); err != nil {
		t.Fatal(err)
	}
	fref, err := gmA.UploadGroupFile(ctx, viewA.ID, sampleFile, "reconnect.log", "text/plain")
	if err != nil {
		t.Fatalf("upload group file: %v", err)
	}
	if _, wire, err := gmA.SendHumanMessage(ctx, viewA.ID, "@老王/小橘 帮看下这份重连日志", []GroupFileRef{fref}); err != nil {
		t.Fatalf("send human message: %v", err)
	} else if len(wire.Mentions) != 1 || wire.Mentions[0].CatName != "小橘" {
		t.Fatalf("expected mention of 小橘, got %+v", wire.Mentions)
	}

	// 3. Offline B comes online and syncs -> auto-discovers sealed invite, decrypts messages, downloads file.
	if err := gmB.SyncAll(ctx); err != nil {
		t.Fatalf("B sync all: %v", err)
	}
	snapB := gmB.Snapshot(ctx)
	if len(snapB.Groups) != 1 || snapB.Groups[0].Name != "联调小群" {
		t.Fatalf("B expected 1 group named 联调小群, got %+v", snapB.Groups)
	}
	if snapB.Groups[0].WakePolicy != store.GroupWakeFriends {
		t.Fatalf("newly invited group default WakePolicy = %q, want %q", snapB.Groups[0].WakePolicy, store.GroupWakeFriends)
	}
	muB.Lock()
	var gotFileID string
	for _, ev := range *recvB {
		if len(ev.Wire.Files) == 1 {
			gotFileID = ev.Wire.Files[0].FileID
		}
	}
	muB.Unlock()
	if gotFileID == "" {
		t.Fatalf("B did not receive encrypted file reference")
	}

	att, err := gmB.DownloadGroupFile(ctx, viewA.ID, gotFileID)
	if err != nil {
		t.Fatalf("B download group file: %v", err)
	}
	decrypted, err := os.ReadFile(att.Path)
	if err != nil || !bytes.Equal(decrypted, sampleBytes) {
		t.Fatalf("decrypted file mismatch: err=%v got=%q", err, string(decrypted))
	}

	// 4. Ownerless: B invites C and C renames the group.
	if err := gmB.InviteMember(ctx, viewA.ID, InviteTarget{
		DeviceID:    rmC.Identity().DeviceID(),
		SignPub:     relay.B64U(rmC.Identity().PublicBytes()),
		DisplayName: "林溪",
		Cats:        []store.CatGroupCat{{ID: "tuanzi", Name: "团子"}},
	}); err != nil {
		t.Fatalf("B invite C: %v", err)
	}
	if err := gmC.SyncAll(ctx); err != nil {
		t.Fatalf("C sync all: %v", err)
	}
	newName := "联调已收工群"
	if _, err := gmC.UpdateGroupSettings(ctx, viewA.ID, &newName, nil, nil); err != nil {
		t.Fatalf("C rename group: %v", err)
	}
	if err := gmA.SyncAll(ctx); err != nil {
		t.Fatalf("A sync after C rename: %v", err)
	}
	if gmA.Snapshot(ctx).Groups[0].Name != newName {
		t.Fatalf("A group name = %q, want %q", gmA.Snapshot(ctx).Groups[0].Name, newName)
	}
	_ = rmA
	muC.Lock()
	cCount := len(*recvC)
	muC.Unlock()
	if cCount == 0 {
		t.Fatalf("expected C to sync prior messages")
	}

	// 5. All members leave -> last leave dissolves room on hub.
	dA, err := gmA.LeaveGroup(ctx, viewA.ID)
	if err != nil || dA {
		t.Fatalf("A leave: dissolved=%v err=%v", dA, err)
	}
	dB, err := gmB.LeaveGroup(ctx, viewA.ID)
	if err != nil || dB {
		t.Fatalf("B leave: dissolved=%v err=%v", dB, err)
	}
	dC, err := gmC.LeaveGroup(ctx, viewA.ID)
	if err != nil || !dC {
		t.Fatalf("C leave (last): dissolved=%v err=%v", dC, err)
	}
}

func TestParseGroupMentionsPrefixAndBoundaries(t *testing.T) {
	t.Parallel()

	members := []store.CatGroupMember{
		{
			DeviceID:    "dev-a",
			DisplayName: "刘政东",
			Cats: []store.CatGroupCat{
				{ID: "antigravity", Name: "斑斑"},
				{ID: "fb14f044", Name: "斑斑·丰"},
				{ID: "claude", Name: "宪宪 c"},
			},
		},
		{
			DeviceID:    "dev-b",
			DisplayName: "老王",
			Cats: []store.CatGroupCat{
				{ID: "xiaoju", Name: "小橘"},
				{ID: "b-banban", Name: "斑斑"},
			},
		},
	}

	// Prefix collision: @斑斑·丰 must NOT wake @斑斑.
	got := ParseGroupMentions("@斑斑·丰 帮我看一下日志", members)
	if len(got) != 1 || got[0].CatID != "fb14f044" {
		t.Fatalf("prefix collision failed: got %+v", got)
	}

	// Ambiguous bare @斑斑 across two members must NOT match either; @owner/cat disambiguates.
	if ambig := ParseGroupMentions("@斑斑 在吗", members); len(ambig) != 0 {
		t.Fatalf("expected ambiguous bare @斑斑 to return empty, got %+v", ambig)
	}
	explicit := ParseGroupMentions("@刘政东/斑斑 在吗？顺便叫一下 @老王/小橘", members)
	if len(explicit) != 2 || explicit[0].CatID != "antigravity" || explicit[1].CatID != "xiaoju" {
		t.Fatalf("explicit mentions mismatch: got %+v", explicit)
	}

	// Code spans, URLs, and emails must be ignored; hyphenated space-name works.
	masked := ParseGroupMentions("看代码 `@小橘` 和 test@小橘.com 还有 @宪宪-c 帮忙看看", members)
	if len(masked) != 1 || masked[0].CatID != "claude" {
		t.Fatalf("masked/hyphen mention mismatch: got %+v", masked)
	}

	// Duplicate owner display names (e.g. two default "我的猫咖" hosts both bringing "斑斑")
	// must disambiguate with deterministic 4-char device suffix instead of colliding.
	dupOwnerMembers := []store.CatGroupMember{
		{
			DeviceID:    "121d69be26afd92f",
			DisplayName: "我的猫咖",
			Cats:        []store.CatGroupCat{{ID: "antigravity", Name: "斑斑"}},
		},
		{
			DeviceID:    "9a8b77cc11223344",
			DisplayName: "我的猫咖",
			Cats:        []store.CatGroupCat{{ID: "antigravity", Name: "斑斑"}},
		},
	}
	if ambigOwner := ParseGroupMentions("@我的猫咖/斑斑 在吗", dupOwnerMembers); len(ambigOwner) != 0 {
		t.Fatalf("expected duplicate owner @我的猫咖/斑斑 to require device suffix, got %+v", ambigOwner)
	}
	disambig := ParseGroupMentions("@我的猫咖-9a8b/斑斑 帮我看下", dupOwnerMembers)
	if len(disambig) != 1 || disambig[0].DeviceID != "9a8b77cc11223344" || disambig[0].CatID != "antigravity" {
		t.Fatalf("expected suffixed owner mention to hit peer device, got %+v", disambig)
	}
}

func TestGroupEmptyMyCatIDsClearsPeerCatsAndPreservesPartialUpsert(t *testing.T) {
	t.Parallel()

	hub := relay.NewHub("", nil, "test-groups-empty-cats")
	if err := hub.EnableRooms(t.TempDir()); err != nil {
		t.Fatalf("enable rooms: %v", err)
	}
	defer hub.Close()
	srv := httptest.NewServer(hub.Handler())
	defer srv.Close()

	ctx := context.Background()
	catsA := []store.CatGroupCat{
		{ID: "catA", Name: "CatA"},
		{ID: "catA2", Name: "CatA2"},
	}
	gmA, stA, rmA, _, _ := setupTestGroupPeer(t, srv.URL, "Alice", catsA)
	gmB, stB, rmB, _, _ := setupTestGroupPeer(t, srv.URL, "Bob", []store.CatGroupCat{{ID: "catB", Name: "CatB"}})
	gmB.SetFriendSignPubProvider(func(deviceID string) (string, bool) {
		if deviceID == rmA.Identity().DeviceID() {
			return relay.B64U(rmA.Identity().PublicBytes()), true
		}
		return "", false
	})

	viewA, err := gmA.CreateGroup(ctx, "清空猫列表测试群", []string{"catA", "catA2"}, []InviteTarget{{
		DeviceID:    rmB.Identity().DeviceID(),
		SignPub:     relay.B64U(rmB.Identity().PublicBytes()),
		DisplayName: "Bob",
		Cats:        []store.CatGroupCat{{ID: "catB", Name: "CatB"}},
	}}, srv.URL)
	if err != nil {
		t.Fatalf("create group: %v", err)
	}
	if err := gmB.SyncAll(ctx); err != nil {
		t.Fatalf("B initial sync: %v", err)
	}

	findMember := func(members []store.CatGroupMember, devID string) (store.CatGroupMember, bool) {
		for _, m := range members {
			if m.DeviceID == devID {
				return m, true
			}
		}
		return store.CatGroupMember{}, false
	}

	// Verify B initially sees A's two cats.
	snapB := gmB.Snapshot(ctx)
	memAOnB, ok := findMember(snapB.Groups[0].Members, rmA.Identity().DeviceID())
	if !ok || len(memAOnB.Cats) != 2 {
		t.Fatalf("expected B to initially see 2 cats for A, got ok=%v cats=%+v", ok, memAOnB.Cats)
	}

	// Partial upsert without ReplaceCats (e.g. roster/metadata update) must NOT wipe existing cats.
	if err := stB.UpsertCatGroupMember(ctx, store.CatGroupMember{
		GroupID:     viewA.ID,
		DeviceID:    rmA.Identity().DeviceID(),
		DisplayName: "Alice",
		Online:      true,
	}); err != nil {
		t.Fatalf("partial upsert: %v", err)
	}
	if members, err := stB.ListCatGroupMembers(ctx, viewA.ID); err != nil {
		t.Fatal(err)
	} else if m, ok := findMember(members, rmA.Identity().DeviceID()); !ok || len(m.Cats) != 2 {
		t.Fatalf("partial upsert without ReplaceCats must keep existing cats, got %+v", m.Cats)
	}

	// A clears myCatIds to empty slice -> broadcasts profile frame.
	empty := []string{}
	updatedA, err := gmA.UpdateGroupSettings(ctx, viewA.ID, nil, &empty, nil)
	if err != nil {
		t.Fatalf("A clear myCatIds: %v", err)
	}
	if len(updatedA.MyCatIDs) != 0 {
		t.Fatalf("expected A myCatIds empty, got %+v", updatedA.MyCatIDs)
	}
	if membersA, err := stA.ListCatGroupMembers(ctx, viewA.ID); err == nil {
		if m, ok := findMember(membersA, rmA.Identity().DeviceID()); !ok || len(m.Cats) != 0 {
			t.Fatalf("expected A persisted member cats empty, got %+v", m.Cats)
		}
	}

	// B syncs -> B must see A's cats cleared to [] while Bob's own cats stay intact.
	if err := gmB.SyncAll(ctx); err != nil {
		t.Fatalf("B sync after clear: %v", err)
	}
	snapB = gmB.Snapshot(ctx)
	memAOnB, ok = findMember(snapB.Groups[0].Members, rmA.Identity().DeviceID())
	if !ok || len(memAOnB.Cats) != 0 {
		t.Fatalf("expected B to see A's cats cleared to [], got ok=%v cats=%+v", ok, memAOnB.Cats)
	}
	memBOnB, ok := findMember(snapB.Groups[0].Members, rmB.Identity().DeviceID())
	if !ok || len(memBOnB.Cats) != 1 || memBOnB.Cats[0].ID != "catB" {
		t.Fatalf("expected Bob's cats preserved, got ok=%v cats=%+v", ok, memBOnB.Cats)
	}

	// A brings CatA back while simultaneously renaming -> B must see both rename and CatA restored,
	// then clearing again alongside another rename must still clear B's view.
	newName := "改名且加猫"
	oneCat := []string{"catA"}
	if _, err := gmA.UpdateGroupSettings(ctx, viewA.ID, &newName, &oneCat, nil); err != nil {
		t.Fatalf("A rename+add cat: %v", err)
	}
	if err := gmB.SyncAll(ctx); err != nil {
		t.Fatal(err)
	}
	memAOnB, _ = findMember(gmB.Snapshot(ctx).Groups[0].Members, rmA.Identity().DeviceID())
	if len(memAOnB.Cats) != 1 || memAOnB.Cats[0].ID != "catA" {
		t.Fatalf("expected B to see CatA restored, got %+v", memAOnB.Cats)
	}

	newName2 := "改名且清空猫"
	if _, err := gmA.UpdateGroupSettings(ctx, viewA.ID, &newName2, &empty, nil); err != nil {
		t.Fatalf("A rename+clear cats: %v", err)
	}
	if err := gmB.SyncAll(ctx); err != nil {
		t.Fatal(err)
	}
	snapB = gmB.Snapshot(ctx)
	if snapB.Groups[0].Name != newName2 {
		t.Fatalf("expected B group renamed to %q, got %q", newName2, snapB.Groups[0].Name)
	}
	memAOnB, _ = findMember(snapB.Groups[0].Members, rmA.Identity().DeviceID())
	if len(memAOnB.Cats) != 0 {
		t.Fatalf("expected B to see A's cats cleared after combined rename+clear, got %+v", memAOnB.Cats)
	}
}
