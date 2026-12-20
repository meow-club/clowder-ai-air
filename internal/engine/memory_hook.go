package engine

// TurnRecord captures a completed public agent turn for external observers (e.g. long-term memory).
type TurnRecord struct {
	Kind          string
	TopicID       string
	AgentID       string
	Project       string
	Channel       string
	MessageID     string
	UserText      string
	AssistantText string
}

// SetTurnRecorder registers a non-blocking callback invoked after each completed public turn.
func (e *Engine) SetTurnRecorder(fn func(TurnRecord)) {
	e.mu.Lock()
	e.turnRecorder = fn
	e.mu.Unlock()
}

func (e *Engine) notifyTurnRecord(rec TurnRecord) {
	e.mu.Lock()
	fn := e.turnRecorder
	e.mu.Unlock()
	if fn != nil {
		fn(rec)
	}
}
