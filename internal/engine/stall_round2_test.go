package engine

import (
	"context"
	"encoding/json"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

type stallEventCapture struct {
	mu        sync.Mutex
	events    []map[string]any
	stop      chan struct{}
	done      chan struct{}
	unsub     func()
	closeOnce sync.Once
}

func startStallEventCapture(eng *Engine, topicID string) *stallEventCapture {
	ch, unsub := eng.Broker().Subscribe(topicID)
	c := &stallEventCapture{stop: make(chan struct{}), done: make(chan struct{}), unsub: unsub}
	go func() {
		defer close(c.done)
		for {
			select {
			case ev, ok := <-ch:
				if !ok {
					return
				}
				if ev.Type != "stall_recovery" {
					continue
				}
				data, ok := ev.Data.(map[string]any)
				if !ok {
					continue
				}
				c.mu.Lock()
				c.events = append(c.events, data)
				c.mu.Unlock()
			case <-c.stop:
				return
			}
		}
	}()
	return c
}

func (c *stallEventCapture) snapshot() []map[string]any {
	c.mu.Lock()
	defer c.mu.Unlock()
	return append([]map[string]any(nil), c.events...)
}

func (c *stallEventCapture) close() []map[string]any {
	c.closeOnce.Do(func() {
		close(c.stop)
		if c.unsub != nil {
			c.unsub()
		}
		<-c.done
	})
	return c.snapshot()
}

func TestStallParallelLaterStoppedMemberIncludedInSummary(t *testing.T) {
	t.Parallel()
	clock := newFakeStallClock(time.Now().UTC())
	codexStarted := make(chan struct{})
	geminiStarted := make(chan struct{})
	var codexOnce, geminiOnce sync.Once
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
			geminiOnce.Do(func() { close(geminiStarted) })
			for {
				select {
				case <-steerCh:
				case <-runCtx.Done():
					return
				}
			}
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
	tp, err := st.CreateTopic(ctx, store.Topic{Title: "并行后续止损摘要", LeadAgentID: "pm"}, nil)
	if err != nil {
		t.Fatal(err)
	}
	trigger, err := st.CreateMessage(ctx, store.Message{TopicID: tp.ID, SenderType: store.SenderUser, Content: "并行"})
	if err != nil {
		t.Fatal(err)
	}
	eng.dispatchParallelGroupTargets(tp.ID, []string{"codex", "gemini"}, trigger, false, "", "", "", 0, "pm", nil)
	<-codexStarted
	<-geminiStarted
	waitStallUntil(t, 3*time.Second, "both parallel turns active", func() bool {
		codexID, _, codexActive := eng.ActiveTurnInfo(tp.ID, "codex")
		geminiID, _, geminiActive := eng.ActiveTurnInfo(tp.ID, "gemini")
		return codexActive && geminiActive && codexID != "" && geminiID != ""
	})
	codexMsgID, _, _ := eng.ActiveTurnInfo(tp.ID, "codex")
	geminiMsgID, _, _ := eng.ActiveTurnInfo(tp.ID, "gemini")

	clock.Advance(30 * time.Minute)
	waitStallUntil(t, 5*time.Second, "both stalled and final archive summarised", func() bool {
		if pmCalls.Load() != 1 || len(eng.ActiveAgents(tp.ID)) != 0 {
			return false
		}
		for _, m := range mustListMessages(t, st, tp.ID) {
			if m.SenderType == store.SenderSystem && strings.Contains(m.Content, "异常成员") && strings.Contains(m.Content, "后续成员摘要如下") {
				return true
			}
		}
		return false
	})
	eng.Wait()

	var early, archive *store.Message
	msgs := mustListMessages(t, st, tp.ID)
	for i := range msgs {
		m := &msgs[i]
		if m.SenderType != store.SenderSystem {
			continue
		}
		if strings.Contains(m.Content, "异常成员") && strings.Contains(m.Content, "后续成员摘要如下") {
			archive = m
		} else if strings.Contains(m.Content, "并行结果") && strings.Contains(m.Content, "自动止损异常摘要") {
			early = m
		}
	}
	if early == nil || archive == nil {
		t.Fatalf("missing early/archive parallel stall summaries")
	}
	hasCodex := strings.Contains(early.Content, codexMsgID)
	hasGemini := strings.Contains(early.Content, geminiMsgID)
	if hasCodex == hasGemini {
		t.Fatalf("early summary must contain exactly one stopped member: codex=%v gemini=%v", hasCodex, hasGemini)
	}
	laterID := geminiMsgID
	if !hasCodex {
		laterID = codexMsgID
	}
	if !strings.Contains(archive.Content, laterID) {
		t.Fatalf("final archive summary missing later stopped member %s:\n%s", laterID, archive.Content)
	}
	if !hasStallRecoveryMarker(archive.RoutingNote) || !strings.Contains(archive.RoutingNote, "outcome=dispatched") {
		t.Fatalf("final archive summary missing structured marker: %q", archive.RoutingNote)
	}
	if pmCalls.Load() != 1 {
		t.Fatalf("expected exactly one PM wake, got %d", pmCalls.Load())
	}
}

func TestStallParallelBlockedEarlyDefersErrorInboxAndNotifiesParentOnce(t *testing.T) {
	t.Parallel()
	clock := newFakeStallClock(time.Now().UTC())
	base := clock.Now()
	codexStarted := make(chan struct{})
	geminiStarted := make(chan struct{})
	geminiProgress := make(chan struct{}, 1)
	geminiFinish := make(chan struct{})
	var pmCalls atomic.Int32
	runner := runtime.NewMockRunner()
	runner.SteerHandler = func(runCtx context.Context, req runtime.RunRequest, steerCh <-chan string, emit func(runtime.Event)) {
		emit(runtime.Event{Kind: runtime.EventSessionInit, SessionID: "sess-" + req.AgentID})
		switch req.AgentID {
		case "codex":
			close(codexStarted)
			for {
				select {
				case <-steerCh:
				case <-runCtx.Done():
					return
				}
			}
		case "gemini":
			close(geminiStarted)
			for {
				select {
				case <-geminiProgress:
					emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "progress"})
				case <-geminiFinish:
					emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "done"})
					return
				case <-runCtx.Done():
					return
				}
			}
		case "pm":
			pmCalls.Add(1)
			emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "pm handled parent"})
		}
	}
	eng, st := newStallMockEngine(t, clock, runner,
		store.Agent{ID: "pm", Name: "pm", DisplayName: "PM", Available: true},
		store.Agent{ID: "codex", Name: "codex", DisplayName: "Codex", Available: true},
		store.Agent{ID: "gemini", Name: "gemini", DisplayName: "Gemini", Available: true},
	)
	ctx := context.Background()
	parent, err := st.CreateTopic(ctx, store.Topic{Title: "父话题", LeadAgentID: "pm"}, nil)
	if err != nil {
		t.Fatal(err)
	}
	child, err := st.CreateTopic(ctx, store.Topic{Title: "并行拦截子话题", ReturnTopicID: parent.ID, ReturnAgentID: "pm"}, nil)
	if err != nil {
		t.Fatal(err)
	}
	trigger, err := st.CreateMessage(ctx, store.Message{
		TopicID:     child.ID,
		SenderType:  store.SenderUser,
		Content:     "并行",
		RoutingNote: stallRecoveryMarker,
	})
	if err != nil {
		t.Fatal(err)
	}
	capture := startStallEventCapture(eng, child.ID)
	defer capture.close()
	eng.dispatchParallelGroupTargets(child.ID, []string{"codex", "gemini"}, trigger, false, "", "", "", 0, "pm", nil)
	<-codexStarted
	<-geminiStarted
	clock.Advance(20 * time.Minute)
	geminiProgress <- struct{}{}
	waitStallUntil(t, 3*time.Second, "gemini progress at +20m", func() bool {
		stt, ok := eng.ActiveAgentStates(child.ID)["gemini"]
		return ok && stt.LastProgressAt != nil && stt.LastProgressAt.Equal(base.Add(20*time.Minute))
	})
	clock.Advance(10 * time.Minute)
	waitStallUntil(t, 4*time.Second, "codex stopped while gemini still running", func() bool {
		states := eng.ActiveAgentStates(child.ID)
		_, codexActive := states["codex"]
		_, geminiActive := states["gemini"]
		return !codexActive && geminiActive
	})
	time.Sleep(40 * time.Millisecond)
	tpMid, err := st.GetTopic(ctx, child.ID)
	if err != nil {
		t.Fatal(err)
	}
	if tpMid.Status == store.TopicError {
		t.Fatalf("blocked early parallel recovery must not mark error while sibling runs: %q", tpMid.StatusNote)
	}
	countParentErrors := func() int {
		msgs, listErr := st.ListMessages(ctx, parent.ID, 0)
		if listErr != nil {
			return 0
		}
		n := 0
		for _, m := range msgs {
			if strings.Contains(m.Content, "执行异常中断") {
				n++
			}
		}
		return n
	}
	if got := countParentErrors(); got != 0 {
		t.Fatalf("blocked early parallel recovery must not notify parent early, got %d", got)
	}

	close(geminiFinish)
	waitStallUntil(t, 5*time.Second, "group finished, child marked error and parent notified", func() bool {
		if len(eng.ActiveAgents(child.ID)) != 0 {
			return false
		}
		tpNow, tErr := st.GetTopic(ctx, child.ID)
		return tErr == nil && tpNow.Status == store.TopicError && countParentErrors() == 1 && pmCalls.Load() == 1
	})
	eng.Wait()
	time.Sleep(80 * time.Millisecond)
	if got := countParentErrors(); got != 1 {
		t.Fatalf("expected exactly one parent error notification, got %d", got)
	}
	if got := pmCalls.Load(); got != 1 {
		t.Fatalf("expected only parent PM call, got %d", got)
	}
	for _, m := range mustListMessages(t, st, child.ID) {
		if m.AgentID == "pm" {
			t.Fatalf("blocked early parallel recovery must not wake PM in child topic: %+v", m)
		}
	}
	var summary *store.Message
	for _, m := range mustListMessages(t, st, child.ID) {
		if m.SenderType == store.SenderSystem && strings.Contains(m.Content, "并行结果") {
			cp := m
			summary = &cp
		}
	}
	if summary == nil {
		t.Fatal("missing final combined stall summary")
	}
	if !strings.Contains(summary.RoutingNote, "stall_recovery=1;outcome=none") || !strings.Contains(summary.RoutingNote, "agent=codex") {
		t.Fatalf("blocked parallel summary missing structured none metadata: %q", summary.RoutingNote)
	}
	events := capture.close()
	if len(events) != 1 {
		t.Fatalf("expected exactly one stall_recovery event, got %d: %+v", len(events), events)
	}
	ev := events[0]
	if ev["outcome"] != "none" || ev["summaryMessageId"] != summary.ID || ev["agentId"] != "codex" || ev["messageId"] == "" {
		t.Fatalf("unexpected blocked stall_recovery event: %+v", ev)
	}
}

func TestStallSingleBlockedNoneEventOmitsEmptySummaryMessageID(t *testing.T) {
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
	tp, err := st.CreateTopic(ctx, store.Topic{Title: "单人无接管"}, nil)
	if err != nil {
		t.Fatal(err)
	}
	capture := startStallEventCapture(eng, tp.ID)
	defer capture.close()
	if _, err := eng.PostUserMessage(ctx, PostInput{TopicID: tp.ID, Content: "@worker 独自干活"}); err != nil {
		t.Fatal(err)
	}
	<-workerStarted
	workerMsgID, _, _ := eng.ActiveTurnInfo(tp.ID, "worker")
	clock.Advance(30 * time.Minute)
	waitStallUntil(t, 4*time.Second, "worker stopped with error inbox", func() bool {
		if len(eng.ActiveAgents(tp.ID)) != 0 {
			return false
		}
		tpNow, tErr := st.GetTopic(ctx, tp.ID)
		return tErr == nil && tpNow.Status == store.TopicError
	})
	eng.Wait()
	var events []map[string]any
	waitStallUntil(t, 2*time.Second, "none stall_recovery event", func() bool {
		events = capture.snapshot()
		return len(events) > 0
	})
	events = capture.close()
	if len(events) != 1 {
		t.Fatalf("expected one none event, got %d", len(events))
	}
	ev := events[0]
	if _, has := ev["summaryMessageId"]; has {
		t.Fatalf("none outcome without persisted summary must omit summaryMessageId: %+v", ev)
	}
	if ev["outcome"] != "none" || ev["agentId"] != "worker" || ev["messageId"] != workerMsgID {
		t.Fatalf("none event missing stalled identity: %+v (want worker/%s)", ev, workerMsgID)
	}
	origMsg, err := st.GetMessage(ctx, workerMsgID)
	if err != nil {
		t.Fatalf("read original stalled message: %v", err)
	}
	if !strings.Contains(origMsg.RoutingNote, "stall_recovery=1;outcome=none") {
		t.Fatalf("single none outcome must persist structured marker on original message: %q", origMsg.RoutingNote)
	}
	if !strings.Contains(origMsg.RoutingNote, "agent=worker") || !strings.Contains(origMsg.RoutingNote, "msg="+workerMsgID) {
		t.Fatalf("single none outcome must persist agent/msg identity: %q", origMsg.RoutingNote)
	}
}

func TestStallSingleNonePreservesExistingOriginalRoutingNote(t *testing.T) {
	t.Parallel()
	clock := newFakeStallClock(time.Now().UTC())
	eng, st := newStallMockEngine(t, clock, runtime.NewMockRunner())
	ctx := context.Background()
	tp, err := st.CreateTopic(ctx, store.Topic{Title: "保留原备注"}, nil)
	if err != nil {
		t.Fatal(err)
	}
	origMsg, err := st.CreateMessage(ctx, store.Message{
		TopicID:     tp.ID,
		SenderType:  store.SenderAgent,
		AgentID:     "worker",
		Content:     "halfway",
		Status:      store.StatusError,
		RoutingNote: "手动备注；stall_recovery=1",
	})
	if err != nil {
		t.Fatal(err)
	}
	res := eng.recoverFromStall(stallRecoveryRequest{
		topicID:          tp.ID,
		preferred:        "human",
		infos:            []stallRecoveryInfo{{AgentID: "worker", AgentName: "Worker", OriginalMessageID: origMsg.ID}},
		finishingAgentID: "worker",
		errMsg:           origMsg,
	})
	if res.Outcome != handoffReturnNone {
		t.Fatalf("explicit human target must persist none outcome, got %+v", res)
	}
	updated, err := st.GetMessage(ctx, origMsg.ID)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.HasPrefix(updated.RoutingNote, "手动备注；stall_recovery=1;outcome=none;") {
		t.Fatalf("original routing note not safely merged: %q", updated.RoutingNote)
	}
	if strings.Contains(updated.RoutingNote, "stall_recovery=1;stall_recovery") || strings.Count(updated.RoutingNote, "stall_recovery=1") != 1 {
		t.Fatalf("structured marker must stay unique: %q", updated.RoutingNote)
	}
	if !strings.Contains(updated.RoutingNote, "agent=worker") || !strings.Contains(updated.RoutingNote, "msg="+origMsg.ID) {
		t.Fatalf("merged structured note missing identity: %q", updated.RoutingNote)
	}
}

func TestStallParallelEarlyDispatchFailureCorrectsSummaryNote(t *testing.T) {
	t.Parallel()
	clock := newFakeStallClock(time.Now().UTC())
	eng, st := newStallMockEngine(t, clock, runtime.NewMockRunner(),
		store.Agent{ID: "pm", Name: "pm", DisplayName: "PM", Available: true},
	)
	ctx := context.Background()
	tp, err := st.CreateTopic(ctx, store.Topic{Title: "早发派发失败纠偏", LeadAgentID: "pm"}, nil)
	if err != nil {
		t.Fatal(err)
	}
	eng.mu.Lock()
	eng.resetPending = true
	eng.mu.Unlock()
	t.Cleanup(func() {
		eng.mu.Lock()
		eng.resetPending = false
		eng.mu.Unlock()
	})
	res := eng.recoverFromStall(stallRecoveryRequest{
		topicID:           tp.ID,
		preferred:         "pm",
		infos:             []stallRecoveryInfo{{AgentID: "codex", AgentName: "Codex", OriginalMessageID: "codex-orig-msg"}},
		finishingAgentID:  "codex",
		deferBlockedInbox: true,
	})
	if res.Outcome != handoffReturnNone || res.SummaryMessageID == "" {
		t.Fatalf("failed early dispatch must return none with persisted summary ID: %+v", res)
	}
	summaryMsg, err := st.GetMessage(ctx, res.SummaryMessageID)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(summaryMsg.RoutingNote, "outcome=none") {
		t.Fatalf("failed early dispatch left stale predicted outcome: %q", summaryMsg.RoutingNote)
	}
	if strings.Contains(summaryMsg.RoutingNote, "outcome=dispatched") || strings.Contains(summaryMsg.RoutingNote, "outcome=queued") {
		t.Fatalf("failed early dispatch must not persist dispatched/queued: %q", summaryMsg.RoutingNote)
	}
	if !strings.Contains(summaryMsg.RoutingNote, "agent=codex") || !strings.Contains(summaryMsg.RoutingNote, "msg=codex-orig-msg") {
		t.Fatalf("corrected summary note missing identity: %q", summaryMsg.RoutingNote)
	}
}

func TestPlannedRestartPreservesStallRecoveryBudget(t *testing.T) {
	t.Parallel()
	clock := newFakeStallClock(time.Now().UTC())
	st, err := store.Open(filepath.Join(t.TempDir(), "planned-budget.db"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = st.Close() })
	ctx := context.Background()
	for _, a := range []store.Agent{
		{ID: "pm", Name: "pm", DisplayName: "PM", Adapter: "mock", Available: true},
		{ID: "worker", Name: "worker", DisplayName: "Worker", Adapter: "mock", Available: true},
	} {
		if _, err := st.CreateAgent(ctx, a); err != nil {
			t.Fatal(err)
		}
	}

	workerStarted := make(chan struct{})
	pmStarted := make(chan struct{})
	var pmOnce sync.Once
	reg1 := runtime.NewDefaultRegistry()
	reg1.Register("mock", &runtime.MockRunner{SteerHandler: func(runCtx context.Context, req runtime.RunRequest, steerCh <-chan string, emit func(runtime.Event)) {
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
			pmOnce.Do(func() { close(pmStarted) })
			for {
				select {
				case <-steerCh:
				case <-runCtx.Done():
					return
				}
			}
		}
	}})
	eng1 := New(st, reg1)
	eng1.SetStallOptions(stallTestConfig(clock))
	eng1.SetPlannedRestartStagger(0)

	tp, err := st.CreateTopic(ctx, store.Topic{Title: "重启保接管预算", LeadAgentID: "pm"}, nil)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := eng1.PostUserMessage(ctx, PostInput{TopicID: tp.ID, Content: "@worker 干活"}); err != nil {
		t.Fatal(err)
	}
	<-workerStarted
	clock.Advance(30 * time.Minute)
	waitStallUntil(t, 5*time.Second, "PM auto-takeover started", func() bool {
		select {
		case <-pmStarted:
			return true
		default:
			return false
		}
	})
	waitStallUntil(t, 3*time.Second, "recovery summary persisted", func() bool {
		return countStallSummaries(mustListMessages(t, st, tp.ID)) == 1
	})

	manifest, err := eng1.PreparePlannedRestart(ctx, "update")
	if err != nil {
		t.Fatal(err)
	}
	if len(manifest.Turns) != 1 || manifest.Turns[0].AgentID != "pm" || !manifest.Turns[0].StallRecovery {
		t.Fatalf("planned restart manifest lost stall recovery budget marker: %+v", manifest.Turns)
	}
	eng1.CancelAllForPlannedRestart("update")
	eng1.Wait()

	consumed, ok, err := ConsumePlannedRestartManifest(ctx, st)
	if err != nil || !ok {
		t.Fatalf("consume manifest: ok=%v err=%v", ok, err)
	}
	if len(consumed.Turns) != 1 || !consumed.Turns[0].StallRecovery {
		t.Fatalf("consumed manifest lost stall recovery budget marker: %+v", consumed.Turns)
	}

	resumedStarted := make(chan struct{})
	reg2 := runtime.NewDefaultRegistry()
	reg2.Register("mock", &runtime.MockRunner{SteerHandler: func(runCtx context.Context, req runtime.RunRequest, steerCh <-chan string, emit func(runtime.Event)) {
		if req.AgentID != "pm" {
			return
		}
		emit(runtime.Event{Kind: runtime.EventSessionInit, SessionID: "sess-pm-resumed"})
		close(resumedStarted)
		for {
			select {
			case <-steerCh:
			case <-runCtx.Done():
				return
			}
		}
	}})
	eng2 := New(st, reg2)
	eng2.SetStallOptions(stallTestConfig(clock))
	eng2.SetPlannedRestartStagger(0)
	eng2.RecoverPlannedRestartTurns(ctx, consumed, nil)
	<-resumedStarted
	waitStallUntil(t, 3*time.Second, "resumed PM streaming message active", func() bool {
		stt, ok := eng2.ActiveAgentStates(tp.ID)["pm"]
		return ok && stt.MessageID != ""
	})
	resumedMsgID := eng2.ActiveAgentStates(tp.ID)["pm"].MessageID
	resumedMsg, err := st.GetMessage(ctx, resumedMsgID)
	if err != nil {
		t.Fatal(err)
	}
	if !hasStallRecoveryMarker(resumedMsg.RoutingNote) {
		t.Fatalf("resumed PM turn lost inherited budget marker: %q", resumedMsg.RoutingNote)
	}
	var resumedSys *store.Message
	for _, m := range mustListMessages(t, st, tp.ID) {
		if m.SenderType == store.SenderSystem && strings.Contains(m.RoutingNote, "重启自动续接") {
			cp := m
			resumedSys = &cp
		}
	}
	if resumedSys == nil || !hasStallRecoveryMarker(resumedSys.RoutingNote) {
		t.Fatalf("planned restart continuation system message lost budget marker: %+v", resumedSys)
	}

	clock.Advance(30 * time.Minute)
	waitStallUntil(t, 4*time.Second, "resumed PM stalled into error inbox", func() bool {
		if len(eng2.ActiveAgents(tp.ID)) != 0 {
			return false
		}
		tpNow, tErr := st.GetTopic(ctx, tp.ID)
		return tErr == nil && tpNow.Status == store.TopicError
	})
	eng2.Wait()
	if got := countStallSummaries(mustListMessages(t, st, tp.ID)); got != 1 {
		t.Fatalf("resumed stall must not consume a second recovery budget, got %d summaries", got)
	}
}

func TestPlannedRestartRestoresParallelStallDedupState(t *testing.T) {
	t.Parallel()
	clock := newFakeStallClock(time.Now().UTC())
	_, st := newStallMockEngine(t, clock, runtime.NewMockRunner(),
		store.Agent{ID: "pm", Name: "pm", DisplayName: "PM", Available: true},
		store.Agent{ID: "codex", Name: "codex", DisplayName: "Codex", Available: true},
		store.Agent{ID: "gemini", Name: "gemini", DisplayName: "Gemini", Available: true},
	)
	ctx := context.Background()
	tp, err := st.CreateTopic(ctx, store.Topic{Title: "并行重启恢复去重", LeadAgentID: "pm"}, nil)
	if err != nil {
		t.Fatal(err)
	}
	trigger, err := st.CreateMessage(ctx, store.Message{TopicID: tp.ID, SenderType: store.SenderUser, Content: "并行"})
	if err != nil {
		t.Fatal(err)
	}
	geminiMsg, err := st.CreateMessage(ctx, store.Message{
		TopicID:          tp.ID,
		SenderType:       store.SenderAgent,
		AgentID:          "gemini",
		Content:          "halfway",
		Status:           store.StatusInterrupted,
		TriggerMessageID: trigger.ID,
	})
	if err != nil {
		t.Fatal(err)
	}
	codexInfo := stallRecoveryInfo{
		AgentID:           "codex",
		AgentName:         "Codex",
		OriginalMessageID: "codex-orig-msg",
		SilentFor:         30 * time.Minute,
		LastProgressAt:    clock.Now().Add(-30 * time.Minute),
		LastActivity:      "调用 bash",
		ProbeResult:       stallPhaseProbed,
		StopFailed:        false,
	}
	manifest := PlannedRestartManifest{
		Version:   1,
		Reason:    "parallel restart restore",
		CreatedAt: time.Now().UTC(),
		ExpiresAt: time.Now().UTC().Add(5 * time.Minute),
		Turns: []PlannedRestartTurn{{
			ParallelGroup:        1,
			TopicID:              tp.ID,
			AgentID:              "gemini",
			InterruptedMessageID: geminiMsg.ID,
			StallRecovery:        true,
		}},
		ParallelGroups: []PlannedRestartParallelGroup{{
			TopicID:            tp.ID,
			ThenNotify:         "pm",
			Targets:            []string{"codex", "gemini"},
			Outcomes:           map[string]store.MessageStatus{"codex": store.StatusInterrupted},
			StallRecovery:      true,
			StallAttempted:     true,
			StallDispatched:    true,
			StallOutcome:       handoffReturnDispatched,
			StallTarget:        "pm",
			StallBlockedReason: "",
			StallInfos:         []stallRecoveryInfo{codexInfo},
		}},
	}
	raw, err := json.Marshal(manifest)
	if err != nil {
		t.Fatal(err)
	}
	if err := st.SetSetting(ctx, PlannedRestartSettingKey, string(raw)); err != nil {
		t.Fatal(err)
	}
	consumed, ok, err := ConsumePlannedRestartManifest(ctx, st)
	if err != nil || !ok {
		t.Fatalf("consume manifest: ok=%v err=%v", ok, err)
	}
	if pg := consumed.ParallelGroups[0]; !pg.StallRecovery || !pg.StallAttempted || !pg.StallDispatched || pg.StallOutcome != handoffReturnDispatched || pg.StallTarget != "pm" || len(pg.StallInfos) != 1 || pg.StallInfos[0].AgentID != "codex" {
		t.Fatalf("parallel stall dedup state lost in manifest round-trip: %+v", pg)
	}

	resumedStarted := make(chan struct{})
	geminiSteer := make(chan struct{})
	var pmCalls atomic.Int32
	reg := runtime.NewDefaultRegistry()
	reg.Register("mock", &runtime.MockRunner{SteerHandler: func(runCtx context.Context, req runtime.RunRequest, steerCh <-chan string, emit func(runtime.Event)) {
		emit(runtime.Event{Kind: runtime.EventSessionInit, SessionID: "sess-" + req.AgentID})
		switch req.AgentID {
		case "gemini":
			close(resumedStarted)
			for {
				select {
				case <-geminiSteer:
				case <-runCtx.Done():
					return
				}
			}
		case "pm":
			pmCalls.Add(1)
			emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "pm"})
		}
	}})
	eng2 := New(st, reg)
	eng2.SetStallOptions(stallTestConfig(clock))
	eng2.SetPlannedRestartStagger(0)
	eng2.RecoverPlannedRestartTurns(ctx, consumed, nil)
	<-resumedStarted
	waitStallUntil(t, 3*time.Second, "resumed gemini active", func() bool {
		stt, ok := eng2.ActiveAgentStates(tp.ID)["gemini"]
		return ok && stt.MessageID != ""
	})
	geminiResumedID := eng2.ActiveAgentStates(tp.ID)["gemini"].MessageID
	resumedMsg, err := st.GetMessage(ctx, geminiResumedID)
	if err != nil {
		t.Fatal(err)
	}
	if !hasStallRecoveryMarker(resumedMsg.RoutingNote) {
		t.Fatalf("resumed parallel sibling lost budget marker: %q", resumedMsg.RoutingNote)
	}
	clock.Advance(30 * time.Minute)
	waitStallUntil(t, 5*time.Second, "resumed gemini stalls into final archive summary", func() bool {
		if len(eng2.ActiveAgents(tp.ID)) != 0 {
			return false
		}
		for _, m := range mustListMessages(t, st, tp.ID) {
			if m.SenderType == store.SenderSystem && strings.Contains(m.Content, "异常成员") && strings.Contains(m.Content, "后续成员摘要如下") {
				return true
			}
		}
		return false
	})
	eng2.Wait()
	time.Sleep(60 * time.Millisecond)
	if pmCalls.Load() != 0 {
		t.Fatalf("restored parallel dedup state must prevent a second PM wake, got %d", pmCalls.Load())
	}
	var archive *store.Message
	for _, m := range mustListMessages(t, st, tp.ID) {
		if m.SenderType == store.SenderSystem && strings.Contains(m.Content, "异常成员") {
			cp := m
			archive = &cp
		}
	}
	if archive == nil {
		t.Fatal("missing parallel stall archive summary after restart")
	}
	if !strings.Contains(archive.RoutingNote, "outcome=dispatched") || !strings.Contains(archive.RoutingNote, "target=pm") || !strings.Contains(archive.RoutingNote, "agent=codex,gemini") {
		t.Fatalf("restored archive summary lost structured outcome metadata: %q", archive.RoutingNote)
	}
}

func TestPlannedRestartResumesParallelGroupAfterEarlyStallSummary(t *testing.T) {
	t.Parallel()
	clock := newFakeStallClock(time.Now().UTC())
	st, err := store.Open(filepath.Join(t.TempDir(), "planned-parallel-early.db"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = st.Close() })
	ctx := context.Background()
	for _, a := range []store.Agent{
		{ID: "pm", Name: "pm", DisplayName: "PM", Adapter: "mock", Available: true},
		{ID: "codex", Name: "codex", DisplayName: "Codex", Adapter: "mock", Available: true},
		{ID: "gemini", Name: "gemini", DisplayName: "Gemini", Adapter: "mock", Available: true},
	} {
		if _, err := st.CreateAgent(ctx, a); err != nil {
			t.Fatal(err)
		}
	}

	codexStarted := make(chan struct{})
	geminiStarted := make(chan struct{})
	pmStarted := make(chan struct{})
	geminiProgress := make(chan struct{}, 1)
	reg1 := runtime.NewDefaultRegistry()
	reg1.Register("mock", &runtime.MockRunner{SteerHandler: func(runCtx context.Context, req runtime.RunRequest, steerCh <-chan string, emit func(runtime.Event)) {
		emit(runtime.Event{Kind: runtime.EventSessionInit, SessionID: "sess1-" + req.AgentID})
		switch req.AgentID {
		case "codex":
			close(codexStarted)
			for {
				select {
				case <-steerCh:
				case <-runCtx.Done():
					return
				}
			}
		case "gemini":
			close(geminiStarted)
			for {
				select {
				case <-geminiProgress:
					emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "gemini progress"})
				case <-runCtx.Done():
					return
				}
			}
		case "pm":
			close(pmStarted)
			for {
				select {
				case <-steerCh:
				case <-runCtx.Done():
					return
				}
			}
		}
	}})
	eng1 := New(st, reg1)
	eng1.SetStallOptions(stallTestConfig(clock))
	eng1.SetPlannedRestartStagger(0)

	tp, err := st.CreateTopic(ctx, store.Topic{Title: "并行早发摘要在计划重启后续接", LeadAgentID: "pm"}, nil)
	if err != nil {
		t.Fatal(err)
	}
	trigger, err := st.CreateMessage(ctx, store.Message{TopicID: tp.ID, SenderType: store.SenderUser, Content: "并行"})
	if err != nil {
		t.Fatal(err)
	}
	base := clock.Now()
	eng1.dispatchParallelGroupTargets(tp.ID, []string{"codex", "gemini"}, trigger, false, "", "", "", 0, "pm", nil)
	<-codexStarted
	<-geminiStarted
	waitStallUntil(t, 3*time.Second, "both parallel turns active", func() bool {
		codexID, _, codexActive := eng1.ActiveTurnInfo(tp.ID, "codex")
		geminiID, _, geminiActive := eng1.ActiveTurnInfo(tp.ID, "gemini")
		return codexActive && geminiActive && codexID != "" && geminiID != ""
	})
	// Keep gemini alive past codex's stop threshold, then let codex stall first.
	clock.Advance(20 * time.Minute)
	geminiProgress <- struct{}{}
	waitStallUntil(t, 3*time.Second, "gemini progress at +20m", func() bool {
		stt, ok := eng1.ActiveAgentStates(tp.ID)["gemini"]
		return ok && stt.LastProgressAt != nil && stt.LastProgressAt.Equal(base.Add(20*time.Minute))
	})
	clock.Advance(10 * time.Minute)
	waitStallUntil(t, 4*time.Second, "codex stopped while gemini still running", func() bool {
		states := eng1.ActiveAgentStates(tp.ID)
		_, codexActive := states["codex"]
		_, geminiActive := states["gemini"]
		return !codexActive && geminiActive
	})
	waitStallUntil(t, 4*time.Second, "early stall summary dispatched and recorded", func() bool {
		eng1.mu.Lock()
		s := eng1.slots[slotKey{topicID: tp.ID, agentID: "gemini"}]
		recorded := s != nil && s.activeParallel != nil && s.activeParallel.stallDispatched && s.activeParallel.stallSummaryMsgID != ""
		eng1.mu.Unlock()
		if !recorded {
			return false
		}
		select {
		case <-pmStarted:
			return true
		default:
			return false
		}
	})
	var earlySummary store.Message
	for _, m := range mustListMessages(t, st, tp.ID) {
		if m.SenderType == store.SenderSystem && strings.Contains(m.Content, "并行结果") && strings.Contains(m.Content, "自动止损异常摘要") {
			earlySummary = m
			break
		}
	}
	if earlySummary.ID == "" {
		t.Fatal("missing persisted early parallel stall summary")
	}

	manifest, err := eng1.PreparePlannedRestart(ctx, "update")
	if err != nil {
		t.Fatal(err)
	}
	if len(manifest.ParallelGroups) != 1 {
		t.Fatalf("expected 1 parallel group in manifest, got %+v", manifest.ParallelGroups)
	}
	pg := manifest.ParallelGroups[0]
	if pg.StallSummaryMsgID != earlySummary.ID || !pg.StallDispatched || !pg.StallAttempted || len(pg.StallInfos) != 1 || pg.StallInfos[0].AgentID != "codex" {
		t.Fatalf("manifest lost early parallel stall state: %+v", pg)
	}
	var geminiTurn *PlannedRestartTurn
	for i := range manifest.Turns {
		if manifest.Turns[i].AgentID == "gemini" {
			geminiTurn = &manifest.Turns[i]
		}
	}
	if geminiTurn == nil || geminiTurn.ParallelGroup != 1 || !geminiTurn.StallRecovery {
		t.Fatalf("manifest missing resumed parallel sibling turn: %+v", manifest.Turns)
	}
	eng1.CancelAllForPlannedRestart("update")
	eng1.Wait()

	consumed, ok, err := ConsumePlannedRestartManifest(ctx, st)
	if err != nil || !ok {
		t.Fatalf("consume manifest: ok=%v err=%v", ok, err)
	}
	if len(consumed.ParallelGroups) != 1 || consumed.ParallelGroups[0].StallSummaryMsgID != earlySummary.ID {
		t.Fatalf("consumed manifest lost early summary ID: %+v", consumed.ParallelGroups)
	}

	resumedGeminiStarted := make(chan struct{})
	geminiSteer := make(chan struct{})
	var pmCalls atomic.Int32
	reg2 := runtime.NewDefaultRegistry()
	reg2.Register("mock", &runtime.MockRunner{SteerHandler: func(runCtx context.Context, req runtime.RunRequest, steerCh <-chan string, emit func(runtime.Event)) {
		emit(runtime.Event{Kind: runtime.EventSessionInit, SessionID: "sess2-" + req.AgentID})
		switch req.AgentID {
		case "gemini":
			close(resumedGeminiStarted)
			for {
				select {
				case <-geminiSteer:
				case <-runCtx.Done():
					return
				}
			}
		case "pm":
			pmCalls.Add(1)
			emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "pm resumed"})
		}
	}})
	eng2 := New(st, reg2)
	eng2.SetStallOptions(stallTestConfig(clock))
	eng2.SetPlannedRestartStagger(0)
	eng2.RecoverPlannedRestartTurns(ctx, consumed, nil)
	select {
	case <-resumedGeminiStarted:
	case <-time.After(4 * time.Second):
		t.Fatal("resumed parallel sibling gemini was not dispatched after planned restart")
	}
	waitStallUntil(t, 3*time.Second, "resumed gemini active", func() bool {
		stt, ok := eng2.ActiveAgentStates(tp.ID)["gemini"]
		return ok && stt.MessageID != ""
	})
	geminiResumedID := eng2.ActiveAgentStates(tp.ID)["gemini"].MessageID
	resumedMsg, err := st.GetMessage(ctx, geminiResumedID)
	if err != nil {
		t.Fatal(err)
	}
	if !hasStallRecoveryMarker(resumedMsg.RoutingNote) {
		t.Fatalf("resumed parallel sibling lost budget marker: %q", resumedMsg.RoutingNote)
	}
	waitStallUntil(t, 3*time.Second, "resumed pm turn completed", func() bool {
		return pmCalls.Load() == 1 && len(eng2.ActiveAgents(tp.ID)) == 1
	})
	clock.Advance(30 * time.Minute)
	waitStallUntil(t, 5*time.Second, "resumed gemini stalls into final archive summary", func() bool {
		if len(eng2.ActiveAgents(tp.ID)) != 0 {
			return false
		}
		for _, m := range mustListMessages(t, st, tp.ID) {
			if m.SenderType == store.SenderSystem && strings.Contains(m.Content, "异常成员") && strings.Contains(m.Content, "后续成员摘要如下") {
				return true
			}
		}
		return false
	})
	eng2.Wait()
	time.Sleep(80 * time.Millisecond)
	if pmCalls.Load() != 1 {
		t.Fatalf("second parallel stall must not wake PM again, got %d PM runs", pmCalls.Load())
	}
	var archive *store.Message
	for _, m := range mustListMessages(t, st, tp.ID) {
		if m.SenderType == store.SenderSystem && strings.Contains(m.Content, "异常成员") && strings.Contains(m.Content, "后续成员摘要如下") {
			cp := m
			archive = &cp
		}
	}
	if archive == nil {
		t.Fatal("missing final parallel archive summary after planned restart")
	}
	if !strings.Contains(archive.Content, geminiResumedID) {
		t.Fatalf("final archive summary missing resumed sibling details (%s):\n%s", geminiResumedID, archive.Content)
	}
	if !strings.Contains(archive.RoutingNote, "outcome=dispatched") || !strings.Contains(archive.RoutingNote, "agent=codex,gemini") {
		t.Fatalf("final archive summary missing structured outcome metadata: %q", archive.RoutingNote)
	}
}
