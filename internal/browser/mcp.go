package browser

import (
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"strings"
)

const (
	// SessionHeader identifies an agent session so tabs stay isolated and can be reaped cleanly.
	SessionHeader = "X-Clowder-Browser-Session"

	mcpProtocolVersion = "2025-03-26"
)

const mcpServerInstructions = `Clowder Browser connects to the user's own Chrome/Chromium browser via the Clowder Browser extension, sharing their real signed-in sessions.
Guidelines:
- Start with browser_tabs (action: "new", url: ...) or browser_navigate. Tabs you open live in an isolated "Clowder" tab group behind the user's tabs and are automatically closed when your session ends or goes idle.
- Referencing a user's tab opens a copy of its URL in your own tab (with the same login cookies); never disrupt or close the user's tabs.
- browser_snapshot returns a compact accessibility tree with short refs like e12. Pass ref to browser_click, browser_type, browser_select, etc.
- Most actions automatically return incremental page changes (+ / -) since your last snapshot; call browser_snapshot whenever you want the full tree again.
- Ask the user before submitting irreversible actions (payments, posts, deletes) or when a page requires CAPTCHA/2FA.`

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

func toolSchema(name, title, desc string, readOnly bool, props map[string]any, required ...string) map[string]any {
	props["tab"] = map[string]any{
		"type":        "string",
		"description": "Optional tab id (e.g. t123 from browser_tabs). Defaults to this session's active tab.",
	}
	schema := map[string]any{
		"type":       "object",
		"properties": props,
	}
	if len(required) > 0 {
		schema["required"] = required
	}
	return map[string]any{
		"name":        name,
		"title":       title,
		"description": desc,
		"inputSchema": schema,
		"annotations": map[string]any{
			"readOnlyHint":  readOnly,
			"openWorldHint": true,
		},
	}
}

// Tools returns the MCP tool schemas exposed by Clowder Browser.
func Tools() []map[string]any {
	str := func(d string) map[string]any { return map[string]any{"type": "string", "description": d} }
	boolean := func(d string) map[string]any { return map[string]any{"type": "boolean", "description": d} }
	num := func(d string) map[string]any { return map[string]any{"type": "number", "description": d} }
	enum := func(d string, vals ...string) map[string]any {
		return map[string]any{"type": "string", "enum": vals, "description": d}
	}
	strs := func(d string) map[string]any {
		return map[string]any{"type": "array", "items": map[string]any{"type": "string"}, "description": d}
	}
	refArg := func(d string) map[string]any { return str(d + " (a ref from snapshot, e.g. e12)") }

	return []map[string]any{
		toolSchema("browser_tabs", "Tabs", "List open tabs, open a new agent tab, select a tab, close an agent tab, or switch connected browsers.", false, map[string]any{
			"action":  enum("list (default), new, select, close, browsers, or use", "list", "new", "select", "close", "browsers", "use"),
			"url":     str("URL to open when action is new"),
			"front":   boolean("Show the newly opened tab in foreground (default false)"),
			"browser": str("Browser id (b1) or name (Chrome/Edge) when action is use"),
		}),
		toolSchema("browser_navigate", "Navigate", "Navigate to a URL, or go back, forward, or reload.", false, map[string]any{
			"url": str("Target URL (https:// added if scheme omitted)"),
			"go":  enum("Navigate history instead of url", "back", "forward", "reload"),
		}),
		toolSchema("browser_snapshot", "Snapshot", "Read the current page as an accessibility tree with short element refs (e12).", true, map[string]any{
			"interactive": boolean("Only return interactive controls and headings"),
			"ref":         refArg("Scope snapshot to this element subtree"),
			"maxChars":    num("Maximum characters to return (default 60000)"),
		}),
		toolSchema("browser_click", "Click", "Click an element by ref.", false, map[string]any{
			"ref":        refArg("Element to click"),
			"double":     boolean("Double-click"),
			"button":     enum("Mouse button", "left", "right", "middle"),
			"modifiers":  strs("Modifier keys held while clicking (Alt, Control, Meta, Shift)"),
			"screenshot": boolean("Include a viewport screenshot after clicking"),
		}, "ref"),
		toolSchema("browser_type", "Type", "Type text into an input or contenteditable element.", false, map[string]any{
			"ref":        refArg("Input element"),
			"text":       str("Text to type"),
			"clear":      boolean("Clear existing text before typing (default true)"),
			"submit":     boolean("Press Enter after typing"),
			"slowly":     boolean("Type one character at a time for autocomplete widgets"),
			"screenshot": boolean("Include a viewport screenshot after typing"),
		}, "ref", "text"),
		toolSchema("browser_press", "Press Key", "Press a key or chord (Enter, Escape, Tab, ArrowDown, Control+a, Meta+k).", false, map[string]any{
			"key": str("Key or chord name"),
			"ref": refArg("Optional element to focus first"),
		}, "key"),
		toolSchema("browser_hover", "Hover", "Move the mouse over an element to reveal menus or tooltips.", false, map[string]any{
			"ref": refArg("Element to hover"),
		}, "ref"),
		toolSchema("browser_select", "Select Option", "Select option(s) in a native <select> element by value or label.", false, map[string]any{
			"ref":    refArg("Select element"),
			"values": strs("Option values or labels to select"),
		}, "ref", "values"),
		toolSchema("browser_scroll", "Scroll", "Scroll the page or an element, or bring a ref into view.", false, map[string]any{
			"direction": enum("Scroll direction", "down", "up", "left", "right"),
			"amount":    num("Pixels to scroll (default 560)"),
			"ref":       refArg("Scroll inside this element or scroll it into view"),
		}),
		toolSchema("browser_upload", "Upload Files", "Attach local files to a file input element.", false, map[string]any{
			"ref":   refArg("File input element"),
			"paths": strs("Absolute local file paths"),
		}, "ref", "paths"),
		toolSchema("browser_wait", "Wait", "Wait for text to appear/disappear, URL to match, or a fixed duration.", true, map[string]any{
			"text":     str("Wait until page text includes this string"),
			"textGone": str("Wait until page text no longer includes this string"),
			"url":      str("Wait until URL includes this substring"),
			"seconds":  num("Fixed seconds to sleep (max 60)"),
			"timeout":  num("Timeout in seconds (default 10, max 60)"),
		}),
		toolSchema("browser_screenshot", "Screenshot", "Capture a screenshot of the viewport, full page, or one element.", true, map[string]any{
			"ref":      refArg("Capture only this element"),
			"fullPage": boolean("Capture the entire scrollable page"),
			"png":      boolean("Return PNG instead of JPEG"),
			"width":    num("Temporary CSS viewport width for this screenshot"),
			"height":   num("Temporary CSS viewport height for this screenshot"),
			"scale":    num("Device scale factor (e.g. 2)"),
			"mobile":   boolean("Emulate mobile viewport for this screenshot"),
		}),
		toolSchema("browser_evaluate", "Evaluate JS", "Run JavaScript in the page and return the JSON result.", false, map[string]any{
			"script": str("JS expression or function, e.g. () => document.title"),
			"ref":    refArg("Optional element passed as argument to the function"),
		}, "script"),
		toolSchema("browser_text", "Page Text", "Read visible text of the page without the accessibility tree.", true, map[string]any{
			"maxChars": num("Maximum characters to return (default 40000)"),
		}),
		toolSchema("browser_console", "Console", "Read recent console logs, uncaught errors, and failed network requests.", true, map[string]any{
			"level": enum("Filter level", "all", "errors", "network"),
			"limit": num("Maximum entries (default 50)"),
		}),
		toolSchema("browser_dialog", "Dialog", "Accept or dismiss an alert/confirm/prompt dialog.", false, map[string]any{
			"accept":     boolean("Accept (default true) or dismiss"),
			"promptText": str("Text to enter for prompt dialogs"),
		}),
	}
}

// ServeMCP handles Streamable HTTP MCP JSON-RPC requests at POST /api/v1/browser/mcp.
func (r *Relay) ServeMCP(w http.ResponseWriter, req *http.Request) {
	if !isLoopbackAddr(req.RemoteAddr) {
		http.Error(w, "browser MCP only accepts local loopback requests", http.StatusForbidden)
		return
	}
	if req.Method != http.MethodPost {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	body, err := io.ReadAll(io.LimitReader(req.Body, 16<<20))
	if err != nil {
		writeRPC(w, rpcResponse{JSONRPC: "2.0", Error: &rpcError{Code: -32700, Message: "read error"}})
		return
	}
	var rpc rpcRequest
	if err := json.Unmarshal(body, &rpc); err != nil {
		writeRPC(w, rpcResponse{JSONRPC: "2.0", Error: &rpcError{Code: -32700, Message: "parse error"}})
		return
	}

	sessionID := resolveMCPSessionID(req)

	// JSON-RPC notifications (no id) return 202 Accepted
	if len(rpc.ID) == 0 || string(rpc.ID) == "null" {
		if strings.HasPrefix(rpc.Method, "notifications/") {
			w.WriteHeader(http.StatusAccepted)
			return
		}
	}

	switch rpc.Method {
	case "initialize":
		writeRPC(w, rpcResponse{
			JSONRPC: "2.0",
			ID:      rpc.ID,
			Result: map[string]any{
				"protocolVersion": mcpProtocolVersion,
				"capabilities":    map[string]any{"tools": map[string]any{}},
				"serverInfo":      map[string]any{"name": "clowder-browser", "version": ExtensionVersion()},
				"instructions":    mcpServerInstructions,
			},
		})
	case "ping":
		writeRPC(w, rpcResponse{JSONRPC: "2.0", ID: rpc.ID, Result: map[string]any{}})
	case "tools/list":
		writeRPC(w, rpcResponse{JSONRPC: "2.0", ID: rpc.ID, Result: map[string]any{"tools": Tools()}})
	case "tools/call":
		r.serveMCPToolCall(w, req, sessionID, rpc)
	default:
		writeRPC(w, rpcResponse{
			JSONRPC: "2.0",
			ID:      rpc.ID,
			Error:   &rpcError{Code: -32601, Message: fmt.Sprintf("method not found: %s", rpc.Method)},
		})
	}
}

func resolveMCPSessionID(req *http.Request) string {
	sessionID := strings.TrimSpace(req.Header.Get(SessionHeader))
	if sessionID == "" {
		sessionID = strings.TrimSpace(req.Header.Get("Mcp-Session-Id"))
	}
	if sessionID == "" {
		sessionID = "http-default"
	}
	return sessionID
}

func (r *Relay) serveMCPToolCall(w http.ResponseWriter, req *http.Request, sessionID string, rpc rpcRequest) {
	var params struct {
		Name      string         `json:"name"`
		Arguments map[string]any `json:"arguments"`
	}
	if err := json.Unmarshal(rpc.Params, &params); err != nil || params.Name == "" {
		writeRPC(w, rpcResponse{
			JSONRPC: "2.0",
			ID:      rpc.ID,
			Error:   &rpcError{Code: -32602, Message: "invalid tools/call params"},
		})
		return
	}
	raw, err := r.Call(req.Context(), sessionID, params.Name, params.Arguments)
	if err != nil {
		writeRPC(w, rpcResponse{
			JSONRPC: "2.0",
			ID:      rpc.ID,
			Result: map[string]any{
				"isError": true,
				"content": []map[string]any{{"type": "text", "text": err.Error()}},
			},
		})
		return
	}
	writeRPC(w, rpcResponse{
		JSONRPC: "2.0",
		ID:      rpc.ID,
		Result:  map[string]any{"content": formatMCPContent(raw)},
	})
}

func formatMCPContent(raw json.RawMessage) []map[string]any {
	var parsed extToolResult
	if json.Unmarshal(raw, &parsed) != nil {
		return []map[string]any{{"type": "text", "text": string(raw)}}
	}

	var blocks []map[string]any
	var sb strings.Builder
	if parsed.TabID > 0 && (parsed.Title != "" || parsed.URL != "") {
		sb.WriteString(fmt.Sprintf("[Tab t%d] %s — %s\n", parsed.TabID, parsed.Title, parsed.URL))
	}
	if len(parsed.Dialog) > 0 {
		sb.WriteString(fmt.Sprintf("[Dialog open] %v: %v (call browser_dialog to handle)\n", parsed.Dialog["type"], parsed.Dialog["message"]))
	}
	if parsed.Text != "" {
		sb.WriteString(parsed.Text)
		if !strings.HasSuffix(parsed.Text, "\n") {
			sb.WriteByte('\n')
		}
	}
	if parsed.Snapshot != "" {
		sb.WriteString(parsed.Snapshot)
	}
	if txt := strings.TrimSpace(sb.String()); txt != "" {
		blocks = append(blocks, map[string]any{"type": "text", "text": txt})
	}
	if parsed.Image != nil && parsed.Image.Data != "" {
		mime := parsed.Image.MimeType
		if mime == "" {
			mime = "image/jpeg"
		}
		blocks = append(blocks, map[string]any{
			"type":     "image",
			"data":     parsed.Image.Data,
			"mimeType": mime,
		})
	}
	if len(blocks) == 0 {
		blocks = append(blocks, map[string]any{"type": "text", "text": "ok"})
	}
	return blocks
}

func writeRPC(w http.ResponseWriter, resp rpcResponse) {
	w.Header().Set("Content-Type", "application/json")
	_ = json.NewEncoder(w).Encode(resp)
}
