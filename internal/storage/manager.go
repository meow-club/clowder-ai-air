package storage

import (
	"context"
	"path/filepath"
	"slices"
	"sync"

	"github.com/meow-club/clowder-ai-air/internal/procutil"
)

type Manager struct {
	mu               sync.Mutex
	scan             func(context.Context, func(Snapshot)) (Snapshot, error)
	notify           func(Snapshot)
	last, current    Snapshot
	cancel           context.CancelFunc
	closed, cleaning bool
	wg               sync.WaitGroup
}

func New(scan func(context.Context, func(Snapshot)) (Snapshot, error), notify func(Snapshot)) *Manager {
	return &Manager{scan: scan, notify: notify, current: Snapshot{Status: "idle"}}
}

func (m *Manager) Snapshot() Snapshot {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.current
}

func (m *Manager) StartScan() Snapshot {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.cancel != nil || m.closed || m.cleaning {
		return m.current
	}
	ctx, cancel := context.WithCancel(context.Background())
	m.cancel = cancel
	m.current = Snapshot{Status: "scanning"}
	m.wg.Add(1)
	go func() {
		defer m.wg.Done()
		defer cancel()
		result, err := m.scan(ctx, func(p Snapshot) {
			m.mu.Lock()
			m.current = p
			m.mu.Unlock()
			m.notify(p)
		})
		m.mu.Lock()
		switch {
		case ctx.Err() != nil:
			result = m.last
			result.Status = "canceled"
		case err != nil:
			result = m.last
			result.Status = "error"
			result.Error = err.Error()
		default:
			m.last = result
		}
		m.current = result
		m.cancel = nil
		m.mu.Unlock()
		m.notify(result)
	}()
	return m.current
}

func (m *Manager) CancelScan() {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.cancel != nil {
		m.cancel()
	}
}

func (m *Manager) Close() {
	m.mu.Lock()
	m.closed = true
	m.mu.Unlock()
	m.CancelScan()
	m.wg.Wait()
}

func (m *Manager) Reveal(p string, fn func(string) error) error {
	for _, e := range m.Snapshot().Entries {
		if procutil.SamePath(p, e.Path) && unchanged(e) {
			return fn(e.Path)
		}
	}
	return ErrUnsafe
}

func (m *Manager) Clean(ctx context.Context, s Sources, t Target) (int64, error) {
	m.mu.Lock()
	if t.TargetID == "" || m.cancel != nil || m.closed || m.cleaning {
		m.mu.Unlock()
		return 0, ErrUnsafe
	}
	for i, e := range m.last.Entries {
		if e.CleanTargetID != t.TargetID || e.CleanKind != t.Kind || e.ProjectID != t.ProjectID {
			continue
		}
		m.cleaning = true
		v := m.last
		m.mu.Unlock()
		if err := s.clean(ctx, e); err != nil {
			m.mu.Lock()
			m.cleaning = false
			m.mu.Unlock()
			return 0, err
		}
		v.Entries = slices.Delete(slices.Clone(v.Entries), i, i+1)
		v.Bytes -= e.Bytes
		v.CleanBytes -= e.Bytes
		v.Volumes = slices.Clone(v.Volumes)
		if vol, err := volume(filepath.Dir(e.Path)); err == nil {
			for i, old := range v.Volumes {
				if old.Name == vol.Name {
					v.Volumes[i] = vol
				}
			}
		}
		v.Files -= e.Files
		v.Dirs -= e.Dirs
		m.mu.Lock()
		m.cleaning = false
		m.last = v
		m.current = v
		m.mu.Unlock()
		m.notify(v)
		return e.Bytes, nil
	}
	m.mu.Unlock()
	return 0, ErrUnsafe
}
