package engine

import (
	"context"
	"errors"
	"fmt"
	"os"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/applog"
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

type slotKey struct {
	topicID string
	agentID string
}

type queuedTask struct {
	topicID             string
	agentID             string
	trigger             store.Message
	critique            bool
	handoffGoal         string
	effortOverride      string
	parallel            *parallelGroup
	returnToAgentID     string
	routingNote         string
	hopDepth            int
	replyChannel        store.MessageChannel
	replyToAgentID      string
	replyToTopicID      string
	replyToTopicTitle   string
	endlessRound        int
	endlessFreshSession bool
	prioritize          bool
	done                chan store.MessageStatus
}

type parallelGroup struct {
	topicID, thenNotify               string
	hopDepth                          int
	targets                           []string
	outcomes                          map[string]store.MessageStatus
	stopEpoch                         uint64
	suppressReturn, voided, finalized bool
}

func (e *Engine) finishLocked(t queuedTask, status store.MessageStatus, suppress bool) {
	if g := t.parallel; g != nil && !g.voided && !g.finalized {
		g.suppressReturn = g.suppressReturn || suppress
		g.outcomes[t.agentID] = status
		e.finalizeParallelLocked(g)
	}
	if t.done == nil {
		return
	}
	select {
	case t.done <- status:
	default:
	}
}

func formatParallelSummary(targets []string, statuses []store.MessageStatus) string {
	parts := make([]string, 0, len(targets))
	for i, id := range targets {
		label := "失败"
		if i < len(statuses) {
			switch statuses[i] {
			case store.StatusComplete:
				label = "成功"
			case store.StatusInterrupted:
				label = "取消"
			}
		}
		parts = append(parts, "@"+id+" "+label)
	}
	return "并行结果：" + strings.Join(parts, "；")
}

type agentSlot struct {
	queue            []queuedTask
	active           context.CancelFunc
	handle           runtime.RunHandle
	handleReady      chan struct{}
	activeChannel    store.MessageChannel
	activeMsgID      string
	activeSeg        *runSegment
	activeParallel   *parallelGroup
	activeReturnTo   string
	dmSentTargets    map[slotKey]bool
	pingReason       string
	pendingAction    *store.ActionIntent
	proposedApproval bool
	cancelReason     string
	cancelTopicNote  string
	startedAt        time.Time
	lastEventAt      time.Time
	lastActivity     string
	recentTools      []string
	recentPaths      []string
	liveTail         string
	hopDepth         int
	busy             bool
}

// Engine is the single orchestrator for ADR 003 (explicit actions + deterministic local fallback),
// per-(topic, agent) slot scheduling, mid-turn Steer & peer DM delivery,
// 4-state topic transitions, and SSE broadcast.
// TurnAccountBinding describes the account credentials and provenance resolved for one agent turn.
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
	memoryCh               chan<- memoryEvent
	wg                     sync.WaitGroup

	streamMu sync.RWMutex
	streams  map[string]*streamBuffer

	topicDrainMu    sync.Mutex
	topicDrainLocks map[string]*sync.Mutex

	autoArchiveMu sync.Mutex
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
		return i18n.HostLocale()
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
func (e *Engine) ResolveTurnAccountBinding(ctx context.Context, agent store.Agent) *TurnAccountBinding {
	e.mu.Lock()
	hook := e.beforeRunHook
	e.mu.Unlock()
	if hook == nil {
		return nil
	}
	b, err := hook(ctx, agent)
	if err != nil {
		return nil
	}
	return &b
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

func (e *Engine) isAgentActive(topicID, agentID string) bool {
	e.mu.Lock()
	defer e.mu.Unlock()
	key := slotKey{topicID: topicID, agentID: agentID}
	if s := e.slots[key]; s != nil && s.busy {
		return true
	}
	return len(e.remoteSlots[key]) > 0
}

type steerContext struct {
	senderName string
	preview    string
}

func summarizeSteerPreview(content string, attachments []store.Attachment) string {
	collapsed := strings.Join(strings.Fields(strings.TrimSpace(content)), " ")
	if collapsed != "" {
		runes := []rune(collapsed)
		if len(runes) > 84 {
			return string(runes[:83]) + "…"
		}
		return collapsed
	}
	if len(attachments) > 0 {
		return fmt.Sprintf("[%d 个附件]", len(attachments))
	}
	return ""
}

// trySteerActive attempts a live mid-turn Steer() on an active agent run (local or
// draining remotely in a predecessor instance) without holding e.mu across I/O.
// On success, it marks ONLY the steered message ID as seen so concurrent peer messages are never skipped.
func (e *Engine) trySteerActive(topicID, agentID, steerText, seenMsgID string, steerMeta *steerContext, attachments ...runtime.Attachment) (bool, error) {
	if e.hasRemoteSlot(topicID, agentID) {
		return e.trySteerRemote(topicID, agentID, steerText, seenMsgID, steerMeta, attachments...)
	}
	return e.trySteerLocal(topicID, agentID, steerText, seenMsgID, steerMeta, attachments...)
}

func (e *Engine) trySteerLocal(topicID, agentID, steerText, seenMsgID string, steerMeta *steerContext, attachments ...runtime.Attachment) (bool, error) {
	key := slotKey{topicID: topicID, agentID: agentID}
	e.mu.Lock()
	if e.shuttingDown {
		e.mu.Unlock()
		return false, errors.New("engine is shutting down")
	}
	s := e.slots[key]
	var h runtime.RunHandle
	var seg *runSegment
	var readyCh <-chan struct{}
	if s != nil && s.busy {
		h = s.handle
		seg = s.activeSeg
		readyCh = s.handleReady
	}
	e.mu.Unlock()

	if h == nil && readyCh != nil {
		waitTimer := time.NewTimer(3 * time.Second)
		select {
		case <-readyCh:
			waitTimer.Stop()
			e.mu.Lock()
			if s := e.slots[key]; s != nil && s.busy {
				h = s.handle
				seg = s.activeSeg
			}
			e.mu.Unlock()
		case <-waitTimer.C:
		}
	}

	if h == nil {
		return false, runtime.ErrSteerClosed
	}

	var steerTok uint64
	if steerMeta != nil && seg != nil {
		steerTok = seg.beginSteer(seenMsgID)
	}
	steerCtx, cancel := context.WithTimeout(context.Background(), 6*time.Second)
	defer cancel()
	if err := h.Steer(steerCtx, steerText, attachments...); err != nil {
		if steerTok != 0 {
			seg.cancelSteer(steerTok)
		}
		if errors.Is(err, runtime.ErrSteerUnsupported) {
			applog.Debug("engine", "steer.unsupported", "topic", applog.ShortID(topicID), "agent", agentID)
		} else {
			applog.Warn("engine", "steer.fail", "topic", applog.ShortID(topicID), "agent", agentID, "err", err)
		}
		return false, err
	}
	applog.Info("engine", "steer.sent", "topic", applog.ShortID(topicID), "agent", agentID)
	if strings.TrimSpace(seenMsgID) != "" {
		_ = e.store.MarkMessagesSeen(context.Background(), topicID, agentID, []string{seenMsgID})
	}
	if steerMeta != nil && seg != nil {
		seg.commitSteer(steerTok, seenMsgID)
	}
	return true, nil
}

func (e *Engine) commitSteerSegment(topicID, agentID, msgID string) {
	if strings.TrimSpace(msgID) == "" {
		return
	}
	e.mu.Lock()
	var seg *runSegment
	if s := e.slots[slotKey{topicID: topicID, agentID: agentID}]; s != nil && s.busy {
		seg = s.activeSeg
	}
	e.mu.Unlock()
	seg.commitSteer(0, msgID)
}

func toRuntimeAttachments(atts []store.Attachment) []runtime.Attachment {
	if len(atts) == 0 {
		return nil
	}
	out := make([]runtime.Attachment, 0, len(atts))
	for _, a := range atts {
		out = append(out, runtime.Attachment{
			Name:     a.Name,
			MimeType: a.MimeType,
			Size:     a.Size,
			Path:     a.Path,
			IsImage:  a.IsImage,
			IsText:   a.IsText,
			Lines:    a.Lines,
		})
	}
	return out
}

func (e *Engine) PreviewRouting(ctx context.Context, topicID, content string) (RoutingDecision, error) {
	tp, err := e.store.GetTopic(ctx, topicID)
	if err != nil {
		return RoutingDecision{}, err
	}
	agents, err := e.listResolvedAgents(ctx)
	if err != nil {
		return RoutingDecision{}, err
	}
	history, err := e.store.ListMessages(ctx, topicID, 0)
	if err != nil {
		return RoutingDecision{}, err
	}
	if blocked := findUnavailableMentions(content, agents); len(blocked) > 0 {
		return RoutingDecision{}, unavailableMentionError(blocked)
	}
	active := e.ActiveAgents(topicID)
	activeSet := map[string]bool{}
	for _, id := range active {
		activeSet[id] = true
	}

	dec := ResolveExplicitOrFallback(content, tp, agents, history, true)
	if !dec.Explicit && len(active) > 0 {
		dec.TargetAgentIDs = active
		dec.Mode = ModeIdeate
		dec.Layer = "layer1_steer"
		dec.Reason = "将实时插话给正在干活的成员"
	}
	for _, id := range dec.TargetAgentIDs {
		if activeSet[id] {
			dec.SteeredAgentIDs = append(dec.SteeredAgentIDs, id)
		}
	}
	return dec, nil
}

func (e *Engine) PostUserMessage(ctx context.Context, in PostInput) (PostResult, error) {
	content := strings.TrimSpace(in.Content)
	if content == "" && len(in.Attachments) == 0 {
		return PostResult{}, errors.New("message content cannot be empty")
	}

	tp, err := e.store.GetTopic(ctx, in.TopicID)
	if err != nil {
		return PostResult{}, err
	}
	agents, err := e.listResolvedAgents(ctx)
	if err != nil {
		return PostResult{}, err
	}
	history, err := e.store.ListMessages(ctx, in.TopicID, 0)
	if err != nil {
		return PostResult{}, err
	}
	if blocked := findUnavailableMentions(content, agents); len(blocked) > 0 {
		return PostResult{}, unavailableMentionError(blocked)
	}

	delivery := normalizeDeliveryMode(in.Delivery)

	// Layer 1: explicit @mention, implicit targeting of active agent(s), or local fallback.
	active := e.ActiveAgents(in.TopicID)
	routing := ResolveExplicitOrFallback(content, tp, agents, history, true)
	if !routing.Explicit && len(active) > 0 {
		reason := "实时插话给正在干活的成员"
		layer := "layer1_steer"
		if delivery == DeliveryQueue {
			reason = "排入待发队列，不打断当前回合"
			layer = "layer1_queue"
		} else if delivery == DeliveryInterrupt {
			reason = "打断当前回合并立刻执行"
			layer = "layer1_interrupt"
		}
		routing = RoutingDecision{
			TargetAgentIDs: active,
			Mode:           ModeIdeate,
			Critique:       hasTag(content, "critique"),
			Explicit:       false,
			Layer:          layer,
			Reason:         reason,
		}
	}

	// Explicit queue delivery: keep message deferred in SQLite queue_entries whenever the
	// queue is paused, any target is currently busy, or an earlier queued item already
	// blocks any target. This keeps the chat timeline clean (no seq inversion / zero ghost
	// messages on recall) until the first target actually starts running.
	if delivery == DeliveryQueue && len(routing.TargetAgentIDs) > 0 {
		qs, qErr := e.store.GetTopicQueueState(ctx, in.TopicID)
		shouldDefer := false
		if qErr == nil && qs.Paused {
			shouldDefer = true
		}
		if !shouldDefer {
			for _, id := range routing.TargetAgentIDs {
				if e.isAgentActive(in.TopicID, id) {
					shouldDefer = true
					break
				}
			}
		}
		if !shouldDefer && qErr == nil && len(qs.Items) > 0 {
			queuedSet := map[string]bool{}
			for _, it := range qs.Items {
				for _, tid := range it.PendingTargets {
					queuedSet[tid] = true
				}
			}
			for _, id := range routing.TargetAgentIDs {
				if queuedSet[id] {
					shouldDefer = true
					break
				}
			}
		}
		if shouldDefer {
			entry, enqErr := e.enqueuePersistentEntry(ctx, store.QueueEntry{
				TopicID:        in.TopicID,
				SourceType:     store.QueueSourceUser,
				SenderName:     strings.TrimSpace(in.SenderName),
				Content:        content,
				Attachments:    in.Attachments,
				PendingTargets: routing.TargetAgentIDs,
				Mode:           string(routing.Mode),
				Critique:       routing.Critique,
				Priority:       0,
			})
			if enqErr != nil {
				return PostResult{}, enqErr
			}
			if touched, tErr := e.store.TouchTopicActivity(ctx, in.TopicID); tErr == nil {
				e.publishTopicUpdated(touched)
			}
			snap, _ := e.buildQueueSnapshot(ctx, in.TopicID)
			return PostResult{
				Routing:     routing,
				Queued:      true,
				QueuedEntry: &entry,
				Queue:       &snap,
			}, nil
		}
	}

	userMsg, err := e.store.CreateMessage(ctx, store.Message{
		TopicID:     in.TopicID,
		SenderType:  store.SenderUser,
		SenderName:  strings.TrimSpace(in.SenderName),
		Content:     content,
		Attachments: in.Attachments,
		Status:      store.StatusComplete,
	})
	if err != nil {
		return PostResult{}, err
	}

	// Reset peer DM budget, agent spawn quota, and active human-attention flags on every human message;
	// auto-unarchive if the user replies inside an archived topic;
	// advance read watermark to this message and auto-title on first message.
	e.resetSpawnQuota(in.TopicID)
	tp.DMCountUsed = 0
	tp.NeedsReplyNote = ""
	if tp.Archived {
		tp.Archived = false
		tp.ArchivedAt = nil
	}
	if userMsg.Seq > tp.LastReadSeq {
		tp.LastReadSeq = userMsg.Seq
	}
	if tp.Status == store.TopicNeedsReply || tp.Status == store.TopicError {
		tp.Status = store.TopicIdle
		tp.StatusNote = ""
	}
	if tp.EndlessMode && tp.EndlessRounds == 0 && strings.TrimSpace(tp.LeadAgentID) != "" {
		tp.EndlessRounds = 1
	}
	loc := e.resolvedLocale(ctx)
	if len(history) == 0 && tp.TitleSource != store.TitleSourceManual && isPlaceholderTitle(tp.Title) {
		tp.Title = deriveTitleForLocale(content, in.Attachments, loc)
		tp.TitleSource = store.TitleSourceAuto
	}
	if updated, uErr := e.store.UpdateTopic(ctx, tp); uErr == nil {
		tp = updated
		e.publishTopicUpdated(tp)
	}
	e.CancelEndlessTimer(in.TopicID)

	e.broker.Publish(in.TopicID, SSEEvent{Type: "message_created", Data: userMsg})

	if len(routing.TargetAgentIDs) == 0 {
		e.updateTopicStatus(in.TopicID, store.TopicIdle, i18n.Pick(e.resolvedLocale(ctx), "暂无可用成员", "No available members"))
		return PostResult{Message: userMsg, Routing: routing}, nil
	}

	routingNote := ""

	agentNames := map[string]string{}
	agentAdapters := map[string]string{}
	for _, a := range agents {
		agentNames[a.ID] = a.DisplayName
		agentAdapters[a.ID] = a.Adapter
	}
	senderLabel := strings.TrimSpace(in.SenderName)
	if senderLabel == "" {
		senderLabel = i18n.Pick(loc, "用户", "User")
	}
	refTopics := e.resolveReferencedTopicHints(ctx, in.TopicID, content)
	steerPayload, rtAttachments, steerMeta := buildSteerArgsForLocale(senderLabel, content, in.Attachments, loc, refTopics...)

	var steeredIDs []string
	var interruptedIDs []string
	var immediateTargets []string
	var persistentQueueTargets []string
	prioritizeTargets := map[string]bool{}
	for _, targetID := range routing.TargetAgentIDs {
		if e.isAgentActive(in.TopicID, targetID) {
			switch delivery {
			case DeliveryInterrupt:
				if e.interruptSlotForReplace(in.TopicID, targetID) {
					interruptedIDs = append(interruptedIDs, targetID)
					prioritizeTargets[targetID] = true
				}
				immediateTargets = append(immediateTargets, targetID)
				continue
			case DeliverySteer:
				// Explicit steer never silently escalates to a destructive interrupt;
				// unsupported adapters fall back cleanly into the visible persistent queue.
				if ok, _ := e.trySteerActive(in.TopicID, targetID, steerPayload, userMsg.ID, steerMeta, rtAttachments...); ok {
					steeredIDs = append(steeredIDs, targetID)
					continue
				}
				persistentQueueTargets = append(persistentQueueTargets, targetID)
				continue
			default: // DeliveryAuto
				ok, steerErr := e.trySteerActive(in.TopicID, targetID, steerPayload, userMsg.ID, steerMeta, rtAttachments...)
				if ok {
					steeredIDs = append(steeredIDs, targetID)
					continue
				}
				shouldInterrupt := errors.Is(steerErr, runtime.ErrSteerUnsupported) ||
					(errors.Is(steerErr, runtime.ErrSteerClosed) && !runtime.AdapterSupportsSteer(agentAdapters[targetID]) && e.isAgentActive(in.TopicID, targetID))
				if shouldInterrupt && e.interruptSlotForReplace(in.TopicID, targetID) {
					interruptedIDs = append(interruptedIDs, targetID)
					prioritizeTargets[targetID] = true
				}
			}
		}
		immediateTargets = append(immediateTargets, targetID)
	}

	if len(steeredIDs) > 0 || len(interruptedIDs) > 0 || len(persistentQueueTargets) > 0 {
		routing.SteeredAgentIDs = steeredIDs
		routing.InterruptedAgentIDs = interruptedIDs
		formatNames := func(ids []string) string {
			names := make([]string, 0, len(ids))
			for _, id := range ids {
				if n, ok := agentNames[id]; ok && n != "" {
					names = append(names, n)
				} else {
					names = append(names, id)
				}
			}
			return strings.Join(names, "、")
		}
		var noteParts []string
		if len(steeredIDs) > 0 {
			noteParts = append(noteParts, fmt.Sprintf("已实时插话给 %s", formatNames(steeredIDs)))
		}
		if len(interruptedIDs) > 0 {
			noteParts = append(noteParts, fmt.Sprintf("已打断 %s 当前回合并转入新消息", formatNames(interruptedIDs)))
		}
		if len(persistentQueueTargets) > 0 {
			noteParts = append(noteParts, fmt.Sprintf("%s 不支持回合中引导，已自动排入队列", formatNames(persistentQueueTargets)))
		}
		userMsg.RoutingNote = strings.Join(noteParts, "；")
		_ = e.store.UpdateMessage(context.Background(), userMsg)
		e.broker.Publish(in.TopicID, SSEEvent{Type: "message_done", Data: userMsg})
	}

	var queuedEntry *store.QueueEntry
	if len(persistentQueueTargets) > 0 {
		if entry, enqErr := e.enqueuePersistentEntry(ctx, store.QueueEntry{
			TopicID:         in.TopicID,
			SourceType:      store.QueueSourceUser,
			SourceMessageID: userMsg.ID,
			SenderName:      strings.TrimSpace(in.SenderName),
			Content:         content,
			Attachments:     in.Attachments,
			PendingTargets:  persistentQueueTargets,
			Mode:            string(routing.Mode),
			Critique:        routing.Critique,
			Priority:        0,
		}); enqErr == nil {
			queuedEntry = &entry
		}
	}

	if len(immediateTargets) > 0 {
		if err := e.dispatchTargetsWithPriority(in.TopicID, immediateTargets, routing.Mode, userMsg, routing.Critique, "", routingNote, 0, "", prioritizeTargets); err != nil {
			return PostResult{}, err
		}
	}
	res := PostResult{Message: userMsg, Routing: routing, QueuedEntry: queuedEntry}
	if queuedEntry != nil {
		if snap, err := e.buildQueueSnapshot(ctx, in.TopicID); err == nil {
			res.Queue = &snap
		}
	}
	return res, nil
}

// SendPeerDM delivers a private agent-to-agent message inside the topic's DM channel,
// or across topics when FromTopicID differs from TopicID.
// Active recipients receive a live mid-turn Steer() (falling back to queue if unsupported);
// idle recipients are woken in a quiet DM turn that never pollutes the public timeline.
func (e *Engine) SendPeerDM(ctx context.Context, in PeerDMInput) (PeerDMResult, error) {
	content := strings.TrimSpace(in.Content)
	if content == "" {
		return PeerDMResult{}, errors.New("DM content cannot be empty")
	}

	targetTopicID := strings.TrimSpace(in.TopicID)
	fromTopicID := strings.TrimSpace(in.FromTopicID)
	if fromTopicID == "" {
		fromTopicID = targetTopicID
	}
	isCrossTopic := fromTopicID != targetTopicID

	toTopic, err := e.store.GetTopic(ctx, targetTopicID)
	if err != nil {
		return PeerDMResult{}, err
	}
	if toTopic.Archived {
		return PeerDMResult{}, errors.New("目标话题已归档，无法发送私聊（如需查阅请使用 clowder peer peek）")
	}
	var fromTopic store.Topic
	if isCrossTopic {
		fromTopic, err = e.store.GetTopic(ctx, fromTopicID)
		if err != nil {
			return PeerDMResult{}, err
		}
	} else {
		fromTopic = toTopic
	}

	agents, err := e.listResolvedAgents(ctx)
	if err != nil {
		return PeerDMResult{}, err
	}

	fromID := resolveSingleAgent(in.FromAgentID, agents)
	if fromID == "" {
		return PeerDMResult{}, fmt.Errorf("unknown sender agent %q", in.FromAgentID)
	}
	toID := resolveSingleAgent(in.ToAgentID, agents)
	if toID == "" {
		return PeerDMResult{}, fmt.Errorf("unknown target agent %q", in.ToAgentID)
	}
	if !isCrossTopic && fromID == toID {
		return PeerDMResult{}, errors.New("cannot send a peer DM to yourself in the same topic")
	}

	if fromTopic.DMCountUsed >= MaxDMsPerTurn {
		return PeerDMResult{}, fmt.Errorf("%w（单轮最多 %d 条，请回到主对话汇报或使用 \"$CLOWDER_BIN\" ping 主动 @ 人类）", ErrDMQuotaReached, MaxDMsPerTurn)
	}
	if isCrossTopic && toTopic.DMCountUsed >= MaxDMsPerTurn {
		return PeerDMResult{}, fmt.Errorf("%w（目标话题本轮私聊配额已达上限 %d 条，请稍后再试或回到主对话汇报）", ErrDMQuotaReached, MaxDMsPerTurn)
	}

	// Cross-topic hop fuse: prevent unbounded A <-> B ping-pong across topics.
	senderHop := 0
	e.mu.Lock()
	if s := e.slots[slotKey{topicID: fromTopic.ID, agentID: fromID}]; s != nil && s.busy {
		senderHop = s.hopDepth
	}
	e.mu.Unlock()
	nextHop := 0
	if isCrossTopic {
		if senderHop >= MaxCrossTopicDMHops {
			return PeerDMResult{}, fmt.Errorf("%w（跨话题自动接力已达 %d 跳上限，请回到主对话汇报或联系人类）", ErrDMQuotaReached, MaxCrossTopicDMHops)
		}
		nextHop = senderHop + 1
	}

	fromTopic.DMCountUsed++
	if _, err := e.store.UpdateTopic(ctx, fromTopic); err != nil {
		return PeerDMResult{}, err
	}
	if isCrossTopic {
		toTopic.DMCountUsed++
		if _, err := e.store.UpdateTopic(ctx, toTopic); err != nil {
			return PeerDMResult{}, err
		}
	}

	var fromAgent, toAgent store.Agent
	for _, a := range agents {
		if a.ID == fromID {
			fromAgent = a
		}
		if a.ID == toID {
			toAgent = a
		}
	}

	// Record that the sender actively sent a DM to (toTopic, toID) during this turn so we don't duplicate on turn end.
	e.mu.Lock()
	if s := e.slots[slotKey{topicID: fromTopic.ID, agentID: fromID}]; s != nil && s.busy {
		if s.dmSentTargets == nil {
			s.dmSentTargets = map[slotKey]bool{}
		}
		s.dmSentTargets[slotKey{topicID: toTopic.ID, agentID: toID}] = true
	}
	e.mu.Unlock()

	var outMsg *store.Message
	if isCrossTopic {
		createdOut, err := e.store.CreateMessage(ctx, store.Message{
			TopicID:          fromTopic.ID,
			Channel:          store.ChannelDM,
			SenderType:       store.SenderAgent,
			SenderName:       fromAgent.DisplayName,
			AgentID:          fromID,
			RecipientAgentID: toID,
			PeerTopicID:      toTopic.ID,
			PeerTopicTitle:   toTopic.Title,
			PeerDirection:    store.PeerDirOut,
			Content:          content,
			Status:           store.StatusComplete,
			HopDepth:         nextHop,
		})
		if err != nil {
			return PeerDMResult{}, err
		}
		e.broker.Publish(fromTopic.ID, SSEEvent{Type: "message_created", Data: createdOut})
		outMsg = &createdOut
	}

	inRecord := store.Message{
		TopicID:          toTopic.ID,
		Channel:          store.ChannelDM,
		SenderType:       store.SenderAgent,
		SenderName:       fromAgent.DisplayName,
		AgentID:          fromID,
		RecipientAgentID: toID,
		Content:          content,
		Status:           store.StatusComplete,
		HopDepth:         nextHop,
	}
	if isCrossTopic {
		inRecord.PeerTopicID = fromTopic.ID
		inRecord.PeerTopicTitle = fromTopic.Title
		inRecord.PeerDirection = store.PeerDirIn
	}
	dmMsg, err := e.store.CreateMessage(ctx, inRecord)
	if err != nil {
		return PeerDMResult{}, err
	}
	e.broker.Publish(toTopic.ID, SSEEvent{Type: "message_created", Data: dmMsg})

	dmLoc := e.resolvedLocale(ctx)
	var steerText string
	if isCrossTopic {
		if i18n.IsEnglish(dmLoc) {
			steerText = fmt.Sprintf(
				"[Cross-topic DM · from %s (@%s) in topic \"%s\" (%s)]\n%s\n\n(To reply without cluttering either main chat, run: \"$CLOWDER_BIN\" peer send %s --topic %s \"your reply\")",
				fromAgent.DisplayName, fromAgent.ID, fromTopic.Title, fromTopic.ID, content, fromAgent.ID, fromTopic.ID,
			)
		} else {
			steerText = fmt.Sprintf(
				"[跨话题私聊 · 来自话题「%s」(%s) 的 %s (@%s)]\n%s\n\n（如需回复且不刷屏两边主对话，请运行：\"$CLOWDER_BIN\" peer send %s --topic %s \"你的回复\"）",
				fromTopic.Title, fromTopic.ID, fromAgent.DisplayName, fromAgent.ID, content, fromAgent.ID, fromTopic.ID,
			)
		}
	} else {
		if i18n.IsEnglish(dmLoc) {
			steerText = fmt.Sprintf(
				"[Peer DM · from %s (@%s)]\n%s\n\n(To reply briefly without cluttering main chat, run: \"$CLOWDER_BIN\" peer send %s \"your reply\")",
				fromAgent.DisplayName, fromAgent.ID, content, fromAgent.ID,
			)
		} else {
			steerText = fmt.Sprintf(
				"[同伴私聊 · 来自 %s (@%s)]\n%s\n\n（如需简短回复且不刷屏主对话，请运行：\"$CLOWDER_BIN\" peer send %s \"你的回复\"）",
				fromAgent.DisplayName, fromAgent.ID, content, fromAgent.ID,
			)
		}
	}

	replyToTopicID := ""
	replyToTopicTitle := ""
	if isCrossTopic {
		replyToTopicID = fromTopic.ID
		replyToTopicTitle = fromTopic.Title
	}

	if e.isAgentActive(toTopic.ID, toID) {
		if ok, _ := e.trySteerActive(toTopic.ID, toID, steerText, dmMsg.ID, nil); ok {
			return PeerDMResult{
				Message:    dmMsg,
				OutMessage: outMsg,
				Delivered:  "steered",
				ToAgentID:  toAgent.ID,
				CrossTopic: isCrossTopic,
			}, nil
		}
		// Adapter does not support Steer or turn just closed -> enqueue quiet DM follow-up.
		if err := e.enqueue(queuedTask{
			topicID:           toTopic.ID,
			agentID:           toID,
			trigger:           dmMsg,
			hopDepth:          nextHop,
			replyChannel:      store.ChannelDM,
			replyToAgentID:    fromID,
			replyToTopicID:    replyToTopicID,
			replyToTopicTitle: replyToTopicTitle,
		}); err != nil {
			return PeerDMResult{}, err
		}
		return PeerDMResult{
			Message:    dmMsg,
			OutMessage: outMsg,
			Delivered:  "queued",
			ToAgentID:  toAgent.ID,
			CrossTopic: isCrossTopic,
		}, nil
	}

	if err := e.enqueue(queuedTask{
		topicID:           toTopic.ID,
		agentID:           toID,
		trigger:           dmMsg,
		hopDepth:          nextHop,
		replyChannel:      store.ChannelDM,
		replyToAgentID:    fromID,
		replyToTopicID:    replyToTopicID,
		replyToTopicTitle: replyToTopicTitle,
	}); err != nil {
		return PeerDMResult{}, err
	}
	return PeerDMResult{
		Message:    dmMsg,
		OutMessage: outMsg,
		Delivered:  "woken",
		ToAgentID:  toAgent.ID,
		CrossTopic: isCrossTopic,
	}, nil
}

// PingHuman lets an agent explicitly @ the human via `$CLOWDER_BIN ping "<reason>"`,
// actively moving the topic into `needs_reply` ("待我回复").
// Normal agent replies without PingHuman stay in `idle` with an unread badge.
func (e *Engine) PingHuman(ctx context.Context, in PingHumanInput) (PingHumanResult, error) {
	tp, err := e.store.GetTopic(ctx, in.TopicID)
	if err != nil {
		return PingHumanResult{}, err
	}
	if tp.Archived {
		return PingHumanResult{}, errors.New("话题已归档，无法 @ 人类")
	}
	if tp.EndlessMode {
		return PingHumanResult{}, errors.New("当前话题处于无穷模式，禁止请求人类介入或暂停，请自行判断决策并继续推进")
	}
	reason := strings.TrimSpace(in.Reason)
	if reason == "" {
		reason = "需要你回复"
	}

	var fromID string
	var fromLabel string
	if strings.TrimSpace(in.FromAgentID) != "" {
		agents, err := e.listResolvedAgents(ctx)
		if err != nil {
			return PingHumanResult{}, err
		}
		fromID = resolveSingleAgent(in.FromAgentID, agents)
		if fromID == "" {
			return PingHumanResult{}, fmt.Errorf("unknown sender agent %q", in.FromAgentID)
		}
		for _, a := range agents {
			if a.ID == fromID {
				fromLabel = a.DisplayName
				break
			}
		}
	}

	loc := e.resolvedLocale(ctx)
	note := i18n.Pick(
		loc,
		fmt.Sprintf("@了你：%s", truncateHeadTail(reason, 48)),
		fmt.Sprintf("Mentioned you: %s", truncateHeadTail(reason, 48)),
	)
	if fromLabel != "" {
		note = i18n.Pick(
			loc,
			fmt.Sprintf("%s @了你：%s", fromLabel, truncateHeadTail(reason, 48)),
			fmt.Sprintf("%s mentioned you: %s", fromLabel, truncateHeadTail(reason, 48)),
		)
	}

	// Attach reason to the sender's currently running turn so the finished message also carries `pingReason`.
	if fromID != "" {
		e.mu.Lock()
		if s := e.slots[slotKey{topicID: in.TopicID, agentID: fromID}]; s != nil && s.busy {
			s.pingReason = reason
		}
		e.mu.Unlock()
	}

	tp.NeedsReplyNote = note
	if len(e.ActiveAgents(in.TopicID)) == 0 {
		tp.Status = store.TopicNeedsReply
		tp.StatusNote = note
	}
	updated, err := e.store.UpdateTopic(ctx, tp)
	if err != nil {
		return PingHumanResult{}, err
	}
	e.publishTopicUpdated(updated)
	applog.Info("engine", "human.ping", "topic", applog.ShortID(in.TopicID), "agent", fromID, "reason", applog.Clip(reason, 120))
	return PingHumanResult{Topic: updated, Reason: reason}, nil
}

// QueueHandoff records an explicit handoff / parallel action on the sender's currently
// active public turn so it fires deterministically on turn completion regardless of
// trailing prose or segment splits (`$CLOWDER_BIN handoff`).
func (e *Engine) QueueHandoff(ctx context.Context, in QueueHandoffInput) (QueueHandoffResult, error) {
	tp, err := e.store.GetTopic(ctx, strings.TrimSpace(in.TopicID))
	if err != nil {
		return QueueHandoffResult{}, err
	}
	if tp.Archived {
		return QueueHandoffResult{}, errors.New("话题已归档，无法交接")
	}

	agents, err := e.listResolvedAgents(ctx)
	if err != nil {
		return QueueHandoffResult{}, err
	}
	fromID := resolveSingleAgent(in.FromAgentID, agents)
	if fromID == "" {
		return QueueHandoffResult{}, fmt.Errorf("unknown sender agent %q", in.FromAgentID)
	}

	var rawTargets []string
	for _, item := range in.Targets {
		for _, part := range strings.Split(item, ",") {
			if p := strings.TrimSpace(part); p != "" {
				rawTargets = append(rawTargets, p)
			}
		}
	}
	targets := resolveUniqueTargets(rawTargets, fromID, agents)
	if len(targets) == 0 {
		return QueueHandoffResult{}, errors.New("未找到可用的交接目标成员（不能交接给自己或离线成员）")
	}

	actionKind := "handoff"
	if in.Parallel || len(targets) > 1 {
		actionKind = "parallel"
	} else {
		targets = targets[:1]
	}

	thenNotify := strings.TrimSpace(in.ThenNotify)
	if actionKind == "parallel" {
		if thenNotify == "" || strings.EqualFold(thenNotify, "human") {
			thenNotify = "human"
		} else if id := resolveSingleAgent(thenNotify, agents); id != "" {
			thenNotify = id
		} else {
			return QueueHandoffResult{}, fmt.Errorf("unknown thenNotify target %q", in.ThenNotify)
		}
	} else if thenNotify != "" {
		if strings.EqualFold(thenNotify, "human") {
			thenNotify = ""
		} else if id := resolveSingleAgent(thenNotify, agents); id != "" {
			if id == targets[0] {
				return QueueHandoffResult{}, errors.New("单棒交接的 --then 不能指向目标成员自己")
			}
			thenNotify = id
		} else {
			return QueueHandoffResult{}, fmt.Errorf("unknown thenNotify target %q", in.ThenNotify)
		}
	}

	act := store.ActionIntent{
		Action:     actionKind,
		Targets:    targets,
		Goal:       strings.TrimSpace(in.Goal),
		Effort:     strings.TrimSpace(in.Effort),
		ThenNotify: thenNotify,
		Title:      strings.TrimSpace(in.Title),
	}

	e.mu.Lock()
	s := e.slots[slotKey{topicID: tp.ID, agentID: fromID}]
	if s == nil || !s.busy {
		hasRemote := len(e.remoteSlots[slotKey{topicID: tp.ID, agentID: fromID}]) > 0
		e.mu.Unlock()
		if hasRemote {
			inCopy := in
			inCopy.TopicID = tp.ID
			inCopy.FromAgentID = fromID
			if res, handled, rErr := e.tryQueueHandoffRemote(ctx, inCopy, fromID); handled {
				return res, rErr
			}
		}
		return QueueHandoffResult{}, errNotInActiveTurn
	}
	if s.activeChannel == store.ChannelDM {
		e.mu.Unlock()
		return QueueHandoffResult{}, errors.New("私聊（dm）回合不能直接触发公屏交接，请先通过 peer send 回复或回到主对话")
	}
	s.pendingAction = &act
	e.mu.Unlock()

	return QueueHandoffResult{
		FromAgentID: fromID,
		Action:      act,
	}, nil
}

// DismissNeedsReply clears an active `needs_reply` or `error` state back to `idle` (or `working` if busy).
func (e *Engine) DismissNeedsReply(ctx context.Context, topicID string) (store.Topic, error) {
	tp, err := e.store.GetTopic(ctx, topicID)
	if err != nil {
		return store.Topic{}, err
	}
	tp.NeedsReplyNote = ""
	if tp.Status == store.TopicNeedsReply || tp.Status == store.TopicError {
		if len(e.ActiveAgents(topicID)) > 0 {
			tp.Status = store.TopicWorking
		} else {
			tp.Status = store.TopicIdle
			tp.StatusNote = ""
		}
	}
	updated, err := e.store.UpdateTopic(ctx, tp)
	if err != nil {
		return store.Topic{}, err
	}
	e.publishTopicUpdated(updated)
	return updated, nil
}

// MarkTopicRead advances the human's read watermark without affecting `needs_reply` or sidebar sort order.
func (e *Engine) MarkTopicRead(ctx context.Context, topicID string, upToSeq int64) (store.Topic, error) {
	updated, err := e.store.MarkTopicRead(ctx, topicID, upToSeq)
	if err != nil {
		return store.Topic{}, err
	}
	e.publishTopicUpdated(updated)
	return updated, nil
}

// MarkTopicUnread marks a topic as unread without affecting `needs_reply` or sidebar sort order.
func (e *Engine) MarkTopicUnread(ctx context.Context, topicID string) (store.Topic, error) {
	updated, err := e.store.MarkTopicUnread(ctx, topicID)
	if err != nil {
		return store.Topic{}, err
	}
	e.publishTopicUpdated(updated)
	return updated, nil
}

// ResolveDecision handles a human clicking an option on an inline DecisionCard (Layer 1).
func (e *Engine) ResolveDecision(ctx context.Context, topicID, messageID, option, resolvedBy string) (store.Message, error) {
	option = strings.TrimSpace(option)
	if option == "" {
		return store.Message{}, errors.New("option is required")
	}
	msg, err := e.store.GetMessage(ctx, messageID)
	if err != nil {
		return store.Message{}, err
	}
	if msg.TopicID != topicID || msg.Decision == nil {
		return store.Message{}, store.ErrNotFound
	}
	if msg.Decision.Resolved != "" {
		return msg, nil
	}

	msg.Decision.Resolved = option
	msg.Decision.ResolvedBy = resolvedBy
	msg.Decision.ResolvedAt = time.Now().UTC()
	if err := e.store.UpdateMessage(ctx, msg); err != nil {
		return store.Message{}, err
	}
	e.broker.Publish(topicID, SSEEvent{Type: "message_done", Data: msg})

	// Reset DM budget and active needs_reply flag since human made a decision.
	if tp, err := e.store.GetTopic(ctx, topicID); err == nil {
		tp.DMCountUsed = 0
		tp.NeedsReplyNote = ""
		if tp.Archived {
			tp.Archived = false
			tp.ArchivedAt = nil
		}
		if msg.Seq > tp.LastReadSeq {
			tp.LastReadSeq = msg.Seq
		}
		if updated, uErr := e.store.UpdateTopic(ctx, tp); uErr == nil {
			e.publishTopicUpdated(updated)
		}
	}

	// Special handling for legacy "stop here" decision cards.
	if option == "先停在这里" {
		e.updateTopicStatus(topicID, store.TopicIdle, i18n.Pick(e.resolvedLocale(ctx), "已暂停自动接力", "Auto-handoff paused"))
		return msg, nil
	}

	// Record a concise human decision message and wake the waiting agent.
	resumeTarget := msg.Decision.ResumeAgentID
	if resumeTarget == "" {
		resumeTarget = msg.AgentID
	}
	confirmMsg, err := e.store.CreateMessage(ctx, store.Message{
		TopicID:    topicID,
		SenderType: store.SenderUser,
		SenderName: resolvedBy,
		Content:    fmt.Sprintf("已拍板：%s（针对「%s」）", option, msg.Decision.Question),
		Status:     store.StatusComplete,
	})
	if err != nil {
		return msg, nil
	}
	_, _ = e.store.MarkTopicRead(ctx, topicID, confirmMsg.Seq)
	e.broker.Publish(topicID, SSEEvent{Type: "message_created", Data: confirmMsg})

	if resumeTarget != "" {
		_ = e.dispatchTargets(topicID, []string{resumeTarget}, ModeExecute, confirmMsg, false, "用户已拍板，请按此决定继续推进", "", 0, "")
	} else {
		e.updateTopicStatus(topicID, store.TopicIdle, "")
	}
	return msg, nil
}

// interruptSlotForReplace cancels the currently running turn for (topicID, agentID)
// (local or draining remote) without resetting topic EndlessMode, clearing pending queue items,
// or setting "已手动停止", so a human replacement message runs immediately after unwind.
func (e *Engine) interruptSlotForReplace(topicID, agentID string) bool {
	interrupted := false
	e.mu.Lock()
	if s := e.slots[slotKey{topicID: topicID, agentID: agentID}]; s != nil && s.busy && s.active != nil {
		s.active()
		interrupted = true
	}
	e.mu.Unlock()
	if e.hasRemoteSlot(topicID, agentID) {
		e.cancelRemote(topicID, agentID)
		interrupted = true
	}
	if interrupted {
		applog.Info("engine", "turn.replace", "topic", applog.ShortID(topicID), "agent", agentID)
	}
	return interrupted
}

// cancelSlots stops running agent(s) and clears pending queues without touching topic DB state.
// It returns true if at least one matching busy/queued slot was canceled.
func (e *Engine) cancelSlots(topicID, agentID string) bool {
	matched := false
	e.mu.Lock()
	if agentID == "" {
		if e.topicStopEpoch == nil {
			e.topicStopEpoch = map[string]uint64{}
		}
		e.topicStopEpoch[topicID]++
	}
	for k, s := range e.slots {
		if k.topicID != topicID {
			continue
		}
		if agentID != "" && k.agentID != agentID {
			continue
		}
		if s.busy || len(s.queue) > 0 || s.active != nil {
			matched = true
		}
		for _, pending := range s.queue {
			e.finishLocked(pending, store.StatusInterrupted, false)
		}
		s.queue = nil
		if s.active != nil {
			s.active()
		}
	}
	e.mu.Unlock()
	return matched
}

// CancelForDrainTimeout interrupts a locally running turn because a hot-handover
// predecessor exceeded its drain budget. Unlike manual Cancel, it records an explicit
// timeout reason, preserves EndlessMode and persisted queues (pausing pending queues
// so follow-up items wait for confirmation), and surfaces public turns as `needs_reply`
// instead of silently marking the topic "已手动停止".
func (e *Engine) CancelForDrainTimeout(topicID, agentID string, timeout time.Duration) {
	label := formatDrainTimeout(timeout)
	msgReason := fmt.Sprintf("热重启排空超时（%s），已中断执行", label)
	topicNote := fmt.Sprintf("热重启排空超时（%s）已中断，发「继续」可从原会话恢复", label)

	e.mu.Lock()
	var cancels []context.CancelFunc
	hasPublic := false
	for k, s := range e.slots {
		if k.topicID != topicID {
			continue
		}
		if agentID != "" && k.agentID != agentID {
			continue
		}
		if normalizeChannel(s.activeChannel) != store.ChannelDM {
			hasPublic = true
		}
		for _, pending := range s.queue {
			e.finishLocked(pending, store.StatusInterrupted, false)
		}
		s.queue = nil
		s.cancelReason = msgReason
		s.cancelTopicNote = topicNote
		if s.active != nil {
			cancels = append(cancels, s.active)
		}
	}
	e.mu.Unlock()

	if hasPublic {
		ctx := context.Background()
		if qs, err := e.store.GetTopicQueueState(ctx, topicID); err == nil && len(qs.Items) > 0 && !qs.Paused {
			_, _ = e.store.SetTopicQueuePaused(ctx, topicID, true, topicNote)
			e.publishQueueUpdated(topicID)
		}
	}
	for _, cancel := range cancels {
		cancel()
	}
}

// otherActiveAgentIDs returns sorted agent IDs (excluding excludedAgentID)
// that currently hold a busy/queued local slot or active remote slot in topicID.
func (e *Engine) otherActiveAgentIDs(topicID, excludedAgentID string) []string {
	if excludedAgentID == "" {
		return nil
	}
	e.mu.Lock()
	defer e.mu.Unlock()
	seen := map[string]struct{}{}
	for k, s := range e.slots {
		if k.topicID != topicID || k.agentID == excludedAgentID {
			continue
		}
		if s.busy || len(s.queue) > 0 {
			seen[k.agentID] = struct{}{}
		}
	}
	for k, list := range e.remoteSlots {
		if k.topicID != topicID || k.agentID == excludedAgentID || len(list) == 0 {
			continue
		}
		seen[k.agentID] = struct{}{}
	}
	out := make([]string, 0, len(seen))
	for id := range seen {
		out = append(out, id)
	}
	sort.Strings(out)
	return out
}

func (e *Engine) cancelTopic(topicID, agentID string, keepQueue bool) {
	agentID = strings.TrimSpace(agentID)
	canceledLocal := e.cancelSlots(topicID, agentID)
	canceledRemote := e.cancelRemote(topicID, agentID)
	canceledTarget := canceledLocal || canceledRemote
	remainingIDs := e.otherActiveAgentIDs(topicID, agentID)

	ctx := context.Background()
	if !keepQueue && agentID == "" {
		_, _, _ = e.store.ClearTopicQueue(ctx, topicID)
		_, _ = e.store.SetTopicQueuePaused(ctx, topicID, false, "")
		e.publishQueueUpdated(topicID)
	} else if keepQueue && len(remainingIDs) == 0 && (agentID == "" || canceledTarget) {
		if qs, err := e.store.GetTopicQueueState(ctx, topicID); err == nil && len(qs.Items) > 0 && !qs.Paused {
			_, _ = e.store.SetTopicQueuePaused(ctx, topicID, true, "已停止当前运行，排队项已暂挂，点击恢复继续")
			e.publishQueueUpdated(topicID)
		}
	}

	tp, err := e.store.GetTopic(ctx, topicID)
	if err != nil || tp.Archived {
		return
	}
	stopEndless := agentID == "" || (tp.LeadAgentID != "" && tp.LeadAgentID == agentID)
	if agentID != "" && !canceledTarget && !(stopEndless && tp.EndlessMode) {
		return
	}
	if stopEndless {
		tp.EndlessMode = false
		tp.EndlessRounds = 0
	}
	loc := e.resolvedLocale(ctx)
	if len(remainingIDs) > 0 {
		names := make([]string, 0, len(remainingIDs))
		for _, id := range remainingIDs {
			if ag, aErr := e.store.GetAgent(ctx, id); aErr == nil && strings.TrimSpace(ag.DisplayName) != "" {
				names = append(names, ag.DisplayName)
			} else {
				names = append(names, id)
			}
		}
		tp.Status = store.TopicWorking
		tp.StatusNote = i18n.Pick(
			loc,
			fmt.Sprintf("%s 干活中", strings.Join(names, "、")),
			fmt.Sprintf("%s working", strings.Join(names, ", ")),
		)
	} else {
		tp.NeedsReplyNote = ""
		tp.Status = store.TopicIdle
		tp.StatusNote = i18n.Pick(loc, "已手动停止", "Stopped manually")
	}
	if updated, uErr := e.store.UpdateTopic(ctx, tp); uErr == nil {
		e.publishTopicUpdated(updated)
	}
	if stopEndless {
		e.CancelEndlessTimer(topicID)
	}
}

// Cancel stops running agent(s) and clears pending queues when agentID is empty.
func (e *Engine) Cancel(topicID, agentID string) {
	e.cancelTopic(topicID, agentID, false)
}

// RetryAgent re-dispatches an idle agent on the latest non-error trigger message
// in the topic (e.g. immediately after completing an auth sign-in flow) without
// inserting an extra synthetic human message into the chat timeline.
func (e *Engine) RetryAgent(ctx context.Context, topicID, agentID string) error {
	agentID = strings.TrimSpace(agentID)
	if agentID == "" {
		return errors.New("agentId is required")
	}
	if _, err := e.store.GetTopic(ctx, topicID); err != nil {
		return err
	}
	agent, err := e.store.GetResolvedAgent(ctx, agentID)
	if err != nil {
		return err
	}
	if e.isAgentActive(topicID, agent.ID) {
		return errors.New("该成员正在回复中")
	}
	msgs, err := e.store.ListMessages(ctx, topicID, 0)
	if err != nil {
		return err
	}
	var trigger store.Message
	for i := len(msgs) - 1; i >= 0; i-- {
		m := msgs[i]
		if m.Channel != store.ChannelPublic || m.Status == store.StatusError || m.Status == store.StatusStreaming {
			continue
		}
		if m.SenderType == store.SenderAgent && m.AgentID == agent.ID {
			continue
		}
		trigger = m
		break
	}
	return e.dispatchTargets(topicID, []string{agent.ID}, ModeExecute, trigger, false, "", "登录后重新执行", 0, "")
}

// ArchiveTopic stops any active agents in the topic, clears pending attention/pin/unread flags,
// and marks the topic as archived while preserving all messages, attachments, sessions, and search index.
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

func (e *Engine) dispatchTargets(
	topicID string,
	targets []string,
	mode RoutingMode,
	trigger store.Message,
	critique bool,
	handoffGoal string,
	routingNote string,
	hopDepth int,
	thenNotify string,
) error {
	return e.dispatchTargetsWithPriority(topicID, targets, mode, trigger, critique, handoffGoal, routingNote, hopDepth, thenNotify, nil)
}

func (e *Engine) dispatchTargetsWithPriority(
	topicID string,
	targets []string,
	mode RoutingMode,
	trigger store.Message,
	critique bool,
	handoffGoal string,
	routingNote string,
	hopDepth int,
	thenNotify string,
	prioritizeIDs map[string]bool,
) error {
	return e.dispatchTargetsWithOptions(topicID, targets, mode, trigger, critique, handoffGoal, "", routingNote, hopDepth, thenNotify, prioritizeIDs)
}

func (e *Engine) dispatchTargetsWithOptions(
	topicID string,
	targets []string,
	mode RoutingMode,
	trigger store.Message,
	critique bool,
	handoffGoal string,
	effortOverride string,
	routingNote string,
	hopDepth int,
	thenNotify string,
	prioritizeIDs map[string]bool,
) error {
	if len(targets) == 0 {
		return nil
	}

	effortOverride = strings.TrimSpace(effortOverride)
	loc := e.resolvedLocale(context.Background())
	e.updateTopicStatus(
		topicID,
		store.TopicWorking,
		i18n.Pick(
			loc,
			fmt.Sprintf("%s 干活中", strings.Join(targets, "、")),
			fmt.Sprintf("%s working", strings.Join(targets, ", ")),
		),
	)

	if mode == ModeExecute && len(targets) > 1 {
		e.wg.Add(1)
		go func() {
			defer e.wg.Done()
			for _, agentID := range targets {
				done := make(chan store.MessageStatus, 1)
				if err := e.enqueue(queuedTask{
					topicID:        topicID,
					agentID:        agentID,
					trigger:        trigger,
					critique:       critique,
					handoffGoal:    handoffGoal,
					effortOverride: effortOverride,
					routingNote:    routingNote,
					hopDepth:       hopDepth,
					prioritize:     prioritizeIDs[agentID],
					done:           done,
				}); err != nil {
					e.publishSystemNotice(topicID, fmt.Sprintf("@%s 队列已满，未入队", agentID))
					continue
				}
				<-done
			}
		}()
		return nil
	}

	if len(targets) > 1 && thenNotify != "" {
		unique := make([]string, 0, len(targets))
		seen := map[string]bool{}
		for _, id := range targets {
			if !seen[id] {
				unique = append(unique, id)
				seen[id] = true
			}
		}
		targets = unique
	}
	if len(targets) > 1 && thenNotify != "" {
		e.mu.Lock()
		g := &parallelGroup{
			topicID:    topicID,
			thenNotify: thenNotify,
			hopDepth:   hopDepth,
			targets:    targets,
			outcomes:   map[string]store.MessageStatus{},
			stopEpoch:  e.topicStopEpoch[topicID],
		}
		e.mu.Unlock()
		for _, id := range targets {
			task := queuedTask{
				topicID:        topicID,
				agentID:        id,
				trigger:        trigger,
				critique:       critique,
				handoffGoal:    handoffGoal,
				effortOverride: effortOverride,
				routingNote:    routingNote,
				hopDepth:       hopDepth,
				prioritize:     prioritizeIDs[id],
				parallel:       g,
			}
			if err := e.enqueue(task); err != nil {
				e.mu.Lock()
				e.finishLocked(task, store.StatusError, false)
				e.mu.Unlock()
			}
		}
		return nil
	}
	singleReturnTo := ""
	if len(targets) == 1 && thenNotify != "" && !strings.EqualFold(thenNotify, "human") && thenNotify != targets[0] {
		singleReturnTo = thenNotify
	}
	for _, agentID := range targets {
		if err := e.enqueue(queuedTask{
			topicID:         topicID,
			agentID:         agentID,
			trigger:         trigger,
			critique:        critique,
			handoffGoal:     handoffGoal,
			effortOverride:  effortOverride,
			returnToAgentID: singleReturnTo,
			routingNote:     routingNote,
			hopDepth:        hopDepth,
			prioritize:      prioritizeIDs[agentID],
		}); err != nil {
			return err
		}
	}
	return nil
}

// Reserve the topic until the summary and any follow-up have been dispatched.
func (e *Engine) finalizeParallelLocked(g *parallelGroup) {
	if g.voided || g.finalized || len(g.outcomes) != len(g.targets) {
		return
	}
	g.finalized = true
	e.pendingParallelFinals[g.topicID]++
	e.wg.Add(1)
	go e.finishParallelGroup(g)
}

func (e *Engine) releaseParallelTopic(topicID string) {
	e.mu.Lock()
	e.pendingParallelFinals[topicID]--
	if e.pendingParallelFinals[topicID] == 0 {
		delete(e.pendingParallelFinals, topicID)
	}
	idle := !e.draining && !e.shuttingDown && !e.topicHasBusyLocked(topicID, "")
	e.mu.Unlock()
	if idle {
		e.settleWorkingTopicIfIdle(topicID)
		e.tryDrainTopic(topicID)
	}
}

func (e *Engine) finishParallelGroup(g *parallelGroup) {
	defer e.wg.Done()
	topicID := g.topicID
	defer e.releaseParallelTopic(topicID)
	ctx := context.Background()
	tp, err := e.store.GetTopic(ctx, topicID)
	if err != nil || tp.Archived {
		return
	}
	target := g.thenNotify
	if target == "human" || g.suppressReturn {
		target = ""
	} else if ag, err := e.getResolvedAgent(ctx, target); err != nil || !ag.IsCallable() {
		target = ""
	}
	statuses := make([]store.MessageStatus, len(g.targets))
	for i, id := range g.targets {
		statuses[i] = g.outcomes[id]
	}
	content, hop := formatParallelSummary(g.targets, statuses), g.hopDepth
	if target != "" {
		content = fmt.Sprintf("%s。交由 @%s 汇总收口。", content, target)
		hop++
	}
	e.mu.Lock()
	stopped := e.shuttingDown || e.draining || e.topicStopEpoch[topicID] != g.stopEpoch
	e.mu.Unlock()
	if stopped {
		return
	}
	msg, err := e.store.CreateMessage(ctx, store.Message{TopicID: topicID, SenderType: store.SenderSystem, Content: content, Status: store.StatusComplete, HopDepth: hop})
	if err != nil || msg.ID == "" {
		e.settleTopicWhenIdle(topicID, "", "")
		return
	}
	e.broker.Publish(topicID, SSEEvent{Type: "message_created", Data: msg})
	if target == "" {
		e.settleTopicWhenIdle(topicID, "", "")
		return
	}
	goal := "汇总各方并行产出并给出结论"
	qs, qErr := e.store.GetTopicQueueState(ctx, topicID)
	if e.isAgentActive(topicID, target) || (qErr == nil && qs.Paused) {
		_, _ = e.enqueuePersistentEntry(ctx, store.QueueEntry{
			TopicID:         topicID,
			SourceType:      store.QueueSourceHandoff,
			SourceMessageID: msg.ID,
			Content:         goal,
			PendingTargets:  []string{target},
			Mode:            string(ModeExecute),
			HandoffGoal:     goal,
			HopDepth:        hop,
		})
		return
	}
	_ = e.dispatchTargets(topicID, []string{target}, ModeExecute, msg, false, goal, "", hop, "")
}

func (e *Engine) enqueue(task queuedTask) error {
	key := slotKey{topicID: task.topicID, agentID: task.agentID}

	e.mu.Lock()
	if e.shuttingDown {
		e.mu.Unlock()
		return errors.New("engine is shutting down")
	}
	if g := task.parallel; g != nil && g.stopEpoch != e.topicStopEpoch[task.topicID] {
		e.mu.Unlock()
		return context.Canceled
	}
	s := e.slots[key]
	if s == nil {
		s = &agentSlot{}
		e.slots[key] = s
	}
	if !task.prioritize && len(s.queue) >= MaxQueueDepth {
		e.mu.Unlock()
		return ErrQueueFull
	}
	if task.prioritize && len(s.queue) > 0 {
		s.queue = append([]queuedTask{task}, s.queue...)
	} else {
		s.queue = append(s.queue, task)
	}
	shouldStart := !s.busy
	if shouldStart {
		s.busy = true
		e.wg.Add(1)
	}
	e.mu.Unlock()

	if shouldStart {
		go e.drainSlot(key, s)
	}
	return nil
}

// ActiveTurnInfo returns the active streaming message ID, its channel, and whether
// (topicID, agentID) currently owns an in-flight turn (local or draining in a predecessor).
func (e *Engine) ActiveTurnInfo(topicID, agentID string) (string, store.MessageChannel, bool) {
	if topicID == "" || agentID == "" {
		return "", "", false
	}
	key := slotKey{topicID: topicID, agentID: agentID}
	e.mu.Lock()
	defer e.mu.Unlock()
	if s := e.slots[key]; s != nil && s.busy {
		return s.activeMsgID, normalizeChannel(s.activeChannel), true
	}
	if list := e.remoteSlots[key]; len(list) > 0 {
		for _, rs := range list {
			if rs != nil {
				return rs.messageID, normalizeChannel(rs.channel), true
			}
		}
	}
	return "", "", false
}

// ActiveMessageID returns the currently active public streaming message ID for (topicID, agentID), if any.
func (e *Engine) ActiveMessageID(topicID, agentID string) string {
	msgID, ch, active := e.ActiveTurnInfo(topicID, agentID)
	if !active || ch == store.ChannelDM {
		return ""
	}
	return msgID
}

func (e *Engine) drainSlot(key slotKey, s *agentSlot) {
	defer e.wg.Done()

	for {
		e.mu.Lock()
		if len(s.queue) == 0 {
			s.busy = false
			s.active = nil
			lastMsgID := s.activeMsgID
			s.activeMsgID = ""
			s.activeSeg = nil
			s.activeReturnTo = ""
			onDrained := e.onSlotDrained
			delete(e.slots, key)
			stillBusy := e.topicHasBusyLocked(key.topicID, "")
			skipSettle := e.draining || e.shuttingDown || e.pendingParallelFinals[key.topicID] > 0
			e.mu.Unlock()
			if !stillBusy && !skipSettle {
				e.settleWorkingTopicIfIdle(key.topicID)
			}
			if onDrained != nil {
				onDrained(key.topicID, key.agentID, lastMsgID)
			}
			if !skipSettle {
				e.tryDrainTopic(key.topicID)
			}
			return
		}
		task := s.queue[0]
		s.queue = s.queue[1:]
		runCtx, cancel := context.WithCancel(context.Background())
		readyCh := make(chan struct{})
		s.active = cancel
		s.handle = nil
		s.handleReady = readyCh
		s.activeChannel = task.replyChannel
		s.activeMsgID = ""
		s.activeSeg = nil
		s.activeParallel = task.parallel
		s.activeReturnTo = task.returnToAgentID
		s.dmSentTargets = map[slotKey]bool{}
		s.pingReason = ""
		s.pendingAction = nil
		s.proposedApproval = false
		s.cancelReason = ""
		s.cancelTopicNote = ""
		s.startedAt = time.Now().UTC()
		s.lastEventAt = time.Time{}
		s.lastActivity = "启动中"
		s.recentTools = nil
		s.recentPaths = nil
		s.liveTail = ""
		s.hopDepth = task.hopDepth
		e.mu.Unlock()

		// If any predecessor instance is still draining this (topic, agent) slot,
		// wait until all upstream turns for it finish before starting a new local CLI session.
		aborted := false
		for {
			waitCh := e.remoteSlotDone(key)
			if waitCh == nil {
				break
			}
			select {
			case <-waitCh:
			case <-runCtx.Done():
				cancel()
				aborted = true
			}
			if aborted {
				break
			}
		}
		status, suppress := store.StatusInterrupted, false
		if !aborted {
			status, suppress = e.executeTask(runCtx, s, task)
		}
		cancel()
		e.mu.Lock()
		if s.handleReady != nil {
			select {
			case <-s.handleReady:
			default:
				close(s.handleReady)
			}
			s.handleReady = nil
		}
		e.finishLocked(task, status, suppress)
		s.active = nil
		s.activeParallel = nil
		s.handle = nil
		s.activeReturnTo = ""
		s.dmSentTargets = nil
		s.pingReason = ""
		s.pendingAction = nil
		s.proposedApproval = false
		s.lastEventAt = time.Time{}
		s.lastActivity = ""
		s.recentTools = nil
		s.recentPaths = nil
		s.liveTail = ""
		s.hopDepth = 0
		e.mu.Unlock()
	}
}

func (e *Engine) executeTask(ctx context.Context, slot *agentSlot, task queuedTask) (status store.MessageStatus, suppressReturn bool) {
	defer func() {
		if status == "" {
			if ctx.Err() != nil {
				status = store.StatusInterrupted
			} else {
				status = store.StatusError
			}
		}
	}()
	agent, err := e.store.GetResolvedAgent(ctx, task.agentID)
	if err != nil {
		e.updateTopicStatus(task.topicID, store.TopicError, fmt.Sprintf("未找到成员 %q", task.agentID))
		return
	}
	tp, err := e.store.GetTopic(ctx, task.topicID)
	if err != nil {
		return
	}
	runner, err := e.runners.Get(agent.Adapter)
	if err != nil {
		e.updateTopicStatus(task.topicID, store.TopicError, err.Error())
		return
	}

	allAgents, _ := e.listResolvedAgents(ctx)
	agentNames := map[string]string{}
	for _, a := range allAgents {
		agentNames[a.ID] = a.DisplayName
	}

	sess, _ := e.store.GetAgentSession(ctx, task.topicID, agent.ID)
	sessLastEffort := sess.LastEffort
	var recordedLastEffort string

	apiURL, binPath, dataPath := e.getCLIEnv()
	var commonsSchema []string
	if apiURL != "" && dataPath != "" {
		schemaCtx, cancelSchema := context.WithTimeout(ctx, 2*time.Second)
		commonsSchema, _ = store.CommonsSchema(schemaCtx, dataPath)
		cancelSchema()
	}
	e.mu.Lock()
	fallbackInstrFn := e.fallbackInstructionsFn
	companionPromptFn := e.companionPromptFn
	friendsPromptFn := e.friendsPromptFn
	e.mu.Unlock()
	var fallbackInstr string
	if fallbackInstrFn != nil {
		fallbackInstr = fallbackInstrFn(agent.Adapter)
	}
	turnLocale := e.resolvedLocale(ctx)
	lineage := e.buildTopicLineage(ctx, tp)
	sysPrompt := BuildSystemPromptWithLineageAndLocale(agent, tp, allAgents, apiURL != "", commonsSchema, fallbackInstr, lineage, turnLocale)
	var compCtx string
	if companionPromptFn != nil {
		if compCtx = strings.TrimSpace(companionPromptFn(agent.ID, tp.ID)); compCtx != "" {
			sysPrompt += "\n\n" + compCtx
		}
	}
	if apiURL != "" && friendsPromptFn != nil {
		if frCtx := strings.TrimSpace(friendsPromptFn(turnLocale)); frCtx != "" {
			sysPrompt += "\n\n" + frCtx
		}
	}
	var concurrentPeers []ConcurrentPeerHint
	if apiURL != "" {
		concurrentPeers = e.SameProjectActivePeers(ctx, tp, agentNames)
	}

	snapshot := BuildDynamicContextSnapshot(agent, tp, allAgents, compCtx, fallbackInstr)
	sessLastContextHash := sess.LastContextHash
	spec, _ := runtime.FindSpec(agent.Adapter)
	preparePrompt := func(cliSessID string) (TurnPromptResult, int64) {
		allMsgs, _ := e.store.ListMessages(ctx, task.topicID, 0)
		var seenIDs map[string]bool
		if cliSessID != "" {
			seenIDs, _ = e.store.ListSeenMessageIDs(ctx, task.topicID, agent.ID)
		}
		seenAtStart := task.trigger.Seq
		for _, m := range allMsgs {
			if m.Status != store.StatusStreaming && m.Seq > seenAtStart {
				seenAtStart = m.Seq
			}
		}
		res := BuildTurnPromptDetailedForLocale(
			agent,
			agentNames,
			allMsgs,
			seenIDs,
			cliSessID != "",
			task.trigger,
			task.critique,
			task.handoffGoal,
			turnLocale,
			concurrentPeers...,
		)
		latestTP := tp
		if fresh, gErr := e.store.GetTopic(ctx, task.topicID); gErr == nil {
			latestTP = fresh
		}
		if goalPrefix := formatEndlessGoalPrefixForLocale(latestTP, agent, task.trigger, turnLocale); goalPrefix != "" {
			if strings.TrimSpace(res.Prompt) != "" {
				res.Prompt = goalPrefix + "\n\n" + res.Prompt
			} else {
				res.Prompt = goalPrefix
			}
		}
		if refHints := e.resolveReferencedTopicHints(ctx, task.topicID, task.trigger.Content); len(refHints) > 0 {
			if refBlock := formatReferencedTopicsBlockForLocale(refHints, turnLocale); refBlock != "" {
				res.Prompt += "\n\n" + refBlock
			}
		}
		if hint := formatTopicTitleHintForLocale(latestTP, task.trigger, turnLocale); hint != "" {
			res.Prompt += "\n\n" + hint
		}
		if task.endlessRound > 0 {
			res.Prompt += "\n\n" + formatEndlessContinuationHint(
				task.endlessRound,
				task.endlessFreshSession,
				strings.TrimSpace(latestTP.EndlessGoal) != "",
				turnLocale,
			)
		}
		if langHint := formatTurnLanguageDirective(turnLocale, task.trigger.Channel == store.ChannelDM); langHint != "" {
			if strings.TrimSpace(res.Prompt) != "" {
				res.Prompt += "\n\n" + langHint
			} else {
				res.Prompt = langHint
			}
		}
		if idAnchor := formatTurnIdentityAnchorForLocale(agent, latestTP, task.trigger, turnLocale); idAnchor != "" {
			if strings.TrimSpace(res.Prompt) != "" {
				res.Prompt += "\n\n" + idAnchor
			} else {
				res.Prompt = idAnchor
			}
		}
		if cliSessID == "" {
			sessLastContextHash = ""
		} else {
			res.Prompt = snapshot.forTurn(sessLastContextHash, turnLocale, spec.SystemPromptMode) + res.Prompt
		}
		return res, seenAtStart
	}

	requestedSessID := sess.CLISessionID
	promptRes, seenAtStart := preparePrompt(requestedSessID)

	cwd := ""
	var additionalDirs []string
	if len(tp.Projects) > 0 {
		cwd = tp.Projects[0].Path
		for _, p := range tp.Projects[1:] {
			if p.Path != "" && p.Path != cwd {
				additionalDirs = append(additionalDirs, p.Path)
			}
		}
	}

	channel := task.replyChannel
	if channel == "" {
		channel = store.ChannelPublic
	}

	createRec := store.Message{
		TopicID:          task.topicID,
		Channel:          channel,
		SenderType:       store.SenderAgent,
		SenderName:       agent.DisplayName,
		AgentID:          agent.ID,
		RecipientAgentID: task.replyToAgentID,
		RoutingNote:      task.routingNote,
		Status:           store.StatusStreaming,
		TriggerMessageID: task.trigger.ID,
		HopDepth:         task.hopDepth,
	}
	if channel == store.ChannelDM && task.replyToTopicID != "" && task.replyToTopicID != task.topicID {
		createRec.PeerTopicID = task.replyToTopicID
		createRec.PeerTopicTitle = task.replyToTopicTitle
		createRec.PeerDirection = store.PeerDirOut
	}
	msg, err := e.store.CreateMessage(context.Background(), createRec)
	if err != nil {
		return
	}

	e.mu.Lock()
	initStartedAt := slot.startedAt
	e.mu.Unlock()
	workingData := map[string]any{"agentId": agent.ID, "status": "working", "messageId": msg.ID}
	if !initStartedAt.IsZero() {
		workingData["startedAt"] = initStartedAt.Format(time.RFC3339Nano)
	}
	e.broker.Publish(task.topicID, SSEEvent{
		Type: "agent_status",
		Data: workingData,
	})
	e.broker.Publish(task.topicID, SSEEvent{Type: "message_created", Data: msg})

	var runEnv map[string]string
	if apiURL != "" {
		if binPath == "" {
			binPath = "clowder"
		}
		runEnv = map[string]string{
			"CLOWDER_API_URL":    apiURL,
			"CLOWDER_TOPIC_ID":   task.topicID,
			"CLOWDER_MESSAGE_ID": msg.ID,
			"CLOWDER_AGENT_ID":   agent.ID,
			"CLOWDER_BIN":        binPath,
			"CLOWDER_DATA_PATH":  dataPath,
			"CLOWDER_LOCALE":     string(turnLocale),
		}
	}
	if visualDir, vErr := TopicVisualDir(dataPath, task.topicID); vErr == nil && visualDir != "" {
		if mkErr := os.MkdirAll(visualDir, 0700); mkErr == nil {
			if runEnv == nil {
				runEnv = map[string]string{}
			}
			runEnv["CLOWDER_VISUAL_DIR"] = visualDir
			runEnv["ORCA_CHAT_SCRATCH_DIR"] = visualDir
		}
	}
	if attDir, aErr := TopicAttachmentsDir(dataPath, task.topicID); aErr == nil && attDir != "" {
		if info, statErr := os.Stat(attDir); statErr == nil && info.IsDir() {
			if attDir != cwd {
				additionalDirs = append(additionalDirs, attDir)
			}
		}
	}

	baseTriggerAttachments := toRuntimeAttachments(task.trigger.Attachments)
	if task.trigger.SenderType == store.SenderUser && task.trigger.Content != "" {
		refDirs, refImgs := extractReferencedLocalPaths(task.trigger.Content, cwd, additionalDirs, baseTriggerAttachments)
		if len(refDirs) > 0 {
			additionalDirs = append(additionalDirs, refDirs...)
		}
		if len(refImgs) > 0 {
			baseTriggerAttachments = append(baseTriggerAttachments, refImgs...)
		}
	}

	retryDelays := e.getTransientRetryDelays()
	nextRetryDecision := func(cls ClassifiedError, rawErr string, resumeMidTurn bool, curRetries int) (time.Duration, string, bool) {
		if !cls.Retryable {
			return 0, "", false
		}
		if e.isTopicEndlessActive(ctx, task.topicID) {
			nextAttempt := curRetries + 1
			delay := e.endlessRetryDelay(nextAttempt)
			return delay, formatEndlessRetryStepInput(cls, rawErr, nextAttempt, delay, resumeMidTurn), true
		}
		if curRetries < len(retryDelays) {
			nextAttempt := curRetries + 1
			delay := retryDelays[nextAttempt-1]
			return delay, formatRetryStepInput(cls, rawErr, nextAttempt, len(retryDelays), delay, resumeMidTurn), true
		}
		return 0, "", false
	}

	var executedAccount string
	var stripEnv []string
	var accountBindErr error
	e.mu.Lock()
	beforeHook := e.beforeRunHook
	e.mu.Unlock()
	if beforeHook != nil {
		binding, bErr := beforeHook(ctx, agent)
		if bErr != nil {
			accountBindErr = bErr
		} else {
			executedAccount = strings.TrimSpace(binding.AccountLabel)
			if binding.ResetSession && requestedSessID != "" {
				requestedSessID = ""
				promptRes, seenAtStart = preparePrompt("")
			}
			if len(binding.ExtraEnv) > 0 {
				if runEnv == nil {
					runEnv = map[string]string{}
				}
				for k, v := range binding.ExtraEnv {
					runEnv[k] = v
				}
			}
			stripEnv = binding.StripEnv
			if binding.Cleanup != nil {
				defer binding.Cleanup()
			}
		}
	}

	sb := e.registerStream(task.topicID, msg.ID)
	seg := newRunSegment(e, slot, task, msg, channel, sb)
	e.mu.Lock()
	slot.activeMsgID = msg.ID
	slot.activeSeg = seg
	e.mu.Unlock()
	defer func() {
		e.unregisterStream(seg.currentMsgID())
		e.mu.Lock()
		if slot.activeSeg == seg {
			slot.activeSeg = nil
		}
		e.mu.Unlock()
	}()

	stopFlush := make(chan struct{})
	flushDone := make(chan struct{})
	var flushOnce sync.Once
	stopFlusher := func() {
		flushOnce.Do(func() {
			close(stopFlush)
			<-flushDone
		})
	}
	defer stopFlusher()

	go func() {
		defer close(flushDone)
		ticker := time.NewTicker(time.Second)
		defer ticker.Stop()
		for {
			select {
			case <-stopFlush:
				return
			case <-ticker.C:
				seg.flush()
			case <-seg.flushSignal():
				seg.flush()
			}
		}
	}()

	var (
		initialRequestedSessID = requestedSessID
		newSessID              = requestedSessID
		persistedSessID        = sess.CLISessionID
		accUsage               store.Usage
		hasAccUsage            bool
		requestedModel         = strings.TrimSpace(agent.Model)
		reroutedFromModel      string
		modelRerouted          bool
		observedModel          string
		observedEffort         string
		effectiveEffort        string
		effortSource           string
		lastPublishedUsage     store.Usage
		turnStart              = time.Now()
		firstContentAt         time.Time
		toolUseCount           int
		attempt                int
		hasModelProgress       bool
		hasNonWhitespaceText   bool
		hasThinking            bool
		retriedFresh           bool
		quotaFailoverTried     bool
		transientRetries       int
		emptyReplyRetries      int
		currentPrompt          = promptRes.Prompt
		currentAttachments     = append([]runtime.Attachment(nil), baseTriggerAttachments...)
		errText                string
		errPhase               = "执行出错"
		finalCls               ClassifiedError
	)

	mergeUsage := func(src *store.Usage) {
		if src == nil {
			return
		}
		hasAccUsage = true
		accUsage.InputTokens += src.InputTokens
		accUsage.OutputTokens += src.OutputTokens
		accUsage.CacheReadTokens += src.CacheReadTokens
		accUsage.CacheWriteTokens += src.CacheWriteTokens
		accUsage.ReasoningTokens += src.ReasoningTokens
		accUsage.CostUSD += src.CostUSD
		accUsage.DurationMS += src.DurationMS
		if strings.TrimSpace(src.Model) != "" {
			accUsage.Model = strings.TrimSpace(src.Model)
		}
	}

	publishLiveUsage := func(liveAttempt *store.Usage) {
		liveModel := strings.TrimSpace(observedModel)
		if liveModel == "" {
			liveModel = requestedModel
		}
		liveRequested := strings.TrimSpace(reroutedFromModel)
		if liveRequested == "" {
			liveRequested = requestedModel
		}
		liveEffort := strings.TrimSpace(observedEffort)
		if liveEffort == "" {
			liveEffort = strings.TrimSpace(effectiveEffort)
		}
		liveEffortSource := effortSource
		if liveEffort != "" && liveEffortSource == "" {
			liveEffortSource = "default"
		}
		adapter := strings.TrimSpace(agent.Adapter)
		live := store.Usage{
			Adapter:         adapter,
			Account:         executedAccount,
			Model:           liveModel,
			RequestedModel:  liveRequested,
			ReasoningEffort: liveEffort,
			EffortSource:    liveEffortSource,
		}
		live.InputTokens = accUsage.InputTokens
		live.OutputTokens = accUsage.OutputTokens
		live.CacheReadTokens = accUsage.CacheReadTokens
		live.CacheWriteTokens = accUsage.CacheWriteTokens
		live.ReasoningTokens = accUsage.ReasoningTokens
		if liveAttempt != nil {
			live.InputTokens += liveAttempt.InputTokens
			live.OutputTokens += liveAttempt.OutputTokens
			live.CacheReadTokens += liveAttempt.CacheReadTokens
			live.CacheWriteTokens += liveAttempt.CacheWriteTokens
			live.ReasoningTokens += liveAttempt.ReasoningTokens
		}
		if live == lastPublishedUsage {
			return
		}
		lastPublishedUsage = live
		seg.setUsage(&live)
	}

	recordRecoveryStep := func(stepID, toolName, input, rawDetail string, delay time.Duration) bool {
		startNow := time.Now().UTC()
		useEv := store.ToolEvent{
			ID:        stepID,
			Type:      "tool_use",
			ToolName:  toolName,
			Input:     input,
			Status:    "pending",
			Timestamp: startNow,
		}
		useMsgID, useRev, stampedUse := seg.appendToolUse(useEv)
		e.mu.Lock()
		slot.lastActivity = input
		e.mu.Unlock()
		e.broker.Publish(task.topicID, SSEEvent{
			Type: "tool_event",
			Data: map[string]any{"messageId": useMsgID, "agentId": agent.ID, "event": stampedUse, "rev": useRev},
		})

		if delay > 0 {
			timer := time.NewTimer(delay)
			select {
			case <-timer.C:
			case <-ctx.Done():
				timer.Stop()
				doneNow := time.Now().UTC()
				resEv := store.ToolEvent{
					ID:         stepID,
					Type:       "tool_result",
					ToolName:   toolName,
					Output:     "已取消自动重试",
					Status:     "error",
					DurationMS: doneNow.Sub(startNow).Milliseconds(),
					Timestamp:  doneNow,
				}
				resMsgID, resRev, stampedRes := seg.appendToolResult(resEv)
				e.broker.Publish(task.topicID, SSEEvent{
					Type: "tool_event",
					Data: map[string]any{"messageId": resMsgID, "agentId": agent.ID, "event": stampedRes, "rev": resRev},
				})
				return false
			}
		}

		doneNow := time.Now().UTC()
		durMS := doneNow.Sub(startNow).Milliseconds()
		if durMS < 0 {
			durMS = 0
		}
		resEv := store.ToolEvent{
			ID:         stepID,
			Type:       "tool_result",
			ToolName:   toolName,
			Output:     rawDetail,
			Status:     "ok",
			DurationMS: durMS,
			Timestamp:  doneNow,
		}
		resMsgID, resRev, stampedRes := seg.appendToolResult(resEv)
		e.broker.Publish(task.topicID, SSEEvent{
			Type: "tool_event",
			Data: map[string]any{"messageId": resMsgID, "agentId": agent.ID, "event": stampedRes, "rev": resRev},
		})
		return true
	}

	applog.Info("engine", "turn.start",
		"topic", applog.ShortID(task.topicID),
		"agent", agent.ID,
		"adapter", agent.Adapter,
		"model", agent.Model,
		"trigger", task.trigger.SenderType,
		"channel", channel,
		"resume", requestedSessID != "",
		"account", executedAccount,
	)

	for {
		if accountBindErr != nil {
			errText = accountBindErr.Error()
			errPhase = "账号准备失败"
			break
		}
		errText = ""
		var attemptUsage *store.Usage
		seg.resetActiveThinking()
		toolStarts := map[string]time.Time{}
		toolUses := map[string]toolUseRecord{}
		runReqSessID := requestedSessID
		var runEffort string
		runEffort, recordedLastEffort, effectiveEffort, effortSource = e.resolveTurnEffort(ctx, tp, agent, runReqSessID, sessLastEffort, task.effortOverride)
		publishLiveUsage(attemptUsage)

		handle, runErr := runner.Run(ctx, runtime.RunRequest{
			AgentID:          agent.ID,
			Model:            agent.Model,
			ReasoningEffort:  runEffort,
			CodexServiceTier: agent.CodexServiceTier,
			Cwd:              cwd,
			AdditionalDirs:   additionalDirs,
			SessionID:        runReqSessID,
			SystemPrompt:     sysPrompt,
			Prompt:           currentPrompt,
			Attachments:      currentAttachments,
			Env:              runEnv,
			StripEnv:         stripEnv,
		})
		if runErr != nil {
			if ctx.Err() != nil {
				break
			}
			cls := ClassifyRuntimeError(runErr, "")
			if runReqSessID != "" && !retriedFresh && !hasModelProgress && cls.SessionExpired {
				_ = e.store.ClearAgentSession(context.Background(), task.topicID, agent.ID)
				requestedSessID = ""
				newSessID = ""
				persistedSessID = ""
				sessLastEffort = ""
				retriedFresh = true
				promptRes, seenAtStart = preparePrompt("")
				currentPrompt = promptRes.Prompt
				currentAttachments = append([]runtime.Attachment(nil), baseTriggerAttachments...)
				recordRecoveryStep("session-rebuild-1", "会话重建", "历史会话不可恢复，已自动用完整上下文重建", runErr.Error(), 0)
				applog.Warn("engine", "session.rebuild", "topic", applog.ShortID(task.topicID), "agent", agent.ID, "adapter", agent.Adapter, "phase", "start", "err", runErr)
				attempt++
				continue
			}
			resumeMidTurn := hasModelProgress && newSessID != ""
			if !hasModelProgress || newSessID != "" || e.isTopicEndlessActive(ctx, task.topicID) {
				if delay, stepInput, ok := nextRetryDecision(cls, runErr.Error(), resumeMidTurn, transientRetries); ok {
					transientRetries++
					applog.Warn("engine", "turn.retry", "topic", applog.ShortID(task.topicID), "agent", agent.ID, "adapter", agent.Adapter, "attempt", transientRetries, "kind", cls.Kind, "delay", delay, "resumeMid", resumeMidTurn, "err", runErr)
					if !recordRecoveryStep(fmt.Sprintf("retry-%d", transientRetries), "自动重试", stepInput, runErr.Error(), delay) {
						break
					}
					if resumeMidTurn {
						requestedSessID = newSessID
						currentPrompt = buildTransientContinuePrompt(cls, runErr.Error())
						currentAttachments = nil
						seg.markSegSep()
					}
					attempt++
					continue
				}
			}
			errText = runErr.Error()
			errPhase = "启动失败"
			finalCls = cls
			break
		}

		e.mu.Lock()
		slot.handle = handle
		if slot.handleReady != nil {
			select {
			case <-slot.handleReady:
			default:
				close(slot.handleReady)
			}
		}
		e.mu.Unlock()

		progressEmitter := newToolProgressEmitter(toolProgressSSEThrottle, func(payload map[string]any) {
			e.broker.Publish(task.topicID, SSEEvent{
				Type: "tool_progress",
				Data: payload,
			})
		})
		lastEmptyProgressEmit := map[string]time.Time{}
		var (
			activeCLIRetryID    string
			activeCLIRetryStart time.Time
			cliRetrySeq         int
		)
		closeActiveCLIRetry := func(now time.Time, ok bool, detail string) {
			if activeCLIRetryID == "" {
				return
			}
			durMS := now.Sub(activeCLIRetryStart).Milliseconds()
			if durMS < 0 {
				durMS = 0
			}
			st := "ok"
			if !ok {
				st = "error"
			}
			resEv := store.ToolEvent{
				ID:         activeCLIRetryID,
				Type:       "tool_result",
				ToolName:   "自动重试",
				Output:     detail,
				Status:     st,
				DurationMS: durMS,
				Timestamp:  now,
			}
			resMsgID, resRev, stampedRes := seg.appendToolResult(resEv)
			e.broker.Publish(task.topicID, SSEEvent{
				Type: "tool_event",
				Data: map[string]any{"messageId": resMsgID, "agentId": agent.ID, "event": stampedRes, "rev": resRev},
			})
			activeCLIRetryID = ""
			activeCLIRetryStart = time.Time{}
		}

		for ev := range handle.Events() {
			switch ev.Kind {
			case runtime.EventSessionInit:
				if agent.CodexServiceTier == "priority" && ev.ServiceTier != nil && *ev.ServiceTier != "priority" {
					if _, seen := e.fastNotices.LoadOrStore([2]string{agent.ID, ev.SessionID}, true); !seen {
						e.publishSystemNotice(task.topicID, fmt.Sprintf("@%s 本轮未启用 Fast，任务继续运行", agent.Name))
					}
				}
				now := time.Now().UTC()
				if ev.SessionID != "" {
					newSessID = ev.SessionID
					if ev.SessionID != persistedSessID {
						if err := e.store.UpsertAgentSession(context.Background(), store.AgentSession{
							TopicID:      task.topicID,
							AgentID:      agent.ID,
							CLISessionID: ev.SessionID,
							LastSeenSeq:  sess.LastSeenSeq,
							LastEffort:   sessLastEffort,
						}); err == nil {
							persistedSessID = ev.SessionID
						}
					}
				}
				if m := strings.TrimSpace(ev.Model); m != "" {
					if requestedModel == "" {
						requestedModel = m
					}
					if !modelRerouted {
						observedModel = m
					}
				}
				if eff := strings.TrimSpace(ev.ReasoningEffort); eff != "" && (effectiveEffort == "" || effortSource == "default") {
					observedEffort = eff
				}
				publishLiveUsage(attemptUsage)
				e.mu.Lock()
				slot.lastEventAt = now
				startedAt := slot.startedAt
				e.mu.Unlock()
				statusData := map[string]any{
					"agentId":     agent.ID,
					"status":      "working",
					"messageId":   seg.currentMsgID(),
					"lastEventAt": now.Format(time.RFC3339Nano),
				}
				if !startedAt.IsZero() {
					statusData["startedAt"] = startedAt.Format(time.RFC3339Nano)
				}
				e.broker.Publish(task.topicID, SSEEvent{
					Type: "agent_status",
					Data: statusData,
				})
			case runtime.EventModelUpdate:
				now := time.Now().UTC()
				if fm := strings.TrimSpace(ev.FromModel); fm != "" {
					reroutedFromModel = fm
					modelRerouted = true
				}
				if m := strings.TrimSpace(ev.Model); m != "" {
					observedModel = m
				}
				if eff := strings.TrimSpace(ev.ReasoningEffort); eff != "" {
					observedEffort = eff
				}
				e.mu.Lock()
				slot.lastEventAt = now
				e.mu.Unlock()
				publishLiveUsage(attemptUsage)
			case runtime.EventTextDelta:
				now := time.Now().UTC()
				closeActiveCLIRetry(now, true, "已恢复响应")
				if ev.Text != "" {
					if firstContentAt.IsZero() {
						firstContentAt = time.Now()
					}
					if strings.TrimSpace(ev.Text) != "" {
						hasModelProgress = true
						hasNonWhitespaceText = true
					}
				}
				evMsgID, sepRev, rev, tail := seg.appendTextDelta(ev.Text, maxLiveTailRunes)
				if sepRev > 0 {
					e.broker.Publish(task.topicID, SSEEvent{
						Type: "delta",
						Data: map[string]any{"messageId": evMsgID, "agentId": agent.ID, "kind": "text", "text": "\n\n", "rev": sepRev, "timestamp": now.Format(time.RFC3339Nano)},
					})
				}
				e.mu.Lock()
				slot.lastEventAt = now
				slot.lastActivity = "正在输出回复"
				slot.liveTail = tail
				e.mu.Unlock()
				e.broker.Publish(task.topicID, SSEEvent{
					Type: "delta",
					Data: map[string]any{"messageId": evMsgID, "agentId": agent.ID, "kind": "text", "text": ev.Text, "rev": rev, "timestamp": now.Format(time.RFC3339Nano)},
				})
			case runtime.EventThinkingDelta:
				now := time.Now().UTC()
				closeActiveCLIRetry(now, true, "已恢复响应")
				if ev.Text != "" {
					if firstContentAt.IsZero() {
						firstContentAt = time.Now()
					}
					hasModelProgress = true
					if strings.TrimSpace(ev.Text) != "" {
						hasThinking = true
					}
				}
				evMsgID, thinkStepID, rev := seg.appendThinking(ev.Text, now)
				e.mu.Lock()
				slot.lastEventAt = now
				if slot.lastActivity == "" || slot.lastActivity == "启动中" {
					slot.lastActivity = "正在思考"
				}
				e.mu.Unlock()
				deltaData := map[string]any{
					"messageId": evMsgID,
					"agentId":   agent.ID,
					"kind":      "thinking",
					"text":      ev.Text,
					"rev":       rev,
					"timestamp": now.Format(time.RFC3339Nano),
				}
				if thinkStepID != "" {
					deltaData["stepId"] = thinkStepID
				}
				e.broker.Publish(task.topicID, SSEEvent{
					Type: "delta",
					Data: deltaData,
				})
			case runtime.EventToolUse:
				now := time.Now().UTC()
				closeActiveCLIRetry(now, true, "已恢复响应")
				if firstContentAt.IsZero() {
					firstContentAt = time.Now()
				}
				hasModelProgress = true
				toolUseCount++
				toolID := ev.ToolUseID
				if attempt > 0 && toolID != "" {
					toolID = fmt.Sprintf("r%d-%s", attempt, toolID)
				}
				if toolID != "" {
					toolStarts[toolID] = now
					toolUses[toolID] = toolUseRecord{name: ev.ToolName, input: ev.ToolInput}
				}
				te := store.ToolEvent{
					ID:        toolID,
					Type:      "tool_use",
					ToolName:  ev.ToolName,
					Input:     ev.ToolInput,
					Status:    "pending",
					Timestamp: now,
				}
				evMsgID, rev, stampedTE := seg.appendToolUse(te)
				actSummary := summarizeToolActivity(ev.ToolName, ev.ToolInput)
				toolPaths := extractPathsFromToolInput(ev.ToolName, ev.ToolInput, cwd)
				e.mu.Lock()
				slot.lastEventAt = now
				slot.lastActivity = "调用 " + actSummary
				slot.recentTools = append(slot.recentTools, actSummary)
				if len(slot.recentTools) > maxRecentToolsPerSlot {
					slot.recentTools = append([]string(nil), slot.recentTools[len(slot.recentTools)-maxRecentToolsPerSlot:]...)
				}
				if len(toolPaths) > 0 {
					slot.recentPaths = appendRecentPaths(slot.recentPaths, toolPaths, maxRecentPathsPerSlot)
				}
				e.mu.Unlock()
				e.broker.Publish(task.topicID, SSEEvent{
					Type: "tool_event",
					Data: map[string]any{"messageId": evMsgID, "agentId": agent.ID, "event": stampedTE, "rev": rev},
				})
			case runtime.EventToolProgress:
				now := time.Now().UTC()
				toolID := ev.ToolUseID
				if attempt > 0 && toolID != "" {
					toolID = fmt.Sprintf("r%d-%s", attempt, toolID)
				}
				e.mu.Lock()
				slot.lastEventAt = now
				if isSubagentToolName(ev.ToolName) {
					if lastLine := lastNonEmptyLine(ev.ToolOutput); lastLine != "" {
						slot.lastActivity = "子代理 · " + truncateRunes(lastLine, 56)
					}
				}
				startedAt := slot.startedAt
				e.mu.Unlock()
				evMsgID, rev, preview, updated := seg.updateToolProgress(toolID, ev.ToolOutput, ev.ToolOutputReplace)
				if updated {
					progressEmitter.Emit(toolID, map[string]any{
						"messageId": evMsgID,
						"agentId":   agent.ID,
						"toolUseId": toolID,
						"output":    preview,
						"rev":       rev,
						"timestamp": now.Format(time.RFC3339Nano),
					}, now)
				} else if last, ok := lastEmptyProgressEmit[toolID]; !ok || now.Sub(last) >= toolProgressEmptySSEThrottle {
					lastEmptyProgressEmit[toolID] = now
					statusData := map[string]any{
						"agentId":     agent.ID,
						"status":      "working",
						"messageId":   seg.currentMsgID(),
						"lastEventAt": now.Format(time.RFC3339Nano),
					}
					if !startedAt.IsZero() {
						statusData["startedAt"] = startedAt.Format(time.RFC3339Nano)
					}
					e.broker.Publish(task.topicID, SSEEvent{
						Type: "agent_status",
						Data: statusData,
					})
				}
			case runtime.EventToolResult:
				now := time.Now().UTC()
				toolID := ev.ToolUseID
				if attempt > 0 && toolID != "" {
					toolID = fmt.Sprintf("r%d-%s", attempt, toolID)
				}
				progressEmitter.Clear(toolID)
				delete(lastEmptyProgressEmit, toolID)
				var durMS int64
				var useRec toolUseRecord
				if toolID != "" {
					if startedAt, ok := toolStarts[toolID]; ok {
						if d := now.Sub(startedAt).Milliseconds(); d >= 0 {
							durMS = d
						}
						delete(toolStarts, toolID)
					}
					if rec, ok := toolUses[toolID]; ok {
						useRec = rec
						delete(toolUses, toolID)
					}
				}
				effectiveToolName := ev.ToolName
				if effectiveToolName == "" {
					effectiveToolName = useRec.name
				}
				var toolImgs []store.ToolImage
				if ev.ToolStatus != "error" {
					toolImgs = e.persistToolResultImages(task.topicID, effectiveToolName, useRec.input, cwd, ev.ToolImages)
				}
				te := store.ToolEvent{
					ID:         toolID,
					Type:       "tool_result",
					ToolName:   effectiveToolName,
					Output:     ev.ToolOutput,
					Status:     ev.ToolStatus,
					ExitCode:   ev.ToolExitCode,
					DurationMS: durMS,
					Images:     toolImgs,
					Timestamp:  now,
				}
				evMsgID, rev, stampedTE := seg.appendToolResult(te)
				e.mu.Lock()
				slot.lastEventAt = now
				e.mu.Unlock()
				e.broker.Publish(task.topicID, SSEEvent{
					Type: "tool_event",
					Data: map[string]any{"messageId": evMsgID, "agentId": agent.ID, "event": stampedTE, "rev": rev},
				})
			case runtime.EventRetry:
				now := time.Now().UTC()
				phase := strings.ToLower(strings.TrimSpace(ev.RetryPhase))
				if phase == "end" {
					detail := strings.TrimSpace(ev.Err)
					if detail == "" {
						if ev.RetrySuccess {
							detail = "重试成功，继续执行"
						} else {
							detail = "自动重试未成功"
						}
					}
					closeActiveCLIRetry(now, ev.RetrySuccess, detail)
					e.mu.Lock()
					slot.lastEventAt = now
					if ev.RetrySuccess {
						slot.lastActivity = "重试完成，继续执行"
					} else {
						slot.lastActivity = "重试失败"
					}
					e.mu.Unlock()
				} else {
					retryLabel := formatCLIRetrySummary(ev)
					if activeCLIRetryID != "" && ev.RetryAttempt == 0 {
						// Repeated status ticks (e.g. Codex "Reconnecting... 2/3"): update in place.
						detail := strings.TrimSpace(ev.Text)
						if detail == "" {
							detail = retryLabel
						}
						e.mu.Lock()
						slot.lastEventAt = now
						slot.lastActivity = retryLabel
						e.mu.Unlock()
						if evMsgID, rev, preview, updated := seg.updateToolProgress(activeCLIRetryID, detail, true); updated {
							e.broker.Publish(task.topicID, SSEEvent{
								Type: "tool_progress",
								Data: map[string]any{
									"messageId": evMsgID,
									"agentId":   agent.ID,
									"toolUseId": activeCLIRetryID,
									"output":    preview,
									"rev":       rev,
									"timestamp": now.Format(time.RFC3339Nano),
								},
							})
						}
					} else {
						if activeCLIRetryID != "" {
							closeActiveCLIRetry(now, false, "开始下一轮重试")
						}
						cliRetrySeq++
						activeCLIRetryID = fmt.Sprintf("cli-retry-%d-%d", attempt, cliRetrySeq)
						activeCLIRetryStart = now
						useEv := store.ToolEvent{
							ID:        activeCLIRetryID,
							Type:      "tool_use",
							ToolName:  "自动重试",
							Input:     retryLabel,
							Output:    clipToolProgressTail(strings.TrimSpace(ev.Err), maxToolProgressPreviewBytes, maxToolProgressPreviewLines),
							Status:    "pending",
							Timestamp: now,
						}
						evMsgID, rev, stampedTE := seg.appendToolUse(useEv)
						e.mu.Lock()
						slot.lastEventAt = now
						slot.lastActivity = retryLabel
						e.mu.Unlock()
						e.broker.Publish(task.topicID, SSEEvent{
							Type: "tool_event",
							Data: map[string]any{"messageId": evMsgID, "agentId": agent.ID, "event": stampedTE, "rev": rev},
						})
					}
				}
			case runtime.EventUsage:
				now := time.Now().UTC()
				usageModel := strings.TrimSpace(ev.Model)
				if usageModel != "" && !modelRerouted {
					observedModel = usageModel
				}
				if modelRerouted && strings.TrimSpace(observedModel) != "" {
					usageModel = strings.TrimSpace(observedModel)
				}
				attemptUsage = &store.Usage{
					InputTokens:      ev.InputTokens,
					OutputTokens:     ev.OutputTokens,
					CacheReadTokens:  ev.CacheReadTokens,
					CacheWriteTokens: ev.CacheWriteTokens,
					ReasoningTokens:  ev.ReasoningTokens,
					CostUSD:          ev.CostUSD,
					Model:            usageModel,
					DurationMS:       ev.DurationMS,
				}
				e.mu.Lock()
				slot.lastEventAt = now
				e.mu.Unlock()
				publishLiveUsage(attemptUsage)
			case runtime.EventError:
				errText = ev.Err
			}
		}
		progressEmitter.Stop()
		if activeCLIRetryID != "" {
			if errText != "" {
				closeActiveCLIRetry(time.Now().UTC(), false, errText)
			} else {
				closeActiveCLIRetry(time.Now().UTC(), true, "重试结束")
			}
		}
		seg.closeThinking(time.Now().UTC())

		e.mu.Lock()
		if slot.handle == handle {
			slot.handle = nil
		}
		e.mu.Unlock()

		mergeUsage(attemptUsage)

		if ctx.Err() != nil {
			break
		}
		if errText == "" {
			// Guard against silent premature STOP where the model finishes with no
			// visible reply text (e.g. thinking/tools followed by a lone "\n") and
			// no explicit non-prose side effect (handoff/ping/ask/approve/DM/work).
			if channel == store.ChannelPublic && !hasNonWhitespaceText {
				e.mu.Lock()
				hasSideEffect := slot.pendingAction != nil ||
					slot.pingReason != "" ||
					slot.proposedApproval ||
					len(slot.dmSentTargets) > 0
				e.mu.Unlock()
				if !hasSideEffect {
					if curID := seg.currentMsgID(); curID != "" {
						if fresh, gErr := e.store.GetMessage(context.Background(), curID); gErr == nil && len(fresh.WorkRefs) > 0 {
							hasSideEffect = true
						}
					}
				}
				if !hasSideEffect {
					const maxEmptyReplyRetries = 1
					canResume := newSessID != ""
					canRetryFresh := !hasModelProgress && !canResume
					if emptyReplyRetries < maxEmptyReplyRetries && (canResume || canRetryFresh) {
						emptyReplyRetries++
						stepInput := "模型未输出回复正文即提前结束，立即自动续跑 (1/1)"
						rawDetail := "模型未输出有效正文即返回结束信号（仅空白或空回复）"
						applog.Warn("engine", "turn.empty_retry",
							"topic", applog.ShortID(task.topicID),
							"agent", agent.ID,
							"adapter", agent.Adapter,
							"attempt", emptyReplyRetries,
							"resumeMid", canResume,
							"tools", toolUseCount,
							"hasThinking", hasThinking,
						)
						if !recordRecoveryStep(fmt.Sprintf("empty-retry-%d", emptyReplyRetries), "空回复自动续跑", stepInput, rawDetail, 0) {
							break
						}
						seg.clearWhitespaceOnlyContent()
						if canResume {
							requestedSessID = newSessID
							currentPrompt = buildEmptyReplyContinuePrompt(hasThinking || toolUseCount > 0)
							currentAttachments = nil
						}
						seg.markSegSep()
						attempt++
						continue
					}
					errText = "模型未输出回复正文即提前结束回合"
					errPhase = "空回复异常"
					finalCls = ClassifiedError{
						Kind:    ErrorKindTransient,
						Summary: "模型空回复中断",
						Hint:    "发送「继续」即可接着当前进度续跑",
					}
					break
				}
			}
			break
		}

		cls := ClassifyRuntimeError(nil, errText)

		// Reactive quota-exhausted auto-switch: when an unbound member hits HTTP 429 /
		// quota exhaustion before emitting final text, attempt one immediate account switch
		// and restart cleanly on the backup account.
		if cls.Kind == ErrorKindQuotaExhausted && !quotaFailoverTried && !hasNonWhitespaceText {
			quotaFailoverTried = true
			e.mu.Lock()
			qHook := e.onQuotaExhaustedHook
			e.mu.Unlock()
			if qHook != nil {
				if newBinding, switched := qHook(ctx, agent); switched {
					if newBinding.Cleanup != nil {
						defer newBinding.Cleanup()
					}
					if strings.TrimSpace(newBinding.AccountLabel) != "" {
						executedAccount = strings.TrimSpace(newBinding.AccountLabel)
					}
					if len(newBinding.ExtraEnv) > 0 {
						if runEnv == nil {
							runEnv = map[string]string{}
						}
						for k, v := range newBinding.ExtraEnv {
							runEnv[k] = v
						}
					}
					if len(newBinding.StripEnv) > 0 {
						stripEnv = newBinding.StripEnv
					}
					_ = e.store.ClearAgentSession(context.Background(), task.topicID, agent.ID)
					requestedSessID = ""
					newSessID = ""
					persistedSessID = ""
					promptRes, seenAtStart = preparePrompt("")
					currentPrompt = promptRes.Prompt
					currentAttachments = append([]runtime.Attachment(nil), baseTriggerAttachments...)
					stepMsg := "当前账号额度已耗尽，已自动切换至备用账号重试"
					if executedAccount != "" {
						stepMsg = fmt.Sprintf("当前账号额度已耗尽，已自动切换至「%s」重试", executedAccount)
					}
					recordRecoveryStep("quota-failover-1", "自动切号重试", stepMsg, errText, 0)
					applog.Warn("engine", "quota.failover", "topic", applog.ShortID(task.topicID), "agent", agent.ID, "adapter", agent.Adapter, "account", executedAccount)
					attempt++
					continue
				}
			}
		}

		// Async resume failure fallback (e.g. `claude --resume <stale>` or `agy --resume <stale>`
		// exits with error before emitting output): clear the stale binding and retry once with full history.
		if runReqSessID != "" && !retriedFresh && !hasModelProgress && cls.SessionExpired {
			_ = e.store.ClearAgentSession(context.Background(), task.topicID, agent.ID)
			requestedSessID = ""
			newSessID = ""
			persistedSessID = ""
			retriedFresh = true
			promptRes, seenAtStart = preparePrompt("")
			currentPrompt = promptRes.Prompt
			currentAttachments = append([]runtime.Attachment(nil), baseTriggerAttachments...)
			recordRecoveryStep("session-rebuild-1", "会话重建", "历史会话不可恢复，已自动用完整上下文重建", errText, 0)
			applog.Warn("engine", "session.rebuild", "topic", applog.ShortID(task.topicID), "agent", agent.ID, "adapter", agent.Adapter, "phase", "stream", "err", errText)
			attempt++
			continue
		}

		// Bounded transient error recovery (e.g. Google/AGY intermittent NOT_FOUND 404,
		// HTTP 5xx, rate limit/overload, TLS handshake timeout / EOF / stream drop).
		// Pre-output failures retry the original prompt; mid-turn failures safely continue
		// ONLY when we hold a valid CLI session ID so completed tool calls are never duplicated.
		if !hasModelProgress {
			if delay, stepInput, ok := nextRetryDecision(cls, errText, false, transientRetries); ok {
				transientRetries++
				applog.Warn("engine", "turn.retry", "topic", applog.ShortID(task.topicID), "agent", agent.ID, "adapter", agent.Adapter, "attempt", transientRetries, "kind", cls.Kind, "delay", delay, "resumeMid", false, "err", errText)
				if !recordRecoveryStep(fmt.Sprintf("retry-%d", transientRetries), "自动重试", stepInput, errText, delay) {
					break
				}
				// Don't adopt a session ID from a zero-progress failed attempt.
				if persistedSessID != runReqSessID {
					if runReqSessID == "" {
						_ = e.store.ClearAgentSession(context.Background(), task.topicID, agent.ID)
					} else {
						_ = e.store.UpsertAgentSession(context.Background(), store.AgentSession{
							TopicID:      task.topicID,
							AgentID:      agent.ID,
							CLISessionID: runReqSessID,
							LastSeenSeq:  sess.LastSeenSeq,
							LastEffort:   sessLastEffort,
						})
					}
					persistedSessID = runReqSessID
				}
				newSessID = runReqSessID
				requestedSessID = runReqSessID
				attempt++
				continue
			}
		} else if newSessID != "" || e.isTopicEndlessActive(ctx, task.topicID) {
			resumeMidTurn := newSessID != ""
			if delay, stepInput, ok := nextRetryDecision(cls, errText, resumeMidTurn, transientRetries); ok {
				transientRetries++
				applog.Warn("engine", "turn.retry", "topic", applog.ShortID(task.topicID), "agent", agent.ID, "adapter", agent.Adapter, "attempt", transientRetries, "kind", cls.Kind, "delay", delay, "resumeMid", resumeMidTurn, "err", errText)
				if !recordRecoveryStep(fmt.Sprintf("retry-%d", transientRetries), "自动重试", stepInput, errText, delay) {
					break
				}
				if resumeMidTurn {
					requestedSessID = newSessID
					currentPrompt = buildTransientContinuePrompt(cls, errText)
					currentAttachments = nil
				}
				seg.markSegSep()
				attempt++
				continue
			}
		}

		errPhase = "执行出错"
		finalCls = cls
		break
	}

	stopFlusher()
	msg, initialSeq, rawReply, finalThinking, finalTools, segHasProgress, didSplit, allSegMsgIDs := seg.finish()
	cleanReply := strings.TrimSpace(rawReply)

	e.mu.Lock()
	turnPingReason := slot.pingReason
	turnProposedApproval := slot.proposedApproval
	act := slot.pendingAction
	explicit := act != nil && (act.Action == "handoff" || act.Action == "parallel")
	suppressReturn = turnProposedApproval || turnPingReason != "" || explicit
	slot.pendingAction = nil
	cancelReason := slot.cancelReason
	cancelTopicNote := slot.cancelTopicNote
	slot.cancelReason = ""
	slot.cancelTopicNote = ""
	e.mu.Unlock()

	// If a mid-turn steer opened a fresh trailing segment right as the runtime exited
	// cleanly with zero additional output and no work attachments, discard the empty trailing stub.
	if didSplit && !segHasProgress && errText == "" && ctx.Err() == nil {
		freshTail, gErr := e.store.GetMessage(context.Background(), msg.ID)
		if gErr == nil && len(freshTail.WorkRefs) == 0 {
			if dErr := e.store.DeleteMessage(context.Background(), msg.ID); dErr == nil {
				status = store.StatusComplete
				e.unregisterStream(msg.ID)
				if !retriedFresh && initialRequestedSessID != "" && newSessID != "" && newSessID != initialRequestedSessID {
					_ = e.store.ClearAgentSession(context.Background(), task.topicID, agent.ID)
				}
				seenBatch := make([]string, 0, len(promptRes.DeliveredMessageIDs)+len(allSegMsgIDs))
				seenBatch = append(seenBatch, promptRes.DeliveredMessageIDs...)
				for _, id := range allSegMsgIDs {
					if id != "" && id != msg.ID {
						seenBatch = append(seenBatch, id)
					}
				}
				_ = e.store.MarkMessagesSeen(context.Background(), task.topicID, agent.ID, seenBatch)
				_ = e.store.UpsertAgentSession(context.Background(), store.AgentSession{
					TopicID:         task.topicID,
					AgentID:         agent.ID,
					CLISessionID:    newSessID,
					LastSeenSeq:     seenAtStart,
					LastEffort:      recordedLastEffort,
					LastContextHash: snapshot.hash,
				})
				e.broker.Publish(task.topicID, SSEEvent{Type: "message_deleted", Data: map[string]any{"messageId": msg.ID}})
				e.broker.Publish(task.topicID, SSEEvent{Type: "agent_status", Data: map[string]any{"agentId": agent.ID, "status": "idle"}})
				if channel == store.ChannelPublic && act != nil {
					if act.Title != "" {
						e.maybeApplyAgentTopicTitle(task.topicID, act.Title)
					}
					var prevMsg store.Message
					for i := len(allSegMsgIDs) - 1; i >= 0; i-- {
						pid := allSegMsgIDs[i]
						if pid == "" || pid == msg.ID {
							continue
						}
						if loaded, lErr := e.store.GetMessage(context.Background(), pid); lErr == nil {
							prevMsg = loaded
							break
						}
					}
					if prevMsg.ID != "" {
						prevMsg.Action = act
						_ = e.store.UpdateMessage(context.Background(), prevMsg)
						e.broker.Publish(task.topicID, SSEEvent{Type: "message_done", Data: prevMsg})
						if task.parallel == nil || explicit {
							e.handlePostCompletionWithReturn(task.topicID, agent, prevMsg, allAgents, task.returnToAgentID, turnProposedApproval)
						}
						return
					}
				}
				e.settleTopicWhenIdle(task.topicID, agent.ID, "")
				return
			}
		}
	}

	wallMS := time.Since(turnStart).Milliseconds()
	if wallMS < 0 {
		wallMS = 0
	}
	var ttftMS int64
	if !firstContentAt.IsZero() && !firstContentAt.Before(turnStart) {
		ttftMS = firstContentAt.Sub(turnStart).Milliseconds()
	}
	resolvedModel := strings.TrimSpace(observedModel)
	if resolvedModel == "" {
		resolvedModel = strings.TrimSpace(agent.Model)
	}
	reqModel := strings.TrimSpace(reroutedFromModel)
	if reqModel == "" {
		reqModel = requestedModel
	}
	finalEffort := strings.TrimSpace(observedEffort)
	if finalEffort == "" {
		finalEffort = strings.TrimSpace(effectiveEffort)
	}
	finalEffortSource := effortSource
	if finalEffort != "" && finalEffortSource == "" {
		finalEffortSource = "default"
	}
	var usage *store.Usage
	if hasAccUsage {
		u := accUsage
		usage = &u
	} else {
		usage = &store.Usage{}
	}
	if resolvedModel != "" {
		usage.Model = resolvedModel
	}
	if reqModel != "" {
		usage.RequestedModel = reqModel
	}
	if finalEffort != "" {
		usage.ReasoningEffort = finalEffort
		usage.EffortSource = finalEffortSource
	}
	if usage.Adapter == "" {
		usage.Adapter = strings.TrimSpace(agent.Adapter)
	}
	if usage.Account == "" && executedAccount != "" {
		usage.Account = executedAccount
	}
	if usage.DurationMS <= 0 {
		usage.DurationMS = wallMS
	}
	if usage.TTFTMS <= 0 && ttftMS > 0 {
		usage.TTFTMS = ttftMS
	}
	usage.ToolCalls = toolUseCount

	msg.Content = cleanReply
	msg.Thinking = finalThinking
	msg.ToolEvents = finalTools
	msg.Action = act
	msg.PingReason = turnPingReason
	msg.Usage = usage
	msg.PreserveSeq = segHasProgress

	totalRetries := transientRetries + emptyReplyRetries
	switch {
	case ctx.Err() != nil:
		msg.Status = store.StatusInterrupted
		if cancelReason != "" {
			msg.ErrorText = cancelReason
		} else {
			msg.ErrorText = errText
		}
		applog.Info("engine", "turn.interrupted",
			"topic", applog.ShortID(task.topicID),
			"agent", agent.ID,
			"adapter", agent.Adapter,
			"dur", time.Duration(wallMS)*time.Millisecond,
			"tools", toolUseCount,
			"reason", msg.ErrorText,
		)
	case errText != "":
		msg.Status = store.StatusError
		msg.ErrorText = formatErrorForUser(finalCls, errText, totalRetries)
		if finalCls.Kind == ErrorKindAuth {
			e.notifyAuthFailure(agent, finalCls.Summary)
		}
		applog.Error("engine", "turn.fail",
			"topic", applog.ShortID(task.topicID),
			"agent", agent.ID,
			"adapter", agent.Adapter,
			"model", resolvedModel,
			"phase", errPhase,
			"kind", finalCls.Kind,
			"retries", totalRetries,
			"dur", time.Duration(wallMS)*time.Millisecond,
			"tools", toolUseCount,
			"err", errText,
		)
	default:
		msg.Status = store.StatusComplete
		msg.ErrorText = ""
		e.notifyTurnSuccess(agent)
		if channel != store.ChannelDM {
			e.notifyMemory(memoryEvent{Kind: "turn", TopicID: task.topicID, AgentID: agent.ID, Project: cwd, Channel: string(channel), MessageID: msg.ID, UserText: task.trigger.Content, AssistantText: msg.Content})
		}
		actName := ""
		if act != nil {
			actName = act.Action
		}
		applog.Info("engine", "turn.done",
			"topic", applog.ShortID(task.topicID),
			"agent", agent.ID,
			"adapter", agent.Adapter,
			"model", resolvedModel,
			"dur", time.Duration(wallMS)*time.Millisecond,
			"ttft", time.Duration(ttftMS)*time.Millisecond,
			"tools", toolUseCount,
			"retries", totalRetries,
			"action", actName,
			"ping", turnPingReason != "",
		)
	}
	status = msg.Status

	if finalized, fErr := e.store.FinalizeMessage(context.Background(), msg); fErr == nil {
		msg = finalized
	} else {
		_ = e.store.UpdateMessage(context.Background(), msg)
	}
	e.unregisterStream(msg.ID)

	watermark := seenAtStart
	if !didSplit && msg.Seq == initialSeq && msg.Seq > watermark {
		watermark = msg.Seq
	}
	if msg.Status == store.StatusComplete {
		// If the CLI silently replaced the session ID mid-flight instead of resuming,
		// drop stale seen markers so the new CLI session recovers prior topic history next turn.
		if !retriedFresh && initialRequestedSessID != "" && newSessID != "" && newSessID != initialRequestedSessID {
			_ = e.store.ClearAgentSession(context.Background(), task.topicID, agent.ID)
		}
		seenBatch := make([]string, 0, len(promptRes.DeliveredMessageIDs)+len(allSegMsgIDs))
		seenBatch = append(seenBatch, promptRes.DeliveredMessageIDs...)
		for _, id := range allSegMsgIDs {
			if id != "" {
				seenBatch = append(seenBatch, id)
			}
		}
		_ = e.store.MarkMessagesSeen(context.Background(), task.topicID, agent.ID, seenBatch)
		_ = e.store.UpsertAgentSession(context.Background(), store.AgentSession{
			TopicID:         task.topicID,
			AgentID:         agent.ID,
			CLISessionID:    newSessID,
			LastSeenSeq:     watermark,
			LastEffort:      recordedLastEffort,
			LastContextHash: snapshot.hash,
		})
	} else if hasModelProgress && newSessID != "" && !finalCls.SessionExpired {
		// Preserve valid CLI session binding when a turn fails or is interrupted AFTER
		// making progress, so a human follow-up ("继续") resumes instead of starting blank.
		if len(promptRes.DeliveredMessageIDs) > 0 {
			_ = e.store.MarkMessagesSeen(context.Background(), task.topicID, agent.ID, promptRes.DeliveredMessageIDs)
		}
		preserveWatermark := sess.LastSeenSeq
		if seenAtStart > preserveWatermark {
			preserveWatermark = seenAtStart
		}
		_ = e.store.UpsertAgentSession(context.Background(), store.AgentSession{
			TopicID:         task.topicID,
			AgentID:         agent.ID,
			CLISessionID:    newSessID,
			LastSeenSeq:     preserveWatermark,
			LastEffort:      recordedLastEffort,
			LastContextHash: snapshot.hash,
		})
	} else if msg.Status == store.StatusError && !hasModelProgress && !finalCls.SessionExpired && initialRequestedSessID != "" && persistedSessID != initialRequestedSessID {
		// Restore the previously known good CLI session ID if a zero-progress failed attempt
		// emitted a different temporary session ID before failing.
		_ = e.store.UpsertAgentSession(context.Background(), store.AgentSession{
			TopicID:      task.topicID,
			AgentID:      agent.ID,
			CLISessionID: initialRequestedSessID,
			LastSeenSeq:  sess.LastSeenSeq,
			LastEffort:   sessLastEffort,
		})
	}

	e.broker.Publish(task.topicID, SSEEvent{Type: "message_done", Data: msg})
	e.mu.Lock()
	hasQueued := len(slot.queue) > 0
	e.mu.Unlock()
	if !(msg.Status == store.StatusInterrupted && hasQueued) {
		e.broker.Publish(task.topicID, SSEEvent{Type: "agent_status", Data: map[string]any{"agentId": agent.ID, "status": "idle"}})
	}

	// Failure bubbles directly to human ("出错了").
	if msg.Status == store.StatusError {
		e.updateTopicStatus(task.topicID, store.TopicError, formatTopicErrorNote(agent.DisplayName, errPhase, finalCls, errText, totalRetries))
		if finalCls.Kind == ErrorKindAuth {
			e.broker.Publish(task.topicID, SSEEvent{
				Type: "auth_required",
				Data: map[string]any{
					"topicId":   task.topicID,
					"messageId": msg.ID,
					"agentId":   agent.ID,
					"agentName": agent.DisplayName,
					"adapter":   agent.Adapter,
					"error":     msg.ErrorText,
				},
			})
		}
		return
	}
	if msg.Status == store.StatusInterrupted && cancelTopicNote != "" && channel != store.ChannelDM {
		ctxBg := context.Background()
		if curTopic, tErr := e.store.GetTopic(ctxBg, task.topicID); tErr == nil && !curTopic.Archived {
			if updated, uErr := e.store.UpdateTopicStatus(ctxBg, task.topicID, store.TopicNeedsReply, cancelTopicNote, cancelTopicNote); uErr == nil {
				e.publishTopicUpdated(updated)
			}
		}
	}
	if msg.Status != store.StatusComplete || ctx.Err() != nil {
		return
	}

	// Quiet DM turn: never triggers public handoffs; if the original peer is still
	// running and we haven't already called `peer send` to them, steer our reply straight back.
	// For cross-topic quiet DM turns, also mirror the reply into the origin topic's DM fold.
	if channel == store.ChannelDM {
		if task.replyToAgentID != "" && strings.TrimSpace(msg.Content) != "" {
			replyTopicID := task.topicID
			isCrossReply := false
			if task.replyToTopicID != "" && task.replyToTopicID != task.topicID {
				replyTopicID = task.replyToTopicID
				isCrossReply = true
			}
			e.mu.Lock()
			alreadySent := slot.dmSentTargets[slotKey{topicID: replyTopicID, agentID: task.replyToAgentID}]
			e.mu.Unlock()
			if !alreadySent {
				replyBody := strings.TrimSpace(msg.Content)
				if isCrossReply {
					backMsg, backErr := e.store.CreateMessage(context.Background(), store.Message{
						TopicID:          replyTopicID,
						Channel:          store.ChannelDM,
						SenderType:       store.SenderAgent,
						SenderName:       agent.DisplayName,
						AgentID:          agent.ID,
						RecipientAgentID: task.replyToAgentID,
						PeerTopicID:      task.topicID,
						PeerTopicTitle:   tp.Title,
						PeerDirection:    store.PeerDirIn,
						Content:          replyBody,
						Status:           store.StatusComplete,
						HopDepth:         task.hopDepth,
					})
					if backErr == nil {
						e.broker.Publish(replyTopicID, SSEEvent{Type: "message_created", Data: backMsg})
						if e.isAgentActive(replyTopicID, task.replyToAgentID) {
							var replySteer string
							if i18n.IsEnglish(turnLocale) {
								replySteer = fmt.Sprintf(
									"[Cross-topic DM Reply · from %s (@%s) in topic \"%s\" (%s)]\n%s",
									agent.DisplayName, agent.ID, tp.Title, task.topicID, replyBody,
								)
							} else {
								replySteer = fmt.Sprintf(
									"[跨话题私聊回复 · 来自话题「%s」(%s) 的 %s (@%s)]\n%s",
									tp.Title, task.topicID, agent.DisplayName, agent.ID, replyBody,
								)
							}
							_, _ = e.trySteerActive(replyTopicID, task.replyToAgentID, replySteer, backMsg.ID, nil)
						}
					}
				} else if e.isAgentActive(task.topicID, task.replyToAgentID) {
					var replySteer string
					if i18n.IsEnglish(turnLocale) {
						replySteer = fmt.Sprintf(
							"[Peer DM Reply · from %s (@%s)]\n%s",
							agent.DisplayName, agent.ID, replyBody,
						)
					} else {
						replySteer = fmt.Sprintf(
							"[同伴私聊回复 · 来自 %s (@%s)]\n%s",
							agent.DisplayName, agent.ID, replyBody,
						)
					}
					_, _ = e.trySteerActive(task.topicID, task.replyToAgentID, replySteer, msg.ID, nil)
				}
			}
		}
		e.settleTopicWhenIdle(task.topicID, agent.ID, "")
		return
	}

	if act != nil && act.Title != "" {
		e.maybeApplyAgentTopicTitle(task.topicID, act.Title)
	}

	// Post-completion trigger chain: explicit action -> optional single-handoff return -> quiet idle.
	if task.parallel == nil || explicit {
		e.handlePostCompletionWithReturn(task.topicID, agent, msg, allAgents, task.returnToAgentID, turnProposedApproval)
	}
	return
}

func (e *Engine) isAgentInActiveDMTurn(topicID, agentID string) bool {
	if strings.TrimSpace(agentID) == "" {
		return false
	}
	e.mu.Lock()
	defer e.mu.Unlock()
	s := e.slots[slotKey{topicID: topicID, agentID: strings.TrimSpace(agentID)}]
	return s != nil && s.busy && s.activeChannel == store.ChannelDM
}

// SetTopicTitle updates a topic title on behalf of an agent (when fromAgentID != "")
// or manually (when fromAgentID == ""). Agent updates never overwrite a manually set
// title, returning applied=false in that case.
func (e *Engine) SetTopicTitle(ctx context.Context, topicID, fromAgentID, rawTitle string) (store.Topic, bool, error) {
	tp, err := e.store.GetTopic(ctx, topicID)
	if err != nil {
		return store.Topic{}, false, err
	}
	if tp.Archived {
		return store.Topic{}, false, errors.New("话题已归档，无法修改标题")
	}
	nextTitle := sanitizeTopicTitle(rawTitle)
	if nextTitle == "" {
		return store.Topic{}, false, errors.New("标题不能为空或占位文本")
	}
	if strings.TrimSpace(fromAgentID) != "" {
		if e.isAgentInActiveDMTurn(topicID, fromAgentID) {
			return tp, false, errors.New("私聊（dm）回合不能修改话题标题")
		}
		if tp.TitleSource == store.TitleSourceManual {
			return tp, false, nil
		}
		if tp.Title == nextTitle && tp.TitleSource == store.TitleSourceAgent {
			return tp, false, nil
		}
		tp.Title = nextTitle
		tp.TitleSource = store.TitleSourceAgent
	} else {
		tp.Title = nextTitle
		tp.TitleSource = store.TitleSourceManual
	}
	updated, err := e.store.UpdateTopic(ctx, tp)
	if err != nil {
		return store.Topic{}, false, err
	}
	e.publishTopicUpdated(updated)
	return updated, true, nil
}

// SetTopicEndlessGoal writes the topic's endless-mode goal. When fromAgentID != "",
// the goal can only be drafted once while empty (and only by the topic lead when set),
// remaining read-only for all agents afterwards.
func (e *Engine) SetTopicEndlessGoal(ctx context.Context, topicID, fromAgentID, rawGoal string) (store.Topic, bool, error) {
	tp, err := e.store.GetTopic(ctx, topicID)
	if err != nil {
		return store.Topic{}, false, err
	}
	if tp.Archived {
		return store.Topic{}, false, errors.New("话题已归档，无法设定目标")
	}
	if !tp.EndlessMode {
		return store.Topic{}, false, errors.New("当前话题未开启无穷模式")
	}
	nextGoal := sanitizeEndlessGoal(rawGoal)
	if nextGoal == "" {
		return store.Topic{}, false, errors.New("目标内容不能为空")
	}
	agentID := strings.TrimSpace(fromAgentID)
	if agentID != "" {
		if e.isAgentInActiveDMTurn(topicID, agentID) {
			return tp, false, errors.New("私聊（dm）回合不能设定无穷模式目标")
		}
		if strings.TrimSpace(tp.EndlessGoal) != "" || strings.TrimSpace(tp.EndlessGoalSource) != "" {
			return tp, false, nil
		}
		if strings.TrimSpace(tp.LeadAgentID) != "" && agentID != strings.TrimSpace(tp.LeadAgentID) {
			return tp, false, errors.New("仅本话题统筹成员可首次起草无穷模式目标")
		}
		updated, ok, err := e.store.SetTopicEndlessGoalIfEmpty(ctx, topicID, nextGoal, store.EndlessGoalSourceAgent)
		if err != nil {
			return store.Topic{}, false, err
		}
		if !ok {
			latest, gErr := e.store.GetTopic(ctx, topicID)
			if gErr == nil {
				return latest, false, nil
			}
			return tp, false, nil
		}
		e.publishTopicUpdated(updated)
		return updated, true, nil
	}
	tp.EndlessGoal = nextGoal
	tp.EndlessGoalSource = store.EndlessGoalSourceManual
	updated, err := e.store.UpdateTopic(ctx, tp)
	if err != nil {
		return store.Topic{}, false, err
	}
	e.publishTopicUpdated(updated)
	return updated, true, nil
}

func sanitizeEndlessGoal(raw string) string {
	s := strings.ReplaceAll(raw, "\r\n", "\n")
	s = strings.TrimSpace(s)
	if s == "" {
		return ""
	}
	const maxRunes = 2000
	runes := []rune(s)
	if len(runes) > maxRunes {
		s = strings.TrimSpace(string(runes[:maxRunes]))
	}
	return s
}

func (e *Engine) maybeApplyAgentTopicTitle(topicID, rawTitle string) {
	_, _, _ = e.SetTopicTitle(context.Background(), topicID, "agent", rawTitle)
}

func sanitizeTopicTitle(raw string) string {
	var line string
	for _, part := range strings.Split(strings.ReplaceAll(raw, "\r\n", "\n"), "\n") {
		p := strings.TrimSpace(part)
		if p != "" {
			line = p
			break
		}
	}
	line = strings.Join(strings.Fields(line), " ")
	line = strings.TrimSpace(strings.Trim(line, "#*`\"'"))
	for _, pair := range [][2]string{{"「", "」"}, {"《", "》"}, {"【", "】"}} {
		if strings.HasPrefix(line, pair[0]) && strings.HasSuffix(line, pair[1]) {
			line = strings.TrimSpace(strings.TrimSuffix(strings.TrimPrefix(line, pair[0]), pair[1]))
		}
	}
	if isPlaceholderTitle(line) {
		return ""
	}
	runes := []rune(line)
	if len(runes) > 36 {
		return string(runes[:36]) + "…"
	}
	return line
}

func (e *Engine) handlePostCompletion(topicID string, speaker store.Agent, reply store.Message, agents []store.Agent) {
	e.handlePostCompletionWithReturn(topicID, speaker, reply, agents, "", false)
}

func (e *Engine) resolveSingleHandoffReturnTarget(topicID, speakerID string, reply store.Message, explicit string, agents []store.Agent) string {
	candidate := strings.TrimSpace(explicit)
	if candidate == "" && strings.TrimSpace(reply.TriggerMessageID) != "" {
		if parent, err := e.store.GetMessage(context.Background(), reply.TriggerMessageID); err == nil && parent.Action != nil {
			if parent.Action.Action == "handoff" && len(parent.Action.Targets) == 1 && parent.Action.Targets[0] == speakerID {
				candidate = strings.TrimSpace(parent.Action.ThenNotify)
			}
		}
	}
	if candidate == "" || strings.EqualFold(candidate, "human") || candidate == speakerID {
		return ""
	}
	for _, a := range agents {
		if a.ID == candidate && a.IsCallable() {
			return a.ID
		}
	}
	return ""
}

func (e *Engine) maybeReturnSingleHandoff(topicID string, speaker store.Agent, reply store.Message, agents []store.Agent, explicitReturn string, suppressReturn bool) bool {
	if suppressReturn || strings.TrimSpace(reply.PingReason) != "" {
		return false
	}
	returnTo := e.resolveSingleHandoffReturnTarget(topicID, speaker.ID, reply, explicitReturn, agents)
	if returnTo == "" {
		return false
	}
	if e.isDraining() {
		if onDel := e.getOnDelegate(); onDel != nil {
			onDel(topicID, speaker.ID, reply.ID)
			return true
		}
	}
	returnGoal := fmt.Sprintf("验收 %s 的产出，决定下一步推进或向人类统一汇报", speaker.DisplayName)
	applog.Info("engine", "handoff.return", "topic", applog.ShortID(topicID), "from", speaker.ID, "to", returnTo, "hop", reply.HopDepth+1)
	qs, qErr := e.store.GetTopicQueueState(context.Background(), topicID)
	if e.isAgentActive(topicID, returnTo) || (qErr == nil && qs.Paused) {
		_, _ = e.enqueuePersistentEntry(context.Background(), store.QueueEntry{
			TopicID:         topicID,
			SourceType:      store.QueueSourceHandoff,
			SourceMessageID: reply.ID,
			SenderName:      speaker.DisplayName,
			Content:         returnGoal,
			PendingTargets:  []string{returnTo},
			Mode:            string(ModeExecute),
			HandoffGoal:     returnGoal,
			HopDepth:        reply.HopDepth + 1,
		})
		return true
	}
	_ = e.dispatchTargets(topicID, []string{returnTo}, ModeExecute, reply, false, returnGoal, "", reply.HopDepth+1, "")
	return true
}

func (e *Engine) handlePostCompletionWithReturn(topicID string, speaker store.Agent, reply store.Message, agents []store.Agent, returnToAgentID string, suppressReturn bool) {
	// Explicit actions.
	if reply.Action != nil {
		switch reply.Action.Action {
		case "done":
			if e.maybeReturnSingleHandoff(topicID, speaker, reply, agents, returnToAgentID, suppressReturn) {
				return
			}
			if e.continueEndlessIfActive(topicID, speaker.ID, &reply) {
				return
			}
			e.settleTopicWhenIdle(topicID, speaker.ID, "")
			return
		case "handoff":
			if len(reply.Action.Targets) == 0 {
				e.settleTopicWhenIdle(topicID, speaker.ID, "")
				return
			}
			if e.isDraining() {
				if onDel := e.getOnDelegate(); onDel != nil {
					onDel(topicID, speaker.ID, reply.ID)
					return
				}
			}
			applog.Info("engine", "handoff", "topic", applog.ShortID(topicID), "from", speaker.ID, "to", reply.Action.Targets[0], "mode", "handoff", "hop", reply.HopDepth+1)
			handoffTarget := reply.Action.Targets[0]
			qs, qErr := e.store.GetTopicQueueState(context.Background(), topicID)
			if e.isAgentActive(topicID, handoffTarget) || (qErr == nil && qs.Paused) {
				summary := strings.TrimSpace(reply.Action.Goal)
				if summary == "" {
					summary = summarizeSteerPreview(reply.Content, nil)
				}
				_, _ = e.enqueuePersistentEntry(context.Background(), store.QueueEntry{
					TopicID:         topicID,
					SourceType:      store.QueueSourceHandoff,
					SourceMessageID: reply.ID,
					SenderName:      speaker.DisplayName,
					Content:         summary,
					PendingTargets:  []string{handoffTarget},
					Mode:            string(ModeExecute),
					HandoffGoal:     reply.Action.Goal,
					HopDepth:        reply.HopDepth + 1,
				})
				return
			}
			_ = e.dispatchTargetsWithOptions(topicID, reply.Action.Targets[:1], ModeExecute, reply, false, reply.Action.Goal, reply.Action.Effort, "", reply.HopDepth+1, reply.Action.ThenNotify, nil)
			return
		case "parallel":
			if len(reply.Action.Targets) == 0 {
				e.settleTopicWhenIdle(topicID, speaker.ID, "")
				return
			}
			if e.isDraining() {
				if onDel := e.getOnDelegate(); onDel != nil {
					onDel(topicID, speaker.ID, reply.ID)
					return
				}
			}
			then := reply.Action.ThenNotify
			if then == "" {
				then = "human"
			}
			applog.Info("engine", "handoff", "topic", applog.ShortID(topicID), "from", speaker.ID, "to", strings.Join(reply.Action.Targets, ","), "mode", "parallel", "hop", reply.HopDepth+1)
			_ = e.dispatchTargetsWithOptions(topicID, reply.Action.Targets, ModeIdeate, reply, false, reply.Action.Goal, reply.Action.Effort, "", reply.HopDepth+1, then, nil)
			return
		}
	}

	// Single-target handoff with --then auto-returns control to coordinator/caller on clean finish.
	if e.maybeReturnSingleHandoff(topicID, speaker, reply, agents, returnToAgentID, suppressReturn) {
		return
	}

	// Default rule: endless mode hands baton back to coordinator; otherwise quiet idle.
	if e.continueEndlessIfActive(topicID, speaker.ID, &reply) {
		return
	}
	e.settleTopicWhenIdle(topicID, speaker.ID, "")
}

func (e *Engine) topicHasBusyLocked(topicID, excludeAgentID string) bool {
	if e.pendingParallelFinals[topicID] > 0 {
		return true
	}
	for k, s := range e.slots {
		if k.topicID != topicID {
			continue
		}
		if excludeAgentID != "" && k.agentID == excludeAgentID {
			if len(s.queue) > 0 {
				return true
			}
			continue
		}
		if s.busy || len(s.queue) > 0 {
			return true
		}
	}
	for k, list := range e.remoteSlots {
		if k.topicID != topicID || len(list) == 0 {
			continue
		}
		if excludeAgentID != "" && k.agentID == excludeAgentID {
			continue
		}
		return true
	}
	return false
}

// settleWorkingTopicIfIdle runs as a safety net when the last slot for a topic drains
// (preventing a parallel sibling race where both slots see each other busy before
// returning to drainSlot). It only transitions if the topic is still in `working`.
func (e *Engine) settleWorkingTopicIfIdle(topicID string) {
	ctx := context.Background()
	tp, err := e.store.GetTopic(ctx, topicID)
	if err != nil || tp.Archived || tp.Status != store.TopicWorking {
		return
	}
	e.mu.Lock()
	_, timerPending := e.endlessTimers[topicID]
	stillBusy := e.topicHasBusyLocked(topicID, "") || timerPending
	e.mu.Unlock()
	if stillBusy {
		return
	}
	if e.continueEndlessIfActive(topicID, "", nil) {
		return
	}
	if tp.NeedsReplyNote != "" {
		if updated, err := e.store.UpdateTopicStatus(ctx, topicID, store.TopicNeedsReply, tp.NeedsReplyNote, tp.NeedsReplyNote); err == nil {
			e.publishTopicUpdated(updated)
		}
	} else {
		if updated, err := e.store.UpdateTopicStatus(ctx, topicID, store.TopicIdle, "", ""); err == nil {
			e.publishTopicUpdated(updated)
		}
	}
}

// settleTopicWhenIdle transitions the topic once no other agents are running or queued.
// If any agent explicitly called PingHuman during the round (`NeedsReplyNote != ""`),
// it lands on `needs_reply` so parallel siblings never overwrite a peer's `@human` ping.
// Otherwise it lands quietly on `idle` while preserving any `error` state.
func (e *Engine) settleTopicWhenIdle(topicID, finishingAgentID, fallbackNote string) {
	e.mu.Lock()
	otherBusy := e.topicHasBusyLocked(topicID, finishingAgentID)
	e.mu.Unlock()

	ctx := context.Background()
	tp, err := e.store.GetTopic(ctx, topicID)
	if err != nil || tp.Archived {
		return
	}
	if otherBusy {
		// Broadcast refreshed unreadCount even while sibling agents are still running.
		e.publishTopicUpdated(tp)
		return
	}
	if tp.NeedsReplyNote != "" {
		if updated, err := e.store.UpdateTopicStatus(ctx, topicID, store.TopicNeedsReply, tp.NeedsReplyNote, tp.NeedsReplyNote); err == nil {
			e.publishTopicUpdated(updated)
		}
	} else if tp.Status != store.TopicError {
		if updated, err := e.store.UpdateTopicStatus(ctx, topicID, store.TopicIdle, fallbackNote, ""); err == nil {
			e.publishTopicUpdated(updated)
		}
	}
}

func (e *Engine) updateTopicStatus(topicID string, status store.TopicStatus, note string) {
	ctx := context.Background()
	tp, err := e.store.GetTopic(ctx, topicID)
	if err != nil || tp.Archived {
		return
	}
	if updated, err := e.store.UpdateTopicStatus(ctx, topicID, status, note, tp.NeedsReplyNote); err == nil {
		e.publishTopicUpdated(updated)
	}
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

func formatCLIRetrySummary(ev runtime.Event) string {
	var parts []string
	switch {
	case ev.RetryAttempt > 0 && ev.RetryMaxAttempts > 0:
		parts = append(parts, fmt.Sprintf("第 %d/%d 次重试", ev.RetryAttempt, ev.RetryMaxAttempts))
	case ev.RetryAttempt > 0:
		parts = append(parts, fmt.Sprintf("第 %d 次重试", ev.RetryAttempt))
	case strings.TrimSpace(ev.Text) != "":
		parts = append(parts, strings.TrimSpace(ev.Text))
	default:
		parts = append(parts, "自动重试中")
	}
	if ev.RetryDelayMS > 0 {
		sec := float64(ev.RetryDelayMS) / 1000.0
		if sec >= 10 {
			parts = append(parts, fmt.Sprintf("%.0fs 后", sec))
		} else {
			parts = append(parts, fmt.Sprintf("%.1fs 后", sec))
		}
	}
	return strings.Join(parts, " · ")
}

func deriveTitle(content string, attachments []store.Attachment) string {
	return deriveTitleForLocale(content, attachments, i18n.LocaleZhCN)
}

func deriveTitleForLocale(content string, attachments []store.Attachment, loc i18n.Locale) string {
	line := strings.TrimSpace(strings.Split(content, "\n")[0])
	runes := []rune(line)
	if len(runes) > 28 {
		return string(runes[:28]) + "…"
	}
	if len(runes) > 0 {
		return line
	}
	if len(attachments) > 0 {
		first := attachments[0]
		prefix := i18n.Pick(loc, "文件", "File")
		if first.IsImage {
			prefix = i18n.Pick(loc, "图片", "Image")
		}
		base := strings.TrimSpace(first.Name)
		if base == "" {
			base = prefix
		}
		title := prefix + " · " + base
		if len(attachments) > 1 {
			if i18n.IsEnglish(loc) {
				title = fmt.Sprintf("%s +%d", title, len(attachments)-1)
			} else {
				title = fmt.Sprintf("%s 等 %d 个", title, len(attachments))
			}
		}
		tr := []rune(title)
		if len(tr) > 28 {
			return string(tr[:28]) + "…"
		}
		return title
	}
	return i18n.Pick(loc, "新话题", "New Topic")
}
