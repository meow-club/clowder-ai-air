package server

import (
	"context"
	"embed"
	"errors"
	"fmt"
	"log"
	"net/http"
	"os/exec"
	"path/filepath"
	goruntime "runtime"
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
	"github.com/meow-club/clowder-ai-air/internal/term"
	"github.com/meow-club/clowder-ai-air/internal/usage"
	"github.com/meow-club/clowder-ai-air/internal/websearch"
)

//go:embed all:webdist
var embeddedWeb embed.FS

type Server struct {
	storage              *storage.Manager
	store                *store.Store
	engine               *engine.Engine
	runners              *runtime.Registry
	library              *library.Manager
	mcpRouterMu          sync.Mutex
	mcpRouter            *mcprouter.Service
	companion            *companion.Manager
	accounts             *accounts.Manager
	plugins              *plugins.Manager
	browser              *browser.Relay
	desktopBrowserToken  string
	webSearch            *websearch.Service
	terms                *term.Manager
	memoryMu             sync.RWMutex
	memoryPaused         bool
	memory               *memory.Service
	memoryDir            string
	memoryExtractTimeout time.Duration
	memoryDreamTimeout   time.Duration
	relay                *relay.Manager
	friends              *friends.Manager
	reservedPortsMu      sync.RWMutex
	reservedPorts        []int
	browserURL           string
	browserBin           string
	quotas               *usage.QuotaService
	scheduler            *scheduler.Scheduler
	autoArchiver         *autoArchiveLoop
	cliUpdateLoop        *cliUpdateLoop
	mux                  *http.ServeMux
	fsWatcher            *fsWatcher
	version              string
	buildDate            string

	commonsMu           sync.Mutex
	suggestMu           sync.Mutex
	suggestTasks        map[string]*suggestTask
	suggestClosed       bool
	auto                autoGroups
	commonsPathOverride string
	commonsWatcher      *commonsWatcher

	pickDirFn            func(ctx context.Context) (string, error)
	pickFilesFn          func(ctx context.Context) ([]string, error)
	readClipboardPathsFn func(ctx context.Context) ([]string, error)

	openExtensionsFn     func(opts browser.OpenOptions) (browser.OpenResult, error)
	detectBrowsersFn     func() []browser.BrowserInfo
	revealDirFn          func(dir string) error
	removeBrowserDirFn   func(dir string) error
	revealFileFn         func(path string) error
	openFileFn           func(path string) error
	openURLFn            func(rawURL string) error
	workDownloadsFn      func() (string, error)
	workSnapshotRenameFn func(oldPath, newPath string) error

	detectedBrowsersMu    sync.Mutex
	detectedBrowsersCache []browser.BrowserInfo
	detectedBrowsersAt    time.Time

	harnessesMu         sync.Mutex
	harnessesCache      []runtime.DetectedHarness
	harnessesInFlight   chan struct{}
	detectHarnessesFn   func(context.Context) []runtime.DetectedHarness
	autoProvisionMu     sync.Mutex
	loginMgr            *runtime.LoginManager
	authFailureMu       sync.RWMutex
	runtimeAuthFailures map[agentAuthFailureKey]string

	draining           atomic.Bool
	lifeMu             sync.Mutex
	lifeCtx            context.Context
	lifeCancel         context.CancelFunc
	lifeClosed         bool
	bgWG               sync.WaitGroup
	sseStopOnce        sync.Once
	sseStopCh          chan struct{}
	handoverMu         sync.RWMutex
	handoverFn         func(ctx context.Context, req HandoverRequest) (HandoverResult, error)
	plannedRestartFn   func(ctx context.Context, req PlannedRestartRequest) (PlannedRestartResult, error)
	deferRestartFn     func(ctx context.Context, req DeferRestartRequest) (DeferRestartResult, error)
	coldRestartFn      func(ctx context.Context, reason string) error
	restartInFlight    atomic.Bool
	idleRestartPending atomic.Bool
	startedAt          time.Time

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

	ingestLimiter *ingestRateLimiter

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

// DeferRestartRequest arms an automatic idle-triggered restart (used on platforms without
// live TCP socket handover, such as Windows) via POST /api/v1/local/defer-restart.
type DeferRestartRequest struct {
	TargetVersion  string `json:"targetVersion,omitempty"`
	CLIBinPath     string `json:"cliBinPath,omitempty"`
	BackupBinPath  string `json:"backupBinPath,omitempty"`
	DesktopPath    string `json:"desktopPath,omitempty"`
	RestartDesktop bool   `json:"restartDesktop,omitempty"`
	Reason         string `json:"reason,omitempty"`
}

// DeferRestartResult reports whether the running server or desktop host armed an automatic
// idle-triggered restart watcher.
type DeferRestartResult struct {
	Armed         bool     `json:"armed"`
	Mode          string   `json:"mode,omitempty"` // "desktop" | "server"
	TargetVersion string   `json:"targetVersion,omitempty"`
	WorkingTopics []string `json:"workingTopics,omitempty"`
}

func New(st *store.Store, eng *engine.Engine, runners *runtime.Registry) *Server {
	lifeCtx, lifeCancel := context.WithCancel(context.Background())
	s := &Server{
		store:                st,
		engine:               eng,
		runners:              runners,
		browser:              browser.NewRelay(),
		webSearch:            websearch.NewService(),
		terms:                term.NewManager(),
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
		removeBrowserDirFn:   browser.Remove,
		revealFileFn:         opener.RevealPath,
		openFileFn:           opener.OpenFile,
		openURLFn:            openExternalURLOS,
		workDownloadsFn:      defaultWorkDownloadsDir,
		lifeCtx:              lifeCtx,
		lifeCancel:           lifeCancel,
		sseStopCh:            make(chan struct{}),
		ingestLimiter:        newIngestRateLimiter(defaultIngestRateLimit, defaultIngestRateWindow),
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
		if s.maybeAutoProvisionForAdapter(s.lifeCtxOrBg(), adapter) > 0 {
			s.publishAgentsChanged(s.lifeCtxOrBg(), nil)
		}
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
	if eng != nil {
		eng.SetPublicTurnCompletedObserver(s.publicCompleted)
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

// SetReservedPorts records local TCP ports owned by this server instance
// (e.g., the main HTTP listener port) and propagates them to subsystems such
// as the Cat Friends LAN thin listener so they cannot bind conflicting ports.
func (s *Server) SetReservedPorts(ports ...int) {
	seen := make(map[int]struct{}, len(ports))
	clean := make([]int, 0, len(ports))
	for _, p := range ports {
		if p <= 0 || p > 65535 {
			continue
		}
		if _, dup := seen[p]; dup {
			continue
		}
		seen[p] = struct{}{}
		clean = append(clean, p)
	}
	s.reservedPortsMu.Lock()
	s.reservedPorts = clean
	fm := s.friends
	s.reservedPortsMu.Unlock()
	if fm != nil {
		fm.SetReservedPorts(clean...)
	}
}

// AttachDefaultServices wires the standard single-node subsystems (library, companion,
// accounts vault, remote E2EE relay, and cat-friends manager) anchored at absData so
// localserver does not duplicate server-side subsystem composition.
func (s *Server) AttachDefaultServices(ctx context.Context, absData, ver string, startedAt time.Time) {
	s.handoverMu.Lock()
	s.startedAt = startedAt
	s.handoverMu.Unlock()
	if err := s.initDesktopBrowser(absData); err != nil {
		log.Printf("init desktop browser: %v", err)
	}
	s.SetFeedbackDataPath(absData)
	libMgr := library.NewManager(library.DefaultDirForDB(absData))
	s.SetLibraryManager(libMgr)

	compMgr := companion.NewManager(companion.DefaultDirForDB(absData), s.store, s.engine, s.runners)
	compMgr.SetRuntimeInfo(ver, startedAt)
	s.SetCompanionManager(compMgr)
	_, _ = compMgr.EnsureReady(ctx)

	s.SetAccountsManager(accounts.NewManager(accounts.DefaultVaultPathForDB(absData)))
	if relayMgr, rerr := relay.NewManager(relay.DefaultConfigPathForDB(absData), s.Handler(), ver); rerr != nil {
		log.Printf("warn: init relay manager: %v", rerr)
	} else {
		s.SetRelayManager(relayMgr)
		if friendsMgr, ferr := friends.NewManager(friends.DefaultConfigPathForDB(absData), relayMgr, s.store.ListAgents); ferr != nil {
			log.Printf("warn: init friends manager: %v", ferr)
		} else {
			s.SetFriendsManager(friendsMgr)
		}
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

// SetDeferRestartHandler registers the callback invoked by POST /api/v1/local/defer-restart.
func (s *Server) SetDeferRestartHandler(fn func(ctx context.Context, req DeferRestartRequest) (DeferRestartResult, error)) {
	s.handoverMu.Lock()
	s.deferRestartFn = fn
	s.handoverMu.Unlock()
}

// SetColdRestartHandler registers the callback invoked by POST /api/v1/system/restart
// on platforms or modes without live TCP socket handover.
func (s *Server) SetColdRestartHandler(fn func(ctx context.Context, reason string) error) {
	s.handoverMu.Lock()
	s.coldRestartFn = fn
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
	if s.terms != nil {
		s.terms.Close()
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
	if s.accounts != nil {
		s.accounts.Close()
	}
	s.StopStreams()
	if s.browser != nil {
		s.browser.Close()
	}
	if s.terms != nil {
		s.terms.Close()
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
		if relay.IsRemoteTunnel(r.Context()) && !relay.IsAllowedRemoteRequest(r.Method, r.URL.EscapedPath()) {
			writeErr(w, http.StatusForbidden, errors.New("endpoint blocked over remote tunnel"))
			return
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
