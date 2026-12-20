package websearch

import (
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"strings"
)

const mcpProtocolVersion = "2025-03-26"

const mcpInstructions = `Clowder Web Search provides keyless web search (reusing local Codex subscription search with zero model-token cost, falling back to keyless search engines or optional configured APIs) and web_fetch for reading web pages as clean Markdown.`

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

// Tools returns the MCP tool definitions for web_search and web_fetch.
func (s *Service) Tools() []map[string]any {
	defCount := s.Config().DefaultCount
	return []map[string]any{
		{
			"name":        "web_search",
			"title":       "Web search",
			"description": "Search the web and return titles, URLs, and concise snippets. Supports optional recency and domain filters.",
			"inputSchema": map[string]any{
				"type": "object",
				"properties": map[string]any{
					"query": map[string]any{
						"type":        "string",
						"description": "What to search for",
					},
					"count": map[string]any{
						"type":        "integer",
						"minimum":     1,
						"maximum":     MaxCount,
						"default":     defCount,
						"description": fmt.Sprintf("Number of results to return (1-%d, default %d)", MaxCount, defCount),
					},
					"recency_days": map[string]any{
						"type":        "integer",
						"minimum":     1,
						"description": "Only return results from the past N days (when supported by backend)",
					},
					"allowed_domains": map[string]any{
						"type":        "array",
						"items":       map[string]any{"type": "string"},
						"description": "Restrict results to these domains",
					},
					"blocked_domains": map[string]any{
						"type":        "array",
						"items":       map[string]any{"type": "string"},
						"description": "Exclude results from these domains",
					},
				},
				"required": []string{"query"},
			},
			"annotations": map[string]any{
				"readOnlyHint":  true,
				"openWorldHint": true,
			},
		},
		{
			"name":        "web_fetch",
			"title":       "Web fetch",
			"description": "Fetch a public http(s) URL and return its readable text (HTML converted to Markdown with links). Long pages can be paginated using offset.",
			"inputSchema": map[string]any{
				"type": "object",
				"properties": map[string]any{
					"url": map[string]any{
						"type":        "string",
						"description": "The http:// or https:// URL to fetch",
					},
					"max_chars": map[string]any{
						"type":        "integer",
						"description": fmt.Sprintf("Maximum characters to return (default %d, max %d)", defaultFetchChars, maxFetchChars),
					},
					"offset": map[string]any{
						"type":        "integer",
						"description": "Character offset to continue reading a long page (default 0)",
					},
				},
				"required": []string{"url"},
			},
			"annotations": map[string]any{
				"readOnlyHint":  true,
				"openWorldHint": true,
			},
		},
	}
}

// ServeMCP handles Streamable HTTP MCP JSON-RPC requests at POST /api/v1/web-search/mcp.
func (s *Service) ServeMCP(w http.ResponseWriter, r *http.Request) {
	if !isLoopbackAddr(r.RemoteAddr) {
		http.Error(w, "web search MCP only accepts local loopback requests", http.StatusForbidden)
		return
	}
	if r.Method != http.MethodPost {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	body, err := io.ReadAll(io.LimitReader(r.Body, 4<<20))
	if err != nil {
		writeRPC(w, rpcResponse{JSONRPC: "2.0", Error: &rpcError{Code: -32700, Message: "read error"}})
		return
	}
	var rpc rpcRequest
	if err := json.Unmarshal(body, &rpc); err != nil {
		writeRPC(w, rpcResponse{JSONRPC: "2.0", Error: &rpcError{Code: -32700, Message: "parse error"}})
		return
	}
	if (len(rpc.ID) == 0 || string(rpc.ID) == "null") && strings.HasPrefix(rpc.Method, "notifications/") {
		w.WriteHeader(http.StatusAccepted)
		return
	}

	switch rpc.Method {
	case "initialize":
		writeRPC(w, rpcResponse{
			JSONRPC: "2.0",
			ID:      rpc.ID,
			Result: map[string]any{
				"protocolVersion": mcpProtocolVersion,
				"capabilities":    map[string]any{"tools": map[string]any{}},
				"serverInfo":      map[string]any{"name": "clowder-web-search", "version": "0.1.0"},
				"instructions":    mcpInstructions,
			},
		})
	case "ping":
		writeRPC(w, rpcResponse{JSONRPC: "2.0", ID: rpc.ID, Result: map[string]any{}})
	case "tools/list":
		writeRPC(w, rpcResponse{
			JSONRPC: "2.0",
			ID:      rpc.ID,
			Result:  map[string]any{"tools": s.Tools()},
		})
	case "tools/call":
		s.handleMCPToolCall(w, r, rpc)
	default:
		writeRPC(w, rpcResponse{
			JSONRPC: "2.0",
			ID:      rpc.ID,
			Error:   &rpcError{Code: -32601, Message: fmt.Sprintf("method not found: %s", rpc.Method)},
		})
	}
}

func (s *Service) handleMCPToolCall(w http.ResponseWriter, r *http.Request, rpc rpcRequest) {
	var params struct {
		Name      string          `json:"name"`
		Arguments json.RawMessage `json:"arguments"`
	}
	if err := json.Unmarshal(rpc.Params, &params); err != nil || params.Name == "" {
		writeRPC(w, rpcResponse{
			JSONRPC: "2.0",
			ID:      rpc.ID,
			Error:   &rpcError{Code: -32602, Message: "invalid tools/call params"},
		})
		return
	}

	switch params.Name {
	case "web_search":
		var args SearchRequest
		if err := json.Unmarshal(params.Arguments, &args); err != nil {
			writeRPC(w, rpcResponse{JSONRPC: "2.0", ID: rpc.ID, Error: &rpcError{Code: -32602, Message: err.Error()}})
			return
		}
		res, err := s.Search(r.Context(), args)
		if err != nil {
			writeToolError(w, rpc.ID, err.Error())
			return
		}
		writeToolText(w, rpc.ID, FormatSearchText(res))
	case "web_fetch":
		var args FetchRequest
		if err := json.Unmarshal(params.Arguments, &args); err != nil {
			writeRPC(w, rpcResponse{JSONRPC: "2.0", ID: rpc.ID, Error: &rpcError{Code: -32602, Message: err.Error()}})
			return
		}
		res, err := s.Fetch(r.Context(), args)
		if err != nil {
			writeToolError(w, rpc.ID, err.Error())
			return
		}
		writeToolText(w, rpc.ID, FormatFetchText(res))
	default:
		writeRPC(w, rpcResponse{
			JSONRPC: "2.0",
			ID:      rpc.ID,
			Error:   &rpcError{Code: -32602, Message: fmt.Sprintf("unknown tool %q", params.Name)},
		})
	}
}

func FormatSearchText(res SearchResponse) string {
	var sb strings.Builder
	sb.WriteString(fmt.Sprintf("Search results for %q (%d hits via %s):\n\n", res.Query, len(res.Results), res.Source))
	for i, r := range res.Results {
		sb.WriteString(fmt.Sprintf("%d. %s\n   %s\n", i+1, r.Title, r.URL))
		if r.Snippet != "" {
			sb.WriteString("   ")
			sb.WriteString(r.Snippet)
			sb.WriteByte('\n')
		}
		sb.WriteByte('\n')
	}
	return strings.TrimSpace(sb.String())
}

func FormatFetchText(res FetchResponse) string {
	var sb strings.Builder
	sb.WriteString(fmt.Sprintf("URL: %s\n", res.URL))
	if res.NextOffset > 0 {
		sb.WriteString(fmt.Sprintf("(Showing chars %d-%d of %d; pass offset=%d to read more)\n\n", res.Offset, res.NextOffset, res.TotalChars, res.NextOffset))
	} else {
		sb.WriteByte('\n')
	}
	sb.WriteString(res.Text)
	return strings.TrimSpace(sb.String())
}

func writeToolText(w http.ResponseWriter, id json.RawMessage, text string) {
	writeRPC(w, rpcResponse{
		JSONRPC: "2.0",
		ID:      id,
		Result: map[string]any{
			"content": []map[string]any{{"type": "text", "text": text}},
		},
	})
}

func writeToolError(w http.ResponseWriter, id json.RawMessage, msg string) {
	writeRPC(w, rpcResponse{
		JSONRPC: "2.0",
		ID:      id,
		Result: map[string]any{
			"isError": true,
			"content": []map[string]any{{"type": "text", "text": msg}},
		},
	})
}

func writeRPC(w http.ResponseWriter, resp rpcResponse) {
	w.Header().Set("Content-Type", "application/json")
	_ = json.NewEncoder(w).Encode(resp)
}
