package engine

import "github.com/meow-club/clowder-ai-air/internal/memory"

type memoryEvent = memory.Event

func (e *Engine) SetMemoryNotifier(ch chan<- memoryEvent) {
	e.mu.Lock()
	e.memoryCh = ch
	e.mu.Unlock()
}

func (e *Engine) notifyMemory(ev memoryEvent) {
	e.mu.Lock()
	ch := e.memoryCh
	e.mu.Unlock()
	if ch == nil {
		return
	}
	select {
	case ch <- ev:
	default:
	}
}
