package main

import (
	"encoding/json"
	"flag"
	"fmt"
	"io"
	"net/http"
	"strings"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/store"
)

func runProjectCLI(args []string, defaultDB string, out io.Writer) error {
	if len(args) > 0 && (args[0] == "-h" || args[0] == "--help" || args[0] == "help") {
		printProjectUsage(out)
		return nil
	}
	sub := "list"
	rest := args
	if len(args) > 0 && !strings.HasPrefix(args[0], "-") {
		sub = args[0]
		rest = args[1:]
	}
	switch sub {
	case "add":
		return addProjectCLI(rest, defaultDB, out)
	case "list", "ls":
		return runProjectListCLI(rest, defaultDB, out)
	default:
		printProjectUsage(out)
		return fmt.Errorf("unknown project subcommand %q (expected: list)", sub)
	}
}

func printProjectUsage(w io.Writer) {
	fmt.Fprintln(w, "usage:")
	fmt.Fprintln(w, "  clowder project add <dir> [name]\n  clowder project list [--api <url>] [--json]")
}

func runProjectListCLI(args []string, defaultDB string, out io.Writer) error {
	fs := flag.NewFlagSet("project list", flag.ContinueOnError)
	fs.SetOutput(out)
	apiFlag := fs.String("api", "", "Clowder API base URL")
	asJSON := fs.Bool("json", false, "Output JSON")

	reordered := reorderFlagsFirst(args, map[string]bool{
		"-api": true, "--api": true,
	}, map[string]bool{
		"-json": true, "--json": true,
		"-h": true, "--help": true,
	})
	if err := fs.Parse(reordered); err != nil {
		return err
	}
	apiURL := resolvePeerAPIURL(*apiFlag, defaultDB)
	if apiURL == "" {
		return fmt.Errorf("missing CLOWDER_API_URL (and no running local clowder daemon found)")
	}
	client := &http.Client{Timeout: 10 * time.Second}
	resp, err := client.Get(apiURL + "/api/v1/projects")
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	body, _ := io.ReadAll(io.LimitReader(resp.Body, 2<<20))
	if resp.StatusCode >= 300 {
		return fmt.Errorf("list projects failed (%d): %s", resp.StatusCode, strings.TrimSpace(string(body)))
	}
	if *asJSON {
		_, err = fmt.Fprintln(out, strings.TrimSpace(string(body)))
		return err
	}
	var res struct {
		Projects []store.Project `json:"projects"`
	}
	if err := json.Unmarshal(body, &res); err != nil {
		return err
	}
	if len(res.Projects) == 0 {
		fmt.Fprintln(out, "暂无已注册项目。")
		return nil
	}
	for _, p := range res.Projects {
		fmt.Fprintf(out, "%s\t%s\t%s\n", p.Name, p.ID, p.Path)
	}
	return nil
}
