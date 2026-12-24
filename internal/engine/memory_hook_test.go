package engine

import (
	"context"
	"strings"
	"sync"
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

func TestShouldRecordTurnRecordGatesFriendGroupDMScheduleEventAndSystemTurns(t *testing.T) {
	t.Parallel()
	plain := store.Topic{ID: "t1", Title: "普通话题"}
	friendTopic := store.Topic{ID: "t2", ExternalKey: store.FriendTopicExternalKey("dev-1")}
	groupTopic := store.Topic{ID: "t3", ExternalKey: store.GroupTopicExternalKey("group-1")}
	localUser := store.Message{ID: "m1", SenderType: store.SenderUser, Content: "以后发布前都先跑一遍 race 单测"}
	cases := []struct {
		name           string
		tp             store.Topic
		channel        store.MessageChannel
		trigger        store.Message
		assistant      string
		localUserInput bool
		want           bool
	}{
		{"local user public trigger", plain, store.ChannelPublic, localUser, "明白，已记住。", true, true},
		{"empty channel defaults public", plain, "", localUser, "好的", true, true},
		{"not user-originated turn skipped even with user SenderType", plain, store.ChannelPublic, localUser, "Agent 派生回复", false, false},
		{"channel DM never recorded", plain, store.ChannelDM, localUser, "私聊回复", true, false},
		{"friend topic never recorded", friendTopic, store.ChannelPublic, localUser, "好友回复", true, false},
		{"group topic never recorded", groupTopic, store.ChannelPublic, localUser, "群回复", true, false},
		{"agent chain trigger skipped", plain, store.ChannelPublic, store.Message{ID: "a1", SenderType: store.SenderAgent, Content: "Agent 交接"}, "收到交接", true, false},
		{"system continuation skipped", plain, store.ChannelPublic, store.Message{ID: "s1", SenderType: store.SenderSystem, Content: "重启自动续接"}, "续接完成", true, false},
		{"scheduled trigger skipped", plain, store.ChannelPublic, store.Message{ID: "sc1", SenderType: store.SenderSchedule, ScheduleMeta: &store.ScheduleMeta{ScheduleID: "sch"}, Content: "定时任务"}, "定时完成", true, false},
		{"event trigger skipped", plain, store.ChannelPublic, store.Message{ID: "e1", SenderType: store.SenderEvent, EventMeta: &store.EventMeta{EventType: "ci.failed"}, Content: "CI 失败"}, "收到", true, false},
		{"friend event meta on user message skipped", plain, store.ChannelPublic, store.Message{ID: "u1", SenderType: store.SenderUser, Content: "转发", EventMeta: &store.EventMeta{EventType: FriendEventType}}, "好的", true, false},
		{"user with schedule meta skipped", plain, store.ChannelPublic, store.Message{ID: "u2", SenderType: store.SenderUser, Content: "x", ScheduleMeta: &store.ScheduleMeta{}}, "好的", true, false},
		{"empty trigger id skipped", plain, store.ChannelPublic, store.Message{SenderType: store.SenderUser, Content: "聊天"}, "好的", true, false},
		{"dm channel trigger with user sender skipped", plain, store.ChannelPublic, store.Message{ID: "u3", SenderType: store.SenderUser, Channel: store.ChannelDM, Content: "私信"}, "好的", true, false},
	}
	for _, tc := range cases {
		if got := shouldRecordTurnRecord(tc.tp, tc.channel, tc.trigger, tc.assistant, tc.localUserInput); got != tc.want {
			t.Fatalf("%s: shouldRecordTurnRecord = %v, want %v", tc.name, got, tc.want)
		}
	}
}

func TestShouldRecordTurnRecordSkipsFriendEventMetaMarshalPath(t *testing.T) {
	t.Parallel()
	// A persisted friend message carries EventMeta and must be rejected both by sender type and by
	// the explicit friend-trigger extractor even if a caller mislabels it as a user message.
	trigger := store.Message{
		ID:         "friend-meta",
		SenderType: store.SenderUser,
		Content:    "好友消息",
		EventMeta:  &store.EventMeta{EventType: FriendEventType, SourceID: "friend:peer1234567890", TopicKey: "ft_1|via=lan|cat=小糯"},
	}
	if shouldRecordTurnRecord(store.Topic{ID: "t"}, store.ChannelPublic, trigger, "回复", true) {
		t.Fatal("friend event meta must never be recorded as a local user turn")
	}
	trigger.SenderType = store.SenderEvent
	if fd, tid := extractFriendTriggerContext(trigger); fd == "" || tid == "" {
		t.Fatalf("fixture should carry friend trigger context, got %q %q", fd, tid)
	}
}

func TestTurnRecordOnlyFiresForLocalUserPublicTrigger(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	eng, st := setupTestEngine(t, func(_ context.Context, _ runtime.RunRequest, emit func(runtime.Event)) {
		emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "好的，已记录"})
	})
	records := make(chan TurnRecord, 16)
	eng.SetTurnRecorder(func(rec TurnRecord) { records <- rec })

	tp, err := st.CreateTopic(ctx, store.Topic{Title: "普通话题"}, nil)
	memTestMust(t, err == nil, "topic: %v", err)
	// 1. Local user public message -> 1 record.
	if _, err := eng.PostUserMessage(ctx, PostInput{TopicID: tp.ID, Content: "@claude 以后都用中文汇报"}); err != nil {
		t.Fatalf("post: %v", err)
	}
	eng.Wait()
	select {
	case rec := <-records:
		memTestMust(t, rec.TopicID == tp.ID && strings.Contains(rec.UserText, "以后都用中文汇报"), "unexpected record %+v", rec)
	case <-time.After(time.Second):
		t.Fatal("expected turn record for local user public message")
	}
	// 2. Scheduled trigger in same topic -> must not record.
	_, _, err = eng.TriggerSchedule(ctx, store.Schedule{
		ID: "sch-1", Name: "定时巡检", Prompt: "定时唤醒检查仓库状态", AgentIDs: []string{"claude"}, Enabled: true, TopicMode: store.ScheduleTopicReuse, TopicID: tp.ID,
	}, false, time.Now(), "")
	memTestMust(t, err == nil, "trigger schedule: %v", err)
	eng.Wait()
	// 3. Friend topic user message (should never record even if trigger persisted).
	friendTP, err := st.CreateTopic(ctx, store.Topic{Title: "好友话题", ExternalKey: store.FriendTopicExternalKey("friend-dev-x")}, nil)
	memTestMust(t, err == nil, "friend topic: %v", err)
	if _, err := st.CreateMessage(ctx, store.Message{
		TopicID: friendTP.ID, SenderType: store.SenderUser, Content: "好友直发", Status: store.StatusComplete,
	}); err != nil {
		t.Fatalf("friend message: %v", err)
	}
	if _, err := st.CreateMessage(ctx, store.Message{
		TopicID: friendTP.ID, SenderType: store.SenderAgent, AgentID: "claude", Content: "好友回复", Status: store.StatusComplete,
	}); err != nil {
		t.Fatalf("friend reply: %v", err)
	}
	select {
	case rec := <-records:
		t.Fatalf("unexpected record for non-local-user turn: %+v", rec)
	case <-time.After(150 * time.Millisecond):
	}
}

func TestTurnRecordSkipsAgentSpawnedSubtopicPrompt(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	eng, st := setupTestEngine(t, func(_ context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
		emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "已派生：" + req.Prompt})
	})
	records := make(chan TurnRecord, 16)
	eng.SetTurnRecorder(func(rec TurnRecord) { records <- rec })

	src, err := st.CreateTopic(ctx, store.Topic{Title: "普通父话题"}, nil)
	memTestMust(t, err == nil, "topic: %v", err)
	if _, err := eng.SpawnSubtopic(ctx, SpawnSubtopicRequest{
		SourceTopicID: src.ID,
		Title:         "自主派生支线",
		Targets:       []string{"claude"},
		Prompt:        "把子任务跑完",
		FromAgent:     true,
		FromAgentID:   "codex",
	}); err != nil {
		t.Fatalf("spawn: %v", err)
	}
	eng.Wait()
	select {
	case rec := <-records:
		t.Fatalf("agent-spawned subtopic prompt (persisted as SenderUser) must not record a local user turn: %+v", rec)
	case <-time.After(200 * time.Millisecond):
	}
}

func TestTurnRecordDedupesMultiAgentReplyToSameUserMessage(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	var mu sync.Mutex
	replies := 0
	eng, st := setupTestEngine(t, func(_ context.Context, _ runtime.RunRequest, emit func(runtime.Event)) {
		mu.Lock()
		replies++
		mu.Unlock()
		emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "好的"})
	})
	records := make(chan TurnRecord, 16)
	eng.SetTurnRecorder(func(rec TurnRecord) { records <- rec })

	tp, err := st.CreateTopic(ctx, store.Topic{Title: "多猫同消息"}, nil)
	memTestMust(t, err == nil, "topic: %v", err)
	if _, err := eng.PostUserMessage(ctx, PostInput{TopicID: tp.ID, Content: "@claude @codex 一起记一下：发布前必须跑 race 单测"}); err != nil {
		t.Fatalf("post: %v", err)
	}
	eng.Wait()
	mu.Lock()
	got := replies
	mu.Unlock()
	memTestMust(t, got == 2, "expected both agents to reply, got %d", got)
	select {
	case rec := <-records:
		memTestMust(t, rec.TriggerMessageID != "", "dedupe key missing: %+v", rec)
	case <-time.After(time.Second):
		t.Fatal("expected one turn record")
	}
	select {
	case rec := <-records:
		t.Fatalf("same user message must record only once across agents, got %+v", rec)
	case <-time.After(200 * time.Millisecond):
	}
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
