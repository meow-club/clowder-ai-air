package relay

import (
	"encoding/json"
	"net/url"
	"strings"
)

// Envelope is the outer WebSocket JSON message routed by the blind relay hub.
// The relay NEVER inspects encrypted payloads (Ct) or pairing secrets.
type Envelope struct {
	Op string `json:"op"`

	// Routing fields
	DeviceID     string `json:"deviceId,omitempty"`
	FromDeviceID string `json:"fromDeviceId,omitempty"`
	SessionID    string `json:"sessionId,omitempty"`

	// Daemon registration & challenge
	Nonce      string `json:"nonce,omitempty"`
	SignPub    string `json:"signPub,omitempty"`
	Sig        string `json:"sig,omitempty"`
	DeviceName string `json:"deviceName,omitempty"`

	// Client watch/status
	DeviceIDs []string `json:"deviceIds,omitempty"`
	Online    *bool    `json:"online,omitempty"`

	// Opaque handshake payload forwarded verbatim between client and daemon
	Payload json.RawMessage `json:"payload,omitempty"`

	// E2EE data frame (opaque ciphertext)
	Seq uint64 `json:"seq,omitempty"`
	Ct  string `json:"ct,omitempty"`

	// Error / close reason
	Error string `json:"error,omitempty"`
}

// HandshakeInit is sent by the phone client to establish or pair an E2EE session with a daemon.
type HandshakeInit struct {
	ClientID      string `json:"clientId"`
	ClientSignPub string `json:"clientSignPub"`
	ClientEphPub  string `json:"clientEphPub"`
	ClientNonce   string `json:"clientNonce"`
	ClientName    string `json:"clientName,omitempty"`
	PairProof     string `json:"pairProof,omitempty"`
	Sig           string `json:"sig"`
}

// HandshakeResp is sent by the daemon after authenticating the client.
type HandshakeResp struct {
	DeviceID      string `json:"deviceId"`
	DeviceName    string `json:"deviceName"`
	DaemonVersion string `json:"daemonVersion,omitempty"`
	DaemonEphPub  string `json:"daemonEphPub"`
	DaemonNonce   string `json:"daemonNonce"`
	Paired        bool   `json:"paired,omitempty"`
	Sig           string `json:"sig"`
}

// TunnelFrame is the decrypted inner message exchanged exclusively between client and daemon.
type TunnelFrame struct {
	Type    string            `json:"t"` // http_req | http_res | sse_open | sse_chunk | sse_close | ping | pong
	ID      string            `json:"id,omitempty"`
	Method  string            `json:"method,omitempty"`
	Path    string            `json:"path,omitempty"`
	Status  int               `json:"status,omitempty"`
	Headers map[string]string `json:"headers,omitempty"`
	BodyB64 string            `json:"bodyB64,omitempty"`
	BodyEnc string            `json:"bodyEnc,omitempty"` // "" | "gzip"
	Chunk   string            `json:"chunk,omitempty"`
	Error   string            `json:"error,omitempty"`
}

// PairingPayload is encoded into the QR code URL #pair=<b64u> fragment so the relay never sees it.
type PairingPayload struct {
	Version    int    `json:"v"`
	Relay      string `json:"relay"`
	Token      string `json:"token,omitempty"`
	DeviceID   string `json:"deviceId"`
	DeviceName string `json:"deviceName"`
	SignPub    string `json:"signPub"`
	PairSecret string `json:"pairSecret"`
}

// NormalizeRelayHTTPBase converts a user-supplied relay URL (http(s):// or ws(s)://)
// into a clean HTTP(S) origin base URL without trailing slash or /relay/* suffix.
func NormalizeRelayHTTPBase(raw string) string {
	s := strings.TrimSpace(raw)
	if s == "" {
		return ""
	}
	if !strings.Contains(s, "://") {
		s = "https://" + s
	}
	u, err := url.Parse(s)
	if err != nil || u.Host == "" {
		return ""
	}
	switch strings.ToLower(u.Scheme) {
	case "ws":
		u.Scheme = "http"
	case "wss":
		u.Scheme = "https"
	case "http", "https":
	default:
		return ""
	}
	p := strings.TrimRight(u.Path, "/")
	for _, suf := range []string{"/relay/daemon", "/relay/client", "/relay/ws", "/relay"} {
		if strings.HasSuffix(p, suf) {
			p = strings.TrimSuffix(p, suf)
			break
		}
	}
	u.Path = strings.TrimRight(p, "/")
	u.RawQuery = ""
	u.Fragment = ""
	return strings.TrimRight(u.String(), "/")
}

// BuildDaemonWSURL builds the outbound wss://.../relay/daemon URL from a relay base URL.
func BuildDaemonWSURL(rawBase string) string {
	httpBase := NormalizeRelayHTTPBase(rawBase)
	if httpBase == "" {
		return ""
	}
	u, err := url.Parse(httpBase)
	if err != nil {
		return ""
	}
	if u.Scheme == "https" {
		u.Scheme = "wss"
	} else {
		u.Scheme = "ws"
	}
	u.Path = strings.TrimRight(u.Path, "/") + "/relay/daemon"
	return u.String()
}

// BuildPairingURL encodes a PairingPayload into a fragment-only URL: https://host/#pair=<b64u>.
func BuildPairingURL(p PairingPayload) (string, error) {
	base := NormalizeRelayHTTPBase(p.Relay)
	if base == "" {
		return "", ErrInvalidRelayURL
	}
	p.Version = 1
	p.Relay = base
	raw, err := json.Marshal(p)
	if err != nil {
		return "", err
	}
	return base + "/#pair=" + B64U(raw), nil
}
