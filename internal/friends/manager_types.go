package friends

import (
	"context"
	"errors"
	"regexp"
	"strings"
	"time"
	"unicode"

	"github.com/meow-club/clowder-ai-air/internal/store"
)

var (
	ErrFriendNotFound      = errors.New("friend not found")
	ErrFriendOffline       = errors.New("friend is offline")
	ErrHopLimitReached     = errors.New("friend conversation hop limit reached")
	ErrSelfFriend          = errors.New("cannot add this device as a friend")
	ErrRelayNotReady       = errors.New("relay manager unavailable")
	ErrInvalidReply        = errors.New("unauthenticated or invalid peer reply")
	ErrDeliveryUnknown     = errors.New("friend delivery outcome unknown")
	ErrNoExposedCat        = errors.New("no exposed cat available for this friend")
	ErrTargetCatNotExposed = errors.New("requested cat is not exposed to this friend")
)

const (
	dedupCacheTTL      = 10 * time.Minute
	dedupCacheMaxItems = 512
	lanRebindWindow    = 2500 * time.Millisecond
	lanRebindInterval  = 40 * time.Millisecond
)

var reSafeIdentifier = regexp.MustCompile(`^[A-Za-z0-9_-]{1,64}$`)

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
	ReplyPolicy    string       `json:"replyPolicy"`
	ShareNote      string       `json:"shareNote,omitempty"`
	ExposedCatIDs  []string     `json:"exposedCatIds"`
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
	DeviceID            string        `json:"deviceId"`
	Fingerprint         string        `json:"fingerprint"`
	Profile             ProfileConfig `json:"profile"`
	ExposedCats         []FriendCat   `json:"exposedCats"`
	EffectivePort       int           `json:"effectiveLanPort"`
	DetectedLAN         []string      `json:"detectedLanAddrs"`
	LANListening        bool          `json:"lanListening"`
	LANError            string        `json:"lanError,omitempty"`
	RelayURL            string        `json:"relayUrl"`
	RelayConnected      bool          `json:"relayConnected"`
	RelayError          string        `json:"relayError,omitempty"`
	PublicRelayDisabled bool          `json:"publicRelayDisabled,omitempty"`
	Friends             []FriendView  `json:"friends"`
}

// SendRequest describes a local request to send a plain-text message to a friend's cat.
type SendRequest struct {
	FriendQuery    string `json:"friend,omitempty"`
	FriendDeviceID string `json:"friendDeviceId,omitempty"`
	TargetCat      string `json:"cat,omitempty"`
	Text           string `json:"text"`
	ThreadID       string `json:"threadId,omitempty"`
	LocalTopicID   string `json:"topicId,omitempty"`
	LocalAgentID   string `json:"agentId,omitempty"`
	LocalCatName   string `json:"catName,omitempty"`
	IsFriendTopic  bool   `json:"isFriendTopic,omitempty"`
	Hop            int    `json:"hop,omitempty"`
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

type handshakeReqPayload struct {
	ReqID      string      `json:"reqId"`
	Code       string      `json:"code"`
	Name       string      `json:"name"`
	DeviceName string      `json:"deviceName,omitempty"`
	RelayURL   string      `json:"relayUrl,omitempty"`
	LANAddrs   []string    `json:"lanAddrs,omitempty"`
	Cats       []FriendCat `json:"cats"`
}

type handshakeRespPayload struct {
	ReqID      string      `json:"reqId"`
	Name       string      `json:"name"`
	DeviceName string      `json:"deviceName,omitempty"`
	RelayURL   string      `json:"relayUrl,omitempty"`
	LANAddrs   []string    `json:"lanAddrs,omitempty"`
	Cats       []FriendCat `json:"cats"`
}

type pingPayload struct {
	ReqID      string      `json:"reqId"`
	Name       string      `json:"name"`
	DeviceName string      `json:"deviceName,omitempty"`
	LANAddrs   []string    `json:"lanAddrs,omitempty"`
	Cats       []FriendCat `json:"cats"`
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
	SenderCats     []FriendCat `json:"senderCats"`
}

type messageAckPayload struct {
	ReqID     string      `json:"reqId"`
	Accepted  bool        `json:"accepted"`
	TargetCat string      `json:"targetCat,omitempty"`
	LANAddrs  []string    `json:"lanAddrs,omitempty"`
	Cats      []FriendCat `json:"cats"`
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
