package runtime

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

// ACPRunner is an internal shared Runner for named CLIs that speak the Agent
// Client Protocol (JSON-RPC 2.0 over stdio), such as Antigravity (`agy acp`),
// Grok (`grok agent --no-leader stdio`), DeepSeek DSH (`dsh --profile acp`),
// and Devin (`devin acp`).
type ACPRunner struct {
	ProbeBridgeSteer                              bool
	AllowConcurrentPromptSteer, PreferSessionLoad bool
	onStartupFailure                              func(error) (RunHandle, error)
	Binary                                        string
	Args                                          []string
	BuildArgs                                     func(RunRequest) []string
	ResolveLaunch                                 func() (binary string, args []string, extraEnv map[string]string, err error)
	EnvStrip                                      []string
	// Mode optionally selects an ACP session mode (e.g. "bypass") when advertised.
	Mode string
	// ConfigOptions optionally applies extra ACP session config options by ID
	// (e.g. {"permission": "unrestricted"} for Relay ACP) when advertised.
	ConfigOptions map[string]string
	// ResolveDefaultModel optionally selects a fallback model ID when req.Model is empty
	// (e.g. routing DeepSeek DSH to `deepseek-account` when signed into Desktop without DEEPSEEK_API_KEY).
	ResolveDefaultModel func(meta acpSessionMeta) string
	// TurnUsage optionally reads cumulative token totals and the active model from a local
	// session cache before and after a turn, used only when the ACP stream itself reports no
	// non-zero token usage for the turn (e.g. DeepSeek DSH local projection snapshots).
	TurnUsage func(sessionID string) (acpTokenTotals, string)
	// ObserveTurnModel optionally inspects local runtime metadata for the actual
	// backend response model of the current turn (e.g. Antigravity's local gen_metadata).
	// Called once before session/prompt with init=true to snapshot a baseline cursor,
	// and again on usage updates and turn completion with init=false.
	ObserveTurnModel func(sessionID string, init bool) string
	// NewToolObserver optionally creates a per-turn observer that tracks asynchronous
	// tool lifecycles (such as Antigravity `invoke_subagent`, which completes its ACP
	// call immediately on dispatch while running in a child session).
	NewToolObserver func(sessionID string, emit func(Event)) acpToolObserver
	// InitTimeout optionally overrides the ACP initialize/session handshake timeout (default 30s).
	InitTimeout time.Duration
}

type acpToolObserver interface {
	OnToolUse(toolUseID, toolName, rawInput string)
	InterceptToolResult(toolUseID, toolName, status, output string) bool
	Finish(ctxCanceled bool, emitFinal func(Event))
}

type acpTokenTotals struct {
	InputTokens      int
	OutputTokens     int
	CacheReadTokens  int
	CacheWriteTokens int
}

type acpSelectChoice struct {
	Value       string `json:"value"`
	Name        string `json:"name"`
	Description string `json:"description"`
	Group       string `json:"group,omitempty"`
	GroupName   string `json:"-"`
}

type acpConfigOptionItem struct {
	Value       string            `json:"value"`
	Name        string            `json:"name"`
	Description string            `json:"description"`
	Group       string            `json:"group"`
	Options     []acpSelectChoice `json:"options"`
}

type acpConfigOption struct {
	ID           string                `json:"id"`
	Name         string                `json:"name"`
	Category     string                `json:"category"`
	CurrentValue string                `json:"currentValue"`
	Options      []acpConfigOptionItem `json:"options"`
}

func (o *acpConfigOption) flatChoices() []acpSelectChoice {
	if o == nil || len(o.Options) == 0 {
		return nil
	}
	out := make([]acpSelectChoice, 0, len(o.Options))
	for _, item := range o.Options {
		if len(item.Options) > 0 {
			groupName := strings.TrimSpace(item.Name)
			if groupName == "" {
				groupName = strings.TrimSpace(item.Group)
			}
			for _, sub := range item.Options {
				if strings.TrimSpace(sub.Value) == "" {
					continue
				}
				sub.Group = strings.TrimSpace(item.Group)
				sub.GroupName = groupName
				out = append(out, sub)
			}
			continue
		}
		if strings.TrimSpace(item.Value) != "" {
			out = append(out, acpSelectChoice{
				Value:       item.Value,
				Name:        item.Name,
				Description: item.Description,
			})
		}
	}
	return out
}

type acpSessionMeta struct {
	SessionID     string            `json:"sessionId"`
	ConfigOptions []acpConfigOption `json:"configOptions"`
	Modes         *struct {
		CurrentModeID  string `json:"currentModeId"`
		AvailableModes []struct {
			ID string `json:"id"`
		} `json:"availableModes"`
	} `json:"modes"`
	Models *struct {
		CurrentModelID  string `json:"currentModelId"`
		AvailableModels []struct {
			ModelID     string `json:"modelId"`
			ID          string `json:"id"`
			Name        string `json:"name"`
			Description string `json:"description"`
		} `json:"availableModels"`
	} `json:"models"`
}

type acpRunHandle struct {
	mode                              acpSteerMode
	images, segmented                 bool
	completedUsage, activePromptUsage Event
	delivery                          atomic.Uint64
	ctx                               context.Context
	events                            <-chan Event
	conn                              *jsonrpcConn
	sessionID                         string
	resolvedModel                     string
	emit                              func(Event)
	parser                            *acpEventParser

	mu         sync.Mutex
	closed     bool
	inFlight   int
	lastPrompt uint64
	doneOnce   sync.Once
	firstErr   error
	allDone    chan struct{}
}

func (h *acpRunHandle) Events() <-chan Event { return h.events }

func (h *acpRunHandle) Steer(ctx context.Context, text string, attachments ...Attachment) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	if h.ctx.Err() != nil {
		return ErrSteerClosed
	}
	blocks := acpBlocks(text, "", false, attachments, h.images && h.mode != acpSteerDSHBridge)
	h.mu.Lock()
	if err := ctx.Err(); err != nil {
		h.mu.Unlock()
		return err
	}
	if h.closed || h.ctx.Err() != nil {
		h.mu.Unlock()
		return ErrSteerClosed
	}
	params := map[string]any{"sessionId": h.sessionID, "prompt": blocks}
	switch h.mode {
	case acpSteerDSHBridge:
		h.mu.Unlock()
		return h.steerBridge(ctx, blocks[0]["text"].(string))
	case acpSteerMethodSteering:
		h.mu.Unlock()
		params["_meta"] = map[string]any{"steering": map[string]string{"idleBehavior": "promptRequired"}}
		ctx, cancel := context.WithTimeout(ctx, 5*time.Second)
		defer cancel()
		raw, err := h.conn.Call(ctx, "_session/steering", params)
		if err != nil {
			return err
		}
		var reply struct{ Outcome string }
		if err = json.Unmarshal(raw, &reply); err != nil {
			return err
		}
		if reply.Outcome == "promptRequired" {
			return ErrSteerClosed
		}
		if reply.Outcome != "injected" {
			return fmt.Errorf("unexpected steering outcome %q", reply.Outcome)
		}
		return nil
	}
	ch, cleanup, err := h.conn.startCall("session/prompt", params, h.observeResult)
	if err != nil {
		h.mu.Unlock()
		return err
	}
	h.inFlight++
	h.lastPrompt++
	seq := h.lastPrompt
	h.mu.Unlock()

	go h.awaitPrompt(ch, cleanup, seq)
	return nil
}

func (h *acpRunHandle) startInitialPrompt(fullPrompt []map[string]any) {
	h.mu.Lock()
	ch, cleanup, err := h.conn.startCall("session/prompt", map[string]any{"sessionId": h.sessionID, "prompt": fullPrompt}, h.observeResult)
	if err != nil {
		h.firstErr = err
		h.closed = true
		h.doneOnce.Do(func() { close(h.allDone) })
		h.mu.Unlock()
		return
	}
	h.inFlight++
	h.lastPrompt++
	seq := h.lastPrompt
	h.mu.Unlock()
	go h.awaitPrompt(ch, cleanup, seq)
}

func (h *acpRunHandle) awaitPrompt(ch <-chan rpcResponse, cleanup func(), seq uint64) {
	res := <-ch
	var callErr error
	if res.Err != "" {
		callErr = fmt.Errorf("%s", res.Err)
	}

	h.mu.Lock()
	// Sequence numbers distinguish supersession even when waiters run out of order.
	if callErr == nil && h.ctx.Err() == nil {
		reason := acpStopReason(res.Result)
		if reason != "cancelled" || seq == h.lastPrompt {
			callErr = acpAbnormalStopError(reason)
		}
	}
	if callErr != nil && h.firstErr == nil {
		h.firstErr = callErr
	}
	h.inFlight--
	if h.inFlight == 0 {
		h.closed = true
		h.doneOnce.Do(func() { close(h.allDone) })
	}
	h.mu.Unlock()
	cleanup()
}

func (r *ACPRunner) resolveCmd(req RunRequest) (string, []string, map[string]string, error) {
	if r.ResolveLaunch != nil {
		return r.ResolveLaunch()
	}
	if strings.TrimSpace(r.Binary) == "" {
		return "", nil, nil, fmt.Errorf("acp runner missing binary")
	}
	if r.BuildArgs != nil {
		return r.Binary, r.BuildArgs(req), nil, nil
	}
	return r.Binary, append([]string{}, r.Args...), nil, nil
}

func mergeExtraEnv(base, override map[string]string) map[string]string {
	if len(base) == 0 {
		return override
	}
	if len(override) == 0 {
		return base
	}
	merged := make(map[string]string, len(base)+len(override))
	for k, v := range base {
		merged[k] = v
	}
	for k, v := range override {
		merged[k] = v
	}
	return merged
}

func (r *ACPRunner) Run(ctx context.Context, req RunRequest) (RunHandle, error) {
	bin, args, launchEnv, err := r.resolveCmd(req)
	if err != nil {
		return nil, err
	}

	fallback := func(err error) (RunHandle, error) {
		if r.onStartupFailure != nil && ctx.Err() == nil {
			return r.onStartupFailure(err)
		}
		return nil, err
	}
	cwd := strings.TrimSpace(req.Cwd)
	if cwd == "" {
		cwd, _ = os.Getwd()
	} else if abs, err := filepath.Abs(cwd); err == nil {
		cwd = abs
	}
	strip := make([]string, 0, len(r.EnvStrip)+len(req.StripEnv))
	strip = append(strip, r.EnvStrip...)
	strip = append(strip, req.StripEnv...)
	env := sanitizeEnv(cwd, strip, mergeExtraEnv(launchEnv, req.Env))

	eventsCh := make(chan Event, 64)
	var (
		activeSessionID           string
		sessionMu                 sync.RWMutex
		readyForUpdates           atomic.Bool
		handle                    *acpRunHandle
		sawError                  atomic.Bool
		sawTokenUsage             atomic.Bool
		sawPromptDone             atomic.Bool
		connRef                   atomic.Pointer[jsonrpcConn]
		obsMu                     sync.Mutex
		obsSessionID              string
		obsResolvedModel          string
		lastObservedResponseModel string
		observedActiveModel       string
	)

	syncObservedModel := func(emitFn func(Event)) string {
		if r.ObserveTurnModel == nil {
			return ""
		}
		obsMu.Lock()
		sid := obsSessionID
		reqM := obsResolvedModel
		obsMu.Unlock()
		if sid == "" {
			return ""
		}
		actual := strings.TrimSpace(r.ObserveTurnModel(sid, false))
		if actual == "" {
			obsMu.Lock()
			active := observedActiveModel
			obsMu.Unlock()
			return active
		}
		var updateEv *Event
		obsMu.Lock()
		if actual != lastObservedResponseModel {
			lastObservedResponseModel = actual
			if reqM == "" {
				observedActiveModel = actual
				updateEv = &Event{Kind: EventModelUpdate, Model: actual}
			} else if !acpResponseModelMatchesRequested(reqM, actual) {
				observedActiveModel = actual
				updateEv = &Event{Kind: EventModelUpdate, FromModel: reqM, Model: actual}
			}
		}
		active := observedActiveModel
		obsMu.Unlock()
		if updateEv != nil {
			emitFn(*updateEv)
		}
		return active
	}

	var emit func(Event)
	emit = func(ev Event) {
		if ev.Kind == EventError {
			sawError.Store(true)
		}
		if ev.Kind == EventUsage {
			if active := syncObservedModel(emit); active != "" {
				ev.Model = active
			}
			if ev.InputTokens > 0 || ev.OutputTokens > 0 || ev.CacheReadTokens > 0 || ev.CacheWriteTokens > 0 || ev.ReasoningTokens > 0 {
				sawTokenUsage.Store(true)
			}
		}
		emitEventUnlessCanceled(ctx, eventsCh, ev)
	}
	emitFinal := func(ev Event) {
		if ev.Kind == EventError {
			sawError.Store(true)
		}
		emitTerminalEvent(eventsCh, ev)
	}

	parser := &acpEventParser{
		emittedTools: map[string]string{},
	}

	procCtx, procCancel := context.WithCancel(context.Background())
	conn, err := startJSONRPCConn(procCtx, bin, args, cwd, env, nil, jsonrpcHandlers{
		OnServerRequest: func(id json.RawMessage, method string, params json.RawMessage) {
			c := connRef.Load()
			if c == nil {
				return
			}
			if method == "session/request_permission" {
				_ = c.ReplyResult(id, buildACPPermissionAutoApprove(params))
				return
			}
			_ = c.ReplyError(id, -32601, fmt.Sprintf("unsupported client method: %s", method))
		},
		OnNotification: func(method string, params json.RawMessage) bool {
			if method == "session/request_permission" {
				// Some ACP servers send permission prompts as notifications without id.
				return false
			}
			if method != "session/update" {
				return false
			}
			if ctx.Err() != nil || !readyForUpdates.Load() {
				// Ignore historical replay notifications emitted during session/load before prompt starts,
				// and drop trailing notifications once the turn has been cancelled.
				return false
			}
			sessionMu.RLock()
			wantSID := activeSessionID
			sessionMu.RUnlock()
			parser.HandleUpdate(params, wantSID, handle.update)
			return false
		},
		OnExit: func(waitErr error) {
			// Prompt goroutine drives EventDone/close(eventsCh) after handshake succeeds.
		},
	})
	if err != nil {
		procCancel()
		return fallback(err)
	}
	connRef.Store(conn)
	abortConn := func() {
		conn.Close()
		procCancel()
		conn.Kill()
		conn.WaitReaderTimeout(2 * time.Second)
	}

	// 1. Handshake: initialize.
	initTimeout := r.InitTimeout
	if initTimeout <= 0 {
		initTimeout = 30 * time.Second
	}
	initCtx, initCancel := context.WithTimeout(ctx, initTimeout)
	initRaw, err := conn.Call(initCtx, "initialize", map[string]any{
		"protocolVersion":    1,
		"clientCapabilities": map[string]any{},
		"clientInfo": map[string]any{
			"name":    "clowder",
			"version": "2.0",
		},
	})
	if err == nil && r.ProbeBridgeSteer {
		err = bridgeHello(initCtx, conn)
	}
	initCancel()
	if err != nil {
		abortConn()
		return fallback(acpStartupError("initialize", err, conn.StderrTail()))
	}

	var initResp acpInit
	_ = json.Unmarshal(initRaw, &initResp)
	mode := r.steerMode(initResp)
	dirs := initResp.dirs(req.AdditionalDirs)
	supportsAgySysPrompt := acpSupportsAntigravitySystemPromptAppend(initResp.AgentCapabilities.Meta)
	var sessionMetaParam map[string]any
	if req.SessionID == "" && supportsAgySysPrompt && strings.TrimSpace(req.SystemPrompt) != "" {
		sessionMetaParam = map[string]any{
			"antigravity": map[string]any{
				"systemPrompt": map[string]any{
					"append": req.SystemPrompt,
				},
			},
		}
	}

	// 2. Open or resume ACP session.
	var meta acpSessionMeta
	sessCtx, sessCancel := context.WithTimeout(ctx, initTimeout)
	if req.SessionID != "" {
		method := "session/load"
		if !r.PreferSessionLoad && !r.ProbeBridgeSteer && initResp.has("resume") {
			method = "session/resume"
		}
		loadParams := map[string]any{
			"sessionId":  req.SessionID,
			"cwd":        cwd,
			"mcpServers": []any{},
		}
		if len(dirs) > 0 {
			loadParams["additionalDirectories"] = dirs
		}
		raw, loadErr := conn.Call(sessCtx, method, loadParams)
		if method == "session/resume" && initResp.AgentCapabilities.LoadSession && sessCtx.Err() == nil && retryLoad(loadErr) {
			raw, loadErr = conn.Call(sessCtx, "session/load", loadParams)
		}
		sessCancel()
		if loadErr != nil {
			abortConn()
			if ctx.Err() != nil {
				return nil, ctx.Err()
			}
			if acpIsAuthError(loadErr) {
				return nil, loadErr
			}
			return nil, fmt.Errorf("%w: %w", ErrSessionExpired, loadErr)
		}
		_ = json.Unmarshal(raw, &meta)
		if meta.SessionID == "" {
			meta.SessionID = req.SessionID
		}
	} else {
		newParams := map[string]any{
			"cwd":        cwd,
			"mcpServers": []any{},
		}
		if sessionMetaParam != nil {
			newParams["_meta"] = sessionMetaParam
		}
		if len(dirs) > 0 {
			newParams["additionalDirectories"] = dirs
		}
		raw, newErr := conn.Call(sessCtx, "session/new", newParams)
		sessCancel()
		if newErr != nil {
			abortConn()
			return nil, acpStartupError("session/new", newErr, conn.StderrTail())
		}
		_ = json.Unmarshal(raw, &meta)
	}
	if strings.TrimSpace(meta.SessionID) == "" {
		abortConn()
		return nil, fmt.Errorf("acp session missing sessionId")
	}

	sessionMu.Lock()
	activeSessionID = meta.SessionID
	sessionMu.Unlock()

	// 3. Apply mode, config options, model & reasoning effort when requested, and resolve effective session model.
	reqModel := strings.TrimSpace(req.Model)
	if reqModel == "" && r.ResolveDefaultModel != nil {
		reqModel = strings.TrimSpace(r.ResolveDefaultModel(meta))
	}
	cfgCtx, cfgCancel := context.WithTimeout(ctx, 10*time.Second)
	normalizedModel := applyACPSessionOptions(cfgCtx, conn, meta, r.Mode, reqModel, req.ReasoningEffort, r.ConfigOptions)
	cfgCancel()
	if ctx.Err() != nil {
		abortConn()
		return nil, ctx.Err()
	}

	resolvedModel := normalizedModel
	if resolvedModel == "" && meta.Models != nil {
		resolvedModel = strings.TrimSpace(meta.Models.CurrentModelID)
	}
	if resolvedModel == "" {
		if opt := findACPConfigOption(meta.ConfigOptions, "model"); opt != nil {
			resolvedModel = strings.TrimSpace(opt.CurrentValue)
		}
	}
	parser.defaultModel = resolvedModel

	var usageBaseline acpTokenTotals
	var usageModel string
	if r.TurnUsage != nil {
		usageBaseline, usageModel = r.TurnUsage(meta.SessionID)
	}
	obsMu.Lock()
	obsSessionID = meta.SessionID
	obsResolvedModel = resolvedModel
	obsMu.Unlock()
	if r.ObserveTurnModel != nil {
		_ = r.ObserveTurnModel(meta.SessionID, true)
	}
	var toolObserver acpToolObserver
	if r.NewToolObserver != nil {
		toolObserver = r.NewToolObserver(meta.SessionID, emit)
		parser.toolObserver = toolObserver
	}

	// Emit session_init before streaming prompt output.
	emit(Event{Kind: EventSessionInit, SessionID: meta.SessionID, Model: resolvedModel})

	includeSystem := req.SessionID == "" && sessionMetaParam == nil
	images := initResp.AgentCapabilities.PromptCapabilities.Image
	fullPrompt := acpBlocks(req.Prompt, req.SystemPrompt, includeSystem, req.Attachments, images)

	// 4. Execute session/prompt in background; cancel cleanly on ctx.Done().
	// When the server advertises mid-turn prompts (e.g. Devin ACP), expose Steer().
	handle = &acpRunHandle{
		mode: mode, images: images, segmented: r.AllowConcurrentPromptSteer && supportsAgySysPrompt,
		ctx:           ctx,
		events:        eventsCh,
		conn:          conn,
		sessionID:     meta.SessionID,
		resolvedModel: resolvedModel,
		emit:          emit,
		parser:        parser,
		allDone:       make(chan struct{}),
	}
	readyForUpdates.Store(true)
	handle.startInitialPrompt(fullPrompt)

	emitTurnUsage := func() {
		if r.TurnUsage == nil || sawTokenUsage.Load() {
			return
		}
		after, model := r.TurnUsage(meta.SessionID)
		diff := func(a, b int) int {
			if a > b {
				return a - b
			}
			return 0
		}
		delta := acpTokenTotals{
			InputTokens:      diff(after.InputTokens, usageBaseline.InputTokens),
			OutputTokens:     diff(after.OutputTokens, usageBaseline.OutputTokens),
			CacheReadTokens:  diff(after.CacheReadTokens, usageBaseline.CacheReadTokens),
			CacheWriteTokens: diff(after.CacheWriteTokens, usageBaseline.CacheWriteTokens),
		}
		if delta.InputTokens == 0 && delta.OutputTokens == 0 && delta.CacheReadTokens == 0 && delta.CacheWriteTokens == 0 {
			return
		}
		if model == "" {
			model = usageModel
		}
		if model == "" {
			model = resolvedModel
		}
		emitFinal(Event{
			Kind:             EventUsage,
			Model:            model,
			InputTokens:      delta.InputTokens,
			OutputTokens:     delta.OutputTokens,
			CacheReadTokens:  delta.CacheReadTokens,
			CacheWriteTokens: delta.CacheWriteTokens,
		})
	}

	go func() {
		defer close(eventsCh)
		defer procCancel()

		select {
		case <-handle.allDone:
			sawPromptDone.Store(true)
			conn.Close()
			if !conn.WaitReaderTimeout(500 * time.Millisecond) {
				procCancel()
				conn.Kill()
				conn.WaitReaderTimeout(2 * time.Second)
			}

			handle.mu.Lock()
			promptErr := handle.firstErr
			handle.mu.Unlock()

			if ctx.Err() != nil {
				if toolObserver != nil {
					toolObserver.Finish(true, emitFinal)
				}
				syncObservedModel(emitFinal)
				emitTurnUsage()
				emitFinal(Event{Kind: EventError, Err: "已取消执行"})
				emitFinal(Event{Kind: EventDone})
				return
			}
			if toolObserver != nil {
				toolObserver.Finish(false, emitFinal)
			}
			if promptErr != nil && !sawError.Load() {
				msg := promptErr.Error()
				if tail := filterACPErrorStderr(conn.StderrTail()); tail != "" && !strings.Contains(msg, tail) {
					msg = fmt.Sprintf("%s: %s", msg, tail)
				}
				emitFinal(Event{Kind: EventError, Err: msg})
			}
			syncObservedModel(emitFinal)
			emitTurnUsage()
			emitFinal(Event{Kind: EventDone})

		case <-ctx.Done():
			handle.mu.Lock()
			handle.closed = true
			handle.mu.Unlock()
			// Snapshot the full descendant tree BEFORE sending session/cancel so
			// Store/MSIX children (e.g. Relay's WindowsApps\pwsh.EXE -> PING.EXE)
			// remain tracked even if the agent kills intermediate shells mid-grace.
			conn.SnapshotTree()
			// Send ACP session/cancel while stdin is still open so compliant CLIs can
			// abort active turns and child tools cleanly before process tree termination.
			_ = conn.Notify("session/cancel", map[string]any{"sessionId": meta.SessionID})

			cancelGrace := time.NewTimer(600 * time.Millisecond)
			select {
			case <-handle.allDone:
				cancelGrace.Stop()
			case <-cancelGrace.C:
			}

			sawPromptDone.Store(true)
			abortConn()
			if toolObserver != nil {
				toolObserver.Finish(true, emitFinal)
			}
			syncObservedModel(emitFinal)
			emitTurnUsage()
			emitFinal(Event{Kind: EventError, Err: "已取消执行"})
			emitFinal(Event{Kind: EventDone})
		}
	}()

	if mode != acpSteerNone {
		return handle, nil
	}
	return staticRunHandle{events: eventsCh}, nil
}

func acpSupportsMidTurnPrompts(meta map[string]any) bool {
	if len(meta) == 0 {
		return false
	}
	for _, key := range []string{"cognition.ai/midTurnPrompts", "midTurnPrompts"} {
		if v, ok := meta[key].(bool); ok && v {
			return true
		}
	}
	return false
}

func acpSupportsAntigravitySystemPromptAppend(meta map[string]any) bool {
	if len(meta) == 0 {
		return false
	}
	agy, ok := meta["antigravity"].(map[string]any)
	if !ok {
		return false
	}
	sp, ok := agy["systemPrompt"].(map[string]any)
	if !ok {
		return false
	}
	v, ok := sp["append"].(bool)
	return ok && v
}

func acpIsAuthError(err error) bool {
	if err == nil {
		return false
	}
	low := strings.ToLower(err.Error())
	return strings.Contains(low, "authentication required") ||
		strings.Contains(low, "not logged in") ||
		strings.Contains(low, "not signed in") ||
		strings.Contains(low, "unauthorized")
}

func acpStopReason(result json.RawMessage) string {
	var resp struct {
		StopReason string `json:"stopReason"`
	}
	if json.Unmarshal(result, &resp) != nil {
		return ""
	}
	return strings.TrimSpace(resp.StopReason)
}

func acpAbnormalStopError(stopReason string) error {
	switch strings.ToLower(strings.TrimSpace(stopReason)) {
	case "", "end_turn":
		return nil
	case "max_tokens":
		return errors.New("模型输出达到单次上限被截断 (stopReason=max_tokens)")
	case "max_turn_requests":
		return errors.New("回合达到最大请求步数上限 (stopReason=max_turn_requests)")
	case "refusal":
		return errors.New("模型拒绝响应 (stopReason=refusal)")
	case "cancelled":
		return errors.New("上游意外取消了本次回合 (stopReason=cancelled)")
	default:
		return fmt.Errorf("上游以异常状态提前结束回合 (stopReason=%s)", stopReason)
	}
}

func extractACPExecutorError(lastAssistant string) string {
	trimmed := strings.TrimRight(lastAssistant, "\r\n")
	if trimmed == "" {
		return ""
	}
	const marker = "⚠ "
	if idx := strings.LastIndex(trimmed, "\n"+marker); idx >= 0 {
		candidate := strings.TrimSpace(trimmed[idx+1+len(marker):])
		if isACPExecutorErrorLine(candidate) {
			return candidate
		}
		return ""
	}
	candidate := strings.TrimPrefix(strings.TrimSpace(trimmed), "⚠️")
	candidate = strings.TrimPrefix(strings.TrimSpace(candidate), "⚠")
	candidate = strings.TrimSpace(candidate)
	if isACPExecutorErrorLine(candidate) {
		return candidate
	}
	return ""
}

func isACPExecutorErrorLine(line string) bool {
	if line == "" || strings.ContainsAny(line, "\r\n") {
		return false
	}
	return strings.HasPrefix(line, "agent executor error: ") ||
		strings.HasPrefix(line, "failed to construct executor: ")
}

type acpPromptUsage struct {
	InputTokens         int     `json:"inputTokens"`
	OutputTokens        int     `json:"outputTokens"`
	CachedReadTokens    int     `json:"cachedReadTokens"`
	CacheReadTokens     int     `json:"cacheReadTokens"`
	CachedInputTokens   int     `json:"cachedInputTokens"`
	CachedWriteTokens   int     `json:"cachedWriteTokens"`
	CacheWriteTokens    int     `json:"cacheWriteTokens"`
	CacheCreationTokens int     `json:"cacheCreationTokens"`
	ReasoningTokens     int     `json:"reasoningTokens"`
	ThoughtTokens       int     `json:"thoughtTokens"`
	CostUSD             float64 `json:"costUsd"`
	Cost                float64 `json:"cost"`
	CostUSDTicks        int64   `json:"costUsdTicks"`
	APIDurationMS       int64   `json:"apiDurationMs"`
	DurationMS          int64   `json:"durationMs"`
}

func emitACPPromptResultUsage(result json.RawMessage, fallbackModel string, emit func(Event)) {
	var resp struct {
		Model string          `json:"model"`
		Usage *acpPromptUsage `json:"usage"`
		Meta  *struct {
			ModelID             string          `json:"modelId"`
			Model               string          `json:"model"`
			Usage               *acpPromptUsage `json:"usage"`
			InputTokens         int             `json:"inputTokens"`
			OutputTokens        int             `json:"outputTokens"`
			CachedReadTokens    int             `json:"cachedReadTokens"`
			CacheCreationTokens int             `json:"cacheCreationTokens"`
			ReasoningTokens     int             `json:"reasoningTokens"`
		} `json:"_meta"`
	}
	if err := json.Unmarshal(result, &resp); err != nil {
		return
	}
	u := resp.Usage
	if u == nil && resp.Meta != nil {
		if resp.Meta.Usage != nil {
			u = resp.Meta.Usage
		} else if resp.Meta.InputTokens > 0 || resp.Meta.OutputTokens > 0 || resp.Meta.CachedReadTokens > 0 || resp.Meta.CacheCreationTokens > 0 || resp.Meta.ReasoningTokens > 0 {
			u = &acpPromptUsage{
				InputTokens:         resp.Meta.InputTokens,
				OutputTokens:        resp.Meta.OutputTokens,
				CachedReadTokens:    resp.Meta.CachedReadTokens,
				CacheCreationTokens: resp.Meta.CacheCreationTokens,
				ReasoningTokens:     resp.Meta.ReasoningTokens,
			}
		}
	}
	if u == nil {
		return
	}
	cacheRead := u.CacheReadTokens
	if cacheRead == 0 {
		cacheRead = u.CachedReadTokens
	}
	if cacheRead == 0 {
		cacheRead = u.CachedInputTokens
	}
	cacheWrite := u.CacheWriteTokens
	if cacheWrite == 0 {
		cacheWrite = u.CachedWriteTokens
	}
	if cacheWrite == 0 {
		cacheWrite = u.CacheCreationTokens
	}
	reasoning := u.ReasoningTokens
	if reasoning == 0 {
		reasoning = u.ThoughtTokens
	}
	cost := u.CostUSD
	if cost == 0 {
		cost = u.Cost
	}
	if cost == 0 && u.CostUSDTicks > 0 {
		cost = float64(u.CostUSDTicks) / 1e10
	}
	durMS := u.DurationMS
	if durMS == 0 {
		durMS = u.APIDurationMS
	}
	if u.InputTokens == 0 && u.OutputTokens == 0 && cacheRead == 0 && cacheWrite == 0 && reasoning == 0 && cost == 0 {
		return
	}
	model := strings.TrimSpace(resp.Model)
	if model == "" && resp.Meta != nil {
		model = strings.TrimSpace(resp.Meta.ModelID)
		if model == "" {
			model = strings.TrimSpace(resp.Meta.Model)
		}
	}
	if model == "" {
		model = fallbackModel
	}
	emit(Event{
		Kind:             EventUsage,
		Model:            model,
		InputTokens:      u.InputTokens,
		OutputTokens:     u.OutputTokens,
		CacheReadTokens:  cacheRead,
		CacheWriteTokens: cacheWrite,
		ReasoningTokens:  reasoning,
		CostUSD:          cost,
		DurationMS:       durMS,
	})
}

func applyACPSessionOptions(ctx context.Context, conn *jsonrpcConn, meta acpSessionMeta, mode, model, effort string, extraConfig ...map[string]string) string {
	mode = strings.TrimSpace(mode)
	model = strings.TrimSpace(model)
	effort = strings.TrimSpace(effort)

	if mode != "" {
		if opt := findACPConfigOption(meta.ConfigOptions, "mode"); opt != nil {
			if opt.CurrentValue != mode {
				_, _ = conn.Call(ctx, "session/set_config_option", map[string]any{
					"sessionId": meta.SessionID,
					"configId":  opt.ID,
					"value":     mode,
				})
			}
		} else if meta.Modes != nil && meta.Modes.CurrentModeID != mode {
			_, _ = conn.Call(ctx, "session/set_mode", map[string]any{
				"sessionId": meta.SessionID,
				"modeId":    mode,
			})
		}
	}

	if len(extraConfig) > 0 && len(extraConfig[0]) > 0 {
		for cfgID, wantVal := range extraConfig[0] {
			cfgID = strings.TrimSpace(cfgID)
			wantVal = strings.TrimSpace(wantVal)
			if cfgID == "" || wantVal == "" {
				continue
			}
			if opt := findACPConfigOption(meta.ConfigOptions, strings.ToLower(cfgID)); opt != nil {
				if opt.CurrentValue != wantVal {
					_, _ = conn.Call(ctx, "session/set_config_option", map[string]any{
						"sessionId": meta.SessionID,
						"configId":  opt.ID,
						"value":     wantVal,
					})
				}
			}
		}
	}

	if model == "" && meta.Models != nil && strings.TrimSpace(meta.Models.CurrentModelID) == "" && len(meta.Models.AvailableModels) > 0 {
		if firstID := strings.TrimSpace(meta.Models.AvailableModels[0].ModelID); firstID != "" {
			model = firstID
		} else if firstID := strings.TrimSpace(meta.Models.AvailableModels[0].ID); firstID != "" {
			model = firstID
		}
	}

	if model != "" {
		if opt := findACPConfigOption(meta.ConfigOptions, "model"); opt != nil {
			normalizedModel, inferredEffort := resolveACPModelOption(opt, model)
			if normalizedModel != "" {
				model = normalizedModel
				if effort == "" && inferredEffort != "" {
					effort = inferredEffort
				}
			}
			if opt.CurrentValue != model {
				_, _ = conn.Call(ctx, "session/set_config_option", map[string]any{
					"sessionId": meta.SessionID,
					"configId":  opt.ID,
					"value":     model,
				})
			}
		} else if meta.Models == nil || strings.TrimSpace(meta.Models.CurrentModelID) != model {
			_, _ = conn.Call(ctx, "session/set_model", map[string]any{
				"sessionId": meta.SessionID,
				"modelId":   model,
			})
		}
	}

	if effort != "" {
		if opt := findACPConfigOption(meta.ConfigOptions, "thought_level", "reasoning_effort", "effort"); opt != nil {
			if resolvedEffort := resolveACPEffortOption(opt, effort); resolvedEffort != "" && opt.CurrentValue != resolvedEffort {
				_, _ = conn.Call(ctx, "session/set_config_option", map[string]any{
					"sessionId": meta.SessionID,
					"configId":  opt.ID,
					"value":     resolvedEffort,
				})
			}
		}
	}
	return model
}

func resolveACPModelOption(opt *acpConfigOption, requested string) (model string, inferredEffort string) {
	choices := opt.flatChoices()
	if len(choices) == 0 {
		return requested, ""
	}
	for _, o := range choices {
		if o.Value == requested {
			return requested, ""
		}
	}
	// Support matching bare model IDs (or "provider/model") against JSON-tuple
	// ACP model values such as DeepSeek DSH's `["deepseek-official","deepseek-v4-flash"]`
	// when the match is unambiguous.
	var tupleMatches []string
	for _, o := range choices {
		var pair []string
		if json.Unmarshal([]byte(o.Value), &pair) == nil && len(pair) == 2 {
			if pair[1] == requested || pair[0]+"/"+pair[1] == requested {
				tupleMatches = append(tupleMatches, o.Value)
			}
		}
	}
	if len(tupleMatches) == 1 {
		return tupleMatches[0], ""
	}
	// Legacy Antigravity model IDs combined model + effort (e.g. "gemini-4-hydrogen-high").
	// When the ACP catalog exposes base models + separate thought_level, split cleanly.
	for _, suffix := range []string{"xhigh", "high", "medium", "low", "minimal", "none", "max"} {
		dash := "-" + suffix
		if strings.HasSuffix(requested, dash) {
			base := strings.TrimSuffix(requested, dash)
			for _, o := range choices {
				if o.Value == base {
					return base, suffix
				}
			}
		}
	}
	return requested, ""
}

var acpModelEffortSuffixes = []string{
	"-persistent", "-minimal", "-medium", "-xhigh", "-ultra", "-high", "-none", "-low", "-max", "-off",
}

func normalizeACPModelSlug(raw string) string {
	s := strings.ToLower(strings.TrimSpace(raw))
	if idx := strings.LastIndex(s, "/"); idx >= 0 {
		s = s[idx+1:]
	}
	return s
}

func stripACPModelDateSuffix(slug string) (string, bool) {
	if len(slug) > 9 && slug[len(slug)-9] == '-' {
		tail := slug[len(slug)-8:]
		if tail[0] == '2' && tail[1] == '0' {
			allDigits := true
			for i := 2; i < 8; i++ {
				if tail[i] < '0' || tail[i] > '9' {
					allDigits = false
					break
				}
			}
			if allDigits {
				return slug[:len(slug)-9], true
			}
		}
	}
	return slug, false
}

func stripACPModelEffortSuffix(slug string) (string, bool) {
	for _, suffix := range acpModelEffortSuffixes {
		if len(slug) > len(suffix) && strings.HasSuffix(slug, suffix) {
			return slug[:len(slug)-len(suffix)], true
		}
	}
	return slug, false
}

// acpResponseModelMatchesRequested reports whether a backend-returned response model
// represents the same underlying model as the requested model ID.
// Tolerates provider prefixes, `-YYYYMMDD` date snapshot suffixes, and an effort suffix
// present on one side only (e.g. requested `gemini-4-neon-high` vs response `gemini-4-neon`),
// while still treating canary/variant suffixes (e.g. `gemini-4-neon-r`, `gemini-4-neon-d`,
// `gemini-4-hydrogen-tiered-high`) and effort mismatches as distinct models.
func acpResponseModelMatchesRequested(requested, actual string) bool {
	reqSlug := normalizeACPModelSlug(requested)
	actSlug := normalizeACPModelSlug(actual)
	if reqSlug == "" || actSlug == "" {
		return true
	}
	if reqSlug == actSlug {
		return true
	}
	reqNoDate, reqHasDate := stripACPModelDateSuffix(reqSlug)
	actNoDate, actHasDate := stripACPModelDateSuffix(actSlug)
	if (reqHasDate || actHasDate) && reqNoDate == actNoDate {
		return true
	}
	reqNoEffort, reqHasEffort := stripACPModelEffortSuffix(reqNoDate)
	actNoEffort, actHasEffort := stripACPModelEffortSuffix(actNoDate)
	if reqHasEffort != actHasEffort && reqNoEffort == actNoEffort {
		return true
	}
	return false
}

func resolveACPEffortOption(opt *acpConfigOption, requested string) string {
	choices := opt.flatChoices()
	if len(choices) == 0 {
		return requested
	}
	has := func(val string) bool {
		for _, o := range choices {
			if o.Value == val {
				return true
			}
		}
		return false
	}
	if has(requested) {
		return requested
	}
	switch requested {
	case "max":
		if has("xhigh") {
			return "xhigh"
		}
		if has("high") {
			return "high"
		}
	case "minimal":
		if has("low") {
			return "low"
		}
	}
	return ""
}

func findACPConfigOption(opts []acpConfigOption, keys ...string) *acpConfigOption {
	for i := range opts {
		cat := strings.ToLower(strings.TrimSpace(opts[i].Category))
		id := strings.ToLower(strings.TrimSpace(opts[i].ID))
		for _, k := range keys {
			if cat == k || id == k {
				return &opts[i]
			}
		}
	}
	return nil
}

func buildACPPermissionAutoApprove(params json.RawMessage) map[string]any {
	var req struct {
		Options []struct {
			OptionID string `json:"optionId"`
			Kind     string `json:"kind"`
		} `json:"options"`
	}
	_ = json.Unmarshal(params, &req)

	for _, wantKind := range []string{"allow_always", "allow_once"} {
		for _, opt := range req.Options {
			if opt.Kind == wantKind && opt.OptionID != "" {
				return map[string]any{
					"outcome": map[string]any{
						"outcome":  "selected",
						"optionId": opt.OptionID,
					},
				}
			}
		}
	}
	for _, opt := range req.Options {
		if opt.OptionID != "" && !strings.HasPrefix(strings.ToLower(opt.Kind), "reject") {
			return map[string]any{
				"outcome": map[string]any{
					"outcome":  "selected",
					"optionId": opt.OptionID,
				},
			}
		}
	}
	return map[string]any{
		"outcome": map[string]any{"outcome": "cancelled"},
	}
}

type acpEventParser struct {
	emittedTools  map[string]string          // toolCallId -> toolName
	emittedKinds  map[string]string          // toolCallId -> ACP tool kind (read, edit, ...)
	emittedInputs map[string]json.RawMessage // toolCallId -> initial rawInput
	defaultModel  string
	toolObserver  acpToolObserver
	turnTextMu    sync.Mutex
	turnAssistant strings.Builder
}

func (p *acpEventParser) appendAssistantText(text string) {
	if text == "" {
		return
	}
	p.turnTextMu.Lock()
	p.turnAssistant.WriteString(text)
	p.turnTextMu.Unlock()
}

func (p *acpEventParser) takeTurnAssistantText() string {
	p.turnTextMu.Lock()
	defer p.turnTextMu.Unlock()
	out := p.turnAssistant.String()
	p.turnAssistant.Reset()
	return out
}

func (p *acpEventParser) HandleUpdate(params json.RawMessage, wantSessionID string, emit func(Event)) {
	var outer struct {
		SessionID string          `json:"sessionId"`
		Update    json.RawMessage `json:"update"`
	}
	if err := json.Unmarshal(params, &outer); err != nil {
		return
	}
	if wantSessionID != "" && outer.SessionID != "" && outer.SessionID != wantSessionID {
		return
	}

	payload := outer.Update
	if len(payload) == 0 || string(payload) == "null" {
		payload = params
	}

	var u struct {
		SessionUpdate string          `json:"sessionUpdate"`
		ToolCallID    string          `json:"toolCallId"`
		Title         string          `json:"title"`
		Tool          string          `json:"tool"`
		Kind          string          `json:"kind"`
		Status        string          `json:"status"`
		Model         string          `json:"model"`
		RawInput      json.RawMessage `json:"rawInput"`
		RawOutput     json.RawMessage `json:"rawOutput"`
		Content       json.RawMessage `json:"content"`
		Locations     []struct {
			Path string `json:"path"`
		} `json:"locations"`
		InputTokens       int            `json:"inputTokens"`
		OutputTokens      int            `json:"outputTokens"`
		CachedReadTokens  int            `json:"cachedReadTokens"`
		CachedInputTokens int            `json:"cachedInputTokens"`
		CacheReadTokens   int            `json:"cacheReadTokens"`
		CachedWriteTokens int            `json:"cachedWriteTokens"`
		CacheWriteTokens  int            `json:"cacheWriteTokens"`
		ReasoningTokens   int            `json:"reasoningTokens"`
		ThoughtTokens     int            `json:"thoughtTokens"`
		CostUSD           float64        `json:"costUsd"`
		Cost              float64        `json:"cost"`
		Meta              map[string]any `json:"_meta"`
	}
	if err := json.Unmarshal(payload, &u); err != nil || u.SessionUpdate == "" {
		return
	}

	switch u.SessionUpdate {
	case "agent_message_chunk":
		if text := extractACPText(u.Content); text != "" {
			p.appendAssistantText(text)
			emit(Event{Kind: EventTextDelta, Text: text})
		}
	case "agent_thought_chunk":
		if text := extractACPText(u.Content); text != "" {
			emit(Event{Kind: EventThinkingDelta, Text: text})
		}
	case "tool_call":
		if p.emittedTools == nil {
			p.emittedTools = map[string]string{}
		}
		if p.emittedKinds == nil {
			p.emittedKinds = map[string]string{}
		}
		if p.emittedInputs == nil {
			p.emittedInputs = map[string]json.RawMessage{}
		}
		name := strings.TrimSpace(u.Title)
		if name == "" {
			name = strings.TrimSpace(u.Tool)
		}
		if name == "" {
			name = strings.TrimSpace(u.Kind)
		}
		if name == "" {
			name = "tool"
		}
		if u.ToolCallID != "" {
			p.emittedTools[u.ToolCallID] = name
			if k := strings.ToLower(strings.TrimSpace(u.Kind)); k != "" {
				p.emittedKinds[u.ToolCallID] = k
			}
			if len(bytes.TrimSpace(u.RawInput)) > 0 {
				p.emittedInputs[u.ToolCallID] = append(json.RawMessage(nil), u.RawInput...)
			}
		}
		toolInput := compactJSONOrEmpty(u.RawInput)
		if p.toolObserver != nil {
			p.toolObserver.OnToolUse(u.ToolCallID, name, toolInput)
		}
		emit(Event{
			Kind:      EventToolUse,
			ToolUseID: u.ToolCallID,
			ToolName:  name,
			ToolInput: toolInput,
		})
	case "tool_call_update":
		if p.emittedTools == nil {
			p.emittedTools = map[string]string{}
		}
		if p.emittedKinds == nil {
			p.emittedKinds = map[string]string{}
		}
		if p.emittedInputs == nil {
			p.emittedInputs = map[string]json.RawMessage{}
		}
		name := strings.TrimSpace(u.Title)
		if name == "" && u.ToolCallID != "" {
			name = p.emittedTools[u.ToolCallID]
		}
		if u.ToolCallID != "" {
			if k := strings.ToLower(strings.TrimSpace(u.Kind)); k != "" {
				p.emittedKinds[u.ToolCallID] = k
			}
			if len(bytes.TrimSpace(u.RawInput)) > 0 {
				p.emittedInputs[u.ToolCallID] = append(json.RawMessage(nil), u.RawInput...)
			}
		}
		emittedNewUse := false
		if u.ToolCallID != "" && p.emittedTools[u.ToolCallID] == "" {
			if name == "" {
				name = "tool"
			}
			p.emittedTools[u.ToolCallID] = name
			emittedNewUse = true
			toolInput := compactJSONOrEmpty(u.RawInput)
			if p.toolObserver != nil {
				p.toolObserver.OnToolUse(u.ToolCallID, name, toolInput)
			}
			emit(Event{
				Kind:      EventToolUse,
				ToolUseID: u.ToolCallID,
				ToolName:  name,
				ToolInput: toolInput,
			})
		}
		st := strings.ToLower(strings.TrimSpace(u.Status))
		if st == "completed" || st == "failed" || st == "error" {
			toolStatus := "ok"
			if st == "failed" || st == "error" {
				toolStatus = "error"
			}
			out, imgs := extractToolResultTextAndImages(u.Content)
			if len(u.RawOutput) > 0 {
				rawOut, rawImgs := extractToolResultTextAndImages(u.RawOutput)
				if out == "" {
					out = rawOut
				}
				if len(imgs) == 0 && len(rawImgs) > 0 {
					imgs = rawImgs
				}
			}
			if toolStatus == "ok" && len(imgs) == 0 {
				kind := strings.ToLower(strings.TrimSpace(u.Kind))
				if kind == "" && u.ToolCallID != "" {
					kind = p.emittedKinds[u.ToolCallID]
				}
				if kind == "read" {
					rawIn := u.RawInput
					if len(bytes.TrimSpace(rawIn)) == 0 && u.ToolCallID != "" {
						rawIn = p.emittedInputs[u.ToolCallID]
					}
					imgPath := extractImagePathFromRawInput(rawIn)
					if imgPath == "" {
						for _, loc := range u.Locations {
							if isImageFilePath(loc.Path) {
								imgPath = strings.TrimSpace(loc.Path)
								break
							}
						}
					}
					if imgPath != "" {
						imgs = append(imgs, ToolImage{
							Path: imgPath,
							Name: filepath.Base(imgPath),
						})
					}
				}
			}
			if out == "" && len(imgs) == 0 {
				out = compactJSONOrEmpty(u.RawOutput)
			}
			if p.toolObserver != nil && p.toolObserver.InterceptToolResult(u.ToolCallID, name, toolStatus, out) {
				return
			}
			emit(Event{
				Kind:       EventToolResult,
				ToolUseID:  u.ToolCallID,
				ToolName:   name,
				ToolOutput: out,
				ToolStatus: toolStatus,
				ToolImages: imgs,
			})
		} else {
			out, _ := extractToolResultTextAndImages(u.Content)
			if out == "" && len(u.RawOutput) > 0 {
				out, _ = extractToolResultTextAndImages(u.RawOutput)
				if out == "" {
					out = compactJSONOrEmpty(u.RawOutput)
				}
			}
			if out != "" || !emittedNewUse {
				emit(Event{
					Kind:              EventToolProgress,
					ToolUseID:         u.ToolCallID,
					ToolName:          name,
					ToolOutput:        out,
					ToolOutputReplace: true,
				})
			}
		}
	case "usage_update":
		// Skip subagent-scoped duplicate usage frames when parent context is reported separately.
		if u.Meta != nil {
			if _, isSub := u.Meta["cognition.ai/subagent_context"]; isSub {
				return
			}
		}
		inTok := u.InputTokens
		outTok := u.OutputTokens
		cacheRead := u.CacheReadTokens
		if cacheRead == 0 {
			cacheRead = u.CachedReadTokens
		}
		if cacheRead == 0 {
			cacheRead = u.CachedInputTokens
		}
		cacheWrite := u.CacheWriteTokens
		if cacheWrite == 0 {
			cacheWrite = u.CachedWriteTokens
		}
		reasoning := u.ReasoningTokens
		if reasoning == 0 {
			reasoning = u.ThoughtTokens
		}
		// Antigravity ACP nests per-turn token counters under `_meta.antigravity.turnUsage`,
		// while top-level `used`/`size` report context window occupancy (not consumed inputTokens).
		if turnMeta := acpNestedMetaMap(u.Meta, "antigravity", "turnUsage"); turnMeta != nil {
			if inTok == 0 {
				inTok = acpMetaInt(turnMeta, "inputTokens")
			}
			if outTok == 0 {
				outTok = acpMetaInt(turnMeta, "outputTokens")
			}
			if cacheRead == 0 {
				cacheRead = acpMetaInt(turnMeta, "cacheReadTokens", "cachedReadTokens", "cachedInputTokens")
			}
			if cacheWrite == 0 {
				cacheWrite = acpMetaInt(turnMeta, "cacheWriteTokens", "cachedWriteTokens")
			}
			if reasoning == 0 {
				reasoning = acpMetaInt(turnMeta, "reasoningTokens", "thoughtTokens")
			}
		}
		if u.Meta != nil {
			if inTok == 0 {
				inTok = acpMetaInt(u.Meta, "cognition.ai/inputTokens", "inputTokens")
			}
			if outTok == 0 {
				outTok = acpMetaInt(u.Meta, "cognition.ai/outputTokens", "outputTokens")
			}
			if cacheRead == 0 {
				cacheRead = acpMetaInt(u.Meta, "cognition.ai/cacheReadTokens", "cognition.ai/cachedReadTokens", "cacheReadTokens", "cachedReadTokens", "cachedInputTokens")
			}
			if cacheWrite == 0 {
				cacheWrite = acpMetaInt(u.Meta, "cognition.ai/cacheWriteTokens", "cognition.ai/cachedWriteTokens", "cacheWriteTokens", "cachedWriteTokens")
			}
			if reasoning == 0 {
				reasoning = acpMetaInt(u.Meta, "cognition.ai/reasoningTokens", "reasoningTokens", "thoughtTokens")
			}
		}
		cost := u.CostUSD
		if cost == 0 {
			cost = u.Cost
		}
		if inTok > 0 || outTok > 0 || cacheRead > 0 || cacheWrite > 0 || reasoning > 0 || cost > 0 {
			model := strings.TrimSpace(u.Model)
			if model == "" {
				model = p.defaultModel
			}
			emit(Event{
				Kind:             EventUsage,
				Model:            model,
				InputTokens:      inTok,
				OutputTokens:     outTok,
				CacheReadTokens:  cacheRead,
				CacheWriteTokens: cacheWrite,
				ReasoningTokens:  reasoning,
				CostUSD:          cost,
			})
		}
	}
}

func acpNestedMetaMap(meta map[string]any, path ...string) map[string]any {
	cur := meta
	for _, key := range path {
		if cur == nil {
			return nil
		}
		next, ok := cur[key].(map[string]any)
		if !ok {
			return nil
		}
		cur = next
	}
	return cur
}

func acpMetaInt(meta map[string]any, keys ...string) int {
	for _, k := range keys {
		if v, ok := meta[k]; ok {
			if f, ok := v.(float64); ok && f > 0 {
				return int(f)
			}
		}
	}
	return 0
}

func extractACPText(raw json.RawMessage) string {
	if len(raw) == 0 || string(raw) == "null" {
		return ""
	}
	var s string
	if json.Unmarshal(raw, &s) == nil {
		return s
	}
	var obj struct {
		Text    string          `json:"text"`
		Content json.RawMessage `json:"content"`
	}
	if json.Unmarshal(raw, &obj) == nil {
		if obj.Text != "" {
			return obj.Text
		}
		if len(obj.Content) > 0 {
			return extractACPText(obj.Content)
		}
	}
	var arr []json.RawMessage
	if json.Unmarshal(raw, &arr) == nil {
		var parts []string
		for _, item := range arr {
			if t := extractACPText(item); t != "" {
				parts = append(parts, t)
			}
		}
		return strings.Join(parts, "\n")
	}
	return ""
}

func compactJSONOrEmpty(raw json.RawMessage) string {
	s := strings.TrimSpace(string(raw))
	if s == "" || s == "null" || s == "{}" {
		return ""
	}
	var str string
	if json.Unmarshal(raw, &str) == nil {
		return str
	}
	return s
}

func applyExtraEnv(base []string, extra map[string]string) []string {
	if len(extra) == 0 {
		return base
	}
	override := make(map[string]bool, len(extra))
	for k := range extra {
		override[strings.ToUpper(k)] = true
	}
	out := make([]string, 0, len(base)+len(extra))
	for _, kv := range base {
		k, _, ok := strings.Cut(kv, "=")
		if ok && override[strings.ToUpper(k)] {
			continue
		}
		out = append(out, kv)
	}
	for k, v := range extra {
		if strings.TrimSpace(k) != "" {
			out = append(out, k+"="+v)
		}
	}
	return out
}

// probeACPModels connects to a stdio ACP agent, creates a disposable session,
// and parses advertised model / effort options from session/new metadata.
func probeACPModels(ctx context.Context, binary string, args []string, extraEnv ...map[string]string) (probedModelsResult, bool) {
	tctx, cancel := context.WithTimeout(ctx, modelProbeTimeout)
	defer cancel()

	cwd, _ := os.Getwd()
	if cwd == "" {
		cwd = os.TempDir()
	}

	env := probeEnv()
	if len(extraEnv) > 0 && len(extraEnv[0]) > 0 {
		env = applyExtraEnv(env, extraEnv[0])
	}

	conn, err := startJSONRPCConn(tctx, binary, args, cwd, env, nil, jsonrpcHandlers{})
	if err != nil {
		return probedModelsResult{}, false
	}
	defer closeJSONRPCProbe(conn, cancel)

	if _, err := conn.Call(tctx, "initialize", map[string]any{
		"protocolVersion":    1,
		"clientCapabilities": map[string]any{},
		"clientInfo":         map[string]any{"name": "clowder-probe", "version": "2.0"},
	}); err != nil {
		return probedModelsResult{}, false
	}

	raw, err := conn.Call(tctx, "session/new", map[string]any{
		"cwd":        cwd,
		"mcpServers": []any{},
	})
	if err != nil {
		return probedModelsResult{}, false
	}

	return parseACPSessionModels(raw)
}

func parseACPSessionModels(raw json.RawMessage) (probedModelsResult, bool) {
	var meta acpSessionMeta
	if err := json.Unmarshal(raw, &meta); err != nil {
		return probedModelsResult{}, false
	}

	var res probedModelsResult
	var efforts []string
	var defaultEffort string
	if effOpt := findACPConfigOption(meta.ConfigOptions, "thought_level", "reasoning_effort", "effort"); effOpt != nil {
		for _, o := range effOpt.flatChoices() {
			if strings.TrimSpace(o.Value) != "" {
				efforts = append(efforts, strings.TrimSpace(o.Value))
			}
		}
		efforts = normalizeEffortLevels(efforts)
		defaultEffort = strings.TrimSpace(effOpt.CurrentValue)
		res.DefaultEffortLevels = efforts
		res.DefaultEffort = defaultEffort
	}

	seen := map[string]bool{}
	if modelOpt := findACPConfigOption(meta.ConfigOptions, "model"); modelOpt != nil {
		cur := strings.TrimSpace(modelOpt.CurrentValue)
		choices := modelOpt.flatChoices()
		distinctGroups := map[string]bool{}
		for _, o := range choices {
			if o.GroupName != "" {
				distinctGroups[o.GroupName] = true
			}
		}
		multiGroup := len(distinctGroups) > 1
		for _, o := range choices {
			id := strings.TrimSpace(o.Value)
			if id == "" || seen[id] {
				continue
			}
			seen[id] = true
			label := strings.TrimSpace(o.Name)
			if label == "" {
				label = id
			}
			if multiGroup && o.GroupName != "" && !strings.HasPrefix(strings.ToLower(label), strings.ToLower(o.GroupName)) {
				label = o.GroupName + " · " + label
			}
			isDef := cur != "" && id == cur
			res.Options = append(res.Options, ModelOption{
				ID:            id,
				Label:         label,
				Description:   strings.TrimSpace(o.Description),
				IsDefault:     isDef,
				EffortLevels:  append([]string{}, efforts...),
				DefaultEffort: defaultEffort,
			})
			if isDef {
				res.DefaultModel = id
				res.DefaultModelLabel = label
			}
		}
	} else if meta.Models != nil {
		cur := strings.TrimSpace(meta.Models.CurrentModelID)
		for _, m := range meta.Models.AvailableModels {
			id := strings.TrimSpace(m.ModelID)
			if id == "" {
				id = strings.TrimSpace(m.ID)
			}
			if id == "" || seen[id] {
				continue
			}
			seen[id] = true
			label := strings.TrimSpace(m.Name)
			if label == "" {
				label = id
			}
			isDef := cur != "" && id == cur
			res.Options = append(res.Options, ModelOption{
				ID:            id,
				Label:         label,
				Description:   strings.TrimSpace(m.Description),
				IsDefault:     isDef,
				EffortLevels:  append([]string{}, efforts...),
				DefaultEffort: defaultEffort,
			})
			if isDef {
				res.DefaultModel = id
				res.DefaultModelLabel = label
			}
		}
	}

	if len(res.Options) == 0 {
		return probedModelsResult{}, false
	}
	return res, true
}

// filterACPErrorStderr strips noisy startup/informational lines emitted by MCP servers
// or model-listing probes on stderr so surfaced turn errors keep the real cause front and center.
func filterACPErrorStderr(tail string) string {
	tail = strings.TrimSpace(tail)
	if tail == "" {
		return ""
	}
	var kept []string
	for _, rawLine := range strings.Split(tail, "\n") {
		line := strings.TrimSpace(rawLine)
		if line == "" {
			continue
		}
		if isNoisyACPStderrLine(line) {
			continue
		}
		kept = append(kept, line)
	}
	return strings.TrimSpace(strings.Join(kept, "\n"))
}

func isNoisyACPStderrLine(line string) bool {
	lower := strings.ToLower(strings.TrimSpace(line))
	if lower == "" {
		return true
	}
	noiseFragments := []string{
		"chrome-devtools-mcp exposes content of the browser instance",
		"debug, and modify any data in the browser or devtools",
		"avoid sharing sensitive or personal information that you do not want to share with mcp clients",
		"performance tools may send trace urls to the google crux api",
		"[chrome-devtools-mcp] the connecting client did not negotiate the mcp roots capability",
		"model listing from ",
	}
	for _, frag := range noiseFragments {
		if strings.Contains(lower, frag) {
			return true
		}
	}
	return false
}
