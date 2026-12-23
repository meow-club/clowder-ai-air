package engine

import (
	"context"
	"errors"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

func TestCrossTopicPeerDMSteerAndSameAgentClone(t *testing.T) {
	t.Parallel()
	startedB := make(chan struct{})
	steeredCh := make(chan string, 2)
	releaseB := make(chan struct{})

	var onceB sync.Once
	eng, st := setupSteerTestEngine(t, func(ctx context.Context, req runtime.RunRequest, steerCh <-chan string, emit func(runtime.Event)) {
		if req.Env["CLOWDER_TOPIC_ID"] != "" && strings.Contains(req.Prompt, "启动话题B") {
			emit(runtime.Event{
				Kind:      runtime.EventToolUse,
				ToolUseID: "t1",
				ToolName:  "Edit",
				ToolInput: `{"file_path":"/repo/internal/server/server.go"}`,
			})
			emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "正在修改 server.go 路由逻辑"})
			onceB.Do(func() { close(startedB) })
			select {
			case msg := <-steerCh:
				steeredCh <- msg
			case <-time.After(3 * time.Second):
			case <-ctx.Done():
			}
			<-releaseB
			emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "，已收到跨话题消息并处理完毕"})
			return
		}
		emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "ok"})
	})
	eng.SetCLIEnv("http://127.0.0.1:3030", "/bin/clowder", "")

	ctx := context.Background()
	projShared, err := st.EnsureProject(ctx, "clowder", t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	topicA, err := st.CreateTopic(ctx, store.Topic{Title: "话题A-前端"}, []string{projShared.ID})
	if err != nil {
		t.Fatal(err)
	}
	topicB, err := st.CreateTopic(ctx, store.Topic{Title: "话题B-后端"}, []string{projShared.ID})
	if err != nil {
		t.Fatal(err)
	}

	evCh, unsub := eng.Broker().Subscribe(topicB.ID)
	defer unsub()

	// Start Claude working in Topic B.
	if _, err := eng.PostUserMessage(ctx, PostInput{TopicID: topicB.ID, Content: "@claude 启动话题B"}); err != nil {
		t.Fatal(err)
	}
	<-startedB
	waitForTopicSSEEvent(t, evCh, "delta", 3*time.Second)

	// Peek Topic B while Claude is mid-turn: should expose live tool activity and live tail.
	peek, err := eng.PeekTopic(ctx, topicB.ID, "claude", topicA.ID, 8)
	if err != nil {
		t.Fatalf("PeekTopic: %v", err)
	}
	if len(peek.ActiveAgents) != 1 || peek.ActiveAgents[0].AgentID != "claude" {
		t.Fatalf("expected claude active in topic B peek, got %+v", peek.ActiveAgents)
	}
	if !strings.Contains(peek.ActiveAgents[0].Activity, "server.go") && !strings.Contains(strings.Join(peek.ActiveAgents[0].RecentTools, ","), "server.go") {
		t.Fatalf("expected live tool activity mentioning server.go, got %+v", peek.ActiveAgents[0])
	}
	if !strings.Contains(peek.ActiveAgents[0].LiveTail, "正在修改 server.go") {
		t.Fatalf("expected live output tail, got %q", peek.ActiveAgents[0].LiveTail)
	}

	// Same-topic self-DM is still forbidden.
	if _, err := eng.SendPeerDM(ctx, PeerDMInput{
		TopicID:     topicA.ID,
		FromAgentID: "claude",
		ToAgentID:   "claude",
		Content:     "self talk",
	}); err == nil {
		t.Fatal("expected same-topic self-DM to fail")
	}

	// Cross-topic same-agent clone DM (Claude in A -> Claude in B) must succeed and live-steer B!
	res, err := eng.SendPeerDM(ctx, PeerDMInput{
		TopicID:     topicB.ID,
		FromTopicID: topicA.ID,
		FromAgentID: "claude",
		ToAgentID:   "claude",
		Content:     "server.go 里 /api/v1/peers 字段定好了吗？",
	})
	if err != nil {
		t.Fatalf("cross-topic SendPeerDM failed: %v", err)
	}
	if !res.CrossTopic || res.Delivered != "steered" || res.OutMessage == nil {
		t.Fatalf("unexpected cross-topic DM result: %+v", res)
	}
	if res.OutMessage.TopicID != topicA.ID || res.OutMessage.PeerDirection != store.PeerDirOut || res.OutMessage.PeerTopicID != topicB.ID {
		t.Fatalf("unexpected outbound mirror message: %+v", res.OutMessage)
	}
	if res.Message.TopicID != topicB.ID || res.Message.PeerDirection != store.PeerDirIn || res.Message.PeerTopicID != topicA.ID {
		t.Fatalf("unexpected inbound message: %+v", res.Message)
	}

	select {
	case steered := <-steeredCh:
		if !strings.Contains(steered, "跨话题私聊") || !strings.Contains(steered, "话题A-前端") || !strings.Contains(steered, "--topic "+topicA.ID) {
			t.Fatalf("unexpected cross-topic steer payload: %s", steered)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for cross-topic steer delivery")
	}

	close(releaseB)
	eng.Wait()

	// Verify DM isolation in Topic A: codex in Topic A must NOT see claude's outbound DM to Topic B.
	msgsA, _ := st.ListMessages(ctx, topicA.ID, 0)
	codexPrompt := BuildTurnPrompt(
		store.Agent{ID: "codex", DisplayName: "Codex"},
		map[string]string{"claude": "Claude", "codex": "Codex"},
		msgsA,
		store.Message{ID: "new", SenderType: store.SenderUser, Content: "继续"},
		false,
		"",
	)
	if strings.Contains(codexPrompt, "/api/v1/peers") {
		t.Fatalf("unrelated agent in Topic A saw outbound cross-topic DM: %s", codexPrompt)
	}
	// Whereas claude in Topic A SHOULD see its own outbound cross-topic DM in history.
	claudePrompt := BuildTurnPrompt(
		store.Agent{ID: "claude", DisplayName: "Claude"},
		map[string]string{"claude": "Claude", "codex": "Codex"},
		msgsA,
		store.Message{ID: "new", SenderType: store.SenderUser, Content: "继续"},
		false,
		"",
	)
	if !strings.Contains(claudePrompt, "跨话题私聊") || !strings.Contains(claudePrompt, "/api/v1/peers") {
		t.Fatalf("sender in Topic A should see its own cross-topic DM in history: %s", claudePrompt)
	}
}

func TestCrossTopicPeerDMWakesIdleAndMirrorsReplyQuietly(t *testing.T) {
	t.Parallel()
	eng, st := setupTestEngine(t, func(_ context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
		if strings.Contains(req.Prompt, "跨话题私聊") {
			emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "已定好，返回 topics 数组"})
			return
		}
		emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "done"})
	})
	eng.SetCLIEnv("http://127.0.0.1:3030", "/bin/clowder", "")

	ctx := context.Background()
	topicA, _ := st.CreateTopic(ctx, store.Topic{Title: "话题A"}, nil)
	topicB, _ := st.CreateTopic(ctx, store.Topic{Title: "话题B"}, nil)

	res, err := eng.SendPeerDM(ctx, PeerDMInput{
		TopicID:     topicB.ID,
		FromTopicID: topicA.ID,
		FromAgentID: "claude",
		ToAgentID:   "codex",
		Content:     "你们接口返回结构定了吗？",
	})
	if err != nil {
		t.Fatalf("SendPeerDM: %v", err)
	}
	if res.Delivered != "woken" {
		t.Fatalf("expected woken for idle recipient, got %s", res.Delivered)
	}
	eng.Wait()

	// Topic B stays idle with zero unread count (quiet DM never pollutes public timeline or needs_reply).
	gotB, err := st.GetTopic(ctx, topicB.ID)
	if err != nil {
		t.Fatal(err)
	}
	if gotB.Status != store.TopicIdle || gotB.UnreadCount != 0 {
		t.Fatalf("expected Topic B idle & 0 unread after quiet DM, got status=%s unread=%d", gotB.Status, gotB.UnreadCount)
	}

	// Topic A should contain both outbound question and inbound mirrored reply in ChannelDM.
	msgsA, _ := st.ListMessages(ctx, topicA.ID, 0)
	if len(msgsA) != 2 {
		t.Fatalf("expected 2 DM records in Topic A (out + mirrored in), got %d: %+v", len(msgsA), msgsA)
	}
	if msgsA[0].PeerDirection != store.PeerDirOut || msgsA[1].PeerDirection != store.PeerDirIn {
		t.Fatalf("unexpected directions in Topic A: %+v", msgsA)
	}
	if !strings.Contains(msgsA[1].Content, "返回 topics 数组") {
		t.Fatalf("expected mirrored reply content in Topic A, got %q", msgsA[1].Content)
	}

	// Topic B should contain inbound question and outbound reply, all in ChannelDM.
	msgsB, _ := st.ListMessages(ctx, topicB.ID, 0)
	if len(msgsB) != 2 {
		t.Fatalf("expected 2 DM records in Topic B, got %d", len(msgsB))
	}
	for _, m := range msgsB {
		if m.Channel != store.ChannelDM {
			t.Fatalf("expected only DM channel in Topic B, got %s", m.Channel)
		}
	}
	if msgsB[1].PeerDirection != store.PeerDirOut || msgsB[1].PeerTopicID != topicA.ID {
		t.Fatalf("expected Topic B reply marked outbound to Topic A, got %+v", msgsB[1])
	}
}

func TestSameProjectConcurrentHintAndPeerTopicOrdering(t *testing.T) {
	t.Parallel()
	startedB := make(chan struct{})
	releaseB := make(chan struct{})
	var onceB sync.Once

	promptCh := make(chan string, 4)

	eng, st := setupSteerTestEngine(t, func(ctx context.Context, req runtime.RunRequest, _ <-chan string, emit func(runtime.Event)) {
		if strings.Contains(req.Prompt, "hold-topic-b") {
			emit(runtime.Event{
				Kind:      runtime.EventToolUse,
				ToolUseID: "t1",
				ToolName:  "Bash",
				ToolInput: `{"command":"go test ./..."}`,
			})
			onceB.Do(func() { close(startedB) })
			select {
			case <-releaseB:
			case <-ctx.Done():
			}
			emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "B done"})
			return
		}
		promptCh <- req.Prompt
		emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "done"})
	})
	eng.SetCLIEnv("http://127.0.0.1:3030", "/bin/clowder", "")

	ctx := context.Background()
	proj1, _ := st.EnsureProject(ctx, "repo-main", t.TempDir())
	proj2, _ := st.EnsureProject(ctx, "repo-other", t.TempDir())

	topicA, _ := st.CreateTopic(ctx, store.Topic{Title: "A-当前话题"}, []string{proj1.ID})
	topicB, _ := st.CreateTopic(ctx, store.Topic{Title: "B-同仓干活中"}, []string{proj1.ID})
	topicC, _ := st.CreateTopic(ctx, store.Topic{Title: "C-同仓空闲"}, []string{proj1.ID})
	topicD, _ := st.CreateTopic(ctx, store.Topic{Title: "D-异仓空闲"}, []string{proj2.ID})
	_, _ = st.CreateMessage(ctx, store.Message{TopicID: topicC.ID, SenderType: store.SenderUser, Content: "空闲测试消息"})

	evCh, unsub := eng.Broker().Subscribe(topicB.ID)
	defer unsub()

	// Start Topic B running.
	if _, err := eng.PostUserMessage(ctx, PostInput{TopicID: topicB.ID, Content: "@codex hold-topic-b"}); err != nil {
		t.Fatal(err)
	}
	<-startedB
	waitForTopicSSEEvent(t, evCh, "tool_event", 3*time.Second)

	// ListPeerTopics from Topic A's perspective: B (same+active) must rank before C (same+idle) and D (other+idle).
	list, err := eng.ListPeerTopics(ctx, ListPeerTopicsOptions{CurrentTopicID: topicA.ID})
	if err != nil {
		t.Fatalf("ListPeerTopics: %v", err)
	}
	if len(list) != 3 {
		t.Fatalf("expected 3 sibling topics (excluding A), got %d", len(list))
	}
	if list[0].TopicID != topicB.ID || !list[0].SameProject || len(list[0].ActiveAgents) != 1 {
		t.Fatalf("expected topic B ranked first (sameProject+active), got %+v", list[0])
	}
	if list[1].TopicID != topicC.ID || !list[1].SameProject {
		t.Fatalf("expected topic C ranked second (sameProject+idle), got %+v", list[1])
	}
	if list[2].TopicID != topicD.ID || list[2].SameProject {
		t.Fatalf("expected topic D ranked third (other+idle), got %+v", list[2])
	}

	// Active-only filter should return only Topic B.
	activeOnly, err := eng.ListPeerTopics(ctx, ListPeerTopicsOptions{CurrentTopicID: topicA.ID, OnlyActive: true})
	if err != nil || len(activeOnly) != 1 || activeOnly[0].TopicID != topicB.ID {
		t.Fatalf("expected only topic B for OnlyActive, got %+v (err=%v)", activeOnly, err)
	}

	// Trigger Topic A (same project as active B): prompt MUST include concurrent peer hint!
	if _, err := eng.PostUserMessage(ctx, PostInput{TopicID: topicA.ID, Content: "@claude 开始干活"}); err != nil {
		t.Fatal(err)
	}
	select {
	case pA := <-promptCh:
		if !strings.Contains(pA, "[同项目并发提醒]") || !strings.Contains(pA, topicB.ID) || !strings.Contains(pA, "go test") {
			t.Fatalf("expected same-project concurrent hint in Topic A prompt, got:\n%s", pA)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for Topic A prompt")
	}

	// Trigger Topic D (different project from active B): prompt must NOT include concurrent peer hint!
	if _, err := eng.PostUserMessage(ctx, PostInput{TopicID: topicD.ID, Content: "@claude 异仓干活"}); err != nil {
		t.Fatal(err)
	}
	select {
	case pD := <-promptCh:
		if strings.Contains(pD, "[同项目并发提醒]") {
			t.Fatalf("did not expect same-project concurrent hint in unrelated project Topic D, got:\n%s", pD)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for Topic D prompt")
	}

	close(releaseB)
	eng.Wait()
}

func TestCrossTopicHopFuseStopsPingPong(t *testing.T) {
	t.Parallel()
	eng, st := setupTestEngine(t, func(_ context.Context, _ runtime.RunRequest, emit func(runtime.Event)) {
		emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "ok"})
	})

	ctx := context.Background()
	topicA, _ := st.CreateTopic(ctx, store.Topic{Title: "A"}, nil)
	topicB, _ := st.CreateTopic(ctx, store.Topic{Title: "B"}, nil)

	// Simulate sender slot in Topic A already at MaxCrossTopicDMHops.
	eng.mu.Lock()
	eng.slots[slotKey{topicID: topicA.ID, agentID: "claude"}] = &agentSlot{
		busy:          true,
		crossTopicHop: MaxCrossTopicDMHops,
	}
	eng.mu.Unlock()
	defer func() {
		eng.mu.Lock()
		delete(eng.slots, slotKey{topicID: topicA.ID, agentID: "claude"})
		eng.mu.Unlock()
	}()

	_, err := eng.SendPeerDM(ctx, PeerDMInput{
		TopicID:     topicB.ID,
		FromTopicID: topicA.ID,
		FromAgentID: "claude",
		ToAgentID:   "codex",
		Content:     "再发一跳",
	})
	if !errors.Is(err, ErrDMQuotaReached) {
		t.Fatalf("expected ErrDMQuotaReached at hop limit, got %v", err)
	}
	gotA, err := st.GetTopic(ctx, topicA.ID)
	if err != nil {
		t.Fatal(err)
	}
	gotB, err := st.GetTopic(ctx, topicB.ID)
	if err != nil {
		t.Fatal(err)
	}
	if gotA.DMCountUsed != 0 || gotB.DMCountUsed != 0 {
		t.Fatalf("expected no quota deducted on hop rejection, got A=%d B=%d", gotA.DMCountUsed, gotB.DMCountUsed)
	}
}

func TestCrossTopicDMHopIsolation(t *testing.T) {
	t.Parallel()
	ctx := context.Background()

	t.Run("public high hop allows first cross-topic DM and preserves hopDepth", func(t *testing.T) {
		eng, st := setupTestEngine(t, func(_ context.Context, _ runtime.RunRequest, emit func(runtime.Event)) {
			emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "ok"})
		})
		topicA, _ := st.CreateTopic(ctx, store.Topic{Title: "A"}, nil)
		topicB, _ := st.CreateTopic(ctx, store.Topic{Title: "B"}, nil)

		key := slotKey{topicID: topicA.ID, agentID: "claude"}
		s := &agentSlot{busy: true, queue: []queuedTask{{
			topicID:      topicA.ID,
			agentID:      "claude",
			hopDepth:     12,
			replyChannel: store.ChannelPublic,
		}}}
		eng.mu.Lock()
		eng.slots[key] = s
		eng.mu.Unlock()

		task, _, cancel, ok := eng.dequeueSlotTask(key, s)
		if !ok {
			t.Fatal("expected dequeued task")
		}
		defer cancel()
		eng.mu.Lock()
		gotHop, gotCross := s.hopDepth, s.crossTopicHop
		eng.mu.Unlock()
		if gotHop != 12 || gotCross != 0 {
			t.Fatalf("expected hopDepth=12 crossTopicHop=0, got hopDepth=%d crossTopicHop=%d", gotHop, gotCross)
		}

		res, err := eng.SendPeerDM(ctx, PeerDMInput{
			TopicID:     topicB.ID,
			FromTopicID: topicA.ID,
			FromAgentID: "claude",
			ToAgentID:   "codex",
			Content:     "first cross-topic DM after long public handoff",
		})
		if err != nil {
			t.Fatalf("expected public high hop not to block first cross-topic DM, got %v", err)
		}
		if res.Message.HopDepth != 1 || res.OutMessage == nil || res.OutMessage.HopDepth != 1 {
			t.Fatalf("expected cross-topic DM hopDepth=1, got in=%d out=%+v", res.Message.HopDepth, res.OutMessage)
		}

		eng.resetSlotAfterTurn(s, task, store.StatusComplete, false)
		eng.mu.Lock()
		afterHop, afterCross := s.hopDepth, s.crossTopicHop
		delete(eng.slots, key)
		eng.mu.Unlock()
		if afterHop != 0 || afterCross != 0 {
			t.Fatalf("expected reset to zero both depths, got hopDepth=%d crossTopicHop=%d", afterHop, afterCross)
		}
		eng.Wait()
	})

	t.Run("real cross-topic DM allows 4th hop and rejects 5th without quota charge", func(t *testing.T) {
		eng, st := setupTestEngine(t, func(_ context.Context, _ runtime.RunRequest, emit func(runtime.Event)) {
			emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "ok"})
		})
		topicA, _ := st.CreateTopic(ctx, store.Topic{Title: "A"}, nil)
		topicB, _ := st.CreateTopic(ctx, store.Topic{Title: "B"}, nil)

		key := slotKey{topicID: topicA.ID, agentID: "claude"}
		s := &agentSlot{busy: true, queue: []queuedTask{{
			topicID:        topicA.ID,
			agentID:        "claude",
			hopDepth:       MaxCrossTopicDMHops - 1,
			replyChannel:   store.ChannelDM,
			replyToTopicID: topicB.ID,
		}}}
		eng.mu.Lock()
		eng.slots[key] = s
		eng.mu.Unlock()

		task4, _, cancel4, ok := eng.dequeueSlotTask(key, s)
		if !ok {
			t.Fatal("expected 4th-hop task")
		}
		defer cancel4()

		res, err := eng.SendPeerDM(ctx, PeerDMInput{
			TopicID:     topicB.ID,
			FromTopicID: topicA.ID,
			FromAgentID: "claude",
			ToAgentID:   "codex",
			Content:     "4th hop should pass",
		})
		if err != nil {
			t.Fatalf("expected 4th hop to pass, got %v", err)
		}
		if res.Message.HopDepth != MaxCrossTopicDMHops {
			t.Fatalf("expected hopDepth=%d, got %d", MaxCrossTopicDMHops, res.Message.HopDepth)
		}

		// End turn -> crossTopicHop resets to 0.
		eng.resetSlotAfterTurn(s, task4, store.StatusComplete, false)
		eng.mu.Lock()
		if s.crossTopicHop != 0 || s.hopDepth != 0 {
			eng.mu.Unlock()
			t.Fatalf("expected depths cleared after turn, got hop=%d cross=%d", s.hopDepth, s.crossTopicHop)
		}
		// Start next real cross-topic DM turn at hop=4 -> 5th hop must be rejected without charging quota.
		s.queue = []queuedTask{{
			topicID:        topicA.ID,
			agentID:        "claude",
			hopDepth:       MaxCrossTopicDMHops,
			replyChannel:   store.ChannelDM,
			replyToTopicID: topicB.ID,
		}}
		eng.mu.Unlock()

		task5, _, cancel5, ok := eng.dequeueSlotTask(key, s)
		if !ok {
			t.Fatal("expected 5th-hop task")
		}
		defer cancel5()

		_, err = eng.SendPeerDM(ctx, PeerDMInput{
			TopicID:     topicB.ID,
			FromTopicID: topicA.ID,
			FromAgentID: "claude",
			ToAgentID:   "codex",
			Content:     "5th hop should be rejected",
		})
		if !errors.Is(err, ErrDMQuotaReached) {
			t.Fatalf("expected ErrDMQuotaReached on 5th hop, got %v", err)
		}
		gotA, _ := st.GetTopic(ctx, topicA.ID)
		gotB, _ := st.GetTopic(ctx, topicB.ID)
		if gotA.DMCountUsed != 1 || gotB.DMCountUsed != 1 {
			t.Fatalf("expected quota unchanged after 5th hop rejection (1,1), got A=%d B=%d", gotA.DMCountUsed, gotB.DMCountUsed)
		}

		eng.resetSlotAfterTurn(s, task5, store.StatusComplete, false)
		eng.mu.Lock()
		delete(eng.slots, key)
		eng.mu.Unlock()
		eng.Wait()
	})

	t.Run("friend message high hop does not trigger cross-topic fuse", func(t *testing.T) {
		eng, st := setupTestEngine(t, func(_ context.Context, _ runtime.RunRequest, emit func(runtime.Event)) {
			emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "ok"})
		})
		topicA, _ := st.CreateTopic(ctx, store.Topic{Title: "A"}, nil)
		topicB, _ := st.CreateTopic(ctx, store.Topic{Title: "B"}, nil)

		key := slotKey{topicID: topicA.ID, agentID: "claude"}
		s := &agentSlot{busy: true, queue: []queuedTask{{
			topicID:      topicA.ID,
			agentID:      "claude",
			hopDepth:     6, // matches friends.MaxFriendHops
			replyChannel: store.ChannelPublic,
		}}}
		eng.mu.Lock()
		eng.slots[key] = s
		eng.mu.Unlock()

		task, _, cancel, ok := eng.dequeueSlotTask(key, s)
		if !ok {
			t.Fatal("expected friend-hop task")
		}
		defer cancel()

		res, err := eng.SendPeerDM(ctx, PeerDMInput{
			TopicID:     topicB.ID,
			FromTopicID: topicA.ID,
			FromAgentID: "claude",
			ToAgentID:   "codex",
			Content:     "cross-topic DM from friend-triggered turn",
		})
		if err != nil {
			t.Fatalf("expected friend high hop not to block cross-topic DM, got %v", err)
		}
		if res.Message.HopDepth != 1 {
			t.Fatalf("expected cross-topic DM hopDepth=1, got %d", res.Message.HopDepth)
		}

		eng.resetSlotAfterTurn(s, task, store.StatusComplete, false)
		eng.mu.Lock()
		delete(eng.slots, key)
		eng.mu.Unlock()
		eng.Wait()
	})

	t.Run("busy steer does not pollute recipient crossTopicHop", func(t *testing.T) {
		startedB := make(chan struct{})
		steeredCh := make(chan string, 1)
		releaseB := make(chan struct{})
		var once sync.Once
		eng, st := setupSteerTestEngine(t, func(ctx context.Context, req runtime.RunRequest, steerCh <-chan string, emit func(runtime.Event)) {
			if strings.Contains(req.Prompt, "public work") {
				emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "working"})
				once.Do(func() { close(startedB) })
				select {
				case msg := <-steerCh:
					steeredCh <- msg
				case <-time.After(3 * time.Second):
				case <-ctx.Done():
				}
				<-releaseB
				return
			}
			emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "ok"})
		})
		topicA, _ := st.CreateTopic(ctx, store.Topic{Title: "A"}, nil)
		topicB, _ := st.CreateTopic(ctx, store.Topic{Title: "B"}, nil)

		if _, err := eng.PostUserMessage(ctx, PostInput{TopicID: topicB.ID, Content: "@codex public work"}); err != nil {
			t.Fatal(err)
		}
		select {
		case <-startedB:
		case <-time.After(2 * time.Second):
			t.Fatal("timed out waiting for topic B turn to start")
		}

		res, err := eng.SendPeerDM(ctx, PeerDMInput{
			TopicID:     topicB.ID,
			FromTopicID: topicA.ID,
			FromAgentID: "claude",
			ToAgentID:   "codex",
			Content:     "side note",
		})
		if err != nil {
			t.Fatalf("expected steer delivery to succeed, got %v", err)
		}
		if res.Delivered != "steered" {
			t.Fatalf("expected delivered=steered, got %q", res.Delivered)
		}
		select {
		case <-steeredCh:
		case <-time.After(2 * time.Second):
			t.Fatal("timed out waiting for steer message")
		}

		eng.mu.Lock()
		sB := eng.slots[slotKey{topicID: topicB.ID, agentID: "codex"}]
		var gotHop, gotCross int
		if sB != nil {
			gotHop, gotCross = sB.hopDepth, sB.crossTopicHop
		}
		eng.mu.Unlock()
		if sB == nil {
			t.Fatal("expected active slot for topic B")
		}
		if gotHop != 0 || gotCross != 0 {
			t.Fatalf("expected busy steer to keep recipient hopDepth=0 crossTopicHop=0, got hop=%d cross=%d", gotHop, gotCross)
		}

		close(releaseB)
		eng.Wait()
	})
}

func waitForTopicSSEEvent(t *testing.T, ch <-chan SSEEvent, wantType string, timeout time.Duration) SSEEvent {
	t.Helper()
	timer := time.NewTimer(timeout)
	defer timer.Stop()
	for {
		select {
		case ev := <-ch:
			if ev.Type == wantType {
				return ev
			}
		case <-timer.C:
			t.Fatalf("timed out waiting for SSE event %q", wantType)
		}
	}
}
