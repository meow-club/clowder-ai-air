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

func TestAskAndScheduleProposeCLI(t *testing.T) {
	dbPath := filepath.Join(t.TempDir(), "cli-approvals.db")
	st, err := store.Open(dbPath)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = st.Close() })

	ctx := context.Background()
	if _, err := st.CreateAgent(ctx, store.Agent{
		ID:          "mock-cli",
		Name:        "mock-cli",
		DisplayName: "斑斑",
		Adapter:     "mock",
		Model:       "mock-v1",
		Available:   true,
	}); err != nil {
		t.Fatal(err)
	}
	tp, err := st.CreateTopic(ctx, store.Topic{Title: "CLI 审批测试"}, nil)
	if err != nil {
		t.Fatal(err)
	}

	reg := runtime.NewDefaultRegistry()
	eng := engine.New(st, reg)
	srv := server.New(st, eng, reg)
	t.Cleanup(func() { srv.Close() })
	ts := httptest.NewServer(testOwnerHandler(t, srv))
	t.Cleanup(ts.Close)

	// 1. clowder ask --option ... --json
	var askOut bytes.Buffer
	err = runAskCLI([]string{
		"--api", ts.URL,
		"--topic", tp.ID,
		"--from", "mock-cli",
		"--option", "方案A（推荐）::稳健快速",
		"--option", "方案B",
		"--json",
		"采用哪种架构？",
	}, dbPath, &askOut)
	if err != nil {
		t.Fatalf("runAskCLI failed: %v", err)
	}
	var askRes store.Approval
	if err := json.Unmarshal(askOut.Bytes(), &askRes); err != nil {
		t.Fatalf("decode ask JSON: %v (%s)", err, askOut.String())
	}
	if askRes.Kind != store.ApprovalKindDecision || len(askRes.Options) != 2 || !askRes.Options[0].Recommended {
		t.Fatalf("unexpected ask approval: %+v", askRes)
	}

	// 2. clowder schedule propose --json
	var schedOut bytes.Buffer
	err = runScheduleCLI([]string{
		"propose",
		"--api", ts.URL,
		"--topic", tp.ID,
		"--from", "mock-cli",
		"--name", "每日早报",
		"--cron", "30 8 * * 1-5",
		"--prompt", "拉取早报",
		"--json",
	}, dbPath, &schedOut)
	if err != nil {
		t.Fatalf("runScheduleCLI propose failed: %v", err)
	}
	var schedProp store.Approval
	if err := json.Unmarshal(schedOut.Bytes(), &schedProp); err != nil {
		t.Fatalf("decode schedule propose JSON: %v", err)
	}
	if schedProp.ActionType != "schedule.create" || schedProp.Status != store.ApprovalPending {
		t.Fatalf("unexpected schedule proposal: %+v", schedProp)
	}

	// 3. clowder approve list -> shows both pending proposals.
	var listOut bytes.Buffer
	if err := runApproveCLI([]string{"list", "--api", ts.URL, "--status", "pending"}, dbPath, &listOut); err != nil {
		t.Fatalf("runApproveCLI list failed: %v", err)
	}
	if !strings.Contains(listOut.String(), askRes.ID) || !strings.Contains(listOut.String(), schedProp.ID) {
		t.Fatalf("expected both approvals in list output, got:\n%s", listOut.String())
	}

	// 4. clowder approve resolve <schedProp.ID> --approve -> executes schedule creation.
	var resOut bytes.Buffer
	if err := runApproveCLI([]string{"resolve", schedProp.ID, "--api", ts.URL, "--approve"}, dbPath, &resOut); err != nil {
		t.Fatalf("runApproveCLI resolve failed: %v", err)
	}
	list, err := st.ListSchedules(ctx)
	if err != nil || len(list) != 1 || list[0].Name != "每日早报" {
		t.Fatalf("expected schedule created after CLI approve, got %+v (err=%v)", list, err)
	}
}
