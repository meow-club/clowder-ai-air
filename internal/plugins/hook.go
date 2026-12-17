package plugins

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	goruntime "runtime"
	"strings"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/procutil"
	"github.com/meow-club/clowder-ai-air/internal/runtime"
)

const (
	defaultHookTimeout       = 15 * time.Second
	maxHookOutputBytes       = 1 << 20 // hard cap per stream (stdout/stderr)
	maxHookErrorSnippetBytes = 400
	hookIOTeardownDelay      = 2 * time.Second
)

// HookRequest is written as JSON to the plugin hook process's stdin.
// Any language (Node.js, Python, Go, Rust, Shell, etc.) can implement this protocol.
type HookRequest struct {
	Action    string `json:"action"`
	PluginID  string `json:"pluginId"`
	PluginDir string `json:"pluginDir"`
	OS        string `json:"os"`
	BinPath   string `json:"binPath,omitempty"`
	ConfigDir string `json:"configDir,omitempty"`
	Payload   any    `json:"payload,omitempty"`
}

// HookResponse is read as JSON from the plugin hook process's stdout.
type HookResponse struct {
	OK     bool            `json:"ok"`
	Result json.RawMessage `json:"result,omitempty"`
	Error  string          `json:"error,omitempty"`
}

func (h *HookSpec) resolveCommand(pluginDir string) []string {
	if h == nil {
		return nil
	}
	var cmd []string
	if len(h.CommandByOS) > 0 {
		if osCmd := h.CommandByOS[goruntime.GOOS]; len(osCmd) > 0 {
			cmd = osCmd
		} else if goruntime.GOOS != "windows" {
			if unixCmd := h.CommandByOS["unix"]; len(unixCmd) > 0 {
				cmd = unixCmd
			}
		}
	}
	if len(cmd) == 0 {
		cmd = h.Command
	}
	if len(cmd) == 0 {
		return nil
	}
	out := make([]string, len(cmd))
	copy(out, cmd)
	if pluginDir != "" && len(out) > 0 {
		first := strings.TrimSpace(out[0])
		if first != "" && !filepath.IsAbs(first) {
			cand := filepath.Join(pluginDir, filepath.FromSlash(first))
			if st, err := os.Stat(cand); err == nil && !st.IsDir() {
				out[0] = cand
			} else if resolved, ok := runtime.ResolveCLIBinary(first); ok && resolved != "" {
				out[0] = resolved
			}
		}
	}
	return out
}

func truncateHookError(s string) string {
	if len(s) > maxHookErrorSnippetBytes {
		s = strings.ToValidUTF8(s[:maxHookErrorSnippetBytes], "")
	}
	return s
}

// invokeHook executes a language-agnostic plugin hook via stdin/stdout JSON.
func invokeHook(ctx context.Context, pluginDir, pluginID string, spec *HookSpec, req HookRequest) (json.RawMessage, error) {
	if spec == nil {
		return nil, errors.New("hook not configured")
	}
	cmdArgs := spec.resolveCommand(pluginDir)
	if len(cmdArgs) == 0 {
		return nil, errors.New("hook command is empty")
	}
	timeout := defaultHookTimeout
	if spec.TimeoutSeconds > 0 {
		timeout = time.Duration(spec.TimeoutSeconds) * time.Second
		if timeout <= 0 {
			timeout = defaultHookTimeout
		}
	}
	tctx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()

	req.PluginID = pluginID
	req.PluginDir = pluginDir
	req.OS = goruntime.GOOS
	inputBytes, err := json.Marshal(req)
	if err != nil {
		return nil, err
	}
	inputBytes = append(inputBytes, '\n')

	// Each stream has its own hard cap. On overflow we cancel promptly rather
	// than waiting for the hook timeout, and the error never includes output.
	stdout := procutil.NewLimitedBuffer(maxHookOutputBytes, cancel)
	stderr := procutil.NewLimitedBuffer(maxHookOutputBytes, cancel)

	cmd := procutil.CommandContext(tctx, cmdArgs[0], cmdArgs[1:]...)
	cmd.Dir = pluginDir
	cmd.Stdin = bytes.NewReader(inputBytes)
	cmd.Stdout = stdout
	cmd.Stderr = stderr
	// Ensure a descendant holding inherited pipes cannot keep Wait blocked
	// forever after the direct child exits or is canceled.
	cmd.WaitDelay = hookIOTeardownDelay

	runErr := cmd.Run()
	if stdout.Overflowed() || stderr.Overflowed() {
		return nil, fmt.Errorf("plugin hook %s(%s) failed: output limit exceeded: maximum %d bytes per stream", pluginID, req.Action, maxHookOutputBytes)
	}
	if runErr != nil {
		if errors.Is(tctx.Err(), context.DeadlineExceeded) {
			return nil, fmt.Errorf("plugin hook %s(%s) failed: timed out: %w", pluginID, req.Action, tctx.Err())
		}
		if tctx.Err() != nil {
			return nil, fmt.Errorf("plugin hook %s(%s) failed: canceled: %w", pluginID, req.Action, tctx.Err())
		}

		return nil, fmt.Errorf("plugin hook %s(%s) failed: %w", pluginID, req.Action, runErr)
	}

	rawOut := bytes.TrimSpace(stdout.Bytes())
	if len(rawOut) == 0 {
		return nil, fmt.Errorf("plugin hook %s(%s) returned empty output", pluginID, req.Action)
	}
	// Tolerate diagnostic lines before the final JSON object line.
	var resp HookResponse
	if err := json.Unmarshal(rawOut, &resp); err != nil {
		lines := bytes.Split(rawOut, []byte("\n"))
		parsed := false
		for i := len(lines) - 1; i >= 0; i-- {
			ln := bytes.TrimSpace(lines[i])
			if len(ln) == 0 || ln[0] != '{' {
				continue
			}
			if json.Unmarshal(ln, &resp) == nil {
				parsed = true
				break
			}
		}
		if !parsed {
			return nil, fmt.Errorf("plugin hook %s(%s) returned invalid JSON: %w", pluginID, req.Action, err)
		}
	}
	if !resp.OK {
		if errText := truncateHookError(strings.TrimSpace(resp.Error)); errText != "" {
			return nil, errors.New(errText)
		}
		return nil, fmt.Errorf("plugin hook %s(%s) returned ok=false", pluginID, req.Action)
	}
	return resp.Result, nil
}
