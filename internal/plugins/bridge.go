package plugins

import (
	"bytes"
	"context"
	"encoding/json"
	"os"
	"path"
	"path/filepath"
	goruntime "runtime"
	"strings"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/runtime"
)

// ActiveCLIPlugin is the read-only descriptor of an enabled CLI plugin exposed to host-level
// registry bridges (e.g. internal/server) so internal/plugins does not depend on domain packages.
type ActiveCLIPlugin struct {
	ID               string
	Dir              string
	Manifest         Manifest
	IconURL          string
	AvatarURL        string
	ResolveBinary    func() (string, bool)
	ResolveConfigDir func() string
}

// InvokeHook runs a manifest-declared hook action on this plugin.
func (p ActiveCLIPlugin) InvokeHook(ctx context.Context, req HookRequest) ([]byte, error) {
	return invokeHook(ctx, p.Dir, p.Manifest.ID, p.Manifest.Hook, req)
}

func (p *loadedPlugin) toActiveCLIPlugin() ActiveCLIPlugin {
	return ActiveCLIPlugin{
		ID:               p.ID,
		Dir:              p.Dir,
		Manifest:         p.Manifest,
		IconURL:          p.iconURL(),
		AvatarURL:        p.avatarURL(),
		ResolveBinary:    p.resolvePrimaryBinary,
		ResolveConfigDir: p.resolveAccountConfigDir,
	}
}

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

func firstNonEmpty(vals ...string) string {
	for _, v := range vals {
		if s := strings.TrimSpace(v); s != "" {
			return s
		}
	}
	return ""
}
