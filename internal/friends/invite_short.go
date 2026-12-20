package friends

import (
	"crypto/aes"
	"crypto/cipher"
	"crypto/ecdh"
	"crypto/elliptic"
	"crypto/hkdf"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"math/big"
	"regexp"
	"strings"

	"github.com/meow-club/clowder-ai-air/internal/relay"
)

const (
	// ShortInviteAlphabet uses Crockford-style unambiguous uppercase alphanumeric chars (no 0/O/1/I/L).
	ShortInviteAlphabet = "23456789ABCDEFGHJKMNPQRSTUVWXYZ"
	// CompactInvitePrefix is the v2 offline compact invite scheme (~130 chars vs ~720 chars in v1).
	CompactInvitePrefix = "clowder-f2://"

	shortInviteIDDomain   = "clowder-friend-invite-id-v1|"
	shortInviteSalt       = "clowder-friend-invite-salt-v1"
	shortInviteInfo       = "clowder-friend-invite-box-v1"
	shortInviteAADPrefix  = "clowder-friend-invite-aad-v1|"
)

// InviteInputKind identifies the format detected from user-pasted text.
type InviteInputKind string

const (
	InviteInputShort   InviteInputKind = "short"   // CAT-XXXX-XXXX
	InviteInputCompact InviteInputKind = "compact" // clowder-f2://<b64u>
	InviteInputLegacy  InviteInputKind = "legacy"  // clowder-friend://v1?d=<b64u>
)

var (
	reShortInviteExtract = regexp.MustCompile(`(?i)(?:^|[^A-Z0-9])CAT[\s\-·–—]?([23456789ABCDEFGHJKMNPQRSTUVWXYZ]{4})[\s\-·–—]?([23456789ABCDEFGHJKMNPQRSTUVWXYZ]{4})(?:$|[^A-Z0-9])`)
	reCompactExtract     = regexp.MustCompile(`(?i)clowder-f2://([A-Za-z0-9_-]+)`)
	reLegacyExtract      = regexp.MustCompile(`(?i)clowder-friend://v1\?d=([A-Za-z0-9_-]+)`)
)

// compactInviteWire is the minimal payload needed to complete an authenticated E2EE handshake.
// Full metadata (cats, deviceName, refreshed lanAddrs) is exchanged inside the encrypted handshake reply.
type compactInviteWire struct {
	Pub33    string   `json:"k"`           // b64u 33-byte compressed P-256 public key
	Code     string   `json:"c"`           // b64u one-time handshake ticket
	LANAddrs []string `json:"l,omitempty"` // optional LAN host:port candidates
	RelayURL string   `json:"r,omitempty"` // omitted when using the built-in official relay
	Name     string   `json:"n,omitempty"` // optional host display name
}

// GenerateShortInviteCode generates a random 8-char (40-bit) unambiguous code formatted as CAT-XXXX-XXXX.
func GenerateShortInviteCode() (string, error) {
	// Rejection-free unbiased mapping: len(ShortInviteAlphabet) == 31, use 5-bit chunks < 31.
	const n = byte(len(ShortInviteAlphabet)) // 31
	var chars [8]byte
	var buf [32]byte
	i := 0
	for i < len(chars) {
		if _, err := rand.Read(buf[:]); err != nil {
			return "", err
		}
		for _, b := range buf {
			v := b & 0x1F
			if v < n {
				chars[i] = ShortInviteAlphabet[v]
				i++
				if i == len(chars) {
					break
				}
			}
		}
	}
	return fmt.Sprintf("CAT-%s-%s", string(chars[0:4]), string(chars[4:8])), nil
}

// NormalizeShortInviteCode validates and canonicalizes a CAT-XXXX-XXXX short code.
func NormalizeShortInviteCode(raw string) (string, bool) {
	m := reShortInviteExtract.FindStringSubmatch(strings.TrimSpace(raw))
	if len(m) != 3 {
		return "", false
	}
	return "CAT-" + strings.ToUpper(m[1]) + "-" + strings.ToUpper(m[2]), true
}

// ExtractInviteInput detects and extracts a short code, compact offline v2 code, or legacy v1 code
// from arbitrary pasted text (such as a full WeChat/Feishu chat message).
func ExtractInviteInput(raw string) (InviteInputKind, string, bool) {
	s := strings.TrimSpace(raw)
	if s == "" {
		return "", "", false
	}
	if m := reCompactExtract.FindStringSubmatch(s); len(m) == 2 {
		return InviteInputCompact, CompactInvitePrefix + m[1], true
	}
	if m := reLegacyExtract.FindStringSubmatch(s); len(m) == 2 {
		return InviteInputLegacy, InviteSchemePrefix + "?d=" + m[1], true
	}
	if code, ok := NormalizeShortInviteCode(s); ok {
		return InviteInputShort, code, true
	}
	return "", "", false
}

// DeriveShortInviteLookupID returns the opaque relay lookup key derived one-way from the short code.
// The relay cannot invert lookupID back to shortCode or decrypt the stored blob.
func DeriveShortInviteLookupID(shortCode string) (string, error) {
	norm, ok := NormalizeShortInviteCode(shortCode)
	if !ok {
		return "", errors.New("邀请码格式无效")
	}
	sum := sha256.Sum256([]byte(shortInviteIDDomain + norm))
	return hex.EncodeToString(sum[:16]), nil // 32 hex chars (128-bit)
}

func deriveShortInviteKey(shortCode string) ([]byte, error) {
	norm, ok := NormalizeShortInviteCode(shortCode)
	if !ok {
		return nil, errors.New("邀请码格式无效")
	}
	return hkdf.Key(sha256.New, []byte(norm), []byte(shortInviteSalt), shortInviteInfo, 32)
}

// CompressP256PublicKey converts a 65-byte uncompressed P-256 public key to 33-byte SEC1 compressed form.
func CompressP256PublicKey(uncompressed []byte) ([]byte, error) {
	if len(uncompressed) != 65 || uncompressed[0] != 0x04 {
		return nil, errors.New("invalid uncompressed P-256 public key")
	}
	if _, err := ecdh.P256().NewPublicKey(uncompressed); err != nil {
		return nil, err
	}
	out := make([]byte, 33)
	if uncompressed[64]&1 == 0 {
		out[0] = 0x02
	} else {
		out[0] = 0x03
	}
	copy(out[1:], uncompressed[1:33])
	return out, nil
}

// DecompressP256PublicKey converts a 33-byte SEC1 compressed P-256 public key to 65-byte uncompressed form.
func DecompressP256PublicKey(compressed []byte) ([]byte, error) {
	if len(compressed) != 33 || (compressed[0] != 0x02 && compressed[0] != 0x03) {
		return nil, errors.New("invalid compressed P-256 public key")
	}
	params := elliptic.P256().Params()
	x := new(big.Int).SetBytes(compressed[1:33])
	if x.Cmp(params.P) >= 0 {
		return nil, errors.New("P-256 x out of field range")
	}
	// y^2 = x^3 - 3x + b (mod p)
	x3 := new(big.Int).Mul(x, x)
	x3.Mod(x3, params.P)
	x3.Mul(x3, x)
	x3.Mod(x3, params.P)

	threeX := new(big.Int).Mul(big.NewInt(3), x)
	threeX.Mod(threeX, params.P)

	rhs := new(big.Int).Sub(x3, threeX)
	rhs.Add(rhs, params.B)
	rhs.Mod(rhs, params.P)

	y := new(big.Int).ModSqrt(rhs, params.P)
	if y == nil {
		return nil, errors.New("point not on P-256 curve")
	}
	wantOdd := uint(compressed[0] & 1)
	if y.Bit(0) != wantOdd {
		y.Sub(params.P, y)
	}

	out := make([]byte, 65)
	out[0] = 0x04
	x.FillBytes(out[1:33])
	y.FillBytes(out[33:65])
	if _, err := ecdh.P256().NewPublicKey(out); err != nil {
		return nil, err
	}
	return out, nil
}

func payloadToCompactWire(p InvitePayload) (compactInviteWire, error) {
	pubRaw, err := relay.DecodeB64U(p.SignPub)
	if err != nil {
		return compactInviteWire{}, err
	}
	pub33, err := CompressP256PublicKey(pubRaw)
	if err != nil {
		return compactInviteWire{}, err
	}
	relayURL := relay.NormalizeRelayHTTPBase(p.RelayURL)
	if strings.EqualFold(relayURL, relay.DefaultRelayHTTPBase()) {
		relayURL = ""
	}
	return compactInviteWire{
		Pub33:    relay.B64U(pub33),
		Code:     strings.TrimSpace(p.Code),
		LANAddrs: cleanAddrList(p.LANAddrs),
		RelayURL: relayURL,
		Name:     sanitizeDisplayLabel(p.Name, 24),
	}, nil
}

func compactWireToPayload(w compactInviteWire) (InvitePayload, error) {
	pub33, err := relay.DecodeB64U(strings.TrimSpace(w.Pub33))
	if err != nil {
		return InvitePayload{}, errors.New("邀请码公钥解码失败")
	}
	pub65, err := DecompressP256PublicKey(pub33)
	if err != nil {
		return InvitePayload{}, errors.New("邀请码公钥无效")
	}
	code := strings.TrimSpace(w.Code)
	if code == "" {
		return InvitePayload{}, errors.New("邀请码缺少一次性口令")
	}
	name := strings.TrimSpace(w.Name)
	if name == "" {
		name = "猫咖好友"
	}
	relayURL := relay.NormalizeRelayHTTPBase(w.RelayURL)
	if relayURL == "" {
		relayURL = relay.DefaultRelayHTTPBase()
	}
	return InvitePayload{
		Version:  2,
		DeviceID: relay.KeyIDFromPublicBytes(pub65),
		SignPub:  relay.B64U(pub65),
		Name:     name,
		RelayURL: relayURL,
		LANAddrs: cleanAddrList(w.LANAddrs),
		Code:     code,
	}, nil
}

// EncodeCompactInviteCode encodes an InvitePayload into a compact clowder-f2://<b64u> offline string.
func EncodeCompactInviteCode(p InvitePayload) (string, error) {
	w, err := payloadToCompactWire(p)
	if err != nil {
		return "", err
	}
	raw, err := json.Marshal(w)
	if err != nil {
		return "", err
	}
	return CompactInvitePrefix + relay.B64U(raw), nil
}

// ParseCompactInviteCode decodes a clowder-f2://<b64u> compact invite string.
func ParseCompactInviteCode(raw string) (InvitePayload, error) {
	s := strings.TrimSpace(raw)
	m := reCompactExtract.FindStringSubmatch(s)
	if len(m) != 2 {
		return InvitePayload{}, errors.New("精简邀请码格式无效")
	}
	buf, err := relay.DecodeB64U(m[1])
	if err != nil {
		return InvitePayload{}, fmt.Errorf("邀请码解码失败: %w", err)
	}
	var w compactInviteWire
	if err := json.Unmarshal(buf, &w); err != nil {
		return InvitePayload{}, fmt.Errorf("邀请码解析失败: %w", err)
	}
	return compactWireToPayload(w)
}

// SealInviteEnvelope encrypts an InvitePayload into a blind relay blob bound to shortCode.
// Returns (lookupID, encryptedBlobB64U, error).
func SealInviteEnvelope(shortCode string, p InvitePayload) (string, string, error) {
	lookupID, err := DeriveShortInviteLookupID(shortCode)
	if err != nil {
		return "", "", err
	}
	key, err := deriveShortInviteKey(shortCode)
	if err != nil {
		return "", "", err
	}
	w, err := payloadToCompactWire(p)
	if err != nil {
		return "", "", err
	}
	plain, err := json.Marshal(w)
	if err != nil {
		return "", "", err
	}
	block, err := aes.NewCipher(key)
	if err != nil {
		return "", "", err
	}
	gcm, err := cipher.NewGCM(block)
	if err != nil {
		return "", "", err
	}
	nonce, err := relay.RandomBytes(gcm.NonceSize())
	if err != nil {
		return "", "", err
	}
	aad := []byte(shortInviteAADPrefix + lookupID)
	ct := gcm.Seal(nil, nonce, plain, aad)
	out := make([]byte, len(nonce)+len(ct))
	copy(out, nonce)
	copy(out[len(nonce):], ct)
	return lookupID, relay.B64U(out), nil
}

// OpenInviteEnvelope decrypts a blind relay blob using shortCode and validates its payload.
func OpenInviteEnvelope(shortCode string, blobB64U string) (InvitePayload, error) {
	lookupID, err := DeriveShortInviteLookupID(shortCode)
	if err != nil {
		return InvitePayload{}, err
	}
	key, err := deriveShortInviteKey(shortCode)
	if err != nil {
		return InvitePayload{}, err
	}
	raw, err := relay.DecodeB64U(strings.TrimSpace(blobB64U))
	if err != nil {
		return InvitePayload{}, errors.New("盲信封解码失败")
	}
	block, err := aes.NewCipher(key)
	if err != nil {
		return InvitePayload{}, err
	}
	gcm, err := cipher.NewGCM(block)
	if err != nil {
		return InvitePayload{}, err
	}
	if len(raw) <= gcm.NonceSize() {
		return InvitePayload{}, errors.New("盲信封内容损坏")
	}
	nonce := raw[:gcm.NonceSize()]
	ct := raw[gcm.NonceSize():]
	aad := []byte(shortInviteAADPrefix + lookupID)
	plain, err := gcm.Open(nil, nonce, ct, aad)
	if err != nil {
		return InvitePayload{}, errors.New("邀请码无效或密文校验失败")
	}
	var w compactInviteWire
	if err := json.Unmarshal(plain, &w); err != nil {
		return InvitePayload{}, errors.New("盲信封载荷损坏")
	}
	return compactWireToPayload(w)
}
