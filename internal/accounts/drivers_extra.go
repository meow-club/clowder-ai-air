package accounts

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"runtime"
	"sort"
	"strings"
	"time"

	clowderruntime "github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/usage"
)

// --- Default path helpers for all non-Codex/Claude CLIs ---

func defaultAgyTokenPath() string     { return clowderruntime.AgyTokenPath() }
func defaultGrokHome() string         { return clowderruntime.GrokHomeDir() }
func defaultDevinCredPath() string    { return clowderruntime.DevinCredPath() }
func defaultKimiHome() string         { return clowderruntime.KimiHomeDir() }
func defaultGeminiHome() string       { return clowderruntime.GeminiConfigDir() }
func defaultDSHHome() string          { return clowderruntime.DSHHomeDir() }
func defaultOpenCodeAuthPath() string { return clowderruntime.OpenCodeAuthPath() }
func defaultPiAgentDir() string       { return clowderruntime.PiAgentDir() }

func methodsOf(spec clowderruntime.AdapterSpec) []clowderruntime.AuthMethodSpec {
	if spec.Auth == nil || len(spec.Auth.Methods) == 0 {
		return nil
	}
	return append([]clowderruntime.AuthMethodSpec{}, spec.Auth.Methods...)
}

func shortHash(b []byte) string {
	sum := sha256.Sum256(b)
	return hex.EncodeToString(sum[:5])
}

// =========================================================================
// 1. Antigravity (`agy`) — aligned with Magpie agy_keyring.go
// =========================================================================

type antigravityDriver struct{}

func (antigravityDriver) ID() string { return AdapterAntigravity }

func (antigravityDriver) Capability(spec clowderruntime.AdapterSpec, installed bool) AdapterCapability {
	methods := methodsOf(spec)
	return AdapterCapability{
		ID:                 spec.ID,
		Label:              spec.Label,
		Installed:          installed,
		Supported:          true,
		AccountKind:        AccountKindAccount,
		CanOAuthAdd:        len(methods) > 0,
		LoginMethods:       methods,
		CanTokenAdd:        false,
		SupportsQuota:      true,
		SupportsAutoSwitch: true,
	}
}

func decodeGoKeyringValue(raw string) []byte {
	return clowderruntime.DecodeGoKeyringValue(raw)
}

func parseAgyTokenJSON(raw []byte) (email string, ok bool) {
	raw = bytes.TrimSpace(raw)
	if len(raw) == 0 {
		return "", false
	}
	var doc struct {
		Email string `json:"id_token_email"`
		Token *struct {
			AccessToken  string `json:"access_token"`
			RefreshToken string `json:"refresh_token"`
		} `json:"token"`
		AccessToken  string `json:"access_token"`
		RefreshToken string `json:"refresh_token"`
	}
	if json.Unmarshal(raw, &doc) != nil {
		return "", false
	}
	hasTok := (doc.Token != nil && (doc.Token.AccessToken != "" || doc.Token.RefreshToken != "")) ||
		doc.AccessToken != "" || doc.RefreshToken != ""
	if !hasTok {
		return "", false
	}
	email = strings.TrimSpace(doc.Email)
	if email == "" {
		email = "antigravity-" + shortHash(raw)
	}
	return email, true
}

const (
	agyKeyringService             = "gemini"
	agyUnifiedAccount             = "antigravity-unified"
	agyLegacyAccount              = "antigravity"
	agyForceFileTokenStorageEnv   = "AGY_CLI_FORCE_FILE_TOKEN_STORAGE"
	agyUnifiedTokenFileName       = "antigravity-oauth-token-unified"
	agyUnifiedSessionFlagFileName = "antigravity-oauth-token-unified-session"
	agyLegacyTokenFileName        = "antigravity-oauth-token"
)

// agyIsolatedHomeEnv returns an isolated HOME/USERPROFILE environment that forces agy CLI
// to use file-based token storage inside dir instead of touching the host OS keyring.
func agyIsolatedHomeEnv(dir string) map[string]string {
	return isolatedHomeEnv(dir, map[string]string{
		agyForceFileTokenStorageEnv: "1",
	})
}

// readAgyTokenFileInDir reads an Antigravity OAuth token file from cliDir, preferring
// the unified file name when present and falling back to the legacy file name.
func readAgyTokenFileInDir(cliDir string) ([]byte, bool) {
	if strings.TrimSpace(cliDir) == "" {
		return nil, false
	}
	for _, name := range []string{agyUnifiedTokenFileName, agyLegacyTokenFileName} {
		p := filepath.Join(cliDir, name)
		if b, err := os.ReadFile(p); err == nil && len(bytes.TrimSpace(b)) > 0 {
			return bytes.TrimSpace(b), true
		}
	}
	return nil, false
}

func agyTokenHasUnifiedFlag(raw []byte) bool {
	var doc struct {
		Unified bool `json:"unified"`
	}
	return json.Unmarshal(bytes.TrimSpace(raw), &doc) == nil && doc.Unified
}

// writeAgyTokenFilesInDir materializes file-based Antigravity credentials inside cliDir
// matching agy CLI's AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1 storage contract:
//   - unified payloads ("unified": true): write antigravity-oauth-token-unified and ensure
//     antigravity-oauth-token-unified-session exists (in that order), removing legacy token if !concurrent.
//   - legacy payloads: write antigravity-oauth-token and remove unified-session BEFORE unified token
//     if !concurrent, so agy never observes an orphaned unified-session marker without its token file.
func writeAgyTokenFilesInDir(cliDir string, raw []byte, concurrent bool) error {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 {
		return errors.New("缺少 Antigravity 凭证")
	}
	if err := os.MkdirAll(cliDir, 0o700); err != nil {
		return err
	}
	data := append(cloneRaw(trimmed), '\n')
	unifiedPath := filepath.Join(cliDir, agyUnifiedTokenFileName)
	unifiedFlagPath := filepath.Join(cliDir, agyUnifiedSessionFlagFileName)
	legacyPath := filepath.Join(cliDir, agyLegacyTokenFileName)

	writeIfAllowed := func(path string) error {
		if concurrent {
			if existing, ok := readFileTrimmed(path); ok && len(existing) > 0 {
				return nil
			}
		}
		return writeFileAtomic(path, data, 0o600)
	}

	if agyTokenHasUnifiedFlag(trimmed) {
		if err := writeIfAllowed(unifiedPath); err != nil {
			return err
		}
		if _, err := os.Stat(unifiedFlagPath); err != nil {
			if err := writeFileAtomic(unifiedFlagPath, nil, 0o600); err != nil {
				return err
			}
		}
		if !concurrent {
			_ = os.Remove(legacyPath)
		}
		return nil
	}

	if err := writeIfAllowed(legacyPath); err != nil {
		return err
	}
	if !concurrent {
		_ = os.Remove(unifiedFlagPath)
		_ = os.Remove(unifiedPath)
	}
	return nil
}

func agyUnifiedSessionMarkerExists(m *Manager) bool {
	if p := m.agyTokenPathFn(); p != "" {
		// Default path: ~/.gemini/antigravity-cli/antigravity-oauth-token -> ~/.gemini/antigravity-unified-session
		geminiDir := filepath.Dir(filepath.Dir(p))
		_, err := os.Stat(filepath.Join(geminiDir, "antigravity-unified-session"))
		return err == nil
	}
	if home, err := os.UserHomeDir(); err == nil && home != "" {
		_, err := os.Stat(filepath.Join(home, ".gemini", "antigravity-unified-session"))
		return err == nil
	}
	return false
}

func (antigravityDriver) readLiveRaw(ctx context.Context, m *Manager) ([]byte, string, bool) {
	// Follow Antigravity's official ChainedAuth priority:
	// 1) OS Keyring unified entry (gemini / antigravity-unified)
	// 2) OS Keyring legacy entry  (gemini / antigravity)
	// 3) Plaintext fallback file  (~/.gemini/antigravity-cli/antigravity-oauth-token)
	tryCandidate := func(candidate []byte) ([]byte, string, bool) {
		decoded := decodeGoKeyringValue(string(candidate))
		if em, ok := parseAgyTokenJSON(decoded); ok {
			return decoded, em, true
		}
		return nil, "", false
	}

	if b, ok := m.readKeyring(ctx, agyKeyringService, agyUnifiedAccount); ok {
		if raw, em, hit := tryCandidate(b); hit {
			return raw, em, true
		}
	}
	if b, ok := m.readKeyring(ctx, agyKeyringService, agyLegacyAccount); ok {
		if raw, em, hit := tryCandidate(b); hit {
			return raw, em, true
		}
	}
	if p := m.agyTokenPathFn(); p != "" {
		candidates := []string{filepath.Join(filepath.Dir(p), agyUnifiedTokenFileName), p}
		for _, cand := range candidates {
			if b, err := os.ReadFile(cand); err == nil && len(bytes.TrimSpace(b)) > 0 {
				if raw, em, hit := tryCandidate(b); hit {
					return raw, em, true
				}
			}
		}
	}
	return nil, "", false
}

// ActiveAntigravityAuthRaw returns the decoded live Antigravity OAuth JSON payload
// following Antigravity's ChainedAuth priority (OS keyring unified -> legacy -> plaintext file).
func (m *Manager) ActiveAntigravityAuthRaw(ctx context.Context) []byte {
	if m == nil {
		return nil
	}
	raw, _, ok := (antigravityDriver{}).readLiveRaw(ctx, m)
	if !ok {
		return nil
	}
	return raw
}

func (antigravityDriver) ReadLive(ctx context.Context, m *Manager) ([]Account, string) {
	raw, email, found := (antigravityDriver{}).readLiveRaw(ctx, m)
	if !found {
		return nil, ""
	}
	accID := stableAccountID(AdapterAntigravity, email)
	acc := Account{
		ID:       accID,
		Adapter:  AdapterAntigravity,
		User:     email,
		Email:    emailIfContainsAt(email),
		Source:   "live",
		AuthKind: AuthKindOAuth,
		InPool:   true,
		SeenAt:   time.Now().UTC(),
		Auth:     json.RawMessage(raw),
	}
	return []Account{acc}, accID
}

func (antigravityDriver) WriteLive(ctx context.Context, m *Manager, acc Account) error {
	raw := bytes.TrimSpace(acc.Auth)
	if len(raw) == 0 {
		return errors.New("缺少 Antigravity 凭证")
	}

	keyringWritten := false
	if m.allowKeychain {
		accountName := agyLegacyAccount
		if agyTokenHasUnifiedFlag(raw) || agyUnifiedSessionMarkerExists(m) {
			accountName = agyUnifiedAccount
		} else if _, hasUnified := m.readKeyring(ctx, agyKeyringService, agyUnifiedAccount); hasUnified {
			accountName = agyUnifiedAccount
		}
		payload := raw
		if runtime.GOOS == "darwin" {
			payload = []byte("go-keyring-base64:" + base64.StdEncoding.EncodeToString(raw))
		}
		if err := m.writeKeyring(ctx, agyKeyringService, accountName, payload); err == nil {
			keyringWritten = true
		} else if !errors.Is(err, errKeyringUnsupported) {
			if p := m.agyTokenPathFn(); p != "" {
				return writeAgyTokenFilesInDir(filepath.Dir(p), raw, false)
			}
			return fmt.Errorf("写入 Antigravity 系统凭据失败: %w", err)
		}
	}

	if p := m.agyTokenPathFn(); p != "" {
		cliDir := filepath.Dir(p)
		unifiedPath := filepath.Join(cliDir, agyUnifiedTokenFileName)
		unifiedFlagPath := filepath.Join(cliDir, agyUnifiedSessionFlagFileName)
		_, legacyExists := os.Stat(p)
		_, unifiedExists := os.Stat(unifiedPath)
		_, unifiedFlagExists := os.Stat(unifiedFlagPath)
		if unifiedExists == nil || unifiedFlagExists == nil || legacyExists == nil || !keyringWritten {
			if agyTokenHasUnifiedFlag(raw) {
				if err := writeFileAtomic(unifiedPath, append(cloneRaw(raw), '\n'), 0o600); err != nil {
					return err
				}
				if unifiedFlagExists != nil {
					if err := writeFileAtomic(unifiedFlagPath, nil, 0o600); err != nil {
						return err
					}
				}
				if legacyExists == nil {
					_ = writeFileAtomic(p, append(cloneRaw(raw), '\n'), 0o600)
				}
			} else {
				if err := writeFileAtomic(p, append(cloneRaw(raw), '\n'), 0o600); err != nil {
					return err
				}
				_ = os.Remove(unifiedFlagPath)
				_ = os.Remove(unifiedPath)
			}
		}
	}
	return nil
}

func (antigravityDriver) PrepareIsolatedLogin(_ *Manager) (string, map[string]string, []string, error) {
	dir, err := os.MkdirTemp("", "clowder-agy-login-*")
	if err != nil {
		return "", nil, nil, err
	}
	// Run agy login with isolated HOME/USERPROFILE + AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1
	// so agy writes the OAuth token file cleanly inside dir instead of hitting OS Keychain.
	return dir, agyIsolatedHomeEnv(dir), []string{"GEMINI_API_KEY", "GOOGLE_API_KEY"}, nil
}

func (antigravityDriver) ImportFromIsolatedDir(_ context.Context, _ *Manager, dir, alias string) (Account, error) {
	cliDir := filepath.Join(dir, ".gemini", "antigravity-cli")
	raw, ok := readAgyTokenFileInDir(cliDir)
	if !ok {
		return Account{}, errors.New("未检测到 Antigravity 登录凭证，请确认授权已完成")
	}
	decoded := decodeGoKeyringValue(string(raw))
	email, ok := parseAgyTokenJSON(decoded)
	if !ok {
		return Account{}, errors.New("无法解析 Antigravity 凭证")
	}
	return Account{
		ID:       stableAccountID(AdapterAntigravity, email),
		Adapter:  AdapterAntigravity,
		User:     email,
		Email:    emailIfContainsAt(email),
		Alias:    strings.TrimSpace(alias),
		Source:   "oauth",
		AuthKind: AuthKindOAuth,
		InPool:   true,
		SeenAt:   time.Now().UTC(),
		Auth:     decoded,
	}, nil
}

func (antigravityDriver) AddToken(_ context.Context, _ *Manager, _, _ string) (Account, error) {
	return Account{}, errors.New("Antigravity 请使用官方 OAuth 或手动授权码登录")
}

func (antigravityDriver) ImportMagpieEntry(e magpieSavedLogin) (Account, bool) {
	if e.Agent != AdapterAntigravity && e.Agent != "plugin:agy-cli" {
		return Account{}, false
	}
	email, ok := parseAgyTokenJSON(e.Auth)
	if !ok {
		return Account{}, false
	}
	if strings.TrimSpace(e.User) != "" && strings.Contains(e.User, "@") {
		email = strings.TrimSpace(e.User)
	}
	return Account{
		ID:       stableAccountID(AdapterAntigravity, email),
		Adapter:  AdapterAntigravity,
		User:     email,
		Email:    emailIfContainsAt(email),
		Plan:     strings.TrimSpace(e.Plan),
		Source:   "magpie",
		AuthKind: AuthKindOAuth,
		InPool:   true,
		Lapsed:   strings.TrimSpace(e.Lapsed),
		SeenAt:   time.Now().UTC(),
		Auth:     e.Auth,
	}, true
}

func (antigravityDriver) ProbeQuota(ctx context.Context, m *Manager, acc Account, isActive bool, now time.Time) (AccountQuota, bool) {
	bin, ok := clowderruntime.ResolveCLIBinary("agy")
	if !ok {
		return AccountQuota{Error: "本机未安装 agy CLI", ReadAt: &now}, false
	}
	var env []string
	var tmpDir string
	var probeCLIDir string
	if !isActive {
		// Isolate non-active Antigravity probe into a temporary HOME with file-based token storage.
		var err error
		tmpDir, err = os.MkdirTemp("", "clowder-agy-probe-*")
		if err != nil {
			return AccountQuota{Error: err.Error(), ReadAt: &now}, false
		}
		defer os.RemoveAll(tmpDir)
		probeCLIDir = filepath.Join(tmpDir, ".gemini", "antigravity-cli")
		if err := writeAgyTokenFilesInDir(probeCLIDir, acc.Auth, false); err != nil {
			return AccountQuota{Error: err.Error(), ReadAt: &now}, false
		}
		env = envWithOverrides(agyIsolatedHomeEnv(tmpDir))
	}
	tctx, cancel := context.WithTimeout(ctx, 12*time.Second)
	defer cancel()
	env = clowderruntime.WithAgyAutoUpdateDisabled(env)
	stdout, stderr, runErr := m.runCmdFn(tctx, "", env, bin, "usage", "--json")
	var payload struct {
		Command *struct {
			Data *struct {
				Groups []struct {
					Name    string `json:"name"`
					Buckets []struct {
						Name              string  `json:"name"`
						Window            string  `json:"window"`
						RemainingFraction float64 `json:"remaining_fraction"`
						ResetTime         string  `json:"reset_time"`
					} `json:"buckets"`
				} `json:"groups"`
			} `json:"data"`
		} `json:"command"`
	}
	if json.Unmarshal(bytes.TrimSpace(stdout), &payload) != nil || payload.Command == nil || payload.Command.Data == nil {
		msg := strings.TrimSpace(string(stderr))
		if msg == "" && runErr != nil {
			msg = runErr.Error()
		}
		if msg == "" {
			msg = "当前账号暂无法读取 Antigravity 额度"
		}
		lower := strings.ToLower(msg)
		markLapsed := false
		for _, bad := range []string{"not logged in", "unauthenticated", "invalid_grant", "token expired", "login required", "authentication required"} {
			if strings.Contains(lower, bad) {
				markLapsed = true
				break
			}
		}
		return AccountQuota{Error: msg, ReadAt: &now}, markLapsed
	}
	q := AccountQuota{Plan: strings.TrimSpace(acc.Plan), Windows: []QuotaWindow{}, ReadAt: &now}
	for _, g := range payload.Command.Data.Groups {
		for _, b := range g.Buckets {
			used := math.Min(100, math.Max(0, math.Round((1-b.RemainingFraction)*1000)/10))
			winLabel := strings.TrimSpace(b.Window)
			var span int64
			switch strings.ToLower(winLabel) {
			case "5h":
				winLabel = "5 小时"
				span = 5 * 3600
			case "weekly":
				winLabel = "7 天"
				span = 7 * 86400
			default:
				if winLabel == "" {
					winLabel = strings.TrimSpace(b.Name)
				}
			}
			w := QuotaWindow{
				Name:        winLabel,
				Group:       strings.TrimSpace(g.Name),
				UsedPercent: used,
				SpanSeconds: span,
			}
			if t, err := time.Parse(time.RFC3339, strings.TrimSpace(b.ResetTime)); err == nil {
				utc := t.UTC()
				w.ResetsAt = &utc
			}
			q.Windows = append(q.Windows, w)
		}
	}
	// Order shorter windows (5h) before longer windows (7d) within each group, matching internal/usage.
	sort.SliceStable(q.Windows, func(i, j int) bool {
		if q.Windows[i].Group != q.Windows[j].Group {
			return false
		}
		return q.Windows[i].SpanSeconds < q.Windows[j].SpanSeconds
	})
	// Resolve live subscription plan via loadCodeAssist after `agy usage` finishes
	// (re-reading the active store or isolated file so any refreshed access token is used).
	var authRaw []byte
	if isActive {
		authRaw = m.ActiveAntigravityAuthRaw(ctx)
	} else if probeCLIDir != "" {
		if refreshed, ok := readAgyTokenFileInDir(probeCLIDir); ok {
			authRaw = refreshed
			if !rawEqual(refreshed, acc.Auth) {
				q.UpdatedAuth = cloneRaw(refreshed)
			}
		}
	}
	if len(authRaw) == 0 {
		authRaw = acc.Auth
	}
	if accessTok := clowderruntime.ExtractAntigravityAccessToken(authRaw); accessTok != "" {
		planCtx, planCancel := context.WithTimeout(ctx, 4*time.Second)
		plan, err := clowderruntime.FetchAntigravityPlan(planCtx, m.httpClient, m.agyCodeAssistBaseURL, accessTok)
		planCancel()
		if err == nil && plan != "" {
			q.Plan = plan
		}
	}
	return q, false
}

// =========================================================================
// 2. Grok (`grok`) — GROK_HOME/auth.json single-holder swap
// =========================================================================

type grokDriver struct{}

func (grokDriver) ID() string { return AdapterGrok }

func (grokDriver) Capability(spec clowderruntime.AdapterSpec, installed bool) AdapterCapability {
	methods := methodsOf(spec)
	return AdapterCapability{
		ID:                 spec.ID,
		Label:              spec.Label,
		Installed:          installed,
		Supported:          true,
		AccountKind:        AccountKindAccount,
		CanOAuthAdd:        len(methods) > 0,
		LoginMethods:       methods,
		CanTokenAdd:        true,
		TokenLabel:         "API Key",
		TokenPlaceholder:   "xai-...",
		TokenHint:          "粘贴 xAI API Key（或使用上方官方 OAuth / 设备码登录）。",
		SupportsQuota:      true,
		SupportsAutoSwitch: true,
	}
}

func parseGrokAuthRaw(raw []byte) (email string, expired bool, ok bool) {
	type entry struct {
		Key         string `json:"key"`
		AccessToken string `json:"access_token"`
		Token       string `json:"token"`
		Email       string `json:"email"`
		ExpiresAt   string `json:"expires_at"`
	}
	check := func(e entry) (string, bool, bool) {
		tok := firstNonEmptyStr(e.Key, e.AccessToken, e.Token)
		if tok == "" {
			return "", false, false
		}
		exp := false
		if e.ExpiresAt != "" {
			if t, err := time.Parse(time.RFC3339, e.ExpiresAt); err == nil && time.Now().After(t) {
				exp = true
			}
		}
		return strings.TrimSpace(e.Email), exp, true
	}
	var flat entry
	if json.Unmarshal(raw, &flat) == nil {
		if em, exp, valid := check(flat); valid {
			return em, exp, true
		}
	}
	var nested map[string]entry
	if json.Unmarshal(raw, &nested) == nil {
		keys := make([]string, 0, len(nested))
		for k := range nested {
			keys = append(keys, k)
		}
		sort.Strings(keys)
		for _, k := range keys {
			if em, exp, valid := check(nested[k]); valid {
				return em, exp, true
			}
		}
	}
	return "", false, false
}

func (grokDriver) ReadLive(_ context.Context, m *Manager) ([]Account, string) {
	home := m.grokHomeFn()
	if home == "" {
		return nil, ""
	}
	raw, err := os.ReadFile(filepath.Join(home, "auth.json"))
	if err != nil || len(bytes.TrimSpace(raw)) == 0 {
		return nil, ""
	}
	email, expired, ok := parseGrokAuthRaw(raw)
	if !ok {
		return nil, ""
	}
	user := email
	if user == "" {
		user = "grok-" + shortHash(raw)
	}
	lapsed := ""
	if expired {
		lapsed = "登录已过期，请重新登录"
	}
	accID := stableAccountID(AdapterGrok, user)
	return []Account{{
		ID:       accID,
		Adapter:  AdapterGrok,
		User:     user,
		Email:    emailIfContainsAt(email),
		Source:   "live",
		AuthKind: AuthKindOAuth,
		InPool:   true,
		Lapsed:   lapsed,
		SeenAt:   time.Now().UTC(),
		Auth:     bytes.TrimSpace(raw),
	}}, accID
}

func (grokDriver) WriteLive(_ context.Context, m *Manager, acc Account) error {
	home := m.grokHomeFn()
	if home == "" {
		return errors.New("未找到 Grok 配置目录")
	}
	return writeFileAtomic(filepath.Join(home, "auth.json"), append(bytes.TrimSpace(acc.Auth), '\n'), 0o600)
}

func (grokDriver) PrepareIsolatedLogin(_ *Manager) (string, map[string]string, []string, error) {
	dir, err := os.MkdirTemp("", "clowder-grok-login-*")
	if err != nil {
		return "", nil, nil, err
	}
	return dir, map[string]string{"GROK_HOME": dir}, []string{"XAI_API_KEY"}, nil
}

func (grokDriver) ImportFromIsolatedDir(_ context.Context, _ *Manager, dir, alias string) (Account, error) {
	raw, err := os.ReadFile(filepath.Join(dir, "auth.json"))
	if err != nil || len(bytes.TrimSpace(raw)) == 0 {
		return Account{}, errors.New("未检测到 Grok 登录凭证")
	}
	email, _, ok := parseGrokAuthRaw(raw)
	if !ok {
		return Account{}, errors.New("无法解析 Grok 凭证")
	}
	user := email
	if user == "" {
		user = "grok-" + shortHash(raw)
	}
	return Account{
		ID:       stableAccountID(AdapterGrok, user),
		Adapter:  AdapterGrok,
		User:     user,
		Email:    emailIfContainsAt(email),
		Alias:    strings.TrimSpace(alias),
		Source:   "oauth",
		AuthKind: AuthKindOAuth,
		InPool:   true,
		SeenAt:   time.Now().UTC(),
		Auth:     bytes.TrimSpace(raw),
	}, nil
}

func (grokDriver) AddToken(_ context.Context, _ *Manager, token, alias string) (Account, error) {
	tok := strings.TrimSpace(token)
	if len(tok) < 8 {
		return Account{}, errors.New("无效的 Grok API Key")
	}
	authBytes, _ := json.Marshal(map[string]string{"key": tok})
	user := "grok-key-" + shortHash([]byte(tok))
	return Account{
		ID:       stableAccountID(AdapterGrok, user),
		Adapter:  AdapterGrok,
		User:     user,
		Alias:    strings.TrimSpace(alias),
		Plan:     "API Key",
		Source:   "api-key",
		AuthKind: AuthKindAPIKey,
		InPool:   true,
		SeenAt:   time.Now().UTC(),
		Auth:     authBytes,
	}, nil
}

func (grokDriver) ImportMagpieEntry(e magpieSavedLogin) (Account, bool) {
	if e.Agent != AdapterGrok && e.Agent != "plugin:grok" {
		return Account{}, false
	}
	email, _, ok := parseGrokAuthRaw(e.Auth)
	if !ok {
		return Account{}, false
	}
	user := firstNonEmptyStr(email, strings.TrimSpace(e.User), "grok-"+shortHash(e.Auth))
	return Account{
		ID:       stableAccountID(AdapterGrok, user),
		Adapter:  AdapterGrok,
		User:     user,
		Email:    emailIfContainsAt(user),
		Plan:     strings.TrimSpace(e.Plan),
		Source:   "magpie",
		AuthKind: AuthKindOAuth,
		InPool:   true,
		Lapsed:   strings.TrimSpace(e.Lapsed),
		SeenAt:   time.Now().UTC(),
		Auth:     e.Auth,
	}, true
}

func refreshGrokAccountAuth(ctx context.Context, m *Manager, acc Account, isActive bool) (clowderruntime.GrokCredential, []byte, bool) {
	bin, ok := clowderruntime.ResolveCLIBinary("grok")
	if !ok {
		return clowderruntime.GrokCredential{}, nil, false
	}
	var targetDir string
	var env []string
	if isActive {
		targetDir = m.grokHomeFn()
		if targetDir != "" {
			env = envWithOverrides(map[string]string{"GROK_HOME": targetDir})
		}
	} else {
		tmp, err := os.MkdirTemp("", "clowder-grok-probe-*")
		if err != nil {
			return clowderruntime.GrokCredential{}, nil, false
		}
		defer os.RemoveAll(tmp)
		if err := writeFileAtomic(filepath.Join(tmp, "auth.json"), acc.Auth, 0o600); err != nil {
			return clowderruntime.GrokCredential{}, nil, false
		}
		targetDir = tmp
		env = envWithOverrides(map[string]string{"GROK_HOME": tmp})
	}
	if targetDir == "" {
		return clowderruntime.GrokCredential{}, nil, false
	}
	tctx, cancel := context.WithTimeout(ctx, 12*time.Second)
	defer cancel()
	_, _, _ = m.runCmdFn(tctx, "", env, bin, "models")
	raw, err := os.ReadFile(filepath.Join(targetDir, "auth.json"))
	if err != nil {
		return clowderruntime.GrokCredential{}, nil, false
	}
	cred, ok := clowderruntime.ParseGrokAuthJSON(raw)
	return cred, bytes.TrimSpace(raw), ok
}

func (grokDriver) ProbeQuota(ctx context.Context, m *Manager, acc Account, isActive bool, now time.Time) (AccountQuota, bool) {
	raw := acc.Auth
	if isActive {
		if home := m.grokHomeFn(); home != "" {
			if liveRaw, err := os.ReadFile(filepath.Join(home, "auth.json")); err == nil && len(bytes.TrimSpace(liveRaw)) > 0 {
				raw = liveRaw
			}
		}
	}
	cred, ok := clowderruntime.ParseGrokAuthJSON(raw)
	if !ok {
		return AccountQuota{Error: "凭据缺失", ReadAt: &now}, true
	}

	refreshed := false
	var updatedAuth []byte
	if cred.NeedsRefresh(now) {
		refreshed = true
		if fresh, freshRaw, fok := refreshGrokAccountAuth(ctx, m, acc, isActive); fok {
			cred = fresh
			if !rawEqual(freshRaw, acc.Auth) {
				updatedAuth = freshRaw
			}
		}
	}

	reqCtx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	st, status, fetchErr := clowderruntime.FetchGrokBilling(reqCtx, m.httpClient, m.grokBaseURL, cred.Key)
	if status == http.StatusUnauthorized && !refreshed {
		refreshed = true
		if fresh, freshRaw, fok := refreshGrokAccountAuth(ctx, m, acc, isActive); fok && fresh.Key != "" {
			cred = fresh
			if !rawEqual(freshRaw, acc.Auth) {
				updatedAuth = freshRaw
			}
			st, status, fetchErr = clowderruntime.FetchGrokBilling(reqCtx, m.httpClient, m.grokBaseURL, cred.Key)
		}
	}
	if fetchErr == nil && len(st.Windows) > 0 {
		ws := make([]QuotaWindow, 0, len(st.Windows))
		for _, w := range st.Windows {
			ws = append(ws, QuotaWindow{
				Name:        w.Name,
				UsedPercent: w.UsedPercent,
				SpanSeconds: w.SpanSeconds,
				ResetsAt:    w.ResetsAt,
				Display:     w.Display,
			})
		}
		return AccountQuota{Plan: st.Plan, Windows: ws, ReadAt: &now, UpdatedAuth: updatedAuth}, false
	}
	if status == http.StatusUnauthorized || status == http.StatusForbidden {
		return AccountQuota{Error: "登录态已过期，请重新登录", ReadAt: &now}, true
	}

	// Fallback: try `grok usage --json` in case future CLI versions support it directly.
	if bin, ok := clowderruntime.ResolveCLIBinary("grok"); ok {
		var env []string
		if !isActive {
			if tmp, err := os.MkdirTemp("", "clowder-grok-probe-*"); err == nil {
				defer os.RemoveAll(tmp)
				_ = writeFileAtomic(filepath.Join(tmp, "auth.json"), acc.Auth, 0o600)
				env = envWithOverrides(map[string]string{"GROK_HOME": tmp})
			}
		}
		tctx, tcancel := context.WithTimeout(ctx, 8*time.Second)
		defer tcancel()
		stdout, _, err := m.runCmdFn(tctx, "", env, bin, "usage", "--json")
		if err == nil || len(bytes.TrimSpace(stdout)) > 0 {
			var payload struct {
				Plan    string `json:"plan"`
				Windows []struct {
					Name             string   `json:"name"`
					Label            string   `json:"label"`
					UsedPercent      float64  `json:"used_percent"`
					RemainingPercent *float64 `json:"remaining_percent"`
				} `json:"windows"`
			}
			if json.Unmarshal(bytes.TrimSpace(stdout), &payload) == nil && len(payload.Windows) > 0 {
				q := AccountQuota{Plan: payload.Plan, Windows: []QuotaWindow{}, ReadAt: &now}
				for _, w := range payload.Windows {
					pct := w.UsedPercent
					if pct == 0 && w.RemainingPercent != nil {
						pct = 100 - *w.RemainingPercent
					}
					q.Windows = append(q.Windows, QuotaWindow{
						Name:        firstNonEmptyStr(w.Label, w.Name, "窗口"),
						UsedPercent: math.Min(100, math.Max(0, math.Round(pct*10)/10)),
					})
				}
				return q, false
			}
		}
	}
	if fetchErr != nil {
		return AccountQuota{Error: fmt.Sprintf("查询 Grok 额度失败: %v", fetchErr), ReadAt: &now}, false
	}
	return AccountQuota{Windows: []QuotaWindow{{Name: "账户状态", Display: "凭证已保存"}}, ReadAt: &now}, false
}

// =========================================================================
// 3. Devin (`devin`) — XDG_DATA_HOME/devin/credentials.toml single-holder swap
// =========================================================================

type devinDriver struct{}

func (devinDriver) ID() string { return AdapterDevin }

func (devinDriver) Capability(spec clowderruntime.AdapterSpec, installed bool) AdapterCapability {
	methods := methodsOf(spec)
	return AdapterCapability{
		ID:                 spec.ID,
		Label:              spec.Label,
		Installed:          installed,
		Supported:          true,
		AccountKind:        AccountKindAccount,
		CanOAuthAdd:        len(methods) > 0,
		LoginMethods:       methods,
		CanTokenAdd:        false,
		SupportsQuota:      true,
		SupportsAutoSwitch: true,
	}
}

type devinStoredAuth struct {
	CredentialsTOML string `json:"credentialsToml"`
	Email           string `json:"email,omitempty"`
	Tier            string `json:"tier,omitempty"`
}

var devinTomlEmailRe = regexp.MustCompile(`(?m)^\s*email\s*=\s*"([^"]+)"`)

func wrapDevinCredentialsTOML(raw []byte, hintEmail, hintTier string) (Account, bool) {
	txt := strings.TrimSpace(string(raw))
	if txt == "" {
		return Account{}, false
	}
	email := strings.TrimSpace(hintEmail)
	if email == "" {
		if m := devinTomlEmailRe.FindStringSubmatch(txt); len(m) == 2 {
			email = strings.TrimSpace(m[1])
		}
	}
	user := email
	if user == "" {
		user = "devin-" + shortHash([]byte(txt))
	}
	blob, _ := json.Marshal(devinStoredAuth{CredentialsTOML: txt + "\n", Email: email, Tier: hintTier})
	return Account{
		ID:       stableAccountID(AdapterDevin, user),
		Adapter:  AdapterDevin,
		User:     user,
		Email:    emailIfContainsAt(email),
		Plan:     strings.TrimSpace(hintTier),
		AuthKind: AuthKindOAuth,
		InPool:   true,
		SeenAt:   time.Now().UTC(),
		Auth:     blob,
	}, true
}

func (devinDriver) ReadLive(_ context.Context, m *Manager) ([]Account, string) {
	p := m.devinCredPathFn()
	if p == "" {
		return nil, ""
	}
	raw, err := os.ReadFile(p)
	if err != nil || len(bytes.TrimSpace(raw)) == 0 {
		return nil, ""
	}
	acc, ok := wrapDevinCredentialsTOML(raw, "", "")
	if !ok {
		return nil, ""
	}
	acc.Source = "live"
	return []Account{acc}, acc.ID
}

func (devinDriver) WriteLive(_ context.Context, m *Manager, acc Account) error {
	p := m.devinCredPathFn()
	if p == "" {
		return errors.New("未找到 Devin 凭证路径")
	}
	var stored devinStoredAuth
	if err := json.Unmarshal(acc.Auth, &stored); err != nil || strings.TrimSpace(stored.CredentialsTOML) == "" {
		return errors.New("无效的 Devin 凭证数据")
	}
	return writeFileAtomic(p, []byte(stored.CredentialsTOML), 0o600)
}

const (
	devinLiveSwapMarker = ".live-swap"
	devinLiveBackupFile = ".live-backup.toml"
)

func cleanupDevinLiveSwap(m *Manager, dir string) error {
	marker := filepath.Join(dir, devinLiveSwapMarker)
	state, err := os.ReadFile(marker)
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	if m == nil || m.devinCredPathFn == nil {
		return errors.New("missing Devin credential path")
	}
	path := m.devinCredPathFn()
	switch strings.TrimSpace(string(state)) {
	case "existed":
		backup, err := os.ReadFile(filepath.Join(dir, devinLiveBackupFile))
		if err != nil {
			return fmt.Errorf("read Devin backup: %w", err)
		}
		if err := writeFileAtomic(path, backup, 0600); err != nil {
			return fmt.Errorf("restore Devin credentials: %w", err)
		}
	case "absent":
		if err := os.Remove(path); err != nil && !errors.Is(err, os.ErrNotExist) {
			return err
		}
	default:
		return errors.New("invalid Devin backup marker")
	}
	return os.Remove(marker)
}

func (devinDriver) PrepareIsolatedLogin(m *Manager) (string, map[string]string, []string, error) {
	dir, err := os.MkdirTemp("", "clowder-devin-login-*")
	if err != nil {
		return "", nil, nil, err
	}
	// Windows Devin CLI resolves credentials.toml via SHGetKnownFolderPath(FOLDERID_RoamingAppData),
	// ignoring APPDATA/XDG_DATA_HOME. Back up the live file so adding an account never overwrites it.
	if m != nil && m.usesDevinLiveSwap() && m.devinCredPathFn != nil {
		if credPath := m.devinCredPathFn(); credPath != "" {
			raw, readErr := os.ReadFile(credPath)
			switch {
			case readErr == nil:
				if err := writeFileAtomic(filepath.Join(dir, devinLiveBackupFile), raw, 0o600); err != nil {
					_ = os.RemoveAll(dir)
					return "", nil, nil, err
				}
				if err := writeFileAtomic(filepath.Join(dir, devinLiveSwapMarker), []byte("existed"), 0o600); err != nil {
					_ = os.RemoveAll(dir)
					return "", nil, nil, err
				}
			case os.IsNotExist(readErr):
				if err := writeFileAtomic(filepath.Join(dir, devinLiveSwapMarker), []byte("absent"), 0o600); err != nil {
					_ = os.RemoveAll(dir)
					return "", nil, nil, err
				}
			default:
				_ = os.RemoveAll(dir)
				return "", nil, nil, fmt.Errorf("备份现有 Devin 凭证失败: %w", readErr)
			}
		}
	}
	return dir, map[string]string{"XDG_DATA_HOME": dir, "APPDATA": dir}, nil, nil
}

func (devinDriver) ImportFromIsolatedDir(_ context.Context, m *Manager, dir, alias string) (Account, error) {
	raw, err := os.ReadFile(filepath.Join(dir, "devin", "credentials.toml"))
	if err != nil || len(bytes.TrimSpace(raw)) == 0 {
		markerPath := filepath.Join(dir, devinLiveSwapMarker)
		stateBytes, markerErr := os.ReadFile(markerPath)
		if markerErr != nil || m == nil || m.devinCredPathFn == nil {
			return Account{}, errors.New("未检测到 Devin 登录凭证")
		}
		credPath := m.devinCredPathFn()
		if credPath == "" {
			return Account{}, errors.New("未检测到 Devin 登录凭证")
		}
		raw, err = os.ReadFile(credPath)
		if err != nil || len(bytes.TrimSpace(raw)) == 0 {
			return Account{}, errors.New("未检测到 Devin 登录凭证")
		}
		acc, ok := wrapDevinCredentialsTOML(raw, "", "")
		if !ok {
			return Account{}, errors.New("无法解析 Devin 凭证")
		}
		// Restore the previously active live file BEFORE returning to saveImportedAccount
		// (so syncLiveLocked still sees the original active account).
		if strings.TrimSpace(string(stateBytes)) == "absent" {
			// The first successful login becomes the active account.
			if err := os.Remove(markerPath); err != nil {
				return Account{}, err
			}
		} else if err := cleanupDevinLiveSwap(m, dir); err != nil {
			return Account{}, err
		}
		acc.Alias = strings.TrimSpace(alias)
		acc.Source = "oauth"
		return acc, nil
	}
	acc, ok := wrapDevinCredentialsTOML(raw, "", "")
	if !ok {
		return Account{}, errors.New("无法解析 Devin 凭证")
	}
	acc.Alias = strings.TrimSpace(alias)
	acc.Source = "oauth"
	return acc, nil
}

func (devinDriver) AddToken(_ context.Context, _ *Manager, _, _ string) (Account, error) {
	return Account{}, errors.New("Devin 请使用浏览器登录添加账号")
}

func (devinDriver) ImportMagpieEntry(e magpieSavedLogin) (Account, bool) {
	if e.Agent != AdapterDevin && e.Agent != "plugin:devin" {
		return Account{}, false
	}
	var stored devinStoredAuth
	if json.Unmarshal(e.Auth, &stored) == nil && strings.TrimSpace(stored.CredentialsTOML) != "" {
		acc, ok := wrapDevinCredentialsTOML([]byte(stored.CredentialsTOML), firstNonEmptyStr(stored.Email, e.User), firstNonEmptyStr(stored.Tier, e.Plan))
		if ok {
			acc.Source = "magpie"
			return acc, true
		}
	}
	return Account{}, false
}

func (devinDriver) ProbeQuota(ctx context.Context, m *Manager, acc Account, isActive bool, now time.Time) (AccountQuota, bool) {
	var stored devinStoredAuth
	_ = json.Unmarshal(acc.Auth, &stored)
	credRaw := []byte(stored.CredentialsTOML)
	if isActive && m.devinCredPathFn != nil {
		if p := m.devinCredPathFn(); p != "" {
			if raw, err := os.ReadFile(p); err == nil && len(bytes.TrimSpace(raw)) > 0 {
				credRaw = raw
			}
		}
	}
	if len(bytes.TrimSpace(credRaw)) > 0 {
		cred := clowderruntime.ParseDevinCredentialsTOML(credRaw)
		if cred.HasWindsurfKey || m.devinServerURL != "" {
			st, status, fetchErr := clowderruntime.FetchDevinUserStatus(ctx, m.httpClient, cred, m.devinServerURL)
			if fetchErr == nil {
				ws := make([]QuotaWindow, 0, len(st.Windows))
				for _, w := range st.Windows {
					ws = append(ws, QuotaWindow{
						Name:        w.Name,
						UsedPercent: w.UsedPercent,
						SpanSeconds: w.SpanSeconds,
						ResetsAt:    w.ResetsAt,
						Display:     w.Display,
					})
				}
				return AccountQuota{
					Plan:    st.Plan,
					Email:   strings.TrimSpace(st.Account),
					Until:   st.Until,
					Held:    st.LimitReached,
					Windows: ws,
					ReadAt:  &now,
				}, false
			}
			if status == http.StatusUnauthorized || status == http.StatusForbidden {
				return AccountQuota{Error: "登录态已失效，请重新登录", ReadAt: &now}, true
			}
		}
	}

	bin, ok := clowderruntime.ResolveCLIBinary("devin")
	if !ok {
		return AccountQuota{Windows: []QuotaWindow{{Name: "状态", Display: "凭证已保存"}}, ReadAt: &now}, false
	}
	var env []string
	if !isActive {
		if strings.TrimSpace(stored.CredentialsTOML) == "" {
			return AccountQuota{Error: "凭证无效", ReadAt: &now}, true
		}
		tmp, err := os.MkdirTemp("", "clowder-devin-probe-*")
		if err != nil {
			return AccountQuota{Error: err.Error(), ReadAt: &now}, false
		}
		defer os.RemoveAll(tmp)
		_ = writeFileAtomic(filepath.Join(tmp, "devin", "credentials.toml"), []byte(stored.CredentialsTOML), 0o600)
		env = envWithOverrides(map[string]string{"XDG_DATA_HOME": tmp, "APPDATA": tmp})
	}
	tctx, cancel := context.WithTimeout(ctx, 12*time.Second)
	defer cancel()
	stdout, stderr, _ := m.runCmdFn(tctx, "", env, bin, "auth", "status")
	txt := strings.TrimSpace(string(stdout) + "\n" + string(stderr))
	lower := strings.ToLower(txt)
	for _, bad := range []string{"not logged in", "invalid token", "authentication required"} {
		if strings.Contains(lower, bad) {
			return AccountQuota{Error: "登录态已失效，请重新登录", ReadAt: &now}, true
		}
	}
	var tier string
	for _, ln := range strings.Split(txt, "\n") {
		k, v, has := strings.Cut(strings.TrimSpace(ln), ":")
		if has && (strings.EqualFold(strings.TrimSpace(k), "tier") || strings.EqualFold(strings.TrimSpace(k), "plan")) {
			tier = strings.TrimSpace(v)
		}
	}
	disp := "订阅生效中"
	if tier != "" {
		disp = tier
	}
	return AccountQuota{
		Plan:    tier,
		Windows: []QuotaWindow{{Name: "账户状态", Display: disp}},
		ReadAt:  &now,
	}, false
}

// =========================================================================
// 4. Kimi Code (`kimi`) — KIMI_SHARE_DIR single-holder swap + /usages probe
// =========================================================================

type kimiDriver struct{}

func (kimiDriver) ID() string { return AdapterKimi }

func (kimiDriver) Capability(spec clowderruntime.AdapterSpec, installed bool) AdapterCapability {
	methods := methodsOf(spec)
	return AdapterCapability{
		ID:                 spec.ID,
		Label:              spec.Label,
		Installed:          installed,
		Supported:          true,
		AccountKind:        AccountKindAccount,
		CanOAuthAdd:        len(methods) > 0,
		LoginMethods:       methods,
		CanTokenAdd:        true,
		TokenLabel:         "API Key",
		TokenPlaceholder:   "sk-kimi-...",
		TokenHint:          "粘贴 Kimi Code / Moonshot API Key，或使用上方官方 OAuth 登录。",
		SupportsQuota:      true,
		SupportsAutoSwitch: true,
	}
}

type kimiStoredAuth struct {
	File   string `json:"file"` // credentials.json | auth.json
	Raw    string `json:"raw"`
	Email  string `json:"email,omitempty"`
	APIKey string `json:"apiKey,omitempty"`
}

func readKimiFromDir(dir string) (Account, bool) {
	if dir == "" {
		return Account{}, false
	}
	for _, fname := range []string{"credentials.json", "auth.json"} {
		raw, err := os.ReadFile(filepath.Join(dir, fname))
		if err != nil || len(bytes.TrimSpace(raw)) == 0 {
			continue
		}
		var m map[string]any
		if json.Unmarshal(raw, &m) != nil {
			continue
		}
		tok := firstNonEmptyStr(strField(m, "access_token"), strField(m, "accessToken"), strField(m, "token"), strField(m, "api_key"), strField(m, "key"))
		if tok == "" {
			continue
		}
		email := strings.TrimSpace(strField(m, "email"))
		user := firstNonEmptyStr(email, "kimi-"+shortHash(raw))
		blob, _ := json.Marshal(kimiStoredAuth{File: fname, Raw: string(bytes.TrimSpace(raw)), Email: email, APIKey: tok})
		return Account{
			ID:       stableAccountID(AdapterKimi, user),
			Adapter:  AdapterKimi,
			User:     user,
			Email:    emailIfContainsAt(email),
			Plan:     "Kimi Code",
			AuthKind: AuthKindOAuth,
			InPool:   true,
			SeenAt:   time.Now().UTC(),
			Auth:     blob,
		}, true
	}
	return Account{}, false
}

func (kimiDriver) ReadLive(_ context.Context, m *Manager) ([]Account, string) {
	acc, ok := readKimiFromDir(m.kimiHomeFn())
	if !ok {
		if key := firstNonEmptyStr(strings.TrimSpace(os.Getenv("KIMI_API_KEY")), strings.TrimSpace(os.Getenv("MOONSHOT_API_KEY"))); key != "" {
			user := "kimi-" + shortHash([]byte(key))
			blob, _ := json.Marshal(kimiStoredAuth{APIKey: key})
			acc = Account{ID: stableAccountID(AdapterKimi, user), Adapter: AdapterKimi, User: user, Plan: "Kimi Code", AuthKind: AuthKindAPIKey, InPool: true, SeenAt: time.Now().UTC(), Auth: blob}
			ok = true
		}
	}
	if !ok {
		return nil, ""
	}
	acc.Source = "live"
	return []Account{acc}, acc.ID
}

func (kimiDriver) WriteLive(_ context.Context, m *Manager, acc Account) error {
	dir := m.kimiHomeFn()
	if dir == "" {
		return errors.New("未找到 Kimi 配置目录")
	}
	var stored kimiStoredAuth
	if err := json.Unmarshal(acc.Auth, &stored); err != nil || strings.TrimSpace(stored.Raw) == "" {
		return errors.New("无效的 Kimi 凭证")
	}
	fname := stored.File
	if fname == "" {
		fname = "credentials.json"
	}
	return writeFileAtomic(filepath.Join(dir, fname), append([]byte(stored.Raw), '\n'), 0o600)
}

func (kimiDriver) PrepareIsolatedLogin(_ *Manager) (string, map[string]string, []string, error) {
	dir, err := os.MkdirTemp("", "clowder-kimi-login-*")
	if err != nil {
		return "", nil, nil, err
	}
	return dir, map[string]string{
		"KIMI_SHARE_DIR": dir,
		"KIMI_CODE_HOME": dir,
	}, []string{"KIMI_API_KEY", "MOONSHOT_API_KEY"}, nil
}

func (kimiDriver) ImportFromIsolatedDir(_ context.Context, _ *Manager, dir, alias string) (Account, error) {
	acc, ok := readKimiFromDir(dir)
	if !ok {
		return Account{}, errors.New("未检测到 Kimi 登录凭证")
	}
	acc.Alias = strings.TrimSpace(alias)
	acc.Source = "oauth"
	return acc, nil
}

func (kimiDriver) AddToken(_ context.Context, _ *Manager, token, alias string) (Account, error) {
	tok := strings.TrimSpace(token)
	if len(tok) < 8 {
		return Account{}, errors.New("无效的 Kimi API Key")
	}
	rawCred, _ := json.Marshal(map[string]string{"api_key": tok})
	user := "kimi-key-" + shortHash([]byte(tok))
	blob, _ := json.Marshal(kimiStoredAuth{File: "credentials.json", Raw: string(rawCred), APIKey: tok})
	return Account{
		ID:       stableAccountID(AdapterKimi, user),
		Adapter:  AdapterKimi,
		User:     user,
		Alias:    strings.TrimSpace(alias),
		Plan:     "API Key",
		Source:   "api-key",
		AuthKind: AuthKindAPIKey,
		InPool:   true,
		SeenAt:   time.Now().UTC(),
		Auth:     blob,
	}, nil
}

func (kimiDriver) ImportMagpieEntry(_ magpieSavedLogin) (Account, bool) { return Account{}, false }

func convertUsageWindows(in []usage.QuotaWindow) []QuotaWindow {
	out := make([]QuotaWindow, 0, len(in))
	for _, w := range in {
		out = append(out, QuotaWindow{
			Name:        w.Name,
			Group:       w.Group,
			UsedPercent: w.UsedPercent,
			SpanSeconds: w.SpanSeconds,
			ResetsAt:    w.ResetsAt,
			Display:     w.Display,
		})
	}
	return out
}

func (kimiDriver) ProbeQuota(ctx context.Context, m *Manager, acc Account, _ bool, now time.Time) (AccountQuota, bool) {
	var stored kimiStoredAuth
	if json.Unmarshal(acc.Auth, &stored) != nil || strings.TrimSpace(stored.APIKey) == "" {
		return AccountQuota{Error: "凭据缺失", ReadAt: &now}, true
	}
	reqCtx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	endpoint := strings.TrimRight(m.kimiBaseURL, "/") + "/usages"
	req, err := http.NewRequestWithContext(reqCtx, http.MethodGet, endpoint, nil)
	if err != nil {
		return AccountQuota{Error: err.Error(), ReadAt: &now}, false
	}
	req.Header.Set("Authorization", "Bearer "+stored.APIKey)
	req.Header.Set("Accept", "application/json")
	resp, err := m.httpClient.Do(req)
	if err != nil {
		return AccountQuota{Error: fmt.Sprintf("请求失败: %v", err), ReadAt: &now}, false
	}
	defer resp.Body.Close()
	body, _ := io.ReadAll(io.LimitReader(resp.Body, 256<<10))
	if resp.StatusCode == http.StatusUnauthorized || resp.StatusCode == http.StatusForbidden {
		// Fall back to Moonshot API balance endpoint when a Moonshot API key was added via AddToken.
		moonBase := strings.TrimSpace(m.moonshotBaseURL)
		if moonBase == "" && m.kimiBaseURL == defaultKimiBaseURL {
			moonBase = "https://api.moonshot.cn"
		}
		if moonBase != "" {
			mReq, mErr := http.NewRequestWithContext(reqCtx, http.MethodGet, strings.TrimRight(moonBase, "/")+"/v1/users/me/balance", nil)
			if mErr == nil {
				mReq.Header.Set("Authorization", "Bearer "+stored.APIKey)
				mReq.Header.Set("Accept", "application/json")
				if mResp, err := m.httpClient.Do(mReq); err == nil {
					mBody, _ := io.ReadAll(io.LimitReader(mResp.Body, 128<<10))
					_ = mResp.Body.Close()
					if mResp.StatusCode >= 200 && mResp.StatusCode < 300 {
						var mb struct {
							Data struct {
								AvailableBalance float64 `json:"available_balance"`
							} `json:"data"`
						}
						q := AccountQuota{Plan: "Moonshot API", Windows: []QuotaWindow{}, ReadAt: &now}
						if json.Unmarshal(mBody, &mb) == nil {
							disp := fmt.Sprintf("¥%.2f", mb.Data.AvailableBalance)
							q.Balance = disp
							q.Windows = []QuotaWindow{{Name: "可用余额", Display: disp}}
						} else {
							q.Windows = []QuotaWindow{{Name: "状态", Display: "凭证有效"}}
						}
						return q, false
					}
				}
			}
		}
		return AccountQuota{Error: "登录态已过期，请重新登录", ReadAt: &now}, true
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return AccountQuota{Error: fmt.Sprintf("上游返回 HTTP %d", resp.StatusCode), ReadAt: &now}, false
	}
	q := AccountQuota{Plan: "Kimi Code", Windows: []QuotaWindow{}, ReadAt: &now}
	if wins, ok := usage.ParseKimiCodeUsageJSON(body); ok && len(wins) > 0 {
		q.Windows = convertUsageWindows(wins)
	}
	if len(q.Windows) == 0 {
		q.Windows = []QuotaWindow{{Name: "状态", Display: "凭证有效"}}
	}
	return q, false
}

// =========================================================================
// 5. Gemini CLI (`gemini`) — ~/.gemini/oauth_creds.json + google_accounts.json
// =========================================================================

type geminiDriver struct{}

func (geminiDriver) ID() string { return AdapterGemini }

func (geminiDriver) Capability(spec clowderruntime.AdapterSpec, installed bool) AdapterCapability {
	return AdapterCapability{
		ID:                 spec.ID,
		Label:              spec.Label,
		Installed:          installed,
		Supported:          true,
		AccountKind:        AccountKindAccount,
		CanOAuthAdd:        false,
		CanTokenAdd:        true,
		TokenLabel:         "OAuth JSON",
		TokenPlaceholder:   `{"access_token":"...","refresh_token":"..."}`,
		TokenHint:          "在终端登录不同 Google 账号后猫咖会自动记住；也可直接粘贴 oauth_creds.json 内容或从 Magpie 导入。",
		SupportsQuota:      true,
		SupportsAutoSwitch: true,
		ManualAddHint:      "在终端运行 gemini 切换 Google 账号后，猫咖会自动记住每个账号快照，之后即可在此一键互切。",
	}
}

func (geminiDriver) ReadLive(_ context.Context, m *Manager) ([]Account, string) {
	dir := m.geminiHomeFn()
	if dir == "" {
		return nil, ""
	}
	raw, err := os.ReadFile(filepath.Join(dir, "oauth_creds.json"))
	if err != nil || len(bytes.TrimSpace(raw)) == 0 {
		return nil, ""
	}
	var mCred map[string]any
	if json.Unmarshal(raw, &mCred) != nil || firstNonEmptyStr(strField(mCred, "access_token"), strField(mCred, "refresh_token")) == "" {
		return nil, ""
	}
	var email string
	if acctRaw, err := os.ReadFile(filepath.Join(dir, "google_accounts.json")); err == nil {
		var ga struct {
			Active string `json:"active"`
		}
		if json.Unmarshal(acctRaw, &ga) == nil {
			email = strings.TrimSpace(ga.Active)
		}
	}
	if email == "" {
		if idTok := strField(mCred, "id_token"); idTok != "" {
			if claims := decodeJWTClaims(idTok); claims != nil {
				email, _ = claims["email"].(string)
			}
		}
	}
	user := firstNonEmptyStr(strings.TrimSpace(email), "gemini-"+shortHash(raw))
	prof, _ := json.Marshal(map[string]string{"email": strings.TrimSpace(email)})
	accID := stableAccountID(AdapterGemini, user)
	return []Account{{
		ID:       accID,
		Adapter:  AdapterGemini,
		User:     user,
		Email:    emailIfContainsAt(email),
		Plan:     "Google OAuth",
		Source:   "live",
		AuthKind: AuthKindOAuth,
		InPool:   true,
		SeenAt:   time.Now().UTC(),
		Auth:     bytes.TrimSpace(raw),
		Profile:  prof,
	}}, accID
}

func (geminiDriver) WriteLive(_ context.Context, m *Manager, acc Account) error {
	dir := m.geminiHomeFn()
	if dir == "" {
		return errors.New("未找到 Gemini CLI 配置目录")
	}
	if err := writeFileAtomic(filepath.Join(dir, "oauth_creds.json"), append(bytes.TrimSpace(acc.Auth), '\n'), 0o600); err != nil {
		return err
	}
	if acc.Email != "" {
		gaPath := filepath.Join(dir, "google_accounts.json")
		doc := map[string]any{"active": acc.Email, "old": []string{}}
		if raw, err := os.ReadFile(gaPath); err == nil {
			_ = json.Unmarshal(raw, &doc)
			doc["active"] = acc.Email
		}
		if out, err := json.MarshalIndent(doc, "", "  "); err == nil {
			_ = writeFileAtomic(gaPath, append(out, '\n'), 0o600)
		}
	}
	return nil
}

func (geminiDriver) PrepareIsolatedLogin(_ *Manager) (string, map[string]string, []string, error) {
	return "", nil, nil, errors.New("Gemini CLI 暂不支持非交互式浏览器登录，请在终端运行 gemini 登录或粘贴 oauth_creds.json")
}

func (geminiDriver) ImportFromIsolatedDir(_ context.Context, _ *Manager, _, _ string) (Account, error) {
	return Account{}, errors.New("Gemini CLI 请通过终端自动发现或粘贴 oauth_creds.json 添加")
}

func (geminiDriver) AddToken(_ context.Context, _ *Manager, token, alias string) (Account, error) {
	raw := bytes.TrimSpace([]byte(token))
	var mCred map[string]any
	if json.Unmarshal(raw, &mCred) != nil || firstNonEmptyStr(strField(mCred, "access_token"), strField(mCred, "refresh_token")) == "" {
		return Account{}, errors.New("请粘贴有效的 Gemini oauth_creds.json（需包含 access_token 或 refresh_token）")
	}
	var email string
	if idTok := strField(mCred, "id_token"); idTok != "" {
		if claims := decodeJWTClaims(idTok); claims != nil {
			email, _ = claims["email"].(string)
		}
	}
	user := firstNonEmptyStr(strings.TrimSpace(email), strings.TrimSpace(alias), "gemini-"+shortHash(raw))
	return Account{
		ID:       stableAccountID(AdapterGemini, user),
		Adapter:  AdapterGemini,
		User:     user,
		Email:    emailIfContainsAt(email),
		Alias:    strings.TrimSpace(alias),
		Plan:     "Google OAuth",
		Source:   "oauth",
		AuthKind: AuthKindOAuth,
		InPool:   true,
		SeenAt:   time.Now().UTC(),
		Auth:     raw,
	}, nil
}

func (geminiDriver) ImportMagpieEntry(e magpieSavedLogin) (Account, bool) {
	if e.Agent != AdapterGemini {
		return Account{}, false
	}
	var mCred map[string]any
	if json.Unmarshal(e.Auth, &mCred) != nil || firstNonEmptyStr(strField(mCred, "access_token"), strField(mCred, "refresh_token")) == "" {
		return Account{}, false
	}
	user := firstNonEmptyStr(strings.TrimSpace(e.User), "gemini-"+shortHash(e.Auth))
	return Account{
		ID:       stableAccountID(AdapterGemini, user),
		Adapter:  AdapterGemini,
		User:     user,
		Email:    emailIfContainsAt(user),
		Plan:     firstNonEmptyStr(strings.TrimSpace(e.Plan), "Google OAuth"),
		Source:   "magpie",
		AuthKind: AuthKindOAuth,
		InPool:   true,
		Lapsed:   strings.TrimSpace(e.Lapsed),
		SeenAt:   time.Now().UTC(),
		Auth:     e.Auth,
	}, true
}

func (geminiDriver) ProbeQuota(ctx context.Context, m *Manager, acc Account, _ bool, now time.Time) (AccountQuota, bool) {
	var mCred map[string]any
	if json.Unmarshal(bytes.TrimSpace(acc.Auth), &mCred) != nil {
		return AccountQuota{Error: "凭据缺失或格式无效", ReadAt: &now}, true
	}
	accessTok := strings.TrimSpace(strField(mCred, "access_token"))
	if accessTok == "" {
		return AccountQuota{Windows: []QuotaWindow{{Name: "状态", Display: "Google OAuth 凭据已保存"}}, ReadAt: &now}, false
	}
	project := firstNonEmptyStr(
		strings.TrimSpace(os.Getenv("GOOGLE_CLOUD_PROJECT")),
		strings.TrimSpace(os.Getenv("GOOGLE_CLOUD_PROJECT_ID")),
	)
	plan, wins, status, err := usage.ProbeGeminiCodeAssist(ctx, m.httpClient, m.geminiBaseURL, accessTok, project, now)
	if err != nil {
		if status == http.StatusUnauthorized || status == http.StatusForbidden {
			if strings.TrimSpace(strField(mCred, "refresh_token")) != "" {
				return AccountQuota{Plan: acc.Plan, Error: "OAuth 访问令牌已过期，下次运行时将自动刷新", ReadAt: &now}, false
			}
			return AccountQuota{Error: "OAuth 凭据已过期，请运行 gemini 重新登录", ReadAt: &now}, true
		}
		return AccountQuota{Plan: acc.Plan, Error: fmt.Sprintf("查询失败: %v", err), ReadAt: &now}, false
	}
	return AccountQuota{
		Plan:    firstNonEmptyStr(plan, acc.Plan, "Google OAuth"),
		Windows: convertUsageWindows(wins),
		ReadAt:  &now,
	}, false
}

// =========================================================================
// 6. DeepSeek DSH (`deepseek`) — ~/.dsh/.env / .credentials.yaml + /user/balance
// =========================================================================

type deepseekDriver struct{}

func (deepseekDriver) ID() string { return AdapterDeepSeek }

func (deepseekDriver) Capability(spec clowderruntime.AdapterSpec, installed bool) AdapterCapability {
	return AdapterCapability{
		ID:                  spec.ID,
		Label:               spec.Label,
		Installed:           installed,
		Supported:           true,
		AccountKind:         AccountKindBYOK,
		AcceptsAPIProviders: true,
		CanOAuthAdd:         false,
		CanTokenAdd:         true,
		TokenLabel:          "API Key",
		TokenPlaceholder:    "sk-...",
		TokenHint:           "粘贴 DeepSeek API Key（sk-...），可保存多把 Key 并查询各自实时余额与一键切换。",
		SupportsQuota:       true,
		SupportsAutoSwitch:  false,
	}
}

type dshStoredAuth struct {
	APIKey string `json:"apiKey,omitempty"`
	YAML   string `json:"yaml,omitempty"`
}

func (deepseekDriver) ReadLive(_ context.Context, m *Manager) ([]Account, string) {
	dir := m.dshHomeFn()
	makeAPIKeyAccount := func(key string) ([]Account, string) {
		user := "dsh-" + shortHash([]byte(key))
		blob, _ := json.Marshal(dshStoredAuth{APIKey: key})
		accID := stableAccountID(AdapterDeepSeek, user)
		return []Account{{
			ID:       accID,
			Adapter:  AdapterDeepSeek,
			User:     user,
			Plan:     "API Key",
			Source:   "live",
			AuthKind: AuthKindAPIKey,
			InPool:   true,
			SeenAt:   time.Now().UTC(),
			Auth:     blob,
		}}, accID
	}
	if dir != "" {
		if raw, err := os.ReadFile(filepath.Join(dir, ".env")); err == nil {
			for _, ln := range strings.Split(string(raw), "\n") {
				k, v, ok := strings.Cut(strings.TrimSpace(ln), "=")
				if ok && strings.TrimSpace(k) == "DEEPSEEK_API_KEY" {
					key := strings.Trim(strings.TrimSpace(v), `"'`)
					if key != "" {
						return makeAPIKeyAccount(key)
					}
				}
			}
		}
		if raw, err := os.ReadFile(filepath.Join(dir, ".credentials.yaml")); err == nil && len(bytes.TrimSpace(raw)) > 0 {
			if key := clowderruntime.ExtractDSHAPIKeyFromCredentialsYAML(raw); key != "" {
				return makeAPIKeyAccount(key)
			}
		}
	}
	if key := strings.TrimSpace(os.Getenv("DEEPSEEK_API_KEY")); key != "" {
		return makeAPIKeyAccount(key)
	}
	return nil, ""
}

// isStaleDSHYAMLAccount identifies legacy live DSH vault entries captured from `.credentials.yaml`
// files that contain only browser-session / platform-grant metadata without a usable DEEPSEEK_API_KEY.
func isStaleDSHYAMLAccount(a Account) bool {
	if a.Adapter != AdapterDeepSeek || a.Source != "live" || a.AuthKind != AuthKindOAuth {
		return false
	}
	var stored dshStoredAuth
	if json.Unmarshal(a.Auth, &stored) != nil {
		return false
	}
	if strings.TrimSpace(stored.APIKey) != "" {
		return false
	}
	if strings.TrimSpace(stored.YAML) == "" {
		return true
	}
	return clowderruntime.ExtractDSHAPIKeyFromCredentialsYAML([]byte(stored.YAML)) == ""
}

func (deepseekDriver) WriteLive(_ context.Context, m *Manager, acc Account) error {
	dir := m.dshHomeFn()
	if dir == "" {
		return errors.New("未找到 DeepSeek (DSH) 配置目录")
	}
	var stored dshStoredAuth
	if err := json.Unmarshal(acc.Auth, &stored); err != nil {
		return errors.New("无效的 DeepSeek 凭证")
	}
	if stored.YAML != "" {
		return writeFileAtomic(filepath.Join(dir, ".credentials.yaml"), []byte(stored.YAML), 0o600)
	}
	if stored.APIKey == "" {
		return errors.New("缺少 DeepSeek API Key")
	}
	envPath := filepath.Join(dir, ".env")
	var lines []string
	replaced := false
	if raw, err := os.ReadFile(envPath); err == nil {
		for _, ln := range strings.Split(strings.TrimRight(string(raw), "\n"), "\n") {
			k, _, ok := strings.Cut(strings.TrimSpace(ln), "=")
			if ok && strings.TrimSpace(k) == "DEEPSEEK_API_KEY" {
				lines = append(lines, "DEEPSEEK_API_KEY="+stored.APIKey)
				replaced = true
			} else if ln != "" {
				lines = append(lines, ln)
			}
		}
	}
	if !replaced {
		lines = append(lines, "DEEPSEEK_API_KEY="+stored.APIKey)
	}
	return writeFileAtomic(envPath, []byte(strings.Join(lines, "\n")+"\n"), 0o600)
}

func (deepseekDriver) PrepareIsolatedLogin(_ *Manager) (string, map[string]string, []string, error) {
	return "", nil, nil, errors.New("DeepSeek (DSH) 请通过粘贴 API Key 添加多账号")
}

func (deepseekDriver) ImportFromIsolatedDir(_ context.Context, _ *Manager, _, _ string) (Account, error) {
	return Account{}, errors.New("DeepSeek (DSH) 请通过粘贴 API Key 添加多账号")
}

func (deepseekDriver) AddToken(_ context.Context, _ *Manager, token, alias string) (Account, error) {
	key := strings.TrimSpace(token)
	if len(key) < 8 {
		return Account{}, errors.New("无效的 DeepSeek API Key")
	}
	user := "dsh-" + shortHash([]byte(key))
	blob, _ := json.Marshal(dshStoredAuth{APIKey: key})
	return Account{
		ID:       stableAccountID(AdapterDeepSeek, user),
		Adapter:  AdapterDeepSeek,
		User:     user,
		Alias:    strings.TrimSpace(alias),
		Plan:     "API Key",
		Source:   "api-key",
		AuthKind: AuthKindAPIKey,
		InPool:   true,
		SeenAt:   time.Now().UTC(),
		Auth:     blob,
	}, nil
}

func (deepseekDriver) ImportMagpieEntry(_ magpieSavedLogin) (Account, bool) { return Account{}, false }

func (deepseekDriver) ProbeQuota(ctx context.Context, m *Manager, acc Account, _ bool, now time.Time) (AccountQuota, bool) {
	var stored dshStoredAuth
	if json.Unmarshal(acc.Auth, &stored) != nil || stored.APIKey == "" {
		return AccountQuota{Windows: []QuotaWindow{{Name: "状态", Display: "DSH 凭证已保存"}}, ReadAt: &now}, false
	}
	reqCtx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	endpoint := strings.TrimRight(m.deepseekBaseURL, "/") + "/user/balance"
	req, err := http.NewRequestWithContext(reqCtx, http.MethodGet, endpoint, nil)
	if err != nil {
		return AccountQuota{Error: err.Error(), ReadAt: &now}, false
	}
	req.Header.Set("Authorization", "Bearer "+stored.APIKey)
	req.Header.Set("Accept", "application/json")
	resp, err := m.httpClient.Do(req)
	if err != nil {
		return AccountQuota{Error: fmt.Sprintf("请求失败: %v", err), ReadAt: &now}, false
	}
	defer resp.Body.Close()
	body, _ := io.ReadAll(io.LimitReader(resp.Body, 128<<10))
	if resp.StatusCode == http.StatusUnauthorized || resp.StatusCode == http.StatusForbidden {
		return AccountQuota{Error: "DeepSeek API Key 无效", ReadAt: &now}, true
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return AccountQuota{Error: fmt.Sprintf("上游返回 HTTP %d", resp.StatusCode), ReadAt: &now}, false
	}
	balance, wins, held, ok := usage.ParseDeepSeekBalanceJSON(body)
	if !ok {
		return AccountQuota{Error: "无法解析 DeepSeek 余额", ReadAt: &now}, false
	}
	return AccountQuota{
		Plan:    "API",
		Balance: balance,
		Held:    held,
		Windows: convertUsageWindows(wins),
		ReadAt:  &now,
	}, false
}

// =========================================================================
// 7. OpenCode (`opencode`) — XDG_DATA_HOME/opencode/auth.json profile swap
// =========================================================================

type opencodeDriver struct{}

func (opencodeDriver) ID() string { return AdapterOpenCode }

func (opencodeDriver) Capability(spec clowderruntime.AdapterSpec, installed bool) AdapterCapability {
	methods := methodsOf(spec)
	return AdapterCapability{
		ID:                  spec.ID,
		Label:               spec.Label,
		Installed:           installed,
		Supported:           true,
		AccountKind:         AccountKindBYOK,
		AcceptsAPIProviders: true,
		CanOAuthAdd:         len(methods) > 0,
		LoginMethods:        methods,
		CanTokenAdd:         true,
		TokenLabel:          "auth.json",
		TokenPlaceholder:    `{"anthropic":{"type":"api","key":"..."}}`,
		TokenHint:           "粘贴 OpenCode auth.json 凭据配置集，或使用上方官方登录新增独立凭据集。",
		SupportsQuota:       false,
		SupportsAutoSwitch:  false,
	}
}

func summarizeProviderMap(raw []byte) (label string, ok bool) {
	var entries map[string]map[string]any
	if json.Unmarshal(bytes.TrimSpace(raw), &entries) != nil || len(entries) == 0 {
		return "", false
	}
	var provs []string
	for k, v := range entries {
		if len(v) > 0 {
			provs = append(provs, k)
		}
	}
	if len(provs) == 0 {
		return "", false
	}
	sort.Strings(provs)
	if len(provs) > 2 {
		return fmt.Sprintf("%s, %s +%d", provs[0], provs[1], len(provs)-2), true
	}
	return strings.Join(provs, ", "), true
}

func (opencodeDriver) ReadLive(_ context.Context, m *Manager) ([]Account, string) {
	p := m.opencodeAuthPathFn()
	if p == "" {
		return nil, ""
	}
	raw, err := os.ReadFile(p)
	if err != nil || len(bytes.TrimSpace(raw)) == 0 {
		return nil, ""
	}
	provs, ok := summarizeProviderMap(raw)
	if !ok {
		return nil, ""
	}
	user := "opencode-" + shortHash(bytes.TrimSpace(raw))
	accID := stableAccountID(AdapterOpenCode, user)
	return []Account{{
		ID:       accID,
		Adapter:  AdapterOpenCode,
		User:     user,
		Alias:    provs,
		Plan:     "Profile",
		Source:   "live",
		AuthKind: AuthKindProfile,
		InPool:   true,
		SeenAt:   time.Now().UTC(),
		Auth:     bytes.TrimSpace(raw),
	}}, accID
}

func (opencodeDriver) WriteLive(_ context.Context, m *Manager, acc Account) error {
	p := m.opencodeAuthPathFn()
	if p == "" {
		return errors.New("未找到 OpenCode auth.json 路径")
	}
	return writeFileAtomic(p, append(bytes.TrimSpace(acc.Auth), '\n'), 0o600)
}

func (opencodeDriver) PrepareIsolatedLogin(_ *Manager) (string, map[string]string, []string, error) {
	dir, err := os.MkdirTemp("", "clowder-opencode-login-*")
	if err != nil {
		return "", nil, nil, err
	}
	return dir, map[string]string{"XDG_DATA_HOME": dir}, nil, nil
}

func (opencodeDriver) ImportFromIsolatedDir(_ context.Context, _ *Manager, dir, alias string) (Account, error) {
	raw, err := os.ReadFile(filepath.Join(dir, "opencode", "auth.json"))
	if err != nil || len(bytes.TrimSpace(raw)) == 0 {
		return Account{}, errors.New("未检测到 OpenCode 登录凭证")
	}
	provs, ok := summarizeProviderMap(raw)
	if !ok {
		return Account{}, errors.New("无法解析 OpenCode auth.json")
	}
	user := "opencode-" + shortHash(bytes.TrimSpace(raw))
	return Account{
		ID:       stableAccountID(AdapterOpenCode, user),
		Adapter:  AdapterOpenCode,
		User:     user,
		Alias:    firstNonEmptyStr(strings.TrimSpace(alias), provs),
		Plan:     "Profile",
		Source:   "oauth",
		AuthKind: AuthKindProfile,
		InPool:   true,
		SeenAt:   time.Now().UTC(),
		Auth:     bytes.TrimSpace(raw),
	}, nil
}

func (opencodeDriver) AddToken(_ context.Context, _ *Manager, token, alias string) (Account, error) {
	raw := bytes.TrimSpace([]byte(token))
	provs, ok := summarizeProviderMap(raw)
	if !ok {
		return Account{}, errors.New("请粘贴有效的 OpenCode auth.json 对象")
	}
	user := "opencode-" + shortHash(raw)
	return Account{
		ID:       stableAccountID(AdapterOpenCode, user),
		Adapter:  AdapterOpenCode,
		User:     user,
		Alias:    firstNonEmptyStr(strings.TrimSpace(alias), provs),
		Plan:     "Profile",
		Source:   "api-key",
		AuthKind: AuthKindProfile,
		InPool:   true,
		SeenAt:   time.Now().UTC(),
		Auth:     raw,
	}, nil
}

func (opencodeDriver) ImportMagpieEntry(_ magpieSavedLogin) (Account, bool) { return Account{}, false }

func (opencodeDriver) ProbeQuota(_ context.Context, _ *Manager, acc Account, _ bool, now time.Time) (AccountQuota, bool) {
	provs, _ := summarizeProviderMap(acc.Auth)
	if provs == "" {
		provs = "已保存"
	}
	return AccountQuota{Windows: []QuotaWindow{{Name: "已配提供商", Display: provs}}, ReadAt: &now}, false
}

// =========================================================================
// 8. Pi (`pi`) — PI_CODING_AGENT_DIR/auth.json profile swap
// =========================================================================

type piDriver struct{}

func (piDriver) ID() string { return AdapterPi }

func (piDriver) Capability(spec clowderruntime.AdapterSpec, installed bool) AdapterCapability {
	return AdapterCapability{
		ID:                  spec.ID,
		Label:               spec.Label,
		Installed:           installed,
		Supported:           true,
		AccountKind:         AccountKindBYOK,
		AcceptsAPIProviders: true,
		CanOAuthAdd:         false,
		CanTokenAdd:         true,
		TokenLabel:          "auth.json",
		TokenPlaceholder:    `{"zhipu":{"key":"..."},"openai":{"apiKey":"..."}}`,
		TokenHint:           "在终端运行 pi 并执行 /login google-ai-ultra 登录后刷新账号，或粘贴一套 Pi auth.json 凭据配置集保存多套配置。",
		SupportsQuota:       true,
		SupportsAutoSwitch:  false,
		ManualAddHint:       "在终端运行 pi，执行 /login google-ai-ultra 登录后刷新账号，或粘贴 auth.json。",
	}
}

func (piDriver) ReadLive(_ context.Context, m *Manager) ([]Account, string) {
	dir := m.piAgentDirFn()
	if dir == "" {
		return nil, ""
	}
	raw, err := os.ReadFile(filepath.Join(dir, "auth.json"))
	if err != nil || len(bytes.TrimSpace(raw)) == 0 {
		return nil, ""
	}
	provs, ok := summarizeProviderMap(raw)
	if !ok {
		return nil, ""
	}
	user, provs, plan, kind := piIdentity(bytes.TrimSpace(raw), provs, false)
	accID := stableAccountID(AdapterPi, user)
	return []Account{{
		ID:       accID,
		Adapter:  AdapterPi,
		User:     user,
		Alias:    provs,
		Plan:     plan,
		Source:   "live",
		AuthKind: kind,
		InPool:   true,
		SeenAt:   time.Now().UTC(),
		Auth:     bytes.TrimSpace(raw),
	}}, accID
}

func piHasOAuthEntries(raw []byte) bool {
	var entries map[string]json.RawMessage
	if json.Unmarshal(raw, &entries) != nil {
		return false
	}
	for _, v := range entries {
		var a struct{ Type, Access, Refresh string }
		if json.Unmarshal(v, &a) == nil && (strings.EqualFold(strings.TrimSpace(a.Type), "oauth") || strings.TrimSpace(a.Access) != "" || strings.TrimSpace(a.Refresh) != "") {
			return true
		}
	}
	return false
}

// isStalePiOAuthProfile identifies legacy live Pi vault entries captured under random
// content-hash IDs ("pi-<hash>", authKind "profile") before OAuth entries gained stable IDs.
func isStalePiOAuthProfile(a Account) bool {
	return a.Adapter == AdapterPi &&
		a.Source == "live" &&
		a.AuthKind == AuthKindProfile &&
		strings.HasPrefix(a.User, "pi-") &&
		piHasOAuthEntries(a.Auth)
}

func piOAuthFingerprint(raw []byte) string {
	var entries map[string]json.RawMessage
	if json.Unmarshal(raw, &entries) != nil {
		return shortHash(raw)
	}
	var parts []string
	for name, v := range entries {
		var a struct {
			Type    string `json:"type"`
			Access  string `json:"access"`
			Refresh string `json:"refresh"`
			DPoPKey *struct {
				X string `json:"x"`
				Y string `json:"y"`
			} `json:"dpopKey"`
		}
		if json.Unmarshal(v, &a) != nil {
			continue
		}
		if !strings.EqualFold(strings.TrimSpace(a.Type), "oauth") && strings.TrimSpace(a.Access) == "" && strings.TrimSpace(a.Refresh) == "" {
			continue
		}
		seed := ""
		if a.DPoPKey != nil && strings.TrimSpace(a.DPoPKey.X) != "" && strings.TrimSpace(a.DPoPKey.Y) != "" {
			seed = a.DPoPKey.X + ":" + a.DPoPKey.Y
		} else if strings.TrimSpace(a.Refresh) != "" {
			seed = strings.TrimSpace(a.Refresh)
		} else {
			seed = strings.TrimSpace(a.Access)
		}
		parts = append(parts, name+"="+seed)
	}
	if len(parts) == 0 {
		return shortHash(raw)
	}
	sort.Strings(parts)
	return shortHash([]byte(strings.Join(parts, "|")))
}

func piIdentity(raw []byte, alias string, distinctManual bool) (string, string, string, string) {
	var entries map[string]json.RawMessage
	var names []string
	if json.Unmarshal(raw, &entries) == nil {
		for name, v := range entries {
			var a struct{ Type, Access, Refresh string }
			if json.Unmarshal(v, &a) == nil && (strings.EqualFold(strings.TrimSpace(a.Type), "oauth") || strings.TrimSpace(a.Access) != "" || strings.TrimSpace(a.Refresh) != "") {
				names = append(names, name)
			}
		}
	}
	if len(names) == 0 {
		return "pi-" + shortHash(raw), alias, "Profile", AuthKindProfile
	}
	sort.Strings(names)
	baseUser := "oauth:" + strings.Join(names, ",")
	displayAlias := alias
	plan := "Profile"
	if len(names) == 1 && names[0] == "google-ai-ultra" {
		baseUser = names[0]
		displayAlias = "Google AI Ultra"
		plan = "Ultra"
	}
	if distinctManual {
		baseUser = baseUser + ":" + piOAuthFingerprint(raw)
	}
	return baseUser, displayAlias, plan, AuthKindOAuth
}
func (piDriver) WriteLive(_ context.Context, m *Manager, acc Account) error {
	dir := m.piAgentDirFn()
	if dir == "" {
		return errors.New("未找到 Pi agent 配置目录")
	}
	return writeFileAtomic(filepath.Join(dir, "auth.json"), append(bytes.TrimSpace(acc.Auth), '\n'), 0o600)
}

func (piDriver) PrepareIsolatedLogin(_ *Manager) (string, map[string]string, []string, error) {
	return "", nil, nil, errors.New("Pi 请粘贴 auth.json 凭据集或在终端运行 pi auth login <provider>")
}

func (piDriver) ImportFromIsolatedDir(_ context.Context, _ *Manager, _, _ string) (Account, error) {
	return Account{}, errors.New("Pi 请通过 auth.json 添加凭据集")
}

func (piDriver) AddToken(_ context.Context, _ *Manager, token, alias string) (Account, error) {
	raw := bytes.TrimSpace([]byte(token))
	provs, ok := summarizeProviderMap(raw)
	if !ok {
		return Account{}, errors.New("请粘贴有效的 Pi auth.json 对象")
	}
	user, provs, plan, kind := piIdentity(raw, provs, true)
	return Account{
		ID:       stableAccountID(AdapterPi, user),
		Adapter:  AdapterPi,
		User:     user,
		Alias:    firstNonEmptyStr(strings.TrimSpace(alias), provs),
		Plan:     plan,
		Source:   "api-key",
		AuthKind: kind,
		InPool:   true,
		SeenAt:   time.Now().UTC(),
		Auth:     raw,
	}, nil
}

func (piDriver) ImportMagpieEntry(_ magpieSavedLogin) (Account, bool) { return Account{}, false }

func (piDriver) ProbeQuota(ctx context.Context, m *Manager, acc Account, _ bool, now time.Time) (AccountQuota, bool) {
	if cred, ok := clowderruntime.ParsePiGoogleAIUltraAuthJSON(acc.Auth); ok {
		card := AccountQuota{Plan: "Ultra", ReadAt: &now}

		const expiredHint = "访问令牌已过期，向 Pi 发一条消息即可自动刷新；若授权已满 7 天，请在终端运行 pi 并执行 /login google-ai-ultra。"
		const forbiddenHint = "Google 拒绝了额度查询（403），请确认账号已订阅 Google AI Ultra，或在终端运行 pi 并执行 /login google-ai-ultra 重新授权。"
		if cred.Access == "" || (cred.ExpiresAt != nil && !cred.ExpiresAt.After(now)) {
			card.Error = expiredHint
			return card, false
		}
		reqCtx, cancel := context.WithTimeout(ctx, 10*time.Second)
		defer cancel()
		q, status, err := clowderruntime.FetchGoogleAIUltraQuota(reqCtx, m.httpClient, m.googleAIUltraBaseURL, cred.Access)
		if err != nil {
			switch status {
			case http.StatusUnauthorized:
				card.Error = expiredHint
			case http.StatusForbidden:
				card.Error = forbiddenHint
			default:
				card.Error = fmt.Sprintf("查询失败: %v", err)
			}
			return card, false
		}
		card.Windows = []QuotaWindow{{Name: "月度共享额度", UsedPercent: q.UsedPercent, SpanSeconds: 30 * 86400, ResetsAt: q.ResetTime}}
		if models := clowderruntime.FormatGoogleAIUltraModelUsages(q.ModelUsages); models != "" {
			card.Windows = append(card.Windows, QuotaWindow{Name: "已用占比", Display: models})
		}
		return card, false
	}
	provs, _ := summarizeProviderMap(acc.Auth)
	if provs == "" {
		provs = "已保存"
	}
	return AccountQuota{Windows: []QuotaWindow{{Name: "已配提供商", Display: provs}}, ReadAt: &now}, false
}

// --- Shared small helpers ---

func firstNonEmptyStr(vals ...string) string {
	for _, v := range vals {
		if t := strings.TrimSpace(v); t != "" {
			return t
		}
	}
	return ""
}

func strField(m map[string]any, key string) string {
	v, _ := m[key].(string)
	return strings.TrimSpace(v)
}

func emailIfContainsAt(s string) string {
	s = strings.TrimSpace(s)
	if strings.Contains(s, "@") {
		return s
	}
	return ""
}

func envWithOverrides(extra map[string]string) []string {
	override := map[string]bool{}
	for k := range extra {
		override[strings.ToUpper(k)] = true
	}
	out := make([]string, 0, len(os.Environ())+len(extra))
	for _, kv := range os.Environ() {
		k, _, ok := strings.Cut(kv, "=")
		if !ok || override[strings.ToUpper(k)] {
			continue
		}
		out = append(out, kv)
	}
	for k, v := range extra {
		out = append(out, k+"="+v)
	}
	return out
}
