package server

import (
	"context"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"

	"github.com/meow-club/clowder-ai-air/internal/engine"
	"github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

func TestDeleteActiveTopicCleansStateDetachesChildrenAndKeepsWorkspaceFiles(t *testing.T) {
	ctx := context.Background()
	st, err := store.Open(filepath.Join(t.TempDir(), "delete-active.db"))
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	defer st.Close()

	reg := runtime.NewDefaultRegistry()
	eng := engine.New(st, reg)
	srv := New(st, eng, reg)
	defer srv.Close()
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	// Create a real workspace directory with a file that must never be touched on topic deletion.
	workspaceDir := t.TempDir()
	keepFile := filepath.Join(workspaceDir, "README.md")
	if err := os.WriteFile(keepFile, []byte("keep me"), 0o644); err != nil {
		t.Fatalf("write workspace file: %v", err)
	}
	proj, err := st.EnsureProject(ctx, "demo", workspaceDir)
	if err != nil {
		t.Fatalf("ensure project: %v", err)
	}

	parent, err := st.CreateTopic(ctx, store.Topic{Title: "活跃父话题", Status: store.TopicWorking}, []string{proj.ID})
	if err != nil {
		t.Fatalf("create parent: %v", err)
	}
	child, err := st.CreateTopic(ctx, store.Topic{
		Title:         "活跃子话题",
		SourceTopicID: parent.ID,
		SpawnDepth:    1,
		ReturnTopicID: parent.ID,
		ReturnAgentID: "claude",
	}, []string{proj.ID})
	if err != nil {
		t.Fatalf("create child: %v", err)
	}
	grandChild, err := st.CreateTopic(ctx, store.Topic{
		Title:         "活跃孙话题",
		SourceTopicID: child.ID,
		SpawnDepth:    2,
	}, []string{proj.ID})
	if err != nil {
		t.Fatalf("create grandchild: %v", err)
	}

	// Attach queued item and pending approval to the active parent topic.
	if _, _, err := st.EnqueueTopicEntry(ctx, store.QueueEntry{
		TopicID:        parent.ID,
		SourceType:     store.QueueSourceUser,
		Content:        "排队中的消息",
		PendingTargets: []string{"claude"},
		Mode:           "execute",
	}); err != nil {
		t.Fatalf("enqueue: %v", err)
	}
	if _, err := st.CreateApproval(ctx, store.Approval{
		TopicID:    parent.ID,
		Kind:       "decision",
		ActionType: "decision",
		Title:      "待拍板事项",
		Status:     "pending",
	}); err != nil {
		t.Fatalf("create approval: %v", err)
	}

	// Subscribe to global SSE events to confirm both topic_deleted and child topic_updated fire.
	subCh, unsub := eng.Broker().Subscribe(engine.GlobalTopicKey)
	defer unsub()

	req, err := http.NewRequestWithContext(ctx, http.MethodDelete, ts.URL+"/api/v1/topics/"+parent.ID, nil)
	if err != nil {
		t.Fatalf("new delete request: %v", err)
	}
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("DELETE active topic: %v", err)
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusNoContent {
		t.Fatalf("DELETE active topic status = %d, want 204", resp.StatusCode)
	}

	if _, err := st.GetTopic(ctx, parent.ID); err != store.ErrNotFound {
		t.Fatalf("expected deleted parent topic to return ErrNotFound, got %v", err)
	}

	// Pending queue and approvals must be cleaned up.
	if _, err := st.GetTopicQueueState(ctx, parent.ID); err != store.ErrNotFound {
		t.Fatalf("expected GetTopicQueueState for deleted topic to return ErrNotFound, got %v", err)
	}
	pending, err := st.ListApprovals(ctx, store.ApprovalFilter{Status: "pending", Limit: 20})
	if err != nil {
		t.Fatalf("ListApprovals: %v", err)
	}
	for _, ap := range pending {
		if ap.TopicID == parent.ID {
			t.Fatalf("expected approvals for deleted topic to cascade-delete, still found %+v", ap)
		}
	}

	// Direct child is cleanly detached as a root topic, and grandchild depth is recomputed.
	gotChild, err := st.GetTopic(ctx, child.ID)
	if err != nil {
		t.Fatalf("get child: %v", err)
	}
	if gotChild.SourceTopicID != "" || gotChild.SpawnDepth != 0 || gotChild.ReturnTopicID != "" || gotChild.ReturnAgentID != "" {
		t.Fatalf("expected child detached cleanly, got source=%q depth=%d returnTopic=%q returnAgent=%q",
			gotChild.SourceTopicID, gotChild.SpawnDepth, gotChild.ReturnTopicID, gotChild.ReturnAgentID)
	}
	gotGrand, err := st.GetTopic(ctx, grandChild.ID)
	if err != nil {
		t.Fatalf("get grandchild: %v", err)
	}
	if gotGrand.SourceTopicID != child.ID || gotGrand.SpawnDepth != 1 {
		t.Fatalf("expected grandchild under child with depth=1, got source=%q depth=%d", gotGrand.SourceTopicID, gotGrand.SpawnDepth)
	}

	// Workspace files remain intact.
	if b, err := os.ReadFile(keepFile); err != nil || string(b) != "keep me" {
		t.Fatalf("workspace file must remain intact after topic deletion: err=%v content=%q", err, string(b))
	}

	// Global broker received topic_deleted for parent and topic_updated for detached child.
	sawDeleted := false
	sawChildUpdated := false
	for i := 0; i < 8; i++ {
		select {
		case ev := <-subCh:
			if ev.Type == "topic_deleted" {
				if m, ok := ev.Data.(map[string]string); ok && m["topicId"] == parent.ID {
					sawDeleted = true
				}
			}
			if ev.Type == "topic_updated" {
				if tp, ok := ev.Data.(store.Topic); ok && tp.ID == child.ID && tp.SourceTopicID == "" {
					sawChildUpdated = true
				}
			}
		default:
		}
	}
	if !sawDeleted || !sawChildUpdated {
		t.Fatalf("expected global SSE events sawDeleted=%v sawChildUpdated=%v", sawDeleted, sawChildUpdated)
	}
}

func TestDeleteProtectedCompanionDailyTopicRejected(t *testing.T) {
	ctx := context.Background()
	st, err := store.Open(filepath.Join(t.TempDir(), "delete-companion.db"))
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	defer st.Close()

	reg := runtime.NewDefaultRegistry()
	eng := engine.New(st, reg)
	srv := New(st, eng, reg)
	defer srv.Close()
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	daily, err := st.CreateTopic(ctx, store.Topic{
		Title:       "伙伴日常",
		ExternalKey: store.CompanionTopicExternalKey,
	}, nil)
	if err != nil {
		t.Fatalf("create companion daily topic: %v", err)
	}

	req, err := http.NewRequestWithContext(ctx, http.MethodDelete, ts.URL+"/api/v1/topics/"+daily.ID, nil)
	if err != nil {
		t.Fatalf("new delete request: %v", err)
	}
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("DELETE companion topic: %v", err)
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusBadRequest {
		t.Fatalf("DELETE companion daily topic status = %d, want 400", resp.StatusCode)
	}
	if _, err := st.GetTopic(ctx, daily.ID); err != nil {
		t.Fatalf("companion daily topic must remain intact after rejected delete: %v", err)
	}
}
