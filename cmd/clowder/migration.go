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
	flags, pos, apiFlag, err := parseAgentWriteFlags(args[1:])
	if err != nil {
		return "", nil, "", err
	}
	id, jsonArg, err := resolveAgentWritePositional(isUpdate, pos)
	if err != nil {
		return "", nil, "", err
	}
	body, err = decodeAgentWriteJSON(jsonArg, in)
	if err != nil {
		return "", nil, "", err
	}
	maps.Copy(body, flags)
	if len(body) == 0 {
		return "", nil, "", fmt.Errorf("no fields provided for agent %s", args[0])
	}
	return id, body, apiFlag, nil
}

func parseAgentWriteFlags(rest []string) (map[string]any, []string, string, error) {
	flags := map[string]any{}
	var pos []string
	var apiFlag string
	stringKeys := map[string]string{
		"--name": "name", "-name": "name", "--display-name": "displayName", "-display-name": "displayName",
		"--adapter": "adapter", "-adapter": "adapter", "--model": "model", "-model": "model",
		"--codex-service-tier": "codexServiceTier", "-codex-service-tier": "codexServiceTier",
		"--effort": "reasoningEffort", "-effort": "reasoningEffort", "--color": "color", "-color": "color",
		"--avatar": "avatar", "-avatar": "avatar", "--account": "accountId", "-account": "accountId",
	}
	boolKeys := map[string]string{
		"--available": "available", "-available": "available",
		"--custom-name": "customName", "-custom-name": "customName",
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
			v, nextIdx, err := consumeFlagValue(rest, i, name, val, hasEq)
			if err != nil {
				return nil, nil, "", err
			}
			apiFlag, i = v, nextIdx
			continue
		}
		if field, ok := stringKeys[name]; ok {
			v, nextIdx, err := consumeFlagValue(rest, i, name, val, hasEq)
			if err != nil {
				return nil, nil, "", err
			}
			if field == "codexServiceTier" && v == "inherit" {
				v = ""
			}
			flags[field], i = v, nextIdx
			continue
		}
		if field, ok := boolKeys[name]; ok {
			b, nextIdx, err := consumeBoolFlagValue(rest, i, name, val, hasEq)
			if err != nil {
				return nil, nil, "", err
			}
			flags[field], i = b, nextIdx
			continue
		}
		pos = append(pos, tok)
	}
	return flags, pos, apiFlag, nil
}

func consumeFlagValue(rest []string, i int, name, val string, hasEq bool) (string, int, error) {
	if hasEq {
		return val, i, nil
	}
	if i+1 >= len(rest) {
		return "", i, fmt.Errorf("missing value for %s", name)
	}
	return rest[i+1], i + 1, nil
}

func consumeBoolFlagValue(rest []string, i int, name, val string, hasEq bool) (bool, int, error) {
	if hasEq {
		b, err := strconv.ParseBool(val)
		if err != nil {
			return false, i, fmt.Errorf("invalid boolean for %s: %q", name, val)
		}
		return b, i, nil
	}
	if i+1 < len(rest) && (rest[i+1] == "true" || rest[i+1] == "false") {
		return rest[i+1] == "true", i + 1, nil
	}
	return true, i, nil
}

func resolveAgentWritePositional(isUpdate bool, pos []string) (string, string, error) {
	if isUpdate {
		if len(pos) < 1 || strings.TrimSpace(pos[0]) == "" || len(pos) > 2 {
			return "", "", fmt.Errorf("usage: clowder agent update <id> [flags] [<json>|-]")
		}
		jsonArg := ""
		if len(pos) == 2 {
			jsonArg = pos[1]
		}
		return strings.TrimSpace(pos[0]), jsonArg, nil
	}
	if len(pos) > 1 {
		return "", "", fmt.Errorf("usage: clowder agent create [flags] [<json>|-]")
	}
	jsonArg := ""
	if len(pos) == 1 {
		jsonArg = pos[0]
	}
	return "", jsonArg, nil
}

func decodeAgentWriteJSON(jsonArg string, in io.Reader) (map[string]any, error) {
	body := map[string]any{}
	if jsonArg == "" {
		return body, nil
	}
	var raw []byte
	var err error
	if jsonArg == "-" {
		if in == nil {
			return nil, fmt.Errorf("stdin reader unavailable")
		}
		raw, err = io.ReadAll(in)
		if err != nil {
			return nil, err
		}
	} else {
		raw = []byte(jsonArg)
	}
	if err := json.Unmarshal(raw, &body); err != nil {
		return nil, fmt.Errorf("invalid JSON payload: %w", err)
	}
	if body == nil {
		body = map[string]any{}
	}
	return body, nil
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
