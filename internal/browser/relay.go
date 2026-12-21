package browser

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/coder/websocket"
	"github.com/meow-club/clowder-ai-air/internal/applog"
)

const (
	DefaultIdleTimeout    = 3 * time.Minute
	DefaultMaxTabsSession = 6
	defaultCallTimeout    = 90 * time.Second
	reapScanInterval      = 15 * time.Second
)

// Config controls automatic resource cleanup for agent-owned browser tabs.
type Config struct {
	IdleTimeoutSec    int `json:"idleTimeoutSec"`    // 0 disables idle reaping; default 180 (3m)
	MaxTabsPerSession int `json:"maxTabsPerSession"` // 0 disables cap; default 6
}

// BrowserSummary describes one connected browser extension instance.
type BrowserSummary struct {
	ID           string    `json:"id"`
	Browser      string    `json:"browser"`
	Version      string    `json:"version"`
	ManagedCount int       `json:"managedCount"`
	ConnectedAt  time.Time `json:"connectedAt"`
}

// StatusSnapshot is returned by GET /api/v1/browser/status and `clowder browser status`.
type StatusSnapshot struct {
	Connected        bool             `json:"connected"`
	Browsers         []BrowserSummary `json:"browsers"`
	ManagedCount     int              `json:"managedCount"`
	ActiveSessions   int              `json:"activeSessions"`
	ExtensionID      string           `json:"extensionId"`
	ExtensionVersion string           `json:"extensionVersion"`
	ExtensionDir     string           `json:"extensionDir"`
	ExtensionWritten bool             `json:"extensionWritten"`
	Config           Config           `json:"config"`
}

type managedTabInfo struct {
	TabID      int    `json:"tabId"`
	SessionID  string `json:"sessionId"`
	LastUsedAt int64  `json:"lastUsedAt"`
}

type wsInbound struct {
	Type         string           `json:"type"`
	ID           string           `json:"id,omitempty"`
	Version      string           `json:"version,omitempty"`
	Browser      string           `json:"browser,omitempty"`
	ManagedCount int              `json:"managedCount,omitempty"`
	ManagedTabs  []managedTabInfo `json:"managedTabs,omitempty"`
	TabID        int              `json:"tabId,omitempty"`
	SessionID    string           `json:"sessionId,omitempty"`
	Reason       string           `json:"reason,omitempty"`
	Result       json.RawMessage  `json:"result,omitempty"`
	Error        *extCallError    `json:"error,omitempty"`
}

type extCallError struct {
	Code    string `json:"code"`
	Message string `json:"message"`
}

type wsResponse struct {
	Result json.RawMessage
	Err    *extCallError
}

type extConn struct {
	id           string
	conn         *websocket.Conn
	browser      string
	version      string
	connectedAt  time.Time
	managedCount int
	writeMu      sync.Mutex
}

func (c *extConn) sendJSON(ctx context.Context, payload any) error {
	b, err := json.Marshal(payload)
	if err != nil {
		return err
	}
	c.writeMu.Lock()
	defer c.writeMu.Unlock()
	wctx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	return c.conn.Write(wctx, websocket.MessageText, b)
}

type sessionState struct {
	id             string
	lastActivityAt time.Time
	// tabLastUsed tracks agent-owned tabs for this session for LRU eviction.
	tabLastUsed map[int]time.Time
	// lastSnapshots stores the last accessibility snapshot per tab for incremental diffing.
	lastSnapshots map[int]string
}

// Relay coordinates WebSocket connections from the Clowder Browser extension,
// relays MCP tool calls, tracks per-session tab ownership, and reaps stale tabs.
type Relay struct {
	mu       sync.Mutex
	conns    []*extConn
	chosen   map[string]*extConn // sessionID -> preferred browser conn
	pending  map[string]chan wsResponse
	sessions map[string]*sessionState
	cfg      Config
	nextID   atomic.Uint64
	connSeq  atomic.Uint64

	// allowAnyOrigin is true only in unit tests that connect via httptest without Chrome.
	allowAnyOrigin bool

	stopCh   chan struct{}
	stopOnce sync.Once
	wg       sync.WaitGroup
}

// NewRelay constructs a Relay and starts its background idle-reaper goroutine.
func NewRelay() *Relay {
	r := &Relay{
		chosen:   map[string]*extConn{},
		pending:  map[string]chan wsResponse{},
		sessions: map[string]*sessionState{},
		cfg: Config{
			IdleTimeoutSec:    int(DefaultIdleTimeout / time.Second),
			MaxTabsPerSession: DefaultMaxTabsSession,
		},
		stopCh: make(chan struct{}),
	}
	r.wg.Add(1)
	go r.reapLoop()
	return r
}

// Close stops background reaping and closes connected extension sockets.
func (r *Relay) Close() {
	r.stopOnce.Do(func() {
		close(r.stopCh)
	})
	r.wg.Wait()
	r.mu.Lock()
	conns := append([]*extConn(nil), r.conns...)
	r.conns = nil
	r.mu.Unlock()
	for _, c := range conns {
		_ = c.conn.Close(websocket.StatusGoingAway, "server shutting down")
	}
}

// Config returns a copy of the current auto-reap configuration.
func (r *Relay) Config() Config {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.cfg
}

// SetConfig updates idle timeout and max tabs per session.
func (r *Relay) SetConfig(cfg Config) Config {
	if cfg.IdleTimeoutSec < 0 {
		cfg.IdleTimeoutSec = 0
	}
	if cfg.IdleTimeoutSec > 3600 {
		cfg.IdleTimeoutSec = 3600
	}
	if cfg.MaxTabsPerSession < 0 {
		cfg.MaxTabsPerSession = 0
	}
	if cfg.MaxTabsPerSession > 50 {
		cfg.MaxTabsPerSession = 50
	}
	r.mu.Lock()
	r.cfg = cfg
	r.mu.Unlock()
	return cfg
}

// Status returns a live snapshot of connected browsers and managed tabs.
func (r *Relay) Status() StatusSnapshot {
	r.mu.Lock()
	browsers := make([]BrowserSummary, 0, len(r.conns))
	managedTotal := 0
	for _, c := range r.conns {
		browsers = append(browsers, BrowserSummary{
			ID:           c.id,
			Browser:      c.browser,
			Version:      c.version,
			ManagedCount: c.managedCount,
			ConnectedAt:  c.connectedAt,
		})
		managedTotal += c.managedCount
	}
	activeSessions := len(r.sessions)
	cfg := r.cfg
	r.mu.Unlock()

	extDir := DefaultDir()
	_, statErr := os.Stat(filepath.Join(extDir, "manifest.json"))

	return StatusSnapshot{
		Connected:        len(browsers) > 0,
		Browsers:         browsers,
		ManagedCount:     managedTotal,
		ActiveSessions:   activeSessions,
		ExtensionID:      ExtensionID,
		ExtensionVersion: ExtensionVersion(),
		ExtensionDir:     extDir,
		ExtensionWritten: statErr == nil,
		Config:           cfg,
	}
}

func isLoopbackAddr(remoteAddr string) bool {
	host, _, err := net.SplitHostPort(remoteAddr)
	if err != nil {
		host = remoteAddr
	}
	ip := net.ParseIP(strings.Trim(host, "[]"))
	return ip != nil && ip.IsLoopback()
}

// ServeWS handles GET /api/v1/browser/ws from the Clowder Browser Chrome extension.
func (r *Relay) ServeWS(w http.ResponseWriter, req *http.Request) {
	if !isLoopbackAddr(req.RemoteAddr) {
		http.Error(w, "browser extension socket only accepts local loopback connections", http.StatusForbidden)
		return
	}
	origin := req.Header.Get("Origin")
	if !r.allowAnyOrigin && origin != ExtensionOrigin {
		http.Error(w, "forbidden extension origin", http.StatusForbidden)
		return
	}

	ws, err := websocket.Accept(w, req, &websocket.AcceptOptions{
		InsecureSkipVerify: true, // Origin strictly validated above against ExtensionOrigin
	})
	if err != nil {
		return
	}
	ws.SetReadLimit(32 << 20) // 32 MiB to carry full-page PNG screenshots

	ec := &extConn{
		id:          fmt.Sprintf("b%d", r.connSeq.Add(1)),
		conn:        ws,
		browser:     "Chrome",
		connectedAt: time.Now().UTC(),
	}

	r.mu.Lock()
	r.conns = append(r.conns, ec)
	r.mu.Unlock()
	applog.Info("browser", "ext.connected", "conn", ec.id)

	var disconnectErr error
	defer func() {
		r.removeConn(ec)
		_ = ws.Close(websocket.StatusNormalClosure, "")
		applog.Info("browser", "ext.disconnected", "conn", ec.id, "err", disconnectErr)
	}()

	ctx := req.Context()
	for {
		_, data, err := ws.Read(ctx)
		if err != nil {
			disconnectErr = err
			return
		}
		var msg wsInbound
		if json.Unmarshal(data, &msg) != nil {
			continue
		}
		switch msg.Type {
		case "hello":
			r.mu.Lock()
			if msg.Browser != "" {
				ec.browser = msg.Browser
			}
			if msg.Version != "" {
				ec.version = msg.Version
			}
			ec.managedCount = msg.ManagedCount
			r.mu.Unlock()
		case "status":
			r.mu.Lock()
			ec.managedCount = msg.ManagedCount
			r.reconcileManagedTabsLocked(msg.ManagedTabs)
			r.mu.Unlock()
		case "tab_released":
			r.mu.Lock()
			if msg.SessionID != "" {
				if st := r.sessions[msg.SessionID]; st != nil {
					delete(st.tabLastUsed, msg.TabID)
					delete(st.lastSnapshots, msg.TabID)
				}
			} else {
				for _, st := range r.sessions {
					delete(st.tabLastUsed, msg.TabID)
					delete(st.lastSnapshots, msg.TabID)
				}
			}
			r.mu.Unlock()
		case "ping":
			_ = ec.sendJSON(ctx, map[string]any{"type": "pong"})
		case "result":
			r.mu.Lock()
			ch := r.pending[msg.ID]
			delete(r.pending, msg.ID)
			r.mu.Unlock()
			if ch != nil {
				ch <- wsResponse{Result: msg.Result, Err: msg.Error}
			}
		}
	}
}

func (r *Relay) reconcileManagedTabsLocked(tabs []managedTabInfo) {
	if tabs == nil {
		return
	}
	alive := make(map[int]bool, len(tabs))
	for _, t := range tabs {
		alive[t.TabID] = true
	}
	for sid, st := range r.sessions {
		for tabID := range st.tabLastUsed {
			if !alive[tabID] {
				delete(st.tabLastUsed, tabID)
				delete(st.lastSnapshots, tabID)
			}
		}
		if len(st.tabLastUsed) == 0 && time.Since(st.lastActivityAt) > time.Minute {
			delete(r.sessions, sid)
		}
	}
}

func (r *Relay) removeConn(ec *extConn) {
	r.mu.Lock()
	defer r.mu.Unlock()
	for i, c := range r.conns {
		if c == ec {
			r.conns = append(r.conns[:i], r.conns[i+1:]...)
			break
		}
	}
	for sid, chosen := range r.chosen {
		if chosen == ec {
			delete(r.chosen, sid)
		}
	}
}

func (r *Relay) pickConn(sessionID string) (*extConn, error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	if len(r.conns) == 0 {
		return nil, errors.New("Clowder Browser extension is not connected. Open Clowder → Library → MCP to install and load ~/Clowder Browser Extension in Chrome")
	}
	if chosen, ok := r.chosen[sessionID]; ok {
		for _, c := range r.conns {
			if c == chosen {
				return chosen, nil
			}
		}
	}
	// Default to the most recently connected browser
	return r.conns[len(r.conns)-1], nil
}

func (r *Relay) ensureSessionLocked(sessionID string) *sessionState {
	if sessionID == "" {
		sessionID = "default"
	}
	st, ok := r.sessions[sessionID]
	if !ok {
		st = &sessionState{
			id:            sessionID,
			tabLastUsed:   map[int]time.Time{},
			lastSnapshots: map[int]string{},
		}
		r.sessions[sessionID] = st
	}
	st.lastActivityAt = time.Now()
	return st
}

// Call invokes a browser tool in the extension for the given session, handles
// snapshot diffing, and enforces per-session LRU tab limits.
func (r *Relay) Call(ctx context.Context, sessionID, tool string, args map[string]any) (json.RawMessage, error) {
	if sessionID == "" {
		sessionID = "default"
	}
	if tool == "browser_tabs" {
		if action, _ := args["action"].(string); action == "browsers" {
			return r.listBrowsersResult()
		} else if action == "use" {
			target, _ := args["browser"].(string)
			return r.useBrowserResult(sessionID, target)
		}
	}

	ec, err := r.pickConn(sessionID)
	if err != nil {
		return nil, err
	}

	r.mu.Lock()
	r.ensureSessionLocked(sessionID)
	callID := fmt.Sprintf("c%d", r.nextID.Add(1))
	ch := make(chan wsResponse, 1)
	r.pending[callID] = ch
	r.mu.Unlock()

	defer func() {
		r.mu.Lock()
		delete(r.pending, callID)
		r.mu.Unlock()
	}()

	if err := ec.sendJSON(ctx, map[string]any{
		"type":      "call",
		"id":        callID,
		"sessionId": sessionID,
		"tool":      tool,
		"args":      args,
	}); err != nil {
		return nil, fmt.Errorf("send to browser extension: %w", err)
	}

	timer := time.NewTimer(defaultCallTimeout)
	defer timer.Stop()

	var resp wsResponse
	select {
	case resp = <-ch:
	case <-timer.C:
		return nil, errors.New("browser extension call timed out")
	case <-ctx.Done():
		return nil, ctx.Err()
	}

	if resp.Err != nil {
		return nil, fmt.Errorf("%s: %s", resp.Err.Code, resp.Err.Message)
	}

	// Post-process result: track tab ownership, enforce maxTabs LRU eviction, and diff snapshots
	return r.postProcessResult(ctx, ec, sessionID, resp.Result), nil
}

type extToolResult struct {
	TabID        int              `json:"tabId,omitempty"`
	OwnedTabID   int              `json:"ownedTabId,omitempty"`
	ClosedTabIDs []int            `json:"closedTabIds,omitempty"`
	URL          string           `json:"url,omitempty"`
	Title        string           `json:"title,omitempty"`
	Snapshot     string           `json:"snapshot,omitempty"`
	FullSnapshot bool             `json:"fullSnapshot,omitempty"`
	Text         string           `json:"text,omitempty"`
	Dialog       map[string]any   `json:"dialog,omitempty"`
	Image        *extImagePayload `json:"image,omitempty"`
}

type extImagePayload struct {
	MimeType string `json:"mimeType"`
	Data     string `json:"data"`
}

func (r *Relay) postProcessResult(ctx context.Context, ec *extConn, sessionID string, raw json.RawMessage) json.RawMessage {
	var parsed extToolResult
	if json.Unmarshal(raw, &parsed) != nil {
		return raw
	}

	var evictIDs []int
	r.mu.Lock()
	st := r.ensureSessionLocked(sessionID)

	for _, closedID := range parsed.ClosedTabIDs {
		delete(st.tabLastUsed, closedID)
		delete(st.lastSnapshots, closedID)
	}

	if parsed.OwnedTabID > 0 {
		st.tabLastUsed[parsed.OwnedTabID] = time.Now()
		// Layer 3 auto-reap: enforce per-session max tab limit via LRU eviction
		maxTabs := r.cfg.MaxTabsPerSession
		if maxTabs > 0 && len(st.tabLastUsed) > maxTabs {
			type tabAge struct {
				id   int
				used time.Time
			}
			var others []tabAge
			for tid, ts := range st.tabLastUsed {
				if tid == parsed.OwnedTabID {
					continue
				}
				others = append(others, tabAge{id: tid, used: ts})
			}
			sort.Slice(others, func(i, j int) bool { return others[i].used.Before(others[j].used) })
			excess := len(st.tabLastUsed) - maxTabs
			for i := 0; i < excess && i < len(others); i++ {
				evictIDs = append(evictIDs, others[i].id)
				delete(st.tabLastUsed, others[i].id)
				delete(st.lastSnapshots, others[i].id)
			}
		}
	}

	// Incremental snapshot diffing when not forced to full snapshot
	if parsed.Snapshot != "" && parsed.TabID > 0 {
		prev := st.lastSnapshots[parsed.TabID]
		st.lastSnapshots[parsed.TabID] = parsed.Snapshot
		if !parsed.FullSnapshot && prev != "" {
			if diffed, ok := diffSnapshots(prev, parsed.Snapshot); ok {
				parsed.Snapshot = diffed
			}
		}
	}
	r.mu.Unlock()

	if len(evictIDs) > 0 {
		go func() {
			rctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
			defer cancel()
			_ = ec.sendJSON(rctx, map[string]any{
				"type":   "reap_tabs",
				"tabIds": evictIDs,
			})
		}()
	}

	out, err := json.Marshal(parsed)
	if err != nil {
		return raw
	}
	return out
}

func (r *Relay) listBrowsersResult() (json.RawMessage, error) {
	r.mu.Lock()
	var lines []string
	for _, c := range r.conns {
		lines = append(lines, fmt.Sprintf("%s %s (v%s, %d managed tabs)", c.id, c.browser, c.version, c.managedCount))
	}
	r.mu.Unlock()
	text := "(no browser connected)"
	if len(lines) > 0 {
		text = strings.Join(lines, "\n")
	}
	return json.Marshal(extToolResult{Text: text})
}

func (r *Relay) useBrowserResult(sessionID, target string) (json.RawMessage, error) {
	target = strings.TrimSpace(target)
	r.mu.Lock()
	defer r.mu.Unlock()
	for _, c := range r.conns {
		if c.id == target || strings.EqualFold(c.browser, target) {
			r.chosen[sessionID] = c
			return json.Marshal(extToolResult{Text: fmt.Sprintf("Using %s (%s).", c.browser, c.id)})
		}
	}
	return nil, fmt.Errorf("BAD_ARGS: browser %q not found", target)
}

// CloseSession immediately reaps all agent-owned tabs belonging to sessionID
// (Layer 1 auto-reap: invoked when a `clowder mcp browser` stdio process exits).
func (r *Relay) CloseSession(ctx context.Context, sessionID string) int {
	if sessionID == "" {
		return 0
	}
	r.mu.Lock()
	delete(r.sessions, sessionID)
	delete(r.chosen, sessionID)
	conns := append([]*extConn(nil), r.conns...)
	r.mu.Unlock()

	closed := 0
	for _, ec := range conns {
		closed += r.sendReapAndCount(ctx, ec, map[string]any{
			"type":      "reap_session",
			"sessionId": sessionID,
		})
	}
	return closed
}

// CleanAll immediately closes every agent-owned tab across all connected browsers.
func (r *Relay) CleanAll(ctx context.Context) int {
	r.mu.Lock()
	r.sessions = map[string]*sessionState{}
	conns := append([]*extConn(nil), r.conns...)
	r.mu.Unlock()

	closed := 0
	for _, ec := range conns {
		closed += r.sendReapAndCount(ctx, ec, map[string]any{
			"type": "clean_all",
		})
	}
	return closed
}

func (r *Relay) sendReapAndCount(ctx context.Context, ec *extConn, payload map[string]any) int {
	callID := fmt.Sprintf("r%d", r.nextID.Add(1))
	payload["id"] = callID
	ch := make(chan wsResponse, 1)
	r.mu.Lock()
	r.pending[callID] = ch
	r.mu.Unlock()
	defer func() {
		r.mu.Lock()
		delete(r.pending, callID)
		r.mu.Unlock()
	}()

	if err := ec.sendJSON(ctx, payload); err != nil {
		return 0
	}
	timer := time.NewTimer(5 * time.Second)
	defer timer.Stop()
	select {
	case resp := <-ch:
		var res struct {
			ClosedTabIDs []int `json:"closedTabIds"`
		}
		if json.Unmarshal(resp.Result, &res) == nil {
			return len(res.ClosedTabIDs)
		}
	case <-timer.C:
	case <-ctx.Done():
	}
	return 0
}

// reapLoop implements Layer 2 auto-reap: closes agent-owned tabs whose session
// has been idle longer than cfg.IdleTimeoutSec.
func (r *Relay) reapLoop() {
	defer r.wg.Done()
	ticker := time.NewTicker(reapScanInterval)
	defer ticker.Stop()
	for {
		select {
		case <-r.stopCh:
			return
		case <-ticker.C:
			r.reapIdleSessions(time.Now())
		}
	}
}

func (r *Relay) reapIdleSessions(now time.Time) int {
	r.mu.Lock()
	idleSec := r.cfg.IdleTimeoutSec
	if idleSec <= 0 {
		r.mu.Unlock()
		return 0
	}
	cutoff := now.Add(-time.Duration(idleSec) * time.Second)
	var expired []string
	for sid, st := range r.sessions {
		if st.lastActivityAt.Before(cutoff) {
			expired = append(expired, sid)
			delete(r.sessions, sid)
			delete(r.chosen, sid)
		}
	}
	conns := append([]*extConn(nil), r.conns...)
	r.mu.Unlock()

	if len(expired) == 0 || len(conns) == 0 {
		return 0
	}
	closed := 0
	ctx, cancel := context.WithTimeout(context.Background(), 8*time.Second)
	defer cancel()
	for _, sid := range expired {
		for _, ec := range conns {
			closed += r.sendReapAndCount(ctx, ec, map[string]any{
				"type":      "reap_session",
				"sessionId": sid,
			})
		}
	}
	if closed > 0 {
		applog.Info("browser", "tabs.reaped", "tabs", closed, "sessions", len(expired))
	}
	return closed
}
