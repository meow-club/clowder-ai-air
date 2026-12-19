package friends

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"net/http"
	"strings"
	"sync"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/relay"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

var (
	ErrFriendNotFound  = errors.New("friend not found")
	ErrFriendOffline   = errors.New("friend is offline")
	ErrHopLimitReached = errors.New("friend conversation hop limit reached")
	ErrSelfFriend      = errors.New("cannot add this device as a friend")
	ErrRelayNotReady   = errors.New("relay manager unavailable")
)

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
	DeviceID        string        `json:"deviceId"`
	Fingerprint     string        `json:"fingerprint"`
	Profile         ProfileConfig `json:"profile"`
	ExposedCats     []FriendCat   `json:"exposedCats"`
	EffectivePort   int           `json:"effectiveLanPort"`
	DetectedLAN     []string      `json:"detectedLanAddrs"`
	LANListening    bool          `json:"lanListening"`
	LANError        string        `json:"lanError,omitempty"`
	RelayURL        string        `json:"relayUrl"`
	RelayConnected  bool          `json:"relayConnected"`
	RelayError      string        `json:"relayError,omitempty"`
	Friends         []FriendView  `json:"friends"`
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
	Friend           Friend
	FromCatName      string
	TargetCatID      string
	TargetCatName    string
	Text             string
	ThreadID         string
	Hop              int
	Via              TransportVia
	MatchedRoute     *ThreadRoute // non-nil when replying to an existing local thread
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
	Code       string      `json:"code"`
	Name       string      `json:"name"`
	DeviceName string      `json:"deviceName,omitempty"`
	RelayURL   string      `json:"relayUrl,omitempty"`
	LANAddrs   []string    `json:"lanAddrs,omitempty"`
	Cats       []FriendCat `json:"cats,omitempty"`
}

type handshakeRespPayload struct {
	Name       string      `json:"name"`
	DeviceName string      `json:"deviceName,omitempty"`
	RelayURL   string      `json:"relayUrl,omitempty"`
	LANAddrs   []string    `json:"lanAddrs,omitempty"`
	Cats       []FriendCat `json:"cats,omitempty"`
}

type pingPayload struct {
	Name       string      `json:"name"`
	DeviceName string      `json:"deviceName,omitempty"`
	LANAddrs   []string    `json:"lanAddrs,omitempty"`
	Cats       []FriendCat `json:"cats,omitempty"`
}

type messagePayload struct {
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
	Accepted  bool        `json:"accepted"`
	TargetCat string      `json:"targetCat,omitempty"`
	LANAddrs  []string    `json:"lanAddrs,omitempty"`
	Cats      []FriendCat `json:"cats,omitempty"`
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
	live        map[string]LivePeerState
	onUpdatedFn func(SnapshotView)
	closed      bool
}

// NewManager initializes the friends manager backed by <dataDir>/friends.json.
func NewManager(configPath string, relayMgr *relay.Manager, agentsFn AgentProvider) (*Manager, error) {
	fs, err := newFileStore(configPath)
	if err != nil {
		return nil, err
	}
	m := &Manager{
		store:    fs,
		relayMgr: relayMgr,
		agentsFn: agentsFn,
		live:     make(map[string]LivePeerState),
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
	if err != nil && wantPort != 0 {
		// Fall back to an ephemeral port if the default port is occupied on this host.
		srv, err = startLANServer(0, m.handleLANPacket)
	}
	m.mu.Lock()
	if m.closed {
		m.mu.Unlock()
		if srv != nil {
			srv.Close()
		}
		return
	}
	if err != nil {
		m.lanErr = err.Error()
		log.Printf("friends: failed to start LAN listener: %v", err)
	} else {
		m.lanSrv = srv
		m.lanPort = srv.port
		m.lanErr = ""
		log.Printf("friends: LAN direct thin listener ready on 0.0.0.0:%d", srv.port)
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
	m.mu.RLock()
	port := m.lanPort
	m.mu.RUnlock()
	var addrs []string
	if st.Profile.LANEnabled && port > 0 {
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

	// Pick default cat: configured default if present, else first callable agent, else first agent.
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
	// Default cat first for predictable ordering.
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
		v := strings.TrimSpace(*displayName)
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

// CreateInvite generates a 24h single-use invite code and ensures relay connectivity for incoming handshakes.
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
	exp := m.store.setInviteTicket(secretCode, DefaultInviteTTL)
	m.reconcileRelayDemand()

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
	encoded, err := EncodeInviteCode(payload)
	if err != nil {
		return ActiveInvite{}, err
	}
	if lanAddrs == nil {
		lanAddrs = []string{}
	}
	if cats == nil {
		cats = []FriendCat{}
	}
	return ActiveInvite{
		Code:        encoded,
		ExpiresAt:   exp.UTC().Format(time.RFC3339),
		DeviceID:    id.DeviceID(),
		Fingerprint: relay.FormatFingerprint(id.DeviceID()),
		DisplayName: st.Profile.DisplayName,
		LANAddrs:    lanAddrs,
		RelayURL:    relayURL,
		ExposedCats: cats,
	}, nil
}

// AddByInvite parses a peer's single-use invite code, completes a signed E2EE handshake
// (LAN direct first, blind relay fallback), and stores the friend locally.
func (m *Manager) AddByInvite(ctx context.Context, rawCode string, alias string) (FriendView, TransportVia, error) {
	id, err := m.identity()
	if err != nil {
		return FriendView{}, ViaOffline, err
	}
	inv, err := ParseInviteCode(rawCode)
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

	// Ensure relay connection is up in case LAN direct is unreachable.
	m.relayMgr.SetDemandPeerRelay(true)

	st := m.store.snapshot()
	myCats, _ := m.LocalExposedCats(ctx)
	reqBody, err := json.Marshal(handshakeReqPayload{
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

	respRaw, via, latency, activeAddr, err := m.dispatchPacket(ctx, inv.DeviceID, inv.LANAddrs, packet, true)
	if err != nil {
		m.reconcileRelayDemand()
		return FriendView{}, ViaOffline, err
	}

	opened, err := OpenPacket(id, respRaw, peerPubRaw)
	if err != nil {
		return FriendView{}, ViaOffline, fmt.Errorf("好友握手回执验签失败: %w", err)
	}
	var resp handshakeRespPayload
	if err := json.Unmarshal(opened.Plaintext, &resp); err != nil {
		return FriendView{}, ViaOffline, fmt.Errorf("好友握手回执解析失败: %w", err)
	}

	displayName := strings.TrimSpace(alias)
	if displayName == "" {
		displayName = strings.TrimSpace(resp.Name)
	}
	if displayName == "" {
		displayName = inv.Name
	}
	cats := resp.Cats
	if len(cats) == 0 {
		cats = inv.Cats
	}
	lanAddrs := cleanAddrList(append(append([]string(nil), resp.LANAddrs...), inv.LANAddrs...))
	relayURL := relay.NormalizeRelayHTTPBase(resp.RelayURL)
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
		DeviceName: strings.TrimSpace(resp.DeviceName),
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
	_, ok, err := m.store.updateFriendMeta(deviceID, name, manualLANAddrs, nil, nil)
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

// Probe actively checks the best reachable route (LAN direct first, blind relay fallback)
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
	st := m.store.snapshot()
	myCats, _ := m.LocalExposedCats(ctx)
	body, err := json.Marshal(pingPayload{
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

	addrs := candidateLANAddrs(f)
	respRaw, via, latency, activeAddr, err := m.dispatchPacket(ctx, f.DeviceID, addrs, packet, false)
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

	if opened, oerr := OpenPacket(id, respRaw, peerPubRaw); oerr == nil {
		var rep pingPayload
		if json.Unmarshal(opened.Plaintext, &rep) == nil {
			_ = m.store.syncPeerInfo(f.DeviceID, rep.DeviceName, rep.LANAddrs, rep.Cats, false)
		}
	}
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

// SendMessage synchronously delivers a plain-text message to a friend's cat (LAN first, relay fallback).
// When the friend is offline, it returns ErrFriendOffline synchronously without queueing.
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

	// Resolve or create threadId & enforce anti-loop hop cap.
	threadID := strings.TrimSpace(req.ThreadID)
	hop := req.Hop
	origin := true
	if threadID == "" && req.LocalTopicID != "" {
		if existing, found := m.store.findLatestThreadForTopic(req.LocalTopicID, f.DeviceID); found {
			threadID = existing.ThreadID
			if hop <= 0 {
				hop = existing.LastHop + 1
			}
			origin = existing.Origin
		}
	} else if threadID != "" {
		if existing, found := m.store.findThread(threadID); found {
			if hop <= 0 {
				hop = existing.LastHop + 1
			}
			origin = existing.Origin
		}
	}
	if threadID == "" {
		rb, rerr := relay.RandomBytes(10)
		if rerr != nil {
			return SendResult{}, rerr
		}
		threadID = "ft_" + relay.B64U(rb)
	}
	if hop <= 0 {
		hop = 1
	}
	if hop > MaxFriendHops {
		return SendResult{}, fmt.Errorf("%w (上限 %d 跳)", ErrHopLimitReached, MaxFriendHops)
	}

	st := m.store.snapshot()
	myCats, _ := m.LocalExposedCats(ctx)
	fromCat := strings.TrimSpace(req.LocalCatName)
	if fromCat == "" && len(myCats) > 0 {
		fromCat = myCats[0].Name
	}

	payloadBytes, err := json.Marshal(messagePayload{
		ThreadID:       threadID,
		Hop:            hop,
		FromCatName:    fromCat,
		ToCatName:      strings.TrimSpace(req.TargetCat),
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

	addrs := candidateLANAddrs(f)
	respRaw, via, latency, activeAddr, err := m.dispatchPacket(ctx, f.DeviceID, addrs, packet, false)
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

	targetCat := strings.TrimSpace(req.TargetCat)
	if opened, oerr := OpenPacket(id, respRaw, peerPubRaw); oerr == nil {
		var ack messageAckPayload
		if json.Unmarshal(opened.Plaintext, &ack) == nil {
			if ack.TargetCat != "" {
				targetCat = ack.TargetCat
			}
			_ = m.store.syncPeerInfo(f.DeviceID, "", ack.LANAddrs, ack.Cats, true)
		}
	}
	if targetCat == "" && len(f.Cats) > 0 {
		targetCat = f.Cats[0].Name
	}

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
	// Manual LAN addresses take precedence over auto-announced ones.
	combined := make([]string, 0, len(f.ManualLANAddrs)+len(f.LANAddrs))
	combined = append(combined, f.ManualLANAddrs...)
	combined = append(combined, f.LANAddrs...)
	return cleanAddrList(combined)
}

func (m *Manager) dispatchPacket(ctx context.Context, targetDeviceID string, lanAddrs []string, rawPacket []byte, waitForRelay bool) ([]byte, TransportVia, time.Duration, string, error) {
	// Step 1: Race LAN direct addresses first (nearest reachable, bounded to a single dial timeout).
	if len(lanAddrs) > 0 {
		resp, dur, addr, err := tryLANAddrs(ctx, lanAddrs, rawPacket)
		if err == nil {
			return resp, ViaLAN, dur, addr, nil
		}
		var httpErr *lanHTTPError
		if errors.As(err, &httpErr) && httpErr.status >= 400 && httpErr.status < 500 {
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

	if strings.TrimSpace(deviceName) != "" {
		_ = m.store.syncPeerInfo(deviceID, deviceName, nil, nil, false)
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

func (m *Manager) handleIncomingPacket(ctx context.Context, raw []byte, via TransportVia) ([]byte, error) {
	id, err := m.identity()
	if err != nil {
		return nil, err
	}

	// Peek packet kind & sender to decide whether peer must already be trusted.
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

	// All non-handshake packets MUST come from an existing trusted friend.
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
		if json.Unmarshal(opened.Plaintext, &req) == nil {
			_ = m.store.syncPeerInfo(friend.DeviceID, req.DeviceName, req.LANAddrs, req.Cats, false)
		}
		m.recordLiveState(friend.DeviceID, via, 0, "", via == ViaRelay)
		m.notifyUpdated()
		st := m.store.snapshot()
		myCats, _ := m.LocalExposedCats(ctx)
		repBytes, err := json.Marshal(pingPayload{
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
		_ = m.store.syncPeerInfo(friend.DeviceID, "", req.SenderLANAddrs, req.SenderCats, true)
		if refreshed, exists := m.store.getFriend(friend.DeviceID); exists {
			friend = refreshed
		}

		targetCatID, targetCatName := m.resolveTargetCat(ctx, req.ToCatName)
		var matched *ThreadRoute
		if tr, found := m.store.findThread(req.ThreadID); found && tr.FriendDeviceID == friend.DeviceID {
			cp := tr
			matched = &cp
		}

		m.mu.RLock()
		handler := m.onMessage
		m.mu.RUnlock()

		var res IncomingResult
		if handler != nil {
			var herr error
			res, herr = handler(ctx, IncomingMessage{
				Friend:        friend,
				FromCatName:   strings.TrimSpace(req.FromCatName),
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
				FriendCatName:  strings.TrimSpace(req.FromCatName),
				Origin:         origin,
				LastHop:        req.Hop,
			})
		}

		m.recordLiveState(friend.DeviceID, via, 0, "", via == ViaRelay)
		m.notifyUpdated()

		myCats, _ := m.LocalExposedCats(ctx)
		ackBytes, err := json.Marshal(messageAckPayload{
			Accepted:  true,
			TargetCat: targetCatName,
			LANAddrs:  m.localLANAddrs(),
			Cats:      myCats,
		})
		if err != nil {
			return nil, err
		}
		return SealPacket(id, friend.DeviceID, expectedPub, KindReply, ackBytes)

	default:
		return nil, fmt.Errorf("unsupported packet kind %q", opened.Kind)
	}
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
	if !m.store.consumeInviteCode(req.Code) {
		return nil, errors.New("邀请码无效、已过期或已被使用")
	}

	name := strings.TrimSpace(req.Name)
	if name == "" {
		name = strings.TrimSpace(req.DeviceName)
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
		DeviceName: strings.TrimSpace(req.DeviceName),
		RelayURL:   relayURL,
		LANAddrs:   cleanAddrList(req.LANAddrs),
		Cats:       req.Cats,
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

// resolveTargetCat maps an optional requested cat name/id strictly against the local exposed cat list,
// falling back to the default reception cat if unspecified or not exposed.
func (m *Manager) resolveTargetCat(ctx context.Context, requested string) (string, string) {
	exposed, defID := m.LocalExposedCats(ctx)
	if len(exposed) == 0 {
		return defID, ""
	}
	q := strings.TrimSpace(requested)
	if q != "" {
		for _, c := range exposed {
			if strings.EqualFold(c.ID, q) || strings.EqualFold(c.Name, q) {
				return c.ID, c.Name
			}
		}
	}
	for _, c := range exposed {
		if c.IsDefault || c.ID == defID {
			return c.ID, c.Name
		}
	}
	return exposed[0].ID, exposed[0].Name
}
