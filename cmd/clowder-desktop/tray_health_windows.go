//go:build windows

package main

import (
	"errors"
	"unsafe"

	"golang.org/x/sys/windows"
)

var (
	modTrayUser32               = windows.NewLazySystemDLL("user32.dll")
	procTrayFindWindowW         = modTrayUser32.NewProc("FindWindowW")
	procTraySendMessageTimeoutW = modTrayUser32.NewProc("SendMessageTimeoutW")
)

const (
	trayMsgNull         = 0
	traySmtoAbortIfHung = 0x0002
	trayProbeTimeoutMs  = 500
)

func platformTrayAvailable() (bool, string) {
	className, err := windows.UTF16PtrFromString("Shell_TrayWnd")
	if err != nil {
		return false, err.Error()
	}
	hwnd, _, _ := procTrayFindWindowW.Call(uintptr(unsafe.Pointer(className)), 0)
	if hwnd == 0 {
		return false, "Shell_TrayWnd not found"
	}
	var result uintptr
	ret, _, callErr := procTraySendMessageTimeoutW.Call(
		hwnd,
		trayMsgNull,
		0,
		0,
		traySmtoAbortIfHung,
		trayProbeTimeoutMs,
		uintptr(unsafe.Pointer(&result)),
	)
	if ret == 0 && errors.Is(callErr, windows.ERROR_ACCESS_DENIED) {
		return false, "Shell_TrayWnd access denied (UIPI integrity level mismatch)"
	}
	return true, ""
}
