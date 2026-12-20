package server

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"net"
	"net/http"
	"net/url"
	"os"
	"path"
	"path/filepath"
	"strings"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/engine"
)

var (
	errFolderPickerCanceled    = errors.New("folder picker canceled")
	errFolderPickerUnsupported = errors.New("native folder picker unsupported")
)

var ignoredTreeEntries = map[string]bool{
	".git":         true,
	"node_modules": true,
	".next":        true,
	".DS_Store":    true,
	"__pycache__":  true,
	".venv":        true,
	"dist":         true,
}

func (s *Server) handleTopicEvents(w http.ResponseWriter, r *http.Request) {
	topicID := r.PathValue("id")
	if clientID := strings.TrimSpace(r.URL.Query().Get("clientId")); clientID != "" && s.fsWatcher != nil {
		release := s.fsWatcher.TrackConnection(clientID)
		defer release()
	}
	s.streamSSE(w, r, topicID, fmt.Sprintf(`{"topicId":%q}`, topicID))
}

func (s *Server) handleSetTopicFSWatch(w http.ResponseWriter, r *http.Request) {
	topicID := r.PathValue("id")
	var body struct {
		ClientID string   `json:"clientId"`
		Paths    []string `json:"paths"`
	}
	if err := decodeJSON(r, &body); err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	clientID := strings.TrimSpace(body.ClientID)
	if clientID == "" {
		writeErr(w, http.StatusBadRequest, errors.New("clientId is required"))
		return
	}
	var trees map[string]treeListing
	if s.fsWatcher != nil {
		trees = s.fsWatcher.SetClientWatches(clientID, topicID, body.Paths)
	} else {
		trees = map[string]treeListing{}
	}
	writeJSON(w, http.StatusOK, map[string]any{"trees": trees})
}

func (s *Server) handleGlobalEvents(w http.ResponseWriter, r *http.Request) {
	s.ensureCommonsWatcher()
	s.streamSSE(w, r, engine.GlobalTopicKey, `{"scope":"global"}`)
}

func (s *Server) streamSSE(w http.ResponseWriter, r *http.Request, subKey, readyPayload string) {
	flusher, ok := w.(http.Flusher)
	if !ok {
		writeErr(w, http.StatusInternalServerError, errors.New("streaming unsupported"))
		return
	}

	w.Header().Set("Content-Type", "text/event-stream")
	w.Header().Set("Cache-Control", "no-cache")
	w.Header().Set("Connection", "keep-alive")
	w.Header().Set("X-Accel-Buffering", "no")

	ch, unsub := s.engine.Broker().Subscribe(subKey)
	defer unsub()

	fmt.Fprintf(w, "retry: 200\nevent: ready\ndata: %s\n\n", readyPayload)
	flusher.Flush()

	heartbeat := time.NewTicker(25 * time.Second)
	defer heartbeat.Stop()

	for {
		select {
		case <-r.Context().Done():
			return
		case <-s.sseStopCh:
			fmt.Fprint(w, "event: server_handover\ndata: {}\n\n")
			flusher.Flush()
			return
		case <-heartbeat.C:
			fmt.Fprint(w, ": ping\n\n")
			flusher.Flush()
		case ev := <-ch:
			if ev.Type == "storage_scan_updated" && !localStorageRequest(r) {
				continue
			}
			payload, err := json.Marshal(ev.Data)
			if err != nil {
				continue
			}
			fmt.Fprintf(w, "event: %s\ndata: %s\n\n", ev.Type, payload)
			flusher.Flush()
		}
	}
}

func (s *Server) handleLocalHandover(w http.ResponseWriter, r *http.Request) {
	if !isLoopbackRequest(r) {
		writeErr(w, http.StatusForbidden, errors.New("local handover endpoint only accepts direct loopback requests"))
		return
	}
	s.handoverMu.RLock()
	fn := s.handoverFn
	s.handoverMu.RUnlock()
	if fn == nil {
		writeErr(w, http.StatusNotImplemented, errors.New("hot handover is not enabled on this instance"))
		return
	}
	var req HandoverRequest
	if r.Body != nil {
		_ = decodeJSON(r, &req)
	}
	res, err := fn(r.Context(), req)
	if err != nil {
		writeErr(w, http.StatusConflict, err)
		return
	}
	w.Header().Set("Connection", "close")
	writeJSON(w, http.StatusOK, res)
}

func (s *Server) handleLocalPlannedRestart(w http.ResponseWriter, r *http.Request) {
	if !isLoopbackRequest(r) {
		writeErr(w, http.StatusForbidden, errors.New("local planned-restart endpoint only accepts direct loopback requests"))
		return
	}
	var req PlannedRestartRequest
	if r.Body != nil {
		_ = decodeJSON(r, &req)
	}
	s.handoverMu.RLock()
	fn := s.plannedRestartFn
	s.handoverMu.RUnlock()
	if fn != nil {
		res, err := fn(r.Context(), req)
		if err != nil {
			writeErr(w, http.StatusInternalServerError, err)
			return
		}
		w.Header().Set("Connection", "close")
		writeJSON(w, http.StatusOK, res)
		return
	}
	if s.engine == nil {
		writeErr(w, http.StatusNotImplemented, errors.New("engine is not available"))
		return
	}
	manifest, err := s.engine.PreparePlannedRestart(r.Context(), req.Reason)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err)
		return
	}
	if req.CancelActive {
		s.engine.CancelAllForPlannedRestart(req.Reason)
		waitCtx, cancel := context.WithTimeout(r.Context(), 2*time.Second)
		_ = s.engine.WaitContext(waitCtx)
		cancel()
	}
	topicSeen := make(map[string]struct{}, len(manifest.Turns))
	topicIDs := make([]string, 0, len(manifest.Turns))
	for _, t := range manifest.Turns {
		if _, ok := topicSeen[t.TopicID]; !ok {
			topicSeen[t.TopicID] = struct{}{}
			topicIDs = append(topicIDs, t.TopicID)
		}
	}
	w.Header().Set("Connection", "close")
	writeJSON(w, http.StatusOK, PlannedRestartResult{
		Status:        "prepared",
		Reason:        manifest.Reason,
		CapturedTurns: len(manifest.Turns),
		TopicIDs:      topicIDs,
	})
}

// --- Filesystem directory browser ---

func (s *Server) handleListDirs(w http.ResponseWriter, r *http.Request) {
	target := strings.TrimSpace(r.URL.Query().Get("path"))
	if target == "" {
		home, err := os.UserHomeDir()
		if err != nil {
			target = "/"
		} else {
			target = home
		}
	}
	clean := filepath.Clean(target)
	entries, err := os.ReadDir(clean)
	if err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	type dirItem struct {
		Name string `json:"name"`
		Path string `json:"path"`
	}
	dirs := []dirItem{}
	for _, entry := range entries {
		if !entry.IsDir() || strings.HasPrefix(entry.Name(), ".") {
			continue
		}
		dirs = append(dirs, dirItem{
			Name: entry.Name(),
			Path: filepath.Join(clean, entry.Name()),
		})
	}
	parent := filepath.Dir(clean)
	if parent == clean {
		parent = ""
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"path":   clean,
		"parent": parent,
		"dirs":   dirs,
	})
}

func (s *Server) handleListTree(w http.ResponseWriter, r *http.Request) {
	target := strings.TrimSpace(r.URL.Query().Get("path"))
	if target == "" {
		writeErr(w, http.StatusBadRequest, errors.New("path is required"))
		return
	}
	includeHidden := r.URL.Query().Get("hidden") == "1" || r.URL.Query().Get("hidden") == "true"
	listing, err := readTreeListing(target, includeHidden)
	if err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	writeJSON(w, http.StatusOK, listing)
}

func (s *Server) handlePickFolder(w http.ResponseWriter, r *http.Request) {
	picker := s.pickDirFn
	if picker == nil {
		picker = pickLocalFolderOS
	}
	picked, err := picker(r.Context())
	if err != nil {
		switch {
		case errors.Is(err, errFolderPickerCanceled):
			writeJSON(w, http.StatusOK, map[string]any{"canceled": true})
			return
		case errors.Is(err, errFolderPickerUnsupported):
			writeJSON(w, http.StatusOK, map[string]any{"unsupported": true})
			return
		default:
			writeErr(w, http.StatusInternalServerError, err)
			return
		}
	}
	clean := filepath.Clean(picked)
	writeJSON(w, http.StatusOK, map[string]any{
		"path": clean,
		"name": filepath.Base(clean),
	})
}

// --- Static UI ---

func (s *Server) staticUIHandler() http.Handler {
	sub, err := fs.Sub(embeddedWeb, "webdist")
	if err != nil {
		return http.NotFoundHandler()
	}
	return newStaticUIHandler(sub)
}

func newStaticUIHandler(sub fs.FS) http.Handler {
	fileServer := http.FileServer(http.FS(sub))

	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if strings.HasPrefix(r.URL.Path, "/api/") {
			writeErr(w, http.StatusNotFound, errors.New("api route not found"))
			return
		}
		if _, err := fs.Stat(sub, "index.html"); err != nil {
			w.Header().Set("Content-Type", "text/plain; charset=utf-8")
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write([]byte("Clowder-L API is running. Run Vite dev server in web/ or `make build` to embed UI.\n"))
			return
		}
		reqPath := staticAssetPath(r.URL.Path)
		if _, err := fs.Stat(sub, reqPath); err != nil {
			r.URL.Path = "/"
		}
		fileServer.ServeHTTP(w, r)
	})
}

// staticAssetPath normalizes a URL path into an io/fs-compatible POSIX relative path.
// Must use path.Clean (not filepath.Clean) so Windows does not convert '/' to '\' and
// break fs.Stat lookups against embed.FS.
func staticAssetPath(urlPath string) string {
	clean := strings.TrimPrefix(path.Clean("/"+urlPath), "/")
	if clean == "" || clean == "." {
		return "index.html"
	}
	return clean
}

// --- Helpers ---

func decodeJSON(r *http.Request, dst any) error {
	defer r.Body.Close()
	dec := json.NewDecoder(http.MaxBytesReader(nil, r.Body, 4<<20))
	return dec.Decode(dst)
}

func writeJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(v)
}

func writeErr(w http.ResponseWriter, status int, err error) {
	writeJSON(w, status, map[string]string{"error": err.Error()})
}

func splitHostOnly(hostport string) string {
	h := strings.TrimSpace(hostport)
	if h == "" {
		return ""
	}
	if parsedHost, _, err := net.SplitHostPort(h); err == nil {
		h = parsedHost
	}
	h = strings.TrimPrefix(strings.TrimSuffix(h, "]"), "[")
	return strings.ToLower(strings.TrimSpace(h))
}

func isAllowedLocalHost(hostport string) bool {
	h := splitHostOnly(hostport)
	if h == "" {
		return true
	}
	if h == "localhost" || h == "wails.localhost" || strings.HasSuffix(h, ".localhost") {
		return true
	}
	// IP literals (127.0.0.1, ::1, LAN/Tailscale IPs) do not resolve via DNS and are immune to DNS rebinding.
	return net.ParseIP(h) != nil
}

func isAllowedRequestOrigin(origin, reqHost string) bool {
	u, err := url.Parse(strings.TrimSpace(origin))
	if err != nil || u.Host == "" {
		return false
	}
	scheme := strings.ToLower(u.Scheme)
	if scheme != "http" && scheme != "https" && scheme != "wails" {
		return false
	}
	// Allow same-origin requests (e.g. LAN, Tailscale, or user-configured reverse proxy).
	if strings.EqualFold(strings.TrimSpace(u.Host), strings.TrimSpace(reqHost)) {
		return true
	}
	// Allow local loopback & Wails desktop origins across local dev ports (e.g. Vite :5173 -> :3030).
	h := splitHostOnly(u.Host)
	if h == "localhost" || h == "wails.localhost" || strings.HasSuffix(h, ".localhost") {
		return true
	}
	if ip := net.ParseIP(h); ip != nil && ip.IsLoopback() {
		return true
	}
	return false
}

func corsMiddleware(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		// External webhook ingress and browser extension WebSocket enforce their own auth / origin checks.
		p := r.URL.Path
		if strings.HasPrefix(p, "/api/v1/ingest/") || p == "/api/v1/browser/ws" {
			next.ServeHTTP(w, r)
			return
		}

		// Block DNS rebinding attempts against direct loopback connections with foreign domain Host headers.
		if isLoopbackRequest(r) && !isAllowedLocalHost(r.Host) {
			writeErr(w, http.StatusForbidden, fmt.Errorf("forbidden host %q", r.Host))
			return
		}

		origin := strings.TrimSpace(r.Header.Get("Origin"))
		if origin != "" {
			if !isAllowedRequestOrigin(origin, r.Host) {
				writeErr(w, http.StatusForbidden, errors.New("forbidden cross-origin request"))
				return
			}
			w.Header().Set("Access-Control-Allow-Origin", origin)
			w.Header().Set("Vary", "Origin")
			w.Header().Set("Access-Control-Allow-Methods", "GET, POST, PUT, PATCH, DELETE, OPTIONS")
			w.Header().Set("Access-Control-Allow-Headers", "Content-Type")
		}
		if r.Method == http.MethodOptions {
			w.WriteHeader(http.StatusNoContent)
			return
		}
		next.ServeHTTP(w, r)
	})
}
