package memory

import (
	"context"
	"errors"
	"os"
	"strings"
	"sync"
	"time"
)

// Status is the management status snapshot.
type Status struct {
	Installed   bool             `json:"installed"`
	Config      Config           `json:"config"`
	Providers   []ProviderOption `json:"providers"`
	Revocations []RevocationView `json:"revocations"`
	MCP         MCPInfo          `json:"mcp"`
}

// MCPInfo describes the stdio MCP command registered into the library.
type MCPInfo struct {
	Command string   `json:"command"`
	Args    []string `json:"args"`
}

// Option customizes a Service.
type Option func(*Service)

func WithProviderPool(p ProviderPool) Option {
	return func(s *Service) { s.pool = p }
}

func WithEvents(ch <-chan Event) Option {
	return func(s *Service) { s.events = ch }
}

func WithTopicResolver(fn TopicResolver) Option {
	return func(s *Service) { s.resolver = fn }
}

func WithInstalledChecker(fn func() bool) Option {
	return func(s *Service) { s.installedFn = fn }
}

func WithNow(fn func() time.Time) Option {
	return func(s *Service) { s.nowFn = fn }
}

func WithLazyOpen() Option {
	return func(s *Service) { s.lazy = true }
}

// WithDeferredAuto prevents NewService / lazy open from starting the background
// automation worker until ResumeAuto (or an explicit SetConfig) is called.
// Used by the host Server so a booting hot-handover successor does not touch
// memory.db background jobs until handover ack completes.
func WithDeferredAuto() Option {
	return func(s *Service) { s.autoDeferred = true }
}

// Service owns the independent memory database, configuration and single worker.
type Service struct {
	mu           sync.Mutex
	dir          string
	st           *Store
	openErr      error
	closed       bool
	tempDir      string
	cfg          Config
	pool         ProviderPool
	events       <-chan Event
	resolver     TopicResolver
	installedFn  func() bool
	nowFn        func() time.Time
	idleMinutes  int
	lazy         bool
	autoDeferred bool
	autoPaused   bool

	workerCancel  context.CancelFunc
	workerDone    chan struct{}
	workerRunning bool
}

// NewService opens (or lazily prepares) memory.db under dir. If opening fails,
// the returned Service still carries the error for endpoints while keeping the
// host conversation path unaffected.
func NewService(dir string, opts ...Option) (*Service, error) {
	s := &Service{dir: strings.TrimSpace(dir), cfg: DefaultConfig(), idleMinutes: 30}
	for _, opt := range opts {
		if opt != nil {
			opt(s)
		}
	}
	s.mu.Lock()
	var err error
	if !s.lazy {
		err = s.ensureOpenLocked()
	}
	s.mu.Unlock()
	return s, err
}

// ResumeAuto opens memory.db if needed and starts the worker when automation
// was persisted as enabled.
func (s *Service) ResumeAuto(ctx context.Context) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.autoDeferred = false
	s.autoPaused = false
	if err := s.ensureOpenLocked(); err != nil {
		return err
	}
	if s.cfg.Enabled && !s.workerRunning {
		s.startWorkerLocked(s.st)
	}
	return nil
}

// PauseAuto stops the background automation worker without closing memory.db
// (used when draining during hot handover so only the successor runs jobs).
func (s *Service) PauseAuto() {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.autoPaused = true
	s.stopWorkerLocked()
}

func (s *Service) SetProviderPool(p ProviderPool) {
	s.mu.Lock()
	s.pool = p
	s.mu.Unlock()
}

func (s *Service) SetEvents(ch <-chan Event) {
	s.mu.Lock()
	s.events = ch
	s.mu.Unlock()
}

func (s *Service) SetTopicResolver(fn TopicResolver) {
	s.mu.Lock()
	s.resolver = fn
	s.mu.Unlock()
}

func (s *Service) SetInstalledChecker(fn func() bool) {
	s.mu.Lock()
	s.installedFn = fn
	s.mu.Unlock()
}

func (s *Service) SetIdleMinutes(minutes int) {
	s.mu.Lock()
	s.idleMinutes = minutes
	s.mu.Unlock()
}

func (s *Service) Dir() string {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.dir
}

func (s *Service) ensureOpenLocked() error {
	if s.closed {
		return errors.New("memory service closed")
	}
	if s.st != nil {
		return nil
	}
	if s.openErr != nil {
		return s.openErr
	}
	if strings.TrimSpace(s.dir) == "" {
		dir, err := os.MkdirTemp("", "clowder-memory-*")
		if err != nil {
			s.openErr = err
			return err
		}
		s.tempDir = dir
		s.dir = dir
	}
	st, err := openStore(s.dir)
	if err != nil {
		s.openErr = err
		return err
	}
	if s.nowFn != nil {
		st.now = s.nowFn
	}
	cfg, err := st.config(context.Background())
	if err != nil {
		_ = st.Close()
		s.openErr = err
		return err
	}
	s.st = st
	s.cfg = cfg
	if cfg.Enabled && !s.autoDeferred && !s.autoPaused && !s.workerRunning {
		s.startWorkerLocked(st)
	}
	return nil
}

func (s *Service) ensureOpen() (*Store, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if err := s.ensureOpenLocked(); err != nil {
		return nil, err
	}
	return s.st, nil
}

func (s *Service) startWorkerLocked(st *Store) {
	if s.workerRunning || st == nil {
		return
	}
	s.drainEventsLocked()
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	s.workerCancel = cancel
	s.workerDone = done
	s.workerRunning = true
	pool := s.pool
	events := s.events
	resolver := s.resolver
	idleMinutes := s.idleMinutes
	go s.runWorker(ctx, done, st, events, pool, resolver, idleMinutes)
}

func (s *Service) drainEventsLocked() {
	for {
		select {
		case <-s.events:
			continue
		default:
			return
		}
	}
}

func (s *Service) stopWorkerLocked() {
	if !s.workerRunning {
		return
	}
	cancel := s.workerCancel
	done := s.workerDone
	s.workerCancel = nil
	s.workerDone = nil
	s.workerRunning = false
	if cancel != nil {
		cancel()
	}
	if done != nil {
		<-done
	}
	s.drainEventsLocked()
}

// WorkerRunning reports whether the single background worker goroutine is active.
func (s *Service) WorkerRunning() bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.workerRunning
}

func (s *Service) Status(ctx context.Context) (Status, error) {
	st, err := s.ensureOpen()
	if err != nil {
		return Status{}, err
	}
	s.mu.Lock()
	cfg := s.cfg
	pool := s.pool
	installedFn := s.installedFn
	s.mu.Unlock()

	status := Status{
		Installed:   true,
		Config:      cfg,
		Providers:   []ProviderOption{},
		Revocations: []RevocationView{},
		MCP: MCPInfo{
			Command: "clowder",
			Args:    []string{"mcp", "memory"},
		},
	}
	if installedFn != nil {
		status.Installed = installedFn()
	}
	if pool != nil {
		if list := pool.ProviderBindings(); list != nil {
			status.Providers = list
		}
	}
	if revs, err := st.Revocations(ctx); err == nil && revs != nil {
		status.Revocations = revs
	} else if err != nil {
		return status, err
	}
	return status, nil
}

func (s *Service) GetConfig(ctx context.Context) (Config, error) {
	if _, err := s.ensureOpen(); err != nil {
		return DefaultConfig(), err
	}
	s.mu.Lock()
	cfg := s.cfg
	s.mu.Unlock()
	return cfg, nil
}

func (s *Service) SetConfig(ctx context.Context, c Config) (Config, error) {
	if err := validateConfig(c); err != nil {
		return Config{}, err
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if err := s.ensureOpenLocked(); err != nil {
		return Config{}, err
	}
	if err := s.st.setConfig(ctx, c); err != nil {
		return Config{}, err
	}
	s.cfg = c
	s.autoDeferred = false
	if c.Enabled {
		if !s.autoPaused && !s.workerRunning {
			s.startWorkerLocked(s.st)
		}
	} else {
		s.stopWorkerLocked()
	}
	return c, nil
}

func (s *Service) Save(ctx context.Context, a Actor, in Input) (Memory, error) {
	st, err := s.ensureOpen()
	if err != nil {
		return Memory{}, err
	}
	return st.Save(ctx, a, in)
}

func (s *Service) Forget(ctx context.Context, a Actor, id string) error {
	st, err := s.ensureOpen()
	if err != nil {
		return err
	}
	return st.Forget(ctx, a, id)
}

func (s *Service) Search(ctx context.Context, a Actor, q Query) ([]Memory, error) {
	st, err := s.ensureOpen()
	if err != nil {
		return nil, err
	}
	return st.Search(ctx, a, q)
}

func (s *Service) ListItems(ctx context.Context, q string) ([]ItemView, error) {
	st, err := s.ensureOpen()
	if err != nil {
		return nil, err
	}
	return st.ListAll(ctx, q)
}

func (s *Service) UpdateItem(ctx context.Context, id, text, kind string) error {
	st, err := s.ensureOpen()
	if err != nil {
		return err
	}
	return st.UpdateItem(ctx, id, text, kind)
}

func (s *Service) DeleteItem(ctx context.Context, id string) error {
	st, err := s.ensureOpen()
	if err != nil {
		return err
	}
	return st.DeleteItem(ctx, id)
}

func (s *Service) ListDreams(ctx context.Context) ([]DreamRunView, error) {
	st, err := s.ensureOpen()
	if err != nil {
		return nil, err
	}
	return st.listDreams(ctx)
}

func (s *Service) RollbackDream(ctx context.Context, id string) error {
	st, err := s.ensureOpen()
	if err != nil {
		return err
	}
	return st.rollbackDream(ctx, id)
}

func (s *Service) SetAccess(ctx context.Context, projectID, agentID string, revoked bool) error {
	st, err := s.ensureOpen()
	if err != nil {
		return err
	}
	return st.Revoke(ctx, projectID, agentID, revoked)
}

func (s *Service) Revoked(ctx context.Context, a Actor) (bool, error) {
	st, err := s.ensureOpen()
	if err != nil {
		return false, err
	}
	a, err = normalizeActor(a)
	if err != nil {
		return false, err
	}
	return st.Revoked(ctx, a)
}

func (s *Service) TriggerIdleDream(ctx context.Context) error {
	st, err := s.ensureOpen()
	if err != nil {
		return err
	}
	s.mu.Lock()
	idleMinutes := s.idleMinutes
	s.mu.Unlock()
	return s.scheduleIdle(ctx, st, idleMinutes)
}

// Close cancels the worker, waits for it, and closes memory.db.
func (s *Service) Close() error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed {
		return nil
	}
	s.closed = true
	s.stopWorkerLocked()
	var err error
	if s.st != nil {
		err = s.st.Close()
		s.st = nil
	}
	if s.tempDir != "" {
		_ = os.RemoveAll(s.tempDir)
		s.tempDir = ""
	}
	return err
}
