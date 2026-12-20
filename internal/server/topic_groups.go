package server

import (
	"errors"
	"github.com/meow-club/clowder-ai-air/internal/engine"
	"github.com/meow-club/clowder-ai-air/internal/store"
	"net/http"
	"strings"
)

func (s *Server) handleTopicGroups(w http.ResponseWriter, r *http.Request) {
	var body struct {
		Name string `json:"name"`
		From string `json:"fromName"`
		To   string `json:"toName"`
		store.GroupChanges
	}
	if err := decodeJSON(r, &body); err != nil {
		writeErr(w, 400, err)
		return
	}
	var op store.GroupOperation
	apply := strings.HasSuffix(r.URL.Path, "/apply")
	switch {
	case apply:
		op.GroupChanges = body.GroupChanges
	case r.Method == "POST":
		op.Add = []string{body.Name}
	default:
		op.ReplaceGroup = strings.TrimSpace(body.Name)
		if r.Method == "PATCH" {
			op.ReplaceGroup = strings.TrimSpace(body.From)
			op.Replacement = strings.TrimSpace(body.To)
		}
		if op.ReplaceGroup == "" || r.Method == "PATCH" && op.Replacement == "" {
			writeErr(w, 400, errors.New("Invalid group name"))
			return
		}
	}
	result, err := s.store.ChangeGroups(r.Context(), r.PathValue("id"), op)
	if err != nil {
		code := 400
		if errors.Is(err, store.ErrGroupConflict) {
			code = 409
		}
		writeErr(w, code, err)
		return
	}
	if s.engine != nil {
		s.engine.Broker().Publish(engine.GlobalTopicKey, engine.SSEEvent{Type: "topic_groups_changed", Data: result})
	}
	if !apply && r.Method == "POST" {
		writeJSON(w, 201, result.Project)
		return
	}
	writeJSON(w, 200, result)
}
