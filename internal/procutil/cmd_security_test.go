package procutil

import (
	"context"
	"fmt"
	"os"
	"os/exec"
	"strings"
	"testing"
	"time"
)

func TestSecuritySafeEnvAllowlist(t *testing.T) {
	input := []string{
		"PATH=/usr/local/bin:/usr/bin",
		"HOME=/home/alice",
		"SystemRoot=C:\\Windows",
		"LANG=zh_CN.UTF-8",
		"LC_ALL=C.UTF-8",
		"USERPROFILE=C:\\Users\\Alice",
		"APPDATA=C:\\Users\\Alice\\AppData\\Roaming",
		"XDG_CONFIG_HOME=/home/alice/.config",
		"TMPDIR=/tmp",
		"CLOWDER_AGENT_TOKEN=clowder-secret",
		"CLOWDER_DB_PASSWORD=db-secret",
		"OPENAI_API_KEY=sk-secret",
		"ANTHROPIC_API_KEY=sk-ant",
		"HTTP_PROXY=http://user:pass@proxy.invalid:8080",
		"https_proxy=http://user:pass@proxy.invalid:8080",
		"ALL_PROXY=socks5://user:pass@proxy.invalid:1080",
		"NO_PROXY=localhost",
		"LD_PRELOAD=/tmp/evil.so",
		"DYLD_INSERT_LIBRARIES=/tmp/evil.dylib",
		"NODE_OPTIONS=--require=/tmp/evil.js",
		"PYTHONPATH=/tmp/evil",
		"PYTHONSTARTUP=/tmp/evil.py",
		"GIT_EXEC_PATH=/tmp/evil",
		"FOO=bar",
		"PATH_WITHOUT_EQUALS",
		"=C:=C:\\work",
		"PATH=/tmp/with\x00nul",
	}
	want := []string{
		"PATH=/usr/local/bin:/usr/bin",
		"HOME=/home/alice",
		"SystemRoot=C:\\Windows",
		"LANG=zh_CN.UTF-8",
		"LC_ALL=C.UTF-8",
		"USERPROFILE=C:\\Users\\Alice",
		"APPDATA=C:\\Users\\Alice\\AppData\\Roaming",
		"XDG_CONFIG_HOME=/home/alice/.config",
		"TMPDIR=/tmp",
	}
	got := SafeEnv(input)
	if got == nil {
		t.Fatal("SafeEnv returned nil")
	}
	if len(got) != len(want) {
		t.Fatalf("SafeEnv returned %d entries, want %d: %#v", len(got), len(want), got)
	}
	for i := range want {
		if got[i] != want[i] {
			t.Errorf("SafeEnv entry %d = %q, want %q", i, got[i], want[i])
		}
	}
}

func TestSecuritySafeEnvAlwaysNonNil(t *testing.T) {
	cases := [][]string{
		nil,
		{},
		{
			"CLOWDER_AGENT_TOKEN=secret",
			"HTTP_PROXY=http://user:pass@proxy.invalid",
			"LD_PRELOAD=/tmp/evil.so",
			"malformed",
			"=malformed",
		},
	}
	for i, input := range cases {
		got := SafeEnv(input)
		if got == nil {
			t.Fatalf("case %d: SafeEnv returned nil; exec.Cmd would inherit the full parent environment", i)
		}
		if len(got) != 0 {
			t.Errorf("case %d: SafeEnv returned %#v, want empty", i, got)
		}
	}
}

func TestSecuritySafeEnvCaseInsensitiveAndPreservesValue(t *testing.T) {
	input := []string{
		"path=/usr/local/bin=/opt/bin",
		"systemroot=C:\\Windows",
		"HOME=/home/a=b",
	}
	want := []string{
		"path=/usr/local/bin=/opt/bin",
		"systemroot=C:\\Windows",
		"HOME=/home/a=b",
	}
	got := SafeEnv(input)
	if len(got) != len(want) {
		t.Fatalf("SafeEnv returned %#v, want %#v", got, want)
	}
	for i := range want {
		if got[i] != want[i] {
			t.Errorf("SafeEnv entry %d = %q, want %q", i, got[i], want[i])
		}
	}
}

func TestSecurityCommandEnvFiltering(t *testing.T) {
	t.Setenv("LANG", "clowder-safe-locale")
	t.Setenv("CLOWDER_AGENT_TOKEN", "clowder-secret-value")
	t.Setenv("HTTP_PROXY", "http://user:secret@proxy.invalid")
	t.Setenv("PYTHONPATH", "/tmp/clowder-evil-path")
	t.Setenv("NODE_OPTIONS", "--require=/tmp/clowder-evil.js")
	t.Setenv("LD_PRELOAD", "/tmp/clowder-evil.so")

	exe, err := os.Executable()
	if err != nil {
		t.Fatalf("os.Executable: %v", err)
	}
	args := []string{"-test.run=^TestSecurityEnvHelperProcess$", "--", "security-env-helper"}

	t.Run("Command", func(t *testing.T) {
		runSecurityEnvHelper(t, Command(exe, args...))
	})
	t.Run("CommandContext", func(t *testing.T) {
		ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		runSecurityEnvHelper(t, CommandContext(ctx, exe, args...))
	})
}

func TestSecurityEnvHelperProcess(t *testing.T) {
	if !securityEnvHelperRequested(os.Args) {
		return
	}
	for _, entry := range os.Environ() {
		fmt.Println("ENV:" + entry)
	}
	os.Exit(0)
}

func securityEnvHelperRequested(args []string) bool {
	for _, arg := range args {
		if arg == "security-env-helper" {
			return true
		}
	}
	return false
}

func parseSecurityEnvOutput(output string) map[string]string {
	env := make(map[string]string)
	for _, line := range strings.Split(output, "\n") {
		line = strings.TrimSuffix(line, "\r")
		if !strings.HasPrefix(line, "ENV:") {
			continue
		}
		kv := strings.TrimPrefix(line, "ENV:")
		if idx := strings.IndexByte(kv, '='); idx > 0 {
			env[strings.ToUpper(kv[:idx])] = kv[idx+1:]
		}
	}
	return env
}

func runSecurityEnvHelper(t *testing.T, cmd *exec.Cmd) {
	t.Helper()
	out, err := cmd.Output()
	if err != nil {
		if ee, ok := err.(*exec.ExitError); ok {
			t.Fatalf("helper process failed: %v: %s", err, ee.Stderr)
		}
		t.Fatalf("helper process failed: %v", err)
	}
	text := string(out)
	env := parseSecurityEnvOutput(text)
	if got := env["LANG"]; got != "clowder-safe-locale" {
		t.Errorf("subprocess LANG = %q, want %q", got, "clowder-safe-locale")
	}
	for _, key := range []string{"CLOWDER_AGENT_TOKEN", "HTTP_PROXY", "PYTHONPATH", "NODE_OPTIONS", "LD_PRELOAD"} {
		if _, ok := env[key]; ok {
			t.Errorf("subprocess inherited forbidden variable %s", key)
		}
	}
	for _, leaked := range []string{
		"clowder-secret-value",
		"user:secret@proxy.invalid",
		"/tmp/clowder-evil",
	} {
		if strings.Contains(text, leaked) {
			t.Errorf("subprocess output leaked forbidden value %q", leaked)
		}
	}
}
