package runtime

import (
	"context"
	"sync"
	"time"
)

const startupCancelGrace = 600 * time.Millisecond

// startupCancelWindow covers the startup phase (handshake + initial prompt
// write) before an adapter's steady-state cancel watcher exists. A child that
// stops reading stdin can fill the pipe and block a synchronous write while
// holding the transport write lock; this guard snapshots descendants, runs an
// optional bounded polite cancel, then force-kills the process tree.
type startupCancelWindow struct {
	done chan struct{}
	once sync.Once
}

func (w *startupCancelWindow) close() {
	if w == nil {
		return
	}
	w.once.Do(func() { close(w.done) })
}

type startupCancelTransport interface {
	SnapshotTree()
	Close()
	Kill()
}

func armStartupCancelProtection(ctx context.Context, conn startupCancelTransport, procCancel context.CancelFunc, polite func()) *startupCancelWindow {
	w := &startupCancelWindow{done: make(chan struct{})}
	go func() {
		select {
		case <-ctx.Done():
			conn.SnapshotTree()
			if polite != nil {
				go func() {
					select {
					case <-w.done:
						return
					default:
					}
					polite()
				}()
			}
			timer := time.NewTimer(startupCancelGrace)
			select {
			case <-w.done:
				timer.Stop()
				return
			case <-timer.C:
			}
			conn.Kill()
			if procCancel != nil {
				procCancel()
			}
			conn.Close()
		case <-w.done:
		}
	}()
	return w
}
