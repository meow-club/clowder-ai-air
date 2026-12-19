package relay

import (
	"bytes"
	"compress/gzip"
	"context"
	"crypto/ecdh"
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net/http"
	"net/http/httptest"
	"net/url"
	"path"
	"strings"
	"sync"
	"time"

	"github.com/coder/websocket"
)

type remoteTunnelCtxKey struct{}

// IsRemoteTunnel reports whether an HTTP request arrived via an authenticated E2EE relay tunnel.
func IsRemoteTunnel(ctx context.Context) bool {
	v, _ := ctx.Value(remoteTunnelCtxKey{}).(bool)
	return v
}

// WithRemoteTunnel marks ctx as originating from an authenticated relay tunnel.
func WithRemoteTunnel(ctx context.Context) context.Context {
	return context.WithValue(ctx, remoteTunnelCtxKey{}, true)
}

// Manager runs inside the local Clowder daemon, maintaining the outbound E2EE tunnel
// to the official (or custom self-hosted) relay and handling pairing & remote dispatch.
type Manager struct {
	store        *configStore
	localHandler http.Handler
	version      string

	mu         sync.RWMutex
	running    bool
	connected  bool
	lastError  string
	loopCancel context.CancelFunc
	loopDone   chan struct{}
	connCancel context.CancelFunc
	writeMu    sync.Mutex
	activeConn *websocket.Conn
	sessions   map[string]*daemonSession
	onPairedFn func(client PairedClient)
	onStatusFn func(StatusView)
}

type daemonSession struct {
	sessionID string
	clientID  string
	cipher    *SessionCipher
	mu        sync.Mutex
	sseCancel map[string]context.CancelFunc
	closed    bool
}

func (s *daemonSession) closeAllSSE() {
	s.mu.Lock()
	s.closed = true
	cancels := s.sseCancel
	s.sseCancel = nil
	s.mu.Unlock()
	for _, fn := range cancels {
		fn()
	}
}

// NewManager initializes the daemon relay manager backed by <dataDir>/relay.json.
func NewManager(configPath string, localHandler http.Handler, version string) (*Manager, error) {
	cs, err := newConfigStore(configPath)
	if err != nil {
		return nil, err
	}
	return &Manager{
		store:        cs,
		localHandler: localHandler,
		version:      version,
		sessions:     make(map[string]*daemonSession),
	}, nil
}

// SetStatusObserver sets an optional callback invoked whenever connection or pairing state changes.
func (m *Manager) SetStatusObserver(fn func(StatusView)) {
	m.mu.Lock()
	m.onStatusFn = fn
	m.mu.Unlock()
}

// SetPairedObserver sets an optional callback invoked when a new phone finishes QR pairing.
func (m *Manager) SetPairedObserver(fn func(PairedClient)) {
	m.mu.Lock()
	m.onPairedFn = fn
	m.mu.Unlock()
}

// Start begins maintaining the outbound relay connection if enabled in relay.json.
func (m *Manager) Start() {
	cfg, _ := m.store.snapshot()
	if cfg.Enabled && EffectiveRelayURL(cfg.RelayURL) != "" {
		m.ensureLoopRunning()
	}
}

// Close stops the relay connection and terminates all active remote sessions (safe for hot handover).
func (m *Manager) Close() {
	m.stopLoop()
}

// Status returns the safe public view of relay configuration, connection state, and paired clients.
func (m *Manager) Status() StatusView {
	cfg, id := m.store.snapshot()
	m.mu.RLock()
	connected := m.connected
	lastErr := m.lastError
	activeSess := len(m.sessions)
	m.mu.RUnlock()

	devID := id.DeviceID()
	clients := cfg.Clients
	if clients == nil {
		clients = []PairedClient{}
	}
	usingCustom := IsCustomRelayURL(cfg.RelayURL)
	customURL := ""
	hasToken := false
	if usingCustom {
		customURL = NormalizeRelayHTTPBase(cfg.RelayURL)
		hasToken = cfg.Token != ""
	}
	return StatusView{
		Enabled:         cfg.Enabled,
		Connected:       connected,
		LastError:       lastErr,
		RelayURL:        EffectiveRelayURL(cfg.RelayURL),
		DefaultRelayURL: DefaultRelayHTTPBase(),
		CustomRelayURL:  customURL,
		UsingCustom:     usingCustom,
		HasToken:        hasToken,
		DeviceID:        devID,
		Fingerprint:     FormatFingerprint(devID),
		DeviceName:      cfg.DeviceName,
		ActiveSessions:  activeSess,
		Clients:         clients,
	}
}

// UpdateConfig persists relay settings and reconciles the outbound connection immediately.
func (m *Manager) UpdateConfig(enabled *bool, relayURL *string, token *string, deviceName *string) (StatusView, error) {
	cfg, err := m.store.UpdateConfig(enabled, relayURL, token, deviceName)
	if err != nil {
		return StatusView{}, err
	}
	m.stopLoop()
	if cfg.Enabled && EffectiveRelayURL(cfg.RelayURL) != "" {
		m.ensureLoopRunning()
	} else {
		m.mu.Lock()
		m.lastError = ""
		m.connected = false
		m.mu.Unlock()
		m.notifyStatus()
	}
	return m.Status(), nil
}

// CreatePairing generates a 5-minute single-use QR pairing code.
func (m *Manager) CreatePairing() (ActivePairing, error) {
	return m.store.CreatePairing()
}

// RevokeClient revokes a paired phone and immediately drops any live E2EE sessions from it.
func (m *Manager) RevokeClient(clientID string) error {
	if err := m.store.RevokeClient(clientID); err != nil {
		return err
	}
	var toDrop []*daemonSession
	m.mu.Lock()
	for sid, sess := range m.sessions {
		if sess.clientID == clientID {
			toDrop = append(toDrop, sess)
			delete(m.sessions, sid)
		}
	}
	conn := m.activeConn
	m.mu.Unlock()

	for _, sess := range toDrop {
		sess.closeAllSSE()
		if conn != nil {
			_ = writeEnvelope(context.Background(), conn, &m.writeMu, Envelope{
				Op:        "session_close",
				SessionID: sess.sessionID,
				Error:     "client_revoked",
			})
		}
	}
	m.notifyStatus()
	return nil
}

// RenameClient renames a paired phone.
func (m *Manager) RenameClient(clientID, name string) error {
	if err := m.store.RenameClient(clientID, name); err != nil {
		return err
	}
	m.notifyStatus()
	return nil
}

func (m *Manager) notifyStatus() {
	m.mu.RLock()
	fn := m.onStatusFn
	m.mu.RUnlock()
	if fn != nil {
		fn(m.Status())
	}
}

func (m *Manager) ensureLoopRunning() {
	m.mu.Lock()
	if m.running {
		m.mu.Unlock()
		return
	}
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	m.running = true
	m.loopCancel = cancel
	m.loopDone = done
	m.mu.Unlock()

	go func() {
		defer close(done)
		m.connectLoop(ctx)
	}()
}

func (m *Manager) stopLoop() {
	m.mu.Lock()
	loopCancel := m.loopCancel
	loopDone := m.loopDone
	connCancel := m.connCancel
	conn := m.activeConn
	m.running = false
	m.connected = false
	m.loopCancel = nil
	m.loopDone = nil
	m.connCancel = nil
	m.activeConn = nil
	sessions := m.sessions
	m.sessions = make(map[string]*daemonSession)
	m.mu.Unlock()

	if loopCancel != nil {
		loopCancel()
	}
	if connCancel != nil {
		connCancel()
	}
	if conn != nil {
		_ = conn.Close(websocket.StatusNormalClosure, "shutdown")
	}
	for _, s := range sessions {
		s.closeAllSSE()
	}
	if loopDone != nil {
		<-loopDone
	}
}

func (m *Manager) connectLoop(ctx context.Context) {
	backoff := 1 * time.Second
	for {
		if ctx.Err() != nil {
			return
		}
		cfg, id := m.store.snapshot()
		effURL := EffectiveRelayURL(cfg.RelayURL)
		if !cfg.Enabled || effURL == "" {
			return
		}
		wasConnected, err := m.runSingleConn(ctx, cfg, effURL, id)
		if ctx.Err() != nil {
			return
		}
		if wasConnected {
			// Reset backoff after any healthy registered session so transient drops recover immediately.
			backoff = 1 * time.Second
		}
		if err != nil {
			m.mu.Lock()
			m.connected = false
			m.lastError = err.Error()
			m.mu.Unlock()
			m.notifyStatus()
			log.Printf("relay: disconnected (%v), retrying in %s", err, backoff)
		}
		select {
		case <-ctx.Done():
			return
		case <-time.After(backoff):
		}
		backoff *= 2
		if backoff > 20*time.Second {
			backoff = 20 * time.Second
		}
	}
}

func (m *Manager) runSingleConn(parentCtx context.Context, cfg Config, effURL string, id *IdentityKey) (bool, error) {
	wsURL := BuildDaemonWSURL(effURL)
	if wsURL == "" {
		return false, ErrInvalidRelayURL
	}
	ctx, cancel := context.WithCancel(parentCtx)
	defer cancel()

	dialOpts := &websocket.DialOptions{}
	if IsCustomRelayURL(cfg.RelayURL) && cfg.Token != "" {
		dialOpts.HTTPHeader = http.Header{
			"Authorization": []string{"Bearer " + cfg.Token},
		}
	}

	dialCtx, dialCancel := context.WithTimeout(ctx, 12*time.Second)
	conn, _, err := websocket.Dial(dialCtx, wsURL, dialOpts)
	dialCancel()
	if err != nil {
		return false, fmt.Errorf("连接中继失败: %w", err)
	}
	conn.SetReadLimit(wsReadLimit)
	defer func() { _ = conn.Close(websocket.StatusNormalClosure, "") }()

	// Step 1: Receive challenge and sign deviceId registration.
	chCtx, chCancel := context.WithTimeout(ctx, registerTimeout)
	chEnv, err := readEnvelope(chCtx, conn)
	chCancel()
	if err != nil || chEnv.Op != "challenge" || chEnv.Nonce == "" {
		return false, fmt.Errorf("中继握手异常")
	}

	devID := id.DeviceID()
	sig, err := id.Sign(BuildRegisterTranscript(devID, chEnv.Nonce))
	if err != nil {
		return false, err
	}
	if err := writeEnvelope(ctx, conn, &m.writeMu, Envelope{
		Op:         "register",
		DeviceID:   devID,
		DeviceName: cfg.DeviceName,
		SignPub:    B64U(id.PublicBytes()),
		Sig:        B64U(sig),
	}); err != nil {
		return false, err
	}

	ackCtx, ackCancel := context.WithTimeout(ctx, registerTimeout)
	ackEnv, err := readEnvelope(ackCtx, conn)
	ackCancel()
	if err != nil {
		return false, err
	}
	if ackEnv.Op != "registered" {
		if ackEnv.Error != "" {
			return false, errors.New(ackEnv.Error)
		}
		return false, errors.New("中继拒绝注册")
	}

	m.mu.Lock()
	m.activeConn = conn
	m.connCancel = cancel
	m.connected = true
	m.lastError = ""
	m.mu.Unlock()
	m.notifyStatus()
	log.Printf("relay: connected to %s as %s (%s)", effURL, cfg.DeviceName, devID)

	startPingLoop(ctx, conn, cancel)

	defer func() {
		m.mu.Lock()
		if m.activeConn == conn {
			m.activeConn = nil
			m.connCancel = nil
		}
		m.connected = false
		sessions := m.sessions
		m.sessions = make(map[string]*daemonSession)
		m.mu.Unlock()
		for _, s := range sessions {
			s.closeAllSSE()
		}
		m.notifyStatus()
	}()

	for {
		env, err := readEnvelope(ctx, conn)
		if err != nil {
			return true, err
		}
		switch env.Op {
		case "hs_init":
			m.handleHandshakeInit(ctx, conn, cfg, id, env)
		case "frame":
			m.handleEncryptedFrame(ctx, conn, env)
		case "session_close":
			m.closeSession(env.SessionID)
		}
	}
}

func (m *Manager) closeSession(sessionID string) {
	if sessionID == "" {
		return
	}
	m.mu.Lock()
	sess := m.sessions[sessionID]
	delete(m.sessions, sessionID)
	m.mu.Unlock()
	if sess != nil {
		sess.closeAllSSE()
		m.notifyStatus()
	}
}

func (m *Manager) sendSessionError(ctx context.Context, conn *websocket.Conn, sessionID, msg string) {
	_ = writeEnvelope(ctx, conn, &m.writeMu, Envelope{
		Op:        "error",
		SessionID: sessionID,
		Error:     msg,
	})
}

func (m *Manager) handleHandshakeInit(ctx context.Context, conn *websocket.Conn, cfg Config, id *IdentityKey, env Envelope) {
	if env.SessionID == "" || len(env.Payload) == 0 {
		return
	}
	var initMsg HandshakeInit
	if err := json.Unmarshal(env.Payload, &initMsg); err != nil {
		m.sendSessionError(ctx, conn, env.SessionID, "invalid handshake payload")
		return
	}
	clientPubRaw, err := DecodeB64U(initMsg.ClientSignPub)
	if err != nil {
		m.sendSessionError(ctx, conn, env.SessionID, "invalid client public key")
		return
	}
	if initMsg.ClientID == "" || initMsg.ClientID != KeyIDFromPublicBytes(clientPubRaw) {
		m.sendSessionError(ctx, conn, env.SessionID, "client id mismatch")
		return
	}
	sigRaw, err := DecodeB64U(initMsg.Sig)
	if err != nil {
		m.sendSessionError(ctx, conn, env.SessionID, "invalid client signature")
		return
	}
	devID := id.DeviceID()
	t1 := BuildHandshakeInitTranscript(devID, initMsg.ClientID, initMsg.ClientEphPub, initMsg.ClientNonce)
	if !VerifyRawSignature(clientPubRaw, t1, sigRaw) {
		m.sendSessionError(ctx, conn, env.SessionID, "client signature verification failed")
		return
	}

	var pairProof []byte
	if initMsg.PairProof != "" {
		pairProof, _ = DecodeB64U(initMsg.PairProof)
	}
	newlyPaired, authErr := m.store.AuthenticateClient(initMsg.ClientID, initMsg.ClientSignPub, initMsg.ClientName, t1, pairProof)
	if authErr != nil {
		m.sendSessionError(ctx, conn, env.SessionID, authErr.Error())
		return
	}

	clientEphRaw, err := DecodeB64U(initMsg.ClientEphPub)
	if err != nil {
		m.sendSessionError(ctx, conn, env.SessionID, "invalid ephemeral key")
		return
	}
	daemonEph, err := ecdh.P256().GenerateKey(rand.Reader)
	if err != nil {
		m.sendSessionError(ctx, conn, env.SessionID, "ephemeral keygen failed")
		return
	}
	daemonNonce, err := RandomBytes(16)
	if err != nil {
		m.sendSessionError(ctx, conn, env.SessionID, "nonce gen failed")
		return
	}
	daemonEphB64 := B64U(daemonEph.PublicKey().Bytes())
	daemonNonceB64 := B64U(daemonNonce)

	t2 := BuildHandshakeRespTranscript(devID, initMsg.ClientID, initMsg.ClientEphPub, initMsg.ClientNonce, daemonEphB64, daemonNonceB64)
	respSig, err := id.Sign(t2)
	if err != nil {
		m.sendSessionError(ctx, conn, env.SessionID, "sign resp failed")
		return
	}

	cipherObj, err := DeriveSessionCipher(env.SessionID, daemonEph, clientEphRaw, t2, true)
	if err != nil {
		m.sendSessionError(ctx, conn, env.SessionID, "derive session key failed")
		return
	}

	curCfg, _ := m.store.snapshot()
	resp := HandshakeResp{
		DeviceID:      devID,
		DeviceName:    curCfg.DeviceName,
		DaemonVersion: m.version,
		DaemonEphPub:  daemonEphB64,
		DaemonNonce:   daemonNonceB64,
		Paired:        newlyPaired,
		Sig:           B64U(respSig),
	}
	respRaw, _ := json.Marshal(resp)

	sess := &daemonSession{
		sessionID: env.SessionID,
		clientID:  initMsg.ClientID,
		cipher:    cipherObj,
		sseCancel: make(map[string]context.CancelFunc),
	}
	m.mu.Lock()
	if prev := m.sessions[env.SessionID]; prev != nil {
		prev.closeAllSSE()
	}
	m.sessions[env.SessionID] = sess
	m.mu.Unlock()

	if err := writeEnvelope(ctx, conn, &m.writeMu, Envelope{
		Op:        "hs_resp",
		DeviceID:  devID,
		SessionID: env.SessionID,
		Payload:   respRaw,
	}); err != nil {
		m.closeSession(env.SessionID)
		return
	}

	if newlyPaired {
		m.mu.RLock()
		onPaired := m.onPairedFn
		m.mu.RUnlock()
		if onPaired != nil {
			for _, c := range curCfg.Clients {
				if c.ClientID == initMsg.ClientID {
					onPaired(c)
					break
				}
			}
		}
	}
	m.notifyStatus()
}

func (m *Manager) sendEncryptedFrame(ctx context.Context, conn *websocket.Conn, sess *daemonSession, tf TunnelFrame) error {
	pt, err := json.Marshal(tf)
	if err != nil {
		return err
	}
	seq, ct := sess.cipher.Seal(pt)
	return writeEnvelope(ctx, conn, &m.writeMu, Envelope{
		Op:        "frame",
		SessionID: sess.sessionID,
		Seq:       seq,
		Ct:        base64.StdEncoding.EncodeToString(ct),
	})
}

func (m *Manager) handleEncryptedFrame(ctx context.Context, conn *websocket.Conn, env Envelope) {
	m.mu.RLock()
	sess := m.sessions[env.SessionID]
	m.mu.RUnlock()
	if sess == nil {
		return
	}
	ct, err := base64.StdEncoding.DecodeString(env.Ct)
	if err != nil {
		m.closeSession(env.SessionID)
		return
	}
	pt, err := sess.cipher.Open(env.Seq, ct)
	if err != nil {
		// Replay or tampered ciphertext — terminate session immediately.
		m.closeSession(env.SessionID)
		_ = writeEnvelope(ctx, conn, &m.writeMu, Envelope{
			Op:        "session_close",
			SessionID: env.SessionID,
			Error:     "decryption_failed",
		})
		return
	}
	var tf TunnelFrame
	if err := json.Unmarshal(pt, &tf); err != nil {
		return
	}

	switch tf.Type {
	case "ping":
		_ = m.sendEncryptedFrame(ctx, conn, sess, TunnelFrame{Type: "pong", ID: tf.ID})
	case "http_req":
		go m.dispatchHTTP(ctx, conn, sess, tf)
	case "sse_open":
		go m.dispatchSSE(ctx, conn, sess, tf)
	case "sse_close":
		sess.mu.Lock()
		cancel := sess.sseCancel[tf.ID]
		delete(sess.sseCancel, tf.ID)
		sess.mu.Unlock()
		if cancel != nil {
			cancel()
		}
	}
}

// isAllowedRemotePath restricts tunneled requests strictly to safe Clowder UI API endpoints.
func isAllowedRemotePath(method, rawPath string) bool {
	// Strip query string before checking path prefix.
	p := rawPath
	if idx := strings.IndexByte(p, '?'); idx >= 0 {
		p = p[:idx]
	}
	if decoded, err := url.PathUnescape(p); err == nil {
		p = decoded
	}
	clean := path.Clean("/" + p)
	if !strings.HasPrefix(clean, "/api/v1/") && !strings.HasPrefix(clean, "/avatars/") {
		return false
	}
	// Block local-only OS/host/handover/MCP endpoints from remote tunnel.
	blockedPrefixes := []string{
		"/api/v1/local/",
		"/api/v1/memory",
    "/api/v1/storage",
		"/api/v1/browser/",
		"/api/v1/web-search/mcp",
		"/api/v1/fs/pick-",
		"/api/v1/fs/reveal",
		"/api/v1/fs/open",
		"/api/v1/fs/clipboard",
	}
	for _, b := range blockedPrefixes {
		if strings.HasPrefix(clean, b) {
			return false
		}
	}
	// Allow read-only relay status from phone, block mutating host relay settings remotely.
	if strings.HasPrefix(clean, "/api/v1/relay") && method != http.MethodGet {
		return false
	}
	return true
}

func (m *Manager) dispatchHTTP(ctx context.Context, conn *websocket.Conn, sess *daemonSession, tf TunnelFrame) {
	if m.localHandler == nil {
		_ = m.sendEncryptedFrame(ctx, conn, sess, TunnelFrame{
			Type:   "http_res",
			ID:     tf.ID,
			Status: http.StatusServiceUnavailable,
			Error:  "local handler unavailable",
		})
		return
	}
	method := strings.ToUpper(strings.TrimSpace(tf.Method))
	if method == "" {
		method = http.MethodGet
	}
	if !isAllowedRemotePath(method, tf.Path) {
		_ = m.sendEncryptedFrame(ctx, conn, sess, TunnelFrame{
			Type:   "http_res",
			ID:     tf.ID,
			Status: http.StatusForbidden,
			Headers: map[string]string{
				"Content-Type": "application/json",
			},
			BodyB64: base64.StdEncoding.EncodeToString([]byte(`{"error":"endpoint blocked over remote tunnel"}`)),
		})
		return
	}

	var body io.Reader
	if tf.BodyB64 != "" {
		raw, err := base64.StdEncoding.DecodeString(tf.BodyB64)
		if err != nil {
			_ = m.sendEncryptedFrame(ctx, conn, sess, TunnelFrame{
				Type:   "http_res",
				ID:     tf.ID,
				Status: http.StatusBadRequest,
				Error:  "invalid base64 body",
			})
			return
		}
		body = bytes.NewReader(raw)
	}

	reqCtx := WithRemoteTunnel(ctx)
	req, err := http.NewRequestWithContext(reqCtx, method, "http://127.0.0.1"+tf.Path, body)
	if err != nil {
		_ = m.sendEncryptedFrame(ctx, conn, sess, TunnelFrame{
			Type:   "http_res",
			ID:     tf.ID,
			Status: http.StatusBadRequest,
			Error:  err.Error(),
		})
		return
	}
	req.Host = "127.0.0.1"
	req.RemoteAddr = "127.0.0.1:0"
	acceptGzip := false
	for k, v := range tf.Headers {
		lk := strings.ToLower(k)
		if lk == "x-clowder-accept-gzip" {
			acceptGzip = strings.TrimSpace(v) == "1"
			continue
		}
		if lk == "origin" || lk == "host" || lk == "referer" {
			continue
		}
		req.Header.Set(k, v)
	}

	rec := httptest.NewRecorder()
	m.localHandler.ServeHTTP(rec, req)

	respHeaders := make(map[string]string)
	for _, k := range []string{"Content-Type", "Cache-Control", "ETag"} {
		if v := rec.Header().Get(k); v != "" {
			respHeaders[k] = v
		}
	}
	resFrame := TunnelFrame{
		Type:    "http_res",
		ID:      tf.ID,
		Status:  rec.Code,
		Headers: respHeaders,
	}
	if rec.Body.Len() > 0 {
		rawBody := rec.Body.Bytes()
		if acceptGzip && len(rawBody) >= 1024 {
			var gzBuf bytes.Buffer
			if zw, err := gzip.NewWriterLevel(&gzBuf, gzip.BestSpeed); err == nil {
				_, wErr := zw.Write(rawBody)
				cErr := zw.Close()
				if wErr == nil && cErr == nil && gzBuf.Len() < len(rawBody) {
					resFrame.BodyEnc = "gzip"
					rawBody = gzBuf.Bytes()
				}
			}
		}
		resFrame.BodyB64 = base64.StdEncoding.EncodeToString(rawBody)
	}
	_ = m.sendEncryptedFrame(ctx, conn, sess, resFrame)
}

func (m *Manager) dispatchSSE(ctx context.Context, conn *websocket.Conn, sess *daemonSession, tf TunnelFrame) {
	if m.localHandler == nil || !isAllowedRemotePath(http.MethodGet, tf.Path) {
		_ = m.sendEncryptedFrame(ctx, conn, sess, TunnelFrame{
			Type:  "sse_close",
			ID:    tf.ID,
			Error: "forbidden",
		})
		return
	}
	sseCtx, sseCancel := context.WithCancel(WithRemoteTunnel(ctx))
	sess.mu.Lock()
	if sess.closed {
		sess.mu.Unlock()
		sseCancel()
		return
	}
	if prev := sess.sseCancel[tf.ID]; prev != nil {
		prev()
	}
	sess.sseCancel[tf.ID] = sseCancel
	sess.mu.Unlock()

	defer func() {
		sseCancel()
		sess.mu.Lock()
		if sess.sseCancel != nil {
			delete(sess.sseCancel, tf.ID)
		}
		sess.mu.Unlock()
		_ = m.sendEncryptedFrame(ctx, conn, sess, TunnelFrame{
			Type: "sse_close",
			ID:   tf.ID,
		})
	}()

	req, err := http.NewRequestWithContext(sseCtx, http.MethodGet, "http://127.0.0.1"+tf.Path, nil)
	if err != nil {
		return
	}
	req.Host = "127.0.0.1"
	req.RemoteAddr = "127.0.0.1:0"
	req.Header.Set("Accept", "text/event-stream")

	w := &tunnelSSEWriter{
		header: make(http.Header),
		sendChunk: func(chunk string) error {
			return m.sendEncryptedFrame(sseCtx, conn, sess, TunnelFrame{
				Type:  "sse_chunk",
				ID:    tf.ID,
				Chunk: chunk,
			})
		},
		onErr: sseCancel,
	}
	m.localHandler.ServeHTTP(w, req)
}

type tunnelSSEWriter struct {
	header    http.Header
	code      int
	sendChunk func(string) error
	onErr     func()
}

func (w *tunnelSSEWriter) Header() http.Header { return w.header }
func (w *tunnelSSEWriter) WriteHeader(code int) {
	if w.code == 0 {
		w.code = code
	}
}
func (w *tunnelSSEWriter) Write(p []byte) (int, error) {
	if len(p) == 0 {
		return 0, nil
	}
	if err := w.sendChunk(string(p)); err != nil {
		if w.onErr != nil {
			w.onErr()
		}
		return 0, err
	}
	return len(p), nil
}
func (w *tunnelSSEWriter) Flush() {}
