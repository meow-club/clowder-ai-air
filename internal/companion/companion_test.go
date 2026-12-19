package companion

import (
	"context"
	"errors"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/engine"
	"github.com/meow-club/clowder-ai-air/internal/i18n"
	"github.com/meow-club/clowder-ai-air/internal/library"
	"github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

type stubRunner struct {
	calls int
	fn    func(ctx context.Context, req runtime.RunRequest)
}

func (r *stubRunner) Run(ctx context.Context, req runtime.RunRequest) (runtime.RunHandle, error) {
	r.calls++
	if r.fn != nil {
		r.fn(ctx, req)
	}
	ch := make(chan runtime.Event, 2)
	ch <- runtime.Event{Kind: runtime.EventTextDelta, Text: "ok"}
	ch <- runtime.Event{Kind: runtime.EventDone}
	close(ch)
	return stubHandle{ch: ch}, nil
}

type stubHandle struct {
	ch <-chan runtime.Event
}

func (h stubHandle) Events() <-chan runtime.Event { return h.ch }
func (h stubHandle) Steer(ctx context.Context, text string, attachments ...runtime.Attachment) error {
	return runtime.ErrSteerUnsupported
}

func setupCompanionTest(t *testing.T) (*Manager, *store.Store, *library.Manager, *stubRunner, *time.Time) {
	t.Helper()
	tmp := t.TempDir()
	dbPath := filepath.Join(tmp, "clowder.db")
	st, err := store.Open(dbPath)
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	t.Cleanup(func() { _ = st.Close() })

	ctx := context.Background()
	if _, err := st.CreateAgent(ctx, store.Agent{ID: "antigravity", Name: "banban", DisplayName: "斑斑", Adapter: "antigravity", Available: true}); err != nil {
		t.Fatalf("create antigravity: %v", err)
	}
	if _, err := st.CreateAgent(ctx, store.Agent{ID: "codex", Name: "yanyan", DisplayName: "砚砚", Adapter: "codex", Available: true}); err != nil {
		t.Fatalf("create codex: %v", err)
	}

	reg := runtime.NewDefaultRegistry()
	sr := &stubRunner{}
	reg.Register("antigravity", sr)
	reg.Register("codex", sr)

	eng := engine.New(st, reg)
	lib := library.NewManager(filepath.Join(tmp, "library"), library.Options{
		HomeDir:     filepath.Join(tmp, "home"),
		DisablePATH: true,
	})
	mgr := NewManager(filepath.Join(tmp, "companion"), st, eng, reg, lib)
	now := time.Date(2026, 12, 18, 10, 0, 0, 0, time.Local)
	mgr.nowFn = func() time.Time { return now }
	return mgr, st, lib, sr, &now
}

func TestEnsureReadyAndSwitchMainCat(t *testing.T) {
	mgr, st, _, _, _ := setupCompanionTest(t)
	ctx := context.Background()

	snap, err := mgr.EnsureReady(ctx)
	if err != nil {
		t.Fatalf("EnsureReady: %v", err)
	}
	if !snap.Config.AutoOrganize {
		t.Fatalf("expected autoOrganize default true")
	}
	if snap.Config.MainAgentID != "antigravity" {
		t.Fatalf("expected default main agent antigravity, got %q", snap.Config.MainAgentID)
	}
	if snap.Config.TopicID == "" {
		t.Fatalf("expected dedicated companion topic to be created")
	}
	if len(snap.Memories) != 9 {
		t.Fatalf("expected 9 starter preset memories, got %d", len(snap.Memories))
	}
	for _, mem := range snap.Memories {
		if mem.Content != "" {
			t.Fatalf("preset memory %q must start empty, got %q", mem.ID, mem.Content)
		}
	}

	tp, err := st.GetTopic(ctx, snap.Config.TopicID)
	if err != nil {
		t.Fatalf("GetTopic: %v", err)
	}
	if tp.Title != "斑斑 · 日常" || tp.LeadAgentID != "antigravity" {
		t.Fatalf("unexpected topic title/lead: %+v", tp)
	}

	// Switch main cat to codex: main-only memories should migrate to codex and topic title should refresh.
	newMain := "codex"
	snap2, err := mgr.UpdateConfig(ctx, UpdateConfigInput{MainAgentID: &newMain})
	if err != nil {
		t.Fatalf("UpdateConfig: %v", err)
	}
	if snap2.Config.MainAgentID != "codex" {
		t.Fatalf("expected main agent codex, got %q", snap2.Config.MainAgentID)
	}
	tp2, _ := st.GetTopic(ctx, snap2.Config.TopicID)
	if tp2.Title != "砚砚 · 日常" || tp2.LeadAgentID != "codex" {
		t.Fatalf("expected updated topic title/lead, got %+v", tp2)
	}
	for _, mem := range snap2.Memories {
		if mem.ID == "body" {
			if len(mem.VisibleAgents) != 1 || mem.VisibleAgents[0] != "codex" {
				t.Fatalf("expected body memory to migrate to codex, got %v", mem.VisibleAgents)
			}
		}
		if mem.ID == "persona" {
			if len(mem.VisibleAgents) != 1 || mem.VisibleAgents[0] != AllAgentsToken {
				t.Fatalf("expected persona memory to stay wildcard, got %v", mem.VisibleAgents)
			}
		}
	}
}

func TestMemoryVisibilityLockAndLibrarySync(t *testing.T) {
	mgr, _, lib, _, _ := setupCompanionTest(t)
	ctx := context.Background()
	snap, err := mgr.EnsureReady(ctx)
	if err != nil {
		t.Fatalf("EnsureReady: %v", err)
	}

	// Populate one all-visible memory and one main-only memory.
	pContent := "偏好极简第一性原理，讨厌描边感。"
	syncOn := true
	if _, err := mgr.UpdateMemory(ctx, "persona", UpdateMemoryInput{Content: &pContent, SyncCLI: &syncOn}); err != nil {
		t.Fatalf("update persona: %v", err)
	}
	bContent := "12/18 熬夜后头疼。"
	if _, err := mgr.UpdateMemory(ctx, "body", UpdateMemoryInput{Content: &bContent}); err != nil {
		t.Fatalf("update body: %v", err)
	}

	// Verify Library synced instruction set exists.
	libView, err := lib.View()
	if err != nil {
		t.Fatalf("library View: %v", err)
	}
	foundSet := false
	for _, s := range libView.InstrSets {
		if s.ID == managedLibraryPrefix+"persona" {
			foundSet = true
			if !strings.Contains(s.Text, pContent) {
				t.Fatalf("expected synced library text to contain persona content, got %q", s.Text)
			}
		}
	}
	if !foundSet {
		t.Fatalf("expected managed library instruction set for persona")
	}

	// Codex in a normal project topic sees persona, NOT body.
	codexPrompt := mgr.BuildPromptContext("codex", "some-other-topic")
	if !strings.Contains(codexPrompt, pContent) {
		t.Fatalf("expected codex prompt to include persona")
	}
	if strings.Contains(codexPrompt, bContent) {
		t.Fatalf("expected codex prompt NOT to leak main-only body memory")
	}

	// Antigravity in daily topic sees both + loops guidance + triage prompt + registered projects.
	projDir := t.TempDir()
	if _, err := mgr.store.EnsureProject(ctx, "clowder-ai-air", projDir); err != nil {
		t.Fatalf("EnsureProject: %v", err)
	}
	if _, err := mgr.CreateLoop(ctx, CreateLoopInput{Title: "头疼回访", WhenLabel: "明天上午"}); err != nil {
		t.Fatalf("CreateLoop: %v", err)
	}
	mainDailyPrompt := mgr.BuildPromptContext("antigravity", snap.Config.TopicID)
	for _, want := range []string{
		pContent,
		bContent,
		"头疼回访",
		"任务分诊入口",
		"topic spawn",
		"--project",
		"project list",
		"clowder-ai-air",
		projDir,
	} {
		if !strings.Contains(mainDailyPrompt, want) {
			t.Fatalf("expected main daily prompt to include %q; got:\n%s", want, mainDailyPrompt)
		}
	}
	if strings.Contains(codexPrompt, "主猫日常陪伴与挂念管理") {
		t.Fatalf("non-daily prompt must not include daily companion triage guidance")
	}

	// Lock persona -> agent write must fail with ErrMemoryLocked, manual edit still allowed.
	locked := false
	if _, err := mgr.UpdateMemory(ctx, "persona", UpdateMemoryInput{AutoUpdate: &locked}); err != nil {
		t.Fatalf("lock persona: %v", err)
	}
	agentEdit := "尝试覆盖锁定记忆"
	if _, err := mgr.UpdateMemory(ctx, "persona", UpdateMemoryInput{Content: &agentEdit, ByAgent: true}); !errors.Is(err, ErrMemoryLocked) {
		t.Fatalf("expected ErrMemoryLocked for agent edit, got %v", err)
	}
	// Turning SyncCLI off removes the managed library set.
	syncOff := false
	if _, err := mgr.UpdateMemory(ctx, "persona", UpdateMemoryInput{SyncCLI: &syncOff}); err != nil {
		t.Fatalf("unsync persona: %v", err)
	}
	libView2, _ := lib.View()
	for _, s := range libView2.InstrSets {
		if s.ID == managedLibraryPrefix+"persona" {
			t.Fatalf("expected managed library set to be removed when syncCli=false")
		}
	}
}

func TestProactiveGateAndDeltaOrganize(t *testing.T) {
	mgr, st, _, sr, now := setupCompanionTest(t)
	ctx := context.Background()
	snap, err := mgr.EnsureReady(ctx)
	if err != nil {
		t.Fatalf("EnsureReady: %v", err)
	}

	// 1. No user messages & no due loops -> OrganizeNow(auto) skips with 0 runner calls.
	res, err := mgr.OrganizeNow(ctx, false)
	if err != nil {
		t.Fatalf("OrganizeNow empty: %v", err)
	}
	if !res.Skipped || sr.calls != 0 {
		t.Fatalf("expected zero-cost skip on empty delta, got res=%+v calls=%d", res, sr.calls)
	}

	// 2. Add a user message in another topic -> OrganizeNow runs once and advances watermark.
	projTopic, err := st.CreateTopic(ctx, store.Topic{Title: "live-lm 讨论", Status: store.TopicIdle}, nil)
	if err != nil {
		t.Fatalf("CreateTopic: %v", err)
	}
	if _, err := st.CreateMessage(ctx, store.Message{
		TopicID:    projTopic.ID,
		SenderType: store.SenderUser,
		SenderName: "用户",
		Content:    "我绝对不要冻结补丁刷分",
		Status:     store.StatusComplete,
	}); err != nil {
		t.Fatalf("CreateMessage: %v", err)
	}
	var seenPrompt string
	sr.fn = func(ctx context.Context, req runtime.RunRequest) {
		seenPrompt = req.Prompt
		txt := "坚持无冻结原语，不加补丁刷分。"
		_, _ = mgr.UpdateMemory(ctx, "northstar", UpdateMemoryInput{Content: &txt, ByAgent: true})
		mgr.RecordAgentProfileUpdated("codex")
		mgr.RecordAgentProfileUpdated("codex") // duplicate should be deduped
	}
	// Calls outside an active organize run must be ignored.
	mgr.RecordAgentProfileUpdated("stale-agent")
	res2, err := mgr.OrganizeNow(ctx, false)
	if err != nil {
		t.Fatalf("OrganizeNow with delta: %v", err)
	}
	if !res2.Ran || sr.calls != 1 || !strings.Contains(seenPrompt, "我绝对不要冻结补丁刷分") {
		t.Fatalf("expected organize to run on delta, res=%+v calls=%d", res2, sr.calls)
	}
	if !strings.Contains(seenPrompt, "当前猫猫画像") || !strings.Contains(seenPrompt, "clowder agent profile set") {
		t.Fatalf("expected organizer prompt to include member profile section and closing CLI instruction:\n%s", seenPrompt)
	}
	if len(res2.UpdatedProfileIDs) != 1 || res2.UpdatedProfileIDs[0] != "codex" {
		t.Fatalf("expected updatedProfileIds=[codex], got %+v", res2.UpdatedProfileIDs)
	}
	if !strings.Contains(res2.Summary, "更新 1 份画像") {
		t.Fatalf("expected organize summary to include profile count, got %q", res2.Summary)
	}
	if snapAfter, err := mgr.Snapshot(ctx); err != nil || snapAfter.Config.LastOrganizeSummary != res2.Summary {
		t.Fatalf("expected persisted LastOrganizeSummary=%q, got %q (err=%v)", res2.Summary, snapAfter.Config.LastOrganizeSummary, err)
	}

	// Verify English prompt closing instruction & English summary formatting too.
	_, enUser := buildOrganizerPrompts(*now, i18n.LocaleEn, snap.Config, snap.Memories, nil, nil, nil)
	if !strings.Contains(enUser, "clowder agent profile set") {
		t.Fatalf("expected English organizer prompt to mention clowder agent profile set:\n%s", enUser)
	}
	if enSum := formatOrganizeSummary(i18n.LocaleEn, 1, 1, 1, true); enSum != "Scanned 1 topic · updated 1 memory · updated 1 profile · 1 proactive check-in" {
		t.Fatalf("unexpected English singular organize summary: %q", enSum)
	}
	if enSum := formatOrganizeSummary(i18n.LocaleEn, 3, 2, 2, false); enSum != "Scanned 3 topics · updated 2 memories · updated 2 profiles" {
		t.Fatalf("unexpected English plural organize summary: %q", enSum)
	}
	if enSum := formatOrganizeSummary(i18n.LocaleEn, 0, 0, 0, false); enSum != "Scanned 0 topics · updated 0 memories" {
		t.Fatalf("unexpected English zero organize summary: %q", enSum)
	}

	// 3. Running again with no new messages skips cleanly.
	res3, err := mgr.OrganizeNow(ctx, false)
	if err != nil || !res3.Skipped || sr.calls != 1 {
		t.Fatalf("expected second organize with no delta to skip, res=%+v calls=%d", res3, sr.calls)
	}

	// 4. Proactive gate: 1st send succeeds, immediate 2nd gated by cooldown, +5h succeeds, +5h 3rd gated by daily cap (2).
	s1, err := mgr.PostProactiveMessage(ctx, "头好点了吗？", "头疼回访")
	if err != nil || !s1.Sent {
		t.Fatalf("1st proactive say should succeed, got %+v err=%v", s1, err)
	}
	msgs, _ := st.ListMessages(ctx, snap.Config.TopicID, 0)
	if len(msgs) != 1 || msgs[0].RoutingNote != "proactive:头疼回访" {
		t.Fatalf("expected proactive routing note, got %+v", msgs)
	}
	s2, err := mgr.PostProactiveMessage(ctx, "第二条", "")
	if err != nil || s2.Sent || !s2.Gated {
		t.Fatalf("expected 2nd immediate say to be cooldown-gated, got %+v err=%v", s2, err)
	}
	*now = now.Add(5 * time.Hour)
	s3, err := mgr.PostProactiveMessage(ctx, "下午三点喝咖啡了吗？", "下午防甜饮")
	if err != nil || !s3.Sent {
		t.Fatalf("expected say after cooldown to succeed, got %+v err=%v", s3, err)
	}
	*now = now.Add(5 * time.Hour)
	s4, err := mgr.PostProactiveMessage(ctx, "第三条", "")
	if err != nil || s4.Sent || !s4.Gated {
		t.Fatalf("expected 3rd say same day to hit daily cap, got %+v err=%v", s4, err)
	}
}
