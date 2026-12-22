package runtime

import (
	"context"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"
)

func TestAgyUpdateEnv(t *testing.T) {
	const want = "AGY_CLI_DISABLE_AUTO_UPDATE=true"
	t.Setenv(AgyDisableAutoUpdateEnv, "1")
	t.Setenv("AGY_TEST_KEEP", "yes")
	got := WithAgyAutoUpdateDisabled(nil)
	if !slices.Contains(got, want) || !slices.Contains(got, "AGY_TEST_KEEP=yes") {
		t.Fatal("missing inherited environment or override")
	}
	keep := []string{"PATH=x", "HOME=h", "USERPROFILE=p", "HTTPS_PROXY=x", "AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1"}
	env := append(slices.Clone(keep), want, "agy_cli_disable_auto_update=1", "AGY_CLI_DISABLE_AUTO_UPDATE=false", "Agy_CLI_DISABLE_AUTO_UPDATE=")
	before := slices.Clone(env)
	if !slices.Equal(WithAgyAutoUpdateDisabled(env), append(keep, want)) || !slices.Equal(before, env) {
		t.Fatal("incorrect merge or mutated input")
	}
	for _, bin := range []string{"agy", "/usr/bin/AGY.EXE", "C:\\bin\\agy.Cmd", "agy.bat"} {
		if !slices.Equal(WithAgyAutoUpdateDisabledIfAgy(bin, []string{}), []string{want}) {
			t.Error(bin)
		}
	}
	for _, bin := range []string{"claude", "codex", "myagy"} {
		if WithAgyAutoUpdateDisabledIfAgy(bin, nil) != nil || !slices.Equal(WithAgyAutoUpdateDisabledIfAgy(bin, env), before) {
			t.Error(bin)
		}
	}
}

func TestAgyChildEnvironment(t *testing.T) {
	dir := t.TempDir()
	exe, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	agy := filepath.Join(dir, "agy.exe")
	data, err := os.ReadFile(exe)
	if err != nil {
		t.Fatal(err)
	}
	if err = os.WriteFile(agy, data, 0700); err != nil {
		t.Fatal(err)
	}
	file := filepath.Join(dir, "record")
	t.Setenv("GO_PARITY_HELPER", "agy-env")
	t.Setenv("PARITY_FILE", file)
	t.Setenv(AgyDisableAutoUpdateEnv, "1")
	t.Setenv(AntigravityGeminiDirEnv, "")
	ctx, cancel := context.WithTimeout(t.Context(), 30*time.Second)
	defer cancel()
	check := func(want string) {
		t.Helper()
		raw, err := os.ReadFile(file)
		if err != nil || strings.TrimSpace(string(raw)) != want {
			t.Fatalf("got %q, want %q (%v)", raw, want, err)
		}
		if err := os.Remove(file); err != nil {
			t.Fatal(err)
		}
	}
	checkAntigravityAuth(ctx, agy)
	if _, err := os.Stat(file); err == nil {
		raw, _ := os.ReadFile(file)
		t.Fatalf("checkAntigravityAuth must not spawn agy login --status in background probes, got %q", raw)
	}
	probeBinaryVersion(ctx, agy)
	check("true --version")
	probeAntigravityModels(ctx, agy)
	check("true acp\ntrue models")
	for bin, want := range map[string]string{agy: "true", exe: "1"} {
		p, err := startManagedProcessWithStderr(ctx, bin, []string{"managed"}, dir, nil, nil, nil)
		if err != nil {
			t.Fatal(err)
		}
		if err = p.waitAndFinish(); err != nil {
			t.Fatal(err)
		}
		check(want + " managed")
	}
	for _, bound := range []bool{false, true} {
		req := RunRequest{Cwd: dir, Prompt: "test"}
		want := "true acp --dangerously-skip-permissions"
		if bound {
			req.Env = map[string]string{AntigravityGeminiDirEnv: dir, "agy_cli_disable_auto_update": "false"}
			want += " --gemini-dir " + dir + " --app-data-dir antigravity-cli"
		}
		h, _ := (&AntigravityRunner{Binary: exe}).Run(ctx, req)
		if h != nil {
			for range h.Events() {
			}
		}
		check(want)
		if bound && req.Env[AntigravityGeminiDirEnv] != dir {
			t.Fatal("caller environment mutated")
		}
		mgr := NewLoginManager(nil)
		mgr.resolveSpecForTest = func(id string) (AdapterSpec, string, bool) {
			return AdapterSpec{ID: id, Auth: &AuthSpec{Methods: []AuthMethodSpec{{ID: "oauth", Args: []string{"login"}}}}}, exe, true
		}
		var opts LoginStartOptions
		if bound {
			opts.Prepare = func() (map[string]string, []string, error) {
				return map[string]string{"HOME": dir, AgyDisableAutoUpdateEnv: "false"}, nil, nil
			}
		}
		snap, err := mgr.StartWithOptions("antigravity", "", opts)
		if err != nil {
			t.Fatal(err)
		}
		mgr.mu.Lock()
		done := mgr.flows[snap.FlowID].done
		mgr.mu.Unlock()
		select {
		case <-done:
		case <-ctx.Done():
			t.Fatal(ctx.Err())
		}
		check("true login")
	}
}
