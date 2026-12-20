package runtime

import (
	"bytes"
	"encoding/json"
	"path/filepath"
	"strings"
	"sync"
)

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

type acpEventParser struct {
	emittedTools  map[string]string          // toolCallId -> toolName
	emittedKinds  map[string]string          // toolCallId -> ACP tool kind (read, edit, ...)
	emittedInputs map[string]json.RawMessage // toolCallId -> initial rawInput
	defaultModel  string
	toolObserver  acpToolObserver
	turnTextMu    sync.Mutex
	turnAssistant strings.Builder
}

type acpSessionUpdate struct {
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

func emitACPPromptResultUsage(result json.RawMessage, fallbackModel string, emit func(Event)) {
	u, model := extractACPPromptUsage(result, fallbackModel)
	if u == nil {
		return
	}
	cacheRead := firstPositiveInt(u.CacheReadTokens, u.CachedReadTokens, u.CachedInputTokens)
	cacheWrite := firstPositiveInt(u.CacheWriteTokens, u.CachedWriteTokens, u.CacheCreationTokens)
	reasoning := firstPositiveInt(u.ReasoningTokens, u.ThoughtTokens)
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

func extractACPPromptUsage(result json.RawMessage, fallbackModel string) (*acpPromptUsage, string) {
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
		return nil, ""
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
		return nil, ""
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
	return u, model
}

func firstPositiveInt(vals ...int) int {
	for _, v := range vals {
		if v > 0 {
			return v
		}
	}
	return 0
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

func (p *acpEventParser) ensureMaps() {
	if p.emittedTools == nil {
		p.emittedTools = map[string]string{}
	}
	if p.emittedKinds == nil {
		p.emittedKinds = map[string]string{}
	}
	if p.emittedInputs == nil {
		p.emittedInputs = map[string]json.RawMessage{}
	}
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

	var u acpSessionUpdate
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
		p.handleToolCall(&u, emit)
	case "tool_call_update":
		p.handleToolCallUpdate(&u, emit)
	case "usage_update":
		p.handleUsageUpdate(&u, emit)
	}
}

func (p *acpEventParser) handleToolCall(u *acpSessionUpdate, emit func(Event)) {
	p.ensureMaps()
	name := firstNonEmptyStr(u.Title, u.Tool, u.Kind)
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
}

func (p *acpEventParser) handleToolCallUpdate(u *acpSessionUpdate, emit func(Event)) {
	p.ensureMaps()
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
		p.emitToolCallResult(u, name, st, emit)
		return
	}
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

func (p *acpEventParser) emitToolCallResult(u *acpSessionUpdate, name, st string, emit func(Event)) {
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
		if img := p.resolveReadToolImage(u); img != nil {
			imgs = append(imgs, *img)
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
}

func (p *acpEventParser) resolveReadToolImage(u *acpSessionUpdate) *ToolImage {
	kind := strings.ToLower(strings.TrimSpace(u.Kind))
	if kind == "" && u.ToolCallID != "" {
		kind = p.emittedKinds[u.ToolCallID]
	}
	if kind != "read" {
		return nil
	}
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
	if imgPath == "" {
		return nil
	}
	return &ToolImage{
		Path: imgPath,
		Name: filepath.Base(imgPath),
	}
}

func (p *acpEventParser) handleUsageUpdate(u *acpSessionUpdate, emit func(Event)) {
	// Skip subagent-scoped duplicate usage frames when parent context is reported separately.
	if u.Meta != nil {
		if _, isSub := u.Meta["cognition.ai/subagent_context"]; isSub {
			return
		}
	}
	inTok := u.InputTokens
	outTok := u.OutputTokens
	cacheRead := firstPositiveInt(u.CacheReadTokens, u.CachedReadTokens, u.CachedInputTokens)
	cacheWrite := firstPositiveInt(u.CacheWriteTokens, u.CachedWriteTokens)
	reasoning := firstPositiveInt(u.ReasoningTokens, u.ThoughtTokens)

	// Antigravity ACP nests per-turn token counters under `_meta.antigravity.turnUsage`,
	// while top-level `used`/`size` report context window occupancy (not consumed inputTokens).
	if turnMeta := acpNestedMetaMap(u.Meta, "antigravity", "turnUsage"); turnMeta != nil {
		inTok = firstPositiveInt(inTok, acpMetaInt(turnMeta, "inputTokens"))
		outTok = firstPositiveInt(outTok, acpMetaInt(turnMeta, "outputTokens"))
		cacheRead = firstPositiveInt(cacheRead, acpMetaInt(turnMeta, "cacheReadTokens", "cachedReadTokens", "cachedInputTokens"))
		cacheWrite = firstPositiveInt(cacheWrite, acpMetaInt(turnMeta, "cacheWriteTokens", "cachedWriteTokens"))
		reasoning = firstPositiveInt(reasoning, acpMetaInt(turnMeta, "reasoningTokens", "thoughtTokens"))
	}
	if u.Meta != nil {
		inTok = firstPositiveInt(inTok, acpMetaInt(u.Meta, "cognition.ai/inputTokens", "inputTokens"))
		outTok = firstPositiveInt(outTok, acpMetaInt(u.Meta, "cognition.ai/outputTokens", "outputTokens"))
		cacheRead = firstPositiveInt(cacheRead, acpMetaInt(u.Meta, "cognition.ai/cacheReadTokens", "cognition.ai/cachedReadTokens", "cacheReadTokens", "cachedReadTokens", "cachedInputTokens"))
		cacheWrite = firstPositiveInt(cacheWrite, acpMetaInt(u.Meta, "cognition.ai/cacheWriteTokens", "cognition.ai/cachedWriteTokens", "cacheWriteTokens", "cachedWriteTokens"))
		reasoning = firstPositiveInt(reasoning, acpMetaInt(u.Meta, "cognition.ai/reasoningTokens", "reasoningTokens", "thoughtTokens"))
	}
	cost := u.CostUSD
	if cost == 0 {
		cost = u.Cost
	}
	if inTok == 0 && outTok == 0 && cacheRead == 0 && cacheWrite == 0 && reasoning == 0 && cost == 0 {
		return
	}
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
