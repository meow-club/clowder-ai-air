package runtime

import (
	"context"
	"os"
	"path/filepath"
	"strings"
)

// ExtractDSHAPIKeyFromCredentialsYAML extracts a non-empty DEEPSEEK_API_KEY from
// DSH's `.credentials.yaml` (`version: 1` nested `refs:` block or pre-release flat layout).
// Browser session / platform grant tokens under `records:` do NOT satisfy DSH's
// `deepseek-official` route and are intentionally ignored.
func ExtractDSHAPIKeyFromCredentialsYAML(raw []byte) string {
	lines := strings.Split(string(raw), "\n")
	inRefs := false
	refsIndent := -1
	for _, rawLine := range lines {
		trimmed := strings.TrimSpace(rawLine)
		if trimmed == "" || strings.HasPrefix(trimmed, "#") {
			continue
		}
		indent := len(rawLine) - len(strings.TrimLeft(rawLine, " \t"))
		if inRefs {
			if indent <= refsIndent {
				inRefs = false
			} else if k, v, ok := strings.Cut(trimmed, ":"); ok && strings.TrimSpace(k) == "DEEPSEEK_API_KEY" {
				if val := unquoteYAMLValue(v); val != "" {
					return val
				}
			}
		}
		if indent == 0 {
			if k, v, ok := strings.Cut(trimmed, ":"); ok {
				key := strings.TrimSpace(k)
				if key == "refs" && strings.TrimSpace(stripYAMLComment(v)) == "" {
					inRefs = true
					refsIndent = indent
					continue
				}
				// Support pre-release flat `.credentials.yaml` layout.
				if key == "DEEPSEEK_API_KEY" {
					if val := unquoteYAMLValue(v); val != "" {
						return val
					}
				}
			}
		}
	}
	return ""
}

func stripYAMLComment(v string) string {
	v = strings.TrimSpace(v)
	if v == "" {
		return ""
	}
	if v[0] == '"' || v[0] == '\'' {
		quote := v[0]
		for i := 1; i < len(v); i++ {
			if v[i] == quote && (quote == '\'' || v[i-1] != '\\') {
				return v[:i+1]
			}
		}
		return v
	}
	if idx := strings.Index(v, " #"); idx >= 0 {
		return strings.TrimSpace(v[:idx])
	}
	return v
}

func unquoteYAMLValue(v string) string {
	s := strings.TrimSpace(stripYAMLComment(v))
	if s == "" || s == "null" || s == "~" || s == `""` || s == "''" {
		return ""
	}
	if len(s) >= 2 && ((s[0] == '"' && s[len(s)-1] == '"') || (s[0] == '\'' && s[len(s)-1] == '\'')) {
		s = s[1 : len(s)-1]
	}
	return strings.TrimSpace(s)
}

// HasDSHDesktopAccountGrant reports whether DSH's `.credentials.yaml` contains a
// non-empty `deepseek-account-platform/*` (excluding anonymous `device`) login
// grant token written by DeepSeek Harness Desktop / `dsh` account sign-in.
// Local web `client-connection/browser-session` secrets and device IDs do not count.
func HasDSHDesktopAccountGrant(raw []byte) bool {
	lines := strings.Split(string(raw), "\n")
	inRecords := false
	recordsIndent := -1
	inRecord := false
	recordIndent := -1
	isAccountRecord := false
	inPayload := false
	payloadIndent := -1

	for _, rawLine := range lines {
		trimmed := strings.TrimSpace(rawLine)
		if trimmed == "" || strings.HasPrefix(trimmed, "#") {
			continue
		}
		indent := len(rawLine) - len(strings.TrimLeft(rawLine, " \t"))
		if inRecords && indent <= recordsIndent {
			inRecords = false
			inRecord = false
			isAccountRecord = false
			inPayload = false
		}
		if !inRecords {
			if indent == 0 {
				if k, v, ok := strings.Cut(trimmed, ":"); ok && strings.TrimSpace(k) == "records" && strings.TrimSpace(stripYAMLComment(v)) == "" {
					inRecords = true
					recordsIndent = indent
				}
			}
			continue
		}
		if inRecord && indent <= recordIndent {
			inRecord = false
			isAccountRecord = false
			inPayload = false
		}
		if !inRecord {
			if k, v, ok := strings.Cut(trimmed, ":"); ok && strings.TrimSpace(stripYAMLComment(v)) == "" {
				recKey := strings.Trim(strings.TrimSpace(k), `"'`)
				inRecord = true
				recordIndent = indent
				isAccountRecord = strings.HasPrefix(recKey, "deepseek-account-platform/") && recKey != "deepseek-account-platform/device"
				inPayload = false
			}
			continue
		}
		if !isAccountRecord {
			continue
		}
		if inPayload && indent <= payloadIndent {
			inPayload = false
		}
		if !inPayload {
			if k, v, ok := strings.Cut(trimmed, ":"); ok && strings.TrimSpace(k) == "payload" && strings.TrimSpace(stripYAMLComment(v)) == "" {
				inPayload = true
				payloadIndent = indent
			}
			continue
		}
		if k, v, ok := strings.Cut(trimmed, ":"); ok && strings.TrimSpace(k) == "token" {
			if unquoteYAMLValue(v) != "" {
				return true
			}
		}
	}
	return false
}

func resolveDSHHomeDir(env map[string]string) string {
	if env != nil {
		if d := strings.TrimSpace(env["DSH_HOME"]); d != "" {
			return d
		}
	}
	if d := strings.TrimSpace(os.Getenv("DSH_HOME")); d != "" {
		return d
	}
	home, err := os.UserHomeDir()
	if err != nil || home == "" {
		return ""
	}
	return filepath.Join(home, ".dsh")
}

func hasDeepSeekAPIKey(env map[string]string, stripEnv []string) bool {
	if env != nil {
		if v, ok := env["DEEPSEEK_API_KEY"]; ok {
			if strings.TrimSpace(v) != "" {
				return true
			}
		}
	}
	stripped := false
	for _, k := range stripEnv {
		if strings.EqualFold(strings.TrimSpace(k), "DEEPSEEK_API_KEY") {
			stripped = true
			break
		}
	}
	if !stripped {
		if env == nil || env["DEEPSEEK_API_KEY"] == "" {
			// Respect explicit empty override in env map if key is present.
			_, overridden := env["DEEPSEEK_API_KEY"]
			if !overridden && strings.TrimSpace(os.Getenv("DEEPSEEK_API_KEY")) != "" {
				return true
			}
		}
	}
	dshHome := resolveDSHHomeDir(env)
	if dshHome == "" {
		return false
	}
	if raw, err := os.ReadFile(filepath.Join(dshHome, ".credentials.yaml")); err == nil {
		if ExtractDSHAPIKeyFromCredentialsYAML(raw) != "" {
			return true
		}
	}
	if raw, err := os.ReadFile(filepath.Join(dshHome, ".env")); err == nil {
		for _, ln := range strings.Split(string(raw), "\n") {
			k, v, ok := strings.Cut(strings.TrimSpace(ln), "=")
			if ok && strings.TrimSpace(k) == "DEEPSEEK_API_KEY" && strings.Trim(strings.TrimSpace(v), `"'`) != "" {
				return true
			}
		}
	}
	return false
}

func hasDeepSeekDesktopAccount(env map[string]string) bool {
	dshHome := resolveDSHHomeDir(env)
	if dshHome == "" {
		return false
	}
	raw, err := os.ReadFile(filepath.Join(dshHome, ".credentials.yaml"))
	if err != nil {
		return false
	}
	return HasDSHDesktopAccountGrant(raw)
}

func checkDeepSeekAuth(_ context.Context, _ string) AuthStatus {
	if hasDeepSeekAPIKey(nil, nil) {
		return AuthStatus{State: AuthStateLoggedIn, Account: "DEEPSEEK_API_KEY"}
	}
	if resolveDSHHomeDir(nil) == "" {
		return AuthStatus{State: AuthStateUnknown}
	}
	if hasDeepSeekDesktopAccount(nil) {
		return AuthStatus{State: AuthStateLoggedIn, Account: "DeepSeek 账号"}
	}
	return AuthStatus{State: AuthStateLoggedOut, Detail: "未登录 DeepSeek 桌面版账号或配置 DEEPSEEK_API_KEY"}
}
