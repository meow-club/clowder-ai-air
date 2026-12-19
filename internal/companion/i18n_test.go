package companion

import (
	"context"
	"path/filepath"
	"testing"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/i18n"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

func TestInferDueAtBilingualParity(t *testing.T) {
	// Fixed clock: Saturday 2026-12-19 10:00:00 local time.
	now := time.Date(2026, 12, 19, 10, 0, 0, 0, time.Local)
	pairs := [][2]string{
		{"今天下午", "this afternoon"},
		{"今晚", "tonight"},
		{"明天上午", "tomorrow morning"},
		{"后天上午", "day after tomorrow"},
		{"3 天后", "in 3 days"},
		{"本周末", "this weekend"},
	}
	for _, pair := range pairs {
		zhDue := inferDueAt(now, pair[0])
		enDue := inferDueAt(now, pair[1])
		if !zhDue.Equal(enDue) {
			t.Errorf("inferDueAt parity mismatch for %q vs %q: zh=%s en=%s", pair[0], pair[1], zhDue, enDue)
		}
		if !zhDue.After(now) {
			t.Errorf("expected future due time for %q, got %s", pair[0], zhDue)
		}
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
