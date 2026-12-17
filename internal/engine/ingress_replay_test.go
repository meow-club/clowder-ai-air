package engine

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"path/filepath"
	"sync"
	"testing"

	"github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

func TestIngressCrashReplay(t *testing.T) {
	for _, after := range []bool{false, true} {
		t.Run(fmt.Sprintf("messagePersisted=%t", after), func(t *testing.T) {
			ctx := context.Background()
			db := filepath.Join(t.TempDir(), "events.db")
			st, err := store.Open(db)
			if err != nil {
				t.Fatal(err)
			}
			tp, err := st.CreateTopic(ctx, store.Topic{Title: "recovery"}, nil)
			if err != nil {
				t.Fatal(err)
			}
			in := EventInput{SourceID: "external", IdempotencyKey: "delivery-1", TopicID: tp.ID, Body: "untrusted", Mode: store.EventModeWake, Targets: []string{"codex"}}
			raw, err := json.Marshal(in)
			if err != nil {
				t.Fatal(err)
			}
			rec, err := st.ClaimEventReceipt(ctx, in.SourceID, in.IdempotencyKey, fmt.Sprintf("%x", sha256.Sum256(raw)))
			if err != nil || rec.State != "pending" {
				t.Fatal(rec, err)
			}
			if after {
				if _, err := st.CreateMessage(ctx, store.Message{ID: rec.MessageID, TopicID: tp.ID, SenderType: store.SenderEvent, Content: in.Body}); err != nil {
					t.Fatal(err)
				}
			}
			if err := st.Close(); err != nil {
				t.Fatal(err)
			}
			st, err = store.Open(db)
			if err != nil {
				t.Fatal(err)
			}
			defer st.Close()
			e := New(st, runtime.NewDefaultRegistry())
			var wg sync.WaitGroup
			for range 8 {
				wg.Go(func() {
					res, err := e.IngestEvent(ctx, in)
					if err != nil || !res.Accepted || res.TopicID != tp.ID || res.MessageID != rec.MessageID || res.Action == "" || len(res.Targets) != 0 || res.Action == "woken" {
						t.Errorf("empty or unsafe receipt %+v %v", res, err)
					}
				})
			}
			wg.Wait()
			msgs, err := st.ListMessages(ctx, tp.ID, 0)
			if err != nil || len(msgs) != 1 || msgs[0].ID != rec.MessageID {
				t.Fatalf("unexpected messages: %v %v", msgs, err)
			}
			got, err := e.IngestEvent(ctx, in)
			if err != nil || !got.Deduplicated {
				t.Fatal(got, err)
			}
			t.Logf("8 concurrent retries, messages=%d, topic=%s message=%s action=%s", len(msgs), got.TopicID, got.MessageID, got.Action)
			in.Body = "different"
			if _, err := e.IngestEvent(ctx, in); !errors.Is(err, store.ErrReceiptConflict) {
				t.Fatal("digest mismatch not rejected", err)
			}
		})
	}
}

func TestIngressCrashAfterTopicCreation(t *testing.T) {
	ctx := context.Background()
	st, err := store.Open(filepath.Join(t.TempDir(), "replay.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()
	in := EventInput{SourceID: "external", IdempotencyKey: "new-topic", Title: "Delivery", Body: "Untrusted"}
	raw, err := json.Marshal(in)
	if err != nil {
		t.Fatal(err)
	}
	rec, err := st.ClaimEventReceipt(ctx, in.SourceID, in.IdempotencyKey, fmt.Sprintf("%x", sha256.Sum256(raw)))
	if err != nil {
		t.Fatal(err)
	}
	e := New(st, runtime.NewDefaultRegistry())
	topic, _, err := e.resolveEventTopic(ctx, in.SourceID, in.SourceID, in, in.Title, in.Body, rec.MessageID)
	if err != nil {
		t.Fatal(err)
	}
	got, err := New(st, runtime.NewDefaultRegistry()).IngestEvent(ctx, in)
	if err != nil || got.TopicID != topic.ID || got.MessageID != rec.MessageID || got.Action == "" {
		t.Fatal(got, err)
	}
	topics, err := st.ListTopics(ctx)
	if err != nil || len(topics) != 1 {
		t.Fatalf("orphan topic: %d, %v", len(topics), err)
	}
}
