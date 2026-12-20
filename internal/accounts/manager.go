package accounts

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"slices"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/applog"
	"github.com/meow-club/clowder-ai-air/internal/procutil"
	clowderruntime "github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/usage"
)

// Manager owns the single-holder multi-account credential vault (<dataDir>/accounts.json),
// live host synchronization, atomic switching, Magpie import, per-account quota probing,
// and optional auto-switch across every built-in CLI registered in runtime.BuiltinSpecs().
type Manager struct {
	vaultPath           string
	probeInFlight       map[string]*quotaFlight
	quotaObserver       func(context.Context, []AccountView)
	directQuotaObserver func(usage.QuotaCard)
	goKeyFlights        map[string]*goKeyFlight

	mu                  sync.Mutex
	quotas              map[string]AccountQuota
	providerProbes      map[string]APIProviderKeyProbe
	profileMu           sync.Mutex
	profileActiveCount  map[string]int
	profileLocks        map[string]*sync.Mutex
	onSwitchFns         []func(adapter string)
	liveSyncTTL         time.Duration
	capsCacheTTL        time.Duration
	liveSyncedAt        time.Time
	liveSyncSpecSig     string
	cachedLiveIDs       map[string]string
	cachedDismissedLive map[string]int
	lastDismissedLive   map[string]int
	lastLiveFoundIDs    map[string]map[string]bool
	capsCachedAt        time.Time
	capsCacheSpecSig    string
	capsCache           []AdapterCapability

	drivers      map[string]AccountDriver
	adapterOrder map[string]int

	httpClient           *http.Client
	codexBaseURL         string
	codexTokenURL        string
	claudeBaseURL        string
	claudeTokenURL       string
	kimiBaseURL          string
	moonshotBaseURL      string
	deepseekBaseURL      string
	devinServerURL       string
	grokBaseURL          string
	geminiBaseURL        string
	googleAIUltraBaseURL string
	agyCodeAssistBaseURL string
	codexHomeFn          func() string
	claudeDirFn          func() string
	claudeProfilePathFn  func() string
	agyTokenPathFn       func() string
	grokHomeFn           func() string
	devinCredPathFn      func() string
	kimiHomeFn           func() string
	geminiHomeFn         func() string
	dshHomeFn            func() string
	opencodeDBPathFn     func() string
	onProviderChange     func(string)
	opencodeAuthPathFn   func() string
	piAgentDirFn         func() string
	magpieLoginsPathFn   func() string
	allowKeychain        bool
	devinLiveSwapForTest bool
	keyringReadFn        func(ctx context.Context, service, account string) ([]byte, bool)
	keyringWriteFn       func(ctx context.Context, service, account string, raw []byte) error
	runCmdFn             func(ctx context.Context, dir string, env []string, name string, args ...string) ([]byte, []byte, error)
}

// DefaultVaultPathForDB returns <dir-of-db>/accounts.json.
func DefaultVaultPathForDB(dbPath string) string {
	if strings.TrimSpace(dbPath) == "" || dbPath == ":memory:" {
		return filepath.Join(os.TempDir(), "clowder-accounts-memory.json")
	}
	abs, err := filepath.Abs(dbPath)
	if err != nil {
		abs = dbPath
	}
	return filepath.Join(filepath.Dir(abs), "accounts.json")
}

func defaultMagpieLoginsPath() string {
	home, err := os.UserHomeDir()
	if err != nil || home == "" {
		return ""
	}
	return filepath.Join(home, ".config", "magpie", "logins.json")
}

func runCmdDefault(ctx context.Context, dir string, env []string, name string, args ...string) ([]byte, []byte, error) {
	cmd := exec.CommandContext(ctx, name, args...)
	procutil.HideWindow(cmd)
	if dir != "" {
		cmd.Dir = dir
	}
	if env != nil {
		cmd.Env = env
	}
	var stdout, stderr bytes.Buffer
	cmd.Stdout = &stdout
	cmd.Stderr = &stderr
	err := cmd.Run()
	return stdout.Bytes(), stderr.Bytes(), err
}

func NewManager(vaultPath string) *Manager {
	drivers := map[string]AccountDriver{}
	for _, d := range BuiltinDrivers() {
		drivers[d.ID()] = d
	}
	order := map[string]int{}
	for idx, sp := range clowderruntime.BuiltinSpecs() {
		order[sp.ID] = idx
	}

	m := &Manager{
		vaultPath:            vaultPath,
		quotas:               map[string]AccountQuota{},
		providerProbes:       map[string]APIProviderKeyProbe{},
		liveSyncTTL:          8 * time.Second,
		capsCacheTTL:         15 * time.Second,
		drivers:              drivers,
		adapterOrder:         order,
		httpClient:           usage.NewQuotaHTTPClient(),
		codexBaseURL:         defaultCodexBaseURL,
		claudeBaseURL:        defaultClaudeBaseURL,
		kimiBaseURL:          defaultKimiBaseURL,
		deepseekBaseURL:      "https://api.deepseek.com",
		grokBaseURL:          clowderruntime.DefaultGrokBaseURL,
		geminiBaseURL:        "https://cloudcode-pa.googleapis.com",
		googleAIUltraBaseURL: clowderruntime.DefaultGoogleAIUltraBaseURL,
		codexHomeFn:          defaultCodexHome,
		claudeDirFn:          defaultClaudeDir,
		agyTokenPathFn:       defaultAgyTokenPath,
		grokHomeFn:           defaultGrokHome,
		devinCredPathFn:      defaultDevinCredPath,
		kimiHomeFn:           defaultKimiHome,
		geminiHomeFn:         defaultGeminiHome,
		dshHomeFn:            defaultDSHHome,
		opencodeAuthPathFn:   defaultOpenCodeAuthPath,
		piAgentDirFn:         defaultPiAgentDir,
		magpieLoginsPathFn:   defaultMagpieLoginsPath,
		allowKeychain:        flag.Lookup("test.v") == nil,
		runCmdFn:             runCmdDefault,
	}
	m.claudeProfilePathFn = func() string {
		return defaultClaudeProfilePath(m.claudeDirFn())
	}
	return m
}

// Driver returns the registered AccountDriver for an adapter ID (built-in or plugin).
func (m *Manager) Driver(adapter string) (AccountDriver, bool) {
	id := strings.ToLower(strings.TrimSpace(adapter))
	if d, ok := m.drivers[id]; ok {
		return d, true
	}
	return lookupPluginDriver(id)
}

func (m *Manager) adapterOrderIndex(adapter string) (int, bool) {
	id := strings.ToLower(strings.TrimSpace(adapter))
	if idx, ok := m.adapterOrder[id]; ok {
		return idx, true
	}
	for idx, sp := range clowderruntime.AllSpecs() {
		if sp.ID == id {
			return idx, true
		}
	}
	return 999, false
}

func specSignature(specs []clowderruntime.AdapterSpec) string {
	var b strings.Builder
	for i, sp := range specs {
		if i > 0 {
			b.WriteByte(',')
		}
		b.WriteString(sp.ID)
	}
	return b.String()
}

func (m *Manager) invalidateLiveCacheLocked() {
	m.liveSyncedAt = time.Time{}
	m.liveSyncSpecSig = ""
	// Keep the last identity for read-only event snapshots. liveSyncedAt invalidates List.
	m.cachedDismissedLive = nil
}

// InvalidateCache clears the short-TTL live host sync and CLI capability caches
// so the next List() or Capabilities() call probes the host immediately.
func (m *Manager) InvalidateCache() {
	if m == nil {
		return
	}
	m.mu.Lock()
	m.invalidateLiveCacheLocked()
	m.capsCachedAt = time.Time{}
	m.capsCacheSpecSig = ""
	m.capsCache = nil
	m.mu.Unlock()
}

// Capabilities returns the ordered capability catalog for EVERY CLI in runtime.AllSpecs() (built-in + plugin).
func (m *Manager) Capabilities() []AdapterCapability {
	specs := clowderruntime.AllSpecs()
	sig := specSignature(specs)

	m.mu.Lock()
	if m.capsCacheTTL > 0 && !m.capsCachedAt.IsZero() && time.Since(m.capsCachedAt) < m.capsCacheTTL && m.capsCacheSpecSig == sig && len(m.capsCache) == len(specs) {
		out := make([]AdapterCapability, len(m.capsCache))
		copy(out, m.capsCache)
		m.mu.Unlock()
		return out
	}
	m.mu.Unlock()

	out := make([]AdapterCapability, 0, len(specs))
	for _, sp := range specs {
		inst := isHarnessInstalled(sp)
		if d, ok := m.Driver(sp.ID); ok {
			out = append(out, d.Capability(sp, inst))
		} else {
			out = append(out, AdapterCapability{
				ID:                sp.ID,
				Label:             sp.Label,
				Installed:         inst,
				Supported:         false,
				UnsupportedReason: "尚未注册该 CLI 的多账号驱动",
			})
		}
	}

	m.mu.Lock()
	if m.capsCacheTTL > 0 {
		cached := make([]AdapterCapability, len(out))
		copy(cached, out)
		m.capsCache = cached
		m.capsCacheSpecSig = sig
		m.capsCachedAt = time.Now()
	}
	m.mu.Unlock()
	return out
}

// OnSwitch registers a callback fired whenever an adapter switches active account.
func (m *Manager) OnSwitch(fn func(adapter string)) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if fn != nil {
		m.onSwitchFns = append(m.onSwitchFns, fn)
	}
}

func (m *Manager) notifySwitch(adapter string) {
	m.mu.Lock()
	fns := append([]func(string){}, m.onSwitchFns...)
	m.mu.Unlock()
	for _, fn := range fns {
		fn(adapter)
	}
}

func (m *Manager) readVaultLocked() VaultFile {
	v := VaultFile{
		Version:    1,
		AutoSwitch: map[string]bool{},
		Accounts:   []Account{},
	}
	for _, sp := range clowderruntime.AllSpecs() {
		v.AutoSwitch[sp.ID] = false
	}
	raw, err := os.ReadFile(m.vaultPath)
	if err != nil || len(bytes.TrimSpace(raw)) == 0 {
		return v
	}
	if err := json.Unmarshal(raw, &v); err != nil {
		v = VaultFile{Version: 1, AutoSwitch: map[string]bool{}, Accounts: []Account{}}
	}
	if v.Version == 0 {
		v.Version = 1
	}
	if v.AutoSwitch == nil {
		v.AutoSwitch = map[string]bool{}
	}
	for _, sp := range clowderruntime.AllSpecs() {
		if _, ok := v.AutoSwitch[sp.ID]; !ok {
			v.AutoSwitch[sp.ID] = false
		}
	}
	for _, a := range v.Accounts {
		if a.LastQuota != nil {
			if _, exists := m.quotas[a.ID]; !exists {
				qCopy := *a.LastQuota
				qCopy.UpdatedAuth = nil
				m.quotas[a.ID] = qCopy
			}
		}
	}
	return v
}

func (m *Manager) writeVaultLocked(v VaultFile) error {
	m.invalidateLiveCacheLocked()
	if m.vaultPath == "" {
		return nil
	}
	if err := os.MkdirAll(filepath.Dir(m.vaultPath), 0o700); err != nil {
		return err
	}
	out, err := json.MarshalIndent(v, "", "  ")
	if err != nil {
		return err
	}
	out = append(out, '\n')
	return writeFileAtomic(m.vaultPath, out, 0o600)
}

func stableAccountID(adapter, user string) string {
	sum := sha256.Sum256([]byte(strings.ToLower(strings.TrimSpace(adapter)) + ":" + strings.ToLower(strings.TrimSpace(user))))
	return adapter + "-" + hex.EncodeToString(sum[:6])
}

func timePtrEqual(a, b *time.Time) bool {
	if a == nil && b == nil {
		return true
	}
	if a == nil || b == nil {
		return false
	}
	return a.Equal(*b)
}

func jsonRawEqual(a, b json.RawMessage) bool {
	ta := bytes.TrimSpace(a)
	tb := bytes.TrimSpace(b)
	if len(ta) == 0 && len(tb) == 0 {
		return true
	}
	if bytes.Equal(ta, tb) {
		return true
	}
	var ca, cb bytes.Buffer
	if json.Compact(&ca, ta) == nil && json.Compact(&cb, tb) == nil {
		return bytes.Equal(ca.Bytes(), cb.Bytes())
	}
	return false
}

func accountsSemanticallyEqual(a, b Account) bool {
	return a.ID == b.ID &&
		a.Adapter == b.Adapter &&
		a.User == b.User &&
		a.Email == b.Email &&
		a.Alias == b.Alias &&
		a.Plan == b.Plan &&
		a.Source == b.Source &&
		a.AuthKind == b.AuthKind &&
		a.InPool == b.InPool &&
		a.Lapsed == b.Lapsed &&
		timePtrEqual(a.Until, b.Until) &&
		jsonRawEqual(a.Auth, b.Auth) &&
		jsonRawEqual(a.Profile, b.Profile)
}

// upsertAccount merges incoming into list. It reports whether the entry mutated and whether
// valid credentials were newly added, rotated, or recovered from a lapsed state.
func upsertAccount(list []Account, incoming Account) ([]Account, Account, bool, bool) {
	now := time.Now().UTC()
	if incoming.ID == "" {
		incoming.ID = stableAccountID(incoming.Adapter, incoming.User)
	}
	if incoming.SeenAt.IsZero() {
		incoming.SeenAt = now
	}
	incoming.UpdatedAt = now
	if incoming.AuthKind == "" {
		incoming.AuthKind = AuthKindOAuth
	}

	for i := range list {
		if list[i].Adapter == incoming.Adapter &&
			(list[i].ID == incoming.ID || strings.EqualFold(list[i].User, incoming.User)) {
			existing := list[i]
			if existing.Alias != "" && (incoming.Alias == "" || incoming.Source == "live") {
				incoming.Alias = existing.Alias
			}
			incoming.ID = existing.ID
			incoming.InPool = existing.InPool
			if incoming.Plan == "" {
				incoming.Plan = existing.Plan
			}
			if incoming.Until == nil {
				incoming.Until = existing.Until
			}
			if incoming.Source == "live" && existing.Source != "" && existing.Source != "live" {
				incoming.Source = existing.Source
			}
			if len(incoming.Auth) == 0 {
				incoming.Auth = existing.Auth
			}
			if len(incoming.Profile) == 0 {
				incoming.Profile = existing.Profile
			}
			if incoming.Email == "" && existing.Email != "" {
				incoming.Email = existing.Email
			}
			if incoming.LastQuota == nil && existing.LastQuota != nil {
				incoming.LastQuota = existing.LastQuota
			}
			// Preserve existing Lapsed status when re-reading identical unchanged host credentials,
			// so expired live credentials are not silently wiped back to healthy on the next sync.
			authUnchanged := jsonRawEqual(existing.Auth, incoming.Auth)
			if authUnchanged && strings.TrimSpace(incoming.Lapsed) == "" && strings.TrimSpace(existing.Lapsed) != "" {
				incoming.Lapsed = existing.Lapsed
			}
			if accountsSemanticallyEqual(existing, incoming) {
				return list, existing, false, false
			}
			validAuth := len(bytes.TrimSpace(incoming.Auth)) > 0 && strings.TrimSpace(incoming.Lapsed) == ""
			credentialChanged := validAuth &&
				(!authUnchanged || strings.TrimSpace(existing.Lapsed) != "")
			list[i] = incoming
			return list, list[i], true, credentialChanged
		}
	}
	list = append(list, incoming)
	return list, incoming, true, len(bytes.TrimSpace(incoming.Auth)) > 0
}

func (m *Manager) notifySwitchAdapters(adapters []string) {
	for _, adapter := range adapters {
		m.notifySwitch(adapter)
	}
}

// syncLiveLocked discovers the host CLI's currently signed-in accounts across EVERY registered driver.
// It returns adapters whose live credentials were newly added or actually changed (deduped);
// callers must release m.mu before invoking m.notifySwitchAdapters on that list.
func (m *Manager) syncLiveLocked(ctx context.Context, v *VaultFile) (liveIDs map[string]string, changedAdapters []string, changed bool) {
	liveIDs = map[string]string{}
	if len(v.Accounts) > 0 {
		filtered := v.Accounts[:0]
		for _, a := range v.Accounts {
			if isStaleDSHYAMLAccount(a) || isStalePiOAuthProfile(a) {
				changed = true
				continue
			}
			filtered = append(filtered, a)
		}
		v.Accounts = filtered
	}
	specs := clowderruntime.AllSpecs()
	type liveProbeResult struct {
		adapter  string
		found    []Account
		activeID string
	}
	results := make([]liveProbeResult, len(specs))
	var wg sync.WaitGroup
	for i, sp := range specs {
		drv, ok := m.Driver(sp.ID)
		if !ok {
			continue
		}
		wg.Add(1)
		go func(idx int, adapter string, d AccountDriver) {
			defer wg.Done()
			found, activeID := d.ReadLive(ctx, m)
			results[idx] = liveProbeResult{
				adapter:  adapter,
				found:    found,
				activeID: activeID,
			}
		}(i, sp.ID, drv)
	}
	wg.Wait()

	dismissedCounts := map[string]int{}
	foundByAdapter := map[string]map[string]bool{}
	for _, res := range results {
		foundIDs := make(map[string]bool, len(res.found))
		for _, inc := range res.found {
			id := inc.ID
			if id == "" {
				id = stableAccountID(inc.Adapter, inc.User)
			}
			foundIDs[id] = true
		}
		foundByAdapter[res.adapter] = foundIDs

		// Auto-clean stale dismissals once the host signs out or switches to a different account.
		if len(v.DismissedLive) > 0 && res.adapter != "" {
			for id, dismissedAdp := range v.DismissedLive {
				if dismissedAdp == res.adapter && !foundIDs[id] {
					delete(v.DismissedLive, id)
					changed = true
				}
			}
		}

		notify := false
		for _, inc := range res.found {
			incID := inc.ID
			if incID == "" {
				incID = stableAccountID(inc.Adapter, inc.User)
			}
			if _, dismissed := v.DismissedLive[incID]; dismissed && findAccountIndex(v.Accounts, incID, inc.Adapter) < 0 {
				dismissedCounts[res.adapter]++
				continue
			}
			var saved Account
			var mutated, credentialChanged bool
			v.Accounts, saved, mutated, credentialChanged = upsertAccount(v.Accounts, inc)
			if res.activeID != "" && (inc.ID == res.activeID || saved.ID == res.activeID) {
				liveIDs[res.adapter] = saved.ID
			}
			if mutated {
				changed = true
				if credentialChanged {
					notify = true
				}
			}
		}
		if notify {
			changedAdapters = append(changedAdapters, res.adapter)
		}
	}
	m.lastDismissedLive = dismissedCounts
	m.lastLiveFoundIDs = foundByAdapter
	m.cachedLiveIDs = liveIDs
	return liveIDs, changedAdapters, changed
}

// AgentAccountReadiness summarizes whether an agent's bound or default vault credentials
// are explicitly known to be valid or invalid (without issuing any network probes).
type AgentAccountReadiness struct {
	ExplicitlyInvalid bool
	ExplicitlyValid   bool
	Reason            string
}

// CheckAgentAccountReadiness evaluates vault-backed credentials for an agent.
//   - When accountID is set, readiness follows that exact bound native account or provider key.
//   - When accountID is empty, it reports ExplicitlyInvalid only if all known accounts for the
//     adapter are explicitly lapsed and no valid synced API provider covers it.
func (m *Manager) CheckAgentAccountReadiness(adapter, accountID string) AgentAccountReadiness {
	if m == nil {
		return AgentAccountReadiness{}
	}
	adapter = strings.ToLower(strings.TrimSpace(adapter))
	accountID = strings.TrimSpace(accountID)
	if adapter == "" {
		return AgentAccountReadiness{}
	}

	m.mu.Lock()
	v := m.readVaultLocked()
	probes := m.copyProviderProbesLocked()
	m.mu.Unlock()

	if accountID != "" {
		if provID, keyID, ok := parseProviderBindingID(accountID); ok {
			for _, p := range v.Providers {
				if p.ID != provID {
					continue
				}
				for _, k := range p.Keys {
					if k.ID != keyID {
						continue
					}
					if strings.TrimSpace(k.APIKey) == "" {
						return AgentAccountReadiness{ExplicitlyInvalid: true, Reason: "绑定的 API 密钥为空"}
					}
					if pr, hasProbe := probes[providerKeyProbeCacheKey(p.ID, k.ID)]; hasProbe && pr.Invalid {
						reason := strings.TrimSpace(pr.Error)
						if reason == "" {
							reason = "绑定的 API 密钥无效"
						}
						return AgentAccountReadiness{ExplicitlyInvalid: true, Reason: reason}
					}
					return AgentAccountReadiness{ExplicitlyValid: true}
				}
			}
			return AgentAccountReadiness{ExplicitlyInvalid: true, Reason: "绑定的 API 密钥已移除"}
		}
		for _, acc := range v.Accounts {
			if acc.ID != accountID {
				continue
			}
			if isStaleDSHYAMLAccount(acc) {
				return AgentAccountReadiness{ExplicitlyInvalid: true, Reason: "未配置 DEEPSEEK_API_KEY"}
			}
			if reason := strings.TrimSpace(acc.Lapsed); reason != "" {
				return AgentAccountReadiness{ExplicitlyInvalid: true, Reason: "绑定账号凭证已失效"}
			}
			return AgentAccountReadiness{ExplicitlyValid: true}
		}
		return AgentAccountReadiness{ExplicitlyInvalid: true, Reason: "绑定的账号已移除"}
	}

	// Default (unbound) agent: check whether any valid synced API provider exists for this BYOK adapter.
	hasValidSyncedProvider := false
	for _, p := range v.Providers {
		if !p.Targets[adapter] {
			continue
		}
		for _, k := range p.Keys {
			if strings.TrimSpace(k.APIKey) == "" {
				continue
			}
			if pr, hasProbe := probes[providerKeyProbeCacheKey(p.ID, k.ID)]; hasProbe && pr.Invalid {
				continue
			}
			hasValidSyncedProvider = true
			break
		}
		if hasValidSyncedProvider {
			break
		}
	}

	totalAccounts := 0
	lapsedCount := 0
	for _, acc := range v.Accounts {
		if acc.Adapter != adapter || isStaleDSHYAMLAccount(acc) {
			continue
		}
		totalAccounts++
		if strings.TrimSpace(acc.Lapsed) != "" {
			lapsedCount++
		}
	}
	if totalAccounts > 0 && lapsedCount == totalAccounts && !hasValidSyncedProvider {
		return AgentAccountReadiness{ExplicitlyInvalid: true, Reason: "账号凭证已失效"}
	}
	return AgentAccountReadiness{}
}

// List returns the secret-free snapshot, reusing the short-TTL live host discovery cache when fresh.
func (m *Manager) List(ctx context.Context) ListSnapshot {
	return m.list(ctx, false, false)
}

// ListFresh bypasses the short-TTL live host discovery and capability caches and rescans the host.
func (m *Manager) ListFresh(ctx context.Context) ListSnapshot {
	m.InvalidateCache()
	return m.list(ctx, true, false)
}

func (m *Manager) Snapshot() ListSnapshot { return m.list(context.Background(), false, true) }

func (m *Manager) list(ctx context.Context, forceRefresh, snapshot bool) ListSnapshot {
	specs := clowderruntime.AllSpecs()
	sig := specSignature(specs)

	m.mu.Lock()
	v := m.readVaultLocked()
	var liveIDs map[string]string
	var dismissedLive map[string]int
	var changedAdapters []string
	useCached := !forceRefresh &&
		m.liveSyncTTL > 0 &&
		!m.liveSyncedAt.IsZero() &&
		time.Since(m.liveSyncedAt) < m.liveSyncTTL &&
		m.liveSyncSpecSig == sig &&
		m.cachedLiveIDs != nil
	if (snapshot && m.cachedLiveIDs != nil) || useCached {
		liveIDs = make(map[string]string, len(m.cachedLiveIDs))
		for k, val := range m.cachedLiveIDs {
			liveIDs[k] = val
		}
		if len(m.cachedDismissedLive) > 0 {
			dismissedLive = make(map[string]int, len(m.cachedDismissedLive))
			for k, val := range m.cachedDismissedLive {
				dismissedLive[k] = val
			}
		}
	} else {
		var changed bool
		liveIDs, changedAdapters, changed = m.syncLiveLocked(ctx, &v)
		if len(m.lastDismissedLive) > 0 {
			dismissedLive = make(map[string]int, len(m.lastDismissedLive))
			for k, val := range m.lastDismissedLive {
				dismissedLive[k] = val
			}
		}
		if m.seedProvidersFromHostLocked(&v) {
			changed = true
		}
		if changed {
			_ = m.writeVaultLocked(v)
		}
		if m.liveSyncTTL > 0 {
			cached := make(map[string]string, len(liveIDs))
			for k, val := range liveIDs {
				cached[k] = val
			}
			m.cachedLiveIDs = cached
			if len(dismissedLive) > 0 {
				dCached := make(map[string]int, len(dismissedLive))
				for k, val := range dismissedLive {
					dCached[k] = val
				}
				m.cachedDismissedLive = dCached
			} else {
				m.cachedDismissedLive = nil
			}
			m.liveSyncSpecSig = sig
			m.liveSyncedAt = time.Now()
		}
	}
	quotasCopy := make(map[string]AccountQuota, len(m.quotas))
	for k, q := range m.quotas {
		quotasCopy[k] = q
	}
	probesCopy := m.copyProviderProbesLocked()
	m.mu.Unlock()
	// Cold snapshots discover identity only. Switch hooks also schedule network probes.
	if !snapshot {
		m.notifySwitchAdapters(changedAdapters)
	}

	views := make([]AccountView, 0, len(v.Accounts))
	for _, a := range v.Accounts {
		av := toAccountView(a, liveIDs[a.Adapter] == a.ID, quotasCopy[a.ID])
		views = append(views, av)
	}
	sort.SliceStable(views, func(i, j int) bool {
		oi, _ := m.adapterOrderIndex(views[i].Adapter)
		oj, _ := m.adapterOrderIndex(views[j].Adapter)
		if oi != oj {
			return oi < oj
		}
		if views[i].Active != views[j].Active {
			return views[i].Active
		}
		if (views[i].Lapsed == "") != (views[j].Lapsed == "") {
			return views[i].Lapsed == ""
		}
		return strings.ToLower(views[i].Alias) < strings.ToLower(views[j].Alias)
	})

	providerViews := make([]APIProviderView, 0, len(v.Providers))
	for _, p := range v.Providers {
		providerViews = append(providerViews, m.toProviderView(p, probesCopy))
	}

	magpieAvail, magpieCount := m.inspectMagpieImportable(v.Accounts)
	autoCopy := map[string]bool{}
	for k, val := range v.AutoSwitch {
		autoCopy[k] = val
	}
	caps := m.Capabilities()
	return ListSnapshot{
		Adapters:          caps,
		Accounts:          views,
		Providers:         providerViews,
		ProviderPresets:   BuiltinProviderPresets(),
		ProviderTargets:   m.providerTargetsFromCaps(caps),
		AutoSwitch:        autoCopy,
		DismissedLive:     dismissedLive,
		MagpieAvailable:   magpieAvail,
		MagpieImportCount: magpieCount,
	}
}

func toAccountView(a Account, active bool, q AccountQuota) AccountView {
	var qPtr *AccountQuota
	if q.ReadAt != nil || len(q.Windows) > 0 || q.Error != "" {
		cp := q
		now := time.Now()
		cp.Windows = append([]QuotaWindow(nil), q.Windows...)
		for i, w := range q.Windows {
			if w.ResetsAt != nil && !w.ResetsAt.After(now) {
				cp.Windows[i].UsedPercent = 0
				cp.Windows[i].ResetsAt = nil
			}
		}
		qPtr = &cp
	}
	plan := a.Plan
	if plan == "" && q.Plan != "" {
		plan = q.Plan
	}
	until := a.Until
	if until == nil && q.Until != nil {
		until = q.Until
	}
	kind := a.AuthKind
	if kind == "" {
		kind = AuthKindOAuth
	}
	return AccountView{
		ID:        a.ID,
		Adapter:   a.Adapter,
		User:      a.User,
		Email:     a.Email,
		Alias:     a.DisplayAlias(),
		Plan:      plan,
		Until:     until,
		Source:    a.Source,
		AuthKind:  kind,
		Active:    active,
		InPool:    a.InPool,
		Lapsed:    a.Lapsed,
		SeenAt:    a.SeenAt,
		UpdatedAt: a.UpdatedAt,
		Quota:     qPtr,
	}
}

// ActiveAccount returns the currently active account view for an adapter (if any).
func (m *Manager) ActiveAccount(ctx context.Context, adapter string) (AccountView, bool) {
	snap := m.List(ctx)
	for _, a := range snap.Accounts {
		if a.Adapter == adapter && a.Active {
			return a, true
		}
	}
	return AccountView{}, false
}

// Switch atomically swaps the host CLI's credential to the target account (single-holder handoff):
// outgoing refreshed credentials are first saved back to the vault before writing target credentials.
func (m *Manager) Switch(ctx context.Context, idOrQuery string) (AccountView, error) {
	q := strings.TrimSpace(idOrQuery)
	if q == "" {
		return AccountView{}, errors.New("account id is required")
	}

	m.mu.Lock()
	v := m.readVaultLocked()
	liveIDs, changedAdapters, _ := m.syncLiveLocked(ctx, &v)

	idx := findAccountIndex(v.Accounts, q, "")
	if idx < 0 {
		m.mu.Unlock()
		return AccountView{}, fmt.Errorf("未找到账号 %q", idOrQuery)
	}
	target := v.Accounts[idx]
	drv, ok := m.Driver(target.Adapter)
	if !ok {
		m.mu.Unlock()
		return AccountView{}, fmt.Errorf("暂不支持切换 %s 账号", target.Adapter)
	}
	if target.Lapsed != "" {
		m.mu.Unlock()
		return AccountView{}, fmt.Errorf("账号「%s」登录已失效，请重新登录后再切换", target.DisplayAlias())
	}
	if len(bytes.TrimSpace(target.Auth)) == 0 {
		m.mu.Unlock()
		return AccountView{}, fmt.Errorf("账号「%s」缺少保存的凭证", target.DisplayAlias())
	}

	if liveIDs[target.Adapter] == target.ID {
		_ = m.writeVaultLocked(v)
		qSnap := m.quotas[target.ID]
		m.mu.Unlock()
		m.notifySwitchAdapters(changedAdapters)
		return toAccountView(target, true, qSnap), nil
	}

	// Save outgoing live credentials to disk first so nothing is lost on switch.
	if err := m.writeVaultLocked(v); err != nil {
		m.mu.Unlock()
		return AccountView{}, fmt.Errorf("保存当前凭证快照失败: %w", err)
	}

	if err := drv.WriteLive(ctx, m, target); err != nil {
		m.mu.Unlock()
		m.notifySwitchAdapters(changedAdapters)
		applog.Error("accounts", "switch.fail", "adapter", target.Adapter, "account", target.DisplayAlias(), "err", err)
		return AccountView{}, err
	}

	v.Accounts[idx].InPool = true
	v.Accounts[idx].SeenAt = time.Now().UTC()
	v.Accounts[idx].UpdatedAt = time.Now().UTC()
	delete(v.DismissedLive, target.ID)
	_ = m.writeVaultLocked(v)
	qSnap := m.quotas[target.ID]
	adapter := target.Adapter
	out := toAccountView(v.Accounts[idx], true, qSnap)
	m.mu.Unlock()

	if !slices.Contains(changedAdapters, adapter) {
		changedAdapters = append(changedAdapters, adapter)
	}
	m.notifySwitchAdapters(changedAdapters)
	applog.Info("accounts", "switch.ok", "adapter", adapter, "account", target.DisplayAlias())
	return out, nil
}

// SwitchByAdapter matches an account within a specific adapter by id, alias, email, or user.
func (m *Manager) SwitchByAdapter(ctx context.Context, adapter, query string) (AccountView, error) {
	m.mu.Lock()
	v := m.readVaultLocked()
	_, _, _ = m.syncLiveLocked(ctx, &v)
	idx := findAccountIndex(v.Accounts, query, strings.ToLower(strings.TrimSpace(adapter)))
	if idx < 0 {
		m.mu.Unlock()
		return AccountView{}, fmt.Errorf("未找到 %s 账号 %q", adapter, query)
	}
	id := v.Accounts[idx].ID
	m.mu.Unlock()
	return m.Switch(ctx, id)
}

func findAccountIndex(list []Account, query, adapterFilter string) int {
	q := strings.ToLower(strings.TrimSpace(query))
	for i, a := range list {
		if adapterFilter != "" && a.Adapter != adapterFilter {
			continue
		}
		if strings.ToLower(a.ID) == q {
			return i
		}
	}
	for i, a := range list {
		if adapterFilter != "" && a.Adapter != adapterFilter {
			continue
		}
		if strings.ToLower(a.User) == q || strings.ToLower(a.Email) == q || strings.ToLower(a.Alias) == q {
			return i
		}
	}
	return -1
}

// Update edits an account's custom alias and/or inPool status.
func (m *Manager) Update(ctx context.Context, id string, patch UpdatePatch) (AccountView, error) {
	m.mu.Lock()
	v := m.readVaultLocked()
	liveIDs, changedAdapters, _ := m.syncLiveLocked(ctx, &v)
	idx := findAccountIndex(v.Accounts, id, "")
	if idx < 0 {
		m.mu.Unlock()
		return AccountView{}, fmt.Errorf("未找到账号 %q", id)
	}
	if patch.Alias != nil {
		v.Accounts[idx].Alias = strings.TrimSpace(*patch.Alias)
	}
	if patch.InPool != nil {
		v.Accounts[idx].InPool = *patch.InPool
	}
	v.Accounts[idx].UpdatedAt = time.Now().UTC()
	if err := m.writeVaultLocked(v); err != nil {
		m.mu.Unlock()
		return AccountView{}, err
	}
	view := toAccountView(v.Accounts[idx], liveIDs[v.Accounts[idx].Adapter] == v.Accounts[idx].ID, m.quotas[v.Accounts[idx].ID])
	m.mu.Unlock()
	m.notifySwitchAdapters(changedAdapters)
	return view, nil
}

// Remove forgets an account from Clowder's vault without revoking remote subscriptions or
// mutating standalone host logins when no backup account exists. If the removed account is
// still present in the host's live credential store, it is recorded in DismissedLive so
// subsequent syncLiveLocked passes do not immediately ghost-reimport it.
func (m *Manager) Remove(ctx context.Context, id string) error {
	m.mu.Lock()
	v := m.readVaultLocked()
	liveIDs, _, _ := m.syncLiveLocked(ctx, &v)
	idx := findAccountIndex(v.Accounts, id, "")
	if idx < 0 {
		m.mu.Unlock()
		return fmt.Errorf("未找到账号 %q", id)
	}
	target := v.Accounts[idx]
	isActive := liveIDs[target.Adapter] == target.ID
	isLiveFound := m.lastLiveFoundIDs[target.Adapter][target.ID]

	var nextID string
	for _, a := range v.Accounts {
		if a.Adapter == target.Adapter && a.ID != target.ID && a.Lapsed == "" {
			nextID = a.ID
			break
		}
	}
	m.mu.Unlock()

	switchedBackup := false
	if isActive && nextID != "" {
		if _, err := m.Switch(ctx, nextID); err != nil {
			return fmt.Errorf("切换至备用账号失败: %w", err)
		}
		switchedBackup = true
	}

	m.mu.Lock()
	defer m.mu.Unlock()
	v = m.readVaultLocked()
	filtered := make([]Account, 0, len(v.Accounts))
	for _, a := range v.Accounts {
		if a.ID != target.ID {
			filtered = append(filtered, a)
		}
	}
	v.Accounts = filtered
	if !switchedBackup && (isActive || isLiveFound) {
		if v.DismissedLive == nil {
			v.DismissedLive = map[string]string{}
		}
		v.DismissedLive[target.ID] = target.Adapter
	}
	delete(m.quotas, target.ID)
	profileDir := m.accountProfileDir(target.Adapter, target.ID)
	if target.Adapter == AdapterClaude {
		m.deleteClaudeKeychainEntries(ctx, profileDir, true)
	}
	_ = os.RemoveAll(profileDir)
	return m.writeVaultLocked(v)
}

// RediscoverLive clears dismissed host-discovered accounts (for a single adapter or all adapters)
// and immediately rescans host live credentials into the vault.
func (m *Manager) RediscoverLive(ctx context.Context, adapter string) (ImportResult, error) {
	adp := strings.ToLower(strings.TrimSpace(adapter))
	if adp != "" {
		if _, ok := m.Driver(adp); !ok {
			return ImportResult{}, fmt.Errorf("不支持的适配器 %q", adapter)
		}
	}

	m.mu.Lock()
	v := m.readVaultLocked()
	existing := make(map[string]bool, len(v.Accounts))
	for _, a := range v.Accounts {
		existing[a.ID] = true
	}
	dismissedCleared := false
	if adp == "" {
		if len(v.DismissedLive) > 0 {
			v.DismissedLive = nil
			dismissedCleared = true
		}
	} else if len(v.DismissedLive) > 0 {
		for id, dismissedAdp := range v.DismissedLive {
			if dismissedAdp == adp {
				delete(v.DismissedLive, id)
				dismissedCleared = true
			}
		}
	}

	_, changedAdapters, changed := m.syncLiveLocked(ctx, &v)
	var res ImportResult
	for _, a := range v.Accounts {
		if existing[a.ID] {
			continue
		}
		if adp != "" && a.Adapter != adp {
			continue
		}
		res.Imported++
		res.Names = append(res.Names, a.DisplayAlias())
	}
	var writeErr error
	if changed || dismissedCleared || res.Imported > 0 {
		writeErr = m.writeVaultLocked(v)
	}
	m.mu.Unlock()
	if writeErr != nil {
		return res, writeErr
	}
	m.notifySwitchAdapters(changedAdapters)
	return res, nil
}

// SetAutoSwitch toggles automatic failover switching on quota exhaustion for any registered adapter.
func (m *Manager) SetAutoSwitch(adapter string, enabled bool) (map[string]bool, error) {
	adp := strings.ToLower(strings.TrimSpace(adapter))
	if _, ok := m.Driver(adp); !ok {
		return nil, fmt.Errorf("不支持的适配器 %q", adapter)
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	v := m.readVaultLocked()
	v.AutoSwitch[adp] = enabled
	if err := m.writeVaultLocked(v); err != nil {
		return nil, err
	}
	cp := map[string]bool{}
	for k, val := range v.AutoSwitch {
		cp[k] = val
	}
	return cp, nil
}

// PrepareIsolatedLoginDir delegates isolated temp login setup to the adapter's driver.
func (m *Manager) PrepareIsolatedLoginDir(adapter string) (dir string, extraEnv map[string]string, stripEnv []string, err error) {
	drv, ok := m.Driver(adapter)
	if !ok {
		return "", nil, nil, fmt.Errorf("暂不支持为 %s 添加多账号", adapter)
	}
	return drv.PrepareIsolatedLogin(m)
}

func (m *Manager) usesDevinLiveSwap() bool {
	return runtime.GOOS == "windows" || (m != nil && m.devinLiveSwapForTest)
}

// CleanupIsolatedLoginDir restores any backed-up live credential snapshot if an
// isolated login flow finishes without importing (e.g. cancelled or failed).
func (m *Manager) CleanupIsolatedLoginDir(adapter, dir string) error {
	if strings.TrimSpace(dir) != "" && strings.EqualFold(strings.TrimSpace(adapter), AdapterDevin) {
		return cleanupDevinLiveSwap(m, dir)
	}
	return nil
}

// ImportFromIsolatedDir reads newly authorized credentials from a temp login directory into the vault.
func (m *Manager) ImportFromIsolatedDir(ctx context.Context, adapter, dir, alias string) (AccountView, error) {
	drv, ok := m.Driver(adapter)
	if !ok {
		return AccountView{}, fmt.Errorf("不支持的适配器 %q", adapter)
	}
	inc, err := drv.ImportFromIsolatedDir(ctx, m, dir, alias)
	if err != nil {
		return AccountView{}, err
	}
	return m.saveImportedAccount(ctx, inc, alias)
}

// AddTokenAccount validates and stores a pasted token / API key / profile JSON for any supporting adapter.
func (m *Manager) AddTokenAccount(ctx context.Context, adapter, token, alias string) (AccountView, error) {
	drv, ok := m.Driver(adapter)
	if !ok {
		return AccountView{}, fmt.Errorf("不支持的适配器 %q", adapter)
	}
	inc, err := drv.AddToken(ctx, m, token, alias)
	if err != nil {
		return AccountView{}, err
	}
	return m.saveImportedAccount(ctx, inc, alias)
}

// AddClaudeSetupToken is a convenience alias for AddTokenAccount(ctx, AdapterClaude, token, alias).
func (m *Manager) AddClaudeSetupToken(ctx context.Context, token, alias string) (AccountView, error) {
	return m.AddTokenAccount(ctx, AdapterClaude, token, alias)
}

func (m *Manager) saveImportedAccount(ctx context.Context, inc Account, alias string) (AccountView, error) {
	alias = strings.TrimSpace(alias)
	m.mu.Lock()
	v := m.readVaultLocked()
	liveIDs, changedAdapters, _ := m.syncLiveLocked(ctx, &v)
	var saved Account
	v.Accounts, saved, _, _ = upsertAccount(v.Accounts, inc)
	delete(v.DismissedLive, saved.ID)
	if alias != "" {
		for i := range v.Accounts {
			if v.Accounts[i].ID == saved.ID {
				v.Accounts[i].Alias = alias
				saved = v.Accounts[i]
				break
			}
		}
	}
	err := m.writeVaultLocked(v)
	qSnap := m.quotas[saved.ID]
	m.mu.Unlock()
	if err != nil {
		return AccountView{}, err
	}
	m.notifySwitchAdapters(changedAdapters)
	return toAccountView(saved, liveIDs[saved.Adapter] == saved.ID, qSnap), nil
}

type magpieSavedLogin struct {
	ID      string          `json:"id"`
	Agent   string          `json:"agent"`
	User    string          `json:"user"`
	Plan    string          `json:"plan"`
	Seen    time.Time       `json:"seen"`
	On      bool            `json:"on"`
	Auth    json.RawMessage `json:"auth"`
	Profile json.RawMessage `json:"profile"`
	Lapsed  string          `json:"lapsed"`
	Hidden  string          `json:"hidden"`
}

func (m *Manager) matchMagpieEntry(e magpieSavedLogin) (Account, bool) {
	if e.Hidden != "" || len(bytes.TrimSpace(e.Auth)) == 0 || string(bytes.TrimSpace(e.Auth)) == "null" {
		return Account{}, false
	}
	for _, sp := range clowderruntime.AllSpecs() {
		drv, ok := m.Driver(sp.ID)
		if !ok {
			continue
		}
		if inc, matched := drv.ImportMagpieEntry(e); matched {
			return inc, true
		}
	}
	return Account{}, false
}

func (m *Manager) inspectMagpieImportable(existing []Account) (available bool, importable int) {
	p := m.magpieLoginsPathFn()
	if p == "" {
		return false, 0
	}
	raw, err := os.ReadFile(p)
	if err != nil || len(bytes.TrimSpace(raw)) == 0 {
		return false, 0
	}
	var entries []magpieSavedLogin
	if json.Unmarshal(raw, &entries) != nil {
		return false, 0
	}
	available = true
	for _, e := range entries {
		inc, matched := m.matchMagpieEntry(e)
		if !matched {
			continue
		}
		if findAccountIndex(existing, inc.User, inc.Adapter) < 0 {
			importable++
		}
	}
	return available, importable
}

// ImportFromMagpie imports all supported CLI accounts from ~/.config/magpie/logins.json.
func (m *Manager) ImportFromMagpie(ctx context.Context) (ImportResult, error) {
	p := m.magpieLoginsPathFn()
	if p == "" {
		return ImportResult{}, errors.New("未定位到 Magpie 登录文件")
	}
	raw, err := os.ReadFile(p)
	if err != nil {
		return ImportResult{}, fmt.Errorf("未找到 Magpie 登录文件 (%s)", p)
	}
	var entries []magpieSavedLogin
	if err := json.Unmarshal(raw, &entries); err != nil {
		return ImportResult{}, fmt.Errorf("解析 Magpie logins.json 失败: %w", err)
	}

	m.mu.Lock()
	v := m.readVaultLocked()
	_, changedAdapters, _ := m.syncLiveLocked(ctx, &v)

	var res ImportResult
	for _, e := range entries {
		inc, matched := m.matchMagpieEntry(e)
		if !matched {
			continue
		}
		if findAccountIndex(v.Accounts, inc.User, inc.Adapter) >= 0 {
			res.Skipped++
			continue
		}
		var saved Account
		v.Accounts, saved, _, _ = upsertAccount(v.Accounts, inc)
		delete(v.DismissedLive, saved.ID)
		res.Imported++
		res.Names = append(res.Names, saved.DisplayAlias())
	}

	var writeErr error
	if res.Imported > 0 {
		writeErr = m.writeVaultLocked(v)
	}
	m.mu.Unlock()
	if writeErr != nil {
		return res, writeErr
	}
	if res.Imported > 0 {
		m.notifySwitchAdapters(changedAdapters)
	}
	return res, nil
}

type quotaFlight struct {
	done chan struct{}
	view AccountView
	err  error
}
type quotaJob struct {
	*quotaFlight
	acc    Account
	active bool
	drv    AccountDriver
	q      AccountQuota
	lapsed bool
}

func (m *Manager) SetDirectQuotaObserver(fn func(usage.QuotaCard)) {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.directQuotaObserver = fn
}

func (m *Manager) SetQuotaObserver(fn func(context.Context, []AccountView)) {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.quotaObserver = fn
}

func (m *Manager) ProbeQuota(ctx context.Context, id string) (AccountView, error) {
	return m.ProbeQuotaWithOptions(ctx, id, true, 0)
}
func (m *Manager) ProbeQuotaWithOptions(ctx context.Context, id string, force bool, ttl time.Duration) (AccountView, error) {
	return m.probeAccounts(ctx, []string{id}, force, ttl)
}
func (m *Manager) ProbeBatch(ctx context.Context, ids []string, force bool, ttl time.Duration) {
	if len(ids) > 0 {
		m.probeAccounts(ctx, ids, force, ttl)
	}
}

// Reserve all targets before starting network I/O. Only the owner of each
// flight commits its result, so overlapping batches can wait without deadlock.
func (m *Manager) probeAccounts(ctx context.Context, ids []string, force bool, ttl time.Duration) (AccountView, error) {
	if err := ctx.Err(); err != nil {
		return AccountView{}, err
	}
	m.mu.Lock()
	v := m.readVaultLocked()
	live, adapters, changed := m.syncLiveLocked(ctx, &v)
	if changed {
		_ = m.writeVaultLocked(v)
	}
	if m.probeInFlight == nil {
		m.probeInFlight = make(map[string]*quotaFlight)
	}
	var jobs []*quotaJob
	var waits []*quotaFlight
	var view AccountView
	var err error
	for _, id := range ids {
		i := findAccountIndex(v.Accounts, id, "")
		if i < 0 {
			err = fmt.Errorf("未找到账号 %q", id)
			continue
		}
		acc := v.Accounts[i]
		if f := m.probeInFlight[acc.ID]; f != nil {
			waits = append(waits, f)
			continue
		}
		active := live[acc.Adapter] == acc.ID
		if q := m.quotas[acc.ID]; !force && q.ReadAt != nil && time.Since(*q.ReadAt) < ttl {
			view = toAccountView(acc, active, q)
			continue
		}
		drv, ok := m.Driver(acc.Adapter)
		if !ok {
			err = fmt.Errorf("暂不支持查询 %s 额度", acc.Adapter)
			continue
		}
		f := &quotaFlight{done: make(chan struct{})}
		m.probeInFlight[acc.ID] = f
		jobs = append(jobs, &quotaJob{quotaFlight: f, acc: acc, active: active, drv: drv})
	}
	m.mu.Unlock()
	m.notifySwitchAdapters(adapters)
	if len(jobs) > 0 {
		for _, j := range jobs {
			waits = append(waits, j.quotaFlight)
		}
		go m.runQuotaJobs(ctx, jobs)
	}
	for _, f := range waits {
		select {
		case <-ctx.Done():
			return AccountView{}, ctx.Err()
		case <-f.done:
			view, err = f.view, f.err
		}
	}
	return view, err
}

// Each caller can leave independently. A shared probe has its own deadline.
func (m *Manager) runQuotaJobs(parent context.Context, jobs []*quotaJob) {
	ctx, cancel := context.WithTimeout(context.WithoutCancel(parent), time.Minute)
	defer cancel()
	var wg sync.WaitGroup
	for _, j := range jobs {
		wg.Add(1)
		go func() { defer wg.Done(); j.q, j.lapsed = j.drv.ProbeQuota(ctx, m, j.acc, j.active, time.Now().UTC()) }()
	}
	wg.Wait()

	m.mu.Lock()
	if ctx.Err() != nil {
		for _, j := range jobs {
			j.err = ctx.Err()
			delete(m.probeInFlight, j.acc.ID)
			close(j.done)
		}
		m.mu.Unlock()
		return
	}
	v := m.readVaultLocked()
	for _, j := range jobs {
		i := findAccountIndex(v.Accounts, j.acc.ID, "")
		if i < 0 {
			j.err = fmt.Errorf("未找到账号 %q", j.acc.ID)
			continue
		}
		acc, q, markLapsed := j.acc, j.q, j.lapsed
		now := time.Now().UTC()
		updatedAuth := q.UpdatedAuth
		q.UpdatedAuth = nil
		if len(bytes.TrimSpace(updatedAuth)) > 0 {
			v.Accounts[i].Auth = updatedAuth
			v.Accounts[i].UpdatedAt = now
		}
		if em := strings.TrimSpace(q.Email); em != "" && strings.Contains(em, "@") {
			if strings.TrimSpace(v.Accounts[i].Email) == "" {
				v.Accounts[i].Email = em
			}
			if strings.HasPrefix(v.Accounts[i].User, v.Accounts[i].Adapter+"-") {
				v.Accounts[i].User = em
			}
		}
		if markLapsed {
			v.Accounts[i].Lapsed = q.Error
		} else if q.Error == "" {
			v.Accounts[i].Lapsed = ""
			if q.Plan != "" {
				v.Accounts[i].Plan = q.Plan
			}
			if q.Until != nil {
				v.Accounts[i].Until = q.Until
			}
		}
		if q.Error != "" && !markLapsed {
			if prev, had := m.quotas[acc.ID]; had && (len(prev.Windows) > 0 || prev.Balance != "") && len(q.Windows) == 0 {
				prev.Error = q.Error
				q = prev
			}
		}
		qPersist := q
		qPersist.UpdatedAuth = nil
		v.Accounts[i].LastQuota = &qPersist

		m.quotas[acc.ID] = q
		j.acc = v.Accounts[i]
		j.view = toAccountView(j.acc, j.active, q)
	}
	writeErr := m.writeVaultLocked(v)
	observe := m.quotaObserver
	for _, j := range jobs {
		if j.err == nil {
			j.err = writeErr
		}
		delete(m.probeInFlight, j.acc.ID)
	}
	m.mu.Unlock()
	var committed []AccountView
	for _, j := range jobs {
		if j.err != nil {
			continue
		}
		if len(j.q.UpdatedAuth) > 0 && j.active {
			if _, cur := j.drv.ReadLive(ctx, m); cur == j.acc.ID {
				_ = j.drv.WriteLive(ctx, m, j.acc)
			}
		}
		raw := j.view
		raw.Quota = j.acc.LastQuota
		committed = append(committed, raw)
	}
	if observe != nil && len(committed) > 0 {
		observe(parent, committed)
	}
	for _, j := range jobs {
		close(j.done)
	}
}

func (m *Manager) ProbeAll(ctx context.Context) ListSnapshot {
	snap := m.ListFresh(ctx)
	var ids []string
	for _, a := range snap.Accounts {
		if a.Lapsed == "" {
			ids = append(ids, a.ID)
		}
	}
	m.ProbeBatch(ctx, ids, true, 0)
	var wg sync.WaitGroup
	for _, p := range snap.Providers {
		for _, k := range p.Keys {
			if !k.Active {
				continue
			}
			wg.Add(1)
			go func(pid, kid string) {
				defer wg.Done()
				_, _ = m.probeProviderKey(ctx, pid, kid, true)
			}(p.ID, k.ID)
		}
	}
	wg.Wait()
	return m.List(ctx)
}

// MaybeAutoSwitch checks whether auto-switch is enabled for adapter and whether the active
// account's quota is exhausted (>= 100%). If so, atomically switches to the next in-pool account with headroom.
func (m *Manager) MaybeAutoSwitch(ctx context.Context, adapter string) (switchedTo *AccountView, switched bool) {
	return m.MaybeAutoSwitchForModel(ctx, adapter, "", false)
}

// MaybeAutoSwitchForModel behaves like MaybeAutoSwitch while optionally scoping exhaustion
// checks to the matching model group (e.g. Antigravity Gemini vs Claude/GPT) and allowing
// reactive mid-turn 429 failures (force=true) to bypass the 2-minute quota cache TTL.
func (m *Manager) MaybeAutoSwitchForModel(ctx context.Context, adapter, modelHint string, force bool) (switchedTo *AccountView, switched bool) {
	adp := strings.ToLower(strings.TrimSpace(adapter))
	if _, ok := m.Driver(adp); !ok {
		return nil, false
	}

	m.mu.Lock()
	v := m.readVaultLocked()
	if !v.AutoSwitch[adp] {
		m.mu.Unlock()
		return nil, false
	}
	liveIDs, _, _ := m.syncLiveLocked(ctx, &v)
	activeID := liveIDs[adp]
	if activeID == "" {
		m.mu.Unlock()
		return nil, false
	}
	activeQuota := m.quotas[activeID]
	m.mu.Unlock()

	now := time.Now().UTC()
	if !force {
		if activeQuota.ReadAt == nil || now.Sub(*activeQuota.ReadAt) > 2*time.Minute {
			if refreshed, err := m.ProbeQuotaWithOptions(ctx, activeID, false, 2*time.Minute); err == nil && refreshed.Quota != nil {
				activeQuota = *refreshed.Quota
			}
		}
		if !isQuotaExhaustedForModel(activeQuota, now, modelHint) {
			return nil, false
		}
	} else {
		_, _ = m.ProbeQuota(ctx, activeID)
	}

	snap := m.List(ctx)
	for _, cand := range snap.Accounts {
		if cand.Adapter != adp || cand.ID == activeID || !cand.InPool || cand.Lapsed != "" {
			continue
		}
		q := cand.Quota
		if force || q == nil || q.ReadAt == nil || now.Sub(*q.ReadAt) > 3*time.Minute {
			if probed, err := m.ProbeQuota(ctx, cand.ID); err == nil {
				q = probed.Quota
			}
		}
		if q != nil && !isQuotaExhaustedForModel(*q, now, modelHint) && q.Error == "" {
			if target, err := m.Switch(ctx, cand.ID); err == nil {
				applog.Warn("accounts", "autoswitch.ok", "adapter", adp, "from", applog.ShortID(activeID), "to", target.Alias)
				return &target, true
			}
		}
	}
	return nil, false
}

func isQuotaExhausted(q AccountQuota, now time.Time) bool {
	return isQuotaExhaustedForModel(q, now, "")
}

func isQuotaExhaustedForModel(q AccountQuota, now time.Time, modelHint string) bool {
	if q.Held {
		return true
	}
	if len(q.Windows) == 0 {
		return false
	}
	hint := strings.ToLower(strings.TrimSpace(modelHint))
	matchedAnyGroup := false
	if hint != "" {
		for _, w := range q.Windows {
			if quotaWindowMatchesModelGroup(w.Group, hint) {
				matchedAnyGroup = true
				break
			}
		}
	}
	for _, w := range q.Windows {
		if matchedAnyGroup && !quotaWindowMatchesModelGroup(w.Group, hint) {
			continue
		}
		if w.Display != "" && w.UsedPercent == 0 {
			continue
		}
		if w.ResetsAt != nil && !w.ResetsAt.After(now) {
			continue
		}
		if w.UsedPercent >= 99.5 {
			return true
		}
	}
	return false
}

func quotaWindowMatchesModelGroup(group, modelLower string) bool {
	g := strings.ToLower(strings.TrimSpace(group))
	if g == "" || modelLower == "" {
		return false
	}
	if strings.Contains(modelLower, "gemini") {
		return strings.Contains(g, "gemini")
	}
	if strings.Contains(modelLower, "claude") || strings.Contains(modelLower, "opus") || strings.Contains(modelLower, "sonnet") || strings.Contains(modelLower, "gpt") {
		return strings.Contains(g, "claude") || strings.Contains(g, "gpt")
	}
	return false
}

const (
	defaultCodexBaseURL  = "https://chatgpt.com/backend-api"
	defaultClaudeBaseURL = "https://api.anthropic.com"
	defaultKimiBaseURL   = "https://api.kimi.com/coding/v1"
)

// BestCodexAuth returns an accessToken and accountID for built-in websearch,
// preferring the active live Codex account and falling back to another non-lapsed vault account.
func (m *Manager) BestCodexAuth(ctx context.Context) (accessToken, accountID, email string, ok bool) {
	m.mu.Lock()
	v := m.readVaultLocked()
	var liveID string
	if m.liveSyncTTL > 0 && !m.liveSyncedAt.IsZero() && time.Since(m.liveSyncedAt) < m.liveSyncTTL && m.cachedLiveIDs != nil {
		liveID = m.cachedLiveIDs[AdapterCodex]
	} else if drv, hasCodex := m.Driver(AdapterCodex); hasCodex {
		found, activeID := drv.ReadLive(ctx, m)
		for _, inc := range found {
			incID := inc.ID
			if incID == "" {
				incID = stableAccountID(inc.Adapter, inc.User)
			}
			if _, dismissed := v.DismissedLive[incID]; dismissed && findAccountIndex(v.Accounts, incID, inc.Adapter) < 0 {
				continue
			}
			var saved Account
			v.Accounts, saved, _, _ = upsertAccount(v.Accounts, inc)
			if activeID != "" && (inc.ID == activeID || saved.ID == activeID) {
				liveID = saved.ID
			}
		}
	}
	m.mu.Unlock()

	tryAcc := func(a Account) (string, string, string, bool) {
		if a.Adapter != AdapterCodex || a.Lapsed != "" {
			return "", "", "", false
		}
		id, p, parsed := parseCodexAuth(a.Auth)
		if !parsed || strings.TrimSpace(p.Tokens.AccessToken) == "" {
			return "", "", "", false
		}
		return strings.TrimSpace(p.Tokens.AccessToken), strings.TrimSpace(id.AccountID), id.Email, true
	}

	for _, a := range v.Accounts {
		if a.ID == liveID {
			if tok, aid, em, ok := tryAcc(a); ok {
				return tok, aid, em, true
			}
		}
	}
	for _, a := range v.Accounts {
		if a.ID == liveID {
			continue
		}
		if tok, aid, em, ok := tryAcc(a); ok {
			return tok, aid, em, true
		}
	}
	return "", "", "", false
}

func writeFileAtomic(path string, data []byte, perm os.FileMode) error {
	dir := filepath.Dir(path)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return err
	}
	tmp, err := os.CreateTemp(dir, ".tmp-*")
	if err != nil {
		return err
	}
	tmpPath := tmp.Name()
	if _, err := tmp.Write(data); err != nil {
		_ = tmp.Close()
		_ = os.Remove(tmpPath)
		return err
	}
	if err := tmp.Chmod(perm); err != nil {
		_ = tmp.Close()
		_ = os.Remove(tmpPath)
		return err
	}
	if err := tmp.Close(); err != nil {
		_ = os.Remove(tmpPath)
		return err
	}
	if err := procutil.RenameWithRetry(tmpPath, path); err != nil {
		_ = os.Remove(tmpPath)
		return err
	}
	return nil
}
