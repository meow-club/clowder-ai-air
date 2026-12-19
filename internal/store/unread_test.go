package store

import (
	"context"
	"errors"
	"path/filepath"
	"testing"
)

func TestMarkTopicUnreadAndRead(t *testing.T) {
	ctx := context.Background()
	s, err := Open(filepath.Join(t.TempDir(), "test.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()

	// 1. Topic with zero agent messages can still be marked unread and cleared by MarkTopicRead.
	emptyTopic, err := s.CreateTopic(ctx, Topic{Title: "仅用户消息话题"}, nil)
	if err != nil {
		t.Fatal(err)
	}
	origUpdated := emptyTopic.UpdatedAt
	origActivity := emptyTopic.LastActivityAt

	if _, err := s.CreateMessage(ctx, Message{
		TopicID:    emptyTopic.ID,
		Channel:    ChannelPublic,
		SenderType: SenderUser,
		Content:    "先记一下",
		Status:     StatusComplete,
	}); err != nil {
		t.Fatal(err)
	}
	beforeUnread, err := s.GetTopic(ctx, emptyTopic.ID)
	if err != nil {
		t.Fatal(err)
	}
	if beforeUnread.UnreadCount != 0 {
		t.Fatalf("expected 0 unread before manual mark, got %d", beforeUnread.UnreadCount)
	}

	marked, err := s.MarkTopicUnread(ctx, emptyTopic.ID)
	if err != nil {
		t.Fatal(err)
	}
	if marked.UnreadCount != 1 {
		t.Fatalf("expected unreadCount=1 after MarkTopicUnread on empty-agent topic, got %d", marked.UnreadCount)
	}
	if !marked.UpdatedAt.Equal(beforeUnread.UpdatedAt) || !marked.LastActivityAt.Equal(beforeUnread.LastActivityAt) {
		t.Fatalf("MarkTopicUnread should not mutate timestamps (orig=%v/%v before=%v/%v after=%v/%v)",
			origUpdated, origActivity, beforeUnread.UpdatedAt, beforeUnread.LastActivityAt, marked.UpdatedAt, marked.LastActivityAt)
	}

	cleared, err := s.MarkTopicRead(ctx, emptyTopic.ID, 0)
	if err != nil {
		t.Fatal(err)
	}
	if cleared.UnreadCount != 0 {
		t.Fatalf("expected unreadCount=0 after MarkTopicRead, got %d", cleared.UnreadCount)
	}

	// 2. Topic with completed agent messages rolls back last_read_seq cleanly and increments on subsequent replies.
	chatTopic, err := s.CreateTopic(ctx, Topic{Title: "有回复的话题"}, nil)
	if err != nil {
		t.Fatal(err)
	}
	agentMsg1, err := s.CreateMessage(ctx, Message{
		TopicID:    chatTopic.ID,
		Channel:    ChannelPublic,
		SenderType: SenderAgent,
		AgentID:    "pi",
		Content:    "第一条回复",
		Status:     StatusComplete,
	})
	if err != nil {
		t.Fatal(err)
	}
	readTP, err := s.MarkTopicRead(ctx, chatTopic.ID, agentMsg1.Seq)
	if err != nil {
		t.Fatal(err)
	}
	if readTP.UnreadCount != 0 {
		t.Fatalf("expected unreadCount=0 after reading agent msg, got %d", readTP.UnreadCount)
	}

	unreadTP, err := s.MarkTopicUnread(ctx, chatTopic.ID)
	if err != nil {
		t.Fatal(err)
	}
	if unreadTP.UnreadCount != 1 {
		t.Fatalf("expected unreadCount=1 after MarkTopicUnread, got %d", unreadTP.UnreadCount)
	}

	if _, err := s.CreateMessage(ctx, Message{
		TopicID:    chatTopic.ID,
		Channel:    ChannelPublic,
		SenderType: SenderAgent,
		AgentID:    "pi",
		Content:    "第二条回复",
		Status:     StatusComplete,
	}); err != nil {
		t.Fatal(err)
	}
	afterNewMsg, err := s.GetTopic(ctx, chatTopic.ID)
	if err != nil {
		t.Fatal(err)
	}
	if afterNewMsg.UnreadCount != 2 {
		t.Fatalf("expected unreadCount=2 after subsequent reply, got %d", afterNewMsg.UnreadCount)
	}

	// 3. Unknown topic returns ErrNotFound.
	if _, err := s.MarkTopicUnread(ctx, "missing-topic-id"); !errors.Is(err, ErrNotFound) {
		t.Fatalf("expected ErrNotFound for missing topic, got %v", err)
	}
}
