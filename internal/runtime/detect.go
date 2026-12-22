package runtime

import (
	"context"
	"fmt"
	"os"
	"regexp"
	goruntime "runtime"
	"strings"
	"sync"
	"time"
)

// DetectedHarness describes a locally probeable CLI harness, its runtime availability,
// and its live (or fallback) model & reasoning effort catalog.
type DetectedHarness struct {
	ID                  string           `json:"id"`
	Label               string           `json:"label"`
	Binary              string           `json:"binary"`
	Color               string           `json:"color,omitempty"`
	IconURL             string           `json:"iconUrl,omitempty"`
	Source              string           `json:"source,omitempty"` // "builtin" | "plugin"
	PluginID            string           `json:"pluginId,omitempty"`
	PluginVersion       string           `json:"pluginVersion,omitempty"`
	SupportsSteer       bool             `json:"supportsSteer,omitempty"`
	Installed           bool             `json:"installed"`
	Path                string           `json:"path,omitempty"`
	Version             string           `json:"version,omitempty"`
	MinVersion          string           `json:"minVersion,omitempty"`
	CompatStatus        string           `json:"compatStatus,omitempty"` // "compatible" | "outdated" | "incompatible" | "unknown"
	CompatReason        string           `json:"compatReason,omitempty"`
	Models              []string         `json:"models"`
	ModelOptions        []ModelOption    `json:"modelOptions,omitempty"`
	ModelsSource        string           `json:"modelsSource,omitempty"` // "live" | "fallback"
	DefaultModel        string           `json:"defaultModel,omitempty"`
	DefaultModelLabel   string           `json:"defaultModelLabel,omitempty"`
	DefaultEffortLevels []string         `json:"defaultEffortLevels,omitempty"`
	DefaultEffort       string           `json:"defaultEffort,omitempty"`
	AuthStatus          string           `json:"authStatus,omitempty"` // "logged_in" | "logged_out" | "unknown"
	AuthAccount         string           `json:"authAccount,omitempty"`
	AuthDetail          string           `json:"authDetail,omitempty"`
	CanLogin            bool             `json:"canLogin,omitempty"`
	LoginMethods        []AuthMethodSpec `json:"loginMethods,omitempty"`
	LoginManualHint     string           `json:"loginManualHint,omitempty"`
}

var semverRe = regexp.MustCompile(`v?\d+\.\d+(?:\.\d+)?(?:-[0-9A-Za-z.-]+)?`)

// PathIncludesSystemDirs guards host-wide registry/login-shell/system fallbacks so real
// LaunchAgent/systemd/Explorer processes discover user CLIs while synthetic isolated test
// PATHs (e.g. t.Setenv("PATH", tempBinDir)) never leak host binaries or system apps.
func PathIncludesSystemDirs(pathEnv string) bool {
	return pathIncludesSystemDirs(pathEnv)
}

// ResolveSpecBinary locates the executable for an AdapterSpec using the single shared
// resolution rule across CLI tools detection, multi-account drivers, and Library targets.
func ResolveSpecBinary(sp AdapterSpec) (string, bool) {
	if sp.ResolveBinary != nil {
		return sp.ResolveBinary()
	}
	if sp.Binary != "" {
		return ResolveCLIBinary(sp.Binary)
	}
	return "", false
}

// IsAdapterInstalled reports whether the built-in or plugin CLI harness identified by
// specID currently resolves to a real local executable or bundled runtime.
func IsAdapterInstalled(specID string) bool {
	sp, ok := FindSpec(specID)
	if !ok {
		return false
	}
	p, ok := ResolveSpecBinary(sp)
	return ok && p != ""
}

// DetectInstalledAdapters quickly scans local executables (no subprocess probes)
// and returns installed built-in adapter IDs in canonical BuiltinSpecs() order.
func DetectInstalledAdapters() []string {
	specs := AllSpecs()
	installed := make([]string, 0, len(specs))
	for _, sp := range specs {
		if p, ok := ResolveSpecBinary(sp); ok && p != "" {
			installed = append(installed, sp.ID)
		}
	}
	return installed
}

// DetectReadyAdapters probes installed built-in CLI harnesses concurrently for version
// compatibility and auth readiness, returning (ready, installed, unauthenticated) adapter IDs.
// Only confirmed compatible + explicitly `logged_in` adapters are placed in `ready`.
// Outdated, `unknown`, and `logged_out` adapters are excluded from `ready`.
func DetectReadyAdapters(ctx context.Context) (ready []string, installed []string, unauth []string) {
	specs := AllSpecs()
	type probeResult struct {
		installed bool
		outdated  bool
		authState string
	}
	results := make([]probeResult, len(specs))
	var wg sync.WaitGroup
	for i, sp := range specs {
		p, ok := ResolveSpecBinary(sp)
		if !ok || p == "" {
			continue
		}
		results[i].installed = true
		results[i].authState = AuthStateUnknown
		wg.Add(1)
		go func(idx int, spec AdapterSpec, binPath string) {
			defer wg.Done()
			// Stage 1: fast version check; short-circuit outdated CLIs without calling auth subcommands.
			if !spec.SkipVersionProbe && spec.MinVersion != "" {
				ver := probeBinaryVersionFast(ctx, spec, binPath)
				if ver != "" && VersionBelow(ver, spec.MinVersion) {
					results[idx].outdated = true
					return
				}
			}
			if spec.Auth == nil || spec.Auth.CheckAuth == nil {
				return
			}
			tctx, cancel := context.WithTimeout(ctx, authStatusCheckTimout)
			defer cancel()
			st := spec.Auth.CheckAuth(tctx, binPath)
			results[idx].authState = st.State
		}(i, sp, p)
	}
	wg.Wait()

	ready = make([]string, 0, len(specs))
	installed = make([]string, 0, len(specs))
	unauth = make([]string, 0, len(specs))
	for i, sp := range specs {
		if !results[i].installed {
			continue
		}
		installed = append(installed, sp.ID)
		if results[i].outdated {
			continue
		}
		switch results[i].authState {
		case AuthStateLoggedOut:
			unauth = append(unauth, sp.ID)
		case AuthStateLoggedIn:
			ready = append(ready, sp.ID)
		}
	}
	return ready, installed, unauth
}

// DetectLocalHarnesses probes locally installed CLI harnesses concurrently,
// collecting their versions and live available models & reasoning effort levels
// from the single BuiltinSpecs() source of truth.
func DetectLocalHarnesses(ctx context.Context) []DetectedHarness {
	specs := AllSpecs()
	out := make([]DetectedHarness, len(specs))
	var wg sync.WaitGroup

	for i, spec := range specs {
		src := spec.Source
		if src == "" {
			src = "builtin"
		}
		out[i] = DetectedHarness{
			ID:                  spec.ID,
			Label:               spec.Label,
			Binary:              spec.Binary,
			Color:               spec.Color,
			IconURL:             spec.IconURL,
			Source:              src,
			PluginID:            spec.PluginID,
			PluginVersion:       spec.PluginVersion,
			SupportsSteer:       spec.SupportsSteer,
			MinVersion:          spec.MinVersion,
			Models:              append([]string{}, spec.FallbackModels...),
			ModelOptions:        fallbackModelOptions(spec.FallbackModels, spec.DefaultEffortLevels),
			ModelsSource:        "fallback",
			DefaultEffortLevels: append([]string{}, spec.DefaultEffortLevels...),
			DefaultEffort:       spec.DefaultEffort,
		}
		if spec.Auth != nil {
			out[i].CanLogin = len(spec.Auth.Methods) > 0
			out[i].LoginMethods = append([]AuthMethodSpec{}, spec.Auth.Methods...)
			out[i].LoginManualHint = spec.Auth.ManualHint
		}

		wg.Add(1)
		go func(idx int, sp AdapterSpec) {
			defer wg.Done()
			probeSingleLocalHarness(ctx, sp, &out[idx])
		}(i, spec)
	}
	wg.Wait()
	return out
}

func probeSingleLocalHarness(ctx context.Context, sp AdapterSpec, dst *DetectedHarness) {
	p, ok := ResolveSpecBinary(sp)
	if !ok || p == "" {
		return
	}
	dst.Installed = true
	dst.Path = p
	dst.MinVersion = sp.MinVersion

	// Stage 1: fast version check (metadata files first, then short-timeout --version).
	if !sp.SkipVersionProbe {
		dst.Version = probeBinaryVersionFast(ctx, sp, p)
	}
	if dst.Version != "" && sp.MinVersion != "" && VersionBelow(dst.Version, sp.MinVersion) {
		dst.CompatStatus = CompatStatusOutdated
		dst.CompatReason = fmt.Sprintf("当前版本 %s 低于最低要求 %s", dst.Version, normalizeVersionTag(sp.MinVersion))
		dst.AuthStatus = AuthStateUnknown
		// Short-circuit Stage 2 so outdated CLIs never trigger accidental OAuth popups or 12s timeouts.
		return
	}

	// Stage 2: protocol probe + auth check concurrently.
	var (
		innerWG  sync.WaitGroup
		modelsOK bool
		errSink  *probeErrorSink
	)
	if sp.ProbeModels != nil {
		pctx, sink := withProbeErrorSink(ctx)
		errSink = sink
		innerWG.Add(1)
		go func() {
			defer innerWG.Done()
			if probed, ok := sp.ProbeModels(pctx, p); ok {
				modelsOK = true
				dst.ModelOptions = probed.Options
				dst.Models = modelIDsFromOptions(probed.Options)
				dst.ModelsSource = "live"
				if probed.DefaultModel != "" {
					dst.DefaultModel = probed.DefaultModel
				}
				if probed.DefaultModelLabel != "" {
					dst.DefaultModelLabel = probed.DefaultModelLabel
				}
				if len(probed.DefaultEffortLevels) > 0 {
					dst.DefaultEffortLevels = probed.DefaultEffortLevels
				}
				if probed.DefaultEffort != "" {
					dst.DefaultEffort = probed.DefaultEffort
				}
			}
		}()
	}
	if sp.Auth != nil && sp.Auth.CheckAuth != nil {
		innerWG.Add(1)
		go func() {
			defer innerWG.Done()
			// Claude Code introduced `auth status` in 2.1.41, while `--system-prompt-file`
			// works since 1.0.55. For 1.0.55..2.1.40, only check API key env vars so we
			// never spawn an unsupported `auth status` subcommand or disable API-key users.
			if sp.ID == "claude" && dst.Version != "" && VersionBelow(dst.Version, "2.1.41") {
				if strings.TrimSpace(os.Getenv("ANTHROPIC_API_KEY")) != "" || strings.TrimSpace(os.Getenv("ANTHROPIC_AUTH_TOKEN")) != "" {
					dst.AuthStatus = AuthStateLoggedIn
					dst.AuthAccount = "API Key"
				} else {
					dst.AuthStatus = AuthStateUnknown
				}
				return
			}
			st := sp.Auth.CheckAuth(ctx, p)
			dst.AuthStatus = st.State
			dst.AuthAccount = st.Account
			dst.AuthDetail = st.Detail
		}()
	}
	innerWG.Wait()

	switch {
	case modelsOK:
		dst.CompatStatus = CompatStatusCompatible
	case errSink != nil && IsProtocolIncompatibleError(errSink.get()):
		dst.CompatStatus = CompatStatusIncompatible
		dst.CompatReason = "当前 CLI 缺少所需运行协议，请升级后重试"
	case sp.MinVersion != "" && dst.Version != "" && !VersionBelow(dst.Version, sp.MinVersion):
		dst.CompatStatus = CompatStatusCompatible
	default:
		dst.CompatStatus = CompatStatusUnknown
	}
}

func normalizeVersionTag(v string) string {
	v = strings.TrimSpace(v)
	if v == "" {
		return ""
	}
	if !strings.HasPrefix(v, "v") {
		return "v" + v
	}
	return v
}

func probeBinaryVersionFast(ctx context.Context, sp AdapterSpec, binPath string) string {
	if v := ReadDSHDesktopVersion(binPath); v != "" {
		return v
	}
	if len(sp.NPMPackages) > 0 {
		if v := NPMPackageVersion(binPath, sp.NPMPackages); v != "" {
			return normalizeVersionTag(v)
		}
	}
	return probeBinaryVersion(ctx, binPath)
}

func probeBinaryVersion(ctx context.Context, binPath string) string {
	if v := ReadDSHDesktopVersion(binPath); v != "" {
		return v
	}
	// Windows npm .cmd shims spawn cmd.exe -> node.exe and routinely exceed 1.5s
	// under concurrent startup warmup; give them a wider timeout window.
	timeout := 1500 * time.Millisecond
	if goruntime.GOOS == "windows" {
		timeout = 5 * time.Second
	}
	tctx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	raw, ok := runProbeCombinedOutput(tctx, binPath, "--version")
	if !ok && len(raw) == 0 {
		return ""
	}
	return parseVersionToken(string(raw))
}

func parseVersionToken(raw string) string {
	s := strings.TrimSpace(raw)
	if s == "" {
		return ""
	}
	if m := semverRe.FindString(s); m != "" {
		if !strings.HasPrefix(m, "v") {
			return "v" + m
		}
		return m
	}
	line := strings.Split(s, "\n")[0]
	if len(line) > 24 {
		line = line[:24]
	}
	return strings.TrimSpace(line)
}
