package server

import (
	"context"
	"errors"
	"net/http"

	"github.com/meow-club/clowder-ai-air/internal/relay"
)

type trustedDesktopBridgeCtxKey struct{}

// WithTrustedDesktopBridge marks a request as originating from the authenticated
// in-process desktop bridge. It must never be derived from client-supplied headers
// or fields.
func WithTrustedDesktopBridge(ctx context.Context) context.Context {
	return context.WithValue(ctx, trustedDesktopBridgeCtxKey{}, true)
}

func trustedDesktopBridgeFromContext(ctx context.Context) bool {
	v, _ := ctx.Value(trustedDesktopBridgeCtxKey{}).(bool)
	return v
}

// isTrustedFriendOwnerChannel reports whether the request arrived through one of
// the two trusted owner channels: the paired mobile E2EE relay tunnel or the
// authenticated embedded desktop bridge.
func isTrustedFriendOwnerChannel(ctx context.Context) bool {
	return relay.IsRemoteTunnel(ctx) || trustedDesktopBridgeFromContext(ctx)
}

var errFriendOwnerChannelRequired = errors.New("好友隐私设置与外发审批仅支持通过桌面端或已配对手机操作")

func writeFriendOwnerForbidden(w http.ResponseWriter) {
	writeErr(w, http.StatusForbidden, errFriendOwnerChannelRequired)
}

// ServeTrustedDesktopBridge serves an embedded desktop bridge request in-process
// with the trusted owner channel marker attached.
func (s *Server) ServeTrustedDesktopBridge(w http.ResponseWriter, r *http.Request) {
	ctx := WithTrustedDesktopBridge(r.Context())
	s.mux.ServeHTTP(w, r.WithContext(ctx))
}
