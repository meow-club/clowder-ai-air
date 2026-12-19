package server

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"testing"

	"github.com/meow-club/clowder-ai-air/internal/engine"
	"github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

func TestTopicUnreadEndpoint(t *testing.T) {
	st, err := store.Open(filepath.Join(t.TempDir(), "unread.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()

	reg := runtime.NewDefaultRegistry()
	eng := engine.New(st, reg)
	srv := New(st, eng, reg)
	defer srv.Close()
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	ctx := context.Background()
	tp, err := st.CreateTopic(ctx, store.Topic{Title: "测试未读接口"}, nil)
	if err != nil {
		t.Fatal(err)
	}

	// Mark unread via POST /api/v1/topics/{id}/unread
	resp, err := http.Post(ts.URL+"/api/v1/topics/"+tp.ID+"/unread", "application/json", nil)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 OK, got %d", resp.StatusCode)
	}
	var updated store.Topic
	if err := json.NewDecoder(resp.Body).Decode(&updated); err != nil {
		t.Fatal(err)
	}
	if updated.UnreadCount != 1 {
		t.Fatalf("expected unreadCount=1, got %d", updated.UnreadCount)
	}

	// Mark read clears unread back to 0
	respRead, err := http.Post(ts.URL+"/api/v1/topics/"+tp.ID+"/read", "application/json", nil)
	if err != nil {
		t.Fatal(err)
	}
	defer respRead.Body.Close()
	if respRead.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 OK on read, got %d", respRead.StatusCode)
	}
	var cleared store.Topic
	if err := json.NewDecoder(respRead.Body).Decode(&cleared); err != nil {
		t.Fatal(err)
	}
	if cleared.UnreadCount != 0 {
		t.Fatalf("expected unreadCount=0 after read, got %d", cleared.UnreadCount)
	}

	// Missing topic returns 404
	resp404, err := http.Post(ts.URL+"/api/v1/topics/nonexistent-id/unread", "application/json", nil)
	if err != nil {
		t.Fatal(err)
	}
	defer resp404.Body.Close()
	if resp404.StatusCode != http.StatusNotFound {
		t.Fatalf("expected 404 for unknown topic, got %d", resp404.StatusCode)
	}
}
