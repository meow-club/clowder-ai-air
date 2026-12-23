//go:build windows

package main

import (
	"testing"
	"unsafe"

	"golang.org/x/sys/windows"
)

func TestPlatformTrayAvailableWhenShellTrayPresent(t *testing.T) {
	className, err := windows.UTF16PtrFromString("Shell_TrayWnd")
	if err != nil {
		t.Fatal(err)
	}
	hwnd, _, _ := procTrayFindWindowW.Call(uintptr(unsafe.Pointer(className)), 0)
	if hwnd == 0 {
		t.Skip("Shell_TrayWnd not present in headless session")
	}
	ok, reason := platformTrayAvailable()
	if !ok {
		t.Fatalf("expected platformTrayAvailable() = true, got false (%s)", reason)
	}
}
