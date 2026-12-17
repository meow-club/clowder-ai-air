package main

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"

	"github.com/meow-club/clowder-ai-air/internal/engine"
	"github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/server"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

func TestPeerCLIListPeekSend(t *testing.T) {
	st, err := store.Open(filepath.Join(t.TempDir(), "peer-cli.db"))
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	defer st.Close()

	ctx := context.Background()
	for _, a := range []store.Agent{
		{ID: "claude", Name: "Claude", DisplayName: "Claude", Adapter: "mock", Available: true},
		{ID: "codex", Name: "Codex", DisplayName: "Codex", Adapter: "mock", Available: true},
	} {
		if _, err := st.CreateAgent(ctx, a); err != nil {
			t.Fatal(err)
		}
	}

	reg := runtime.NewDefaultRegistry()
	reg.Register("mock", &runtime.MockRunner{
		Handler: func(_ context.Context, _ runtime.RunRequest, emit func(runtime.Event)) {
			emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "收到，已处理"})
		},
	})
	eng := engine.New(st, reg)
	srv := server.New(st, eng, reg)
	defer srv.Close()

	ts := httptest.NewServer(testOwnerHandler(t, srv))
	defer ts.Close()
	eng.SetCLIEnv(ts.URL, "clowder", "")

	proj, _ := st.EnsureProject(ctx, "clowder-ai", t.TempDir())
	topicA, _ := st.CreateTopic(ctx, store.Topic{Title: "话题A"}, []string{proj.ID})
	topicB, _ := st.CreateTopic(ctx, store.Topic{Title: "话题B"}, []string{proj.ID})
	_, _ = st.CreateMessage(ctx, store.Message{TopicID: topicB.ID, SenderType: store.SenderUser, Content: "请帮忙检查登录模块"})

	t.Setenv("CLOWDER_API_URL", ts.URL)
	t.Setenv("CLOWDER_TOPIC_ID", topicA.ID)
	t.Setenv("CLOWDER_AGENT_ID", "claude")

	// 1. peer list (human-readable + JSON)
	var listOut bytes.Buffer
	if err := runPeerCLI([]string{"list", "--same-project"}, "", nil, &listOut); err != nil {
		t.Fatalf("peer list failed: %v", err)
	}
	if !strings.Contains(listOut.String(), topicB.ID) || !strings.Contains(listOut.String(), "话题B") {
		t.Fatalf("unexpected peer list output:\n%s", listOut.String())
	}

	var listJSON bytes.Buffer
	if err := runPeerCLI([]string{"list", "--json"}, "", nil, &listJSON); err != nil {
		t.Fatalf("peer list --json failed: %v", err)
	}
	var parsedList struct {
		Topics []engine.PeerTopicSummary `json:"topics"`
	}
	if err := json.Unmarshal(listJSON.Bytes(), &parsedList); err != nil || len(parsedList.Topics) != 1 {
		t.Fatalf("unexpected peer list json: %s (err=%v)", listJSON.String(), err)
	}

	// 2. peer peek (flag placed after positional topicId)
	var peekOut bytes.Buffer
	if err := runPeerCLI([]string{"peek", topicB.ID, "--limit", "5"}, "", nil, &peekOut); err != nil {
		t.Fatalf("peer peek failed: %v", err)
	}
	if !strings.Contains(peekOut.String(), "话题B") || !strings.Contains(peekOut.String(), "登录模块") {
		t.Fatalf("unexpected peer peek output:\n%s", peekOut.String())
	}

	// 3. peer send cross-topic (flag placed after <toAgent>)
	var sendOut bytes.Buffer
	if err := runPeerCLI([]string{"send", "codex", "--topic", topicB.ID, "跨话题同步一下接口"}, "", nil, &sendOut); err != nil {
		t.Fatalf("peer send cross-topic failed: %v", err)
	}
	if !strings.Contains(sendOut.String(), topicB.ID) || !strings.Contains(sendOut.String(), "@codex") {
		t.Fatalf("unexpected peer send output:\n%s", sendOut.String())
	}
	eng.Wait()

	msgsA, _ := st.ListMessages(ctx, topicA.ID, 0)
	if len(msgsA) != 2 || msgsA[0].PeerTopicID != topicB.ID || msgsA[1].PeerDirection != store.PeerDirIn {
		t.Fatalf("expected outbound + mirrored inbound DM in Topic A, got %+v", msgsA)
	}

	// 4. Error handling for unknown topic / empty message
	var errOut bytes.Buffer
	if err := runPeerCLI([]string{"peek", "nonexistent-id"}, "", nil, &errOut); err == nil {
		t.Fatal("expected peer peek on missing topic to fail")
	}
	if err := runPeerCLI([]string{"send", "codex", "   "}, "", strings.NewReader(""), &errOut); err == nil {
		t.Fatal("expected peer send with blank message to fail")
	}
}
