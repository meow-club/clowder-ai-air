package companion

import (
	"context"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/i18n"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

func TestMain(m *testing.M) {
	restore := i18n.SetHostLocaleForTest(i18n.LocaleZhCN)
	code := m.Run()
	restore()
	os.Exit(code)
}

func TestParseDueAtStructuredAndRejectsInvalid(t *testing.T) {
	now := time.Date(2026, 12, 19, 10, 0, 0, 0, time.UTC)

	// RFC3339 timestamp.
	wantISO := time.Date(2026, 12, 20, 15, 0, 0, 0, time.UTC)
	gotISO, err := ParseDueAt(now, "2026-12-20T15:00:00Z")
	if err != nil || !gotISO.Equal(wantISO) {
		t.Fatalf("ParseDueAt(RFC3339) = (%v, %v), want %v", gotISO, err, wantISO)
	}

	// Machine-readable relative offsets (exact, locale-independent).
	cases := []struct {
		raw  string
		want time.Time
	}{
		{"30m", now.Add(30 * time.Minute)},
		{"2h", now.Add(2 * time.Hour)},
		{"1d", now.Add(24 * time.Hour)},
		{"12d", now.Add(12 * 24 * time.Hour)},
		{"2w", now.Add(14 * 24 * time.Hour)},
	}
	for _, tc := range cases {
		got, err := ParseDueAt(now, tc.raw)
		if err != nil || !got.Equal(tc.want) {
			t.Errorf("ParseDueAt(%q) = (%v, %v), want %v", tc.raw, got, err, tc.want)
		}
	}

	// Natural-language phrases and malformed inputs must be strictly rejected.
	for _, bad := range []string{"", "tomorrow afternoon", "in 12 days", "明天上午", "0d", "-2h", "not-a-date"} {
		if _, err := ParseDueAt(now, bad); err == nil {
			t.Errorf("ParseDueAt(%q) expected error, got nil", bad)
		}
	}

	// CreateLoop and UpdateLoop must reject invalid dueAt rather than silently saving un-triggerable timestamps.
	ctx := context.Background()
	dir := t.TempDir()
	mgr := NewManager(filepath.Join(dir, "companion"), nil, nil, nil, nil)
	mgr.nowFn = func() time.Time { return now }

	if _, err := mgr.CreateLoop(ctx, CreateLoopInput{Title: "bad", DueAt: "not-a-timestamp"}); err == nil {
		t.Fatal("expected CreateLoop to reject malformed dueAt")
	}
	lp, err := mgr.CreateLoop(ctx, CreateLoopInput{Title: "valid", DueAt: "12d"})
	if err != nil {
		t.Fatalf("CreateLoop(12d) failed: %v", err)
	}
	if lp.DueAt != now.Add(12*24*time.Hour).Format(time.RFC3339) {
		t.Fatalf("unexpected CreateLoop(12d) dueAt: %q", lp.DueAt)
	}
	badDue := "tomorrow afternoon"
	if _, err := mgr.UpdateLoop(ctx, lp.ID, UpdateLoopInput{DueAt: &badDue}); err == nil {
		t.Fatal("expected UpdateLoop to reject non-structured dueAt")
	}
	emptyDue := ""
	if _, err := mgr.UpdateLoop(ctx, lp.ID, UpdateLoopInput{DueAt: &emptyDue}); err == nil {
		t.Fatal("expected UpdateLoop to reject empty dueAt without clearing existing schedule")
	}
}

func TestCompanionLocaleSwitchPreservesHistoryAndLocalizesPresetsNonDestructively(t *testing.T) {
	restoreHost := i18n.SetHostLocaleForTest(i18n.LocaleZhCN)
	defer restoreHost()

	ctx := context.Background()
	dir := t.TempDir()
	st, err := store.Open(filepath.Join(dir, "companion-i18n.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()

	if _, err := st.CreateAgent(ctx, store.Agent{
		ID: "antigravity", Name: "Antigravity", DisplayName: "Antigravity", Adapter: "antigravity", Available: true,
	}); err != nil {
		t.Fatal(err)
	}

	mgr := NewManager(filepath.Join(dir, "companion"), st, nil, nil, nil)
	snapZh, err := mgr.EnsureReady(ctx)
	if err != nil {
		t.Fatal(err)
	}
	origTopic, err := st.GetTopic(ctx, snapZh.Config.TopicID)
	if err != nil {
		t.Fatal(err)
	}
	if origTopic.Title != "斑斑 · 日常" {
		t.Fatalf("expected initial zh daily topic title 斑斑 · 日常, got %q", origTopic.Title)
	}

	// Edit one preset's title and content; leave another preset untouched.
	customTitle := "我的专属画像"
	customContent := "保留这段中文历史记忆"
	if _, err := mgr.UpdateMemory(ctx, "persona", UpdateMemoryInput{
		Title:   &customTitle,
		Content: &customContent,
	}); err != nil {
		t.Fatal(err)
	}

	// Switch instance locale to English.
	if err := st.SetLocalePref(ctx, i18n.PrefEn); err != nil {
		t.Fatal(err)
	}

	// EnsureReady MUST NOT overwrite the existing daily topic title in DB.
	snapEn, err := mgr.EnsureReady(ctx)
	if err != nil {
		t.Fatal(err)
	}
	afterTopic, err := st.GetTopic(ctx, snapEn.Config.TopicID)
	if err != nil {
		t.Fatal(err)
	}
	if afterTopic.Title != "斑斑 · 日常" {
		t.Fatalf("switching locale must not rewrite existing daily topic title, got %q", afterTopic.Title)
	}

	// Snapshot localizes untouched preset titles ("projects" -> "Active Projects & Views")
	// while keeping user-edited title & content verbatim.
	byID := map[string]Memory{}
	for _, m := range snapEn.Memories {
		byID[m.ID] = m
	}
	if byID["projects"].Title != "Active Projects & Views" {
		t.Fatalf("expected untouched preset projects title localized to English, got %q", byID["projects"].Title)
	}
	if byID["persona"].Title != customTitle || byID["persona"].Content != customContent {
		t.Fatalf("expected user-edited memory title & content preserved, got %+v", byID["persona"])
	}
}
