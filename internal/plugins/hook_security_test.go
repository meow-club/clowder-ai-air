package plugins

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/procutil"
)

const (
	securityHookOutputMarker   = "HOOK_OUTPUT_SECRET_MARKER_9f3a"
	securityHookTimeoutMarker  = "HOOK_TIMEOUT_SECRET_MARKER_9f3a"
	securityHookFailureMessage = "hook-failure-detail"
)

func TestSecurityHookSuccess(t *testing.T) {
	raw, err := invokeHook(
		context.Background(),
		t.TempDir(),
		"demo-plugin",
		&HookSpec{Command: securityHookCommand(t, "ok"), TimeoutSeconds: 5},
		HookRequest{Action: "ping"},
	)
	if err != nil {
		t.Fatalf("invokeHook failed: %v", err)
	}
	if got := string(bytes.TrimSpace(raw)); got != `{"pong":true}` {
		t.Fatalf("invokeHook result = %q, want %q", got, `{"pong":true}`)
	}
}

func TestSecurityHookFiltersInheritedEnv(t *testing.T) {
	t.Setenv("LANG", "hook-safe-locale")
	t.Setenv("CLOWDER_AGENT_TOKEN", "clowder-hook-secret")
	t.Setenv("HTTP_PROXY", "http://hook-user:hook-pass@proxy.invalid")
	t.Setenv("HTTPS_PROXY", "http://hook-user:hook-pass@proxy.invalid")
	t.Setenv("PYTHONPATH", "/tmp/hook-evil-path")
	t.Setenv("NODE_OPTIONS", "--require=/tmp/hook-evil.js")

	raw, err := invokeHook(
		context.Background(),
		t.TempDir(),
		"env-plugin",
		&HookSpec{Command: securityHookCommand(t, "env"), TimeoutSeconds: 5},
		HookRequest{Action: "env"},
	)
	if err != nil {
		t.Fatalf("invokeHook failed: %v", err)
	}
	var result map[string]string
	if err := json.Unmarshal(raw, &result); err != nil {
		t.Fatalf("decode hook result: %v", err)
	}
	if result["lang"] != "hook-safe-locale" {
		t.Errorf("hook LANG = %q, want %q", result["lang"], "hook-safe-locale")
	}
	for key, value := range map[string]string{
		"clowderToken": "CLOWDER_AGENT_TOKEN",
		"httpProxy":    "HTTP_PROXY",
		"httpsProxy":   "HTTPS_PROXY",
		"pythonPath":   "PYTHONPATH",
		"nodeOptions":  "NODE_OPTIONS",
	} {
		if result[key] != "" {
			t.Errorf("hook inherited forbidden %s: %q", value, result[key])
		}
	}
}

func TestSecurityHookFailureSnippet(t *testing.T) {
	_, err := invokeHook(
		context.Background(),
		t.TempDir(),
		"fail-plugin",
		&HookSpec{Command: securityHookCommand(t, "fail"), TimeoutSeconds: 5},
		HookRequest{Action: "fail"},
	)
	if err == nil {
		t.Fatal("expected hook failure, got nil error")
	}
	if strings.Contains(err.Error(), securityHookFailureMessage) {
		t.Errorf("failure error = %q, must not contain %q", err.Error(), securityHookFailureMessage)
	}
}

func TestSecurityHookOversizedOutput(t *testing.T) {
	for _, mode := range []string{"huge-stdout", "huge-stderr"} {
		t.Run(mode, func(t *testing.T) {
			_, err := invokeHook(
				context.Background(),
				t.TempDir(),
				"overflow-plugin",
				&HookSpec{Command: securityHookCommand(t, mode), TimeoutSeconds: 5},
				HookRequest{Action: "overflow"},
			)
			if err == nil {
				t.Fatal("expected output limit error, got nil")
			}
			msg := err.Error()
			if !strings.Contains(msg, "output limit exceeded") {
				t.Errorf("error = %q, want output limit exceeded", msg)
			}
			if strings.Contains(msg, securityHookOutputMarker) {
				t.Errorf("overflow error leaked child output: %q", msg)
			}
			if strings.Contains(msg, "SECRET") {
				t.Errorf("overflow error appears to contain secret marker: %q", msg)
			}
		})
	}
}

func TestSecurityHookTimeoutDoesNotLeakOutput(t *testing.T) {
	_, err := invokeHook(
		context.Background(),
		t.TempDir(),
		"timeout-plugin",
		&HookSpec{Command: securityHookCommand(t, "sleep"), TimeoutSeconds: 1},
		HookRequest{Action: "sleep"},
	)
	if err == nil {
		t.Fatal("expected timeout error, got nil")
	}
	msg := err.Error()
	if !strings.Contains(msg, "timed out") {
		t.Errorf("timeout error = %q, want timed out", msg)
	}
	if strings.Contains(msg, securityHookTimeoutMarker) {
		t.Errorf("timeout error leaked child output: %q", msg)
	}
}

func TestSecurityLimitedBufferHardCap(t *testing.T) {
	callbacks := 0
	buf := procutil.NewLimitedBuffer(8, func() { callbacks++ })

	n, err := buf.Write([]byte("12345"))
	if err != nil || n != 5 {
		t.Fatalf("first Write = (%d, %v), want (5, nil)", n, err)
	}
	if buf.Overflowed() {
		t.Fatal("buffer overflowed before reaching its limit")
	}

	n, err = buf.Write([]byte("67890"))
	if err != nil || n != 5 {
		t.Fatalf("second Write = (%d, %v), want (5, nil)", n, err)
	}
	if !buf.Overflowed() {
		t.Fatal("buffer did not record overflow past its limit")
	}
	if callbacks != 1 {
		t.Errorf("overflow callback count = %d, want 1", callbacks)
	}
	if got := string(buf.Bytes()); got != "12345678" {
		t.Errorf("bounded buffer contents = %q, want %q", got, "12345678")
	}

	// Writes after overflow are drained without growing the buffer or firing
	// the callback again.
	n, err = buf.Write([]byte("more-data"))
	if err != nil || n != len("more-data") {
		t.Fatalf("post-overflow Write = (%d, %v), want (%d, nil)", n, err, len("more-data"))
	}
	if callbacks != 1 {
		t.Errorf("overflow callback fired again: got %d, want 1", callbacks)
	}
	if got := string(buf.Bytes()); got != "12345678" {
		t.Errorf("buffer contents changed after overflow: got %q, want %q", got, "12345678")
	}

	snapshot := buf.Bytes()
	snapshot[0] = 'X'
	if got := string(buf.Bytes()); got != "12345678" {
		t.Errorf("mutating Bytes result changed buffer: got %q", got)
	}

	exact := procutil.NewLimitedBuffer(3, func() { t.Error("overflow callback fired at exact limit") })
	if n, err := exact.Write([]byte("abc")); err != nil || n != 3 {
		t.Fatalf("exact-limit Write = (%d, %v), want (3, nil)", n, err)
	}
	if exact.Overflowed() {
		t.Fatal("buffer overflowed when writing exactly its limit")
	}
	if got := string(exact.Bytes()); got != "abc" {
		t.Errorf("exact-limit buffer contents = %q, want %q", got, "abc")
	}
}

func TestSecurityHookHelperProcess(t *testing.T) {
	mode := securityHookHelperMode(os.Args)
	if mode == "" {
		return
	}
	_, _ = io.Copy(io.Discard, os.Stdin)

	switch mode {
	case "ok":
		writeSecurityHookHelperResponse(HookResponse{
			OK:     true,
			Result: json.RawMessage(`{"pong":true}`),
		})
		os.Exit(0)
	case "env":
		raw, err := json.Marshal(map[string]string{
			"lang":         os.Getenv("LANG"),
			"clowderToken": os.Getenv("CLOWDER_AGENT_TOKEN"),
			"httpProxy":    os.Getenv("HTTP_PROXY"),
			"httpsProxy":   os.Getenv("HTTPS_PROXY"),
			"pythonPath":   os.Getenv("PYTHONPATH"),
			"nodeOptions":  os.Getenv("NODE_OPTIONS"),
		})
		if err != nil {
			fmt.Fprintln(os.Stderr, err)
			os.Exit(1)
		}
		writeSecurityHookHelperResponse(HookResponse{OK: true, Result: json.RawMessage(raw)})
		os.Exit(0)
	case "fail":
		fmt.Fprintln(os.Stderr, securityHookFailureMessage)
		os.Exit(2)
	case "huge-stdout":
		fmt.Fprint(os.Stdout, securityHookOutputMarker)
		if err := writeSecurityHookRepeated(os.Stdout, maxHookOutputBytes+1024, 'A'); err != nil {
			os.Exit(3)
		}
		os.Exit(0)
	case "huge-stderr":
		fmt.Fprint(os.Stderr, securityHookOutputMarker)
		if err := writeSecurityHookRepeated(os.Stderr, maxHookOutputBytes+1024, 'B'); err != nil {
			os.Exit(3)
		}
		os.Exit(0)
	case "sleep":
		fmt.Fprint(os.Stderr, securityHookTimeoutMarker)
		time.Sleep(30 * time.Second)
		os.Exit(0)
	default:
		fmt.Fprintln(os.Stderr, "unknown helper mode:", mode)
		os.Exit(1)
	}
}

func securityHookCommand(t *testing.T, mode string) []string {
	t.Helper()
	exe, err := os.Executable()
	if err != nil {
		t.Fatalf("os.Executable: %v", err)
	}
	return []string{
		exe,
		"-test.run=^TestSecurityHookHelperProcess$",
		"--",
		"security-hook-helper",
		mode,
	}
}

func securityHookHelperMode(args []string) string {
	for i := 0; i+1 < len(args); i++ {
		if args[i] == "security-hook-helper" {
			return args[i+1]
		}
	}
	return ""
}

func writeSecurityHookHelperResponse(resp HookResponse) {
	data, err := json.Marshal(resp)
	if err != nil {
		fmt.Fprintln(os.Stderr, "marshal hook response:", err)
		os.Exit(1)
	}
	data = append(data, '\n')
	_, _ = os.Stdout.Write(data)
}

func writeSecurityHookRepeated(w io.Writer, n int, b byte) error {
	chunk := bytes.Repeat([]byte{b}, 32*1024)
	for n > 0 {
		m := n
		if m > len(chunk) {
			m = len(chunk)
		}
		if _, err := w.Write(chunk[:m]); err != nil {
			return err
		}
		n -= m
	}
	return nil
}
