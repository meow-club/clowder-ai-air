package engine

import (
	"context"
	"strings"
	"testing"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/memory"
	"github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

func TestMemoryNotifierNonBlockingDropAndArchive(t *testing.T) {
	eng, st := setupTestEngine(t, func(_ context.Context, _ runtime.RunRequest, emit func(runtime.Event)) {
		emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "已完成本轮"})
	})
	ctx := context.Background()
	proj, err := st.EnsureProject(ctx, "mem-proj", "/tmp/mem-proj")
	if err != nil {
		t.Fatal(err)
	}
	tp, err := st.CreateTopic(ctx, store.Topic{Title: "记忆通知测试"}, []string{proj.ID})
	if err != nil {
		t.Fatal(err)
	}
	ch := make(chan memory.Event, 8)
	eng.SetMemoryNotifier(ch)

	if _, err := eng.PostUserMessage(ctx, PostInput{TopicID: tp.ID, Content: "@claude 请记录本轮结论"}); err != nil {
		t.Fatal(err)
	}
	eng.Wait()
	var got *memory.Event
	select {
	case ev := <-ch:
		got = &ev
	case <-time.After(time.Second):
		t.Fatal("turn completion did not emit memory event")
	}
	if got.Kind != "turn" || got.TopicID != tp.ID || got.AgentID != "claude" || got.MessageID == "" ||
		!strings.Contains(got.AssistantText, "已完成本轮") || got.Project != tp.Projects[0].Path || got.Channel != "public" {
		t.Fatalf("unexpected turn memory event: %+v", got)
	}

	// Full channel must drop without blocking the turn hot path.
	full := make(chan memory.Event, 1)
	full <- memory.Event{Kind: "sentinel"}
	eng.SetMemoryNotifier(full)
	start := time.Now()
	if _, err := eng.PostUserMessage(ctx, PostInput{TopicID: tp.ID, Content: "@claude 再记一次"}); err != nil {
		t.Fatal(err)
	}
	eng.Wait()
	if elapsed := time.Since(start); elapsed > 2*time.Second {
		t.Fatalf("full memory channel blocked turn: %v", elapsed)
	}
	if ev := <-full; ev.Kind != "sentinel" {
		t.Fatalf("full channel should drop new event, kept %+v", ev)
	}

	// ArchiveTopic emits an archive event non-blockingly.
	empty := make(chan memory.Event, 4)
	eng.SetMemoryNotifier(empty)
	if _, err := eng.ArchiveTopic(ctx, tp.ID); err != nil {
		t.Fatalf("archive: %v", err)
	}
	select {
	case ev := <-empty:
		if ev.Kind != "archive" || ev.TopicID != tp.ID {
			t.Fatalf("unexpected archive event: %+v", ev)
		}
	case <-time.After(time.Second):
		t.Fatal("archive did not emit memory event")
	}

	// Nil notifier is safe.
	eng.SetMemoryNotifier(nil)
	eng.notifyMemory(memory.Event{Kind: "turn", TopicID: "x"})
}
