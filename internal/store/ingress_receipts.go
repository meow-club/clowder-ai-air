package store

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/google/uuid"
)

var ErrReceiptConflict = errors.New("idempotency key is already bound to a different request")

func (s *Store) migrateIngressV2(ctx context.Context) error {
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	for _, c := range []struct{ table, column, def string }{
		{"ingress_sources", "permission_mode", "read_only"},
		{"event_receipts", "state", "pending"},
		{"event_receipts", "request_digest", ""},
	} {
		var exists int
		if err := tx.QueryRowContext(ctx, "SELECT count(*) FROM pragma_table_info(?) WHERE name=?", c.table, c.column).Scan(&exists); err != nil {
			return err
		}
		if exists == 0 {
			if _, err = tx.ExecContext(ctx, fmt.Sprintf("ALTER TABLE %s ADD COLUMN %s TEXT NOT NULL DEFAULT '%s'", c.table, c.column, c.def)); err != nil {
				return err
			}
		}
	}
	if _, err := tx.ExecContext(ctx, "UPDATE event_receipts SET state='committed' WHERE state='pending' AND topic_id<>'' AND message_id<>'' AND action<>''"); err != nil {
		return err
	}
	return tx.Commit()
}

// ClaimEventReceipt reserves the final message ID before any topic/message
// write. The unique messages.id is the cross-process fence. A pending row
// without that message can be resumed immediately, including after restart.
func (s *Store) ClaimEventReceipt(ctx context.Context, source, key, digest string) (EventReceipt, error) {
	source = strings.ToLower(strings.TrimSpace(source))
	key = strings.TrimSpace(key)
	if source == "" || key == "" || digest == "" {
		return EventReceipt{}, errors.New("missing receipt identity")
	}
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return EventReceipt{}, err
	}
	defer tx.Rollback()
	_, err = tx.ExecContext(ctx, `INSERT INTO event_receipts(source_id,idempotency_key,message_id,created_at,state,request_digest)
 VALUES(?,?,?,?,'pending',?) ON CONFLICT(source_id,idempotency_key) DO NOTHING`, source, key, uuid.NewString(), time.Now().UTC().Format(time.RFC3339Nano), digest)
	if err != nil {
		return EventReceipt{}, err
	}
	var rec EventReceipt
	rec.SourceID, rec.IdempotencyKey = source, key
	err = tx.QueryRowContext(ctx, `SELECT state,request_digest,topic_id,message_id,action,woke FROM event_receipts WHERE source_id=? AND idempotency_key=?`, source, key).Scan(&rec.State, &rec.Digest, &rec.TopicID, &rec.MessageID, &rec.Action, &rec.Woke)
	if err != nil {
		return EventReceipt{}, err
	}
	if rec.Digest != "" && rec.Digest != digest {
		return EventReceipt{}, ErrReceiptConflict
	}
	if rec.Digest == "" {
		// Pre-v2 claims did not reserve a message ID. Reconcile a crash after
		// CreateMessage using the durable source and external ID in its metadata.
		if rec.MessageID == "" {
			err = tx.QueryRowContext(ctx, `SELECT id FROM messages WHERE sender_type='event' AND json_valid(event_meta_json)
   AND json_extract(event_meta_json,'$.sourceId')=? AND json_extract(event_meta_json,'$.externalId')=? LIMIT 1`, source, key).Scan(&rec.MessageID)
			if errors.Is(err, sql.ErrNoRows) {
				rec.MessageID = uuid.NewString()
			} else if err != nil {
				return EventReceipt{}, err
			}
		}
		if _, err = tx.ExecContext(ctx, "UPDATE event_receipts SET request_digest=?,message_id=? WHERE source_id=? AND idempotency_key=?", digest, rec.MessageID, source, key); err != nil {
			return EventReceipt{}, err
		}
		rec.Digest = digest
	}
	if rec.State == "pending" {
		err = tx.QueryRowContext(ctx, "SELECT topic_id FROM messages WHERE id=?", rec.MessageID).Scan(&rec.TopicID)
		if err == nil {
			// The previous process may already have dispatched an action. Return a
			// concrete receipt and never repeat a potentially irreversible wake.
			rec.State, rec.Action = "committed", "recorded"
			if _, err = tx.ExecContext(ctx, "UPDATE event_receipts SET state='committed',topic_id=?,action=? WHERE source_id=? AND idempotency_key=?", rec.TopicID, rec.Action, source, key); err != nil {
				return EventReceipt{}, err
			}
		} else if !errors.Is(err, sql.ErrNoRows) {
			return EventReceipt{}, err
		}
	}
	if rec.MessageID == "" || (rec.State == "committed" && (rec.TopicID == "" || rec.Action == "")) {
		return EventReceipt{}, errors.New("incomplete event receipt")
	}
	return rec, tx.Commit()
}

func (s *Store) CompleteEventReceipt(ctx context.Context, rec EventReceipt) error {
	if rec.TopicID == "" || rec.MessageID == "" || rec.Action == "" || rec.Digest == "" {
		return errors.New("incomplete event receipt")
	}
	result, err := s.db.ExecContext(ctx, `UPDATE event_receipts SET state='committed',topic_id=?,action=?,woke=? WHERE source_id=? AND idempotency_key=? AND request_digest=? AND message_id=? AND state='pending'
 AND EXISTS(SELECT 1 FROM messages WHERE id=? AND topic_id=?)`, rec.TopicID, rec.Action, rec.Woke, rec.SourceID, rec.IdempotencyKey, rec.Digest, rec.MessageID, rec.MessageID, rec.TopicID)
	if err != nil {
		return err
	}
	if n, err := result.RowsAffected(); err != nil || n != 1 {
		return errors.New("event receipt not committed")
	}
	return nil
}
