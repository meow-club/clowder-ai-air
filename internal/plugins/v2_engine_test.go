package plugins_test

import (
	"context"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/engine"
	"github.com/meow-club/clowder-ai-air/internal/plugins"
	"github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

// Exercise the actual prompt and archive paths, not just the hook dispatcher.
func TestV2EngineLifecycle(t *testing.T) {
	events := make(chan string, 8)
	svc := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/hooks/turn.before" {
			fmt.Fprint(w, `{"injectedMarkdown":"known-fact"}`)
			return
		}
		b, _ := io.ReadAll(r.Body)
		events <- r.URL.Path + string(b)
	}))
	defer svc.Close()
	home := t.TempDir()
	db := filepath.Join(home, "test.db")
	st, err := store.Open(db)
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()
	ctx := t.Context()
	_, err = st.CreateAgent(ctx, store.Agent{ID: "claude", Name: "claude", DisplayName: "Claude", Adapter: "mock", Aliases: []string{"claude"}, Available: true})
	if err != nil {
		t.Fatal(err)
	}
	root := t.TempDir()
	pr, err := st.EnsureProject(ctx, "workspace", root)
	if err != nil {
		t.Fatal(err)
	}
	tp, err := st.CreateTopic(ctx, store.Topic{Title: "test"}, []string{pr.ID})
	if err != nil {
		t.Fatal(err)
	}
	mock := runtime.NewMockRunner()
	runs := make(chan runtime.RunRequest, 4)
	mock.Handler = func(_ context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
		runs <- req
		emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "mock-reply"})
	}
	reg := runtime.NewDefaultRegistry()
	reg.Register("mock", mock)
	eng := engine.New(st, reg)
	eng.SetCLIEnv(svc.URL, "clowder", db)
	pm := plugins.NewManager(filepath.Join(home, "plugins"), nil)
	dir := t.TempDir()
	mf := fmt.Sprintf(`{"schemaVersion":2,"id":"test-memory","name":"Memory","mcpServers":[{"name":"memory","transport":"http","url":"%s/mcp"}],"hooks":["turn.before","turn.after","topic.sealed"]}`, svc.URL)
	if err := os.WriteFile(filepath.Join(dir, plugins.ManifestFileName), []byte(mf), 0600); err != nil {
		t.Fatal(err)
	}
	if _, err := pm.Install(ctx, plugins.InstallRequest{Source: dir}); err != nil {
		t.Fatal(err)
	}
	pm.StartExtensions(nil, "")
	defer pm.Close()
	eng.Plugins = pm
	turn := func(wantRecall bool) {
		t.Helper()
		if _, err := eng.PostUserMessage(ctx, engine.PostInput{TopicID: tp.ID, Content: "@claude hello"}); err != nil {
			t.Fatal(err)
		}
		eng.Wait()
		select {
		case req := <-runs:
			if strings.Contains(req.Prompt, "known-fact") != wantRecall || req.Env["CLOWDER_PROJECT_PATH"] != root || req.Env["CLOWDER_TOPIC_ID"] != tp.ID || req.Env["CLOWDER_AGENT_ID"] != "claude" {
				t.Fatalf("unexpected request: %q, project=%s", req.Prompt, req.Env["CLOWDER_PROJECT_PATH"])
			}
		default:
			t.Fatal("turn did not reach runner")
		}
	}
	event := func(path, fragment string) {
		t.Helper()
		select {
		case s := <-events:
			if !strings.HasPrefix(s, "/hooks/"+path) || !strings.Contains(s, fragment) || !strings.Contains(s, tp.ID) {
				t.Fatal(s)
			}
		case <-time.After(4 * time.Second):
			t.Fatal("missing " + path)
		}
	}
	turn(true)
	event("turn.after", "mock-reply")
	if _, err := pm.SetEnabled("test-memory", false); err != nil {
		t.Fatal(err)
	}
	turn(false)
	if _, err := pm.SetEnabled("test-memory", true); err != nil {
		t.Fatal(err)
	}
	if _, err := eng.ArchiveTopic(ctx, tp.ID); err != nil {
		t.Fatal(err)
	}
	event("topic.sealed", "archived")
}
