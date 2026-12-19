package engine

import (
	"context"
	"fmt"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	"github.com/meow-club/clowder-ai-air/internal/store"
)

const (
	maxToolProgressPreviewBytes  = 4 * 1024
	maxToolProgressPreviewLines  = 40
	toolProgressSSEThrottle      = 250 * time.Millisecond
	toolProgressEmptySSEThrottle = time.Second
)

// clipToolProgressTail normalizes CRLF and keeps at most the trailing maxLines
// lines and maxBytes UTF-8-safe bytes so live tool previews stay strictly bounded.
func clipToolProgressTail(s string, maxBytes, maxLines int) string {
	if s == "" {
		return ""
	}
	s = strings.ReplaceAll(s, "\r\n", "\n")
	if maxLines > 0 {
		// Treat a single trailing newline as line terminator rather than an extra blank line.
		trimmed := strings.TrimSuffix(s, "\n")
		newlines := 0
		for i := len(trimmed) - 1; i >= 0; i-- {
			if trimmed[i] == '\n' {
				newlines++
				if newlines >= maxLines {
					s = s[i+1:]
					break
				}
			}
		}
	}
	if maxBytes > 0 && len(s) > maxBytes {
		start := len(s) - maxBytes
		for start < len(s) && !utf8.RuneStart(s[start]) {
			start++
		}
		s = s[start:]
	}
	return s
}

type toolProgressEmitter struct {
	mu      sync.Mutex
	closed  bool
	publish func(payload map[string]any)
	minGap  time.Duration
	lastAt  map[string]time.Time
	pending map[string]map[string]any
	timer   *time.Timer
}

func newToolProgressEmitter(minGap time.Duration, publish func(payload map[string]any)) *toolProgressEmitter {
	return &toolProgressEmitter{
		publish: publish,
		minGap:  minGap,
		lastAt:  map[string]time.Time{},
		pending: map[string]map[string]any{},
	}
}

func (e *toolProgressEmitter) Emit(toolKey string, payload map[string]any, now time.Time) {
	e.mu.Lock()
	if e.closed {
		e.mu.Unlock()
		return
	}
	if last, ok := e.lastAt[toolKey]; !ok || now.Sub(last) >= e.minGap {
		e.lastAt[toolKey] = now
		delete(e.pending, toolKey)
		pub := e.publish
		e.mu.Unlock()
		if pub != nil {
			pub(payload)
		}
		return
	}
	e.pending[toolKey] = payload
	if e.timer == nil {
		e.timer = time.AfterFunc(e.minGap, e.flushPending)
	}
	e.mu.Unlock()
}

func (e *toolProgressEmitter) Clear(toolKey string) {
	e.mu.Lock()
	delete(e.pending, toolKey)
	delete(e.lastAt, toolKey)
	e.mu.Unlock()
}

func (e *toolProgressEmitter) Stop() {
	e.mu.Lock()
	e.closed = true
	if e.timer != nil {
		e.timer.Stop()
		e.timer = nil
	}
	e.pending = nil
	e.mu.Unlock()
}

func (e *toolProgressEmitter) flushPending() {
	e.mu.Lock()
	e.timer = nil
	if e.closed || len(e.pending) == 0 {
		e.mu.Unlock()
		return
	}
	now := time.Now().UTC()
	batch := make([]map[string]any, 0, len(e.pending))
	for k, payload := range e.pending {
		e.lastAt[k] = now
		batch = append(batch, payload)
		delete(e.pending, k)
	}
	pub := e.publish
	e.mu.Unlock()
	if pub != nil {
		for _, payload := range batch {
			pub(payload)
		}
	}
}

// streamBuffer holds the live in-memory output of a single streaming agent message
// so topic switches and REST resyncs receive full intermediate steps and text immediately.
type streamBuffer struct {
	mu             sync.Mutex
	topicID        string
	messageID      string
	content        strings.Builder
	utf16Len       int
	thinking       strings.Builder
	toolEvents     []store.ToolEvent
	usage          *store.Usage
	activeThinkIdx int
	thinkStart     time.Time
	thinkSeq       int
	needSegSep     bool
	rev            int64
	contentRev     int64
	thinkingRev    int64
	toolsRev       int64
	flushCh        chan struct{}
}

func utf16CodeUnitLen(s string) int {
	n := 0
	for _, r := range s {
		if r >= 0x10000 {
			n += 2
		} else {
			n++
		}
	}
	return n
}

func newStreamBuffer(topicID, messageID string) *streamBuffer {
	return &streamBuffer{
		topicID:        topicID,
		messageID:      messageID,
		activeThinkIdx: -1,
		flushCh:        make(chan struct{}, 1),
	}
}

func cloneToolEvents(src []store.ToolEvent) []store.ToolEvent {
	if len(src) == 0 {
		return nil
	}
	out := make([]store.ToolEvent, len(src))
	for i, ev := range src {
		if ev.ExitCode != nil {
			code := *ev.ExitCode
			ev.ExitCode = &code
		}
		out[i] = ev
	}
	return out
}

func cloneUsage(src *store.Usage) *store.Usage {
	if src == nil {
		return nil
	}
	cp := *src
	return &cp
}

func runtimeMetaUsage(src *store.Usage) *store.Usage {
	if src == nil {
		return nil
	}
	if src.Adapter == "" && src.Account == "" && src.Model == "" && src.RequestedModel == "" && src.ReasoningEffort == "" && src.EffortSource == "" {
		return nil
	}
	return &store.Usage{
		Adapter:         src.Adapter,
		Account:         src.Account,
		Model:           src.Model,
		RequestedModel:  src.RequestedModel,
		ReasoningEffort: src.ReasoningEffort,
		EffortSource:    src.EffortSource,
	}
}

func (sb *streamBuffer) setUsage(u *store.Usage) {
	if sb == nil {
		return
	}
	sb.mu.Lock()
	sb.usage = cloneUsage(u)
	sb.mu.Unlock()
}

func (sb *streamBuffer) usageSnapshot() *store.Usage {
	if sb == nil {
		return nil
	}
	sb.mu.Lock()
	u := cloneUsage(sb.usage)
	sb.mu.Unlock()
	return u
}

func (sb *streamBuffer) requestFlush() {
	if sb == nil || sb.flushCh == nil {
		return
	}
	select {
	case sb.flushCh <- struct{}{}:
	default:
	}
}

func (sb *streamBuffer) resetActiveThinking() {
	sb.mu.Lock()
	sb.activeThinkIdx = -1
	sb.mu.Unlock()
}

func (sb *streamBuffer) closeThinking(now time.Time) {
	sb.mu.Lock()
	defer sb.mu.Unlock()
	if sb.activeThinkIdx < 0 || sb.activeThinkIdx >= len(sb.toolEvents) {
		sb.activeThinkIdx = -1
		return
	}
	if dur := now.Sub(sb.thinkStart).Milliseconds(); dur > 0 {
		sb.toolEvents[sb.activeThinkIdx].DurationMS = dur
		sb.toolsRev++
	}
	sb.activeThinkIdx = -1
}

func (sb *streamBuffer) markSegSep() {
	sb.mu.Lock()
	if sb.content.Len() > 0 {
		sb.needSegSep = true
	}
	sb.mu.Unlock()
}

func (sb *streamBuffer) clearWhitespaceOnlyContent() {
	sb.mu.Lock()
	if sb.content.Len() > 0 && strings.TrimSpace(sb.content.String()) == "" {
		sb.content.Reset()
		sb.utf16Len = 0
		sb.needSegSep = false
		sb.contentRev++
	}
	sb.mu.Unlock()
}

func (sb *streamBuffer) appendTextDelta(text string, maxTailRunes int) (sepRev, rev int64, tail string) {
	sb.mu.Lock()
	if text != "" {
		if sb.needSegSep {
			sb.needSegSep = false
			if sb.content.Len() > 0 && !strings.HasSuffix(sb.content.String(), "\n") && !strings.HasPrefix(text, "\n") {
				sb.content.WriteString("\n\n")
				sb.utf16Len += 2
				sb.rev++
				sepRev = sb.rev
				sb.contentRev++
			}
		}
		sb.content.WriteString(text)
		sb.utf16Len += utf16CodeUnitLen(text)
		sb.contentRev++
	}
	sb.rev++
	rev = sb.rev
	if maxTailRunes > 0 {
		tail = tailRunes(sb.content.String(), maxTailRunes)
	}
	sb.mu.Unlock()
	return sepRev, rev, tail
}

func (sb *streamBuffer) appendThinking(text string, now time.Time) (stepID string, rev int64) {
	sb.mu.Lock()
	sb.thinking.WriteString(text)
	if text != "" {
		if sb.activeThinkIdx < 0 || sb.activeThinkIdx >= len(sb.toolEvents) {
			sb.thinkSeq++
			stepID = fmt.Sprintf("think-%d", sb.thinkSeq)
			sb.thinkStart = now
			sb.toolEvents = append(sb.toolEvents, store.ToolEvent{
				ID:         stepID,
				Type:       "thinking",
				ToolName:   "Thinking",
				Output:     text,
				Status:     "ok",
				TextOffset: sb.utf16Len,
				Timestamp:  now,
			})
			sb.activeThinkIdx = len(sb.toolEvents) - 1
			if sb.content.Len() > 0 {
				sb.needSegSep = true
			}
		} else {
			sb.toolEvents[sb.activeThinkIdx].Output += text
			if dur := now.Sub(sb.thinkStart).Milliseconds(); dur > 0 {
				sb.toolEvents[sb.activeThinkIdx].DurationMS = dur
			}
			stepID = sb.toolEvents[sb.activeThinkIdx].ID
		}
		sb.thinkingRev++
		sb.toolsRev++
	}
	sb.rev++
	rev = sb.rev
	sb.mu.Unlock()
	return stepID, rev
}

func (sb *streamBuffer) appendToolEvent(ev store.ToolEvent) (int64, store.ToolEvent) {
	sb.mu.Lock()
	if ev.Type == "tool_result" {
		// Clear transient live preview from the paired tool_use so persisted
		// tool_use/tool_result pairs never duplicate output bytes.
		for i := len(sb.toolEvents) - 1; i >= 0; i-- {
			cand := &sb.toolEvents[i]
			if cand.Type != "tool_use" {
				continue
			}
			if (ev.ID != "" && cand.ID == ev.ID) || (ev.ID == "" && (ev.ToolName == "" || cand.ToolName == ev.ToolName)) {
				cand.Output = ""
				break
			}
		}
	}
	ev.TextOffset = sb.utf16Len
	sb.toolEvents = append(sb.toolEvents, ev)
	if sb.content.Len() > 0 {
		sb.needSegSep = true
	}
	sb.rev++
	rev := sb.rev
	sb.toolsRev++
	sb.mu.Unlock()
	return rev, ev
}

func (sb *streamBuffer) updateToolProgress(toolID, chunk string, replace bool) (rev int64, preview string, updated bool) {
	sb.mu.Lock()
	defer sb.mu.Unlock()
	targetIdx := -1
	if toolID != "" {
		// Ignore progress if a matching tool_result already landed.
		for i := len(sb.toolEvents) - 1; i >= 0; i-- {
			ev := sb.toolEvents[i]
			if ev.ID != toolID {
				continue
			}
			if ev.Type == "tool_result" {
				return sb.rev, "", false
			}
			if ev.Type == "tool_use" {
				targetIdx = i
				break
			}
		}
	} else {
		// Fallback when adapter omitted toolCallId: attach to the latest still-running tool_use.
		completed := map[string]bool{}
		for i := len(sb.toolEvents) - 1; i >= 0; i-- {
			ev := sb.toolEvents[i]
			if ev.Type == "tool_result" {
				if ev.ID != "" {
					completed[ev.ID] = true
				} else {
					break
				}
				continue
			}
			if ev.Type == "tool_use" {
				if ev.ID != "" && completed[ev.ID] {
					continue
				}
				targetIdx = i
				break
			}
		}
	}
	if targetIdx < 0 {
		return sb.rev, "", false
	}

	var next string
	if replace {
		next = clipToolProgressTail(chunk, maxToolProgressPreviewBytes, maxToolProgressPreviewLines)
	} else {
		next = clipToolProgressTail(sb.toolEvents[targetIdx].Output+chunk, maxToolProgressPreviewBytes, maxToolProgressPreviewLines)
	}
	if next == sb.toolEvents[targetIdx].Output {
		return sb.rev, next, false
	}
	sb.toolEvents[targetIdx].Output = next
	sb.rev++
	sb.toolsRev++
	return sb.rev, next, true
}

func (sb *streamBuffer) hasProgress() bool {
	if sb == nil {
		return false
	}
	sb.mu.Lock()
	ok := sb.content.Len() > 0 || sb.thinking.Len() > 0 || len(sb.toolEvents) > 0
	sb.mu.Unlock()
	return ok
}

func (sb *streamBuffer) snapshot() (content, thinking string, toolEvents []store.ToolEvent, rev int64) {
	sb.mu.Lock()
	content = sb.content.String()
	thinking = sb.thinking.String()
	toolEvents = cloneToolEvents(sb.toolEvents)
	rev = sb.rev
	sb.mu.Unlock()
	return content, thinking, toolEvents, rev
}

// flushSnapshot captures the current progress and column revisions atomically.
// It only copies the tool events slice when that column changed since the last
// successful flush, so text-only deltas skip the expensive clone/encode path.
func (sb *streamBuffer) flushSnapshot(prevContentRev, prevThinkingRev, prevToolsRev int64) (content, thinking string, toolEvents []store.ToolEvent, contentRev, thinkingRev, toolsRev int64) {
	sb.mu.Lock()
	contentRev, thinkingRev, toolsRev = sb.contentRev, sb.thinkingRev, sb.toolsRev
	if contentRev != prevContentRev {
		content = sb.content.String()
	}
	if thinkingRev != prevThinkingRev {
		thinking = sb.thinking.String()
	}
	if toolsRev != prevToolsRev {
		toolEvents = cloneToolEvents(sb.toolEvents)
	}
	sb.mu.Unlock()
	return content, thinking, toolEvents, contentRev, thinkingRev, toolsRev
}

func (e *Engine) registerStream(topicID, messageID string) *streamBuffer {
	sb := newStreamBuffer(topicID, messageID)
	e.streamMu.Lock()
	if e.streams == nil {
		e.streams = map[string]*streamBuffer{}
	}
	e.streams[messageID] = sb
	e.streamMu.Unlock()
	return sb
}

func (e *Engine) unregisterStream(messageID string) {
	if messageID == "" {
		return
	}
	e.streamMu.Lock()
	delete(e.streams, messageID)
	e.streamMu.Unlock()
}

func (e *Engine) getStreamBuffer(messageID string) *streamBuffer {
	if messageID == "" {
		return nil
	}
	e.streamMu.RLock()
	sb := e.streams[messageID]
	e.streamMu.RUnlock()
	return sb
}

// HydrateStreamingMessages overlays active in-memory streaming progress onto any
// StatusStreaming messages returned from SQLite so clients switching topics or
// reconnecting immediately receive full intermediate steps and partial output.
func (e *Engine) HydrateStreamingMessages(topicID string, msgs []store.Message) {
	for i := range msgs {
		if msgs[i].Status != store.StatusStreaming {
			continue
		}
		if topicID != "" && msgs[i].TopicID != topicID {
			continue
		}
		sb := e.getStreamBuffer(msgs[i].ID)
		if sb == nil {
			continue
		}
		content, thinking, tools, rev := sb.snapshot()
		msgs[i].Content = content
		msgs[i].Thinking = thinking
		if tools != nil {
			msgs[i].ToolEvents = tools
		} else {
			msgs[i].ToolEvents = []store.ToolEvent{}
		}
		if u := sb.usageSnapshot(); u != nil {
			msgs[i].Usage = u
		}
		msgs[i].StreamRev = rev
	}
}

// FlushActiveStreams triggers an immediate SQLite progress flush on all currently
// active local stream segments and buffers (called before hot handover or planned restart).
func (e *Engine) FlushActiveStreams() {
	e.mu.Lock()
	segs := make([]*runSegment, 0, len(e.slots))
	for _, s := range e.slots {
		if s != nil && s.busy && s.activeSeg != nil {
			segs = append(segs, s.activeSeg)
		}
	}
	e.mu.Unlock()
	for _, seg := range segs {
		seg.flush()
	}

	e.streamMu.RLock()
	for _, sb := range e.streams {
		sb.requestFlush()
	}
	e.streamMu.RUnlock()
}

// runSegment coordinates chronological segment sealing and continuation for a single
// agent execution so pre-interjection output stays anchored in place while post-interjection
// output continues in a new message appended after the interjection.
type runSegment struct {
	mu                     sync.Mutex
	eng                    *Engine
	slot                   *agentSlot
	topicID                string
	agentID                string
	channel                store.MessageChannel
	hopDepth               int
	replyToAgentID         string
	replyToTopicID         string
	replyToTopicTitle      string
	routingNote            string
	msg                    store.Message
	initialSeq             int64
	sb                     *streamBuffer
	hasProgress            bool
	didSplit               bool
	closed                 bool
	pendingSteerSeq        uint64
	pendingSteerMsgID      string
	allMsgIDs              []string
	toolUseIDs             map[string]bool
	lastFlushedContentRev  int64
	lastFlushedThinkingRev int64
	lastFlushedToolsRev    int64
	flushCh                chan struct{}
}

func newRunSegment(eng *Engine, slot *agentSlot, task queuedTask, msg store.Message, channel store.MessageChannel, sb *streamBuffer) *runSegment {
	return &runSegment{
		eng:               eng,
		slot:              slot,
		topicID:           task.topicID,
		agentID:           task.agentID,
		channel:           channel,
		hopDepth:          task.hopDepth,
		replyToAgentID:    task.replyToAgentID,
		replyToTopicID:    task.replyToTopicID,
		replyToTopicTitle: task.replyToTopicTitle,
		routingNote:       task.routingNote,
		msg:               msg,
		initialSeq:        msg.Seq,
		sb:                sb,
		allMsgIDs:         []string{msg.ID},
		toolUseIDs:        map[string]bool{},
		flushCh:           sb.flushCh,
	}
}

func (seg *runSegment) currentMsgID() string {
	seg.mu.Lock()
	id := seg.msg.ID
	seg.mu.Unlock()
	return id
}

func (seg *runSegment) promoteIfEmptyLocked() {
	promoted, err := seg.eng.store.PromoteMessageToTail(context.Background(), seg.msg.ID)
	if err != nil {
		return
	}
	seg.msg = promoted
	seg.initialSeq = promoted.Seq
	seg.eng.broker.Publish(seg.topicID, SSEEvent{Type: "message_created", Data: promoted})
}

func (seg *runSegment) rotateLocked(triggerMsgID string) {
	oldMsg := seg.msg
	rawContent, thinking, tools, _ := seg.sb.snapshot()
	oldMsg.Content = strings.TrimSpace(rawContent)
	oldMsg.Thinking = thinking
	oldMsg.ToolEvents = tools

	oldMsg.Usage = runtimeMetaUsage(oldMsg.Usage)
	sealed, err := seg.eng.store.SealMessageSegment(context.Background(), oldMsg)
	if err != nil {
		return
	}

	newRec := store.Message{
		TopicID:          seg.topicID,
		Channel:          seg.channel,
		SenderType:       store.SenderAgent,
		SenderName:       seg.msg.SenderName,
		AgentID:          seg.agentID,
		RecipientAgentID: seg.replyToAgentID,
		RoutingNote:      seg.routingNote,
		Status:           store.StatusStreaming,
		TriggerMessageID: triggerMsgID,
		HopDepth:         seg.hopDepth,
		Usage:            runtimeMetaUsage(oldMsg.Usage),
	}
	if seg.channel == store.ChannelDM && seg.replyToTopicID != "" && seg.replyToTopicID != seg.topicID {
		newRec.PeerTopicID = seg.replyToTopicID
		newRec.PeerTopicTitle = seg.replyToTopicTitle
		newRec.PeerDirection = store.PeerDirOut
	}
	newMsg, cErr := seg.eng.store.CreateMessage(context.Background(), newRec)
	if cErr != nil {
		return
	}

	seg.eng.unregisterStream(oldMsg.ID)
	newSB := seg.eng.registerStream(seg.topicID, newMsg.ID)
	newSB.flushCh = seg.flushCh
	newSB.setUsage(newMsg.Usage)
	seg.msg = newMsg
	seg.sb = newSB
	seg.hasProgress = false
	seg.didSplit = true
	seg.lastFlushedContentRev = 0
	seg.lastFlushedThinkingRev = 0
	seg.lastFlushedToolsRev = 0
	seg.allMsgIDs = append(seg.allMsgIDs, newMsg.ID)
	seg.toolUseIDs = map[string]bool{}

	var startedAt, lastEventAt time.Time
	if seg.slot != nil {
		seg.eng.mu.Lock()
		seg.slot.activeMsgID = newMsg.ID
		seg.slot.liveTail = ""
		startedAt = seg.slot.startedAt
		lastEventAt = seg.slot.lastEventAt
		seg.eng.mu.Unlock()
	}

	seg.eng.broker.Publish(seg.topicID, SSEEvent{Type: "message_done", Data: sealed})
	seg.eng.broker.Publish(seg.topicID, SSEEvent{Type: "message_created", Data: newMsg})
	statusData := map[string]any{"agentId": seg.agentID, "status": "working", "messageId": newMsg.ID}
	if !startedAt.IsZero() {
		statusData["startedAt"] = startedAt.Format(time.RFC3339Nano)
	}
	if !lastEventAt.IsZero() {
		statusData["lastEventAt"] = lastEventAt.Format(time.RFC3339Nano)
	}
	seg.eng.broker.Publish(seg.topicID, SSEEvent{
		Type: "agent_status",
		Data: statusData,
	})
}

func (seg *runSegment) prepareForOutputLocked() {
	if seg.channel == store.ChannelPublic {
		if !seg.hasProgress {
			if seg.eng.store.LatestVisiblePublicSeq(seg.topicID) > seg.msg.Seq {
				seg.promoteIfEmptyLocked()
			}
		} else if seg.eng.store.LatestPublicInterjectionSeq(seg.topicID) > seg.msg.Seq {
			trigID := seg.msg.ID
			if seg.pendingSteerMsgID != "" {
				trigID = seg.pendingSteerMsgID
				seg.pendingSteerMsgID = ""
			}
			seg.rotateLocked(trigID)
		}
	}
	seg.hasProgress = true
	if seg.channel == store.ChannelPublic {
		seg.eng.store.NotifyVisiblePublicSeq(seg.topicID, seg.msg.Seq)
	}
}

func (seg *runSegment) beginSteer(steerMsgID string) uint64 {
	if seg == nil || strings.TrimSpace(steerMsgID) == "" {
		return 0
	}
	seg.mu.Lock()
	defer seg.mu.Unlock()
	if seg.closed || seg.channel != store.ChannelPublic {
		return 0
	}
	seg.pendingSteerSeq++
	seg.pendingSteerMsgID = steerMsgID
	return seg.pendingSteerSeq
}

func (seg *runSegment) cancelSteer(tok uint64) {
	if seg == nil || tok == 0 {
		return
	}
	seg.mu.Lock()
	if seg.pendingSteerSeq == tok {
		seg.pendingSteerMsgID = ""
	}
	seg.mu.Unlock()
}

func (seg *runSegment) commitSteer(tok uint64, steerMsgID string) {
	if seg == nil || strings.TrimSpace(steerMsgID) == "" {
		return
	}
	seg.mu.Lock()
	defer seg.mu.Unlock()
	if seg.closed || seg.channel != store.ChannelPublic {
		return
	}
	// If runtime already emitted post-steer output while h.Steer was in flight,
	// prepareForOutputLocked already consumed pendingSteerMsgID and rotated cleanly.
	if tok != 0 && (seg.pendingSteerSeq != tok || seg.pendingSteerMsgID == "") {
		return
	}
	seg.pendingSteerMsgID = ""
	if !seg.hasProgress {
		if seg.eng.store.LatestVisiblePublicSeq(seg.topicID) > seg.msg.Seq {
			seg.promoteIfEmptyLocked()
		}
		return
	}
	seg.rotateLocked(steerMsgID)
}

func (seg *runSegment) appendTextDelta(text string, maxTailRunes int) (msgID string, sepRev, rev int64, tail string) {
	seg.mu.Lock()
	defer seg.mu.Unlock()
	if text != "" {
		seg.prepareForOutputLocked()
		seg.sb.closeThinking(time.Now().UTC())
	}
	sepRev, rev, tail = seg.sb.appendTextDelta(text, maxTailRunes)
	return seg.msg.ID, sepRev, rev, tail
}

func (seg *runSegment) appendThinking(text string, now time.Time) (msgID, stepID string, rev int64) {
	seg.mu.Lock()
	defer seg.mu.Unlock()
	if text != "" {
		seg.prepareForOutputLocked()
	}
	stepID, rev = seg.sb.appendThinking(text, now)
	return seg.msg.ID, stepID, rev
}

func (seg *runSegment) appendToolUse(ev store.ToolEvent) (msgID string, rev int64, stamped store.ToolEvent) {
	seg.mu.Lock()
	defer seg.mu.Unlock()
	seg.prepareForOutputLocked()
	seg.sb.closeThinking(ev.Timestamp)
	if ev.ID != "" {
		seg.toolUseIDs[ev.ID] = true
	}
	rev, stamped = seg.sb.appendToolEvent(ev)
	seg.sb.requestFlush()
	return seg.msg.ID, rev, stamped
}

func (seg *runSegment) updateToolProgress(toolID, chunk string, replace bool) (msgID string, rev int64, preview string, updated bool) {
	seg.mu.Lock()
	defer seg.mu.Unlock()
	if seg.closed || seg.sb == nil {
		return "", 0, "", false
	}
	rev, preview, updated = seg.sb.updateToolProgress(toolID, chunk, replace)
	return seg.msg.ID, rev, preview, updated
}

func (seg *runSegment) appendToolResult(ev store.ToolEvent) (msgID string, rev int64, stamped store.ToolEvent) {
	seg.mu.Lock()
	defer seg.mu.Unlock()
	if ev.ID == "" || !seg.toolUseIDs[ev.ID] {
		if !seg.hasProgress && seg.channel == store.ChannelPublic && seg.eng.store.LatestVisiblePublicSeq(seg.topicID) > seg.msg.Seq {
			seg.promoteIfEmptyLocked()
		}
	}
	seg.hasProgress = true
	if seg.channel == store.ChannelPublic {
		seg.eng.store.NotifyVisiblePublicSeq(seg.topicID, seg.msg.Seq)
	}
	seg.sb.closeThinking(ev.Timestamp)
	rev, stamped = seg.sb.appendToolEvent(ev)
	seg.sb.requestFlush()
	return seg.msg.ID, rev, stamped
}

func (seg *runSegment) closeThinking(now time.Time) {
	seg.mu.Lock()
	if seg.sb != nil {
		seg.sb.closeThinking(now)
	}
	seg.mu.Unlock()
}

func (seg *runSegment) resetActiveThinking() {
	seg.mu.Lock()
	if seg.sb != nil {
		seg.sb.resetActiveThinking()
	}
	seg.mu.Unlock()
}

func (seg *runSegment) markSegSep() {
	seg.mu.Lock()
	if seg.sb != nil {
		seg.sb.markSegSep()
	}
	seg.mu.Unlock()
}

func (seg *runSegment) clearWhitespaceOnlyContent() {
	seg.mu.Lock()
	if seg.sb != nil {
		seg.sb.clearWhitespaceOnlyContent()
	}
	seg.mu.Unlock()
}

func (seg *runSegment) setUsage(u *store.Usage) {
	if seg == nil || u == nil {
		return
	}
	cloned := cloneUsage(u)
	seg.mu.Lock()
	if seg.closed {
		seg.mu.Unlock()
		return
	}
	seg.msg.Usage = cloned
	if seg.sb != nil {
		seg.sb.setUsage(cloned)
	}
	msgID := seg.msg.ID
	topicID := seg.topicID
	seg.mu.Unlock()
	seg.eng.broker.Publish(topicID, SSEEvent{
		Type: "message_usage_updated",
		Data: map[string]any{"messageId": msgID, "usage": cloned},
	})
}

func (seg *runSegment) flush() {
	seg.mu.Lock()
	defer seg.mu.Unlock()
	if seg.closed || seg.sb == nil {
		return
	}
	content, thinking, tools, contentRev, thinkingRev, toolsRev := seg.sb.flushSnapshot(seg.lastFlushedContentRev, seg.lastFlushedThinkingRev, seg.lastFlushedToolsRev)
	updateContent := contentRev != seg.lastFlushedContentRev
	updateThinking := thinkingRev != seg.lastFlushedThinkingRev
	updateTools := toolsRev != seg.lastFlushedToolsRev
	if !updateContent && !updateThinking && !updateTools {
		return
	}
	if err := seg.eng.store.UpdateStreamingProgress(context.Background(), seg.msg.ID, content, thinking, tools, updateContent, updateThinking, updateTools); err == nil {
		seg.lastFlushedContentRev = contentRev
		seg.lastFlushedThinkingRev = thinkingRev
		seg.lastFlushedToolsRev = toolsRev
	}
}

func (seg *runSegment) flushSignal() <-chan struct{} {
	return seg.flushCh
}

func (seg *runSegment) finish() (msg store.Message, initialSeq int64, content, thinking string, tools []store.ToolEvent, hasProgress, didSplit bool, allMsgIDs []string) {
	seg.mu.Lock()
	defer seg.mu.Unlock()
	seg.closed = true
	content, thinking, tools, _ = seg.sb.snapshot()
	ids := append([]string(nil), seg.allMsgIDs...)
	return seg.msg, seg.initialSeq, content, thinking, tools, seg.hasProgress, seg.didSplit, ids
}
