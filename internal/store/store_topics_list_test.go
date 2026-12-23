package store

import (
	"context"
	"path/filepath"
	"testing"
)

// TestListTopicsAttentionHydrationMatchesGetTopic locks the list hydration
// contract: every topic returned by ListTopics/ListAttentionTopics carries the
// same AttentionMessageID/AttentionAgentID as GetTopic, while archived topics
// and DM-only signal messages never surface as attention targets.
func TestListTopicsAttentionHydrationMatchesGetTopic(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	st, err := Open(filepath.Join(t.TempDir(), "list-topics-attention.db"))
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	defer st.Close()

	proj, err := st.EnsureProject(ctx, "p-attn", t.TempDir())
	if err != nil {
		t.Fatalf("ensure project: %v", err)
	}
	projectIDs := []string{proj.ID}

	// 1. normal: idle, no signal message -> no attention target.
	normal, err := st.CreateTopic(ctx, Topic{Title: "normal", Status: TopicIdle}, projectIDs)
	if err != nil {
		t.Fatalf("create normal: %v", err)
	}

	// 2. needs_reply: ping message is the attention target.
	needsReply, err := st.CreateTopic(ctx, Topic{Title: "needs-reply", Status: TopicNeedsReply}, projectIDs)
	if err != nil {
		t.Fatalf("create needs_reply: %v", err)
	}
	if _, err := st.CreateMessage(ctx, Message{
		TopicID: needsReply.ID, Channel: ChannelPublic, SenderType: SenderAgent,
		AgentID: "codex", Content: "need your answer", PingReason: "@human", Status: StatusComplete,
	}); err != nil {
		t.Fatalf("create ping msg: %v", err)
	}
	pingMsg, err := st.CreateMessage(ctx, Message{
		TopicID: needsReply.ID, Channel: ChannelPublic, SenderType: SenderAgent,
		AgentID: "codex", Content: "latest ping", PingReason: "@human 请确认", Status: StatusComplete,
	})
	if err != nil {
		t.Fatalf("create latest ping msg: %v", err)
	}

	// 3. error: the error-status message is the attention target.
	errTopic, err := st.CreateTopic(ctx, Topic{Title: "error", Status: TopicError}, projectIDs)
	if err != nil {
		t.Fatalf("create error topic: %v", err)
	}
	errMsg, err := st.CreateMessage(ctx, Message{
		TopicID: errTopic.ID, Channel: ChannelPublic, SenderType: SenderAgent,
		AgentID: "claude", Content: "failed", ErrorText: "boom", Status: StatusError,
	})
	if err != nil {
		t.Fatalf("create error msg: %v", err)
	}

	// 4. note-only: idle with NeedsReplyNote (non-empty) stays in ListTopics and
	// hydrates its attention target even though ListAttentionTopics excludes it.
	noteOnly, err := st.CreateTopic(ctx, Topic{
		Title: "note-only", Status: TopicIdle, NeedsReplyNote: "人工确认",
	}, projectIDs)
	if err != nil {
		t.Fatalf("create note-only: %v", err)
	}
	noteMsg, err := st.CreateMessage(ctx, Message{
		TopicID: noteOnly.ID, Channel: ChannelPublic, SenderType: SenderEvent,
		Content: "event", RoutingNote: "需要查看", Status: StatusComplete,
	})
	if err != nil {
		t.Fatalf("create note msg: %v", err)
	}

	// 5. archived: never receives attention target, even with a ping message.
	archived, err := st.CreateTopic(ctx, Topic{Title: "archived", Status: TopicNeedsReply, Archived: true}, projectIDs)
	if err != nil {
		t.Fatalf("create archived: %v", err)
	}
	if _, err := st.CreateMessage(ctx, Message{
		TopicID: archived.ID, Channel: ChannelPublic, SenderType: SenderAgent,
		AgentID: "codex", Content: "archived ping", PingReason: "@human", Status: StatusComplete,
	}); err != nil {
		t.Fatalf("create archived ping: %v", err)
	}

	// 6. dm-only: only a DM ping exists, so it must not become an attention target.
	dmOnly, err := st.CreateTopic(ctx, Topic{Title: "dm-only", Status: TopicNeedsReply}, projectIDs)
	if err != nil {
		t.Fatalf("create dm-only: %v", err)
	}
	if _, err := st.CreateMessage(ctx, Message{
		TopicID: dmOnly.ID, Channel: ChannelDM, SenderType: SenderAgent,
		AgentID: "codex", RecipientAgentID: "claude", Content: "secret", PingReason: "@human", Status: StatusComplete,
	}); err != nil {
		t.Fatalf("create dm ping: %v", err)
	}

	listed, err := st.ListTopics(ctx)
	if err != nil {
		t.Fatalf("ListTopics: %v", err)
	}
	byID := make(map[string]Topic, len(listed))
	for _, tp := range listed {
		byID[tp.ID] = tp
	}
	if len(listed) != 5 {
		t.Fatalf("ListTopics returned %d active topics, want 5 (archived excluded)", len(listed))
	}
	if _, ok := byID[archived.ID]; ok {
		t.Fatalf("archived topic %s must not appear in ListTopics", archived.ID)
	}

	wantTargets := map[string][2]string{
		normal.ID:     {"", ""},
		needsReply.ID: {pingMsg.ID, "codex"},
		errTopic.ID:   {errMsg.ID, "claude"},
		noteOnly.ID:   {noteMsg.ID, ""},
		dmOnly.ID:     {"", ""},
	}
	for id, want := range wantTargets {
		got, ok := byID[id]
		if !ok {
			t.Fatalf("ListTopics missing topic %s", id)
		}
		if got.AttentionMessageID != want[0] || got.AttentionAgentID != want[1] {
			t.Fatalf("ListTopics attention target for %s = (%q, %q), want (%q, %q)",
				id, got.AttentionMessageID, got.AttentionAgentID, want[0], want[1])
		}
		single, err := st.GetTopic(ctx, id)
		if err != nil {
			t.Fatalf("GetTopic %s: %v", id, err)
		}
		if single.AttentionMessageID != got.AttentionMessageID || single.AttentionAgentID != got.AttentionAgentID {
			t.Fatalf("GetTopic attention target for %s = (%q, %q), want (%q, %q)",
				id, single.AttentionMessageID, single.AttentionAgentID, got.AttentionMessageID, got.AttentionAgentID)
		}
		if len(got.Projects) != 1 || len(single.Projects) != 1 {
			t.Fatalf("project hydration mismatch for %s: list=%d get=%d", id, len(got.Projects), len(single.Projects))
		}
	}

	attention, err := st.ListAttentionTopics(ctx)
	if err != nil {
		t.Fatalf("ListAttentionTopics: %v", err)
	}
	attByID := make(map[string]Topic, len(attention))
	for _, tp := range attention {
		attByID[tp.ID] = tp
	}
	if len(attention) != 3 {
		t.Fatalf("ListAttentionTopics returned %d topics, want 3 (needs_reply + error + dm-only)", len(attention))
	}
	if _, ok := attByID[noteOnly.ID]; ok {
		t.Fatalf("ListAttentionTopics must not include note-only topic %s", noteOnly.ID)
	}
	if isArchived, ok := attByID[archived.ID]; ok {
		t.Fatalf("ListAttentionTopics must not include archived topic %s (%+v)", archived.ID, isArchived)
	}
	dmEntry, ok := attByID[dmOnly.ID]
	if !ok {
		t.Fatalf("ListAttentionTopics missing dm-only topic %s", dmOnly.ID)
	}
	if want := wantTargets[needsReply.ID]; attByID[needsReply.ID].AttentionMessageID != want[0] || attByID[needsReply.ID].AttentionAgentID != want[1] {
		t.Fatalf("ListAttentionTopics needs_reply target = (%q, %q), want (%q, %q)",
			attByID[needsReply.ID].AttentionMessageID, attByID[needsReply.ID].AttentionAgentID, want[0], want[1])
	}
	if want := wantTargets[errTopic.ID]; attByID[errTopic.ID].AttentionMessageID != want[0] || attByID[errTopic.ID].AttentionAgentID != want[1] {
		t.Fatalf("ListAttentionTopics error target = (%q, %q), want (%q, %q)",
			attByID[errTopic.ID].AttentionMessageID, attByID[errTopic.ID].AttentionAgentID, want[0], want[1])
	}
	if dmEntry.AttentionMessageID != "" || dmEntry.AttentionAgentID != "" {
		t.Fatalf("ListAttentionTopics dm-only target = (%q, %q), want empty", dmEntry.AttentionMessageID, dmEntry.AttentionAgentID)
	}
}
