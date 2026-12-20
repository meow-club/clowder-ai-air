package store

import (
	"context"
	"database/sql"
	"errors"
	"strings"
	"time"

	"github.com/google/uuid"
)

const messageSelectCols = `
	id, topic_id, seq, channel, sender_type, sender_name, agent_id, recipient_agent_id,
	peer_topic_id, peer_topic_title, peer_direction, content, attachments_json, thinking,
	tool_events_json, action_json, decision_json, approval_id, work_ref_json, work_refs_json, event_meta_json, schedule_meta_json, routing_note, ping_reason, status,
	trigger_message_id, hop_depth, usage_json, error_text, created_at, updated_at`

func (s *Store) CreateMessage(ctx context.Context, m Message) (Message, error) {
	now := time.Now().UTC()
	if strings.TrimSpace(m.ID) == "" {
		m.ID = uuid.NewString()
	}
	if m.Status == "" {
		m.Status = StatusComplete
	}
	if m.Channel == "" {
		m.Channel = ChannelPublic
	}
	if m.ToolEvents == nil {
		m.ToolEvents = []ToolEvent{}
	}
	if m.Attachments == nil {
		m.Attachments = []Attachment{}
	}
	if m.WorkRefs == nil {
		m.WorkRefs = []WorkCardRef{}
	}
	m.CreatedAt = now

	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return Message{}, err
	}
	defer func() { _ = tx.Rollback() }()

	var nextSeq int64
	if err := tx.QueryRowContext(ctx, `SELECT COALESCE(MAX(seq), 0) + 1 FROM messages WHERE topic_id = ?`, m.TopicID).Scan(&nextSeq); err != nil {
		return Message{}, err
	}
	m.Seq = nextSeq

	usageJSON, actionJSON, decisionJSON, workRefJSON, eventMetaJSON, scheduleMetaJSON := marshalMessageMetaColumns(m)
	_, err = tx.ExecContext(ctx, `
		INSERT INTO messages (
			id, topic_id, seq, channel, sender_type, sender_name, agent_id, recipient_agent_id,
			peer_topic_id, peer_topic_title, peer_direction, content, attachments_json, thinking,
			tool_events_json, action_json, decision_json, approval_id, work_ref_json, work_refs_json, event_meta_json, schedule_meta_json, routing_note, ping_reason, status,
			trigger_message_id, hop_depth, usage_json, error_text, created_at
		) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		m.ID, m.TopicID, m.Seq, string(m.Channel), string(m.SenderType), m.SenderName, m.AgentID, m.RecipientAgentID,
		m.PeerTopicID, m.PeerTopicTitle, string(m.PeerDirection), m.Content, marshalJSON(m.Attachments, "[]"), m.Thinking,
		marshalJSON(m.ToolEvents, "[]"), actionJSON, decisionJSON, m.ApprovalID, workRefJSON, marshalJSON(m.WorkRefs, "[]"), eventMetaJSON, scheduleMetaJSON, m.RoutingNote, m.PingReason, string(m.Status),
		m.TriggerMessageID, m.HopDepth, usageJSON, m.ErrorText, formatSortableTimestamp(now),
	)
	if err != nil {
		return Message{}, err
	}

	if err := touchTopicTimestampsTx(ctx, tx, m.TopicID, now, m.Channel == ChannelPublic); err != nil {
		return Message{}, err
	}
	if err := tx.Commit(); err != nil {
		return Message{}, err
	}
	if m.Channel == ChannelPublic && m.Status != StatusStreaming {
		s.NotifyVisiblePublicSeq(m.TopicID, m.Seq)
	}
	return m, nil
}

func marshalMessageMetaColumns(m Message) (usageJSON, actionJSON, decisionJSON, workRefJSON, eventMetaJSON, scheduleMetaJSON string) {
	if m.Usage != nil {
		usageJSON = marshalJSON(m.Usage, "")
	}
	if m.Action != nil {
		actionJSON = marshalJSON(m.Action, "")
	}
	if m.Decision != nil {
		decisionJSON = marshalJSON(m.Decision, "")
	}
	if m.WorkRef != nil {
		workRefJSON = marshalJSON(m.WorkRef, "")
	}
	if m.EventMeta != nil {
		eventMetaJSON = marshalJSON(m.EventMeta, "")
	}
	if m.ScheduleMeta != nil {
		scheduleMetaJSON = marshalJSON(m.ScheduleMeta, "")
	}
	return
}

func touchTopicTimestampsTx(ctx context.Context, tx *sql.Tx, topicID string, now time.Time, bumpActivity bool) error {
	ts := formatSortableTimestamp(now)
	if bumpActivity {
		_, err := tx.ExecContext(ctx, `UPDATE topics SET updated_at = ?, last_activity_at = ? WHERE id = ?`, ts, ts, topicID)
		return err
	}
	_, err := tx.ExecContext(ctx, `UPDATE topics SET updated_at = ? WHERE id = ?`, ts, topicID)
	return err
}

// NotifyVisiblePublicSeq records the highest visible public-timeline seq for a topic.
func (s *Store) NotifyVisiblePublicSeq(topicID string, seq int64) {
	if topicID == "" || seq <= 0 {
		return
	}
	s.publicSeqMu.Lock()
	if s.publicMaxSeq == nil {
		s.publicMaxSeq = map[string]int64{}
	}
	if seq > s.publicMaxSeq[topicID] {
		s.publicMaxSeq[topicID] = seq
	}
	s.publicSeqMu.Unlock()
}

// LatestVisiblePublicSeq returns the highest seq of any visible public message in a topic
// (excluding still-empty streaming placeholders). Always reconciles against SQLite so
// hot-handover draining predecessors observe messages created by the active successor.
func (s *Store) LatestVisiblePublicSeq(topicID string) int64 {
	if topicID == "" {
		return 0
	}

	var maxSeq int64
	_ = s.db.QueryRow(`
		SELECT COALESCE(MAX(seq), 0)
		FROM messages
		WHERE topic_id = ?
		  AND channel = 'public'
		  AND (status != 'streaming' OR content != '' OR thinking != '' OR (tool_events_json != '' AND tool_events_json != '[]'))`,
		topicID,
	).Scan(&maxSeq)
	s.publicSeqMu.Lock()
	if s.publicMaxSeq == nil {
		s.publicMaxSeq = map[string]int64{}
	}
	if maxSeq > s.publicMaxSeq[topicID] {
		s.publicMaxSeq[topicID] = maxSeq
	}
	got := s.publicMaxSeq[topicID]
	s.publicSeqMu.Unlock()
	return got
}

// LatestPublicInterjectionSeq returns the highest seq of any external or human public
// message (user, event, or schedule) in a topic. In-progress agent segments split on
// these interjections rather than on concurrent sibling agent messages, preventing two
// simultaneously streaming agents from fragmenting each other.
func (s *Store) LatestPublicInterjectionSeq(topicID string) int64 {
	if topicID == "" {
		return 0
	}
	var maxSeq int64
	_ = s.db.QueryRow(`
		SELECT COALESCE(MAX(seq), 0)
		FROM messages
		WHERE topic_id = ?
		  AND channel = 'public'
		  AND sender_type IN ('user', 'event', 'schedule')`,
		topicID,
	).Scan(&maxSeq)
	return maxSeq
}

// DeleteMessage removes an unused empty streaming message (for example a steer segment
// opened right at turn EOF before any output was produced).
func (s *Store) DeleteMessage(ctx context.Context, messageID string) error {
	if strings.TrimSpace(messageID) == "" {
		return nil
	}
	_, err := s.db.ExecContext(ctx, `DELETE FROM messages WHERE id = ?`, messageID)
	return err
}

func (s *Store) GetMessage(ctx context.Context, id string) (Message, error) {
	row := s.db.QueryRowContext(ctx, `SELECT `+messageSelectCols+` FROM messages WHERE id = ?`, id)
	m, err := scanMessage(row)
	if errors.Is(err, sql.ErrNoRows) {
		return Message{}, ErrNotFound
	}
	return m, err
}

func (s *Store) UpdateMessage(ctx context.Context, m Message) error {
	usageJSON, actionJSON, decisionJSON, _, _, _ := marshalMessageMetaColumns(m)
	if m.ToolEvents == nil {
		m.ToolEvents = []ToolEvent{}
	}
	if m.Attachments == nil {
		m.Attachments = []Attachment{}
	}
	if m.Status != StatusStreaming {
		nowStr := formatSortableTimestamp(time.Now())
		_, err := s.db.ExecContext(ctx, `
			UPDATE messages SET
				content = ?, attachments_json = ?, thinking = ?, tool_events_json = ?, action_json = ?, decision_json = ?,
				routing_note = ?, ping_reason = ?, status = ?, usage_json = ?, error_text = ?, updated_at = ?
			WHERE id = ?`,
			m.Content, marshalJSON(m.Attachments, "[]"), m.Thinking, marshalJSON(m.ToolEvents, "[]"), actionJSON, decisionJSON,
			m.RoutingNote, m.PingReason, string(m.Status), usageJSON, m.ErrorText, nowStr, m.ID,
		)
		return err
	}
	_, err := s.db.ExecContext(ctx, `
		UPDATE messages SET
			content = ?, attachments_json = ?, thinking = ?, tool_events_json = ?, action_json = ?, decision_json = ?,
			routing_note = ?, ping_reason = ?, status = ?, usage_json = ?, error_text = ?
		WHERE id = ?`,
		m.Content, marshalJSON(m.Attachments, "[]"), m.Thinking, marshalJSON(m.ToolEvents, "[]"), actionJSON, decisionJSON,
		m.RoutingNote, m.PingReason, string(m.Status), usageJSON, m.ErrorText, m.ID,
	)
	return err
}

// UpdateStreamingProgress persists only the changed partial columns for an active
// streaming message so crash recovery and hot-handover reads retain mid-turn progress.
// It is guarded by status = 'streaming' so it never overwrites a finalized message.
func (s *Store) UpdateStreamingProgress(ctx context.Context, messageID, content, thinking string, toolEvents []ToolEvent, updateContent, updateThinking, updateTools bool) error {
	if messageID == "" {
		return nil
	}
	sets := make([]string, 0, 3)
	args := make([]any, 0, 5)
	if updateContent {
		sets = append(sets, "content = ?")
		args = append(args, content)
	}
	if updateThinking {
		sets = append(sets, "thinking = ?")
		args = append(args, thinking)
	}
	if updateTools {
		if toolEvents == nil {
			toolEvents = []ToolEvent{}
		}
		sets = append(sets, "tool_events_json = ?")
		args = append(args, marshalJSON(toolEvents, "[]"))
	}
	if len(sets) == 0 {
		return nil
	}
	args = append(args, messageID, string(StatusStreaming))
	_, err := s.db.ExecContext(ctx, `UPDATE messages SET `+strings.Join(sets, ", ")+` WHERE id = ? AND status = ?`, args...)
	return err
}

// PromoteMessageToTail moves a still-empty streaming message to MAX(seq)+1 and refreshes
// its created_at so it sits after any messages posted while it was silent.
func (s *Store) PromoteMessageToTail(ctx context.Context, messageID string) (Message, error) {
	now := time.Now().UTC()
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return Message{}, err
	}
	defer func() { _ = tx.Rollback() }()

	var topicID string
	var currentSeq int64
	if err := tx.QueryRowContext(ctx, `SELECT topic_id, seq FROM messages WHERE id = ?`, messageID).Scan(&topicID, &currentSeq); err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return Message{}, ErrNotFound
		}
		return Message{}, err
	}

	var maxSeq int64
	if err := tx.QueryRowContext(ctx, `SELECT COALESCE(MAX(seq), 0) FROM messages WHERE topic_id = ?`, topicID).Scan(&maxSeq); err != nil {
		return Message{}, err
	}
	if currentSeq < maxSeq {
		nextSeq := maxSeq + 1
		if _, err := tx.ExecContext(ctx, `UPDATE messages SET seq = ?, created_at = ? WHERE id = ?`, nextSeq, formatSortableTimestamp(now), messageID); err != nil {
			return Message{}, err
		}
	}
	if err := tx.Commit(); err != nil {
		return Message{}, err
	}
	return s.GetMessage(ctx, messageID)
}

// SealMessageSegment finalizes a completed segment strictly in place without changing
// its seq or created_at, keeping prior work chronologically anchored above later interjections.
func (s *Store) SealMessageSegment(ctx context.Context, m Message) (Message, error) {
	now := time.Now().UTC()
	if m.ToolEvents == nil {
		m.ToolEvents = []ToolEvent{}
	}
	if m.Attachments == nil {
		m.Attachments = []Attachment{}
	}
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return Message{}, err
	}
	defer func() { _ = tx.Rollback() }()

	var currentSeq int64
	var channelRaw, workRefsRaw, createdAtRaw string
	if err := tx.QueryRowContext(ctx, `SELECT seq, channel, work_refs_json, created_at FROM messages WHERE id = ?`, m.ID).Scan(&currentSeq, &channelRaw, &workRefsRaw, &createdAtRaw); err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return Message{}, ErrNotFound
		}
		return Message{}, err
	}
	m.WorkRefs = mergeStoredWorkRefs(workRefsRaw, m.WorkRefs)
	m.Seq = currentSeq
	m.Status = StatusComplete
	m.UpdatedAt = now
	if parsed, pErr := time.Parse(time.RFC3339Nano, createdAtRaw); pErr == nil {
		m.CreatedAt = parsed
	}

	if _, err := tx.ExecContext(ctx, `
		UPDATE messages SET
			content = ?, attachments_json = ?, thinking = ?, tool_events_json = ?,
			work_refs_json = ?, routing_note = ?, status = ?, updated_at = ?
		WHERE id = ?`,
		m.Content, marshalJSON(m.Attachments, "[]"), m.Thinking, marshalJSON(m.ToolEvents, "[]"),
		marshalJSON(m.WorkRefs, "[]"), m.RoutingNote, string(StatusComplete), formatSortableTimestamp(now), m.ID,
	); err != nil {
		return Message{}, err
	}
	bumpActivity := channelRaw == "" || channelRaw == string(ChannelPublic)
	if err := touchTopicTimestampsTx(ctx, tx, m.TopicID, now, bumpActivity); err != nil {
		return Message{}, err
	}
	if err := tx.Commit(); err != nil {
		return Message{}, err
	}
	if m.Channel == ChannelPublic {
		s.NotifyVisiblePublicSeq(m.TopicID, m.Seq)
	}
	return m, nil
}

func mergeStoredWorkRefs(workRefsRaw string, next []WorkCardRef) []WorkCardRef {
	var storedRefs []WorkCardRef
	if workRefsRaw != "" && workRefsRaw != "[]" {
		unmarshalJSON(workRefsRaw, &storedRefs)
	}
	if len(storedRefs) == 0 {
		return next
	}
	merged := append([]WorkCardRef(nil), storedRefs...)
	for _, r := range next {
		merged = upsertWorkCardRefSlice(merged, r)
	}
	return merged
}

// FinalizeMessage persists a completed/errored/interrupted message.
// If the message had never emitted any content before newer messages arrived (!PreserveSeq and
// empty persisted content/thinking/toolEvents), it is atomically promoted to MAX(seq)+1 so
// silent starts do not strand empty bubbles in the past while preserving unread accounting.
// Messages that already produced output at their seq stay anchored at their original position.
func (s *Store) FinalizeMessage(ctx context.Context, m Message) (Message, error) {
	now := time.Now().UTC()
	usageJSON, actionJSON, decisionJSON, _, _, _ := marshalMessageMetaColumns(m)
	if m.ToolEvents == nil {
		m.ToolEvents = []ToolEvent{}
	}
	if m.Attachments == nil {
		m.Attachments = []Attachment{}
	}

	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return Message{}, err
	}
	defer func() { _ = tx.Rollback() }()

	var currentSeq int64
	var channelRaw, workRefsRaw, prevContent, prevThinking, prevToolsRaw, createdAtRaw string
	if err := tx.QueryRowContext(ctx, `SELECT seq, channel, work_refs_json, content, thinking, tool_events_json, created_at FROM messages WHERE id = ?`, m.ID).
		Scan(&currentSeq, &channelRaw, &workRefsRaw, &prevContent, &prevThinking, &prevToolsRaw, &createdAtRaw); err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return Message{}, ErrNotFound
		}
		return Message{}, err
	}
	m.WorkRefs = mergeStoredWorkRefs(workRefsRaw, m.WorkRefs)

	var maxSeq int64
	if err := tx.QueryRowContext(ctx, `SELECT COALESCE(MAX(seq), 0) FROM messages WHERE topic_id = ?`, m.TopicID).Scan(&maxSeq); err != nil {
		return Message{}, err
	}
	wasEmptyInDB := prevContent == "" && prevThinking == "" && (prevToolsRaw == "" || prevToolsRaw == "[]")
	finalSeq := currentSeq
	createdAt := now
	if !m.PreserveSeq && currentSeq < maxSeq && wasEmptyInDB {
		finalSeq = maxSeq + 1
	} else if parsed, pErr := time.Parse(time.RFC3339Nano, createdAtRaw); pErr == nil {
		createdAt = parsed
	}
	m.Seq = finalSeq
	m.CreatedAt = createdAt
	updatedAtStr := ""
	if m.Status != StatusStreaming {
		m.UpdatedAt = now
		updatedAtStr = formatSortableTimestamp(now)
	}

	_, err = tx.ExecContext(ctx, `
		UPDATE messages SET
			seq = ?, content = ?, attachments_json = ?, thinking = ?, tool_events_json = ?, action_json = ?, decision_json = ?,
			work_refs_json = ?, routing_note = ?, ping_reason = ?, status = ?, usage_json = ?, error_text = ?, created_at = ?,
			updated_at = CASE WHEN ? != '' THEN ? ELSE updated_at END
		WHERE id = ?`,
		m.Seq, m.Content, marshalJSON(m.Attachments, "[]"), m.Thinking, marshalJSON(m.ToolEvents, "[]"), actionJSON, decisionJSON,
		marshalJSON(m.WorkRefs, "[]"), m.RoutingNote, m.PingReason, string(m.Status), usageJSON, m.ErrorText, formatSortableTimestamp(createdAt),
		updatedAtStr, updatedAtStr, m.ID,
	)
	if err != nil {
		return Message{}, err
	}

	bumpActivity := (channelRaw == "" || channelRaw == string(ChannelPublic)) && (m.Status == StatusComplete || m.Status == StatusError)
	if err := touchTopicTimestampsTx(ctx, tx, m.TopicID, now, bumpActivity); err != nil {
		return Message{}, err
	}
	if err := tx.Commit(); err != nil {
		return Message{}, err
	}
	if m.Channel == ChannelPublic {
		s.NotifyVisiblePublicSeq(m.TopicID, m.Seq)
	}
	return m, nil
}

func upsertWorkCardRefSlice(refs []WorkCardRef, next WorkCardRef) []WorkCardRef {
	for i := range refs {
		if (next.WorkID != "" && refs[i].WorkID == next.WorkID) || (next.Slug != "" && refs[i].Slug == next.Slug) {
			refs[i] = next
			return refs
		}
	}
	return append(refs, next)
}

// UpsertMessageWorkRef attaches or updates a work card reference directly on an existing message
// (used when an agent publishes or iterates a work mid-turn so the card stays anchored to its reply).
func (s *Store) UpsertMessageWorkRef(ctx context.Context, messageID string, ref WorkCardRef) (Message, error) {
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return Message{}, err
	}
	defer func() { _ = tx.Rollback() }()

	var workRefsRaw string
	if err := tx.QueryRowContext(ctx, `SELECT work_refs_json FROM messages WHERE id = ?`, messageID).Scan(&workRefsRaw); err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return Message{}, ErrNotFound
		}
		return Message{}, err
	}

	var refs []WorkCardRef
	if workRefsRaw != "" && workRefsRaw != "[]" {
		unmarshalJSON(workRefsRaw, &refs)
	}
	refs = upsertWorkCardRefSlice(refs, ref)

	if _, err := tx.ExecContext(ctx, `UPDATE messages SET work_refs_json = ? WHERE id = ?`, marshalJSON(refs, "[]"), messageID); err != nil {
		return Message{}, err
	}

	updated, err := scanMessage(tx.QueryRowContext(ctx, `SELECT `+messageSelectCols+` FROM messages WHERE id = ?`, messageID))
	if err != nil {
		return Message{}, err
	}
	if err := tx.Commit(); err != nil {
		return Message{}, err
	}
	return updated, nil
}

func scanMessage(r scanner) (Message, error) {
	var m Message
	var channelRaw, peerDirRaw, senderRaw, statusRaw, attachmentsRaw, toolsRaw, actionRaw, decisionRaw, workRefRaw, workRefsRaw, eventMetaRaw, scheduleMetaRaw, usageRaw, createdRaw, updatedRaw string
	err := r.Scan(
		&m.ID, &m.TopicID, &m.Seq, &channelRaw, &senderRaw, &m.SenderName, &m.AgentID, &m.RecipientAgentID,
		&m.PeerTopicID, &m.PeerTopicTitle, &peerDirRaw, &m.Content, &attachmentsRaw, &m.Thinking,
		&toolsRaw, &actionRaw, &decisionRaw, &m.ApprovalID, &workRefRaw, &workRefsRaw, &eventMetaRaw, &scheduleMetaRaw, &m.RoutingNote, &m.PingReason, &statusRaw,
		&m.TriggerMessageID, &m.HopDepth, &usageRaw, &m.ErrorText, &createdRaw, &updatedRaw,
	)
	if err != nil {
		return Message{}, err
	}
	if channelRaw == "" {
		m.Channel = ChannelPublic
	} else {
		m.Channel = MessageChannel(channelRaw)
	}
	m.PeerDirection = PeerDirection(peerDirRaw)
	m.SenderType = SenderType(senderRaw)
	m.Status = MessageStatus(statusRaw)
	if attachmentsRaw != "" && attachmentsRaw != "[]" {
		unmarshalJSON(attachmentsRaw, &m.Attachments)
	}
	m.ToolEvents = []ToolEvent{}
	unmarshalJSON(toolsRaw, &m.ToolEvents)
	if actionRaw != "" {
		var act ActionIntent
		unmarshalJSON(actionRaw, &act)
		m.Action = &act
	}
	if decisionRaw != "" {
		var dec DecisionCard
		unmarshalJSON(decisionRaw, &dec)
		m.Decision = &dec
	}
	if workRefRaw != "" {
		var wr WorkCardRef
		unmarshalJSON(workRefRaw, &wr)
		m.WorkRef = &wr
	}
	if workRefsRaw != "" && workRefsRaw != "[]" {
		unmarshalJSON(workRefsRaw, &m.WorkRefs)
	}
	if eventMetaRaw != "" {
		var em EventMeta
		unmarshalJSON(eventMetaRaw, &em)
		m.EventMeta = &em
	}
	if scheduleMetaRaw != "" {
		var sm ScheduleMeta
		unmarshalJSON(scheduleMetaRaw, &sm)
		m.ScheduleMeta = &sm
	}
	if usageRaw != "" {
		var u Usage
		unmarshalJSON(usageRaw, &u)
		m.Usage = &u
	}
	m.CreatedAt, _ = time.Parse(time.RFC3339Nano, createdRaw)
	if strings.TrimSpace(updatedRaw) != "" {
		m.UpdatedAt, _ = time.Parse(time.RFC3339Nano, updatedRaw)
	}
	return m, nil
}
