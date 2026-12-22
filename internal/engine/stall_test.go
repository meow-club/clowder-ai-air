package engine

import (
	"context"
	"errors"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

type fakeStallClock struct {
	nano atomic.Int64
}

func newFakeStallClock(base time.Time) *fakeStallClock {
	c := &fakeStallClock{}
	c.nano.Store(base.UTC().UnixNano())
	return c
}

func (c *fakeStallClock) Now() time.Time {
	return time.Unix(0, c.nano.Load()).UTC()
}

func (c *fakeStallClock) Advance(d time.Duration) {
	c.nano.Add(int64(d))
}

func waitStallUntil(t *testing.T, timeout time.Duration, desc string, fn func() bool) {
	t.Helper()
	deadline := time.Now().Add(timeout)
	for {
		if fn() {
			return
		}
		if time.Now().After(deadline) {
			t.Fatalf("timed out waiting for %s", desc)
		}
		time.Sleep(5 * time.Millisecond)
	}
}

func stallTestConfig(clock *fakeStallClock) StallOptions {
	return StallOptions{
		ProbeDelay:     10 * time.Minute,
		WarnLead:       10 * time.Minute,
		StopAfter:      30 * time.Minute,
		ReclaimTimeout: 200 * time.Millisecond,
		Tick:           5 * time.Millisecond,
		Now:            clock.Now,
	}
}

func newStallMockEngine(t *testing.T, clock *fakeStallClock, runner runtime.Runner, agents ...store.Agent) (*Engine, *store.Store) {
	t.Helper()
	st, err := store.Open(filepath.Join(t.TempDir(), "stall.db"))
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	t.Cleanup(func() { _ = st.Close() })
	ctx := context.Background()
	for _, a := range agents {
		if a.Adapter == "" {
			a.Adapter = "mock"
		}
		if _, err := st.CreateAgent(ctx, a); err != nil {
			t.Fatalf("create agent %s: %v", a.ID, err)
		}
	}
	reg := runtime.NewDefaultRegistry()
	reg.Register("mock", runner)
	eng := New(st, reg)
	eng.SetStallOptions(stallTestConfig(clock))
	return eng, st
}

func TestStallRealProgressCriteria(t *testing.T) {
	t.Parallel()
	clock := newFakeStallClock(time.Now().UTC())
	type cmdKind int
	const (
		cmdEmptyProgress cmdKind = iota + 1
		cmdUsage
		cmdToolUse
		cmdToolProgress
		cmdRealText
	)
	type command struct {
		kind cmdKind
		id   string
		n    int
	}
	cmdCh := make(chan command, 16)
	started := make(chan struct{})
	runner := runtime.NewMockRunner()
	runner.SteerHandler = func(ctx context.Context, req runtime.RunRequest, steerCh <-chan string, emit func(runtime.Event)) {
		emit(runtime.Event{Kind: runtime.EventSessionInit, SessionID: "sess-progress"})
		close(started)
		for {
			select {
			case cmd := <-cmdCh:
				switch cmd.kind {
				case cmdEmptyProgress:
					emit(runtime.Event{Kind: runtime.EventToolProgress, ToolUseID: cmd.id, ToolName: "bash", ToolOutput: ""})
				case cmdUsage:
					emit(runtime.Event{Kind: runtime.EventUsage, InputTokens: cmd.n, OutputTokens: 10})
				case cmdToolUse:
					emit(runtime.Event{Kind: runtime.EventToolUse, ToolUseID: cmd.id, ToolName: "bash", ToolInput: `{"command":"echo hi"}`})
				case cmdToolProgress:
					emit(runtime.Event{Kind: runtime.EventToolProgress, ToolUseID: cmd.id, ToolName: "bash", ToolOutput: "line1\nline2", ToolOutputReplace: true})
				case cmdRealText:
					emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "real progress"})
				}
			case <-ctx.Done():
				return
			}
		}
	}
	eng, st := newStallMockEngine(t, clock, runner, store.Agent{ID: "claude", Name: "claude", DisplayName: "Claude", Available: true})
	ctx := context.Background()
	tp, err := st.CreateTopic(ctx, store.Topic{Title: "真实进展判据"}, nil)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := eng.PostUserMessage(ctx, PostInput{TopicID: tp.ID, Content: "@claude 跑"}); err != nil {
		t.Fatal(err)
	}
	<-started
	base := clock.Now()
	waitStallUntil(t, 3*time.Second, "initial active state progress time", func() bool {
		stt, ok := eng.ActiveAgentStates(tp.ID)["claude"]
		return ok && stt.LastProgressAt != nil && stt.LastProgressAt.Equal(base)
	})
	peek0, err := eng.PeekTopic(ctx, tp.ID, "", "", 5)
	if err != nil || len(peek0.ActiveAgents) != 1 || peek0.ActiveAgents[0].LastProgressAt == nil || !peek0.ActiveAgents[0].LastProgressAt.Equal(base) {
		t.Fatalf("PeekTopic active snapshot must expose LastProgressAt=%v: %+v err=%v", base, peek0.ActiveAgents, err)
	}

	// Non-progress protocol events must not advance lastProgressAt.
	clock.Advance(5 * time.Minute)
	cmdCh <- command{kind: cmdEmptyProgress, id: "unknown-tool"}
	time.Sleep(40 * time.Millisecond)
	if stt := eng.ActiveAgentStates(tp.ID)["claude"]; stt.LastProgressAt == nil || !stt.LastProgressAt.Equal(base) {
		t.Fatalf("empty tool_progress must not advance lastProgressAt: got %+v want %v", stt.LastProgressAt, base)
	}
	peekEmpty, err := eng.PeekTopic(ctx, tp.ID, "", "", 5)
	if err != nil || len(peekEmpty.ActiveAgents) != 1 || peekEmpty.ActiveAgents[0].LastProgressAt == nil || !peekEmpty.ActiveAgents[0].LastProgressAt.Equal(base) {
		t.Fatalf("empty tool_progress must not advance peer snapshot LastProgressAt: %+v err=%v", peekEmpty.ActiveAgents, err)
	}

	// First usage advances; duplicate identical usage 1 fake-minute later must not.
	cmdCh <- command{kind: cmdUsage, n: 100}
	waitStallUntil(t, 3*time.Second, "first usage advances progress", func() bool {
		stt, ok := eng.ActiveAgentStates(tp.ID)["claude"]
		return ok && stt.LastProgressAt != nil && stt.LastProgressAt.Equal(clock.Now())
	})
	afterUsage := clock.Now()
	clock.Advance(time.Minute)
	cmdCh <- command{kind: cmdUsage, n: 100}
	time.Sleep(40 * time.Millisecond)
	if stt := eng.ActiveAgentStates(tp.ID)["claude"]; stt.LastProgressAt == nil || !stt.LastProgressAt.Equal(afterUsage) {
		t.Fatalf("duplicate usage must not advance lastProgressAt: got %+v want %v", stt.LastProgressAt, afterUsage)
	}

	// Real tool_progress update advances.
	cmdCh <- command{kind: cmdToolUse, id: "t1"}
	waitStallUntil(t, 3*time.Second, "tool_use advances progress", func() bool {
		stt, ok := eng.ActiveAgentStates(tp.ID)["claude"]
		return ok && stt.LastProgressAt != nil && stt.LastProgressAt.Equal(clock.Now())
	})
	afterToolUse := clock.Now()
	clock.Advance(time.Minute)
	cmdCh <- command{kind: cmdToolProgress, id: "t1"}
	waitStallUntil(t, 3*time.Second, "real tool_progress advances progress", func() bool {
		stt, ok := eng.ActiveAgentStates(tp.ID)["claude"]
		return ok && stt.LastProgressAt != nil && stt.LastProgressAt.After(afterToolUse)
	})

	// Real text progress clears stall state and broadcasts recovery edge.
	clock.Advance(10 * time.Minute)
	waitStallUntil(t, 3*time.Second, "probe phase", func() bool {
		stt := eng.ActiveAgentStates(tp.ID)["claude"]
		return stt.StallPhase == stallPhaseProbed || stt.StallPhase == stallPhaseProbing
	})
	evCh, unsub := eng.Broker().Subscribe(tp.ID)
	defer unsub()
	msgCountBefore := len(mustListMessages(t, st, tp.ID))
	cmdCh <- command{kind: cmdRealText}
	waitStallUntil(t, 3*time.Second, "real text clears stall state", func() bool {
		stt, ok := eng.ActiveAgentStates(tp.ID)["claude"]
		return ok && stt.StallPhase == "" && stt.StallNote == "" && stt.LastProgressAt != nil && stt.LastProgressAt.Equal(clock.Now())
	})
	if got := len(mustListMessages(t, st, tp.ID)); got != msgCountBefore {
		t.Fatalf("real progress must not create synthetic messages: before=%d after=%d", msgCountBefore, got)
	}
	sawRecovery := false
	deadline := time.After(2 * time.Second)
	for !sawRecovery {
		select {
		case ev := <-evCh:
			if ev.Type != "agent_status" {
				continue
			}
			m, ok := ev.Data.(map[string]any)
			if !ok {
				continue
			}
			if phase, ok := m["stallPhase"].(string); ok && phase == "" {
				if _, hasDeadline := m["stallDeadlineAt"]; hasDeadline {
					sawRecovery = true
				}
			}
		case <-deadline:
			t.Fatal("expected edge agent_status recovery broadcast with cleared stallPhase and updated deadline")
		}
	}
	eng.Cancel(tp.ID, "")
	eng.Wait()
}

func mustListMessages(t *testing.T, st *store.Store, topicID string) []store.Message {
	t.Helper()
	msgs, err := st.ListMessages(context.Background(), topicID, 0)
	if err != nil {
		t.Fatalf("list messages: %v", err)
	}
	return msgs
}

func TestStallProbeOnceBindingAndNoSyntheticMessage(t *testing.T) {
	t.Parallel()
	clock := newFakeStallClock(time.Now().UTC())
	var mu sync.Mutex
	type steerRec struct {
		turn int
		text string
	}
	var steers []steerRec
	turnSeq := atomic.Int32{}
	started1 := make(chan struct{})
	started2 := make(chan struct{})
	release1 := make(chan struct{})
	runner := runtime.NewMockRunner()
	runner.SteerHandler = func(ctx context.Context, req runtime.RunRequest, steerCh <-chan string, emit func(runtime.Event)) {
		turn := int(turnSeq.Add(1))
		emit(runtime.Event{Kind: runtime.EventSessionInit, SessionID: "sess-turn"})
		switch turn {
		case 1:
			close(started1)
			select {
			case s := <-steerCh:
				mu.Lock()
				steers = append(steers, steerRec{turn: 1, text: s})
				mu.Unlock()
				select {
				case <-release1:
				case <-ctx.Done():
					return
				}
			case <-release1:
			case <-ctx.Done():
				return
			}
			emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "turn1 done"})
		default:
			if turn == 2 {
				close(started2)
			}
			for {
				select {
				case s := <-steerCh:
					mu.Lock()
					steers = append(steers, steerRec{turn: turn, text: s})
					mu.Unlock()
				case <-ctx.Done():
					return
				}
			}
		}
	}
	eng, st := newStallMockEngine(t, clock, runner, store.Agent{ID: "claude", Name: "claude", DisplayName: "Claude", Available: true})
	ctx := context.Background()
	tp, err := st.CreateTopic(ctx, store.Topic{Title: "探活绑定"}, nil)
	if err != nil {
		t.Fatal(err)
	}
	base := clock.Now()
	if _, err := eng.PostUserMessage(ctx, PostInput{TopicID: tp.ID, Content: "@claude 第一轮"}); err != nil {
		t.Fatal(err)
	}
	<-started1
	// Not yet silent for ProbeDelay: finish turn 1 cleanly, then start turn 2.
	clock.Advance(5 * time.Minute)
	close(release1)
	waitStallUntil(t, 3*time.Second, "turn 1 idle", func() bool {
		return len(eng.ActiveAgents(tp.ID)) == 0
	})
	if _, err := eng.PostUserMessage(ctx, PostInput{TopicID: tp.ID, Content: "@claude 第二轮"}); err != nil {
		t.Fatal(err)
	}
	<-started2
	waitStallUntil(t, 3*time.Second, "turn2 active", func() bool {
		stt, ok := eng.ActiveAgentStates(tp.ID)["claude"]
		return ok && stt.MessageID != "" && stt.LastProgressAt != nil && stt.LastProgressAt.Equal(base.Add(5*time.Minute))
	})
	turn2MsgID := eng.ActiveAgentStates(tp.ID)["claude"].MessageID
	msgBefore := len(mustListMessages(t, st, tp.ID))
	// Turn 2 has been silent for ProbeDelay (10m) since its start at base+5m.
	clock.Advance(10 * time.Minute)
	waitStallUntil(t, 3*time.Second, "turn2 probe received", func() bool {
		mu.Lock()
		defer mu.Unlock()
		return len(steers) == 1 && steers[0].turn == 2
	})
	mu.Lock()
	gotText := steers[0].text
	mu.Unlock()
	if !strings.Contains(gotText, "系统检测到本轮长时间没有新进展") {
		t.Fatalf("unexpected probe prompt: %q", gotText)
	}
	if strings.Contains(gotText, "人类中途补充") {
		t.Fatalf("probe must not carry human steer metadata: %q", gotText)
	}
	// Probe must not split segments, create messages, or advance progress/deadline.
	if got := len(mustListMessages(t, st, tp.ID)); got != msgBefore {
		t.Fatalf("probe must not create messages: before=%d after=%d", msgBefore, got)
	}
	stt := eng.ActiveAgentStates(tp.ID)["claude"]
	if stt.MessageID != turn2MsgID {
		t.Fatalf("probe must not rotate active message ID: got %q want %q", stt.MessageID, turn2MsgID)
	}
	if stt.LastProgressAt == nil || !stt.LastProgressAt.Equal(base.Add(5*time.Minute)) {
		t.Fatalf("probe must not advance lastProgressAt: got %+v", stt.LastProgressAt)
	}
	if stt.StallDeadlineAt == nil || !stt.StallDeadlineAt.Equal(base.Add(35*time.Minute)) {
		t.Fatalf("probe must not move deadline: got %+v want %v", stt.StallDeadlineAt, base.Add(35*time.Minute))
	}
	// Another 5 minutes in the same silence segment must not probe a second time.
	clock.Advance(5 * time.Minute)
	time.Sleep(40 * time.Millisecond)
	mu.Lock()
	count := len(steers)
	mu.Unlock()
	if count != 1 {
		t.Fatalf("expected one probe per silence segment, got %d", count)
	}
	eng.Cancel(tp.ID, "")
	eng.Wait()
}

func TestStallWarningExtendWaitAndAutoStopHandoff(t *testing.T) {
	t.Parallel()
	clock := newFakeStallClock(time.Now().UTC())
	var mu sync.Mutex
	type pmCall struct {
		prompt string
	}
	var pmCalls []pmCall
	workerStarted := make(chan struct{})
	workerSteers := atomic.Int32{}
	runner := runtime.NewMockRunner()
	runner.SteerHandler = func(ctx context.Context, req runtime.RunRequest, steerCh <-chan string, emit func(runtime.Event)) {
		emit(runtime.Event{Kind: runtime.EventSessionInit, SessionID: "sess-" + req.AgentID})
		if req.AgentID == "worker" {
			select {
			case <-workerStarted:
			default:
				close(workerStarted)
			}
			for {
				select {
				case <-steerCh:
					workerSteers.Add(1)
				case <-ctx.Done():
					return
				}
			}
		}
		mu.Lock()
		pmCalls = append(pmCalls, pmCall{prompt: req.Prompt})
		mu.Unlock()
		emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "已接管核查"})
	}
	eng, st := newStallMockEngine(t, clock, runner,
		store.Agent{ID: "pm", Name: "pm", DisplayName: "PM", Available: true},
		store.Agent{ID: "worker", Name: "worker", DisplayName: "Worker", Available: true},
	)
	ctx := context.Background()
	tp, err := st.CreateTopic(ctx, store.Topic{Title: "止损交回", LeadAgentID: "pm"}, nil)
	if err != nil {
		t.Fatal(err)
	}
	base := clock.Now()
	evCh, unsub := eng.Broker().Subscribe(tp.ID)
	defer unsub()
	if _, err := eng.PostUserMessage(ctx, PostInput{TopicID: tp.ID, Content: "@worker 做长任务"}); err != nil {
		t.Fatal(err)
	}
	<-workerStarted
	waitStallUntil(t, 3*time.Second, "worker active state", func() bool {
		stt, ok := eng.ActiveAgentStates(tp.ID)["worker"]
		return ok && stt.MessageID != "" && stt.LastProgressAt != nil && stt.LastProgressAt.Equal(base) && stt.StallDeadlineAt != nil && stt.StallDeadlineAt.Equal(base.Add(30*time.Minute))
	})
	msgID := eng.ActiveAgentStates(tp.ID)["worker"].MessageID

	// 10m -> probe sent (no progress, deadline unchanged).
	clock.Advance(10 * time.Minute)
	waitStallUntil(t, 3*time.Second, "worker probe sent", func() bool {
		return workerSteers.Load() == 1
	})
	waitStallUntil(t, 3*time.Second, "worker probed phase", func() bool {
		return eng.ActiveAgentStates(tp.ID)["worker"].StallPhase == stallPhaseProbed
	})

	// 20m -> warning edge with deadline and SSE telemetry.
	clock.Advance(10 * time.Minute)
	waitStallUntil(t, 3*time.Second, "worker warning phase", func() bool {
		stt, ok := eng.ActiveAgentStates(tp.ID)["worker"]
		return ok && stt.StallPhase == stallPhaseWarning && stt.StallDeadlineAt != nil && stt.StallDeadlineAt.Equal(base.Add(30*time.Minute)) && stt.StallNote != ""
	})
	sawWarningSSE := false
	deadlineTimer := time.After(2 * time.Second)
	for !sawWarningSSE {
		select {
		case ev := <-evCh:
			if ev.Type != "agent_status" {
				continue
			}
			if m, ok := ev.Data.(map[string]any); ok && m["stallPhase"] == stallPhaseWarning {
				if m["stallDeadlineAt"] == base.Add(30*time.Minute).Format(time.RFC3339Nano) && m["lastProgressAt"] == base.Format(time.RFC3339Nano) && m["stallNote"] != "" {
					sawWarningSSE = true
				}
			}
		case <-deadlineTimer:
			t.Fatal("expected warning agent_status SSE with lastProgressAt/stallDeadlineAt/stallNote")
		}
	}

	// Extend-wait shifts deadline from max(now=+20m, old=+30m) + 30m = +60m.
	res, err := eng.ExtendAgentWait(ctx, ExtendWaitInput{TopicID: tp.ID, AgentID: "worker", MessageID: msgID, Minutes: 30})
	if err != nil {
		t.Fatalf("ExtendAgentWait: %v", err)
	}
	if !res.OK || !res.StallDeadlineAt.Equal(base.Add(60*time.Minute)) {
		t.Fatalf("unexpected extend result: %+v want deadline %v", res, base.Add(60*time.Minute))
	}
	waitStallUntil(t, 3*time.Second, "warning cleared after extend", func() bool {
		stt, ok := eng.ActiveAgentStates(tp.ID)["worker"]
		return ok && stt.StallPhase == "" && stt.StallDeadlineAt != nil && stt.StallDeadlineAt.Equal(base.Add(60*time.Minute))
	})
	// No hardcoded cumulative extension cap: second extension adds another 30m.
	res2, err := eng.ExtendAgentWait(ctx, ExtendWaitInput{TopicID: tp.ID, AgentID: "worker", MessageID: msgID, Minutes: 30})
	if err != nil {
		t.Fatalf("second ExtendAgentWait: %v", err)
	}
	if !res2.StallDeadlineAt.Equal(base.Add(90 * time.Minute)) {
		t.Fatalf("second extend deadline=%v want %v", res2.StallDeadlineAt, base.Add(90*time.Minute))
	}
	clock.Advance(60 * time.Minute) // now +80m -> 10m before +90m
	waitStallUntil(t, 3*time.Second, "warning re-armed", func() bool {
		return eng.ActiveAgentStates(tp.ID)["worker"].StallPhase == stallPhaseWarning
	})
	// Reach final deadline: auto-stop, handoff to topic lead PM.
	clock.Advance(10 * time.Minute)
	waitStallUntil(t, 4*time.Second, "worker stopped and PM called", func() bool {
		mu.Lock()
		defer mu.Unlock()
		return len(pmCalls) == 1 && len(eng.ActiveAgents(tp.ID)) == 0
	})
	eng.Wait()

	msgs := mustListMessages(t, st, tp.ID)
	var workerMsg, pmMsg, summaryMsg *store.Message
	for i := range msgs {
		m := &msgs[i]
		switch {
		case m.AgentID == "worker" && m.SenderType == store.SenderAgent:
			workerMsg = m
		case m.AgentID == "pm" && m.SenderType == store.SenderAgent:
			pmMsg = m
		case m.SenderType == store.SenderSystem && strings.Contains(m.Content, "自动止损异常摘要"):
			summaryMsg = m
		}
	}
	if workerMsg == nil || workerMsg.Status != store.StatusInterrupted {
		t.Fatalf("expected worker interrupted terminal message, got %+v", workerMsg)
	}
	if !strings.Contains(workerMsg.ErrorText, "长时间无真实进展") || strings.Contains(workerMsg.ErrorText, "已取消执行") {
		t.Fatalf("expected dedicated auto-stop reason distinct from manual cancel, got %q", workerMsg.ErrorText)
	}
	if summaryMsg == nil || !hasStallRecoveryMarker(summaryMsg.RoutingNote) {
		t.Fatalf("expected stall summary message with routing marker, got %+v", summaryMsg)
	}
	for _, want := range []string{"worker", "连续静默", "最后活动", "探活结果", "终止结果", workerMsg.ID, "严禁直接复制原任务重跑"} {
		if !strings.Contains(summaryMsg.Content, want) {
			t.Fatalf("summary missing %q:\n%s", want, summaryMsg.Content)
		}
	}
	if pmMsg == nil || !hasStallRecoveryMarker(pmMsg.RoutingNote) {
		t.Fatalf("expected PM recovery reply to inherit routing marker, got %+v", pmMsg)
	}
	mu.Lock()
	pmPrompt := pmCalls[0].prompt
	mu.Unlock()
	if !strings.Contains(pmPrompt, "自动止损异常摘要") || !strings.Contains(pmPrompt, "严禁直接复制原任务重跑") {
		t.Fatalf("expected PM prompt to include recovery summary and no-rerun instruction:\n%s", pmPrompt)
	}
	tpAfter, _ := st.GetTopic(ctx, tp.ID)
	if tpAfter.Status != store.TopicIdle {
		t.Fatalf("expected topic idle after PM completes, got %q (%q)", tpAfter.Status, tpAfter.StatusNote)
	}
}

func TestStallProbeUnsupportedAndProbeFailedHonestPhases(t *testing.T) {
	t.Parallel()
	t.Run("unsupported", func(t *testing.T) {
		t.Parallel()
		clock := newFakeStallClock(time.Now().UTC())
		started := make(chan struct{})
		mock := runtime.NewMockRunner()
		mock.Handler = func(ctx context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
			emit(runtime.Event{Kind: runtime.EventSessionInit, SessionID: "sess-static"})
			close(started)
			<-ctx.Done()
		}
		eng, st := newStallMockEngine(t, clock, mock, store.Agent{ID: "static", Name: "static", DisplayName: "Static", Available: true})
		ctx := context.Background()
		tp, _ := st.CreateTopic(ctx, store.Topic{Title: "探活不支持", LeadAgentID: "static"}, nil)
		if _, err := eng.PostUserMessage(ctx, PostInput{TopicID: tp.ID, Content: "@static 干活"}); err != nil {
			t.Fatal(err)
		}
		<-started
		clock.Advance(10 * time.Minute)
		waitStallUntil(t, 3*time.Second, "probe unsupported phase", func() bool {
			stt, ok := eng.ActiveAgentStates(tp.ID)["static"]
			return ok && stt.StallPhase == stallPhaseProbeUnsupported && strings.Contains(stt.StallNote, "不支持")
		})
		eng.Cancel(tp.ID, "")
		eng.Wait()
	})
	t.Run("failed", func(t *testing.T) {
		t.Parallel()
		clock := newFakeStallClock(time.Now().UTC())
		runner := &stallFailSteerRunner{started: make(chan struct{})}
		st, err := store.Open(filepath.Join(t.TempDir(), "failsteer.db"))
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = st.Close() })
		ctx := context.Background()
		if _, err := st.CreateAgent(ctx, store.Agent{ID: "broken", Name: "broken", DisplayName: "Broken", Adapter: "failsteer", Available: true}); err != nil {
			t.Fatal(err)
		}
		reg := runtime.NewDefaultRegistry()
		reg.Register("failsteer", runner)
		eng := New(st, reg)
		eng.SetStallOptions(stallTestConfig(clock))
		tp, _ := st.CreateTopic(ctx, store.Topic{Title: "探活失败"}, nil)
		if _, err := eng.PostUserMessage(ctx, PostInput{TopicID: tp.ID, Content: "@broken 干活"}); err != nil {
			t.Fatal(err)
		}
		<-runner.started
		clock.Advance(10 * time.Minute)
		waitStallUntil(t, 3*time.Second, "probe failed phase", func() bool {
			stt, ok := eng.ActiveAgentStates(tp.ID)["broken"]
			return ok && stt.StallPhase == stallPhaseProbeFailed && strings.Contains(stt.StallNote, "pipe broken")
		})
		eng.Cancel(tp.ID, "")
		eng.Wait()
	})
}

type stallFailSteerRunner struct {
	started chan struct{}
}

func (r *stallFailSteerRunner) Run(ctx context.Context, req runtime.RunRequest) (runtime.RunHandle, error) {
	h := &stallFailSteerHandle{events: make(chan runtime.Event, 8)}
	close(r.started)
	go func() {
		<-ctx.Done()
		h.closeEvents()
	}()
	return h, nil
}

type stallFailSteerHandle struct {
	events chan runtime.Event
	once   sync.Once
}

func (h *stallFailSteerHandle) Events() <-chan runtime.Event { return h.events }
func (h *stallFailSteerHandle) Steer(context.Context, string, ...runtime.Attachment) error {
	return errors.New("pipe broken")
}
func (h *stallFailSteerHandle) closeEvents() {
	h.once.Do(func() {
		h.events <- runtime.Event{Kind: runtime.EventDone}
		close(h.events)
	})
}

func TestStallManualCancelAndPausedQueueSuppressRecovery(t *testing.T) {
	t.Parallel()
	t.Run("manual single stop", func(t *testing.T) {
		t.Parallel()
		clock := newFakeStallClock(time.Now().UTC())
		workerStarted := make(chan struct{})
		var pmCalls atomic.Int32
		runner := runtime.NewMockRunner()
		runner.SteerHandler = func(ctx context.Context, req runtime.RunRequest, steerCh <-chan string, emit func(runtime.Event)) {
			emit(runtime.Event{Kind: runtime.EventSessionInit, SessionID: "sess-" + req.AgentID})
			if req.AgentID == "worker" {
				close(workerStarted)
				for {
					select {
					case <-steerCh:
					case <-ctx.Done():
						return
					}
				}
			}
			pmCalls.Add(1)
			emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "pm"})
		}
		eng, st := newStallMockEngine(t, clock, runner,
			store.Agent{ID: "pm", Name: "pm", DisplayName: "PM", Available: true},
			store.Agent{ID: "worker", Name: "worker", DisplayName: "Worker", Available: true},
		)
		ctx := context.Background()
		tp, _ := st.CreateTopic(ctx, store.Topic{Title: "人工单停隔离", LeadAgentID: "pm"}, nil)
		if _, err := eng.PostUserMessage(ctx, PostInput{TopicID: tp.ID, Content: "@worker 干活"}); err != nil {
			t.Fatal(err)
		}
		<-workerStarted
		clock.Advance(20 * time.Minute)
		waitStallUntil(t, 3*time.Second, "warning before manual stop", func() bool {
			return eng.ActiveAgentStates(tp.ID)["worker"].StallPhase == stallPhaseWarning
		})
		eng.CancelRunningKeepQueue(tp.ID, "worker")
		eng.Wait()
		if pmCalls.Load() != 0 {
			t.Fatalf("manual single stop must not wake PM, got %d calls", pmCalls.Load())
		}
		for _, m := range mustListMessages(t, st, tp.ID) {
			if m.SenderType == store.SenderSystem && strings.Contains(m.Content, "自动止损") {
				t.Fatalf("manual stop must not create auto-stop summary: %+v", m)
			}
		}
	})
	t.Run("paused queue", func(t *testing.T) {
		t.Parallel()
		clock := newFakeStallClock(time.Now().UTC())
		workerStarted := make(chan struct{})
		var pmCalls atomic.Int32
		runner := runtime.NewMockRunner()
		runner.SteerHandler = func(ctx context.Context, req runtime.RunRequest, steerCh <-chan string, emit func(runtime.Event)) {
			emit(runtime.Event{Kind: runtime.EventSessionInit, SessionID: "sess-" + req.AgentID})
			if req.AgentID == "worker" {
				close(workerStarted)
				for {
					select {
					case <-steerCh:
					case <-ctx.Done():
						return
					}
				}
			}
			pmCalls.Add(1)
			emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "pm"})
		}
		eng, st := newStallMockEngine(t, clock, runner,
			store.Agent{ID: "pm", Name: "pm", DisplayName: "PM", Available: true},
			store.Agent{ID: "worker", Name: "worker", DisplayName: "Worker", Available: true},
		)
		ctx := context.Background()
		tp, _ := st.CreateTopic(ctx, store.Topic{Title: "暂停队列隔离", LeadAgentID: "pm"}, nil)
		if _, err := eng.PostUserMessage(ctx, PostInput{TopicID: tp.ID, Content: "@worker 干活"}); err != nil {
			t.Fatal(err)
		}
		<-workerStarted
		clock.Advance(20 * time.Minute)
		waitStallUntil(t, 3*time.Second, "warning before pause", func() bool {
			return eng.ActiveAgentStates(tp.ID)["worker"].StallPhase == stallPhaseWarning
		})
		if _, err := eng.SetTopicQueuePaused(ctx, tp.ID, true, "manual pause"); err != nil {
			t.Fatal(err)
		}
		clock.Advance(10 * time.Minute)
		waitStallUntil(t, 4*time.Second, "auto stop while queue paused", func() bool {
			return len(eng.ActiveAgents(tp.ID)) == 0
		})
		eng.Wait()
		if pmCalls.Load() != 0 {
			t.Fatalf("paused queue must suppress auto handoff, got %d PM calls", pmCalls.Load())
		}
		tpAfter, _ := st.GetTopic(ctx, tp.ID)
		if tpAfter.Status != store.TopicError {
			t.Fatalf("expected topic error inbox state, got %q (%q)", tpAfter.Status, tpAfter.StatusNote)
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
			t.Fatal("expected auto-stopped topic to appear in attention inbox")
		}
	})
	t.Run("draining suppresses stop and handoff", func(t *testing.T) {
		t.Parallel()
		clock := newFakeStallClock(time.Now().UTC())
		workerStarted := make(chan struct{})
		var pmCalls atomic.Int32
		runner := runtime.NewMockRunner()
		runner.SteerHandler = func(ctx context.Context, req runtime.RunRequest, steerCh <-chan string, emit func(runtime.Event)) {
			emit(runtime.Event{Kind: runtime.EventSessionInit, SessionID: "sess-" + req.AgentID})
			if req.AgentID == "worker" {
				close(workerStarted)
				for {
					select {
					case <-steerCh:
					case <-ctx.Done():
						return
					}
				}
			}
			pmCalls.Add(1)
			emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "pm"})
		}
		eng, st := newStallMockEngine(t, clock, runner,
			store.Agent{ID: "pm", Name: "pm", DisplayName: "PM", Available: true},
			store.Agent{ID: "worker", Name: "worker", DisplayName: "Worker", Available: true},
		)
		ctx := context.Background()
		tp, _ := st.CreateTopic(ctx, store.Topic{Title: "draining 隔离", LeadAgentID: "pm"}, nil)
		if _, err := eng.PostUserMessage(ctx, PostInput{TopicID: tp.ID, Content: "@worker 干活"}); err != nil {
			t.Fatal(err)
		}
		<-workerStarted
		eng.mu.Lock()
		eng.draining = true
		eng.mu.Unlock()
		clock.Advance(35 * time.Minute)
		time.Sleep(60 * time.Millisecond)
		if len(eng.ActiveAgents(tp.ID)) != 1 {
			t.Fatalf("draining should skip auto-stop, active=%v", eng.ActiveAgents(tp.ID))
		}
		if pmCalls.Load() != 0 {
			t.Fatalf("draining must not wake PM, got %d", pmCalls.Load())
		}
		eng.mu.Lock()
		eng.draining = false
		eng.mu.Unlock()
		eng.Cancel(tp.ID, "")
		eng.Wait()
	})
	t.Run("archive suppresses handoff", func(t *testing.T) {
		t.Parallel()
		clock := newFakeStallClock(time.Now().UTC())
		workerStarted := make(chan struct{})
		var pmCalls atomic.Int32
		runner := runtime.NewMockRunner()
		runner.SteerHandler = func(ctx context.Context, req runtime.RunRequest, steerCh <-chan string, emit func(runtime.Event)) {
			emit(runtime.Event{Kind: runtime.EventSessionInit, SessionID: "sess-" + req.AgentID})
			if req.AgentID == "worker" {
				close(workerStarted)
				for {
					select {
					case <-steerCh:
					case <-ctx.Done():
						return
					}
				}
			}
			pmCalls.Add(1)
			emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "pm"})
		}
		eng, st := newStallMockEngine(t, clock, runner,
			store.Agent{ID: "pm", Name: "pm", DisplayName: "PM", Available: true},
			store.Agent{ID: "worker", Name: "worker", DisplayName: "Worker", Available: true},
		)
		ctx := context.Background()
		tp, _ := st.CreateTopic(ctx, store.Topic{Title: "归档隔离", LeadAgentID: "pm"}, nil)
		if _, err := eng.PostUserMessage(ctx, PostInput{TopicID: tp.ID, Content: "@worker 干活"}); err != nil {
			t.Fatal(err)
		}
		<-workerStarted
		if _, err := eng.ArchiveTopic(ctx, tp.ID); err != nil {
			t.Fatal(err)
		}
		clock.Advance(31 * time.Minute)
		time.Sleep(60 * time.Millisecond)
		eng.Wait()
		if pmCalls.Load() != 0 {
			t.Fatalf("archive must not wake PM, got %d", pmCalls.Load())
		}
	})
}

func TestStallStopFailedHonestStateThenRecovery(t *testing.T) {
	t.Parallel()
	clock := newFakeStallClock(time.Now().UTC())
	stuck := &stallStuckRunner{started: make(chan struct{}), release: make(chan struct{})}
	var pmCalls atomic.Int32
	var pmPrompt atomic.Value
	reg := runtime.NewDefaultRegistry()
	reg.Register("stuck", stuck)
	reg.Register("mock", &runtime.MockRunner{Handler: func(ctx context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
		pmCalls.Add(1)
		pmPrompt.Store(req.Prompt)
		emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "已核查"})
	}})
	st, err := store.Open(filepath.Join(t.TempDir(), "stuck.db"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = st.Close() })
	ctx := context.Background()
	if _, err := st.CreateAgent(ctx, store.Agent{ID: "pm", Name: "pm", DisplayName: "PM", Adapter: "mock", Available: true}); err != nil {
		t.Fatal(err)
	}
	if _, err := st.CreateAgent(ctx, store.Agent{ID: "stuck", Name: "stuck", DisplayName: "Stuck", Adapter: "stuck", Available: true}); err != nil {
		t.Fatal(err)
	}
	eng := New(st, reg)
	eng.SetStallOptions(stallTestConfig(clock))
	tp, _ := st.CreateTopic(ctx, store.Topic{Title: "回收失败诚实态", LeadAgentID: "pm"}, nil)
	if _, err := eng.PostUserMessage(ctx, PostInput{TopicID: tp.ID, Content: "@stuck 干活"}); err != nil {
		t.Fatal(err)
	}
	<-stuck.started
	clock.Advance(30 * time.Minute)
	waitStallUntil(t, 3*time.Second, "stopping phase", func() bool {
		stt, ok := eng.ActiveAgentStates(tp.ID)["stuck"]
		return ok && stt.StallPhase == stallPhaseStopping
	})
	// The turn ignores cancellation and stays alive past the reclaim budget.
	clock.Advance(300 * time.Millisecond)
	waitStallUntil(t, 3*time.Second, "stop_failed phase", func() bool {
		stt, ok := eng.ActiveAgentStates(tp.ID)["stuck"]
		return ok && stt.StallPhase == stallPhaseStopFailed && strings.Contains(stt.StallNote, "人工检查")
	})
	if pmCalls.Load() != 0 {
		t.Fatal("must not handoff before the terminal turn is actually persisted")
	}
	close(stuck.release)
	waitStallUntil(t, 4*time.Second, "PM recovery after delayed reclaim", func() bool {
		return pmCalls.Load() == 1 && len(eng.ActiveAgents(tp.ID)) == 0
	})
	eng.Wait()
	prompt, _ := pmPrompt.Load().(string)
	if !strings.Contains(prompt, "进程回收曾超时") {
		t.Fatalf("expected delayed reclaim honesty in summary, got:\n%s", prompt)
	}
}

type stallStuckRunner struct {
	started chan struct{}
	release chan struct{}
}

func (r *stallStuckRunner) Run(ctx context.Context, req runtime.RunRequest) (runtime.RunHandle, error) {
	h := &stallStuckHandle{events: make(chan runtime.Event, 8)}
	close(r.started)
	go func() {
		<-r.release
		h.events <- runtime.Event{Kind: runtime.EventTextDelta, Text: "late"}
		h.closeEvents()
	}()
	return h, nil
}

type stallStuckHandle struct {
	events chan runtime.Event
	once   sync.Once
}

func (h *stallStuckHandle) Events() <-chan runtime.Event { return h.events }
func (h *stallStuckHandle) Steer(context.Context, string, ...runtime.Attachment) error {
	return runtime.ErrSteerUnsupported
}
func (h *stallStuckHandle) closeEvents() {
	h.once.Do(func() {
		h.events <- runtime.Event{Kind: runtime.EventDone}
		close(h.events)
	})
}
