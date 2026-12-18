package memory

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"strings"
)

const (
	mcpProtocolVersion = "2025-03-26"
	HeaderTopicID      = "X-Clowder-Topic-Id"
	HeaderAgentID      = "X-Clowder-Agent-Id"
)

type rpcRequest struct {
	JSONRPC string          `json:"jsonrpc"`
	ID      json.RawMessage `json:"id,omitempty"`
	Method  string          `json:"method"`
	Params  json.RawMessage `json:"params,omitempty"`
}

type rpcResponse struct {
	JSONRPC string          `json:"jsonrpc"`
	ID      json.RawMessage `json:"id,omitempty"`
	Result  any             `json:"result,omitempty"`
	Error   *rpcError       `json:"error,omitempty"`
}

type rpcError struct {
	Code    int    `json:"code"`
	Message string `json:"message"`
}

func isLoopbackAddr(remoteAddr string) bool {
	host, _, err := net.SplitHostPort(remoteAddr)
	if err != nil {
		host = remoteAddr
	}
	ip := net.ParseIP(strings.Trim(host, "[]"))
	return ip != nil && ip.IsLoopback()
}

func writeJSONHTTP(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(v)
}

func writeRPC(w http.ResponseWriter, resp rpcResponse) {
	writeJSONHTTP(w, http.StatusOK, resp)
}

func rpcFail(id json.RawMessage, code int, message string) *rpcResponse {
	if len(id) == 0 {
		id = json.RawMessage("null")
	}
	return &rpcResponse{JSONRPC: "2.0", ID: id, Error: &rpcError{Code: code, Message: message}}
}

func rpcOK(id json.RawMessage, result any) *rpcResponse {
	if len(id) == 0 {
		id = json.RawMessage("null")
	}
	return &rpcResponse{JSONRPC: "2.0", ID: id, Result: result}
}

// ServeMCP handles Streamable HTTP MCP JSON-RPC at POST /api/v1/memory/mcp.
// It accepts loopback requests without a browser Origin header only.
func (s *Service) ServeMCP(w http.ResponseWriter, r *http.Request, actor Actor) {
	if !isLoopbackAddr(r.RemoteAddr) {
		writeJSONHTTP(w, http.StatusForbidden, map[string]string{"error": "memory MCP only accepts local loopback requests"})
		return
	}
	if strings.TrimSpace(r.Header.Get("Origin")) != "" {
		writeJSONHTTP(w, http.StatusForbidden, map[string]string{"error": "memory MCP does not accept browser Origin requests"})
		return
	}
	if r.Method != http.MethodPost {
		writeJSONHTTP(w, http.StatusMethodNotAllowed, map[string]string{"error": "method not allowed"})
		return
	}
	body, err := io.ReadAll(io.LimitReader(r.Body, 4<<20))
	if err != nil {
		writeRPC(w, *rpcFail(nil, -32700, "read error"))
		return
	}
	body = bytes.TrimSpace(body)
	if !json.Valid(body) {
		writeRPC(w, *rpcFail(nil, -32700, "parse error"))
		return
	}
	var msg map[string]json.RawMessage
	if err := json.Unmarshal(body, &msg); err != nil || msg == nil {
		writeRPC(w, *rpcFail(nil, -32600, "invalid request"))
		return
	}
	var id json.RawMessage
	hasID := false
	if raw, ok := msg["id"]; ok {
		raw = bytes.TrimSpace(raw)
		if len(raw) > 0 {
			id = raw
			hasID = true
		}
	}
	var ver string
	if raw, ok := msg["jsonrpc"]; !ok || json.Unmarshal(raw, &ver) != nil || ver != "2.0" {
		writeRPC(w, *rpcFail(id, -32600, "invalid request"))
		return
	}
	var method string
	if raw, ok := msg["method"]; !ok || json.Unmarshal(raw, &method) != nil || method == "" {
		writeRPC(w, *rpcFail(id, -32600, "invalid request"))
		return
	}
	if !hasID || strings.HasPrefix(method, "notifications/") {
		if method == "notifications/initialized" && !hasID {
			w.WriteHeader(http.StatusAccepted)
			return
		}
		if !hasID {
			w.WriteHeader(http.StatusAccepted)
			return
		}
	}
	params := msg["params"]
	if len(bytes.TrimSpace(params)) == 0 {
		params = json.RawMessage("{}")
	}
	resp := s.mcpDispatch(r.Context(), actor, method, params, id)
	if resp == nil {
		w.WriteHeader(http.StatusAccepted)
		return
	}
	writeRPC(w, *resp)
}

func (s *Service) ServeMCPActor(w http.ResponseWriter, r *http.Request, actor Actor) {
	s.ServeMCP(w, r, actor)
}

func (s *Service) mcpDispatch(ctx context.Context, actor Actor, method string, params json.RawMessage, id json.RawMessage) *rpcResponse {
	switch method {
	case "initialize":
		var p struct {
			ProtocolVersion string `json:"protocolVersion"`
		}
		_ = json.Unmarshal(params, &p)
		ver := strings.TrimSpace(p.ProtocolVersion)
		switch ver {
		case "2025-06-18", "2025-03-26", "2024-11-05", "2024-10-07":
		default:
			ver = mcpProtocolVersion
		}
		return rpcOK(id, map[string]any{
			"protocolVersion": ver,
			"capabilities":    map[string]any{"tools": map[string]any{}},
			"serverInfo":      map[string]any{"name": "clowder-memory", "version": "0.1.0"},
			"instructions":    "Clowder memory provides isolated global/project/agent long-term memories: memory_search, memory_save, memory_forget and memory_context.",
		})
	case "ping":
		return rpcOK(id, map[string]any{})
	case "notifications/initialized":
		return rpcOK(id, map[string]any{})
	case "tools/list":
		return rpcOK(id, map[string]any{"tools": s.Tools()})
	case "tools/call":
		return s.mcpToolsCall(ctx, actor, params, id)
	default:
		return rpcFail(id, -32601, fmt.Sprintf("method not found: %s", method))
	}
}

// Tools returns the four MCP tool definitions.
func (s *Service) Tools() []map[string]any {
	obj := func(props map[string]any, required ...string) map[string]any {
		schema := map[string]any{
			"type":                 "object",
			"properties":           props,
			"additionalProperties": false,
		}
		if len(required) > 0 {
			schema["required"] = required
		}
		return schema
	}
	str := func(d string) map[string]any { return map[string]any{"type": "string", "description": d} }
	intProp := func(d string, minV, maxV, def int) map[string]any {
		return map[string]any{"type": "integer", "minimum": minV, "maximum": maxV, "default": def, "description": d}
	}
	strs := func(d string) map[string]any {
		return map[string]any{"type": "array", "items": map[string]any{"type": "string"}, "maxItems": 16, "description": d}
	}
	scopeAll := append([]string{"all"}, Kinds[:0]...)
	scopeAll = []string{"all", ScopeProject, ScopeGlobal, ScopeAgent}
	scopeSave := []string{ScopeProject, ScopeGlobal, ScopeAgent}
	return []map[string]any{
		{
			"name":        "memory_search",
			"title":       "Memory search",
			"description": "Search long-term memories visible to the current agent and project.",
			"inputSchema": obj(map[string]any{
				"query":   map[string]any{"type": "string", "maxLength": 8192, "description": "Search text"},
				"kind":    map[string]any{"type": "string", "enum": Kinds, "description": "Optional memory kind filter"},
				"scope":   map[string]any{"type": "string", "enum": scopeAll, "default": "all", "description": "Optional scope filter"},
				"project": str("Optional project id; must match the trusted context when present"),
				"tags":    strs("Optional tag filters"),
				"limit":   intProp("Maximum results (1-50, default 10)", 1, 50, 10),
			}),
			"annotations": map[string]any{"readOnlyHint": true, "openWorldHint": false},
		},
		{
			"name":        "memory_save",
			"title":       "Memory save",
			"description": "Save an atomic memory; pass id to update an existing visible memory.",
			"inputSchema": obj(map[string]any{
				"id":       map[string]any{"type": "string", "description": "Existing memory id for update"},
				"text":     map[string]any{"type": "string", "minLength": 1, "maxLength": 4096},
				"kind":     map[string]any{"type": "string", "enum": Kinds, "default": KindFact},
				"scope":    map[string]any{"type": "string", "enum": scopeSave, "description": "Defaults to global for profile/preference/rule; otherwise project (global without context)"},
				"project":  str("Optional project id; must match the trusted context when present"),
				"tags":     strs("Optional tags"),
				"entities": strs("Optional graph entities"),
				"key":      str("Optional stable attribute key for corrections"),
				"why":      str("Optional rationale"),
			}, "text"),
			"annotations": map[string]any{"readOnlyHint": false, "openWorldHint": false},
		},
		{
			"name":        "memory_forget",
			"title":       "Memory forget",
			"description": "Forget one visible memory by id.",
			"inputSchema": obj(map[string]any{
				"id": map[string]any{"type": "string", "minLength": 1},
			}, "id"),
			"annotations": map[string]any{"readOnlyHint": false, "openWorldHint": false},
		},
		{
			"name":        "memory_context",
			"title":       "Memory context",
			"description": "Return the trusted identity and memory scope rules for this session.",
			"inputSchema": obj(map[string]any{
				"project": str("Optional project id; must match the trusted context when present"),
			}),
			"annotations": map[string]any{"readOnlyHint": true, "openWorldHint": false},
		},
	}
}

func mcpObject(raw json.RawMessage, allowNull bool) (map[string]json.RawMessage, bool) {
	raw = bytes.TrimSpace(raw)
	if len(raw) == 0 || (allowNull && bytes.Equal(raw, []byte("null"))) {
		return map[string]json.RawMessage{}, true
	}
	if raw[0] != '{' {
		return nil, false
	}
	var m map[string]json.RawMessage
	if err := json.Unmarshal(raw, &m); err != nil || m == nil {
		return nil, false
	}
	return m, true
}

func mcpAllowed(m map[string]json.RawMessage, keys ...string) bool {
	for k := range m {
		ok := false
		for _, want := range keys {
			if k == want {
				ok = true
				break
			}
		}
		if !ok {
			return false
		}
	}
	return true
}

func mcpString(m map[string]json.RawMessage, key string) (string, bool, bool) {
	raw, ok := m[key]
	if !ok {
		return "", false, true
	}
	raw = bytes.TrimSpace(raw)
	if len(raw) == 0 || raw[0] != '"' {
		return "", true, false
	}
	var s string
	if json.Unmarshal(raw, &s) != nil {
		return "", true, false
	}
	return s, true, true
}

func mcpInt(m map[string]json.RawMessage, key string) (int, bool, bool) {
	raw, ok := m[key]
	if !ok {
		return 0, false, true
	}
	raw = bytes.TrimSpace(raw)
	if len(raw) == 0 || bytes.Equal(raw, []byte("null")) {
		return 0, true, false
	}
	var n int
	if json.Unmarshal(raw, &n) != nil {
		return 0, true, false
	}
	return n, true, true
}

func mcpStrings(m map[string]json.RawMessage, key string) ([]string, bool, bool) {
	raw, ok := m[key]
	if !ok {
		return nil, false, true
	}
	raw = bytes.TrimSpace(raw)
	if len(raw) == 0 || raw[0] != '[' {
		return nil, true, false
	}
	var v []string
	if json.Unmarshal(raw, &v) != nil {
		return nil, true, false
	}
	return v, true, true
}

type mcpContent struct {
	Type string `json:"type"`
	Text string `json:"text"`
}

type mcpToolResult struct {
	Content []mcpContent `json:"content"`
	IsError bool         `json:"isError,omitempty"`
}

func mcpText(v any, isError bool) *mcpToolResult {
	b, err := json.Marshal(v)
	if err != nil {
		b, isError = []byte(`{"error":"internal error"}`), true
	}
	return &mcpToolResult{Content: []mcpContent{{Type: "text", Text: string(b)}}, IsError: isError}
}

func mcpToolError(err error) *mcpToolResult {
	msg := "internal error"
	switch {
	case errors.Is(err, ErrDenied):
		msg = "access denied"
	case errors.Is(err, ErrInvalid):
		msg = "invalid input"
	case errors.Is(err, ErrNotFound):
		msg = "not found"
	case errors.Is(err, ErrConflict):
		msg = "conflict"
	case errors.Is(err, ErrBudget):
		msg = "budget exhausted"
	}
	return mcpText(map[string]string{"error": msg}, true)
}

func (s *Service) mcpToolsCall(ctx context.Context, actor Actor, params json.RawMessage, id json.RawMessage) *rpcResponse {
	p, ok := mcpObject(params, false)
	if !ok || !mcpAllowed(p, "name", "arguments", "_meta") {
		return rpcFail(id, -32602, "invalid params")
	}
	name, present, ok := mcpString(p, "name")
	if !ok || !present || name == "" {
		return rpcFail(id, -32602, "invalid params")
	}
	raw, hasArgs := p["arguments"]
	if !hasArgs {
		raw = json.RawMessage("{}")
	}
	args, ok := mcpObject(raw, true)
	if !ok {
		return rpcFail(id, -32602, "invalid params")
	}
	switch name {
	case "memory_search":
		return s.mcpSearch(ctx, actor, args, id)
	case "memory_save", "save":
		return s.mcpSave(ctx, actor, args, id)
	case "memory_forget", "forget":
		return s.mcpForget(ctx, actor, args, id)
	case "memory_context", "context":
		return s.mcpContext(ctx, actor, args, id)
	default:
		return rpcFail(id, -32602, "unknown tool")
	}
}

func (s *Service) mcpSearch(ctx context.Context, actor Actor, args map[string]json.RawMessage, id json.RawMessage) *rpcResponse {
	if !mcpAllowed(args, "query", "kind", "scope", "project", "tags", "limit") {
		return rpcFail(id, -32602, "invalid params")
	}
	var q Query
	var present, ok bool
	if q.Query, _, ok = mcpString(args, "query"); !ok || len(q.Query) > 8192 {
		return rpcFail(id, -32602, "invalid params")
	}
	if q.Kind, present, ok = mcpString(args, "kind"); !ok || (present && !validKind(q.Kind)) {
		return rpcFail(id, -32602, "invalid params")
	}
	if q.Scope, present, ok = mcpString(args, "scope"); !ok {
		return rpcFail(id, -32602, "invalid params")
	}
	if !present {
		q.Scope = "all"
	} else if q.Scope != "all" && !validScope(q.Scope) {
		return rpcFail(id, -32602, "invalid params")
	}
	if q.Project, _, ok = mcpString(args, "project"); !ok {
		return rpcFail(id, -32602, "invalid params")
	}
	if q.Tags, present, ok = mcpStrings(args, "tags"); !ok || (present && len(q.Tags) > 16) {
		return rpcFail(id, -32602, "invalid params")
	}
	if q.Limit, present, ok = mcpInt(args, "limit"); !ok {
		return rpcFail(id, -32602, "invalid params")
	}
	if !present {
		q.Limit = 10
	} else if q.Limit < 1 || q.Limit > 50 {
		return rpcFail(id, -32602, "invalid params")
	}
	identity, err := s.Identity(ctx, actor, q.Project)
	if err != nil {
		return rpcOK(id, mcpToolError(err))
	}
	memories, err := s.Search(ctx, identity, q)
	if err != nil {
		return rpcOK(id, mcpToolError(err))
	}
	if memories == nil {
		memories = []Memory{}
	}
	return rpcOK(id, mcpText(memories, false))
}

func (s *Service) mcpSave(ctx context.Context, actor Actor, args map[string]json.RawMessage, id json.RawMessage) *rpcResponse {
	if !mcpAllowed(args, "id", "text", "kind", "scope", "project", "tags", "entities", "key", "why") {
		return rpcFail(id, -32602, "invalid params")
	}
	var in Input
	var present, ok bool
	text, present, ok := mcpString(args, "text")
	if !ok || !present || strings.TrimSpace(text) == "" || len(text) > 4096 {
		return rpcFail(id, -32602, "invalid params")
	}
	in.Text = text
	if in.ID, _, ok = mcpString(args, "id"); !ok {
		return rpcFail(id, -32602, "invalid params")
	}
	if in.Kind, present, ok = mcpString(args, "kind"); !ok {
		return rpcFail(id, -32602, "invalid params")
	}
	if !present && in.ID == "" {
		in.Kind = KindFact
	} else if present && !validKind(in.Kind) {
		return rpcFail(id, -32602, "invalid params")
	}
	if in.Scope, present, ok = mcpString(args, "scope"); !ok {
		return rpcFail(id, -32602, "invalid params")
	}
	if present {
		if !validScope(in.Scope) {
			return rpcFail(id, -32602, "invalid params")
		}
	}
	if in.Project, _, ok = mcpString(args, "project"); !ok {
		return rpcFail(id, -32602, "invalid params")
	}
	if in.Tags, present, ok = mcpStrings(args, "tags"); !ok || (present && len(in.Tags) > 16) {
		return rpcFail(id, -32602, "invalid params")
	}
	if in.Entities, present, ok = mcpStrings(args, "entities"); !ok || (present && len(in.Entities) > 16) {
		return rpcFail(id, -32602, "invalid params")
	}
	if in.Key, _, ok = mcpString(args, "key"); !ok || len(in.Key) > 160 {
		return rpcFail(id, -32602, "invalid params")
	}
	if in.Why, _, ok = mcpString(args, "why"); !ok || len(in.Why) > 1024 {
		return rpcFail(id, -32602, "invalid params")
	}
	identity, err := s.Identity(ctx, actor, in.Project)
	if err != nil {
		return rpcOK(id, mcpToolError(err))
	}
	max, err := s.Save(ctx, identity, in)
	if err != nil {
		return rpcOK(id, mcpToolError(err))
	}
	return rpcOK(id, mcpText(max, false))
}

func (s *Service) mcpForget(ctx context.Context, actor Actor, args map[string]json.RawMessage, id json.RawMessage) *rpcResponse {
	if !mcpAllowed(args, "id") {
		return rpcFail(id, -32602, "invalid params")
	}
	target, present, ok := mcpString(args, "id")
	if !ok || !present || strings.TrimSpace(target) == "" {
		return rpcFail(id, -32602, "invalid params")
	}
	if err := s.Forget(ctx, actor, target); err != nil {
		return rpcOK(id, mcpToolError(err))
	}
	return rpcOK(id, mcpText(map[string]any{"ok": true, "id": target, "forgotten": true}, false))
}

func (s *Service) mcpContext(ctx context.Context, actor Actor, args map[string]json.RawMessage, id json.RawMessage) *rpcResponse {
	if !mcpAllowed(args, "project") {
		return rpcFail(id, -32602, "invalid params")
	}
	project, _, ok := mcpString(args, "project")
	if !ok {
		return rpcFail(id, -32602, "invalid params")
	}
	identity, err := s.Identity(ctx, actor, project)
	if err != nil {
		return rpcOK(id, mcpToolError(err))
	}
	revoked, err := s.Revoked(ctx, identity)
	if err != nil {
		return rpcOK(id, mcpToolError(err))
	}
	if revoked {
		return rpcOK(id, mcpText(map[string]any{}, false))
	}
	defaults := map[string]string{}
	for _, kind := range Kinds {
		if kind == KindProfile || kind == KindPreference || kind == KindRule {
			defaults[kind] = ScopeGlobal
		} else {
			defaults[kind] = ScopeProject
		}
	}
	return rpcOK(id, mcpText(map[string]any{
		"identity": identity,
		"scopes": map[string]string{
			"global":  "Visible to every actor.",
			"project": "Visible to actors bound to the same project.",
			"agent":   "Visible only to the same agent.",
		},
		"defaultScopeByKind": defaults,
		"defaultSearchScope": "all",
	}, false))
}
