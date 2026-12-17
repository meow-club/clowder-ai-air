package plugins

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/url"
	"slices"
	"time"
)

type hookEvent struct {
	name string
	body any
}
type Hooks struct {
	life   context.Context
	origin string
	names  []string
	queue  chan hookEvent
}

var loopbackClient = &http.Client{Transport: &http.Transport{DisableKeepAlives: true}, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}

func newHooks(ctx context.Context, endpoint string, names []string) *Hooks {
	u, _ := url.Parse(endpoint)
	h := &Hooks{ctx, "http://" + u.Host, names, make(chan hookEvent, 32)}
	go func() {
		for {
			select {
			case <-ctx.Done():
				return
			case e := <-h.queue:
				if _, ok := h.post(ctx, e); !ok {
					select {
					case <-ctx.Done():
						return
					case <-time.After(150 * time.Millisecond):
						h.post(ctx, e)
					}
				}
			}
		}
	}()
	return h
}
func (h *Hooks) post(parent context.Context, e hookEvent) (string, bool) {
	defer func() { _ = recover() }()
	if h.life.Err() != nil {
		return "", false
	}
	ctx, cancel := context.WithTimeout(parent, 3*time.Second)
	defer cancel()
	defer context.AfterFunc(h.life, cancel)()
	b, err := json.Marshal(e.body)
	if err != nil {
		return "", false
	}
	req, err := http.NewRequestWithContext(ctx, "POST", h.origin+"/hooks/"+e.name, bytes.NewReader(b))
	if err != nil {
		return "", false
	}
	req.Header.Set("Content-Type", "application/json")
	res, err := loopbackClient.Do(req)
	if err != nil {
		return "", false
	}
	defer res.Body.Close()
	if res.StatusCode/100 != 2 {
		return "", false
	}
	if e.name != "turn.before" {
		return "", true
	}
	var out struct{ InjectedMarkdown string }
	raw, err := io.ReadAll(io.LimitReader(res.Body, 16385))
	if err != nil || len(raw) > 16384 || json.Unmarshal(raw, &out) != nil || ctx.Err() != nil {
		return "", false
	}
	return out.InjectedMarkdown, true
}
func (h *Hooks) before(ctx context.Context, body any) string {
	if !slices.Contains(h.names, "turn.before") {
		return ""
	}
	text, _ := h.post(ctx, hookEvent{"turn.before", body})
	return text
}
func (h *Hooks) enqueue(name string, body any) {
	if h.life.Err() != nil || !slices.Contains(h.names, name) {
		return
	}
	select {
	case h.queue <- hookEvent{name, body}:
	default:
	}
}
