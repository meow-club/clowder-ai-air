package main

import (
	"encoding/json"
	"errors"
	"flag"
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

func isHelpFlag(arg string) bool {
	return arg == "-h" || arg == "--help" || arg == "-help"
}

func hasHelpFlag(args []string) bool {
	for _, a := range args {
		if a == "--" {
			return false
		}
		if isHelpFlag(a) {
			return true
		}
	}
	return false
}

func runMigrateCLI(args []string, db string, out io.Writer) error {
	const usage = "clowder migrate detect [dir] [--include-profiles] | start [dir] | import-providers <dir> | import-avatar <dir> <catId> <agentId>"
	if len(args) == 0 || isHelpFlag(args[0]) || args[0] == "help" {
		fmt.Fprintln(out, usage)
		return nil
	}
	if args[0] == "import-avatar" {
		return runImportAvatarCLI(args[1:], db, out, usage)
	}
	switch args[0] {
	case "detect", "start", "import-providers":
	default:
		return fmt.Errorf("usage: %s", usage)
	}
	dir := ""
	includeProfiles := false
	rest := args[1:]
	for i := 0; i < len(rest); i++ {
		if rest[i] == "--" {
			after := rest[i+1:]
			if len(after) > 1 || (len(after) == 1 && dir != "") {
				return fmt.Errorf("usage: %s", usage)
			}
			if len(after) == 1 {
				dir = after[0]
			}
			break
		}
		if isHelpFlag(rest[i]) {
			fmt.Fprintln(out, usage)
			return nil
		}
		switch rest[i] {
		case "--json":
			continue
		case "--include-profiles":
			includeProfiles = true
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
		return encodeIndentedJSON(out, migration.DetectWithOptions(dir, migration.DetectOptions{IncludeProfiles: includeProfiles}))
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

func runImportAvatarCLI(args []string, db string, out io.Writer, usage string) error {
	var pos []string
	var apiFlag string
	for i := 0; i < len(args); i++ {
		if args[i] == "--" {
			pos = append(pos, args[i+1:]...)
			break
		}
		if isHelpFlag(args[i]) {
			fmt.Fprintln(out, usage)
			return nil
		}
		switch args[i] {
		case "--json":
			continue
		case "--api", "-api":
			if i+1 >= len(args) {
				return fmt.Errorf("missing value for %s", args[i])
			}
			i++
			apiFlag = args[i]
		default:
			pos = append(pos, args[i])
		}
	}
	if len(pos) != 3 {
		return fmt.Errorf("usage: %s", usage)
	}
	dir, err := filepath.Abs(pos[0])
	if err != nil {
		return err
	}
	catID := strings.TrimSpace(pos[1])
	agentID := strings.TrimSpace(pos[2])
	prep, err := migration.PrepareCatAvatar(dir, catID)
	if err != nil {
		return err
	}
	resp := map[string]any{
		"agentId": agentID,
		"status":  prep.Status,
		"bytes":   prep.Bytes,
	}
	if prep.Width > 0 {
		resp["width"] = prep.Width
	}
	if prep.Height > 0 {
		resp["height"] = prep.Height
	}
	if prep.Hint != "" {
		resp["hint"] = prep.Hint
	}
	if prep.DataURL != "" {
		base := resolvePeerAPIURL(apiFlag, db)
		if base == "" {
			return fmt.Errorf("missing CLOWDER_API_URL")
		}
		if err := patchAgentFields(base, agentID, map[string]any{"avatar": prep.DataURL}, nil); err != nil {
			return err
		}
	}
	return encodeIndentedJSON(out, resp)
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
		if isHelpFlag(tok) {
			return nil, nil, "", flag.ErrHelp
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
		if errors.Is(err, flag.ErrHelp) {
			printAgentWriteUsage(out, args[0])
			return nil
		}
		return err
	}
	if args[0] == "create" {
		if _, ok := patch["available"]; !ok {
			patch["available"] = true
		}
		if _, ok := patch["customName"]; !ok {
			patch["customName"] = true
		}
		base := resolvePeerAPIURL(apiFlag, db)
		if base == "" {
			return fmt.Errorf("missing CLOWDER_API_URL")
		}
		var result json.RawMessage
		if err := pluginHTTPJSON("POST", base+"/api/v1/agents", patch, &result); err != nil {
			return err
		}
		return writeRedactedJSON(out, result)
	}

	base := resolvePeerAPIURL(apiFlag, db)
	if base == "" {
		return fmt.Errorf("missing CLOWDER_API_URL")
	}
	var result json.RawMessage
	if err := patchAgentFields(base, id, patch, &result); err != nil {
		return err
	}
	return writeRedactedJSON(out, result)
}

func patchAgentFields(base, id string, patch map[string]any, out *json.RawMessage) error {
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
	var sink json.RawMessage
	if out == nil {
		out = &sink
	}
	return pluginHTTPJSON(http.MethodPatch, base+"/api/v1/agents/"+url.PathEscape(id), existing, out)
}

func writeRedactedJSON(out io.Writer, raw json.RawMessage) error {
	redacted := migration.RedactDataURLs(string(raw))
	var val any
	if err := json.Unmarshal([]byte(redacted), &val); err != nil {
		_, wErr := io.WriteString(out, redacted+"\n")
		return wErr
	}
	return encodeIndentedJSON(out, val)
}
