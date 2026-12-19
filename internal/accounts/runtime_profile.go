package accounts

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/procutil"
)

// PreparedRuntime holds the isolated environment overrides, stripped host env keys,
// and post-turn credential sync-back hook for running an agent bound to a specific account.
type PreparedRuntime struct {
	AccountID    string
	AccountAlias string
	ProfileDir   string
	ExtraEnv     map[string]string
	StripEnv     []string
	Cleanup      func()
}

// GetAccountView returns the public AccountView for a single account ID, syncing live host
// accounts first so newly discovered host accounts can be bound immediately.
func (m *Manager) GetAccountView(ctx context.Context, accountID string) (AccountView, bool) {
	accountID = strings.TrimSpace(accountID)
	if accountID == "" {
		return AccountView{}, false
	}
	if pid, kid, isProv := parseProviderBindingID(accountID); isProv {
		m.mu.Lock()
		v := m.readVaultLocked()
		m.seedProvidersFromHostLocked(&v)
		m.mu.Unlock()
		for _, p := range v.Providers {
			if p.ID != pid {
				continue
			}
			for _, k := range p.Keys {
				if k.ID == kid {
					alias := p.Name
					if strings.TrimSpace(k.Alias) != "" && k.Alias != "默认 Key" {
						alias = p.Name + " · " + k.Alias
					}
					return AccountView{
						ID:       accountID,
						Alias:    alias,
						Plan:     "API Key",
						AuthKind: AuthKindAPIKey,
						Active:   k.Active,
					}, true
				}
			}
		}
		return AccountView{}, false
	}
	m.mu.Lock()
	v := m.readVaultLocked()
	liveIDs, changedAdapters, changed := m.syncLiveLocked(ctx, &v)
	if changed {
		_ = m.writeVaultLocked(v)
	}
	idx := findAccountIndex(v.Accounts, accountID, "")
	if idx < 0 {
		m.mu.Unlock()
		m.notifySwitchAdapters(changedAdapters)
		return AccountView{}, false
	}
	acc := v.Accounts[idx]
	view := toAccountView(acc, liveIDs[acc.Adapter] == acc.ID, m.quotas[acc.ID])
	m.mu.Unlock()
	m.notifySwitchAdapters(changedAdapters)
	return view, true
}

// accountProfileDir returns the deterministic persistent directory
// `<vaultDir>/account-profiles/<adapter>/<safeID>` for an independently bound account.
// Persisting per-account profile dirs keeps CLI session resume (`--resume`) working across turns.
func (m *Manager) accountProfileDir(adapter, accountID string) string {
	base := filepath.Dir(m.vaultPath)
	adp := sanitizePathSegment(strings.ToLower(strings.TrimSpace(adapter)))
	id := sanitizePathSegment(strings.TrimSpace(accountID))
	return filepath.Join(base, "account-profiles", adp, id)
}

func sanitizePathSegment(s string) string {
	var b strings.Builder
	for _, r := range s {
		if (r >= 'a' && r <= 'z') || (r >= 'A' && r <= 'Z') || (r >= '0' && r <= '9') || r == '-' || r == '_' {
			b.WriteRune(r)
		} else {
			b.WriteByte('_')
		}
	}
	out := strings.Trim(b.String(), "_")
	if out == "" {
		return "default"
	}
	return out
}

// PrepareAccountRuntime materializes an isolated credential runtime for a member bound
// to (adapter, accountID). Callers MUST invoke Cleanup() (when non-nil) after the turn
// completes so any rotated OAuth tokens are persisted back into the vault.
func (m *Manager) PrepareAccountRuntime(ctx context.Context, adapter, accountID string) (PreparedRuntime, error) {
	adp := strings.ToLower(strings.TrimSpace(adapter))
	accountID = strings.TrimSpace(accountID)
	if accountID == "" {
		return PreparedRuntime{}, errors.New("accountID is required")
	}
	if pid, kid, isProv := parseProviderBindingID(accountID); isProv {
		return m.prepareProviderKeyRuntime(adp, pid, kid)
	}
	drv, ok := m.Driver(adp)
	if !ok {
		return PreparedRuntime{}, fmt.Errorf("CLI %q 暂不支持独立绑定账号", adapter)
	}

	m.mu.Lock()
	v := m.readVaultLocked()
	liveIDs, changedAdapters, changed := m.syncLiveLocked(ctx, &v)
	if changed {
		_ = m.writeVaultLocked(v)
	}
	idx := findAccountIndex(v.Accounts, accountID, adp)
	if idx < 0 {
		m.mu.Unlock()
		m.notifySwitchAdapters(changedAdapters)
		return PreparedRuntime{}, fmt.Errorf("成员绑定的账号 %q 不存在或已移除，请在「设置 → 团队成员」重新选择账号", accountID)
	}
	acc := v.Accounts[idx]
	wasHostActive := liveIDs[acc.Adapter] == acc.ID
	if acc.Lapsed != "" {
		m.mu.Unlock()
		m.notifySwitchAdapters(changedAdapters)
		return PreparedRuntime{}, fmt.Errorf("成员绑定的账号「%s」已失效（%s），请先在「设置 → 账号」重新登录", acc.DisplayAlias(), acc.Lapsed)
	}

	profileDir := m.accountProfileDir(adp, acc.ID)
	_ = wasHostActive
	m.mu.Unlock()
	m.notifySwitchAdapters(changedAdapters)

	pmu := m.profileLock(profileDir)
	pmu.Lock()
	m.acquireProfileTurn(profileDir)
	extraEnv, stripEnv, syncBack, err := drv.PrepareRuntime(ctx, m, acc, profileDir)
	if err != nil {
		m.releaseProfileTurn(profileDir)
		pmu.Unlock()
		return PreparedRuntime{}, fmt.Errorf("准备账号「%s」运行环境失败: %w", acc.DisplayAlias(), err)
	}
	pmu.Unlock()

	var releaseOnce sync.Once
	cleanup := func() {
		defer releaseOnce.Do(func() {
			m.releaseProfileTurn(profileDir)
		})
		if syncBack == nil {
			return
		}
		syncCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		newAuth, newProf, updated := syncBack(syncCtx)
		if !updated || len(bytes.TrimSpace(newAuth)) == 0 {
			return
		}
		m.mu.Lock()
		v2 := m.readVaultLocked()
		j := findAccountIndex(v2.Accounts, acc.ID, adp)
		if j >= 0 {
			v2.Accounts[j].Auth = cloneRaw(newAuth)
			if len(bytes.TrimSpace(newProf)) > 0 {
				v2.Accounts[j].Profile = cloneRaw(newProf)
			}
			v2.Accounts[j].UpdatedAt = time.Now().UTC()
			_ = m.writeVaultLocked(v2)
			// Re-verify whether this account is STILL the host's currently active account
			// right now (avoid reverting a manual host switch performed while this turn ran).
			latest := v2.Accounts[j]
			m.mu.Unlock()
			_, curLiveID := drv.ReadLive(syncCtx, m)
			if curLiveID == acc.ID {
				_ = drv.WriteLive(syncCtx, m, latest)
			}
			return
		}
		m.mu.Unlock()
	}

	return PreparedRuntime{
		AccountID:    acc.ID,
		AccountAlias: acc.DisplayAlias(),
		ProfileDir:   profileDir,
		ExtraEnv:     extraEnv,
		StripEnv:     stripEnv,
		Cleanup:      cleanup,
	}, nil
}

// PrepareDefaultCodexRuntime materializes an isolated CODEX_HOME for Codex turns
// when the member has no explicitly bound account, keeping Clowder conversations
// out of the host ~/.codex session list while preserving host config, skills,
// rules, auth (including OAuth token refresh sync-back), and cross-turn resume.
//
// When preferredAccountID identifies an active, non-lapsed vault account, it reuses
// that account's deterministic profile dir (`account-profiles/codex/<id>`) so
// toggling between default and explicit account binding keeps thread history intact.
// Otherwise (e.g. API-key auth or env-var credentials), it falls back to
// `account-profiles/codex/default` without stripping host API-key env vars.
func (m *Manager) PrepareDefaultCodexRuntime(ctx context.Context, preferredAccountID string, stripAPIKeyEnv bool) (PreparedRuntime, error) {
	if id := strings.TrimSpace(preferredAccountID); id != "" {
		if prep, err := m.PrepareAccountRuntime(ctx, AdapterCodex, id); err == nil {
			if !stripAPIKeyEnv {
				prep.StripEnv = nil
			}
			return prep, nil
		}
	}

	profileDir := m.accountProfileDir(AdapterCodex, "default")

	pmu := m.profileLock(profileDir)
	pmu.Lock()
	m.acquireProfileTurn(profileDir)
	hostHome := m.codexHomeFn()
	hostAuth, hasHostAuth := m.readCodexLiveRaw(ctx, hostHome)
	authPath, err := prepareCodexProfileDir(hostHome, profileDir, hostAuth, m.isProfileTurnConcurrent(profileDir))
	if err != nil {
		m.releaseProfileTurn(profileDir)
		pmu.Unlock()
		return PreparedRuntime{}, fmt.Errorf("准备 Codex 默认隔离环境失败: %w", err)
	}
	pmu.Unlock()

	origAuth := cloneRaw(hostAuth)
	var releaseOnce sync.Once
	cleanup := func() {
		defer releaseOnce.Do(func() {
			m.releaseProfileTurn(profileDir)
		})
		latest, ok := readFileTrimmed(authPath)
		if !ok || rawEqual(latest, origAuth) || !json.Valid(latest) {
			return
		}
		if _, _, validOAuth := parseCodexAuth(latest); !validOAuth && !hasHostAuth {
			return
		}
		syncCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		_ = m.writeCodexLiveRaw(syncCtx, hostHome, latest)
	}

	return PreparedRuntime{
		ProfileDir: profileDir,
		ExtraEnv:   map[string]string{"CODEX_HOME": profileDir},
		Cleanup:    cleanup,
	}, nil
}

func (m *Manager) profileLock(profileDir string) *sync.Mutex {
	if m == nil || profileDir == "" {
		return &sync.Mutex{}
	}
	k := procutil.PathKey(profileDir)
	m.profileMu.Lock()
	defer m.profileMu.Unlock()
	if m.profileLocks == nil {
		m.profileLocks = map[string]*sync.Mutex{}
	}
	mu := m.profileLocks[k]
	if mu == nil {
		mu = &sync.Mutex{}
		m.profileLocks[k] = mu
	}
	return mu
}

func (m *Manager) acquireProfileTurn(profileDir string) {
	if m == nil || profileDir == "" {
		return
	}
	m.profileMu.Lock()
	defer m.profileMu.Unlock()
	if m.profileActiveCount == nil {
		m.profileActiveCount = map[string]int{}
	}
	m.profileActiveCount[procutil.PathKey(profileDir)]++
}

func (m *Manager) releaseProfileTurn(profileDir string) {
	if m == nil || profileDir == "" {
		return
	}
	m.profileMu.Lock()
	defer m.profileMu.Unlock()
	if m.profileActiveCount == nil {
		return
	}
	k := procutil.PathKey(profileDir)
	if n := m.profileActiveCount[k]; n <= 1 {
		delete(m.profileActiveCount, k)
	} else {
		m.profileActiveCount[k] = n - 1
	}
}

func (m *Manager) isProfileTurnConcurrent(profileDir string) bool {
	if m == nil || profileDir == "" {
		return false
	}
	m.profileMu.Lock()
	defer m.profileMu.Unlock()
	if m.profileActiveCount == nil {
		return false
	}
	return m.profileActiveCount[procutil.PathKey(profileDir)] > 1
}

// writeProfileAuth writes auth bytes to path unless another concurrent turn is
// already active inside profileDir and a non-empty credential file already exists on disk
// (protecting freshly rotated single-use OAuth refresh tokens from being clobbered).
func writeProfileAuth(m *Manager, profileDir, path string, data []byte) error {
	if m != nil && m.isProfileTurnConcurrent(profileDir) {
		if existing, ok := readFileTrimmed(path); ok && len(existing) > 0 {
			return nil
		}
	}
	return writeFileAtomic(path, data, 0o600)
}

// --- Shared filesystem helpers for preserving host config/skills/MCP inside isolated profiles ---

func resolveCanonicalPath(p string) string {
	if strings.TrimSpace(p) == "" {
		return ""
	}
	if abs, err := filepath.Abs(p); err == nil {
		p = abs
	}
	p = filepath.Clean(p)
	if real, err := filepath.EvalSymlinks(p); err == nil {
		return filepath.Clean(real)
	}
	var tail []string
	cur := p
	for {
		parent := filepath.Dir(cur)
		base := filepath.Base(cur)
		if parent == cur {
			break
		}
		tail = append(tail, base)
		if real, err := filepath.EvalSymlinks(parent); err == nil {
			out := real
			for i := len(tail) - 1; i >= 0; i-- {
				out = filepath.Join(out, tail[i])
			}
			return filepath.Clean(out)
		}
		cur = parent
	}
	return p
}

func pathsOverlap(a, b string) bool {
	ra := resolveCanonicalPath(a)
	rb := resolveCanonicalPath(b)
	if ra == "" || rb == "" {
		return false
	}
	return procutil.SamePath(ra, rb) || procutil.HasPathPrefix(ra, rb) || procutil.HasPathPrefix(rb, ra)
}

func ensureSymlinkIfMissing(src, dst string) {
	_ = linkOrCopyIfMissing(src, dst, os.Symlink)
}

func ensureSymlinkNoDirCopy(src, dst string) {
	_ = linkOrCopyIfMissingWithMode(src, dst, os.Symlink, false)
}

func linkOrCopyIfMissing(src, dst string, symlinkFn func(oldname, newname string) error) error {
	return linkOrCopyIfMissingWithMode(src, dst, symlinkFn, true)
}

func linkOrCopyIfMissingWithMode(src, dst string, symlinkFn func(oldname, newname string) error, allowDirCopy bool) error {
	if src == "" || dst == "" {
		return nil
	}
	info, err := os.Stat(src)
	if err != nil {
		return err
	}
	if info.IsDir() && pathsOverlap(src, dst) {
		if _, err := os.Lstat(dst); err == nil {
			return nil
		}
		if err := os.MkdirAll(filepath.Dir(dst), 0o700); err != nil {
			return err
		}
		if symlinkFn != nil {
			_ = symlinkFn(src, dst)
		}
		return nil
	}
	if dstInfo, err := os.Lstat(dst); err == nil {
		// Existing symlinks always reflect live host updates.
		if dstInfo.Mode()&os.ModeSymlink != 0 {
			return nil
		}
		// Copy-fallback targets (e.g. Windows without Developer Mode): refresh when host changed.
		if info.IsDir() {
			if !allowDirCopy {
				return nil
			}
			if dstInfo.IsDir() {
				return copyDirFallback(src, dst)
			}
			return nil
		}
		if !dstInfo.IsDir() && (!info.ModTime().After(dstInfo.ModTime()) && info.Size() == dstInfo.Size()) {
			return nil
		}
		return copyFileFallback(src, dst, info.Mode().Perm())
	}
	if err := os.MkdirAll(filepath.Dir(dst), 0o700); err != nil {
		return err
	}
	if symlinkFn != nil {
		if err := symlinkFn(src, dst); err == nil {
			return nil
		}
	}
	// Fall back to recursive copy when symlinks are unavailable (e.g. Windows
	// without Developer Mode or administrator privileges).
	if info.IsDir() {
		if !allowDirCopy {
			return nil
		}
		return copyDirFallback(src, dst)
	}
	return copyFileFallback(src, dst, info.Mode().Perm())
}

func copyFileFallback(src, dst string, perm fs.FileMode) error {
	in, err := os.Open(src)
	if err != nil {
		return err
	}
	defer in.Close()
	if perm == 0 {
		perm = 0o600
	}
	out, err := os.OpenFile(dst, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, perm)
	if err != nil {
		return err
	}
	if _, err := io.Copy(out, in); err != nil {
		_ = out.Close()
		_ = os.Remove(dst)
		return err
	}
	return out.Close()
}

func copyDirFallback(src, dst string) error {
	if pathsOverlap(src, dst) {
		return nil
	}
	return filepath.WalkDir(src, func(p string, d fs.DirEntry, walkErr error) error {
		if walkErr != nil {
			return nil
		}
		rel, err := filepath.Rel(src, p)
		if err != nil {
			return err
		}
		target := dst
		if rel != "." {
			target = filepath.Join(dst, rel)
		}
		if d.IsDir() {
			return os.MkdirAll(target, 0o700)
		}
		if d.Type()&os.ModeSymlink != 0 {
			// Skip nested symlinks pointing outside or resolve regular targets safely.
			resolved, err := os.Stat(p)
			if err != nil || resolved.IsDir() {
				return nil
			}
			if tInfo, err := os.Stat(target); err == nil && !tInfo.IsDir() && tInfo.Size() == resolved.Size() && !resolved.ModTime().After(tInfo.ModTime()) {
				return nil
			}
			return copyFileFallback(p, target, resolved.Mode().Perm())
		}
		info, err := d.Info()
		if err != nil {
			return nil
		}
		if tInfo, err := os.Stat(target); err == nil && !tInfo.IsDir() && tInfo.Size() == info.Size() && !info.ModTime().After(tInfo.ModTime()) {
			return nil
		}
		return copyFileFallback(p, target, info.Mode().Perm())
	})
}

func symlinkHostItems(hostDir, profileDir string, names ...string) {
	if hostDir == "" || profileDir == "" || procutil.SamePath(hostDir, profileDir) {
		return
	}
	for _, name := range names {
		ensureSymlinkIfMissing(filepath.Join(hostDir, name), filepath.Join(profileDir, name))
	}
}

func symlinkHostItemsNoDirCopy(hostDir, profileDir string, names ...string) {
	if hostDir == "" || profileDir == "" || procutil.SamePath(hostDir, profileDir) {
		return
	}
	for _, name := range names {
		ensureSymlinkNoDirCopy(filepath.Join(hostDir, name), filepath.Join(profileDir, name))
	}
}

func cloneRaw(b []byte) json.RawMessage {
	if len(b) == 0 {
		return nil
	}
	out := make([]byte, len(b))
	copy(out, b)
	return json.RawMessage(out)
}

func rawEqual(a, b []byte) bool {
	return bytes.Equal(bytes.TrimSpace(a), bytes.TrimSpace(b))
}

func readFileTrimmed(path string) ([]byte, bool) {
	raw, err := os.ReadFile(path)
	if err != nil {
		return nil, false
	}
	raw = bytes.TrimSpace(raw)
	if len(raw) == 0 {
		return nil, false
	}
	return raw, true
}

// --- 1. Claude Code (`claude`) ---

func (claudeDriver) PrepareRuntime(_ context.Context, m *Manager, acc Account, profileDir string) (
	map[string]string, []string, func(context.Context) (json.RawMessage, json.RawMessage, bool), error,
) {
	// Setup-token accounts inject CLAUDE_CODE_OAUTH_TOKEN directly without touching CLAUDE_CONFIG_DIR.
	if acc.AuthKind == AuthKindSetupToken {
		_, _, _, _, tok, ok := parseClaudeAuthAndProfile(acc.Auth, nil)
		if !ok || tok == "" {
			return nil, nil, nil, errors.New("无效的 Claude setup-token")
		}
		return map[string]string{"CLAUDE_CODE_OAUTH_TOKEN": tok},
			[]string{"ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN"},
			nil,
			nil
	}

	rawAuth := bytes.TrimSpace(acc.Auth)
	if len(rawAuth) == 0 {
		return nil, nil, nil, errors.New("缺少 Claude OAuth 凭证")
	}
	if err := os.MkdirAll(profileDir, 0o700); err != nil {
		return nil, nil, nil, err
	}

	hostDir := m.claudeDirFn()
	symlinkHostItems(hostDir, profileDir, "CLAUDE.md", "skills", "commands", "agents", "plugins", "hooks")

	// Copy host settings.json with any overriding CLAUDE_CODE_OAUTH_TOKEN removed.
	copyClaudeSettingsWithoutToken(hostDir, profileDir)

	// Write account's .credentials.json inside profileDir (and sync macOS Keychain for custom CLAUDE_CONFIG_DIR).
	credPath := filepath.Join(profileDir, ".credentials.json")
	if err := writeProfileAuth(m, profileDir, credPath, append(rawAuth, '\n')); err != nil {
		return nil, nil, nil, err
	}
	if runtime.GOOS == "darwin" && m.allowKeychain && !m.isProfileTurnConcurrent(profileDir) {
		_ = m.writeClaudeKeychainRaw(context.Background(), profileDir, true, rawAuth)
	}

	// Build profileDir/.claude.json preserving host MCP servers & preferences with this account's oauthAccount.
	dstProfPath := filepath.Join(profileDir, ".claude.json")
	if err := mergeClaudeProfileJSON(m.claudeProfilePathFn(), dstProfPath, acc.Profile); err != nil {
		return nil, nil, nil, err
	}

	origAuth := cloneRaw(rawAuth)
	origProf := cloneRaw(acc.Profile)
	syncBack := func(syncCtx context.Context) (json.RawMessage, json.RawMessage, bool) {
		var latestAuth []byte
		if kcRaw, ok := m.readClaudeKeychainRaw(syncCtx, profileDir, true); ok && !rawEqual(kcRaw, origAuth) {
			latestAuth = kcRaw
		}
		if len(latestAuth) == 0 {
			if fileRaw, ok := readFileTrimmed(credPath); ok {
				latestAuth = fileRaw
			}
		}
		if len(latestAuth) == 0 {
			return nil, nil, false
		}
		var latestProf []byte
		if b, ok := readFileTrimmed(dstProfPath); ok {
			var wrapper struct {
				OAuthAccount json.RawMessage `json:"oauthAccount"`
			}
			if json.Unmarshal(b, &wrapper) == nil && len(bytes.TrimSpace(wrapper.OAuthAccount)) > 0 {
				latestProf = bytes.TrimSpace(wrapper.OAuthAccount)
			}
		}
		if rawEqual(latestAuth, origAuth) && rawEqual(latestProf, origProf) {
			return nil, nil, false
		}
		return latestAuth, latestProf, true
	}

	return map[string]string{"CLAUDE_CONFIG_DIR": profileDir},
		[]string{"ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN"},
		syncBack,
		nil
}

func copyClaudeSettingsWithoutToken(hostDir, profileDir string) {
	if hostDir == "" {
		return
	}
	raw, err := os.ReadFile(filepath.Join(hostDir, "settings.json"))
	if err != nil || len(bytes.TrimSpace(raw)) == 0 {
		return
	}
	doc := map[string]any{}
	dec := json.NewDecoder(bytes.NewReader(raw))
	dec.UseNumber()
	if err := dec.Decode(&doc); err != nil {
		return
	}
	if envMap, ok := doc["env"].(map[string]any); ok {
		delete(envMap, "CLAUDE_CODE_OAUTH_TOKEN")
		if len(envMap) == 0 {
			delete(doc, "env")
		} else {
			doc["env"] = envMap
		}
	}
	if out, err := json.MarshalIndent(doc, "", "  "); err == nil {
		_ = writeFileAtomic(filepath.Join(profileDir, "settings.json"), append(out, '\n'), 0o600)
	}
}

func mergeClaudeProfileJSON(hostProfilePath, dstProfilePath string, accProfile []byte) error {
	doc := map[string]any{}
	hostDoc := map[string]any{}
	if hostProfilePath != "" {
		if raw, err := os.ReadFile(hostProfilePath); err == nil && len(bytes.TrimSpace(raw)) > 0 {
			dec := json.NewDecoder(bytes.NewReader(raw))
			dec.UseNumber()
			_ = dec.Decode(&hostDoc)
		}
	}
	// Prefer existing dstProfilePath so per-account project trust/history stays intact;
	// seed from hostProfilePath on first run, and always refresh host mcpServers so
	// Library MCP additions/updates/removals propagate to bound Claude members.
	if raw, err := os.ReadFile(dstProfilePath); err == nil && len(bytes.TrimSpace(raw)) > 0 {
		dec := json.NewDecoder(bytes.NewReader(raw))
		dec.UseNumber()
		_ = dec.Decode(&doc)
		if hostMCP, ok := hostDoc["mcpServers"]; ok {
			doc["mcpServers"] = hostMCP
		} else if len(hostDoc) > 0 {
			delete(doc, "mcpServers")
		}
	} else {
		doc = hostDoc
	}
	if len(bytes.TrimSpace(accProfile)) > 0 {
		var acctObj any
		dec := json.NewDecoder(bytes.NewReader(accProfile))
		dec.UseNumber()
		if err := dec.Decode(&acctObj); err == nil {
			doc["oauthAccount"] = acctObj
		}
	} else {
		delete(doc, "oauthAccount")
	}
	if len(doc) == 0 {
		return nil
	}
	out, err := json.MarshalIndent(doc, "", "  ")
	if err != nil {
		return err
	}
	return writeFileAtomic(dstProfilePath, append(out, '\n'), 0o600)
}

// --- 2. Codex (`codex`) ---

func prepareCodexProfileDir(hostHome, profileDir string, rawAuth []byte, concurrent bool) (string, error) {
	if err := os.MkdirAll(profileDir, 0o700); err != nil {
		return "", err
	}
	symlinkHostItems(hostHome, profileDir, "AGENTS.md", "AGENTS.override.md", "instructions.md", "skills", "rules", "prompts")
	// Copy host config.toml forcing file-backed credential storage so macOS Keychain never intercepts CODEX_HOME.
	if err := writeCodexFileStoreConfig(filepath.Join(hostHome, "config.toml"), filepath.Join(profileDir, "config.toml")); err != nil {
		return "", err
	}
	authPath := filepath.Join(profileDir, "auth.json")
	if len(rawAuth) > 0 {
		if !concurrent {
			if err := writeFileAtomic(authPath, append(rawAuth, '\n'), 0o600); err != nil {
				return "", err
			}
		} else if existing, ok := readFileTrimmed(authPath); !ok || len(existing) == 0 {
			if err := writeFileAtomic(authPath, append(rawAuth, '\n'), 0o600); err != nil {
				return "", err
			}
		}
	} else {
		_ = os.Remove(authPath)
	}
	return authPath, nil
}

func (codexDriver) PrepareRuntime(_ context.Context, m *Manager, acc Account, profileDir string) (
	map[string]string, []string, func(context.Context) (json.RawMessage, json.RawMessage, bool), error,
) {
	rawAuth := bytes.TrimSpace(acc.Auth)
	if len(rawAuth) == 0 {
		return nil, nil, nil, errors.New("缺少 Codex 凭证")
	}
	authPath, err := prepareCodexProfileDir(m.codexHomeFn(), profileDir, rawAuth, m.isProfileTurnConcurrent(profileDir))
	if err != nil {
		return nil, nil, nil, err
	}

	origAuth := cloneRaw(rawAuth)
	syncBack := func(_ context.Context) (json.RawMessage, json.RawMessage, bool) {
		latest, ok := readFileTrimmed(authPath)
		if !ok || rawEqual(latest, origAuth) {
			return nil, nil, false
		}
		if _, _, valid := parseCodexAuth(latest); !valid {
			return nil, nil, false
		}
		return latest, nil, true
	}

	return map[string]string{"CODEX_HOME": profileDir},
		[]string{"OPENAI_API_KEY", "CODEX_API_KEY"},
		syncBack,
		nil
}

func writeCodexFileStoreConfig(hostCfgPath, dstCfgPath string) error {
	var text string
	if hostCfgPath != "" {
		if raw, err := os.ReadFile(hostCfgPath); err == nil {
			text = string(raw)
		}
	}
	const fileLine = `cli_auth_credentials_store = "file"`
	if codexCredStoreRe.MatchString(text) {
		text = codexCredStoreRe.ReplaceAllString(text, fileLine)
	} else if strings.TrimSpace(text) == "" {
		text = fileLine + "\n"
	} else {
		// Prepend at top-level (before any [table] section) so TOML scope stays root.
		text = fileLine + "\n" + text
	}
	return writeFileAtomic(dstCfgPath, []byte(text), 0o600)
}

// --- 3. Antigravity (`antigravity`) ---

func (antigravityDriver) PrepareRuntime(_ context.Context, m *Manager, acc Account, profileDir string) (
	map[string]string, []string, func(context.Context) (json.RawMessage, json.RawMessage, bool), error,
) {
	rawAuth := bytes.TrimSpace(acc.Auth)
	if len(rawAuth) == 0 {
		return nil, nil, nil, errors.New("缺少 Antigravity 凭证")
	}
	cliDir := filepath.Join(profileDir, ".gemini", "antigravity-cli")
	if err := os.MkdirAll(cliDir, 0o700); err != nil {
		return nil, nil, nil, err
	}

	// Preserve essential host dotfiles & shared .gemini config so git/ssh/go/clowder/skills
	// continue to work under isolated HOME. Never copy large $HOME directories recursively.
	realHome, _ := os.UserHomeDir()
	if realHome != "" {
		symlinkHostItemsNoDirCopy(realHome, profileDir,
			".gitconfig", ".ssh", ".npmrc", ".config", ".local", ".clowder-l",
			".zshrc", ".bash_profile", ".profile", ".cargo", "go", ".npm", ".pnpm-store",
			".aws", ".kube", ".docker", ".gnupg", ".rustup", ".nvm", ".pyenv", ".netrc",
		)
		symlinkHostItems(filepath.Join(realHome, ".gemini"), filepath.Join(profileDir, ".gemini"), "config")
		symlinkHostItems(
			filepath.Join(realHome, ".gemini", "antigravity-cli"),
			cliDir,
			"settings.json", "mcp_config.json", "skills", "rules",
		)
		if runtime.GOOS == "darwin" {
			// Symlink ONLY Library/Keychains (never the whole ~/Library) so host tools like
			// gh, git-credential-osxkeychain, and security keep working under isolated HOME,
			// while agy itself stays strictly file-backed via AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1.
			symlinkHostItemsNoDirCopy(
				filepath.Join(realHome, "Library"),
				filepath.Join(profileDir, "Library"),
				"Keychains",
			)
		}
	}

	// Under AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1, agy CLI always reads antigravity-oauth-token
	// (even for unified-session payloads). Remove any stale unified file so syncBack reads the
	// active legacy file rather than an outdated unified file.
	tokPath := filepath.Join(cliDir, agyLegacyTokenFileName)
	if err := writeProfileAuth(m, profileDir, tokPath, append(rawAuth, '\n')); err != nil {
		return nil, nil, nil, err
	}
	if !m.isProfileTurnConcurrent(profileDir) {
		_ = os.Remove(filepath.Join(cliDir, agyUnifiedTokenFileName))
	}

	origAuth := cloneRaw(rawAuth)
	syncBack := func(_ context.Context) (json.RawMessage, json.RawMessage, bool) {
		latest, ok := readAgyTokenFileInDir(cliDir)
		if !ok || rawEqual(latest, origAuth) {
			return nil, nil, false
		}
		return latest, nil, true
	}

	env := agyIsolatedHomeEnv(profileDir)
	if realHome != "" {
		env["CLOWDER_HOST_HOME"] = realHome
		preserveHostDevCacheEnv(realHome, env)
	}
	return env,
		[]string{"GEMINI_API_KEY", "GOOGLE_API_KEY"},
		syncBack,
		nil
}

// preserveHostDevCacheEnv keeps Go, pnpm, and Corepack caches anchored to the real host
// home directory when HOME is redirected to an isolated Antigravity profile directory.
// Without this, each account profile duplicates multi-GB go-build/pnpm caches and causes
// pnpm store-location mismatches across accounts.
func preserveHostDevCacheEnv(realHome string, env map[string]string) {
	if strings.TrimSpace(realHome) == "" || env == nil {
		return
	}
	if strings.TrimSpace(os.Getenv("GOPATH")) == "" {
		env["GOPATH"] = filepath.Join(realHome, "go")
	}
	hostCacheDir, _ := os.UserCacheDir()
	if hostCacheDir != "" && strings.TrimSpace(os.Getenv("GOCACHE")) == "" {
		env["GOCACHE"] = filepath.Join(hostCacheDir, "go-build")
	}
	hostPnpmDir := hostPnpmDataDir(realHome)
	if hostPnpmDir != "" {
		if strings.TrimSpace(os.Getenv("PNPM_HOME")) == "" {
			env["PNPM_HOME"] = hostPnpmDir
		}
		if strings.TrimSpace(os.Getenv("pnpm_config_store_dir")) == "" {
			env["pnpm_config_store_dir"] = filepath.Join(hostPnpmDir, "store")
		}
	}
	if strings.TrimSpace(os.Getenv("COREPACK_HOME")) == "" && hostCacheDir != "" {
		primary := filepath.Join(hostCacheDir, "node", "corepack")
		legacy := filepath.Join(realHome, ".cache", "node", "corepack")
		if _, err := os.Stat(primary); err == nil {
			env["COREPACK_HOME"] = primary
		} else if _, err := os.Stat(legacy); err == nil {
			env["COREPACK_HOME"] = legacy
		} else {
			env["COREPACK_HOME"] = primary
		}
	}
}

func hostPnpmDataDir(realHome string) string {
	switch runtime.GOOS {
	case "darwin":
		return filepath.Join(realHome, "Library", "pnpm")
	case "windows":
		if local := strings.TrimSpace(os.Getenv("LOCALAPPDATA")); local != "" {
			return filepath.Join(local, "pnpm")
		}
		return filepath.Join(realHome, "AppData", "Local", "pnpm")
	default:
		if xdg := strings.TrimSpace(os.Getenv("XDG_DATA_HOME")); xdg != "" {
			return filepath.Join(xdg, "pnpm")
		}
		return filepath.Join(realHome, ".local", "share", "pnpm")
	}
}

// --- 4. Grok (`grok`) ---

func (grokDriver) PrepareRuntime(_ context.Context, m *Manager, acc Account, profileDir string) (
	map[string]string, []string, func(context.Context) (json.RawMessage, json.RawMessage, bool), error,
) {
	rawAuth := bytes.TrimSpace(acc.Auth)
	if len(rawAuth) == 0 {
		return nil, nil, nil, errors.New("缺少 Grok 凭证")
	}
	if err := os.MkdirAll(profileDir, 0o700); err != nil {
		return nil, nil, nil, err
	}
	symlinkHostItems(m.grokHomeFn(), profileDir, "AGENTS.md", "GROK.md", "config.toml", "config.json", "settings.json", "mcp.json", "skills")

	authPath := filepath.Join(profileDir, "auth.json")
	if err := writeProfileAuth(m, profileDir, authPath, append(rawAuth, '\n')); err != nil {
		return nil, nil, nil, err
	}

	origAuth := cloneRaw(rawAuth)
	syncBack := func(_ context.Context) (json.RawMessage, json.RawMessage, bool) {
		latest, ok := readFileTrimmed(authPath)
		if !ok || rawEqual(latest, origAuth) {
			return nil, nil, false
		}
		return latest, nil, true
	}

	return map[string]string{"GROK_HOME": profileDir},
		[]string{"XAI_API_KEY"},
		syncBack,
		nil
}

// --- 5. Devin (`devin`) ---

func (devinDriver) PrepareRuntime(_ context.Context, m *Manager, acc Account, profileDir string) (
	map[string]string, []string, func(context.Context) (json.RawMessage, json.RawMessage, bool), error,
) {
	var stored devinStoredAuth
	if err := json.Unmarshal(acc.Auth, &stored); err != nil || strings.TrimSpace(stored.CredentialsTOML) == "" {
		return nil, nil, nil, errors.New("无效的 Devin 凭证数据")
	}
	devinDir := filepath.Join(profileDir, "devin")
	if err := os.MkdirAll(devinDir, 0o700); err != nil {
		return nil, nil, nil, err
	}
	credPath := filepath.Join(devinDir, "credentials.toml")
	if err := writeProfileAuth(m, profileDir, credPath, []byte(stored.CredentialsTOML)); err != nil {
		return nil, nil, nil, err
	}

	origTOML := strings.TrimSpace(stored.CredentialsTOML)
	syncBack := func(_ context.Context) (json.RawMessage, json.RawMessage, bool) {
		raw, ok := readFileTrimmed(credPath)
		if !ok || string(raw) == origTOML {
			return nil, nil, false
		}
		updated, err := json.Marshal(devinStoredAuth{CredentialsTOML: string(raw) + "\n"})
		if err != nil {
			return nil, nil, false
		}
		return updated, nil, true
	}

	env := map[string]string{"XDG_DATA_HOME": profileDir}
	if runtime.GOOS == "windows" {
		env["APPDATA"] = profileDir
	}
	return env, nil, syncBack, nil
}

// --- 6. Kimi Code (`kimi`) ---

func (kimiDriver) PrepareRuntime(_ context.Context, m *Manager, acc Account, profileDir string) (
	map[string]string, []string, func(context.Context) (json.RawMessage, json.RawMessage, bool), error,
) {
	var stored kimiStoredAuth
	if err := json.Unmarshal(acc.Auth, &stored); err != nil || strings.TrimSpace(stored.Raw) == "" {
		return nil, nil, nil, errors.New("无效的 Kimi 凭证")
	}
	if err := os.MkdirAll(profileDir, 0o700); err != nil {
		return nil, nil, nil, err
	}
	symlinkHostItems(m.kimiHomeFn(), profileDir, "AGENTS.md", "KIMI.md", "config.toml", "mcp.json", "skills")

	fname := stored.File
	if fname == "" {
		fname = "credentials.json"
	}
	credPath := filepath.Join(profileDir, fname)
	if err := writeProfileAuth(m, profileDir, credPath, append([]byte(stored.Raw), '\n')); err != nil {
		return nil, nil, nil, err
	}

	origRaw := strings.TrimSpace(stored.Raw)
	syncBack := func(_ context.Context) (json.RawMessage, json.RawMessage, bool) {
		raw, ok := readFileTrimmed(credPath)
		if !ok || string(raw) == origRaw {
			return nil, nil, false
		}
		updated, err := json.Marshal(kimiStoredAuth{File: fname, Raw: string(raw)})
		if err != nil {
			return nil, nil, false
		}
		return updated, nil, true
	}

	return map[string]string{
			"KIMI_SHARE_DIR": profileDir,
			"KIMI_CODE_HOME": profileDir,
		},
		[]string{"KIMI_API_KEY", "MOONSHOT_API_KEY"},
		syncBack,
		nil
}

// --- 7. Gemini CLI (`gemini`) ---

func (geminiDriver) PrepareRuntime(_ context.Context, m *Manager, acc Account, profileDir string) (
	map[string]string, []string, func(context.Context) (json.RawMessage, json.RawMessage, bool), error,
) {
	rawAuth := bytes.TrimSpace(acc.Auth)
	if len(rawAuth) == 0 {
		return nil, nil, nil, errors.New("缺少 Gemini CLI 凭证")
	}
	// Official @google/gemini-cli looks for config & auth under $GEMINI_CLI_HOME/.gemini/.
	geminiDir := filepath.Join(profileDir, ".gemini")
	if err := os.MkdirAll(geminiDir, 0o700); err != nil {
		return nil, nil, nil, err
	}
	symlinkHostItems(m.geminiHomeFn(), geminiDir, "settings.json", "GEMINI.md", "skills", "extensions", "mcp.json")

	credPath := filepath.Join(geminiDir, "oauth_creds.json")
	if err := writeProfileAuth(m, profileDir, credPath, append(rawAuth, '\n')); err != nil {
		return nil, nil, nil, err
	}
	if acc.Email != "" {
		if out, err := json.MarshalIndent(map[string]any{"active": acc.Email, "old": []string{}}, "", "  "); err == nil {
			_ = writeFileAtomic(filepath.Join(geminiDir, "google_accounts.json"), append(out, '\n'), 0o600)
		}
	}

	origAuth := cloneRaw(rawAuth)
	syncBack := func(_ context.Context) (json.RawMessage, json.RawMessage, bool) {
		latest, ok := readFileTrimmed(credPath)
		if !ok || rawEqual(latest, origAuth) {
			return nil, nil, false
		}
		return latest, nil, true
	}

	return map[string]string{"GEMINI_CLI_HOME": profileDir},
		[]string{"GEMINI_API_KEY", "GOOGLE_API_KEY"},
		syncBack,
		nil
}

// --- 8. DeepSeek DSH (`deepseek`) ---

func (deepseekDriver) PrepareRuntime(_ context.Context, m *Manager, acc Account, profileDir string) (
	map[string]string, []string, func(context.Context) (json.RawMessage, json.RawMessage, bool), error,
) {
	var stored dshStoredAuth
	if err := json.Unmarshal(acc.Auth, &stored); err != nil {
		return nil, nil, nil, errors.New("无效的 DeepSeek 凭证")
	}
	// API Key accounts inject DEEPSEEK_API_KEY directly with zero filesystem overhead.
	if strings.TrimSpace(stored.APIKey) != "" && strings.TrimSpace(stored.YAML) == "" {
		return map[string]string{"DEEPSEEK_API_KEY": strings.TrimSpace(stored.APIKey)}, nil, nil, nil
	}
	if strings.TrimSpace(stored.YAML) == "" {
		return nil, nil, nil, errors.New("缺少 DeepSeek 凭证内容")
	}
	if err := os.MkdirAll(profileDir, 0o700); err != nil {
		return nil, nil, nil, err
	}
	symlinkHostItems(m.dshHomeFn(), profileDir, "profiles", "settings.yaml", ".env", "config.yaml", "skills", "prompts", "AGENTS.md")

	credPath := filepath.Join(profileDir, ".credentials.yaml")
	if err := writeProfileAuth(m, profileDir, credPath, []byte(stored.YAML)); err != nil {
		return nil, nil, nil, err
	}

	origYAML := strings.TrimSpace(stored.YAML)
	syncBack := func(_ context.Context) (json.RawMessage, json.RawMessage, bool) {
		raw, ok := readFileTrimmed(credPath)
		if !ok || string(raw) == origYAML {
			return nil, nil, false
		}
		updated, err := json.Marshal(dshStoredAuth{YAML: string(raw) + "\n"})
		if err != nil {
			return nil, nil, false
		}
		return updated, nil, true
	}

	return map[string]string{"DSH_HOME": profileDir},
		[]string{"DEEPSEEK_API_KEY"},
		syncBack,
		nil
}

// --- 9. OpenCode (`opencode`) ---

func (opencodeDriver) PrepareRuntime(_ context.Context, m *Manager, acc Account, profileDir string) (
	map[string]string, []string, func(context.Context) (json.RawMessage, json.RawMessage, bool), error,
) {
	rawAuth := bytes.TrimSpace(acc.Auth)
	if len(rawAuth) == 0 {
		return nil, nil, nil, errors.New("缺少 OpenCode auth.json")
	}
	ocDir := filepath.Join(profileDir, "opencode")
	if err := os.MkdirAll(ocDir, 0o700); err != nil {
		return nil, nil, nil, err
	}
	authPath := filepath.Join(ocDir, "auth.json")
	if err := writeProfileAuth(m, profileDir, authPath, append(rawAuth, '\n')); err != nil {
		return nil, nil, nil, err
	}

	origAuth := cloneRaw(rawAuth)
	syncBack := func(_ context.Context) (json.RawMessage, json.RawMessage, bool) {
		latest, ok := readFileTrimmed(authPath)
		if !ok || rawEqual(latest, origAuth) {
			return nil, nil, false
		}
		return latest, nil, true
	}

	return map[string]string{"XDG_DATA_HOME": profileDir}, nil, syncBack, nil
}

// --- 10. Pi (`pi`) ---

func (piDriver) PrepareRuntime(_ context.Context, m *Manager, acc Account, profileDir string) (
	map[string]string, []string, func(context.Context) (json.RawMessage, json.RawMessage, bool), error,
) {
	rawAuth := bytes.TrimSpace(acc.Auth)
	if len(rawAuth) == 0 {
		return nil, nil, nil, errors.New("缺少 Pi auth.json")
	}
	if err := os.MkdirAll(profileDir, 0o700); err != nil {
		return nil, nil, nil, err
	}
	symlinkHostItems(m.piAgentDirFn(), profileDir, "settings.json", "models.json", "mcp.json", "extensions", "skills", "AGENTS.md", "AGENTS.override.md", "CLAUDE.md", "prompts")

	authPath := filepath.Join(profileDir, "auth.json")
	if err := writeProfileAuth(m, profileDir, authPath, append(rawAuth, '\n')); err != nil {
		return nil, nil, nil, err
	}

	origAuth := cloneRaw(rawAuth)
	syncBack := func(_ context.Context) (json.RawMessage, json.RawMessage, bool) {
		latest, ok := readFileTrimmed(authPath)
		if !ok || rawEqual(latest, origAuth) {
			return nil, nil, false
		}
		return latest, nil, true
	}

	return map[string]string{"PI_CODING_AGENT_DIR": profileDir}, nil, syncBack, nil
}
