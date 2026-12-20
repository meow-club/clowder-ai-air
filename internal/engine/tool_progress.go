package engine

import (
	"strings"
	"sync"
	"time"
	"unicode/utf8"
)

const (
	maxToolProgressPreviewBytes  = 4 * 1024
	maxToolProgressPreviewLines  = 40
	toolProgressSSEThrottle      = 250 * time.Millisecond
	toolProgressEmptySSEThrottle = time.Second
)

type toolProgressEmitter struct {
	mu      sync.Mutex
	closed  bool
	publish func(payload map[string]any)
	minGap  time.Duration
	lastAt  map[string]time.Time
	pending map[string]map[string]any
	timer   *time.Timer
}

// clipToolProgressTail normalizes CRLF and keeps at most the trailing maxLines
// lines and maxBytes UTF-8-safe bytes so live tool previews stay strictly bounded.
func clipToolProgressTail(s string, maxBytes, maxLines int) string {
	if s == "" {
		return ""
	}
	s = strings.ReplaceAll(s, "\r\n", "\n")
	if maxLines > 0 {
		// Treat a single trailing newline as line terminator rather than an extra blank line.
		trimmed := strings.TrimSuffix(s, "\n")
		newlines := 0
		for i := len(trimmed) - 1; i >= 0; i-- {
			if trimmed[i] == '\n' {
				newlines++
				if newlines >= maxLines {
					s = s[i+1:]
					break
				}
			}
		}
	}
	if maxBytes > 0 && len(s) > maxBytes {
		start := len(s) - maxBytes
		for start < len(s) && !utf8.RuneStart(s[start]) {
			start++
		}
		s = s[start:]
	}
	return s
}

func newToolProgressEmitter(minGap time.Duration, publish func(payload map[string]any)) *toolProgressEmitter {
	return &toolProgressEmitter{
		publish: publish,
		minGap:  minGap,
		lastAt:  map[string]time.Time{},
		pending: map[string]map[string]any{},
	}
}

func (e *toolProgressEmitter) Emit(toolKey string, payload map[string]any, now time.Time) {
	e.mu.Lock()
	if e.closed {
		e.mu.Unlock()
		return
	}
	if last, ok := e.lastAt[toolKey]; !ok || now.Sub(last) >= e.minGap {
		e.lastAt[toolKey] = now
		delete(e.pending, toolKey)
		pub := e.publish
		e.mu.Unlock()
		if pub != nil {
			pub(payload)
		}
		return
	}
	e.pending[toolKey] = payload
	if e.timer == nil {
		e.timer = time.AfterFunc(e.minGap, e.flushPending)
	}
	e.mu.Unlock()
}

func (e *toolProgressEmitter) Clear(toolKey string) {
	e.mu.Lock()
	delete(e.pending, toolKey)
	delete(e.lastAt, toolKey)
	e.mu.Unlock()
}

func (e *toolProgressEmitter) Stop() {
	e.mu.Lock()
	e.closed = true
	if e.timer != nil {
		e.timer.Stop()
		e.timer = nil
	}
	e.pending = nil
	e.mu.Unlock()
}

func (e *toolProgressEmitter) flushPending() {
	e.mu.Lock()
	e.timer = nil
	if e.closed || len(e.pending) == 0 {
		e.mu.Unlock()
		return
	}
	now := time.Now().UTC()
	batch := make([]map[string]any, 0, len(e.pending))
	for k, payload := range e.pending {
		e.lastAt[k] = now
		batch = append(batch, payload)
		delete(e.pending, k)
	}
	pub := e.publish
	e.mu.Unlock()
	if pub != nil {
		for _, payload := range batch {
			pub(payload)
		}
	}
}
