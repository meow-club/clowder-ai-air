package main

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"

	"github.com/meow-club/clowder-ai-air/internal/companion"
	"github.com/meow-club/clowder-ai-air/internal/engine"
	"github.com/meow-club/clowder-ai-air/internal/library"
	"github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/server"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

func TestCompanionLoopCLIAddUpdateTopicAndList(t *testing.T) {
	tmp := t.TempDir()
	st, err := store.Open(filepath.Join(tmp, "clowder.db"))
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	defer st.Close()

	ctx := context.Background()
	if _, err := st.CreateAgent(ctx, store.Agent{
		ID: "antigravity", Name: "banban", DisplayName: "斑斑", Adapter: "mock", Available: true,
	}); err != nil {
		t.Fatal(err)
	}
	srcTopic, err := st.CreateTopic(ctx, store.Topic{Title: "修复 Issue #71", Status: store.TopicIdle}, nil)
	if err != nil {
		t.Fatal(err)
	}

	reg := runtime.NewDefaultRegistry()
	eng := engine.New(st, reg)
	srv := server.New(st, eng, reg)
	defer srv.Close()
	lib := library.NewManager(filepath.Join(tmp, "library"), library.Options{HomeDir: filepath.Join(tmp, "home"), DisablePATH: true})
	srv.SetLibraryManager(lib)
	srv.SetCompanionManager(companion.NewManager(filepath.Join(tmp, "companion"), st, eng, reg))

	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()
	t.Setenv("CLOWDER_API_URL", ts.URL)

	// 1. loop add with --topic binds sourceTopicId and resolves sourceTopicTitle.
	var out bytes.Buffer
	if err := runCompanionCLI([]string{
		"loop", "add", "跟进 Issue #71 修复",
		"--due", "2d",
		"--desc", "待提 PR",
		"--topic", srcTopic.ID,
		"--json",
	}, "", &out); err != nil {
		t.Fatalf("loop add failed: %v", err)
	}
	var added companion.OpenLoop
	if err := json.Unmarshal(out.Bytes(), &added); err != nil {
		t.Fatalf("decode loop add: %v (raw: %s)", err, out.String())
	}
	if added.SourceTopicID != srcTopic.ID || added.SourceTopicTitle != "修复 Issue #71" {
		t.Fatalf("expected source topic bound & titled, got %+v", added)
	}

	// 2. loop update refreshes title/desc/due/when while preserving sourceTopicId.
	out.Reset()
	if err := runCompanionCLI([]string{
		"loop", "update", added.ID,
		"--title", "跟进 Issue #71 合入",
		"--desc", "已提 PR，等待 CI",
		"--due", "3d",
		"--when", "下周复查",
		"--json",
	}, "", &out); err != nil {
		t.Fatalf("loop update failed: %v", err)
	}
	var updated companion.OpenLoop
	if err := json.Unmarshal(out.Bytes(), &updated); err != nil {
		t.Fatalf("decode loop update: %v (raw: %s)", err, out.String())
	}
	if updated.Title != "跟进 Issue #71 合入" || updated.Desc != "已提 PR，等待 CI" || updated.WhenLabel != "下周复查" {
		t.Fatalf("unexpected updated loop: %+v", updated)
	}
	if updated.SourceTopicID != srcTopic.ID || updated.SourceTopicTitle != "修复 Issue #71" {
		t.Fatalf("expected source topic preserved on update, got %+v", updated)
	}

	// 3. companion list renders source topic info.
	out.Reset()
	if err := runCompanionCLI([]string{"list"}, "", &out); err != nil {
		t.Fatalf("companion list failed: %v", err)
	}
	if !strings.Contains(out.String(), "修复 Issue #71") || !strings.Contains(out.String(), srcTopic.ID) {
		t.Fatalf("expected companion list to include source topic, got:\n%s", out.String())
	}

	// 4. loop update --topic "" clears binding cleanly.
	out.Reset()
	if err := runCompanionCLI([]string{"loop", "update", added.ID, "--topic", "", "--json"}, "", &out); err != nil {
		t.Fatalf("loop update clear topic failed: %v", err)
	}
	var cleared companion.OpenLoop
	if err := json.Unmarshal(out.Bytes(), &cleared); err != nil {
		t.Fatalf("decode cleared loop: %v", err)
	}
	if cleared.SourceTopicID != "" || cleared.SourceTopicTitle != "" {
		t.Fatalf("expected source topic cleared, got %+v", cleared)
	}

	// 5. Validation errors: no fields, empty --title, empty --due.
	for _, badArgs := range [][]string{
		{"loop", "update", added.ID},
		{"loop", "update", added.ID, "--title", "   "},
		{"loop", "update", added.ID, "--due", ""},
	} {
		out.Reset()
		if err := runCompanionCLI(badArgs, "", &out); err == nil {
			t.Errorf("expected error for args %v, got nil", badArgs)
		}
	}
}

func TestCompanionSayCLIDoubleDashPreservesDashContent(t *testing.T) {
	for _, tc := range []struct {
		name string
		args func(apiURL string) []string
		want string
	}{
		{"double dash bullet", func(u string) []string { return []string{"say", "--api", u, "--json", "--", "- say bullet"} }, "- say bullet"},
		{"double dash short flag", func(u string) []string { return []string{"say", "--api", u, "--json", "--", "-x"} }, "-x"},
		{"double dash help", func(u string) []string { return []string{"say", "--api", u, "--json", "--", "--help"} }, "--help"},
		{"markdown bullet without double dash", func(u string) []string { return []string{"say", "--api", u, "--json", "- 直接说列表"} }, "- 直接说列表"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			tmp := t.TempDir()
			st, err := store.Open(filepath.Join(tmp, "clowder.db"))
			if err != nil {
				t.Fatalf("open store: %v", err)
			}
			defer st.Close()

			ctx := context.Background()
			if _, err := st.CreateAgent(ctx, store.Agent{
				ID: "antigravity", Name: "banban", DisplayName: "斑斑", Adapter: "mock", Available: true,
			}); err != nil {
				t.Fatal(err)
			}

			reg := runtime.NewDefaultRegistry()
			eng := engine.New(st, reg)
			srv := server.New(st, eng, reg)
			defer srv.Close()
			srv.SetCompanionManager(companion.NewManager(filepath.Join(tmp, "companion"), st, eng, reg))

			ts := httptest.NewServer(srv.Handler())
			defer ts.Close()

			var out bytes.Buffer
			if err := runCompanionCLI(tc.args(ts.URL), "", &out); err != nil {
				t.Fatalf("runCompanionCLI failed: %v\nout=%s", err, out.String())
			}
			var res companion.SayResult
			if err := json.Unmarshal(out.Bytes(), &res); err != nil {
				t.Fatalf("decode companion say json: %v (raw: %s)", err, out.String())
			}
			if res.Gated || res.TopicID == "" || res.MessageID == "" {
				t.Fatalf("unexpected companion say result: %+v", res)
			}
			msgs, err := st.ListMessages(ctx, res.TopicID, 0)
			if err != nil || len(msgs) == 0 {
				t.Fatalf("list companion messages: %v (len=%d)", err, len(msgs))
			}
			last := msgs[len(msgs)-1]
			if last.Content != tc.want {
				t.Fatalf("companion say content = %q, want %q", last.Content, tc.want)
			}
		})
	}

	var badOut bytes.Buffer
	if err := runCompanionCLI([]string{"say", "--api", "http://127.0.0.1:1", "--typo", "hi"}, "", &badOut); err == nil {
		t.Fatalf("expected error for unknown flag --typo in companion say")
	}
}
