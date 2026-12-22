package runtime

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
)

func TestVersionHelpersAndMinVersionFloor(t *testing.T) {
	t.Parallel()

	if !VersionBelow("v2.1.40", "2.1.41") {
		t.Fatal("expected v2.1.40 < 2.1.41")
	}
	if VersionBelow("v2.1.41", "2.1.41") {
		t.Fatal("expected v2.1.41 not below 2.1.41")
	}
	if VersionBelow("", "2.1.41") || VersionBelow("2.1.0", "") {
		t.Fatal("empty version or minVersion must never be treated as outdated")
	}
	for _, sp := range BuiltinSpecs() {
		if sp.MinVersion != "" && ParseVersion(sp.MinVersion) == "" {
			t.Errorf("spec %q has invalid MinVersion %q", sp.ID, sp.MinVersion)
		}
	}
}

func TestIsProtocolIncompatibleError(t *testing.T) {
	t.Parallel()

	positives := []string{
		`error: unknown command "app-server"`,
		`unknown option '--input-format'`,
		`error: unexpected argument '--stdio' found`,
		`unknown command acp`,
	}
	for _, msg := range positives {
		if !IsProtocolIncompatibleError(msg) {
			t.Errorf("expected protocol incompatible for %q", msg)
		}
	}
	negatives := []string{
		"context deadline exceeded",
		"dial tcp: i/o timeout",
		"401 Unauthorized",
		"invalid api key",
		"network unreachable",
		`initialize: {"error":{"code":-32601,"message":"Method not found"}}`,
		`{"error":{"code":-32601,"message":"Method not found"}}`,
		"rpc error -32601: unknown optional notification",
		"",
	}
	for _, msg := range negatives {
		if IsProtocolIncompatibleError(msg) {
			t.Errorf("must NOT classify %q as protocol incompatible", msg)
		}
	}
	if !IsCoreRPCMethodNotFound(`rpc error -32601: Method not found`) {
		t.Fatal("expected IsCoreRPCMethodNotFound to match -32601")
	}
	if IsCoreRPCMethodNotFound("dial tcp: i/o timeout") {
		t.Fatal("expected IsCoreRPCMethodNotFound to reject timeout error")
	}
}

func TestAuthOutputNegativeBeforePositive(t *testing.T) {
	t.Parallel()

	if st := parseAntigravityAuthOutput("Not signed in", true); st.State != AuthStateLoggedOut {
		t.Fatalf("expected agy Not signed in -> logged_out, got %+v", st)
	}
	if st := parseAntigravityAuthOutput("Signed in as alice@example.com", true); st.State != AuthStateLoggedIn || st.Account != "alice@example.com" {
		t.Fatalf("expected agy Signed in -> logged_in, got %+v", st)
	}
}

func TestCheckCodexAuthLocalFirst(t *testing.T) {
	t.Setenv("OPENAI_API_KEY", "")
	codexHome := t.TempDir()
	t.Setenv("CODEX_HOME", codexHome)

	// Missing auth.json / config.toml -> logged_out without spawning any binary.
	if st := checkCodexAuth(context.Background(), "/nonexistent/codex"); st.State != AuthStateLoggedOut {
		t.Fatalf("expected logged_out when no local credentials exist, got %+v", st)
	}

	// Explicit keyring credential store mode -> unknown (never falsely mark logged_out).
	cfgPath := filepath.Join(codexHome, "config.toml")
	if err := os.WriteFile(cfgPath, []byte(`cli_auth_credentials_store = "keyring"`+"\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if st := checkCodexAuth(context.Background(), "/nonexistent/codex"); st.State != AuthStateUnknown {
		t.Fatalf("expected unknown for keyring mode, got %+v", st)
	}
	_ = os.Remove(cfgPath)

	// Corrupt auth.json -> unknown (fail-safe).
	authPath := filepath.Join(codexHome, "auth.json")
	if err := os.WriteFile(authPath, []byte("{bad-json"), 0o600); err != nil {
		t.Fatal(err)
	}
	if st := checkCodexAuth(context.Background(), "/nonexistent/codex"); st.State != AuthStateUnknown {
		t.Fatalf("expected unknown for corrupt auth.json, got %+v", st)
	}

	// Valid tokens.access_token -> logged_in.
	if err := os.WriteFile(authPath, []byte(`{"tokens":{"access_token":"tok-123"}}`), 0o600); err != nil {
		t.Fatal(err)
	}
	if st := checkCodexAuth(context.Background(), "/nonexistent/codex"); st.State != AuthStateLoggedIn {
		t.Fatalf("expected logged_in for tokens.access_token, got %+v", st)
	}
}

func TestNonInteractiveProbeEnvReusesNoopShim(t *testing.T) {
	env1 := NonInteractiveProbeEnv()
	env2 := NonInteractiveProbeEnv()
	find := func(env []string, key string) string {
		for _, kv := range env {
			k, v, ok := strings.Cut(kv, "=")
			if ok && strings.EqualFold(k, key) {
				return v
			}
		}
		return ""
	}
	b1, b2 := find(env1, "BROWSER"), find(env2, "BROWSER")
	if b1 == "" || b1 != b2 {
		t.Fatalf("expected stable reused noop BROWSER shim, got %q and %q", b1, b2)
	}
	if find(env1, "NO_BROWSER") != "1" {
		t.Fatalf("expected NO_BROWSER=1 in probe env")
	}
	if !strings.Contains(strings.ToLower(b1), "clowder-noop-browser") {
		t.Fatalf("expected noop browser shim path, got %q", b1)
	}
}

func TestProbeSingleLocalHarnessShortCircuitsOutdated(t *testing.T) {
	dir := t.TempDir()
	fakeBin := filepath.Join(dir, "fake-cli")
	if err := os.WriteFile(fakeBin, []byte("#!/bin/sh\nnode \"$0/../node_modules/@example/old-cli/index.js\"\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	pkgDir := filepath.Join(dir, "node_modules", "@example", "old-cli")
	if err := os.MkdirAll(pkgDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(pkgDir, "package.json"), []byte(`{"version":"0.1.0"}`), 0o644); err != nil {
		t.Fatal(err)
	}
	// An unrelated custom binary in the same directory MUST NOT misread @example/old-cli/package.json.
	unrelatedBin := filepath.Join(dir, "custom-cli")
	if err := os.WriteFile(unrelatedBin, []byte("unrelated custom binary"), 0o755); err != nil {
		t.Fatal(err)
	}
	if got := NPMPackageVersion(unrelatedBin, []string{"@example/old-cli"}); got != "" {
		t.Fatalf("expected unrelated binary to NOT match neighbor package.json, got %q", got)
	}

	var probeCalls, authCalls atomic.Int32
	sp := AdapterSpec{
		ID:          "fake",
		Label:       "Fake",
		Binary:      "fake",
		MinVersion:  "1.0.0",
		NPMPackages: []string{"@example/old-cli"},
		ResolveBinary: func() (string, bool) {
			return fakeBin, true
		},
		ProbeModels: func(_ context.Context, _ string) (probedModelsResult, bool) {
			probeCalls.Add(1)
			return probedModelsResult{}, false
		},
		Auth: &AuthSpec{
			CheckAuth: func(_ context.Context, _ string) AuthStatus {
				authCalls.Add(1)
				return AuthStatus{State: AuthStateLoggedIn}
			},
		},
	}

	var dst DetectedHarness
	probeSingleLocalHarness(context.Background(), sp, &dst)
	if dst.CompatStatus != CompatStatusOutdated {
		t.Fatalf("expected CompatStatusOutdated, got %q (%q)", dst.CompatStatus, dst.CompatReason)
	}
	if probeCalls.Load() != 0 || authCalls.Load() != 0 {
		t.Fatalf("expected Stage 1 short-circuit (0 probe, 0 auth calls), got probe=%d auth=%d", probeCalls.Load(), authCalls.Load())
	}
}
