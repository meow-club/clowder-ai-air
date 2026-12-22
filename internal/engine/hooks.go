package engine

import (
	"context"
	"strings"

	"github.com/meow-club/clowder-ai-air/internal/i18n"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

// promptHooks groups optional cross-module L0 prompt context resolvers registered by
// the composition root (library fallback instructions, companion memory, cat friends).
type promptHooks struct {
	fallbackInstructions func(adapter string) string
	companionPrompt      func(agentID, topicID string) string
	friendsPrompt        func(loc i18n.Locale) string
	friendShareNote      func(deviceID string) string
}

// turnHooks groups optional runtime, account-binding, and turn-lifecycle observers
// registered by the composition root.
type turnHooks struct {
	beforeRun        func(ctx context.Context, agent store.Agent) (TurnAccountBinding, error)
	onQuotaExhausted func(ctx context.Context, agent store.Agent) (TurnAccountBinding, bool)
	defaultEffort    func(ctx context.Context, adapter, model string) string
	agentReadiness   func(ctx context.Context, agents []store.Agent) []store.Agent
	onAuthFailure    func(agent store.Agent, reason string)
	onTurnSuccess    func(agent store.Agent)
	publicCompleted  func(string)
	turnRecorder     func(TurnRecord)
}

// SetBeforeRunHook registers an optional callback invoked right before launching an agent turn
// (used by the multi-account manager for per-member isolated accounts, opt-in auto-switch,
// and account provenance tracking).
func (e *Engine) SetBeforeRunHook(fn func(ctx context.Context, agent store.Agent) (TurnAccountBinding, error)) {
	e.mu.Lock()
	e.turns.beforeRun = fn
	e.mu.Unlock()
}

// SetOnQuotaExhaustedHook registers an optional reactive failover callback invoked when
// a turn hits ErrorKindQuotaExhausted, allowing auto-switch to rotate to a healthy backup account.
func (e *Engine) SetOnQuotaExhaustedHook(fn func(ctx context.Context, agent store.Agent) (TurnAccountBinding, bool)) {
	e.mu.Lock()
	e.turns.onQuotaExhausted = fn
	e.mu.Unlock()
}

// SetDefaultEffortLookup registers an optional callback that resolves the CLI's
// default reasoning effort for (adapter, model) when clearing a sticky topic override.
func (e *Engine) SetDefaultEffortLookup(fn func(ctx context.Context, adapter, model string) string) {
	e.mu.Lock()
	e.turns.defaultEffort = fn
	e.mu.Unlock()
}

// SetAgentReadinessResolver registers an optional hook that annotates resolved agents
// with runtime readiness (`RuntimeUnavailable` / `RuntimeUnavailableReason`).
func (e *Engine) SetAgentReadinessResolver(fn func(ctx context.Context, agents []store.Agent) []store.Agent) {
	e.mu.Lock()
	e.turns.agentReadiness = fn
	e.mu.Unlock()
}

// SetFallbackInstructionsResolver registers an optional callback that returns active
// library instructions for an adapter when the library has not synced into that CLI's
// native global instructions file.
func (e *Engine) SetFallbackInstructionsResolver(fn func(adapter string) string) {
	e.mu.Lock()
	e.prompts.fallbackInstructions = fn
	e.mu.Unlock()
}

// SetCompanionPromptResolver registers an optional callback that returns living user
// memories visible to agentID (plus open loops/CLI hints in the main-cat daily topic).
func (e *Engine) SetCompanionPromptResolver(fn func(agentID, topicID string) string) {
	e.mu.Lock()
	e.prompts.companionPrompt = fn
	e.mu.Unlock()
}

// SetFriendsPromptResolver registers an optional callback that returns a compact cat-friends CLI
// hint block for the L0 system prompt (empty string when no friends are configured).
func (e *Engine) SetFriendsPromptResolver(fn func(loc i18n.Locale) string) {
	e.mu.Lock()
	e.prompts.friendsPrompt = fn
	e.mu.Unlock()
}

// SetFriendShareNoteResolver registers an optional callback returning the owner's
// sharing-scope note for a friend device ID (injected outside <friend_message>).
func (e *Engine) SetFriendShareNoteResolver(fn func(deviceID string) string) {
	e.mu.Lock()
	e.prompts.friendShareNote = fn
	e.mu.Unlock()
}

func (e *Engine) friendShareNoteFor(deviceID string) string {
	e.mu.Lock()
	fn := e.prompts.friendShareNote
	e.mu.Unlock()
	if fn == nil {
		return ""
	}
	return strings.TrimSpace(fn(strings.TrimSpace(deviceID)))
}

// SetAuthFailureObserver registers an optional callback notified when a turn fails with ErrorKindAuth.
func (e *Engine) SetAuthFailureObserver(fn func(agent store.Agent, reason string)) {
	e.mu.Lock()
	e.turns.onAuthFailure = fn
	e.mu.Unlock()
}

// SetTurnSuccessObserver registers an optional callback notified when a turn completes cleanly.
func (e *Engine) SetTurnSuccessObserver(fn func(agent store.Agent)) {
	e.mu.Lock()
	e.turns.onTurnSuccess = fn
	e.mu.Unlock()
}

// SetPublicTurnCompletedObserver registers a lightweight, independent public success hook.
func (e *Engine) SetPublicTurnCompletedObserver(fn func(string)) {
	e.mu.Lock()
	e.turns.publicCompleted = fn
	e.mu.Unlock()
}

func (e *Engine) notifyPublicCompleted(id string) {
	e.mu.Lock()
	fn := e.turns.publicCompleted
	e.mu.Unlock()
	if fn != nil {
		fn(id)
	}
}

// SetTurnRecorder registers a non-blocking callback invoked after each completed public turn.
func (e *Engine) SetTurnRecorder(fn func(TurnRecord)) {
	e.mu.Lock()
	e.turns.turnRecorder = fn
	e.mu.Unlock()
}

func (e *Engine) snapshotPromptHooks() promptHooks {
	e.mu.Lock()
	p := e.prompts
	e.mu.Unlock()
	return p
}

// ResolveTurnAccountBinding invokes the registered beforeRun hook if present so background
// organizer turns honor the same per-member account isolation as normal turns.
func (e *Engine) ResolveTurnAccountBinding(ctx context.Context, agent store.Agent) (*TurnAccountBinding, error) {
	e.mu.Lock()
	hook := e.turns.beforeRun
	e.mu.Unlock()
	if hook == nil {
		return nil, nil
	}
	b, err := hook(ctx, agent)
	if err != nil {
		return nil, err
	}
	return &b, nil
}

// EvaluateAgentsReadiness annotates agents using the registered readiness resolver hook.
func (e *Engine) EvaluateAgentsReadiness(ctx context.Context, agents []store.Agent) []store.Agent {
	if e == nil || len(agents) == 0 {
		return agents
	}
	e.mu.Lock()
	fn := e.turns.agentReadiness
	e.mu.Unlock()
	if fn == nil {
		return agents
	}
	return fn(ctx, agents)
}

// ReportAuthFailure notifies the registered auth-failure observer so background subsystems
// (such as companion auto-organize) mark an agent unavailable immediately on confirmed auth errors.
func (e *Engine) ReportAuthFailure(agent store.Agent, reason string) {
	if e == nil {
		return
	}
	e.notifyAuthFailure(agent, reason)
}

// ReportTurnSuccess notifies the registered turn-success observer to clear stale auth failure state.
func (e *Engine) ReportTurnSuccess(agent store.Agent) {
	if e == nil {
		return
	}
	e.notifyTurnSuccess(agent)
}

func (e *Engine) notifyAuthFailure(agent store.Agent, reason string) {
	e.mu.Lock()
	fn := e.turns.onAuthFailure
	e.mu.Unlock()
	if fn != nil {
		fn(agent, reason)
	}
}

func (e *Engine) notifyTurnSuccess(agent store.Agent) {
	e.mu.Lock()
	fn := e.turns.onTurnSuccess
	e.mu.Unlock()
	if fn != nil {
		fn(agent)
	}
}

func (e *Engine) notifyTurnRecord(rec TurnRecord) {
	e.mu.Lock()
	fn := e.turns.turnRecorder
	e.mu.Unlock()
	if fn != nil {
		fn(rec)
	}
}
