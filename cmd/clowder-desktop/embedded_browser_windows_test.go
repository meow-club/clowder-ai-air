package main

import (
	"encoding/json"
	"syscall"
	"testing"
	"time"
	"unsafe"
)

func TestBrowserCallbackLifetime(t *testing.T) {
	var got uintptr
	c := callback(func(a uintptr, _ *wvObject) { got = a })
	if unsafe.Offsetof(c.table) != 0 {
		t.Fatal("COM vtable must be first")
	}
	syscall.SyscallN(c.table[1], word(c))
	drop(c)
	syscall.SyscallN(c.table[3], word(c), 42, 0)
	if got != 42 {
		t.Fatal("callback failed")
	}
	syscall.SyscallN(c.table[2], word(c))
	if _, ok := wvHandles.Load(c); ok {
		t.Fatal("callback retained after final Release")
	}
}

func TestOptionsCrossInterfaceLifetime(t *testing.T) {
	opts := newOptions()
	query := func(c *wvCallback, index int) *wvCallback {
		var out *wvCallback
		hr, _, _ := syscall.SyscallN(c.table[0], word(c), uintptr(unsafe.Pointer(&optionIDs[index])), uintptr(unsafe.Pointer(&out)))
		if hr != 0 || out != opts.parts[index] {
			t.Fatal("QueryInterface failed", hr)
		}
		return out
	}
	overlay := query(opts.parts[0], 2)
	drop(opts.parts[0])
	second := query(overlay, 1)
	drop(overlay)
	base := query(second, 0)
	drop(second)
	if _, ok := wvHandles.Load(opts); !ok {
		t.Fatal("premature release")
	}
	drop(base)
	if _, ok := wvHandles.Load(opts); ok {
		t.Fatal("options leaked")
	}
}

func TestBrowserStopDuringStartup(t *testing.T) {
	h := browserHost{tabs: map[string]*browserTab{}, bridge: &desktopBridge{}, starting: true}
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
		t.Fatal("stop poisoned startup", err, s)
	}
}

func TestBrowserViewportOrder(t *testing.T) {
	h := browserHost{}
	for _, cmd := range []browserCommand{{Action: "hide", Seq: 3}, {Action: "present", Seq: 2}} {
		if _, err := h.command(cmd); err != nil {
			t.Fatal(err)
		}
	}
	if h.view.Action != "hide" {
		t.Fatal("late present won")
	}
}

func TestBrowserCapacity(t *testing.T) {
	for _, pinned := range []bool{false, true} {
		h := &browserHost{tabs: map[string]*browserTab{}}
		for i, id := range []string{"current", "pinned", "other"} {
			h.tabs[id] = &browserTab{host: h, browserState: browserState{TabID: id}, used: time.Unix(int64(i), 0), pinned: id == "pinned" || pinned}
		}
		h.active = h.tabs["current"]
		h.starting = true
		h.bridge = &desktopBridge{}
		fourth := browserCommand{Action: "create", TabID: "fourth", URL: "https://example.org/"}
		state, err := h.command(fourth)
		if err != nil || len(h.tabs) != 3 || h.tabs["current"] != h.active || h.tabs["pinned"] == nil || h.tabs["other"] == nil {
			t.Fatal("existing page lost", err)
		}
		if pinned {
			if len(state.Limit) != 3 {
				t.Fatal("missing fixed choices", state)
			}
		} else if len(state.Limit) != 1 || state.Limit[0].TabID != "current" {
			t.Fatal("expected oldest non-pinned option", state)
		}
		if _, err = h.command(browserCommand{Action: "destroy", TabID: "other"}); err != nil {
			t.Fatal(err)
		}
		state, err = h.command(fourth)
		if err != nil || len(state.Limit) > 0 || !state.Loading || h.tabs["fourth"] == nil {
			t.Fatal("slot not released", err, state)
		}
	}
}

func TestEmbeddedBrowserOwnership(t *testing.T) {
	h := &browserHost{relayHost: relayHost{selected: map[string]int{}}, bridge: &desktopBridge{}, tabs: map[string]*browserTab{}, starting: true}
	user := &browserTab{host: h, browserState: browserState{TabID: "user"}}
	h.addTab(user)
	req := browserRequest{Type: "call", SessionID: "s", Tool: "browser_tabs"}
	req.Args.Action = "close"
	req.Args.Tab = "t1"
	if _, _, err := h.resolve(req); err == nil || !user.live() {
		t.Fatal("user tab closed")
	}
	req.Tool = "browser_snapshot"
	if _, _, err := h.resolve(req); err == nil {
		t.Fatal("user tab exposed without controls")
	}
	h.collaboration = true
	if target, _, err := h.resolve(req); err != nil || target != user {
		t.Fatalf("user tab unavailable with Mode A collaboration enabled: target=%v err=%v", target, err)
	}
	req.Tool = "browser_tabs"
	req.Args.Action = "close"
	if _, _, err := h.resolve(req); err == nil || !user.live() {
		t.Fatal("user tab closed under Mode A collaboration")
	}
	req.Tool = "browser_snapshot"
	req.Args.URL = "https://example.org/"
	for range 4 {
		if _, err := h.newManaged(req); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := h.newManaged(req); err == nil {
		t.Fatal("busy tab evicted")
	}
	for _, tab := range h.tabs {
		tab.Loading = false
	}
	req.SessionID = "other"
	if _, err := h.newManaged(req); err == nil {
		t.Fatal("evicted another session")
	}
	h.reap(browserRequest{Type: "clean_all"})
	if len(h.tabs) != 1 || !user.live() {
		t.Fatal("user tab not preserved")
	}
}

func TestEmbeddedBrowserTopicCollabHoldAndKeepLimit(t *testing.T) {
	h := &browserHost{
		relayHost: relayHost{selected: map[string]int{}, collaboration: true},
		bridge:    &desktopBridge{},
		tabs:      map[string]*browserTab{},
		starting:  true,
	}
	user := &browserTab{host: h, browserState: browserState{TabID: "u1", URL: "https://a.example/"}}
	h.addTab(user)
	// Mode A: short-command gap retains Operator until reap_session / hold expiry.
	req := browserRequest{Type: "call", SessionID: "s1", AgentID: "agent-a", TopicID: "topic-42", Tool: "browser_snapshot"}
	if err := user.begin(req, func() {}); err != nil {
		t.Fatal(err)
	}
	user.finish()
	if user.Operation != "" || user.Operator != "agent-a" {
		t.Fatalf("expected hold to keep operator after finish, got op=%q operator=%q", user.Operation, user.Operator)
	}
	user.stopCollabHold()
	h.reap(browserRequest{Type: "reap_session", SessionID: "s1"})
	if user.Operator != "" {
		t.Fatalf("expected reap_session to clear collab hold, got operator=%q", user.Operator)
	}

	// Mode A: finish -> pause -> resume must clear Operator so the bar does not stick permanently.
	if err := user.begin(req, func() {}); err != nil {
		t.Fatal(err)
	}
	user.finish()
	if user.Operator != "agent-a" {
		t.Fatalf("expected hold operator=agent-a before pause, got %q", user.Operator)
	}
	if _, err := h.control(user, "pause"); err != nil {
		t.Fatal(err)
	}
	if user.Operator != "" || !user.Paused {
		t.Fatalf("expected pause during idle hold to clear operator, got paused=%v operator=%q", user.Paused, user.Operator)
	}
	if _, err := h.control(user, "resume"); err != nil {
		t.Fatal(err)
	}
	if user.Operator != "" || user.Paused {
		t.Fatalf("expected resume after idle pause to stay clean, got paused=%v operator=%q", user.Paused, user.Operator)
	}

	// Managed tab inherits TopicID and Front.
	req.Args.URL = "https://b.example/"
	req.Args.Front = true
	managed, err := h.newManaged(req)
	if err != nil {
		t.Fatal(err)
	}
	if managed.TopicID != "topic-42" {
		t.Fatalf("expected TopicID=topic-42, got %q", managed.TopicID)
	}

	// List reports managed count and tabs.
	listState, err := h.command(browserCommand{Action: "list"})
	if err != nil || listState.ManagedCount != 1 || len(listState.Tabs) != 2 {
		t.Fatalf("unexpected list state: %+v err=%v", listState, err)
	}

	// When user tabs are full (3/3), keep returns Limit choices without error or dropping managed tab.
	for _, id := range []string{"u2", "u3"} {
		ut := &browserTab{host: h, browserState: browserState{TabID: id, URL: "https://u.example/"}}
		h.addTab(ut)
	}
	kept, err := h.control(managed, "keep")
	if err != nil || len(kept.Limit) == 0 || managed.Owner != "s1" {
		t.Fatalf("expected keep on full user tabs to return limit choices safely, got state=%+v err=%v owner=%q", kept, err, managed.Owner)
	}

	// clean_managed closes only unpaused managed tabs and preserves user tabs.
	cleaned, err := h.command(browserCommand{Action: "clean_managed"})
	if err != nil || cleaned.ManagedCount != 0 || h.userCount() != 3 {
		t.Fatalf("unexpected clean_managed result: %+v userCount=%d err=%v", cleaned, h.userCount(), err)
	}

	// Empty host snapshot serializes "tabs":[] instead of omitting the field.
	emptyHost := &browserHost{tabs: map[string]*browserTab{}}
	emptyList, err := emptyHost.command(browserCommand{Action: "list"})
	if err != nil {
		t.Fatal(err)
	}
	raw, err := json.Marshal(emptyList)
	if err != nil {
		t.Fatal(err)
	}
	if !json.Valid(raw) || string(raw) == "" {
		t.Fatalf("invalid json: %s", raw)
	}
	var decoded map[string]json.RawMessage
	if err := json.Unmarshal(raw, &decoded); err != nil {
		t.Fatal(err)
	}
	if string(decoded["tabs"]) != "[]" {
		t.Fatalf("expected empty list to serialize tabs as [], got %s", decoded["tabs"])
	}
}
