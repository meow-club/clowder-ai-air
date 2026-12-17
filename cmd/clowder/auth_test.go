package main

import (
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/meow-club/clowder-ai-air/internal/server"
)

func testOwnerHandler(t *testing.T, s *server.Server) http.Handler {
	t.Helper()
	dir := t.TempDir()
	if err := s.StartSession(filepath.Join(dir, "test.db")); err != nil {
		t.Fatal(err)
	}
	key, err := os.ReadFile(filepath.Join(dir, "session.token"))
	if err != nil {
		t.Fatal(err)
	}
	handler := s.Handler()
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		r.Header.Set("Authorization", "Bearer "+strings.TrimSpace(string(key)))
		handler.ServeHTTP(w, r)
	})
}
