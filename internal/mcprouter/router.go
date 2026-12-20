package mcprouter

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/library"
	"github.com/meow-club/clowder-ai-air/internal/mcpstdio"
	"github.com/meow-club/clowder-ai-air/internal/netproxy"
	"github.com/meow-club/clowder-ai-air/internal/procutil"
)

const cacheFileName = "mcp-router-cache.json"

// Service aggregates Library MCP servers behind a single loopback MCP endpoint.
type Service struct {
	libMgr    *library.Manager
	cachePath string

	mu    sync.Mutex
	pool  map[string]*mcpBackend
	cache map[string]CachedServerCard

	stopCh   chan struct{}
	stopOnce sync.Once
}

// NewService creates an MCP Router service bound to libMgr and starts its idle reaper.
func NewService(libMgr *library.Manager) *Service {
	s := &Service{
		libMgr:    libMgr,
		cachePath: filepath.Join(libMgr.Dir(), cacheFileName),
		pool:      make(map[string]*mcpBackend),
		cache:     make(map[string]CachedServerCard),
		stopCh:    make(chan struct{}),
	}
	s.loadCache()
	libMgr.SetRouterHooks(func() { s.Prune() }, s.Stats)
	go s.reapLoop()
	return s
}

func (s *Service) reapLoop() {
	ticker := time.NewTicker(1 * time.Minute)
	defer ticker.Stop()
	for {
		select {
		case <-s.stopCh:
			return
		case <-ticker.C:
			s.reapIdle()
		}
	}
}

func (s *Service) reapIdle() {
	cutoff := time.Now().Add(-defaultIdleTimeout)
	var stale []*mcpBackend
	s.mu.Lock()
	for name, b := range s.pool {
		if b.idleSince().Before(cutoff) {
			stale = append(stale, b)
			delete(s.pool, name)
		}
	}
	s.mu.Unlock()
	for _, b := range stale {
		b.close()
	}
}

// Close terminates all downstream MCP processes and stops background reaping.
func (s *Service) Close() {
	s.stopOnce.Do(func() {
		close(s.stopCh)
	})
	var all []*mcpBackend
	s.mu.Lock()
	for name, b := range s.pool {
		all = append(all, b)
		delete(s.pool, name)
	}
	s.mu.Unlock()
	for _, b := range all {
		b.close()
	}
}

// Prune shuts down any backend whose server was disabled, removed, switched to direct,
// edited, or when the master router switch is turned off.
func (s *Service) Prune() {
	snap, err := s.libMgr.RouterSnapshot()
	if err != nil {
		return
	}
	active := make(map[string]string) // name -> fingerprint
	if snap.Enabled {
		for _, srv := range snap.Servers {
			if !srv.Disabled && srv.EffectiveRouteMode() == library.RouteModeRouter {
				active[srv.Name] = serverFingerprint(srv)
			}
		}
	}
	var drop []*mcpBackend
	s.mu.Lock()
	for name, b := range s.pool {
		fp, ok := active[name]
		if !ok || fp != b.fingerprint {
			drop = append(drop, b)
			delete(s.pool, name)
		}
	}
	s.mu.Unlock()
	for _, b := range drop {
		b.close()
	}
}

// Stats returns cached tool counts and probe health per library MCP server for LibraryView.
func (s *Service) Stats() map[string]library.MCPRouterServerInfo {
	s.mu.Lock()
	defer s.mu.Unlock()
	if len(s.cache) == 0 {
		return nil
	}
	out := make(map[string]library.MCPRouterServerInfo, len(s.cache))
	for name, card := range s.cache {
		out[name] = library.MCPRouterServerInfo{
			ToolCount: len(card.Tools),
			Status:    card.Status,
			LastError: card.LastError,
			UpdatedAt: card.UpdatedAt,
		}
	}
	return out
}

// Refresh re-probes every enabled routed MCP server in parallel and persists updated tool cards.
func (s *Service) Refresh(ctx context.Context) error {
	snap, err := s.libMgr.RouterSnapshot()
	if err != nil {
		return err
	}
	if !snap.Enabled {
		s.Prune()
		return nil
	}
	var routed []library.MCPServer
	for _, srv := range snap.Servers {
		if !srv.Disabled && srv.EffectiveRouteMode() == library.RouteModeRouter {
			routed = append(routed, srv)
		}
	}
	s.collectTools(ctx, routed, true)
	return nil
}

func (s *Service) getOrCreateBackend(srv library.MCPServer) *mcpBackend {
	fp := serverFingerprint(srv)
	var old *mcpBackend
	s.mu.Lock()
	if cur, ok := s.pool[srv.Name]; ok && cur.fingerprint == fp {
		s.mu.Unlock()
		return cur
	} else if ok {
		old = cur
	}
	b := newBackend(srv)
	s.pool[srv.Name] = b
	s.mu.Unlock()
	if old != nil {
		old.close()
	}
	return b
}

func (s *Service) collectTools(ctx context.Context, servers []library.MCPServer, forceRefresh bool) []RoutedTool {
	if len(servers) == 0 {
		return nil
	}
	type res struct {
		name  string
		tools []ToolSpec
	}
	results := make([]res, len(servers))
	var wg sync.WaitGroup
	cacheDirty := false
	var dirtyMu sync.Mutex

	for i, srv := range servers {
		wg.Add(1)
		go func(idx int, server library.MCPServer) {
			defer wg.Done()
			fp := serverFingerprint(server)
			if !forceRefresh {
				s.mu.Lock()
				card, ok := s.cache[server.Name]
				s.mu.Unlock()
				if ok && card.Fingerprint == fp && card.Status == "ready" {
					results[idx] = res{name: server.Name, tools: append([]ToolSpec(nil), card.Tools...)}
					return
				}
			}

			b := s.getOrCreateBackend(server)
			tools, title, about, err := b.listTools(ctx, forceRefresh)
			now := time.Now().UTC().Format(time.RFC3339)

			s.mu.Lock()
			if err != nil {
				prev := s.cache[server.Name]
				prev.Fingerprint = fp
				prev.Status = "error"
				prev.LastError = err.Error()
				prev.UpdatedAt = now
				s.cache[server.Name] = prev
			} else {
				s.cache[server.Name] = CachedServerCard{
					Fingerprint: fp,
					ServerTitle: title,
					About:       about,
					Tools:       append([]ToolSpec(nil), tools...),
					Status:      "ready",
					UpdatedAt:   now,
				}
			}
			s.mu.Unlock()

			dirtyMu.Lock()
			cacheDirty = true
			dirtyMu.Unlock()

			if err == nil {
				results[idx] = res{name: server.Name, tools: tools}
			}
		}(i, srv)
	}
	wg.Wait()

	if cacheDirty {
		s.saveCache()
	}

	byServer := make(map[string][]ToolSpec, len(servers))
	order := make([]string, 0, len(servers))
	for _, r := range results {
		if r.name == "" {
			continue
		}
		order = append(order, r.name)
		byServer[r.name] = r.tools
	}
	sort.Strings(order)
	return buildRoutedTools(byServer, order)
}

func (s *Service) summaryLine(servers []library.MCPServer) (string, string) {
	if len(servers) == 0 {
		return "No routed MCP servers are currently assigned.", ""
	}
	s.mu.Lock()
	defer s.mu.Unlock()

	var shortParts []string
	var detailLines []string
	for _, srv := range servers {
		card, ok := s.cache[srv.Name]
		about := strings.TrimSpace(srv.Note)
		if about == "" && ok {
			about = strings.TrimSpace(card.About)
		}
		if about != "" {
			shortParts = append(shortParts, fmt.Sprintf("%s (%s)", srv.Name, firstClause(about, 48)))
		} else {
			shortParts = append(shortParts, srv.Name)
		}
		if ok && len(card.Tools) > 0 {
			names := make([]string, 0, min(len(card.Tools), 8))
			for i, t := range card.Tools {
				if i >= 8 {
					break
				}
				names = append(names, t.Name)
			}
			suffix := ""
			if len(card.Tools) > 8 {
				suffix = fmt.Sprintf(" (+%d more)", len(card.Tools)-8)
			}
			detailLines = append(detailLines, fmt.Sprintf("- %s: %s%s", srv.Name, strings.Join(names, ", "), suffix))
		} else {
			detailLines = append(detailLines, fmt.Sprintf("- %s (tools loaded on first search)", srv.Name))
		}
	}
	head := "Tools of " + strings.Join(shortParts, ", ") + "."
	if len(head) > 260 {
		head = cutUTF8(head, 256) + "..."
	}
	details := strings.Join(detailLines, "\n")
	if len(details) > 1400 {
		details = cutUTF8(details, 1396) + "..."
	}
	return head, details
}

func isLoopbackAddr(remoteAddr string) bool {
	host, _, err := net.SplitHostPort(remoteAddr)
	if err != nil {
		host = remoteAddr
	}
	ip := net.ParseIP(strings.Trim(host, "[]"))
	return ip != nil && ip.IsLoopback()
}

type incomingRPC struct {
	JSONRPC string          `json:"jsonrpc"`
	ID      json.RawMessage `json:"id,omitempty"`
	Method  string          `json:"method"`
	Params  json.RawMessage `json:"params,omitempty"`
}

type outgoingRPC struct {
	JSONRPC string          `json:"jsonrpc"`
	ID      json.RawMessage `json:"id,omitempty"`
	Result  any             `json:"result,omitempty"`
	Error   *rpcErr         `json:"error,omitempty"`
}

func writeRPC(w http.ResponseWriter, resp outgoingRPC) {
	w.Header().Set("Content-Type", "application/json")
	_ = json.NewEncoder(w).Encode(resp)
}

// ServeMCP handles Streamable HTTP JSON-RPC requests at POST /api/v1/mcp/router and /api/v1/mcp/router/{agent}.
func (s *Service) ServeMCP(w http.ResponseWriter, r *http.Request) {
	if !isLoopbackAddr(r.RemoteAddr) {
		http.Error(w, "MCP router only accepts local loopback requests", http.StatusForbidden)
		return
	}
	if r.Method != http.MethodPost {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	agentID := strings.ToLower(strings.TrimSpace(r.PathValue("agent")))
	body, err := io.ReadAll(io.LimitReader(r.Body, 4<<20))
	if err != nil {
		writeRPC(w, outgoingRPC{JSONRPC: "2.0", Error: &rpcErr{Code: -32700, Message: "read error"}})
		return
	}
	var rpc incomingRPC
	if err := json.Unmarshal(body, &rpc); err != nil {
		writeRPC(w, outgoingRPC{JSONRPC: "2.0", Error: &rpcErr{Code: -32700, Message: "parse error"}})
		return
	}
	if (len(rpc.ID) == 0 || string(rpc.ID) == "null") && strings.HasPrefix(rpc.Method, "notifications/") {
		w.WriteHeader(http.StatusAccepted)
		return
	}

	snap, err := s.libMgr.RouterSnapshot()
	if err != nil {
		writeRPC(w, outgoingRPC{JSONRPC: "2.0", ID: rpc.ID, Error: &rpcErr{Code: -32603, Message: err.Error()}})
		return
	}
	routedServers := snap.RoutedServersForAgent(agentID)
	mode := snap.ModeForAgent(agentID)

	switch rpc.Method {
	case "initialize":
		s.handleMCPInitialize(w, rpc, routedServers, mode)
	case "ping":
		writeRPC(w, outgoingRPC{JSONRPC: "2.0", ID: rpc.ID, Result: map[string]any{}})
	case "tools/list":
		s.handleMCPToolsList(w, r, rpc, snap.Enabled, routedServers, mode)
	case "tools/call":
		s.handleMCPToolsCall(w, r, rpc, snap.Enabled, routedServers)
	default:
		writeRPC(w, outgoingRPC{
			JSONRPC: "2.0",
			ID:      rpc.ID,
			Error:   &rpcErr{Code: -32601, Message: "method not found: " + rpc.Method},
		})
	}
}

func (s *Service) handleMCPInitialize(w http.ResponseWriter, rpc incomingRPC, routedServers []library.MCPServer, mode string) {
	head, details := s.summaryLine(routedServers)
	var instr strings.Builder
	instr.WriteString(head)
	if details != "" {
		instr.WriteString("\n")
		instr.WriteString(details)
	}
	if mode == library.AgentRouterModeOnDemand && len(routedServers) > 0 {
		instr.WriteString("\nTools are loaded on demand: call find_tools(query) to get exact tool names and parameter schemas, then call_tool(name, arguments).")
	}
	writeRPC(w, outgoingRPC{
		JSONRPC: "2.0",
		ID:      rpc.ID,
		Result: map[string]any{
			"protocolVersion": defaultProtocolVersion,
			"capabilities":    map[string]any{"tools": map[string]any{}},
			"serverInfo":      map[string]any{"name": library.RouterEntryName, "version": "0.1.0"},
			"instructions":    instr.String(),
		},
	})
}

func (s *Service) handleMCPToolsList(w http.ResponseWriter, r *http.Request, rpc incomingRPC, enabled bool, routedServers []library.MCPServer, mode string) {
	if !enabled || len(routedServers) == 0 {
		writeRPC(w, outgoingRPC{JSONRPC: "2.0", ID: rpc.ID, Result: map[string]any{"tools": []any{}}})
		return
	}
	if mode == library.AgentRouterModeOnDemand {
		// Best-effort warm cache if any server is uncached so summary line is rich.
		if s.hasUncached(routedServers) {
			warmCtx, cancel := context.WithTimeout(r.Context(), 8*time.Second)
			_ = s.collectTools(warmCtx, routedServers, false)
			cancel()
		}
		head, details := s.summaryLine(routedServers)
		findDesc := head + "\nSearch available routed MCP tools by keyword (English or Chinese) to inspect their parameter schemas. Pass an empty query to list all tools.\n" + details
		writeRPC(w, outgoingRPC{
			JSONRPC: "2.0",
			ID:      rpc.ID,
			Result:  map[string]any{"tools": onDemandRouterTools(findDesc)},
		})
		return
	}

	// Passthrough mode: expose every routed tool directly as <server>__<tool>.
	tools := s.collectTools(r.Context(), routedServers, false)
	list := make([]map[string]any, 0, len(tools))
	for _, t := range tools {
		list = append(list, formatPassthroughTool(t))
	}
	writeRPC(w, outgoingRPC{JSONRPC: "2.0", ID: rpc.ID, Result: map[string]any{"tools": list}})
}

func onDemandRouterTools(findDesc string) []map[string]any {
	return []map[string]any{
		{
			"name":        findToolsName,
			"title":       "Find routed MCP tools",
			"description": findDesc,
			"inputSchema": map[string]any{
				"type": "object",
				"properties": map[string]any{
					"query":  map[string]any{"type": "string", "description": "Keywords describing the action or server (empty lists all tools)"},
					"server": map[string]any{"type": "string", "description": "Optional MCP server name filter"},
				},
			},
		},
		{
			"name":        callToolName,
			"title":       "Call a routed MCP tool",
			"description": "Execute a routed MCP tool found via find_tools using its <server>__<tool> name and JSON arguments.",
			"inputSchema": map[string]any{
				"type": "object",
				"properties": map[string]any{
					"name":      map[string]any{"type": "string", "description": "Routed tool name (e.g. ipaduse__screenshot)"},
					"arguments": map[string]any{"type": "object", "description": "Arguments matching the tool's inputSchema"},
				},
				"required": []string{"name"},
			},
		},
	}
}

func formatPassthroughTool(t RoutedTool) map[string]any {
	var schema any = map[string]any{"type": "object", "properties": map[string]any{}}
	if len(t.Spec.InputSchema) > 0 && json.Valid(t.Spec.InputSchema) {
		schema = t.Spec.InputSchema
	}
	item := map[string]any{
		"name":        t.RouterName,
		"description": t.Spec.Description,
		"inputSchema": schema,
	}
	if t.Spec.Title != "" {
		item["title"] = t.Spec.Title
	}
	if len(t.Spec.Annotations) > 0 && json.Valid(t.Spec.Annotations) {
		item["annotations"] = t.Spec.Annotations
	}
	if len(t.Spec.Meta) > 0 && json.Valid(t.Spec.Meta) {
		item["_meta"] = t.Spec.Meta
	}
	return item
}

func (s *Service) handleMCPToolsCall(w http.ResponseWriter, r *http.Request, rpc incomingRPC, enabled bool, routedServers []library.MCPServer) {
	if !enabled {
		writeRPC(w, outgoingRPC{JSONRPC: "2.0", ID: rpc.ID, Result: mcpErrorResult("Clowder MCP Router is currently turned off.")})
		return
	}
	var p struct {
		Name      string          `json:"name"`
		Arguments json.RawMessage `json:"arguments"`
	}
	if err := json.Unmarshal(rpc.Params, &p); err != nil {
		writeRPC(w, outgoingRPC{JSONRPC: "2.0", ID: rpc.ID, Error: &rpcErr{Code: -32602, Message: "invalid params"}})
		return
	}

	tools := s.collectTools(r.Context(), routedServers, false)
	if p.Name == findToolsName {
		var args struct {
			Query  string `json:"query"`
			Server string `json:"server"`
		}
		_ = json.Unmarshal(p.Arguments, &args)
		writeRPC(w, outgoingRPC{JSONRPC: "2.0", ID: rpc.ID, Result: mcpTextResult(formatFindToolsResult(tools, args.Query, args.Server))})
		return
	}

	targetName, targetArgs, errMsg := unpackRoutedCall(p.Name, p.Arguments)
	if errMsg != "" {
		writeRPC(w, outgoingRPC{JSONRPC: "2.0", ID: rpc.ID, Result: mcpErrorResult(errMsg)})
		return
	}

	target, ok := resolveToolTarget(tools, targetName)
	if !ok {
		writeRPC(w, outgoingRPC{
			JSONRPC: "2.0",
			ID:      rpc.ID,
			Result:  mcpErrorResult(fmt.Sprintf("Unknown routed tool %q. Call find_tools to inspect available tool names.", targetName)),
		})
		return
	}

	srvCfg, foundSrv := findRoutedServer(routedServers, target.Server)
	if !foundSrv {
		writeRPC(w, outgoingRPC{JSONRPC: "2.0", ID: rpc.ID, Result: mcpErrorResult(fmt.Sprintf("MCP server %q is not assigned to this agent.", target.Server))})
		return
	}

	b := s.getOrCreateBackend(srvCfg)
	rawRes, callErr := b.callTool(r.Context(), target.Spec.Name, targetArgs)
	if callErr != nil {
		writeRPC(w, outgoingRPC{
			JSONRPC: "2.0",
			ID:      rpc.ID,
			Result:  mcpErrorResult(fmt.Sprintf("MCP server %s failed running %s: %v", target.Server, target.Spec.Name, callErr)),
		})
		return
	}
	writeRPC(w, outgoingRPC{JSONRPC: "2.0", ID: rpc.ID, Result: rawRes})
}

func unpackRoutedCall(name string, rawArgs json.RawMessage) (string, json.RawMessage, string) {
	if name != callToolName {
		return name, rawArgs, ""
	}
	var args struct {
		Name      string          `json:"name"`
		Arguments json.RawMessage `json:"arguments"`
	}
	if err := json.Unmarshal(rawArgs, &args); err != nil || strings.TrimSpace(args.Name) == "" {
		return "", nil, "call_tool requires a non-empty tool name."
	}
	// Accept JSON-encoded string arguments gracefully as well as object arguments.
	var asStr string
	if json.Unmarshal(args.Arguments, &asStr) == nil && json.Valid([]byte(asStr)) {
		return args.Name, json.RawMessage(asStr), ""
	}
	return args.Name, args.Arguments, ""
}

func findRoutedServer(routedServers []library.MCPServer, name string) (library.MCPServer, bool) {
	for _, srv := range routedServers {
		if srv.Name == name {
			return srv, true
		}
	}
	return library.MCPServer{}, false
}

func (s *Service) hasUncached(servers []library.MCPServer) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	for _, srv := range servers {
		card, ok := s.cache[srv.Name]
		if !ok || card.Fingerprint != serverFingerprint(srv) {
			return true
		}
	}
	return false
}

func mcpTextResult(text string) map[string]any {
	return map[string]any{
		"content": []map[string]any{
			{"type": "text", "text": text},
		},
	}
}

func mcpErrorResult(text string) map[string]any {
	return map[string]any{
		"isError": true,
		"content": []map[string]any{
			{"type": "text", "text": text},
		},
	}
}

func (s *Service) loadCache() {
	raw, err := os.ReadFile(s.cachePath)
	if err != nil {
		return
	}
	var m map[string]CachedServerCard
	if json.Unmarshal(raw, &m) == nil && m != nil {
		s.mu.Lock()
		s.cache = m
		s.mu.Unlock()
	}
}

func (s *Service) saveCache() {
	s.mu.Lock()
	snap := make(map[string]CachedServerCard, len(s.cache))
	for k, v := range s.cache {
		snap[k] = v
	}
	s.mu.Unlock()

	raw, err := json.MarshalIndent(snap, "", "  ")
	if err != nil {
		return
	}
	_ = os.MkdirAll(filepath.Dir(s.cachePath), 0o755)
	tmp := s.cachePath + ".tmp"
	if err := os.WriteFile(tmp, raw, 0o600); err != nil {
		return
	}
	_ = procutil.RenameWithRetry(tmp, s.cachePath)
}

// ServeStdio bridges newline-delimited JSON-RPC stdio to Clowder's local MCP Router endpoint.
func ServeStdio(in io.Reader, out io.Writer, apiBase, agentID string) error {
	base := strings.TrimRight(strings.TrimSpace(apiBase), "/")
	u, err := url.Parse(base)
	if err != nil || !netproxy.IsLoopbackTarget(u) {
		return fmt.Errorf("MCP router requires a loopback API URL")
	}
	endpoint := base + "/api/v1/mcp/router"
	if id := strings.TrimSpace(agentID); id != "" {
		endpoint += "/" + url.PathEscape(id)
	}
	return mcpstdio.Serve(in, out, endpoint, mcpstdio.ContextHeadersFromEnv())
}
