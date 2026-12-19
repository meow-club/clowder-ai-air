package main

import (
	"encoding/json"
	"flag"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"strings"

	"github.com/meow-club/clowder-ai-air/internal/store"
)

func encodeIndentedJSON(out io.Writer, v any) error {
	enc := json.NewEncoder(out)
	enc.SetIndent("", "  ")
	return enc.Encode(v)
}

func runAgentCLI(args []string, defaultDB string, in io.Reader, out io.Writer) error {
	if len(args) == 0 || args[0] == "-h" || args[0] == "--help" || args[0] == "help" {
		printAgentUsage(out)
		return nil
	}
	switch args[0] {
	case "list", "ls":
		return runAgentProfileListCLI(args[1:], defaultDB, out)
	case "create", "update":
		return writeAgentCLI(args, defaultDB, in, out)
	case "profile", "profiles":
		return runAgentProfileCLI(args[1:], defaultDB, out)
	default:
		printAgentUsage(out)
		return fmt.Errorf("unknown agent subcommand %q (expected: list | create | update | profile)", args[0])
	}
}

func printAgentUsage(w io.Writer) {
	fmt.Fprint(w, cliT(`用法:
  clowder agent list [--json]
  clowder agent create [--name <name>] [--display-name <text>] [--adapter <id>] [--model <m>] [--effort <e>] [--codex-service-tier inherit|default|priority] [--color <hex>] [--avatar <v>] [--account <id>] [--available=<bool>] [--custom-name=<bool>] [<json>|-]
  clowder agent update <id> [--name <name>] [--display-name <text>] [--adapter <id>] [--model <m>] [--effort <e>] [--codex-service-tier inherit|default|priority] [--color <hex>] [--avatar <v>] [--account <id>] [--available=<bool>] [--custom-name=<bool>] [<json>|-]
  clowder agent profile list [--json]
  clowder agent profile set <id|名称> [--summary <text>] [--strengths <text>] [--cautions <text>] [--personality <text>] [--moments <text>] [--sources <a,b>] [--json]
  clowder agent profile clear <id|名称> [--json]
`, `Usage:
  clowder agent list [--json]
  clowder agent create [--name <name>] [--display-name <text>] [--adapter <id>] [--model <m>] [--effort <e>] [--codex-service-tier inherit|default|priority] [--color <hex>] [--avatar <v>] [--account <id>] [--available=<bool>] [--custom-name=<bool>] [<json>|-]
  clowder agent update <id> [--name <name>] [--display-name <text>] [--adapter <id>] [--model <m>] [--effort <e>] [--codex-service-tier inherit|default|priority] [--color <hex>] [--avatar <v>] [--account <id>] [--available=<bool>] [--custom-name=<bool>] [<json>|-]
  clowder agent profile list [--json]
  clowder agent profile set <id|name> [--summary <text>] [--strengths <text>] [--cautions <text>] [--personality <text>] [--moments <text>] [--sources <a,b>] [--json]
  clowder agent profile clear <id|name> [--json]
`))
}

func runAgentProfileCLI(args []string, defaultDB string, out io.Writer) error {
	if len(args) == 0 || args[0] == "-h" || args[0] == "--help" || args[0] == "help" {
		printAgentUsage(out)
		return nil
	}
	switch args[0] {
	case "list", "ls":
		return runAgentProfileListCLI(args[1:], defaultDB, out)
	case "set", "update":
		return runAgentProfileSetCLI(args[1:], defaultDB, out)
	case "clear":
		return runAgentProfileClearCLI(args[1:], defaultDB, out)
	default:
		printAgentUsage(out)
		return fmt.Errorf("unknown agent profile subcommand %q (expected: list | set | clear)", args[0])
	}
}

func resolveAgentIDByRef(base, ref string) (string, error) {
	ref = strings.TrimSpace(strings.TrimPrefix(ref, "@"))
	if ref == "" {
		return "", fmt.Errorf("missing agent id")
	}
	var resp struct {
		Agents []store.Agent `json:"agents"`
	}
	if err := companionDoJSON(http.MethodGet, base+"/api/v1/agents", nil, nil, &resp); err != nil {
		return "", err
	}
	for _, a := range resp.Agents {
		if strings.EqualFold(a.ID, ref) {
			return a.ID, nil
		}
	}
	for _, a := range resp.Agents {
		if strings.EqualFold(a.DisplayName, ref) || strings.EqualFold(a.Name, ref) {
			return a.ID, nil
		}
		for _, al := range a.Aliases {
			if strings.EqualFold(al, ref) {
				return a.ID, nil
			}
		}
	}
	return ref, nil
}

func runAgentProfileListCLI(args []string, defaultDB string, out io.Writer) error {
	fs := flag.NewFlagSet("agent profile list", flag.ContinueOnError)
	fs.SetOutput(out)
	apiFlag := fs.String("api", "", "Clowder API base URL")
	asJSON := fs.Bool("json", false, "Output JSON")
	if err := fs.Parse(args); err != nil {
		return err
	}
	base := resolvePeerAPIURL(*apiFlag, defaultDB)
	var resp struct {
		Agents []store.Agent `json:"agents"`
	}
	if err := companionDoJSON(http.MethodGet, base+"/api/v1/agents", nil, nil, &resp); err != nil {
		return err
	}
	if *asJSON {
		return encodeIndentedJSON(out, resp.Agents)
	}
	if len(resp.Agents) == 0 {
		fmt.Fprintln(out, "（暂无成员）")
		return nil
	}
	for _, a := range resp.Agents {
		lock := "自动更新"
		if !a.Profile.AutoUpdate {
			lock = "已锁定"
		}
		spec := a.Adapter
		if a.Model != "" {
			spec += " × " + a.Model
		}
		fmt.Fprintf(out, "- %s (`%s`, %s · %s)\n", a.DisplayName, a.ID, spec, lock)
		if !a.Profile.HasContent() {
			fmt.Fprintln(out, "  画像：（空）")
			continue
		}
		if a.Profile.Summary != "" {
			fmt.Fprintf(out, "  分工：%s\n", a.Profile.Summary)
		}
		if a.Profile.Strengths != "" {
			fmt.Fprintf(out, "  擅长：%s\n", a.Profile.Strengths)
		}
		if a.Profile.Cautions != "" {
			fmt.Fprintf(out, "  注意：%s\n", a.Profile.Cautions)
		}
		if a.Profile.Personality != "" {
			fmt.Fprintf(out, "  性格：%s\n", a.Profile.Personality)
		}
		if a.Profile.Moments != "" {
			fmt.Fprintf(out, "  相处：%s\n", strings.ReplaceAll(a.Profile.Moments, "\n", " / "))
		}
		if len(a.Profile.Sources) > 0 {
			fmt.Fprintf(out, "  依据：%s\n", strings.Join(a.Profile.Sources, "、"))
		}
	}
	return nil
}

func runAgentProfileSetCLI(args []string, defaultDB string, out io.Writer) error {
	fs := flag.NewFlagSet("agent profile set", flag.ContinueOnError)
	fs.SetOutput(out)
	apiFlag := fs.String("api", "", "Clowder API base URL")
	summary := fs.String("summary", "", "One-line role summary (<=40 chars)")
	strengths := fs.String("strengths", "", "Strengths in real collaboration (<=160 chars)")
	cautions := fs.String("cautions", "", "Weaknesses / cautions / anti-signals (<=160 chars)")
	personality := fs.String("personality", "", "Personality and speaking vibe (<=120 chars)")
	moments := fs.String("moments", "", "Shared moments / running jokes with the user (<=240 chars)")
	sourcesRaw := fs.String("sources", "", "Comma-separated source topic titles")
	asAgent := fs.Bool("as-agent", false, "Force agent actor semantics (respects lock)")
	asJSON := fs.Bool("json", false, "Output JSON")

	reordered := reorderFlagsFirst(args, map[string]bool{
		"-api": true, "--api": true,
		"-summary": true, "--summary": true,
		"-strengths": true, "--strengths": true,
		"-cautions": true, "--cautions": true,
		"-personality": true, "--personality": true,
		"-moments": true, "--moments": true,
		"-sources": true, "--sources": true,
	}, map[string]bool{
		"-as-agent": true, "--as-agent": true,
		"-json": true, "--json": true,
		"-h": true, "--help": true,
	})
	if err := fs.Parse(reordered); err != nil {
		return err
	}
	if fs.NArg() < 1 {
		return fmt.Errorf("missing agent id (usage: clowder agent profile set <id|名称> --summary \"...\" --strengths \"...\" --cautions \"...\" --personality \"...\" --moments \"...\")")
	}

	visited := map[string]bool{}
	fs.Visit(func(f *flag.Flag) {
		visited[f.Name] = true
	})
	if !visited["summary"] && !visited["strengths"] && !visited["cautions"] && !visited["personality"] && !visited["moments"] && !visited["sources"] {
		return fmt.Errorf("at least one of --summary / --strengths / --cautions / --personality / --moments / --sources is required")
	}

	base := resolvePeerAPIURL(*apiFlag, defaultDB)
	agentID, err := resolveAgentIDByRef(base, fs.Arg(0))
	if err != nil {
		return err
	}

	byAgent := *asAgent || strings.TrimSpace(os.Getenv("CLOWDER_AGENT_ID")) != ""
	patch := store.AgentProfilePatch{ByAgent: byAgent}
	if visited["summary"] {
		v := *summary
		patch.Summary = &v
	}
	if visited["strengths"] {
		v := *strengths
		patch.Strengths = &v
	}
	if visited["cautions"] {
		v := *cautions
		patch.Cautions = &v
	}
	if visited["personality"] {
		v := *personality
		patch.Personality = &v
	}
	if visited["moments"] {
		v := *moments
		patch.Moments = &v
	}
	if visited["sources"] {
		var srcs []string
		for _, p := range strings.Split(*sourcesRaw, ",") {
			if p = strings.TrimSpace(p); p != "" {
				srcs = append(srcs, p)
			}
		}
		if srcs == nil {
			srcs = []string{}
		}
		patch.Sources = &srcs
	}

	headers := map[string]string{}
	if byAgent {
		headers["X-Clowder-Actor"] = "agent"
	}
	var updated store.Agent
	endpoint := base + "/api/v1/agents/" + url.PathEscape(agentID) + "/profile"
	if err := companionDoJSON(http.MethodPatch, endpoint, patch, headers, &updated); err != nil {
		return err
	}
	if *asJSON {
		return encodeIndentedJSON(out, updated)
	}
	fmt.Fprintf(out, "已更新 %s（%s）的猫猫画像\n", updated.DisplayName, updated.ID)
	return nil
}

func runAgentProfileClearCLI(args []string, defaultDB string, out io.Writer) error {
	fs := flag.NewFlagSet("agent profile clear", flag.ContinueOnError)
	fs.SetOutput(out)
	apiFlag := fs.String("api", "", "Clowder API base URL")
	asAgent := fs.Bool("as-agent", false, "Force agent actor semantics (respects lock)")
	asJSON := fs.Bool("json", false, "Output JSON")
	reordered := reorderFlagsFirst(args, map[string]bool{
		"-api": true, "--api": true,
	}, map[string]bool{
		"-as-agent": true, "--as-agent": true,
		"-json": true, "--json": true,
		"-h": true, "--help": true,
	})
	if err := fs.Parse(reordered); err != nil {
		return err
	}
	if fs.NArg() < 1 {
		return fmt.Errorf("missing agent id (usage: clowder agent profile clear <id|名称>)")
	}

	base := resolvePeerAPIURL(*apiFlag, defaultDB)
	agentID, err := resolveAgentIDByRef(base, fs.Arg(0))
	if err != nil {
		return err
	}
	byAgent := *asAgent || strings.TrimSpace(os.Getenv("CLOWDER_AGENT_ID")) != ""
	headers := map[string]string{}
	if byAgent {
		headers["X-Clowder-Actor"] = "agent"
	}
	patch := store.AgentProfilePatch{Clear: true, ByAgent: byAgent}
	var updated store.Agent
	endpoint := base + "/api/v1/agents/" + url.PathEscape(agentID) + "/profile"
	if err := companionDoJSON(http.MethodPatch, endpoint, patch, headers, &updated); err != nil {
		return err
	}
	if *asJSON {
		return encodeIndentedJSON(out, updated)
	}
	fmt.Fprintf(out, "已清空 %s（%s）的猫猫画像\n", updated.DisplayName, updated.ID)
	return nil
}
