package memory

import (
	"context"
	"database/sql"
	"strings"
	"sync"
	"time"
)

type Status struct {
	Config Config `json:"config"`
}
type Option func(*Service)

func WithCompleter(c Completer) Option           { return func(s *Service) { s.comp = c } }
func WithNotifier(set func(chan<- Event)) Option { return func(s *Service) { s.notify = set } }
func WithNow(fn func() time.Time) Option         { return func(s *Service) { s.nowFn = fn } }

type Service struct {
	*Store
	mu       sync.Mutex
	openErr  error
	closed   bool
	closeErr error
	cfg      Config
	comp     Completer
	notify   func(chan<- Event)
	nowFn    func() time.Time
	cancel   context.CancelFunc
	done     chan struct{}
}

func NewService(dir string, opts ...Option) (*Service, error) {
	s := &Service{cfg: DefaultConfig(), nowFn: time.Now}
	for _, opt := range opts {
		if opt != nil {
			opt(s)
		}
	}
	if s.nowFn == nil {
		s.nowFn = time.Now
	}
	st, err := openStore(strings.TrimSpace(dir))
	if err != nil {
		s.openErr = err
		return s, err
	}
	st.now = s.nowFn
	s.Store = st
	cfg, err := st.config(context.Background())
	if err != nil {
		_ = st.Close()
		s.Store, s.openErr = nil, err
		return s, err
	}
	s.cfg = cfg
	if cfg.Enabled || cfg.DreamEnabled {
		s.startWorkerLocked()
	}
	return s, nil
}
func (s *Service) startWorkerLocked() {
	if s.cancel != nil || s.Store == nil {
		return
	}
	ctx, cancel := context.WithCancel(context.Background())
	s.cancel, s.done = cancel, make(chan struct{})
	var events chan Event
	if s.notify != nil && s.cfg.Enabled && s.cfg.AgentID != "" {
		events = make(chan Event, 64)
		s.notify(events)
	}
	go s.runWorker(ctx, s.done, s.Store, events, s.comp, s.nowFn)
}
func (s *Service) stopWorkerLocked() {
	if s.cancel == nil {
		return
	}
	// Senders may still hold the old channel. Detach it without closing.
	if s.notify != nil {
		s.notify(nil)
	}
	cancel, done := s.cancel, s.done
	s.cancel, s.done = nil, nil
	cancel()
	<-done
}
func (s *Service) WorkerRunning() bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.cancel != nil
}
func (s *Service) Status(context.Context) (Status, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.Store == nil {
		return Status{}, s.openErr
	}
	if s.closed {
		return Status{}, s.closedErrorLocked()
	}
	return Status{Config: s.cfg}, nil
}
func (s *Service) SetConfig(ctx context.Context, c Config) (Config, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.Store == nil {
		return Config{}, s.openErr
	}
	if s.closed {
		return Config{}, s.closedErrorLocked()
	}
	cfg, err := s.Store.setConfig(ctx, c)
	if err != nil {
		return Config{}, err
	}
	if cfg.Enabled != s.cfg.Enabled || cfg.AgentID != s.cfg.AgentID || (!cfg.Enabled && !cfg.DreamEnabled) {
		s.stopWorkerLocked()
	}
	s.cfg = cfg
	if cfg.Enabled || cfg.DreamEnabled {
		s.startWorkerLocked()
	}
	return cfg, nil
}
func (s *Service) dreamScope(ctx context.Context, cfg Config, comp Completer, scope, owner, reason string) (DreamRunView, error) {
	items, err := s.loadScopeMemories(ctx, scope, owner, 128)
	if err != nil {
		return DreamRunView{}, err
	}
	hints, err := dreamWith(ctx, comp, cfg.AgentID, items)
	if err != nil {
		return DreamRunView{}, err
	}
	edits := consolidate(items, hints)
	var run DreamRunView
	err = s.write(ctx, func(tx *sql.Tx) error {
		run, err = s.dreamTx(ctx, tx, scope, owner, reason, edits)
		return err
	})
	return run, err
}

// Dream immediately consolidates memories using the configured agent and returns actual runs.
func (s *Service) Dream(ctx context.Context) ([]DreamRunView, error) {
	if s.Store == nil {
		return nil, s.openErr
	}
	s.mu.Lock()
	cfg, comp := s.cfg, s.comp
	s.mu.Unlock()
	if cfg.AgentID == "" {
		return nil, ErrAgentRequired
	}
	groups, err := s.scopeGroups(ctx)
	if err != nil {
		return nil, err
	}
	runs := []DreamRunView{}
	for _, g := range groups {
		if g.Count < 2 {
			continue
		}
		run, err := s.dreamScope(ctx, cfg, comp, g.Scope, g.Owner, "manual")
		if err != nil {
			return runs, err
		}
		runs = append(runs, run)
	}
	if len(runs) == 0 {
		var run DreamRunView
		if err := s.write(ctx, func(tx *sql.Tx) error {
			run, err = s.recordDream(ctx, tx, ScopeGlobal, "", "manual", "无需整理", nil)
			return err
		}); err != nil {
			return nil, err
		}
		runs = append(runs, run)
	}
	return runs, nil
}
func (s *Service) Close() error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed {
		return s.closeErr
	}
	s.closed = true
	s.stopWorkerLocked()
	if s.Store == nil {
		return nil
	}
	s.closeErr = s.Store.Close()
	return s.closeErr
}
func (s *Service) closedErrorLocked() error {
	if s.closeErr != nil {
		return s.closeErr
	}
	return sql.ErrConnDone
}
