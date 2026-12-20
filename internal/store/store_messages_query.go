package store

import (
	"context"
	"database/sql"
	"strings"
	"time"
)

// RecentCrossTopicMessage is a lightweight cross-topic public message slice used by the
// companion organizer to detect delta activity and extract living memories / follow-ups.
type RecentCrossTopicMessage struct {
	MessageID   string
	TopicID     string
	TopicTitle  string
	Seq         int64
	SenderType  SenderType
	SenderName  string
	AgentID     string
	Content     string
	CreatedAt   time.Time
	UpdatedAt   time.Time
	EffectiveAt time.Time
}

const publicMessageEffectiveTSExpr = `COALESCE(NULLIF(m.updated_at, ''), m.created_at)`

func (s *Store) ListMessages(ctx context.Context, topicID string, afterSeq int64) ([]Message, error) {
	rows, err := s.db.QueryContext(ctx, `SELECT `+messageSelectCols+` FROM messages WHERE topic_id = ? AND seq > ? ORDER BY seq ASC`, topicID, afterSeq)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	out := []Message{}
	for rows.Next() {
		m, err := scanMessage(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, m)
	}
	return out, rows.Err()
}

// ListRecentMessages returns up to `limit` latest messages of a topic in ascending seq order.
func (s *Store) ListRecentMessages(ctx context.Context, topicID string, limit int) ([]Message, error) {
	if limit <= 0 {
		limit = 10
	}
	rows, err := s.db.QueryContext(ctx, `SELECT `+messageSelectCols+` FROM messages WHERE topic_id = ? ORDER BY seq DESC LIMIT ?`, topicID, limit)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	out := []Message{}
	for rows.Next() {
		m, err := scanMessage(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, m)
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	for l, r := 0, len(out)-1; l < r; l, r = l+1, r-1 {
		out[l], out[r] = out[r], out[l]
	}
	return out, nil
}

// LatestPublicMessagesByTopic returns the latest non-empty completed public message per topic.
func (s *Store) LatestPublicMessagesByTopic(ctx context.Context) (map[string]Message, error) {
	rows, err := s.db.QueryContext(ctx, `
		SELECT `+messageSelectCols+`
		FROM (
			SELECT *, ROW_NUMBER() OVER (PARTITION BY topic_id ORDER BY seq DESC) AS rn
			FROM messages
			WHERE (channel = '' OR channel = 'public')
			  AND status != 'streaming'
			  AND TRIM(content) != ''
		)
		WHERE rn = 1`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	out := map[string]Message{}
	for rows.Next() {
		m, err := scanMessage(rows)
		if err != nil {
			return nil, err
		}
		out[m.TopicID] = m
	}
	return out, rows.Err()
}

// HasUserMessageSince reports whether any topic received a user message after since.
func (s *Store) HasUserMessageSince(ctx context.Context, since time.Time) (bool, error) {
	sinceStr := ""
	if !since.IsZero() {
		sinceStr = formatSortableTimestamp(since)
	}
	var count int
	var err error
	if sinceStr == "" {
		err = s.db.QueryRowContext(ctx, `
			SELECT COUNT(1) FROM messages m
			WHERE m.sender_type = 'user' AND (m.channel = '' OR m.channel = 'public') AND TRIM(m.content) != ''`,
		).Scan(&count)
	} else {
		err = s.db.QueryRowContext(ctx, `
			SELECT COUNT(1) FROM messages m
			WHERE m.sender_type = 'user' AND (m.channel = '' OR m.channel = 'public')
			  AND TRIM(m.content) != '' AND `+publicMessageEffectiveTSExpr+` > ?`,
			sinceStr,
		).Scan(&count)
	}
	if err != nil {
		return false, err
	}
	return count > 0, nil
}

// CountCompletedPublicMessagesSince counts non-empty completed public messages (user or agent)
// across all topics whose effective completion time (updated_at fallback created_at) is after since.
func (s *Store) CountCompletedPublicMessagesSince(ctx context.Context, since time.Time) (int, error) {
	var count int
	var err error
	if since.IsZero() {
		err = s.db.QueryRowContext(ctx, `
			SELECT COUNT(1) FROM messages m
			WHERE (m.channel = '' OR m.channel = 'public')
			  AND m.status != 'streaming'
			  AND m.sender_type IN ('user', 'agent')
			  AND TRIM(m.content) != ''`,
		).Scan(&count)
	} else {
		err = s.db.QueryRowContext(ctx, `
			SELECT COUNT(1) FROM messages m
			WHERE (m.channel = '' OR m.channel = 'public')
			  AND m.status != 'streaming'
			  AND m.sender_type IN ('user', 'agent')
			  AND TRIM(m.content) != ''
			  AND `+publicMessageEffectiveTSExpr+` > ?`,
			formatSortableTimestamp(since),
		).Scan(&count)
	}
	return count, err
}

func scanCrossTopicMessages(rows *sql.Rows) ([]RecentCrossTopicMessage, error) {
	out := []RecentCrossTopicMessage{}
	for rows.Next() {
		var item RecentCrossTopicMessage
		var senderRaw, createdRaw, updatedRaw, effectiveRaw string
		if err := rows.Scan(
			&item.MessageID, &item.TopicID, &item.TopicTitle, &item.Seq,
			&senderRaw, &item.SenderName, &item.AgentID, &item.Content,
			&createdRaw, &updatedRaw, &effectiveRaw,
		); err != nil {
			return nil, err
		}
		item.SenderType = SenderType(senderRaw)
		item.CreatedAt = parseStoredTime(createdRaw)
		if strings.TrimSpace(updatedRaw) != "" {
			item.UpdatedAt = parseStoredTime(updatedRaw)
		}
		item.EffectiveAt = parseStoredTime(effectiveRaw)
		if item.EffectiveAt.IsZero() {
			item.EffectiveAt = item.CreatedAt
		}
		out = append(out, item)
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	return out, nil
}

// ListRecentPublicMessagesSince returns up to limit non-empty completed public messages
// across all topics in chronological (oldest-first) order.
// When since is non-zero, it consumes the oldest batch strictly after since (ASC LIMIT)
// so watermarks advance incrementally without ever skipping middle messages.
// When since is zero (initial lookback / manual fallback), it takes the latest limit messages
// and reverses them to chronological order.
func (s *Store) ListRecentPublicMessagesSince(ctx context.Context, since time.Time, limit int) ([]RecentCrossTopicMessage, error) {
	if limit <= 0 {
		limit = 40
	}
	var rows *sql.Rows
	var err error
	reverseResult := false
	if since.IsZero() {
		reverseResult = true
		rows, err = s.db.QueryContext(ctx, `
			SELECT m.id, m.topic_id, COALESCE(t.title, ''), m.seq, m.sender_type, m.sender_name, m.agent_id, m.content,
			       m.created_at, m.updated_at, `+publicMessageEffectiveTSExpr+` AS effective_ts
			FROM messages m
			LEFT JOIN topics t ON t.id = m.topic_id
			WHERE (m.channel = '' OR m.channel = 'public')
			  AND m.status != 'streaming'
			  AND m.sender_type IN ('user', 'agent')
			  AND TRIM(m.content) != ''
			ORDER BY effective_ts DESC, m.id DESC
			LIMIT ?`, limit)
	} else {
		rows, err = s.db.QueryContext(ctx, `
			SELECT m.id, m.topic_id, COALESCE(t.title, ''), m.seq, m.sender_type, m.sender_name, m.agent_id, m.content,
			       m.created_at, m.updated_at, `+publicMessageEffectiveTSExpr+` AS effective_ts
			FROM messages m
			LEFT JOIN topics t ON t.id = m.topic_id
			WHERE (m.channel = '' OR m.channel = 'public')
			  AND m.status != 'streaming'
			  AND m.sender_type IN ('user', 'agent')
			  AND TRIM(m.content) != ''
			  AND `+publicMessageEffectiveTSExpr+` > ?
			ORDER BY effective_ts ASC, m.id ASC
			LIMIT ?`, formatSortableTimestamp(since), limit)
	}
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	out, err := scanCrossTopicMessages(rows)
	if err != nil {
		return nil, err
	}
	if reverseResult {
		for l, r := 0, len(out)-1; l < r; l, r = l+1, r-1 {
			out[l], out[r] = out[r], out[l]
		}
	}
	return out, nil
}

// ListLatestPublicMessagesForTopic returns up to limit most recently finalized non-empty
// public messages (user or agent) for a single topic, ordered oldest-first within the slice.
func (s *Store) ListLatestPublicMessagesForTopic(ctx context.Context, topicID string, limit int) ([]RecentCrossTopicMessage, error) {
	topicID = strings.TrimSpace(topicID)
	if topicID == "" {
		return nil, nil
	}
	if limit <= 0 {
		limit = 2
	}
	rows, err := s.db.QueryContext(ctx, `
		SELECT m.id, m.topic_id, COALESCE(t.title, ''), m.seq, m.sender_type, m.sender_name, m.agent_id, m.content,
		       m.created_at, m.updated_at, `+publicMessageEffectiveTSExpr+` AS effective_ts
		FROM messages m
		LEFT JOIN topics t ON t.id = m.topic_id
		WHERE m.topic_id = ?
		  AND (m.channel = '' OR m.channel = 'public')
		  AND m.status != 'streaming'
		  AND m.sender_type IN ('user', 'agent')
		  AND TRIM(m.content) != ''
		ORDER BY effective_ts DESC, m.seq DESC
		LIMIT ?`, topicID, limit)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	out, err := scanCrossTopicMessages(rows)
	if err != nil {
		return nil, err
	}
	for l, r := 0, len(out)-1; l < r; l, r = l+1, r-1 {
		out[l], out[r] = out[r], out[l]
	}
	return out, nil
}
