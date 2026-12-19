package main

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"

	"github.com/meow-club/clowder-ai-air/internal/handoff"
	"github.com/meow-club/clowder-ai-air/internal/localserver"
	"github.com/meow-club/clowder-ai-air/internal/server"
	"github.com/meow-club/clowder-ai-air/internal/store"
	"github.com/meow-club/clowder-ai-air/internal/updater"
)

func TestResolveCLIUpdateChannel(t *testing.T) {
	dbPath := filepath.Join(t.TempDir(), "clowder.db")

	// Missing DB file defaults to stable without creating the file.
	ch, err := resolveCLIUpdateChannel("", dbPath)
	if err != nil || ch != updater.ChannelStable {
		t.Fatalf("missing db -> (%q, %v), want stable", ch, err)
	}

	// Saved beta setting is respected when --channel is omitted.
	st, err := store.Open(dbPath)
	if err != nil {
		t.Fatal(err)
	}
	if err := st.SetSetting(context.Background(), "update_channel", "beta"); err != nil {
		t.Fatal(err)
	}
	_ = st.Close()

	ch, err = resolveCLIUpdateChannel("", dbPath)
	if err != nil || ch != updater.ChannelBeta {
		t.Fatalf("saved beta -> (%q, %v), want beta", ch, err)
	}

	// Explicit --channel overrides saved setting.
	ch, err = resolveCLIUpdateChannel("stable", dbPath)
	if err != nil || ch != updater.ChannelStable {
		t.Fatalf("explicit stable override -> (%q, %v)", ch, err)
	}

	// Invalid explicit --channel fails fast.
	if _, err := resolveCLIUpdateChannel("nightly", dbPath); err == nil {
		t.Fatal("expected error for invalid --channel value")
	}
}

func TestUpdateCLIChannelCheck(t *testing.T) {
	origVer := version
	version = "v2.0.17"
	t.Cleanup(func() { version = origVer })

	gh := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/repos/test/clowder/releases/latest":
			_ = json.NewEncoder(w).Encode(updater.Release{
				TagName: "v2.0.17",
				HTMLURL: "https://github.com/test/clowder/releases/tag/v2.0.17",
			})
		case "/repos/test/clowder/releases":
			_ = json.NewEncoder(w).Encode([]updater.Release{
				{
					TagName:    "v2.1.0-beta.3",
					HTMLURL:    "https://github.com/test/clowder/releases/tag/v2.1.0-beta.3",
					Prerelease: true,
				},
				{
					TagName: "v2.0.17",
					HTMLURL: "https://github.com/test/clowder/releases/tag/v2.0.17",
				},
			})
		default:
			http.NotFound(w, r)
		}
	}))
	defer gh.Close()

	t.Setenv("CLOWDER_UPDATE_API_BASE", gh.URL)
	dbPath := filepath.Join(t.TempDir(), "clowder.db")

	var outStable bytes.Buffer
	if err := runUpdateCLI([]string{"--check", "--repo", "test/clowder", "--data", dbPath, "--channel", "stable"}, dbPath, &outStable); err != nil {
		t.Fatalf("stable check failed: %v", err)
	}
	if !strings.Contains(outStable.String(), "没有更新的发布版本") {
		t.Fatalf("expected up-to-date on stable, got %q", outStable.String())
	}

	var outBeta bytes.Buffer
	if err := runUpdateCLI([]string{"--check", "--repo", "test/clowder", "--data", dbPath, "--channel", "beta"}, dbPath, &outBeta); err != nil {
		t.Fatalf("beta check failed: %v", err)
	}
	if !strings.Contains(outBeta.String(), "v2.1.0-beta.3") || !strings.Contains(outBeta.String(), "频道：Beta") {
		t.Fatalf("expected beta update output, got %q", outBeta.String())
	}
}

func TestResolveDefaultCLIDBPathPrefersEnvOverIsolatedHome(t *testing.T) {
	realDB := filepath.Join(t.TempDir(), "real", "clowder.db")
	t.Setenv("CLOWDER_DATA_PATH", realDB)
	if got := resolveDefaultCLIDBPath(); got != realDB {
		t.Fatalf("resolveDefaultCLIDBPath() = %q, want %q", got, realDB)
	}

	t.Setenv("CLOWDER_DATA_PATH", "   ")
	if got, want := resolveDefaultCLIDBPath(), localserver.DefaultDBPath(); got != want {
		t.Fatalf("resolveDefaultCLIDBPath() fallback = %q, want %q", got, want)
	}
}

func TestMaybeRestartAfterUpdateUsesCLOWDERAPIURLForHotHandover(t *testing.T) {
	if !handoff.Supported() {
		t.Skip("hot handover is Unix-only")
	}
	var gotReq server.HandoverRequest
	handoverCalled := false
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/api/v1/health":
			_ = json.NewEncoder(w).Encode(map[string]any{"status": "ok", "version": "v2.0.27"})
		case "/api/v1/local/handover":
			handoverCalled = true
			_ = json.NewDecoder(r.Body).Decode(&gotReq)
			_ = json.NewEncoder(w).Encode(server.HandoverResult{
				Status:          "ok",
				Addr:            r.Host,
				OldPID:          101,
				NewPID:          202,
				OldVersion:      "v2.0.27",
				NewVersion:      "v2.0.28",
				DesktopEmbedded: true,
				DrainingTopics:  []string{"topic-1"},
			})
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	t.Setenv("CLOWDER_API_URL", srv.URL)
	// Point dataPath at an empty temp dir with no server.json (simulating isolated HOME).
	emptyDB := filepath.Join(t.TempDir(), "clowder.db")

	var out bytes.Buffer
	if err := maybeRestartAfterUpdate("/tmp/clowder-new", emptyDB, false, "v2.0.28", false, nil, false, &out); err != nil {
		t.Fatalf("maybeRestartAfterUpdate: %v", err)
	}
	if !handoverCalled {
		t.Fatalf("expected hot handover via CLOWDER_API_URL, output=%q", out.String())
	}
	if gotReq.ExePath != "/tmp/clowder-new" || gotReq.Reason != "clowder update" {
		t.Fatalf("unexpected handover request: %+v", gotReq)
	}
	if !strings.Contains(out.String(), "热重启完成") || !strings.Contains(out.String(), "后台静默排空 1 个活跃话题") {
		t.Fatalf("unexpected handover summary: %q", out.String())
	}
}

func TestRunRestartCLIUsesCLOWDERAPIURLForHotHandover(t *testing.T) {
	if !handoff.Supported() {
		t.Skip("hot handover is Unix-only")
	}
	handoverCalled := false
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/api/v1/health":
			_ = json.NewEncoder(w).Encode(map[string]any{"status": "ok", "version": "v2.0.27"})
		case "/api/v1/local/handover":
			handoverCalled = true
			_ = json.NewEncoder(w).Encode(server.HandoverResult{
				Status:     "ok",
				Addr:       r.Host,
				OldPID:     101,
				NewPID:     202,
				OldVersion: "v2.0.27",
				NewVersion: "v2.0.28",
			})
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	t.Setenv("CLOWDER_API_URL", srv.URL)
	emptyDB := filepath.Join(t.TempDir(), "clowder.db")

	var out bytes.Buffer
	if err := runRestartCLI(nil, emptyDB, &out); err != nil {
		t.Fatalf("runRestartCLI: %v", err)
	}
	if !handoverCalled {
		t.Fatalf("expected runRestartCLI to trigger hot handover via CLOWDER_API_URL, output=%q", out.String())
	}
	if !strings.Contains(out.String(), "热重启完成") {
		t.Fatalf("unexpected restart output: %q", out.String())
	}
}
