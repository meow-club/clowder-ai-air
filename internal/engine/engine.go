package engine

import (
	"context"
	"errors"
	"fmt"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/i18n"
	"github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

const (
	MaxQueueDepth = 5
	MaxDMsPerTurn = 8
)

var (
	ErrQueueFull       = errors.New("agent queue is full")
	ErrDMQuotaReached  = errors.New("peer DM limit reached for this turn")
	errNotInActiveTurn = errors.New("当前成员不在运行回合中，无法登记交接")
)

type PostInput struct {
	TopicID     string             `json:"topicId"`
	SenderName  string             `json:"senderName,omitempty"`
	Content     string             `json:"content"`
	Attachments []store.Attachment `json:"attachments,omitempty"`
	Delivery    DeliveryMode       `json:"delivery,omitempty"` // auto (default) | queue | steer | interrupt
}

type PostResult struct {
	Message     store.Message       `json:"message"`
	Routing     RoutingDecision     `json:"routing"`
	Queued      bool                `json:"queued,omitempty"`
	QueuedEntry *store.QueueEntry   `json:"queuedEntry,omitempty"`
	Queue       *TopicQueueSnapshot `json:"queue,omitempty"`
}

type PeerDMInput struct {
	TopicID     string `json:"topicId"`
	FromTopicID string `json:"fromTopicId,omitempty"`
	FromAgentID string `json:"fromAgentId"`
	ToAgentID   string `json:"toAgentId"`
	Content     string `json:"content"`
}

type PeerDMResult struct {
	Message    store.Message  `json:"message"`
	OutMessage *store.Message `json:"outMessage,omitempty"`
	Delivered  string         `json:"delivered"` // steered | queued | woken
	ToAgentID  string         `json:"toAgentId"`
	CrossTopic bool           `json:"crossTopic,omitempty"`
}

type PingHumanInput struct {
	TopicID     string `json:"topicId"`
	FromAgentID string `json:"fromAgentId,omitempty"`
	Reason      string `json:"reason"`
}

type PingHumanResult struct {
	Topic  store.Topic `json:"topic"`
	Reason string      `json:"reason"`
}

type QueueHandoffInput struct {
	TopicID     string   `json:"topicId"`
	FromAgentID string   `json:"fromAgentId"`
	Targets     []string `json:"targets"`
	Goal        string   `json:"goal"`
	Effort      string   `json:"effort,omitempty"`
	ThenNotify  string   `json:"thenNotify,omitempty"`
	Title       string   `json:"title,omitempty"`
	Parallel    bool     `json:"parallel,omitempty"`
}

type QueueHandoffResult struct {
	FromAgentID string             `json:"fromAgentId"`
	Action      store.ActionIntent `json:"action"`
}

type TurnAccountBinding struct {
	AccountLabel string
	ExtraEnv     map[string]string
	StripEnv     []string
	ResetSession bool
	Cleanup      func()
}

type Engine struct {
	fastNotices sync.Map // [agent ID, CLI session ID]
	store       *store.Store
	runners     *runtime.Registry
	broker      *Broker

	cliMu      sync.RWMutex
	cliAPIURL  string
	cliBinPath string
	dataPath   string

	mu                     sync.Mutex
	slots                  map[slotKey]*agentSlot
	remoteSlots            map[slotKey][]*remoteSlot
	approvalHandlersMu     sync.RWMutex
	approvalHandlers       map[string]ApprovalActionHandler
	spawnUsed              map[string]int
	upstreams              []*upstreamBridge
	nextUpstreamID         int
	seenDelegates          map[string]struct{}
	draining               bool
	shuttingDown           bool
	resetPending           bool
	shutdownCh             chan struct{}
	plannedRestartActive   bool
	plannedRestartReason   string
	plannedRestartStagger  time.Duration
	topicHooksMu           sync.RWMutex
	topicHooks             []func(store.Topic)
	onSlotDrained          func(topicID, agentID, msgID string)
	onDelegate             func(topicID, speakerID, replyMsgID string)
	transientRetryDelays   []time.Duration
	endless                endlessTuning
	endlessTimers          map[string]endlessTimerEntry
	endlessCancelEpoch     map[string]uint64
	endlessTimerSeq        uint64
	pendingParallelFinals  map[string]int
	topicStopEpoch         map[string]uint64
	beforeRunHook          func(ctx context.Context, agent store.Agent) (TurnAccountBinding, error)
	onQuotaExhaustedHook   func(ctx context.Context, agent store.Agent) (TurnAccountBinding, bool)
	defaultEffortFn        func(ctx context.Context, adapter, model string) string
	agentReadinessFn       func(ctx context.Context, agents []store.Agent) []store.Agent
	fallbackInstructionsFn func(adapter string) string
	companionPromptFn      func(agentID, topicID string) string
	friendsPromptFn        func(loc i18n.Locale) string
	onAuthFailure          func(agent store.Agent, reason string)
	onTurnSuccess          func(agent store.Agent)
	turnRecorder           func(TurnRecord)
	wg                     sync.WaitGroup

	streamMu sync.RWMutex
	streams  map[string]*streamBuffer

	topicDrainMu    sync.Mutex
	topicDrainLocks map[string]*sync.Mutex

	autoArchiveMu sync.Mutex
}

func normalizeChannel(ch store.MessageChannel) store.MessageChannel {
	if ch == store.ChannelDM {
		return store.ChannelDM
	}
	return store.ChannelPublic
}

func formatDrainTimeout(d time.Duration) string {
	if d <= 0 {
		return "0s"
	}
	if d%time.Hour == 0 {
		return fmt.Sprintf("%dh", int(d/time.Hour))
	}
	if d%time.Minute == 0 {
		return fmt.Sprintf("%dm", int(d/time.Minute))
	}
	return d.String()
}

// SetBeforeRunHook registers an optional callback invoked right before launching an agent turn
// (used by the multi-account manager for per-member isolated accounts, opt-in auto-switch,
// and account provenance tracking).
func (e *Engine) SetBeforeRunHook(fn func(ctx context.Context, agent store.Agent) (TurnAccountBinding, error)) {
	e.mu.Lock()
	e.beforeRunHook = fn
	e.mu.Unlock()
}

// SetOnQuotaExhaustedHook registers an optional reactive failover callback invoked when
// a turn hits ErrorKindQuotaExhausted, allowing auto-switch to rotate to a healthy backup account.
func (e *Engine) SetOnQuotaExhaustedHook(fn func(ctx context.Context, agent store.Agent) (TurnAccountBinding, bool)) {
	e.mu.Lock()
	e.onQuotaExhaustedHook = fn
	e.mu.Unlock()
}

// SetDefaultEffortLookup registers an optional callback that resolves the CLI's
// default reasoning effort for (adapter, model) when clearing a sticky topic override.
func (e *Engine) SetDefaultEffortLookup(fn func(ctx context.Context, adapter, model string) string) {
	e.mu.Lock()
	e.defaultEffortFn = fn
	e.mu.Unlock()
}

// SetAgentReadinessResolver registers an optional hook that annotates resolved agents
// with runtime readiness (`RuntimeUnavailable` / `RuntimeUnavailableReason`).
func (e *Engine) SetAgentReadinessResolver(fn func(ctx context.Context, agents []store.Agent) []store.Agent) {
	e.mu.Lock()
	e.agentReadinessFn = fn
	e.mu.Unlock()
}

// SetFallbackInstructionsResolver registers an optional callback that returns active
// library instructions for an adapter when the library has not synced into that CLI's
// native global instructions file.
func (e *Engine) SetFallbackInstructionsResolver(fn func(adapter string) string) {
	e.mu.Lock()
	e.fallbackInstructionsFn = fn
	e.mu.Unlock()
}

// SetCompanionPromptResolver registers an optional callback that returns living user
// memories visible to agentID (plus open loops/CLI hints in the main-cat daily topic).
func (e *Engine) SetCompanionPromptResolver(fn func(agentID, topicID string) string) {
	e.mu.Lock()
	e.companionPromptFn = fn
	e.mu.Unlock()
}

func (e *Engine) resolvedLocale(ctx context.Context) i18n.Locale {
	if e.store == nil {
		return i18n.LocaleZhCN
	}
	if ctx == nil {
		ctx = context.Background()
	}
	return e.store.GetResolvedLocale(ctx)
}

// BuildCLISubprocessEnv constructs the standard CLOWDER_* environment variables for
// invoking local CLI subcommands on behalf of (topicID, agentID).
func (e *Engine) BuildCLISubprocessEnv(topicID, agentID string) map[string]string {
	apiURL, binPath, dataPath := e.getCLIEnv()
	if apiURL == "" {
		return nil
	}
	if binPath == "" {
		binPath = "clowder"
	}
	return map[string]string{
		"CLOWDER_API_URL":   apiURL,
		"CLOWDER_TOPIC_ID":  topicID,
		"CLOWDER_AGENT_ID":  agentID,
		"CLOWDER_BIN":       binPath,
		"CLOWDER_DATA_PATH": dataPath,
		"CLOWDER_LOCALE":    string(e.resolvedLocale(context.Background())),
	}
}

// ResolveTurnAccountBinding invokes the registered beforeRunHook if present so background
// organizer turns honor the same per-member account isolation as normal turns.
func (e *Engine) ResolveTurnAccountBinding(ctx context.Context, agent store.Agent) (*TurnAccountBinding, error) {
	e.mu.Lock()
	hook := e.beforeRunHook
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

// SetAuthFailureObserver registers an optional callback notified when a turn fails with ErrorKindAuth.
func (e *Engine) SetAuthFailureObserver(fn func(agent store.Agent, reason string)) {
	e.mu.Lock()
	e.onAuthFailure = fn
	e.mu.Unlock()
}

// SetTurnSuccessObserver registers an optional callback notified when a turn completes cleanly.
func (e *Engine) SetTurnSuccessObserver(fn func(agent store.Agent)) {
	e.mu.Lock()
	e.onTurnSuccess = fn
	e.mu.Unlock()
}

func (e *Engine) listResolvedAgents(ctx context.Context) ([]store.Agent, error) {
	agents, err := e.store.ListResolvedAgents(ctx)
	if err != nil {
		return nil, err
	}
	e.mu.Lock()
	fn := e.agentReadinessFn
	e.mu.Unlock()
	if fn != nil {
		return fn(ctx, agents), nil
	}
	return agents, nil
}

func (e *Engine) getResolvedAgent(ctx context.Context, id string) (store.Agent, error) {
	ag, err := e.store.GetResolvedAgent(ctx, id)
	if err != nil {
		return store.Agent{}, err
	}
	e.mu.Lock()
	fn := e.agentReadinessFn
	e.mu.Unlock()
	if fn != nil {
		if evaluated := fn(ctx, []store.Agent{ag}); len(evaluated) == 1 {
			return evaluated[0], nil
		}
	}
	return ag, nil
}

func (e *Engine) notifyAuthFailure(agent store.Agent, reason string) {
	e.mu.Lock()
	fn := e.onAuthFailure
	e.mu.Unlock()
	if fn != nil {
		fn(agent, reason)
	}
}

func (e *Engine) notifyTurnSuccess(agent store.Agent) {
	e.mu.Lock()
	fn := e.onTurnSuccess
	e.mu.Unlock()
	if fn != nil {
		fn(agent)
	}
}

func (e *Engine) resolveTurnEffort(ctx context.Context, tp store.Topic, agent store.Agent, cliSessID, lastEffort, turnOverride string) (runEffort, recordedLastEffort, effectiveEffort, effortSource string) {
	if ov := strings.TrimSpace(turnOverride); ov != "" {
		return ov, ov, ov, "turn"
	}
	if ov := strings.TrimSpace(tp.AgentEfforts[agent.ID]); ov != "" {
		return ov, ov, ov, "topic"
	}
	if global := strings.TrimSpace(agent.ReasoningEffort); global != "" {
		return global, global, global, "agent"
	}
	e.mu.Lock()
	lookup := e.defaultEffortFn
	e.mu.Unlock()
	var def string
	if lookup != nil {
		def = strings.TrimSpace(lookup(ctx, agent.Adapter, agent.Model))
	}
	if cliSessID != "" && strings.TrimSpace(lastEffort) != "" && strings.EqualFold(strings.TrimSpace(agent.Adapter), "codex") && def != "" {
		return def, "", def, "default"
	}
	if def != "" {
		return "", "", def, "default"
	}
	return "", "", "", ""
}

func New(st *store.Store, runners *runtime.Registry) *Engine {
	return &Engine{
		store:                 st,
		runners:               runners,
		broker:                NewBroker(),
		slots:                 map[slotKey]*agentSlot{},
		remoteSlots:           map[slotKey][]*remoteSlot{},
		seenDelegates:         map[string]struct{}{},
		shutdownCh:            make(chan struct{}),
		plannedRestartStagger: defaultPlannedRestartStagger,
		transientRetryDelays:  append([]time.Duration(nil), defaultTransientRetryDelays...),
		endless:               defaultEndlessTuning(),
		endlessTimers:         map[string]endlessTimerEntry{},
		endlessCancelEpoch:    map[string]uint64{},
		pendingParallelFinals: map[string]int{},
		topicStopEpoch:        map[string]uint64{},
		streams:               map[string]*streamBuffer{},
		topicDrainLocks:       map[string]*sync.Mutex{},
	}
}

// SetTransientRetryDelays overrides the bounded backoff schedule for retryable
// upstream/transport errors (primarily for deterministic tests). Passing nil or
// an empty slice disables automatic transient retries.
func (e *Engine) SetTransientRetryDelays(delays []time.Duration) {
	e.mu.Lock()
	e.transientRetryDelays = append([]time.Duration(nil), delays...)
	e.mu.Unlock()
}

func (e *Engine) getTransientRetryDelays() []time.Duration {
	e.mu.Lock()
	out := append([]time.Duration(nil), e.transientRetryDelays...)
	e.mu.Unlock()
	return out
}

func (e *Engine) Broker() *Broker {
	return e.broker
}

// SetCLIEnv configures the local CLI and its instance across project directories.
func (e *Engine) SetCLIEnv(apiURL, binPath, dataPath string) {
	e.cliMu.Lock()
	e.cliAPIURL = strings.TrimRight(strings.TrimSpace(apiURL), "/")
	e.cliBinPath = strings.TrimSpace(binPath)
	e.dataPath = dataPath
	e.cliMu.Unlock()
}

func (e *Engine) getCLIEnv() (apiURL, binPath, dataPath string) {
	e.cliMu.RLock()
	apiURL, binPath, dataPath = e.cliAPIURL, e.cliBinPath, e.dataPath
	e.cliMu.RUnlock()
	return apiURL, binPath, dataPath
}

// DataPath returns the configured instance database path for this engine.
func (e *Engine) DataPath() string {
	_, _, dataPath := e.getCLIEnv()
	return dataPath
}

func (e *Engine) Wait() {
	e.wg.Wait()
}

// WaitContext waits for all in-flight engine goroutines to exit or until ctx expires.
func (e *Engine) WaitContext(ctx context.Context) error {
	if ctx == nil {
		e.wg.Wait()
		return nil
	}
	done := make(chan struct{})
	go func() {
		e.wg.Wait()
		close(done)
	}()
	select {
	case <-done:
		return nil
	case <-ctx.Done():
		return ctx.Err()
	}
}

// CancelAll stops all running local agent slots, clears pending queues, and cancels
// pending endless-mode cooldown timers without altering persisted topic endless settings
// (so RecoverEndlessTopics can resume them after restart).
func (e *Engine) CancelAll() {
	e.cancelAllWithReason(false, "")
}

// CancelAllForPlannedRestart stops all running local agent slots during a planned
// update/restart, recording an explicit planned-restart interruption reason on active
// turns instead of a generic cancellation.
func (e *Engine) CancelAllForPlannedRestart(reason string) {
	e.cancelAllWithReason(true, reason)
}

func (e *Engine) cancelAllWithReason(planned bool, _ string) {
	var msgReason string
	e.mu.Lock()
	isPlanned := planned || e.plannedRestartActive
	e.mu.Unlock()
	if isPlanned {
		msgReason = plannedRestartCancelMessage(e.resolvedLocale(context.Background()))
	}

	e.mu.Lock()
	if !e.shuttingDown {
		e.shuttingDown = true
		if e.shutdownCh != nil {
			close(e.shutdownCh)
		}
	}
	if planned {
		e.plannedRestartActive = true
	}
	for _, s := range e.slots {
		for _, pending := range s.queue {
			e.finishLocked(pending, store.StatusInterrupted, false)
		}
		s.queue = nil
		if isPlanned && s.cancelReason == "" {
			s.cancelReason = msgReason
		}
		if s.active != nil {
			s.active()
		}
	}
	for topicID, entry := range e.endlessTimers {
		e.endlessCancelEpoch[topicID]++
		if entry.cancel != nil {
			entry.cancel()
		}
		delete(e.endlessTimers, topicID)
	}
	e.mu.Unlock()
}

func (e *Engine) ActiveAgents(topicID string) []string {
	e.mu.Lock()
	defer e.mu.Unlock()
	seen := map[string]struct{}{}
	for k, s := range e.slots {
		if k.topicID == topicID && s.busy {
			seen[k.agentID] = struct{}{}
		}
	}
	for k, list := range e.remoteSlots {
		if k.topicID == topicID && len(list) > 0 {
			seen[k.agentID] = struct{}{}
		}
	}
	out := make([]string, 0, len(seen))
	for id := range seen {
		out = append(out, id)
	}
	sort.Strings(out)
	return out
}

// ActiveAgentsByTopic returns a snapshot of currently busy agent IDs grouped by topic ID.
func (e *Engine) ActiveAgentsByTopic() map[string][]string {
	e.mu.Lock()
	defer e.mu.Unlock()
	byTopic := map[string]map[string]struct{}{}
	add := func(topicID, agentID string) {
		set, ok := byTopic[topicID]
		if !ok {
			set = map[string]struct{}{}
			byTopic[topicID] = set
		}
		set[agentID] = struct{}{}
	}
	for k, s := range e.slots {
		if s.busy {
			add(k.topicID, k.agentID)
		}
	}
	for k, list := range e.remoteSlots {
		if len(list) > 0 {
			add(k.topicID, k.agentID)
		}
	}
	out := make(map[string][]string, len(byTopic))
	for topicID, set := range byTopic {
		ids := make([]string, 0, len(set))
		for id := range set {
			ids = append(ids, id)
		}
		sort.Strings(ids)
		out[topicID] = ids
	}
	return out
}

// ActiveAgentState exposes pure in-memory runtime telemetry for one active agent slot.
// Reading this snapshot never mutates LastEventAt.
type ActiveAgentState struct {
	AgentID     string     `json:"agentId"`
	MessageID   string     `json:"messageId,omitempty"`
	Activity    string     `json:"activity,omitempty"`
	StartedAt   time.Time  `json:"startedAt"`
	LastEventAt *time.Time `json:"lastEventAt,omitempty"`
}

// ActiveAgentStates returns a read-only snapshot of active in-memory agent slots for topicID.
func (e *Engine) ActiveAgentStates(topicID string) map[string]ActiveAgentState {
	e.mu.Lock()
	defer e.mu.Unlock()
	out := map[string]ActiveAgentState{}
	for k, s := range e.slots {
		if k.topicID != topicID || !s.busy {
			continue
		}
		st := ActiveAgentState{
			AgentID:   k.agentID,
			MessageID: s.activeMsgID,
			Activity:  s.lastActivity,
			StartedAt: s.startedAt,
		}
		if !s.lastEventAt.IsZero() {
			ts := s.lastEventAt
			st.LastEventAt = &ts
		}
		out[k.agentID] = st
	}
	return out
}

func (e *Engine) ArchiveTopic(ctx context.Context, topicID string) (store.Topic, error) {
	if _, err := e.store.GetTopic(ctx, topicID); err != nil {
		return store.Topic{}, err
	}
	e.cancelSlots(topicID, "")
	_, _, _ = e.store.ClearTopicQueue(ctx, topicID)
	_, _ = e.store.SetTopicQueuePaused(ctx, topicID, false, "")
	e.publishQueueUpdated(topicID)
	e.CancelEndlessTimer(topicID)
	tp, err := e.store.MarkTopicRead(ctx, topicID, 0)
	if err != nil {
		return store.Topic{}, err
	}
	now := time.Now().UTC()
	tp.Archived = true
	tp.ArchivedAt = &now
	tp.Pinned = false
	tp.EndlessMode = false
	tp.NeedsReplyNote = ""
	tp.Status = store.TopicIdle
	tp.StatusNote = ""
	updated, err := e.store.UpdateTopic(ctx, tp)
	if err != nil {
		return store.Topic{}, err
	}
	e.publishTopicUpdated(updated)
	return updated, nil
}

// UnarchiveTopic restores an archived topic back to the active sidebar list.
func (e *Engine) UnarchiveTopic(ctx context.Context, topicID string) (store.Topic, error) {
	tp, err := e.store.GetTopic(ctx, topicID)
	if err != nil {
		return store.Topic{}, err
	}
	tp.Archived = false
	tp.ArchivedAt = nil
	updated, err := e.store.UpdateTopic(ctx, tp)
	if err != nil {
		return store.Topic{}, err
	}
	e.publishTopicUpdated(updated)
	return updated, nil
}

func (e *Engine) AddTopicUpdatedHook(fn func(store.Topic)) {
	if fn == nil {
		return
	}
	e.topicHooksMu.Lock()
	e.topicHooks = append(e.topicHooks, fn)
	e.topicHooksMu.Unlock()
}

func (e *Engine) publishTopicUpdated(tp store.Topic) {
	tp.ActiveAgentIDs = e.ActiveAgents(tp.ID)
	ev := SSEEvent{Type: "topic_updated", Data: tp}
	e.broker.Publish(tp.ID, ev)
	e.broker.Publish(GlobalTopicKey, ev)

	e.topicHooksMu.RLock()
	hooks := make([]func(store.Topic), len(e.topicHooks))
	copy(hooks, e.topicHooks)
	e.topicHooksMu.RUnlock()
	for _, fn := range hooks {
		go fn(tp)
	}
}

func (e *Engine) publishSystemNotice(topicID, text string) {
	msg, err := e.store.CreateMessage(context.Background(), store.Message{
		TopicID:    topicID,
		SenderType: store.SenderSystem,
		Content:    text,
		Status:     store.StatusComplete,
	})
	if err != nil {
		return
	}
	e.broker.Publish(topicID, SSEEvent{Type: "message_created", Data: msg})
}
