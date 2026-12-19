package runtime

import (
	"bufio"
	"context"
	"encoding/json"
	"fmt"
	"os"
	"strings"
	"testing"
	"time"
)

// Keep the v2 envelope separate from thread IDs referenced by collaboration items.
const (
	childThread     = `{"thread":{"id":"th-sub","parentThreadId":"th-root"}}`
	childTurn       = `{"threadId":"th-sub","turn":{"id":"turn-sub","items":[],"status":"completed"}}`
	childScope      = `"threadId":"th-sub","turnId":"turn-sub",`
	rootScopeFields = `"threadId":"th-root","turnId":"turn-root",`
	childText       = `{` + childScope + `"itemId":"sub-msg","delta":"private"}`
	rootText        = `{` + rootScopeFields + `"itemId":"msg","delta":"after"}`
	rootDone        = `{"threadId":"th-root","turn":{"id":"turn-root","items":[],"status":"completed"}}`
)

func codexUsageParams(scope string, input int) string {
	counts := fmt.Sprintf(`{"inputTokens":%d,"cachedInputTokens":0,"outputTokens":1,"reasoningOutputTokens":0,"totalTokens":%d}`, input, input+1)
	return `{` + scope + `"tokenUsage":{"last":` + counts + `,"total":` + counts + `}}`
}

func TestCodexSubagentIsolation(t *testing.T) {
	for _, mode := range []string{"explicit", "thread/started"} {
		t.Run(mode, func(t *testing.T) {
			var p codexAppServerParser
			var events []Event
			send := func(method, params string) bool {
				t.Helper()
				if !json.Valid([]byte(params)) {
					t.Fatalf("invalid %s: %s", method, params)
				}
				return p.HandleNotification(method, json.RawMessage(params), func(e Event) { events = append(events, e) })
			}
			silent := func(method, params string) {
				t.Helper()
				n := len(events)
				if send(method, params) || len(events) != n {
					t.Fatalf("%s escaped isolation: %+v", method, events[n:])
				}
			}
			if mode == "explicit" {
				p.SetRootThread("th-root")
			}
			silent("thread/started", childThread)
			send("thread/started", `{"thread":{"id":"th-root"}}`)
			if len(events) != 1 || events[0].Kind != EventSessionInit || events[0].SessionID != "th-root" {
				t.Fatalf("init: %+v", events)
			}
			silent("thread/started", `{"thread":{"id":"other"}}`)
			// No turn pinned yet: these must be rejected on thread ID alone.
			silent("item/agentMessage/delta", childText)
			silent("turn/completed", childTurn)
			p.SetRootTurn("turn-root")
			events = nil
			send("item/agentMessage/delta", `{`+rootScopeFields+`"itemId":"msg","delta":"before"}`)
			send("item/started", `{`+rootScopeFields+`"startedAtMs":1,"item":{"type":"collabAgentToolCall","id":"spawn","tool":"spawnAgent","status":"inProgress","senderThreadId":"th-root","receiverThreadIds":["th-sub"],"agentsStates":{}}}`)
			send("item/started", `{`+rootScopeFields+`"startedAtMs":2,"item":{"type":"subAgentActivity","id":"activity","agentPath":"/root/ui","agentThreadId":"th-sub","kind":"started"}}`)
			if len(events) != 3 || events[0].Text != "before" || events[1].ToolName != "subagent:spawnAgent" || events[2].ToolName != "subagent:activity" {
				t.Fatalf("root progress: %+v", events)
			}
			silent("thread/started", childThread)
			silent("thread/settings/updated", `{"threadId":"th-sub","threadSettings":{"model":"child","effort":"high"}}`)
			silent("item/agentMessage/delta", childText)
			const cmd = `"type":"commandExecution","id":"cmd","command":"echo hi","cwd":"/tmp","commandActions":[]`
			for _, n := range []struct{ method, fields string }{
				{"model/rerouted", `"fromModel":"old","toModel":"child","reason":"highRiskCyberActivity"`},
				{"item/started", `"startedAtMs":3,"item":{` + cmd + `,"status":"inProgress"}`},
				{"item/commandExecution/outputDelta", `"itemId":"cmd","delta":"hi"`},
				{"item/fileChange/outputDelta", `"itemId":"file","delta":"patch"`},
				{"item/mcpToolCall/progress", `"itemId":"tool","message":"progress"`},
				{"item/reasoning/textDelta", `"itemId":"reason","contentIndex":0,"delta":"thinking"`},
				{"item/reasoning/summaryTextDelta", `"itemId":"reason","summaryIndex":0,"delta":"summary"`},
				{"item/completed", `"completedAtMs":4,"item":{"type":"agentMessage","id":"reply","text":"private"}`},
				{"item/completed", `"completedAtMs":5,"item":{` + cmd + `,"status":"completed"}`},
				{"item/completed", `"completedAtMs":6,"item":{"type":"subAgentActivity","id":"reverse","agentPath":"/root","agentThreadId":"th-root","kind":"interacted"}`},
				{"error", `"willRetry":false,"error":{"message":"child failed"}`},
				{"error", `"willRetry":true,"error":{"message":"Reconnecting... 1/5"}`},
			} {
				silent(n.method, `{`+childScope+n.fields+`}`)
			}
			silent("thread/tokenUsage/updated", codexUsageParams(childScope, 99))
			silent("turn/completed", childTurn)
			silent("turn/completed", `{"threadId":"th-sub","turn":{"id":"turn-sub","items":[],"status":"failed","error":{"message":"child failed"}}}`)
			silent("turn/completed", `{"threadId":"th-root","turn":{"id":"turn-other","items":[],"status":"completed"}}`)
			events = nil
			send("item/completed", `{`+rootScopeFields+`"completedAtMs":7,"item":{"type":"subAgentActivity","id":"activity","agentPath":"/root/ui","agentThreadId":"th-sub","kind":"completed"}}`)
			send("item/agentMessage/delta", rootText)
			send("thread/tokenUsage/updated", codexUsageParams(rootScopeFields, 42))
			send("thread/settings/updated", `{"threadId":"th-root","threadSettings":{"model":"child","effort":"high"}}`)
			if !send("turn/completed", rootDone) || len(events) != 4 || events[0].Kind != EventToolResult || events[0].ToolName != "subagent:activity" ||
				events[1].Text != "after" || events[2].Kind != EventUsage || events[2].InputTokens != 42 || events[2].Model != "" ||
				events[3].Model != "child" || events[3].ReasoningEffort != "high" {
				t.Fatalf("root continuation: %+v", events)
			}
		})
	}
}

// CodexRunner supplies fixed app-server arguments, so dispatch before testing parses flags.
func init() {
	if os.Getenv("GO_WANT_CODEX_ISOLATION_HELPER") != "1" {
		return
	}
	notify := func(method, params string) {
		fmt.Printf(`{"jsonrpc":"2.0","method":%q,"params":%s}`+"\n", method, params)
	}
	scanner := bufio.NewScanner(os.Stdin)
	for scanner.Scan() {
		var req struct {
			ID     json.RawMessage
			Method string
			Params struct {
				ThreadID, ExpectedTurnID string
				ServiceTier              json.RawMessage
			}
		}
		if err := json.Unmarshal(scanner.Bytes(), &req); err != nil {
			panic(err)
		}
		reply := func(result string) { fmt.Printf(`{"jsonrpc":"2.0","id":%s,"result":%s}`+"\n", req.ID, result) }
		if req.Method == "thread/start" || req.Method == "thread/resume" || req.Method == "turn/start" {
			if string(req.Params.ServiceTier) != os.Getenv("WANT_TIER") {
				panic(string(scanner.Bytes()))
			}
		}
		switch req.Method {
		case "initialize":
			reply(`{"userAgent":"test"}`)
		case "config/read":
			config := os.Getenv("CONFIG_TIER")
			if config == "error" {
				fmt.Printf(`{"jsonrpc":"2.0","id":%s,"error":{"code":-32000,"message":"cannot read config"}}`+"\n", req.ID)
			} else {
				reply(fmt.Sprintf(`{"config":{"service_tier":%s}}`, config))
			}
		case "thread/start", "thread/resume":
			if req.Method == "thread/resume" {
				notify("turn/completed", childTurn)
			}
			reply(fmt.Sprintf(`{"thread":{"id":"th-root"},"serviceTier":%q}`, os.Getenv("RETURN_TIER")))
		case "turn/start":
			const turn = `{"id":"turn-root","items":[],"status":"inProgress"}`
			reply(`{"turn":` + turn + `}`)
			notify("turn/started", `{"threadId":"th-root","turn":`+turn+`}`)
			notify("thread/started", childThread)
			notify("turn/started", `{"threadId":"th-sub","turn":{"id":"turn-sub","items":[],"status":"inProgress"}}`)
			notify("item/agentMessage/delta", childText)
			notify("thread/tokenUsage/updated", codexUsageParams(childScope, 99))
			notify("turn/completed", childTurn)
			// Receipt of this delta proves the reader has processed the child completion.
			notify("item/agentMessage/delta", `{`+rootScopeFields+`"itemId":"msg","delta":"ready"}`)
		case "turn/steer":
			if req.Params.ThreadID != "th-root" || req.Params.ExpectedTurnID != "turn-root" {
				panic(fmt.Sprintf("wrong steer target: %+v", req.Params))
			}
			reply(`{"turnId":"turn-root"}`)
			notify("item/agentMessage/delta", rootText)
			notify("thread/tokenUsage/updated", codexUsageParams(rootScopeFields, 42))
			notify("turn/completed", rootDone)
			os.Exit(0)
		}
	}
	os.Exit(1)
}

func TestCodexRunnerSteerAfterSubagentCompletion(t *testing.T) {
	for _, tc := range []struct{ name, session, tier, config, want, observed string }{
		{"start", "", "priority", "", `"priority"`, "priority"},
		{"resume", "th-root", "default", "", `"default"`, "default"},
		{"inherit", "", "", "", "", "default"},
		{"resume-standard", "th-root", "", `"default"`, `"default"`, "default"},
		{"resume-fast", "th-root", "", `"priority"`, `"priority"`, "priority"},
		{"resume-unset", "th-root", "", "null", "null", "default"},
		{"read-error", "th-root", "", "error", "", ""},
	} {
		t.Run(tc.name, func(t *testing.T) {
			ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
			defer cancel()
			r := CodexRunner{Binary: os.Args[0]}
			handle, err := r.Run(ctx, RunRequest{
				Cwd: t.TempDir(), SessionID: tc.session, Prompt: "hello", CodexServiceTier: tc.tier,
				Env: map[string]string{"GO_WANT_CODEX_ISOLATION_HELPER": "1", "CONFIG_TIER": tc.config, "WANT_TIER": tc.want, "RETURN_TIER": tc.observed},
			})
			if tc.config == "error" {
				if handle != nil || err == nil || !strings.Contains(err.Error(), "cannot read config") {
					t.Fatalf("config failure: %v", err)
				}
				return
			}
			if err != nil {
				t.Fatal(err)
			}
			var text string
			var usage, done, initCount int
			for e := range handle.Events() {
				switch e.Kind {
				case EventSessionInit:
					initCount++
					if e.SessionID != "th-root" || e.ServiceTier == nil || *e.ServiceTier != tc.observed {
						t.Fatalf("session: %+v", e)
					}
				case EventTextDelta:
					text += e.Text
					if e.Text == "ready" {
						if err := handle.Steer(ctx, "continue"); err != nil {
							t.Fatal(err)
						}
					}
				case EventUsage:
					usage++
					if e.InputTokens != 42 {
						t.Fatalf("usage: %+v", e)
					}
				case EventDone:
					done++
				default:
					t.Fatalf("unexpected event: %+v", e)
				}
			}
			if text != "readyafter" || usage != 1 || done != 1 || initCount != 1 {
				t.Fatalf("text=%q usage=%d done=%d init=%d", text, usage, done, initCount)
			}
		})
	}
}

func TestCodexModelServiceTiers(t *testing.T) {
	var items []codexModelPayload
	if err := json.Unmarshal([]byte(`[
 {"id":"gpt-6.3-astra","model":"gpt-6.3-astra","additionalSpeedTiers":["fast"],"serviceTiers":[{"id":"priority","name":"Fast","description":"2x speed, increased usage"}],"defaultServiceTier":null},
 {"id":"legacy","additionalSpeedTiers":["fast","fast"]},{"id":"unsupported","serviceTiers":[],"additionalSpeedTiers":["fast"]},{"id":"unknown"}
 ]`), &items); err != nil {
		t.Fatal(err)
	}
	res, ok := parseCodexModelsPayload(items)
	if !ok || len(res.Options) != 4 {
		t.Fatal(res)
	}
	for i, want := range []string{`["priority"]`, `["fast"]`, "[]", ""} {
		raw, err := json.Marshal(res.Options[i])
		if err != nil {
			t.Fatal(err)
		}
		var fields map[string]json.RawMessage
		if err := json.Unmarshal(raw, &fields); err != nil || string(fields["serviceTiers"]) != want {
			t.Fatalf("%s: %v", raw, err)
		}
	}
}
