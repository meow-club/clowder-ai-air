package accounts

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"time"
)

// BuiltinProviderPresets returns the standard upstream API provider presets for BYOK CLIs.
func BuiltinProviderPresets() []APIProviderPreset {
	return []APIProviderPreset{
		{
			ID:             "deepseek",
			Name:           "DeepSeek",
			Protocol:       ProviderProtocolOpenAI,
			DefaultBaseURL: "https://api.deepseek.com",
			KeyPlaceholder: "sk-...",
			DefaultModels:  []string{"deepseek-chat", "deepseek-reasoner"},
			SupportsQuota:  true,
		},
		{
			ID:             "zai",
			Name:           "智谱 ZAI",
			Protocol:       ProviderProtocolOpenAI,
			DefaultBaseURL: "https://open.bigmodel.cn/api/coding/paas/v4",
			KeyPlaceholder: "智谱 API Key",
			DefaultModels:  []string{"glm-5", "glm-4.7"},
		},
		{
			ID:             "openrouter",
			Name:           "OpenRouter",
			Protocol:       ProviderProtocolOpenAI,
			DefaultBaseURL: "https://openrouter.ai/api/v1",
			KeyPlaceholder: "sk-or-...",
			SupportsQuota:  true,
		},
		{
			ID:             "anthropic",
			Name:           "Anthropic",
			Protocol:       ProviderProtocolAnthropic,
			DefaultBaseURL: "https://api.anthropic.com",
			KeyPlaceholder: "sk-ant-...",
			DefaultModels:  []string{"claude-sonnet-4-6", "claude-opus-4-6"},
		},
		{
			ID:             "openai",
			Name:           "OpenAI",
			Protocol:       ProviderProtocolOpenAI,
			DefaultBaseURL: "https://api.openai.com/v1",
			KeyPlaceholder: "sk-...",
			DefaultModels:  []string{"gpt-5.3-codex", "o3-pro"},
		},
		{
			ID:             "kimi",
			Name:           "Moonshot / Kimi",
			Protocol:       ProviderProtocolOpenAI,
			DefaultBaseURL: "https://api.moonshot.cn/v1",
			KeyPlaceholder: "sk-...",
			DefaultModels:  []string{"kimi-k2-thinking"},
		},
		{
			ID:             "gemini",
			Name:           "Google Gemini",
			Protocol:       ProviderProtocolOpenAI,
			DefaultBaseURL: "https://generativelanguage.googleapis.com/v1beta/openai",
			KeyPlaceholder: "AIza...",
			DefaultModels:  []string{"gemini-2.5-pro", "gemini-2.5-flash"},
		},
		{
			ID:             "custom",
			Name:           "自定义端点",
			Protocol:       ProviderProtocolOpenAI,
			DefaultBaseURL: "",
			KeyPlaceholder: "sk-...",
		},
	}
}

func findProviderPreset(id string) (APIProviderPreset, bool) {
	id = strings.ToLower(strings.TrimSpace(id))
	for _, p := range BuiltinProviderPresets() {
		if p.ID == id {
			return p, true
		}
	}
	return APIProviderPreset{}, false
}

type providerTargetSyncer struct {
	configHint string
	sync       func(m *Manager, providers []APIProvider, prevOwned []string) (nextOwned []string, err error)
}

// builtinProviderTargetSyncers maps every adapterID with AcceptsAPIProviders=true to its
// native config sync handler. Enforced exhaustively by TestAllBuiltinHarnessesAccountParity.
func builtinProviderTargetSyncers() map[string]providerTargetSyncer {
	return map[string]providerTargetSyncer{
		AdapterPi: {
			configHint: "~/.pi/agent/auth.json · models.json",
			sync:       syncPiProviders,
		},
		AdapterDeepSeek: {
			configHint: "~/.dsh/.env · settings.yaml",
			sync:       syncDSHProviders,
		},
		AdapterOpenCode: {
			configHint: "~/.local/share/opencode/auth.json",
			sync:       syncOpenCodeProviders,
		},
	}
}

func allProviderTargetSyncers() map[string]providerTargetSyncer {
	syncers := builtinProviderTargetSyncers()
	for id, ps := range snapshotPluginProviderSyncers() {
		psCopy := ps
		syncers[id] = providerTargetSyncer{
			configHint: psCopy.ConfigHint,
			sync: func(_ *Manager, providers []APIProvider, prevOwned []string) ([]string, error) {
				return psCopy.Sync(providers, prevOwned)
			},
		}
	}
	return syncers
}

// ProviderTargets returns the ordered list of CLIs (built-in + plugin) capable of receiving synced API providers,
// derived directly from Manager.Capabilities() (which mirrors runtime.AllSpecs()).
func (m *Manager) ProviderTargets() []APIProviderTarget {
	return m.providerTargetsFromCaps(m.Capabilities())
}

func (m *Manager) providerTargetsFromCaps(caps []AdapterCapability) []APIProviderTarget {
	syncers := allProviderTargetSyncers()
	out := make([]APIProviderTarget, 0, len(syncers))
	for _, cap := range caps {
		if !cap.AcceptsAPIProviders {
			continue
		}
		hint := ""
		if s, ok := syncers[cap.ID]; ok {
			hint = s.configHint
		}
		out = append(out, APIProviderTarget{
			ID:         cap.ID,
			Label:      cap.Label,
			Installed:  cap.Installed,
			ConfigHint: hint,
		})
	}
	return out
}

func maskAPIKey(key string) string {
	k := strings.TrimSpace(key)
	if len(k) <= 8 {
		if k == "" {
			return ""
		}
		return "••••"
	}
	prefix := ""
	switch {
	case strings.HasPrefix(k, "sk-ant-"):
		prefix = "sk-ant-"
	case strings.HasPrefix(k, "sk-or-"):
		prefix = "sk-or-"
	case strings.HasPrefix(k, "sk-"):
		prefix = "sk-"
	case strings.HasPrefix(k, "xai-"):
		prefix = "xai-"
	case strings.HasPrefix(k, "AIza"):
		prefix = "AIza"
	default:
		if len(k) >= 3 {
			prefix = k[:3]
		}
	}
	return prefix + "••••" + k[len(k)-4:]
}

func randomShortID(prefix string) string {
	var b [4]byte
	_, _ = rand.Read(b[:])
	return prefix + "-" + hex.EncodeToString(b[:])
}

func sanitizeProviderSlug(raw string) string {
	raw = strings.ToLower(strings.TrimSpace(raw))
	var b strings.Builder
	prevDash := false
	for _, r := range raw {
		if (r >= 'a' && r <= 'z') || (r >= '0' && r <= '9') {
			b.WriteRune(r)
			prevDash = false
		} else if !prevDash && b.Len() > 0 {
			b.WriteByte('-')
			prevDash = true
		}
	}
	out := strings.Trim(b.String(), "-")
	if out == "" {
		return "provider"
	}
	if len(out) > 32 {
		out = strings.Trim(out[:32], "-")
	}
	return out
}

func normalizeModelsList(models []string) []string {
	seen := map[string]bool{}
	out := make([]string, 0, len(models))
	for _, raw := range models {
		for _, part := range strings.Split(raw, ",") {
			m := strings.TrimSpace(part)
			if m == "" || seen[m] {
				continue
			}
			seen[m] = true
			out = append(out, m)
		}
	}
	return out
}

func normalizeProtocol(p string) string {
	switch strings.ToLower(strings.TrimSpace(p)) {
	case ProviderProtocolAnthropic, "anthropic":
		return ProviderProtocolAnthropic
	default:
		return ProviderProtocolOpenAI
	}
}

func normalizeTargetsMap(in map[string]bool) map[string]bool {
	syncers := allProviderTargetSyncers()
	out := make(map[string]bool, len(syncers))
	for id := range syncers {
		if in != nil && in[id] {
			out[id] = true
		}
	}
	return out
}

func providerBindingID(providerID, keyID string) string {
	return ProviderKeyBindingPrefix + providerID + ":" + keyID
}

func parseProviderBindingID(accountID string) (providerID, keyID string, ok bool) {
	if !strings.HasPrefix(accountID, ProviderKeyBindingPrefix) {
		return "", "", false
	}
	rest := strings.TrimPrefix(accountID, ProviderKeyBindingPrefix)
	pid, kid, has := strings.Cut(rest, ":")
	pid = strings.TrimSpace(pid)
	kid = strings.TrimSpace(kid)
	if !has || pid == "" || kid == "" {
		return "", "", false
	}
	return pid, kid, true
}

// ProviderBinding is the secret-free public view of one API provider key binding
// shared with the built-in memory service.
type ProviderBinding struct {
	BindingID string   `json:"bindingID"`
	Label     string   `json:"label"`
	Models    []string `json:"models"`
}

// ResolvedProviderBinding carries the runtime endpoint and secret for one
// provider key binding. Never serialize or persist this struct.
type ResolvedProviderBinding struct {
	BindingID string
	Label     string
	BaseURL   string
	APIKey    string
	Protocol  string
	Models    []string
}

// ProviderBindings lists all shared API provider key bindings with masked keys.
// It reads the vault dynamically so changes in the accounts pool are reflected.
func (m *Manager) ProviderBindings() []ProviderBinding {
	if m == nil {
		return []ProviderBinding{}
	}
	m.mu.Lock()
	v := m.readVaultLocked()
	m.mu.Unlock()
	out := []ProviderBinding{}
	for _, p := range v.Providers {
		for _, k := range p.Keys {
			if strings.TrimSpace(k.APIKey) == "" {
				continue
			}
			alias := strings.TrimSpace(k.Alias)
			if alias == "" {
				alias = "默认 Key"
			}
			label := p.Name
			if label == "" {
				label = p.ID
			}
			label += " · " + alias + " · " + maskAPIKey(k.APIKey)
			models := append([]string{}, p.Models...)
			if models == nil {
				models = []string{}
			}
			out = append(out, ProviderBinding{
				BindingID: providerBindingID(p.ID, k.ID),
				Label:     label,
				Models:    models,
			})
		}
	}
	return out
}

// ResolveProviderBinding resolves one provider key binding on demand. The API
// key is returned only to the in-process model caller and is never stored.
func (m *Manager) ResolveProviderBinding(bindingID string) (ResolvedProviderBinding, error) {
	if m == nil {
		return ResolvedProviderBinding{}, errors.New("accounts manager not initialized")
	}
	providerID, keyID, ok := parseProviderBindingID(strings.TrimSpace(bindingID))
	if !ok {
		return ResolvedProviderBinding{}, errors.New("invalid provider binding id")
	}
	m.mu.Lock()
	v := m.readVaultLocked()
	var prov APIProvider
	var key APIProviderKey
	found := false
	for _, p := range v.Providers {
		if p.ID != providerID {
			continue
		}
		for _, k := range p.Keys {
			if k.ID == keyID {
				prov, key, found = p, k, true
				break
			}
		}
		if found {
			break
		}
	}
	m.mu.Unlock()
	if !found || strings.TrimSpace(key.APIKey) == "" {
		return ResolvedProviderBinding{}, errors.New("provider binding not found")
	}
	baseURL := strings.TrimSpace(prov.BaseURL)
	if baseURL == "" {
		if pre, ok := findProviderPreset(prov.Preset); ok {
			baseURL = pre.DefaultBaseURL
		}
	}
	alias := strings.TrimSpace(key.Alias)
	if alias == "" {
		alias = "默认 Key"
	}
	label := prov.Name
	if label == "" {
		label = prov.ID
	}
	label += " · " + alias + " · " + maskAPIKey(key.APIKey)
	models := append([]string{}, prov.Models...)
	if models == nil {
		models = []string{}
	}
	return ResolvedProviderBinding{
		BindingID: providerBindingID(prov.ID, key.ID),
		Label:     label,
		BaseURL:   baseURL,
		APIKey:    key.APIKey,
		Protocol:  normalizeProtocol(prov.Protocol),
		Models:    models,
	}, nil
}

func providerKeyProbeCacheKey(providerID, keyID string) string {
	return providerID + ":" + keyID
}

func (p APIProvider) activeKey() (APIProviderKey, bool) {
	for _, k := range p.Keys {
		if k.Active && strings.TrimSpace(k.APIKey) != "" {
			return k, true
		}
	}
	for _, k := range p.Keys {
		if strings.TrimSpace(k.APIKey) != "" {
			return k, true
		}
	}
	return APIProviderKey{}, false
}

func (p APIProvider) nativeSlug() string {
	if s := strings.TrimSpace(p.NativeKey); s != "" {
		return s
	}
	return p.ID
}

func (m *Manager) toProviderView(p APIProvider, probes map[string]APIProviderKeyProbe) APIProviderView {
	keys := make([]APIProviderKeyView, 0, len(p.Keys))
	for _, k := range p.Keys {
		var prPtr *APIProviderKeyProbe
		if pr, ok := probes[providerKeyProbeCacheKey(p.ID, k.ID)]; ok && (pr.ReadAt != nil || pr.Status != "" || pr.Balance != "" || pr.Error != "") {
			cp := pr
			prPtr = &cp
		}
		alias := strings.TrimSpace(k.Alias)
		if alias == "" {
			alias = "默认 Key"
		}
		keys = append(keys, APIProviderKeyView{
			ID:        k.ID,
			BindingID: providerBindingID(p.ID, k.ID),
			Alias:     alias,
			MaskedKey: maskAPIKey(k.APIKey),
			Active:    k.Active,
			CreatedAt: k.CreatedAt,
			UpdatedAt: k.UpdatedAt,
			Probe:     prPtr,
		})
	}
	targets := map[string]bool{}
	for k, v := range p.Targets {
		if v {
			targets[k] = true
		}
	}
	models := append([]string{}, p.Models...)
	return APIProviderView{
		ID:        p.ID,
		Preset:    p.Preset,
		Name:      p.Name,
		Protocol:  normalizeProtocol(p.Protocol),
		BaseURL:   p.BaseURL,
		Models:    models,
		Targets:   targets,
		Keys:      keys,
		CreatedAt: p.CreatedAt,
		UpdatedAt: p.UpdatedAt,
	}
}

// seedProvidersFromHostLocked performs a one-time non-destructive discovery of existing
// host API keys (Pi auth.json api_key entries, DSH .env DEEPSEEK_API_KEY, OpenCode auth.json api entries)
// so users upgrading to the dual-section vault immediately see their configured keys without losing anything.
func (m *Manager) seedProvidersFromHostLocked(v *VaultFile) bool {
	if v.ProvidersSeeded {
		return false
	}
	v.ProvidersSeeded = true
	now := time.Now().UTC()

	addOrMerge := func(preset, id, name, nativeKey, baseURL, protocol, apiKey, target string) {
		apiKey = strings.TrimSpace(apiKey)
		if apiKey == "" {
			return
		}
		for i := range v.Providers {
			if v.Providers[i].ID == id || (nativeKey != "" && v.Providers[i].NativeKey == nativeKey) {
				if v.Providers[i].Targets == nil {
					v.Providers[i].Targets = map[string]bool{}
				}
				v.Providers[i].Targets[target] = true
				hasKey := false
				for _, k := range v.Providers[i].Keys {
					if k.APIKey == apiKey {
						hasKey = true
						break
					}
				}
				if !hasKey {
					v.Providers[i].Keys = append(v.Providers[i].Keys, APIProviderKey{
						ID:        randomShortID("key"),
						Alias:     "本机发现 Key",
						APIKey:    apiKey,
						Active:    len(v.Providers[i].Keys) == 0,
						CreatedAt: now,
						UpdatedAt: now,
					})
				}
				return
			}
		}
		v.Providers = append(v.Providers, APIProvider{
			ID:        id,
			Preset:    preset,
			Name:      name,
			Protocol:  normalizeProtocol(protocol),
			BaseURL:   baseURL,
			NativeKey: nativeKey,
			Targets:   map[string]bool{target: true},
			Keys: []APIProviderKey{{
				ID:        randomShortID("key"),
				Alias:     "默认 Key",
				APIKey:    apiKey,
				Active:    true,
				CreatedAt: now,
				UpdatedAt: now,
			}},
			CreatedAt: now,
			UpdatedAt: now,
		})
	}

	// 1. Discover DEEPSEEK_API_KEY from ~/.dsh/.env
	if dir := m.dshHomeFn(); dir != "" {
		if raw, err := os.ReadFile(filepath.Join(dir, ".env")); err == nil {
			for _, ln := range strings.Split(string(raw), "\n") {
				k, val, ok := strings.Cut(strings.TrimSpace(ln), "=")
				if ok && strings.TrimSpace(k) == "DEEPSEEK_API_KEY" {
					key := strings.Trim(strings.TrimSpace(val), `"'`)
					if key != "" {
						pre, _ := findProviderPreset("deepseek")
						addOrMerge("deepseek", "deepseek", pre.Name, "deepseek", pre.DefaultBaseURL, pre.Protocol, key, AdapterDeepSeek)
					}
				}
			}
		}
	}

	// 2. Discover api_key entries from ~/.pi/agent/auth.json (skip OAuth entries like openai-codex!)
	if dir := m.piAgentDirFn(); dir != "" {
		if raw, err := os.ReadFile(filepath.Join(dir, "auth.json")); err == nil {
			var entries map[string]map[string]any
			if json.Unmarshal(bytes.TrimSpace(raw), &entries) == nil {
				names := make([]string, 0, len(entries))
				for k := range entries {
					names = append(names, k)
				}
				sort.Strings(names)
				for _, k := range names {
					ent := entries[k]
					typ := strings.ToLower(strField(ent, "type"))
					if typ == "oauth" || strField(ent, "refresh") != "" || strField(ent, "access") != "" {
						continue
					}
					apiKey := firstNonEmptyStr(strField(ent, "key"), strField(ent, "apiKey"), strField(ent, "api_key"))
					if apiKey == "" {
						continue
					}
					preset, id, name, baseURL, proto := inferPresetFromHostKey(k)
					addOrMerge(preset, id, name, k, baseURL, proto, apiKey, AdapterPi)
				}
			}
		}
	}

	// 3. Discover api entries from ~/.local/share/opencode/auth.json
	if p := m.opencodeAuthPathFn(); p != "" {
		if raw, err := os.ReadFile(p); err == nil {
			var entries map[string]map[string]any
			if json.Unmarshal(bytes.TrimSpace(raw), &entries) == nil {
				names := make([]string, 0, len(entries))
				for k := range entries {
					names = append(names, k)
				}
				sort.Strings(names)
				for _, k := range names {
					ent := entries[k]
					typ := strings.ToLower(strField(ent, "type"))
					if typ != "" && typ != "api" && typ != "api_key" {
						continue
					}
					apiKey := firstNonEmptyStr(strField(ent, "key"), strField(ent, "apiKey"), strField(ent, "api_key"))
					if apiKey == "" {
						continue
					}
					preset, id, name, baseURL, proto := inferPresetFromHostKey(k)
					addOrMerge(preset, id, name, k, baseURL, proto, apiKey, AdapterOpenCode)
				}
			}
		}
	}

	return true
}

func inferPresetFromHostKey(hostKey string) (preset, id, name, baseURL, protocol string) {
	low := strings.ToLower(strings.TrimSpace(hostKey))
	switch {
	case strings.Contains(low, "deepseek"):
		p, _ := findProviderPreset("deepseek")
		return "deepseek", "deepseek", p.Name, p.DefaultBaseURL, p.Protocol
	case strings.Contains(low, "zai") || strings.Contains(low, "zhipu") || strings.Contains(low, "bigmodel"):
		p, _ := findProviderPreset("zai")
		return "zai", "zai", p.Name, p.DefaultBaseURL, p.Protocol
	case strings.Contains(low, "openrouter"):
		p, _ := findProviderPreset("openrouter")
		return "openrouter", "openrouter", p.Name, p.DefaultBaseURL, p.Protocol
	case strings.Contains(low, "anthropic") || strings.Contains(low, "claude"):
		p, _ := findProviderPreset("anthropic")
		return "anthropic", "anthropic", p.Name, p.DefaultBaseURL, p.Protocol
	case strings.Contains(low, "openai"):
		p, _ := findProviderPreset("openai")
		return "openai", "openai", p.Name, p.DefaultBaseURL, p.Protocol
	case strings.Contains(low, "kimi") || strings.Contains(low, "moonshot"):
		p, _ := findProviderPreset("kimi")
		return "kimi", "kimi", p.Name, p.DefaultBaseURL, p.Protocol
	case strings.Contains(low, "gemini") || strings.Contains(low, "google"):
		p, _ := findProviderPreset("gemini")
		return "gemini", "gemini", p.Name, p.DefaultBaseURL, p.Protocol
	default:
		slug := sanitizeProviderSlug(hostKey)
		return "custom", slug, hostKey, "", ProviderProtocolOpenAI
	}
}

func (m *Manager) CreateProvider(ctx context.Context, req CreateAPIProviderRequest) (APIProviderView, error) {
	apiKey := strings.TrimSpace(req.APIKey)
	if len(apiKey) < 6 {
		return APIProviderView{}, errors.New("请填写有效的 API Key")
	}
	presetID := strings.ToLower(strings.TrimSpace(req.Preset))
	if presetID == "" {
		presetID = "custom"
	}
	preset, hasPreset := findProviderPreset(presetID)
	name := strings.TrimSpace(req.Name)
	if name == "" {
		if hasPreset && presetID != "custom" {
			name = preset.Name
		} else {
			return APIProviderView{}, errors.New("请填写服务商名称")
		}
	}
	baseURL := strings.TrimRight(strings.TrimSpace(req.BaseURL), "/")
	if baseURL == "" && hasPreset {
		baseURL = preset.DefaultBaseURL
	}
	if presetID == "custom" && baseURL == "" {
		return APIProviderView{}, errors.New("自定义端点需要填写 Base URL")
	}
	proto := normalizeProtocol(req.Protocol)
	if strings.TrimSpace(req.Protocol) == "" && hasPreset && preset.Protocol != "" {
		proto = preset.Protocol
	}
	models := normalizeModelsList(req.Models)
	if len(models) == 0 && hasPreset && len(preset.DefaultModels) > 0 {
		models = append([]string{}, preset.DefaultModels...)
	}
	targets := normalizeTargetsMap(req.Targets)
	keyAlias := strings.TrimSpace(req.KeyAlias)
	if keyAlias == "" {
		keyAlias = "默认 Key"
	}

	m.mu.Lock()
	v := m.readVaultLocked()
	m.seedProvidersFromHostLocked(&v)

	baseSlug := sanitizeProviderSlug(presetID)
	if presetID == "custom" {
		baseSlug = sanitizeProviderSlug(name)
	}
	id := baseSlug
	used := map[string]bool{}
	for _, existing := range v.Providers {
		used[existing.ID] = true
	}
	if used[id] {
		id = baseSlug + "-" + shortHash([]byte(name + "|" + baseURL + "|" + time.Now().String()))[:4]
	}

	now := time.Now().UTC()
	prov := APIProvider{
		ID:       id,
		Preset:   presetID,
		Name:     name,
		Protocol: proto,
		BaseURL:  baseURL,
		Models:   models,
		Targets:  targets,
		Keys: []APIProviderKey{{
			ID:        randomShortID("key"),
			Alias:     keyAlias,
			APIKey:    apiKey,
			Active:    true,
			CreatedAt: now,
			UpdatedAt: now,
		}},
		CreatedAt: now,
		UpdatedAt: now,
	}
	v.Providers = append(v.Providers, prov)

	if err := m.syncAPIProvidersLocked(&v); err != nil {
		m.mu.Unlock()
		return APIProviderView{}, err
	}
	if err := m.writeVaultLocked(v); err != nil {
		m.mu.Unlock()
		return APIProviderView{}, err
	}
	probes := m.copyProviderProbesLocked()
	m.mu.Unlock()

	for targetID, on := range targets {
		if on {
			m.notifySwitch(targetID)
		}
	}
	return m.toProviderView(prov, probes), nil
}

func (m *Manager) UpdateProvider(ctx context.Context, id string, req UpdateAPIProviderRequest) (APIProviderView, error) {
	id = strings.TrimSpace(id)
	if id == "" {
		return APIProviderView{}, errors.New("provider id is required")
	}

	m.mu.Lock()
	v := m.readVaultLocked()
	m.seedProvidersFromHostLocked(&v)
	idx := -1
	for i := range v.Providers {
		if v.Providers[i].ID == id {
			idx = i
			break
		}
	}
	if idx < 0 {
		m.mu.Unlock()
		return APIProviderView{}, fmt.Errorf("未找到 API 服务商 %q", id)
	}

	p := v.Providers[idx]
	affected := map[string]bool{}
	for t, on := range p.Targets {
		if on {
			affected[t] = true
		}
	}

	if req.Name != nil {
		n := strings.TrimSpace(*req.Name)
		if n == "" {
			m.mu.Unlock()
			return APIProviderView{}, errors.New("服务商名称不能为空")
		}
		p.Name = n
	}
	if req.Protocol != nil {
		p.Protocol = normalizeProtocol(*req.Protocol)
	}
	if req.BaseURL != nil {
		p.BaseURL = strings.TrimRight(strings.TrimSpace(*req.BaseURL), "/")
	}
	if req.Models != nil {
		p.Models = normalizeModelsList(*req.Models)
	}
	if req.Targets != nil {
		p.Targets = normalizeTargetsMap(req.Targets)
		for t, on := range p.Targets {
			if on {
				affected[t] = true
			}
		}
	}
	p.UpdatedAt = time.Now().UTC()
	v.Providers[idx] = p

	if err := m.syncAPIProvidersLocked(&v); err != nil {
		m.mu.Unlock()
		return APIProviderView{}, err
	}
	if err := m.writeVaultLocked(v); err != nil {
		m.mu.Unlock()
		return APIProviderView{}, err
	}
	probes := m.copyProviderProbesLocked()
	m.mu.Unlock()

	for t := range affected {
		m.notifySwitch(t)
	}
	return m.toProviderView(p, probes), nil
}

func (m *Manager) DeleteProvider(ctx context.Context, id string) ([]string, error) {
	id = strings.TrimSpace(id)
	if id == "" {
		return nil, errors.New("provider id is required")
	}

	m.mu.Lock()
	v := m.readVaultLocked()
	m.seedProvidersFromHostLocked(&v)
	idx := -1
	for i := range v.Providers {
		if v.Providers[i].ID == id {
			idx = i
			break
		}
	}
	if idx < 0 {
		m.mu.Unlock()
		return nil, fmt.Errorf("未找到 API 服务商 %q", id)
	}
	removed := v.Providers[idx]
	v.Providers = append(v.Providers[:idx], v.Providers[idx+1:]...)

	removedBindings := make([]string, 0, len(removed.Keys))
	for _, k := range removed.Keys {
		delete(m.providerProbes, providerKeyProbeCacheKey(removed.ID, k.ID))
		removedBindings = append(removedBindings, providerBindingID(removed.ID, k.ID))
	}

	if err := m.syncAPIProvidersLocked(&v); err != nil {
		m.mu.Unlock()
		return nil, err
	}
	if err := m.writeVaultLocked(v); err != nil {
		m.mu.Unlock()
		return nil, err
	}
	m.mu.Unlock()

	for t, on := range removed.Targets {
		if on {
			m.notifySwitch(t)
		}
	}
	return removedBindings, nil
}

func (m *Manager) AddProviderKey(ctx context.Context, providerID string, req AddAPIProviderKeyRequest) (APIProviderView, error) {
	apiKey := strings.TrimSpace(req.APIKey)
	if len(apiKey) < 6 {
		return APIProviderView{}, errors.New("请填写有效的 API Key")
	}

	m.mu.Lock()
	v := m.readVaultLocked()
	m.seedProvidersFromHostLocked(&v)
	idx := -1
	for i := range v.Providers {
		if v.Providers[i].ID == providerID {
			idx = i
			break
		}
	}
	if idx < 0 {
		m.mu.Unlock()
		return APIProviderView{}, fmt.Errorf("未找到 API 服务商 %q", providerID)
	}

	p := v.Providers[idx]
	now := time.Now().UTC()
	alias := strings.TrimSpace(req.Alias)
	if alias == "" {
		alias = fmt.Sprintf("备用 Key %d", len(p.Keys)+1)
	}
	makeActive := req.Active || len(p.Keys) == 0
	if makeActive {
		for i := range p.Keys {
			p.Keys[i].Active = false
		}
	}
	p.Keys = append(p.Keys, APIProviderKey{
		ID:        randomShortID("key"),
		Alias:     alias,
		APIKey:    apiKey,
		Active:    makeActive,
		CreatedAt: now,
		UpdatedAt: now,
	})
	p.UpdatedAt = now
	v.Providers[idx] = p

	if err := m.syncAPIProvidersLocked(&v); err != nil {
		m.mu.Unlock()
		return APIProviderView{}, err
	}
	if err := m.writeVaultLocked(v); err != nil {
		m.mu.Unlock()
		return APIProviderView{}, err
	}
	probes := m.copyProviderProbesLocked()
	m.mu.Unlock()

	if makeActive {
		for t, on := range p.Targets {
			if on {
				m.notifySwitch(t)
			}
		}
	}
	return m.toProviderView(p, probes), nil
}

func (m *Manager) UpdateProviderKey(ctx context.Context, providerID, keyID string, req UpdateAPIProviderKeyRequest) (APIProviderView, error) {
	m.mu.Lock()
	v := m.readVaultLocked()
	m.seedProvidersFromHostLocked(&v)
	pIdx := -1
	for i := range v.Providers {
		if v.Providers[i].ID == providerID {
			pIdx = i
			break
		}
	}
	if pIdx < 0 {
		m.mu.Unlock()
		return APIProviderView{}, fmt.Errorf("未找到 API 服务商 %q", providerID)
	}
	p := v.Providers[pIdx]
	kIdx := -1
	for i := range p.Keys {
		if p.Keys[i].ID == keyID {
			kIdx = i
			break
		}
	}
	if kIdx < 0 {
		m.mu.Unlock()
		return APIProviderView{}, fmt.Errorf("未找到 Key %q", keyID)
	}

	now := time.Now().UTC()
	needSync := false
	if req.Alias != nil {
		p.Keys[kIdx].Alias = strings.TrimSpace(*req.Alias)
	}
	if req.APIKey != nil {
		nk := strings.TrimSpace(*req.APIKey)
		if len(nk) < 6 {
			m.mu.Unlock()
			return APIProviderView{}, errors.New("API Key 格式无效")
		}
		p.Keys[kIdx].APIKey = nk
		delete(m.providerProbes, providerKeyProbeCacheKey(providerID, keyID))
		if p.Keys[kIdx].Active {
			needSync = true
		}
	}
	if req.Active != nil && *req.Active {
		for i := range p.Keys {
			p.Keys[i].Active = i == kIdx
		}
		needSync = true
	}
	p.Keys[kIdx].UpdatedAt = now
	p.UpdatedAt = now
	v.Providers[pIdx] = p

	if needSync {
		if err := m.syncAPIProvidersLocked(&v); err != nil {
			m.mu.Unlock()
			return APIProviderView{}, err
		}
	}
	if err := m.writeVaultLocked(v); err != nil {
		m.mu.Unlock()
		return APIProviderView{}, err
	}
	probes := m.copyProviderProbesLocked()
	m.mu.Unlock()

	if needSync {
		for t, on := range p.Targets {
			if on {
				m.notifySwitch(t)
			}
		}
	}
	return m.toProviderView(p, probes), nil
}

func (m *Manager) DeleteProviderKey(ctx context.Context, providerID, keyID string) (APIProviderView, string, error) {
	m.mu.Lock()
	v := m.readVaultLocked()
	m.seedProvidersFromHostLocked(&v)
	pIdx := -1
	for i := range v.Providers {
		if v.Providers[i].ID == providerID {
			pIdx = i
			break
		}
	}
	if pIdx < 0 {
		m.mu.Unlock()
		return APIProviderView{}, "", fmt.Errorf("未找到 API 服务商 %q", providerID)
	}
	p := v.Providers[pIdx]
	kIdx := -1
	for i := range p.Keys {
		if p.Keys[i].ID == keyID {
			kIdx = i
			break
		}
	}
	if kIdx < 0 {
		m.mu.Unlock()
		return APIProviderView{}, "", fmt.Errorf("未找到 Key %q", keyID)
	}

	wasActive := p.Keys[kIdx].Active
	p.Keys = append(p.Keys[:kIdx], p.Keys[kIdx+1:]...)
	delete(m.providerProbes, providerKeyProbeCacheKey(providerID, keyID))
	if wasActive && len(p.Keys) > 0 {
		p.Keys[0].Active = true
	}
	p.UpdatedAt = time.Now().UTC()
	v.Providers[pIdx] = p

	if err := m.syncAPIProvidersLocked(&v); err != nil {
		m.mu.Unlock()
		return APIProviderView{}, "", err
	}
	if err := m.writeVaultLocked(v); err != nil {
		m.mu.Unlock()
		return APIProviderView{}, "", err
	}
	probes := m.copyProviderProbesLocked()
	m.mu.Unlock()

	if wasActive {
		for t, on := range p.Targets {
			if on {
				m.notifySwitch(t)
			}
		}
	}
	return m.toProviderView(p, probes), providerBindingID(providerID, keyID), nil
}

// ProbeProviderKey tests connectivity and fetches real-time balance (when supported, e.g. DeepSeek / OpenRouter).
func (m *Manager) ProbeProviderKey(ctx context.Context, providerID, keyID string) (APIProviderView, error) {
	m.mu.Lock()
	v := m.readVaultLocked()
	m.seedProvidersFromHostLocked(&v)
	var prov APIProvider
	var key APIProviderKey
	found := false
	for _, p := range v.Providers {
		if p.ID != providerID {
			continue
		}
		for _, k := range p.Keys {
			if k.ID == keyID {
				prov = p
				key = k
				found = true
				break
			}
		}
	}
	m.mu.Unlock()
	if !found {
		return APIProviderView{}, fmt.Errorf("未找到服务商或 Key (%s/%s)", providerID, keyID)
	}

	probe := m.probeProviderKeyHTTP(ctx, prov, key.APIKey)

	m.mu.Lock()
	m.providerProbes[providerKeyProbeCacheKey(providerID, keyID)] = probe
	v = m.readVaultLocked()
	probes := m.copyProviderProbesLocked()
	var latest APIProvider
	for _, p := range v.Providers {
		if p.ID == providerID {
			latest = p
			break
		}
	}
	m.mu.Unlock()

	return m.toProviderView(latest, probes), nil
}

func isOfficialDeepSeekURL(baseURL string) bool {
	u := strings.ToLower(strings.TrimRight(strings.TrimSpace(baseURL), "/"))
	return u == "" || u == "https://api.deepseek.com" || u == "https://api.deepseek.com/v1"
}

func (m *Manager) probeProviderKeyHTTP(ctx context.Context, prov APIProvider, apiKey string) APIProviderKeyProbe {
	now := time.Now().UTC()
	start := time.Now()
	reqCtx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()

	base := strings.TrimRight(strings.TrimSpace(prov.BaseURL), "/")

	// 1. DeepSeek official balance API
	if prov.Preset == "deepseek" && isOfficialDeepSeekURL(base) {
		dsBase := strings.TrimRight(m.deepseekBaseURL, "/")
		if dsBase == "" {
			dsBase = "https://api.deepseek.com"
		}
		req, err := http.NewRequestWithContext(reqCtx, http.MethodGet, dsBase+"/user/balance", nil)
		if err != nil {
			return APIProviderKeyProbe{Error: err.Error(), ReadAt: &now}
		}
		req.Header.Set("Authorization", "Bearer "+apiKey)
		req.Header.Set("Accept", "application/json")
		resp, err := m.httpClient.Do(req)
		lat := time.Since(start).Milliseconds()
		if err != nil {
			return APIProviderKeyProbe{Error: fmt.Sprintf("连接失败: %v", err), LatencyMs: lat, ReadAt: &now}
		}
		defer resp.Body.Close()
		body, _ := io.ReadAll(io.LimitReader(resp.Body, 128<<10))
		if resp.StatusCode == http.StatusUnauthorized || resp.StatusCode == http.StatusForbidden {
			return APIProviderKeyProbe{Error: "API Key 无效或已失效", Invalid: true, LatencyMs: lat, ReadAt: &now}
		}
		if resp.StatusCode < 200 || resp.StatusCode >= 300 {
			return APIProviderKeyProbe{Error: fmt.Sprintf("上游返回 HTTP %d", resp.StatusCode), LatencyMs: lat, ReadAt: &now}
		}
		var r struct {
			BalanceInfos []struct {
				Currency     string `json:"currency"`
				TotalBalance string `json:"total_balance"`
			} `json:"balance_infos"`
		}
		if json.Unmarshal(body, &r) == nil && len(r.BalanceInfos) > 0 {
			for _, info := range r.BalanceInfos {
				if tot, err := strconv.ParseFloat(strings.TrimSpace(info.TotalBalance), 64); err == nil {
					sym := "¥"
					if strings.EqualFold(info.Currency, "USD") {
						sym = "$"
					}
					disp := fmt.Sprintf("%s%.2f", sym, tot)
					return APIProviderKeyProbe{Balance: disp, Status: fmt.Sprintf("连通 · %dms", lat), LatencyMs: lat, ReadAt: &now}
				}
			}
		}
		return APIProviderKeyProbe{Status: fmt.Sprintf("连通 · %dms", lat), LatencyMs: lat, ReadAt: &now}
	}

	// 2. OpenRouter credits API
	if prov.Preset == "openrouter" && (base == "" || strings.Contains(strings.ToLower(base), "openrouter.ai")) {
		orBase := base
		if orBase == "" {
			orBase = "https://openrouter.ai/api/v1"
		}
		req, err := http.NewRequestWithContext(reqCtx, http.MethodGet, orBase+"/credits", nil)
		if err != nil {
			return APIProviderKeyProbe{Error: err.Error(), ReadAt: &now}
		}
		req.Header.Set("Authorization", "Bearer "+apiKey)
		req.Header.Set("Accept", "application/json")
		resp, err := m.httpClient.Do(req)
		lat := time.Since(start).Milliseconds()
		if err != nil {
			return APIProviderKeyProbe{Error: fmt.Sprintf("连接失败: %v", err), LatencyMs: lat, ReadAt: &now}
		}
		defer resp.Body.Close()
		body, _ := io.ReadAll(io.LimitReader(resp.Body, 128<<10))
		if resp.StatusCode == http.StatusUnauthorized || resp.StatusCode == http.StatusForbidden {
			return APIProviderKeyProbe{Error: "OpenRouter Key 无效", Invalid: true, LatencyMs: lat, ReadAt: &now}
		}
		if resp.StatusCode >= 200 && resp.StatusCode < 300 {
			var r struct {
				Data struct {
					TotalCredits float64 `json:"total_credits"`
					TotalUsage   float64 `json:"total_usage"`
				} `json:"data"`
			}
			if json.Unmarshal(body, &r) == nil {
				rem := r.Data.TotalCredits - r.Data.TotalUsage
				if rem < 0 {
					rem = 0
				}
				return APIProviderKeyProbe{
					Balance:   fmt.Sprintf("$%.2f", rem),
					Status:    fmt.Sprintf("连通 · %dms", lat),
					LatencyMs: lat,
					ReadAt:    &now,
				}
			}
			return APIProviderKeyProbe{Status: fmt.Sprintf("连通 · %dms", lat), LatencyMs: lat, ReadAt: &now}
		}
	}

	// 3. Generic OpenAI / Anthropic compatible `/models` probe
	if base == "" {
		return APIProviderKeyProbe{Status: "已保存（未配置 Base URL）", ReadAt: &now}
	}
	endpoint := base + "/models"
	if prov.Protocol == ProviderProtocolAnthropic && !strings.HasSuffix(base, "/v1") {
		endpoint = base + "/v1/models"
	}
	req, err := http.NewRequestWithContext(reqCtx, http.MethodGet, endpoint, nil)
	if err != nil {
		return APIProviderKeyProbe{Error: err.Error(), ReadAt: &now}
	}
	if prov.Protocol == ProviderProtocolAnthropic {
		req.Header.Set("x-api-key", apiKey)
		req.Header.Set("anthropic-version", "2023-06-01")
	} else {
		req.Header.Set("Authorization", "Bearer "+apiKey)
	}
	req.Header.Set("Accept", "application/json")
	resp, err := m.httpClient.Do(req)
	lat := time.Since(start).Milliseconds()
	if err != nil {
		return APIProviderKeyProbe{Error: fmt.Sprintf("连接失败: %v", err), LatencyMs: lat, ReadAt: &now}
	}
	defer resp.Body.Close()
	body, _ := io.ReadAll(io.LimitReader(resp.Body, 256<<10))
	if resp.StatusCode == http.StatusUnauthorized || resp.StatusCode == http.StatusForbidden {
		return APIProviderKeyProbe{Error: "API Key 无效或无权限", Invalid: true, LatencyMs: lat, ReadAt: &now}
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return APIProviderKeyProbe{Error: fmt.Sprintf("探测返回 HTTP %d", resp.StatusCode), LatencyMs: lat, ReadAt: &now}
	}
	var modelsResp struct {
		Data []any `json:"data"`
	}
	if json.Unmarshal(body, &modelsResp) == nil && len(modelsResp.Data) > 0 {
		return APIProviderKeyProbe{
			Status:    fmt.Sprintf("连通 · %dms · %d 个模型", lat, len(modelsResp.Data)),
			LatencyMs: lat,
			ReadAt:    &now,
		}
	}
	return APIProviderKeyProbe{Status: fmt.Sprintf("连通 · %dms", lat), LatencyMs: lat, ReadAt: &now}
}

func (m *Manager) copyProviderProbesLocked() map[string]APIProviderKeyProbe {
	out := make(map[string]APIProviderKeyProbe, len(m.providerProbes))
	for k, v := range m.providerProbes {
		out[k] = v
	}
	return out
}

// =========================================================================
// Safe Incremental Sync into BYOK CLI Native Config Files
// =========================================================================

func (m *Manager) syncAPIProvidersLocked(v *VaultFile) error {
	if v.ProviderApplied == nil {
		v.ProviderApplied = map[string][]string{}
	}
	syncers := allProviderTargetSyncers()
	// Deterministic target order
	ids := make([]string, 0, len(syncers))
	for id := range syncers {
		ids = append(ids, id)
	}
	sort.Strings(ids)

	for _, targetID := range ids {
		s := syncers[targetID]
		nextOwned, err := s.sync(m, v.Providers, v.ProviderApplied[targetID])
		if err != nil {
			return fmt.Errorf("同步到 %s 失败: %w", targetID, err)
		}
		if len(nextOwned) == 0 {
			delete(v.ProviderApplied, targetID)
		} else {
			v.ProviderApplied[targetID] = nextOwned
		}
	}
	return nil
}

func readJSONObjectFile(path string) map[string]any {
	raw, err := os.ReadFile(path)
	if err != nil || len(bytes.TrimSpace(raw)) == 0 {
		return map[string]any{}
	}
	var doc map[string]any
	if json.Unmarshal(raw, &doc) != nil || doc == nil {
		return map[string]any{}
	}
	return doc
}

func writeJSONObjectFile(path string, doc map[string]any) error {
	out, err := json.MarshalIndent(doc, "", "  ")
	if err != nil {
		return err
	}
	return writeFileAtomic(path, append(out, '\n'), 0o600)
}

func needsPiModelsEntry(p APIProvider) bool {
	if p.BaseURL == "" {
		return false
	}
	if p.Preset == "custom" {
		return true
	}
	pre, ok := findProviderPreset(p.Preset)
	if !ok {
		return true
	}
	if !strings.EqualFold(strings.TrimRight(p.BaseURL, "/"), strings.TrimRight(pre.DefaultBaseURL, "/")) {
		return true
	}
	return len(p.Models) > 0 && p.Preset != "anthropic" && p.Preset != "openai"
}

// syncPiProviders incrementally updates ~/.pi/agent/auth.json and ~/.pi/agent/models.json
// without disturbing non-owned entries (such as openai-codex OAuth or magpie gateway).
func syncPiProviders(m *Manager, providers []APIProvider, prevOwned []string) ([]string, error) {
	dir := m.piAgentDirFn()
	if dir == "" {
		return prevOwned, nil
	}
	desired := map[string]APIProvider{}
	var desiredKeys []string
	for _, p := range providers {
		if !p.Targets[AdapterPi] {
			continue
		}
		if _, ok := p.activeKey(); !ok {
			continue
		}
		slug := p.nativeSlug()
		desired[slug] = p
		desiredKeys = append(desiredKeys, slug)
	}
	sort.Strings(desiredKeys)

	// Nothing synced previously and nothing desired now -> don't touch host files at all.
	if len(desiredKeys) == 0 && len(prevOwned) == 0 {
		return nil, nil
	}

	authPath := filepath.Join(dir, "auth.json")
	authDoc := readJSONObjectFile(authPath)
	for _, old := range prevOwned {
		if _, keep := desired[old]; !keep {
			delete(authDoc, old)
		}
	}
	for _, slug := range desiredKeys {
		p := desired[slug]
		k, _ := p.activeKey()
		authDoc[slug] = map[string]any{
			"type": "api_key",
			"key":  k.APIKey,
		}
	}
	if err := writeJSONObjectFile(authPath, authDoc); err != nil {
		return prevOwned, err
	}

	// Update models.json only for custom endpoints / non-default baseURLs, or to clean up previously owned entries.
	modelsPath := filepath.Join(dir, "models.json")
	modelsDoc := readJSONObjectFile(modelsPath)
	provMap, _ := modelsDoc["providers"].(map[string]any)
	modelsChanged := false
	for _, old := range prevOwned {
		if p, keep := desired[old]; !keep || !needsPiModelsEntry(p) {
			if provMap != nil {
				if _, exists := provMap[old]; exists {
					delete(provMap, old)
					modelsChanged = true
				}
			}
		}
	}
	for _, slug := range desiredKeys {
		p := desired[slug]
		if !needsPiModelsEntry(p) {
			continue
		}
		if provMap == nil {
			provMap = map[string]any{}
		}
		k, _ := p.activeKey()
		modelObjs := make([]map[string]any, 0, len(p.Models))
		for _, mid := range p.Models {
			modelObjs = append(modelObjs, map[string]any{
				"id":   mid,
				"name": mid,
			})
		}
		entry := map[string]any{
			"baseUrl": p.BaseURL,
			"apiKey":  k.APIKey,
			"api":     normalizeProtocol(p.Protocol),
		}
		if len(modelObjs) > 0 {
			entry["models"] = modelObjs
		}
		provMap[slug] = entry
		modelsChanged = true
	}
	if modelsChanged {
		modelsDoc["providers"] = provMap
		if err := writeJSONObjectFile(modelsPath, modelsDoc); err != nil {
			return prevOwned, err
		}
	}

	return desiredKeys, nil
}

func dshEnvKeyForProvider(p APIProvider) string {
	if p.Preset == "deepseek" && isOfficialDeepSeekURL(p.BaseURL) {
		return "DEEPSEEK_API_KEY"
	}
	slug := strings.ToUpper(strings.ReplaceAll(sanitizeProviderSlug(p.ID), "-", "_"))
	return "CLOWDER_PROV_" + slug + "_KEY"
}

// syncDSHProviders updates ~/.dsh/.env and surgical marker blocks in ~/.dsh/settings.yaml
// while preserving unrelated env vars and existing providers (such as magpie).
func syncDSHProviders(m *Manager, providers []APIProvider, prevOwned []string) ([]string, error) {
	dir := m.dshHomeFn()
	if dir == "" {
		return prevOwned, nil
	}
	desiredEnv := map[string]string{}
	desiredYAML := map[string]APIProvider{}
	var ownedTokens []string

	for _, p := range providers {
		if !p.Targets[AdapterDeepSeek] {
			continue
		}
		k, ok := p.activeKey()
		if !ok {
			continue
		}
		envKey := dshEnvKeyForProvider(p)
		desiredEnv[envKey] = k.APIKey
		ownedTokens = append(ownedTokens, "env:"+envKey)
		if !(p.Preset == "deepseek" && isOfficialDeepSeekURL(p.BaseURL)) && p.BaseURL != "" {
			slug := sanitizeProviderSlug(p.ID)
			desiredYAML[slug] = p
			ownedTokens = append(ownedTokens, "yaml:"+slug)
		}
	}
	sort.Strings(ownedTokens)

	if len(ownedTokens) == 0 && len(prevOwned) == 0 {
		return nil, nil
	}

	// 1. Update ~/.dsh/.env safely
	prevEnvKeys := map[string]bool{}
	prevYAMLSlugs := map[string]bool{}
	for _, tok := range prevOwned {
		if strings.HasPrefix(tok, "env:") {
			prevEnvKeys[strings.TrimPrefix(tok, "env:")] = true
		} else if strings.HasPrefix(tok, "yaml:") {
			prevYAMLSlugs[strings.TrimPrefix(tok, "yaml:")] = true
		}
	}

	envPath := filepath.Join(dir, ".env")
	var envLines []string
	writtenEnv := map[string]bool{}
	if raw, err := os.ReadFile(envPath); err == nil {
		for _, ln := range strings.Split(strings.TrimRight(string(raw), "\n"), "\n") {
			k, _, ok := strings.Cut(strings.TrimSpace(ln), "=")
			keyName := strings.TrimSpace(k)
			if ok && keyName != "" {
				if newVal, want := desiredEnv[keyName]; want {
					envLines = append(envLines, keyName+"="+newVal)
					writtenEnv[keyName] = true
					continue
				}
				if prevEnvKeys[keyName] {
					// Previously owned by clowder, now removed -> drop cleanly
					continue
				}
			}
			if ln != "" {
				envLines = append(envLines, ln)
			}
		}
	}
	var remainingEnvKeys []string
	for k := range desiredEnv {
		if !writtenEnv[k] {
			remainingEnvKeys = append(remainingEnvKeys, k)
		}
	}
	sort.Strings(remainingEnvKeys)
	for _, k := range remainingEnvKeys {
		envLines = append(envLines, k+"="+desiredEnv[k])
	}
	if len(envLines) > 0 || len(prevEnvKeys) > 0 {
		content := ""
		if len(envLines) > 0 {
			content = strings.Join(envLines, "\n") + "\n"
		}
		if err := writeFileAtomic(envPath, []byte(content), 0o600); err != nil {
			return prevOwned, err
		}
	}

	// 2. Surgically update ~/.dsh/settings.yaml for custom / non-official providers
	if len(desiredYAML) > 0 || len(prevYAMLSlugs) > 0 {
		settingsPath := filepath.Join(dir, "settings.yaml")
		if err := patchDSHSettingsYAML(settingsPath, desiredYAML); err != nil {
			return prevOwned, err
		}
	}

	return ownedTokens, nil
}

const (
	dshYAMLBeginMarker = "    # clowder:begin api-providers"
	dshYAMLEndMarker   = "    # clowder:end api-providers"
)

func renderDSHProvidersYAMLBlock(desired map[string]APIProvider) string {
	if len(desired) == 0 {
		return ""
	}
	slugs := make([]string, 0, len(desired))
	for s := range desired {
		slugs = append(slugs, s)
	}
	sort.Strings(slugs)

	var b strings.Builder
	b.WriteString(dshYAMLBeginMarker + "\n")
	for _, slug := range slugs {
		p := desired[slug]
		envKey := dshEnvKeyForProvider(p)
		b.WriteString(fmt.Sprintf("    clowder-%s:\n", slug))
		b.WriteString(fmt.Sprintf("      displayName: %q\n", p.Name))
		b.WriteString(fmt.Sprintf("      apiKeyEnv: %s\n", envKey))
		b.WriteString(fmt.Sprintf("      api: %s\n", normalizeProtocol(p.Protocol)))
		b.WriteString(fmt.Sprintf("      baseURL: %s\n", p.BaseURL))
		if len(p.Models) > 0 {
			b.WriteString("      models:\n")
			for _, mid := range p.Models {
				b.WriteString(fmt.Sprintf("        - id: %s\n", mid))
				b.WriteString(fmt.Sprintf("          name: %q\n", mid))
			}
		}
	}
	b.WriteString(dshYAMLEndMarker + "\n")
	return b.String()
}

func patchDSHSettingsYAML(path string, desired map[string]APIProvider) error {
	rawBytes, _ := os.ReadFile(path)
	raw := string(rawBytes)
	block := renderDSHProvidersYAMLBlock(desired)

	// Strip any existing clowder marker block first.
	cleaned := stripMarkerBlock(raw, dshYAMLBeginMarker, dshYAMLEndMarker)
	if block == "" {
		if cleaned == raw {
			return nil
		}
		return writeFileAtomic(path, []byte(cleaned), 0o600)
	}

	// If `llm-pi-ai:` and `  providers:` already exist, insert right after `  providers:\n`.
	lines := strings.Split(cleaned, "\n")
	inLLM := false
	insertIdx := -1
	for i, ln := range lines {
		trimmed := strings.TrimSpace(ln)
		if !strings.HasPrefix(ln, " ") && !strings.HasPrefix(ln, "\t") && trimmed != "" && !strings.HasPrefix(trimmed, "#") {
			inLLM = strings.HasPrefix(trimmed, "llm-pi-ai:")
		}
		if inLLM && strings.HasPrefix(ln, "  providers:") {
			insertIdx = i + 1
			break
		}
	}

	var out string
	if insertIdx >= 0 {
		before := strings.Join(lines[:insertIdx], "\n")
		after := strings.Join(lines[insertIdx:], "\n")
		if after != "" && !strings.HasPrefix(after, "\n") {
			out = before + "\n" + block + after
		} else {
			out = before + "\n" + block + after
		}
	} else {
		base := strings.TrimRight(cleaned, "\n")
		if base != "" {
			base += "\n\n"
		}
		out = base + "llm-pi-ai:\n  providers:\n" + block
	}
	if !strings.HasSuffix(out, "\n") {
		out += "\n"
	}
	return writeFileAtomic(path, []byte(out), 0o600)
}

func stripMarkerBlock(text, beginMarker, endMarker string) string {
	lines := strings.Split(text, "\n")
	out := make([]string, 0, len(lines))
	skip := false
	for _, ln := range lines {
		if strings.TrimSpace(ln) == strings.TrimSpace(beginMarker) {
			skip = true
			continue
		}
		if skip {
			if strings.TrimSpace(ln) == strings.TrimSpace(endMarker) {
				skip = false
			}
			continue
		}
		out = append(out, ln)
	}
	return strings.Join(out, "\n")
}

// syncOpenCodeProviders incrementally updates ~/.local/share/opencode/auth.json
// without disturbing non-owned entries.
func syncOpenCodeProviders(m *Manager, providers []APIProvider, prevOwned []string) ([]string, error) {
	p := m.opencodeAuthPathFn()
	if p == "" {
		return prevOwned, nil
	}
	desired := map[string]APIProvider{}
	var desiredKeys []string
	for _, prov := range providers {
		if !prov.Targets[AdapterOpenCode] {
			continue
		}
		if _, ok := prov.activeKey(); !ok {
			continue
		}
		slug := prov.nativeSlug()
		desired[slug] = prov
		desiredKeys = append(desiredKeys, slug)
	}
	sort.Strings(desiredKeys)

	if len(desiredKeys) == 0 && len(prevOwned) == 0 {
		return nil, nil
	}

	doc := readJSONObjectFile(p)
	for _, old := range prevOwned {
		if _, keep := desired[old]; !keep {
			delete(doc, old)
		}
	}
	for _, slug := range desiredKeys {
		prov := desired[slug]
		k, _ := prov.activeKey()
		entry := map[string]any{
			"type": "api",
			"key":  k.APIKey,
		}
		if prov.BaseURL != "" && prov.Preset == "custom" {
			entry["baseURL"] = prov.BaseURL
		}
		doc[slug] = entry
	}
	if err := writeJSONObjectFile(p, doc); err != nil {
		return prevOwned, err
	}
	return desiredKeys, nil
}

// prepareProviderKeyRuntime materializes an isolated runtime environment when a member
// is independently bound to a specific API provider key (`accountId = "provkey:<providerId>:<keyId>"`).
func (m *Manager) prepareProviderKeyRuntime(adapter, providerID, keyID string) (PreparedRuntime, error) {
	m.mu.Lock()
	v := m.readVaultLocked()
	m.seedProvidersFromHostLocked(&v)
	var prov APIProvider
	var key APIProviderKey
	found := false
	for _, p := range v.Providers {
		if p.ID != providerID {
			continue
		}
		for _, k := range p.Keys {
			if k.ID == keyID {
				prov = p
				key = k
				found = true
				break
			}
		}
	}
	m.mu.Unlock()

	if !found || strings.TrimSpace(key.APIKey) == "" {
		return PreparedRuntime{}, fmt.Errorf("成员绑定的 API 密钥 (%s) 不存在或已移除，请在「设置 → 店里的猫」重新选择", providerBindingID(providerID, keyID))
	}

	alias := prov.Name
	if strings.TrimSpace(key.Alias) != "" && key.Alias != "默认 Key" {
		alias = prov.Name + " · " + key.Alias
	}
	bindingID := providerBindingID(providerID, keyID)
	profileDir := m.accountProfileDir(adapter, "provkey-"+providerID+"-"+keyID)

	switch adapter {
	case AdapterDeepSeek:
		envKey := dshEnvKeyForProvider(prov)
		return PreparedRuntime{
			AccountID:    bindingID,
			AccountAlias: alias,
			ExtraEnv:     map[string]string{envKey: key.APIKey},
		}, nil

	case AdapterPi:
		if err := os.MkdirAll(profileDir, 0o700); err != nil {
			return PreparedRuntime{}, err
		}
		hostDir := m.piAgentDirFn()
		symlinkHostItems(hostDir, profileDir, "settings.json", "models.json", "extensions", "skills", "AGENTS.md", "prompts")
		authDoc := map[string]any{}
		if hostDir != "" {
			authDoc = readJSONObjectFile(filepath.Join(hostDir, "auth.json"))
		}
		authDoc[prov.nativeSlug()] = map[string]any{
			"type": "api_key",
			"key":  key.APIKey,
		}
		if err := writeJSONObjectFile(filepath.Join(profileDir, "auth.json"), authDoc); err != nil {
			return PreparedRuntime{}, err
		}
		return PreparedRuntime{
			AccountID:    bindingID,
			AccountAlias: alias,
			ProfileDir:   profileDir,
			ExtraEnv:     map[string]string{"PI_CODING_AGENT_DIR": profileDir},
		}, nil

	case AdapterOpenCode:
		ocDir := filepath.Join(profileDir, "opencode")
		if err := os.MkdirAll(ocDir, 0o700); err != nil {
			return PreparedRuntime{}, err
		}
		authDoc := map[string]any{}
		if hostAuth := m.opencodeAuthPathFn(); hostAuth != "" {
			authDoc = readJSONObjectFile(hostAuth)
		}
		authDoc[prov.nativeSlug()] = map[string]any{
			"type": "api",
			"key":  key.APIKey,
		}
		if err := writeJSONObjectFile(filepath.Join(ocDir, "auth.json"), authDoc); err != nil {
			return PreparedRuntime{}, err
		}
		return PreparedRuntime{
			AccountID:    bindingID,
			AccountAlias: alias,
			ProfileDir:   profileDir,
			ExtraEnv:     map[string]string{"XDG_DATA_HOME": profileDir},
		}, nil

	default:
		if ps, ok := snapshotPluginProviderSyncers()[strings.ToLower(strings.TrimSpace(adapter))]; ok && ps.PrepareProviderKeyRuntime != nil {
			env, strip, err := ps.PrepareProviderKeyRuntime(prov, key, profileDir)
			if err != nil {
				return PreparedRuntime{}, err
			}
			return PreparedRuntime{
				AccountID:    bindingID,
				AccountAlias: alias,
				ProfileDir:   profileDir,
				ExtraEnv:     env,
				StripEnv:     strip,
			}, nil
		}
		return PreparedRuntime{}, fmt.Errorf("CLI %q 暂不支持绑定 API 服务商密钥", adapter)
	}
}
