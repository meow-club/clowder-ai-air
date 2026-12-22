package memory

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"sync"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/i18n"
)

type Status struct {
	Config Config `json:"config"`
}
type Option func(*Service)

func WithCompleter(c Completer) Option           { return func(s *Service) { s.comp = c } }
func WithNotifier(set func(chan<- Event)) Option { return func(s *Service) { s.notify = set } }
func WithNow(fn func() time.Time) Option         { return func(s *Service) { s.nowFn = fn } }
func WithExtractTimeout(d time.Duration) Option  { return func(s *Service) { s.extractTimeout = d } }
func WithDreamTimeout(d time.Duration) Option    { return func(s *Service) { s.dreamTimeout = d } }

// WithLocale supplies the active UI/prompt locale used by automatic extraction.
func WithLocale(fn func(context.Context) i18n.Locale) Option {
	return func(s *Service) { s.localeFn = fn }
}
func withTickInterval(d time.Duration) Option { return func(s *Service) { s.tickInterval = d } }

type Service struct {
	*Store
	mu             sync.Mutex
	openErr        error
	closed         bool
	closeErr       error
	cfg            Config
	comp           Completer
	notify         func(chan<- Event)
	nowFn          func() time.Time
	tickInterval   time.Duration
	extractTimeout time.Duration
	dreamTimeout   time.Duration
	localeFn       func(context.Context) i18n.Locale
	cancel         context.CancelFunc
	done           chan struct{}
}

func NewService(dir string, opts ...Option) (*Service, error) {
	s := &Service{
		cfg:            DefaultConfig(),
		nowFn:          time.Now,
		tickInterval:   defaultWorkerTickInterval,
		extractTimeout: DefaultExtractTimeout,
		dreamTimeout:   DefaultDreamTimeout,
		localeFn:       func(context.Context) i18n.Locale { return i18n.LocaleZhCN },
	}
	for _, opt := range opts {
		if opt != nil {
			opt(s)
		}
	}
	if s.nowFn == nil {
		s.nowFn = time.Now
	}
	if s.tickInterval <= 0 {
		s.tickInterval = defaultWorkerTickInterval
	}
	if s.extractTimeout <= 0 {
		s.extractTimeout = DefaultExtractTimeout
	}
	if s.dreamTimeout <= 0 {
		s.dreamTimeout = DefaultDreamTimeout
	}
	if s.localeFn == nil {
		s.localeFn = func(context.Context) i18n.Locale { return i18n.LocaleZhCN }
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
func (s *Service) resolvedLocale(ctx context.Context) i18n.Locale {
	if s.localeFn == nil {
		return i18n.LocaleZhCN
	}
	if loc := s.localeFn(ctx); loc != "" {
		return loc
	}
	return i18n.LocaleZhCN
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
	go s.runWorker(ctx, s.done, s.Store, events, s.comp, s.nowFn, s.tickInterval)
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

func withBudget(ctx context.Context, budget time.Duration) (context.Context, context.CancelFunc) {
	if budget <= 0 {
		return ctx, func() {}
	}
	return context.WithTimeout(ctx, budget)
}

func classifyDreamError(parentCtx, dreamCtx context.Context, err error) error {
	if err == nil {
		return nil
	}
	if parentCtx != nil && errors.Is(parentCtx.Err(), context.Canceled) {
		return fmt.Errorf("memory dream canceled: %w", context.Canceled)
	}
	if (dreamCtx != nil && errors.Is(dreamCtx.Err(), context.DeadlineExceeded)) || errors.Is(err, context.DeadlineExceeded) {
		return fmt.Errorf("%w: %w", ErrDreamTimeout, context.DeadlineExceeded)
	}
	if errors.Is(err, context.Canceled) {
		return fmt.Errorf("memory dream canceled: %w", context.Canceled)
	}
	return err
}

// TranslateItem returns an ephemeral Simplified Chinese translation for an active memory item.
// It never writes to SQLite and blocks forgotten or archived items before calling the model.
func (s *Service) TranslateItem(ctx context.Context, id string) (TranslationView, error) {
	return s.translateItem(ctx, id, nil)
}

// TranslateVisibleItem applies the same visibility boundary as ListVisibleItems before calling the model.
func (s *Service) TranslateVisibleItem(ctx context.Context, id string, actor Actor) (TranslationView, error) {
	return s.translateItem(ctx, id, &actor)
}

func (s *Service) translateItem(ctx context.Context, id string, actor *Actor) (TranslationView, error) {
	id = strings.TrimSpace(id)
	if id == "" {
		return TranslationView{}, ErrInvalid
	}
	if s.Store == nil {
		return TranslationView{}, s.openErr
	}
	s.mu.Lock()
	cfg, comp, timeout := s.cfg, s.comp, s.extractTimeout
	s.mu.Unlock()

	query := "SELECT payload FROM memories WHERE id=?"
	args := []any{id}
	if actor != nil {
		a, err := normalizeActor(*actor)
		if err != nil {
			return TranslationView{}, err
		}
		cond, visArgs := visibleCond(a, Query{})
		query = "SELECT m.payload FROM memories m WHERE m.id=? AND " + cond
		args = append(args, visArgs...)
	}
	var raw string
	err := s.db.QueryRowContext(ctx, query, args...).Scan(&raw)
	if errors.Is(err, sql.ErrNoRows) {
		return TranslationView{}, ErrNotFound
	}
	if err != nil {
		return TranslationView{}, err
	}
	var m Memory
	if err := json.Unmarshal([]byte(raw), &m); err != nil {
		return TranslationView{}, fmt.Errorf("decode memory %s: %w", id, err)
	}
	hydrate(&m)
	if m.Archived != "" {
		return TranslationView{}, ErrNotFound
	}
	var fenced int
	if err := s.db.QueryRowContext(ctx, "SELECT count(*) FROM memories WHERE scope=? AND owner=? AND archived='forgotten' AND (text=? OR fingerprint=?)", m.Scope, m.Owner, m.Text, fingerprint(m.Text)).Scan(&fenced); err != nil {
		return TranslationView{}, err
	}
	if fenced > 0 {
		return TranslationView{}, ErrNotFound
	}
	if cfg.AgentID == "" {
		return TranslationView{}, ErrAgentRequired
	}
	trCtx, cancel := withBudget(ctx, timeout)
	defer cancel()
	text, err := translateWith(trCtx, comp, cfg.AgentID, m.Text)
	if err != nil {
		if ctx != nil && errors.Is(ctx.Err(), context.Canceled) {
			return TranslationView{}, fmt.Errorf("memory translate canceled: %w", context.Canceled)
		}
		if errors.Is(trCtx.Err(), context.DeadlineExceeded) || errors.Is(err, context.DeadlineExceeded) {
			return TranslationView{}, fmt.Errorf("memory translate timed out: %w", context.DeadlineExceeded)
		}
		return TranslationView{}, err
	}
	return TranslationView{ID: m.ID, Text: text}, nil
}

// Dream immediately consolidates memories using the configured agent and returns actual runs.
func (s *Service) Dream(ctx context.Context) ([]DreamRunView, error) {
	if s.Store == nil {
		return nil, s.openErr
	}
	s.mu.Lock()
	cfg, comp, timeout := s.cfg, s.comp, s.dreamTimeout
	s.mu.Unlock()
	if cfg.AgentID == "" {
		return nil, ErrAgentRequired
	}
	dreamCtx, cancel := withBudget(ctx, timeout)
	defer cancel()
	groups, err := s.scopeGroups(dreamCtx)
	if err != nil {
		return nil, classifyDreamError(ctx, dreamCtx, err)
	}
	runs := []DreamRunView{}
	for _, g := range groups {
		if g.Count < 2 {
			continue
		}
		if err := dreamCtx.Err(); err != nil {
			return runs, classifyDreamError(ctx, dreamCtx, err)
		}
		run, err := s.dreamScope(dreamCtx, cfg, comp, g.Scope, g.Owner, "manual")
		if err != nil {
			return runs, classifyDreamError(ctx, dreamCtx, err)
		}
		runs = append(runs, run)
	}
	if len(runs) == 0 {
		var run DreamRunView
		if err := s.write(dreamCtx, func(tx *sql.Tx) error {
			run, err = s.recordDream(dreamCtx, tx, ScopeGlobal, "", "manual", "无需整理", nil)
			return err
		}); err != nil {
			return nil, classifyDreamError(ctx, dreamCtx, err)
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
