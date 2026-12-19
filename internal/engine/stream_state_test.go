package engine

import (
	"context"
	"testing"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

func TestStreamingHydrationAndPersistenceMidTurn(t *testing.T) {
	midTurnReady := make(chan struct{})
	releaseTurn := make(chan struct{})

	eng, st := setupTestEngine(t, func(ctx context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
		emit(runtime.Event{Kind: runtime.EventSessionInit, SessionID: "s-stream"})
		emit(runtime.Event{Kind: runtime.EventThinkingDelta, Text: "先定位问题"})
		emit(runtime.Event{Kind: runtime.EventToolUse, ToolUseID: "tool-1", ToolName: "Read", ToolInput: `{"file_path":"a.go"}`})
		exit0 := 0
		emit(runtime.Event{Kind: runtime.EventToolResult, ToolUseID: "tool-1", ToolName: "Read", ToolOutput: "ok", ToolStatus: "ok", ToolExitCode: &exit0})
		emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "已经定位到一半"})
		close(midTurnReady)

		select {
		case <-releaseTurn:
		case <-ctx.Done():
			return
		}
		emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "，修复完成。"})
	})

	ctx := context.Background()
	tp, err := st.CreateTopic(ctx, store.Topic{Title: "切换话题保留流"}, nil)
	if err != nil {
		t.Fatalf("create topic: %v", err)
	}

	if _, err := eng.PostUserMessage(ctx, PostInput{TopicID: tp.ID, Content: "@claude 开始排查"}); err != nil {
		t.Fatalf("post: %v", err)
	}

	select {
	case <-midTurnReady:
	case <-time.After(3 * time.Second):
		t.Fatalf("timed out waiting for mid-turn state")
	}

	// 1. HydrateStreamingMessages returns full in-memory progress immediately.
	// Wait briefly for the engine's event-reader goroutine to drain the buffered channel.
	var live store.Message
	hydrateDeadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(hydrateDeadline) {
		rawMsgs, err := st.ListMessages(ctx, tp.ID, 0)
		if err != nil {
			t.Fatalf("list raw messages: %v", err)
		}
		eng.HydrateStreamingMessages(tp.ID, rawMsgs)
		if len(rawMsgs) == 2 && rawMsgs[1].Content == "已经定位到一半" {
			live = rawMsgs[1]
			break
		}
		time.Sleep(10 * time.Millisecond)
	}
	if live.ID == "" {
		t.Fatalf("timed out waiting for hydrated partial content")
	}
	if live.Status != store.StatusStreaming {
		t.Fatalf("expected streaming status, got %q", live.Status)
	}
	if live.Content != "已经定位到一半" {
		t.Fatalf("expected hydrated partial content, got %q", live.Content)
	}
	if live.Thinking != "先定位问题" {
		t.Fatalf("expected hydrated thinking, got %q", live.Thinking)
	}
	if len(live.ToolEvents) != 3 {
		t.Fatalf("expected 3 hydrated toolEvents (thinking + tool_use + tool_result), got %d: %+v", len(live.ToolEvents), live.ToolEvents)
	}
	if live.StreamRev <= 0 {
		t.Fatalf("expected positive streamRev, got %d", live.StreamRev)
	}

	// 2. FlushActiveStreams persists partial progress into SQLite before completion.
	eng.FlushActiveStreams()
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		persisted, pErr := st.ListMessages(ctx, tp.ID, 0)
		if pErr == nil && len(persisted) == 2 && len(persisted[1].ToolEvents) == 3 && persisted[1].Thinking == "先定位问题" {
			break
		}
		time.Sleep(15 * time.Millisecond)
	}
	persisted, err := st.ListMessages(ctx, tp.ID, 0)
	if err != nil {
		t.Fatalf("list persisted: %v", err)
	}
	if persisted[1].Thinking != "先定位问题" || len(persisted[1].ToolEvents) != 3 {
		t.Fatalf("expected flushed SQLite progress, got thinking=%q tools=%+v", persisted[1].Thinking, persisted[1].ToolEvents)
	}

	close(releaseTurn)
	eng.Wait()

	// 3. After completion, stream buffer is cleaned up and message is finalized.
	finalMsgs, err := st.ListMessages(ctx, tp.ID, 0)
	if err != nil {
		t.Fatalf("list final: %v", err)
	}
	eng.HydrateStreamingMessages(tp.ID, finalMsgs)
	if finalMsgs[1].Status != store.StatusComplete || finalMsgs[1].Content != "已经定位到一半，修复完成。" {
		t.Fatalf("unexpected finalized message: %+v", finalMsgs[1])
	}
	if finalMsgs[1].StreamRev != 0 {
		t.Fatalf("expected completed message streamRev=0, got %d", finalMsgs[1].StreamRev)
	}
}

func TestInterleavedTextOffsetsAndSegmentSeparators(t *testing.T) {
	eng, st := setupTestEngine(t, func(ctx context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
		emit(runtime.Event{Kind: runtime.EventSessionInit, SessionID: "s-interleave"})
		emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "🚀 已推送分支。"})
		emit(runtime.Event{Kind: runtime.EventToolUse, ToolUseID: "t1", ToolName: "Bash", ToolInput: `{"command":"git push"}`})
		exit0 := 0
		emit(runtime.Event{Kind: runtime.EventToolResult, ToolUseID: "t1", ToolName: "Bash", ToolOutput: "ok", ToolStatus: "ok", ToolExitCode: &exit0})
		// Next text segment has no leading newline -> engine must auto-insert \n\n so sentences don't glue together.
		emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "发现竞态。\n"})
		emit(runtime.Event{Kind: runtime.EventToolUse, ToolUseID: "t2", ToolName: "Edit", ToolInput: `{"file_path":"a.go"}`})
		emit(runtime.Event{Kind: runtime.EventToolResult, ToolUseID: "t2", ToolName: "Edit", ToolOutput: "ok", ToolStatus: "ok", ToolExitCode: &exit0})
		// Previous segment ended with \n -> should NOT double-insert \n\n.
		emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "已修复完成。"})
	})

	ctx := context.Background()
	tp, err := st.CreateTopic(ctx, store.Topic{Title: "交替时间线偏移测试"}, nil)
	if err != nil {
		t.Fatalf("create topic: %v", err)
	}
	if _, err := eng.PostUserMessage(ctx, PostInput{TopicID: tp.ID, Content: "@claude 开始"}); err != nil {
		t.Fatalf("post: %v", err)
	}
	eng.Wait()

	msgs, err := st.ListMessages(ctx, tp.ID, 0)
	if err != nil {
		t.Fatalf("list: %v", err)
	}
	if len(msgs) != 2 {
		t.Fatalf("expected 2 messages, got %d", len(msgs))
	}
	got := msgs[1]
	wantContent := "🚀 已推送分支。\n\n发现竞态。\n已修复完成。"
	if got.Content != wantContent {
		t.Fatalf("unexpected content:\n got: %q\nwant: %q", got.Content, wantContent)
	}
	if len(got.ToolEvents) != 4 {
		t.Fatalf("expected 4 tool events, got %d: %+v", len(got.ToolEvents), got.ToolEvents)
	}
	// "🚀 已推送分支。" has 2 UTF-16 code units for 🚀 + 7 BMP chars = 9.
	wantOff1 := utf16CodeUnitLen("🚀 已推送分支。")
	wantOff2 := utf16CodeUnitLen("🚀 已推送分支。\n\n发现竞态。\n")
	if got.ToolEvents[0].TextOffset != wantOff1 || got.ToolEvents[1].TextOffset != wantOff1 {
		t.Fatalf("expected t1 TextOffset=%d, got use=%d result=%d", wantOff1, got.ToolEvents[0].TextOffset, got.ToolEvents[1].TextOffset)
	}
	if got.ToolEvents[2].TextOffset != wantOff2 || got.ToolEvents[3].TextOffset != wantOff2 {
		t.Fatalf("expected t2 TextOffset=%d, got use=%d result=%d", wantOff2, got.ToolEvents[2].TextOffset, got.ToolEvents[3].TextOffset)
	}
}

func TestEngineStreamsAndPersistsReroutedModelAndEffortSnapshot(t *testing.T) {
	reroutedCh := make(chan struct{})
	releaseTurn := make(chan struct{})

	eng, st := setupTestEngine(t, func(ctx context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
		emit(runtime.Event{Kind: runtime.EventSessionInit, SessionID: "s-codex-1", Model: "gpt-6.3-astra"})
		emit(runtime.Event{Kind: runtime.EventModelUpdate, FromModel: "gpt-6.3-astra", Model: "gpt-6-luna"})
		emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "已由实际模型完成回复。"})
		close(reroutedCh)
		<-releaseTurn
		// Even if a trailing EventUsage still reports the requested slug, rerouted actual model must win.
		emit(runtime.Event{Kind: runtime.EventUsage, Model: "gpt-6.3-astra", InputTokens: 200, OutputTokens: 50})
	})

	ctx := context.Background()
	tp, err := st.CreateTopic(ctx, store.Topic{
		Title:        "服务端改模快照测试",
		AgentEfforts: map[string]string{"codex": "xhigh"},
	}, nil)
	if err != nil {
		t.Fatalf("create topic: %v", err)
	}
	sub, unsub := eng.Broker().Subscribe(tp.ID)
	defer unsub()

	if _, err := eng.PostUserMessage(ctx, PostInput{TopicID: tp.ID, Content: "@codex 检查"}); err != nil {
		t.Fatalf("post: %v", err)
	}

	<-reroutedCh

	// Verify live hydration exposes actual rerouted model and topic effort snapshot mid-stream.
	deadline := time.Now().Add(2 * time.Second)
	hydratedOK := false
	for time.Now().Before(deadline) {
		msgs, listErr := st.ListMessages(ctx, tp.ID, 0)
		if listErr == nil && len(msgs) >= 2 {
			eng.HydrateStreamingMessages(tp.ID, msgs)
			u := msgs[1].Usage
			if u != nil && u.Model == "gpt-6-luna" && u.RequestedModel == "gpt-6.3-astra" && u.ReasoningEffort == "xhigh" && u.EffortSource == "topic" {
				hydratedOK = true
				break
			}
		}
		time.Sleep(10 * time.Millisecond)
	}
	if !hydratedOK {
		t.Fatalf("expected HydrateStreamingMessages to reflect live rerouted usage mid-stream")
	}

	close(releaseTurn)
	eng.Wait()

	// Verify SSE emitted message_usage_updated with rerouted actual model.
	sawLiveUsageUpdate := false
drainSSE:
	for {
		select {
		case ev := <-sub:
			if ev.Type == "message_usage_updated" {
				if data, ok := ev.Data.(map[string]any); ok {
					if u, ok := data["usage"].(*store.Usage); ok && u != nil && u.Model == "gpt-6-luna" && u.RequestedModel == "gpt-6.3-astra" {
						sawLiveUsageUpdate = true
					}
				}
			}
		default:
			break drainSSE
		}
	}
	if !sawLiveUsageUpdate {
		t.Fatalf("expected SSE message_usage_updated with rerouted model gpt-6-luna")
	}

	// Verify persisted message retains actual rerouted model and effort snapshot.
	finalMsgs, err := st.ListMessages(ctx, tp.ID, 0)
	if err != nil {
		t.Fatalf("list final: %v", err)
	}
	if len(finalMsgs) != 2 || finalMsgs[1].Usage == nil {
		t.Fatalf("unexpected final messages: %+v", finalMsgs)
	}
	u := finalMsgs[1].Usage
	if u.Model != "gpt-6-luna" || u.RequestedModel != "gpt-6.3-astra" || u.ReasoningEffort != "xhigh" || u.EffortSource != "topic" {
		t.Fatalf("unexpected finalized usage snapshot: %+v", u)
	}
}

func TestLiveUsageAcrossRetriesAndSegments(t *testing.T) {
	for _, mode := range []string{"retry", "steer"} {
		t.Run(mode, func(t *testing.T) {
			ctx := context.Background()
			first := make(chan struct{})
			eng, st := setupSteerTestEngine(t, func(ctx context.Context, req runtime.RunRequest, steer <-chan string, emit func(runtime.Event)) {
				emit(runtime.Event{Kind: runtime.EventSessionInit, SessionID: "session", Model: "test-model"})
				select {
				case <-first:
					emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "after"})
					emit(runtime.Event{Kind: runtime.EventUsage, InputTokens: 20, OutputTokens: 2})
					return
				default:
				}
				emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "before"})
				emit(runtime.Event{Kind: runtime.EventUsage, InputTokens: 5})
				emit(runtime.Event{Kind: runtime.EventUsage, InputTokens: 10, OutputTokens: 1, CacheReadTokens: 4, CacheWriteTokens: 2, ReasoningTokens: 1})
				close(first)
				if mode == "retry" {
					emit(runtime.Event{Kind: runtime.EventError, Err: "transport error (NotFound, HTTP 404): Requested entity was not found.: NOT_FOUND (code 404): Requested entity was not found."})
					return
				}
				select {
				case <-steer:
				case <-ctx.Done():
					return
				case <-time.After(5 * time.Second):
					return
				}
				emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "after"})
				emit(runtime.Event{Kind: runtime.EventUsage, InputTokens: 30, OutputTokens: 3, CacheReadTokens: 4, CacheWriteTokens: 2, ReasoningTokens: 1})
			})
			eng.SetTransientRetryDelays([]time.Duration{time.Millisecond})
			tp, err := st.CreateTopic(ctx, store.Topic{Title: "live usage"}, nil)
			if err != nil {
				t.Fatal(err)
			}
			sub, unsubscribe := eng.Broker().Subscribe(tp.ID)
			defer unsubscribe()
			post := func(text string) {
				if _, err := eng.PostUserMessage(ctx, PostInput{TopicID: tp.ID, Content: "@claude " + text}); err != nil {
					t.Fatal(err)
				}
			}
			var live []int
			sealed := false
			collect := func(ev SSEEvent) {
				switch ev.Type {
				case "message_usage_updated":
					u := ev.Data.(map[string]any)["usage"].(*store.Usage)
					if u.InputTokens > 0 {
						live = append(live, u.InputTokens)
					}
				case "message_done":
					if m, ok := ev.Data.(store.Message); ok && m.Content == "before" {
						sealed = true
						if u := m.Usage; u == nil || u.Model != "test-model" || u.InputTokens+u.OutputTokens+u.CacheReadTokens+u.CacheWriteTokens+u.ReasoningTokens != 0 {
							t.Fatalf("sealed usage: %+v", u)
						}
					}
				}
			}
			post("start")
			if mode == "steer" {
				// Wait for the engine to publish the first segment's usage before steering.
				deadline := time.After(5 * time.Second)
				for len(live) == 0 || live[len(live)-1] != 10 {
					select {
					case ev := <-sub:
						collect(ev)
					case <-deadline:
						t.Fatalf("waiting for first segment usage, live=%v", live)
					}
				}
				post("continue")
			}
			eng.Wait()
			for len(sub) > 0 {
				collect(<-sub)
			}
			if len(live) != 3 || live[0] != 5 || live[1] != 10 || live[2] != 30 || (mode == "steer" && !sealed) {
				t.Fatalf("live=%v sealed=%v", live, sealed)
			}
			msgs, err := st.ListMessages(ctx, tp.ID, 0)
			if err != nil {
				t.Fatal(err)
			}
			for i, m := range msgs {
				if i < len(msgs)-1 {
					if m.Usage != nil && m.Usage.InputTokens != 0 {
						t.Fatalf("earlier usage: %+v", m.Usage)
					}
					continue
				}
				if u := m.Usage; u == nil || u.InputTokens != 30 || u.OutputTokens != 3 || u.CacheReadTokens != 4 || u.CacheWriteTokens != 2 || u.ReasoningTokens != 1 {
					t.Fatalf("final usage: %+v", u)
				}
			}
		})
	}
}
