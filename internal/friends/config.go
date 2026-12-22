package friends

import (
	"crypto/subtle"
	"encoding/json"
	"errors"
	"fmt"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"
	"unicode"

	"github.com/meow-club/clowder-ai-air/internal/procutil"
	"github.com/meow-club/clowder-ai-air/internal/relay"
)

const (
	DefaultLANPort     = 18991
	DefaultInviteTTL   = 24 * time.Hour
	MaxStoredThreads   = 200
	MaxFriendHops      = 6
	InviteSchemePrefix = "clowder-friend://v1"

	ReplyPolicyAskBeforeSend = "ask_before_send"
	ReplyPolicyAuto          = "auto"
	MaxShareNoteRunes        = 200
)

// EffectiveReplyPolicy resolves a friend's outbound message policy.
// Legacy friends without a stored policy default to auto; unknown non-empty
// policies fail closed to ask_before_send.
func EffectiveReplyPolicy(f Friend) string {
	switch strings.ToLower(strings.TrimSpace(f.ReplyPolicy)) {
	case "", ReplyPolicyAuto:
		return ReplyPolicyAuto
	case ReplyPolicyAskBeforeSend:
		return ReplyPolicyAskBeforeSend
	default:
		return ReplyPolicyAskBeforeSend
	}
}

// NormalizeShareNote trims edges, converts line breaks to spaces, drops control
// characters, and rejects notes longer than MaxShareNoteRunes Unicode runes.
func NormalizeShareNote(raw string) (string, error) {
	var b strings.Builder
	for _, r := range raw {
		switch {
		case r == '\r' || r == '\n':
			b.WriteRune(' ')
		case unicode.IsControl(r):
			continue
		default:
			b.WriteRune(r)
		}
	}
	note := strings.TrimSpace(b.String())
	if len([]rune(note)) > MaxShareNoteRunes {
		return "", fmt.Errorf("shareNote 超过 %d 个字符上限", MaxShareNoteRunes)
	}
	return note, nil
}

// FriendCat describes one cat member exposed by a friend's Clowder instance.
type FriendCat struct {
	ID        string `json:"id"`
	Name      string `json:"name"`
	Role      string `json:"role,omitempty"`
	Color     string `json:"color,omitempty"`
	Avatar    string `json:"avatar,omitempty"`
	Adapter   string `json:"adapter,omitempty"`
	IsDefault bool   `json:"isDefault,omitempty"`
}

// ProfileConfig stores the local host's public card and LAN direct listener settings.
type ProfileConfig struct {
	DisplayName   string   `json:"displayName"`
	DefaultCatID  string   `json:"defaultCatId,omitempty"`
	ExposedCatIDs []string `json:"exposedCatIds,omitempty"`
	LANEnabled    bool     `json:"lanEnabled"`
	LANPort       int      `json:"lanPort"`
	ExtraLANAddrs []string `json:"extraLanAddrs,omitempty"`
}

// Friend represents one trusted remote Clowder peer stored in <dataDir>/friends.json.
type Friend struct {
	DeviceID       string      `json:"deviceId"`
	SignPub        string      `json:"signPub"`
	Name           string      `json:"name"`
	DeviceName     string      `json:"deviceName,omitempty"`
	RelayURL       string      `json:"relayUrl,omitempty"`
	LANAddrs       []string    `json:"lanAddrs,omitempty"`
	ManualLANAddrs []string    `json:"manualLanAddrs,omitempty"`
	Cats           []FriendCat `json:"cats,omitempty"`
	TopicID        string      `json:"topicId,omitempty"`
	AddedAt        string      `json:"addedAt"`
	LastContactAt  string      `json:"lastContactAt,omitempty"`

	// Local-only privacy policy. Never populated from remote handshake payloads.
	ReplyPolicy   string   `json:"replyPolicy,omitempty"`
	ShareNote     string   `json:"shareNote,omitempty"`
	ExposedCatIDs []string `json:"exposedCatIds,omitempty"`
}

// ThreadRoute remembers where an active cross-machine conversation belongs locally
// so replies from a friend land back in the originating topic and cat.
type ThreadRoute struct {
	ThreadID       string `json:"threadId"`
	FriendDeviceID string `json:"friendDeviceId"`
	LocalTopicID   string `json:"localTopicId"`
	LocalAgentID   string `json:"localAgentId"`
	FriendCatName  string `json:"friendCatName,omitempty"`
	Origin         bool   `json:"origin,omitempty"` // true if this host started the thread from a work topic
	LastHop        int    `json:"lastHop,omitempty"`
	UpdatedAt      string `json:"updatedAt"`
}

// FileState is persisted at <dataDir>/friends.json (0600) — zero SQLite schema changes.
type FileState struct {
	Profile ProfileConfig `json:"profile"`
	Friends []Friend      `json:"friends"`
	Threads []ThreadRoute `json:"threads,omitempty"`
}

// InvitePayload is encoded inside a single-use shareable invite code.
type InvitePayload struct {
	Version    int         `json:"v"`
	DeviceID   string      `json:"deviceId"`
	SignPub    string      `json:"signPub"`
	Name       string      `json:"name"`
	DeviceName string      `json:"deviceName,omitempty"`
	RelayURL   string      `json:"relay,omitempty"`
	LANAddrs   []string    `json:"lanAddrs,omitempty"`
	Code       string      `json:"code"`
	Cats       []FriendCat `json:"cats,omitempty"`
}

// ActiveInvite is returned to the UI/CLI when generating a 24h single-use invite.
type ActiveInvite struct {
	Code         string      `json:"code"`
	ShortCode    string      `json:"shortCode,omitempty"`
	OfflineCode  string      `json:"offlineCode,omitempty"`
	Mode         string      `json:"mode,omitempty"` // "short" | "offline"
	QRSVG        string      `json:"qrSvg,omitempty"`
	QRHasCenter  bool        `json:"qrHasCenter,omitempty"`
	OfflineQRSVG string      `json:"offlineQrSvg,omitempty"`
	ExpiresAt    string      `json:"expiresAt"`
	DeviceID     string      `json:"deviceId"`
	Fingerprint  string      `json:"fingerprint"`
	DisplayName  string      `json:"displayName"`
	LANAddrs     []string    `json:"lanAddrs"`
	RelayURL     string      `json:"relayUrl"`
	ExposedCats  []FriendCat `json:"exposedCats"`
}

// EncodeInviteCode encodes an InvitePayload into a compact clowder-friend://v1?d=<b64u> string.
func EncodeInviteCode(p InvitePayload) (string, error) {
	p.Version = 1
	raw, err := json.Marshal(p)
	if err != nil {
		return "", err
	}
	return InviteSchemePrefix + "?d=" + relay.B64U(raw), nil
}

// ParseInviteCode decodes a clowder-f2:// compact code, clowder-friend://v1?d=<b64u> invite code,
// or raw base64url v1 payload (even when embedded inside a pasted chat message).
func ParseInviteCode(raw string) (InvitePayload, error) {
	s := strings.TrimSpace(raw)
	if s == "" {
		return InvitePayload{}, errors.New("邀请码不能为空")
	}
	if kind, extracted, ok := ExtractInviteInput(s); ok {
		switch kind {
		case InviteInputCompact:
			return ParseCompactInviteCode(extracted)
		case InviteInputLegacy:
			s = extracted
		case InviteInputShort:
			return InvitePayload{}, errors.New("短邀请码需要先从中继解析盲信封")
		}
	}
	encoded := s
	if strings.HasPrefix(strings.ToLower(s), "clowder-friend://") {
		u, err := url.Parse(s)
		if err != nil {
			return InvitePayload{}, fmt.Errorf("邀请码格式无效: %w", err)
		}
		encoded = strings.TrimSpace(u.Query().Get("d"))
	}
	if encoded == "" {
		return InvitePayload{}, errors.New("邀请码缺少数据载荷")
	}
	buf, err := relay.DecodeB64U(encoded)
	if err != nil {
		return InvitePayload{}, fmt.Errorf("邀请码解码失败: %w", err)
	}
	var p InvitePayload
	if err := json.Unmarshal(buf, &p); err != nil {
		return InvitePayload{}, fmt.Errorf("邀请码解析失败: %w", err)
	}
	if p.Version != 1 {
		return InvitePayload{}, fmt.Errorf("不支持的邀请码版本: %d", p.Version)
	}
	pubRaw, err := relay.DecodeB64U(p.SignPub)
	if err != nil || len(pubRaw) != 65 {
		return InvitePayload{}, errors.New("邀请码公钥无效")
	}
	if strings.TrimSpace(p.DeviceID) == "" || relay.KeyIDFromPublicBytes(pubRaw) != p.DeviceID {
		return InvitePayload{}, errors.New("邀请码设备指纹不匹配")
	}
	if strings.TrimSpace(p.Code) == "" {
		return InvitePayload{}, errors.New("邀请码缺少一次性口令")
	}
	if strings.TrimSpace(p.Name) == "" {
		p.Name = strings.TrimSpace(p.DeviceName)
	}
	if strings.TrimSpace(p.Name) == "" {
		p.Name = "猫咖好友"
	}
	p.RelayURL = relay.NormalizeRelayHTTPBase(p.RelayURL)
	p.LANAddrs = cleanAddrList(p.LANAddrs)
	return p, nil
}

// DefaultConfigPathForDB returns <dbDir>/friends.json alongside clowder.db.
func DefaultConfigPathForDB(dbPath string) string {
	abs, err := filepath.Abs(dbPath)
	if err != nil {
		abs = dbPath
	}
	return filepath.Join(filepath.Dir(abs), "friends.json")
}

func defaultDisplayName() string {
	host, err := os.Hostname()
	if err != nil || strings.TrimSpace(host) == "" {
		return "我的猫咖"
	}
	return strings.TrimSuffix(strings.TrimSpace(host), ".local")
}

func cleanAddrList(in []string) []string {
	out := make([]string, 0, len(in))
	seen := make(map[string]struct{}, len(in))
	for _, item := range in {
		v := normalizeLANAddr(item)
		if v == "" {
			continue
		}
		if _, dup := seen[v]; dup {
			continue
		}
		seen[v] = struct{}{}
		out = append(out, v)
	}
	return out
}

func normalizeLANAddr(raw string) string {
	s := strings.TrimSpace(raw)
	if s == "" {
		return ""
	}
	s = strings.TrimPrefix(s, "http://")
	s = strings.TrimPrefix(s, "https://")
	if idx := strings.IndexByte(s, '/'); idx >= 0 {
		s = s[:idx]
	}
	s = strings.TrimSpace(s)
	if s == "" || !strings.Contains(s, ":") {
		return ""
	}
	return s
}

type inviteTicket struct {
	code             string
	expiresAt        time.Time
	relayInviteID    string
	relayDeleteToken string
}

type fileStore struct {
	mu     sync.RWMutex
	path   string
	state  FileState
	ticket *inviteTicket
}

func newFileStore(path string) (*fileStore, error) {
	fs := &fileStore{path: path}
	if err := fs.loadOrInit(); err != nil {
		return nil, err
	}
	return fs, nil
}

func (fs *fileStore) loadOrInit() error {
	fs.mu.Lock()
	defer fs.mu.Unlock()

	if fs.path != "" {
		if data, err := os.ReadFile(fs.path); err == nil && len(data) > 0 {
			var st FileState
			if err := json.Unmarshal(data, &st); err == nil {
				if strings.TrimSpace(st.Profile.DisplayName) == "" {
					st.Profile.DisplayName = defaultDisplayName()
				}
				if st.Profile.LANPort < 0 || st.Profile.LANPort > 65535 {
					st.Profile.LANPort = DefaultLANPort
				}
				if st.Friends == nil {
					st.Friends = []Friend{}
				}
				fs.state = st
				return nil
			}
		}
	}

	fs.state = FileState{
		Profile: ProfileConfig{
			DisplayName: defaultDisplayName(),
			LANEnabled:  true,
			LANPort:     DefaultLANPort,
		},
		Friends: []Friend{},
	}
	return fs.saveLocked()
}

func (fs *fileStore) saveLocked() error {
	if fs.path == "" {
		return nil
	}
	raw, err := json.MarshalIndent(fs.state, "", "  ")
	if err != nil {
		return err
	}
	return procutil.WriteFileAtomic(fs.path, raw, 0o600)
}

func (fs *fileStore) snapshot() FileState {
	fs.mu.RLock()
	defer fs.mu.RUnlock()
	cp := FileState{
		Profile: fs.state.Profile,
		Friends: make([]Friend, len(fs.state.Friends)),
		Threads: make([]ThreadRoute, len(fs.state.Threads)),
	}
	cp.Profile.ExposedCatIDs = append([]string(nil), fs.state.Profile.ExposedCatIDs...)
	cp.Profile.ExtraLANAddrs = append([]string(nil), fs.state.Profile.ExtraLANAddrs...)
	for i, f := range fs.state.Friends {
		fc := f
		fc.LANAddrs = append([]string(nil), f.LANAddrs...)
		fc.ManualLANAddrs = append([]string(nil), f.ManualLANAddrs...)
		fc.Cats = append([]FriendCat(nil), f.Cats...)
		fc.ExposedCatIDs = append([]string(nil), f.ExposedCatIDs...)
		cp.Friends[i] = fc
	}
	copy(cp.Threads, fs.state.Threads)
	return cp
}

func (fs *fileStore) setInviteTicket(code string, ttl time.Duration, relayInviteID, relayDeleteToken string) (time.Time, string, string) {
	exp := time.Now().Add(ttl)
	fs.mu.Lock()
	var prevID, prevDel string
	if fs.ticket != nil {
		prevID = fs.ticket.relayInviteID
		prevDel = fs.ticket.relayDeleteToken
	}
	fs.ticket = &inviteTicket{
		code:             code,
		expiresAt:        exp,
		relayInviteID:    relayInviteID,
		relayDeleteToken: relayDeleteToken,
	}
	fs.mu.Unlock()
	return exp, prevID, prevDel
}

func (fs *fileStore) hasValidInvite() bool {
	fs.mu.RLock()
	defer fs.mu.RUnlock()
	return fs.ticket != nil && time.Now().Before(fs.ticket.expiresAt)
}

func (fs *fileStore) consumeInviteCode(code string) (bool, string, string) {
	fs.mu.Lock()
	defer fs.mu.Unlock()
	if fs.ticket == nil || time.Now().After(fs.ticket.expiresAt) {
		fs.ticket = nil
		return false, "", ""
	}
	got := strings.TrimSpace(code)
	if len(got) != len(fs.ticket.code) || subtle.ConstantTimeCompare([]byte(fs.ticket.code), []byte(got)) != 1 {
		return false, "", ""
	}
	rid := fs.ticket.relayInviteID
	rdel := fs.ticket.relayDeleteToken
	fs.ticket = nil
	return true, rid, rdel
}

func (fs *fileStore) getFriend(deviceID string) (Friend, bool) {
	fs.mu.RLock()
	defer fs.mu.RUnlock()
	for _, f := range fs.state.Friends {
		if f.DeviceID == deviceID {
			fc := f
			fc.LANAddrs = append([]string(nil), f.LANAddrs...)
			fc.ManualLANAddrs = append([]string(nil), f.ManualLANAddrs...)
			fc.Cats = append([]FriendCat(nil), f.Cats...)
			fc.ExposedCatIDs = append([]string(nil), f.ExposedCatIDs...)
			return fc, true
		}
	}
	return Friend{}, false
}

func (fs *fileStore) findFriend(query string) (Friend, bool) {
	q := strings.TrimSpace(query)
	if q == "" {
		return Friend{}, false
	}
	qLower := strings.ToLower(q)
	fs.mu.RLock()
	defer fs.mu.RUnlock()
	// Pass 1: exact deviceId or exact name match
	for _, f := range fs.state.Friends {
		if strings.EqualFold(f.DeviceID, q) || strings.EqualFold(strings.TrimSpace(f.Name), q) {
			fc := f
			fc.LANAddrs = append([]string(nil), f.LANAddrs...)
			fc.ManualLANAddrs = append([]string(nil), f.ManualLANAddrs...)
			fc.Cats = append([]FriendCat(nil), f.Cats...)
			fc.ExposedCatIDs = append([]string(nil), f.ExposedCatIDs...)
			return fc, true
		}
	}
	// Pass 2: deviceId prefix or deviceName exact match
	for _, f := range fs.state.Friends {
		if strings.HasPrefix(strings.ToLower(f.DeviceID), qLower) || strings.EqualFold(strings.TrimSpace(f.DeviceName), q) {
			fc := f
			fc.LANAddrs = append([]string(nil), f.LANAddrs...)
			fc.ManualLANAddrs = append([]string(nil), f.ManualLANAddrs...)
			fc.Cats = append([]FriendCat(nil), f.Cats...)
			fc.ExposedCatIDs = append([]string(nil), f.ExposedCatIDs...)
			return fc, true
		}
	}
	return Friend{}, false
}

func (fs *fileStore) upsertFriend(f Friend) error {
	fs.mu.Lock()
	defer fs.mu.Unlock()
	now := time.Now().UTC().Format(time.RFC3339)
	f.LANAddrs = cleanAddrList(f.LANAddrs)
	f.ManualLANAddrs = cleanAddrList(f.ManualLANAddrs)
	for i := range fs.state.Friends {
		if fs.state.Friends[i].DeviceID == f.DeviceID {
			existing := fs.state.Friends[i]
			if strings.TrimSpace(f.Name) == "" {
				f.Name = existing.Name
			}
			if f.AddedAt == "" {
				f.AddedAt = existing.AddedAt
			}
			if f.TopicID == "" {
				f.TopicID = existing.TopicID
			}
			if len(f.ManualLANAddrs) == 0 && len(existing.ManualLANAddrs) > 0 {
				f.ManualLANAddrs = existing.ManualLANAddrs
			}
			if f.RelayURL == "" {
				f.RelayURL = existing.RelayURL
			}
			if f.LastContactAt == "" {
				f.LastContactAt = existing.LastContactAt
			}
			// Local-only privacy policy must survive repeated handshakes; remote payloads never own it.
			f.ReplyPolicy = existing.ReplyPolicy
			f.ShareNote = existing.ShareNote
			f.ExposedCatIDs = append([]string(nil), existing.ExposedCatIDs...)
			fs.state.Friends[i] = f
			return fs.saveLocked()
		}
	}
	if f.AddedAt == "" {
		f.AddedAt = now
	}
	if strings.TrimSpace(f.ReplyPolicy) == "" {
		f.ReplyPolicy = ReplyPolicyAskBeforeSend
	}
	fs.state.Friends = append([]Friend{f}, fs.state.Friends...)
	return fs.saveLocked()
}

func (fs *fileStore) updateFriendPolicy(deviceID string, replyPolicy *string, shareNote *string, exposedCatIDs *[]string) (Friend, bool, error) {
	fs.mu.Lock()
	defer fs.mu.Unlock()
	for i := range fs.state.Friends {
		if fs.state.Friends[i].DeviceID != deviceID {
			continue
		}
		if replyPolicy != nil {
			fs.state.Friends[i].ReplyPolicy = strings.TrimSpace(*replyPolicy)
		}
		if shareNote != nil {
			fs.state.Friends[i].ShareNote = strings.TrimSpace(*shareNote)
		}
		if exposedCatIDs != nil {
			if len(*exposedCatIDs) == 0 {
				fs.state.Friends[i].ExposedCatIDs = nil
			} else {
				fs.state.Friends[i].ExposedCatIDs = append([]string(nil), *exposedCatIDs...)
			}
		}
		out := fs.state.Friends[i]
		return out, true, fs.saveLocked()
	}
	return Friend{}, false, nil
}

// updateFriendFields applies metadata and local privacy policy changes for one
// friend under a single lock and a single disk write.
func (fs *fileStore) updateFriendFields(deviceID string, name *string, manualLANAddrs *[]string, replyPolicy *string, shareNote *string, exposedCatIDs *[]string) (Friend, bool, error) {
	fs.mu.Lock()
	defer fs.mu.Unlock()
	for i := range fs.state.Friends {
		if fs.state.Friends[i].DeviceID != deviceID {
			continue
		}
		f := &fs.state.Friends[i]
		if name != nil {
			if trimmed := strings.TrimSpace(*name); trimmed != "" {
				f.Name = trimmed
			}
		}
		if manualLANAddrs != nil {
			f.ManualLANAddrs = cleanAddrList(*manualLANAddrs)
		}
		if replyPolicy != nil {
			f.ReplyPolicy = strings.TrimSpace(*replyPolicy)
		}
		if shareNote != nil {
			f.ShareNote = strings.TrimSpace(*shareNote)
		}
		if exposedCatIDs != nil {
			if len(*exposedCatIDs) == 0 {
				f.ExposedCatIDs = nil
			} else {
				f.ExposedCatIDs = append([]string(nil), *exposedCatIDs...)
			}
		}
		out := *f
		return out, true, fs.saveLocked()
	}
	return Friend{}, false, nil
}

func (fs *fileStore) updateFriendMeta(deviceID string, name *string, manualLANAddrs *[]string, topicID *string, lastContact *string) (Friend, bool, error) {
	fs.mu.Lock()
	defer fs.mu.Unlock()
	for i := range fs.state.Friends {
		if fs.state.Friends[i].DeviceID != deviceID {
			continue
		}
		if name != nil {
			trimmed := strings.TrimSpace(*name)
			if trimmed != "" {
				fs.state.Friends[i].Name = trimmed
			}
		}
		if manualLANAddrs != nil {
			fs.state.Friends[i].ManualLANAddrs = cleanAddrList(*manualLANAddrs)
		}
		if topicID != nil {
			fs.state.Friends[i].TopicID = strings.TrimSpace(*topicID)
		}
		if lastContact != nil {
			fs.state.Friends[i].LastContactAt = strings.TrimSpace(*lastContact)
		}
		out := fs.state.Friends[i]
		return out, true, fs.saveLocked()
	}
	return Friend{}, false, nil
}

func (fs *fileStore) syncPeerInfo(deviceID, deviceName string, lanAddrs []string, cats []FriendCat, touchContact bool) error {
	fs.mu.Lock()
	defer fs.mu.Unlock()
	for i := range fs.state.Friends {
		if fs.state.Friends[i].DeviceID != deviceID {
			continue
		}
		if strings.TrimSpace(deviceName) != "" {
			fs.state.Friends[i].DeviceName = strings.TrimSpace(deviceName)
		}
		if lanAddrs != nil {
			fs.state.Friends[i].LANAddrs = cleanAddrList(lanAddrs)
		}
		// nil means the peer omitted the list (legacy client); non-nil empty means explicitly cleared.
		if cats != nil {
			fs.state.Friends[i].Cats = append([]FriendCat{}, cats...)
		}
		if touchContact {
			fs.state.Friends[i].LastContactAt = time.Now().UTC().Format(time.RFC3339)
		}
		return fs.saveLocked()
	}
	return nil
}

func (fs *fileStore) removeFriend(deviceID string) (bool, error) {
	fs.mu.Lock()
	defer fs.mu.Unlock()
	idx := -1
	for i, f := range fs.state.Friends {
		if f.DeviceID == deviceID {
			idx = i
			break
		}
	}
	if idx < 0 {
		return false, nil
	}
	fs.state.Friends = append(fs.state.Friends[:idx], fs.state.Friends[idx+1:]...)
	// Drop any threads belonging to this removed friend.
	kept := fs.state.Threads[:0]
	for _, tr := range fs.state.Threads {
		if tr.FriendDeviceID != deviceID {
			kept = append(kept, tr)
		}
	}
	fs.state.Threads = kept
	return true, fs.saveLocked()
}

func (fs *fileStore) saveThread(tr ThreadRoute) error {
	if strings.TrimSpace(tr.ThreadID) == "" {
		return nil
	}
	fs.mu.Lock()
	defer fs.mu.Unlock()
	tr.UpdatedAt = time.Now().UTC().Format(time.RFC3339)
	out := make([]ThreadRoute, 0, len(fs.state.Threads)+1)
	out = append(out, tr)
	for _, existing := range fs.state.Threads {
		if existing.ThreadID == tr.ThreadID {
			continue
		}
		out = append(out, existing)
		if len(out) >= MaxStoredThreads {
			break
		}
	}
	fs.state.Threads = out
	return fs.saveLocked()
}

func (fs *fileStore) findThread(threadID string) (ThreadRoute, bool) {
	fs.mu.RLock()
	defer fs.mu.RUnlock()
	for _, tr := range fs.state.Threads {
		if tr.ThreadID == threadID {
			return tr, true
		}
	}
	return ThreadRoute{}, false
}

func (fs *fileStore) findLatestThreadForTopic(topicID, friendDeviceID string) (ThreadRoute, bool) {
	fs.mu.RLock()
	defer fs.mu.RUnlock()
	for _, tr := range fs.state.Threads {
		if tr.LocalTopicID == topicID && (friendDeviceID == "" || tr.FriendDeviceID == friendDeviceID) {
			return tr, true
		}
	}
	return ThreadRoute{}, false
}
