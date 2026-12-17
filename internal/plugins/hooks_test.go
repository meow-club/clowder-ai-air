package plugins

import (
	"context"

	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

type sampleEvent struct {
	TopicID string `json:"topicId"`
	AgentID string `json:"agentId,omitempty"`
	Kind    string `json:"kind,omitempty"`
}

func waitPluginHooks(t *testing.T, timeout time.Duration, cond func() bool) {
	t.Helper()
	deadline := time.Now().Add(timeout)
	for time.Now().Before(deadline) {
		if cond() {
			return
		}
		time.Sleep(5 * time.Millisecond)
	}
	t.Fatal("condition not met before timeout")
}

func TestPluginHooksBeforeBadResponses(t *testing.T) {
	cases := []struct {
		name    string
		handler http.HandlerFunc
	}{
		{
			name: "non2xx",
			handler: func(w http.ResponseWriter, r *http.Request) {
				w.WriteHeader(http.StatusInternalServerError)
				_, _ = io.WriteString(w, `{"injectedMarkdown":"ignored"}`)
			},
		},
		{
			name: "invalidJSON",
			handler: func(w http.ResponseWriter, r *http.Request) {
				_, _ = io.WriteString(w, `{"injectedMarkdown":`)
			},
		},
		{
			name: "oversized",
			handler: func(w http.ResponseWriter, r *http.Request) {
				w.Header().Set("Content-Type", "application/json")
				_, _ = io.WriteString(w, `{"injectedMarkdown":"`+strings.Repeat("x", 16<<10)+`"}`)
			},
		},
		{
			name: "empty204",
			handler: func(w http.ResponseWriter, r *http.Request) {
				w.WriteHeader(http.StatusNoContent)
			},
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			srv := httptest.NewServer(tc.handler)
			defer srv.Close()
			parent, cancel := context.WithCancel(context.Background())
			defer cancel()
			h := newHooks(parent, srv.URL, []string{"turn.before"})
			if got := h.before(context.Background(), sampleEvent{TopicID: "bad"}); got != "" {
				t.Fatalf("before() = %q, want empty", got)
			}
		})
	}
}

func TestPluginHooksNoRedirect(t *testing.T) {
	var targetHits atomic.Int32
	target := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		targetHits.Add(1)
		_, _ = io.WriteString(w, `{"injectedMarkdown":"redirected"}`)
	}))
	defer target.Close()

	var sourceHits atomic.Int32
	source := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		sourceHits.Add(1)
		w.Header().Set("Location", target.URL+"/target")
		w.WriteHeader(http.StatusFound)
	}))
	defer source.Close()

	parent, cancel := context.WithCancel(context.Background())
	defer cancel()
	h := newHooks(parent, source.URL, []string{"turn.before", "turn.after"})
	if got := h.before(context.Background(), sampleEvent{TopicID: "t"}); got != "" {
		t.Fatalf("before() = %q, want empty for redirect", got)
	}
	if got := targetHits.Load(); got != 0 {
		t.Fatalf("redirect target hits after before = %d, want 0", got)
	}
	if got := sourceHits.Load(); got != 1 {
		t.Fatalf("redirect source hits after before = %d, want 1", got)
	}

	h.enqueue("turn.after", sampleEvent{TopicID: "t"})
	waitPluginHooks(t, 2*time.Second, func() bool { return sourceHits.Load() >= 3 })
	if got := targetHits.Load(); got != 0 {
		t.Fatalf("redirect target hits = %d, want 0", got)
	}
	if got := sourceHits.Load(); got != 3 {
		t.Fatalf("redirect source hits = %d, want 3 (before + async initial + one retry)", got)
	}
}

func TestPluginHooksQueueNonBlocking(t *testing.T) {
	started := make(chan struct{}, 1)
	release := make(chan struct{})
	var releaseOnce sync.Once
	releaseAll := func() { releaseOnce.Do(func() { close(release) }) }
	var hits atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if hits.Add(1) == 1 {
			select {
			case started <- struct{}{}:
			default:
			}
			select {
			case <-release:
			case <-r.Context().Done():
				return
			}
		}
		w.WriteHeader(http.StatusNoContent)
	}))
	defer srv.Close()
	defer releaseAll()

	parent, cancel := context.WithCancel(context.Background())
	defer cancel()
	h := newHooks(parent, srv.URL, []string{"turn.after"})
	h.enqueue("turn.after", sampleEvent{Kind: "first"})
	select {
	case <-started:
	case <-time.After(2 * time.Second):
		t.Fatal("first enqueued hook was not delivered")
	}

	enqueueDone := make(chan struct{}, 1)
	go func() {
		for i := 0; i < 100; i++ {
			h.enqueue("turn.after", sampleEvent{Kind: "queued"})
		}
		enqueueDone <- struct{}{}
	}()
	select {
	case <-enqueueDone:
	case <-time.After(2 * time.Second):
		releaseAll()
		t.Fatal("enqueue blocked when queue was full")
	}
	releaseAll()

	waitPluginHooks(t, 3*time.Second, func() bool { return hits.Load() >= 33 })
	if got := hits.Load(); got != 33 {
		t.Fatalf("delivered = %d, want 33 (1 active + 32 buffered)", got)
	}
}
