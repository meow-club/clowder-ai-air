package main

import (
	"testing"

	"github.com/meow-club/clowder-ai-air/internal/updater"
)

func TestDesktopBridgeFullQueuePreservesUserEventsAndLatestUpdateState(t *testing.T) {
	b := &desktopBridge{
		clients:        make(map[chan bridgeSSEEvent]struct{}),
		pendingUpdates: make(map[chan bridgeSSEEvent]bridgeSSEEvent),
	}
	ch := make(chan bridgeSSEEvent, 2)
	b.clients[ch] = struct{}{}

	// Fill shared channel with user events.
	b.emitSSE("files_dropped", map[string]any{"count": 1})
	b.emitSSE("open_update_modal", map[string]any{"open": true})

	// Emit two update_state transitions while channel is full.
	b.EmitUpdateStatus(updater.UpdateStatus{State: updater.UpdateStateDownloading, LatestVersion: "v2.0.41"})
	b.EmitUpdateStatus(updater.UpdateStatus{State: updater.UpdateStateError, LatestVersion: "v2.0.41", Error: "stalled"})

	// Both user events must remain intact in order.
	first := <-ch
	second := <-ch
	if first.Name != "files_dropped" || second.Name != "open_update_modal" {
		t.Fatalf("user events were evicted or reordered: got %q, %q", first.Name, second.Name)
	}

	// Dedicated pending slot must retain only the latest update_state.
	pending, ok := b.pendingUpdates[ch]
	if !ok {
		t.Fatal("expected pending update_state when client queue is full")
	}
	st, ok := pending.Data.(updater.UpdateStatus)
	if !ok || st.State != updater.UpdateStateError {
		t.Fatalf("expected latest update_state=error, got %+v", pending)
	}
}
