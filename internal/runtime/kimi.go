package runtime

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"regexp"
	"strings"
)

// KimiRunner invokes the Kimi Code CLI (`kimi --output-format stream-json -p <prompt>`).
type KimiRunner struct {
	Binary string // defaults to "kimi"
}

var (
	kimiResumeHintRe  = regexp.MustCompile(`(?i)To resume this session:\s*kimi\s+-r\s+([a-zA-Z0-9_-]+)`)
	kimiTomlDefModRe  = regexp.MustCompile(`(?m)^\s*default_model\s*=\s*"([^"]+)"`)
	kimiTomlModHeadRe = regexp.MustCompile(`(?m)^\s*\[models\.(?:"([^"]+)"|'([^']+)'|([A-Za-z0-9._:/-]+))\]`)
)

func buildKimiArgs(req RunRequest, fullPrompt string) []string {
	args := []string{"--output-format", "stream-json"}
	if req.SessionID != "" {
		args = append(args, "--session", req.SessionID)
	}
	if model := strings.TrimSpace(req.Model); model != "" {
		args = append(args, "--model", model)
	}
	for _, dir := range req.AdditionalDirs {
		if d := strings.TrimSpace(dir); d != "" {
			args = append(args, "--add-dir", d)
		}
	}
	args = append(args, "-p", fullPrompt)
	return args
}

func (r *KimiRunner) Run(ctx context.Context, req RunRequest) (RunHandle, error) {
	bin := r.Binary
	if bin == "" {
		bin = "kimi"
	}

	fullPrompt := composePromptWithSystemAndImages(req.Prompt, req.SystemPrompt, req.SessionID == "", req.Attachments)
	args := buildKimiArgs(req, fullPrompt)
	env := sanitizeEnvForRequest(req)

	parser := &kimiStreamParser{
		sessionEmitted: req.SessionID != "",
	}
	return runStreamingCLI(ctx, bin, args, req.Cwd, env, "", nil, parser.HandleLine)
}

type kimiStreamParser struct {
	sessionEmitted bool
	model          string
	accIn          int
	accOut         int
	accCacheRead   int
	accReasoning   int
}

func (p *kimiStreamParser) emitSessionOnce(sid string, emit func(Event)) {
	sid = strings.TrimSpace(sid)
	if sid == "" || p.sessionEmitted {
		return
	}
	p.sessionEmitted = true
	emit(Event{Kind: EventSessionInit, SessionID: sid, Model: p.model})
}

func (p *kimiStreamParser) HandleLine(line []byte, emit func(Event)) {
	var raw map[string]json.RawMessage
	if err := json.Unmarshal(line, &raw); err != nil {
		if m := kimiResumeHintRe.FindSubmatch(line); len(m) == 2 {
			p.emitSessionOnce(string(m[1]), emit)
		}
		return
	}

	var env struct {
		Role             string          `json:"role"`
		Type             string          `json:"type"`
		Model            string          `json:"model"`
		SessionID        string          `json:"session_id"`
		SessionIDCamel   string          `json:"sessionId"`
		Content          json.RawMessage `json:"content"`
		Thinking         json.RawMessage `json:"thinking"`
		Reasoning        json.RawMessage `json:"reasoning"`
		ReasoningContent json.RawMessage `json:"reasoning_content"`
		Thought          json.RawMessage `json:"thought"`
		ToolCallID       string          `json:"tool_call_id"`
		Name             string          `json:"name"`
		IsError          bool            `json:"is_error"`
		Error            json.RawMessage `json:"error"`
		Usage            *kimiUsage      `json:"usage"`
		Stats            *kimiUsage      `json:"stats"`
		ToolCalls        []struct {
			ID        string          `json:"id"`
			Name      string          `json:"name"`
			Arguments json.RawMessage `json:"arguments"`
			Function  *struct {
				Name      string          `json:"name"`
				Arguments json.RawMessage `json:"arguments"`
			} `json:"function"`
		} `json:"tool_calls"`
	}
	if err := json.Unmarshal(line, &env); err != nil {
		return
	}

	if m := strings.TrimSpace(env.Model); m != "" {
		p.model = m
	}

	sid := env.SessionID
	if sid == "" {
		sid = env.SessionIDCamel
	}

	if env.Type == "error" || (len(env.Error) > 0 && string(env.Error) != "null" && string(env.Error) != `""`) {
		msg := extractKimiText(env.Error)
		if msg == "" {
			msg = "kimi execution failed"
		}
		emit(Event{Kind: EventError, Err: msg})
		return
	}

	switch env.Role {
	case "meta":
		if env.Type == "session.resume_hint" && sid != "" {
			p.emitSessionOnce(sid, emit)
		}
		return

	case "tool":
		status := "ok"
		if env.IsError {
			status = "error"
		}
		out, imgs := extractToolResultTextAndImages(env.Content)
		if out == "" && len(imgs) == 0 {
			out = extractKimiText(env.Content)
		}
		emit(Event{
			Kind:       EventToolResult,
			ToolUseID:  env.ToolCallID,
			ToolName:   env.Name,
			ToolOutput: out,
			ToolStatus: status,
			ToolImages: imgs,
		})
		return

	case "assistant":
		if sid != "" {
			p.emitSessionOnce(sid, emit)
		}

		if u := env.Usage; u != nil {
			p.emitKimiUsage(u, emit)
		} else if env.Stats != nil {
			p.emitKimiUsage(env.Stats, emit)
		}

		if think := extractKimiThinking(env.Thinking, env.Reasoning, env.ReasoningContent, env.Thought, env.Content); think != "" {
			emit(Event{Kind: EventThinkingDelta, Text: think})
		}

		if text := extractKimiText(env.Content); text != "" {
			emit(Event{Kind: EventTextDelta, Text: text})
		}

		for _, tc := range env.ToolCalls {
			name := strings.TrimSpace(tc.Name)
			rawArgs := tc.Arguments
			if tc.Function != nil {
				if name == "" {
					name = strings.TrimSpace(tc.Function.Name)
				}
				if len(rawArgs) == 0 {
					rawArgs = tc.Function.Arguments
				}
			}
			if name == "" {
				name = "tool"
			}
			emit(Event{
				Kind:      EventToolUse,
				ToolUseID: tc.ID,
				ToolName:  name,
				ToolInput: compactJSONOrEmpty(rawArgs),
			})
		}
	}
}

type kimiUsage struct {
	InputTokens       int `json:"input_tokens"`
	CachedInputTokens int `json:"cached_input_tokens"`
	LastTurnInput     int `json:"last_turn_input_tokens"`
	OutputTokens      int `json:"output_tokens"`
	ReasoningTokens   int `json:"reasoning_tokens"`
	TotalTokens       int `json:"total_tokens"`
}

func (p *kimiStreamParser) emitKimiUsage(u *kimiUsage, emit func(Event)) {
	inTok := u.InputTokens
	if inTok == 0 && u.LastTurnInput > 0 {
		inTok = u.LastTurnInput
	}
	if inTok > 0 || u.CachedInputTokens > 0 || u.OutputTokens > 0 || u.ReasoningTokens > 0 {
		p.accIn += inTok
		p.accCacheRead += u.CachedInputTokens
		p.accOut += u.OutputTokens
		p.accReasoning += u.ReasoningTokens
		emit(Event{
			Kind:            EventUsage,
			Model:           p.model,
			InputTokens:     p.accIn,
			OutputTokens:    p.accOut,
			CacheReadTokens: p.accCacheRead,
			ReasoningTokens: p.accReasoning,
		})
	}
}

func extractKimiText(raw json.RawMessage) string {
	if len(raw) == 0 || string(raw) == "null" {
		return ""
	}
	var s string
	if json.Unmarshal(raw, &s) == nil {
		return s
	}
	var obj struct {
		Type    string `json:"type"`
		Text    string `json:"text"`
		Content string `json:"content"`
		Message string `json:"message"`
	}
	if json.Unmarshal(raw, &obj) == nil {
		if obj.Type == "thinking" || obj.Type == "think" || obj.Type == "reasoning" {
			return ""
		}
		if obj.Text != "" {
			return obj.Text
		}
		if obj.Content != "" {
			return obj.Content
		}
		if obj.Message != "" {
			return obj.Message
		}
	}
	var arr []json.RawMessage
	if json.Unmarshal(raw, &arr) == nil {
		var parts []string
		for _, item := range arr {
			if t := extractKimiText(item); t != "" {
				parts = append(parts, t)
			}
		}
		return strings.Join(parts, "\n")
	}
	return ""
}

func extractKimiThinking(thinking, reasoning, reasoningContent, thought, content json.RawMessage) string {
	for _, cand := range []json.RawMessage{thinking, reasoning, reasoningContent, thought} {
		if t := extractKimiText(cand); t != "" {
			return t
		}
	}
	var arr []json.RawMessage
	if len(content) > 0 && json.Unmarshal(content, &arr) == nil {
		var parts []string
		for _, item := range arr {
			var blk struct {
				Type      string `json:"type"`
				Think     string `json:"think"`
				Reasoning string `json:"reasoning"`
				Text      string `json:"text"`
			}
			if json.Unmarshal(item, &blk) != nil {
				continue
			}
			if blk.Think != "" {
				parts = append(parts, blk.Think)
			} else if blk.Reasoning != "" {
				parts = append(parts, blk.Reasoning)
			} else if (blk.Type == "thinking" || blk.Type == "think") && blk.Text != "" {
				parts = append(parts, blk.Text)
			}
		}
		return strings.Join(parts, "\n")
	}
	return ""
}

// probeKimiModels reads configured models from ~/.kimi/config.toml (read-only, no subprocess).
func probeKimiModels(_ context.Context, _ string) (probedModelsResult, bool) {
	shareDir := KimiHomeDir()
	if shareDir == "" {
		return probedModelsResult{}, false
	}
	raw, err := os.ReadFile(filepath.Join(shareDir, "config.toml"))
	if err != nil {
		return probedModelsResult{}, false
	}
	return parseKimiConfigToml(string(raw))
}

func parseKimiConfigToml(src string) (probedModelsResult, bool) {
	var res probedModelsResult
	if m := kimiTomlDefModRe.FindStringSubmatch(src); len(m) == 2 {
		res.DefaultModel = strings.TrimSpace(m[1])
		res.DefaultModelLabel = res.DefaultModel
	}
	seen := map[string]bool{}
	addModel := func(id string) {
		id = strings.TrimSpace(id)
		if id == "" || seen[id] {
			return
		}
		seen[id] = true
		res.Options = append(res.Options, ModelOption{
			ID:        id,
			Label:     id,
			IsDefault: res.DefaultModel != "" && id == res.DefaultModel,
		})
	}
	if res.DefaultModel != "" {
		addModel(res.DefaultModel)
	}
	for _, m := range kimiTomlModHeadRe.FindAllStringSubmatch(src, -1) {
		for _, g := range m[1:] {
			if g != "" {
				addModel(g)
				break
			}
		}
	}
	if len(res.Options) == 0 {
		return probedModelsResult{}, false
	}
	return res, true
}
