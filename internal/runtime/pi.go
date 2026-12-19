package runtime

import (
	"bufio"
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

const maxPiInlineImageBytes = 4 * 1024 * 1024

// PiRunner invokes `pi --mode rpc` directly using Pi's native JSONL RPC protocol,
// supporting session persistence, live model/thinking probing, inline images, and mid-turn Steer().
type PiRunner struct {
	Binary     string // defaults to "pi"
	SessionDir string // optional override for --session-dir
}

type piRPCResponse struct {
	Success bool
	Error   string
	Data    json.RawMessage
}

type piRunHandle struct {
	events <-chan Event

	writeMu sync.Mutex
	stdin   io.WriteCloser
	closed  bool

	pendingMu     sync.Mutex
	pending       map[string]chan piRPCResponse
	pendingClosed bool
	nextID        atomic.Int64
}

func (h *piRunHandle) Events() <-chan Event { return h.events }

func (h *piRunHandle) writeJSON(v any) error {
	b, err := json.Marshal(v)
	if err != nil {
		return err
	}
	b = append(b, '\n')

	h.writeMu.Lock()
	defer h.writeMu.Unlock()
	if h.closed || h.stdin == nil {
		return ErrSteerClosed
	}
	_, err = h.stdin.Write(b)
	return err
}

func (h *piRunHandle) closeStdin() {
	h.writeMu.Lock()
	if !h.closed {
		h.closed = true
		if h.stdin != nil {
			_ = h.stdin.Close()
		}
	}
	h.writeMu.Unlock()

	h.pendingMu.Lock()
	h.pendingClosed = true
	for id, ch := range h.pending {
		select {
		case ch <- piRPCResponse{Success: false, Error: ErrSteerClosed.Error()}:
		default:
		}
		delete(h.pending, id)
	}
	h.pendingMu.Unlock()
}

func (h *piRunHandle) request(ctx context.Context, cmdType string, fields map[string]any) (piRPCResponse, error) {
	id := fmt.Sprintf("clowder-%d", h.nextID.Add(1))
	ch := make(chan piRPCResponse, 1)

	h.pendingMu.Lock()
	if h.pendingClosed {
		h.pendingMu.Unlock()
		return piRPCResponse{}, ErrSteerClosed
	}
	h.pending[id] = ch
	h.pendingMu.Unlock()

	payload := map[string]any{
		"id":   id,
		"type": cmdType,
	}
	for k, v := range fields {
		payload[k] = v
	}
	if err := h.writeJSON(payload); err != nil {
		h.pendingMu.Lock()
		delete(h.pending, id)
		h.pendingMu.Unlock()
		return piRPCResponse{}, err
	}

	select {
	case resp := <-ch:
		if !resp.Success {
			msg := resp.Error
			if msg == "" {
				msg = fmt.Sprintf("pi rpc %s rejected", cmdType)
			}
			return resp, errors.New(msg)
		}
		return resp, nil
	case <-ctx.Done():
		h.pendingMu.Lock()
		delete(h.pending, id)
		h.pendingMu.Unlock()
		return piRPCResponse{}, ctx.Err()
	}
}

func (h *piRunHandle) Steer(ctx context.Context, text string, attachments ...Attachment) error {
	if ctx.Err() != nil {
		return ctx.Err()
	}
	steerCtx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()

	fields := map[string]any{"message": text}
	if imgs := buildPiInlineImages(attachments); len(imgs) > 0 {
		fields["images"] = imgs
	}
	_, err := h.request(steerCtx, "steer", fields)
	return err
}

func buildPiInlineImages(attachments []Attachment) []map[string]any {
	var imgs []map[string]any
	for _, att := range attachments {
		if !att.IsImage || att.Path == "" || !isSupportedInlineImageMIME(att.MimeType) {
			continue
		}
		info, err := os.Stat(att.Path)
		if err != nil || info.IsDir() || info.Size() == 0 || info.Size() > maxPiInlineImageBytes {
			continue
		}
		raw, err := os.ReadFile(att.Path)
		if err != nil {
			continue
		}
		imgs = append(imgs, map[string]any{
			"type":     "image",
			"mimeType": strings.ToLower(strings.TrimSpace(att.MimeType)),
			"data":     base64.StdEncoding.EncodeToString(raw),
		})
	}
	return imgs
}

func defaultPiSessionDir() string {
	home, err := os.UserHomeDir()
	if err != nil || home == "" {
		return filepath.Join(os.TempDir(), "clowder-pi-sessions")
	}
	return filepath.Join(home, ".clowder", "pi-sessions")
}

func buildPiArgs(req RunRequest, sessionDir, sysPromptFile string) []string {
	args := []string{"--mode", "rpc"}
	if sessionDir != "" {
		args = append(args, "--session-dir", sessionDir)
	}
	if req.SessionID != "" {
		args = append(args, "--session-id", req.SessionID)
	}
	if model := strings.TrimSpace(req.Model); model != "" {
		args = append(args, "--model", model)
	}
	if effort := strings.TrimSpace(req.ReasoningEffort); effort != "" {
		args = append(args, "--thinking", effort)
	}
	if sysPromptFile != "" {
		args = append(args, "--append-system-prompt", sysPromptFile)
	}
	return args
}

func (r *PiRunner) Run(ctx context.Context, req RunRequest) (RunHandle, error) {
	bin := r.Binary
	if bin == "" {
		bin = "pi"
	}

	sessionDir := r.SessionDir
	if sessionDir == "" {
		sessionDir = defaultPiSessionDir()
	}
	_ = os.MkdirAll(sessionDir, 0o755)

	var tmpPath string
	if strings.TrimSpace(req.SystemPrompt) != "" {
		f, err := os.CreateTemp("", "clowder-pi-sys-*.md")
		if err != nil {
			return nil, fmt.Errorf("create pi system prompt file: %w", err)
		}
		tmpPath = f.Name()
		if _, err := f.WriteString(req.SystemPrompt); err != nil {
			_ = f.Close()
			_ = os.Remove(tmpPath)
			return nil, err
		}
		_ = f.Close()
	}

	args := buildPiArgs(req, sessionDir, tmpPath)
	env := sanitizeEnvForRequest(req)
	procCtx, procCancel := context.WithCancel(context.Background())
	proc, err := startManagedProcess(procCtx, bin, args, req.Cwd, env, func() {
		if tmpPath != "" {
			_ = os.Remove(tmpPath)
		}
	})
	if err != nil {
		procCancel()
		return nil, err
	}

	eventsCh := make(chan Event, 64)
	handle := &piRunHandle{
		events:  eventsCh,
		stdin:   proc.stdin,
		pending: map[string]chan piRPCResponse{},
	}

	parser := &piEventParser{}
	readerDone := make(chan struct{})
	settledCh := make(chan struct{})
	var settleOnce sync.Once
	markSettled := func() {
		settleOnce.Do(func() { close(settledCh) })
	}

	var sawError atomic.Bool
	// State recovery can publish concurrently with EOF or the cancellation fallback.
	var eventsMu sync.RWMutex
	var eventsClosed bool
	send := func(ev Event, terminal bool) {
		eventsMu.RLock()
		defer eventsMu.RUnlock()
		if eventsClosed {
			return
		}
		if ev.Kind == EventError {
			sawError.Store(true)
		}
		if terminal {
			emitTerminalEvent(eventsCh, ev)
			return
		}
		select {
		case eventsCh <- ev:
		case <-ctx.Done():
		case <-settledCh:
		}
	}
	emit := func(ev Event) { send(ev, false) }
	emitFinal := func(ev Event) { send(ev, true) }
	finishEvents := func() {
		markSettled()
		eventsMu.Lock()
		defer eventsMu.Unlock()
		if !eventsClosed {
			eventsClosed = true
			close(eventsCh)
		}
	}

	go func() {
		defer close(readerDone)
		defer finishEvents()
		defer handle.closeStdin()
		defer markSettled()
		defer procCancel()

		scanner := bufio.NewScanner(proc.stdout)
		scanner.Buffer(make([]byte, 64*1024), maxLineBytes)
		var sawSettled bool

		for scanner.Scan() {
			line := bytes.TrimSpace(scanner.Bytes())
			if len(line) == 0 {
				continue
			}

			var env struct {
				ID      string          `json:"id"`
				Type    string          `json:"type"`
				Success bool            `json:"success"`
				Error   string          `json:"error"`
				Data    json.RawMessage `json:"data"`
			}
			if err := json.Unmarshal(line, &env); err != nil {
				continue
			}

			if env.Type == "response" && env.ID != "" {
				handle.pendingMu.Lock()
				ch, ok := handle.pending[env.ID]
				if ok {
					delete(handle.pending, env.ID)
				}
				handle.pendingMu.Unlock()
				if ok {
					ch <- piRPCResponse{Success: env.Success, Error: env.Error, Data: env.Data}
				}
				continue
			}

			if ctx.Err() != nil {
				continue
			}
			if parser.HandleEvent(line, emit) {
				sawSettled = true
				markSettled()
				handle.closeStdin()
				break
			}
		}

		waitErr := proc.waitAndFinish()
		if ctx.Err() != nil {
			emitFinal(Event{Kind: EventError, Err: "已取消执行"})
			emitFinal(Event{Kind: EventDone})
			return
		}
		if msg := parser.FlushPendingError(); msg != "" {
			emitFinal(Event{Kind: EventError, Err: msg})
		}
		if !sawError.Load() && !sawSettled {
			msg := "Pi 进程未返回回合结束信号即提前退出"
			if waitErr != nil {
				msg = waitErr.Error()
			}
			if tail := proc.stderrTail.String(); tail != "" {
				msg = fmt.Sprintf("%s: %s", msg, tail)
			}
			emitFinal(Event{Kind: EventError, Err: msg})
		}
		emitFinal(Event{Kind: EventDone})
	}()

	active := func() bool {
		select {
		case <-settledCh:
			return false
		case <-ctx.Done():
			return false
		default:
			return true
		}
	}
	captureState := func() bool {
		stateCtx, cancel := context.WithTimeout(ctx, 10*time.Second)
		defer cancel()
		resp, err := handle.request(stateCtx, "get_state", nil)
		if err != nil || !active() {
			return false
		}
		var st struct {
			SessionID string `json:"sessionId"`
			Model     struct {
				ID string `json:"id"`
			} `json:"model"`
		}
		if json.Unmarshal(resp.Data, &st) != nil {
			return false
		}
		model := strings.TrimSpace(st.Model.ID)
		if model == "unknown" {
			model = ""
		}
		if model != "" {
			parser.setModel(model)
		}
		if st.SessionID == "" {
			return false
		}
		emit(Event{Kind: EventSessionInit, SessionID: st.SessionID, Model: model})
		return true
	}
	haveSession := captureState()
	if !haveSession && req.SessionID != "" {
		emit(Event{Kind: EventSessionInit, SessionID: req.SessionID})
		haveSession = true
	}

	// Send initial prompt command; keep stdin open so mid-turn Steer() works.
	promptFields := map[string]any{"message": req.Prompt}
	if imgs := buildPiInlineImages(req.Attachments); len(imgs) > 0 {
		promptFields["images"] = imgs
	}
	promptCtx, promptCancel := context.WithTimeout(ctx, 15*time.Second)
	_, promptErr := handle.request(promptCtx, "prompt", promptFields)
	promptCancel()
	if promptErr != nil {
		// If the turn already settled fast before the response arrived, let events drain cleanly.
		select {
		case <-settledCh:
		default:
			handle.closeStdin()
			procCancel()
			proc.killNow()
			timer := time.NewTimer(2 * time.Second)
			select {
			case <-readerDone:
				timer.Stop()
			case <-timer.C:
			}
			return nil, fmt.Errorf("pi prompt: %w", promptErr)
		}
	}

	if promptErr == nil && !haveSession && active() {
		// Let Run return so the caller can drain events while Pi answers get_state.
		go captureState()
	}

	// On cancellation, snapshot descendants, politely request abort while stdin is
	// still open, then force-kill the full process tree / Job Object.
	go func() {
		select {
		case <-ctx.Done():
			proc.snapshotTree()
			abortCtx, cancel := context.WithTimeout(context.Background(), 600*time.Millisecond)
			_, _ = handle.request(abortCtx, "abort", nil)
			cancel()
			handle.closeStdin()
			procCancel()
			proc.killNow()
			timer := time.NewTimer(2 * time.Second)
			select {
			case <-readerDone:
				timer.Stop()
			case <-timer.C:
				emitFinal(Event{Kind: EventError, Err: "已取消执行"})
				emitFinal(Event{Kind: EventDone})
				finishEvents()
			}
		case <-settledCh:
		}
	}()

	return handle, nil
}

type piEventParser struct {
	pendingErr       string
	streamedText     string
	streamedThinking string
	modelMu          sync.RWMutex
	model            string
	accIn            int
	accOut           int
	accCacheRead     int
	accCacheWrite    int
	accCost          float64
}

func (p *piEventParser) setModel(m string) {
	p.modelMu.Lock()
	p.model = m
	p.modelMu.Unlock()
}

func (p *piEventParser) getModel() string {
	p.modelMu.RLock()
	defer p.modelMu.RUnlock()
	return p.model
}

func (p *piEventParser) FlushPendingError() string {
	msg := p.pendingErr
	p.pendingErr = ""
	return msg
}

// HandleEvent maps one Pi JSONL RPC event into normalized Events.
// Returns true when the turn has settled (`agent_end` or `agent_settled`).
func (p *piEventParser) HandleEvent(line []byte, emit func(Event)) bool {
	var env struct {
		Type                  string          `json:"type"`
		WillRetry             *bool           `json:"willRetry"`
		ToolCallID            string          `json:"toolCallId"`
		ToolName              string          `json:"toolName"`
		Args                  json.RawMessage `json:"args"`
		PartialResult         json.RawMessage `json:"partialResult"`
		Result                json.RawMessage `json:"result"`
		IsError               bool            `json:"isError"`
		Aborted               bool            `json:"aborted"`
		Attempt               int             `json:"attempt"`
		MaxAttempts           int             `json:"maxAttempts"`
		DelayMS               int64           `json:"delayMs"`
		Success               bool            `json:"success"`
		ErrorMessage          string          `json:"errorMessage"`
		FinalError            string          `json:"finalError"`
		AssistantMessageEvent *struct {
			Type  string `json:"type"`
			Delta string `json:"delta"`
		} `json:"assistantMessageEvent"`
		Message *struct {
			Role         string `json:"role"`
			Model        string `json:"model"`
			StopReason   string `json:"stopReason"`
			ErrorMessage string `json:"errorMessage"`
			Content      []struct {
				Type     string `json:"type"`
				Text     string `json:"text"`
				Thinking string `json:"thinking"`
			} `json:"content"`
			Usage *struct {
				Input      int `json:"input"`
				Output     int `json:"output"`
				CacheRead  int `json:"cacheRead"`
				CacheWrite int `json:"cacheWrite"`
				Cost       *struct {
					Total float64 `json:"total"`
				} `json:"cost"`
			} `json:"usage"`
		} `json:"message"`
	}
	if err := json.Unmarshal(line, &env); err != nil {
		return false
	}

	switch env.Type {
	case "message_start":
		if env.Message != nil && env.Message.Role == "assistant" {
			p.streamedText = ""
			p.streamedThinking = ""
		}

	case "message_update":
		if env.AssistantMessageEvent == nil || env.AssistantMessageEvent.Delta == "" {
			return false
		}
		switch env.AssistantMessageEvent.Type {
		case "text_delta":
			p.streamedText += env.AssistantMessageEvent.Delta
			emit(Event{Kind: EventTextDelta, Text: env.AssistantMessageEvent.Delta})
		case "thinking_delta":
			p.streamedThinking += env.AssistantMessageEvent.Delta
			emit(Event{Kind: EventThinkingDelta, Text: env.AssistantMessageEvent.Delta})
		}

	case "message_end":
		if env.Message == nil || env.Message.Role != "assistant" {
			return false
		}
		if m := strings.TrimSpace(env.Message.Model); m != "" && m != "unknown" {
			p.setModel(m)
		}
		if env.Message.Usage != nil {
			u := env.Message.Usage
			var cost float64
			if u.Cost != nil {
				cost = u.Cost.Total
			}
			if u.Input > 0 || u.Output > 0 || u.CacheRead > 0 || u.CacheWrite > 0 || cost > 0 {
				p.accIn += u.Input
				p.accOut += u.Output
				p.accCacheRead += u.CacheRead
				p.accCacheWrite += u.CacheWrite
				p.accCost += cost
				emit(Event{
					Kind:             EventUsage,
					Model:            p.getModel(),
					InputTokens:      p.accIn,
					OutputTokens:     p.accOut,
					CacheReadTokens:  p.accCacheRead,
					CacheWriteTokens: p.accCacheWrite,
					CostUSD:          p.accCost,
				})
			}
		}
		if env.Message.StopReason == "error" || env.Message.StopReason == "aborted" {
			msg := strings.TrimSpace(env.Message.ErrorMessage)
			if msg == "" {
				msg = "Pi 执行失败 (" + env.Message.StopReason + ")"
			}
			p.pendingErr = msg
			return false
		}
		p.pendingErr = ""
		// Flush any final text/thinking not already streamed via deltas.
		var fullText, fullThinking strings.Builder
		for _, blk := range env.Message.Content {
			switch blk.Type {
			case "text":
				fullText.WriteString(blk.Text)
			case "thinking":
				if blk.Thinking != "" {
					fullThinking.WriteString(blk.Thinking)
				} else {
					fullThinking.WriteString(blk.Text)
				}
			}
		}
		if ft := fullThinking.String(); ft != "" {
			if strings.HasPrefix(ft, p.streamedThinking) {
				if rem := ft[len(p.streamedThinking):]; rem != "" {
					emit(Event{Kind: EventThinkingDelta, Text: rem})
				}
			} else if strings.TrimSpace(p.streamedThinking) == "" {
				emit(Event{Kind: EventThinkingDelta, Text: ft})
			}
		}
		if tx := fullText.String(); tx != "" {
			if strings.HasPrefix(tx, p.streamedText) {
				if rem := tx[len(p.streamedText):]; rem != "" {
					emit(Event{Kind: EventTextDelta, Text: rem})
				}
			} else if strings.TrimSpace(p.streamedText) == "" {
				emit(Event{Kind: EventTextDelta, Text: tx})
			}
		}
		if strings.EqualFold(strings.TrimSpace(env.Message.StopReason), "length") {
			emit(Event{Kind: EventError, Err: "模型输出达到单次上限被截断 (stopReason=length)"})
		}

	case "tool_execution_start":
		name := strings.TrimSpace(env.ToolName)
		if name == "" {
			name = "tool"
		}
		emit(Event{
			Kind:      EventToolUse,
			ToolUseID: env.ToolCallID,
			ToolName:  name,
			ToolInput: compactJSONOrEmpty(env.Args),
		})

	case "tool_execution_update":
		rawPartial := env.PartialResult
		if len(bytes.TrimSpace(rawPartial)) == 0 {
			rawPartial = env.Result
		}
		out, _ := extractToolResultTextAndImages(rawPartial)
		if out == "" {
			out = compactJSONOrEmpty(rawPartial)
		}
		emit(Event{
			Kind:              EventToolProgress,
			ToolUseID:         env.ToolCallID,
			ToolName:          strings.TrimSpace(env.ToolName),
			ToolOutput:        out,
			ToolOutputReplace: true,
		})

	case "tool_execution_end":
		status := "ok"
		if env.IsError {
			status = "error"
		}
		out, imgs := extractToolResultTextAndImages(env.Result)
		if out == "" && len(imgs) == 0 {
			out = compactJSONOrEmpty(env.Result)
		}
		emit(Event{
			Kind:       EventToolResult,
			ToolUseID:  env.ToolCallID,
			ToolName:   env.ToolName,
			ToolOutput: out,
			ToolStatus: status,
			ToolImages: imgs,
		})

	case "auto_retry_start":
		emit(Event{
			Kind:             EventRetry,
			RetryPhase:       "start",
			RetryAttempt:     env.Attempt,
			RetryMaxAttempts: env.MaxAttempts,
			RetryDelayMS:     env.DelayMS,
			Err:              strings.TrimSpace(env.ErrorMessage),
		})

	case "auto_retry_end":
		errMsg := strings.TrimSpace(env.FinalError)
		if errMsg == "" {
			errMsg = strings.TrimSpace(env.ErrorMessage)
		}
		if env.Success {
			p.pendingErr = ""
		} else if errMsg != "" {
			p.pendingErr = errMsg
		}
		emit(Event{
			Kind:         EventRetry,
			RetryPhase:   "end",
			RetryAttempt: env.Attempt,
			RetrySuccess: env.Success,
			Err:          errMsg,
		})

	case "agent_end":
		if env.WillRetry != nil && *env.WillRetry {
			return false
		}
		fallthrough
	case "agent_settled":
		if msg := p.FlushPendingError(); msg != "" {
			emit(Event{Kind: EventError, Err: msg})
		}
		return true
	}

	return false
}

// probePiModels queries `pi --mode rpc --no-session` for its live model catalog,
// active default model, and supported thinking effort levels.
func probePiModels(ctx context.Context, binPath string) (probedModelsResult, bool) {
	tctx, cancel := context.WithTimeout(ctx, modelProbeTimeout)
	defer cancel()

	cmd, cleanup := startProbeCmd(tctx, binPath, "--mode", "rpc", "--no-session")
	stdin, err := cmd.StdinPipe()
	if err != nil {
		return probedModelsResult{}, false
	}
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		return probedModelsResult{}, false
	}
	cmd.Stderr = nil

	if err := cmd.Start(); err != nil {
		return probedModelsResult{}, false
	}
	defer cleanup()

	reqs := []string{
		`{"id":"1","type":"get_state"}`,
		`{"id":"2","type":"get_available_models"}`,
		`{"id":"3","type":"get_available_thinking_levels"}`,
	}
	if _, err := io.WriteString(stdin, strings.Join(reqs, "\n")+"\n"); err != nil {
		return probedModelsResult{}, false
	}

	lineCh := make(chan []byte, 16)
	go func() {
		defer close(lineCh)
		scanner := bufio.NewScanner(stdout)
		scanner.Buffer(make([]byte, 64*1024), 8*1024*1024)
		for scanner.Scan() {
			cp := append([]byte(nil), scanner.Bytes()...)
			select {
			case lineCh <- cp:
			case <-tctx.Done():
				return
			}
		}
	}()

	responses := map[string]json.RawMessage{}
	for len(responses) < 3 {
		select {
		case <-tctx.Done():
			goto done
		case line, ok := <-lineCh:
			if !ok {
				goto done
			}
			var env struct {
				ID      string          `json:"id"`
				Type    string          `json:"type"`
				Success bool            `json:"success"`
				Data    json.RawMessage `json:"data"`
			}
			if json.Unmarshal(bytes.TrimSpace(line), &env) != nil || env.Type != "response" || env.ID == "" {
				continue
			}
			if env.Success {
				responses[env.ID] = env.Data
			} else {
				responses[env.ID] = nil
			}
		}
	}
done:
	_ = stdin.Close()
	return parsePiProbeResponses(responses["1"], responses["2"], responses["3"])
}

func parsePiProbeResponses(stateRaw, modelsRaw, thinkingRaw json.RawMessage) (probedModelsResult, bool) {
	var state struct {
		ThinkingLevel string `json:"thinkingLevel"`
		Model         *struct {
			Provider string `json:"provider"`
			ID       string `json:"id"`
			Name     string `json:"name"`
		} `json:"model"`
	}
	_ = json.Unmarshal(stateRaw, &state)

	var thinking struct {
		Levels []string `json:"levels"`
	}
	_ = json.Unmarshal(thinkingRaw, &thinking)
	efforts := normalizeEffortLevels(thinking.Levels)

	var catalog struct {
		Models []struct {
			Provider  string `json:"provider"`
			ID        string `json:"id"`
			Name      string `json:"name"`
			Reasoning bool   `json:"reasoning"`
		} `json:"models"`
	}
	_ = json.Unmarshal(modelsRaw, &catalog)

	defaultID := ""
	defaultLabel := ""
	if state.Model != nil && state.Model.Provider != "" && state.Model.ID != "" &&
		!strings.EqualFold(state.Model.Provider, "unknown") && !strings.EqualFold(state.Model.ID, "unknown") {
		defaultID = state.Model.Provider + "/" + state.Model.ID
		defaultLabel = strings.TrimSpace(state.Model.Name)
		if defaultLabel == "" {
			defaultLabel = defaultID
		}
	}

	var res probedModelsResult
	res.DefaultModel = defaultID
	res.DefaultModelLabel = defaultLabel
	res.DefaultEffortLevels = efforts
	res.DefaultEffort = strings.TrimSpace(state.ThinkingLevel)

	seen := map[string]bool{}
	for _, m := range catalog.Models {
		prov := strings.TrimSpace(m.Provider)
		mid := strings.TrimSpace(m.ID)
		if prov == "" || mid == "" || strings.EqualFold(prov, "unknown") || strings.EqualFold(mid, "unknown") {
			continue
		}
		fullID := prov + "/" + mid
		if seen[fullID] {
			continue
		}
		seen[fullID] = true
		label := strings.TrimSpace(m.Name)
		if label == "" {
			label = fullID
		}
		var optEfforts []string
		if m.Reasoning && len(efforts) > 0 {
			optEfforts = append([]string{}, efforts...)
		}
		res.Options = append(res.Options, ModelOption{
			ID:            fullID,
			Label:         label,
			Group:         prov,
			IsDefault:     defaultID != "" && fullID == defaultID,
			EffortLevels:  optEfforts,
			DefaultEffort: res.DefaultEffort,
		})
	}

	if len(res.Options) == 0 && defaultID != "" {
		res.Options = append(res.Options, ModelOption{
			ID:            defaultID,
			Label:         defaultLabel,
			IsDefault:     true,
			EffortLevels:  append([]string{}, efforts...),
			DefaultEffort: res.DefaultEffort,
		})
	}
	if len(res.Options) == 0 {
		return probedModelsResult{}, false
	}
	return res, true
}
