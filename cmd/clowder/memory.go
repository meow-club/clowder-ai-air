package main

import (
	"bytes"
	"context"
	"encoding/json"
	"flag"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/memory"
)

type memoryRPCResult struct {
	Content []struct {
		Type string `json:"type"`
		Text string `json:"text"`
	} `json:"content"`
	IsError bool `json:"isError"`
}

type memoryRPCResponse struct {
	Result *memoryRPCResult `json:"result"`
	Error  *struct {
		Code    int    `json:"code"`
		Message string `json:"message"`
	} `json:"error"`
}

func memoryMCPPost(ctx context.Context, client *http.Client, base, tool string, args map[string]any) (string, error) {
	payload, _ := json.Marshal(map[string]any{
		"jsonrpc": "2.0",
		"id":      1,
		"method":  "tools/call",
		"params": map[string]any{
			"name":      tool,
			"arguments": args,
		},
	})
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, strings.TrimRight(base, "/")+"/api/v1/memory/mcp", bytes.NewReader(payload))
	if err != nil {
		return "", err
	}
	req.Header.Set("Content-Type", "application/json")
	for k, vals := range memory.ContextHeadersFromEnv() {
		for _, v := range vals {
			req.Header.Set(k, v)
		}
	}
	resp, err := client.Do(req)
	if err != nil {
		return "", fmt.Errorf("无法连接本机猫咖服务 (%s): %w", base, err)
	}
	defer resp.Body.Close()
	raw, _ := io.ReadAll(io.LimitReader(resp.Body, 4<<20))
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return "", fmt.Errorf("记忆 MCP 请求失败 (%d): %s", resp.StatusCode, strings.TrimSpace(string(raw)))
	}
	var rpc memoryRPCResponse
	if err := json.Unmarshal(raw, &rpc); err != nil {
		return "", err
	}
	if rpc.Error != nil {
		return "", fmt.Errorf("记忆 MCP 错误 (%d): %s", rpc.Error.Code, rpc.Error.Message)
	}
	if rpc.Result == nil || len(rpc.Result.Content) == 0 {
		return "", fmt.Errorf("记忆 MCP 返回为空")
	}
	text := strings.TrimSpace(rpc.Result.Content[0].Text)
	if rpc.Result.IsError {
		return "", fmt.Errorf("%s", text)
	}
	return text, nil
}

func memoryREST(ctx context.Context, client *http.Client, base, method, path string, body any) ([]byte, error) {
	var reader io.Reader
	if body != nil {
		b, _ := json.Marshal(body)
		reader = bytes.NewReader(b)
	}
	req, err := http.NewRequestWithContext(ctx, method, strings.TrimRight(base, "/")+path, reader)
	if err != nil {
		return nil, err
	}
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	resp, err := client.Do(req)
	if err != nil {
		return nil, fmt.Errorf("无法连接本机猫咖服务 (%s): %w", base, err)
	}
	defer resp.Body.Close()
	raw, _ := io.ReadAll(io.LimitReader(resp.Body, 4<<20))
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return raw, fmt.Errorf("请求失败 (%d): %s", resp.StatusCode, strings.TrimSpace(string(raw)))
	}
	return raw, nil
}

// parseFlagsInterspersed accepts flags before, between, or after positional
// arguments so documented forms like `memory search <query> --json` work.
func parseFlagsInterspersed(fs *flag.FlagSet, args []string) error {
	var flags, positional []string
	for i := 0; i < len(args); i++ {
		a := args[i]
		if a == "--" {
			positional = append(positional, args[i+1:]...)
			break
		}
		if len(a) < 2 || a[0] != '-' {
			positional = append(positional, a)
			continue
		}
		name := strings.TrimLeft(a, "-")
		hasValue := false
		if j := strings.IndexByte(name, '='); j >= 0 {
			name = name[:j]
			hasValue = true
		}
		flags = append(flags, a)
		if hasValue {
			continue
		}
		f := fs.Lookup(name)
		if f == nil {
			continue
		}
		if bf, ok := f.Value.(interface{ IsBoolFlag() bool }); ok && bf.IsBoolFlag() {
			continue
		}
		if i+1 < len(args) {
			i++
			flags = append(flags, args[i])
		}
	}
	return fs.Parse(append(append(flags, "--"), positional...))
}

func runMemoryCLI(args []string, defaultDB string, out io.Writer) error {
	apiURL := ""
	dataPath := defaultDB
	var rest []string
	for i := 0; i < len(args); i++ {
		a := args[i]
		if (a == "--api" || a == "-api") && i+1 < len(args) {
			apiURL = args[i+1]
			i++
			continue
		}
		if strings.HasPrefix(a, "--api=") {
			apiURL = strings.TrimPrefix(a, "--api=")
			continue
		}
		if (a == "--data" || a == "-data") && i+1 < len(args) {
			dataPath = args[i+1]
			i++
			continue
		}
		if strings.HasPrefix(a, "--data=") {
			dataPath = strings.TrimPrefix(a, "--data=")
			continue
		}
		rest = append(rest, a)
	}
	if len(rest) == 0 || rest[0] == "-h" || rest[0] == "--help" || rest[0] == "help" {
		fmt.Fprintln(out, `clowder memory — 猫咖内置长期记忆工具

用法:
  clowder memory status [--json]                                  查看配置、服务商与撤权状态
  clowder memory search <query...> [--kind k] [--scope all] [--limit 10] [--json]
  clowder memory save [--kind fact] [--scope global|project|agent] [--tags a,b] <text...>
  clowder memory forget <id>
  clowder memory context
  clowder memory items [query] [--json]                            管理查询全部范围
  clowder memory dreams [--json]                                   查看 Auto Dream 记录
  clowder memory rollback <runId>                                  回滚一次做梦
  clowder memory enable-mcp | uninstall                            添加或卸载 clowder-memory MCP
  clowder memory access --project <p> --agent <a...> --revoked true|false

上下文: 自动复用 CLOWDER_TOPIC_ID / CLOWDER_AGENT_ID 解析项目与成员；无上下文时仅可访问 global。
stdio MCP 桥: clowder mcp memory`)
		return nil
	}
	sub := rest[0]
	rest = rest[1:]
	base := resolveBrowserAPIURL(apiURL, dataPath)
	client := &http.Client{Timeout: 30 * time.Second}
	ctx := context.Background()

	switch sub {
	case "status":
		fs := flag.NewFlagSet("memory status", flag.ContinueOnError)
		asJSON := fs.Bool("json", false, "Print raw JSON")
		if err := fs.Parse(rest); err != nil {
			return err
		}
		raw, err := memoryREST(ctx, client, base, http.MethodGet, "/api/v1/memory/status", nil)
		if err != nil {
			return err
		}
		if *asJSON {
			fmt.Fprintln(out, strings.TrimSpace(string(raw)))
			return nil
		}
		var st map[string]any
		if json.Unmarshal(raw, &st) != nil {
			fmt.Fprintln(out, strings.TrimSpace(string(raw)))
			return nil
		}
		cfg, _ := json.Marshal(st["config"])
		fmt.Fprintf(out, "installed=%v config=%s revocations=%v\n", st["installed"], string(cfg), st["revocations"])
		return nil

	case "search":
		fs := flag.NewFlagSet("memory search", flag.ContinueOnError)
		kind := fs.String("kind", "", "Memory kind filter")
		scope := fs.String("scope", "all", "Scope filter (all|global|project|agent)")
		limit := fs.Int("limit", 10, "Maximum results")
		asJSON := fs.Bool("json", false, "Print raw JSON")
		if err := parseFlagsInterspersed(fs, rest); err != nil {
			return err
		}
		query := strings.TrimSpace(strings.Join(fs.Args(), " "))
		args := map[string]any{"query": query, "scope": *scope, "limit": *limit}
		if strings.TrimSpace(*kind) != "" {
			args["kind"] = strings.TrimSpace(*kind)
		}
		text, err := memoryMCPPost(ctx, client, base, "memory_search", args)
		if err != nil {
			return err
		}
		if *asJSON {
			fmt.Fprintln(out, text)
			return nil
		}
		var items []map[string]any
		if json.Unmarshal([]byte(text), &items) == nil {
			if len(items) == 0 {
				fmt.Fprintln(out, "没有匹配的记忆")
				return nil
			}
			for _, it := range items {
				fmt.Fprintf(out, "- [%v·%v] %v (%v)\n", it["scope"], it["kind"], it["text"], it["id"])
			}
			return nil
		}
		fmt.Fprintln(out, text)
		return nil

	case "save":
		fs := flag.NewFlagSet("memory save", flag.ContinueOnError)
		kind := fs.String("kind", "fact", "Memory kind")
		scope := fs.String("scope", "", "Scope (global|project|agent)")
		tags := fs.String("tags", "", "Comma-separated tags")
		if err := parseFlagsInterspersed(fs, rest); err != nil {
			return err
		}
		text := strings.TrimSpace(strings.Join(fs.Args(), " "))
		if text == "" {
			return fmt.Errorf("用法: clowder memory save [--kind fact] [--scope ...] <text>")
		}
		args := map[string]any{"text": text, "kind": *kind}
		if strings.TrimSpace(*scope) != "" {
			args["scope"] = strings.TrimSpace(*scope)
		}
		if strings.TrimSpace(*tags) != "" {
			var list []string
			for _, t := range strings.Split(*tags, ",") {
				if t = strings.TrimSpace(t); t != "" {
					list = append(list, t)
				}
			}
			args["tags"] = list
		}
		outText, err := memoryMCPPost(ctx, client, base, "memory_save", args)
		if err != nil {
			return err
		}
		fmt.Fprintln(out, outText)
		return nil

	case "forget":
		if len(rest) == 0 {
			return fmt.Errorf("用法: clowder memory forget <id>")
		}
		text, err := memoryMCPPost(ctx, client, base, "memory_forget", map[string]any{"id": rest[0]})
		if err != nil {
			return err
		}
		fmt.Fprintln(out, text)
		return nil

	case "context":
		text, err := memoryMCPPost(ctx, client, base, "memory_context", map[string]any{})
		if err != nil {
			return err
		}
		fmt.Fprintln(out, text)
		return nil

	case "items":
		fs := flag.NewFlagSet("memory items", flag.ContinueOnError)
		asJSON := fs.Bool("json", false, "Print raw JSON")
		if err := parseFlagsInterspersed(fs, rest); err != nil {
			return err
		}
		q := strings.TrimSpace(strings.Join(fs.Args(), " "))
		path := "/api/v1/memory/items"
		if q != "" {
			path += "?q=" + url.QueryEscape(q)
		}
		raw, err := memoryREST(ctx, client, base, http.MethodGet, path, nil)
		if err != nil {
			return err
		}
		if *asJSON {
			fmt.Fprintln(out, strings.TrimSpace(string(raw)))
			return nil
		}
		var res struct {
			Items []memory.ItemView `json:"items"`
		}
		if json.Unmarshal(raw, &res) != nil {
			fmt.Fprintln(out, strings.TrimSpace(string(raw)))
			return nil
		}
		if len(res.Items) == 0 {
			fmt.Fprintln(out, "暂无记忆条目")
			return nil
		}
		for _, it := range res.Items {
			fmt.Fprintf(out, "- [%s·%s] %s (%s)\n", it.Scope, it.Kind, it.Text, it.ID)
		}
		return nil

	case "dreams":
		fs := flag.NewFlagSet("memory dreams", flag.ContinueOnError)
		asJSON := fs.Bool("json", false, "Print raw JSON")
		if err := fs.Parse(rest); err != nil {
			return err
		}
		raw, err := memoryREST(ctx, client, base, http.MethodGet, "/api/v1/memory/dreams", nil)
		if err != nil {
			return err
		}
		if *asJSON {
			fmt.Fprintln(out, strings.TrimSpace(string(raw)))
			return nil
		}
		var res struct {
			Runs []memory.DreamRunView `json:"runs"`
		}
		if json.Unmarshal(raw, &res) != nil {
			fmt.Fprintln(out, strings.TrimSpace(string(raw)))
			return nil
		}
		if len(res.Runs) == 0 {
			fmt.Fprintln(out, "暂无做梦记录")
			return nil
		}
		for _, rr := range res.Runs {
			fmt.Fprintf(out, "- %s %s rolledBack=%v %s\n", rr.ID, rr.CreatedAt, rr.RolledBack, rr.Summary)
		}
		return nil

	case "rollback":
		if len(rest) == 0 {
			return fmt.Errorf("用法: clowder memory rollback <runId>")
		}
		raw, err := memoryREST(ctx, client, base, http.MethodPost, "/api/v1/memory/dreams/"+url.PathEscape(rest[0])+"/rollback", nil)
		if err != nil {
			return err
		}
		fmt.Fprintln(out, strings.TrimSpace(string(raw)))
		return nil

	case "enable-mcp", "enable":
		raw, err := memoryREST(ctx, client, base, http.MethodPost, "/api/v1/memory/enable-mcp", nil)
		if err != nil {
			return err
		}
		fmt.Fprintln(out, strings.TrimSpace(string(raw)))
		return nil

	case "uninstall":
		raw, err := memoryREST(ctx, client, base, http.MethodPost, "/api/v1/memory/uninstall", nil)
		if err != nil {
			return err
		}
		fmt.Fprintln(out, strings.TrimSpace(string(raw)))
		return nil

	case "access":
		fs := flag.NewFlagSet("memory access", flag.ContinueOnError)
		project := fs.String("project", "", "Project id/path")
		agent := fs.String("agent", "", "Agent id")
		revoked := fs.String("revoked", "true", "true|false")
		if err := fs.Parse(rest); err != nil {
			return err
		}
		rev, err := strconv.ParseBool(*revoked)
		if err != nil {
			return fmt.Errorf("--revoked 需要 true 或 false")
		}
		raw, err := memoryREST(ctx, client, base, http.MethodPost, "/api/v1/memory/access", map[string]any{
			"projectId": *project,
			"agentId":   *agent,
			"revoked":   rev,
		})
		if err != nil {
			return err
		}
		fmt.Fprintln(out, strings.TrimSpace(string(raw)))
		return nil

	default:
		return fmt.Errorf("unknown memory subcommand %q (run `clowder memory --help`)", sub)
	}
}
