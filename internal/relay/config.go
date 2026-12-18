package relay

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"
)

var (
	ErrInvalidRelayURL = errors.New("invalid relay url")
	ErrClientNotFound  = errors.New("paired client not found")
)

const (
	pairingTTL         = 5 * time.Minute
	pairingMaxFailures = 5
)

// PairedClient represents an authorized remote browser/phone identity.
type PairedClient struct {
	ClientID   string `json:"clientId"`
	Name       string `json:"name"`
	SignPub    string `json:"signPub"`
	PairedAt   string `json:"pairedAt"`
	LastSeenAt string `json:"lastSeenAt,omitempty"`
}

// Config is persisted at <dataDir>/relay.json (0600) — zero SQLite schema changes.
type Config struct {
	Enabled    bool           `json:"enabled"`
	RelayURL   string         `json:"relayUrl"`
	Token      string         `json:"token,omitempty"`
	DeviceName string         `json:"deviceName"`
	IdentityD  string         `json:"identityD"` // b64u 32-byte ECDSA P-256 private scalar
	Clients    []PairedClient `json:"clients,omitempty"`
}

// ActivePairing describes an ephemeral one-time QR pairing session.
type ActivePairing struct {
	URL        string `json:"url"`
	QRSVG      string `json:"qrSvg"`
	ExpiresAt  string `json:"expiresAt"`
	DeviceID   string `json:"deviceId"`
	DeviceName string `json:"deviceName"`
	Fingerprint string `json:"fingerprint"`
}

// StatusView is the safe public snapshot returned to the UI and CLI (never leaks private scalar or raw token).
type StatusView struct {
	Enabled       bool           `json:"enabled"`
	Connected     bool           `json:"connected"`
	LastError     string         `json:"lastError,omitempty"`
	RelayURL      string         `json:"relayUrl"`
	HasToken      bool           `json:"hasToken"`
	DeviceID      string         `json:"deviceId"`
	Fingerprint   string         `json:"fingerprint"`
	DeviceName    string         `json:"deviceName"`
	ActiveSessions int           `json:"activeSessions"`
	Clients       []PairedClient `json:"clients"`
}

// DefaultConfigPathForDB returns <dbDir>/relay.json alongside clowder.db.
func DefaultConfigPathForDB(dbPath string) string {
	abs, err := filepath.Abs(dbPath)
	if err != nil {
		abs = dbPath
	}
	return filepath.Join(filepath.Dir(abs), "relay.json")
}

type pairingTicket struct {
	secret    []byte
	expiresAt time.Time
	failures  int
}

type configStore struct {
	mu       sync.RWMutex
	path     string
	cfg      Config
	identity *IdentityKey
	ticket   *pairingTicket
}

func newConfigStore(path string) (*configStore, error) {
	cs := &configStore{path: path}
	if err := cs.loadOrInit(); err != nil {
		return nil, err
	}
	return cs, nil
}

func defaultDeviceName() string {
	host, err := os.Hostname()
	if err != nil || strings.TrimSpace(host) == "" {
		return "我的电脑"
	}
	host = strings.TrimSuffix(host, ".local")
	return strings.TrimSpace(host)
}

func (cs *configStore) loadOrInit() error {
	cs.mu.Lock()
	defer cs.mu.Unlock()

	data, err := os.ReadFile(cs.path)
	if err == nil && len(data) > 0 {
		var cfg Config
		if err := json.Unmarshal(data, &cfg); err == nil && strings.TrimSpace(cfg.IdentityD) != "" {
			rawD, decErr := DecodeB64U(cfg.IdentityD)
			if decErr == nil {
				id, keyErr := ParseIdentityPrivateKey(rawD)
				if keyErr == nil {
					if strings.TrimSpace(cfg.DeviceName) == "" {
						cfg.DeviceName = defaultDeviceName()
					}
					cs.cfg = cfg
					cs.identity = id
					return nil
				}
			}
		}
	}

	id, err := GenerateIdentityKey()
	if err != nil {
		return err
	}
	cs.identity = id
	cs.cfg = Config{
		Enabled:    false,
		DeviceName: defaultDeviceName(),
		IdentityD:  B64U(id.PrivateBytes()),
		Clients:    []PairedClient{},
	}
	return cs.saveLocked()
}

func (cs *configStore) saveLocked() error {
	if cs.path == "" {
		return nil
	}
	if err := os.MkdirAll(filepath.Dir(cs.path), 0o700); err != nil {
		return err
	}
	raw, err := json.MarshalIndent(cs.cfg, "", "  ")
	if err != nil {
		return err
	}
	tmp := cs.path + ".tmp"
	if err := os.WriteFile(tmp, raw, 0o600); err != nil {
		return err
	}
	return os.Rename(tmp, cs.path)
}

func (cs *configStore) snapshot() (Config, *IdentityKey) {
	cs.mu.RLock()
	defer cs.mu.RUnlock()
	cp := cs.cfg
	cp.Clients = append([]PairedClient(nil), cs.cfg.Clients...)
	return cp, cs.identity
}

// UpdateConfig updates enabled/relayUrl/token/deviceName. Passing token=nil preserves the existing token.
func (cs *configStore) UpdateConfig(enabled *bool, relayURL *string, token *string, deviceName *string) (Config, error) {
	cs.mu.Lock()
	defer cs.mu.Unlock()

	if relayURL != nil {
		trimmed := strings.TrimSpace(*relayURL)
		if trimmed == "" {
			cs.cfg.RelayURL = ""
		} else {
			norm := NormalizeRelayHTTPBase(trimmed)
			if norm == "" {
				return Config{}, ErrInvalidRelayURL
			}
			cs.cfg.RelayURL = norm
		}
	}
	if token != nil {
		cs.cfg.Token = strings.TrimSpace(*token)
	}
	if deviceName != nil {
		name := strings.TrimSpace(*deviceName)
		if name == "" {
			name = defaultDeviceName()
		}
		cs.cfg.DeviceName = name
	}
	if enabled != nil {
		if *enabled && cs.cfg.RelayURL == "" {
			return Config{}, fmt.Errorf("请先填写腾讯云中继地址")
		}
		cs.cfg.Enabled = *enabled
	}
	if err := cs.saveLocked(); err != nil {
		return Config{}, err
	}
	cp := cs.cfg
	cp.Clients = append([]PairedClient(nil), cs.cfg.Clients...)
	return cp, nil
}

// CreatePairing generates a single-use 5-minute pairing ticket + QR SVG.
func (cs *configStore) CreatePairing() (ActivePairing, error) {
	cs.mu.Lock()
	defer cs.mu.Unlock()

	if cs.cfg.RelayURL == "" {
		return ActivePairing{}, fmt.Errorf("请先配置腾讯云中继地址")
	}
	secret, err := RandomBytes(32)
	if err != nil {
		return ActivePairing{}, err
	}
	exp := time.Now().Add(pairingTTL)
	cs.ticket = &pairingTicket{
		secret:    secret,
		expiresAt: exp,
	}
	devID := cs.identity.DeviceID()
	payload := PairingPayload{
		Version:    1,
		Relay:      cs.cfg.RelayURL,
		Token:      cs.cfg.Token,
		DeviceID:   devID,
		DeviceName: cs.cfg.DeviceName,
		SignPub:    B64U(cs.identity.PublicBytes()),
		PairSecret: B64U(secret),
	}
	pairURL, err := BuildPairingURL(payload)
	if err != nil {
		return ActivePairing{}, err
	}
	svg, err := RenderQRSVG(pairURL)
	if err != nil {
		return ActivePairing{}, fmt.Errorf("render pairing qr: %w", err)
	}
	return ActivePairing{
		URL:         pairURL,
		QRSVG:       svg,
		ExpiresAt:   exp.UTC().Format(time.RFC3339),
		DeviceID:    devID,
		DeviceName:  cs.cfg.DeviceName,
		Fingerprint: FormatFingerprint(devID),
	}, nil
}

// AuthenticateClient checks whether a client is already paired or holds a valid one-time pairProof.
// Returns (newlyPaired, error).
func (cs *configStore) AuthenticateClient(clientID, signPubB64, clientName string, transcript, pairProof []byte) (bool, error) {
	cs.mu.Lock()
	defer cs.mu.Unlock()

	now := time.Now().UTC().Format(time.RFC3339)
	for i := range cs.cfg.Clients {
		if cs.cfg.Clients[i].ClientID == clientID {
			if cs.cfg.Clients[i].SignPub != signPubB64 {
				return false, errors.New("client public key mismatch")
			}
			cs.cfg.Clients[i].LastSeenAt = now
			if strings.TrimSpace(clientName) != "" && cs.cfg.Clients[i].Name == "" {
				cs.cfg.Clients[i].Name = strings.TrimSpace(clientName)
			}
			_ = cs.saveLocked()
			return false, nil
		}
	}

	// Not paired yet — require active pairing ticket and valid HMAC proof.
	if cs.ticket == nil {
		return false, errors.New("client not paired")
	}
	if time.Now().After(cs.ticket.expiresAt) {
		cs.ticket = nil
		return false, errors.New("pairing code expired")
	}
	if !VerifyPairProof(cs.ticket.secret, transcript, pairProof) {
		cs.ticket.failures++
		if cs.ticket.failures >= pairingMaxFailures {
			cs.ticket = nil
		}
		return false, errors.New("invalid pairing proof")
	}

	// Consume one-time ticket and persist newly paired client.
	cs.ticket = nil
	name := strings.TrimSpace(clientName)
	if name == "" {
		name = "手机浏览器"
	}
	cs.cfg.Clients = append(cs.cfg.Clients, PairedClient{
		ClientID:   clientID,
		Name:       name,
		SignPub:    signPubB64,
		PairedAt:   now,
		LastSeenAt: now,
	})
	if err := cs.saveLocked(); err != nil {
		return false, err
	}
	return true, nil
}

// RevokeClient removes a paired client by ID.
func (cs *configStore) RevokeClient(clientID string) error {
	cs.mu.Lock()
	defer cs.mu.Unlock()
	idx := -1
	for i, c := range cs.cfg.Clients {
		if c.ClientID == clientID {
			idx = i
			break
		}
	}
	if idx < 0 {
		return ErrClientNotFound
	}
	cs.cfg.Clients = append(cs.cfg.Clients[:idx], cs.cfg.Clients[idx+1:]...)
	return cs.saveLocked()
}

// RenameClient updates a paired client's display name.
func (cs *configStore) RenameClient(clientID, name string) error {
	cs.mu.Lock()
	defer cs.mu.Unlock()
	for i := range cs.cfg.Clients {
		if cs.cfg.Clients[i].ClientID == clientID {
			cs.cfg.Clients[i].Name = strings.TrimSpace(name)
			return cs.saveLocked()
		}
	}
	return ErrClientNotFound
}
