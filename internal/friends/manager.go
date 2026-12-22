package friends

import (
	"context"
	"errors"
	"fmt"
	"log"
	"strings"
	"sync"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/relay"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

// Manager coordinates friend identity, LAN direct thin listener, blind relay fallback,
// reachability probing, and synchronous message exchange.
type Manager struct {
	store     *fileStore
	relayMgr  *relay.Manager
	agentsFn  AgentProvider
	onMessage IncomingHandler

	mu            sync.RWMutex
	lanSrv        *lanServer
	lanPort       int
	lanErr        string
	lanGen        uint64
	reservedPorts map[int]struct{}
	live          map[string]LivePeerState
	onUpdatedFn   func(SnapshotView)
	closed        bool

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

// SetReservedPorts registers local TCP ports owned by this Clowder instance
// (such as the main HTTP service port) that the LAN direct listener must never bind.
func (m *Manager) SetReservedPorts(ports ...int) {
	m.mu.Lock()
	next := make(map[int]struct{}, len(ports))
	for _, p := range ports {
		if p > 0 && p <= 65535 {
			next[p] = struct{}{}
		}
	}
	m.reservedPorts = next
	conflictActive := !m.closed && m.lanSrv != nil && m.isReservedPortLocked(m.lanPort)
	m.mu.Unlock()
	if conflictActive {
		m.reconcileLANListener()
	}
}

func (m *Manager) isReservedPortLocked(port int) bool {
	if port <= 0 || len(m.reservedPorts) == 0 {
		return false
	}
	_, ok := m.reservedPorts[port]
	return ok
}

func (m *Manager) isReservedPort(port int) bool {
	m.mu.RLock()
	reserved := m.isReservedPortLocked(port)
	m.mu.RUnlock()
	return reserved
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

// HandleAgentDeleted clears deletedID from local exposed/default friend-cat settings.
func (m *Manager) HandleAgentDeleted(deletedID string) {
	deletedID = strings.TrimSpace(deletedID)
	if deletedID == "" || m.store == nil {
		return
	}
	changed := false
	m.store.mu.Lock()
	p := m.store.state.Profile
	if strings.TrimSpace(p.DefaultCatID) == deletedID {
		p.DefaultCatID = ""
		changed = true
	}
	if len(p.ExposedCatIDs) > 0 {
		next := make([]string, 0, len(p.ExposedCatIDs))
		for _, id := range p.ExposedCatIDs {
			if strings.TrimSpace(id) == deletedID {
				changed = true
				continue
			}
			next = append(next, id)
		}
		if changed {
			p.ExposedCatIDs = next
		}
	}
	if changed {
		m.store.state.Profile = p
		_ = m.store.saveLocked()
	}
	m.store.mu.Unlock()
	if changed {
		m.notifyUpdated()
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
	reservedConflict := wantPort > 0 && m.isReservedPortLocked(wantPort)
	curReserved := curSrv != nil && m.isReservedPortLocked(curPort)
	if wantEnabled && curSrv != nil && !curReserved {
		if wantPort == 0 || curPort == wantPort {
			m.lanErr = ""
			m.mu.Unlock()
			return
		}
		if reservedConflict {
			if m.lanErr == "" {
				m.lanErr = fmt.Sprintf("直连端口 %d 与当前主服务端口冲突，已自动改用端口 %d，请更换端口或设为 0", wantPort, curPort)
			}
			m.mu.Unlock()
			return
		}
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

	if reservedConflict {
		srv, err := startLANServer(0, m.handleLANPacket)
		if err != nil {
			m.installLANServer(gen, nil, fmt.Sprintf("直连端口 %d 与当前主服务端口冲突，且自动分配端口失败: %v", wantPort, err))
			return
		}
		warn := fmt.Sprintf("直连端口 %d 与当前主服务端口冲突，已自动改用端口 %d，请更换端口或设为 0", wantPort, srv.port)
		m.installLANServer(gen, srv, warn)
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
		reserved := m.isReservedPortLocked(wantPort)
		m.mu.RUnlock()
		if stale {
			return
		}
		if reserved {
			break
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
	reserved := m.isReservedPortLocked(wantPort)
	m.mu.RUnlock()
	if stale {
		return
	}
	srv, err := startLANServer(0, m.handleLANPacket)
	if err != nil {
		errText := err.Error()
		if lastErr != nil {
			errText = lastErr.Error()
		}
		m.installLANServer(gen, nil, errText)
	} else {
		var warn string
		if reserved {
			warn = fmt.Sprintf("直连端口 %d 与当前主服务端口冲突，已自动改用端口 %d，请更换端口或设为 0", wantPort, srv.port)
		} else {
			warn = fmt.Sprintf("直连端口 %d 已被占用，已自动改用端口 %d", wantPort, srv.port)
		}
		m.installLANServer(gen, srv, warn)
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
		m.lanErr = errText
		host := srv.host
		if host == "" {
			host = "0.0.0.0"
		}
		if errText != "" {
			log.Printf("friends: LAN direct thin listener ready on %s:%d (%s)", host, srv.port, errText)
		} else {
			log.Printf("friends: LAN direct thin listener ready on %s:%d", host, srv.port)
		}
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

func (m *Manager) agentCallableMap(ctx context.Context) (map[string]bool, bool) {
	if m.agentsFn == nil {
		return nil, false
	}
	agents, err := m.agentsFn(ctx)
	if err != nil || len(agents) == 0 {
		return nil, false
	}
	callable := make(map[string]bool, len(agents))
	for _, a := range agents {
		if a.IsCallable() {
			callable[a.ID] = true
		}
	}
	return callable, true
}

// ExposedCatsForFriend resolves the local cats visible to a specific friend.
// An empty override inherits the global exposed list; a non-empty override is
// intersected with it and never falls back to the global list when the
// intersection is empty. The chosen default cat is always first in the result.
func (m *Manager) ExposedCatsForFriend(ctx context.Context, deviceID string) ([]FriendCat, string) {
	global, globalDef := m.LocalExposedCats(ctx)
	if global == nil {
		global = []FriendCat{}
	}
	f, ok := m.store.getFriend(strings.TrimSpace(deviceID))
	if !ok || len(f.ExposedCatIDs) == 0 {
		return global, globalDef
	}
	allowed := make(map[string]bool, len(f.ExposedCatIDs))
	for _, raw := range f.ExposedCatIDs {
		if id := strings.TrimSpace(raw); id != "" {
			allowed[id] = true
		}
	}
	if len(allowed) == 0 {
		return global, globalDef
	}
	inter := make([]FriendCat, 0, len(allowed))
	for _, c := range global {
		if allowed[c.ID] {
			inter = append(inter, c)
		}
	}
	if len(inter) == 0 {
		return []FriendCat{}, ""
	}

	callable, known := m.agentCallableMap(ctx)
	isUsable := func(id string) bool { return !known || callable[id] }
	defID := ""
	for _, c := range inter {
		if c.ID == globalDef && isUsable(c.ID) {
			defID = c.ID
			break
		}
	}
	if defID == "" {
		for _, c := range inter {
			if isUsable(c.ID) {
				defID = c.ID
				break
			}
		}
	}
	if defID == "" {
		defID = inter[0].ID
	}

	out := make([]FriendCat, 0, len(inter))
	var defCat FriendCat
	for _, c := range inter {
		c.IsDefault = false
		if c.ID == defID {
			c.IsDefault = true
			defCat = c
		}
	}
	out = append(out, defCat)
	for _, c := range inter {
		if c.ID != defID {
			c.IsDefault = false
			out = append(out, c)
		}
	}
	return out, defID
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
	var relayConnected, publicRelayDisabled bool
	if m.relayMgr != nil {
		rv := m.relayMgr.Status()
		devID = rv.DeviceID
		fp = rv.Fingerprint
		relayURL = rv.RelayURL
		relayConnected = rv.Connected
		relayErr = rv.LastError
		publicRelayDisabled = rv.PublicRelayDisabled
	}

	friendsView := buildFriendViews(st.Friends, liveCopy)
	detected := m.localLANAddrs()
	if detected == nil {
		detected = []string{}
	}

	return SnapshotView{
		DeviceID:            devID,
		Fingerprint:         fp,
		Profile:             profile,
		ExposedCats:         exposed,
		EffectivePort:       lanPort,
		DetectedLAN:         detected,
		LANListening:        lanListening,
		LANError:            lanErr,
		RelayURL:            relayURL,
		RelayConnected:      relayConnected,
		RelayError:          relayErr,
		PublicRelayDisabled: publicRelayDisabled,
		Friends:             friendsView,
	}
}

func buildFriendViews(friends []Friend, liveCopy map[string]LivePeerState) []FriendView {
	friendsView := make([]FriendView, 0, len(friends))
	for _, f := range friends {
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
		exposedCatIDs := f.ExposedCatIDs
		if exposedCatIDs == nil {
			exposedCatIDs = []string{}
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
			ReplyPolicy:    EffectiveReplyPolicy(f),
			ShareNote:      f.ShareNote,
			ExposedCatIDs:  exposedCatIDs,
			Status:         status,
			LatencyMS:      ls.LatencyMS,
			ActiveAddr:     ls.ActiveAddr,
		})
	}
	return friendsView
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
	if lanPort != nil {
		if *lanPort < 0 || *lanPort > 65535 {
			return SnapshotView{}, errors.New("端口必须在 0–65535 之间")
		}
		if *lanPort > 0 && m.isReservedPort(*lanPort) {
			return SnapshotView{}, fmt.Errorf("直连端口 %d 与当前主服务端口冲突，请更换其他端口（或设为 0 自动分配）", *lanPort)
		}
	}

	curProfile := m.store.snapshot().Profile
	targetEnabled := curProfile.LANEnabled
	if lanEnabled != nil {
		targetEnabled = *lanEnabled
	}

	var preboundSrv *lanServer
	if lanPort != nil && *lanPort > 0 && targetEnabled {
		m.mu.RLock()
		alreadyListening := !m.closed && m.lanSrv != nil && m.lanPort == *lanPort
		closed := m.closed
		m.mu.RUnlock()
		if !closed && !alreadyListening {
			srv, err := startLANServer(*lanPort, m.handleLANPacket)
			if err != nil {
				return SnapshotView{}, fmt.Errorf("直连端口 %d 已被占用，请更换其他端口（或设为 0 自动分配）", *lanPort)
			}
			preboundSrv = srv
		}
	}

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
		p.LANPort = *lanPort
	}
	if extraLANAddrs != nil {
		p.ExtraLANAddrs = cleanAddrList(*extraLANAddrs)
	}
	m.store.state.Profile = p
	err := m.store.saveLocked()
	m.store.mu.Unlock()
	if err != nil {
		if preboundSrv != nil {
			preboundSrv.Close()
		}
		return SnapshotView{}, err
	}

	if preboundSrv != nil {
		latest := m.store.snapshot().Profile
		if !latest.LANEnabled || latest.LANPort != preboundSrv.port {
			preboundSrv.Close()
			m.reconcileLANListener()
		} else {
			m.mu.Lock()
			if m.closed {
				m.mu.Unlock()
				preboundSrv.Close()
			} else {
				oldSrv := m.lanSrv
				m.lanGen++
				m.lanSrv = preboundSrv
				m.lanPort = preboundSrv.port
				m.lanErr = ""
				host := preboundSrv.host
				if host == "" {
					host = "0.0.0.0"
				}
				log.Printf("friends: LAN direct thin listener ready on %s:%d", host, preboundSrv.port)
				m.mu.Unlock()
				if oldSrv != nil {
					oldSrv.Close()
				}
			}
		}
	} else {
		m.reconcileLANListener()
	}

	snap := m.Snapshot(ctx)
	m.notifyUpdated()
	return snap, nil
}
