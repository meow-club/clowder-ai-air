package runtime

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"sort"
	"strings"
)

// OpenCodeRunner invokes the OpenCode CLI (`opencode run --format json`).
type OpenCodeRunner struct {
	Binary string // defaults to "opencode"
}

func buildOpenCodeArgs(req RunRequest, fullPrompt string) []string {
	args := []string{"run", "--format", "json"}
	if req.SessionID != "" {
		args = append(args, "--session", req.SessionID)
	}
	if model := strings.TrimSpace(req.Model); model != "" {
		args = append(args, "-m", model)
	}
	args = append(args, fullPrompt)
	return args
}

func (r *OpenCodeRunner) Run(ctx context.Context, req RunRequest) (RunHandle, error) {
	bin := r.Binary
	if bin == "" {
		bin = "opencode"
	}

	fullPrompt := composePromptWithSystemAndImages(req.Prompt, req.SystemPrompt, req.SessionID == "", req.Attachments)
	args := buildOpenCodeArgs(req, fullPrompt)
	env := sanitizeEnvForRequest(req)

	parser := &opencodeStreamParser{}
	return runStreamingCLI(ctx, bin, args, req.Cwd, env, "", nil, parser.HandleLine)
}

type opencodeStreamParser struct {
	sessionEmitted bool
	emittedToolIDs map[string]bool
	model          string
	accIn          int
	accOut         int
	accCacheRead   int
	accCacheWrite  int
	accReasoning   int
	accCost        float64
}

func (p *opencodeStreamParser) HandleLine(line []byte, emit func(Event)) {
	var env struct {
		Type      string `json:"type"`
		SessionID string `json:"sessionID"`
		Model     string `json:"model"`
		ModelID   string `json:"modelID"`
		Part      *struct {
			Type    string  `json:"type"`
			Text    string  `json:"text"`
			Tool    string  `json:"tool"`
			CallID  string  `json:"callID"`
			Reason  string  `json:"reason"`
			Model   string  `json:"model"`
			ModelID string  `json:"modelID"`
			Cost    float64 `json:"cost"`
			State   *struct {
				Status      string          `json:"status"`
				Input       json.RawMessage `json:"input"`
				Output      string          `json:"output"`
				Error       string          `json:"error"`
				Attachments json.RawMessage `json:"attachments"`
			} `json:"state"`
			Tokens *struct {
				Input     int `json:"input"`
				Output    int `json:"output"`
				Reasoning int `json:"reasoning"`
				Cache     *struct {
					Read  int `json:"read"`
					Write int `json:"write"`
				} `json:"cache"`
			} `json:"tokens"`
		} `json:"part"`
		Error *struct {
			Name    string `json:"name"`
			Message string `json:"message"`
			Data    *struct {
				Message string `json:"message"`
			} `json:"data"`
		} `json:"error"`
	}
	if err := json.Unmarshal(line, &env); err != nil {
		return
	}

	if m := firstNonEmptyStr(env.ModelID, env.Model); m != "" {
		p.model = m
	}
	if env.Part != nil {
		if m := firstNonEmptyStr(env.Part.ModelID, env.Part.Model); m != "" {
			p.model = m
		}
	}

	if env.SessionID != "" && !p.sessionEmitted {
		p.sessionEmitted = true
		emit(Event{Kind: EventSessionInit, SessionID: env.SessionID, Model: p.model})
	}

	switch env.Type {
	case "step_start":
		// Session ID already handled above.

	case "text":
		if env.Part == nil || env.Part.Text == "" {
			return
		}
		if env.Part.Type == "reasoning" {
			emit(Event{Kind: EventThinkingDelta, Text: env.Part.Text})
		} else {
			emit(Event{Kind: EventTextDelta, Text: env.Part.Text})
		}

	case "reasoning":
		if env.Part != nil && env.Part.Text != "" {
			emit(Event{Kind: EventThinkingDelta, Text: env.Part.Text})
		}

	case "tool_use":
		if env.Part == nil {
			return
		}
		if p.emittedToolIDs == nil {
			p.emittedToolIDs = map[string]bool{}
		}
		name := strings.TrimSpace(env.Part.Tool)
		if name == "" {
			name = "tool"
		}
		var inputStr string
		var st string
		if env.Part.State != nil {
			inputStr = compactJSONOrEmpty(env.Part.State.Input)
			st = strings.ToLower(strings.TrimSpace(env.Part.State.Status))
		}
		callID := env.Part.CallID
		alreadyEmitted := callID != "" && p.emittedToolIDs[callID]
		if !alreadyEmitted {
			if callID != "" {
				p.emittedToolIDs[callID] = true
			}
			emit(Event{
				Kind:      EventToolUse,
				ToolUseID: callID,
				ToolName:  name,
				ToolInput: inputStr,
			})
		}
		if env.Part.State != nil {
			if st == "completed" || st == "error" || st == "failed" {
				toolStatus := "ok"
				out := env.Part.State.Output
				if st == "error" || st == "failed" {
					toolStatus = "error"
					if env.Part.State.Error != "" {
						out = env.Part.State.Error
					}
				}
				var imgs []ToolImage
				if len(env.Part.State.Attachments) > 0 {
					_, imgs = extractToolResultTextAndImages(env.Part.State.Attachments)
				}
				if img, ok := parseDataURIImage(out); ok {
					imgs = append(imgs, img)
					out = ""
				}
				emit(Event{
					Kind:       EventToolResult,
					ToolUseID:  callID,
					ToolName:   name,
					ToolOutput: out,
					ToolStatus: toolStatus,
					ToolImages: imgs,
				})
			} else if alreadyEmitted || env.Part.State.Output != "" {
				emit(Event{
					Kind:              EventToolProgress,
					ToolUseID:         callID,
					ToolName:          name,
					ToolOutput:        env.Part.State.Output,
					ToolOutputReplace: true,
				})
			}
		}

	case "step_finish":
		if env.Part == nil || env.Part.Tokens == nil {
			return
		}
		tok := env.Part.Tokens
		var cacheRead, cacheWrite int
		if tok.Cache != nil {
			cacheRead = tok.Cache.Read
			cacheWrite = tok.Cache.Write
		}
		if tok.Input > 0 || tok.Output > 0 || cacheRead > 0 || cacheWrite > 0 || tok.Reasoning > 0 || env.Part.Cost > 0 {
			p.accIn += tok.Input
			p.accOut += tok.Output
			p.accCacheRead += cacheRead
			p.accCacheWrite += cacheWrite
			p.accReasoning += tok.Reasoning
			p.accCost += env.Part.Cost
			emit(Event{
				Kind:             EventUsage,
				Model:            p.model,
				InputTokens:      p.accIn,
				OutputTokens:     p.accOut,
				CacheReadTokens:  p.accCacheRead,
				CacheWriteTokens: p.accCacheWrite,
				ReasoningTokens:  p.accReasoning,
				CostUSD:          p.accCost,
			})
		}

	case "error":
		msg := "opencode execution failed"
		if env.Error != nil {
			switch {
			case env.Error.Data != nil && strings.TrimSpace(env.Error.Data.Message) != "":
				msg = strings.TrimSpace(env.Error.Data.Message)
			case strings.TrimSpace(env.Error.Message) != "":
				msg = strings.TrimSpace(env.Error.Message)
			case strings.TrimSpace(env.Error.Name) != "":
				msg = strings.TrimSpace(env.Error.Name)
			}
		}
		emit(Event{Kind: EventError, Err: msg})
	}
}

func firstNonEmptyStr(vals ...string) string {
	for _, v := range vals {
		if s := strings.TrimSpace(v); s != "" {
			return s
		}
	}
	return ""
}

// probeOpenCodeModels reads configured models from local opencode.json (read-only;
// deliberately avoids spawning opencode for discovery per LL-055).
func probeOpenCodeModels(_ context.Context, _ string) (probedModelsResult, bool) {
	var paths []string
	if p := strings.TrimSpace(os.Getenv("OPENCODE_CONFIG")); p != "" {
		paths = append(paths, p)
	}
	if home, err := os.UserHomeDir(); err == nil && home != "" {
		paths = append(paths,
			filepath.Join(home, ".config", "opencode", "opencode.json"),
			filepath.Join(home, ".opencode", "opencode.json"),
		)
	}
	for _, p := range paths {
		raw, err := os.ReadFile(p)
		if err != nil {
			continue
		}
		if res, ok := parseOpenCodeConfigJSON(raw); ok {
			return res, true
		}
	}
	return probedModelsResult{}, false
}

func parseOpenCodeConfigJSON(raw []byte) (probedModelsResult, bool) {
	var cfg struct {
		Model    string `json:"model"`
		Provider map[string]struct {
			Name   string `json:"name"`
			Models map[string]struct {
				Name string `json:"name"`
			} `json:"models"`
		} `json:"provider"`
	}
	if err := json.Unmarshal(raw, &cfg); err != nil {
		return probedModelsResult{}, false
	}

	var res probedModelsResult
	if m := strings.TrimSpace(cfg.Model); m != "" {
		res.DefaultModel = m
		res.DefaultModelLabel = m
	}

	seen := map[string]bool{}
	add := func(id, label, group string) {
		id = strings.TrimSpace(id)
		if id == "" || seen[id] {
			return
		}
		seen[id] = true
		if label == "" {
			label = id
		}
		res.Options = append(res.Options, ModelOption{
			ID:        id,
			Label:     label,
			Group:     group,
			IsDefault: res.DefaultModel != "" && id == res.DefaultModel,
		})
	}

	if res.DefaultModel != "" {
		add(res.DefaultModel, res.DefaultModel, "")
	}
	provNames := make([]string, 0, len(cfg.Provider))
	for name := range cfg.Provider {
		provNames = append(provNames, name)
	}
	sort.Strings(provNames)
	for _, provID := range provNames {
		prov := cfg.Provider[provID]
		modelIDs := make([]string, 0, len(prov.Models))
		for mid := range prov.Models {
			modelIDs = append(modelIDs, mid)
		}
		sort.Strings(modelIDs)
		for _, mid := range modelIDs {
			fullID := provID + "/" + mid
			label := strings.TrimSpace(prov.Models[mid].Name)
			if label == "" {
				label = fullID
			}
			group := strings.TrimSpace(prov.Name)
			if group == "" {
				group = provID
			}
			add(fullID, label, group)
		}
	}

	if len(res.Options) == 0 {
		return probedModelsResult{}, false
	}
	return res, true
}
