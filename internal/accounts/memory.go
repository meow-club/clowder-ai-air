package accounts

import (
	"errors"
	"strings"
)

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
