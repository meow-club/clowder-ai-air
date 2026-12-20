package main

import (
	"bytes"
	"encoding/json"
	"flag"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strings"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/mcpstdio"
)

const memoryHelp = `clowder memory — 猫咖内置长期记忆（无需安装 MCP）
用法:
  clowder memory status | search <query> | save <text> | forget <id>
  clowder memory list [query] | dream [run]
上下文: 自动复用 CLOWDER_TOPIC_ID / CLOWDER_AGENT_ID；未绑定时仅可访问 global。
stdio MCP 桥: clowder mcp memory`

func memoryRequest(client *http.Client, base, method, path string, body any, headers http.Header) ([]byte, error) {
	var reader io.Reader
	if body != nil {
		b, _ := json.Marshal(body)
		reader = bytes.NewReader(b)
	}
	req, err := http.NewRequest(method, strings.TrimRight(base, "/")+path, reader)
	if err != nil {
		return nil, err
	}
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	for k, vals := range headers {
		req.Header[k] = vals
	}
	resp, err := client.Do(req)
	if err != nil {
		return nil, fmt.Errorf("无法连接本机猫咖服务 (%s): %w", base, err)
	}
	defer resp.Body.Close()
	raw, err := io.ReadAll(io.LimitReader(resp.Body, 4<<20))
	if err != nil {
		return nil, err
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return raw, fmt.Errorf("请求失败 (%d): %s", resp.StatusCode, strings.TrimSpace(string(raw)))
	}
	return raw, nil
}
func memoryMCP(client *http.Client, base, tool string, args map[string]any) (string, error) {
	raw, err := memoryRequest(client, base, http.MethodPost, "/api/v1/memory/mcp", map[string]any{
		"jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": map[string]any{"name": tool, "arguments": args},
	}, mcpstdio.ContextHeadersFromEnv())
	if err != nil {
		return "", err
	}
	var rpc struct {
		Error  *struct{ Message string } `json:"error"`
		Result struct {
			IsError bool                    `json:"isError"`
			Content []struct{ Text string } `json:"content"`
		} `json:"result"`
	}
	if err := json.Unmarshal(raw, &rpc); err != nil {
		return "", err
	}
	if rpc.Error != nil {
		return "", fmt.Errorf("记忆 MCP 错误: %s", rpc.Error.Message)
	}
	if len(rpc.Result.Content) == 0 {
		return "", fmt.Errorf("记忆 MCP 返回为空")
	}
	text := strings.TrimSpace(rpc.Result.Content[0].Text)
	if rpc.Result.IsError {
		return "", fmt.Errorf("%s", text)
	}
	return text, nil
}
func memoryFlags(fs *flag.FlagSet, args []string, values ...string) error {
	vf := map[string]bool{}
	for _, n := range values {
		vf["--"+n], vf["-"+n] = true, true
	}
	return fs.Parse(reorderFlagsFirst(args, vf, nil))
}
func runMemoryCLI(args []string, defaultDB string, out io.Writer) error {
	if len(args) == 0 || args[0] == "-h" || args[0] == "--help" || args[0] == "help" {
		fmt.Fprintln(out, memoryHelp)
		return nil
	}
	global := flag.NewFlagSet("memory", flag.ContinueOnError)
	apiURL := global.String("api", "", "")
	dataPath := global.String("data", defaultDB, "")
	_ = global.Bool("json", false, "")
	if err := global.Parse(reorderFlagsFirst(args,
		map[string]bool{"--api": true, "-api": true, "--data": true, "-data": true},
		map[string]bool{"--json": true, "-json": true})); err != nil {
		if err == flag.ErrHelp {
			fmt.Fprintln(out, memoryHelp)
			return nil
		}
		return err
	}
	rest := global.Args()
	if len(rest) == 0 {
		fmt.Fprintln(out, memoryHelp)
		return nil
	}
	sub, rest := rest[0], rest[1:]
	base := resolveBrowserAPIURL(*apiURL, *dataPath)
	return dispatchMemorySubcommand(sub, rest, base, out)
}

func dispatchMemorySubcommand(sub string, rest []string, base string, out io.Writer) error {
	client := &http.Client{Timeout: 30 * time.Second}
	emit := func(method, path string, headers http.Header) error {
		raw, err := memoryRequest(client, base, method, path, nil, headers)
		if err == nil {
			fmt.Fprintln(out, strings.TrimSpace(string(raw)))
		}
		return err
	}
	call := func(tool string, args map[string]any) error {
		text, err := memoryMCP(client, base, tool, args)
		if err == nil {
			fmt.Fprintln(out, text)
		}
		return err
	}
	fs := flag.NewFlagSet("memory "+sub, flag.ContinueOnError)
	text := func() string { return strings.TrimSpace(strings.Join(fs.Args(), " ")) }
	switch sub {
	case "status":
		if err := memoryFlags(fs, rest); err != nil {
			return err
		}
		return emit(http.MethodGet, "/api/v1/memory/status", nil)
	case "search":
		kind, scope, limit := fs.String("kind", "", ""), fs.String("scope", "all", ""), fs.Int("limit", 10, "")
		if err := memoryFlags(fs, rest, "kind", "scope", "limit"); err != nil {
			return err
		}
		if *limit < 1 || *limit > 50 {
			return fmt.Errorf("--limit 需要 1-50 的整数")
		}
		args := map[string]any{"query": text(), "scope": strings.TrimSpace(*scope), "limit": *limit}
		if v := strings.TrimSpace(*kind); v != "" {
			args["kind"] = v
		}
		return call("memory_search", args)
	case "save":
		kind, scope := fs.String("kind", "fact", ""), fs.String("scope", "", "")
		if err := memoryFlags(fs, rest, "kind", "scope"); err != nil {
			return err
		}
		body := text()
		if body == "" {
			return fmt.Errorf("用法: clowder memory save <text>")
		}
		args := map[string]any{"text": body, "kind": *kind}
		if v := strings.TrimSpace(*scope); v != "" {
			args["scope"] = v
		}
		return call("memory_save", args)
	case "forget":
		if err := memoryFlags(fs, rest); err != nil {
			return err
		}
		if len(fs.Args()) == 0 {
			return fmt.Errorf("用法: clowder memory forget <id>")
		}
		return call("memory_forget", map[string]any{"id": fs.Args()[0]})
	case "list":
		scope := fs.String("scope", "all", "")
		if err := memoryFlags(fs, rest, "scope"); err != nil {
			return err
		}
		q := url.Values{}
		if query := text(); query != "" {
			q.Set("q", query)
		}
		if v := strings.TrimSpace(*scope); v != "" && v != "all" {
			q.Set("scope", v)
		}
		path := "/api/v1/memory/items"
		if enc := q.Encode(); enc != "" {
			path += "?" + enc
		}
		headers := mcpstdio.ContextHeadersFromEnv()
		headers.Set("X-Clowder-CLI", "1")
		return emit(http.MethodGet, path, headers)
	case "dream":
		if err := memoryFlags(fs, rest); err != nil {
			return err
		}
		method := http.MethodGet
		if len(fs.Args()) > 0 && fs.Args()[0] == "run" {
			method = http.MethodPost
			client.Timeout = 5 * time.Minute
		}
		return emit(method, "/api/v1/memory/dreams", nil)
	default:
		return fmt.Errorf("unknown memory subcommand %q (run `clowder memory --help`)", sub)
	}
}
