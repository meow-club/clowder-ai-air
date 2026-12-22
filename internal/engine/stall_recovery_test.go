package engine

import (
	"context"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

func countStallSummaries(msgs []store.Message) int {
	n := 0
	for _, m := range msgs {
		if m.SenderType == store.SenderSystem && strings.Contains(m.Content, "自动止损异常摘要") {
			n++
		}
	}
	return n
}

func findStallSummaries(msgs []store.Message) []store.Message {
	var out []store.Message
	for _, m := range msgs {
		if m.SenderType == store.SenderSystem && strings.Contains(m.Content, "自动止损异常摘要") {
			out = append(out, m)
		}
	}
	return out
}

func TestStallRecoveryBudgetChainAndHumanReset(t *testing.T) {
	t.Parallel()
	clock := newFakeStallClock(time.Now().UTC())
	var engRef *Engine
	var topicID string
	var pmCalls, nextCalls atomic.Int32
	pmPrompts := make(chan string, 4)
	nextStarted := make(chan int, 4)
	workerStarted := make(chan struct{})
	runner := runtime.NewMockRunner()
	runner.SteerHandler = func(runCtx context.Context, req runtime.RunRequest, steerCh <-chan string, emit func(runtime.Event)) {
		emit(runtime.Event{Kind: runtime.EventSessionInit, SessionID: "sess-" + req.AgentID})
		switch req.AgentID {
		case "worker":
			close(workerStarted)
			for {
				select {
				case <-steerCh:
				case <-runCtx.Done():
					return
				}
			}
		case "next":
			n := int(nextCalls.Add(1))
			nextStarted <- n
			for {
				select {
				case <-steerCh:
				case <-runCtx.Done():
					return
				}
			}
		case "pm":
			n := pmCalls.Add(1)
			pmPrompts <- req.Prompt
			if n == 1 {
				if _, err := engRef.QueueHandoff(runCtx, QueueHandoffInput{
					TopicID:     topicID,
					FromAgentID: "pm",
					Targets:     []string{"next"},
					Goal:        "接棒继续处理",
					ThenNotify:  "pm",
				}); err != nil {
					t.Errorf("QueueHandoff failed: %v", err)
				}
				emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "已核查并交给 next"})
			} else {
				emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "已再次接管"})
			}
		}
	}
	eng, st := newStallMockEngine(t, clock, runner,
		store.Agent{ID: "pm", Name: "pm", DisplayName: "PM", Available: true},
		store.Agent{ID: "worker", Name: "worker", DisplayName: "Worker", Available: true},
		store.Agent{ID: "next", Name: "next", DisplayName: "Next", Available: true},
	)
	engRef = eng
	ctx := context.Background()
	tp, err := st.CreateTopic(ctx, store.Topic{Title: "预算链与人类重置", LeadAgentID: "pm"}, nil)
	if err != nil {
		t.Fatal(err)
	}
	topicID = tp.ID
	base := clock.Now()
	if _, err := eng.PostUserMessage(ctx, PostInput{TopicID: tp.ID, Content: "@worker 开工"}); err != nil {
		t.Fatal(err)
	}
	<-workerStarted
	clock.Advance(30 * time.Minute)
	waitStallUntil(t, 4*time.Second, "first recovery to PM triggers next handoff", func() bool {
		return pmCalls.Load() == 1 && nextCalls.Load() == 1 && len(eng.ActiveAgentStates(tp.ID)) > 0
	})
	// next started at fake base+30m.
	waitStallUntil(t, 3*time.Second, "next active", func() bool {
		stt, ok := eng.ActiveAgentStates(tp.ID)["next"]
		return ok && stt.LastProgressAt != nil && stt.LastProgressAt.Equal(base.Add(30*time.Minute))
	})
	select {
	case n := <-nextStarted:
		if n != 1 {
			t.Fatalf("expected next turn 1, got %d", n)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("next turn 1 did not signal start")
	}
	firstPrompt := <-pmPrompts
	if !strings.Contains(firstPrompt, "自动止损异常摘要") {
		t.Fatalf("first PM prompt missing summary:\n%s", firstPrompt)
	}
	msgs1 := mustListMessages(t, st, tp.ID)
	if got := countStallSummaries(msgs1); got != 1 {
		t.Fatalf("expected exactly 1 stall summary after first recovery, got %d", got)
	}
	summaries1 := findStallSummaries(msgs1)
	if !hasStallRecoveryMarker(summaries1[0].RoutingNote) {
		t.Fatalf("summary routing note missing marker: %q", summaries1[0].RoutingNote)
	}

	// next has inherited the marker via trigger_message_id chain; its stall must NOT trigger a second recovery.
	clock.Advance(30 * time.Minute)
	waitStallUntil(t, 4*time.Second, "second stall exhausts budget without waking PM", func() bool {
		return len(eng.ActiveAgents(tp.ID)) == 0
	})
	eng.Wait()
	if pmCalls.Load() != 1 {
		t.Fatalf("budget exhausted should block automatic recovery; PM calls=%d", pmCalls.Load())
	}
	if got := countStallSummaries(mustListMessages(t, st, tp.ID)); got != 1 {
		t.Fatalf("budget exhausted should not create second summary, got %d", got)
	}
	tpAfter, _ := st.GetTopic(ctx, tp.ID)
	if tpAfter.Status != store.TopicError {
		t.Fatalf("expected error inbox after budget exhausted, got %q (%q)", tpAfter.Status, tpAfter.StatusNote)
	}

	// Human posts a new message -> new chain resets budget -> recovery allowed again.
	if _, err := eng.PostUserMessage(ctx, PostInput{TopicID: tp.ID, Content: "@next 新任务"}); err != nil {
		t.Fatal(err)
	}
	select {
	case n := <-nextStarted:
		if n != 2 {
			t.Fatalf("expected next turn 2, got %d", n)
		}
	case <-time.After(4 * time.Second):
		t.Fatal("next did not start after human reset message")
	}
	waitStallUntil(t, 3*time.Second, "next turn 2 active", func() bool {
		stt, ok := eng.ActiveAgentStates(tp.ID)["next"]
		return ok && stt.LastProgressAt != nil && stt.LastProgressAt.Equal(base.Add(60*time.Minute))
	})
	clock.Advance(30 * time.Minute)
	waitStallUntil(t, 4*time.Second, "human reset enables a new recovery", func() bool {
		return pmCalls.Load() == 2 && len(eng.ActiveAgents(tp.ID)) == 0
	})
	eng.Wait()
	if got := countStallSummaries(mustListMessages(t, st, tp.ID)); got != 2 {
		t.Fatalf("expected second stall summary after human reset, got %d", got)
	}
	msgsFinal := mustListMessages(t, st, tp.ID)
	var pmMsgs int
	for _, m := range msgsFinal {
		if m.SenderType == store.SenderAgent && m.AgentID == "pm" {
			pmMsgs++
			if !hasStallRecoveryMarker(m.RoutingNote) {
				t.Fatalf("PM recovery reply must inherit marker, got routingNote=%q", m.RoutingNote)
			}
		}
	}
	if pmMsgs != 2 {
		t.Fatalf("expected 2 PM replies, got %d", pmMsgs)
	}
	<-pmPrompts
}

func TestStallRecoveryQueuedPersistentMarkerInherited(t *testing.T) {
	t.Parallel()
	clock := newFakeStallClock(time.Now().UTC())
	pmStarted := make(chan struct{})
	workerStarted := make(chan struct{})
	pmProgress := make(chan struct{}, 1)
	pmFinish := make(chan struct{})
	pmRecoveryStarted := make(chan struct{}, 1)
	var pmCalls atomic.Int32
	var pmSecondPrompt atomic.Value
	runner := runtime.NewMockRunner()
	runner.SteerHandler = func(runCtx context.Context, req runtime.RunRequest, steerCh <-chan string, emit func(runtime.Event)) {
		emit(runtime.Event{Kind: runtime.EventSessionInit, SessionID: "sess-" + req.AgentID})
		switch req.AgentID {
		case "worker":
			close(workerStarted)
			for {
				select {
				case <-steerCh:
				case <-runCtx.Done():
					return
				}
			}
		case "pm":
			n := pmCalls.Add(1)
			if n == 1 {
				close(pmStarted)
				for {
					select {
					case <-pmProgress:
						emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "pm still working"})
					case <-pmFinish:
						emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "pm first done"})
						return
					case <-runCtx.Done():
						return
					}
				}
			}
			pmSecondPrompt.Store(req.Prompt)
			pmRecoveryStarted <- struct{}{}
			emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "已处理异常摘要"})
		}
	}
	eng, st := newStallMockEngine(t, clock, runner,
		store.Agent{ID: "pm", Name: "pm", DisplayName: "PM", Available: true},
		store.Agent{ID: "worker", Name: "worker", DisplayName: "Worker", Available: true},
	)
	ctx := context.Background()
	tp, err := st.CreateTopic(ctx, store.Topic{Title: "持久队列继承预算", LeadAgentID: "pm"}, nil)
	if err != nil {
		t.Fatal(err)
	}
	base := clock.Now()
	if _, err := eng.PostUserMessage(ctx, PostInput{TopicID: tp.ID, Content: "@pm 先干长活"}); err != nil {
		t.Fatal(err)
	}
	<-pmStarted
	if _, err := eng.PostUserMessage(ctx, PostInput{TopicID: tp.ID, Content: "@worker 干活"}); err != nil {
		t.Fatal(err)
	}
	<-workerStarted
	// Keep PM alive past the worker's stop deadline.
	clock.Advance(20 * time.Minute)
	pmProgress <- struct{}{}
	waitStallUntil(t, 3*time.Second, "PM progress recorded at +20m", func() bool {
		stt, ok := eng.ActiveAgentStates(tp.ID)["pm"]
		return ok && stt.LastProgressAt != nil && stt.LastProgressAt.Equal(base.Add(20*time.Minute))
	})
	clock.Advance(10 * time.Minute)
	waitStallUntil(t, 4*time.Second, "worker auto-stop queues recovery behind busy PM", func() bool {
		qs, err := st.GetTopicQueueState(ctx, tp.ID)
		if err != nil || len(qs.Items) == 0 {
			return false
		}
		for _, it := range qs.Items {
			if len(it.PendingTargets) == 1 && it.PendingTargets[0] == "pm" && hasStallRecoveryMarker(it.RoutingNote) {
				return true
			}
		}
		return false
	})
	qs, err := st.GetTopicQueueState(ctx, tp.ID)
	if err != nil {
		t.Fatal(err)
	}
	var entry store.QueueEntry
	found := false
	for _, it := range qs.Items {
		if len(it.PendingTargets) == 1 && it.PendingTargets[0] == "pm" {
			entry = it
			found = true
		}
	}
	if !found || !hasStallRecoveryMarker(entry.RoutingNote) {
		t.Fatalf("expected persisted queue entry with stall recovery marker, got %+v", qs.Items)
	}
	if !strings.Contains(entry.HandoffGoal, "自动止损异常摘要") || !strings.Contains(entry.HandoffGoal, "严禁直接复制原任务重跑") {
		t.Fatalf("queued recovery goal missing summary/instruction: %q", entry.HandoffGoal)
	}
	if entry.SourceMessageID == "" {
		t.Fatal("queued recovery entry must reference the persisted summary message")
	}
	srcMsg, err := st.GetMessage(ctx, entry.SourceMessageID)
	if err != nil || !hasStallRecoveryMarker(srcMsg.RoutingNote) ||
		!strings.Contains(srcMsg.RoutingNote, "outcome=queued") ||
		!strings.Contains(srcMsg.RoutingNote, "target=pm") ||
		!strings.Contains(srcMsg.RoutingNote, "agent=worker") ||
		!strings.Contains(srcMsg.RoutingNote, "msg=") {
		t.Fatalf("recovery summary message must carry marker in DB: %+v err=%v", srcMsg, err)
	}

	// Release PM: persisted queue drains and PM's recovery turn inherits the marker.
	close(pmFinish)
	select {
	case <-pmRecoveryStarted:
	case <-time.After(4 * time.Second):
		t.Fatal("queued recovery did not drain after PM became idle")
	}
	waitStallUntil(t, 4*time.Second, "PM recovery turn completes", func() bool {
		return len(eng.ActiveAgents(tp.ID)) == 0
	})
	eng.Wait()
	if pmCalls.Load() != 2 {
		t.Fatalf("expected exactly 2 PM calls, got %d", pmCalls.Load())
	}
	prompt, _ := pmSecondPrompt.Load().(string)
	if !strings.Contains(prompt, "自动止损异常摘要") || !strings.Contains(prompt, "严禁直接复制原任务重跑") {
		t.Fatalf("recovery prompt missing summary/instruction:\n%s", prompt)
	}
	var pmReplies []store.Message
	for _, m := range mustListMessages(t, st, tp.ID) {
		if m.SenderType == store.SenderAgent && m.AgentID == "pm" {
			pmReplies = append(pmReplies, m)
		}
	}
	if len(pmReplies) != 2 || !hasStallRecoveryMarker(pmReplies[1].RoutingNote) {
		t.Fatalf("expected recovery reply to carry marker, got %+v", pmReplies)
	}
}

func TestStallParallelRecoveryDedupeAndSuppressReturnIndependence(t *testing.T) {
	t.Parallel()
	clock := newFakeStallClock(time.Now().UTC())
	var engRef *Engine
	var topicID string
	pmCalls := make(chan string, 4)
	codexStarted := make(chan struct{})
	var codexOnce sync.Once
	runner := runtime.NewMockRunner()
	runner.SteerHandler = func(runCtx context.Context, req runtime.RunRequest, steerCh <-chan string, emit func(runtime.Event)) {
		emit(runtime.Event{Kind: runtime.EventSessionInit, SessionID: "sess-" + req.AgentID})
		switch req.AgentID {
		case "codex":
			codexOnce.Do(func() { close(codexStarted) })
			for {
				select {
				case <-steerCh:
				case <-runCtx.Done():
					return
				}
			}
		case "gemini":
			if _, err := engRef.PingHuman(runCtx, PingHumanInput{
				TopicID:     topicID,
				FromAgentID: "gemini",
				Reason:      "并行发现取舍需确认",
			}); err != nil {
				t.Errorf("PingHuman failed: %v", err)
			}
			emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "gemini 并行完成"})
		case "pm":
			pmCalls <- req.Prompt
			emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "PM 已收齐核查"})
		}
	}
	eng, st := newStallMockEngine(t, clock, runner,
		store.Agent{ID: "pm", Name: "pm", DisplayName: "PM", Available: true},
		store.Agent{ID: "codex", Name: "codex", DisplayName: "Codex", Available: true},
		store.Agent{ID: "gemini", Name: "gemini", DisplayName: "Gemini", Available: true},
	)
	engRef = eng
	ctx := context.Background()
	tp, err := st.CreateTopic(ctx, store.Topic{Title: "并行止损去重", LeadAgentID: "pm"}, nil)
	if err != nil {
		t.Fatal(err)
	}
	topicID = tp.ID
	trigger, err := st.CreateMessage(ctx, store.Message{TopicID: tp.ID, SenderType: store.SenderUser, Content: "并行执行"})
	if err != nil {
		t.Fatal(err)
	}
	eng.dispatchParallelGroupTargets(tp.ID, []string{"codex", "gemini"}, trigger, false, "", "", "", 0, "pm", nil)
	<-codexStarted
	// Let gemini complete and set suppressReturn via ping.
	waitStallUntil(t, 3*time.Second, "gemini finished and group waiting for codex", func() bool {
		return len(eng.ActiveAgentStates(tp.ID)) == 1
	})
	clock.Advance(30 * time.Minute)
	select {
	case prompt := <-pmCalls:
		if !strings.Contains(prompt, "自动止损异常摘要") || !strings.Contains(prompt, "严禁直接复制原任务重跑") {
			t.Fatalf("PM prompt missing recovery details:\n%s", prompt)
		}
	case <-time.After(4 * time.Second):
		t.Fatal("parallel stall recovery did not dispatch to PM even with suppressReturn=true")
	}
	waitStallUntil(t, 4*time.Second, "PM completes and group settles", func() bool {
		return len(eng.ActiveAgents(tp.ID)) == 0
	})
	eng.Wait()
	// Wait a moment to ensure no duplicated second dispatch.
	time.Sleep(50 * time.Millisecond)
	select {
	case extra := <-pmCalls:
		t.Fatalf("duplicate PM dispatch detected: %s", extra)
	default:
	}
	msgs := mustListMessages(t, st, tp.ID)
	if got := countStallSummaries(msgs); got != 1 {
		t.Fatalf("expected exactly one combined stall summary, got %d", got)
	}
	var pmReplies int
	for _, m := range msgs {
		if m.SenderType == store.SenderAgent && m.AgentID == "pm" {
			pmReplies++
			if !hasStallRecoveryMarker(m.RoutingNote) {
				t.Fatalf("PM parallel recovery reply missing marker: %q", m.RoutingNote)
			}
		}
	}
	if pmReplies != 1 {
		t.Fatalf("expected exactly 1 PM reply, got %d", pmReplies)
	}
	summary := findStallSummaries(msgs)[0]
	if !strings.Contains(summary.Content, "并行结果") || !hasStallRecoveryMarker(summary.RoutingNote) {
		t.Fatalf("combined summary missing parallel result or marker: %+v", summary)
	}
}

func TestStallParallelRecoveryBudgetExhaustedFallsToInbox(t *testing.T) {
	t.Parallel()
	clock := newFakeStallClock(time.Now().UTC())
	codexStarted := make(chan struct{})
	var codexOnce sync.Once
	var pmCalls atomic.Int32
	runner := runtime.NewMockRunner()
	runner.SteerHandler = func(runCtx context.Context, req runtime.RunRequest, steerCh <-chan string, emit func(runtime.Event)) {
		emit(runtime.Event{Kind: runtime.EventSessionInit, SessionID: "sess-" + req.AgentID})
		switch req.AgentID {
		case "codex":
			codexOnce.Do(func() { close(codexStarted) })
			for {
				select {
				case <-steerCh:
				case <-runCtx.Done():
					return
				}
			}
		case "gemini":
			emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "gemini 完成"})
		case "pm":
			pmCalls.Add(1)
			emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "pm"})
		}
	}
	eng, st := newStallMockEngine(t, clock, runner,
		store.Agent{ID: "pm", Name: "pm", DisplayName: "PM", Available: true},
		store.Agent{ID: "codex", Name: "codex", DisplayName: "Codex", Available: true},
		store.Agent{ID: "gemini", Name: "gemini", DisplayName: "Gemini", Available: true},
	)
	ctx := context.Background()
	tp, err := st.CreateTopic(ctx, store.Topic{Title: "并行预算耗尽", LeadAgentID: "pm"}, nil)
	if err != nil {
		t.Fatal(err)
	}
	trigger, err := st.CreateMessage(ctx, store.Message{
		TopicID:     tp.ID,
		SenderType:  store.SenderUser,
		Content:     "并行执行",
		RoutingNote: stallRecoveryMarker,
	})
	if err != nil {
		t.Fatal(err)
	}
	eng.dispatchParallelGroupTargets(tp.ID, []string{"codex", "gemini"}, trigger, false, "", "", "", 0, "pm", nil)
	<-codexStarted
	waitStallUntil(t, 3*time.Second, "gemini finished", func() bool {
		return len(eng.ActiveAgentStates(tp.ID)) == 1
	})
	clock.Advance(30 * time.Minute)
	waitStallUntil(t, 4*time.Second, "parallel group finishes without PM wake", func() bool {
		return len(eng.ActiveAgents(tp.ID)) == 0
	})
	eng.Wait()
	time.Sleep(50 * time.Millisecond)
	if pmCalls.Load() != 0 {
		t.Fatalf("parallel budget exhausted must not wake PM, got %d", pmCalls.Load())
	}
	msgs := mustListMessages(t, st, tp.ID)
	if got := countStallSummaries(msgs); got != 1 {
		t.Fatalf("expected combined summary even when budget exhausted, got %d", got)
	}
	tpAfter, _ := st.GetTopic(ctx, tp.ID)
	if tpAfter.Status != store.TopicError {
		t.Fatalf("expected topic error inbox after parallel budget exhaustion, got %q (%q)", tpAfter.Status, tpAfter.StatusNote)
	}
	attention, err := st.ListAttentionTopics(ctx)
	if err != nil {
		t.Fatal(err)
	}
	found := false
	for _, it := range attention {
		if it.ID == tp.ID {
			found = true
		}
	}
	if !found {
		t.Fatal("expected parallel budget-exhausted topic in attention inbox")
	}
}

func TestStallNoRecipientFallsBackToErrorInbox(t *testing.T) {
	t.Parallel()
	clock := newFakeStallClock(time.Now().UTC())
	workerStarted := make(chan struct{})
	runner := runtime.NewMockRunner()
	runner.SteerHandler = func(runCtx context.Context, req runtime.RunRequest, steerCh <-chan string, emit func(runtime.Event)) {
		emit(runtime.Event{Kind: runtime.EventSessionInit, SessionID: "sess-worker"})
		close(workerStarted)
		for {
			select {
			case <-steerCh:
			case <-runCtx.Done():
				return
			}
		}
	}
	eng, st := newStallMockEngine(t, clock, runner, store.Agent{ID: "worker", Name: "worker", DisplayName: "Worker", Available: true})
	ctx := context.Background()
	tp, err := st.CreateTopic(ctx, store.Topic{Title: "无接管人"}, nil)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := eng.PostUserMessage(ctx, PostInput{TopicID: tp.ID, Content: "@worker 单独干活"}); err != nil {
		t.Fatal(err)
	}
	<-workerStarted
	clock.Advance(30 * time.Minute)
	waitStallUntil(t, 4*time.Second, "single cat auto-stop finishes", func() bool {
		return len(eng.ActiveAgents(tp.ID)) == 0
	})
	eng.Wait()
	if got := countStallSummaries(mustListMessages(t, st, tp.ID)); got != 0 {
		t.Fatalf("no-recipient stall should not create handoff summary message, got %d", got)
	}
	tpAfter, _ := st.GetTopic(ctx, tp.ID)
	if tpAfter.Status != store.TopicError {
		t.Fatalf("expected error inbox without recipient, got %q (%q)", tpAfter.Status, tpAfter.StatusNote)
	}
	attention, _ := st.ListAttentionTopics(ctx)
	found := false
	for _, it := range attention {
		if it.ID == tp.ID {
			found = true
		}
	}
	if !found {
		t.Fatal("expected no-recipient auto-stop topic in attention inbox")
	}
}
