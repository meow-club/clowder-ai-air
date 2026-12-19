package engine

import (
	"context"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

func waitSignal[T any](t *testing.T, ch <-chan T, msg string) T {
	t.Helper()
	select {
	case v := <-ch:
		return v
	case <-time.After(3 * time.Second):
		t.Fatal(msg)
		var zero T
		return zero
	}
}

func findSystemSummary(msgs []store.Message) string {
	for _, m := range msgs {
		if m.SenderType == store.SenderSystem && strings.Contains(m.Content, "并行结果") {
			return m.Content
		}
	}
	return ""
}

func TestMentionAliasMatchesLongestAndPrefersAvailable(t *testing.T) {
	agents := []store.Agent{
		{ID: "cat", Name: "猫", DisplayName: "猫", Aliases: []string{"离线"}, Adapter: "mock", Available: true},
		{ID: "offline", Name: "离线 猫猫", DisplayName: "离线 猫猫", Adapter: "mock", Available: false},
		{ID: "shadow", Name: "同名", DisplayName: "同名", Adapter: "mock", Available: false},
		{ID: "live", Name: "同名", DisplayName: "同名", Adapter: "mock", Available: true},
	}
	if got := ParseUserMentions("@离线 猫猫 你好", agents, nil); len(got) != 0 {
		t.Fatalf("longer unavailable alias must beat short available alias, got %v", got)
	}
	blocked := findUnavailableMentions("@离线 猫猫 你好", agents)
	if len(blocked) != 1 || blocked[0].ID != "offline" {
		t.Fatalf("expected offline mention blocked, got %+v", blocked)
	}
	if got := ParseUserMentions("@同名 你好", agents, nil); len(got) != 1 || got[0] != "live" {
		t.Fatalf("available same-name agent should win, got %v", got)
	}
	if blocked := findUnavailableMentions("@同名 你好", agents); len(blocked) != 0 {
		t.Fatalf("available same-name mention must not be blocked, got %+v", blocked)
	}
	if got := ParseUserMentions("@all", agents, nil); len(got) != 2 {
		t.Fatalf("group expansion should include only available members, got %v", got)
	}
}

func TestPostUserMessageRejectsUnavailableExplicitMentions(t *testing.T) {
	ctx := context.Background()
	started := make(chan struct{}, 1)
	release := make(chan struct{})
	steered := make(chan string, 4)
	eng, st := setupSteerTestEngine(t, func(rctx context.Context, req runtime.RunRequest, steerCh <-chan string, emit func(runtime.Event)) {
		select {
		case started <- struct{}{}:
		default:
		}
		for {
			select {
			case s := <-steerCh:
				steered <- s
			case <-release:
				emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "done"})
				return
			case <-rctx.Done():
				return
			}
		}
	})
	if _, err := st.CreateAgent(ctx, store.Agent{
		ID: "offline", Name: "离线猫", DisplayName: "离线猫", Adapter: "mock",
		Aliases: []string{"老离"}, Available: false,
	}); err != nil {
		t.Fatalf("create offline agent: %v", err)
	}
	eng.SetAgentReadinessResolver(func(_ context.Context, agents []store.Agent) []store.Agent {
		for i := range agents {
			if agents[i].ID == "codex" {
				agents[i].RuntimeUnavailable = true
				agents[i].RuntimeUnavailableReason = "CLI 离线"
			}
		}
		return agents
	})
	tp, err := st.CreateTopic(ctx, store.Topic{Title: "离线提及校验"}, nil)
	if err != nil {
		t.Fatalf("create topic: %v", err)
	}

	// Mentions inside code spans, fenced blocks, and emails are ignored; normal routing still works.
	first := "看 `@offline` 和 test@offline.com\n```\n@codex\n```\n@claude 长任务"
	res, err := eng.PostUserMessage(ctx, PostInput{TopicID: tp.ID, Content: first})
	if err != nil {
		t.Fatalf("normal mention with code/email should route, got error: %v", err)
	}
	if len(res.Routing.TargetAgentIDs) != 1 || res.Routing.TargetAgentIDs[0] != "claude" {
		t.Fatalf("expected routing to claude, got %+v", res.Routing)
	}
	waitSignal(t, started, "claude did not start")
	before, _ := st.ListMessages(ctx, tp.ID, 0)

	checks := []struct {
		content string
		want    []string
	}{
		{"@offline 看下", []string{"离线猫", "offline", "离线"}},
		{"@老离 看下", []string{"离线猫", "offline"}},
		{"@codex 看下", []string{"codex", "CLI 离线"}},
		{"@offline @claude 混合提及", []string{"离线猫", "offline"}},
	}
	for _, tc := range checks {
		_, err := eng.PostUserMessage(ctx, PostInput{TopicID: tp.ID, Content: tc.content})
		if err == nil {
			t.Fatalf("expected error for %q", tc.content)
		}
		for _, want := range tc.want {
			if !strings.Contains(err.Error(), want) {
				t.Fatalf("error for %q = %q, expected mention of %q", tc.content, err.Error(), want)
			}
		}
		after, _ := st.ListMessages(ctx, tp.ID, 0)
		if len(after) != len(before) {
			t.Fatalf("rejected mention %q should not create messages", tc.content)
		}
		select {
		case s := <-steered:
			t.Fatalf("rejected mention %q wrongly steered active agent: %q", tc.content, s)
		default:
		}
	}

	close(release)
	eng.Wait()
}

func TestParallelBarrierReportsPerTargetOutcomes(t *testing.T) {
	ctx := context.Background()
	startedCodex := make(chan struct{}, 1)
	startedExtra := make(chan struct{}, 1)
	releaseCodex := make(chan struct{})
	var mu sync.Mutex
	claudeCalls := 0
	eng, st := setupTestEngine(t, func(rctx context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
		switch req.AgentID {
		case "claude":
			mu.Lock()
			claudeCalls++
			call := claudeCalls
			mu.Unlock()
			if call == 1 {
				emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "并行开始\n```clowder-action\n{\"action\":\"parallel\",\"targets\":[\"codex\",\"gemini\",\"extra\"],\"goal\":\"各自核验\",\"thenNotify\":\"claude\"}\n```"})
				return
			}
			emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "汇总完成"})
		case "codex":
			select {
			case startedCodex <- struct{}{}:
			default:
			}
			<-releaseCodex
			emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "codex ok"})
		case "gemini":
			emit(runtime.Event{Kind: runtime.EventError, Err: "gemini boom"})
		case "extra":
			select {
			case startedExtra <- struct{}{}:
			default:
			}
			<-rctx.Done()
		}
	})
	if _, err := st.CreateAgent(ctx, store.Agent{
		ID: "extra", Name: "extra", DisplayName: "Extra", Adapter: "mock", Available: true,
	}); err != nil {
		t.Fatalf("create extra agent: %v", err)
	}
	tp, err := st.CreateTopic(ctx, store.Topic{Title: "并行终态汇总"}, nil)
	if err != nil {
		t.Fatalf("create topic: %v", err)
	}
	if _, err := eng.PostUserMessage(ctx, PostInput{TopicID: tp.ID, Content: "@claude 开始并行"}); err != nil {
		t.Fatalf("post: %v", err)
	}
	for _, ch := range []chan struct{}{startedCodex, startedExtra} {
		waitSignal(t, ch, "parallel target did not start")
	}
	eng.CancelRunningKeepQueue(tp.ID, "extra")
	close(releaseCodex)
	eng.Wait()

	msgs, _ := st.ListMessages(ctx, tp.ID, 0)
	summary := findSystemSummary(msgs)
	if summary == "" {
		t.Fatalf("expected system summary message, got %+v", msgs)
	}
	for _, want := range []string{"@codex 成功", "@gemini 失败", "@extra 取消", "交由 @claude"} {
		if !strings.Contains(summary, want) {
			t.Fatalf("summary %q missing %q", summary, want)
		}
	}
	if strings.Contains(summary, "已全部完成") {
		t.Fatalf("summary must not claim all complete on failure/cancel: %q", summary)
	}
	mu.Lock()
	calls := claudeCalls
	mu.Unlock()
	if calls != 2 {
		t.Fatalf("expected claude to be notified once after barrier, calls=%d", calls)
	}
}

func TestParallelHumanSummaryAndStoppedTopicNoRedispatch(t *testing.T) {
	ctx := context.Background()
	var mu sync.Mutex
	claudeCalls := 0
	eng, st := setupTestEngine(t, func(rctx context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
		switch req.AgentID {
		case "claude":
			mu.Lock()
			claudeCalls++
			mu.Unlock()
			emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "并行\n```clowder-action\n{\"action\":\"parallel\",\"targets\":[\"codex\",\"gemini\"],\"goal\":\"检查\",\"thenNotify\":\"human\"}\n```"})
		case "codex":
			emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "codex ok"})
		case "gemini":
			emit(runtime.Event{Kind: runtime.EventError, Err: "gemini boom"})
		}
	})
	tp, err := st.CreateTopic(ctx, store.Topic{Title: "人类汇总"}, nil)
	if err != nil {
		t.Fatalf("create topic: %v", err)
	}
	if _, err := eng.PostUserMessage(ctx, PostInput{TopicID: tp.ID, Content: "@claude 开始"}); err != nil {
		t.Fatalf("post: %v", err)
	}
	eng.Wait()
	msgs, _ := st.ListMessages(ctx, tp.ID, 0)
	summary := findSystemSummary(msgs)
	if !strings.Contains(summary, "@codex 成功") || !strings.Contains(summary, "@gemini 失败") {
		t.Fatalf("human summary missing per-target outcomes: %q", summary)
	}
	if cur, _ := st.GetTopic(ctx, tp.ID); cur.Status != store.TopicError {
		t.Fatalf("expected failure state preserved after human summary, got %q", cur.Status)
	}

	codexStarted := make(chan struct{}, 1)
	geminiStarted := make(chan struct{}, 1)
	var mu2 sync.Mutex
	claudeCalls2 := 0
	eng2, st2 := setupTestEngine(t, func(rctx context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
		switch req.AgentID {
		case "claude":
			mu2.Lock()
			claudeCalls2++
			mu2.Unlock()
			emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "并行\n```clowder-action\n{\"action\":\"parallel\",\"targets\":[\"codex\",\"gemini\"],\"goal\":\"检查\",\"thenNotify\":\"claude\"}\n```"})
		case "codex":
			select {
			case codexStarted <- struct{}{}:
			default:
			}
			<-rctx.Done()
		case "gemini":
			select {
			case geminiStarted <- struct{}{}:
			default:
			}
			<-rctx.Done()
		}
	})
	tp2, _ := st2.CreateTopic(ctx, store.Topic{Title: "停止后不重派"}, nil)
	if _, err := eng2.PostUserMessage(ctx, PostInput{TopicID: tp2.ID, Content: "@claude 开始"}); err != nil {
		t.Fatalf("post 2: %v", err)
	}
	for _, ch := range []chan struct{}{codexStarted, geminiStarted} {
		waitSignal(t, ch, "parallel target did not start")
	}
	eng2.Cancel(tp2.ID, "")
	eng2.Wait()
	mu2.Lock()
	calls2 := claudeCalls2
	mu2.Unlock()
	if calls2 != 1 {
		t.Fatalf("stopped topic must not re-dispatch thenNotify, claude calls=%d", calls2)
	}
	msgs2, _ := st2.ListMessages(ctx, tp2.ID, 0)
	for _, m := range msgs2 {
		if strings.Contains(m.Content, "并行结果") {
			t.Fatalf("stopped topic must not publish summary: %+v", m)
		}
	}
}

func TestDispatchQueueSteerFailureKeepsQueueWithoutBubble(t *testing.T) {
	ctx := context.Background()
	started := make(chan struct{}, 1)
	release := make(chan struct{})
	eng, st := setupTestEngine(t, func(rctx context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
		select {
		case started <- struct{}{}:
		default:
		}
		select {
		case <-release:
		case <-rctx.Done():
			return
		}
		emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "done"})
	})
	tp, _ := st.CreateTopic(ctx, store.Topic{Title: "队列 steer 失败"}, nil)

	if _, err := eng.PostUserMessage(ctx, PostInput{TopicID: tp.ID, Content: "@claude 长任务"}); err != nil {
		t.Fatalf("post 1: %v", err)
	}
	waitSignal(t, started, "claude did not start")
	queued, err := eng.PostUserMessage(ctx, PostInput{TopicID: tp.ID, Content: "@claude 补充失败", Delivery: DeliveryQueue})
	if err != nil || !queued.Queued || queued.QueuedEntry == nil {
		t.Fatalf("expected queued entry, got %+v err=%v", queued, err)
	}
	res, err := eng.DispatchTopicQueueEntry(ctx, tp.ID, queued.QueuedEntry.ID, DispatchQueueInput{
		Targets: []DispatchTargetAction{{AgentID: "claude", Mode: DispatchModeSteer}},
	})
	if err != nil {
		t.Fatalf("dispatch: %v", err)
	}
	if len(res.SteeredIDs) != 0 || len(res.SkippedIDs) != 1 || res.SkippedIDs[0] != "claude" || res.Message != nil {
		t.Fatalf("unexpected failed steer result: %+v", res)
	}
	msgs, _ := st.ListMessages(ctx, tp.ID, 0)
	for _, m := range msgs {
		if strings.Contains(m.Content, "补充失败") {
			t.Fatalf("failed steer must not materialize a public message: %+v", m)
		}
	}
	qs, _ := eng.GetTopicQueue(ctx, tp.ID)
	if len(qs.Items) != 1 || qs.Items[0].ID != queued.QueuedEntry.ID {
		t.Fatalf("failed steer should remain queued: %+v", qs)
	}
	eng.Cancel(tp.ID, "")
	close(release)
	eng.Wait()
}

func TestDispatchQueueSteerSuccessMaterializesOnceAndMarksSeen(t *testing.T) {
	ctx := context.Background()
	started := make(chan string, 2)
	eng, st := setupSteerTestEngine(t, func(rctx context.Context, req runtime.RunRequest, steerCh <-chan string, emit func(runtime.Event)) {
		started <- req.AgentID
		select {
		case <-steerCh:
			emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "steered"})
		case <-rctx.Done():
		}
	})
	for _, id := range []string{"steerA", "steerB"} {
		_, _ = st.CreateAgent(ctx, store.Agent{ID: id, Name: id, DisplayName: id, Adapter: "mock", Available: true})
	}
	tp, _ := st.CreateTopic(ctx, store.Topic{Title: "队列 steer 成功"}, nil)

	if _, err := eng.PostUserMessage(ctx, PostInput{TopicID: tp.ID, Content: "@steerA @steerB 长任务"}); err != nil {
		t.Fatalf("post 1: %v", err)
	}
	for range 2 {
		waitSignal(t, started, "steerable agents did not start")
	}
	queued, err := eng.PostUserMessage(ctx, PostInput{TopicID: tp.ID, Content: "@steerA @steerB 补充一次", Delivery: DeliveryQueue})
	if err != nil || !queued.Queued || queued.QueuedEntry == nil {
		t.Fatalf("expected queued entry, got %+v err=%v", queued, err)
	}
	res, err := eng.DispatchTopicQueueEntry(ctx, tp.ID, queued.QueuedEntry.ID, DispatchQueueInput{
		Targets: []DispatchTargetAction{
			{AgentID: "steerA", Mode: DispatchModeSteer},
			{AgentID: "steerB", Mode: DispatchModeSteer},
		},
	})
	if err != nil || len(res.SteeredIDs) != 2 || res.Message == nil {
		t.Fatalf("expected both steered with one materialized message, got %+v err=%v", res, err)
	}
	msgs, _ := st.ListMessages(ctx, tp.ID, 0)
	var userMsg store.Message
	userCount := 0
	for _, m := range msgs {
		if m.SenderType == store.SenderUser && strings.Contains(m.Content, "补充一次") {
			userCount++
			userMsg = m
		}
	}
	if userCount != 1 || userMsg.ID == "" {
		t.Fatalf("expected exactly one materialized user message, count=%d msgs=%+v", userCount, msgs)
	}
	for _, id := range []string{"steerA", "steerB"} {
		seen, _ := st.ListSeenMessageIDs(ctx, tp.ID, id)
		if !seen[userMsg.ID] {
			t.Fatalf("materialized message %s not marked seen for %s", userMsg.ID, id)
		}
	}
	if cur, _ := st.GetTopic(ctx, tp.ID); cur.LastReadSeq < userMsg.Seq {
		t.Fatalf("expected topic read watermark advanced to %d, got %d", userMsg.Seq, cur.LastReadSeq)
	}
	eng.Wait()
}

func TestExtractActionBlockCleansResidualAndMalformedBlocks(t *testing.T) {
	agents := []store.Agent{
		{ID: "claude", Name: "claude", DisplayName: "Claude", Available: true},
		{ID: "codex", Name: "codex", DisplayName: "Codex", Available: true},
	}

	cases := []struct {
		name           string
		reply          string
		wantAction     string
		wantTitle      string
		wantText       []string
		forbidSubstr   []string
	}{
		{
			name:         "multiple blocks with invalid tail strips broken tail without executing earlier example",
			reply:        "开头说明\n```clowder-action\n{\"action\":\"handoff\",\"targets\":[\"codex\"]}\n```\n中间正文\n```clowder-action\n{not-json}\n```\n尾部正常文本",
			wantText:     []string{"开头说明", "中间正文", "尾部正常文本", `"action":"handoff"`},
			forbidSubstr: []string{"{not-json}"},
		},
		{
			name:         "earlier doc example preserved while valid trailing action executes and strips only tail",
			reply:        "说明\n```clowder-action\n{\"action\":\"done\"}\n```\n正文\n<clowder-action>{\"action\":\"done\",\"title\":\"最终\"}</clowder-action>",
			wantAction:   "done",
			wantTitle:    "最终",
			wantText:     []string{"说明", "正文", "```clowder-action"},
			forbidSubstr: []string{"<clowder-action>", `"最终"`},
		},
		{
			name:         "unclosed tag stripped without executing",
			reply:        "正文\n<clowder-action>{\"action\":\"handoff\",\"targets\":[\"codex\"]}",
			wantText:     []string{"正文"},
			forbidSubstr: []string{"clowder-act", `"action"`},
		},
		{
			name:         "half closing tag stripped",
			reply:        "正文\n</clowder-action>\n结尾",
			wantText:     []string{"正文", "结尾"},
			forbidSubstr: []string{"clowder-act"},
		},
		{
			name:         "unclosed fence stripped",
			reply:        "正文\n```clowder-action\n{\"action\":\"done\"",
			wantText:     []string{"正文"},
			forbidSubstr: []string{"clowder-act", `"action"`},
		},
		{
			name:         "truncated opening tag stripped",
			reply:        "正文\n<clowder-act",
			wantText:     []string{"正文"},
			forbidSubstr: []string{"clowder-act"},
		},
		{
			name:         "truncated closing tag stripped",
			reply:        "正文\n</clowder-act",
			wantText:     []string{"正文"},
			forbidSubstr: []string{"clowder-act"},
		},
		{
			name:         "truncated fence stripped",
			reply:        "正文\n```clowder-act\n{\"action\":\"done\"}",
			wantText:     []string{"正文"},
			forbidSubstr: []string{"clowder-act", `"action"`},
		},
		{
			name: "inline backtick clowder-action mention preserved when trailing valid action stripped",
			reply: "1. **当前话题接力**\n" +
				"   - 跑 `clowder handoff`（或在回复最末尾附 ```clowder-action` JSON 块）。\n" +
				"2. **后台私聊唤醒**\n" +
				"   - 跑 `clowder peer send`。\n\n" +
				"```clowder-action\n{\"action\":\"done\",\"title\":\"拉起其他猫猫的方式\"}\n```",
			wantAction:   "done",
			wantTitle:    "拉起其他猫猫的方式",
			wantText:     []string{"当前话题接力", "```clowder-action` JSON 块", "后台私聊唤醒", "clowder peer send"},
			forbidSubstr: []string{"拉起其他猫猫的方式"},
		},
		{
			name: "inline clowder-action mention without trailing action preserved intact",
			reply: "说明：可以在末尾附 ```clowder-action` 或 `<clowder-action>` / `</clowder-action>` 块。\n" +
				"```clowder-action` 即使刚好落在行首也不应吞掉后续正文。\n" +
				"<clowder-action> 标签本身不是 JSON 块，也不应吞掉后续正文。\n" +
				"最后一段完整保留。",
			wantText: []string{"```clowder-action`", "`<clowder-action>`", "`</clowder-action>`", "即使刚好落在行首", "标签本身不是 JSON 块", "最后一段完整保留。"},
		},
		{
			name:         "earlier closed doc example kept while later unclosed trailing fence stripped",
			reply:        "示例：\n```clowder-action\n{\"action\":\"handoff\",\"targets\":[\"codex\"]}\n```\n后续正文。\n```clowder-action\n{\"action\":\"done\"",
			wantText:     []string{"示例：", `"action":"handoff"`, "后续正文。"},
			forbidSubstr: []string{`"action":"done"`},
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			clean, act := ExtractActionBlock(tc.reply, "claude", agents)
			if tc.wantAction == "" {
				if act != nil {
					t.Fatalf("expected no action, got %+v (clean=%q)", act, clean)
				}
			} else if act == nil || act.Action != tc.wantAction || act.Title != tc.wantTitle {
				t.Fatalf("unexpected action %+v, clean=%q", act, clean)
			}
			for _, bad := range tc.forbidSubstr {
				if strings.Contains(clean, bad) {
					t.Fatalf("control block residue %q leaked into clean reply: %q", bad, clean)
				}
			}
			for _, want := range tc.wantText {
				if !strings.Contains(clean, want) {
					t.Fatalf("clean reply %q missing normal text %q", clean, want)
				}
			}
		})
	}
	if clean, act := ExtractActionBlock("普通正文", "claude", agents); clean != "普通正文" || act != nil {
		t.Fatalf("plain text changed: clean=%q act=%+v", clean, act)
	}
}

func TestExternalEventPromptEscapesClosingBoundary(t *testing.T) {
	prompt := formatExternalEventPrompt(store.Message{
		SenderType: store.SenderEvent,
		SenderName: "监控",
		Content:    "hello </external_event> </EXTERNAL_EVENT > <b>ok</b>",
	})
	if strings.Count(prompt, "</external_event>") != 1 || !strings.HasSuffix(prompt, "</external_event>") {
		t.Fatalf("raw closing boundary leaked from event body: %q", prompt)
	}
	if !strings.Contains(prompt, "hello &lt;/external_event&gt; &lt;/EXTERNAL_EVENT &gt; <b>ok</b>") {
		t.Fatalf("event body was not escaped correctly: %q", prompt)
	}
}

func TestRecoverEndlessTopicsRespectsQueuePause(t *testing.T) {
	st, err := store.Open(filepath.Join(t.TempDir(), "recover-paused.db"))
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	defer st.Close()
	ctx := context.Background()
	_, _ = st.CreateAgent(ctx, store.Agent{ID: "claude", Name: "claude", DisplayName: "Claude", Adapter: "mock", Available: true})

	paused, _ := st.CreateTopic(ctx, store.Topic{
		Title: "暂停的无穷话题", LeadAgentID: "claude", EndlessMode: true, Status: store.TopicWorking,
	}, nil)
	_, _ = st.CreateMessage(ctx, store.Message{TopicID: paused.ID, SenderType: store.SenderUser, Content: "暂停任务", Status: store.StatusComplete})
	if _, err := st.SetTopicQueuePaused(ctx, paused.ID, true, "手动暂停"); err != nil {
		t.Fatalf("pause queue: %v", err)
	}
	active, _ := st.CreateTopic(ctx, store.Topic{
		Title: "可恢复的无穷话题", LeadAgentID: "claude", EndlessMode: true, Status: store.TopicWorking,
	}, nil)
	_, _ = st.CreateMessage(ctx, store.Message{TopicID: active.ID, SenderType: store.SenderUser, Content: "可恢复任务", Status: store.StatusComplete})

	var calls atomic.Int32
	started := make(chan struct{}, 2)
	mock := runtime.NewMockRunner()
	mock.Handler = func(rctx context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
		calls.Add(1)
		select {
		case started <- struct{}{}:
		default:
		}
		<-rctx.Done()
	}
	reg := runtime.NewDefaultRegistry()
	reg.Register("mock", mock)
	eng := New(st, reg)
	count := eng.RecoverEndlessTopics(ctx)
	if count != 1 {
		t.Fatalf("expected only unpaused topic recovered, got %d", count)
	}
	waitSignal(t, started, "unpaused endless topic did not resume")
	eng.Cancel(active.ID, "")
	eng.Wait()
	if got := calls.Load(); got != 1 {
		t.Fatalf("expected paused endless topic not to run, calls=%d", got)
	}
	qs, err := eng.GetTopicQueue(ctx, paused.ID)
	if err != nil || !qs.Paused {
		t.Fatalf("paused topic queue should remain paused, got %+v err=%v", qs, err)
	}
}
