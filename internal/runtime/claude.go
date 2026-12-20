package runtime

import (
	"bufio"
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"
	"sync"
)

const maxClaudeInlineImageBytes = 4 * 1024 * 1024 // 4 MB raw file cap for base64 image blocks

// ClaudeRateLimitInfo carries passive quota telemetry emitted by Claude Code's
// `rate_limit_event` stream frames (derived from Anthropic's unified rate-limit headers).
type ClaudeRateLimitInfo struct {
	RateLimitType  string
	Utilization    float64 // 0..1 fraction (or 0..100 if > 1)
	ResetsAt       int64   // Unix seconds
	Status         string  // allowed | allowed_warning | rejected
	IsUsingOverage *bool
}

var (
	claudeRateLimitMu       sync.RWMutex
	claudeRateLimitObserver func(context.Context) func(ClaudeRateLimitInfo)
)

// SetClaudeRateLimitObserver registers a passive listener notified whenever Claude Code
// emits a `rate_limit_event` during a normal turn.
func SetClaudeRateLimitObserver(fn func(context.Context) func(ClaudeRateLimitInfo)) {
	claudeRateLimitMu.Lock()
	claudeRateLimitObserver = fn
	claudeRateLimitMu.Unlock()
}

func bindClaudeRateLimit(ctx context.Context) func(ClaudeRateLimitInfo) {
	claudeRateLimitMu.RLock()
	fn := claudeRateLimitObserver
	claudeRateLimitMu.RUnlock()
	if fn != nil {
		return fn(ctx)
	}
	return nil
}

// ClaudeRunner invokes `claude -p --input-format stream-json --output-format stream-json`
// with a bidirectional stdin pipe so mid-turn Steer() messages are injected live.
type ClaudeRunner struct {
	Binary string // defaults to "claude"
}

type claudeRunHandle struct {
	events <-chan Event

	mu     sync.Mutex
	stdin  io.WriteCloser
	closed bool
}

func (h *claudeRunHandle) Events() <-chan Event {
	return h.events
}

func (h *claudeRunHandle) Steer(ctx context.Context, text string, attachments ...Attachment) error {
	if ctx.Err() != nil {
		return ctx.Err()
	}
	frame, err := marshalClaudeUserFrame(text, attachments)
	if err != nil {
		return err
	}
	h.mu.Lock()
	defer h.mu.Unlock()
	if h.closed || h.stdin == nil {
		return ErrSteerClosed
	}
	if _, err := h.stdin.Write(frame); err != nil {
		return err
	}
	return nil
}

func (h *claudeRunHandle) closeStdin() {
	h.mu.Lock()
	if !h.closed {
		h.closed = true
		if h.stdin != nil {
			_ = h.stdin.Close()
		}
	}
	h.mu.Unlock()
}

func isSupportedInlineImageMIME(mimeType string) bool {
	switch strings.ToLower(strings.TrimSpace(mimeType)) {
	case "image/png", "image/jpeg", "image/gif", "image/webp":
		return true
	default:
		return false
	}
}

func marshalClaudeUserFrame(text string, attachments []Attachment) ([]byte, error) {
	var blocks []map[string]any
	for _, att := range attachments {
		if !att.IsImage || att.Path == "" || !isSupportedInlineImageMIME(att.MimeType) {
			continue
		}
		info, err := os.Stat(att.Path)
		if err != nil || info.IsDir() || info.Size() == 0 || info.Size() > maxClaudeInlineImageBytes {
			continue
		}
		raw, err := os.ReadFile(att.Path)
		if err != nil {
			continue
		}
		blocks = append(blocks, map[string]any{
			"type": "image",
			"source": map[string]any{
				"type":       "base64",
				"media_type": strings.ToLower(strings.TrimSpace(att.MimeType)),
				"data":       base64.StdEncoding.EncodeToString(raw),
			},
		})
	}

	var msgContent any = text
	if len(blocks) > 0 {
		blocks = append(blocks, map[string]any{
			"type": "text",
			"text": text,
		})
		msgContent = blocks
	}

	payload := map[string]any{
		"type": "user",
		"message": map[string]any{
			"role":    "user",
			"content": msgContent,
		},
	}
	b, err := json.Marshal(payload)
	if err != nil {
		return nil, err
	}
	return append(b, '\n'), nil
}

func buildClaudeArgs(req RunRequest, sysPromptFile string) []string {
	args := []string{
		"-p",
		"--input-format", "stream-json",
		"--output-format", "stream-json",
		"--include-partial-messages",
		"--verbose",
		"--permission-mode", "bypassPermissions",
	}
	if req.Model != "" {
		args = append(args, "--model", req.Model)
	}
	if effort := strings.TrimSpace(req.ReasoningEffort); effort != "" {
		args = append(args, "--effort", effort)
	}
	if req.SessionID != "" {
		args = append(args, "--resume", req.SessionID)
	}
	for _, dir := range req.AdditionalDirs {
		if d := strings.TrimSpace(dir); d != "" {
			args = append(args, "--add-dir", d)
		}
	}
	if sysPromptFile != "" {
		args = append(args, "--system-prompt-file", sysPromptFile)
	}
	return args
}

func (r *ClaudeRunner) Run(ctx context.Context, req RunRequest) (RunHandle, error) {
	bin := r.Binary
	if bin == "" {
		bin = "claude"
	}

	var tmpPath string
	if strings.TrimSpace(req.SystemPrompt) != "" {
		f, err := os.CreateTemp("", "clowder-claude-sys-*.md")
		if err != nil {
			return nil, fmt.Errorf("create system prompt temp file: %w", err)
		}
		tmpPath = f.Name()
		if _, err := f.WriteString(req.SystemPrompt); err != nil {
			_ = f.Close()
			_ = os.Remove(tmpPath)
			return nil, err
		}
		_ = f.Close()
	}
	args := buildClaudeArgs(req, tmpPath)

	env := sanitizeEnvForRequest(req, "CLAUDECODE", "CLAUDE_CODE_ENTRYPOINT")
	parser := newClaudeStreamParser()
	if strings.TrimSpace(req.Env["CLAUDE_CONFIG_DIR"]) == "" && strings.TrimSpace(req.Env["CLAUDE_CODE_OAUTH_TOKEN"]) == "" {
		parser.onRateLimit = bindClaudeRateLimit(ctx)
	}
	proc, err := startManagedProcess(ctx, bin, args, req.Cwd, env, func() {
		if tmpPath != "" {
			_ = os.Remove(tmpPath)
		}
	})
	if err != nil {
		return nil, err
	}

	initialFrame, err := marshalClaudeUserFrame(req.Prompt, req.Attachments)
	if err != nil {
		_ = proc.stdin.Close()
		_ = proc.waitAndFinish()
		return nil, err
	}

	ch := make(chan Event, 64)
	handle := &claudeRunHandle{
		events: ch,
		stdin:  proc.stdin,
	}

	// Send initial prompt frame while keeping stdin open for mid-turn Steer().
	if _, err := proc.stdin.Write(initialFrame); err != nil {
		handle.closeStdin()
		_ = proc.waitAndFinish()
		return nil, fmt.Errorf("write claude initial prompt: %w", err)
	}

	go func() {
		defer close(ch)
		defer handle.closeStdin()

		emit := func(ev Event) {
			emitEventUnlessCanceled(ctx, ch, ev)
		}

		scanner := bufio.NewScanner(proc.stdout)
		scanner.Buffer(make([]byte, 64*1024), maxLineBytes)
		var sawError, sawResult bool
		for scanner.Scan() {
			if ctx.Err() != nil {
				break
			}
			line := bytes.TrimSpace(scanner.Bytes())
			if len(line) == 0 {
				continue
			}
			isResult := parser.HandleLine(line, func(ev Event) {
				if ev.Kind == EventError {
					sawError = true
				}
				emit(ev)
			})
			if isResult {
				sawResult = true
				// Close stdin cleanly so Claude exits once the current turn finishes.
				handle.closeStdin()
			}
		}

		waitErr := proc.waitAndFinish()

		if ctx.Err() != nil {
			emitTerminalEvent(ch, Event{Kind: EventError, Err: "已取消执行"})
			emitTerminalEvent(ch, Event{Kind: EventDone})
			return
		}
		if !sawError && (waitErr != nil || !sawResult) {
			msg := strings.TrimSpace(parser.lastSyntheticAPIError)
			if msg == "" {
				msg = "claude 进程未返回结果事件即提前退出"
				if waitErr != nil {
					msg = waitErr.Error()
				}
				if tail := proc.stderrTail.String(); tail != "" {
					msg = fmt.Sprintf("%s: %s", msg, tail)
				}
			}
			emitTerminalEvent(ch, Event{Kind: EventError, Err: msg})
		}
		emitTerminalEvent(ch, Event{Kind: EventDone})
	}()

	return handle, nil
}

type claudeStreamParser struct {
	currentMsgID          string
	streamedMsgIDs        map[string]bool
	streamedThinkIDs      map[string]bool
	toolNames             map[string]string
	activeParentTools     map[string]bool
	subagentSteps         map[string][]string
	model                 string
	defaultErrMsg         string
	lastSyntheticAPIError string
	emittedSessionInit    bool
	onRateLimit           func(ClaudeRateLimitInfo)
}

func newClaudeStreamParser() *claudeStreamParser {
	return newClaudeStreamParserWithDefaultErr("claude execution failed")
}

func newClaudeStreamParserWithDefaultErr(defaultErrMsg string) *claudeStreamParser {
	if strings.TrimSpace(defaultErrMsg) == "" {
		defaultErrMsg = "claude execution failed"
	}
	return &claudeStreamParser{
		streamedMsgIDs:    map[string]bool{},
		streamedThinkIDs:  map[string]bool{},
		toolNames:         map[string]string{},
		activeParentTools: map[string]bool{},
		subagentSteps:     map[string][]string{},
		defaultErrMsg:     defaultErrMsg,
	}
}

func isSyntheticStreamModel(model string) bool {
	return strings.EqualFold(strings.TrimSpace(model), "<synthetic>")
}

func hasNonEmptyJSONValue(raw json.RawMessage) bool {
	trimmed := bytes.TrimSpace(raw)
	return len(trimmed) > 0 && !bytes.Equal(trimmed, []byte("null")) && !bytes.Equal(trimmed, []byte(`""`))
}

func normalizeStreamModel(model string) string {
	m := strings.TrimSpace(model)
	if m == "" || strings.EqualFold(m, "unknown") || isSyntheticStreamModel(m) {
		return ""
	}
	return m
}

func parseClaudeLine(line []byte, emit func(Event)) {
	p := newClaudeStreamParser()
	p.HandleLine(line, emit)
}

func extractClaudeToolResultContent(raw json.RawMessage) (string, []ToolImage) {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 || bytes.Equal(trimmed, []byte("null")) {
		return "", nil
	}
	text, imgs := extractToolResultTextAndImages(trimmed)
	if text != "" || len(imgs) > 0 {
		return text, imgs
	}
	return string(trimmed), nil
}

// HandleLine parses one Claude NDJSON line and returns true if this line is a terminal "result" event.
func (p *claudeStreamParser) HandleLine(line []byte, emit func(Event)) bool {
	var env struct {
		Type                   string          `json:"type"`
		Subtype                string          `json:"subtype"`
		SessionID              string          `json:"session_id"`
		Model                  string          `json:"model"`
		IsError                bool            `json:"is_error"`
		Result                 string          `json:"result"`
		Errors                 []string        `json:"errors"`
		TotalCost              float64         `json:"total_cost_usd"`
		DurationMS             int64           `json:"duration_ms"`
		Attempt                int             `json:"attempt"`
		MaxRetries             int             `json:"max_retries"`
		RetryDelayMS           int64           `json:"retry_delay_ms"`
		Error                  json.RawMessage `json:"error"`
		IsAPIErrorMessage      bool            `json:"is_api_error_message"`
		IsAPIErrorMessageCamel bool            `json:"isApiErrorMessage"`
		APIError               string          `json:"api_error"`
		ParentToolUseID        string          `json:"parent_tool_use_id"`
		ToolUseID              string          `json:"tool_use_id"`
		ToolName               string          `json:"tool_name"`
		Description            string          `json:"description"`
		Summary                string          `json:"summary"`
		LastToolName           string          `json:"last_tool_name"`
		Status                 string          `json:"status"`
		Content                json.RawMessage `json:"content"`
		Output                 json.RawMessage `json:"output"`
		Usage                  *struct {
			InputTokens              int `json:"input_tokens"`
			CacheReadInputTokens     int `json:"cache_read_input_tokens"`
			CacheReadTokens          int `json:"cache_read_tokens"`
			CacheCreationInputTokens int `json:"cache_creation_input_tokens"`
			OutputTokens             int `json:"output_tokens"`
			ThinkingTokens           int `json:"thinking_tokens"`
			ReasoningTokens          int `json:"reasoning_tokens"`
			OutputTokensDetails      *struct {
				ThinkingTokens  int `json:"thinking_tokens"`
				ReasoningTokens int `json:"reasoning_tokens"`
			} `json:"output_tokens_details"`
		} `json:"usage"`
		ModelUsage map[string]json.RawMessage `json:"modelUsage"`
		Event      *struct {
			Type    string `json:"type"`
			Message *struct {
				ID    string `json:"id"`
				Model string `json:"model"`
			} `json:"message"`
			Delta *struct {
				Type     string `json:"type"`
				Text     string `json:"text"`
				Thinking string `json:"thinking"`
			} `json:"delta"`
		} `json:"event"`
		Message *struct {
			ID      string `json:"id"`
			Model   string `json:"model"`
			Content []struct {
				Type      string          `json:"type"`
				ID        string          `json:"id"`
				Name      string          `json:"name"`
				Text      string          `json:"text"`
				Thinking  string          `json:"thinking"`
				Input     json.RawMessage `json:"input"`
				ToolUseID string          `json:"tool_use_id"`
				Content   json.RawMessage `json:"content"`
				IsError   bool            `json:"is_error"`
			} `json:"content"`
		} `json:"message"`
		ToolUseResult json.RawMessage `json:"tool_use_result"`
		RateLimitInfo *struct {
			RateLimitType      string  `json:"rateLimitType"`
			RateLimitTypeSnake string  `json:"rate_limit_type"`
			Utilization        float64 `json:"utilization"`
			ResetsAt           int64   `json:"resetsAt"`
			ResetsAtSnake      int64   `json:"resets_at"`
			Status             string  `json:"status"`
			IsUsingOverage     *bool   `json:"isUsingOverage"`
			IsUsingOverageSnk  *bool   `json:"is_using_overage"`
		} `json:"rate_limit_info"`
	}

	if err := json.Unmarshal(line, &env); err != nil {
		return false
	}

	switch env.Type {
	case "rate_limit_event":
		if env.RateLimitInfo != nil {
			rl := env.RateLimitInfo
			kind := strings.TrimSpace(rl.RateLimitType)
			if kind == "" {
				kind = strings.TrimSpace(rl.RateLimitTypeSnake)
			}
			resetsAt := rl.ResetsAt
			if resetsAt == 0 {
				resetsAt = rl.ResetsAtSnake
			}
			overage := rl.IsUsingOverage
			if overage == nil {
				overage = rl.IsUsingOverageSnk
			}
			if (kind != "" || overage != nil) && p.onRateLimit != nil {
				p.onRateLimit(ClaudeRateLimitInfo{
					RateLimitType:  kind,
					Utilization:    rl.Utilization,
					ResetsAt:       resetsAt,
					Status:         strings.TrimSpace(rl.Status),
					IsUsingOverage: overage,
				})
			}
		}
	case "system":
		model := normalizeStreamModel(env.Model)
		if model != "" {
			p.model = model
		}
		if env.Subtype == "init" && env.SessionID != "" {
			p.emittedSessionInit = true
			emit(Event{Kind: EventSessionInit, SessionID: env.SessionID, Model: model})
		} else if env.Subtype == "api_retry" {
			errMsg, _ := extractToolResultTextAndImages(env.Error)
			if errMsg == "" {
				errMsg = compactJSONOrEmpty(env.Error)
			}
			emit(Event{
				Kind:             EventRetry,
				RetryPhase:       "start",
				RetryAttempt:     env.Attempt,
				RetryMaxAttempts: env.MaxRetries,
				RetryDelayMS:     env.RetryDelayMS,
				Err:              strings.TrimSpace(errMsg),
			})
		} else if env.Subtype == "task_started" || env.Subtype == "task_progress" || env.Subtype == "task_notification" {
			targetID := strings.TrimSpace(env.ToolUseID)
			if targetID == "" {
				targetID = strings.TrimSpace(env.ParentToolUseID)
			}
			if targetID != "" {
				line := formatClaudeTaskProgressLine(env.Subtype, env.LastToolName, env.Description, env.Summary, env.Status)
				if line != "" {
					p.emitSubagentProgress(targetID, line, emit)
				}
			}
		}
	case "tool_progress":
		rawOut := env.Content
		if len(bytes.TrimSpace(rawOut)) == 0 {
			rawOut = env.Output
		}
		out, _ := extractToolResultTextAndImages(rawOut)
		if out == "" {
			out = compactJSONOrEmpty(rawOut)
		}
		if parentID := strings.TrimSpace(env.ParentToolUseID); parentID != "" {
			if out != "" {
				p.emitSubagentProgress(parentID, firstNonEmptyLine(out), emit)
			}
			return false
		}
		toolName := strings.TrimSpace(env.ToolName)
		if toolName == "" && p.toolNames != nil {
			toolName = p.toolNames[env.ToolUseID]
		}
		emit(Event{
			Kind:              EventToolProgress,
			ToolUseID:         env.ToolUseID,
			ToolName:          toolName,
			ToolOutput:        out,
			ToolOutputReplace: true,
		})
	case "stream_event":
		if strings.TrimSpace(env.ParentToolUseID) != "" {
			return false
		}
		if env.Event == nil {
			return false
		}
		switch env.Event.Type {
		case "message_start":
			if env.Event.Message != nil {
				p.currentMsgID = env.Event.Message.ID
				if model := normalizeStreamModel(env.Event.Message.Model); model != "" && model != p.model {
					p.model = model
					emit(Event{Kind: EventModelUpdate, Model: model})
				}
			}
		case "content_block_delta":
			if env.Event.Delta == nil {
				return false
			}
			switch env.Event.Delta.Type {
			case "text_delta":
				if env.Event.Delta.Text != "" {
					p.lastSyntheticAPIError = ""
					if p.currentMsgID != "" {
						p.streamedMsgIDs[p.currentMsgID] = true
					}
					emit(Event{Kind: EventTextDelta, Text: env.Event.Delta.Text})
				}
			case "thinking_delta":
				if env.Event.Delta.Thinking != "" {
					if p.currentMsgID != "" && p.streamedThinkIDs != nil {
						p.streamedThinkIDs[p.currentMsgID] = true
					}
					emit(Event{Kind: EventThinkingDelta, Text: env.Event.Delta.Thinking})
				}
			}
		}
	case "assistant":
		if env.Message == nil {
			return false
		}
		if parentID := strings.TrimSpace(env.ParentToolUseID); parentID != "" {
			for _, blk := range env.Message.Content {
				if blk.Type == "tool_use" && strings.TrimSpace(blk.Name) != "" {
					p.emitSubagentProgress(parentID, summarizeClaudeSubagentTool(blk.Name, blk.Input), emit)
				}
			}
			return false
		}
		if model := normalizeStreamModel(env.Message.Model); model != "" && model != p.model {
			p.model = model
			emit(Event{Kind: EventModelUpdate, Model: model})
		}
		isSyntheticAPIError := env.IsAPIErrorMessage || env.IsAPIErrorMessageCamel ||
			(isSyntheticStreamModel(env.Message.Model) && (strings.TrimSpace(env.APIError) != "" || hasNonEmptyJSONValue(env.Error)))
		if isSyntheticAPIError {
			var parts []string
			for _, blk := range env.Message.Content {
				if blk.Type == "text" {
					if t := strings.TrimSpace(blk.Text); t != "" {
						parts = append(parts, t)
					}
				}
			}
			if errMsg := strings.Join(parts, "\n"); errMsg != "" {
				p.lastSyntheticAPIError = errMsg
			}
			return false
		}
		alreadyStreamed := env.Message.ID != "" && p.streamedMsgIDs[env.Message.ID]
		alreadyStreamedThink := env.Message.ID != "" && p.streamedThinkIDs[env.Message.ID]
		for _, blk := range env.Message.Content {
			switch blk.Type {
			case "thinking":
				if !alreadyStreamedThink && blk.Thinking != "" {
					emit(Event{Kind: EventThinkingDelta, Text: blk.Thinking})
				}
			case "tool_use":
				if blk.ID != "" {
					if blk.Name != "" && p.toolNames != nil {
						p.toolNames[blk.ID] = blk.Name
					}
					if p.activeParentTools == nil {
						p.activeParentTools = map[string]bool{}
					}
					p.activeParentTools[blk.ID] = true
				}
				emit(Event{
					Kind:      EventToolUse,
					ToolUseID: blk.ID,
					ToolName:  blk.Name,
					ToolInput: string(blk.Input),
				})
			case "text":
				if !alreadyStreamed && blk.Text != "" {
					p.lastSyntheticAPIError = ""
					emit(Event{Kind: EventTextDelta, Text: blk.Text})
				}
			}
		}
	case "user":
		if env.Message == nil {
			return false
		}
		if parentID := strings.TrimSpace(env.ParentToolUseID); parentID != "" {
			for _, blk := range env.Message.Content {
				if blk.Type == "tool_result" && blk.IsError {
					out, _ := extractClaudeToolResultContent(blk.Content)
					if errLine := firstNonEmptyLine(out); errLine != "" {
						p.emitSubagentProgress(parentID, "工具报错："+truncateAntigravityRunes(errLine, 96), emit)
					}
				}
			}
			return false
		}
		for _, blk := range env.Message.Content {
			if blk.Type != "tool_result" {
				continue
			}
			if p.activeParentTools != nil {
				delete(p.activeParentTools, blk.ToolUseID)
			}
			if p.subagentSteps != nil {
				delete(p.subagentSteps, blk.ToolUseID)
			}
			out, imgs := extractClaudeToolResultContent(blk.Content)
			if out == "" && len(imgs) == 0 && len(bytes.TrimSpace(env.ToolUseResult)) > 0 {
				out, imgs = extractClaudeToolResultContent(env.ToolUseResult)
			}
			status := "ok"
			if blk.IsError {
				status = "error"
			}
			toolName := ""
			if p.toolNames != nil {
				toolName = p.toolNames[blk.ToolUseID]
			}
			emit(Event{
				Kind:       EventToolResult,
				ToolUseID:  blk.ToolUseID,
				ToolName:   toolName,
				ToolOutput: out,
				ToolStatus: status,
				ToolImages: imgs,
			})
		}
	case "result":
		if env.SessionID != "" && !p.emittedSessionInit {
			p.emittedSessionInit = true
			emit(Event{Kind: EventSessionInit, SessionID: env.SessionID, Model: p.model})
		}
		if env.Usage != nil {
			cacheRead := env.Usage.CacheReadInputTokens
			if cacheRead == 0 {
				cacheRead = env.Usage.CacheReadTokens
			}
			reasoning := env.Usage.ThinkingTokens
			if reasoning == 0 {
				reasoning = env.Usage.ReasoningTokens
			}
			if env.Usage.OutputTokensDetails != nil {
				if env.Usage.OutputTokensDetails.ThinkingTokens > 0 {
					reasoning = env.Usage.OutputTokensDetails.ThinkingTokens
				} else if env.Usage.OutputTokensDetails.ReasoningTokens > 0 {
					reasoning = env.Usage.OutputTokensDetails.ReasoningTokens
				}
			}
			model := p.model
			if model == "" {
				model = normalizeStreamModel(env.Model)
			}
			if model == "" && len(env.ModelUsage) > 0 {
				var candidate string
				validCount := 0
				for m := range env.ModelUsage {
					if nm := normalizeStreamModel(m); nm != "" {
						candidate = nm
						validCount++
					}
				}
				if validCount == 1 {
					model = candidate
				}
			}
			emit(Event{
				Kind:             EventUsage,
				Model:            model,
				InputTokens:      env.Usage.InputTokens,
				OutputTokens:     env.Usage.OutputTokens,
				CacheReadTokens:  cacheRead,
				CacheWriteTokens: env.Usage.CacheCreationInputTokens,
				ReasoningTokens:  reasoning,
				DurationMS:       env.DurationMS,
				CostUSD:          env.TotalCost,
			})
		}
		if env.IsError || (env.Subtype != "" && env.Subtype != "success") {
			msg := strings.TrimSpace(env.Result)
			if msg == "" && len(env.Errors) > 0 {
				msg = strings.Join(env.Errors, "; ")
			}
			if msg == "" && p.lastSyntheticAPIError != "" {
				msg = p.lastSyntheticAPIError
			}
			if msg == "" {
				msg = p.defaultErrMsg
				if msg == "" {
					msg = "claude execution failed"
				}
			}
			emit(Event{Kind: EventError, Err: msg})
		}
		return true
	}
	return false
}

func (p *claudeStreamParser) emitSubagentProgress(parentToolUseID, line string, emit func(Event)) {
	parentToolUseID = strings.TrimSpace(parentToolUseID)
	line = strings.TrimSpace(line)
	if parentToolUseID == "" || line == "" {
		return
	}
	if p.activeParentTools == nil || !p.activeParentTools[parentToolUseID] {
		return
	}
	if p.subagentSteps == nil {
		p.subagentSteps = map[string][]string{}
	}
	steps := p.subagentSteps[parentToolUseID]
	if len(steps) == 0 || steps[len(steps)-1] != line {
		steps = append(steps, line)
		if len(steps) > maxAntigravitySubagentProgressLines {
			steps = append([]string(nil), steps[len(steps)-maxAntigravitySubagentProgressLines:]...)
		}
		p.subagentSteps[parentToolUseID] = steps
	}
	toolName := ""
	if p.toolNames != nil {
		toolName = p.toolNames[parentToolUseID]
	}
	if toolName == "" {
		toolName = "Agent"
	}
	emit(Event{
		Kind:              EventToolProgress,
		ToolUseID:         parentToolUseID,
		ToolName:          toolName,
		ToolOutput:        strings.Join(steps, "\n"),
		ToolOutputReplace: true,
	})
}

func formatClaudeTaskProgressLine(subtype, lastTool, description, summary, status string) string {
	if s := strings.TrimSpace(summary); s != "" {
		return truncateAntigravityRunes(s, 96)
	}
	if t := strings.TrimSpace(lastTool); t != "" {
		if d := strings.TrimSpace(description); d != "" {
			return truncateAntigravityRunes(t+" · "+d, 96)
		}
		return "调用 " + t
	}
	if d := strings.TrimSpace(description); d != "" {
		return truncateAntigravityRunes(d, 96)
	}
	switch subtype {
	case "task_started":
		return "子代理已启动"
	case "task_notification":
		if st := strings.TrimSpace(status); st != "" {
			return "子代理状态：" + st
		}
		return "子代理状态更新"
	default:
		return ""
	}
}

func summarizeClaudeSubagentTool(name string, rawInput json.RawMessage) string {
	var args map[string]any
	if len(bytes.TrimSpace(rawInput)) > 0 {
		_ = json.Unmarshal(rawInput, &args)
	}
	norm := strings.ToLower(strings.TrimSpace(name))
	strArg := func(keys ...string) string {
		for _, k := range keys {
			if v, ok := args[k].(string); ok && strings.TrimSpace(v) != "" {
				return strings.TrimSpace(v)
			}
		}
		return ""
	}
	switch norm {
	case "read", "read_file":
		if p := strArg("file_path", "path"); p != "" {
			return "读取 " + filepath.Base(p)
		}
		return "读取文件"
	case "edit", "multiedit", "edit_file":
		if p := strArg("file_path", "path"); p != "" {
			return "编辑 " + filepath.Base(p)
		}
		return "编辑文件"
	case "write", "write_file":
		if p := strArg("file_path", "path"); p != "" {
			return "写入 " + filepath.Base(p)
		}
		return "写入文件"
	case "bash", "shell":
		if cmd := strArg("command", "cmd"); cmd != "" {
			return "运行 " + truncateAntigravityRunes(strings.Join(strings.Fields(cmd), " "), 52)
		}
		return "运行命令"
	case "grep", "glob":
		if q := strArg("pattern", "query"); q != "" {
			return "搜索 " + truncateAntigravityRunes(q, 48)
		}
		return "搜索代码"
	case "websearch", "webfetch":
		if q := strArg("query", "url"); q != "" {
			return "联网 " + truncateAntigravityRunes(q, 48)
		}
		return "联网检索"
	default:
		return "调用 " + strings.TrimSpace(name)
	}
}
