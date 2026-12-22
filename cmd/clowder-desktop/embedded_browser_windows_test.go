package main

import (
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
