package engine

import (
	"context"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/i18n"
	"github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

func TestStallClockJumpWarningDoesNotSwallowProbe(t *testing.T) {
	t.Parallel()
	clock := newFakeStallClock(time.Now().UTC())
	workerStarted := make(chan struct{})
	var steers atomic.Int32
	runner := runtime.NewMockRunner()
	runner.SteerHandler = func(runCtx context.Context, req runtime.RunRequest, steerCh <-chan string, emit func(runtime.Event)) {
		emit(runtime.Event{Kind: runtime.EventSessionInit, SessionID: "sess-jump"})
		close(workerStarted)
		for {
			select {
			case <-steerCh:
				steers.Add(1)
			case <-runCtx.Done():
				return
			}
		}
	}
	eng, st := newStallMockEngine(t, clock, runner, store.Agent{ID: "worker", Name: "worker", DisplayName: "Worker", Available: true})
	ctx := context.Background()
	tp, err := st.CreateTopic(ctx, store.Topic{Title: "时钟跳跃探活", LeadAgentID: "worker"}, nil)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := eng.PostUserMessage(ctx, PostInput{TopicID: tp.ID, Content: "@worker 干活"}); err != nil {
		t.Fatal(err)
	}
	<-workerStarted
	waitStallUntil(t, 3*time.Second, "worker active", func() bool {
		_, ok := eng.ActiveAgentStates(tp.ID)["worker"]
		return ok
	})
	// Jump straight past both ProbeDelay and the warning threshold in one tick.
	clock.Advance(20 * time.Minute)
	waitStallUntil(t, 3*time.Second, "probe sent while warning active", func() bool {
		stt, ok := eng.ActiveAgentStates(tp.ID)["worker"]
		return ok && steers.Load() == 1 && stt.StallPhase == stallPhaseWarning
	})
	time.Sleep(40 * time.Millisecond)
	if steers.Load() != 1 {
		t.Fatalf("expected exactly one probe steer after clock jump, got %d", steers.Load())
	}
	if got := eng.ActiveAgentStates(tp.ID)["worker"].StallPhase; got != stallPhaseWarning {
		t.Fatalf("probe completion must not regress warning phase, got %q", got)
	}
	eng.Cancel(tp.ID, "")
	eng.Wait()
}

func TestStallWarningNoteHasNoHardcodedClock(t *testing.T) {
	t.Parallel()
	for _, en := range []bool{false, true} {
		note := formatStallPhaseNote(stallPhaseWarning, "", 5*time.Minute, en)
		if note == "" {
			t.Fatal("warning note must not be empty")
		}
		if strings.Contains(note, ":") {
			t.Fatalf("warning note must not embed an unlocalized clock time: %q", note)
		}
	}
}

func TestStallExplicitHumanReturnNeverWakesPM(t *testing.T) {
	t.Parallel()
	t.Run("single", func(t *testing.T) {
		t.Parallel()
		clock := newFakeStallClock(time.Now().UTC())
		workerStarted := make(chan struct{})
		var pmCalls atomic.Int32
		runner := runtime.NewMockRunner()
		runner.SteerHandler = func(runCtx context.Context, req runtime.RunRequest, steerCh <-chan string, emit func(runtime.Event)) {
			emit(runtime.Event{Kind: runtime.EventSessionInit, SessionID: "sess-" + req.AgentID})
			if req.AgentID == "worker" {
				close(workerStarted)
				for {
					select {
					case <-steerCh:
					case <-runCtx.Done():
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
		tp, err := st.CreateTopic(ctx, store.Topic{Title: "显式人工接管", LeadAgentID: "pm"}, nil)
		if err != nil {
			t.Fatal(err)
		}
		trigger, err := st.CreateMessage(ctx, store.Message{TopicID: tp.ID, SenderType: store.SenderUser, Content: "干活"})
		if err != nil {
			t.Fatal(err)
		}
		if err := eng.dispatchTargets(tp.ID, []string{"worker"}, ModeExecute, trigger, false, "", "", 0, "human"); err != nil {
			t.Fatal(err)
		}
		<-workerStarted
		clock.Advance(30 * time.Minute)
		waitStallUntil(t, 4*time.Second, "worker stopped", func() bool {
			return len(eng.ActiveAgents(tp.ID)) == 0
		})
		eng.Wait()
		if pmCalls.Load() != 0 {
			t.Fatalf("explicit human --then must not wake PM, got %d calls", pmCalls.Load())
		}
		tpAfter, _ := st.GetTopic(ctx, tp.ID)
		if tpAfter.Status != store.TopicError {
			t.Fatalf("expected error inbox state, got %q (%q)", tpAfter.Status, tpAfter.StatusNote)
		}
		if got := countStallSummaries(mustListMessages(t, st, tp.ID)); got != 0 {
			t.Fatalf("explicit human takeover must not create recovery summary, got %d", got)
		}
	})
	t.Run("parallel", func(t *testing.T) {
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
				emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "gemini done"})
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
		tp, err := st.CreateTopic(ctx, store.Topic{Title: "并行显式人工接管", LeadAgentID: "pm"}, nil)
		if err != nil {
			t.Fatal(err)
		}
		trigger, err := st.CreateMessage(ctx, store.Message{TopicID: tp.ID, SenderType: store.SenderUser, Content: "并行"})
		if err != nil {
			t.Fatal(err)
		}
		eng.dispatchParallelGroupTargets(tp.ID, []string{"codex", "gemini"}, trigger, false, "", "", "", 0, "human", nil)
		<-codexStarted
		waitStallUntil(t, 3*time.Second, "gemini finished", func() bool {
			return len(eng.ActiveAgentStates(tp.ID)) == 1
		})
		clock.Advance(30 * time.Minute)
		waitStallUntil(t, 4*time.Second, "parallel group stopped", func() bool {
			return len(eng.ActiveAgents(tp.ID)) == 0
		})
		eng.Wait()
		if pmCalls.Load() != 0 {
			t.Fatalf("parallel explicit human --then must not wake PM, got %d calls", pmCalls.Load())
		}
		tpAfter, _ := st.GetTopic(ctx, tp.ID)
		if tpAfter.Status != store.TopicError {
			t.Fatalf("expected error inbox state, got %q (%q)", tpAfter.Status, tpAfter.StatusNote)
		}
	})
}

func TestHandoffMetaPreservesExplicitHuman(t *testing.T) {
	t.Parallel()
	trigger := store.Message{Action: &store.ActionIntent{
		Action:     "handoff",
		Targets:    []string{"worker"},
		ThenNotify: "human",
	}}
	if _, ret := handoffMetaFromTrigger(store.QueueSourceHandoff, trigger, "worker"); ret != "human" {
		t.Fatalf("explicit human return target must survive queued handoff metadata, got %q", ret)
	}
}

func TestStallParallelNormalSummaryPreservesBudgetMarker(t *testing.T) {
	t.Parallel()
	clock := newFakeStallClock(time.Now().UTC())
	var pmCalls atomic.Int32
	runner := runtime.NewMockRunner()
	runner.SteerHandler = func(runCtx context.Context, req runtime.RunRequest, steerCh <-chan string, emit func(runtime.Event)) {
		emit(runtime.Event{Kind: runtime.EventSessionInit, SessionID: "sess-" + req.AgentID})
		if req.AgentID == "pm" {
			pmCalls.Add(1)
		}
		emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "done"})
	}
	eng, st := newStallMockEngine(t, clock, runner,
		store.Agent{ID: "pm", Name: "pm", DisplayName: "PM", Available: true},
		store.Agent{ID: "a", Name: "a", DisplayName: "A", Available: true},
		store.Agent{ID: "b", Name: "b", DisplayName: "B", Available: true},
	)
	ctx := context.Background()
	tp, err := st.CreateTopic(ctx, store.Topic{Title: "并行正常汇总标记", LeadAgentID: "pm"}, nil)
	if err != nil {
		t.Fatal(err)
	}
	trigger, err := st.CreateMessage(ctx, store.Message{
		TopicID:     tp.ID,
		SenderType:  store.SenderUser,
		Content:     "并行正常完成",
		RoutingNote: stallRecoveryMarker,
	})
	if err != nil {
		t.Fatal(err)
	}
	eng.dispatchParallelGroupTargets(tp.ID, []string{"a", "b"}, trigger, false, "", "", "", 0, "pm", nil)
	waitStallUntil(t, 4*time.Second, "parallel summary and PM finished", func() bool {
		return pmCalls.Load() == 1 && len(eng.ActiveAgents(tp.ID)) == 0 && len(eng.ActiveAgentStates(tp.ID)) == 0
	})
	eng.Wait()
	msgs := mustListMessages(t, st, tp.ID)
	var summary *store.Message
	var pmMsg *store.Message
	for i := range msgs {
		m := &msgs[i]
		if m.SenderType == store.SenderSystem && strings.Contains(m.Content, "并行结果") && strings.Contains(m.Content, "汇总收口") {
			summary = m
		}
		if m.AgentID == "pm" && m.SenderType == store.SenderAgent {
			pmMsg = m
		}
	}
	if summary == nil || !hasStallRecoveryMarker(summary.RoutingNote) {
		t.Fatalf("normal parallel summary must inherit stall recovery marker, got %+v", summary)
	}
	if pmMsg == nil || !hasStallRecoveryMarker(pmMsg.RoutingNote) {
		t.Fatalf("PM turn triggered by normal parallel summary must inherit marker, got %+v", pmMsg)
	}
}

func TestStallParallelRecoveryDispatchesWhileSiblingRunning(t *testing.T) {
	t.Parallel()
	clock := newFakeStallClock(time.Now().UTC())
	var codexOnce, geminiOnce sync.Once
	codexStarted := make(chan struct{})
	geminiStarted := make(chan struct{})
	geminiEmitCh := make(chan struct{}, 1)
	geminiDone := make(chan struct{})
	var pmCalls atomic.Int32
	var pmPrompt atomic.Value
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
				case <-geminiEmitCh:
					emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "gemini progress"})
				case <-geminiDone:
					emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "gemini done"})
					return
				case <-runCtx.Done():
					return
				}
			}
		case "pm":
			pmCalls.Add(1)
			pmPrompt.Store(req.Prompt)
			emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "pm done"})
		}
	}
	eng, st := newStallMockEngine(t, clock, runner,
		store.Agent{ID: "pm", Name: "pm", DisplayName: "PM", Available: true},
		store.Agent{ID: "codex", Name: "codex", DisplayName: "Codex", Available: true},
		store.Agent{ID: "gemini", Name: "gemini", DisplayName: "Gemini", Available: true},
	)
	ctx := context.Background()
	tp, err := st.CreateTopic(ctx, store.Topic{Title: "并行及时交回", LeadAgentID: "pm"}, nil)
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
	base := clock.Now()
	clock.Advance(25 * time.Minute)
	geminiEmitCh <- struct{}{}
	waitStallUntil(t, 3*time.Second, "gemini progress at +25m", func() bool {
		stt, ok := eng.ActiveAgentStates(tp.ID)["gemini"]
		return ok && stt.LastProgressAt != nil && stt.LastProgressAt.Equal(base.Add(25*time.Minute))
	})
	clock.Advance(5 * time.Minute)
	waitStallUntil(t, 4*time.Second, "PM woken while gemini still running", func() bool {
		if pmCalls.Load() < 1 {
			return false
		}
		_, active := eng.ActiveAgentStates(tp.ID)["gemini"]
		return active
	})
	prompt, _ := pmPrompt.Load().(string)
	if !strings.Contains(prompt, "自动止损异常摘要") || !strings.Contains(prompt, "@gemini 进行中") {
		t.Fatalf("early parallel recovery prompt must note the running sibling:\n%s", prompt)
	}
	close(geminiDone)
	waitStallUntil(t, 4*time.Second, "final parallel summary archived", func() bool {
		if len(eng.ActiveAgents(tp.ID)) != 0 || len(eng.ActiveAgentStates(tp.ID)) != 0 {
			return false
		}
		for _, m := range mustListMessages(t, st, tp.ID) {
			if m.SenderType == store.SenderSystem && strings.Contains(m.Content, "异常成员") && strings.Contains(m.Content, "并行结果") {
				return true
			}
		}
		return false
	})
	eng.Wait()
	time.Sleep(60 * time.Millisecond)
	if pmCalls.Load() != 1 {
		t.Fatalf("final parallel summary must not wake PM again, got %d calls", pmCalls.Load())
	}
	msgs := mustListMessages(t, st, tp.ID)
	if got := countStallSummaries(msgs); got != 1 {
		t.Fatalf("expected exactly one stall recovery summary, got %d", got)
	}
	for _, m := range msgs {
		if m.SenderType == store.SenderSystem && strings.Contains(m.Content, "异常成员") {
			if !hasStallRecoveryMarker(m.RoutingNote) {
				t.Fatalf("final parallel archive summary missing marker: %q", m.RoutingNote)
			}
		}
	}
}

func TestStallRecoverySummaryHonestProcessTreeWording(t *testing.T) {
	t.Parallel()
	info := stallRecoveryInfo{
		AgentID:           "worker",
		AgentName:         "Worker",
		OriginalMessageID: "msg-1",
		SilentFor:         30 * time.Minute,
		LastActivity:      "调用 bash",
		ProbeResult:       stallPhaseProbed,
	}
	zh := formatStallRecoverySummary([]stallRecoveryInfo{info}, i18n.LocaleZhCN)
	if !strings.Contains(zh, "已中止原回合并请求清理进程树") || strings.Contains(zh, "已回收进程树") {
		t.Fatalf("summary must not claim confirmed process-tree reclamation:\n%s", zh)
	}
	en := formatStallRecoverySummary([]stallRecoveryInfo{info}, i18n.LocaleEn)
	if !strings.Contains(en, "process-tree cleanup requested") || strings.Contains(en, "process tree reclaimed") {
		t.Fatalf("english summary must not claim confirmed process-tree reclamation:\n%s", en)
	}
}

func TestStallRecoveryPublishesStructuredOutcome(t *testing.T) {
	t.Parallel()
	clock := newFakeStallClock(time.Now().UTC())
	workerStarted := make(chan struct{})
	var pmCalls atomic.Int32
	runner := runtime.NewMockRunner()
	runner.SteerHandler = func(runCtx context.Context, req runtime.RunRequest, steerCh <-chan string, emit func(runtime.Event)) {
		emit(runtime.Event{Kind: runtime.EventSessionInit, SessionID: "sess-" + req.AgentID})
		if req.AgentID == "worker" {
			close(workerStarted)
			for {
				select {
				case <-steerCh:
				case <-runCtx.Done():
					return
				}
			}
		}
		pmCalls.Add(1)
		emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "已接管"})
	}
	eng, st := newStallMockEngine(t, clock, runner,
		store.Agent{ID: "pm", Name: "pm", DisplayName: "PM", Available: true},
		store.Agent{ID: "worker", Name: "worker", DisplayName: "Worker", Available: true},
	)
	ctx := context.Background()
	tp, err := st.CreateTopic(ctx, store.Topic{Title: "结构化交回契约", LeadAgentID: "pm"}, nil)
	if err != nil {
		t.Fatal(err)
	}
	evCh, unsub := eng.Broker().Subscribe(tp.ID)
	defer unsub()
	if _, err := eng.PostUserMessage(ctx, PostInput{TopicID: tp.ID, Content: "@worker 干活"}); err != nil {
		t.Fatal(err)
	}
	<-workerStarted
	clock.Advance(30 * time.Minute)
	waitStallUntil(t, 4*time.Second, "PM took over", func() bool {
		return pmCalls.Load() == 1 && len(eng.ActiveAgents(tp.ID)) == 0
	})
	eng.Wait()
	found := false
	timeout := time.After(2 * time.Second)
	for !found {
		select {
		case ev := <-evCh:
			if ev.Type != "stall_recovery" {
				continue
			}
			data, ok := ev.Data.(map[string]any)
			if !ok {
				continue
			}
			if data["outcome"] == "dispatched" && data["targetAgentId"] == "pm" && data["summaryMessageId"] != "" {
				msgID, _ := data["summaryMessageId"].(string)
				if data["agentId"] != "worker" || data["messageId"] == "" {
					t.Fatalf("stall_recovery event missing stalled agent/message identity: %+v", data)
				}
				if m, gErr := st.GetMessage(ctx, msgID); gErr == nil && hasStallRecoveryMarker(m.RoutingNote) &&
					strings.Contains(m.RoutingNote, "outcome=dispatched") &&
					strings.Contains(m.RoutingNote, "target=pm") &&
					strings.Contains(m.RoutingNote, "agent=worker") &&
					strings.Contains(m.RoutingNote, "msg=") {
					found = true
				}
			}
		case <-timeout:
			t.Fatal("expected structured stall_recovery SSE event with dispatched outcome and summary message ID")
		}
	}
}

type stallForceKillRunner struct {
	started chan struct{}
	release chan struct{}
	kills   atomic.Int32
}

func (r *stallForceKillRunner) Run(ctx context.Context, req runtime.RunRequest) (runtime.RunHandle, error) {
	h := &stallForceKillHandle{events: make(chan runtime.Event, 8), runner: r}
	close(r.started)
	go func() {
		<-r.release
		h.events <- runtime.Event{Kind: runtime.EventTextDelta, Text: "late"}
		h.closeEvents()
	}()
	return h, nil
}

type stallForceKillHandle struct {
	events chan runtime.Event
	runner *stallForceKillRunner
	once   sync.Once
}

func (h *stallForceKillHandle) Events() <-chan runtime.Event { return h.events }
func (h *stallForceKillHandle) Steer(context.Context, string, ...runtime.Attachment) error {
	return runtime.ErrSteerUnsupported
}
func (h *stallForceKillHandle) ForceKill() {
	h.runner.kills.Add(1)
	select {
	case <-h.runner.release:
	default:
		close(h.runner.release)
	}
}
func (h *stallForceKillHandle) closeEvents() {
	h.once.Do(func() {
		h.events <- runtime.Event{Kind: runtime.EventDone}
		close(h.events)
	})
}

func TestStallStopFailedCancelTriggersForceKill(t *testing.T) {
	t.Parallel()
	clock := newFakeStallClock(time.Now().UTC())
	stuck := &stallForceKillRunner{started: make(chan struct{}), release: make(chan struct{})}
	var pmCalls atomic.Int32
	reg := runtime.NewDefaultRegistry()
	reg.Register("stuck", stuck)
	reg.Register("mock", &runtime.MockRunner{Handler: func(ctx context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
		pmCalls.Add(1)
		emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "pm"})
	}})
	st, err := store.Open(filepath.Join(t.TempDir(), "forcekill.db"))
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
	tp, err := st.CreateTopic(ctx, store.Topic{Title: "二次强杀", LeadAgentID: "pm"}, nil)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := eng.PostUserMessage(ctx, PostInput{TopicID: tp.ID, Content: "@stuck 干活"}); err != nil {
		t.Fatal(err)
	}
	<-stuck.started
	clock.Advance(30 * time.Minute)
	waitStallUntil(t, 3*time.Second, "stopping phase", func() bool {
		stt, ok := eng.ActiveAgentStates(tp.ID)["stuck"]
		return ok && stt.StallPhase == stallPhaseStopping
	})
	clock.Advance(300 * time.Millisecond)
	waitStallUntil(t, 3*time.Second, "stop_failed phase", func() bool {
		stt, ok := eng.ActiveAgentStates(tp.ID)["stuck"]
		return ok && stt.StallPhase == stallPhaseStopFailed
	})
	eng.CancelRunningKeepQueue(tp.ID, "stuck")
	waitStallUntil(t, 3*time.Second, "force kill fired and turn ended", func() bool {
		return stuck.kills.Load() == 1 && len(eng.ActiveAgents(tp.ID)) == 0
	})
	eng.Wait()
	if pmCalls.Load() != 0 {
		t.Fatalf("manual cancel after stop_failed must not wake PM, got %d", pmCalls.Load())
	}
}

func TestStallSubtopicSingleMemberErrorNotifiesParent(t *testing.T) {
	t.Parallel()
	clock := newFakeStallClock(time.Now().UTC())
	workerStarted := make(chan struct{})
	runner := runtime.NewMockRunner()
	runner.SteerHandler = func(runCtx context.Context, req runtime.RunRequest, steerCh <-chan string, emit func(runtime.Event)) {
		emit(runtime.Event{Kind: runtime.EventSessionInit, SessionID: "sess-" + req.AgentID})
		if req.AgentID == "worker" {
			close(workerStarted)
			for {
				select {
				case <-steerCh:
				case <-runCtx.Done():
					return
				}
			}
		}
		emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "pm got it"})
	}
	eng, st := newStallMockEngine(t, clock, runner,
		store.Agent{ID: "pm", Name: "pm", DisplayName: "PM", Available: true},
		store.Agent{ID: "worker", Name: "worker", DisplayName: "Worker", Available: true},
	)
	ctx := context.Background()
	parent, err := st.CreateTopic(ctx, store.Topic{Title: "父话题", LeadAgentID: "pm"}, nil)
	if err != nil {
		t.Fatal(err)
	}
	child, err := st.CreateTopic(ctx, store.Topic{Title: "子话题止损回传", ReturnTopicID: parent.ID, ReturnAgentID: "pm"}, nil)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := eng.PostUserMessage(ctx, PostInput{TopicID: child.ID, Content: "@worker 干活"}); err != nil {
		t.Fatal(err)
	}
	<-workerStarted
	clock.Advance(30 * time.Minute)
	waitStallUntil(t, 5*time.Second, "parent receives subtopic error return", func() bool {
		msgs, err := st.ListMessages(ctx, parent.ID, 0)
		if err != nil {
			return false
		}
		for _, m := range msgs {
			if strings.Contains(m.Content, "执行异常中断") {
				return true
			}
		}
		return false
	})
	waitStallUntil(t, 4*time.Second, "child error inbox", func() bool {
		tp, err := st.GetTopic(ctx, child.ID)
		return err == nil && tp.Status == store.TopicError
	})
	eng.Wait()
}
