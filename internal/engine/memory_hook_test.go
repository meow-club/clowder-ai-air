package engine

import (
	"context"
	"strings"
	"testing"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

func memTestMust(t *testing.T, ok bool, f string, a ...any) {
	t.Helper()
	if !ok {
		t.Fatalf(f, a...)
	}
}
func TestTurnRecorderCallbackAndClear(t *testing.T) {
	t.Parallel()
	eng, st := setupTestEngine(t, func(_ context.Context, _ runtime.RunRequest, emit func(runtime.Event)) {
		emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "已完成本轮"})
	})
	ctx := context.Background()
	proj, err := st.EnsureProject(ctx, "mem-proj", t.TempDir())
	memTestMust(t, err == nil, "project: %v", err)
	tp, err := st.CreateTopic(ctx, store.Topic{Title: "记忆通知测试"}, []string{proj.ID})
	memTestMust(t, err == nil, "topic: %v", err)
	ch := make(chan TurnRecord, 8)
	eng.SetTurnRecorder(func(rec TurnRecord) {
		select {
		case ch <- rec:
		default:
		}
	})
	_, err = eng.PostUserMessage(ctx, PostInput{TopicID: tp.ID, Content: "@claude 请记录本轮结论"})
	memTestMust(t, err == nil, "post: %v", err)
	eng.Wait()
	select {
	case ev := <-ch:
		memTestMust(t, ev.Kind == "turn" && ev.TopicID == tp.ID && ev.AgentID == "claude" && ev.MessageID != "" && strings.Contains(ev.AssistantText, "已完成本轮") && ev.Project == tp.Projects[0].Path && ev.Channel == "public", "unexpected event: %+v", ev)
	case <-time.After(time.Second):
		t.Fatal("turn event missing")
	}
	full := make(chan TurnRecord, 1)
	full <- TurnRecord{Kind: "sentinel"}
	eng.SetTurnRecorder(func(rec TurnRecord) {
		select {
		case full <- rec:
		default:
		}
	})
	start := time.Now()
	_, err = eng.PostUserMessage(ctx, PostInput{TopicID: tp.ID, Content: "@claude 再记一次"})
	memTestMust(t, err == nil, "post: %v", err)
	eng.Wait()
	memTestMust(t, time.Since(start) < 2*time.Second && (<-full).Kind == "sentinel", "full channel blocked or dropped sentinel")
	eng.SetTurnRecorder(nil)
}
func TestSystemPromptIncludesBuiltinMemoryCommands(t *testing.T) {
	t.Parallel()
	self := store.Agent{ID: "agent-1", Name: "cat", Adapter: "mock"}
	topic := store.Topic{ID: "topic-1", Title: "记忆提示词"}
	for _, goos := range []string{"windows", "linux"} {
		prompt := buildSystemPromptForOS(self, topic, []store.Agent{self}, true, nil, "", TopicLineageContext{}, goos)
		english := buildSystemPromptForOSEn(self, topic, []store.Agent{self}, true, nil, "", TopicLineageContext{}, goos)
		cmd := `"$CLOWDER_BIN"`
		if goos == "windows" {
			cmd = `& "$env:CLOWDER_BIN"`
		}
		for _, sub := range []string{"memory search", "memory save", "memory forget", "memory list", "memory dream", "memory status"} {
			memTestMust(t, strings.Contains(prompt, cmd+" "+sub) && strings.Contains(english, "`"+cmd+" "+sub), "%s prompt missing %s", goos, sub)
		}
	}
}
