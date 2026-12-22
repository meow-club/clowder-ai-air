package main

import (
	"net/http"

	"github.com/meow-club/clowder-ai-air/internal/localserver"
)

type desktopFriendBridgeBackend interface {
	ServeTrustedDesktopBridge(w http.ResponseWriter, r *http.Request)
}

// SetFriendBackend attaches or detaches the embedded localserver used by the
// authenticated desktop bridge for owner-only friend privacy/approval actions.
func (b *desktopBridge) SetFriendBackend(inst *localserver.Instance) {
	b.friendBackendMu.Lock()
	if inst == nil {
		b.friendBackend = nil
		b.friendBackendMu.Unlock()
		return
	}
	b.friendBackend = inst
	b.friendBackendMu.Unlock()
}

func (b *desktopBridge) getFriendBackend() desktopFriendBridgeBackend {
	b.friendBackendMu.RLock()
	defer b.friendBackendMu.RUnlock()
	return b.friendBackend
}

func (b *desktopBridge) canApproveFriendActions() bool {
	return b.getFriendBackend() != nil
}

func (b *desktopBridge) registerFriendRoutes(mux *http.ServeMux) {
	mux.HandleFunc("POST /api/v1/approvals/{id}/resolve", b.handleFriendBridgeRequest)
	mux.HandleFunc("PATCH /api/v1/friends/{id}", b.handleFriendBridgeRequest)
	mux.HandleFunc("PATCH /api/v1/friends/profile", b.handleFriendBridgeRequest)
}

func (b *desktopBridge) handleFriendBridgeRequest(w http.ResponseWriter, r *http.Request) {
	if !b.authorized(r, false) {
		http.Error(w, "unauthorized", http.StatusUnauthorized)
		return
	}
	backend := b.getFriendBackend()
	if backend == nil {
		writeBridgeJSON(w, http.StatusForbidden, map[string]any{
			"error":                   "embedded desktop backend unavailable while attached to an external server",
			"code":                    "attached_external_backend",
			"canApproveFriendActions": false,
		})
		return
	}
	r.Body = http.MaxBytesReader(w, r.Body, 256<<10)
	backend.ServeTrustedDesktopBridge(w, r)
}
