package plugins

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"os"
	"path"
	"path/filepath"
	goruntime "runtime"
	"strings"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/accounts"
	"github.com/meow-club/clowder-ai-air/internal/cliupdate"
	"github.com/meow-club/clowder-ai-air/internal/library"
	"github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/store"
	"github.com/meow-club/clowder-ai-air/internal/usage"
)

func pluginAssetURL(pluginID, rel string) string {
	cleaned, err := sanitizeAssetRelPath(rel)
	if err != nil {
		return ""
	}
	trimmed := strings.TrimPrefix(cleaned, "assets/")
	return path.Join("/api/v1/plugins", pluginID, "assets", trimmed)
}

func (p *loadedPlugin) iconURL() string {
	if p.Manifest.Icon == "" {
		return ""
	}
	if _, err := resolveAssetFile(p.Dir, p.Manifest.Icon, p.Manifest.Kind != "extension"); err != nil {
		return ""
	}
	return pluginAssetURL(p.Manifest.ID, p.Manifest.Icon)
}

func (p *loadedPlugin) avatarURL() string {
	if p.Manifest.CatCafe == nil || p.Manifest.CatCafe.Avatar == "" {
		return ""
	}
	return pluginAssetURL(p.Manifest.ID, p.Manifest.CatCafe.Avatar)
}

func (p *loadedPlugin) extraBinDirs() []string {
	raw := p.Manifest.Binary.ExtraDirs.Unix
	if goruntime.GOOS == "windows" {
		raw = p.Manifest.Binary.ExtraDirs.Windows
	}
	out := make([]string, 0, len(raw))
	for _, d := range raw {
		if expanded := expandOSPath(d); expanded != "" {
			out = append(out, expanded)
		}
	}
	return out
}

func (p *loadedPlugin) resolvePrimaryBinary() (string, bool) {
	extra := p.extraBinDirs()
	if bin, ok := runtime.ResolveCLIBinary(p.Manifest.Binary.Name, extra...); ok && bin != "" {
		return bin, true
	}
	for _, alias := range p.Manifest.Binary.Aliases {
		alias = strings.TrimSpace(alias)
		if alias == "" {
			continue
		}
		if bin, ok := runtime.ResolveCLIBinary(alias, extra...); ok && bin != "" {
			return bin, true
		}
	}
	// If runtime.binary is a distinct executable (e.g. relay-acp), also treat it as installed.
	if runBin := strings.TrimSpace(p.Manifest.Runtime.Binary); runBin != "" && runBin != p.Manifest.Binary.Name {
		if bin, ok := runtime.ResolveCLIBinary(runBin, extra...); ok && bin != "" {
			return bin, true
		}
	}
	return "", false
}

func (p *loadedPlugin) resolveRuntimeBinary() (string, bool) {
	extra := p.extraBinDirs()
	runBin := strings.TrimSpace(p.Manifest.Runtime.Binary)
	if runBin == "" {
		return p.resolvePrimaryBinary()
	}
	if bin, ok := runtime.ResolveCLIBinary(runBin, extra...); ok && bin != "" {
		return bin, true
	}
	if p.Manifest.Runtime.SiblingOfBinary {
		if mainBin, ok := runtime.ResolveCLIBinary(p.Manifest.Binary.Name, extra...); ok && mainBin != "" {
			if bin, ok := runtime.ResolveCLIBinary(runBin, filepath.Dir(mainBin)); ok && bin != "" {
				return bin, true
			}
		}
	}
	return "", false
}

func (p *loadedPlugin) resolveAccountConfigDir() string {
	if p.Manifest.Accounts != nil {
		if d := resolveConfigDir(p.Manifest.Accounts.ConfigDir); d != "" {
			return d
		}
	}
	if p.Manifest.Library != nil {
		if d := resolveConfigDir(p.Manifest.Library.ConfigDir); d != "" {
			return d
		}
	}
	return ""
}

func (p *loadedPlugin) toRuntimeSpec() runtime.AdapterSpec {
	m := p.Manifest
	authMethods, manualHint, authEnvVars := buildPluginAuthSpecMeta(m.Auth)
	acpMode, acpConfigOpts, acpInitTimeout := buildPluginACPOptions(m.Runtime.ACP)
	runArgs := append([]string(nil), m.Runtime.Args...)

	return runtime.AdapterSpec{
		ID:                  m.ID,
		Label:               m.Name,
		Binary:              m.Binary.Name,
		Color:               m.Color,
		IconURL:             p.iconURL(),
		Source:              "plugin",
		PluginID:            m.ID,
		PluginVersion:       m.Version,
		SupportsSteer:       m.Runtime.SupportsSteer,
		SkipVersionProbe:    m.Binary.SkipVersionProbe,
		FallbackModels:      append([]string(nil), m.Runtime.FallbackModels...),
		DefaultEffortLevels: append([]string(nil), m.Runtime.DefaultEffortLevels...),
		DefaultEffort:       m.Runtime.DefaultEffort,
		ResolveBinary:       p.resolvePrimaryBinary,
		NewRunner: func() runtime.Runner {
			return &pluginACPRunner{
				steer:         m.Runtime.SupportsSteer,
				resolveBin:    p.resolveRuntimeBinary,
				fallbackBin:   firstNonEmpty(m.Runtime.Binary, m.Binary.Name),
				args:          runArgs,
				mode:          acpMode,
				configOptions: acpConfigOpts,
				initTimeout:   acpInitTimeout,
			}
		},
		ProbeModels: func(ctx context.Context, binPath string) (runtime.ProbedModelsResult, bool) {
			return p.probePluginModels(ctx, binPath, runArgs, acpInitTimeout)
		},
		Auth: &runtime.AuthSpec{
			Methods:    authMethods,
			ManualHint: manualHint,
			CheckAuth: func(ctx context.Context, binPath string) runtime.AuthStatus {
				return p.checkPluginAuth(ctx, binPath, authEnvVars)
			},
		},
	}
}

func buildPluginAuthSpecMeta(auth *AuthManifest) ([]runtime.AuthMethodSpec, string, []string) {
	if auth == nil {
		return nil, "", nil
	}
	var methods []runtime.AuthMethodSpec
	for _, am := range auth.Methods {
		methods = append(methods, runtime.AuthMethodSpec{
			ID: am.ID, Label: am.Label, Args: append([]string(nil), am.Args...),
		})
	}
	return methods, auth.ManualHint, append([]string(nil), auth.EnvVars...)
}

func buildPluginACPOptions(acp *ACPConfig) (string, map[string]string, time.Duration) {
	if acp == nil {
		return "", nil, 0
	}
	var opts map[string]string
	if len(acp.ConfigOptions) > 0 {
		opts = make(map[string]string, len(acp.ConfigOptions))
		for k, v := range acp.ConfigOptions {
			opts[k] = v
		}
	}
	var timeout time.Duration
	if acp.InitTimeoutSeconds > 0 {
		timeout = time.Duration(acp.InitTimeoutSeconds) * time.Second
	}
	return acp.Mode, opts, timeout
}

func (p *loadedPlugin) probePluginModels(ctx context.Context, binPath string, runArgs []string, acpInitTimeout time.Duration) (runtime.ProbedModelsResult, bool) {
	m := p.Manifest
	if m.Hook.SupportsAction("probe_models") {
		raw, err := invokeHook(ctx, p.Dir, m.ID, m.Hook, HookRequest{
			Action: "probe_models", BinPath: binPath, ConfigDir: p.resolveAccountConfigDir(),
		})
		if err == nil && len(bytes.TrimSpace(raw)) > 0 {
			var res struct {
				Options             []runtime.ModelOption `json:"options"`
				DefaultModel        string                `json:"defaultModel"`
				DefaultModelLabel   string                `json:"defaultModelLabel"`
				DefaultEffortLevels []string              `json:"defaultEffortLevels"`
				DefaultEffort       string                `json:"defaultEffort"`
			}
			if json.Unmarshal(raw, &res) == nil && len(res.Options) > 0 {
				return runtime.ProbedModelsResult{
					Options: res.Options, DefaultModel: res.DefaultModel,
					DefaultModelLabel: res.DefaultModelLabel, DefaultEffortLevels: res.DefaultEffortLevels,
					DefaultEffort: res.DefaultEffort,
				}, true
			}
		}
	}
	acpBin := binPath
	if resolved, ok := p.resolveRuntimeBinary(); ok && resolved != "" {
		acpBin = resolved
	}
	return runtime.ProbeACPModels(ctx, acpBin, runArgs, acpInitTimeout)
}

func (p *loadedPlugin) checkPluginAuth(ctx context.Context, binPath string, authEnvVars []string) runtime.AuthStatus {
	m := p.Manifest
	if m.Hook.SupportsAction("check_auth") {
		raw, err := invokeHook(ctx, p.Dir, m.ID, m.Hook, HookRequest{
			Action: "check_auth", BinPath: binPath, ConfigDir: p.resolveAccountConfigDir(),
		})
		if err == nil && len(bytes.TrimSpace(raw)) > 0 {
			var doc struct {
				State   string `json:"state"`
				Account string `json:"account"`
				Detail  string `json:"detail"`
			}
			if json.Unmarshal(raw, &doc) == nil && doc.State != "" {
				return runtime.AuthStatus{State: doc.State, Account: doc.Account, Detail: doc.Detail}
			}
		}
	}
	for _, envKey := range authEnvVars {
		if strings.TrimSpace(os.Getenv(envKey)) != "" {
			return runtime.AuthStatus{State: runtime.AuthStateLoggedIn, Account: envKey}
		}
	}
	if m.Accounts != nil && strings.TrimSpace(m.Accounts.CredentialFile) != "" {
		if cfgDir := p.resolveAccountConfigDir(); cfgDir != "" {
			cred := filepath.Join(cfgDir, filepath.FromSlash(m.Accounts.CredentialFile))
			if raw, err := os.ReadFile(cred); err == nil && len(bytes.TrimSpace(raw)) > 0 {
				return runtime.AuthStatus{State: runtime.AuthStateLoggedIn}
			}
		}
		return runtime.AuthStatus{State: runtime.AuthStateLoggedOut, Detail: "未登录"}
	}
	return runtime.AuthStatus{State: runtime.AuthStateUnknown}
}

type pluginACPRunner struct {
	steer         bool
	resolveBin    func() (string, bool)
	fallbackBin   string
	args          []string
	mode          string
	configOptions map[string]string
	initTimeout   time.Duration
}

func (r *pluginACPRunner) Run(ctx context.Context, req runtime.RunRequest) (runtime.RunHandle, error) {
	bin := r.fallbackBin
	if r.resolveBin != nil {
		if resolved, ok := r.resolveBin(); ok && resolved != "" {
			bin = resolved
		}
	}
	acp := &runtime.ACPRunner{
		AllowConcurrentPromptSteer: r.steer,
		Binary:                     bin,
		Args:                       append([]string(nil), r.args...),
		Mode:                       r.mode,
		ConfigOptions:              r.configOptions,
		InitTimeout:                r.initTimeout,
	}
	return acp.Run(ctx, req)
}

func (p *loadedPlugin) toCatCafePreset() store.CatCafePreset {
	m := p.Manifest
	minName := m.Name
	if parts := strings.Fields(m.Name); len(parts) > 0 {
		minName = parts[0]
	}
	preset := store.CatCafePreset{
		Adapter:     m.ID,
		Nickname:    minName,
		MinimalName: minName,
		AccentColor: firstNonEmpty(m.Color, "#6b6962"),
	}
	if m.CatCafe != nil {
		if strings.TrimSpace(m.CatCafe.Nickname) != "" {
			preset.Nickname = strings.TrimSpace(m.CatCafe.Nickname)
		}
		preset.Breed = strings.TrimSpace(m.CatCafe.Breed)
		if av := p.avatarURL(); av != "" {
			preset.Avatar = av
		}
		if strings.TrimSpace(m.CatCafe.AccentColor) != "" {
			preset.AccentColor = strings.TrimSpace(m.CatCafe.AccentColor)
		}
	}
	return preset
}

func (p *loadedPlugin) toLibraryTarget() (library.PluginTargetSpec, bool) {
	m := p.Manifest
	if m.Library == nil {
		return library.PluginTargetSpec{}, false
	}
	lib := m.Library
	bins := []string{m.Binary.Name}
	for _, a := range m.Binary.Aliases {
		if a = strings.TrimSpace(a); a != "" {
			bins = append(bins, a)
		}
	}
	if rb := strings.TrimSpace(m.Runtime.Binary); rb != "" && rb != m.Binary.Name {
		bins = append(bins, rb)
	}
	spec := library.PluginTargetSpec{
		ID:               m.ID,
		Name:             m.Name,
		IconURL:          p.iconURL(),
		Binaries:         bins,
		ResolveBinary:    p.resolvePrimaryBinary,
		ConfigDirEnv:     lib.ConfigDir.Env,
		ConfigDirUnix:    lib.ConfigDir.Unix,
		ConfigDirWindows: lib.ConfigDir.Windows,
		InstructionsPath: lib.Instructions,
		MCPPath:          lib.MCPPath,
		MCPPathWhenEnv:   lib.MCPPathOnEnv,
		MCPFormat:        lib.MCPFormat,
		SkillsDir:        lib.SkillsDir,
	}
	if lib.Project != nil {
		spec.ProjectSkillsDir = lib.Project.SkillsDir
		spec.ProjectMCPPath = lib.Project.MCPPath
		spec.ProjectMCPFormat = lib.Project.MCPFormat
		spec.ProjectInstrNames = append([]string(nil), lib.Project.Instructions...)
	}
	return spec, true
}

func (p *loadedPlugin) toAccountDriver() accounts.AccountDriver {
	m := p.Manifest
	cfg := accounts.PluginDriverConfig{
		ID:               m.ID,
		AccountKind:      "account",
		ResolveConfigDir: p.resolveAccountConfigDir,
	}
	applyPluginAccountsManifest(&cfg, m)
	p.attachPluginAccountHooks(&cfg)
	return accounts.NewPluginDriver(cfg)
}

func applyPluginAccountsManifest(cfg *accounts.PluginDriverConfig, m Manifest) {
	if m.Accounts == nil {
		return
	}
	ac := m.Accounts
	if ac.Kind != "" {
		cfg.AccountKind = ac.Kind
	}
	cfg.AcceptsAPIProviders = ac.AcceptsAPIProviders
	cfg.CanOAuthAdd = ac.CanOAuthAdd
	cfg.CanTokenAdd = ac.CanTokenAdd
	cfg.TokenLabel = ac.TokenLabel
	cfg.TokenPlaceholder = ac.TokenPlaceholder
	cfg.TokenHint = ac.TokenHint
	cfg.SupportsQuota = ac.SupportsQuota && m.Hook.SupportsAction("probe_quota")
	cfg.SupportsAutoSwitch = ac.SupportsAutoSwitch
	cfg.ManualAddHint = ac.ManualAddHint
	cfg.ConfigDirEnv = ac.ConfigDirEnv
	cfg.CredentialFile = ac.CredentialFile
	cfg.TokenEnv = ac.TokenEnv
	cfg.TokenJSONField = ac.TokenJSONField
	cfg.StripEnv = append([]string(nil), ac.StripEnv...)
	cfg.SymlinkHostItems = append([]string(nil), ac.SymlinkHostItems...)
}

func (p *loadedPlugin) attachPluginAccountHooks(cfg *accounts.PluginDriverConfig) {
	m := p.Manifest
	if m.Hook.SupportsAction("read_live") {
		cfg.ReadLiveHook = p.hookReadLive
	}
	if m.Hook.SupportsAction("write_live") {
		cfg.WriteLiveHook = func(ctx context.Context, configDir string, acc accounts.Account) (bool, error) {
			_, err := invokeHook(ctx, p.Dir, m.ID, m.Hook, HookRequest{
				Action: "write_live", ConfigDir: configDir, Payload: map[string]any{"account": acc},
			})
			return true, err
		}
	}
	if m.Hook.SupportsAction("parse_account") {
		cfg.ParseAccountHook = p.hookParseAccount
	}
	if m.Hook.SupportsAction("prepare_runtime") {
		cfg.PrepareRuntimeHook = p.hookPrepareRuntime
	}
	if m.Hook.SupportsAction("probe_quota") {
		cfg.ProbeQuotaHook = p.hookProbeQuota
	}
}

func (p *loadedPlugin) hookReadLive(ctx context.Context, configDir string) ([]accounts.Account, string, bool) {
	m := p.Manifest
	raw, err := invokeHook(ctx, p.Dir, m.ID, m.Hook, HookRequest{Action: "read_live", ConfigDir: configDir})
	if err != nil || len(bytes.TrimSpace(raw)) == 0 {
		return nil, "", true
	}
	var doc struct {
		Accounts []hookAccountPayload `json:"accounts"`
		ActiveID string               `json:"activeId"`
	}
	if json.Unmarshal(raw, &doc) != nil {
		return nil, "", true
	}
	out := make([]accounts.Account, 0, len(doc.Accounts))
	activeID := doc.ActiveID
	now := time.Now().UTC()
	for _, item := range doc.Accounts {
		acc := item.toAccount(m.ID, now)
		if activeID != "" && (activeID == item.ID || activeID == item.User) {
			activeID = acc.ID
		}
		out = append(out, acc)
	}
	if activeID == "" && len(out) > 0 {
		activeID = out[0].ID
	}
	return out, activeID, true
}

func (p *loadedPlugin) hookParseAccount(ctx context.Context, rawCred []byte, alias string) (accounts.Account, bool, error) {
	m := p.Manifest
	raw, err := invokeHook(ctx, p.Dir, m.ID, m.Hook, HookRequest{
		Action: "parse_account", ConfigDir: p.resolveAccountConfigDir(),
		Payload: map[string]any{"raw": string(rawCred), "alias": alias},
	})
	if err != nil {
		return accounts.Account{}, true, err
	}
	var item hookAccountPayload
	if err := json.Unmarshal(raw, &item); err != nil {
		return accounts.Account{}, true, fmt.Errorf("解析插件账号输出失败: %w", err)
	}
	return item.toAccount(m.ID, time.Now().UTC()), true, nil
}

func (p *loadedPlugin) hookPrepareRuntime(ctx context.Context, configDir string, acc accounts.Account, profileDir string) (map[string]string, []string, string, bool, error) {
	m := p.Manifest
	raw, err := invokeHook(ctx, p.Dir, m.ID, m.Hook, HookRequest{
		Action: "prepare_runtime", ConfigDir: configDir,
		Payload: map[string]any{"account": acc, "profileDir": profileDir},
	})
	if err != nil {
		return nil, nil, "", true, err
	}
	var doc struct {
		ExtraEnv  map[string]string `json:"extraEnv"`
		StripEnv  []string          `json:"stripEnv"`
		WatchFile string            `json:"watchFile"`
	}
	if err := json.Unmarshal(raw, &doc); err != nil {
		return nil, nil, "", true, err
	}
	return doc.ExtraEnv, doc.StripEnv, doc.WatchFile, true, nil
}

func (p *loadedPlugin) hookProbeQuota(ctx context.Context, acc accounts.Account, isActive bool, _ time.Time) (accounts.AccountQuota, bool, bool) {
	m := p.Manifest
	raw, err := invokeHook(ctx, p.Dir, m.ID, m.Hook, HookRequest{
		Action: "probe_quota", ConfigDir: p.resolveAccountConfigDir(),
		Payload: map[string]any{"account": acc, "isActive": isActive},
	})
	if err != nil || len(bytes.TrimSpace(raw)) == 0 {
		return accounts.AccountQuota{}, false, false
	}
	var doc struct {
		Quota      accounts.AccountQuota `json:"quota"`
		MarkLapsed bool                  `json:"markLapsed"`
	}
	if json.Unmarshal(raw, &doc) != nil {
		return accounts.AccountQuota{}, false, false
	}
	return doc.Quota, doc.MarkLapsed, true
}

type hookAccountPayload struct {
	ID       string          `json:"id"`
	User     string          `json:"user"`
	Email    string          `json:"email"`
	Alias    string          `json:"alias"`
	Plan     string          `json:"plan"`
	Source   string          `json:"source"`
	AuthKind string          `json:"authKind"`
	Auth     json.RawMessage `json:"auth"`
	Profile  json.RawMessage `json:"profile"`
}

func (h hookAccountPayload) toAccount(adapter string, now time.Time) accounts.Account {
	user := strings.TrimSpace(h.User)
	if user == "" {
		user = adapter + "-" + accounts.ShortContentHash(h.Auth)
	}
	id := strings.TrimSpace(h.ID)
	if id == "" {
		id = accounts.StablePluginAccountID(adapter, user)
	}
	alias := strings.TrimSpace(h.Alias)
	if alias == "" {
		alias = user
	}
	return accounts.Account{
		ID:        id,
		Adapter:   adapter,
		User:      user,
		Email:     strings.TrimSpace(h.Email),
		Alias:     alias,
		Plan:      strings.TrimSpace(h.Plan),
		Source:    firstNonEmpty(strings.TrimSpace(h.Source), "live"),
		AuthKind:  strings.TrimSpace(h.AuthKind),
		InPool:    true,
		SeenAt:    now,
		UpdatedAt: now,
		Auth:      h.Auth,
		Profile:   h.Profile,
	}
}

func (p *loadedPlugin) toProviderSyncer() (accounts.PluginProviderSyncer, bool) {
	m := p.Manifest
	if m.Accounts == nil || !m.Accounts.AcceptsAPIProviders || !m.Hook.SupportsAction("sync_providers") {
		return accounts.PluginProviderSyncer{}, false
	}
	pluginDir := p.Dir
	syncer := accounts.PluginProviderSyncer{
		ConfigHint: m.Accounts.ProviderConfigHint,
		Sync: func(providers []accounts.APIProvider, prevOwned []string) ([]string, error) {
			raw, err := invokeHook(context.Background(), pluginDir, m.ID, m.Hook, HookRequest{
				Action:    "sync_providers",
				ConfigDir: p.resolveAccountConfigDir(),
				Payload: map[string]any{
					"targetId":  m.ID,
					"providers": providers,
					"prevOwned": prevOwned,
				},
			})
			if err != nil {
				return prevOwned, err
			}
			var doc struct {
				Owned []string `json:"owned"`
			}
			if err := json.Unmarshal(raw, &doc); err != nil {
				return prevOwned, err
			}
			return doc.Owned, nil
		},
	}
	if m.Hook.SupportsAction("prepare_provider_runtime") {
		syncer.PrepareProviderKeyRuntime = func(prov accounts.APIProvider, key accounts.APIProviderKey, profileDir string) (map[string]string, []string, error) {
			raw, err := invokeHook(context.Background(), pluginDir, m.ID, m.Hook, HookRequest{
				Action:    "prepare_provider_runtime",
				ConfigDir: p.resolveAccountConfigDir(),
				Payload: map[string]any{
					"provider":   prov,
					"key":        key,
					"profileDir": profileDir,
				},
			})
			if err != nil {
				return nil, nil, err
			}
			var doc struct {
				ExtraEnv map[string]string `json:"extraEnv"`
				StripEnv []string          `json:"stripEnv"`
			}
			if err := json.Unmarshal(raw, &doc); err != nil {
				return nil, nil, err
			}
			return doc.ExtraEnv, doc.StripEnv, nil
		}
	}
	return syncer, true
}

func (p *loadedPlugin) toQuotaSpec() usage.QuotaSpec {
	m := p.Manifest
	sp := usage.QuotaSpec{
		SpecID: m.ID,
		Mode:   usage.QuotaModeDelegated,
	}
	if m.Usage != nil {
		sp.DelegatedNote = m.Usage.DelegatedNote
		sp.InvalidateProviders = append([]string(nil), m.Usage.InvalidateProviders...)
		if strings.EqualFold(m.Usage.Mode, string(usage.QuotaModeDirect)) && m.Hook.SupportsAction("fetch_usage") {
			pluginDir := p.Dir
			sp.Mode = usage.QuotaModeDirect
			sp.ProviderID = m.ID
			sp.Probe = func(_ *usage.QuotaService, ctx context.Context, now time.Time) (usage.QuotaCard, bool) {
				raw, err := invokeHook(ctx, pluginDir, m.ID, m.Hook, HookRequest{
					Action:    "fetch_usage",
					ConfigDir: p.resolveAccountConfigDir(),
				})
				if err != nil || len(bytes.TrimSpace(raw)) == 0 {
					return usage.QuotaCard{}, false
				}
				var card usage.QuotaCard
				if json.Unmarshal(raw, &card) != nil {
					return usage.QuotaCard{}, false
				}
				if card.Provider == "" {
					card.Provider = m.ID
				}
				if card.Name == "" {
					card.Name = m.Name
				}
				if card.ReadAt == nil {
					t := now.UTC()
					card.ReadAt = &t
				}
				return card, true
			}
		}
	}
	if sp.Mode == usage.QuotaModeDelegated && sp.DelegatedNote == "" {
		sp.DelegatedNote = fmt.Sprintf("%s 暂未提供独立配额接口", m.Name)
	}
	return sp
}

func (p *loadedPlugin) toCLIUpdateSpec() cliupdate.Spec {
	m := p.Manifest
	sp := cliupdate.Spec{
		ID:               m.ID,
		Label:            m.Name,
		Binary:           m.Binary.Name,
		Color:            m.Color,
		IconURL:          p.iconURL(),
		InstallURL:       m.Homepage,
		SkipVersionProbe: m.Binary.SkipVersionProbe,
		ResolveBinary:    p.resolvePrimaryBinary,
	}
	if m.CLIUpdate != nil {
		cu := m.CLIUpdate
		sp.InstallHint = cu.InstallHint
		sp.InstallURL = firstNonEmpty(cu.InstallURL, m.Homepage)
		sp.InstallNote = cu.InstallNote
		if cu.InstallScript != nil && (strings.TrimSpace(cu.InstallScript.Unix) != "" || strings.TrimSpace(cu.InstallScript.Windows) != "") {
			sp.InstallScript = &cliupdate.InstallScript{
				Unix:          cu.InstallScript.Unix,
				Windows:       cu.InstallScript.Windows,
				Source:        cu.InstallScript.Source,
				EndsWithSetup: cu.InstallScript.EndsWithSetup,
			}
		}
		sp.NPM = append([]string(nil), cu.NPM...)
		sp.Brew = append([]string(nil), cu.Brew...)
		sp.BrewCask = cu.BrewCask
		sp.WinGet = append([]string(nil), cu.WinGet...)
		sp.PyPI = cu.PyPI
		sp.Scripts = cu.Scripts
		sp.Target = cu.Target
		if cu.SelfUpdate != nil && len(cu.SelfUpdate.Args) > 0 {
			needles := make([]string, 0, len(cu.SelfUpdate.PathContains))
			for _, s := range cu.SelfUpdate.PathContains {
				if s = strings.ToLower(strings.TrimSpace(s)); s != "" {
					needles = append(needles, s)
				}
			}
			args := append([]string(nil), cu.SelfUpdate.Args...)
			sp.SelfCmd = func(bin, realSlash string) []string {
				if len(needles) == 0 {
					return append([]string{bin}, args...)
				}
				lower := strings.ToLower(realSlash)
				for _, n := range needles {
					if strings.Contains(lower, n) {
						return append([]string{bin}, args...)
					}
				}
				return nil
			}
		}
	}
	return sp
}

func firstNonEmpty(vals ...string) string {
	for _, v := range vals {
		if s := strings.TrimSpace(v); s != "" {
			return s
		}
	}
	return ""
}
