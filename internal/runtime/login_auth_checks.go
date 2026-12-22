package runtime

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	goruntime "runtime"
	"sort"
	"strings"
	"time"
)

type grokAuthEntry struct {
	Key         string `json:"key"`
	AccessToken string `json:"access_token"`
	Token       string `json:"token"`
	Email       string `json:"email"`
	ExpiresAt   string `json:"expires_at"`
}

var (
	agySignedInRe    = regexp.MustCompile(`(?i)signed in as\s+([^\s(]+)`)
	kimiTomlAPIKeyRe = regexp.MustCompile(`(?m)^\s*api_key\s*=\s*"([^"]+)"`)
)

// parseGrokAuthJSON supports both Grok Build CLI's nested map schema
// (`{"https://accounts.x.ai": {"key": "...", "email": "...", "expires_at": "..."}}`)
// and flat credential objects.
func parseGrokAuthJSON(raw []byte) (grokAuthEntry, bool, bool) {
	raw = bytes.TrimSpace(raw)
	if len(raw) == 0 {
		return grokAuthEntry{}, false, true
	}
	var flat grokAuthEntry
	if err := json.Unmarshal(raw, &flat); err != nil {
		return grokAuthEntry{}, false, false
	}
	if strings.TrimSpace(flat.Key) != "" || strings.TrimSpace(flat.AccessToken) != "" || strings.TrimSpace(flat.Token) != "" {
		return flat, true, true
	}
	var nested map[string]grokAuthEntry
	if err := json.Unmarshal(raw, &nested); err == nil && len(nested) > 0 {
		keys := make([]string, 0, len(nested))
		for k := range nested {
			keys = append(keys, k)
		}
		sort.Strings(keys)
		for _, k := range keys {
			c := nested[k]
			if strings.TrimSpace(c.Key) != "" || strings.TrimSpace(c.AccessToken) != "" || strings.TrimSpace(c.Token) != "" {
				return c, true, true
			}
		}
	}
	return grokAuthEntry{}, false, true
}

func checkGrokAuth(_ context.Context, _ string) AuthStatus {
	if strings.TrimSpace(os.Getenv("XAI_API_KEY")) != "" {
		return AuthStatus{State: AuthStateLoggedIn, Account: "XAI_API_KEY"}
	}
	grokHome := strings.TrimSpace(os.Getenv("GROK_HOME"))
	if grokHome == "" {
		home, err := os.UserHomeDir()
		if err != nil || home == "" {
			return AuthStatus{State: AuthStateUnknown}
		}
		grokHome = filepath.Join(home, ".grok")
	}
	raw, err := os.ReadFile(filepath.Join(grokHome, "auth.json"))
	if err != nil {
		if os.IsNotExist(err) {
			return AuthStatus{State: AuthStateLoggedOut, Detail: "未登录"}
		}
		return AuthStatus{State: AuthStateUnknown}
	}
	cred, found, validJSON := parseGrokAuthJSON(raw)
	if !validJSON {
		return AuthStatus{State: AuthStateLoggedOut, Detail: "凭证格式无效"}
	}
	if !found {
		return AuthStatus{State: AuthStateLoggedOut, Detail: "未登录"}
	}
	if exp := strings.TrimSpace(cred.ExpiresAt); exp != "" {
		if t, err := time.Parse(time.RFC3339, exp); err == nil && time.Now().After(t) {
			return AuthStatus{State: AuthStateLoggedOut, Account: cred.Email, Detail: "登录已过期"}
		}
	}
	return AuthStatus{State: AuthStateLoggedIn, Account: strings.TrimSpace(cred.Email)}
}

func checkClaudeAuth(ctx context.Context, binPath string) AuthStatus {
	if strings.TrimSpace(os.Getenv("ANTHROPIC_API_KEY")) != "" || strings.TrimSpace(os.Getenv("ANTHROPIC_AUTH_TOKEN")) != "" {
		return AuthStatus{State: AuthStateLoggedIn, Account: "API Key"}
	}
	tctx, cancel := context.WithTimeout(ctx, authStatusCheckTimout)
	defer cancel()
	out, _ := runProbeStdout(tctx, binPath, "auth", "status")
	if len(bytes.TrimSpace(out)) == 0 {
		return AuthStatus{State: AuthStateUnknown}
	}
	var resp struct {
		LoggedIn   bool   `json:"loggedIn"`
		AuthMethod string `json:"authMethod"`
		Email      string `json:"email"`
	}
	if err := json.Unmarshal(out, &resp); err != nil {
		return AuthStatus{State: AuthStateUnknown}
	}
	if resp.LoggedIn {
		acct := strings.TrimSpace(resp.Email)
		if acct == "" {
			acct = strings.TrimSpace(resp.AuthMethod)
		}
		return AuthStatus{State: AuthStateLoggedIn, Account: acct}
	}
	return AuthStatus{State: AuthStateLoggedOut, Detail: "未登录"}
}

func checkCodexAuth(_ context.Context, _ string) AuthStatus {
	if strings.TrimSpace(os.Getenv("OPENAI_API_KEY")) != "" {
		return AuthStatus{State: AuthStateLoggedIn, Account: "OPENAI_API_KEY"}
	}
	codexHome := CodexHomeDir()
	if codexHome == "" {
		return AuthStatus{State: AuthStateUnknown}
	}
	// Respect Codex's configured credential store mode (matches internal/accounts/codex.go).
	var credMode string
	if cfgRaw, err := os.ReadFile(filepath.Join(codexHome, "config.toml")); err == nil {
		credMode = ReadCodexCredStoreMode(string(cfgRaw))
	}
	if credMode == "keyring" {
		// Keychain credentials are owned by accounts.Manager; do not falsely mark logged_out.
		return AuthStatus{State: AuthStateUnknown}
	}
	authPath := filepath.Join(codexHome, "auth.json")
	if raw, err := os.ReadFile(authPath); err == nil {
		var payload struct {
			AuthMode     string `json:"auth_mode"`
			OpenAIAPIKey string `json:"OPENAI_API_KEY"`
			Tokens       struct {
				AccessToken string `json:"access_token"`
			} `json:"tokens"`
		}
		if json.Unmarshal(bytes.TrimSpace(raw), &payload) != nil {
			if len(bytes.TrimSpace(raw)) > 0 {
				return AuthStatus{State: AuthStateUnknown}
			}
			return AuthStatus{State: AuthStateLoggedOut, Detail: "未登录"}
		}
		if strings.TrimSpace(payload.Tokens.AccessToken) != "" {
			return AuthStatus{State: AuthStateLoggedIn, Account: "Codex"}
		}
		if strings.EqualFold(strings.TrimSpace(payload.AuthMode), "apikey") && strings.TrimSpace(payload.OpenAIAPIKey) != "" {
			return AuthStatus{State: AuthStateLoggedIn, Account: "OPENAI_API_KEY"}
		}
		if strings.TrimSpace(payload.OpenAIAPIKey) != "" {
			return AuthStatus{State: AuthStateLoggedIn, Account: "OPENAI_API_KEY"}
		}
		return AuthStatus{State: AuthStateLoggedOut, Detail: "未登录"}
	} else if !os.IsNotExist(err) {
		return AuthStatus{State: AuthStateUnknown}
	}
	if goruntime.GOOS == "darwin" && credMode == "auto" {
		// On macOS "auto" mode may store credentials in Keychain without auth.json.
		return AuthStatus{State: AuthStateUnknown}
	}
	return AuthStatus{State: AuthStateLoggedOut, Detail: "未登录"}
}

func checkDevinAuth(ctx context.Context, binPath string) AuthStatus {
	credPath := devinCredentialsPath()
	if credPath == "" {
		return AuthStatus{State: AuthStateUnknown}
	}
	raw, err := os.ReadFile(credPath)
	if err != nil {
		if os.IsNotExist(err) {
			return AuthStatus{State: AuthStateLoggedOut, Detail: "未登录"}
		}
		return AuthStatus{State: AuthStateUnknown}
	}
	if len(bytes.TrimSpace(raw)) == 0 {
		return AuthStatus{State: AuthStateLoggedOut, Detail: "未登录"}
	}
	// Enrich with real account email via `devin auth status` when binary is available.
	// Devin CLI contacts Devin's servers which can take 3-11s in real networks.
	if strings.TrimSpace(binPath) != "" {
		tctx, cancel := context.WithTimeout(ctx, devinAuthCheckTimeout)
		out, ok := runProbeCombinedOutput(tctx, binPath, "auth", "status")
		cancel()
		if st, parsed := parseDevinAuthStatusOutput(string(out), ok); parsed {
			return st
		}
	}
	return AuthStatus{State: AuthStateLoggedIn, Account: "Devin"}
}

func devinCredentialsPath() string {
	if goruntime.GOOS == "windows" {
		if app := strings.TrimSpace(os.Getenv("APPDATA")); app != "" {
			return filepath.Join(app, "devin", "credentials.toml")
		}
	}
	if xdg := strings.TrimSpace(os.Getenv("XDG_DATA_HOME")); xdg != "" {
		return filepath.Join(xdg, "devin", "credentials.toml")
	}
	home, err := os.UserHomeDir()
	if err != nil || home == "" {
		return ""
	}
	return filepath.Join(home, ".local", "share", "devin", "credentials.toml")
}

func parseDevinAuthStatusOutput(raw string, ok bool) (AuthStatus, bool) {
	cleaned := strings.TrimSpace(ansiEscapeRe.ReplaceAllString(raw, ""))
	if cleaned == "" {
		return AuthStatus{}, false
	}
	lower := strings.ToLower(cleaned)
	// Revoked/expired Devin tokens may still print "Logged in" at the top followed
	// by "Invalid token" / "Authentication required" / "try logging out and logging in again".
	for _, revoked := range []string{
		"not logged in",
		"not authenticated",
		"authentication required",
		"invalid token",
		"try logging out and logging in again",
	} {
		if strings.Contains(lower, revoked) {
			return AuthStatus{State: AuthStateLoggedOut, Detail: "登录已失效"}, true
		}
	}
	if !ok && !strings.Contains(lower, "logged in") {
		return AuthStatus{}, false
	}
	var email, name, tier string
	for _, ln := range strings.Split(cleaned, "\n") {
		k, v, has := strings.Cut(strings.TrimSpace(ln), ":")
		if !has {
			continue
		}
		v = strings.TrimSpace(v)
		switch strings.ToLower(strings.TrimSpace(k)) {
		case "email":
			if email == "" && v != "" {
				email = v
			}
		case "name":
			if name == "" && v != "" {
				name = v
			}
		case "tier":
			if tier == "" && v != "" {
				tier = v
			}
		}
	}
	acct := email
	if acct == "" {
		acct = name
	}
	if acct == "" {
		acct = "Devin"
	}
	if strings.Contains(lower, "logged in") || email != "" {
		return AuthStatus{State: AuthStateLoggedIn, Account: acct, Detail: tier}, true
	}
	return AuthStatus{}, false
}

func checkAntigravityAuth(_ context.Context, _ string) AuthStatus {
	tokenPath := AgyTokenPath()
	if tokenPath == "" {
		return AuthStatus{State: AuthStateUnknown}
	}
	// Check both unified and legacy plaintext token files using the real JSON payload parser.
	// Do not blindly run `agy login --status` in background probes: old builds may trigger OS ShellExecuteW popups.
	candidates := []string{filepath.Join(filepath.Dir(tokenPath), "antigravity-oauth-token-unified"), tokenPath}
	for _, cand := range candidates {
		raw, err := os.ReadFile(cand)
		if err != nil || len(bytes.TrimSpace(raw)) == 0 {
			continue
		}
		if ExtractAntigravityAccessToken(raw) != "" {
			return AuthStatus{State: AuthStateLoggedIn, Account: "Antigravity"}
		}
	}
	return AuthStatus{State: AuthStateUnknown}
}

func parseAntigravityAuthOutput(raw string, ok bool) AuthStatus {
	txt := strings.TrimSpace(ansiEscapeRe.ReplaceAllString(raw, ""))
	lower := strings.ToLower(txt)
	if strings.Contains(lower, "unknown flag") || strings.Contains(lower, "unknown command") || strings.Contains(lower, "unrecognized") {
		return AuthStatus{State: AuthStateUnknown}
	}
	if strings.Contains(lower, "not signed in") || strings.Contains(lower, "not logged in") || strings.Contains(lower, "no credentials") {
		return AuthStatus{State: AuthStateLoggedOut, Detail: "未登录"}
	}
	if m := agySignedInRe.FindStringSubmatch(txt); len(m) == 2 {
		return AuthStatus{State: AuthStateLoggedIn, Account: strings.TrimRight(m[1], ".,;:")}
	}
	if ok && (strings.Contains(lower, "signed in") || strings.Contains(lower, "logged in")) {
		return AuthStatus{State: AuthStateLoggedIn, Account: "Antigravity"}
	}
	if !ok && txt != "" {
		return AuthStatus{State: AuthStateLoggedOut, Detail: "未登录"}
	}
	return AuthStatus{State: AuthStateUnknown}
}

func checkPiAuth(_ context.Context, _ string) AuthStatus {
	agentDir := strings.TrimSpace(os.Getenv("PI_CODING_AGENT_DIR"))
	if agentDir == "" {
		home, err := os.UserHomeDir()
		if err != nil || home == "" {
			return AuthStatus{State: AuthStateUnknown}
		}
		agentDir = filepath.Join(home, ".pi", "agent")
	}
	var ready []string
	seen := map[string]bool{}
	addReady := func(name string) {
		name = strings.TrimSpace(name)
		if name == "" || seen[name] {
			return
		}
		seen[name] = true
		ready = append(ready, name)
	}

	if raw, err := os.ReadFile(filepath.Join(agentDir, "auth.json")); err == nil {
		var entries map[string]map[string]any
		if json.Unmarshal(raw, &entries) == nil {
			for prov, val := range entries {
				if hasNonEmptyStringField(val, "key", "apiKey", "api_key", "access", "accessToken", "access_token", "token", "refresh") {
					addReady(prov)
				}
			}
		}
	}
	if raw, err := os.ReadFile(filepath.Join(agentDir, "models.json")); err == nil {
		var cfg struct {
			Providers map[string]struct {
				APIKey string `json:"apiKey"`
			} `json:"providers"`
		}
		if json.Unmarshal(raw, &cfg) == nil {
			for prov, p := range cfg.Providers {
				if strings.TrimSpace(p.APIKey) != "" {
					addReady(prov)
				}
			}
		}
	}
	if len(ready) > 0 {
		sort.Strings(ready)
		label := strings.Join(ready, ", ")
		if len(ready) > 2 {
			label = fmt.Sprintf("%s, %s +%d", ready[0], ready[1], len(ready)-2)
		}
		return AuthStatus{State: AuthStateLoggedIn, Account: label}
	}
	for _, envKey := range []string{"ANTHROPIC_API_KEY", "OPENAI_API_KEY", "GEMINI_API_KEY", "OPENROUTER_API_KEY", "DEEPSEEK_API_KEY"} {
		if strings.TrimSpace(os.Getenv(envKey)) != "" {
			return AuthStatus{State: AuthStateLoggedIn, Account: envKey}
		}
	}
	return AuthStatus{State: AuthStateLoggedOut, Detail: "未配置凭证"}
}

func checkKimiAuth(_ context.Context, _ string) AuthStatus {
	for _, envKey := range []string{"KIMI_API_KEY", "MOONSHOT_API_KEY"} {
		if strings.TrimSpace(os.Getenv(envKey)) != "" {
			return AuthStatus{State: AuthStateLoggedIn, Account: envKey}
		}
	}
	shareDir := KimiHomeDir()
	if shareDir == "" {
		return AuthStatus{State: AuthStateUnknown}
	}
	for _, credName := range []string{"credentials.json", "auth.json"} {
		if raw, err := os.ReadFile(filepath.Join(shareDir, credName)); err == nil {
			var m map[string]any
			if json.Unmarshal(raw, &m) == nil && hasNonEmptyStringField(m, "access_token", "accessToken", "token", "refresh_token", "api_key", "key") {
				acct, _ := m["email"].(string)
				if strings.TrimSpace(acct) == "" {
					acct = "Kimi"
				}
				return AuthStatus{State: AuthStateLoggedIn, Account: strings.TrimSpace(acct)}
			}
		}
	}
	if raw, err := os.ReadFile(filepath.Join(shareDir, "config.toml")); err == nil {
		if m := kimiTomlAPIKeyRe.FindStringSubmatch(string(raw)); len(m) == 2 && strings.TrimSpace(m[1]) != "" {
			return AuthStatus{State: AuthStateLoggedIn, Account: "config.toml"}
		}
	}
	return AuthStatus{State: AuthStateLoggedOut, Detail: "未登录"}
}

func checkOpenCodeAuth(_ context.Context, _ string) AuthStatus {
	home, _ := os.UserHomeDir()
	var authPaths []string
	if xdg := strings.TrimSpace(os.Getenv("XDG_DATA_HOME")); xdg != "" {
		authPaths = append(authPaths, filepath.Join(xdg, "opencode", "auth.json"))
	}
	if home != "" {
		authPaths = append(authPaths,
			filepath.Join(home, ".local", "share", "opencode", "auth.json"),
			filepath.Join(home, ".opencode", "auth.json"),
		)
	}
	for _, p := range authPaths {
		raw, err := os.ReadFile(p)
		if err != nil {
			continue
		}
		var entries map[string]map[string]any
		if json.Unmarshal(raw, &entries) == nil {
			var ready []string
			for prov, val := range entries {
				if hasNonEmptyStringField(val, "key", "apiKey", "access", "access_token", "token", "refresh") {
					ready = append(ready, prov)
				}
			}
			if len(ready) > 0 {
				sort.Strings(ready)
				label := strings.Join(ready, ", ")
				if len(ready) > 2 {
					label = fmt.Sprintf("%s, %s +%d", ready[0], ready[1], len(ready)-2)
				}
				return AuthStatus{State: AuthStateLoggedIn, Account: label}
			}
		}
	}

	var cfgPaths []string
	if p := strings.TrimSpace(os.Getenv("OPENCODE_CONFIG")); p != "" {
		cfgPaths = append(cfgPaths, p)
	}
	if home != "" {
		cfgPaths = append(cfgPaths,
			filepath.Join(home, ".config", "opencode", "opencode.json"),
			filepath.Join(home, ".opencode", "opencode.json"),
		)
	}
	for _, p := range cfgPaths {
		raw, err := os.ReadFile(p)
		if err != nil {
			continue
		}
		var cfg struct {
			Provider map[string]struct {
				Options map[string]any `json:"options"`
			} `json:"provider"`
		}
		if json.Unmarshal(raw, &cfg) == nil {
			for prov, pr := range cfg.Provider {
				if hasNonEmptyStringField(pr.Options, "apiKey", "api_key", "key", "token") {
					return AuthStatus{State: AuthStateLoggedIn, Account: prov}
				}
			}
		}
	}
	for _, envKey := range []string{"ANTHROPIC_API_KEY", "OPENAI_API_KEY", "OPENROUTER_API_KEY", "GEMINI_API_KEY", "DEEPSEEK_API_KEY"} {
		if strings.TrimSpace(os.Getenv(envKey)) != "" {
			return AuthStatus{State: AuthStateLoggedIn, Account: envKey}
		}
	}
	return AuthStatus{State: AuthStateLoggedOut, Detail: "未登录"}
}

func checkGeminiAuth(_ context.Context, _ string) AuthStatus {
	for _, envKey := range []string{"GEMINI_API_KEY", "GOOGLE_API_KEY"} {
		if strings.TrimSpace(os.Getenv(envKey)) != "" {
			return AuthStatus{State: AuthStateLoggedIn, Account: envKey}
		}
	}
	if strings.TrimSpace(os.Getenv("GOOGLE_CLOUD_PROJECT")) != "" && strings.TrimSpace(os.Getenv("GOOGLE_GENAI_USE_VERTEXAI")) != "" {
		return AuthStatus{State: AuthStateLoggedIn, Account: "Vertex AI"}
	}
	geminiHome := GeminiConfigDir()
	if geminiHome == "" {
		return AuthStatus{State: AuthStateUnknown}
	}
	var activeEmail string
	if raw, err := os.ReadFile(filepath.Join(geminiHome, "google_accounts.json")); err == nil {
		var acc struct {
			Active string `json:"active"`
		}
		if json.Unmarshal(raw, &acc) == nil && strings.TrimSpace(acc.Active) != "" {
			activeEmail = strings.TrimSpace(acc.Active)
		}
	}
	if raw, err := os.ReadFile(filepath.Join(geminiHome, "oauth_creds.json")); err == nil {
		var m map[string]any
		if json.Unmarshal(raw, &m) == nil && hasNonEmptyStringField(m, "access_token", "refresh_token", "id_token") {
			acct := activeEmail
			if acct == "" {
				acct = "Google OAuth"
			}
			return AuthStatus{State: AuthStateLoggedIn, Account: acct}
		}
	}
	return AuthStatus{State: AuthStateLoggedOut, Detail: "未登录"}
}

func hasNonEmptyStringField(m map[string]any, keys ...string) bool {
	if len(m) == 0 {
		return false
	}
	for _, k := range keys {
		if v, ok := m[k].(string); ok && strings.TrimSpace(v) != "" {
			return true
		}
	}
	return false
}
