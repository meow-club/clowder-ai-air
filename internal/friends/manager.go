package friends

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"net/http"
	"regexp"
	"strings"
	"sync"
	"time"
	"unicode"

	"github.com/meow-club/clowder-ai-air/internal/relay"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

var (
	ErrFriendNotFound  = errors.New("friend not found")
	ErrFriendOffline   = errors.New("friend is offline")
	ErrHopLimitReached = errors.New("friend conversation hop limit reached")
	ErrSelfFriend      = errors.New("cannot add this device as a friend")
	ErrRelayNotReady   = errors.New("relay manager unavailable")
	ErrInvalidReply    = errors.New("unauthenticated or invalid peer reply")
)

const (
	dedupCacheTTL      = 10 * time.Minute
	dedupCacheMaxItems = 512
	lanRebindWindow    = 2500 * time.Millisecond
	lanRebindInterval  = 40 * time.Millisecond
)

var reSafeIdentifier = regexp.MustCompile(`^[A-Za-z0-9_-]{1,64}$`)

// IsSafeIdentifier reports whether s is a safe ASCII identifier usable in protocol IDs and CLI flags.
func IsSafeIdentifier(s string) bool {
	return reSafeIdentifier.MatchString(strings.TrimSpace(s))
}

func sanitizeDisplayLabel(s string, maxRunes int) string {
	var b strings.Builder
	count := 0
	for _, r := range strings.TrimSpace(s) {
		if r == '<' || r == '>' || r == '\r' || r == '\n' || r == '\t' || unicode.IsControl(r) {
			continue
		}
		b.WriteRune(r)
		count++
		if maxRunes > 0 && count >= maxRunes {
			break
		}
	}
	return strings.TrimSpace(b.String())
}

// TransportVia indicates which route carried a message or probe.
type TransportVia string

const (
	ViaLAN     TransportVia = "lan"
	ViaRelay   TransportVia = "relay"
	ViaOffline TransportVia = "offline"
)

// LivePeerState holds transient reachability and latency observed for a friend.
type LivePeerState struct {
	RelayOnline bool         `json:"relayOnline"`
	Status      TransportVia `json:"status"` // lan | relay | offline
	LatencyMS   int64        `json:"latencyMs,omitempty"`
	ActiveAddr  string       `json:"activeAddr,omitempty"`
	CheckedAt   string       `json:"checkedAt,omitempty"`
}

// FriendView is the public view returned to the UI and CLI.
type FriendView struct {
	DeviceID       string       `json:"deviceId"`
	Fingerprint    string       `json:"fingerprint"`
	Name           string       `json:"name"`
	DeviceName     string       `json:"deviceName,omitempty"`
	RelayURL       string       `json:"relayUrl,omitempty"`
	LANAddrs       []string     `json:"lanAddrs"`
	ManualLANAddrs []string     `json:"manualLanAddrs"`
	Cats           []FriendCat  `json:"cats"`
	TopicID        string       `json:"topicId,omitempty"`
	AddedAt        string       `json:"addedAt"`
	LastContactAt  string       `json:"lastContactAt,omitempty"`
	Status         TransportVia `json:"status"`
	LatencyMS      int64        `json:"latencyMs,omitempty"`
	ActiveAddr     string       `json:"activeAddr,omitempty"`
}

// SnapshotView is the complete public snapshot returned by GET /api/v1/friends.
type SnapshotView struct {
	DeviceID       string        `json:"deviceId"`
	Fingerprint    string        `json:"fingerprint"`
	Profile        ProfileConfig `json:"profile"`
	ExposedCats    []FriendCat   `json:"exposedCats"`
	EffectivePort  int           `json:"effectiveLanPort"`
	DetectedLAN    []string      `json:"detectedLanAddrs"`
	LANListening   bool          `json:"lanListening"`
	LANError       string        `json:"lanError,omitempty"`
	RelayURL       string        `json:"relayUrl"`
	RelayConnected bool          `json:"relayConnected"`
	RelayError     string        `json:"relayError,omitempty"`
	Friends        []FriendView  `json:"friends"`
}

// SendRequest describes a local request to send a plain-text message to a friend's cat.
type SendRequest struct {
	FriendQuery   string `json:"friend"`
	TargetCat     string `json:"cat,omitempty"`
	Text          string `json:"text"`
	ThreadID      string `json:"threadId,omitempty"`
	LocalTopicID  string `json:"topicId,omitempty"`
	LocalAgentID  string `json:"agentId,omitempty"`
	LocalCatName  string `json:"catName,omitempty"`
	IsFriendTopic bool   `json:"isFriendTopic,omitempty"`
	Hop           int    `json:"hop,omitempty"`
}

// SendResult reports synchronous delivery outcome.
type SendResult struct {
	Delivered      bool         `json:"delivered"`
	Offline        bool         `json:"offline,omitempty"`
	FriendDeviceID string       `json:"friendDeviceId"`
	FriendName     string       `json:"friendName"`
	TargetCat      string       `json:"targetCat"`
	ThreadID       string       `json:"threadId"`
	Via            TransportVia `json:"via"`
	LatencyMS      int64        `json:"latencyMs,omitempty"`
	Error          string       `json:"error,omitempty"`
}

// IncomingMessage is delivered to the engine when an authenticated friend message arrives.
type IncomingMessage struct {
	Friend        Friend
	FromCatName   string
	TargetCatID   string
	TargetCatName string
	Text          string
	ThreadID      string
	Hop           int
	Via           TransportVia
	MatchedRoute  *ThreadRoute // non-nil when replying to an existing local thread
}

// IncomingResult is returned by the engine after persisting/dispatching an incoming message.
type IncomingResult struct {
	LocalTopicID string
	LocalAgentID string
	TargetCat    string
}

// AgentProvider returns currently configured local agents (read from store).
type AgentProvider func(ctx context.Context) ([]store.Agent, error)

// IncomingHandler persists and dispatches an authenticated incoming message from a friend.
type IncomingHandler func(ctx context.Context, msg IncomingMessage) (IncomingResult, error)

// Wire inner payloads (encrypted inside WirePacket.Ct).
type handshakeReqPayload struct {
	ReqID      string      `json:"reqId"`
	Code       string      `json:"code"`
	Name       string      `json:"name"`
	DeviceName string      `json:"deviceName,omitempty"`
	RelayURL   string      `json:"relayUrl,omitempty"`
	LANAddrs   []string    `json:"lanAddrs,omitempty"`
	Cats       []FriendCat `json:"cats,omitempty"`
}

type handshakeRespPayload struct {
	ReqID      string      `json:"reqId"`
	Name       string      `json:"name"`
	DeviceName string      `json:"deviceName,omitempty"`
	RelayURL   string      `json:"relayUrl,omitempty"`
	LANAddrs   []string    `json:"lanAddrs,omitempty"`
	Cats       []FriendCat `json:"cats,omitempty"`
}

type pingPayload struct {
	ReqID      string      `json:"reqId"`
	Name       string      `json:"name"`
	DeviceName string      `json:"deviceName,omitempty"`
	LANAddrs   []string    `json:"lanAddrs,omitempty"`
	Cats       []FriendCat `json:"cats,omitempty"`
}

type messagePayload struct {
	ReqID          string      `json:"reqId"`
	ThreadID       string      `json:"threadId"`
	Hop            int         `json:"hop"`
	FromCatName    string      `json:"fromCatName,omitempty"`
	ToCatName      string      `json:"toCatName,omitempty"`
	Text           string      `json:"text"`
	SenderName     string      `json:"senderName,omitempty"`
	SenderLANAddrs []string    `json:"senderLanAddrs,omitempty"`
	SenderCats     []FriendCat `json:"senderCats,omitempty"`
}

type messageAckPayload struct {
	ReqID     string      `json:"reqId"`
	Accepted  bool        `json:"accepted"`
	TargetCat string      `json:"targetCat,omitempty"`
	LANAddrs  []string    `json:"lanAddrs,omitempty"`
	Cats      []FriendCat `json:"cats,omitempty"`
}

type dedupEntry struct {
	reply     []byte
	err       error
	expiresAt time.Time
}

type dedupFlight struct {
	done  chan struct{}
	reply []byte
	err   error
}

// Manager coordinates friend identity, LAN direct thin listener, blind relay fallback,
// reachability probing, and synchronous message exchange.
type Manager struct {
	store     *fileStore
	relayMgr  *relay.Manager
	agentsFn  AgentProvider
	onMessage IncomingHandler

	mu          sync.RWMutex
	lanSrv      *lanServer
	lanPort     int
	lanErr      string
	lanGen      uint64
	live        map[string]LivePeerState
	onUpdatedFn func(SnapshotView)
	closed      bool

	dedupMu       sync.Mutex
	recentReplies map[string]dedupEntry
	inFlight      map[string]*dedupFlight
}

// NewManager initializes the friends manager backed by <dataDir>/friends.json.
func NewManager(configPath string, relayMgr *relay.Manager, agentsFn AgentProvider) (*Manager, error) {
	fs, err := newFileStore(configPath)
	if err != nil {
		return nil, err
	}
	m := &Manager{
		store:         fs,
		relayMgr:      relayMgr,
		agentsFn:      agentsFn,
		live:          make(map[string]LivePeerState),
		recentReplies: make(map[string]dedupEntry),
		inFlight:      make(map[string]*dedupFlight),
	}
	if relayMgr != nil {
		relayMgr.SetPeerHandlers(m.handleRelayPacket, m.handleRelayPeerStatus)
	}
	return m, nil
}

// SetIncomingHandler wires the engine handler invoked when a friend message arrives.
func (m *Manager) SetIncomingHandler(fn IncomingHandler) {
	m.mu.Lock()
	m.onMessage = fn
	m.mu.Unlock()
}

// SetUpdatedObserver registers a callback fired whenever friend state or online status changes.
func (m *Manager) SetUpdatedObserver(fn func(SnapshotView)) {
	m.mu.Lock()
	m.onUpdatedFn = fn
	m.mu.Unlock()
}

// Start brings up the isolated LAN packet listener (if enabled) and subscribes peer status on the relay.
func (m *Manager) Start() {
	m.mu.Lock()
	m.closed = false
	m.mu.Unlock()
	m.reconcileLANListener()
	m.reconcileRelayDemand()
}

// Close shuts down the LAN thin listener cleanly (safe for hot handover).
func (m *Manager) Close() {
	m.mu.Lock()
	m.closed = true
	m.lanGen++
	srv := m.lanSrv
	m.lanSrv = nil
	m.lanPort = 0
	m.mu.Unlock()
	if srv != nil {
		srv.Close()
	}
}

func (m *Manager) notifyUpdated() {
	m.mu.RLock()
	fn := m.onUpdatedFn
	m.mu.RUnlock()
	if fn != nil {
		fn(m.Snapshot(context.Background()))
	}
}

func (m *Manager) identity() (*relay.IdentityKey, error) {
	if m.relayMgr == nil {
		return nil, ErrRelayNotReady
	}
	id := m.relayMgr.Identity()
	if id == nil {
		return nil, ErrRelayNotReady
	}
	return id, nil
}

func (m *Manager) reconcileLANListener() {
	st := m.store.snapshot()
	m.mu.Lock()
	if m.closed {
		m.mu.Unlock()
		return
	}
	curSrv := m.lanSrv
	curPort := m.lanPort
	wantEnabled := st.Profile.LANEnabled
	wantPort := st.Profile.LANPort
	if wantPort < 0 || wantPort > 65535 {
		wantPort = DefaultLANPort
	}
	// Keep existing listener if configuration matches.
	if wantEnabled && curSrv != nil && (wantPort == 0 || curPort == wantPort) {
		m.mu.Unlock()
		return
	}
	m.lanGen++
	gen := m.lanGen
	m.lanSrv = nil
	m.lanPort = 0
	m.lanErr = ""
	m.mu.Unlock()

	if curSrv != nil {
		curSrv.Close()
	}
	if !wantEnabled {
		return
	}

	srv, err := startLANServer(wantPort, m.handleLANPacket)
	if err == nil {
		m.installLANServer(gen, srv, "")
		return
	}
	if wantPort == 0 {
		m.installLANServer(gen, nil, err.Error())
		return
	}

	// Fixed port is busy (most commonly during hot handover overlap while the old process releases it).
	// Retry binding the fixed port briefly in the background before falling back to an ephemeral port.
	m.mu.Lock()
	if m.lanGen == gen && !m.closed {
		m.lanErr = err.Error()
	}
	m.mu.Unlock()

	go m.retryFixedLANPort(gen, wantPort)
}

func (m *Manager) retryFixedLANPort(gen uint64, wantPort int) {
	deadline := time.Now().Add(lanRebindWindow)
	var lastErr error
	for time.Now().Before(deadline) {
		time.Sleep(lanRebindInterval)
		m.mu.RLock()
		stale := m.closed || m.lanGen != gen
		m.mu.RUnlock()
		if stale {
			return
		}
		srv, err := startLANServer(wantPort, m.handleLANPacket)
		if err == nil {
			m.installLANServer(gen, srv, "")
			m.notifyUpdated()
			return
		}
		lastErr = err
	}

	m.mu.RLock()
	stale := m.closed || m.lanGen != gen
	m.mu.RUnlock()
	if stale {
		return
	}
	// Fixed port stayed occupied by an unrelated process -> fall back to an ephemeral port.
	srv, err := startLANServer(0, m.handleLANPacket)
	if err != nil {
		errText := err.Error()
		if lastErr != nil {
			errText = lastErr.Error()
		}
		m.installLANServer(gen, nil, errText)
	} else {
		m.installLANServer(gen, srv, "")
	}
	m.notifyUpdated()
}

func (m *Manager) installLANServer(gen uint64, srv *lanServer, errText string) {
	m.mu.Lock()
	if m.closed || m.lanGen != gen {
		m.mu.Unlock()
		if srv != nil {
			srv.Close()
		}
		return
	}
	if srv != nil {
		m.lanSrv = srv
		m.lanPort = srv.port
		m.lanErr = ""
		host := srv.host
		if host == "" {
			host = "0.0.0.0"
		}
		log.Printf("friends: LAN direct thin listener ready on %s:%d", host, srv.port)
	} else {
		m.lanErr = errText
		log.Printf("friends: failed to start LAN listener: %s", errText)
	}
	m.mu.Unlock()
}

func (m *Manager) reconcileRelayDemand() {
	if m.relayMgr == nil {
		return
	}
	st := m.store.snapshot()
	needRelay := len(st.Friends) > 0 || m.store.hasValidInvite()
	m.relayMgr.SetDemandPeerRelay(needRelay)

	ids := make([]string, 0, len(st.Friends))
	for _, f := range st.Friends {
		ids = append(ids, f.DeviceID)
	}
	m.relayMgr.WatchPeers(ids)
}

func (m *Manager) localLANAddrs() []string {
	st := m.store.snapshot()
	if !st.Profile.LANEnabled {
		return nil
	}
	m.mu.RLock()
	port := m.lanPort
	m.mu.RUnlock()
	var addrs []string
	if port > 0 {
		addrs = append(addrs, DetectLocalLANAddrs(port)...)
	}
	addrs = append(addrs, st.Profile.ExtraLANAddrs...)
	return cleanAddrList(addrs)
}

// LocalExposedCats resolves the local cats visible to friends (always including the default reception cat).
func (m *Manager) LocalExposedCats(ctx context.Context) ([]FriendCat, string) {
	st := m.store.snapshot()
	var agents []store.Agent
	if m.agentsFn != nil {
		if list, err := m.agentsFn(ctx); err == nil {
			agents = list
		}
	}
	if len(agents) == 0 {
		return nil, st.Profile.DefaultCatID
	}

	defaultID := strings.TrimSpace(st.Profile.DefaultCatID)
	var defaultAgent *store.Agent
	for i := range agents {
		if agents[i].ID == defaultID {
			defaultAgent = &agents[i]
			break
		}
	}
	if defaultAgent == nil {
		for i := range agents {
			if agents[i].IsCallable() {
				defaultAgent = &agents[i]
				break
			}
		}
	}
	if defaultAgent == nil {
		defaultAgent = &agents[0]
	}
	defaultID = defaultAgent.ID

	exposedSet := map[string]bool{defaultID: true}
	for _, cid := range st.Profile.ExposedCatIDs {
		cid = strings.TrimSpace(cid)
		if cid != "" {
			exposedSet[cid] = true
		}
	}

	out := make([]FriendCat, 0, len(exposedSet))
	addCat := func(a store.Agent, isDef bool) {
		name := strings.TrimSpace(a.DisplayName)
		if name == "" {
			name = strings.TrimSpace(a.Name)
		}
		if name == "" {
			name = a.ID
		}
		role := strings.TrimSpace(a.Profile.Summary)
		if role == "" && isDef {
			role = "默认接待"
		}
		out = append(out, FriendCat{
			ID:        a.ID,
			Name:      name,
			Role:      role,
			Color:     a.Color,
			Avatar:    a.Avatar,
			Adapter:   a.Adapter,
			IsDefault: isDef,
		})
	}
	addCat(*defaultAgent, true)
	for _, a := range agents {
		if a.ID == defaultID || !exposedSet[a.ID] {
			continue
		}
		addCat(a, false)
	}
	return out, defaultID
}

// Snapshot returns the safe public view of host profile, LAN/relay status, and friends list.
func (m *Manager) Snapshot(ctx context.Context) SnapshotView {
	st := m.store.snapshot()
	exposed, defID := m.LocalExposedCats(ctx)
	profile := st.Profile
	profile.DefaultCatID = defID
	profile.ExposedCatIDs = make([]string, 0, len(exposed))
	for _, c := range exposed {
		profile.ExposedCatIDs = append(profile.ExposedCatIDs, c.ID)
	}
	if profile.ExtraLANAddrs == nil {
		profile.ExtraLANAddrs = []string{}
	}

	m.mu.RLock()
	lanPort := m.lanPort
	lanListening := m.lanSrv != nil
	lanErr := m.lanErr
	liveCopy := make(map[string]LivePeerState, len(m.live))
	for k, v := range m.live {
		liveCopy[k] = v
	}
	m.mu.RUnlock()

	var devID, fp, relayURL, relayErr string
	var relayConnected bool
	if m.relayMgr != nil {
		rv := m.relayMgr.Status()
		devID = rv.DeviceID
		fp = rv.Fingerprint
		relayURL = rv.RelayURL
		relayConnected = rv.Connected
		relayErr = rv.LastError
	}

	friendsView := make([]FriendView, 0, len(st.Friends))
	for _, f := range st.Friends {
		ls := liveCopy[f.DeviceID]
		status := ls.Status
		if status == "" {
			if ls.RelayOnline {
				status = ViaRelay
			} else {
				status = ViaOffline
			}
		}
		lanAddrs := f.LANAddrs
		if lanAddrs == nil {
			lanAddrs = []string{}
		}
		manualAddrs := f.ManualLANAddrs
		if manualAddrs == nil {
			manualAddrs = []string{}
		}
		cats := f.Cats
		if cats == nil {
			cats = []FriendCat{}
		}
		friendsView = append(friendsView, FriendView{
			DeviceID:       f.DeviceID,
			Fingerprint:    relay.FormatFingerprint(f.DeviceID),
			Name:           f.Name,
			DeviceName:     f.DeviceName,
			RelayURL:       f.RelayURL,
			LANAddrs:       lanAddrs,
			ManualLANAddrs: manualAddrs,
			Cats:           cats,
			TopicID:        f.TopicID,
			AddedAt:        f.AddedAt,
			LastContactAt:  f.LastContactAt,
			Status:         status,
			LatencyMS:      ls.LatencyMS,
			ActiveAddr:     ls.ActiveAddr,
		})
	}

	detected := m.localLANAddrs()
	if detected == nil {
		detected = []string{}
	}

	return SnapshotView{
		DeviceID:       devID,
		Fingerprint:    fp,
		Profile:        profile,
		ExposedCats:    exposed,
		EffectivePort:  lanPort,
		DetectedLAN:    detected,
		LANListening:   lanListening,
		LANError:       lanErr,
		RelayURL:       relayURL,
		RelayConnected: relayConnected,
		RelayError:     relayErr,
		Friends:        friendsView,
	}
}

// HasFriends reports whether at least one friend is configured (used to gate prompt injection).
func (m *Manager) HasFriends() bool {
	if m == nil {
		return false
	}
	return len(m.store.snapshot().Friends) > 0
}

// FindFriend looks up a friend by device ID, prefix, display name, or device name.
func (m *Manager) FindFriend(query string) (Friend, bool) {
	return m.store.findFriend(query)
}

// GetFriend returns a friend by exact device ID.
func (m *Manager) GetFriend(deviceID string) (Friend, bool) {
	return m.store.getFriend(deviceID)
}

// BindFriendTopic stores the dedicated friend topic ID on the friend record.
func (m *Manager) BindFriendTopic(deviceID, topicID string) error {
	_, _, err := m.store.updateFriendMeta(deviceID, nil, nil, &topicID, nil)
	if err == nil {
		m.notifyUpdated()
	}
	return err
}

// UpdateProfile updates the local host card, exposed cats, and LAN direct settings.
func (m *Manager) UpdateProfile(ctx context.Context, displayName *string, defaultCatID *string, exposedCatIDs *[]string, lanEnabled *bool, lanPort *int, extraLANAddrs *[]string) (SnapshotView, error) {
	m.store.mu.Lock()
	p := m.store.state.Profile
	if displayName != nil {
		v := sanitizeDisplayLabel(*displayName, 48)
		if v != "" {
			p.DisplayName = v
		}
	}
	if defaultCatID != nil {
		p.DefaultCatID = strings.TrimSpace(*defaultCatID)
	}
	if exposedCatIDs != nil {
		clean := make([]string, 0, len(*exposedCatIDs))
		seen := map[string]bool{}
		for _, id := range *exposedCatIDs {
			id = strings.TrimSpace(id)
			if id != "" && !seen[id] {
				seen[id] = true
				clean = append(clean, id)
			}
		}
		p.ExposedCatIDs = clean
	}
	if p.DefaultCatID != "" {
		found := false
		for _, id := range p.ExposedCatIDs {
			if id == p.DefaultCatID {
				found = true
				break
			}
		}
		if !found {
			p.ExposedCatIDs = append([]string{p.DefaultCatID}, p.ExposedCatIDs...)
		}
	}
	if lanEnabled != nil {
		p.LANEnabled = *lanEnabled
	}
	if lanPort != nil {
		if *lanPort < 0 || *lanPort > 65535 {
			m.store.mu.Unlock()
			return SnapshotView{}, errors.New("端口必须在 0–65535 之间")
		}
		p.LANPort = *lanPort
	}
	if extraLANAddrs != nil {
		p.ExtraLANAddrs = cleanAddrList(*extraLANAddrs)
	}
	m.store.state.Profile = p
	err := m.store.saveLocked()
	m.store.mu.Unlock()
	if err != nil {
		return SnapshotView{}, err
	}
	m.reconcileLANListener()
	snap := m.Snapshot(ctx)
	m.notifyUpdated()
	return snap, nil
}

// CreateInvite generates a 24h single-use invite code (preferring a 13-char CAT-XXXX-XXXX
// blind-encrypted relay short code with automatic fallback to a compact clowder-f2:// offline code)
// and ensures relay connectivity for incoming handshakes.
func (m *Manager) CreateInvite(ctx context.Context) (ActiveInvite, error) {
	id, err := m.identity()
	if err != nil {
		return ActiveInvite{}, err
	}
	randBytes, err := relay.RandomBytes(16)
	if err != nil {
		return ActiveInvite{}, err
	}
	secretCode := relay.B64U(randBytes)

	st := m.store.snapshot()
	cats, _ := m.LocalExposedCats(ctx)
	lanAddrs := m.localLANAddrs()
	relayURL := m.relayMgr.EffectiveRelayURL()

	payload := InvitePayload{
		Version:    1,
		DeviceID:   id.DeviceID(),
		SignPub:    relay.B64U(id.PublicBytes()),
		Name:       st.Profile.DisplayName,
		DeviceName: m.relayMgr.Status().DeviceName,
		RelayURL:   relayURL,
		LANAddrs:   lanAddrs,
		Code:       secretCode,
		Cats:       cats,
	}
	offlineCode, err := EncodeCompactInviteCode(payload)
	if err != nil {
		return ActiveInvite{}, err
	}

	// Prefer short CAT-XXXX-XXXX blind envelope on the relay; fall back cleanly to compact offline code.
	var (
		shortCode   string
		relayID     string
		deleteToken string
		mode        = "offline"
		primaryCode = offlineCode
	)
	if relayURL != "" {
		if cand, gerr := GenerateShortInviteCode(); gerr == nil {
			if lid, blob, serr := SealInviteEnvelope(cand, payload); serr == nil {
				if delBytes, derr := relay.RandomBytes(16); derr == nil {
					delTok := relay.B64U(delBytes)
					delSum := sha256.Sum256([]byte(delTok))
					delHash := hex.EncodeToString(delSum[:])
					if perr := m.relayMgr.PutBlindInvite(ctx, lid, blob, delHash, DefaultInviteTTL); perr == nil {
						shortCode = cand
						relayID = lid
						deleteToken = delTok
						mode = "short"
						primaryCode = cand
					} else {
						log.Printf("friends: blind short invite unavailable, falling back to compact offline code: %v", perr)
					}
				}
			}
		}
	}

	exp, prevRelayID, prevDeleteToken := m.store.setInviteTicket(secretCode, DefaultInviteTTL, relayID, deleteToken)
	m.reconcileRelayDemand()
	if prevRelayID != "" && prevDeleteToken != "" && prevRelayID != relayID {
		go func(rid, rtok string) {
			_ = m.relayMgr.DeleteBlindInvite(context.Background(), rid, rtok)
		}(prevRelayID, prevDeleteToken)
	}

	qrSVG, qrHasCenter, _ := relay.RenderRoundedQRSVG(primaryCode, mode == "short")
	var offlineQRSVG string
	if mode == "short" {
		offlineQRSVG, _, _ = relay.RenderRoundedQRSVG(offlineCode, false)
	} else {
		offlineQRSVG = qrSVG
	}

	if lanAddrs == nil {
		lanAddrs = []string{}
	}
	if cats == nil {
		cats = []FriendCat{}
	}
	return ActiveInvite{
		Code:         primaryCode,
		ShortCode:    shortCode,
		OfflineCode:  offlineCode,
		Mode:         mode,
		QRSVG:        qrSVG,
		QRHasCenter:  qrHasCenter,
		OfflineQRSVG: offlineQRSVG,
		ExpiresAt:    exp.UTC().Format(time.RFC3339),
		DeviceID:     id.DeviceID(),
		Fingerprint:  relay.FormatFingerprint(id.DeviceID()),
		DisplayName:  st.Profile.DisplayName,
		LANAddrs:     lanAddrs,
		RelayURL:     relayURL,
		ExposedCats:  cats,
	}, nil
}

func (m *Manager) resolveInvitePayload(ctx context.Context, rawCode string) (InvitePayload, error) {
	s := strings.TrimSpace(rawCode)
	if s == "" {
		return InvitePayload{}, errors.New("邀请码不能为空")
	}
	if kind, extracted, ok := ExtractInviteInput(s); ok && kind == InviteInputShort {
		if m.relayMgr == nil {
			return InvitePayload{}, ErrRelayNotReady
		}
		lookupID, err := DeriveShortInviteLookupID(extracted)
		if err != nil {
			return InvitePayload{}, err
		}
		blob, err := m.relayMgr.GetBlindInvite(ctx, lookupID)
		if err != nil {
			switch {
			case errors.Is(err, relay.ErrInviteNotFound):
				return InvitePayload{}, errors.New("邀请码不存在、已过期或已被使用")
			case errors.Is(err, relay.ErrInviteRateLimited):
				return InvitePayload{}, errors.New("邀请码查询过于频繁，请稍后再试")
			default:
				return InvitePayload{}, fmt.Errorf("无法从中继解析短邀请码（请检查网络或改用离线码）: %w", err)
			}
		}
		return OpenInviteEnvelope(extracted, blob)
	}
	return ParseInviteCode(s)
}

func newReqID(prefix string) (string, error) {
	b, err := relay.RandomBytes(12)
	if err != nil {
		return "", err
	}
	return prefix + relay.B64U(b), nil
}

// AddByInvite parses a peer's single-use invite code (CAT-XXXX-XXXX short code, compact clowder-f2://,
// or legacy clowder-friend://v1), completes a signed E2EE handshake (LAN direct first when local LAN
// is enabled, blind relay fallback), and stores the friend locally.
func (m *Manager) AddByInvite(ctx context.Context, rawCode string, alias string) (FriendView, TransportVia, error) {
	id, err := m.identity()
	if err != nil {
		return FriendView{}, ViaOffline, err
	}
	inv, err := m.resolveInvitePayload(ctx, rawCode)
	if err != nil {
		return FriendView{}, ViaOffline, err
	}
	if inv.DeviceID == id.DeviceID() {
		return FriendView{}, ViaOffline, ErrSelfFriend
	}
	peerPubRaw, err := relay.DecodeB64U(inv.SignPub)
	if err != nil {
		return FriendView{}, ViaOffline, err
	}

	m.relayMgr.SetDemandPeerRelay(true)

	reqID, err := newReqID("hs_")
	if err != nil {
		return FriendView{}, ViaOffline, err
	}
	st := m.store.snapshot()
	myCats, _ := m.LocalExposedCats(ctx)
	reqBody, err := json.Marshal(handshakeReqPayload{
		ReqID:      reqID,
		Code:       inv.Code,
		Name:       st.Profile.DisplayName,
		DeviceName: m.relayMgr.Status().DeviceName,
		RelayURL:   m.relayMgr.EffectiveRelayURL(),
		LANAddrs:   m.localLANAddrs(),
		Cats:       myCats,
	})
	if err != nil {
		return FriendView{}, ViaOffline, err
	}
	packet, err := SealPacket(id, inv.DeviceID, peerPubRaw, KindHandshake, reqBody)
	if err != nil {
		return FriendView{}, ViaOffline, err
	}

	var verifiedResp handshakeRespPayload
	verifyResp := func(respRaw []byte) error {
		opened, oerr := OpenPacket(id, respRaw, peerPubRaw)
		if oerr != nil || opened.Kind != KindReply {
			return ErrInvalidReply
		}
		var r handshakeRespPayload
		if err := json.Unmarshal(opened.Plaintext, &r); err != nil {
			return ErrInvalidReply
		}
		if r.ReqID != reqID {
			return ErrInvalidReply
		}
		verifiedResp = r
		return nil
	}

	_, via, latency, activeAddr, err := m.dispatchPacket(ctx, inv.DeviceID, inv.LANAddrs, packet, true, verifyResp)
	if err != nil {
		m.reconcileRelayDemand()
		return FriendView{}, ViaOffline, err
	}

	displayName := sanitizeDisplayLabel(alias, 48)
	if displayName == "" {
		displayName = sanitizeDisplayLabel(verifiedResp.Name, 48)
	}
	if displayName == "" {
		displayName = sanitizeDisplayLabel(inv.Name, 48)
	}
	if displayName == "" {
		displayName = "猫咖好友"
	}
	cats := sanitizeFriendCats(verifiedResp.Cats)
	if len(cats) == 0 {
		cats = sanitizeFriendCats(inv.Cats)
	}
	lanAddrs := cleanAddrList(append(append([]string(nil), verifiedResp.LANAddrs...), inv.LANAddrs...))
	relayURL := relay.NormalizeRelayHTTPBase(verifiedResp.RelayURL)
	if relayURL == "" {
		relayURL = inv.RelayURL
	}
	if relayURL == "" {
		relayURL = m.relayMgr.EffectiveRelayURL()
	}

	friend := Friend{
		DeviceID:   inv.DeviceID,
		SignPub:    inv.SignPub,
		Name:       displayName,
		DeviceName: sanitizeDisplayLabel(verifiedResp.DeviceName, 64),
		RelayURL:   relayURL,
		LANAddrs:   lanAddrs,
		Cats:       cats,
		AddedAt:    time.Now().UTC().Format(time.RFC3339),
	}
	if err := m.store.upsertFriend(friend); err != nil {
		return FriendView{}, ViaOffline, err
	}

	m.recordLiveState(inv.DeviceID, via, latency, activeAddr, via == ViaRelay)
	m.reconcileRelayDemand()
	m.notifyUpdated()

	snap := m.Snapshot(ctx)
	for _, fv := range snap.Friends {
		if fv.DeviceID == inv.DeviceID {
			return fv, via, nil
		}
	}
	return FriendView{DeviceID: inv.DeviceID, Name: displayName, Status: via}, via, nil
}

// UpdateFriend updates a friend's local alias or manual LAN addresses.
func (m *Manager) UpdateFriend(ctx context.Context, deviceID string, name *string, manualLANAddrs *[]string) (SnapshotView, error) {
	var cleanName *string
	if name != nil {
		v := sanitizeDisplayLabel(*name, 48)
		cleanName = &v
	}
	_, ok, err := m.store.updateFriendMeta(deviceID, cleanName, manualLANAddrs, nil, nil)
	if err != nil {
		return SnapshotView{}, err
	}
	if !ok {
		return SnapshotView{}, ErrFriendNotFound
	}
	snap := m.Snapshot(ctx)
	m.notifyUpdated()
	return snap, nil
}

// RemoveFriend removes a friend locally, immediately invalidating their public key for future packets.
func (m *Manager) RemoveFriend(ctx context.Context, deviceID string) (SnapshotView, error) {
	removed, err := m.store.removeFriend(deviceID)
	if err != nil {
		return SnapshotView{}, err
	}
	if !removed {
		return SnapshotView{}, ErrFriendNotFound
	}
	m.mu.Lock()
	delete(m.live, deviceID)
	m.mu.Unlock()
	m.reconcileRelayDemand()
	snap := m.Snapshot(ctx)
	m.notifyUpdated()
	return snap, nil
}

// Probe actively checks the best reachable route (LAN direct first when enabled, blind relay fallback)
// and refreshes the friend's exposed cats and LAN addresses.
func (m *Manager) Probe(ctx context.Context, query string) (FriendView, error) {
	id, err := m.identity()
	if err != nil {
		return FriendView{}, err
	}
	f, ok := m.store.findFriend(query)
	if !ok {
		return FriendView{}, ErrFriendNotFound
	}
	peerPubRaw, err := relay.DecodeB64U(f.SignPub)
	if err != nil {
		return FriendView{}, err
	}
	reqID, err := newReqID("pg_")
	if err != nil {
		return FriendView{}, err
	}
	st := m.store.snapshot()
	myCats, _ := m.LocalExposedCats(ctx)
	body, err := json.Marshal(pingPayload{
		ReqID:      reqID,
		Name:       st.Profile.DisplayName,
		DeviceName: m.relayMgr.Status().DeviceName,
		LANAddrs:   m.localLANAddrs(),
		Cats:       myCats,
	})
	if err != nil {
		return FriendView{}, err
	}
	packet, err := SealPacket(id, f.DeviceID, peerPubRaw, KindPing, body)
	if err != nil {
		return FriendView{}, err
	}

	var verifiedRep pingPayload
	verifyResp := func(respRaw []byte) error {
		opened, oerr := OpenPacket(id, respRaw, peerPubRaw)
		if oerr != nil || opened.Kind != KindReply {
			return ErrInvalidReply
		}
		var rep pingPayload
		if err := json.Unmarshal(opened.Plaintext, &rep); err != nil {
			return ErrInvalidReply
		}
		if rep.ReqID != reqID {
			return ErrInvalidReply
		}
		verifiedRep = rep
		return nil
	}

	addrs := candidateLANAddrs(f)
	_, via, latency, activeAddr, err := m.dispatchPacket(ctx, f.DeviceID, addrs, packet, false, verifyResp)
	if err != nil {
		if errors.Is(err, ErrFriendOffline) {
			m.recordLiveState(f.DeviceID, ViaOffline, 0, "", false)
			m.notifyUpdated()
			snap := m.Snapshot(ctx)
			for _, fv := range snap.Friends {
				if fv.DeviceID == f.DeviceID {
					return fv, nil
				}
			}
		}
		return FriendView{}, err
	}

	_ = m.store.syncPeerInfo(f.DeviceID, sanitizeDisplayLabel(verifiedRep.DeviceName, 64), verifiedRep.LANAddrs, sanitizeFriendCats(verifiedRep.Cats), false)
	m.recordLiveState(f.DeviceID, via, latency, activeAddr, via == ViaRelay)
	m.notifyUpdated()

	snap := m.Snapshot(ctx)
	for _, fv := range snap.Friends {
		if fv.DeviceID == f.DeviceID {
			return fv, nil
		}
	}
	return FriendView{}, ErrFriendNotFound
}

// SendMessage synchronously delivers a plain-text message to a friend's cat (LAN first when enabled,
// relay fallback). Every response must pass strict E2EE signature + ReqID + Accepted verification.
// Independent questions from a work topic without an explicit threadId always start a fresh thread (hop=1);
// explicit thread replies (or replies inside a dedicated friend topic) continue the thread under MaxFriendHops.
func (m *Manager) SendMessage(ctx context.Context, req SendRequest) (SendResult, error) {
	id, err := m.identity()
	if err != nil {
		return SendResult{}, err
	}
	text := strings.TrimSpace(req.Text)
	if text == "" {
		return SendResult{}, errors.New("消息内容不能为空")
	}
	f, ok := m.store.findFriend(req.FriendQuery)
	if !ok {
		return SendResult{}, fmt.Errorf("%w: %s", ErrFriendNotFound, req.FriendQuery)
	}
	peerPubRaw, err := relay.DecodeB64U(f.SignPub)
	if err != nil {
		return SendResult{}, err
	}

	threadID := strings.TrimSpace(req.ThreadID)
	if threadID != "" && !IsSafeIdentifier(threadID) {
		return SendResult{}, errors.New("无效的 threadId")
	}

	hop := req.Hop
	origin := !req.IsFriendTopic
	if threadID != "" {
		// Explicit reply on an existing thread -> increment hop and preserve origin flag.
		if existing, found := m.store.findThread(threadID); found {
			if hop <= 0 {
				hop = existing.LastHop + 1
			}
			origin = existing.Origin
		}
	} else if req.IsFriendTopic && req.LocalTopicID != "" {
		// Inside a friend's dedicated topic, auto-continue the latest inbound thread from this friend.
		if existing, found := m.store.findLatestThreadForTopic(req.LocalTopicID, f.DeviceID); found && !existing.Origin {
			threadID = existing.ThreadID
			if hop <= 0 {
				hop = existing.LastHop + 1
			}
			origin = false
		}
	}
	if threadID == "" {
		threadID, err = newReqID("ft_")
		if err != nil {
			return SendResult{}, err
		}
		if hop <= 0 {
			hop = 1
		}
	}
	if hop <= 0 {
		hop = 1
	}
	if hop > MaxFriendHops {
		return SendResult{}, fmt.Errorf("%w (上限 %d 跳)", ErrHopLimitReached, MaxFriendHops)
	}

	reqID, err := newReqID("fm_")
	if err != nil {
		return SendResult{}, err
	}

	st := m.store.snapshot()
	myCats, _ := m.LocalExposedCats(ctx)
	fromCat := strings.TrimSpace(req.LocalCatName)
	if fromCat == "" && len(myCats) > 0 {
		fromCat = myCats[0].Name
	}

	payloadBytes, err := json.Marshal(messagePayload{
		ReqID:          reqID,
		ThreadID:       threadID,
		Hop:            hop,
		FromCatName:    sanitizeDisplayLabel(fromCat, 48),
		ToCatName:      sanitizeDisplayLabel(req.TargetCat, 48),
		Text:           text,
		SenderName:     st.Profile.DisplayName,
		SenderLANAddrs: m.localLANAddrs(),
		SenderCats:     myCats,
	})
	if err != nil {
		return SendResult{}, err
	}
	packet, err := SealPacket(id, f.DeviceID, peerPubRaw, KindMessage, payloadBytes)
	if err != nil {
		return SendResult{}, err
	}

	var verifiedAck messageAckPayload
	verifyResp := func(respRaw []byte) error {
		opened, oerr := OpenPacket(id, respRaw, peerPubRaw)
		if oerr != nil || opened.Kind != KindReply {
			return ErrInvalidReply
		}
		var ack messageAckPayload
		if err := json.Unmarshal(opened.Plaintext, &ack); err != nil {
			return ErrInvalidReply
		}
		if ack.ReqID != reqID || !ack.Accepted {
			return ErrInvalidReply
		}
		verifiedAck = ack
		return nil
	}

	addrs := candidateLANAddrs(f)
	_, via, latency, activeAddr, err := m.dispatchPacket(ctx, f.DeviceID, addrs, packet, false, verifyResp)
	if err != nil {
		if errors.Is(err, ErrFriendOffline) {
			m.recordLiveState(f.DeviceID, ViaOffline, 0, "", false)
			m.notifyUpdated()
			return SendResult{
				Delivered:      false,
				Offline:        true,
				FriendDeviceID: f.DeviceID,
				FriendName:     f.Name,
				TargetCat:      strings.TrimSpace(req.TargetCat),
				ThreadID:       threadID,
				Via:            ViaOffline,
				Error:          fmt.Sprintf("%s 当前离线，消息未送达", f.Name),
			}, ErrFriendOffline
		}
		return SendResult{}, err
	}

	targetCat := sanitizeDisplayLabel(verifiedAck.TargetCat, 48)
	if targetCat == "" {
		targetCat = strings.TrimSpace(req.TargetCat)
	}
	if targetCat == "" && len(f.Cats) > 0 {
		targetCat = f.Cats[0].Name
	}
	_ = m.store.syncPeerInfo(f.DeviceID, "", verifiedAck.LANAddrs, sanitizeFriendCats(verifiedAck.Cats), true)

	if req.LocalTopicID != "" {
		_ = m.store.saveThread(ThreadRoute{
			ThreadID:       threadID,
			FriendDeviceID: f.DeviceID,
			LocalTopicID:   req.LocalTopicID,
			LocalAgentID:   req.LocalAgentID,
			FriendCatName:  targetCat,
			Origin:         origin,
			LastHop:        hop,
		})
	}

	m.recordLiveState(f.DeviceID, via, latency, activeAddr, via == ViaRelay)
	m.notifyUpdated()

	return SendResult{
		Delivered:      true,
		FriendDeviceID: f.DeviceID,
		FriendName:     f.Name,
		TargetCat:      targetCat,
		ThreadID:       threadID,
		Via:            via,
		LatencyMS:      latency.Milliseconds(),
	}, nil
}

func candidateLANAddrs(f Friend) []string {
	combined := make([]string, 0, len(f.ManualLANAddrs)+len(f.LANAddrs))
	combined = append(combined, f.ManualLANAddrs...)
	combined = append(combined, f.LANAddrs...)
	return cleanAddrList(combined)
}

func (m *Manager) dispatchPacket(
	ctx context.Context,
	targetDeviceID string,
	lanAddrs []string,
	rawPacket []byte,
	waitForRelay bool,
	verifyResp func([]byte) error,
) ([]byte, TransportVia, time.Duration, string, error) {
	// Step 1: Honor local LANEnabled switch symmetrically on both send and receive.
	st := m.store.snapshot()
	if st.Profile.LANEnabled && len(lanAddrs) > 0 {
		resp, dur, addr, err := tryLANAddrs(ctx, lanAddrs, rawPacket, verifyResp)
		if err == nil {
			return resp, ViaLAN, dur, addr, nil
		}
		var httpErr *lanHTTPError
		if errors.As(err, &httpErr) && httpErr.isClowder && (httpErr.status == http.StatusForbidden || httpErr.status == http.StatusTooManyRequests || httpErr.status == http.StatusBadRequest) {
			return nil, ViaLAN, dur, addr, err
		}
	}

	// Step 2: Fallback to Tencent Cloud blind relay.
	if m.relayMgr == nil {
		return nil, ViaOffline, 0, "", ErrFriendOffline
	}
	if waitForRelay && !m.relayMgr.Status().Connected {
		waitDeadline := time.Now().Add(3 * time.Second)
		for time.Now().Before(waitDeadline) && ctx.Err() == nil {
			if m.relayMgr.Status().Connected {
				break
			}
			time.Sleep(60 * time.Millisecond)
		}
	}

	start := time.Now()
	rctx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	resp, err := m.relayMgr.SendPeer(rctx, targetDeviceID, json.RawMessage(rawPacket))
	dur := time.Since(start)
	if err != nil {
		if errors.Is(err, relay.ErrPeerOffline) || errors.Is(err, relay.ErrRelayDisconnected) {
			return nil, ViaOffline, 0, "", ErrFriendOffline
		}
		return nil, ViaRelay, dur, "", err
	}
	if verifyResp != nil {
		if verr := verifyResp([]byte(resp)); verr != nil {
			return nil, ViaRelay, dur, "", verr
		}
	}
	return []byte(resp), ViaRelay, dur, "", nil
}

func (m *Manager) handleLANPacket(ctx context.Context, raw []byte) ([]byte, int, error) {
	resp, err := m.handleIncomingPacket(ctx, raw, ViaLAN)
	if err != nil {
		status := http.StatusForbidden
		if errors.Is(err, ErrHopLimitReached) {
			status = http.StatusTooManyRequests
		}
		return nil, status, err
	}
	return resp, http.StatusOK, nil
}

func (m *Manager) handleRelayPacket(ctx context.Context, fromDeviceID string, payload json.RawMessage) (json.RawMessage, error) {
	resp, err := m.handleIncomingPacket(ctx, []byte(payload), ViaRelay)
	if err != nil {
		return nil, err
	}
	return json.RawMessage(resp), nil
}

func (m *Manager) handleRelayPeerStatus(deviceID string, online bool, deviceName string) {
	m.mu.Lock()
	cur := m.live[deviceID]
	cur.RelayOnline = online
	if !online && cur.Status == ViaRelay {
		cur.Status = ViaOffline
		cur.LatencyMS = 0
	} else if online && (cur.Status == "" || cur.Status == ViaOffline) {
		cur.Status = ViaRelay
	}
	cur.CheckedAt = time.Now().UTC().Format(time.RFC3339)
	m.live[deviceID] = cur
	m.mu.Unlock()

	if clean := sanitizeDisplayLabel(deviceName, 64); clean != "" {
		_ = m.store.syncPeerInfo(deviceID, clean, nil, nil, false)
	}
	m.notifyUpdated()
}

func (m *Manager) recordLiveState(deviceID string, via TransportVia, latency time.Duration, activeAddr string, relayOnline bool) {
	m.mu.Lock()
	cur := m.live[deviceID]
	cur.Status = via
	cur.LatencyMS = latency.Milliseconds()
	cur.ActiveAddr = activeAddr
	if relayOnline {
		cur.RelayOnline = true
	} else if via == ViaOffline {
		cur.RelayOnline = false
	}
	cur.CheckedAt = time.Now().UTC().Format(time.RFC3339)
	m.live[deviceID] = cur
	m.mu.Unlock()
}

// runDeduped deduplicates incoming message deliveries by (fromDeviceID, reqID), coalescing
// concurrent duplicates and returning the cached signed reply for subsequent retries.
func (m *Manager) runDeduped(key string, fn func() ([]byte, error)) ([]byte, error) {
	if key == "" {
		return fn()
	}
	now := time.Now()
	m.dedupMu.Lock()
	if ent, ok := m.recentReplies[key]; ok {
		if now.Before(ent.expiresAt) {
			m.dedupMu.Unlock()
			return ent.reply, ent.err
		}
		delete(m.recentReplies, key)
	}
	if fl, ok := m.inFlight[key]; ok {
		m.dedupMu.Unlock()
		<-fl.done
		return fl.reply, fl.err
	}
	fl := &dedupFlight{done: make(chan struct{})}
	m.inFlight[key] = fl
	m.dedupMu.Unlock()

	reply, err := fn()

	m.dedupMu.Lock()
	fl.reply = reply
	fl.err = err
	close(fl.done)
	delete(m.inFlight, key)
	if err == nil {
		if len(m.recentReplies) >= dedupCacheMaxItems {
			// Sweep expired entries first, then evict one if still full.
			cutoff := time.Now()
			for k, v := range m.recentReplies {
				if cutoff.After(v.expiresAt) {
					delete(m.recentReplies, k)
				}
			}
			for k := range m.recentReplies {
				if len(m.recentReplies) < dedupCacheMaxItems {
					break
				}
				delete(m.recentReplies, k)
			}
		}
		m.recentReplies[key] = dedupEntry{
			reply:     reply,
			err:       nil,
			expiresAt: time.Now().Add(dedupCacheTTL),
		}
	}
	m.dedupMu.Unlock()
	return reply, err
}

func (m *Manager) handleIncomingPacket(ctx context.Context, raw []byte, via TransportVia) ([]byte, error) {
	id, err := m.identity()
	if err != nil {
		return nil, err
	}

	var peek struct {
		Kind         string `json:"kind"`
		FromDeviceID string `json:"fromDeviceId"`
	}
	if err := json.Unmarshal(raw, &peek); err != nil {
		return nil, errors.New("invalid packet")
	}

	if peek.Kind == KindHandshake {
		return m.handleHandshake(ctx, id, raw, via)
	}

	friend, ok := m.store.getFriend(peek.FromDeviceID)
	if !ok {
		return nil, ErrUnauthorizedPeer
	}
	expectedPub, err := relay.DecodeB64U(friend.SignPub)
	if err != nil {
		return nil, ErrUnauthorizedPeer
	}
	opened, err := OpenPacket(id, raw, expectedPub)
	if err != nil {
		return nil, err
	}

	switch opened.Kind {
	case KindPing:
		var req pingPayload
		if err := json.Unmarshal(opened.Plaintext, &req); err != nil {
			return nil, errors.New("invalid ping payload")
		}
		_ = m.store.syncPeerInfo(friend.DeviceID, sanitizeDisplayLabel(req.DeviceName, 64), req.LANAddrs, sanitizeFriendCats(req.Cats), false)
		m.recordLiveState(friend.DeviceID, via, 0, "", via == ViaRelay)
		m.notifyUpdated()
		st := m.store.snapshot()
		myCats, _ := m.LocalExposedCats(ctx)
		repBytes, err := json.Marshal(pingPayload{
			ReqID:      req.ReqID,
			Name:       st.Profile.DisplayName,
			DeviceName: m.relayMgr.Status().DeviceName,
			LANAddrs:   m.localLANAddrs(),
			Cats:       myCats,
		})
		if err != nil {
			return nil, err
		}
		return SealPacket(id, friend.DeviceID, expectedPub, KindReply, repBytes)

	case KindMessage:
		var req messagePayload
		if err := json.Unmarshal(opened.Plaintext, &req); err != nil {
			return nil, errors.New("invalid message payload")
		}
		if req.Hop > MaxFriendHops {
			return nil, ErrHopLimitReached
		}
		if req.ThreadID != "" && !IsSafeIdentifier(req.ThreadID) {
			return nil, errors.New("invalid threadId")
		}
		if req.ReqID != "" && !IsSafeIdentifier(req.ReqID) {
			return nil, errors.New("invalid reqId")
		}
		dedupKey := ""
		if req.ReqID != "" {
			dedupKey = friend.DeviceID + ":" + req.ReqID
		}
		return m.runDeduped(dedupKey, func() ([]byte, error) {
			return m.processIncomingMessage(ctx, id, friend, expectedPub, req, via)
		})

	default:
		return nil, fmt.Errorf("unsupported packet kind %q", opened.Kind)
	}
}

func (m *Manager) processIncomingMessage(
	ctx context.Context,
	id *relay.IdentityKey,
	friend Friend,
	expectedPub []byte,
	req messagePayload,
	via TransportVia,
) ([]byte, error) {
	_ = m.store.syncPeerInfo(friend.DeviceID, "", req.SenderLANAddrs, sanitizeFriendCats(req.SenderCats), true)
	if refreshed, exists := m.store.getFriend(friend.DeviceID); exists {
		friend = refreshed
	}

	targetCatID, targetCatName := m.resolveTargetCat(ctx, req.ToCatName)
	var matched *ThreadRoute
	if req.ThreadID != "" {
		if tr, found := m.store.findThread(req.ThreadID); found && tr.FriendDeviceID == friend.DeviceID {
			cp := tr
			matched = &cp
		}
	}

	m.mu.RLock()
	handler := m.onMessage
	m.mu.RUnlock()

	fromCatClean := sanitizeDisplayLabel(req.FromCatName, 48)
	var res IncomingResult
	if handler != nil {
		var herr error
		res, herr = handler(ctx, IncomingMessage{
			Friend:        friend,
			FromCatName:   fromCatClean,
			TargetCatID:   targetCatID,
			TargetCatName: targetCatName,
			Text:          req.Text,
			ThreadID:      req.ThreadID,
			Hop:           req.Hop,
			Via:           via,
			MatchedRoute:  matched,
		})
		if herr != nil {
			return nil, herr
		}
	}

	localTopicID := res.LocalTopicID
	localAgentID := res.LocalAgentID
	if localAgentID == "" {
		localAgentID = targetCatID
	}
	if res.TargetCat != "" {
		targetCatName = res.TargetCat
	}
	if req.ThreadID != "" && localTopicID != "" {
		origin := false
		if matched != nil {
			origin = matched.Origin
		}
		_ = m.store.saveThread(ThreadRoute{
			ThreadID:       req.ThreadID,
			FriendDeviceID: friend.DeviceID,
			LocalTopicID:   localTopicID,
			LocalAgentID:   localAgentID,
			FriendCatName:  fromCatClean,
			Origin:         origin,
			LastHop:        req.Hop,
		})
	}

	m.recordLiveState(friend.DeviceID, via, 0, "", via == ViaRelay)
	m.notifyUpdated()

	myCats, _ := m.LocalExposedCats(ctx)
	ackBytes, err := json.Marshal(messageAckPayload{
		ReqID:     req.ReqID,
		Accepted:  true,
		TargetCat: targetCatName,
		LANAddrs:  m.localLANAddrs(),
		Cats:      myCats,
	})
	if err != nil {
		return nil, err
	}
	return SealPacket(id, friend.DeviceID, expectedPub, KindReply, ackBytes)
}

func (m *Manager) handleHandshake(ctx context.Context, id *relay.IdentityKey, raw []byte, via TransportVia) ([]byte, error) {
	opened, err := OpenPacket(id, raw, nil)
	if err != nil {
		return nil, err
	}
	var req handshakeReqPayload
	if err := json.Unmarshal(opened.Plaintext, &req); err != nil {
		return nil, errors.New("invalid handshake payload")
	}
	consumed, relayID, deleteToken := m.store.consumeInviteCode(req.Code)
	if !consumed {
		return nil, errors.New("邀请码无效、已过期或已被使用")
	}
	if relayID != "" && deleteToken != "" && m.relayMgr != nil {
		go func(rid, rtok string) {
			_ = m.relayMgr.DeleteBlindInvite(context.Background(), rid, rtok)
		}(relayID, deleteToken)
	}

	name := sanitizeDisplayLabel(req.Name, 48)
	if name == "" {
		name = sanitizeDisplayLabel(req.DeviceName, 48)
	}
	if name == "" {
		name = "猫咖好友"
	}
	relayURL := relay.NormalizeRelayHTTPBase(req.RelayURL)
	if relayURL == "" {
		relayURL = m.relayMgr.EffectiveRelayURL()
	}

	friend := Friend{
		DeviceID:   opened.FromDeviceID,
		SignPub:    relay.B64U(opened.FromSignPub),
		Name:       name,
		DeviceName: sanitizeDisplayLabel(req.DeviceName, 64),
		RelayURL:   relayURL,
		LANAddrs:   cleanAddrList(req.LANAddrs),
		Cats:       sanitizeFriendCats(req.Cats),
		AddedAt:    time.Now().UTC().Format(time.RFC3339),
	}
	if err := m.store.upsertFriend(friend); err != nil {
		return nil, err
	}

	m.recordLiveState(friend.DeviceID, via, 0, "", via == ViaRelay)
	m.reconcileRelayDemand()
	m.notifyUpdated()

	st := m.store.snapshot()
	myCats, _ := m.LocalExposedCats(ctx)
	respBytes, err := json.Marshal(handshakeRespPayload{
		ReqID:      req.ReqID,
		Name:       st.Profile.DisplayName,
		DeviceName: m.relayMgr.Status().DeviceName,
		RelayURL:   m.relayMgr.EffectiveRelayURL(),
		LANAddrs:   m.localLANAddrs(),
		Cats:       myCats,
	})
	if err != nil {
		return nil, err
	}
	return SealPacket(id, friend.DeviceID, opened.FromSignPub, KindReply, respBytes)
}

func sanitizeFriendCats(in []FriendCat) []FriendCat {
	if len(in) == 0 {
		return nil
	}
	out := make([]FriendCat, 0, len(in))
	for _, c := range in {
		name := sanitizeDisplayLabel(c.Name, 32)
		if name == "" {
			continue
		}
		out = append(out, FriendCat{
			ID:        sanitizeDisplayLabel(c.ID, 48),
			Name:      name,
			Role:      sanitizeDisplayLabel(c.Role, 64),
			Color:     sanitizeDisplayLabel(c.Color, 24),
			Avatar:    sanitizeDisplayLabel(c.Avatar, 128),
			Adapter:   sanitizeDisplayLabel(c.Adapter, 32),
			IsDefault: c.IsDefault,
		})
	}
	return out
}

// resolveTargetCat maps an optional requested cat name/id strictly against the local exposed
// callable cat list, falling back to the default reception cat if unspecified or not exposed.
func (m *Manager) resolveTargetCat(ctx context.Context, requested string) (string, string) {
	exposed, defID := m.LocalExposedCats(ctx)
	if len(exposed) == 0 {
		return defID, ""
	}
	callable := map[string]bool{}
	if m.agentsFn != nil {
		if agents, err := m.agentsFn(ctx); err == nil {
			for _, a := range agents {
				if a.IsCallable() {
					callable[a.ID] = true
				}
			}
		}
	}
	isUsable := func(id string) bool {
		return len(callable) == 0 || callable[id]
	}

	q := strings.TrimSpace(requested)
	if q != "" {
		for _, c := range exposed {
			if isUsable(c.ID) && (strings.EqualFold(c.ID, q) || strings.EqualFold(c.Name, q)) {
				return c.ID, c.Name
			}
		}
	}
	for _, c := range exposed {
		if (c.IsDefault || c.ID == defID) && isUsable(c.ID) {
			return c.ID, c.Name
		}
	}
	for _, c := range exposed {
		if isUsable(c.ID) {
			return c.ID, c.Name
		}
	}
	return exposed[0].ID, exposed[0].Name
}
