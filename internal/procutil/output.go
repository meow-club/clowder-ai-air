package procutil

import "sync"

// LimitedBuffer is a reusable bounded writer. It stores at most limit bytes,
// records that the limit was exceeded, and always reports the full input as
// consumed after overflow so callers can keep draining pipes without buffering
// unbounded data.
type LimitedBuffer struct {
	mu         sync.Mutex
	buf        []byte
	limit      int
	overflow   bool
	onOverflow func()
}

func NewLimitedBuffer(limit int, onOverflow func()) *LimitedBuffer {
	if limit < 0 {
		limit = 0
	}
	return &LimitedBuffer{
		limit:      limit,
		onOverflow: onOverflow,
	}
}

func (b *LimitedBuffer) appendBounded(p []byte) {
	if len(p) == 0 {
		return
	}
	need := len(b.buf) + len(p)
	if cap(b.buf) < need {
		newCap := cap(b.buf) * 2
		if newCap < 1024 {
			newCap = 1024
		}
		if newCap < need {
			newCap = need
		}
		if newCap > b.limit {
			newCap = b.limit
		}
		nb := make([]byte, len(b.buf), newCap)
		copy(nb, b.buf)
		b.buf = nb
	}
	b.buf = append(b.buf, p...)
}

func (b *LimitedBuffer) Write(p []byte) (int, error) {
	if len(p) == 0 {
		return 0, nil
	}

	b.mu.Lock()
	if b.overflow {
		b.mu.Unlock()
		return len(p), nil
	}

	remaining := b.limit - len(b.buf)
	overflowed := false
	switch {
	case remaining <= 0:
		b.overflow = true
		overflowed = true
	case len(p) > remaining:
		b.appendBounded(p[:remaining])
		b.overflow = true
		overflowed = true
	default:
		b.appendBounded(p)
	}

	callback := b.onOverflow
	b.mu.Unlock()

	if overflowed && callback != nil {
		callback()
	}
	return len(p), nil
}

func (b *LimitedBuffer) Bytes() []byte {
	b.mu.Lock()
	defer b.mu.Unlock()
	out := make([]byte, len(b.buf))
	copy(out, b.buf)
	return out
}

func (b *LimitedBuffer) Overflowed() bool {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.overflow
}
