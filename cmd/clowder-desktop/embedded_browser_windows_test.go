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

func TestBrowserEviction(t *testing.T) {
	for _, pinned := range []bool{false, true} {
		h := &browserHost{tabs: map[string]*browserTab{}}
		for i, id := range []string{"current", "pinned", "other"} {
			h.tabs[id] = &browserTab{host: h, browserState: browserState{TabID: id}, used: time.Unix(int64(i), 0), pinned: id == "pinned" || pinned}
		}
		h.active = h.tabs["current"]
		h.evict()
		if len(h.tabs) != 2 || h.tabs["current"] == nil || (h.tabs["pinned"] == nil) != pinned {
			t.Fatal("wrong victim", h.tabs)
		}
	}
}
