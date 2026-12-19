package runtime

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	goruntime "runtime"
	"sort"
	"strings"
	"time"
)

const modelProbeTimeout = 12 * time.Second

// ModelOption describes one selectable model returned by a CLI harness.
type ModelOption struct {
	// Preserve an explicit empty list (known unsupported) versus missing metadata.
	ServiceTiers  []string `json:"serviceTiers,omitzero"`
	ResolvedModel string   `json:"resolvedModel,omitempty"`
	ID            string   `json:"id"`
	Label         string   `json:"label,omitempty"`
	Group         string   `json:"group,omitempty"`
	Description   string   `json:"description,omitempty"`
	IsDefault     bool     `json:"isDefault,omitempty"`
	EffortLevels  []string `json:"effortLevels,omitempty"`
	DefaultEffort string   `json:"defaultEffort,omitempty"`
}

// ProbedModelsResult is the exported model probing result returned by built-in and plugin harnesses.
type ProbedModelsResult = probedModelsResult

type probedModelsResult struct {
	Options             []ModelOption
	DefaultModel        string
	DefaultModelLabel   string
	DefaultEffortLevels []string
	DefaultEffort       string
}

// ProbeACPModels queries a standard ACP stdio CLI via `initialize` + `session/new` to discover
// available models and the active default model. Used as the zero-code fallback for ACP plugins.
func ProbeACPModels(ctx context.Context, binPath string, args []string, initTimeout time.Duration) (ProbedModelsResult, bool) {
	if strings.TrimSpace(binPath) == "" {
		return ProbedModelsResult{}, false
	}
	timeout := initTimeout
	if timeout <= 0 {
		timeout = modelProbeTimeout
	}
	tctx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	cwd, _ := os.Getwd()
	if cwd == "" {
		cwd = os.TempDir()
	}
	conn, err := startJSONRPCConn(tctx, binPath, args, cwd, probeEnv(), nil, jsonrpcHandlers{})
	if err != nil {
		return ProbedModelsResult{}, false
	}
	defer closeJSONRPCProbe(conn, cancel)
	if _, err := conn.Call(tctx, "initialize", map[string]any{
		"protocolVersion":    1,
		"clientCapabilities": map[string]any{},
		"clientInfo":         map[string]any{"name": "clowder-probe", "version": "2.0"},
	}); err != nil {
		return ProbedModelsResult{}, false
	}
	raw, err := conn.Call(tctx, "session/new", map[string]any{
		"cwd":        cwd,
		"mcpServers": []any{},
	})
	if err != nil {
		return ProbedModelsResult{}, false
	}
	var meta acpSessionMeta
	if json.Unmarshal(raw, &meta) != nil || meta.Models == nil || len(meta.Models.AvailableModels) == 0 {
		return ProbedModelsResult{}, false
	}
	cur := strings.TrimSpace(meta.Models.CurrentModelID)
	var res ProbedModelsResult
	seen := map[string]bool{}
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
			ID:          id,
			Label:       label,
			Description: strings.TrimSpace(m.Description),
			IsDefault:   isDef,
		})
		if isDef {
			res.DefaultModel = id
			res.DefaultModelLabel = label
		}
	}
	return res, len(res.Options) > 0
}

var (
	ansiEscapeRe     = regexp.MustCompile(`\x1b\[[0-9;?]*[ -/]*[@-~]`)
	devinModelLineRe = regexp.MustCompile(`^\s{2,}(\S+)\s{2,}(.+?)(?:\s{2,}\[(.+)\])?\s*$`)
	devinFamilyRe    = regexp.MustCompile(`^(.+?)\s*\(([^()]+)\)\s*$`)
)

func probeEnv() []string {
	env := append([]string{}, os.Environ()...)
	env = append(env, "CI=1", "NO_COLOR=1", "TERM=dumb")
	return env
}

// startProbeCmd launches a short-lived CLI probe in its own process group so
// cancelling/cleaning up never leaks orphaned child processes.
func startProbeCmd(ctx context.Context, binPath string, args ...string) (*exec.Cmd, func()) {
	cmd := exec.CommandContext(ctx, binPath, args...)
	cmd.Env = WithAgyAutoUpdateDisabledIfAgy(binPath, probeEnv())
	configureProcessGroup(cmd)
	cleanup := func() {
		killProcessTreeNow(cmd)
		_ = cmd.Wait()
	}
	return cmd, cleanup
}

func runProbeOutput(ctx context.Context, combineStderr bool, binPath string, args ...string) ([]byte, bool) {
	cmd, _ := startProbeCmd(ctx, binPath, args...)
	var buf bytes.Buffer
	cmd.Stdout = &buf
	if combineStderr {
		cmd.Stderr = &buf
	}
	if err := cmd.Start(); err != nil {
		return nil, false
	}
	if goruntime.GOOS == "windows" {
		// CommandContext owns cancellation and Wait drains the inherited pipes.
		err := cmd.Wait()
		return buf.Bytes(), err == nil
	}
	done := make(chan error, 1)
	go func() { done <- cmd.Wait() }()
	select {
	case err := <-done:
		return buf.Bytes(), err == nil
	case <-ctx.Done():
		// Kill the whole process group, then wait for the single Wait() goroutine
		// to finish draining pipes before reading buf.
		killProcessTreeNow(cmd)
		<-done
		return buf.Bytes(), false
	}
}

// runProbeStdout executes a short-lived probe command in its own process group
// and guarantees the entire process group is killed on timeout/cancellation.
func runProbeStdout(ctx context.Context, binPath string, args ...string) ([]byte, bool) {
	return runProbeOutput(ctx, false, binPath, args...)
}

// runProbeCombinedOutput is like runProbeStdout but merges stderr into output
// (used for `--version` checks that print to stderr).
func runProbeCombinedOutput(ctx context.Context, binPath string, args ...string) ([]byte, bool) {
	return runProbeOutput(ctx, true, binPath, args...)
}

// probeClaudeModels sends the Claude stream-json `initialize` control request
// to obtain the live account/config-resolved model list and effort levels.
func probeClaudeModels(ctx context.Context, binPath string) (probedModelsResult, bool) {
	tctx, cancel := context.WithTimeout(ctx, modelProbeTimeout)
	defer cancel()

	cmd, cleanup := startProbeCmd(
		tctx, binPath,
		"-p",
		"--input-format", "stream-json",
		"--output-format", "stream-json",
		"--verbose",
	)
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

	req := `{"type":"control_request","request_id":"clowder-probe-init","request":{"subtype":"initialize"}}` + "\n"
	if _, err := stdin.Write([]byte(req)); err != nil {
		return probedModelsResult{}, false
	}

	lineCh := make(chan []byte, 16)
	go func() {
		defer close(lineCh)
		scanner := bufio.NewScanner(stdout)
		scanner.Buffer(make([]byte, 64*1024), 4*1024*1024)
		for scanner.Scan() {
			cp := append([]byte(nil), scanner.Bytes()...)
			select {
			case lineCh <- cp:
			case <-tctx.Done():
				return
			}
		}
	}()

	for {
		select {
		case <-tctx.Done():
			return probedModelsResult{}, false
		case line, ok := <-lineCh:
			if !ok {
				return probedModelsResult{}, false
			}
			res, parsed := parseClaudeInitResponse(line)
			if parsed {
				_ = stdin.Close()
				return res, true
			}
		}
	}
}

func parseClaudeInitResponse(line []byte) (probedModelsResult, bool) {
	var env struct {
		Type     string `json:"type"`
		Response struct {
			Subtype   string `json:"subtype"`
			RequestID string `json:"request_id"`
			Response  struct {
				Models []struct {
					Value                 string   `json:"value"`
					ResolvedModel         string   `json:"resolvedModel"`
					DisplayName           string   `json:"displayName"`
					Description           string   `json:"description"`
					SupportsEffort        bool     `json:"supportsEffort"`
					SupportedEffortLevels []string `json:"supportedEffortLevels"`
				} `json:"models"`
			} `json:"response"`
		} `json:"response"`
	}
	if err := json.Unmarshal(bytes.TrimSpace(line), &env); err != nil {
		return probedModelsResult{}, false
	}
	if env.Type != "control_response" || env.Response.Subtype != "success" {
		return probedModelsResult{}, false
	}
	rawModels := env.Response.Response.Models
	if len(rawModels) == 0 {
		return probedModelsResult{}, false
	}

	var res probedModelsResult
	seen := map[string]bool{}
	for _, m := range rawModels {
		id := strings.TrimSpace(m.Value)
		if id == "" {
			continue
		}
		var efforts []string
		if m.SupportsEffort && len(m.SupportedEffortLevels) > 0 {
			efforts = normalizeEffortLevels(m.SupportedEffortLevels)
		}
		if id == "default" {
			res.DefaultModel = strings.TrimSpace(m.ResolvedModel)
			if res.DefaultModel != "" {
				res.DefaultModelLabel = res.DefaultModel
			}
			if len(efforts) > 0 {
				res.DefaultEffortLevels = efforts
			}
			continue
		}
		if seen[id] {
			continue
		}
		seen[id] = true

		label := strings.TrimSpace(m.DisplayName)
		if label == "" {
			label = id
		}
		desc := strings.TrimSpace(m.Description)
		resolved := strings.TrimSpace(m.ResolvedModel)
		if resolved != "" && resolved != id && resolved != label && !strings.Contains(desc, resolved) {
			if desc == "" {
				desc = resolved
			} else {
				desc = resolved + " · " + desc
			}
		}

		res.Options = append(res.Options, ModelOption{
			ID:            id,
			ResolvedModel: resolved,
			Label:         label,
			Description:   desc,
			EffortLevels:  efforts,
		})
	}
	if res.DefaultModel != "" {
		for _, opt := range res.Options {
			if strings.EqualFold(opt.ResolvedModel, res.DefaultModel) {
				res.DefaultModelLabel = opt.Label
				break
			}
		}
	}
	if len(res.DefaultEffortLevels) == 0 {
		for _, opt := range res.Options {
			if len(opt.EffortLevels) > 0 {
				res.DefaultEffortLevels = append([]string{}, opt.EffortLevels...)
				break
			}
		}
	}
	if len(res.Options) == 0 && res.DefaultModel == "" {
		return probedModelsResult{}, false
	}
	return res, true
}

// probeCodexModels invokes `codex app-server --stdio` and calls `model/list`
// to retrieve live models and per-model supported reasoning effort levels.
func probeCodexModels(ctx context.Context, binPath string) (probedModelsResult, bool) {
	tctx, cancel := context.WithTimeout(ctx, modelProbeTimeout)
	defer cancel()

	conn, err := startJSONRPCConn(tctx, binPath, []string{"app-server", "--stdio"}, "", probeEnv(), nil, jsonrpcHandlers{})
	if err != nil {
		return probedModelsResult{}, false
	}
	defer closeJSONRPCProbe(conn, cancel)

	if _, err := conn.Call(tctx, "initialize", map[string]any{
		"clientInfo": map[string]any{"name": "clowder", "version": "2.0"},
	}); err != nil {
		return probedModelsResult{}, false
	}
	if err := conn.Notify("initialized", nil); err != nil {
		return probedModelsResult{}, false
	}

	var allRaw []codexModelPayload
	var cursor string
	for page := 0; page < 10; page++ {
		params := map[string]any{}
		if cursor != "" {
			params["cursor"] = cursor
		}
		rawResult, err := conn.Call(tctx, "model/list", params)
		if err != nil {
			if page == 0 {
				return probedModelsResult{}, false
			}
			break
		}
		var resp struct {
			Data       []codexModelPayload `json:"data"`
			NextCursor string              `json:"nextCursor"`
		}
		if err := json.Unmarshal(rawResult, &resp); err != nil {
			if page == 0 {
				return probedModelsResult{}, false
			}
			break
		}
		allRaw = append(allRaw, resp.Data...)
		if resp.NextCursor == "" {
			break
		}
		cursor = resp.NextCursor
	}
	return parseCodexModelsPayload(allRaw)
}

type codexModelPayload struct {
	ServiceTiers []struct {
		ID string `json:"id"`
	} `json:"serviceTiers"`
	AdditionalSpeedTiers      []string `json:"additionalSpeedTiers"`
	ID                        string   `json:"id"`
	Model                     string   `json:"model"`
	DisplayName               string   `json:"displayName"`
	Description               string   `json:"description"`
	Hidden                    bool     `json:"hidden"`
	IsDefault                 bool     `json:"isDefault"`
	DefaultReasoningEffort    string   `json:"defaultReasoningEffort"`
	SupportedReasoningEfforts []struct {
		ReasoningEffort string `json:"reasoningEffort"`
	} `json:"supportedReasoningEfforts"`
}

func parseCodexModelsPayload(items []codexModelPayload) (probedModelsResult, bool) {
	if len(items) == 0 {
		return probedModelsResult{}, false
	}
	var res probedModelsResult
	seen := map[string]bool{}
	for _, m := range items {
		if m.Hidden {
			continue
		}
		id := strings.TrimSpace(m.Model)
		if id == "" {
			id = strings.TrimSpace(m.ID)
		}
		if id == "" || seen[id] {
			continue
		}
		seen[id] = true

		label := strings.TrimSpace(m.DisplayName)
		if label == "" {
			label = id
		}
		rawEfforts := make([]string, 0, len(m.SupportedReasoningEfforts))
		for _, e := range m.SupportedReasoningEfforts {
			rawEfforts = append(rawEfforts, e.ReasoningEffort)
		}
		tiers := m.AdditionalSpeedTiers
		if m.ServiceTiers != nil {
			tiers = make([]string, 0, len(m.ServiceTiers))
			for _, tier := range m.ServiceTiers {
				tiers = append(tiers, tier.ID)
			}
		}
		if tiers != nil {
			tiers = uniqueModelValues(tiers)
		}
		efforts := normalizeEffortLevels(rawEfforts)
		defEff := strings.TrimSpace(m.DefaultReasoningEffort)

		opt := ModelOption{
			ID:            id,
			Label:         label,
			Description:   strings.TrimSpace(m.Description),
			ServiceTiers:  tiers,
			IsDefault:     m.IsDefault,
			EffortLevels:  efforts,
			DefaultEffort: defEff,
		}
		res.Options = append(res.Options, opt)

		if m.IsDefault {
			res.DefaultModel = id
			res.DefaultModelLabel = label
			res.DefaultEffortLevels = append([]string{}, efforts...)
			res.DefaultEffort = defEff
		}
	}
	if len(res.Options) == 0 {
		return probedModelsResult{}, false
	}
	if len(res.DefaultEffortLevels) == 0 {
		for _, opt := range res.Options {
			if len(opt.EffortLevels) > 0 {
				res.DefaultEffortLevels = append([]string{}, opt.EffortLevels...)
				if res.DefaultEffort == "" {
					res.DefaultEffort = opt.DefaultEffort
				}
				break
			}
		}
	}
	return res, true
}

// probeAntigravityModels prefers querying `agy acp` session/new configOptions (which returns
// curated base models and thought_level options without combined-suffix duplicates),
// falling back to `agy models` text parsing if ACP probing fails.
func probeAntigravityModels(ctx context.Context, binPath string) (probedModelsResult, bool) {
	if res, ok := probeACPModels(ctx, binPath, []string{"acp"}, map[string]string{AgyDisableAutoUpdateEnv: AgyDisableAutoUpdateValue}); ok {
		return res, true
	}
	tctx, cancel := context.WithTimeout(ctx, modelProbeTimeout)
	defer cancel()

	raw, ok := runProbeStdout(tctx, binPath, "models")
	if !ok && len(raw) == 0 {
		return probedModelsResult{}, false
	}
	return parseAntigravityModelsOutput(string(raw))
}

func parseAntigravityModelsOutput(raw string) (probedModelsResult, bool) {
	cleaned := ansiEscapeRe.ReplaceAllString(raw, "")
	lines := strings.Split(cleaned, "\n")
	var opts []ModelOption
	seen := map[string]bool{}

	for _, line := range lines {
		// Strip Windows CRLF trailing \r before stripping mid-line spinner \r fragments.
		line = strings.TrimRight(line, "\r")
		if idx := strings.LastIndex(line, "\r"); idx >= 0 {
			line = line[idx+1:]
		}
		line = strings.TrimSpace(line)
		if line == "" || strings.HasPrefix(strings.ToLower(line), "fetching") {
			continue
		}
		var id, label string
		if parts := strings.SplitN(line, "\t", 2); len(parts) == 2 {
			id = strings.TrimSpace(parts[0])
			label = strings.TrimSpace(parts[1])
		} else if fields := regexp.MustCompile(`\s{2,}`).Split(line, 2); len(fields) == 2 {
			id = strings.TrimSpace(fields[0])
			label = strings.TrimSpace(fields[1])
		} else {
			continue
		}
		if id == "" || strings.ContainsAny(id, " \t") || seen[id] {
			continue
		}
		// Reject version banner lines from synthetic test binaries like "1.2.3".
		if !strings.ContainsAny(id, "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ") {
			continue
		}
		seen[id] = true
		if label == "" {
			label = id
		}
		opts = append(opts, ModelOption{
			ID:           id,
			Label:        label,
			EffortLevels: []string{"none", "low", "medium", "high", "xhigh", "max"},
		})
	}
	if len(opts) == 0 {
		return probedModelsResult{}, false
	}
	return probedModelsResult{
		Options:             opts,
		DefaultEffortLevels: []string{"none", "low", "medium", "high", "xhigh", "max"},
	}, true
}

// probeDevinModels prefers querying `devin acp` session/new configOptions (which returns
// Devin's curated active model catalog and current default without thousands of legacy variants),
// falling back to `devin models` text parsing if ACP probing fails.
func probeDevinModels(ctx context.Context, binPath string) (probedModelsResult, bool) {
	if res, ok := probeACPModels(ctx, binPath, []string{"acp"}); ok {
		return res, true
	}
	tctx, cancel := context.WithTimeout(ctx, modelProbeTimeout)
	defer cancel()

	raw, ok := runProbeStdout(tctx, binPath, "models")
	if !ok && len(raw) == 0 {
		return probedModelsResult{}, false
	}
	return parseDevinModelsOutput(string(raw))
}

func parseDevinModelsOutput(raw string) (probedModelsResult, bool) {
	cleaned := ansiEscapeRe.ReplaceAllString(raw, "")
	lines := strings.Split(cleaned, "\n")
	var opts []ModelOption
	seen := map[string]bool{}
	currentGroup := ""

	for _, line := range lines {
		line = strings.TrimRight(line, "\r")
		trimmed := strings.TrimSpace(line)
		if trimmed == "" || strings.HasPrefix(trimmed, "Available models") {
			continue
		}
		if !strings.HasPrefix(line, " ") && !strings.HasPrefix(line, "\t") {
			if m := devinFamilyRe.FindStringSubmatch(trimmed); len(m) == 3 {
				currentGroup = strings.TrimSpace(m[1])
			} else {
				currentGroup = trimmed
			}
			continue
		}
		if strings.HasPrefix(trimmed, "aliases:") {
			continue
		}
		m := devinModelLineRe.FindStringSubmatch(line)
		if len(m) < 3 {
			continue
		}
		id := strings.TrimSpace(m[1])
		label := strings.TrimSpace(m[2])
		desc := ""
		if len(m) >= 4 {
			desc = strings.TrimSpace(m[3])
		}
		if id == "" || seen[id] {
			continue
		}
		seen[id] = true
		if label == "" {
			label = id
		}
		opts = append(opts, ModelOption{
			ID:          id,
			Label:       label,
			Group:       currentGroup,
			Description: desc,
		})
	}
	if len(opts) == 0 {
		return probedModelsResult{}, false
	}
	return probedModelsResult{Options: opts}, true
}

// probeGeminiModels discovers live Gemini models from Google AI Studio when
// GEMINI_API_KEY / GOOGLE_API_KEY is available, combined with any default model
// configured in ~/.gemini/settings.json or GEMINI_MODEL.
func probeGeminiModels(ctx context.Context, _ string) (probedModelsResult, bool) {
	defaultModel := readGeminiDefaultModel()

	apiKey := strings.TrimSpace(os.Getenv("GEMINI_API_KEY"))
	if apiKey == "" {
		apiKey = strings.TrimSpace(os.Getenv("GOOGLE_API_KEY"))
	}
	if apiKey != "" {
		baseURL := strings.TrimRight(strings.TrimSpace(os.Getenv("GEMINI_API_BASE")), "/")
		if baseURL == "" {
			baseURL = "https://generativelanguage.googleapis.com/v1beta"
		}
		tctx, cancel := context.WithTimeout(ctx, 5*time.Second)
		defer cancel()
		endpoint := baseURL + "/models?pageSize=200&key=" + url.QueryEscape(apiKey)
		req, err := http.NewRequestWithContext(tctx, http.MethodGet, endpoint, nil)
		if err == nil {
			resp, err := (&http.Client{Timeout: 5 * time.Second}).Do(req)
			if err == nil {
				body, _ := io.ReadAll(io.LimitReader(resp.Body, 512<<10))
				_ = resp.Body.Close()
				if resp.StatusCode >= 200 && resp.StatusCode < 300 {
					if res, ok := parseGeminiAPIModels(body, defaultModel); ok {
						return res, true
					}
				}
			}
		}
	}

	if defaultModel == "" {
		return probedModelsResult{}, false
	}
	// Surface configured local default ahead of built-in fallback models.
	seen := map[string]bool{defaultModel: true}
	opts := []ModelOption{{ID: defaultModel, Label: defaultModel, IsDefault: true}}
	for _, fb := range []string{"gemini-2.5-pro", "gemini-2.5-flash", "gemini-2.5-flash-lite"} {
		if seen[fb] {
			continue
		}
		seen[fb] = true
		opts = append(opts, ModelOption{ID: fb, Label: fb})
	}
	return probedModelsResult{
		Options:           opts,
		DefaultModel:      defaultModel,
		DefaultModelLabel: defaultModel,
	}, true
}

func readGeminiDefaultModel() string {
	if env := strings.TrimSpace(os.Getenv("GEMINI_MODEL")); env != "" {
		return env
	}
	geminiHome := GeminiConfigDir()
	if geminiHome == "" {
		return ""
	}
	raw, err := os.ReadFile(filepath.Join(geminiHome, "settings.json"))
	if err != nil {
		return ""
	}
	var cfg struct {
		Model json.RawMessage `json:"model"`
	}
	if json.Unmarshal(raw, &cfg) != nil || len(cfg.Model) == 0 {
		return ""
	}
	var asStr string
	if json.Unmarshal(cfg.Model, &asStr) == nil {
		return strings.TrimSpace(asStr)
	}
	var asObj struct {
		Name string `json:"name"`
	}
	if json.Unmarshal(cfg.Model, &asObj) == nil {
		return strings.TrimSpace(asObj.Name)
	}
	return ""
}

func parseGeminiAPIModels(raw []byte, defaultModel string) (probedModelsResult, bool) {
	var payload struct {
		Models []struct {
			Name                       string   `json:"name"`
			DisplayName                string   `json:"displayName"`
			Description                string   `json:"description"`
			SupportedGenerationMethods []string `json:"supportedGenerationMethods"`
		} `json:"models"`
	}
	if err := json.Unmarshal(raw, &payload); err != nil || len(payload.Models) == 0 {
		return probedModelsResult{}, false
	}
	var opts []ModelOption
	seen := map[string]bool{}
	for _, m := range payload.Models {
		id := strings.TrimPrefix(strings.TrimSpace(m.Name), "models/")
		lower := strings.ToLower(id)
		if id == "" || seen[id] || !strings.HasPrefix(lower, "gemini-") {
			continue
		}
		if strings.Contains(lower, "embedding") || strings.Contains(lower, "tts") || strings.Contains(lower, "image-generation") || strings.Contains(lower, "robotics") {
			continue
		}
		supportsGen := len(m.SupportedGenerationMethods) == 0
		for _, method := range m.SupportedGenerationMethods {
			if method == "generateContent" {
				supportsGen = true
				break
			}
		}
		if !supportsGen {
			continue
		}
		seen[id] = true
		label := strings.TrimSpace(m.DisplayName)
		if label == "" {
			label = id
		}
		opts = append(opts, ModelOption{
			ID:          id,
			Label:       label,
			Description: strings.TrimSpace(m.Description),
			IsDefault:   defaultModel != "" && id == defaultModel,
		})
	}
	if len(opts) == 0 {
		return probedModelsResult{}, false
	}
	sort.SliceStable(opts, func(i, j int) bool {
		if opts[i].IsDefault != opts[j].IsDefault {
			return opts[i].IsDefault
		}
		return opts[i].ID > opts[j].ID
	})
	res := probedModelsResult{Options: opts}
	if defaultModel != "" && seen[defaultModel] {
		res.DefaultModel = defaultModel
		for _, o := range opts {
			if o.ID == defaultModel {
				res.DefaultModelLabel = o.Label
				break
			}
		}
	}
	return res, true
}

func normalizeEffortLevels(levels []string) []string {
	return uniqueModelValues(levels)
}

func uniqueModelValues(levels []string) []string {
	out := make([]string, 0, len(levels))
	seen := map[string]bool{}
	for _, lv := range levels {
		s := strings.TrimSpace(lv)
		if s == "" || seen[s] {
			continue
		}
		seen[s] = true
		out = append(out, s)
	}
	return out
}

func fallbackModelOptions(ids []string, efforts []string) []ModelOption {
	out := make([]ModelOption, 0, len(ids))
	for _, id := range ids {
		id = strings.TrimSpace(id)
		if id == "" {
			continue
		}
		out = append(out, ModelOption{
			ID:           id,
			Label:        id,
			EffortLevels: append([]string{}, efforts...),
		})
	}
	return out
}

func modelIDsFromOptions(opts []ModelOption) []string {
	out := make([]string, 0, len(opts))
	for _, opt := range opts {
		if opt.ID != "" {
			out = append(out, opt.ID)
		}
	}
	return out
}
