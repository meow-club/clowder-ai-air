//go:build darwin && !ios && !purego

package main

import (
	"testing"
	"time"
	"unsafe"
)

type fakeDarwinBrowserNative struct {
	installed      bool
	failInstall    bool
	failCreate     bool
	originX        int32
	originY        int32
	hostW          int32
	hostH          int32
	flipped        bool
	focusedReload  bool
	created        map[string]string
	navigated      map[string]string
	presentedTab   string
	presentedFrame [4]int32
	hideCount      int
	actions        []string
	destroyed      []string
	reloadChecks   int
	shown          []string
	answered       []string
}

func newFakeDarwinBrowserNative() *fakeDarwinBrowserNative {
	return &fakeDarwinBrowserNative{
		hostW:     1200,
		hostH:     800,
		created:   make(map[string]string),
		navigated: make(map[string]string),
	}
}

func (f *fakeDarwinBrowserNative) Install(_ unsafe.Pointer, _ uintptr) bool {
	if f.failInstall {
		return false
	}
	f.installed = true
	return true
}

func (f *fakeDarwinBrowserNative) HostFrame() (int32, int32, int32, int32, bool, bool) {
	if f.hostW <= 0 || f.hostH <= 0 {
		return 0, 0, 0, 0, false, false
	}
	return f.originX, f.originY, f.hostW, f.hostH, f.flipped, true
}

func (f *fakeDarwinBrowserNative) CreateTab(tabID, rawURL string) bool {
	if f.failCreate {
		return false
	}
	f.created[tabID] = rawURL
	return true
}

func (f *fakeDarwinBrowserNative) Navigate(tabID, rawURL string) {
	f.navigated[tabID] = rawURL
}

func (f *fakeDarwinBrowserNative) Present(tabID string, x, y, w, h int32) {
	f.presentedTab = tabID
	f.presentedFrame = [4]int32{x, y, w, h}
}

func (f *fakeDarwinBrowserNative) HideAll() {
	f.hideCount++
	f.presentedTab = ""
}

func (f *fakeDarwinBrowserNative) SetMediaSuspended(string, bool) {}

func (f *fakeDarwinBrowserNative) Action(tabID string, kind int) {
	f.actions = append(f.actions, tabID+":"+string(rune('0'+kind)))
}

func (f *fakeDarwinBrowserNative) DestroyTab(tabID string) {
	f.destroyed = append(f.destroyed, tabID)
	delete(f.created, tabID)
}

func (f *fakeDarwinBrowserNative) ReloadIfFocused() bool {
	f.reloadChecks++
	return f.focusedReload
}

func (f *fakeDarwinBrowserNative) Close() {}

func TestDarwinContentFrame(t *testing.T) {
	r := [4]int32{600, 80, 1180, 790}
	// Standard AppKit (bottom-left origin): y = hostHeight - bottom = 800 - 790 = 10.
	x, y, w, h := darwinContentFrame(r, 0, 0, 800, false)
	if x != 600 || y != 10 || w != 580 || h != 710 {
		t.Fatalf("non-flipped frame = (%d,%d,%d,%d), want (600,10,580,710)", x, y, w, h)
	}
	// Flipped view (top-left origin): y = top = 80.
	x, y, w, h = darwinContentFrame(r, 12, 24, 800, true)
	if x != 612 || y != 104 || w != 580 || h != 710 {
		t.Fatalf("flipped frame = (%d,%d,%d,%d), want (612,104,580,710)", x, y, w, h)
	}
}

func TestFormatDarwinNavigationError(t *testing.T) {
	if got := formatDarwinNavigationError("NSURLErrorDomain", -999); got != "" {
		t.Fatalf("cancelled should be empty, got %q", got)
	}
	if got := formatDarwinNavigationError("WebKitErrorDomain", 102); got != "" {
		t.Fatalf("frame load interrupted should be empty, got %q", got)
	}
	if got := formatDarwinNavigationError("NSURLErrorDomain", -1003); got != "WKWebView (NSURLError -1003)" {
		t.Fatalf("unexpected NSURLError format: %q", got)
	}
	if got := formatDarwinNavigationError("NSPOSIXErrorDomain", 61); got != "WKWebView (NSPOSIXErrorDomain 61)" {
		t.Fatalf("unexpected custom domain format: %q", got)
	}
}

func TestDarwinBrowserStopDuringStartup(t *testing.T) {
	fn := newFakeDarwinBrowserNative()
	h := &browserHost{tabs: map[string]*browserTab{}, native: fn}
	stop := browserCommand{Action: "stop", TabID: "a"}
	if _, err := h.command(stop); err != nil {
		t.Fatal(err)
	}
	if _, err := h.command(browserCommand{Action: "create", TabID: "a", URL: "https://example.org/"}); err != nil {
		t.Fatal(err)
	}
	if _, err := h.command(stop); err != nil {
		t.Fatal(err)
	}
	s, err := h.command(browserCommand{Action: "state", TabID: "a"})
	if err != nil || s.Error != "" {
		t.Fatalf("stop poisoned tab: err=%v state=%+v", err, s)
	}
}

func TestDarwinBrowserViewportOrderAndLayout(t *testing.T) {
	fn := newFakeDarwinBrowserNative()
	h := &browserHost{tabs: map[string]*browserTab{}, native: fn}
	defer h.shutdown()
	if _, err := h.command(browserCommand{Action: "create", TabID: "t1", URL: "https://example.org/"}); err != nil {
		t.Fatal(err)
	}
	if _, err := h.command(browserCommand{
		Action: "present", TabID: "t1", Seq: 10,
		Rect: [4]float64{600, 80, 1180, 790}, Width: 1200, Height: 800,
	}); err != nil {
		t.Fatal(err)
	}
	if fn.presentedTab != "t1" || fn.presentedFrame != [4]int32{600, 10, 580, 710} {
		t.Fatalf("unexpected present: tab=%q frame=%v", fn.presentedTab, fn.presentedFrame)
	}
	// Stale seq must not override newer hide.
	if _, err := h.command(browserCommand{Action: "hide", TabID: "t1", Seq: 12}); err != nil {
		t.Fatal(err)
	}
	if _, err := h.command(browserCommand{
		Action: "present", TabID: "t1", Seq: 11,
		Rect: [4]float64{600, 80, 1180, 790}, Width: 1200, Height: 800,
	}); err != nil {
		t.Fatal(err)
	}
	if h.view.Action != "hide" || fn.presentedTab != "" {
		t.Fatalf("stale present won: view=%+v presentedTab=%q", h.view, fn.presentedTab)
	}
}

func TestDarwinBrowserCapacity(t *testing.T) {
	for _, pinned := range []bool{false, true} {
		fn := newFakeDarwinBrowserNative()
		h := &browserHost{tabs: map[string]*browserTab{}, native: fn, started: true}
		defer h.resetSessionTabs()
		for i, id := range []string{"current", "pinned", "other"} {
			h.tabs[id] = &browserTab{
				host:         h,
				browserState: browserState{TabID: id, URL: "https://example.org/" + id},
				used:         time.Unix(int64(i), 0),
				pinned:       id == "pinned" || pinned,
				created:      true,
			}
		}
		h.active = h.tabs["current"]
		fourth := browserCommand{Action: "create", TabID: "fourth", URL: "https://example.org/fourth"}
		state, err := h.command(fourth)
		if err != nil || len(h.tabs) != 3 || h.tabs["current"] != h.active || h.tabs["pinned"] == nil || h.tabs["other"] == nil {
			t.Fatalf("existing page lost: err=%v len=%d", err, len(h.tabs))
		}
		if pinned {
			if len(state.Limit) != 3 {
				t.Fatalf("expected all 3 pinned choices, got %+v", state.Limit)
			}
		} else if len(state.Limit) != 1 || state.Limit[0].TabID != "current" {
			t.Fatalf("expected oldest non-pinned choice, got %+v", state.Limit)
		}
		if _, err := h.command(browserCommand{Action: "destroy", TabID: "other"}); err != nil {
			t.Fatal(err)
		}
		state, err = h.command(fourth)
		if err != nil || len(state.Limit) > 0 || !state.Loading || h.tabs["fourth"] == nil {
			t.Fatalf("slot not released: err=%v state=%+v", err, state)
		}
	}
}

func TestDarwinBrowserNavigationEventsAndReset(t *testing.T) {
	fn := newFakeDarwinBrowserNative()
	h := &browserHost{tabs: map[string]*browserTab{}, native: fn}
	if _, err := h.command(browserCommand{Action: "create", TabID: "t1", URL: "https://example.org/"}); err != nil {
		t.Fatal(err)
	}
	h.handleEvent(darwinEBEvent{Kind: "nav_start", TabID: "t1", NavID: 2, URL: "https://example.org/"})
	// Late failure from stale navigation 1 must be ignored.
	h.handleEvent(darwinEBEvent{Kind: "nav_complete", TabID: "t1", NavID: 1, OK: false, ErrDomain: "NSURLErrorDomain", ErrCode: -1001})
	if !h.tabs["t1"].Loading || h.tabs["t1"].Error != "" {
		t.Fatalf("stale nav_complete mutated state: %+v", h.tabs["t1"].browserState)
	}
	// Current navigation finishes successfully.
	h.handleEvent(darwinEBEvent{Kind: "nav_complete", TabID: "t1", NavID: 2, URL: "https://example.org/", Title: "Example", CanBack: true, OK: true})
	st := h.tabs["t1"].browserState
	if st.Loading || st.Error != "" || st.Title != "Example" || !st.CanBack {
		t.Fatalf("unexpected state after finish: %+v", st)
	}
	// Reset clears session tabs.
	h.resetSessionTabs()
	if len(h.tabs) != 0 || len(fn.destroyed) != 1 {
		t.Fatalf("resetSessionTabs did not clean tabs: tabs=%d destroyed=%v", len(h.tabs), fn.destroyed)
	}
}

func TestDarwinEmbeddedBrowserReloadHook(t *testing.T) {
	prev := browser
	defer func() { browser = prev }()

	fn := newFakeDarwinBrowserNative()
	fn.focusedReload = true
	browser = &browserHost{tabs: map[string]*browserTab{}, native: fn, started: true}
	if !embeddedBrowserHandleReload() {
		t.Fatal("expected reload hook to claim shortcut when embedded webview is focused")
	}
	fn.focusedReload = false
	if embeddedBrowserHandleReload() {
		t.Fatal("expected reload hook to pass through when embedded webview is not focused")
	}
}

func (f *fakeDarwinBrowserNative) Run(string, string, uint64) {}
func (f *fakeDarwinBrowserNative) Answer(tab string, accept bool, text string) bool {
	f.answered = append(f.answered, tab)
	return true
}

func TestDarwinManagedSession(t *testing.T) {
	h := &browserHost{native: newFakeDarwinBrowserNative(), tabs: map[string]*browserTab{}, relayHost: relayHost{collaboration: true, selected: map[string]int{}, backend: func() string { return "http://localhost:3030" }}}
	r := browserRequest{Type: "call", Tool: "browser_navigate", SessionID: "one", TopicID: "topic"}
	r.Args.URL = "http://127.0.0.1:3030"
	if _, err := h.newManaged(r); err == nil {
		t.Fatal("allowed host origin")
	}
	r.Args.URL = "https://example.org/"
	tab, err := h.newManaged(r)
	if err != nil {
		t.Fatal(err)
	}
	defer h.resetSessionTabs()
	if tab.TopicID != "topic" || h.managedCount() != 1 {
		t.Fatal(tab.browserState)
	}
	if _, err = h.control(tab, "pause"); err != nil {
		t.Fatal(err)
	}
	h.selected["one"] = tab.BrowserID
	if _, _, err = h.resolve(r); err == nil {
		t.Fatal("paused tab accessible")
	}
	if _, err = h.control(tab, "keep"); err != nil {
		t.Fatal(err)
	}
	h.reap(browserRequest{Type: "clean_all"})
	if !tab.live() || tab.Owner != "" {
		t.Fatal("lost kept tab")
	}
}

func (f *fakeDarwinBrowserNative) Show(tab, info string) { f.shown = append(f.shown, tab) }

func TestDarwinUserDialogDuringCollabHoldGoesToNativeSheet(t *testing.T) {
	fn := newFakeDarwinBrowserNative()
	h := &browserHost{native: fn, tabs: map[string]*browserTab{}}
	tab := &browserTab{host: h, browserState: browserState{TabID: "a", URL: "https://example.org/"}}
	h.addTab(tab)
	defer h.shutdown()
	// A user tab that retained the collaboration strip after an agent command
	// (collabHold) must still hand its dialog to the native sheet instead of
	// recording an engine dialog the agent would have to answer.
	tab.collabHold = time.NewTimer(time.Minute)
	defer tab.stopCollabHold()
	h.handleEvent(darwinEBEvent{Kind: "dialog", TabID: "a", ErrDesc: `{"type":"confirm","message":"Leave?"}`})
	if len(tab.engine.Dialog()) != 0 {
		t.Fatal("dialog recorded into engine for user tab during collabHold")
	}
	if len(fn.shown) != 1 || fn.shown[0] != "a" {
		t.Fatalf("expected native sheet, shown=%v", fn.shown)
	}
}

func TestDarwinAgentDialogExpiresAtCollabHoldEnd(t *testing.T) {
	fn := newFakeDarwinBrowserNative()
	h := &browserHost{native: fn, tabs: map[string]*browserTab{}}
	tab := &browserTab{host: h, browserState: browserState{TabID: "a", URL: "https://example.org/"}}
	h.addTab(tab)
	defer h.shutdown()
	// A dialog captured while the agent operates stays pending in the engine;
	// once the collaboration hold expires the engine dialog must be released so
	// the page's JS thread is not frozen by an invisible dialog.
	tab.Operation = "browser_click"
	h.handleEvent(darwinEBEvent{Kind: "dialog", TabID: "a", ErrDesc: `{"type":"confirm","message":"Continue?"}`})
	if len(tab.engine.Dialog()) == 0 {
		t.Fatal("expected engine dialog while agent operates")
	}
	tab.Operation = ""
	// finish() arms the collaboration hold; the expiry callback calls
	// expireDialog, which answers the native sheet and clears the engine dialog.
	tab.Operator = "agent"
	tab.finish()
	if tab.collabHold == nil {
		t.Fatal("expected collaboration hold timer")
	}
	tab.stopCollabHold()
	tab.collabHold = nil
	tab.expireDialog()
	if len(tab.engine.Dialog()) != 0 || len(fn.answered) != 1 || fn.answered[0] != "a" {
		t.Fatalf("dialog not released: dialog=%d answered=%v", len(tab.engine.Dialog()), fn.answered)
	}
}

func TestDarwinDialogAndSameDocumentNavigation(t *testing.T) {
	h := &browserHost{native: newFakeDarwinBrowserNative(), tabs: map[string]*browserTab{}}
	tab := &browserTab{host: h, browserState: browserState{TabID: "a", Owner: "s", URL: "https://example.org/"}}
	h.addTab(tab)
	defer h.shutdown()
	for _, kind := range []string{"nav_start", "terminated", "answer"} {
		h.handleEvent(darwinEBEvent{Kind: "dialog", TabID: "a", ErrDesc: `{"type":"confirm","message":"Continue?"}`})
		if len(tab.engine.Dialog()) == 0 {
			t.Fatal("missing dialog")
		}
		switch kind {
		case "answer":
			_ = tab.answerDialog(true, "")
		default:
			h.handleEvent(darwinEBEvent{Kind: kind, TabID: "a"})
		}
		if len(tab.engine.Dialog()) != 0 || len(tab.modal) != 0 {
			t.Fatal(kind)
		}
	}
	tab.Error = ""
	tab.Loading = true
	h.handleEvent(darwinEBEvent{Kind: "cancelled", TabID: "a", URL: "https://example.org/#part"})
	if tab.Loading || tab.Error != "" {
		t.Fatal(tab.browserState)
	}
}

func TestDarwinEmbeddedBrowserRevMonotonic(t *testing.T) {
	fn := newFakeDarwinBrowserNative()
	h := &browserHost{
		relayHost: relayHost{selected: map[string]int{}, collaboration: true},
		bridge:    &desktopBridge{},
		tabs:      map[string]*browserTab{},
		native:    fn,
	}
	defer h.shutdown()

	created, err := h.command(browserCommand{Action: "create", TabID: "t1", URL: "https://example.org/"})
	if err != nil || created.Rev == 0 || !created.Loading {
		t.Fatalf("unexpected create state: %+v err=%v", created, err)
	}
	prevRev := created.Rev

	// stop/reload/back/forward must strictly advance rev whenever Loading changes.
	for _, tc := range []struct {
		action  string
		loading bool
	}{
		{"stop", false},
		{"reload", true},
		{"stop", false},
		{"back", true},
		{"stop", false},
		{"forward", true},
	} {
		got, err := h.command(browserCommand{Action: tc.action, TabID: "t1"})
		if err != nil {
			t.Fatalf("%s failed: %v", tc.action, err)
		}
		if got.Rev <= prevRev || got.Loading != tc.loading {
			t.Fatalf("%s expected rev>%d and loading=%v, got rev=%d loading=%v", tc.action, prevRev, tc.loading, got.Rev, got.Loading)
		}
		prevRev = got.Rev
	}

	// control() returns synchronously emitted rev.
	paused, err := h.control(h.tabs["t1"], "pause")
	if err != nil || paused.Rev <= prevRev || !paused.Paused {
		t.Fatalf("control(pause) failed rev contract: prev=%d got=%+v err=%v", prevRev, paused, err)
	}
	prevRev = paused.Rev

	// list is a pure read and does not increment rev.
	listState, err := h.command(browserCommand{Action: "list"})
	if err != nil || listState.Rev != prevRev || h.rev != prevRev {
		t.Fatalf("list mutated rev: prev=%d list=%d host=%d err=%v", prevRev, listState.Rev, h.rev, err)
	}
}
