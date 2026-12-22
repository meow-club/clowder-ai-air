package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/url"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/browser/cdpengine"
)

type browserRequest struct {
	Type, ID, SessionID, AgentID, TopicID, Tool string
	TabIDs                                      []int
	Args                                        struct {
		Action, Tab, URL, Go, Ref, Text, TextGone, Key, Button, Direction, Script, Level, PromptText string
		Interactive, Double, Submit, Slowly, Screenshot, FullPage, PNG, Mobile, Front                bool
		Clear, Accept                                                                                *bool
		MaxChars, Limit, Amount, Width, Height                                                       int
		Scale, Seconds, Timeout                                                                      float64
		Modifiers, Values, Paths                                                                     []string
	}
}

func (h *browserHost) reap(req browserRequest) browserMap {
	if req.Type == "reap_session" {
		delete(h.selected, req.SessionID)
	} else if req.Type == "clean_all" {
		clear(h.selected)
	}
	var closed []int
	for _, t := range h.tabs {
		if t.Owner == "" && (req.Type == "clean_all" || req.Type == "reap_session" && t.lastSession == req.SessionID) {
			if t.deferral != nil {
				t.fail(t.answerDialog(false, ""))
			}
			if t.collabHold != nil || (t.Operator != "" && t.Operation == "") {
				t.stopCollabHold()
				t.Operator = ""
				t.emit()
			}
		}
		if t.Owner == "" || t.Paused {
			continue
		}

		if req.Type == "clean_all" || req.Type == "reap_session" && req.SessionID == t.Owner || req.Type == "reap_tabs" && slices.Contains(req.TabIDs, t.BrowserID) {
			closed = append(closed, t.BrowserID)
			h.dropTab(t)
		}
	}
	return browserMap{"closedTabIds": closed}
}
func (h *browserHost) dropTab(t *browserTab) {
	if h.active == t {
		h.hide()
	}
	t.dispose()
}
func (h *browserHost) newManaged(req browserRequest) (*browserTab, error) {
	raw := strings.TrimSpace(req.Args.URL)
	if parsed, err := url.Parse(raw); raw != "" && err == nil && parsed.Scheme == "" {
		raw = "https://" + raw
	}
	u, err := h.target(raw)
	if err != nil {
		return nil, err
	}
	if len(h.tabs)-h.userCount() >= 4 {
		var oldest *browserTab
		for _, t := range h.tabs {
			if t.Owner == req.SessionID && !t.Paused && t.Operation == "" && !t.Loading && t != h.active && (oldest == nil || t.used.Before(oldest.used)) {
				oldest = t
			}
		}
		if oldest == nil {
			return nil, errors.New("CAPACITY: all four managed tabs are busy or protected")
		}
		h.dropTab(oldest)
	}
	t := &browserTab{host: h, used: time.Now(), browserState: browserState{TabID: fmt.Sprintf("agent-%d", h.seq+1), TopicID: req.TopicID, URL: u, Owner: req.SessionID, Loading: true, Front: req.Args.Front}}
	if h.tabs[t.TabID] != nil {
		return nil, errors.New("tab id conflict")
	}
	h.addTab(t)
	t.emit()
	t.Front = false
	if err = h.start(); err == nil {
		err = t.create()
	}
	if err != nil {
		t.dispose()
		return nil, err
	}
	return t, nil
}
func (h *browserHost) canOperate(t *browserTab, sid string) bool {
	return t.Owner == sid || t.Owner == "" && h.collaboration
}
func (h *browserHost) resolve(req browserRequest) (*browserTab, browserMap, error) {
	if req.Type != "call" {
		return nil, h.reap(req), nil
	}
	if req.SessionID == "" {
		return nil, nil, errors.New("session required")
	}
	a := req.Args
	tabs := req.Tool == "browser_tabs"
	if tabs && (a.Action == "" || a.Action == "list") {
		var b strings.Builder
		var tabs []*browserTab
		for _, t := range h.tabs {
			tabs = append(tabs, t)
		}
		slices.SortFunc(tabs, func(a, b *browserTab) int { return a.BrowserID - b.BrowserID })
		for _, t := range tabs {
			if h.canOperate(t, req.SessionID) {
				fmt.Fprintf(&b, "t%d %s %s (managed=%t paused=%t)\n", t.BrowserID, t.Title, t.URL, t.Owner != "", t.Paused)
			}
		}
		return nil, browserMap{"text": b.String()}, nil
	}
	id := h.selected[req.SessionID]
	if a.Tab != "" {
		var err error
		id, err = strconv.Atoi(strings.TrimPrefix(a.Tab, "t"))
		if err != nil || id <= 0 {
			return nil, nil, errors.New("invalid tab")
		}
	}
	var target *browserTab
	if tabs && a.Action == "new" || req.Tool == "browser_navigate" && id == 0 && a.URL != "" {
		t, err := h.newManaged(req)
		if err != nil {
			return nil, nil, err
		}
		target = t
	} else {
		for _, t := range h.tabs {
			if t.BrowserID == id && h.canOperate(t, req.SessionID) {
				target = t
				break
			}
		}
	}
	if target == nil {
		return nil, nil, errors.New("select a tab or open a new one")
	}
	if err := target.available(); err != nil {
		return nil, nil, err
	}
	if tabs && a.Action == "close" {
		if target.Owner != req.SessionID {
			return nil, nil, errors.New("cannot close a user tab")
		}
		h.dropTab(target)
		return nil, browserMap{"closedTabIds": []int{id}}, nil
	}
	h.selected[req.SessionID] = target.BrowserID
	return target, nil, nil
}
func (h *browserHost) handle(ctx context.Context, req browserRequest) (result browserMap, retErr error) {
	var t *browserTab
	var out browserMap
	var created bool
	err := h.onUI(ctx, func() error {
		before := h.seq
		var err error
		t, out, err = h.resolve(req)
		created = h.seq != before
		return err
	})
	if err != nil || t == nil {
		return out, err
	}
	select {
	case t.gate <- struct{}{}:
		defer func() { <-t.gate }()
	case <-ctx.Done():
		return nil, ctx.Err()
	case <-t.gone:
		return nil, errors.New("tab closed")
	}
	op, cancel := context.WithCancel(ctx)
	defer cancel()
	defer func() {
		if op.Err() != nil && ctx.Err() == nil {
			if reason := h.onUI(ctx, t.available); reason != nil {
				retErr = reason
			}
		}
	}()
	if err = h.onUI(op, func() error { return t.begin(req, cancel) }); err != nil {
		return nil, err
	}
	defer func() { _ = h.onUI(h.lifetime, func() error { t.finish(); return nil }) }()
	out = browserMap{}
	if req.Tool == "browser_dialog" {
		accept := req.Args.Accept == nil || *req.Args.Accept
		err = h.onUI(op, func() error { return t.answerDialog(accept, req.Args.PromptText) })
	} else if len(t.engine.Dialog()) == 0 {
		if err = t.prepare(op); err == nil {
			err = t.execute(op, req, created, out)
		}
	}
	if err != nil && !errors.Is(err, errModal) {
		return nil, err
	}
	err = h.onUI(op, func() error {
		if err := t.available(); err != nil {
			return err
		}
		out["tabId"] = t.BrowserID
		out["url"] = t.URL
		out["title"] = t.Title
		if t.Owner == req.SessionID {
			out["ownedTabId"] = t.BrowserID
		}
		if d := t.engine.Dialog(); len(d) > 0 {
			out["dialog"] = d
		}
		return nil
	})
	return out, err
}
func (t *browserTab) execute(ctx context.Context, r browserRequest, created bool, out browserMap) error {
	e := &t.engine
	a := r.Args
	var err error
	snapshot := true
	switch r.Tool {
	case "browser_tabs", "browser_snapshot":
		out["fullSnapshot"] = true
	case "browser_navigate":
		if !created {
			err = e.Navigate(ctx, a.URL, a.Go, t.host.origins())
		}
		out["fullSnapshot"] = true
	case "browser_click":
		err = e.Click(ctx, a.Ref, a.Button, a.Double, a.Modifiers)
	case "browser_type":
		err = e.Type(ctx, a.Ref, a.Text, a.Clear == nil || *a.Clear, a.Slowly, a.Submit)
	case "browser_press":
		err = e.Press(ctx, a.Ref, a.Key)
	case "browser_hover":
		err = e.Hover(ctx, a.Ref)
	case "browser_select":
		err = e.Select(ctx, a.Ref, a.Values)
	case "browser_scroll":
		err = e.Scroll(ctx, a.Ref, a.Direction, a.Amount)
	case "browser_upload":
		err = e.Upload(ctx, a.Ref, a.Paths)
	case "browser_wait":
		err = e.Wait(ctx, a.Text, a.TextGone, a.URL, a.Seconds, a.Timeout)
	case "browser_evaluate":
		v, x := e.Evaluate(ctx, a.Ref, a.Script)
		out["text"] = string(v)
		return x
	case "browser_text":
		out["text"], err = e.Text(ctx, a.MaxChars)
		return err
	case "browser_console":
		v, x := json.Marshal(e.Console(a.Level, a.Limit))
		out["text"] = string(v)
		return x
	case "browser_screenshot":
		snapshot = false
	default:
		return errors.New("unknown browser tool")
	}
	if err != nil {
		return err
	}
	if len(e.Dialog()) > 0 {
		return nil
	}
	if err = t.ready(ctx); err != nil {
		return err
	}
	if t.reset.Swap(false) {
		e.ResetRefs()
	}
	if snapshot {
		root := ""
		if r.Tool == "browser_snapshot" {
			root = a.Ref
		}
		out["snapshot"], err = e.Snapshot(ctx, a.Interactive, root, a.MaxChars)
		if err != nil {
			return err
		}
	}
	if !snapshot || a.Screenshot {
		opts := cdpengine.ScreenshotOptions{FullPage: a.FullPage, PNG: a.PNG, Mobile: a.Mobile, Width: a.Width, Height: a.Height, Scale: a.Scale}
		if !snapshot {
			opts.Ref = a.Ref
		}
		data, err := e.Screenshot(ctx, opts)
		if err != nil {
			return err
		}
		mime := "image/jpeg"
		if a.PNG {
			mime = "image/png"
		}
		out["image"] = browserMap{"mimeType": mime, "data": data}
	}
	return nil
}
