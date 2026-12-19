package runtime

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

// CodexRunner invokes `codex app-server --stdio` (JSON-RPC 2.0) so active turns
// natively support mid-turn `turn/steer` injection without interrupting execution.
type CodexRunner struct {
	Binary string // defaults to "codex"
}

type codexAppServerHandle struct {
	events <-chan Event
	conn   *jsonrpcConn

	stateMu      sync.Mutex
	threadID     string
	activeTurnID string
}

func (h *codexAppServerHandle) Events() <-chan Event { return h.events }

func isCodexLocalImageMIME(mimeType string) bool {
	switch strings.ToLower(strings.TrimSpace(mimeType)) {
	case "image/png", "image/jpeg", "image/gif", "image/webp", "image/bmp":
		return true
	default:
		return false
	}
}

func buildCodexUserInput(text string, attachments []Attachment) []map[string]any {
	items := make([]map[string]any, 0, 1+len(attachments))
	for _, att := range attachments {
		if att.IsImage && strings.TrimSpace(att.Path) != "" && isCodexLocalImageMIME(att.MimeType) {
			items = append(items, map[string]any{
				"type": "localImage",
				"path": att.Path,
			})
		}
	}
	items = append(items, map[string]any{
		"type": "text",
		"text": text,
	})
	return items
}

func (h *codexAppServerHandle) Steer(ctx context.Context, text string, attachments ...Attachment) error {
	h.stateMu.Lock()
	threadID := h.threadID
	turnID := h.activeTurnID
	h.stateMu.Unlock()

	if threadID == "" || turnID == "" {
		return ErrSteerClosed
	}

	steerCtx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()

	_, err := h.conn.Call(steerCtx, "turn/steer", map[string]any{
		"threadId":       threadID,
		"expectedTurnId": turnID,
		"input":          buildCodexUserInput(text, attachments),
	})
	return err
}

func (r *CodexRunner) Run(ctx context.Context, req RunRequest) (RunHandle, error) {
	bin := r.Binary
	if bin == "" {
		bin = "codex"
		if p, ok := resolveCodexBinaryPath(); ok {
			bin = p
		}
	}

	args := []string{"app-server", "--stdio"}
	env := sanitizeEnvForRequest(req)

	eventsCh := make(chan Event, 64)
	handle := &codexAppServerHandle{events: eventsCh}
	parser := &codexAppServerParser{isResume: req.SessionID != "", streamedItems: map[string]bool{}}

	var (
		sawError    atomic.Bool
		sawTurnDone atomic.Bool
		connRef     atomic.Pointer[jsonrpcConn]
	)

	emit := func(ev Event) {
		if ev.Kind == EventError {
			sawError.Store(true)
		}
		emitEventUnlessCanceled(ctx, eventsCh, ev)
	}
	emitFinal := func(ev Event) {
		if ev.Kind == EventError {
			sawError.Store(true)
		}
		emitTerminalEvent(eventsCh, ev)
	}

	procCtx, procCancel := context.WithCancel(context.Background())
	turnDoneCh := make(chan struct{})
	var turnDoneOnce sync.Once
	markTurnDone := func() { turnDoneOnce.Do(func() { close(turnDoneCh) }) }
	var exitCloseOnce sync.Once
	closeEventsOnce := func() { exitCloseOnce.Do(func() { close(eventsCh) }) }

	conn, err := startJSONRPCConn(procCtx, bin, args, req.Cwd, env, nil, jsonrpcHandlers{
		OnServerRequest: func(id json.RawMessage, _ string, _ json.RawMessage) {
			if c := connRef.Load(); c != nil {
				// Auto-accept approval fallback so headless runs never deadlock.
				_ = c.ReplyResult(id, map[string]any{"decision": "accept"})
			}
		},
		OnNotification: func(method string, params json.RawMessage) bool {
			if ctx.Err() != nil {
				return false
			}
			if method == "turn/started" {
				var ts struct {
					ThreadID string `json:"threadId"`
					Turn     struct {
						ID string `json:"id"`
					} `json:"turn"`
				}
				if json.Unmarshal(params, &ts) == nil && ts.Turn.ID != "" {
					handle.stateMu.Lock()
					if sawTurnDone.Load() || (handle.threadID != "" && ts.ThreadID != "" && ts.ThreadID != handle.threadID) {
						handle.stateMu.Unlock()
						return false
					}
					if handle.threadID == "" && ts.ThreadID != "" {
						handle.threadID = ts.ThreadID
					}
					handle.activeTurnID = ts.Turn.ID
					handle.stateMu.Unlock()
					parser.SetRootTurn(ts.Turn.ID)
				}
				return false
			}
			done := parser.HandleNotification(method, params, emit)
			if done {
				sawTurnDone.Store(true)
				handle.stateMu.Lock()
				handle.activeTurnID = ""
				handle.stateMu.Unlock()
				markTurnDone()
				return true
			}
			return false
		},
		OnExit: func(waitErr error) {
			markTurnDone()
			procCancel()
			defer closeEventsOnce()
			if ctx.Err() != nil {
				emitFinal(Event{Kind: EventError, Err: "已取消执行"})
				emitFinal(Event{Kind: EventDone})
				return
			}
			if !sawError.Load() && !sawTurnDone.Load() {
				msg := "codex 进程未返回回合结束信号即提前退出"
				if waitErr != nil {
					msg = waitErr.Error()
				}
				if c := connRef.Load(); c != nil {
					if tail := c.StderrTail(); tail != "" {
						msg = fmt.Sprintf("%s: %s", msg, tail)
					}
				}
				emitFinal(Event{Kind: EventError, Err: msg})
			}
			emitFinal(Event{Kind: EventDone})
		},
	})
	if err != nil {
		procCancel()
		return nil, err
	}
	connRef.Store(conn)
	handle.conn = conn
	abortConn := func() {
		conn.Close()
		procCancel()
		conn.Kill()
		conn.WaitReaderTimeout(2 * time.Second)
	}

	// Handshake: initialize -> initialized -> thread/resume|start -> turn/start.
	initCtx, initCancel := context.WithTimeout(ctx, 15*time.Second)
	defer initCancel()

	if _, err := conn.Call(initCtx, "initialize", map[string]any{
		"clientInfo": map[string]any{
			"name":    "clowder",
			"version": "2.0",
		},
	}); err != nil {
		abortConn()
		return nil, fmt.Errorf("codex initialize: %w", err)
	}
	if err := conn.Notify("initialized", nil); err != nil {
		abortConn()
		return nil, fmt.Errorf("codex initialized: %w", err)
	}

	threadParams := map[string]any{
		"approvalPolicy": "never",
		"sandbox":        "danger-full-access",
	}
	if req.Cwd != "" {
		threadParams["cwd"] = req.Cwd
	}
	if req.Model != "" {
		threadParams["model"] = req.Model
	}
	if req.CodexServiceTier == "priority" || req.CodexServiceTier == "default" {
		threadParams["serviceTier"] = req.CodexServiceTier
	} else if req.SessionID != "" && req.CodexServiceTier == "" {
		// Omitting serviceTier on resume retains the thread's previous override.
		raw, err := conn.Call(initCtx, "config/read", map[string]any{})
		if err != nil {
			abortConn()
			return nil, fmt.Errorf("codex config/read: %w", err)
		}
		var result struct {
			Config struct {
				ServiceTier *string `json:"service_tier"`
			} `json:"config"`
		}
		if err := json.Unmarshal(raw, &result); err != nil {
			abortConn()
			return nil, fmt.Errorf("decode codex config/read: %w", err)
		}
		threadParams["serviceTier"] = result.Config.ServiceTier
	}
	if strings.TrimSpace(req.SystemPrompt) != "" {
		threadParams["developerInstructions"] = req.SystemPrompt
	}

	var threadRaw json.RawMessage
	if req.SessionID != "" {
		handle.stateMu.Lock()
		handle.threadID = req.SessionID
		handle.stateMu.Unlock()
		parser.SetRootThread(req.SessionID)
		resumeParams := map[string]any{
			"threadId": req.SessionID,
		}
		for k, v := range threadParams {
			resumeParams[k] = v
		}
		threadRaw, err = conn.Call(initCtx, "thread/resume", resumeParams)
		if err != nil {
			abortConn()
			if ctx.Err() != nil {
				return nil, ctx.Err()
			}
			// Never silently fall back to a blank thread while the caller only sent
			// incremental history; signal ErrSessionExpired so the engine rebuilds
			// full topic context and retries on a fresh thread.
			return nil, fmt.Errorf("%w: codex thread/resume %s: %v", ErrSessionExpired, req.SessionID, err)
		}
	} else {
		threadRaw, err = conn.Call(initCtx, "thread/start", threadParams)
	}
	if err != nil {
		abortConn()
		return nil, fmt.Errorf("codex thread start: %w", err)
	}

	var threadResp struct {
		ServiceTier     string `json:"serviceTier"`
		Model           string `json:"model"`
		ReasoningEffort string `json:"reasoningEffort"`
		Thread          struct {
			ID    string `json:"id"`
			Model string `json:"model"`
		} `json:"thread"`
	}
	if err := json.Unmarshal(threadRaw, &threadResp); err != nil || threadResp.Thread.ID == "" {
		abortConn()
		return nil, fmt.Errorf("codex thread start: missing thread id")
	}
	if req.SessionID != "" && threadResp.Thread.ID != req.SessionID {
		abortConn()
		return nil, fmt.Errorf("%w: codex thread/resume returned mismatched id %s (want %s)", ErrSessionExpired, threadResp.Thread.ID, req.SessionID)
	}

	resolvedModel := strings.TrimSpace(threadResp.Model)
	if resolvedModel == "" {
		resolvedModel = strings.TrimSpace(threadResp.Thread.Model)
	}
	resolvedEffort := strings.TrimSpace(threadResp.ReasoningEffort)

	handle.stateMu.Lock()
	handle.threadID = threadResp.Thread.ID
	handle.stateMu.Unlock()
	parser.SetRootThread(threadResp.Thread.ID)

	emit(Event{
		Kind:            EventSessionInit,
		SessionID:       threadResp.Thread.ID,
		Model:           resolvedModel,
		ReasoningEffort: resolvedEffort,
		ServiceTier:     &threadResp.ServiceTier,
	})

	turnParams := map[string]any{
		"threadId":       threadResp.Thread.ID,
		"approvalPolicy": "never",
		"input":          buildCodexUserInput(req.Prompt, req.Attachments),
	}
	if req.Cwd != "" {
		turnParams["cwd"] = req.Cwd
	}
	if effort := strings.TrimSpace(req.ReasoningEffort); effort != "" {
		turnParams["effort"] = effort
	}

	if tier, ok := threadParams["serviceTier"]; ok {
		turnParams["serviceTier"] = tier
	}
	turnCh, cleanupTurn, err := conn.startCall("turn/start", turnParams, func(resp *rpcResponse) {
		// Bind the turn before the reader dispatches any subsequent usage notification.
		var turnResp struct {
			Turn struct {
				ID string `json:"id"`
			} `json:"turn"`
		}
		if json.Unmarshal(resp.Result, &turnResp) == nil && turnResp.Turn.ID != "" {
			handle.stateMu.Lock()
			if !sawTurnDone.Load() {
				handle.activeTurnID = turnResp.Turn.ID
			}
			handle.stateMu.Unlock()
			parser.SetRootTurn(turnResp.Turn.ID)
		}
	})
	if err == nil {
		select {
		case resp := <-turnCh:
			if resp.closed {
				err = ErrSteerClosed
			} else if resp.Err != "" {
				err = errors.New(resp.Err)
			}
		case <-initCtx.Done():
			cleanupTurn()
			err = initCtx.Err()
		}
	}
	if err != nil {
		abortConn()
		return nil, fmt.Errorf("codex turn start: %w", err)
	}

	// Coordinate graceful turn/interrupt before killing the full process tree on cancel.
	go func() {
		select {
		case <-ctx.Done():
			conn.SnapshotTree()
			handle.stateMu.Lock()
			tid := handle.threadID
			turnID := handle.activeTurnID
			handle.stateMu.Unlock()
			if tid != "" && turnID != "" {
				intCtx, intCancel := context.WithTimeout(context.Background(), 500*time.Millisecond)
				_, _ = conn.Call(intCtx, "turn/interrupt", map[string]any{
					"threadId": tid,
					"turnId":   turnID,
				})
				intCancel()
			}
			conn.Close()
			procCancel()
			conn.Kill()
			if !conn.WaitReaderTimeout(2 * time.Second) {
				emitFinal(Event{Kind: EventError, Err: "已取消执行"})
				emitFinal(Event{Kind: EventDone})
				closeEventsOnce()
			}
		case <-turnDoneCh:
			if !conn.WaitReaderTimeout(500 * time.Millisecond) {
				conn.Close()
				procCancel()
				conn.Kill()
				conn.WaitReaderTimeout(2 * time.Second)
			}
		}
	}()

	return handle, nil
}

func resolveCodexBinaryPath() (string, bool) {
	if p, ok := ResolveCLIBinary("codex"); ok {
		return p, true
	}
	return platformCodexDesktopBinary(strings.TrimSpace(os.Getenv("CODEX_DESKTOP_ROOT")))
}

// IsCodexDesktopPath reports whether binPath is a bundled Codex Desktop binary.
func IsCodexDesktopPath(binPath string) bool {
	normalize := func(p string) string {
		if r, err := filepath.EvalSymlinks(p); err == nil {
			p = r
		}
		return strings.ToLower(filepath.ToSlash(filepath.Clean(strings.ReplaceAll(p, `\`, "/"))))
	}
	s := normalize(binPath)
	dir, ok := strings.CutSuffix(s, "/app/resources/codex.exe")
	if ok {
		if strings.HasPrefix(filepath.Base(dir), "openai.codex_") {
			return true
		}
	} else if dir, ok = strings.CutSuffix(s, "/contents/resources/codex"); ok && filepath.Base(dir) == "codex.app" {
		return true
	}
	if !ok {
		return false
	}
	envRoot := strings.TrimSpace(os.Getenv("CODEX_DESKTOP_ROOT"))
	return envRoot != "" && !isCodexPrimaryRuntimeDir(dir) && dir == normalize(envRoot)
}

func isCodexPrimaryRuntimeDir(dir string) bool {
	return strings.HasPrefix(strings.ToLower(filepath.Base(dir)), "openai.codexprimaryruntime.")
}

type codexTokenCounts struct {
	InputTokens           int `json:"inputTokens"`
	CachedInputTokens     int `json:"cachedInputTokens"`
	CacheWriteInputTokens int `json:"cacheWriteInputTokens"`
	OutputTokens          int `json:"outputTokens"`
	ReasoningOutputTokens int `json:"reasoningOutputTokens"`
}

func (c codexTokenCounts) nonzero() bool { return c != (codexTokenCounts{}) }

type codexAppServerParser struct {
	isResume bool
	// Only the notification reader mutates these per-run counters.
	hasBaseline bool
	prevTotal   codexTokenCounts
	turnUsage   Event
	// Only the scope is shared between the handshake and the notification reader.
	mu           sync.RWMutex
	rootThreadID string
	rootTurnID   string

	emittedAgentMsg bool
	streamedItems   map[string]bool
	emittedToolIDs  map[string]bool
	reroutedModel   string
	lastModel       string
	lastEffort      string
}

func (p *codexAppServerParser) SetRootThread(threadID string) {
	p.mu.Lock()
	p.rootThreadID = strings.TrimSpace(threadID)
	p.mu.Unlock()
}

func (p *codexAppServerParser) SetRootTurn(turnID string) {
	p.mu.Lock()
	p.rootTurnID = strings.TrimSpace(turnID)
	p.mu.Unlock()
}

func (p *codexAppServerParser) rootScope() (threadID, turnID string) {
	p.mu.RLock()
	defer p.mu.RUnlock()
	return p.rootThreadID, p.rootTurnID
}

func extractCodexNotificationScope(params json.RawMessage) (threadID, turnID string) {
	var v struct {
		ThreadID      string `json:"threadId"`
		ThreadIDSnake string `json:"thread_id"`
		TurnID        string `json:"turnId"`
		TurnIDSnake   string `json:"turn_id"`
		Turn          struct {
			ID string `json:"id"`
		} `json:"turn"`
	}
	if json.Unmarshal(params, &v) != nil {
		return "", ""
	}
	return firstNonEmptyStr(v.ThreadID, v.ThreadIDSnake), firstNonEmptyStr(v.TurnID, v.TurnIDSnake, v.Turn.ID)
}

// HandleNotification maps one Codex app-server v2 notification into normalized Events.
// Returns true when `turn/completed` is observed.
func (p *codexAppServerParser) HandleNotification(method string, params json.RawMessage, emit func(Event)) bool {
	rootThreadID, rootTurnID := p.rootScope()
	if method != "thread/started" {
		// Scope by the envelope, not by the child referenced inside a collaboration item.
		tid, turnID := extractCodexNotificationScope(params)
		if rootThreadID != "" && tid != "" && tid != rootThreadID {
			return false
		}
		if rootTurnID != "" && turnID != "" && turnID != rootTurnID {
			return false
		}
	}
	if p.streamedItems == nil {
		p.streamedItems = map[string]bool{}
	}
	if p.emittedToolIDs == nil {
		p.emittedToolIDs = map[string]bool{}
	}

	switch method {
	case "thread/started":
		var v struct {
			Thread struct {
				ID             string `json:"id"`
				ParentThreadID string `json:"parentThreadId"`
			} `json:"thread"`
		}
		if json.Unmarshal(params, &v) != nil || strings.TrimSpace(v.Thread.ParentThreadID) != "" {
			return false
		}
		tid := strings.TrimSpace(v.Thread.ID)
		if tid == "" || (rootThreadID != "" && tid != rootThreadID) {
			return false
		}
		if rootThreadID == "" {
			p.SetRootThread(tid)
		}
		emit(Event{Kind: EventSessionInit, SessionID: tid})

	case "model/rerouted":
		var v struct {
			FromModel string `json:"fromModel"`
			ToModel   string `json:"toModel"`
		}
		if json.Unmarshal(params, &v) == nil {
			toModel := strings.TrimSpace(v.ToModel)
			fromModel := strings.TrimSpace(v.FromModel)
			if toModel != "" {
				p.reroutedModel = toModel
				p.lastModel = toModel
				emit(Event{
					Kind:      EventModelUpdate,
					Model:     toModel,
					FromModel: fromModel,
				})
			}
		}

	case "thread/settings/updated":
		var v struct {
			ThreadSettings struct {
				Model  string `json:"model"`
				Effort string `json:"effort"`
			} `json:"threadSettings"`
		}
		if json.Unmarshal(params, &v) == nil {
			nextModel := strings.TrimSpace(v.ThreadSettings.Model)
			nextEffort := strings.TrimSpace(v.ThreadSettings.Effort)
			var emitModel, emitEffort string
			if p.reroutedModel == "" && nextModel != "" && nextModel != p.lastModel {
				p.lastModel = nextModel
				emitModel = nextModel
			}
			if nextEffort != "" && nextEffort != p.lastEffort {
				p.lastEffort = nextEffort
				emitEffort = nextEffort
			}
			if emitModel != "" || emitEffort != "" {
				emit(Event{
					Kind:            EventModelUpdate,
					Model:           emitModel,
					ReasoningEffort: emitEffort,
				})
			}
		}

	case "item/agentMessage/delta":
		var v struct {
			ItemID string `json:"itemId"`
			Delta  string `json:"delta"`
		}
		if json.Unmarshal(params, &v) == nil && v.Delta != "" {
			if v.ItemID != "" {
				if !p.streamedItems[v.ItemID] && p.emittedAgentMsg {
					emit(Event{Kind: EventTextDelta, Text: "\n\n"})
				}
				p.streamedItems[v.ItemID] = true
			}
			p.emittedAgentMsg = true
			emit(Event{Kind: EventTextDelta, Text: v.Delta})
		}

	case "item/reasoning/textDelta", "item/reasoning/summaryTextDelta":
		var v struct {
			Delta string `json:"delta"`
		}
		if json.Unmarshal(params, &v) == nil && v.Delta != "" {
			emit(Event{Kind: EventThinkingDelta, Text: v.Delta})
		}

	case "item/started":
		var v struct {
			Item struct {
				ID                string          `json:"id"`
				Type              string          `json:"type"`
				Command           string          `json:"command"`
				Path              string          `json:"path"`
				Server            string          `json:"server"`
				Tool              string          `json:"tool"`
				Arguments         json.RawMessage `json:"arguments"`
				Prompt            string          `json:"prompt"`
				Model             string          `json:"model"`
				ReasoningEffort   string          `json:"reasoningEffort"`
				ReceiverThreadIDs []string        `json:"receiverThreadIds"`
				AgentPath         string          `json:"agentPath"`
				AgentThreadID     string          `json:"agentThreadId"`
				Kind              string          `json:"kind"`
			} `json:"item"`
		}
		if json.Unmarshal(params, &v) == nil {
			switch v.Item.Type {
			case "commandExecution", "command_execution":
				if v.Item.ID != "" {
					p.emittedToolIDs[v.Item.ID] = true
				}
				emit(Event{
					Kind:      EventToolUse,
					ToolUseID: v.Item.ID,
					ToolName:  "shell",
					ToolInput: v.Item.Command,
				})
			case "imageView", "image_view":
				if v.Item.ID != "" {
					p.emittedToolIDs[v.Item.ID] = true
				}
				inJSON, _ := json.Marshal(map[string]string{"path": v.Item.Path})
				emit(Event{
					Kind:      EventToolUse,
					ToolUseID: v.Item.ID,
					ToolName:  "view_image",
					ToolInput: string(inJSON),
				})
			case "mcpToolCall", "mcp_tool_call":
				if v.Item.ID != "" {
					p.emittedToolIDs[v.Item.ID] = true
				}
				toolName := strings.TrimSpace(v.Item.Tool)
				if srv := strings.TrimSpace(v.Item.Server); srv != "" && toolName != "" {
					toolName = srv + ":" + toolName
				}
				if toolName == "" {
					toolName = "mcp_tool"
				}
				emit(Event{
					Kind:      EventToolUse,
					ToolUseID: v.Item.ID,
					ToolName:  toolName,
					ToolInput: compactJSONOrEmpty(v.Item.Arguments),
				})
			case "collabAgentToolCall", "collab_agent_tool_call":
				if v.Item.ID != "" {
					p.emittedToolIDs[v.Item.ID] = true
				}
				emit(Event{
					Kind:      EventToolUse,
					ToolUseID: v.Item.ID,
					ToolName:  codexCollabToolName(v.Item.Tool),
					ToolInput: buildCodexCollabToolInput(v.Item.Tool, v.Item.Prompt, v.Item.Model, v.Item.ReasoningEffort, v.Item.ReceiverThreadIDs),
				})
			case "subAgentActivity", "sub_agent_activity":
				if v.Item.ID != "" {
					p.emittedToolIDs[v.Item.ID] = true
				}
				emit(Event{
					Kind:      EventToolUse,
					ToolUseID: v.Item.ID,
					ToolName:  "subagent:activity",
					ToolInput: buildCodexSubAgentActivityInput(v.Item.AgentPath, v.Item.Kind, v.Item.Model, v.Item.ReasoningEffort),
				})
			}
		}

	case "item/commandExecution/outputDelta", "item/command_execution/output_delta":
		var v struct {
			ItemID string `json:"itemId"`
			Delta  string `json:"delta"`
		}
		if json.Unmarshal(params, &v) == nil && (v.Delta != "" || v.ItemID != "") {
			emit(Event{
				Kind:              EventToolProgress,
				ToolUseID:         v.ItemID,
				ToolName:          "shell",
				ToolOutput:        v.Delta,
				ToolOutputReplace: false,
			})
		}

	case "item/fileChange/outputDelta", "item/file_change/output_delta":
		var v struct {
			ItemID string `json:"itemId"`
			Delta  string `json:"delta"`
		}
		if json.Unmarshal(params, &v) == nil && (v.Delta != "" || v.ItemID != "") {
			emit(Event{
				Kind:              EventToolProgress,
				ToolUseID:         v.ItemID,
				ToolName:          "file_change",
				ToolOutput:        v.Delta,
				ToolOutputReplace: false,
			})
		}

	case "item/mcpToolCall/progress", "item/mcp_tool_call/progress":
		var v struct {
			ItemID  string `json:"itemId"`
			Message string `json:"message"`
		}
		if json.Unmarshal(params, &v) == nil && (v.Message != "" || v.ItemID != "") {
			out := strings.TrimSpace(v.Message)
			if out != "" {
				out += "\n"
			}
			emit(Event{
				Kind:              EventToolProgress,
				ToolUseID:         v.ItemID,
				ToolOutput:        out,
				ToolOutputReplace: false,
			})
		}

	case "item/completed":
		var v struct {
			Item struct {
				ID                string          `json:"id"`
				Type              string          `json:"type"`
				Text              string          `json:"text"`
				Command           string          `json:"command"`
				Path              string          `json:"path"`
				Server            string          `json:"server"`
				Tool              string          `json:"tool"`
				Arguments         json.RawMessage `json:"arguments"`
				Result            json.RawMessage `json:"result"`
				Error             json.RawMessage `json:"error"`
				AggregatedOutput  string          `json:"aggregatedOutput"`
				ExitCode          *int            `json:"exitCode"`
				Status            string          `json:"status"`
				Prompt            string          `json:"prompt"`
				Model             string          `json:"model"`
				ReasoningEffort   string          `json:"reasoningEffort"`
				ReceiverThreadIDs []string        `json:"receiverThreadIds"`
				AgentsStates      map[string]struct {
					Status  string `json:"status"`
					Message string `json:"message"`
				} `json:"agentsStates"`
				AgentPath     string `json:"agentPath"`
				AgentThreadID string `json:"agentThreadId"`
				Kind          string `json:"kind"`
				Changes       []struct {
					Path string `json:"path"`
					Kind any    `json:"kind"`
					Diff string `json:"diff"`
				} `json:"changes"`
			} `json:"item"`
		}
		if json.Unmarshal(params, &v) != nil {
			return false
		}
		switch v.Item.Type {
		case "commandExecution", "command_execution":
			status := "ok"
			if (v.Item.ExitCode != nil && *v.Item.ExitCode != 0) || v.Item.Status == "failed" || v.Item.Status == "declined" {
				status = "error"
			}
			emit(Event{
				Kind:         EventToolResult,
				ToolUseID:    v.Item.ID,
				ToolName:     "shell",
				ToolOutput:   v.Item.AggregatedOutput,
				ToolStatus:   status,
				ToolExitCode: v.Item.ExitCode,
			})
		case "imageView", "image_view":
			if v.Item.ID == "" || !p.emittedToolIDs[v.Item.ID] {
				if v.Item.ID != "" {
					p.emittedToolIDs[v.Item.ID] = true
				}
				inJSON, _ := json.Marshal(map[string]string{"path": v.Item.Path})
				emit(Event{
					Kind:      EventToolUse,
					ToolUseID: v.Item.ID,
					ToolName:  "view_image",
					ToolInput: string(inJSON),
				})
			}
			var imgs []ToolImage
			if pth := strings.TrimSpace(v.Item.Path); pth != "" {
				imgs = append(imgs, ToolImage{
					Path: pth,
					Name: filepath.Base(pth),
				})
			}
			emit(Event{
				Kind:       EventToolResult,
				ToolUseID:  v.Item.ID,
				ToolName:   "view_image",
				ToolStatus: "ok",
				ToolImages: imgs,
			})
		case "mcpToolCall", "mcp_tool_call":
			toolName := strings.TrimSpace(v.Item.Tool)
			if srv := strings.TrimSpace(v.Item.Server); srv != "" && toolName != "" {
				toolName = srv + ":" + toolName
			}
			if toolName == "" {
				toolName = "mcp_tool"
			}
			if v.Item.ID == "" || !p.emittedToolIDs[v.Item.ID] {
				if v.Item.ID != "" {
					p.emittedToolIDs[v.Item.ID] = true
				}
				emit(Event{
					Kind:      EventToolUse,
					ToolUseID: v.Item.ID,
					ToolName:  toolName,
					ToolInput: compactJSONOrEmpty(v.Item.Arguments),
				})
			}
			status := "ok"
			if v.Item.Status == "failed" || v.Item.Status == "declined" || v.Item.Status == "error" {
				status = "error"
			}
			out, imgs := extractToolResultTextAndImages(v.Item.Result)
			if status == "error" && out == "" {
				out, _ = extractToolResultTextAndImages(v.Item.Error)
				if out == "" {
					out = compactJSONOrEmpty(v.Item.Error)
				}
			}
			if out == "" && len(imgs) == 0 {
				out = compactJSONOrEmpty(v.Item.Result)
			}
			emit(Event{
				Kind:       EventToolResult,
				ToolUseID:  v.Item.ID,
				ToolName:   toolName,
				ToolOutput: out,
				ToolStatus: status,
				ToolImages: imgs,
			})
		case "fileChange", "file_change":
			paths := make([]string, 0, len(v.Item.Changes))
			diffs := make([]string, 0, len(v.Item.Changes))
			for _, ch := range v.Item.Changes {
				paths = append(paths, fmt.Sprintf("%v %s", ch.Kind, ch.Path))
				if strings.TrimSpace(ch.Diff) != "" {
					diffs = append(diffs, ch.Diff)
				}
			}
			emit(Event{
				Kind:      EventToolUse,
				ToolUseID: v.Item.ID,
				ToolName:  "file_change",
				ToolInput: strings.Join(paths, ", "),
			})
			status := "ok"
			if v.Item.Status == "failed" || v.Item.Status == "declined" {
				status = "error"
			}
			emit(Event{
				Kind:       EventToolResult,
				ToolUseID:  v.Item.ID,
				ToolName:   "file_change",
				ToolOutput: strings.Join(diffs, "\n\n"),
				ToolStatus: status,
			})
		case "collabAgentToolCall", "collab_agent_tool_call":
			toolName := codexCollabToolName(v.Item.Tool)
			if v.Item.ID == "" || !p.emittedToolIDs[v.Item.ID] {
				if v.Item.ID != "" {
					p.emittedToolIDs[v.Item.ID] = true
				}
				emit(Event{
					Kind:      EventToolUse,
					ToolUseID: v.Item.ID,
					ToolName:  toolName,
					ToolInput: buildCodexCollabToolInput(v.Item.Tool, v.Item.Prompt, v.Item.Model, v.Item.ReasoningEffort, v.Item.ReceiverThreadIDs),
				})
			}
			status := "ok"
			if v.Item.Status == "failed" || v.Item.Status == "interrupted" || v.Item.Status == "error" {
				status = "error"
			}
			var lines []string
			if len(v.Item.AgentsStates) > 0 {
				ids := make([]string, 0, len(v.Item.AgentsStates))
				for id := range v.Item.AgentsStates {
					ids = append(ids, id)
				}
				sortStrings(ids)
				for _, id := range ids {
					st := v.Item.AgentsStates[id]
					shortID := id
					if len(shortID) > 8 {
						shortID = shortID[:8]
					}
					msg := strings.TrimSpace(st.Message)
					if msg != "" {
						lines = append(lines, fmt.Sprintf("%s [%s]: %s", shortID, st.Status, msg))
					} else if st.Status != "" {
						lines = append(lines, fmt.Sprintf("%s [%s]", shortID, st.Status))
					}
				}
			}
			emit(Event{
				Kind:       EventToolResult,
				ToolUseID:  v.Item.ID,
				ToolName:   toolName,
				ToolOutput: strings.Join(lines, "\n"),
				ToolStatus: status,
			})
		case "subAgentActivity", "sub_agent_activity":
			if v.Item.ID == "" || !p.emittedToolIDs[v.Item.ID] {
				if v.Item.ID != "" {
					p.emittedToolIDs[v.Item.ID] = true
				}
				emit(Event{
					Kind:      EventToolUse,
					ToolUseID: v.Item.ID,
					ToolName:  "subagent:activity",
					ToolInput: buildCodexSubAgentActivityInput(v.Item.AgentPath, v.Item.Kind, v.Item.Model, v.Item.ReasoningEffort),
				})
			}
			status := "ok"
			if strings.EqualFold(v.Item.Kind, "interrupted") {
				status = "error"
			}
			out := formatCodexSubAgentActivitySummary(v.Item.AgentPath, v.Item.Kind)
			emit(Event{
				Kind:       EventToolResult,
				ToolUseID:  v.Item.ID,
				ToolName:   "subagent:activity",
				ToolOutput: out,
				ToolStatus: status,
			})
		case "agentMessage", "agent_message":
			if v.Item.Text != "" && !p.streamedItems[v.Item.ID] {
				txt := v.Item.Text
				if p.emittedAgentMsg {
					txt = "\n\n" + txt
				}
				p.emittedAgentMsg = true
				emit(Event{Kind: EventTextDelta, Text: txt})
			}
		}

	case "thread/tokenUsage/updated":
		var v struct {
			TokenUsage struct {
				Last  codexTokenCounts `json:"last"`
				Total codexTokenCounts `json:"total"`
			} `json:"tokenUsage"`
		}
		if json.Unmarshal(params, &v) == nil {
			last, total := v.TokenUsage.Last, v.TokenUsage.Total
			if p.isResume && rootTurnID == "" {
				if total.nonzero() {
					p.prevTotal, p.hasBaseline = total, true
				}
				return false
			}
			step := last
			if total.nonzero() {
				if p.hasBaseline {
					d := codexTokenCounts{
						InputTokens:           total.InputTokens - p.prevTotal.InputTokens,
						CachedInputTokens:     total.CachedInputTokens - p.prevTotal.CachedInputTokens,
						CacheWriteInputTokens: total.CacheWriteInputTokens - p.prevTotal.CacheWriteInputTokens,
						OutputTokens:          total.OutputTokens - p.prevTotal.OutputTokens,
						ReasoningOutputTokens: total.ReasoningOutputTokens - p.prevTotal.ReasoningOutputTokens,
					}
					if min(d.InputTokens, d.CachedInputTokens, d.CacheWriteInputTokens, d.OutputTokens, d.ReasoningOutputTokens) < 0 {
						// Counter reset: only last is attributable to this turn.
						if !last.nonzero() {
							return false
						}
					} else {
						step = d
					}
				} else if !last.nonzero() && !p.isResume {
					step = total
				}
				p.prevTotal, p.hasBaseline = total, true
			} else if p.hasBaseline {
				p.prevTotal.InputTokens += last.InputTokens
				p.prevTotal.CachedInputTokens += last.CachedInputTokens
				p.prevTotal.CacheWriteInputTokens += last.CacheWriteInputTokens
				p.prevTotal.OutputTokens += last.OutputTokens
				p.prevTotal.ReasoningOutputTokens += last.ReasoningOutputTokens
			}
			if !step.nonzero() {
				return false
			}
			u := &p.turnUsage
			u.Kind, u.Model = EventUsage, p.reroutedModel
			u.InputTokens += max(0, step.InputTokens-step.CachedInputTokens)
			u.CacheReadTokens += step.CachedInputTokens
			u.CacheWriteTokens += step.CacheWriteInputTokens
			u.OutputTokens += step.OutputTokens
			u.ReasoningTokens += step.ReasoningOutputTokens
			emit(*u)
		}

	case "error":
		var v struct {
			Message string `json:"message"`
			Error   *struct {
				Message string `json:"message"`
			} `json:"error"`
		}
		if json.Unmarshal(params, &v) == nil {
			msg := v.Message
			if msg == "" && v.Error != nil {
				msg = v.Error.Message
			}
			if strings.HasPrefix(msg, "Reconnecting...") {
				emit(Event{
					Kind:       EventRetry,
					RetryPhase: "start",
					Text:       msg,
				})
				return false
			}
			if msg == "" {
				msg = "codex execution failed"
			}
			emit(Event{Kind: EventError, Err: msg})
		}

	case "turn/completed":
		var v struct {
			Turn struct {
				Status string `json:"status"`
				Error  *struct {
					Message string `json:"message"`
				} `json:"error"`
			} `json:"turn"`
		}
		if json.Unmarshal(params, &v) == nil {
			status := strings.ToLower(strings.TrimSpace(v.Turn.Status))
			if status == "failed" || v.Turn.Error != nil {
				msg := "codex turn failed"
				if v.Turn.Error != nil && v.Turn.Error.Message != "" {
					msg = v.Turn.Error.Message
				}
				emit(Event{Kind: EventError, Err: msg})
			} else if status == "interrupted" || status == "incomplete" {
				emit(Event{Kind: EventError, Err: fmt.Sprintf("codex 回合未正常完成 (status=%s)", status)})
			}
		}
		return true
	}

	return false
}

func sortStrings(ss []string) { sort.Strings(ss) }

func codexCollabToolName(tool string) string {
	t := strings.TrimSpace(tool)
	if t == "" {
		return "subagent"
	}
	return "subagent:" + t
}

func buildCodexCollabToolInput(tool, prompt, model, effort string, receivers []string) string {
	m := map[string]any{}
	if t := strings.TrimSpace(tool); t != "" {
		m["tool"] = t
	}
	if p := strings.TrimSpace(prompt); p != "" {
		m["prompt"] = p
	}
	if md := strings.TrimSpace(model); md != "" {
		m["model"] = md
	}
	if ef := strings.TrimSpace(effort); ef != "" {
		m["reasoningEffort"] = ef
	}
	if len(receivers) > 0 {
		m["receiverThreadIds"] = receivers
	}
	if len(m) == 0 {
		return ""
	}
	b, err := json.Marshal(m)
	if err != nil {
		return ""
	}
	return string(b)
}

func buildCodexSubAgentActivityInput(agentPath, kind, model, effort string) string {
	m := map[string]any{}
	if p := strings.TrimSpace(agentPath); p != "" {
		m["agentPath"] = p
	}
	if k := strings.TrimSpace(kind); k != "" {
		m["kind"] = k
	}
	if md := strings.TrimSpace(model); md != "" {
		m["model"] = md
	}
	if ef := strings.TrimSpace(effort); ef != "" {
		m["reasoningEffort"] = ef
	}
	if len(m) == 0 {
		return ""
	}
	b, err := json.Marshal(m)
	if err != nil {
		return ""
	}
	return string(b)
}

func formatCodexSubAgentActivitySummary(agentPath, kind string) string {
	label := strings.TrimSpace(agentPath)
	if label == "" {
		label = "子代理"
	}
	switch strings.ToLower(strings.TrimSpace(kind)) {
	case "started":
		return label + " 已启动"
	case "interacted":
		return label + " 已交互"
	case "interrupted":
		return label + " 已中断"
	case "completed":
		return label + " 已完成"
	default:
		if k := strings.TrimSpace(kind); k != "" {
			return label + " · " + k
		}
		return label
	}
}
