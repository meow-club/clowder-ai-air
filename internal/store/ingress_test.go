package store

import (
	"context"
	"errors"
	"testing"
	"time"
)

func TestIngressSourceCRUDAndTopicExternalKey(t *testing.T) {
	st, err := Open(":memory:")
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	defer st.Close()
	ctx := context.Background()

	if _, err := NormalizeIngressSourceID("Bad/Id"); err == nil {
		t.Fatalf("expected invalid source id to fail")
	}

	created, err := st.CreateIngressSource(ctx, IngressSourceSecret{
		IngressSource: IngressSource{
			ID:              "GitHub",
			Name:            "GitHub Webhook",
			TokenPrefix:     "clw_ing_1234",
			DefaultTargets:  []string{"codex"},
			DefaultMode:     EventModeWake,
			MaxWakesPerHour: 12,
			Enabled:         true,
		},
		TokenHash:  "hash_abc",
		HMACSecret: "sec_xyz",
	})
	if err != nil {
		t.Fatalf("create ingress source: %v", err)
	}
	if created.ID != "github" || !created.HasToken || !created.HasHMACSecret {
		t.Fatalf("unexpected created source: %+v", created)
	}

	// Duplicate ID must return ErrAlreadyExists.
	if _, err := st.CreateIngressSource(ctx, IngressSourceSecret{
		IngressSource: IngressSource{ID: "github", Name: "dup", Enabled: true},
	}); !errors.Is(err, ErrAlreadyExists) {
		t.Fatalf("expected ErrAlreadyExists, got %v", err)
	}

	// Update without replacing token or HMAC preserves existing secrets.
	updated, err := st.UpdateIngressSource(ctx, IngressSourceSecret{
		IngressSource: IngressSource{
			ID:              "github",
			Name:            "GitHub CI",
			DefaultMode:     EventModeNotify,
			MaxWakesPerHour: 5,
			Enabled:         false,
		},
	}, false, false)
	if err != nil {
		t.Fatalf("update ingress source: %v", err)
	}
	if updated.Name != "GitHub CI" || updated.DefaultMode != EventModeNotify || updated.Enabled {
		t.Fatalf("unexpected updated source: %+v", updated)
	}
	sec, err := st.GetIngressSource(ctx, "github")
	if err != nil {
		t.Fatalf("get ingress source: %v", err)
	}
	if sec.TokenHash != "hash_abc" || sec.HMACSecret != "sec_xyz" {
		t.Fatalf("expected secrets preserved, got %+v", sec)
	}

	// External key lookup & unread count includes SenderEvent messages.
	tp, err := st.CreateTopic(ctx, Topic{
		Title:       "PR #42",
		ExternalKey: "github:pr/42",
	}, nil)
	if err != nil {
		t.Fatalf("create topic with external key: %v", err)
	}
	got, err := st.GetTopicByExternalKey(ctx, "github:pr/42")
	if err != nil || got.ID != tp.ID {
		t.Fatalf("get by external key: got=%+v err=%v", got, err)
	}

	msg, err := st.CreateMessage(ctx, Message{
		TopicID:    tp.ID,
		SenderType: SenderEvent,
		SenderName: "GitHub CI",
		Content:    "Build failed",
		EventMeta: &EventMeta{
			SourceID:   "github",
			SourceName: "GitHub CI",
			EventType:  "ci.failed",
			URL:        "https://example.com/pr/42",
		},
		Status: StatusComplete,
	})
	if err != nil {
		t.Fatalf("create event message: %v", err)
	}
	loadedMsg, err := st.GetMessage(ctx, msg.ID)
	if err != nil || loadedMsg.EventMeta == nil || loadedMsg.EventMeta.EventType != "ci.failed" {
		t.Fatalf("expected persisted eventMeta, got %+v err=%v", loadedMsg, err)
	}

	got, err = st.GetTopic(ctx, tp.ID)
	if err != nil {
		t.Fatalf("get topic after event: %v", err)
	}
	if got.UnreadCount != 1 {
		t.Fatalf("expected unreadCount=1 for event message, got %d", got.UnreadCount)
	}

	// Event receipts: atomic claim, dedup, and recent wake counting.
	rec, err := st.ClaimEventReceipt(ctx, "github", "deliv-1", "digest")
	if err != nil || rec.State != "pending" {
		t.Fatalf("first claim: %+v %v", rec, err)
	}
	if _, err = st.CreateMessage(ctx, Message{ID: rec.MessageID, TopicID: tp.ID, SenderType: SenderEvent, Content: "event"}); err != nil {
		t.Fatal(err)
	}
	rec.TopicID, rec.Action, rec.Woke = tp.ID, "woken", true
	if err = st.CompleteEventReceipt(ctx, rec); err != nil {
		t.Fatal(err)
	}
	existing, err := st.ClaimEventReceipt(ctx, "github", "deliv-1", "digest")
	if err != nil || existing.State != "committed" || existing.MessageID != rec.MessageID {
		t.Fatalf("replay: %+v %v", existing, err)
	}
	cnt, err := st.CountRecentEventWakes(ctx, "github", time.Now().UTC().Add(-1*time.Hour))
	if err != nil || cnt != 1 {
		t.Fatalf("expected 1 recent wake, got %d err=%v", cnt, err)
	}
}

func TestIngressLegacyEmptyClaim(t *testing.T) {
	ctx := context.Background()
	st, err := Open(":memory:")
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()
	tp, err := st.CreateTopic(ctx, Topic{Title: "legacy"}, nil)
	if err != nil {
		t.Fatal(err)
	}
	for _, key := range []string{"before", "after"} {
		if _, err := st.db.ExecContext(ctx, "INSERT INTO event_receipts(source_id,idempotency_key,created_at) VALUES('legacy',?,?)", key, time.Now().UTC().Format(time.RFC3339Nano)); err != nil {
			t.Fatal(err)
		}
		var m Message
		if key == "after" {
			m, err = st.CreateMessage(ctx, Message{TopicID: tp.ID, SenderType: SenderEvent, Content: "event", EventMeta: &EventMeta{SourceID: "legacy", ExternalID: key}})
			if err != nil {
				t.Fatal(err)
			}
		}
		rec, err := st.ClaimEventReceipt(ctx, "legacy", key, "digest")
		if err != nil || rec.MessageID == "" || rec.Digest != "digest" {
			t.Fatal(rec, err)
		}
		if key == "before" {
			if rec.State != "pending" {
				t.Fatal(rec)
			}
			rec.TopicID, rec.Action = tp.ID, "recorded"
			if err := st.CompleteEventReceipt(ctx, rec); err == nil {
				t.Fatal("committed a missing message")
			}
		} else if rec.State != "committed" || rec.MessageID != m.ID || rec.TopicID != tp.ID || rec.Action != "recorded" {
			t.Fatal(rec)
		}
	}
}
