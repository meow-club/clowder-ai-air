package main

import (
	"encoding/json"
	"fmt"
	"io"
	"maps"
	"net/http"
	"net/url"
	"path/filepath"
	"strconv"
	"strings"

	"github.com/meow-club/clowder-ai-air/internal/migration"
)

func runMigrateCLI(args []string, db string, out io.Writer) error {
	const usage = "clowder migrate detect [dir] | start [dir] | import-providers <dir>"
	if len(args) == 0 || args[0] == "--help" || args[0] == "help" {
		fmt.Fprintln(out, usage)
		return nil
	}
	dir := ""
	rest := args[1:]
	for i := 0; i < len(rest); i++ {
		switch rest[i] {
		case "--json":
			continue
		case "--path", "--source":
			if i+1 >= len(rest) || dir != "" {
				return fmt.Errorf("usage: %s", usage)
			}
			i++
			dir = rest[i]
		default:
			if dir != "" {
				return fmt.Errorf("usage: %s", usage)
			}
			dir = rest[i]
		}
	}
	if dir != "" {
		var err error
		dir, err = filepath.Abs(dir)
		if err != nil {
			return err
		}
	}
	body := map[string]string{"sourceDir": dir}
	switch args[0] {
	case "detect":
		return encodeIndentedJSON(out, migration.Detect(dir))
	case "start":
		return writeAPIResult(db, "", out, "POST", "migration/start", body)
	case "import-providers":
		if dir == "" {
			return fmt.Errorf("missing source directory")
		}
		payload, _ := json.Marshal(body)
		return runApproveProposeCLI([]string{"--action", "migration.import_providers", "--payload", string(payload)}, db, out)
	}
	return fmt.Errorf("usage: %s", usage)
}

func writeAPIResult(db, apiFlag string, out io.Writer, method, path string, body any) error {
	base := resolvePeerAPIURL(apiFlag, db)
	if base == "" {
		return fmt.Errorf("missing CLOWDER_API_URL")
	}
	var result json.RawMessage
	if err := pluginHTTPJSON(method, base+"/api/v1/"+path, body, &result); err != nil {
		return err
	}
	return encodeIndentedJSON(out, result)
}

func addProjectCLI(args []string, db string, out io.Writer) error {
	if len(args) < 1 || len(args) > 2 || args[0] == "" {
		return fmt.Errorf("usage: clowder project add <dir> [name]")
	}
	dir, err := filepath.Abs(args[0])
	if err != nil {
		return err
	}
	name := filepath.Base(dir)
	if len(args) == 2 {
		name = args[1]
	}
	return writeAPIResult(db, "", out, "POST", "projects", map[string]string{"name": name, "path": dir})
}

func parseAgentWriteArgs(args []string, in io.Reader) (id string, body map[string]any, apiFlag string, err error) {
	isUpdate := args[0] == "update"
	rest := args[1:]
	flags := map[string]any{}
	var pos []string

	stringKeys := map[string]string{
		"--name":               "name",
		"-name":                "name",
		"--display-name":       "displayName",
		"-display-name":        "displayName",
		"--adapter":            "adapter",
		"-adapter":             "adapter",
		"--model":              "model",
		"-model":               "model",
		"--codex-service-tier": "codexServiceTier",
		"-codex-service-tier":  "codexServiceTier",
		"--effort":             "reasoningEffort",
		"-effort":              "reasoningEffort",
		"--color":              "color",
		"-color":               "color",
		"--avatar":             "avatar",
		"-avatar":              "avatar",
		"--account":            "accountId",
		"-account":             "accountId",
	}
	boolKeys := map[string]string{
		"--available":   "available",
		"-available":    "available",
		"--custom-name": "customName",
		"-custom-name":  "customName",
	}

	for i := 0; i < len(rest); i++ {
		tok := rest[i]
		if tok == "--" {
			pos = append(pos, rest[i+1:]...)
			break
		}
		if tok == "--json" {
			continue
		}
		name, val, hasEq := strings.Cut(tok, "=")
		if name == "--api" || name == "-api" {
			if hasEq {
				apiFlag = val
			} else if i+1 < len(rest) {
				i++
				apiFlag = rest[i]
			} else {
				return "", nil, "", fmt.Errorf("missing value for %s", name)
			}
			continue
		}
		if field, ok := stringKeys[name]; ok {
			if hasEq {
				flags[field] = val
			} else if i+1 < len(rest) {
				i++
				flags[field] = rest[i]
			} else {
				return "", nil, "", fmt.Errorf("missing value for %s", name)
			}
			if field == "codexServiceTier" && flags[field] == "inherit" {
				flags[field] = ""
			}
			continue
		}
		if field, ok := boolKeys[name]; ok {
			if hasEq {
				b, parseErr := strconv.ParseBool(val)
				if parseErr != nil {
					return "", nil, "", fmt.Errorf("invalid boolean for %s: %q", name, val)
				}
				flags[field] = b
			} else if i+1 < len(rest) && (rest[i+1] == "true" || rest[i+1] == "false") {
				i++
				flags[field] = rest[i] == "true"
			} else {
				flags[field] = true
			}
			continue
		}
		pos = append(pos, tok)
	}

	var jsonArg string
	if isUpdate {
		if len(pos) < 1 || strings.TrimSpace(pos[0]) == "" {
			return "", nil, "", fmt.Errorf("usage: clowder agent update <id> [flags] [<json>|-]")
		}
		id = strings.TrimSpace(pos[0])
		if len(pos) > 2 {
			return "", nil, "", fmt.Errorf("usage: clowder agent update <id> [flags] [<json>|-]")
		}
		if len(pos) == 2 {
			jsonArg = pos[1]
		}
	} else {
		if len(pos) > 1 {
			return "", nil, "", fmt.Errorf("usage: clowder agent create [flags] [<json>|-]")
		}
		if len(pos) == 1 {
			jsonArg = pos[0]
		}
	}

	body = map[string]any{}
	if jsonArg != "" {
		var raw []byte
		if jsonArg == "-" {
			if in == nil {
				return "", nil, "", fmt.Errorf("stdin reader unavailable")
			}
			raw, err = io.ReadAll(in)
			if err != nil {
				return "", nil, "", err
			}
		} else {
			raw = []byte(jsonArg)
		}
		if err := json.Unmarshal(raw, &body); err != nil {
			return "", nil, "", fmt.Errorf("invalid JSON payload: %w", err)
		}
		if body == nil {
			body = map[string]any{}
		}
	}
	maps.Copy(body, flags)
	if len(body) == 0 {
		return "", nil, "", fmt.Errorf("no fields provided for agent %s", args[0])
	}
	return id, body, apiFlag, nil
}

func writeAgentCLI(args []string, db string, in io.Reader, out io.Writer) error {
	id, patch, apiFlag, err := parseAgentWriteArgs(args, in)
	if err != nil {
		return err
	}
	if args[0] == "create" {
		if _, ok := patch["available"]; !ok {
			patch["available"] = true
		}
		if _, ok := patch["customName"]; !ok {
			patch["customName"] = true
		}
		return writeAPIResult(db, apiFlag, out, "POST", "agents", patch)
	}

	base := resolvePeerAPIURL(apiFlag, db)
	if base == "" {
		return fmt.Errorf("missing CLOWDER_API_URL")
	}
	var listResp struct {
		Agents []map[string]any `json:"agents"`
	}
	if err := pluginHTTPJSON(http.MethodGet, base+"/api/v1/agents", nil, &listResp); err != nil {
		return err
	}
	var existing map[string]any
	for _, a := range listResp.Agents {
		if fmt.Sprint(a["id"]) == id {
			existing = a
			break
		}
	}
	if existing == nil {
		return fmt.Errorf("agent %q not found", id)
	}
	for _, ro := range []string{
		"profile",
		"runtimeUnavailable",
		"runtimeUnavailableReason",
		"cliVersion",
		"authRequired",
		"authHint",
		"effectiveModel",
		"effectiveReasoningEffort",
		"createdAt",
		"updatedAt",
	} {
		delete(existing, ro)
	}
	maps.Copy(existing, patch)
	return writeAPIResult(db, apiFlag, out, http.MethodPatch, "agents/"+url.PathEscape(id), existing)
}
