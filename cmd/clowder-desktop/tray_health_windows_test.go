//go:build windows

package main

import (
	"strings"
	"testing"

	"golang.org/x/sys/windows"
)

// stubTrayDeps replaces the two Win32 probes for the duration of a subtest.
func stubTrayDeps(t *testing.T, find func() uintptr, probe func(uintptr) (uintptr, error)) {
	t.Helper()
	origFind, origProbe := trayFindWindowW, trayProbeMessage
	trayFindWindowW, trayProbeMessage = find, probe
	t.Cleanup(func() {
		trayFindWindowW, trayProbeMessage = origFind, origProbe
	})
}

func TestPlatformTrayAvailable(t *testing.T) {
	t.Run("shell tray window missing", func(t *testing.T) {
		probeCalled := false
		stubTrayDeps(t, func() uintptr { return 0 }, func(uintptr) (uintptr, error) {
			probeCalled = true
			return 1, nil
		})
		ok, reason := platformTrayAvailable()
		if ok {
			t.Fatalf("expected platformTrayAvailable() = false when Shell_TrayWnd is missing")
		}
		if !strings.Contains(reason, "not found") {
			t.Fatalf("expected reason mentioning not found, got %q", reason)
		}
		if probeCalled {
			t.Fatal("expected probe skipped when Shell_TrayWnd is missing")
		}
	})

	t.Run("UIPI blocks probe with access denied", func(t *testing.T) {
		stubTrayDeps(t, func() uintptr { return 0x100E8 }, func(uintptr) (uintptr, error) {
			return 0, windows.ERROR_ACCESS_DENIED
		})
		ok, reason := platformTrayAvailable()
		if ok {
			t.Fatalf("expected platformTrayAvailable() = false when SendMessageTimeoutW returns ERROR_ACCESS_DENIED")
		}
		if !strings.Contains(reason, "access denied") {
			t.Fatalf("expected reason mentioning access denied, got %q", reason)
		}
	})

	t.Run("probe delivered to tray", func(t *testing.T) {
		stubTrayDeps(t, func() uintptr { return 0x100E8 }, func(uintptr) (uintptr, error) {
			return 1, nil
		})
		ok, reason := platformTrayAvailable()
		if !ok {
			t.Fatalf("expected platformTrayAvailable() = true when probe is delivered, got false (%s)", reason)
		}
		if reason != "" {
			t.Fatalf("expected empty reason when tray is available, got %q", reason)
		}
	})
}

// TestTrayProbeMessageIsUIPIProtected pins the producer: the probe must use a
// registered (>= 0xC000, non-exempt) message rather than WM_NULL, whose reply
// UIPI exempts and which therefore hides an integrity mismatch.
func TestTrayProbeMessageIsUIPIProtected(t *testing.T) {
	origSend := traySendMessageTimeoutW
	t.Cleanup(func() { traySendMessageTimeoutW = origSend })

	var sentID uintptr
	traySendMessageTimeoutW = func(hwnd, msg, wParam, lParam, flags, timeout, result uintptr) (uintptr, uintptr, error) {
		sentID = msg
		return 1, 0, nil
	}
	if _, err := realTrayProbeMessage(0x100E8); err != nil {
		t.Fatalf("realTrayProbeMessage failed: %v", err)
	}
	msgID := sentID
	if msgID < 0xC000 {
		t.Fatalf("expected realTrayProbeMessage to send a registered message >= 0xC000, got 0x%X", msgID)
	}
}
