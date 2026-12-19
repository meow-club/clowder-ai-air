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

const mcpProtocolVersion = "2025-03-26"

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
func rpcFail(id json.RawMessage, code int, msg string) *rpcResponse {
	return &rpcResponse{JSONRPC: "2.0", ID: id, Error: &rpcError{Code: code, Message: msg}}
}
func rpcOK(id json.RawMessage, result any) *rpcResponse {
	return &rpcResponse{JSONRPC: "2.0", ID: id, Result: result}
}
func identityOf(a Actor, requested string) (Actor, error) {
	a, err := normalizeActor(a)
	if err == nil {
		err = checkIdentity(a, requested)
	}
	if err != nil {
		return Actor{}, err
	}
	return a, nil
}
func (s *Service) ServeMCP(w http.ResponseWriter, r *http.Request, actor Actor) {
	if !isLoopbackAddr(r.RemoteAddr) ||
		strings.TrimSpace(r.Header.Get("Origin")) != "" {
		writeJSONHTTP(w, http.StatusForbidden, map[string]string{"error": "memory MCP only accepts local loopback requests without Origin"})
		return
	}
	if r.Method != http.MethodPost {
		writeJSONHTTP(w, http.StatusMethodNotAllowed, map[string]string{"error": "method not allowed"})
		return
	}
	body, err := io.ReadAll(io.LimitReader(r.Body, 4<<20))
	if err != nil || !json.Valid(bytes.TrimSpace(body)) {
		writeJSONHTTP(w, http.StatusOK, rpcFail(json.RawMessage("null"), -32700, "parse error"))
		return
	}
	var req rpcRequest
	if json.Unmarshal(body, &req) != nil || req.JSONRPC != "2.0" || req.Method == "" {
		if len(req.ID) == 0 {
			req.ID = json.RawMessage("null")
		}
		writeJSONHTTP(w, http.StatusOK, rpcFail(req.ID, -32600, "invalid request"))
		return
	}
	id := bytes.TrimSpace(req.ID)
	if strings.HasPrefix(req.Method, "notifications/") || len(id) == 0 || bytes.Equal(id, []byte("null")) {
		w.WriteHeader(http.StatusAccepted)
		return
	}
	params := bytes.TrimSpace(req.Params)
	if len(params) == 0 {
		params = []byte("{}")
	}
	writeJSONHTTP(w, http.StatusOK, *s.mcpDispatch(r.Context(), actor, req.Method, params, req.ID))
}
func (s *Service) mcpDispatch(ctx context.Context, actor Actor, method string, params json.RawMessage, id json.RawMessage) *rpcResponse {
	switch method {
	case "initialize":
		var p struct {
			ProtocolVersion string `json:"protocolVersion"`
		}
		_ = json.Unmarshal(params, &p)
		ver := strings.TrimSpace(p.ProtocolVersion)
		if ver != "2025-06-18" && ver != "2025-03-26" && ver != "2024-11-05" && ver != "2024-10-07" {
			ver = mcpProtocolVersion
		}
		return rpcOK(id, map[string]any{"protocolVersion": ver, "capabilities": map[string]any{"tools": map[string]any{}},
			"serverInfo": map[string]any{"name": "clowder-memory", "version": "1.0.0"}, "instructions": "Clowder memory provides isolated global/project/agent long-term memories: memory_search, memory_save, memory_forget and memory_context."})
	case "ping":
		return rpcOK(id, map[string]any{})
	case "tools/list":
		return rpcOK(id, map[string]any{"tools": s.Tools()})
	case "tools/call":
		return s.mcpToolsCall(ctx, actor, params, id)
	default:
		return rpcFail(id, -32601, fmt.Sprintf("method not found: %s", method))
	}
}
func (s *Service) Tools() []map[string]any {
	str := map[string]any{"type": "string"}
	kind := map[string]any{"type": "string", "enum": Kinds}
	schema := func(props map[string]any, required string) map[string]any {
		m := map[string]any{"type": "object", "properties": props, "additionalProperties": false}
		if required != "" {
			m["required"] = []string{required}
		}
		return m
	}
	return []map[string]any{
		{"name": "memory_search", "description": "Search long-term memories visible to the current agent and project. 中文关键词可用空格分隔。", "inputSchema": schema(map[string]any{"query": str, "kind": kind, "scope": str, "project": str, "limit": map[string]any{"type": "integer"}}, "")},
		{"name": "memory_save", "description": "Save an atomic memory.", "inputSchema": schema(map[string]any{"text": str, "kind": kind, "scope": str, "project": str, "key": str}, "text")},
		{"name": "memory_forget", "description": "Forget one visible memory by id.", "inputSchema": schema(map[string]any{"id": str}, "id")},
		{"name": "memory_context", "description": "Return trusted identity and memory scope rules.", "inputSchema": schema(map[string]any{"project": str}, "")},
	}
}
func mcpText(v any, isErr bool) map[string]any {
	b, _ := json.Marshal(v)
	return map[string]any{"content": []map[string]string{{"type": "text", "text": string(b)}}, "isError": isErr}
}
func mcpToolError(err error) map[string]any {
	for target, msg := range map[error]string{ErrDenied: "access denied", ErrInvalid: "invalid input", ErrNotFound: "not found"} {
		if errors.Is(err, target) {
			return mcpText(map[string]string{"error": msg}, true)
		}
	}
	return mcpText(map[string]string{"error": "internal error"}, true)
}
func toolResult(id json.RawMessage, v any, err error) *rpcResponse {
	if err != nil {
		return rpcOK(id, mcpToolError(err))
	}
	return rpcOK(id, mcpText(v, false))
}

type toolArgs struct {
	ID      string `json:"id"`
	Text    string `json:"text"`
	Kind    string `json:"kind"`
	Scope   string `json:"scope"`
	Project string `json:"project"`
	Key     string `json:"key"`
	Query   string `json:"query"`
	Limit   *int   `json:"limit"`
}

func (s *Service) mcpToolsCall(ctx context.Context, actor Actor, params json.RawMessage, id json.RawMessage) *rpcResponse {
	bad := func() *rpcResponse { return rpcFail(id, -32602, "invalid params") }
	var call struct {
		Name string   `json:"name"`
		Args toolArgs `json:"arguments"`
	}
	if json.Unmarshal(params, &call) != nil || call.Name == "" {
		return bad()
	}
	a := call.Args
	switch call.Name {
	case "memory_search":
		if (a.Kind != "" && !validKind(a.Kind)) || (a.Scope != "" && a.Scope != "all" && !validScope(a.Scope)) {
			return bad()
		}
		q := Query{Query: a.Query, Kind: a.Kind, Scope: a.Scope, Project: a.Project, Limit: 10}
		if q.Scope == "" {
			q.Scope = "all"
		}
		if a.Limit != nil {
			q.Limit = *a.Limit
		}
		identity, err := identityOf(actor, q.Project)
		if err != nil {
			return toolResult(id, nil, err)
		}
		memories, err := s.Search(ctx, identity, q)
		return toolResult(id, memories, err)
	case "memory_save":
		text := strings.TrimSpace(a.Text)
		if a.Kind == "" {
			a.Kind = KindFact
		}
		if text == "" || len(text) > 4096 || !validKind(a.Kind) || (a.Scope != "" && !validScope(a.Scope)) {
			return bad()
		}
		identity, err := identityOf(actor, a.Project)
		if err != nil {
			return toolResult(id, nil, err)
		}
		m, err := s.Save(ctx, identity, Input{Text: text, Kind: a.Kind, Scope: a.Scope, Key: a.Key})
		return toolResult(id, m, err)
	case "memory_forget":
		idArg := strings.TrimSpace(a.ID)
		if idArg == "" {
			return bad()
		}
		return toolResult(id, map[string]any{"ok": true, "id": idArg, "forgotten": true}, s.Forget(ctx, actor, idArg))
	case "memory_context":
		identity, err := identityOf(actor, a.Project)
		if err != nil {
			return toolResult(id, nil, err)
		}
		defaults := map[string]string{KindProfile: ScopeGlobal, KindPreference: ScopeGlobal, KindRule: ScopeGlobal, KindReference: ScopeProject, KindFact: ScopeProject, KindProcedure: ScopeProject, KindEpisode: ScopeProject}
		return rpcOK(id, mcpText(map[string]any{
			"identity": identity, "scopes": map[string]string{"global": "Visible to every actor.", "project": "Visible to actors bound to the same project.", "agent": "Visible only to the same agent."},
			"defaultScopeByKind": defaults, "defaultSearchScope": "all",
		}, false))
	default:
		return rpcFail(id, -32602, "unknown tool")
	}
}
