package runtime

import (
	"encoding/base64"
	"fmt"
	"os"
	"path/filepath"
	"strings"

	"github.com/meow-club/clowder-ai-air/internal/procutil"
)

type acpSteerMode int

const (
	acpSteerNone acpSteerMode = iota
	acpSteerDSHBridge
	acpSteerMethodSteering
	acpSteerConcurrentPrompt
)

type acpInit struct {
	AgentInfo         struct{ Name, Version string }
	Meta              struct{ Steering struct{ Supported bool } } `json:"_meta"`
	AgentCapabilities struct {
		LoadSession         bool
		PromptCapabilities  struct{ Image bool }
		SessionCapabilities map[string]any
		Snake               map[string]any `json:"session_capabilities"`
		Meta                map[string]any `json:"_meta"`
	}
}

func (i acpInit) has(key string) bool {
	a := i.AgentCapabilities
	for _, v := range []any{a.SessionCapabilities[key], a.Snake[key]} {
		if v != nil && v != false {
			return true
		}
	}
	return false
}

func (i acpInit) dirs(input []string) []string {
	if !i.has("additionalDirectories") {
		return nil
	}
	seen := map[string]bool{}
	var out []string
	for _, dir := range input {
		if strings.TrimSpace(dir) == "" {
			continue
		}
		abs, err := filepath.Abs(dir)
		if err != nil {
			continue
		}
		key := procutil.PathKey(filepath.Clean(abs))
		if !seen[key] {
			seen[key] = true
			out = append(out, abs)
		}
	}
	return out
}

func (r *ACPRunner) steerMode(i acpInit) acpSteerMode {
	if r.ProbeBridgeSteer {
		return acpSteerDSHBridge
	}
	if i.Meta.Steering.Supported {
		return acpSteerMethodSteering
	}
	if r.AllowConcurrentPromptSteer || acpSupportsMidTurnPrompts(i.AgentCapabilities.Meta) {
		if strings.Contains(strings.ToLower(i.AgentInfo.Name), "antigravity") || acpSupportsAntigravitySystemPromptAppend(i.AgentCapabilities.Meta) {
			v := parseNumericVersion(i.AgentInfo.Version)
			if v != [3]int{} && (v[0] < 1 || v[0] == 1 && v[1] < 5) {
				return acpSteerNone
			}
		}
		return acpSteerConcurrentPrompt
	}
	return acpSteerNone
}

func retryLoad(err error) bool {
	if err == nil || acpIsAuthError(err) {
		return false
	}
	for _, hint := range []string{"-32601", "unsupported", "failed to read session", "-32002", "not found"} {
		if strings.Contains(strings.ToLower(err.Error()), hint) {
			return true
		}
	}
	return false
}

func acpStartupError(stage string, err error, stderr string) error {
	tail := filterACPErrorStderr(stderr)
	msg := strings.ToLower(tail)
	if strings.Contains(msg, "acp") && (strings.Contains(msg, "unknown command") || strings.Contains(msg, "no such command") || strings.Contains(msg, "unrecognized subcommand")) {
		return fmt.Errorf("当前 CLI 不支持 acp，请升级 CLI (%s): %w", tail, err)
	}
	if tail != "" {
		return fmt.Errorf("acp %s (%s): %w", stage, tail, err)
	}
	return fmt.Errorf("acp %s: %w", stage, err)
}

func acpBlocks(text, system string, include bool, atts []Attachment, images bool) []map[string]any {
	blocks := make([]map[string]any, 1)
	var fallback []Attachment
	budget := int64(6 << 20)
	for _, a := range atts {
		if images && a.IsImage && isSupportedInlineImageMIME(a.MimeType) {
			if st, err := os.Stat(a.Path); err == nil && st.Mode().IsRegular() && st.Size() > 0 && st.Size() <= 3<<20 && st.Size() <= budget {
				if b, err := os.ReadFile(a.Path); err == nil && int64(len(b)) == st.Size() {
					blocks = append(blocks, map[string]any{"type": "image", "mimeType": a.MimeType, "data": base64.StdEncoding.EncodeToString(b)})
					budget -= st.Size()
					continue
				}
			}
		}
		fallback = append(fallback, a)
	}
	blocks[0] = map[string]any{"type": "text", "text": composePromptWithSystemAndImages(text, system, include, fallback)}
	return blocks
}

func (h *acpRunHandle) totalUsage() Event {
	e, c := h.activePromptUsage, h.completedUsage
	e.InputTokens += c.InputTokens
	e.OutputTokens += c.OutputTokens
	e.CacheReadTokens += c.CacheReadTokens
	e.CacheWriteTokens += c.CacheWriteTokens
	e.ReasoningTokens += c.ReasoningTokens
	e.CostUSD += c.CostUSD
	e.DurationMS += c.DurationMS
	return e
}

// Both paths run on the JSON-RPC reader. Each AGY prompt starts a new counter.
func (h *acpRunHandle) update(e Event) {
	if h.segmented && e.Kind == EventUsage {
		h.activePromptUsage = e
		e = h.totalUsage()
	}
	h.emit(e)
}

func (h *acpRunHandle) observeResult(res *rpcResponse) {
	if res.Err != "" {
		return
	}
	emitACPPromptResultUsage(res.Result, h.resolvedModel, func(e Event) {
		h.update(e)
		if h.segmented {
			h.completedUsage = h.totalUsage()
			h.activePromptUsage = Event{}
		}
	})
	if h.parser != nil {
		res.Err = extractACPExecutorError(h.parser.takeTurnAssistantText())
	}
	if res.Err == "" && h.ctx.Err() == nil {
		reason := acpStopReason(res.Result)
		if reason == "cancelled" {
			h.mu.Lock()
			superseded := h.inFlight > 1
			h.mu.Unlock()
			if superseded {
				return
			}
		}
		if err := acpAbnormalStopError(reason); err != nil {
			res.Err = err.Error()
		}
	}
}
