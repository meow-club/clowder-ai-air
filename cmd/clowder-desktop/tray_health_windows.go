//go:build windows

package main

import (
	"errors"
	"unsafe"

	"golang.org/x/sys/windows"
)

var (
	modTrayUser32                 = windows.NewLazySystemDLL("user32.dll")
	procTrayFindWindowW           = modTrayUser32.NewProc("FindWindowW")
	procTraySendMessageTimeoutW   = modTrayUser32.NewProc("SendMessageTimeoutW")
	procTrayRegisterWindowMessage = modTrayUser32.NewProc("RegisterWindowMessageW")
)

const (
	// Messages below WM_USER (0x0400), notably WM_NULL, are exempt from UIPI: a
	// Medium-integrity process still gets a normal reply from a High-integrity
	// Shell_TrayWnd, so probing WM_NULL can never detect an integrity mismatch.
	// A registered (>= 0xC000) message is not exempt, so UIPI blocks it with
	// ERROR_ACCESS_DENIED when the calling process cannot reach the tray.
	trayProbeMessageName = "ClowderTrayUIPIProbe"
	traySmtoAbortIfHung  = 0x0002
	trayProbeTimeoutMs   = 500
)

var (
	// trayFindWindowW locates the Windows taskbar (Shell_TrayWnd). A nil result
	// reports "not found".
	trayFindWindowW func() uintptr = realTrayFindWindowW
	// trayProbeMessage sends the UIPI probe and reports the SendMessageTimeoutW
	// return value plus its GetLastError.
	trayProbeMessage func(hwnd uintptr) (ret uintptr, callErr error) = realTrayProbeMessage
)

func realTrayFindWindowW() uintptr {
	className, err := windows.UTF16PtrFromString("Shell_TrayWnd")
	if err != nil {
		return 0
	}
	hwnd, _, _ := procTrayFindWindowW.Call(uintptr(unsafe.Pointer(className)), 0)
	return hwnd
}

func realTrayProbeMessage(hwnd uintptr) (uintptr, error) {
	msg, err := windows.UTF16PtrFromString(trayProbeMessageName)
	if err != nil {
		return 0, err
	}
	msgID, _, _ := procTrayRegisterWindowMessage.Call(uintptr(unsafe.Pointer(msg)))
	if msgID == 0 {
		return 0, errors.New("RegisterWindowMessageW returned 0")
	}
	var result uintptr
	ret, _, callErr := traySendMessageTimeoutW(
		hwnd,
		msgID,
		0,
		0,
		traySmtoAbortIfHung,
		trayProbeTimeoutMs,
		uintptr(unsafe.Pointer(&result)),
	)
	return ret, callErr
}

// traySendMessageTimeoutW is a seam over SendMessageTimeoutW so tests can
// observe the message id the production probe actually sends.
var traySendMessageTimeoutW = realTraySendMessageTimeoutW

func realTraySendMessageTimeoutW(hwnd, msg, wParam, lParam, flags, timeout, result uintptr) (uintptr, uintptr, error) {
	return procTraySendMessageTimeoutW.Call(hwnd, msg, wParam, lParam, flags, timeout, result)
}

func platformTrayAvailable() (bool, string) {
	hwnd := trayFindWindowW()
	if hwnd == 0 {
		return false, "Shell_TrayWnd not found"
	}
	ret, callErr := trayProbeMessage(hwnd)
	if ret == 0 && errors.Is(callErr, windows.ERROR_ACCESS_DENIED) {
		return false, "Shell_TrayWnd access denied (UIPI integrity level mismatch)"
	}
	return true, ""
}
