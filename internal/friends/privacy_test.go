package friends

import (
	"context"
	"errors"
	"strings"
	"testing"

	"github.com/meow-club/clowder-ai-air/internal/relay"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

func setupPrivacyTestHost(t *testing.T) (*Manager, []store.Agent) {
	t.Helper()
	cats := []store.Agent{
		{ID: "banban", Name: "斑斑", DisplayName: "斑斑", Adapter: "mock", Available: true},
		{ID: "yanyan", Name: "砚砚", DisplayName: "砚砚", Adapter: "mock", Available: true},
		{ID: "hidden", Name: "隐藏", DisplayName: "隐藏", Adapter: "mock", Available: false},
	}
	_, fm := setupTestHost(t, "", "本机", false, cats)
	expose := []string{"banban", "yanyan"}
	if _, err := fm.UpdateProfile(context.Background(), nil, nil, &expose, nil, nil, nil); err != nil {
		t.Fatalf("expose cats: %v", err)
	}
	return fm, cats
}

func TestReplyPolicyDefaultsAndShareNoteNormalization(t *testing.T) {
	if got := EffectiveReplyPolicy(Friend{}); got != ReplyPolicyAuto {
		t.Fatalf("legacy friend policy = %q, want auto", got)
	}
	if got := EffectiveReplyPolicy(Friend{ReplyPolicy: "auto"}); got != ReplyPolicyAuto {
		t.Fatalf("auto policy = %q", got)
	}
	if got := EffectiveReplyPolicy(Friend{ReplyPolicy: "ask_before_send"}); got != ReplyPolicyAskBeforeSend {
		t.Fatalf("ask policy = %q", got)
	}
	if got := EffectiveReplyPolicy(Friend{ReplyPolicy: "weird_future"}); got != ReplyPolicyAskBeforeSend {
		t.Fatalf("unknown policy must fail closed, got %q", got)
	}

	note, err := NormalizeShareNote("  hello\nworld\t!\x07  ")
	if err != nil {
		t.Fatalf("normalize note: %v", err)
	}
	if note != "hello world!" {
		t.Fatalf("normalized note = %q, want %q", note, "hello world!")
	}
	exact := strings.Repeat("猫", MaxShareNoteRunes)
	if got, err := NormalizeShareNote(exact); err != nil || got != exact {
		t.Fatalf("200-rune note should pass, err=%v len=%d", err, len([]rune(got)))
	}
	if _, err := NormalizeShareNote(strings.Repeat("猫", MaxShareNoteRunes+1)); err == nil {
		t.Fatalf("201-rune note must be rejected")
	}
}

func TestUpdateFriendPolicyValidationAndView(t *testing.T) {
	fm, _ := setupPrivacyTestHost(t)
	ctx := context.Background()
	seed := Friend{DeviceID: "peer001", SignPub: "", Name: "阿澈", AddedAt: "2026-01-01T00:00:00Z"}
	if err := fm.store.upsertFriend(seed); err != nil {
		t.Fatalf("seed friend: %v", err)
	}

	badPolicy := "sometimes"
	if _, err := fm.UpdateFriendPolicy(ctx, "peer001", &badPolicy, nil, nil); err == nil {
		t.Fatalf("invalid replyPolicy must be rejected")
	}
	longNote := strings.Repeat("长", MaxShareNoteRunes+1)
	if _, err := fm.UpdateFriendPolicy(ctx, "peer001", nil, &longNote, nil); err == nil {
		t.Fatalf("overlong shareNote must be rejected")
	}
	invalidCat := []string{"ghost"}
	if _, err := fm.UpdateFriendPolicy(ctx, "peer001", nil, nil, &invalidCat); err == nil {
		t.Fatalf("non-global cat id must be rejected")
	}
	if _, err := fm.UpdateFriendPolicy(ctx, "missing", nil, &longNote, nil); !errors.Is(err, ErrFriendNotFound) {
		t.Fatalf("missing friend err = %v, want ErrFriendNotFound", err)
	}

	ask := ReplyPolicyAskBeforeSend
	note := "  只聊项目\n不透露日程  "
	cats := []string{"yanyan", "banban", "yanyan", " "}
	snap, err := fm.UpdateFriendPolicy(ctx, "peer001", &ask, &note, &cats)
	if err != nil {
		t.Fatalf("update policy: %v", err)
	}
	if len(snap.Friends) != 1 {
		t.Fatalf("expected 1 friend view, got %d", len(snap.Friends))
	}
	fv := snap.Friends[0]
	if fv.ReplyPolicy != ReplyPolicyAskBeforeSend || fv.ShareNote != "只聊项目 不透露日程" {
		t.Fatalf("unexpected view policy: %+v", fv)
	}
	if len(fv.ExposedCatIDs) != 2 || fv.ExposedCatIDs[0] != "yanyan" || fv.ExposedCatIDs[1] != "banban" {
		t.Fatalf("unexpected deduped override cats: %+v", fv.ExposedCatIDs)
	}
	stored, ok := fm.GetFriend("peer001")
	if !ok || stored.ReplyPolicy != ReplyPolicyAskBeforeSend || stored.ShareNote != "只聊项目 不透露日程" {
		t.Fatalf("stored policy missing: %+v ok=%v", stored, ok)
	}

	// Empty override list returns to inheriting the global exposed cats.
	empty := []string{}
	snap, err = fm.UpdateFriendPolicy(ctx, "peer001", nil, nil, &empty)
	if err != nil {
		t.Fatalf("clear override: %v", err)
	}
	if len(snap.Friends[0].ExposedCatIDs) != 0 {
		t.Fatalf("empty override should be reported as [], got %+v", snap.Friends[0].ExposedCatIDs)
	}
	if snap.Friends[0].ShareNote != "只聊项目 不透露日程" {
		t.Fatalf("partial update must keep shareNote: %+v", snap.Friends[0])
	}
}

func TestUpsertFriendPreservesLocalPolicyOnRepeatedHandshake(t *testing.T) {
	fm, _ := setupPrivacyTestHost(t)
	ctx := context.Background()

	newFriend := Friend{
		DeviceID: "peer-new",
		Name:     "新好友",
		Cats:     []FriendCat{{ID: "c1", Name: "小糯"}},
	}
	if err := fm.store.upsertFriend(newFriend); err != nil {
		t.Fatalf("upsert new friend: %v", err)
	}
	got, _ := fm.GetFriend("peer-new")
	if got.ReplyPolicy != ReplyPolicyAskBeforeSend {
		t.Fatalf("new friend policy = %q, want ask_before_send", got.ReplyPolicy)
	}

	ask := ReplyPolicyAuto
	note := "只聊公开接口"
	cats := []string{"yanyan"}
	if _, err := fm.UpdateFriendPolicy(ctx, "peer-new", &ask, &note, &cats); err != nil {
		t.Fatalf("update policy: %v", err)
	}
	// Remote repeat handshake carries none of the local privacy fields.
	if err := fm.store.upsertFriend(Friend{
		DeviceID: "peer-new",
		Name:     "改名了",
		Cats:     []FriendCat{{ID: "c2", Name: "新猫"}},
	}); err != nil {
		t.Fatalf("repeat upsert: %v", err)
	}
	got, _ = fm.GetFriend("peer-new")
	if got.ReplyPolicy != ReplyPolicyAuto || got.ShareNote != note || len(got.ExposedCatIDs) != 1 || got.ExposedCatIDs[0] != "yanyan" {
		t.Fatalf("repeat handshake overwrote local policy: %+v", got)
	}
}

func TestSanitizeFriendCatsDistinguishesNilAndExplicitEmpty(t *testing.T) {
	if got := sanitizeFriendCats(nil); got != nil {
		t.Fatalf("nil cats must stay nil, got %#v", got)
	}
	if got := sanitizeFriendCats([]FriendCat{}); got == nil || len(got) != 0 {
		t.Fatalf("explicit empty cats must stay non-nil empty, got %#v", got)
	}

	fm, _ := setupPrivacyTestHost(t)
	if err := fm.store.upsertFriend(Friend{
		DeviceID: "peer-cats",
		Name:     "好友",
		Cats:     []FriendCat{{ID: "c1", Name: "小糯"}},
	}); err != nil {
		t.Fatalf("seed friend: %v", err)
	}
	// Legacy peer omitted the cats field: keep previously known cats.
	if err := fm.store.syncPeerInfo("peer-cats", "", nil, nil, false); err != nil {
		t.Fatalf("sync nil cats: %v", err)
	}
	got, _ := fm.GetFriend("peer-cats")
	if len(got.Cats) != 1 || got.Cats[0].Name != "小糯" {
		t.Fatalf("nil cats should preserve existing list, got %+v", got.Cats)
	}
	// Explicit [] clears the stale exposed cats.
	if err := fm.store.syncPeerInfo("peer-cats", "", nil, []FriendCat{}, false); err != nil {
		t.Fatalf("sync empty cats: %v", err)
	}
	got, _ = fm.GetFriend("peer-cats")
	if len(got.Cats) != 0 {
		t.Fatalf("explicit [] should clear cats, got %+v", got.Cats)
	}
	// A later legacy nil ping must not resurrect or crash.
	if err := fm.store.syncPeerInfo("peer-cats", "", nil, nil, false); err != nil {
		t.Fatalf("sync nil after clear: %v", err)
	}
	got, _ = fm.GetFriend("peer-cats")
	if len(got.Cats) != 0 {
		t.Fatalf("nil after clear should keep empty, got %+v", got.Cats)
	}
}

func TestBuildFriendFromHandshakeExplicitEmptyCatsClearsInviteResidue(t *testing.T) {
	inv := InvitePayload{
		DeviceID: "peer-hs",
		SignPub:  "pub",
		Cats:     []FriendCat{{ID: "old", Name: "旧猫"}},
	}
	cleared := buildFriendFromHandshake(inv, handshakeRespPayload{Cats: []FriendCat{}}, "", "")
	if cleared.Cats == nil || len(cleared.Cats) != 0 {
		t.Fatalf("explicit [] from handshake must clear invite cats, got %#v", cleared.Cats)
	}
	legacy := buildFriendFromHandshake(inv, handshakeRespPayload{}, "", "")
	if len(legacy.Cats) != 1 || legacy.Cats[0].ID != "old" {
		t.Fatalf("legacy omission should fall back to invite cats, got %#v", legacy.Cats)
	}
}

func TestExposedCatsForFriendIntersectionDefaultAndNoFallback(t *testing.T) {
	fm, _ := setupPrivacyTestHost(t)
	ctx := context.Background()

	if err := fm.store.upsertFriend(Friend{DeviceID: "peer-subset", Name: "子集好友"}); err != nil {
		t.Fatalf("seed subset friend: %v", err)
	}
	override := []string{"yanyan"}
	if _, err := fm.UpdateFriendPolicy(ctx, "peer-subset", nil, nil, &override); err != nil {
		t.Fatalf("set override: %v", err)
	}
	exposed, defID := fm.ExposedCatsForFriend(ctx, "peer-subset")
	if defID != "yanyan" || len(exposed) != 1 || exposed[0].ID != "yanyan" || !exposed[0].IsDefault {
		t.Fatalf("subset exposed = %+v def=%q", exposed, defID)
	}

	// Global default cat wins when present in the intersection, even if listed later.
	if err := fm.store.upsertFriend(Friend{DeviceID: "peer-both", Name: "双猫好友"}); err != nil {
		t.Fatalf("seed both friend: %v", err)
	}
	both := []string{"yanyan", "banban"}
	if _, err := fm.UpdateFriendPolicy(ctx, "peer-both", nil, nil, &both); err != nil {
		t.Fatalf("set both override: %v", err)
	}
	exposed, defID = fm.ExposedCatsForFriend(ctx, "peer-both")
	if defID != "banban" || len(exposed) != 2 || exposed[0].ID != "banban" || !exposed[0].IsDefault || exposed[1].ID != "yanyan" {
		t.Fatalf("both exposed = %+v def=%q", exposed, defID)
	}

	// Override whose intersection with the global list is empty must NOT fall back to global.
	if err := fm.store.upsertFriend(Friend{DeviceID: "peer-empty", Name: "空交集好友", ExposedCatIDs: []string{"ghost"}}); err != nil {
		t.Fatalf("seed empty friend: %v", err)
	}
	exposed, defID = fm.ExposedCatsForFriend(ctx, "peer-empty")
	if len(exposed) != 0 || defID != "" {
		t.Fatalf("empty intersection must not fall back to global, got %+v def=%q", exposed, defID)
	}
	if _, err := fm.SendMessage(ctx, SendRequest{FriendQuery: "peer-empty", Text: "hi"}); !errors.Is(err, ErrNoExposedCat) {
		t.Fatalf("send with empty intersection err = %v, want ErrNoExposedCat", err)
	}
	// Unknown friend inherits global.
	exposed, defID = fm.ExposedCatsForFriend(ctx, "unknown-peer")
	if defID != "banban" || len(exposed) == 0 {
		t.Fatalf("unknown friend should inherit global, got %+v def=%q", exposed, defID)
	}
}

func TestResolveTargetCatRejectsHiddenAndPrefersExposedOrigin(t *testing.T) {
	fm, _ := setupPrivacyTestHost(t)
	ctx := context.Background()
	if err := fm.store.upsertFriend(Friend{DeviceID: "peer-target", Name: "好友"}); err != nil {
		t.Fatalf("seed friend: %v", err)
	}
	both := []string{"banban", "yanyan"}
	if _, err := fm.UpdateFriendPolicy(ctx, "peer-target", nil, nil, &both); err != nil {
		t.Fatalf("set override: %v", err)
	}
	friend, _ := fm.GetFriend("peer-target")

	// Unexposed requested cat is rejected explicitly, never substituted.
	if _, _, err := fm.resolveTargetCatForFriend(ctx, friend, "hidden", nil); !errors.Is(err, ErrTargetCatNotExposed) {
		t.Fatalf("hidden cat err = %v, want ErrTargetCatNotExposed", err)
	}
	// Matched work-topic origin is preferred when exposed.
	id, name, err := fm.resolveTargetCatForFriend(ctx, friend, "", &ThreadRoute{LocalAgentID: "yanyan"})
	if err != nil || id != "yanyan" || name != "砚砚" {
		t.Fatalf("matched origin = (%q,%q,%v), want yanyan", id, name, err)
	}
	// Hidden origin falls back to the default exposed cat and never leaks hidden identity.
	id, name, err = fm.resolveTargetCatForFriend(ctx, friend, "", &ThreadRoute{LocalAgentID: "hidden"})
	if err != nil || id != "banban" || name != "斑斑" {
		t.Fatalf("hidden origin fallback = (%q,%q,%v), want banban", id, name, err)
	}

	// Override configured with empty intersection rejects instead of falling back to global.
	fm2, _ := setupPrivacyTestHost(t)
	if err := fm2.store.upsertFriend(Friend{DeviceID: "peer-empty", Name: "空交集", ExposedCatIDs: []string{"ghost"}}); err != nil {
		t.Fatalf("seed empty: %v", err)
	}
	emptyFriend, _ := fm2.GetFriend("peer-empty")
	if _, _, err := fm2.resolveTargetCatForFriend(ctx, emptyFriend, "", nil); !errors.Is(err, ErrNoExposedCat) {
		t.Fatalf("empty intersection target err = %v, want ErrNoExposedCat", err)
	}
}

func TestResolveSenderCatNameMasksHiddenIdentity(t *testing.T) {
	exposed := []FriendCat{{ID: "banban", Name: "斑斑"}, {ID: "yanyan", Name: "砚砚"}}
	if got := resolveSenderCatName("隐藏猫", "hidden", exposed); got != "斑斑" {
		t.Fatalf("hidden sender name must mask to default exposed cat, got %q", got)
	}
	if got := resolveSenderCatName("砚砚", "yanyan", exposed); got != "砚砚" {
		t.Fatalf("exposed sender name = %q, want 砚砚", got)
	}
	if got := resolveSenderCatName(" 外猫 ", "", nil); got != "外猫" {
		t.Fatalf("no exposed cats should keep sanitized name, got %q", got)
	}
}

func TestLockedThreadHelpers(t *testing.T) {
	fm, _ := setupPrivacyTestHost(t)
	if err := fm.store.upsertFriend(Friend{DeviceID: "peer-thread", Name: "好友"}); err != nil {
		t.Fatalf("seed friend: %v", err)
	}
	if err := fm.store.saveThread(ThreadRoute{
		ThreadID:       "ft_locked",
		FriendDeviceID: "peer-thread",
		LocalTopicID:   "topic-1",
		LocalAgentID:   "banban",
	}); err != nil {
		t.Fatalf("save thread: %v", err)
	}
	if err := fm.ValidateLockedThread("ft_locked", "peer-thread", "topic-1"); err != nil {
		t.Fatalf("matching thread rejected: %v", err)
	}
	if err := fm.ValidateLockedThread("ft_locked", "other-peer", "topic-1"); err == nil {
		t.Fatalf("thread belonging to another friend must be rejected")
	}
	if err := fm.ValidateLockedThread("ft_locked", "peer-thread", "topic-2"); err == nil {
		t.Fatalf("thread from another topic must be rejected")
	}
	if _, err := fm.ResolveOutgoingThread("peer-thread", SendRequest{ThreadID: "ft_locked", LocalTopicID: "topic-2"}); err == nil {
		t.Fatalf("resolving a thread from another source topic must fail")
	}
	if err := fm.ValidateLockedThread("ft_brand_new", "peer-thread", "topic-2"); err != nil {
		t.Fatalf("new locked thread id should be allowed: %v", err)
	}
	if err := fm.ValidateLockedThread("bad id!", "peer-thread", "topic-1"); err == nil {
		t.Fatalf("unsafe thread id must be rejected")
	}
	if _, err := fm.ResolveOutgoingThread("other-peer", SendRequest{ThreadID: "ft_locked", LocalTopicID: "topic-1"}); err == nil {
		t.Fatalf("resolving thread for another friend must fail")
	}
	if tid, err := fm.ResolveOutgoingThread("peer-thread", SendRequest{ThreadID: "ft_locked", LocalTopicID: "topic-1"}); err != nil || tid != "ft_locked" {
		t.Fatalf("resolve locked thread = (%q,%v)", tid, err)
	}
}

func TestExposedCatsForFriendSingleDefaultWhenGlobalDefaultUncallable(t *testing.T) {
	fm, _ := setupPrivacyTestHost(t)
	ctx := context.Background()
	// Global default cat hidden is exposed but not callable.
	defCat := "hidden"
	if _, err := fm.UpdateProfile(ctx, nil, &defCat, nil, nil, nil, nil); err != nil {
		t.Fatalf("set global default: %v", err)
	}
	if err := fm.store.upsertFriend(Friend{DeviceID: "peer-def", Name: "默认兜底好友"}); err != nil {
		t.Fatalf("seed friend: %v", err)
	}
	override := []string{"hidden", "yanyan"}
	if _, err := fm.UpdateFriendPolicy(ctx, "peer-def", nil, nil, &override); err != nil {
		t.Fatalf("set override: %v", err)
	}
	exposed, defID := fm.ExposedCatsForFriend(ctx, "peer-def")
	if defID != "yanyan" || len(exposed) != 2 {
		t.Fatalf("expected callable yanyan as default, got exposed=%+v def=%q", exposed, defID)
	}
	defaults := 0
	for _, c := range exposed {
		if c.IsDefault {
			defaults++
			if c.ID != "yanyan" {
				t.Fatalf("unexpected default cat %q", c.ID)
			}
		}
	}
	if defaults != 1 || exposed[0].ID != "yanyan" || !exposed[0].IsDefault {
		t.Fatalf("subset must expose exactly one default cat, got %+v", exposed)
	}
	for _, c := range exposed[1:] {
		if c.IsDefault {
			t.Fatalf("non-selected cat %q leaked IsDefault=true: %+v", c.ID, exposed)
		}
	}
}

func TestSendMessageCanonicalDeviceIDIgnoresNameCollision(t *testing.T) {
	fm, _ := setupPrivacyTestHost(t)
	ctx := context.Background()
	targetKey, err := relay.GenerateIdentityKey()
	if err != nil {
		t.Fatalf("generate target key: %v", err)
	}
	decoyKey, err := relay.GenerateIdentityKey()
	if err != nil {
		t.Fatalf("generate decoy key: %v", err)
	}
	targetID := targetKey.DeviceID()
	// Seed target first; upsert prepends, so the decoy is checked first by findFriend.
	if err := fm.store.upsertFriend(Friend{
		DeviceID: targetID, SignPub: relay.B64U(targetKey.PublicBytes()), Name: "目标好友", AddedAt: "2026-01-01T00:00:00Z",
	}); err != nil {
		t.Fatalf("seed target: %v", err)
	}
	if err := fm.store.upsertFriend(Friend{
		DeviceID: "decoy-peer", SignPub: relay.B64U(decoyKey.PublicBytes()), Name: targetID, AddedAt: "2026-01-01T00:00:00Z",
	}); err != nil {
		t.Fatalf("seed decoy: %v", err)
	}
	res, err := fm.SendMessage(ctx, SendRequest{FriendDeviceID: targetID, Text: "locked send", LocalTopicID: "topic-canonical"})
	if !errors.Is(err, ErrFriendOffline) {
		t.Fatalf("expected offline result with disconnected relay, got res=%+v err=%v", res, err)
	}
	if res.FriendDeviceID != targetID || res.FriendName != "目标好友" {
		t.Fatalf("canonical device ID send routed to wrong friend: %+v", res)
	}
}
