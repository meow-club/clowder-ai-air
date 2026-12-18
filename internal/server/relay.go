package server

import (
	"encoding/json"
	"errors"
	"io/fs"
	"net/http"
	"strings"

	"github.com/meow-club/clowder-ai-air/internal/engine"
	"github.com/meow-club/clowder-ai-air/internal/relay"
)

// EmbeddedWebFS returns the embedded React PWA dist filesystem for reuse by `clowder relay`.
func EmbeddedWebFS() (fs.FS, error) {
	return fs.Sub(embeddedWeb, "webdist")
}

// SetRelayManager wires the optional remote E2EE relay tunnel manager onto the HTTP server.
func (s *Server) SetRelayManager(mgr *relay.Manager) {
	s.relay = mgr
	if mgr != nil && s.engine != nil {
		mgr.SetStatusObserver(func(status relay.StatusView) {
			s.engine.Broker().Publish(engine.GlobalTopicKey, engine.SSEEvent{
				Type: "relay_status_updated",
				Data: status,
			})
		})
		mgr.SetPairedObserver(func(client relay.PairedClient) {
			s.engine.Broker().Publish(engine.GlobalTopicKey, engine.SSEEvent{
				Type: "relay_client_paired",
				Data: client,
			})
		})
	}
}

func (s *Server) handleGetRelayStatus(w http.ResponseWriter, r *http.Request) {
	if s.relay == nil {
		writeJSON(w, http.StatusOK, relay.StatusView{Clients: []relay.PairedClient{}})
		return
	}
	writeJSON(w, http.StatusOK, s.relay.Status())
}

func (s *Server) handleUpdateRelayConfig(w http.ResponseWriter, r *http.Request) {
	if s.relay == nil {
		writeErr(w, http.StatusServiceUnavailable, errors.New("relay manager unavailable"))
		return
	}
	var body struct {
		Enabled    *bool   `json:"enabled"`
		RelayURL   *string `json:"relayUrl"`
		Token      *string `json:"token"`
		ClearToken bool    `json:"clearToken"`
		DeviceName *string `json:"deviceName"`
	}
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
		writeErr(w, http.StatusBadRequest, errors.New("invalid json body"))
		return
	}
	tokenArg := body.Token
	if body.ClearToken {
		empty := ""
		tokenArg = &empty
	} else if tokenArg != nil && strings.TrimSpace(*tokenArg) == "" {
		// Empty string without explicit clearToken preserves existing stored token.
		tokenArg = nil
	}
	status, err := s.relay.UpdateConfig(body.Enabled, body.RelayURL, tokenArg, body.DeviceName)
	if err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	writeJSON(w, http.StatusOK, status)
}

func (s *Server) handleCreateRelayPairing(w http.ResponseWriter, r *http.Request) {
	if s.relay == nil {
		writeErr(w, http.StatusServiceUnavailable, errors.New("relay manager unavailable"))
		return
	}
	pair, err := s.relay.CreatePairing()
	if err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	writeJSON(w, http.StatusOK, pair)
}

func (s *Server) handleRenameRelayClient(w http.ResponseWriter, r *http.Request) {
	if s.relay == nil {
		writeErr(w, http.StatusServiceUnavailable, errors.New("relay manager unavailable"))
		return
	}
	id := strings.TrimSpace(r.PathValue("id"))
	var body struct {
		Name string `json:"name"`
	}
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
		writeErr(w, http.StatusBadRequest, errors.New("invalid json body"))
		return
	}
	if err := s.relay.RenameClient(id, body.Name); err != nil {
		if errors.Is(err, relay.ErrClientNotFound) {
			writeErr(w, http.StatusNotFound, err)
			return
		}
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	writeJSON(w, http.StatusOK, s.relay.Status())
}

func (s *Server) handleRevokeRelayClient(w http.ResponseWriter, r *http.Request) {
	if s.relay == nil {
		writeErr(w, http.StatusServiceUnavailable, errors.New("relay manager unavailable"))
		return
	}
	id := strings.TrimSpace(r.PathValue("id"))
	if err := s.relay.RevokeClient(id); err != nil {
		if errors.Is(err, relay.ErrClientNotFound) {
			writeErr(w, http.StatusNotFound, err)
			return
		}
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	writeJSON(w, http.StatusOK, s.relay.Status())
}
