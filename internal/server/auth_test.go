package server

import (
	"net/http"
	"strings"
)

// Existing route tests exercise the same authenticated middleware as a local
// CLI. Only replace httptest.NewRequest's synthetic host and remote address.
func (s *Server) ownerHandler() http.Handler {
	handler := s.Handler()
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Host == "example.com" {
			r.Host = "localhost"
		}
		if r.RemoteAddr == "192.0.2.1:1234" {
			r.RemoteAddr = "127.0.0.1:1234"
		}
		if !strings.HasPrefix(r.URL.Path, "/api/v1/ingest/") && r.Header.Get("Authorization") == "" {
			r.Header.Set("Authorization", "Bearer "+s.auth.key())
		}
		handler.ServeHTTP(w, r)
	})
}
