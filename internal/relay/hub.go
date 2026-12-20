package relay

import (
	"context"
	"crypto/subtle"
	"encoding/json"
	"errors"
	"io"
	"io/fs"
	"log"
	"mime"
	"net/http"
	"path"
	"strings"
	"sync"
	"time"

	"github.com/coder/websocket"
)

const (
	wsReadLimit     = 16 << 20 // 16 MiB for encrypted payloads / image attachments
	wsWriteTimeout  = 30 * time.Second
	wsPingInterval  = 25 * time.Second
	wsPingTimeout   = 20 * time.Second
	registerTimeout = 10 * time.Second
)

// Hub is the stateless blind relay server deployed on Tencent Cloud (`clowder relay`).
// It serves the embedded PWA static assets and blindly routes E2EE envelopes between
// authenticated Clowder daemons and phone PWA clients.
type Hub struct {
	token   string
	webFS   fs.FS
	version string

	mu       sync.RWMutex
	daemons  map[string]*hubDaemon
	clients  map[*hubClient]struct{}
	sessions map[string]*hubSession // sessionId -> route
	invites  *blindInviteStore
}

type hubDaemon struct {
	deviceID   string
	deviceName string
	conn       *websocket.Conn
	writeMu    sync.Mutex
	watchMu    sync.Mutex
	watched    map[string]struct{}
	cancel     context.CancelFunc
}

type hubClient struct {
	conn    *websocket.Conn
	writeMu sync.Mutex
	mu      sync.Mutex
	watched map[string]struct{}
	cancel  context.CancelFunc
}

type hubSession struct {
	sessionID string
	deviceID  string
	client    *hubClient
}

// NewHub creates a stateless blind relay hub. webFS may be nil in headless tests.
func NewHub(token string, webFS fs.FS, version string) *Hub {
	return &Hub{
		token:    strings.TrimSpace(token),
		webFS:    webFS,
		version:  version,
		daemons:  make(map[string]*hubDaemon),
		clients:  make(map[*hubClient]struct{}),
		sessions: make(map[string]*hubSession),
		invites:  newBlindInviteStore(),
	}
}

// Handler returns the HTTP handler for `clowder relay`.
func (h *Hub) Handler() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /relay/health", h.handleHealth)
	mux.HandleFunc("GET /api/v1/health", h.handleHealth)
	mux.HandleFunc("GET /relay/daemon", h.handleDaemonWS)
	mux.HandleFunc("GET /relay/client", h.handleClientWS)
	mux.HandleFunc("PUT /relay/invites/{id}", h.handlePutBlindInvite)
	mux.HandleFunc("GET /relay/invites/{id}", h.handleGetBlindInvite)
	mux.HandleFunc("DELETE /relay/invites/{id}", h.handleDeleteBlindInvite)
	if h.webFS != nil {
		mux.Handle("/", h.staticWebHandler())
	} else {
		mux.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{"status": "ok", "mode": "relay"})
		})
	}
	return mux
}

// OnlineDeviceCount returns the number of currently connected daemons.
func (h *Hub) OnlineDeviceCount() int {
	h.mu.RLock()
	defer h.mu.RUnlock()
	return len(h.daemons)
}

func (h *Hub) handleHealth(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store")
	_ = json.NewEncoder(w).Encode(map[string]any{
		"status":        "ok",
		"mode":          "relay",
		"version":       h.version,
		"onlineDevices": h.OnlineDeviceCount(),
		"tokenRequired": h.token != "",
	})
}

func (h *Hub) checkAccessToken(r *http.Request) bool {
	if h.token == "" {
		return true
	}
	got := ""
	if auth := strings.TrimSpace(r.Header.Get("Authorization")); strings.HasPrefix(strings.ToLower(auth), "bearer ") {
		got = strings.TrimSpace(auth[7:])
	}
	if got == "" {
		got = strings.TrimSpace(r.URL.Query().Get("token"))
	}
	if len(got) != len(h.token) {
		return false
	}
	return subtle.ConstantTimeCompare([]byte(got), []byte(h.token)) == 1
}

func writeEnvelope(ctx context.Context, conn *websocket.Conn, mu *sync.Mutex, env Envelope) error {
	raw, err := json.Marshal(env)
	if err != nil {
		return err
	}
	mu.Lock()
	defer mu.Unlock()
	wctx, cancel := context.WithTimeout(ctx, wsWriteTimeout)
	defer cancel()
	return conn.Write(wctx, websocket.MessageText, raw)
}

func readEnvelope(ctx context.Context, conn *websocket.Conn) (Envelope, error) {
	_, raw, err := conn.Read(ctx)
	if err != nil {
		return Envelope{}, err
	}
	var env Envelope
	if err := json.Unmarshal(raw, &env); err != nil {
		return Envelope{}, err
	}
	return env, nil
}

func startPingLoop(ctx context.Context, conn *websocket.Conn, cancel context.CancelFunc) {
	go func() {
		ticker := time.NewTicker(wsPingInterval)
		defer ticker.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case <-ticker.C:
				pctx, pcancel := context.WithTimeout(ctx, wsPingTimeout)
				err := conn.Ping(pctx)
				pcancel()
				if err != nil {
					cancel()
					return
				}
			}
		}
	}()
}

func (h *Hub) handleDaemonWS(w http.ResponseWriter, r *http.Request) {
	if !h.checkAccessToken(r) {
		http.Error(w, "unauthorized", http.StatusUnauthorized)
		return
	}
	conn, err := websocket.Accept(w, r, &websocket.AcceptOptions{
		InsecureSkipVerify: true, // Daemons connect from native Go clients without browser Origin
	})
	if err != nil {
		return
	}
	conn.SetReadLimit(wsReadLimit)

	ctx, cancel := context.WithCancel(r.Context())
	defer cancel()
	defer func() { _ = conn.Close(websocket.StatusNormalClosure, "") }()

	d, ok := h.authenticateDaemonWS(ctx, conn, cancel)
	if !ok {
		return
	}
	if !h.registerDaemon(ctx, d) {
		return
	}
	startPingLoop(ctx, conn, cancel)
	defer h.unregisterDaemon(d)

	for {
		env, err := readEnvelope(ctx, conn)
		if err != nil {
			return
		}
		h.dispatchDaemonEnvelope(ctx, d, env)
	}
}

func (h *Hub) authenticateDaemonWS(ctx context.Context, conn *websocket.Conn, cancel context.CancelFunc) (*hubDaemon, bool) {
	// Step 1: Challenge daemon to prove ownership of deviceId private key.
	nonceBytes, err := RandomBytes(24)
	if err != nil {
		return nil, false
	}
	nonceB64 := B64U(nonceBytes)
	d := &hubDaemon{conn: conn, watched: make(map[string]struct{}), cancel: cancel}
	if err := writeEnvelope(ctx, conn, &d.writeMu, Envelope{Op: "challenge", Nonce: nonceB64}); err != nil {
		return nil, false
	}

	regCtx, regCancel := context.WithTimeout(ctx, registerTimeout)
	regEnv, err := readEnvelope(regCtx, conn)
	regCancel()
	if err != nil || regEnv.Op != "register" {
		_ = writeEnvelope(ctx, conn, &d.writeMu, Envelope{Op: "error", Error: "expected register"})
		return nil, false
	}
	pubRaw, err := DecodeB64U(regEnv.SignPub)
	if err != nil {
		_ = writeEnvelope(ctx, conn, &d.writeMu, Envelope{Op: "error", Error: "invalid signPub"})
		return nil, false
	}
	sigRaw, err := DecodeB64U(regEnv.Sig)
	if err != nil {
		_ = writeEnvelope(ctx, conn, &d.writeMu, Envelope{Op: "error", Error: "invalid signature"})
		return nil, false
	}
	expectedID := KeyIDFromPublicBytes(pubRaw)
	if regEnv.DeviceID == "" || regEnv.DeviceID != expectedID {
		_ = writeEnvelope(ctx, conn, &d.writeMu, Envelope{Op: "error", Error: "deviceId mismatch"})
		return nil, false
	}
	if !VerifyRawSignature(pubRaw, BuildRegisterTranscript(expectedID, nonceB64), sigRaw) {
		_ = writeEnvelope(ctx, conn, &d.writeMu, Envelope{Op: "error", Error: "invalid registration signature"})
		return nil, false
	}
	d.deviceID = expectedID
	d.deviceName = strings.TrimSpace(regEnv.DeviceName)
	return d, true
}

func (h *Hub) registerDaemon(ctx context.Context, d *hubDaemon) bool {
	// Register daemon (evict stale connection for same deviceId if any).
	var evicted *hubDaemon
	h.mu.Lock()
	if old, ok := h.daemons[d.deviceID]; ok && old != d {
		evicted = old
	}
	h.daemons[d.deviceID] = d
	h.mu.Unlock()
	if evicted != nil {
		evicted.cancel()
		_ = evicted.conn.Close(websocket.StatusNormalClosure, "replaced")
	}
	if err := writeEnvelope(ctx, d.conn, &d.writeMu, Envelope{Op: "registered", DeviceID: d.deviceID}); err != nil {
		h.unregisterDaemon(d)
		return false
	}
	h.broadcastDeviceStatus(d.deviceID, true, d.deviceName)
	return true
}

func (h *Hub) dispatchDaemonEnvelope(ctx context.Context, d *hubDaemon, env Envelope) {
	switch env.Op {
	case "hs_resp", "frame", "session_close", "error":
		h.forwardDaemonSessionEnvelope(ctx, d, env)
	case "peer_watch":
		h.handleDaemonPeerWatch(ctx, d, env.DeviceIDs)
	case "peer_send":
		h.forwardDaemonPeerSend(ctx, d, env)
	case "peer_ack", "peer_err":
		h.forwardDaemonPeerReply(ctx, d, env)
	}
}

func (h *Hub) forwardDaemonSessionEnvelope(ctx context.Context, d *hubDaemon, env Envelope) {
	if env.SessionID == "" {
		return
	}
	h.mu.RLock()
	sess := h.sessions[env.SessionID]
	h.mu.RUnlock()
	if sess == nil || sess.deviceID != d.deviceID {
		return
	}
	env.DeviceID = d.deviceID
	if env.Op == "session_close" {
		h.mu.Lock()
		if cur, ok := h.sessions[env.SessionID]; ok && cur == sess {
			delete(h.sessions, env.SessionID)
		}
		h.mu.Unlock()
	}
	_ = writeEnvelope(ctx, sess.client.conn, &sess.client.writeMu, env)
}

func (h *Hub) handleDaemonPeerWatch(ctx context.Context, d *hubDaemon, deviceIDs []string) {
	d.watchMu.Lock()
	d.watched = make(map[string]struct{}, len(deviceIDs))
	for _, id := range deviceIDs {
		id = strings.TrimSpace(id)
		if id != "" && id != d.deviceID {
			d.watched[id] = struct{}{}
		}
	}
	d.watchMu.Unlock()

	for _, id := range deviceIDs {
		id = strings.TrimSpace(id)
		if id == "" || id == d.deviceID {
			continue
		}
		h.mu.RLock()
		target := h.daemons[id]
		h.mu.RUnlock()
		on := target != nil
		name := ""
		if target != nil {
			name = target.deviceName
		}
		_ = writeEnvelope(ctx, d.conn, &d.writeMu, Envelope{
			Op: "peer_status", DeviceID: id, DeviceName: name, Online: &on,
		})
	}
}

func (h *Hub) forwardDaemonPeerSend(ctx context.Context, d *hubDaemon, env Envelope) {
	targetID := strings.TrimSpace(env.DeviceID)
	if targetID == "" || env.SessionID == "" {
		return
	}
	h.mu.RLock()
	target := h.daemons[targetID]
	h.mu.RUnlock()
	if target == nil {
		_ = writeEnvelope(ctx, d.conn, &d.writeMu, Envelope{
			Op: "peer_err", DeviceID: targetID, SessionID: env.SessionID, Error: "device_offline",
		})
		return
	}
	_ = writeEnvelope(ctx, target.conn, &target.writeMu, Envelope{
		Op: "peer_recv", DeviceID: targetID, FromDeviceID: d.deviceID,
		SessionID: env.SessionID, Payload: env.Payload,
	})
}

func (h *Hub) forwardDaemonPeerReply(ctx context.Context, d *hubDaemon, env Envelope) {
	targetID := strings.TrimSpace(env.DeviceID)
	if targetID == "" || env.SessionID == "" {
		return
	}
	h.mu.RLock()
	target := h.daemons[targetID]
	h.mu.RUnlock()
	if target == nil {
		return
	}
	_ = writeEnvelope(ctx, target.conn, &target.writeMu, Envelope{
		Op: env.Op, DeviceID: targetID, FromDeviceID: d.deviceID,
		SessionID: env.SessionID, Payload: env.Payload, Error: env.Error,
	})
}

func (h *Hub) unregisterDaemon(d *hubDaemon) {
	var orphaned []*hubSession
	removed := false

	h.mu.Lock()
	if cur, ok := h.daemons[d.deviceID]; ok && cur == d {
		delete(h.daemons, d.deviceID)
		removed = true
		for sid, sess := range h.sessions {
			if sess.deviceID == d.deviceID {
				orphaned = append(orphaned, sess)
				delete(h.sessions, sid)
			}
		}
	}
	h.mu.Unlock()

	if !removed {
		return
	}
	for _, sess := range orphaned {
		_ = writeEnvelope(context.Background(), sess.client.conn, &sess.client.writeMu, Envelope{
			Op:        "session_close",
			DeviceID:  d.deviceID,
			SessionID: sess.sessionID,
			Error:     "device_offline",
		})
	}
	h.broadcastDeviceStatus(d.deviceID, false, d.deviceName)
}

func (h *Hub) broadcastDeviceStatus(deviceID string, online bool, deviceName string) {
	h.mu.RLock()
	clients := make([]*hubClient, 0, len(h.clients))
	for c := range h.clients {
		clients = append(clients, c)
	}
	daemons := make([]*hubDaemon, 0, len(h.daemons))
	for _, dm := range h.daemons {
		if dm.deviceID != deviceID {
			daemons = append(daemons, dm)
		}
	}
	h.mu.RUnlock()

	on := online
	env := Envelope{
		Op:         "device_status",
		DeviceID:   deviceID,
		DeviceName: deviceName,
		Online:     &on,
	}
	for _, c := range clients {
		c.mu.Lock()
		_, watching := c.watched[deviceID]
		c.mu.Unlock()
		if watching {
			_ = writeEnvelope(context.Background(), c.conn, &c.writeMu, env)
		}
	}

	peerEnv := Envelope{
		Op:         "peer_status",
		DeviceID:   deviceID,
		DeviceName: deviceName,
		Online:     &on,
	}
	for _, dm := range daemons {
		dm.watchMu.Lock()
		_, watching := dm.watched[deviceID]
		dm.watchMu.Unlock()
		if watching {
			_ = writeEnvelope(context.Background(), dm.conn, &dm.writeMu, peerEnv)
		}
	}
}

func (h *Hub) handleClientWS(w http.ResponseWriter, r *http.Request) {
	if !h.checkAccessToken(r) {
		http.Error(w, "unauthorized", http.StatusUnauthorized)
		return
	}
	conn, err := websocket.Accept(w, r, &websocket.AcceptOptions{
		InsecureSkipVerify: true, // Protected by E2EE public-key handshake + optional relay token
	})
	if err != nil {
		return
	}
	conn.SetReadLimit(wsReadLimit)

	ctx, cancel := context.WithCancel(r.Context())
	defer cancel()
	defer func() { _ = conn.Close(websocket.StatusNormalClosure, "") }()

	client := &hubClient{conn: conn, watched: make(map[string]struct{}), cancel: cancel}
	h.mu.Lock()
	h.clients[client] = struct{}{}
	h.mu.Unlock()
	defer h.unregisterClient(client)

	startPingLoop(ctx, conn, cancel)

	for {
		env, err := readEnvelope(ctx, conn)
		if err != nil {
			return
		}
		h.dispatchClientEnvelope(ctx, client, env)
	}
}

func (h *Hub) dispatchClientEnvelope(ctx context.Context, client *hubClient, env Envelope) {
	switch env.Op {
	case "watch":
		h.handleClientWatch(ctx, client, env.DeviceIDs)
	case "hs_init":
		if env.DeviceID == "" || env.SessionID == "" {
			return
		}
		h.mu.Lock()
		d := h.daemons[env.DeviceID]
		if d != nil {
			h.sessions[env.SessionID] = &hubSession{sessionID: env.SessionID, deviceID: env.DeviceID, client: client}
		}
		h.mu.Unlock()
		if d == nil {
			_ = writeEnvelope(ctx, client.conn, &client.writeMu, Envelope{
				Op: "error", DeviceID: env.DeviceID, SessionID: env.SessionID, Error: "device_offline",
			})
			return
		}
		_ = writeEnvelope(ctx, d.conn, &d.writeMu, env)
	case "frame":
		if env.SessionID == "" {
			return
		}
		h.mu.RLock()
		sess := h.sessions[env.SessionID]
		var d *hubDaemon
		if sess != nil && sess.client == client {
			d = h.daemons[sess.deviceID]
		}
		h.mu.RUnlock()
		if d == nil {
			_ = writeEnvelope(ctx, client.conn, &client.writeMu, Envelope{
				Op: "session_close", DeviceID: env.DeviceID, SessionID: env.SessionID, Error: "device_offline",
			})
			return
		}
		_ = writeEnvelope(ctx, d.conn, &d.writeMu, env)
	case "session_close":
		if env.SessionID == "" {
			return
		}
		var d *hubDaemon
		h.mu.Lock()
		if sess, ok := h.sessions[env.SessionID]; ok && sess.client == client {
			d = h.daemons[sess.deviceID]
			delete(h.sessions, env.SessionID)
		}
		h.mu.Unlock()
		if d != nil {
			_ = writeEnvelope(ctx, d.conn, &d.writeMu, env)
		}
	}
}

func (h *Hub) handleClientWatch(ctx context.Context, client *hubClient, deviceIDs []string) {
	client.mu.Lock()
	client.watched = make(map[string]struct{}, len(deviceIDs))
	for _, id := range deviceIDs {
		if id = strings.TrimSpace(id); id != "" {
			client.watched[id] = struct{}{}
		}
	}
	client.mu.Unlock()

	// Send immediate snapshot for every watched device.
	for _, id := range deviceIDs {
		if id = strings.TrimSpace(id); id == "" {
			continue
		}
		h.mu.RLock()
		d := h.daemons[id]
		h.mu.RUnlock()
		on := d != nil
		name := ""
		if d != nil {
			name = d.deviceName
		}
		_ = writeEnvelope(ctx, client.conn, &client.writeMu, Envelope{
			Op: "device_status", DeviceID: id, DeviceName: name, Online: &on,
		})
	}
}

func (h *Hub) unregisterClient(client *hubClient) {
	var toNotify []struct {
		daemon *hubDaemon
		sid    string
	}
	h.mu.Lock()
	delete(h.clients, client)
	for sid, sess := range h.sessions {
		if sess.client == client {
			if d := h.daemons[sess.deviceID]; d != nil {
				toNotify = append(toNotify, struct {
					daemon *hubDaemon
					sid    string
				}{daemon: d, sid: sid})
			}
			delete(h.sessions, sid)
		}
	}
	h.mu.Unlock()

	for _, item := range toNotify {
		_ = writeEnvelope(context.Background(), item.daemon.conn, &item.daemon.writeMu, Envelope{
			Op:        "session_close",
			DeviceID:  item.daemon.deviceID,
			SessionID: item.sid,
			Error:     "client_disconnected",
		})
	}
}

func (h *Hub) staticWebHandler() http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodGet && r.Method != http.MethodHead {
			http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
			return
		}
		clean := strings.TrimPrefix(path.Clean("/"+r.URL.Path), "/")
		if clean == "" || clean == "." {
			clean = "index.html"
		}
		f, err := h.webFS.Open(clean)
		if err != nil {
			// SPA fallback to index.html for client-side routes without file extension.
			if !strings.Contains(path.Base(clean), ".") {
				clean = "index.html"
				f, err = h.webFS.Open(clean)
			}
			if err != nil {
				http.NotFound(w, r)
				return
			}
		}
		defer f.Close()
		info, err := f.Stat()
		if err != nil || info.IsDir() {
			if clean != "index.html" {
				if idx, ierr := h.webFS.Open("index.html"); ierr == nil {
					defer idx.Close()
					serveEmbeddedFile(w, r, "index.html", idx)
					return
				}
			}
			http.NotFound(w, r)
			return
		}
		serveEmbeddedFile(w, r, clean, f)
	})
}

func serveEmbeddedFile(w http.ResponseWriter, r *http.Request, name string, f fs.File) {
	data, err := io.ReadAll(f)
	if err != nil {
		log.Printf("relay static read %s: %v", name, err)
		http.Error(w, "read error", http.StatusInternalServerError)
		return
	}
	if ct := mime.TypeByExtension(path.Ext(name)); ct != "" {
		w.Header().Set("Content-Type", ct)
	}
	if name == "index.html" || name == "site.webmanifest" {
		w.Header().Set("Cache-Control", "no-cache")
	} else if strings.HasPrefix(name, "assets/") {
		w.Header().Set("Cache-Control", "public, max-age=31536000, immutable")
	}
	w.WriteHeader(http.StatusOK)
	if r.Method != http.MethodHead {
		_, _ = w.Write(data)
	}
}

// ErrSessionClosed indicates a tunnel session ended cleanly or was evicted.
var ErrSessionClosed = errors.New("relay session closed")
