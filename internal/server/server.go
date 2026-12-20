package server

import (
	"context"
	"embed"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"net"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"path"
	"path/filepath"
	goruntime "runtime"
	"sort"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/accounts"
	"github.com/meow-club/clowder-ai-air/internal/browser"
	"github.com/meow-club/clowder-ai-air/internal/cliupdate"
	"github.com/meow-club/clowder-ai-air/internal/companion"
	"github.com/meow-club/clowder-ai-air/internal/engine"
	"github.com/meow-club/clowder-ai-air/internal/friends"
	"github.com/meow-club/clowder-ai-air/internal/i18n"
	"github.com/meow-club/clowder-ai-air/internal/library"
	"github.com/meow-club/clowder-ai-air/internal/mcprouter"
	"github.com/meow-club/clowder-ai-air/internal/memory"
	"github.com/meow-club/clowder-ai-air/internal/opener"
	"github.com/meow-club/clowder-ai-air/internal/plugins"
	"github.com/meow-club/clowder-ai-air/internal/relay"
	"github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/scheduler"
	"github.com/meow-club/clowder-ai-air/internal/storage"
	"github.com/meow-club/clowder-ai-air/internal/store"
	"github.com/meow-club/clowder-ai-air/internal/usage"
	"github.com/meow-club/clowder-ai-air/internal/websearch"
)

//go:embed all:webdist
var embeddedWeb embed.FS

type Server struct {
	storage       *storage.Manager
	store         *store.Store
	engine        *engine.Engine
	runners       *runtime.Registry
	library       *library.Manager
	mcpRouterMu   sync.Mutex
	mcpRouter     *mcprouter.Service
	companion     *companion.Manager
	accounts      *accounts.Manager
	plugins       *plugins.Manager
	browser       *browser.Relay
	webSearch     *websearch.Service
	memoryMu      sync.RWMutex
	memoryPaused  bool
	memory        *memory.Service
	memoryDir     string
	relay         *relay.Manager
	friends       *friends.Manager
	browserURL    string
	browserBin    string
	quotas        *usage.QuotaService
	scheduler     *scheduler.Scheduler
	autoArchiver  *autoArchiveLoop
	cliUpdateLoop *cliUpdateLoop
	mux           *http.ServeMux
	fsWatcher     *fsWatcher
	version       string

	commonsMu           sync.Mutex
	suggestMu           sync.Mutex
	suggestTasks        map[string]*suggestTask
	suggestClosed       bool
	commonsPathOverride string
	commonsWatcher      *commonsWatcher

	pickDirFn            func(ctx context.Context) (string, error)
	pickFilesFn          func(ctx context.Context) ([]string, error)
	readClipboardPathsFn func(ctx context.Context) ([]string, error)

	openExtensionsFn func(opts browser.OpenOptions) (browser.OpenResult, error)
	detectBrowsersFn func() []browser.BrowserInfo
	revealDirFn      func(dir string) error
	revealFileFn     func(path string) error
	openFileFn       func(path string) error
	openURLFn        func(rawURL string) error
	workDownloadsFn  func() (string, error)

	detectedBrowsersMu    sync.Mutex
	detectedBrowsersCache []browser.BrowserInfo
	detectedBrowsersAt    time.Time

	harnessesMu         sync.Mutex
	harnessesCache      []runtime.DetectedHarness
	harnessesInFlight   chan struct{}
	loginMgr            *runtime.LoginManager
	authFailureMu       sync.RWMutex
	runtimeAuthFailures map[agentAuthFailureKey]string

	draining         atomic.Bool
	lifeMu           sync.Mutex
	lifeCtx          context.Context
	lifeCancel       context.CancelFunc
	lifeClosed       bool
	bgWG             sync.WaitGroup
	sseStopOnce      sync.Once
	sseStopCh        chan struct{}
	handoverMu       sync.RWMutex
	handoverFn       func(ctx context.Context, req HandoverRequest) (HandoverResult, error)
	plannedRestartFn func(ctx context.Context, req PlannedRestartRequest) (PlannedRestartResult, error)

	updateMu  sync.Mutex
	updateMgr *serverUpdateManager

	cliUpdateMu              sync.Mutex
	cliUpdateMgr             *cliupdate.Manager
	cliDismissedMu           sync.Mutex
	cliWorkingTopicsOverride func(context.Context) map[string][]cliupdate.WorkingTopicRef

	clientErrMu          sync.Mutex
	clientErrWindowStart time.Time
	clientErrCount       int
	clientErrLogFn       func(string)

	feedbackMu       sync.Mutex
	feedbackDataPath string
}

// HandoverRequest configures an in-place hot handover triggered via POST /api/v1/local/handover.
type HandoverRequest struct {
	ExePath string `json:"exePath,omitempty"`
	Reason  string `json:"reason,omitempty"`
}

// HandoverResult reports the outcome of a completed hot handover handshake.
type HandoverResult struct {
	Status          string   `json:"status"`
	OldPID          int      `json:"oldPid"`
	OldVersion      string   `json:"oldVersion"`
	NewPID          int      `json:"newPid"`
	NewVersion      string   `json:"newVersion"`
	Addr            string   `json:"addr"`
	DrainingTopics  []string `json:"drainingTopics,omitempty"`
	DesktopEmbedded bool     `json:"desktopEmbedded,omitempty"`
}

// PlannedRestartRequest configures a planned cold restart handover triggered via
// POST /api/v1/local/planned-restart right before stopping the running server.
type PlannedRestartRequest struct {
	Reason       string `json:"reason,omitempty"`
	CancelActive bool   `json:"cancelActive,omitempty"`
}

// PlannedRestartResult reports how many active public turns were captured for auto-resume.
type PlannedRestartResult struct {
	Status        string   `json:"status"`
	Reason        string   `json:"reason,omitempty"`
	CapturedTurns int      `json:"capturedTurns"`
	TopicIDs      []string `json:"topicIds,omitempty"`
}

func New(st *store.Store, eng *engine.Engine, runners *runtime.Registry) *Server {
	lifeCtx, lifeCancel := context.WithCancel(context.Background())
	s := &Server{
		store:                st,
		engine:               eng,
		runners:              runners,
		browser:              browser.NewRelay(),
		webSearch:            websearch.NewService(),
		quotas:               usage.NewQuotaService(st),
		scheduler:            scheduler.New(st, eng),
		autoArchiver:         newAutoArchiveLoop(eng),
		mux:                  http.NewServeMux(),
		pickDirFn:            pickLocalFolderOS,
		pickFilesFn:          pickLocalFilesOS,
		readClipboardPathsFn: readClipboardPathsOS,
		openExtensionsFn:     browser.OpenExtensions,
		detectBrowsersFn:     browser.DetectBrowsers,
		revealDirFn:          browser.RevealExtensionDir,
		revealFileFn:         opener.RevealPath,
		openFileFn:           opener.OpenFile,
		openURLFn:            openExternalURLOS,
		workDownloadsFn:      defaultWorkDownloadsDir,
		lifeCtx:              lifeCtx,
		lifeCancel:           lifeCancel,
		sseStopCh:            make(chan struct{}),
	}

	if eng != nil {
		s.registerBuiltinApprovalHandlers()
		s.quotas.SetOnUpdated(func(resp usage.QuotasResponse) {
			enriched := usage.LocalizeQuotasResponse(resp, st.GetResolvedLocale(context.Background()))
			eng.Broker().Publish(engine.GlobalTopicKey, engine.SSEEvent{
				Type: "usage_quotas_updated",
				Data: enriched,
			})
		})
	}
	s.loginMgr = runtime.NewLoginManager(func(adapter string) {
		// Invalidate and asynchronously refresh cached harness auth/model info after login succeeds.
		s.ClearAdapterAuthFailures(adapter)
		s.harnessesMu.Lock()
		s.harnessesCache = nil
		s.harnessesMu.Unlock()
		s.triggerAsyncHarnessRefresh(true, 12*time.Second)
	})
	s.loadBrowserConfig()
	s.loadWebSearchConfig()
	s.cliUpdateLoop = newCLIUpdateLoop(s)
	if eng != nil {
		eng.SetDefaultEffortLookup(s.lookupDefaultEffort)
		eng.SetAgentReadinessResolver(s.EvaluateAgentsReadiness)
		eng.SetAuthFailureObserver(s.ReportAgentAuthFailure)
		eng.SetTurnSuccessObserver(s.ClearAgentAuthFailure)
		s.fsWatcher = newFSWatcher(func(topicID string, ev engine.SSEEvent) {
			eng.Broker().Publish(topicID, ev)
		})
	} else {
		s.fsWatcher = newFSWatcher(nil)
	}
	s.registerRoutes()
	s.ensureCommonsWatcher()
	return s
}

func (s *Server) SetVersion(v string) {
	s.version = strings.TrimSpace(v)
	if s.updateMgr != nil {
		s.updateMgr.setVersion(s.version)
	}
}

// SetHandoverHandler registers the callback invoked by POST /api/v1/local/handover.
func (s *Server) SetHandoverHandler(fn func(ctx context.Context, req HandoverRequest) (HandoverResult, error)) {
	s.handoverMu.Lock()
	s.handoverFn = fn
	s.handoverMu.Unlock()
}

// SetPlannedRestartHandler registers the callback invoked by POST /api/v1/local/planned-restart.
func (s *Server) SetPlannedRestartHandler(fn func(ctx context.Context, req PlannedRestartRequest) (PlannedRestartResult, error)) {
	s.handoverMu.Lock()
	s.plannedRestartFn = fn
	s.handoverMu.Unlock()
}

// StartScheduler begins evaluating recurring cron schedules and background auto-archive on the active server.
func (s *Server) StartScheduler() {
	s.ResumeMemory()
	if s.scheduler != nil {
		s.scheduler.Start()
	}
	if s.companion != nil {
		s.companion.Start()
	}
	if s.autoArchiver != nil {
		s.autoArchiver.Start()
	}
	if s.cliUpdateLoop != nil {
		s.cliUpdateLoop.Start()
	}
	if s.quotas != nil {
		s.quotas.StartBackgroundRefresh()
	}
	if s.relay != nil {
		s.relay.Start()
	}
	if s.friends != nil {
		s.friends.Start()
	}
}

// StopScheduler halts recurring schedule ticks and background auto-archive (called on handover drain or shutdown).
func (s *Server) StopScheduler() {
	if s.scheduler != nil {
		s.scheduler.Stop()
	}
	if s.companion != nil {
		s.companion.Stop()
	}
	if s.autoArchiver != nil {
		s.autoArchiver.Stop()
	}
	if s.cliUpdateLoop != nil {
		s.cliUpdateLoop.Stop()
	}
	if s.quotas != nil {
		s.quotas.StopBackgroundRefresh()
	}
}

// SetDraining marks this HTTP server as handing off so responses emit Connection: close
// and long-lived SSE / WebSocket streams disconnect cleanly to reconnect to the successor.
func (s *Server) SetDraining() {
	s.draining.Store(true)
	s.stopSuggestions()
	s.closeMemory()
	s.StopScheduler()
	s.StopStreams()
	if s.browser != nil {
		s.browser.Close()
	}
	s.closeMCPRouter()
	if s.friends != nil {
		s.friends.Close()
	}
	if s.relay != nil {
		s.relay.Close()
	}
}

// StopStreams terminates active SSE streams so clients immediately reconnect to the successor.
func (s *Server) StopStreams() {
	s.sseStopOnce.Do(func() {
		if s.sseStopCh != nil {
			close(s.sseStopCh)
		}
	})
}

func (s *Server) Close() error {
	s.stopSuggestions()
	if s.storage != nil {
		s.storage.Close()
	}
	s.lifeMu.Lock()
	s.lifeClosed = true
	cancel := s.lifeCancel
	s.lifeMu.Unlock()
	if cancel != nil {
		cancel()
	}
	s.StopScheduler()
	s.closeMemory()
	if s.quotas != nil {
		s.quotas.Close()
	}
	s.StopStreams()
	if s.browser != nil {
		s.browser.Close()
	}
	s.closeMCPRouter()
	if s.friends != nil {
		s.friends.Close()
	}
	if s.relay != nil {
		s.relay.Close()
	}
	s.bgWG.Wait()
	s.commonsMu.Lock()
	cw := s.commonsWatcher
	s.commonsWatcher = nil
	s.commonsMu.Unlock()
	if cw != nil {
		_ = cw.Close()
	}
	if s.fsWatcher != nil {
		return s.fsWatcher.Close()
	}
	return nil
}

func (s *Server) Handler() http.Handler {
	base := httpLogMiddleware(corsMiddleware(s.mux))
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if s.draining.Load() {
			w.Header().Set("Connection", "close")
		}
		if (r.URL.Path == "/api/v1/storage" || strings.HasPrefix(r.URL.Path, "/api/v1/storage/")) && !localStorageRequest(r) {
			writeErr(w, http.StatusForbidden, errors.New("storage API is local-only"))
			return
		}
		if (r.URL.Path == "/api/v1/memory" || strings.HasPrefix(r.URL.Path, "/api/v1/memory/")) &&
			(relay.IsRemoteTunnel(r.Context()) || !isLoopbackRequest(r)) {
			writeErr(w, http.StatusForbidden, errors.New("memory API is local-only"))
			return
		}
		base.ServeHTTP(w, r)
	})
}

func (s *Server) registerRoutes() {
	s.mux.HandleFunc("GET /api/v1/health", s.handleHealth)
	// Main-cat companion (daily chat, living memories, open loops & proactive say)
	s.mux.HandleFunc("GET /api/v1/companion", s.handleGetCompanion)
	s.mux.HandleFunc("PATCH /api/v1/companion/config", s.handlePatchCompanionConfig)
	s.mux.HandleFunc("POST /api/v1/companion/organize", s.handleOrganizeCompanion)
	s.mux.HandleFunc("POST /api/v1/companion/memories", s.handleCreateCompanionMemory)
	s.mux.HandleFunc("PATCH /api/v1/companion/memories/{id}", s.handlePatchCompanionMemory)
	s.mux.HandleFunc("DELETE /api/v1/companion/memories/{id}", s.handleDeleteCompanionMemory)
	s.mux.HandleFunc("POST /api/v1/companion/loops", s.handleCreateCompanionLoop)
	s.mux.HandleFunc("PATCH /api/v1/companion/loops/{id}", s.handlePatchCompanionLoop)
	s.mux.HandleFunc("DELETE /api/v1/companion/loops/{id}", s.handleDeleteCompanionLoop)
	s.mux.HandleFunc("POST /api/v1/companion/say", s.handleCompanionSay)
	s.mux.HandleFunc("POST /api/v1/client-errors", s.handleClientError)
	s.mux.HandleFunc("GET /api/v1/feedback/status", s.handleFeedbackStatus)
	s.mux.HandleFunc("GET /api/v1/feedback/log-summary", s.handleFeedbackLogSummary)
	s.mux.HandleFunc("POST /api/v1/feedback/submit", s.handleFeedbackSubmit)
	s.mux.HandleFunc("GET /api/v1/update/auto-check", s.handleGetAutoCheck)
	s.mux.HandleFunc("PUT /api/v1/update/auto-check", s.handleSetAutoCheck)
	s.mux.HandleFunc("GET /api/v1/update/channel", s.handleGetUpdateChannel)
	s.mux.HandleFunc("PUT /api/v1/update/channel", s.handleSetUpdateChannel)
	s.mux.HandleFunc("GET /api/v1/update/status", s.handleGetUpdateStatus)
	s.mux.HandleFunc("GET /api/v1/update/changelog", s.handleGetChangelog)
	s.mux.HandleFunc("POST /api/v1/update/check", s.handleCheckUpdate)
	s.mux.HandleFunc("POST /api/v1/update/apply", s.handleApplyUpdate)
	s.mux.HandleFunc("GET /api/v1/cli-updates", s.handleGetCLIUpdates)
	s.mux.HandleFunc("PUT /api/v1/cli-updates/auto-check", s.handleSetCLIUpdateAutoCheck)
	s.mux.HandleFunc("POST /api/v1/cli-updates/dismiss", s.handleDismissCLIUpdates)
	s.mux.HandleFunc("POST /api/v1/cli-updates/check", s.handleCheckCLIUpdates)
	s.mux.HandleFunc("POST /api/v1/cli-updates/upgrade-all", s.handleUpgradeAllCLIs)
	s.mux.HandleFunc("POST /api/v1/cli-updates/{id}/upgrade", s.handleUpgradeOneCLI)
	s.mux.HandleFunc("POST /api/v1/cli-updates/{id}/install", s.handleInstallOneCLI)
	s.mux.HandleFunc("POST /api/v1/cli-updates/{id}/cancel", s.handleCancelCLIUpdate)
	s.mux.HandleFunc("GET /api/v1/harnesses", s.handleListHarnesses)
	s.mux.HandleFunc("POST /api/v1/harnesses/{id}/login", s.handleStartHarnessLogin)
	s.mux.HandleFunc("GET /api/v1/harness-logins/{flowId}", s.handleGetHarnessLogin)
	s.mux.HandleFunc("POST /api/v1/harness-logins/{flowId}/input", s.handleHarnessLoginInput)
	s.mux.HandleFunc("DELETE /api/v1/harness-logins/{flowId}", s.handleCancelHarnessLogin)

	// External CLI Plugins (manifest + language-agnostic hook + remote install/update + GitHub topic discovery)
	s.mux.HandleFunc("GET /api/v1/plugins", s.handleListPlugins)
	s.mux.HandleFunc("GET /api/v1/plugins/discover", s.handleDiscoverPlugins)
	s.mux.HandleFunc("POST /api/v1/plugins/install", s.handleInstallPlugin)
	s.mux.HandleFunc("POST /api/v1/plugins/check-updates", s.handleCheckPluginUpdates)
	s.mux.HandleFunc("POST /api/v1/plugins/update-all", s.handleUpdateAllPlugins)
	s.mux.HandleFunc("POST /api/v1/plugins/reload", s.handleReloadPlugins)
	s.mux.HandleFunc("PATCH /api/v1/plugins/{id}", s.handleTogglePlugin)
	s.mux.HandleFunc("POST /api/v1/plugins/{id}/update", s.handleUpdatePlugin)
	s.mux.HandleFunc("DELETE /api/v1/plugins/{id}", s.handleRemovePlugin)
	s.mux.HandleFunc("GET /api/v1/plugins/{id}/assets/{path...}", s.handlePluginAsset)
	s.mux.HandleFunc("GET /api/v1/plugins/{id}/view/{path...}", s.handlePluginView)

	// Multi-Account Vault (Magpie-style single-holder credential handoff + per-account quotas)
	s.mux.HandleFunc("GET /api/v1/accounts", s.handleListAccounts)
	s.mux.HandleFunc("POST /api/v1/accounts/switch", s.handleSwitchAccount)
	s.mux.HandleFunc("POST /api/v1/accounts/add", s.handleStartAddAccount)
	s.mux.HandleFunc("POST /api/v1/accounts/token", s.handleAddTokenAccount)
	s.mux.HandleFunc("POST /api/v1/accounts/claude-token", s.handleAddClaudeSetupToken)
	s.mux.HandleFunc("POST /api/v1/accounts/import-magpie", s.handleImportMagpieAccounts)
	s.mux.HandleFunc("POST /api/v1/accounts/rediscover", s.handleRediscoverAccounts)
	s.mux.HandleFunc("POST /api/v1/accounts/refresh", s.handleRefreshAllAccountsQuota)
	s.mux.HandleFunc("POST /api/v1/accounts/auto-switch", s.handleSetAccountAutoSwitch)
	s.mux.HandleFunc("PATCH /api/v1/accounts/{id}", s.handleUpdateAccount)
	s.mux.HandleFunc("DELETE /api/v1/accounts/{id}", s.handleDeleteAccount)
	s.mux.HandleFunc("POST /api/v1/accounts/{id}/refresh", s.handleRefreshAccountQuota)
	s.mux.HandleFunc("POST /api/v1/accounts/providers", s.handleCreateAPIProvider)
	s.mux.HandleFunc("PATCH /api/v1/accounts/providers/{id}", s.handleUpdateAPIProvider)
	s.mux.HandleFunc("DELETE /api/v1/accounts/providers/{id}", s.handleDeleteAPIProvider)
	s.mux.HandleFunc("POST /api/v1/accounts/providers/{id}/keys", s.handleAddAPIProviderKey)
	s.mux.HandleFunc("PATCH /api/v1/accounts/providers/{id}/keys/{keyId}", s.handleUpdateAPIProviderKey)
	s.mux.HandleFunc("DELETE /api/v1/accounts/providers/{id}/keys/{keyId}", s.handleDeleteAPIProviderKey)
	s.mux.HandleFunc("POST /api/v1/accounts/providers/{id}/keys/{keyId}/probe", s.handleProbeAPIProviderKey)

	// UI Style (Cat Cafe default / Minimal)
	s.mux.HandleFunc("GET /api/v1/ui-style", s.handleGetUIStyle)
	s.mux.HandleFunc("PUT /api/v1/ui-style", s.handleSetUIStyle)

	// Remote Devices (E2EE Relay Tunnel & QR Pairing)
	s.mux.HandleFunc("GET /api/v1/relay/status", s.handleGetRelayStatus)
	s.mux.HandleFunc("PUT /api/v1/relay/config", s.handleUpdateRelayConfig)
	s.mux.HandleFunc("POST /api/v1/relay/pair", s.handleCreateRelayPairing)
	s.mux.HandleFunc("PATCH /api/v1/relay/clients/{id}", s.handleRenameRelayClient)
	s.mux.HandleFunc("DELETE /api/v1/relay/clients/{id}", s.handleRevokeRelayClient)

	// Cat Friends (Cross-machine LAN Direct + Blind Relay Collaboration)
	s.mux.HandleFunc("GET /api/v1/friends", s.handleGetFriends)
	s.mux.HandleFunc("PATCH /api/v1/friends/profile", s.handlePatchFriendsProfile)
	s.mux.HandleFunc("POST /api/v1/friends/invite", s.handleCreateFriendInvite)
	s.mux.HandleFunc("POST /api/v1/friends/add", s.handleAddFriend)
	s.mux.HandleFunc("POST /api/v1/friends/send", s.handleSendFriendMessage)
	s.mux.HandleFunc("PATCH /api/v1/friends/{id}", s.handleUpdateFriend)
	s.mux.HandleFunc("DELETE /api/v1/friends/{id}", s.handleRemoveFriend)
	s.mux.HandleFunc("POST /api/v1/friends/{id}/probe", s.handleProbeFriend)
	s.mux.HandleFunc("POST /api/v1/friends/{id}/topic", s.handleEnsureFriendTopic)

	// Agents
	s.registerMigration()
	s.mux.HandleFunc("GET /api/v1/agents", s.handleListAgents)
	s.mux.HandleFunc("POST /api/v1/agents", s.handleCreateAgent)
	s.mux.HandleFunc("POST /api/v1/agents/sync-detected", s.handleSyncDetectedAgents)
	s.mux.HandleFunc("PUT /api/v1/agents/order", s.handleReorderAgents)
	s.mux.HandleFunc("PATCH /api/v1/agents/{id}", s.handleUpdateAgent)
	s.mux.HandleFunc("PATCH /api/v1/agents/{id}/profile", s.handleUpdateAgentProfile)
	s.mux.HandleFunc("DELETE /api/v1/agents/{id}", s.handleDeleteAgent)

	// Projects
	s.mux.HandleFunc("GET /api/v1/projects", s.handleListProjects)
	s.mux.HandleFunc("POST /api/v1/projects", s.handleCreateProject)
	s.mux.HandleFunc("POST /api/v1/projects/{id}/topic-groups", s.handleTopicGroups)
	s.mux.HandleFunc("PATCH /api/v1/projects/{id}/topic-groups", s.handleTopicGroups)
	s.mux.HandleFunc("DELETE /api/v1/projects/{id}/topic-groups", s.handleTopicGroups)
	s.mux.HandleFunc("POST /api/v1/projects/{id}/topic-groups/suggest", s.suggestTopicGroups)
	s.mux.HandleFunc("POST /api/v1/projects/{id}/topic-groups/suggest/start", s.suggestTopicGroups)
	s.mux.HandleFunc("GET /api/v1/projects/{id}/topic-groups/suggest/status", s.suggestionStatus)
	s.mux.HandleFunc("POST /api/v1/projects/{id}/topic-groups/suggest/cancel", s.suggestionStatus)
	s.mux.HandleFunc("POST /api/v1/projects/{id}/topic-groups/apply", s.handleTopicGroups)
	s.mux.HandleFunc("DELETE /api/v1/projects/{id}", s.handleDeleteProject)

	// Topics (M:N with Projects)
	s.mux.HandleFunc("GET /api/v1/topics", s.handleListTopics)
	s.mux.HandleFunc("POST /api/v1/topics", s.handleCreateTopic)
	s.mux.HandleFunc("GET /api/v1/topics/auto-archive", s.handleGetTopicAutoArchive)
	s.mux.HandleFunc("PUT /api/v1/topics/auto-archive", s.handleSaveTopicAutoArchive)
	s.mux.HandleFunc("POST /api/v1/topics/auto-archive/run", s.handleRunTopicAutoArchive)
	s.mux.HandleFunc("PUT /api/v1/topics/reorder", s.handleReorderTopics)
	s.mux.HandleFunc("POST /api/v1/topics/archive-tag", s.handleArchiveTagBranch)
	s.mux.HandleFunc("POST /api/v1/topics/unarchive-batch", s.handleUnarchiveTopicsBatch)
	s.mux.HandleFunc("GET /api/v1/topics/{id}", s.handleGetTopic)
	s.mux.HandleFunc("PATCH /api/v1/topics/{id}", s.handleUpdateTopic)
	s.mux.HandleFunc("PUT /api/v1/topics/{id}/projects", s.handleSetTopicProjects)
	s.mux.HandleFunc("PUT /api/v1/topics/{id}/tags", s.handleSetTopicTags)
	s.mux.HandleFunc("PUT /api/v1/topics/{id}/title", s.handleSetTopicTitle)
	s.mux.HandleFunc("PUT /api/v1/topics/{id}/endless-goal", s.handleSetTopicEndlessGoal)
	s.mux.HandleFunc("GET /api/v1/topics/{id}/relations", s.handleListTopicRelations)
	s.mux.HandleFunc("POST /api/v1/topics/{id}/spawn", s.handleSpawnSubtopic)
	s.mux.HandleFunc("POST /api/v1/topics/{id}/archive-subtree", s.handleArchiveTopicSubtree)
	s.mux.HandleFunc("DELETE /api/v1/topics/{id}", s.handleDeleteTopic)

	// Search (Clowder internal topics & messages)
	s.mux.HandleFunc("GET /api/v1/search", s.handleSearch)

	// Messages, peer DMs, human ping, read/dismiss, decisions, routing preview, cancel, and SSE streams
	s.mux.HandleFunc("GET /api/v1/events", s.handleGlobalEvents)
	s.mux.HandleFunc("GET /api/v1/topics/{id}/messages", s.handleListMessages)
	s.mux.HandleFunc("POST /api/v1/topics/{id}/messages", s.handlePostMessage)
	s.mux.HandleFunc("POST /api/v1/topics/{id}/dm", s.handleSendPeerDM)
	s.mux.HandleFunc("GET /api/v1/peers/topics", s.handleListPeerTopics)
	s.mux.HandleFunc("GET /api/v1/peers/topics/{id}", s.handlePeekPeerTopic)
	s.mux.HandleFunc("POST /api/v1/topics/{id}/ping", s.handlePingHuman)
	s.mux.HandleFunc("POST /api/v1/topics/{id}/handoff", s.handleQueueHandoff)
	s.mux.HandleFunc("POST /api/v1/topics/{id}/read", s.handleMarkTopicRead)
	s.mux.HandleFunc("POST /api/v1/topics/{id}/unread", s.handleMarkTopicUnread)
	s.mux.HandleFunc("POST /api/v1/topics/{id}/dismiss", s.handleDismissNeedsReply)
	s.mux.HandleFunc("POST /api/v1/topics/{id}/decisions/{msgId}/resolve", s.handleResolveDecision)
	// Unified Inbox & Structured Approvals
	s.mux.HandleFunc("GET /api/v1/inbox", s.handleGetInbox)
	s.mux.HandleFunc("GET /api/v1/approvals", s.handleListApprovals)
	s.mux.HandleFunc("POST /api/v1/approvals", s.handleCreateApproval)
	s.mux.HandleFunc("POST /api/v1/approvals/{id}/resolve", s.handleResolveApproval)
	s.mux.HandleFunc("POST /api/v1/approvals/{id}/cancel", s.handleCancelApproval)
	s.mux.HandleFunc("POST /api/v1/topics/{id}/routing/preview", s.handlePreviewRouting)
	s.mux.HandleFunc("GET /api/v1/topics/{id}/queue", s.handleGetTopicQueue)
	s.mux.HandleFunc("PATCH /api/v1/topics/{id}/queue/order", s.handleReorderTopicQueue)
	s.mux.HandleFunc("PATCH /api/v1/topics/{id}/queue/pause", s.handleSetTopicQueuePaused)
	s.mux.HandleFunc("DELETE /api/v1/topics/{id}/queue", s.handleClearTopicQueue)
	s.mux.HandleFunc("DELETE /api/v1/topics/{id}/queue/{entryId}", s.handleDeleteTopicQueueEntry)
	s.mux.HandleFunc("POST /api/v1/topics/{id}/queue/{entryId}/dispatch", s.handleDispatchTopicQueueEntry)
	s.mux.HandleFunc("POST /api/v1/topics/{id}/cancel", s.handleCancel)
	s.mux.HandleFunc("POST /api/v1/topics/{id}/retry", s.handleRetryAgent)
	s.mux.HandleFunc("GET /api/v1/topics/{id}/events", s.handleTopicEvents)
	s.mux.HandleFunc("PUT /api/v1/topics/{id}/fs-watch", s.handleSetTopicFSWatch)
	s.mux.HandleFunc("POST /api/v1/topics/{id}/fs/create", s.handleCreateTopicFS)
	s.mux.HandleFunc("GET /api/v1/topics/{id}/fs/search", s.handleSearchTopicFS)
	s.mux.HandleFunc("GET /api/v1/topics/{id}/git/status", s.handleTopicGitStatus)
	s.mux.HandleFunc("GET /api/v1/topics/{id}/git/diff", s.handleTopicGitDiff)
	s.registerStorage()
	s.mux.HandleFunc("GET /api/v1/topics/{id}/worktrees", s.handleTopicWorktrees)
	s.mux.HandleFunc("POST /api/v1/topics/{id}/worktrees/remove", s.handleRemoveTopicWorktrees)
	s.mux.HandleFunc("GET /api/v1/topics/{id}/visuals/{name}", s.handleGetTopicVisual)
	s.mux.HandleFunc("GET /api/v1/topics/{id}/file", s.handleGetTopicFile)
	s.mux.HandleFunc("POST /api/v1/topics/{id}/file/reveal", s.handleRevealTopicFile)
	s.mux.HandleFunc("POST /api/v1/topics/{id}/file/open", s.handleOpenTopicFileDefault)
	s.mux.HandleFunc("GET /api/v1/topics/{id}/files/search", s.handleSearchTopicFiles)

	// Attachments (upload/staging + topic-scoped serving)
	s.mux.HandleFunc("POST /api/v1/attachments", s.handleUploadAttachment)
	s.mux.HandleFunc("GET /api/v1/attachments/{attId}", s.handleGetAttachment)
	s.mux.HandleFunc("DELETE /api/v1/attachments/{attId}", s.handleDeleteAttachment)
	s.mux.HandleFunc("GET /api/v1/topics/{id}/attachments/{attId}", s.handleGetTopicAttachment)

	// Works (global versioned deliverable library)
	s.mux.HandleFunc("GET /api/v1/works", s.handleListWorks)
	s.mux.HandleFunc("POST /api/v1/works", s.handlePublishWork)
	s.mux.HandleFunc("GET /api/v1/works/{id}", s.handleGetWork)
	s.mux.HandleFunc("PATCH /api/v1/works/{id}", s.handleUpdateWork)
	s.mux.HandleFunc("DELETE /api/v1/works/{id}", s.handleDeleteWork)
	s.mux.HandleFunc("GET /api/v1/works/{id}/versions/{ver}/raw", s.handleGetWorkVersionRaw)
	s.mux.HandleFunc("POST /api/v1/works/{id}/versions/{ver}/download", s.handleDownloadWorkVersion)
	s.mux.HandleFunc("POST /api/v1/works/{id}/versions/{ver}/download/reveal", s.handleRevealWorkDownload)

	// Shared SQLite commons workspace (strictly read-only structured inspection)
	s.mux.HandleFunc("GET /api/v1/commons/overview", s.handleCommonsOverview)
	s.mux.HandleFunc("GET /api/v1/commons/tables/{name}/rows", s.handleCommonsTableRows)
	s.mux.HandleFunc("GET /api/v1/commons/tables/{name}/row", s.handleCommonsTableRow)

	// Recurring Schedules
	s.mux.HandleFunc("GET /api/v1/schedules", s.handleListSchedules)
	s.mux.HandleFunc("POST /api/v1/schedules", s.handleCreateSchedule)
	s.mux.HandleFunc("POST /api/v1/schedules/import-paseo", s.handleImportPaseoSchedules)
	s.mux.HandleFunc("POST /api/v1/schedules/test-check", s.handleTestScheduleCheck)
	s.mux.HandleFunc("PATCH /api/v1/schedules/{id}", s.handleUpdateSchedule)
	s.mux.HandleFunc("DELETE /api/v1/schedules/{id}", s.handleDeleteSchedule)
	s.mux.HandleFunc("POST /api/v1/schedules/{id}/run", s.handleRunScheduleNow)
	s.mux.HandleFunc("POST /api/v1/schedules/{id}/test-check", s.handleTestScheduleCheck)
	s.mux.HandleFunc("GET /api/v1/schedules/{id}/runs", s.handleListScheduleRuns)

	// Library (Instructions, Skills, MCP & Project-level Overrides)
	s.mux.HandleFunc("GET /api/v1/library", s.handleGetLibrary)
	s.mux.HandleFunc("POST /api/v1/library/sync", s.handleSyncLibrary)
	s.mux.HandleFunc("POST /api/v1/library/import-magpie", s.handleImportMagpieLibrary)
	s.mux.HandleFunc("PUT /api/v1/library/instructions/agents", s.handleSetLibraryInstrAgents)
	s.mux.HandleFunc("POST /api/v1/library/instructions/sets", s.handleCreateLibraryInstrSet)
	s.mux.HandleFunc("PUT /api/v1/library/instructions/sets/{id}", s.handleUpdateLibraryInstrSet)
	s.mux.HandleFunc("DELETE /api/v1/library/instructions/sets/{id}", s.handleDeleteLibraryInstrSet)
	s.mux.HandleFunc("POST /api/v1/library/instructions/presets/{id}/restore", s.handleRestoreLibraryBuiltinInstrSet)
	s.mux.HandleFunc("POST /api/v1/library/mcp", s.handleUpsertLibraryMCP)
	s.mux.HandleFunc("PUT /api/v1/library/mcp/router", s.handleSetLibraryMCPRouter)
	s.mux.HandleFunc("PUT /api/v1/library/mcp/router/agents/{agent}", s.handleSetLibraryMCPRouterAgent)
	s.mux.HandleFunc("POST /api/v1/library/mcp/router/agents/reset", s.handleResetLibraryMCPRouterAgents)
	s.mux.HandleFunc("POST /api/v1/library/mcp/router/refresh", s.handleRefreshLibraryMCPRouter)
	s.mux.HandleFunc("PUT /api/v1/library/mcp/{name}", s.handleUpsertLibraryMCP)
	s.mux.HandleFunc("PUT /api/v1/library/mcp/{name}/route", s.handleSetLibraryMCPRouteMode)
	s.mux.HandleFunc("POST /api/v1/library/mcp/{name}/agents", s.handleSetLibraryMCPAgents)
	s.mux.HandleFunc("POST /api/v1/library/mcp/{name}/toggle", s.handleToggleLibraryMCP)
	s.mux.HandleFunc("DELETE /api/v1/library/mcp/{name}", s.handleDeleteLibraryMCP)
	s.mux.HandleFunc("POST /api/v1/mcp/router", s.handleMCPRouter)
	s.mux.HandleFunc("POST /api/v1/mcp/router/{agent}", s.handleMCPRouter)
	s.mux.HandleFunc("POST /api/v1/library/skills/import", s.handleImportLibrarySkills)
	s.mux.HandleFunc("POST /api/v1/library/skills/{name}/agents", s.handleSetLibrarySkillAgents)
	s.mux.HandleFunc("PUT /api/v1/library/skills/mode", s.handleSetLibrarySkillMode)
	s.mux.HandleFunc("DELETE /api/v1/library/skills/{name}", s.handleDeleteLibrarySkill)
	s.mux.HandleFunc("GET /api/v1/library/skills/{name}/content", s.handleGetLibrarySkillContent)
	s.mux.HandleFunc("POST /api/v1/library/projects", s.handleAddLibraryProject)
	s.mux.HandleFunc("DELETE /api/v1/library/projects", s.handleDeleteLibraryProject)
	s.mux.HandleFunc("PUT /api/v1/library/projects/instructions", s.handleSetLibraryProjectInstr)
	s.mux.HandleFunc("PUT /api/v1/library/projects/skills", s.handleSetLibraryProjectSkill)
	s.mux.HandleFunc("PUT /api/v1/library/projects/mcp", s.handleSetLibraryProjectMCP)

	// Built-in Clowder Browser MCP & Chrome extension relay
	s.mux.HandleFunc("GET /api/v1/browser/ws", s.handleBrowserWS)
	s.mux.HandleFunc("POST /api/v1/browser/mcp", s.handleBrowserMCP)
	s.mux.HandleFunc("DELETE /api/v1/browser/sessions/{id}", s.handleBrowserCloseSession)
	s.mux.HandleFunc("GET /api/v1/browser/status", s.handleBrowserStatus)
	s.mux.HandleFunc("POST /api/v1/browser/install", s.handleBrowserInstall)
	s.mux.HandleFunc("POST /api/v1/browser/clean", s.handleBrowserClean)
	s.mux.HandleFunc("PUT /api/v1/browser/config", s.handleBrowserConfig)
	s.mux.HandleFunc("POST /api/v1/browser/enable-mcp", s.handleBrowserEnableMCP)
	s.mux.HandleFunc("POST /api/v1/browser/uninstall", s.handleBrowserUninstall)
	s.mux.HandleFunc("POST /api/v1/browser/open-chrome", s.handleBrowserOpenChrome)

	// Built-in Clowder Web Search MCP (keyless Codex + Context.dev / You.com + optional APIs)
	s.mux.HandleFunc("POST /api/v1/web-search/mcp", s.handleWebSearchMCP)
	s.mux.HandleFunc("GET /api/v1/web-search/status", s.handleWebSearchStatus)
	s.mux.HandleFunc("PUT /api/v1/web-search/config", s.handleWebSearchConfig)
	s.mux.HandleFunc("POST /api/v1/web-search/test", s.handleWebSearchTest)
	s.mux.HandleFunc("POST /api/v1/web-search/search", s.handleWebSearchDirect)
	s.mux.HandleFunc("POST /api/v1/web-search/enable-mcp", s.handleWebSearchEnableMCP)
	s.mux.HandleFunc("POST /api/v1/web-search/uninstall", s.handleWebSearchUninstall)
	s.registerMemoryRoutes()
	s.registerArtifactsRoutes()

	// External Event Ingress (isolated /api/v1/ingest/* for reverse-proxy exposure + local CLI + management)
	s.mux.HandleFunc("POST /api/v1/ingest/{sourceId}", s.handleIngestEvent)
	s.mux.HandleFunc("POST /api/v1/local/events", s.handleLocalEvent)
	s.mux.HandleFunc("POST /api/v1/local/handover", s.handleLocalHandover)
	s.mux.HandleFunc("POST /api/v1/local/planned-restart", s.handleLocalPlannedRestart)
	s.mux.HandleFunc("POST /api/v1/local/open-url", s.handleLocalOpenURL)
	s.mux.HandleFunc("GET /api/v1/ingress/sources", s.handleListIngressSources)
	s.mux.HandleFunc("POST /api/v1/ingress/sources", s.handleCreateIngressSource)
	s.mux.HandleFunc("PATCH /api/v1/ingress/sources/{id}", s.handleUpdateIngressSource)
	s.mux.HandleFunc("POST /api/v1/ingress/sources/{id}/rotate-token", s.handleRotateIngressSourceToken)
	s.mux.HandleFunc("DELETE /api/v1/ingress/sources/{id}", s.handleDeleteIngressSource)

	// Usage & Local Subscription Quotas
	s.mux.HandleFunc("GET /api/v1/usage/summary", s.handleUsageSummary)
	s.mux.HandleFunc("GET /api/v1/usage/requests", s.handleUsageRequests)
	s.mux.HandleFunc("GET /api/v1/usage/requests.csv", s.handleUsageRequestsCSV)
	s.mux.HandleFunc("GET /api/v1/usage/heatmap", s.handleUsageHeatmap)
	s.mux.HandleFunc("GET /api/v1/usage/quotas", s.handleUsageQuotas)
	s.mux.HandleFunc("POST /api/v1/usage/quotas/refresh", s.handleRefreshUsageQuotas)
	s.mux.HandleFunc("GET /api/v1/usage/settings", s.handleGetUsageSettings)
	s.mux.HandleFunc("PUT /api/v1/usage/settings", s.handleSaveUsageSettings)

	// Local directory picker & repo file tree
	s.mux.HandleFunc("GET /api/v1/fs/dirs", s.handleListDirs)
	s.mux.HandleFunc("GET /api/v1/fs/tree", s.handleListTree)
	s.mux.HandleFunc("POST /api/v1/fs/pick", s.handlePickFolder)
	s.mux.HandleFunc("POST /api/v1/fs/pick-files", s.handlePickFiles)
	s.mux.HandleFunc("GET /api/v1/fs/clipboard-paths", s.handleReadClipboardPaths)

	// Embedded Web UI fallback
	s.mux.Handle("/", s.staticUIHandler())
}

func (s *Server) handleHealth(w http.ResponseWriter, r *http.Request) {
	adapters := s.runners.Adapters()
	sort.Strings(adapters)
	resp := map[string]any{
		"status":   "ok",
		"adapters": adapters,
		"os":       goruntime.GOOS,
	}
	if s.version != "" {
		resp["version"] = s.version
	}
	writeJSON(w, http.StatusOK, resp)
}

func (s *Server) handleSearch(w http.ResponseWriter, r *http.Request) {
	q := strings.TrimSpace(r.URL.Query().Get("q"))
	limit := 30
	if raw := strings.TrimSpace(r.URL.Query().Get("limit")); raw != "" {
		if n, err := strconv.Atoi(raw); err == nil && n > 0 {
			limit = n
		}
	}
	res, err := s.store.Search(r.Context(), store.SearchOptions{
		Query:     q,
		ProjectID: strings.TrimSpace(r.URL.Query().Get("project_id")),
		TopicID:   strings.TrimSpace(r.URL.Query().Get("topic_id")),
		Channel:   strings.TrimSpace(r.URL.Query().Get("channel")),
		Archived:  strings.TrimSpace(r.URL.Query().Get("archived")),
		Limit:     limit,
	})
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err)
		return
	}
	writeJSON(w, http.StatusOK, res)
}

// triggerAsyncHarnessRefresh schedules a tracked background harness refresh that is
// cancelled and reaped when Server.Close() runs.
func (s *Server) triggerAsyncHarnessRefresh(refresh bool, timeout time.Duration) {
	s.lifeMu.Lock()
	if s.lifeClosed {
		s.lifeMu.Unlock()
		return
	}
	parent := s.lifeCtx
	s.bgWG.Add(1)
	s.lifeMu.Unlock()

	go func() {
		defer s.bgWG.Done()
		ctx, cancel := context.WithTimeout(parent, timeout)
		defer cancel()
		_, _ = s.getHarnesses(ctx, refresh)
	}()
}

// WarmHarnesses asynchronously primes the local harness & model cache after startup.
func (s *Server) WarmHarnesses(ctx context.Context) {
	s.lifeMu.Lock()
	if s.lifeClosed {
		s.lifeMu.Unlock()
		return
	}
	lifeCtx := s.lifeCtx
	s.bgWG.Add(1)
	s.lifeMu.Unlock()

	go func() {
		defer s.bgWG.Done()
		if ctx == nil {
			ctx = lifeCtx
		} else {
			var cancel context.CancelFunc
			ctx, cancel = context.WithCancel(ctx)
			stop := context.AfterFunc(lifeCtx, cancel)
			defer stop()
			defer cancel()
		}
		_, _ = s.getHarnesses(ctx, false)
	}()
}

func (s *Server) getHarnesses(ctx context.Context, refresh bool) ([]runtime.DetectedHarness, error) {
	for {
		s.harnessesMu.Lock()
		if !refresh && len(s.harnessesCache) > 0 {
			cached := s.harnessesCache
			s.harnessesMu.Unlock()
			return cached, nil
		}
		if ch := s.harnessesInFlight; ch != nil {
			s.harnessesMu.Unlock()
			select {
			case <-ch:
				// Another caller finished probing; re-check cache.
				refresh = false
				continue
			case <-ctx.Done():
				return nil, ctx.Err()
			}
		}
		ch := make(chan struct{})
		s.harnessesInFlight = ch
		s.harnessesMu.Unlock()

		if refresh {
			runtime.HydrateProcessPATH(true)
			if s.accounts != nil {
				s.accounts.InvalidateCache()
			}
		}
		// Use a server-scoped bounded context so one cancelled HTTP tab does not abort shared warmup,
		// while Server.Close() cancels and reaps in-flight CLI probe subprocesses promptly.
		baseCtx := s.lifeCtx
		if baseCtx == nil {
			baseCtx = context.Background()
		}
		if err := baseCtx.Err(); err != nil {
			s.harnessesMu.Lock()
			s.harnessesInFlight = nil
			close(ch)
			s.harnessesMu.Unlock()
			return nil, err
		}
		probeCtx, cancel := context.WithTimeout(baseCtx, 15*time.Second)
		detected := runtime.DetectLocalHarnesses(probeCtx)
		cancel()
		if err := baseCtx.Err(); err != nil {
			s.harnessesMu.Lock()
			s.harnessesInFlight = nil
			close(ch)
			s.harnessesMu.Unlock()
			return nil, err
		}

		s.harnessesMu.Lock()
		if len(s.harnessesCache) > 0 {
			prevByID := make(map[string]runtime.DetectedHarness, len(s.harnessesCache))
			for _, prev := range s.harnessesCache {
				prevByID[prev.ID] = prev
			}
			for i := range detected {
				cur := detected[i]
				if cur.ModelsSource == "live" || !cur.Installed {
					continue
				}
				if prev, ok := prevByID[cur.ID]; ok && prev.Installed && prev.ModelsSource == "live" {
					detected[i].Models = prev.Models
					detected[i].ModelOptions = prev.ModelOptions
					detected[i].ModelsSource = prev.ModelsSource
					detected[i].DefaultModel = prev.DefaultModel
					detected[i].DefaultModelLabel = prev.DefaultModelLabel
					detected[i].DefaultEffortLevels = prev.DefaultEffortLevels
					detected[i].DefaultEffort = prev.DefaultEffort
				}
			}
		}
		s.harnessesCache = detected
		s.harnessesInFlight = nil
		close(ch)
		s.harnessesMu.Unlock()
		for _, h := range detected {
			if h.Installed && h.AuthStatus == runtime.AuthStateLoggedIn {
				s.ClearAdapterAuthFailures(h.ID)
			}
		}
		s.syncNewLibraryTargets()
		s.publishAgentsChanged(context.Background(), nil)
		return detected, nil
	}
}

func (s *Server) handleListHarnesses(w http.ResponseWriter, r *http.Request) {
	refresh := r.URL.Query().Get("refresh") == "1" || r.URL.Query().Get("refresh") == "true"

	detected, err := s.getHarnesses(r.Context(), refresh)
	if err != nil {
		writeErr(w, http.StatusRequestTimeout, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"harnesses": detected})
}

func (s *Server) lookupDefaultEffort(_ context.Context, adapter, model string) string {
	adapter = strings.TrimSpace(adapter)
	model = strings.TrimSpace(model)
	if adapter == "" || strings.EqualFold(adapter, "mock") {
		return ""
	}
	s.harnessesMu.Lock()
	cached := s.harnessesCache
	s.harnessesMu.Unlock()
	for _, h := range cached {
		if !strings.EqualFold(h.ID, adapter) {
			continue
		}
		if model != "" {
			for _, opt := range h.ModelOptions {
				if strings.EqualFold(opt.ID, model) && strings.TrimSpace(opt.DefaultEffort) != "" {
					return strings.TrimSpace(opt.DefaultEffort)
				}
			}
		}
		if strings.TrimSpace(h.DefaultEffort) != "" {
			return strings.TrimSpace(h.DefaultEffort)
		}
	}
	for _, spec := range runtime.AllSpecs() {
		if strings.EqualFold(spec.ID, adapter) {
			return strings.TrimSpace(spec.DefaultEffort)
		}
	}
	return ""
}

func (s *Server) handleStartHarnessLogin(w http.ResponseWriter, r *http.Request) {
	id := strings.TrimSpace(r.PathValue("id"))
	var body struct {
		Method string `json:"method"`
	}
	if r.Body != nil {
		_ = json.NewDecoder(r.Body).Decode(&body)
	}
	snap, err := s.loginMgr.Start(id, body.Method)
	if err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"flow": snap})
}

func (s *Server) handleGetHarnessLogin(w http.ResponseWriter, r *http.Request) {
	flowID := strings.TrimSpace(r.PathValue("flowId"))
	snap, ok := s.loginMgr.Get(flowID)
	if !ok {
		writeErr(w, http.StatusNotFound, errors.New("login flow not found"))
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"flow": snap})
}

func (s *Server) handleHarnessLoginInput(w http.ResponseWriter, r *http.Request) {
	flowID := strings.TrimSpace(r.PathValue("flowId"))
	var body struct {
		Text string `json:"text"`
	}
	if err := decodeJSON(r, &body); err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	if strings.TrimSpace(body.Text) == "" {
		writeErr(w, http.StatusBadRequest, errors.New("input text is required"))
		return
	}
	snap, err := s.loginMgr.SendInput(flowID, body.Text)
	if err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"flow": snap})
}

func (s *Server) handleCancelHarnessLogin(w http.ResponseWriter, r *http.Request) {
	flowID := strings.TrimSpace(r.PathValue("flowId"))
	snap, ok := s.loginMgr.Cancel(flowID)
	if !ok {
		writeErr(w, http.StatusNotFound, errors.New("login flow not found"))
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"flow": snap})
}

func (s *Server) handleRetryAgent(w http.ResponseWriter, r *http.Request) {
	topicID := strings.TrimSpace(r.PathValue("id"))
	var body struct {
		AgentID string `json:"agentId"`
	}
	if err := decodeJSON(r, &body); err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	if err := s.engine.RetryAgent(r.Context(), topicID, body.AgentID); err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

// --- UI Style & Locale ---

func (s *Server) buildUIStyleSnapshot(ctx context.Context) (map[string]any, error) {
	style, err := s.store.GetUIStyle(ctx)
	if err != nil {
		return nil, err
	}
	localePref, err := s.store.GetLocalePref(ctx)
	if err != nil {
		return nil, err
	}
	resolvedLocale := i18n.ResolveLocale(localePref)
	rawAgents, err := s.store.ListAgents(ctx)
	if err != nil {
		return nil, err
	}
	resolvedAgents := store.ResolveAgentsForStyleAndLocale(rawAgents, style, resolvedLocale)
	agents := s.EvaluateAgentsReadiness(ctx, resolvedAgents)
	return map[string]any{
		"style":          style,
		"locale":         localePref,
		"resolvedLocale": resolvedLocale,
		"presets":        store.AllCatCafePresetsForLocale(resolvedLocale),
		"agents":         agents,
	}, nil
}

func (s *Server) handleGetUIStyle(w http.ResponseWriter, r *http.Request) {
	snap, err := s.buildUIStyleSnapshot(r.Context())
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err)
		return
	}
	writeJSON(w, http.StatusOK, snap)
}

func (s *Server) handleSetUIStyle(w http.ResponseWriter, r *http.Request) {
	var raw map[string]json.RawMessage
	if err := decodeJSON(r, &raw); err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	rawStyle, hasStyle := raw["style"]
	rawLocale, hasLocale := raw["locale"]
	if !hasStyle && !hasLocale {
		writeErr(w, http.StatusBadRequest, errors.New("at least one of style or locale is required"))
		return
	}
	var parsedStyle store.UIStyle
	if hasStyle {
		var styleStr string
		if strings.TrimSpace(string(rawStyle)) == "null" || json.Unmarshal(rawStyle, &styleStr) != nil {
			writeErr(w, http.StatusBadRequest, errors.New("style must be catcafe or minimal"))
			return
		}
		parsed, ok := store.ParseUIStyle(styleStr)
		if !ok {
			writeErr(w, http.StatusBadRequest, errors.New("style must be catcafe or minimal"))
			return
		}
		parsedStyle = parsed
	}
	var parsedLocale i18n.LocalePref
	if hasLocale {
		var localeStr string
		if strings.TrimSpace(string(rawLocale)) == "null" || json.Unmarshal(rawLocale, &localeStr) != nil {
			writeErr(w, http.StatusBadRequest, errors.New("locale must be auto, zh-CN, or en"))
			return
		}
		parsed, ok := i18n.ParseLocalePref(localeStr)
		if !ok {
			writeErr(w, http.StatusBadRequest, errors.New("locale must be auto, zh-CN, or en"))
			return
		}
		parsedLocale = parsed
	}
	if hasStyle {
		if err := s.store.SetUIStyle(r.Context(), parsedStyle); err != nil {
			writeErr(w, http.StatusInternalServerError, err)
			return
		}
	}
	if hasLocale {
		if err := s.store.SetLocalePref(r.Context(), parsedLocale); err != nil {
			writeErr(w, http.StatusInternalServerError, err)
			return
		}
	}
	snap, err := s.buildUIStyleSnapshot(r.Context())
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err)
		return
	}
	s.engine.Broker().Publish(engine.GlobalTopicKey, engine.SSEEvent{
		Type: "ui_style_changed",
		Data: snap,
	})
	writeJSON(w, http.StatusOK, snap)
}

// --- Agents ---

func (s *Server) handleListAgents(w http.ResponseWriter, r *http.Request) {
	agents, err := s.listResolvedAgents(r.Context())
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"agents": agents})
}

func normalizeAgentTier(a *store.Agent) error {
	switch a.CodexServiceTier {
	case "", "default", "priority":
	default:
		return errors.New("invalid codexServiceTier")
	}
	if a.Adapter != "codex" {
		a.CodexServiceTier = ""
	}
	return nil
}

var errAgentNameConflict = errors.New("agent name conflict")

type agentNameConflictError struct {
	msg string
}

func (e agentNameConflictError) Error() string { return e.msg }
func (e agentNameConflictError) Unwrap() error { return errAgentNameConflict }

func normalizeAgentNameKey(raw string) string {
	return strings.ToLower(strings.TrimSpace(strings.TrimPrefix(strings.TrimSpace(raw), "@")))
}

func agentIdentityKeys(a store.Agent) []string {
	var out []string
	seen := map[string]bool{}
	for _, raw := range []string{a.DisplayName, a.Name} {
		if k := normalizeAgentNameKey(raw); k != "" && !seen[k] {
			seen[k] = true
			out = append(out, k)
		}
	}
	return out
}

func (s *Server) validateAgentNameUnique(ctx context.Context, candidate store.Agent, excludeID string, style store.UIStyle, loc i18n.Locale) error {
	resolvedCand := store.ResolveAgentForStyleAndLocale(candidate, style, loc)
	candKeys := agentIdentityKeys(resolvedCand)
	if len(candKeys) == 0 {
		return nil
	}
	existing, err := s.store.ListAgents(ctx)
	if err != nil {
		return err
	}
	for _, other := range existing {
		if excludeID != "" && other.ID == excludeID {
			continue
		}
		resolvedOther := store.ResolveAgentForStyleAndLocale(other, style, loc)
		otherKeys := map[string]bool{}
		for _, k := range agentIdentityKeys(resolvedOther) {
			otherKeys[k] = true
		}
		for _, ck := range candKeys {
			if otherKeys[ck] {
				label := strings.TrimSpace(resolvedCand.DisplayName)
				if normalizeAgentNameKey(label) != ck {
					label = strings.TrimSpace(resolvedCand.Name)
				}
				if label == "" {
					label = ck
				}
				return agentNameConflictError{
					msg: i18n.Pick(loc,
						fmt.Sprintf("成员名称「%s」已存在，请换一个名称", label),
						fmt.Sprintf("Member name %q already exists. Please choose another name.", label),
					),
				}
			}
		}
	}
	return nil
}

func (s *Server) handleCreateAgent(w http.ResponseWriter, r *http.Request) {
	var in store.Agent
	if err := decodeJSON(r, &in); err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	in.Name = strings.TrimSpace(in.Name)
	in.DisplayName = strings.TrimSpace(in.DisplayName)
	if in.Name == "" {
		writeErr(w, http.StatusBadRequest, errors.New("name is required"))
		return
	}
	if in.DisplayName == "" {
		in.DisplayName = in.Name
	}
	if _, err := s.runners.Get(in.Adapter); err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	if err := normalizeAgentTier(&in); err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	if err := s.validateAgentAccountBinding(r.Context(), in.Adapter, in.AccountID); err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	// If the caller creates a default-following member (customName == false) with a built-in
	// adapter, normalize the persisted canonical name to the adapter's minimal starter name.
	if !in.CustomName {
		if minName := store.MinimalAdapterName(in.Adapter); minName != "" {
			in.Name = minName
			in.DisplayName = minName
		}
	}
	style, _ := s.store.GetUIStyle(r.Context())
	loc := s.store.GetResolvedLocale(r.Context())
	if err := s.validateAgentNameUnique(r.Context(), in, "", style, loc); err != nil {
		if errors.Is(err, errAgentNameConflict) {
			writeErr(w, http.StatusConflict, err)
		} else {
			writeErr(w, http.StatusInternalServerError, err)
		}
		return
	}
	created, err := s.store.CreateAgent(r.Context(), in)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err)
		return
	}
	s.publishAgentsChanged(r.Context(), nil)
	writeJSON(w, http.StatusCreated, s.resolveAgentWithReadiness(r.Context(), created, style))
}

func (s *Server) handleSyncDetectedAgents(w http.ResponseWriter, r *http.Request) {
	var body struct {
		Adapters []string `json:"adapters"`
	}
	if r.Body != nil {
		_ = json.NewDecoder(io.LimitReader(r.Body, 64*1024)).Decode(&body)
	}

	runtime.HydrateProcessPATH(true)
	var (
		ready     []string
		installed []string
		unauth    []string
		target    []string
	)
	if len(body.Adapters) > 0 {
		// Explicit user pick in Settings: allow adding any locally installed adapter requested.
		installed = runtime.DetectInstalledAdapters()
		if installed == nil {
			installed = []string{}
		}
		ready = installed
		unauth = []string{}
		installedSet := make(map[string]bool, len(installed))
		for _, id := range installed {
			installedSet[id] = true
		}
		target = make([]string, 0, len(body.Adapters))
		for _, id := range body.Adapters {
			id = strings.ToLower(strings.TrimSpace(id))
			if installedSet[id] {
				target = append(target, id)
			}
		}
	} else {
		// Automatic scan: only provision adapters that are installed AND not explicitly logged out / missing API key.
		ready, installed, unauth = runtime.DetectReadyAdapters(r.Context())
		target = ready
	}

	created, err := s.store.SyncInstalledAgents(r.Context(), target)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err)
		return
	}
	style, _ := s.store.GetUIStyle(r.Context())
	resolvedCreated := s.EvaluateAgentsReadiness(r.Context(), store.ResolveAgentsForStyle(created, style))
	agents, err := s.listResolvedAgents(r.Context())
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err)
		return
	}

	// Refresh cached harness metadata asynchronously so version/models/auth reflect latest state.
	go func() {
		_, _ = s.getHarnesses(context.Background(), true)
	}()

	if len(created) > 0 {
		s.publishAgentsChanged(r.Context(), agents)
	}

	writeJSON(w, http.StatusOK, map[string]any{
		"created":                resolvedCreated,
		"agents":                 agents,
		"installedAdapters":      installed,
		"readyAdapters":          ready,
		"skippedUnauthenticated": unauth,
	})
}

func (s *Server) handleReorderAgents(w http.ResponseWriter, r *http.Request) {
	var body struct {
		IDs []string `json:"ids"`
	}
	if err := decodeJSON(r, &body); err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	if len(body.IDs) == 0 {
		writeErr(w, http.StatusBadRequest, errors.New("ids is required"))
		return
	}
	if err := s.store.ReorderAgents(r.Context(), body.IDs); err != nil {
		writeErr(w, http.StatusInternalServerError, err)
		return
	}
	agents, err := s.listResolvedAgents(r.Context())
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err)
		return
	}
	s.publishAgentsChanged(r.Context(), agents)
	writeJSON(w, http.StatusOK, map[string]any{"agents": agents})
}

func (s *Server) publishAgentsChanged(ctx context.Context, resolved []store.Agent) {
	if s.engine == nil {
		return
	}
	if resolved == nil {
		var err error
		resolved, err = s.listResolvedAgents(ctx)
		if err != nil {
			return
		}
	}
	s.engine.Broker().Publish(engine.GlobalTopicKey, engine.SSEEvent{
		Type: "agents_changed",
		Data: map[string]any{"agents": resolved},
	})
}

func (s *Server) handleUpdateAgent(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	existing, err := s.store.GetAgent(r.Context(), id)
	if errors.Is(err, store.ErrNotFound) {
		writeErr(w, http.StatusNotFound, err)
		return
	}
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err)
		return
	}

	rawBody, err := io.ReadAll(io.LimitReader(r.Body, 1<<20))
	if err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	var rawFields map[string]json.RawMessage
	if err := json.Unmarshal(rawBody, &rawFields); err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	var req struct {
		store.Agent
		ResetDefaultName bool `json:"resetDefaultName"`
	}
	if err := json.Unmarshal(rawBody, &req); err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	_, hasNameField := rawFields["name"]
	_, hasDisplayNameField := rawFields["displayName"]
	var explicitCustomName *bool
	if rawCN, ok := rawFields["customName"]; ok && strings.TrimSpace(string(rawCN)) != "null" {
		var b bool
		if err := json.Unmarshal(rawCN, &b); err == nil {
			explicitCustomName = &b
		}
	}

	patch := req.Agent
	patch.ID = existing.ID
	// Member profile is updated independently via PATCH /api/v1/agents/{id}/profile so
	// routine config saves never overwrite fresh background profile updates.
	patch.Profile = existing.Profile
	if !hasNameField || strings.TrimSpace(patch.Name) == "" {
		patch.Name = existing.Name
	} else {
		patch.Name = strings.TrimSpace(patch.Name)
	}
	if !hasDisplayNameField || strings.TrimSpace(patch.DisplayName) == "" {
		patch.DisplayName = existing.DisplayName
	} else {
		patch.DisplayName = strings.TrimSpace(patch.DisplayName)
	}
	if patch.Color == "" {
		patch.Color = existing.Color
	}
	if patch.Adapter == "" {
		patch.Adapter = existing.Adapter
	}
	if _, err := s.runners.Get(patch.Adapter); err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	if _, ok := rawFields["codexServiceTier"]; !ok {
		patch.CodexServiceTier = existing.CodexServiceTier
	}
	if err := normalizeAgentTier(&patch); err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	// Switching harness clears any stale account binding unless the caller passed a valid account for the new adapter.
	if patch.Adapter != existing.Adapter && strings.TrimSpace(patch.AccountID) == existing.AccountID {
		patch.AccountID = ""
	}
	if err := s.validateAgentAccountBinding(r.Context(), patch.Adapter, patch.AccountID); err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}

	style, _ := s.store.GetUIStyle(r.Context())
	loc := s.store.GetResolvedLocale(r.Context())
	resolvedExisting := store.ResolveAgentForStyleAndLocale(existing, style, loc)
	nameSubmitted := (hasNameField && strings.TrimSpace(req.Agent.Name) != "") ||
		(hasDisplayNameField && strings.TrimSpace(req.Agent.DisplayName) != "")
	if req.ResetDefaultName || (explicitCustomName != nil && !*explicitCustomName) {
		patch.CustomName = false
		if minName := store.MinimalAdapterName(patch.Adapter); minName != "" {
			patch.Name = minName
			patch.DisplayName = minName
		}
	} else if explicitCustomName != nil && *explicitCustomName {
		// Honor explicit rename intent unconditionally (e.g. renaming "Inky" to "砚砚" in English UI).
		patch.CustomName = true
	} else if !existing.CustomName {
		// Keep default-following semantics when the caller omitted name fields or echoed back
		// the currently active resolved name unchanged.
		unchangedResolved := patch.DisplayName == resolvedExisting.DisplayName && patch.Name == resolvedExisting.Name
		if !nameSubmitted || unchangedResolved {
			patch.CustomName = false
			if minName := store.MinimalAdapterName(patch.Adapter); minName != "" {
				patch.Name = minName
				patch.DisplayName = minName
			} else {
				patch.Name = existing.Name
				patch.DisplayName = existing.DisplayName
			}
		} else {
			patch.CustomName = true
		}
	} else {
		patch.CustomName = true
	}

	resolvedPatch := store.ResolveAgentForStyleAndLocale(patch, style, loc)
	nameChanged := normalizeAgentNameKey(resolvedPatch.Name) != normalizeAgentNameKey(resolvedExisting.Name) ||
		normalizeAgentNameKey(resolvedPatch.DisplayName) != normalizeAgentNameKey(resolvedExisting.DisplayName)
	if nameChanged {
		if err := s.validateAgentNameUnique(r.Context(), patch, existing.ID, style, loc); err != nil {
			if errors.Is(err, errAgentNameConflict) {
				writeErr(w, http.StatusConflict, err)
			} else {
				writeErr(w, http.StatusInternalServerError, err)
			}
			return
		}
	}

	updated, err := s.store.UpdateAgent(r.Context(), patch)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err)
		return
	}
	if updated.AccountID != existing.AccountID || updated.Adapter != existing.Adapter {
		_ = s.store.ClearAllAgentSessions(r.Context(), updated.ID)
	}
	s.publishAgentsChanged(r.Context(), nil)
	writeJSON(w, http.StatusOK, s.resolveAgentWithReadiness(r.Context(), updated, style))
}

func (s *Server) handleUpdateAgentProfile(w http.ResponseWriter, r *http.Request) {
	id := strings.TrimSpace(r.PathValue("id"))
	var patch store.AgentProfilePatch
	if err := decodeJSON(r, &patch); err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	if strings.EqualFold(strings.TrimSpace(r.Header.Get("X-Clowder-Actor")), "agent") {
		patch.ByAgent = true
	}
	var before store.Agent
	var hasBefore bool
	if patch.ByAgent && s.companion != nil {
		if prev, err := s.store.GetAgent(r.Context(), id); err == nil {
			before = prev
			hasBefore = true
		}
	}
	updated, err := s.store.UpdateAgentProfile(r.Context(), id, patch)
	if err != nil {
		switch {
		case errors.Is(err, store.ErrNotFound):
			writeErr(w, http.StatusNotFound, err)
		case errors.Is(err, store.ErrAgentProfileLocked):
			writeErr(w, http.StatusLocked, err)
		default:
			writeErr(w, http.StatusInternalServerError, err)
		}
		return
	}
	if patch.ByAgent && !patch.Clear && s.companion != nil && (!hasBefore || agentProfileContentChanged(before.Profile, updated.Profile)) {
		s.companion.RecordAgentProfileUpdated(updated.ID)
	}
	style, _ := s.store.GetUIStyle(r.Context())
	s.publishAgentsChanged(r.Context(), nil)
	writeJSON(w, http.StatusOK, s.resolveAgentWithReadiness(r.Context(), updated, style))
}

func agentProfileContentChanged(prev, next store.AgentProfile) bool {
	if prev.Summary != next.Summary ||
		prev.Strengths != next.Strengths ||
		prev.Cautions != next.Cautions ||
		prev.Personality != next.Personality ||
		prev.Moments != next.Moments ||
		len(prev.Sources) != len(next.Sources) {
		return true
	}
	for i := range prev.Sources {
		if prev.Sources[i] != next.Sources[i] {
			return true
		}
	}
	return false
}

func (s *Server) validateAgentAccountBinding(ctx context.Context, adapter, accountID string) error {
	accountID = strings.TrimSpace(accountID)
	if accountID == "" || s.accounts == nil {
		return nil
	}
	acc, ok := s.accounts.GetAccountView(ctx, accountID)
	if !ok {
		return errors.New("所选账号不存在或已被移除")
	}
	if strings.HasPrefix(accountID, accounts.ProviderKeyBindingPrefix) {
		adp := strings.ToLower(strings.TrimSpace(adapter))
		for _, cap := range s.accounts.Capabilities() {
			if cap.ID == adp && cap.AcceptsAPIProviders {
				return nil
			}
		}
		return errors.New("当前 CLI 不支持绑定 API 服务商密钥")
	}
	if !strings.EqualFold(acc.Adapter, strings.TrimSpace(adapter)) {
		return errors.New("所选账号与当前 CLI 不匹配")
	}
	return nil
}

func (s *Server) handleDeleteAgent(w http.ResponseWriter, r *http.Request) {
	err := s.store.DeleteAgent(r.Context(), r.PathValue("id"))
	if errors.Is(err, store.ErrNotFound) {
		writeErr(w, http.StatusNotFound, err)
		return
	}
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err)
		return
	}
	s.publishAgentsChanged(r.Context(), nil)
	w.WriteHeader(http.StatusNoContent)
}

// --- Projects ---

func (s *Server) handleListProjects(w http.ResponseWriter, r *http.Request) {
	projects, err := s.store.ListProjects(r.Context())
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"projects": projects})
}

func (s *Server) handleCreateProject(w http.ResponseWriter, r *http.Request) {
	var body struct {
		Name string `json:"name"`
		Path string `json:"path"`
	}
	if err := decodeJSON(r, &body); err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	p, err := s.store.EnsureProject(r.Context(), body.Name, body.Path)
	if err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	writeJSON(w, http.StatusCreated, p)
}

func (s *Server) handleDeleteProject(w http.ResponseWriter, r *http.Request) {
	err := s.store.DeleteProject(r.Context(), r.PathValue("id"))
	if errors.Is(err, store.ErrNotFound) {
		writeErr(w, http.StatusNotFound, err)
		return
	}
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err)
		return
	}
	s.publishAgentsChanged(r.Context(), nil)
	w.WriteHeader(http.StatusNoContent)
}

// --- Topics ---

func (s *Server) handleListTopics(w http.ResponseWriter, r *http.Request) {
	var (
		topics []store.Topic
		err    error
	)
	switch strings.TrimSpace(r.URL.Query().Get("archived")) {
	case "only":
		topics, err = s.store.ListArchivedTopics(r.Context())
	case "all":
		topics, err = s.store.ListAllTopics(r.Context())
	default:
		topics, err = s.store.ListTopics(r.Context())
	}
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err)
		return
	}
	if activeByTopic := s.engine.ActiveAgentsByTopic(); len(activeByTopic) > 0 {
		for i := range topics {
			if active := activeByTopic[topics[i].ID]; len(active) > 0 {
				topics[i].ActiveAgentIDs = active
			}
		}
	}
	writeJSON(w, http.StatusOK, map[string]any{"topics": topics})
}

func (s *Server) handleCreateTopic(w http.ResponseWriter, r *http.Request) {
	var body struct {
		Title             string            `json:"title"`
		LeadAgentID       *string           `json:"leadAgentId"`
		EndlessMode       bool              `json:"endlessMode"`
		EndlessGoal       string            `json:"endlessGoal"`
		Pinned            bool              `json:"pinned"`
		ProjectIDs        []string          `json:"projectIds"`
		ProjectPaths      []string          `json:"projectPaths"`
		Tags              []string          `json:"tags"`
		SourceTopicID     string            `json:"sourceTopicId"`
		SourceMessageID   string            `json:"sourceMessageId"`
		PreferredAgentIDs []string          `json:"preferredAgentIds"`
		AgentEfforts      map[string]string `json:"agentEfforts"`
	}
	if err := decodeJSON(r, &body); err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}

	leadID := ""
	if body.LeadAgentID != nil {
		leadID = strings.TrimSpace(*body.LeadAgentID)
	}
	if body.EndlessMode && leadID == "" {
		writeErr(w, http.StatusBadRequest, errors.New("开启无穷模式必须先指定统筹成员"))
		return
	}

	pids := append([]string{}, body.ProjectIDs...)
	for _, rawPath := range body.ProjectPaths {
		if strings.TrimSpace(rawPath) == "" {
			continue
		}
		p, err := s.store.EnsureProject(r.Context(), "", rawPath)
		if err != nil {
			writeErr(w, http.StatusBadRequest, err)
			return
		}
		pids = append(pids, p.ID)
	}

	titleSource := store.TitleSourceAuto
	if strings.TrimSpace(body.Title) != "" {
		titleSource = store.TitleSourceManual
	}
	endlessGoal := strings.TrimSpace(strings.ReplaceAll(body.EndlessGoal, "\r\n", "\n"))
	endlessGoalSource := ""
	if endlessGoal != "" {
		endlessGoalSource = store.EndlessGoalSourceManual
	}
	created, err := s.store.CreateTopic(r.Context(), store.Topic{
		Title:             body.Title,
		TitleSource:       titleSource,
		Status:            store.TopicIdle,
		StatusNote:        "",
		LeadAgentID:       leadID,
		EndlessMode:       body.EndlessMode,
		EndlessGoal:       endlessGoal,
		EndlessGoalSource: endlessGoalSource,
		Pinned:            body.Pinned,
		Tags:              body.Tags,
		SourceTopicID:     strings.TrimSpace(body.SourceTopicID),
		SourceMessageID:   strings.TrimSpace(body.SourceMessageID),
		PreferredAgentIDs: body.PreferredAgentIDs,
		AgentEfforts:      body.AgentEfforts,
	}, pids)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err)
		return
	}
	writeJSON(w, http.StatusCreated, created)
}

func (s *Server) handleGetTopic(w http.ResponseWriter, r *http.Request) {
	tp, err := s.store.GetTopic(r.Context(), r.PathValue("id"))
	if errors.Is(err, store.ErrNotFound) {
		writeErr(w, http.StatusNotFound, err)
		return
	}
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err)
		return
	}
	activeAgents := s.engine.ActiveAgents(tp.ID)
	tp.ActiveAgentIDs = activeAgents
	writeJSON(w, http.StatusOK, map[string]any{
		"topic":             tp,
		"activeAgents":      activeAgents,
		"activeAgentStates": s.engine.ActiveAgentStates(tp.ID),
	})
}

func (s *Server) handleUpdateTopic(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	existing, err := s.store.GetTopic(r.Context(), id)
	if errors.Is(err, store.ErrNotFound) {
		writeErr(w, http.StatusNotFound, err)
		return
	}
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err)
		return
	}

	wasEndless := existing.EndlessMode
	var body struct {
		Title             *string            `json:"title"`
		Status            *store.TopicStatus `json:"status"`
		StatusNote        *string            `json:"statusNote"`
		LeadAgentID       *string            `json:"leadAgentId"`
		EndlessMode       *bool              `json:"endlessMode"`
		EndlessGoal       *string            `json:"endlessGoal"`
		PreferredAgentIDs []string           `json:"preferredAgentIds"`
		AgentEfforts      map[string]string  `json:"agentEfforts"`
		Tags              *[]string          `json:"tags"`
		Pinned            *bool              `json:"pinned"`
		Archived          *bool              `json:"archived"`
	}
	if err := decodeJSON(r, &body); err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	if body.Title != nil {
		existing.Title = strings.TrimSpace(*body.Title)
		if existing.Title != "" {
			existing.TitleSource = store.TitleSourceManual
		} else {
			existing.TitleSource = store.TitleSourceAuto
		}
	}
	if body.Status != nil {
		existing.Status = *body.Status
	}
	if body.StatusNote != nil {
		existing.StatusNote = strings.TrimSpace(*body.StatusNote)
	}
	if body.LeadAgentID != nil {
		existing.LeadAgentID = strings.TrimSpace(*body.LeadAgentID)
		if existing.LeadAgentID == "" && existing.EndlessMode {
			existing.EndlessMode = false
			existing.EndlessRounds = 0
		}
	}
	if body.EndlessMode != nil {
		if *body.EndlessMode {
			if strings.TrimSpace(existing.LeadAgentID) == "" {
				writeErr(w, http.StatusBadRequest, errors.New("开启无穷模式必须先指定统筹成员"))
				return
			}
			existing.EndlessMode = true
		} else {
			existing.EndlessMode = false
			existing.EndlessRounds = 0
		}
	}
	if body.EndlessGoal != nil {
		nextGoal := strings.TrimSpace(strings.ReplaceAll(*body.EndlessGoal, "\r\n", "\n"))
		existing.EndlessGoal = nextGoal
		if nextGoal != "" {
			existing.EndlessGoalSource = store.EndlessGoalSourceManual
		} else {
			existing.EndlessGoalSource = ""
		}
	}
	if body.PreferredAgentIDs != nil {
		existing.PreferredAgentIDs = body.PreferredAgentIDs
	}
	if body.AgentEfforts != nil {
		existing.AgentEfforts = body.AgentEfforts
	}
	if body.Pinned != nil {
		existing.Pinned = *body.Pinned
	}

	if body.Archived != nil && *body.Archived && !existing.Archived {
		if body.Title != nil || body.LeadAgentID != nil || body.PreferredAgentIDs != nil || body.AgentEfforts != nil {
			if _, err := s.store.UpdateTopic(r.Context(), existing); err != nil {
				writeErr(w, http.StatusInternalServerError, err)
				return
			}
		}
		updated, err := s.engine.ArchiveTopic(r.Context(), id)
		if err != nil {
			writeErr(w, http.StatusInternalServerError, err)
			return
		}
		writeJSON(w, http.StatusOK, updated)
		return
	}
	if body.Archived != nil && !*body.Archived {
		existing.Archived = false
		existing.ArchivedAt = nil
	}

	updated, err := s.store.UpdateTopic(r.Context(), existing)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err)
		return
	}
	if body.Tags != nil {
		updated, err = s.store.SetTopicTags(r.Context(), updated.ID, *body.Tags)
		if err != nil {
			writeErr(w, http.StatusInternalServerError, err)
			return
		}
	}
	ev := engine.SSEEvent{Type: "topic_updated", Data: updated}
	s.engine.Broker().Publish(updated.ID, ev)
	s.engine.Broker().Publish(engine.GlobalTopicKey, ev)

	if !wasEndless && updated.EndlessMode {
		if _, sErr := s.engine.StartEndlessTopic(context.Background(), updated.ID); sErr == nil {
			if refreshed, gErr := s.store.GetTopic(r.Context(), updated.ID); gErr == nil {
				updated = refreshed
			}
		}
	} else if wasEndless && !updated.EndlessMode {
		s.engine.OnEndlessDisabled(updated.ID)
		if refreshed, gErr := s.store.GetTopic(r.Context(), updated.ID); gErr == nil {
			updated = refreshed
		}
	}

	writeJSON(w, http.StatusOK, updated)
}

func (s *Server) handleReorderTopics(w http.ResponseWriter, r *http.Request) {
	var body struct {
		TopicIDs []string `json:"topicIds"`
	}
	if err := decodeJSON(r, &body); err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	topics, err := s.store.ReorderTopics(r.Context(), body.TopicIDs)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err)
		return
	}
	payload := map[string]any{"topics": topics}
	s.engine.Broker().Publish(engine.GlobalTopicKey, engine.SSEEvent{
		Type: "topics_reordered",
		Data: payload,
	})
	writeJSON(w, http.StatusOK, payload)
}

func (s *Server) handleSetTopicProjects(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	var body struct {
		ProjectIDs   []string `json:"projectIds"`
		ProjectPaths []string `json:"projectPaths"`
	}
	if err := decodeJSON(r, &body); err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	pids := append([]string{}, body.ProjectIDs...)
	for _, rawPath := range body.ProjectPaths {
		if strings.TrimSpace(rawPath) == "" {
			continue
		}
		p, err := s.store.EnsureProject(r.Context(), "", rawPath)
		if err != nil {
			writeErr(w, http.StatusBadRequest, err)
			return
		}
		pids = append(pids, p.ID)
	}
	updated, err := s.store.SetTopicProjects(r.Context(), id, pids)
	if errors.Is(err, store.ErrNotFound) {
		writeErr(w, http.StatusNotFound, err)
		return
	}
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err)
		return
	}
	ev := engine.SSEEvent{Type: "topic_updated", Data: updated}
	s.engine.Broker().Publish(updated.ID, ev)
	s.engine.Broker().Publish(engine.GlobalTopicKey, ev)
	writeJSON(w, http.StatusOK, updated)
}

func (s *Server) handleDeleteTopic(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	s.engine.Cancel(id, "")
	err := s.store.DeleteTopic(r.Context(), id)
	if errors.Is(err, store.ErrNotFound) {
		writeErr(w, http.StatusNotFound, err)
		return
	}
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err)
		return
	}
	if s.engine != nil {
		s.engine.CleanupTopicDirs(id)
		ev := engine.SSEEvent{Type: "topic_deleted", Data: map[string]string{"topicId": id}}
		s.engine.Broker().Publish(id, ev)
		s.engine.Broker().Publish(engine.GlobalTopicKey, ev)
	}
	w.WriteHeader(http.StatusNoContent)
}

// --- Messages, Decisions & SSE ---

func truncateRunes(s string, max int) string {
	if max <= 0 || len(s) <= max {
		return s
	}
	runes := []rune(s)
	if len(runes) <= max {
		return s
	}
	return string(runes[:max]) + "…"
}

func compactMessagesForMobile(msgs []store.Message) []store.Message {
	out := make([]store.Message, 0, len(msgs))
	for _, m := range msgs {
		if m.Channel == store.ChannelDM {
			continue
		}
		cp := m
		if len(cp.Thinking) > 1200 {
			cp.Thinking = truncateRunes(cp.Thinking, 1200)
		}
		if len(cp.ToolEvents) > 0 {
			evs := make([]store.ToolEvent, len(cp.ToolEvents))
			for i, ev := range cp.ToolEvents {
				ev.Input = truncateRunes(ev.Input, 400)
				ev.Output = truncateRunes(ev.Output, 400)
				ev.Images = nil
				evs[i] = ev
			}
			cp.ToolEvents = evs
		}
		out = append(out, cp)
	}
	return out
}

func (s *Server) handleListMessages(w http.ResponseWriter, r *http.Request) {
	topicID := r.PathValue("id")
	if _, err := s.store.GetTopic(r.Context(), topicID); errors.Is(err, store.ErrNotFound) {
		writeErr(w, http.StatusNotFound, err)
		return
	}
	q := r.URL.Query()
	var afterSeq, beforeSeq int64
	var limit int
	if raw := q.Get("afterSeq"); raw != "" {
		afterSeq, _ = strconv.ParseInt(raw, 10, 64)
	}
	if raw := q.Get("beforeSeq"); raw != "" {
		beforeSeq, _ = strconv.ParseInt(raw, 10, 64)
	}
	if raw := q.Get("limit"); raw != "" {
		limit, _ = strconv.Atoi(raw)
	}
	compact := q.Get("compact") == "1" || q.Get("compact") == "true"

	msgs, err := s.store.ListMessages(r.Context(), topicID, afterSeq)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err)
		return
	}
	s.engine.HydrateStreamingMessages(topicID, msgs)
	if compact {
		msgs = compactMessagesForMobile(msgs)
	}
	if beforeSeq > 0 {
		filtered := make([]store.Message, 0, len(msgs))
		for _, m := range msgs {
			if m.Seq < beforeSeq {
				filtered = append(filtered, m)
			}
		}
		msgs = filtered
	}
	hasMore := false
	if limit > 0 && len(msgs) > limit {
		hasMore = true
		msgs = msgs[len(msgs)-limit:]
	}
	var oldestSeq int64
	if len(msgs) > 0 {
		oldestSeq = msgs[0].Seq
	}
	queueSnap, _ := s.engine.GetTopicQueue(r.Context(), topicID)
	resp := map[string]any{
		"messages":          msgs,
		"activeAgents":      s.engine.ActiveAgents(topicID),
		"activeAgentStates": s.engine.ActiveAgentStates(topicID),
		"queue":             queueSnap,
	}
	if limit > 0 || beforeSeq > 0 || compact {
		resp["hasMore"] = hasMore
		resp["oldestSeq"] = oldestSeq
	}
	writeJSON(w, http.StatusOK, resp)
}

func (s *Server) handlePostMessage(w http.ResponseWriter, r *http.Request) {
	topicID := r.PathValue("id")
	var body struct {
		SenderName    string              `json:"senderName"`
		Content       string              `json:"content"`
		AttachmentIDs []string            `json:"attachmentIds"`
		Delivery      engine.DeliveryMode `json:"delivery"`
	}
	if err := decodeJSON(r, &body); err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	var attachments []store.Attachment
	if len(body.AttachmentIDs) > 0 {
		if _, err := s.store.GetTopic(r.Context(), topicID); err != nil {
			if errors.Is(err, store.ErrNotFound) {
				writeErr(w, http.StatusNotFound, err)
				return
			}
			writeErr(w, http.StatusInternalServerError, err)
			return
		}
		var aErr error
		attachments, aErr = s.resolveAndCommitAttachments(topicID, body.AttachmentIDs)
		if aErr != nil {
			writeErr(w, http.StatusBadRequest, aErr)
			return
		}
	}
	res, err := s.engine.PostUserMessage(r.Context(), engine.PostInput{
		TopicID:     topicID,
		SenderName:  body.SenderName,
		Content:     body.Content,
		Attachments: attachments,
		Delivery:    body.Delivery,
	})
	if errors.Is(err, store.ErrNotFound) {
		writeErr(w, http.StatusNotFound, err)
		return
	}
	if errors.Is(err, engine.ErrQueueFull) {
		writeErr(w, http.StatusTooManyRequests, err)
		return
	}
	if err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	writeJSON(w, http.StatusCreated, res)
}

func (s *Server) handleSendPeerDM(w http.ResponseWriter, r *http.Request) {
	topicID := r.PathValue("id")
	var body struct {
		FromTopicID string `json:"fromTopicId"`
		FromAgentID string `json:"fromAgentId"`
		ToAgentID   string `json:"toAgentId"`
		Content     string `json:"content"`
	}
	if err := decodeJSON(r, &body); err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	res, err := s.engine.SendPeerDM(r.Context(), engine.PeerDMInput{
		TopicID:     topicID,
		FromTopicID: body.FromTopicID,
		FromAgentID: body.FromAgentID,
		ToAgentID:   body.ToAgentID,
		Content:     body.Content,
	})
	if errors.Is(err, store.ErrNotFound) {
		writeErr(w, http.StatusNotFound, err)
		return
	}
	if errors.Is(err, engine.ErrQueueFull) || errors.Is(err, engine.ErrDMQuotaReached) {
		writeErr(w, http.StatusTooManyRequests, err)
		return
	}
	if err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	writeJSON(w, http.StatusCreated, res)
}

func (s *Server) handleListPeerTopics(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	parseBool := func(v string) bool {
		v = strings.ToLower(strings.TrimSpace(v))
		return v == "1" || v == "true" || v == "yes"
	}
	limit := 20
	if raw := strings.TrimSpace(q.Get("limit")); raw != "" {
		if n, err := strconv.Atoi(raw); err == nil && n > 0 {
			limit = n
		}
	}
	topics, err := s.engine.ListPeerTopics(r.Context(), engine.ListPeerTopicsOptions{
		CurrentTopicID:  strings.TrimSpace(q.Get("currentTopicId")),
		OnlyActive:      parseBool(q.Get("active")),
		OnlySameProject: parseBool(q.Get("sameProject")),
		IncludeCurrent:  parseBool(q.Get("includeCurrent")),
		Limit:           limit,
	})
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"topics": topics})
}

func (s *Server) handlePeekPeerTopic(w http.ResponseWriter, r *http.Request) {
	topicID := r.PathValue("id")
	q := r.URL.Query()
	limit := 8
	if raw := strings.TrimSpace(q.Get("limit")); raw != "" {
		if n, err := strconv.Atoi(raw); err == nil && n > 0 {
			limit = n
		}
	}
	peek, err := s.engine.PeekTopic(
		r.Context(),
		topicID,
		strings.TrimSpace(q.Get("viewerAgentId")),
		strings.TrimSpace(q.Get("viewerTopicId")),
		limit,
	)
	if errors.Is(err, store.ErrNotFound) {
		writeErr(w, http.StatusNotFound, err)
		return
	}
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err)
		return
	}
	writeJSON(w, http.StatusOK, peek)
}

func (s *Server) handlePingHuman(w http.ResponseWriter, r *http.Request) {
	topicID := r.PathValue("id")
	var body struct {
		FromAgentID string `json:"fromAgentId"`
		Reason      string `json:"reason"`
	}
	if err := decodeJSON(r, &body); err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	res, err := s.engine.PingHuman(r.Context(), engine.PingHumanInput{
		TopicID:     topicID,
		FromAgentID: body.FromAgentID,
		Reason:      body.Reason,
	})
	if errors.Is(err, store.ErrNotFound) {
		writeErr(w, http.StatusNotFound, err)
		return
	}
	if err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	writeJSON(w, http.StatusOK, res)
}

func (s *Server) handleQueueHandoff(w http.ResponseWriter, r *http.Request) {
	topicID := r.PathValue("id")
	var body struct {
		FromAgentID string   `json:"fromAgentId"`
		Target      string   `json:"target"`
		Targets     []string `json:"targets"`
		Goal        string   `json:"goal"`
		Effort      string   `json:"effort"`
		ThenNotify  string   `json:"thenNotify"`
		Title       string   `json:"title"`
		Parallel    bool     `json:"parallel"`
	}
	if err := decodeJSON(r, &body); err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	targets := append([]string(nil), body.Targets...)
	if strings.TrimSpace(body.Target) != "" {
		targets = append(targets, body.Target)
	}
	res, err := s.engine.QueueHandoff(r.Context(), engine.QueueHandoffInput{
		TopicID:     topicID,
		FromAgentID: body.FromAgentID,
		Targets:     targets,
		Goal:        body.Goal,
		Effort:      body.Effort,
		ThenNotify:  body.ThenNotify,
		Title:       body.Title,
		Parallel:    body.Parallel,
	})
	if errors.Is(err, store.ErrNotFound) {
		writeErr(w, http.StatusNotFound, err)
		return
	}
	if err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	writeJSON(w, http.StatusOK, res)
}

func (s *Server) handleSetTopicTitle(w http.ResponseWriter, r *http.Request) {
	topicID := r.PathValue("id")
	var body struct {
		Title       string `json:"title"`
		FromAgentID string `json:"fromAgentId"`
	}
	if err := decodeJSON(r, &body); err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	updated, applied, err := s.engine.SetTopicTitle(r.Context(), topicID, body.FromAgentID, body.Title)
	if errors.Is(err, store.ErrNotFound) {
		writeErr(w, http.StatusNotFound, err)
		return
	}
	if err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"topic":   updated,
		"applied": applied,
	})
}

func (s *Server) handleSetTopicEndlessGoal(w http.ResponseWriter, r *http.Request) {
	topicID := r.PathValue("id")
	var body struct {
		Goal        string `json:"goal"`
		FromAgentID string `json:"fromAgentId"`
	}
	if err := decodeJSON(r, &body); err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	updated, applied, err := s.engine.SetTopicEndlessGoal(r.Context(), topicID, body.FromAgentID, body.Goal)
	if errors.Is(err, store.ErrNotFound) {
		writeErr(w, http.StatusNotFound, err)
		return
	}
	if err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"topic":   updated,
		"applied": applied,
	})
}

func (s *Server) handleMarkTopicRead(w http.ResponseWriter, r *http.Request) {
	topicID := r.PathValue("id")
	var body struct {
		UpToSeq int64 `json:"upToSeq"`
	}
	_ = decodeJSON(r, &body)
	updated, err := s.engine.MarkTopicRead(r.Context(), topicID, body.UpToSeq)
	if errors.Is(err, store.ErrNotFound) {
		writeErr(w, http.StatusNotFound, err)
		return
	}
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err)
		return
	}
	writeJSON(w, http.StatusOK, updated)
}

func (s *Server) handleMarkTopicUnread(w http.ResponseWriter, r *http.Request) {
	topicID := r.PathValue("id")
	updated, err := s.engine.MarkTopicUnread(r.Context(), topicID)
	if errors.Is(err, store.ErrNotFound) {
		writeErr(w, http.StatusNotFound, err)
		return
	}
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err)
		return
	}
	writeJSON(w, http.StatusOK, updated)
}

func (s *Server) handleDismissNeedsReply(w http.ResponseWriter, r *http.Request) {
	topicID := r.PathValue("id")
	updated, err := s.engine.DismissNeedsReply(r.Context(), topicID)
	if errors.Is(err, store.ErrNotFound) {
		writeErr(w, http.StatusNotFound, err)
		return
	}
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err)
		return
	}
	writeJSON(w, http.StatusOK, updated)
}

func (s *Server) handleResolveDecision(w http.ResponseWriter, r *http.Request) {
	topicID := r.PathValue("id")
	msgID := r.PathValue("msgId")
	var body struct {
		Option     string `json:"option"`
		ResolvedBy string `json:"resolvedBy"`
	}
	if err := decodeJSON(r, &body); err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	msg, err := s.engine.ResolveDecision(r.Context(), topicID, msgID, body.Option, body.ResolvedBy)
	if errors.Is(err, store.ErrNotFound) {
		writeErr(w, http.StatusNotFound, err)
		return
	}
	if err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	writeJSON(w, http.StatusOK, msg)
}

func (s *Server) handlePreviewRouting(w http.ResponseWriter, r *http.Request) {
	topicID := r.PathValue("id")
	var body struct {
		Content string `json:"content"`
	}
	if err := decodeJSON(r, &body); err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	dec, err := s.engine.PreviewRouting(r.Context(), topicID, body.Content)
	if errors.Is(err, store.ErrNotFound) {
		writeErr(w, http.StatusNotFound, err)
		return
	}
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err)
		return
	}
	writeJSON(w, http.StatusOK, dec)
}

func (s *Server) handleCancel(w http.ResponseWriter, r *http.Request) {
	topicID := r.PathValue("id")
	var body struct {
		AgentID   string `json:"agentId"`
		KeepQueue bool   `json:"keepQueue"`
	}
	_ = decodeJSON(r, &body)
	if body.KeepQueue {
		s.engine.CancelRunningKeepQueue(topicID, body.AgentID)
	} else {
		s.engine.Cancel(topicID, body.AgentID)
	}
	queueSnap, _ := s.engine.GetTopicQueue(r.Context(), topicID)
	writeJSON(w, http.StatusOK, map[string]any{"canceled": true, "queue": queueSnap})
}

func (s *Server) handleTopicEvents(w http.ResponseWriter, r *http.Request) {
	topicID := r.PathValue("id")
	if clientID := strings.TrimSpace(r.URL.Query().Get("clientId")); clientID != "" && s.fsWatcher != nil {
		release := s.fsWatcher.TrackConnection(clientID)
		defer release()
	}
	s.streamSSE(w, r, topicID, fmt.Sprintf(`{"topicId":%q}`, topicID))
}

func (s *Server) handleSetTopicFSWatch(w http.ResponseWriter, r *http.Request) {
	topicID := r.PathValue("id")
	var body struct {
		ClientID string   `json:"clientId"`
		Paths    []string `json:"paths"`
	}
	if err := decodeJSON(r, &body); err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	clientID := strings.TrimSpace(body.ClientID)
	if clientID == "" {
		writeErr(w, http.StatusBadRequest, errors.New("clientId is required"))
		return
	}
	var trees map[string]treeListing
	if s.fsWatcher != nil {
		trees = s.fsWatcher.SetClientWatches(clientID, topicID, body.Paths)
	} else {
		trees = map[string]treeListing{}
	}
	writeJSON(w, http.StatusOK, map[string]any{"trees": trees})
}

func (s *Server) handleGlobalEvents(w http.ResponseWriter, r *http.Request) {
	s.ensureCommonsWatcher()
	s.streamSSE(w, r, engine.GlobalTopicKey, `{"scope":"global"}`)
}

func (s *Server) streamSSE(w http.ResponseWriter, r *http.Request, subKey, readyPayload string) {
	flusher, ok := w.(http.Flusher)
	if !ok {
		writeErr(w, http.StatusInternalServerError, errors.New("streaming unsupported"))
		return
	}

	w.Header().Set("Content-Type", "text/event-stream")
	w.Header().Set("Cache-Control", "no-cache")
	w.Header().Set("Connection", "keep-alive")
	w.Header().Set("X-Accel-Buffering", "no")

	ch, unsub := s.engine.Broker().Subscribe(subKey)
	defer unsub()

	fmt.Fprintf(w, "retry: 200\nevent: ready\ndata: %s\n\n", readyPayload)
	flusher.Flush()

	heartbeat := time.NewTicker(25 * time.Second)
	defer heartbeat.Stop()

	for {
		select {
		case <-r.Context().Done():
			return
		case <-s.sseStopCh:
			fmt.Fprint(w, "event: server_handover\ndata: {}\n\n")
			flusher.Flush()
			return
		case <-heartbeat.C:
			fmt.Fprint(w, ": ping\n\n")
			flusher.Flush()
		case ev := <-ch:
			if ev.Type == "storage_scan_updated" && !localStorageRequest(r) {
				continue
			}
			payload, err := json.Marshal(ev.Data)
			if err != nil {
				continue
			}
			fmt.Fprintf(w, "event: %s\ndata: %s\n\n", ev.Type, payload)
			flusher.Flush()
		}
	}
}

func (s *Server) handleLocalHandover(w http.ResponseWriter, r *http.Request) {
	if !isLoopbackRequest(r) {
		writeErr(w, http.StatusForbidden, errors.New("local handover endpoint only accepts direct loopback requests"))
		return
	}
	s.handoverMu.RLock()
	fn := s.handoverFn
	s.handoverMu.RUnlock()
	if fn == nil {
		writeErr(w, http.StatusNotImplemented, errors.New("hot handover is not enabled on this instance"))
		return
	}
	var req HandoverRequest
	if r.Body != nil {
		_ = decodeJSON(r, &req)
	}
	res, err := fn(r.Context(), req)
	if err != nil {
		writeErr(w, http.StatusConflict, err)
		return
	}
	w.Header().Set("Connection", "close")
	writeJSON(w, http.StatusOK, res)
}

func (s *Server) handleLocalPlannedRestart(w http.ResponseWriter, r *http.Request) {
	if !isLoopbackRequest(r) {
		writeErr(w, http.StatusForbidden, errors.New("local planned-restart endpoint only accepts direct loopback requests"))
		return
	}
	var req PlannedRestartRequest
	if r.Body != nil {
		_ = decodeJSON(r, &req)
	}
	s.handoverMu.RLock()
	fn := s.plannedRestartFn
	s.handoverMu.RUnlock()
	if fn != nil {
		res, err := fn(r.Context(), req)
		if err != nil {
			writeErr(w, http.StatusInternalServerError, err)
			return
		}
		w.Header().Set("Connection", "close")
		writeJSON(w, http.StatusOK, res)
		return
	}
	if s.engine == nil {
		writeErr(w, http.StatusNotImplemented, errors.New("engine is not available"))
		return
	}
	manifest, err := s.engine.PreparePlannedRestart(r.Context(), req.Reason)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err)
		return
	}
	if req.CancelActive {
		s.engine.CancelAllForPlannedRestart(req.Reason)
		waitCtx, cancel := context.WithTimeout(r.Context(), 2*time.Second)
		_ = s.engine.WaitContext(waitCtx)
		cancel()
	}
	topicSeen := make(map[string]struct{}, len(manifest.Turns))
	topicIDs := make([]string, 0, len(manifest.Turns))
	for _, t := range manifest.Turns {
		if _, ok := topicSeen[t.TopicID]; !ok {
			topicSeen[t.TopicID] = struct{}{}
			topicIDs = append(topicIDs, t.TopicID)
		}
	}
	w.Header().Set("Connection", "close")
	writeJSON(w, http.StatusOK, PlannedRestartResult{
		Status:        "prepared",
		Reason:        manifest.Reason,
		CapturedTurns: len(manifest.Turns),
		TopicIDs:      topicIDs,
	})
}

// --- Filesystem directory browser ---

func (s *Server) handleListDirs(w http.ResponseWriter, r *http.Request) {
	target := strings.TrimSpace(r.URL.Query().Get("path"))
	if target == "" {
		home, err := os.UserHomeDir()
		if err != nil {
			target = "/"
		} else {
			target = home
		}
	}
	clean := filepath.Clean(target)
	entries, err := os.ReadDir(clean)
	if err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	type dirItem struct {
		Name string `json:"name"`
		Path string `json:"path"`
	}
	dirs := []dirItem{}
	for _, entry := range entries {
		if !entry.IsDir() || strings.HasPrefix(entry.Name(), ".") {
			continue
		}
		dirs = append(dirs, dirItem{
			Name: entry.Name(),
			Path: filepath.Join(clean, entry.Name()),
		})
	}
	parent := filepath.Dir(clean)
	if parent == clean {
		parent = ""
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"path":   clean,
		"parent": parent,
		"dirs":   dirs,
	})
}

var (
	errFolderPickerCanceled    = errors.New("folder picker canceled")
	errFolderPickerUnsupported = errors.New("native folder picker unsupported")
)

var ignoredTreeEntries = map[string]bool{
	".git":         true,
	"node_modules": true,
	".next":        true,
	".DS_Store":    true,
	"__pycache__":  true,
	".venv":        true,
	"dist":         true,
}

func (s *Server) handleListTree(w http.ResponseWriter, r *http.Request) {
	target := strings.TrimSpace(r.URL.Query().Get("path"))
	if target == "" {
		writeErr(w, http.StatusBadRequest, errors.New("path is required"))
		return
	}
	includeHidden := r.URL.Query().Get("hidden") == "1" || r.URL.Query().Get("hidden") == "true"
	listing, err := readTreeListing(target, includeHidden)
	if err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	writeJSON(w, http.StatusOK, listing)
}

func (s *Server) handlePickFolder(w http.ResponseWriter, r *http.Request) {
	picker := s.pickDirFn
	if picker == nil {
		picker = pickLocalFolderOS
	}
	picked, err := picker(r.Context())
	if err != nil {
		switch {
		case errors.Is(err, errFolderPickerCanceled):
			writeJSON(w, http.StatusOK, map[string]any{"canceled": true})
			return
		case errors.Is(err, errFolderPickerUnsupported):
			writeJSON(w, http.StatusOK, map[string]any{"unsupported": true})
			return
		default:
			writeErr(w, http.StatusInternalServerError, err)
			return
		}
	}
	clean := filepath.Clean(picked)
	writeJSON(w, http.StatusOK, map[string]any{
		"path": clean,
		"name": filepath.Base(clean),
	})
}

func pickLocalFolderOS(ctx context.Context) (string, error) {
	switch goruntime.GOOS {
	case "darwin":
		cmd := exec.CommandContext(
			ctx,
			"osascript",
			"-e",
			`POSIX path of (choose folder with prompt "选择本地文件夹")`,
		)
		out, err := cmd.CombinedOutput()
		if err != nil {
			msg := strings.TrimSpace(string(out))
			if strings.Contains(msg, "-128") || strings.Contains(strings.ToLower(msg), "user canceled") {
				return "", errFolderPickerCanceled
			}
			return "", fmt.Errorf("open Finder folder picker: %s", msg)
		}
		picked := strings.TrimSpace(string(out))
		if picked == "" {
			return "", errFolderPickerCanceled
		}
		return filepath.Clean(picked), nil

	case "windows":
		return pickLocalFolderWindows(ctx)

	case "linux":
		if path, err := exec.LookPath("zenity"); err == nil {
			out, err := exec.CommandContext(ctx, path, "--file-selection", "--directory", "--title=选择本地文件夹").Output()
			if err != nil {
				var exitErr *exec.ExitError
				if errors.As(err, &exitErr) && exitErr.ExitCode() == 1 {
					return "", errFolderPickerCanceled
				}
				return "", fmt.Errorf("open zenity folder picker: %w", err)
			}
			picked := strings.TrimSpace(string(out))
			if picked == "" {
				return "", errFolderPickerCanceled
			}
			return filepath.Clean(picked), nil
		}
		if path, err := exec.LookPath("kdialog"); err == nil {
			out, err := exec.CommandContext(ctx, path, "--getexistingdirectory").Output()
			if err != nil {
				var exitErr *exec.ExitError
				if errors.As(err, &exitErr) && exitErr.ExitCode() == 1 {
					return "", errFolderPickerCanceled
				}
				return "", fmt.Errorf("open kdialog folder picker: %w", err)
			}
			picked := strings.TrimSpace(string(out))
			if picked == "" {
				return "", errFolderPickerCanceled
			}
			return filepath.Clean(picked), nil
		}
		return "", errFolderPickerUnsupported

	default:
		return "", errFolderPickerUnsupported
	}
}

// --- Static UI ---

func (s *Server) staticUIHandler() http.Handler {
	sub, err := fs.Sub(embeddedWeb, "webdist")
	if err != nil {
		return http.NotFoundHandler()
	}
	return newStaticUIHandler(sub)
}

func newStaticUIHandler(sub fs.FS) http.Handler {
	fileServer := http.FileServer(http.FS(sub))

	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if strings.HasPrefix(r.URL.Path, "/api/") {
			writeErr(w, http.StatusNotFound, errors.New("api route not found"))
			return
		}
		if _, err := fs.Stat(sub, "index.html"); err != nil {
			w.Header().Set("Content-Type", "text/plain; charset=utf-8")
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write([]byte("Clowder-L API is running. Run Vite dev server in web/ or `make build` to embed UI.\n"))
			return
		}
		reqPath := staticAssetPath(r.URL.Path)
		if _, err := fs.Stat(sub, reqPath); err != nil {
			r.URL.Path = "/"
		}
		fileServer.ServeHTTP(w, r)
	})
}

// staticAssetPath normalizes a URL path into an io/fs-compatible POSIX relative path.
// Must use path.Clean (not filepath.Clean) so Windows does not convert '/' to '\' and
// break fs.Stat lookups against embed.FS.
func staticAssetPath(urlPath string) string {
	clean := strings.TrimPrefix(path.Clean("/"+urlPath), "/")
	if clean == "" || clean == "." {
		return "index.html"
	}
	return clean
}

// --- Helpers ---

func decodeJSON(r *http.Request, dst any) error {
	defer r.Body.Close()
	dec := json.NewDecoder(http.MaxBytesReader(nil, r.Body, 4<<20))
	return dec.Decode(dst)
}

func writeJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(v)
}

func writeErr(w http.ResponseWriter, status int, err error) {
	writeJSON(w, status, map[string]string{"error": err.Error()})
}

func splitHostOnly(hostport string) string {
	h := strings.TrimSpace(hostport)
	if h == "" {
		return ""
	}
	if parsedHost, _, err := net.SplitHostPort(h); err == nil {
		h = parsedHost
	}
	h = strings.TrimPrefix(strings.TrimSuffix(h, "]"), "[")
	return strings.ToLower(strings.TrimSpace(h))
}

func isAllowedLocalHost(hostport string) bool {
	h := splitHostOnly(hostport)
	if h == "" {
		return true
	}
	if h == "localhost" || h == "wails.localhost" || strings.HasSuffix(h, ".localhost") {
		return true
	}
	// IP literals (127.0.0.1, ::1, LAN/Tailscale IPs) do not resolve via DNS and are immune to DNS rebinding.
	return net.ParseIP(h) != nil
}

func isAllowedRequestOrigin(origin, reqHost string) bool {
	u, err := url.Parse(strings.TrimSpace(origin))
	if err != nil || u.Host == "" {
		return false
	}
	scheme := strings.ToLower(u.Scheme)
	if scheme != "http" && scheme != "https" && scheme != "wails" {
		return false
	}
	// Allow same-origin requests (e.g. LAN, Tailscale, or user-configured reverse proxy).
	if strings.EqualFold(strings.TrimSpace(u.Host), strings.TrimSpace(reqHost)) {
		return true
	}
	// Allow local loopback & Wails desktop origins across local dev ports (e.g. Vite :5173 -> :3030).
	h := splitHostOnly(u.Host)
	if h == "localhost" || h == "wails.localhost" || strings.HasSuffix(h, ".localhost") {
		return true
	}
	if ip := net.ParseIP(h); ip != nil && ip.IsLoopback() {
		return true
	}
	return false
}

func corsMiddleware(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		// External webhook ingress and browser extension WebSocket enforce their own auth / origin checks.
		p := r.URL.Path
		if strings.HasPrefix(p, "/api/v1/ingest/") || p == "/api/v1/browser/ws" {
			next.ServeHTTP(w, r)
			return
		}

		// Block DNS rebinding attempts against direct loopback connections with foreign domain Host headers.
		if isLoopbackRequest(r) && !isAllowedLocalHost(r.Host) {
			writeErr(w, http.StatusForbidden, fmt.Errorf("forbidden host %q", r.Host))
			return
		}

		origin := strings.TrimSpace(r.Header.Get("Origin"))
		if origin != "" {
			if !isAllowedRequestOrigin(origin, r.Host) {
				writeErr(w, http.StatusForbidden, errors.New("forbidden cross-origin request"))
				return
			}
			w.Header().Set("Access-Control-Allow-Origin", origin)
			w.Header().Set("Vary", "Origin")
			w.Header().Set("Access-Control-Allow-Methods", "GET, POST, PUT, PATCH, DELETE, OPTIONS")
			w.Header().Set("Access-Control-Allow-Headers", "Content-Type")
		}
		if r.Method == http.MethodOptions {
			w.WriteHeader(http.StatusNoContent)
			return
		}
		next.ServeHTTP(w, r)
	})
}
