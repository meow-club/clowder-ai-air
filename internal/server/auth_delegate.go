package server

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/store"
)

// Remove all case variants before decoding again: encoding/json accepts
// case-insensitive field names and duplicate keys.
func bindIdentity(w http.ResponseWriter, r *http.Request, fields map[string]string) bool {
	var body map[string]json.RawMessage
	if err := decodeJSON(r, &body); err != nil || body == nil {
		writeErr(w, 400, errors.New("expected JSON object"))
		return false
	}
	for k, v := range fields {
		for name := range body {
			if strings.EqualFold(name, k) {
				delete(body, name)
			}
		}
		body[k], _ = json.Marshal(v)
	}
	data, err := json.Marshal(body)
	if err != nil {
		writeErr(w, 400, err)
		return false
	}
	r.Body = io.NopCloser(bytes.NewReader(data))
	r.ContentLength = int64(len(data))
	return true
}

func (s *Server) authorizeDelegate(w http.ResponseWriter, r *http.Request, a store.ActorContext, pattern, token string) bool {
	deny := func() bool { writeErr(w, 403, errors.New("outside delegated scope")); return false }
	if a.Kind == "plugin" {
		// Plugins are not agents. No implicit access to private content or SQL.
		if pattern == "GET /api/v1/search" {
			return true
		}
		return deny()
	}
	if a.Kind != "agent" || a.TopicID == "" {
		return deny()
	}
	prefix := "/api/v1/topics/" + a.TopicID
	inTopic := strings.HasPrefix(r.URL.Path, prefix+"/") || r.URL.Path == prefix
	switch pattern {
	case "GET /api/v1/search", "GET /api/v1/peers/topics", "GET /api/v1/peers/topics/{id}",
		"POST /api/v1/web-search/mcp", "POST /api/v1/browser/mcp", "POST /api/v1/works":
		return true
	case "GET /api/v1/works":
		q := r.URL.Query()
		q.Set("topicId", a.TopicID)
		r.URL.RawQuery = q.Encode()
		return true
	case "POST /api/v1/approvals":
		return bindIdentity(w, r, map[string]string{"topicId": a.TopicID, "fromAgentId": a.ID})
	case "POST /api/v1/topics/{id}/dm":
		return bindIdentity(w, r, map[string]string{"fromTopicId": a.TopicID, "fromAgentId": a.ID})
	}
	if !inTopic || strings.Contains(strings.ToLower(r.URL.EscapedPath()), "%2f") {
		return deny()
	}
	switch pattern {
	case "GET /api/v1/topics/{id}/relations", "GET /api/v1/topics/{id}", "PUT /api/v1/topics/{id}/tags":
		return true
	case "POST /api/v1/topics/{id}/handoff", "POST /api/v1/topics/{id}/ping", "POST /api/v1/topics/{id}/spawn":
		return bindIdentity(w, r, map[string]string{"fromAgentId": a.ID})
	case "GET /api/v1/topics/{id}/messages":
		seq, _ := strconv.ParseInt(r.URL.Query().Get("afterSeq"), 10, 64)
		msgs, err := s.store.ListMessages(r.Context(), a.TopicID, seq)
		if err != nil {
			writeErr(w, 500, err)
			return false
		}
		visible := msgs[:0]
		for _, m := range msgs {
			if store.CanViewMessage(a, m) {
				visible = append(visible, m)
			}
		}
		writeJSON(w, 200, map[string]any{"messages": visible})
		return false
	case "GET /api/v1/topics/{id}/events":
		s.streamDelegate(w, r, a, token)
		return false
	}
	return deny()
}

// Only publish complete, attributable message events. Deltas, queue state,
// tool events and global summaries lack a trustworthy audience.
func (s *Server) streamDelegate(w http.ResponseWriter, r *http.Request, a store.ActorContext, token string) {
	ch, cancel := s.engine.Broker().Subscribe(a.TopicID)
	defer cancel()
	tick := time.NewTicker(15 * time.Second)
	defer tick.Stop()
	w.Header().Set("Content-Type", "text/event-stream")
	rc := http.NewResponseController(w)
	fmt.Fprint(w, "event: ready\ndata: {}\n\n")
	if rc.Flush() != nil {
		return
	}
	for {
		select {
		case <-r.Context().Done():
			return
		case <-s.sseStopCh:
			return
		case <-tick.C:
			if _, ok := s.engine.LookupActor(token); !ok {
				return
			}
			fmt.Fprint(w, ": ping\n\n")
		case ev, ok := <-ch:
			if !ok {
				return
			}
			if _, live := s.engine.LookupActor(token); !live {
				return
			}
			m, ok := ev.Data.(store.Message)
			if !ok || (ev.Type != "message_created" && ev.Type != "message_done") || m.TopicID != a.TopicID || !store.CanViewMessage(a, m) {
				continue
			}
			raw, err := json.Marshal(m)
			if err != nil {
				continue
			}
			fmt.Fprintf(w, "event: %s\ndata: %s\n\n", ev.Type, raw)
		}
		if rc.Flush() != nil {
			return
		}
	}
}
