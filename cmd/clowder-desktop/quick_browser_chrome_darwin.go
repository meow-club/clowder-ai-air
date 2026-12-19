//go:build darwin && !ios && !purego

package main

/*
#cgo LDFLAGS: -framework Cocoa -framework WebKit
#include <stdint.h>
#include <stdlib.h>

void *clowderQBChromeAttach(void *nsWindowPtr, double railHeight, const char *chromeHTML, uintptr_t handleID);
void clowderQBChromeEval(void *hostPtr, const char *js);
void clowderQBChromeReadPageState(void *hostPtr, char **outURL, char **outTitle, int *outBack, int *outFwd);
void clowderQBChromeNavAction(void *hostPtr, int kind);
void clowderQBChromeFocusBar(void *hostPtr);
void clowderQBChromeClose(void *hostPtr);
*/
import "C"

import (
	"encoding/json"
	"sync"
	"sync/atomic"
	"unsafe"

	"github.com/wailsapp/wails/v3/pkg/application"
)

var (
	darwinQBChromeSeq atomic.Uintptr
	darwinQBChromeMu  sync.RWMutex
	darwinQBChromeCBs = make(map[uintptr]func(quickBrowserChromeAction))
)

//export clowderQBChromeCallback
func clowderQBChromeCallback(handleID C.uintptr_t, actionC *C.char, urlC *C.char, titleC *C.char) {
	darwinQBChromeMu.RLock()
	fn := darwinQBChromeCBs[uintptr(handleID)]
	darwinQBChromeMu.RUnlock()
	if fn == nil {
		return
	}
	act := quickBrowserChromeAction{
		Action: C.GoString(actionC),
		URL:    C.GoString(urlC),
		Title:  C.GoString(titleC),
	}
	go fn(act)
}

type darwinQuickBrowserChromeHost struct {
	mu       sync.Mutex
	hostPtr  unsafe.Pointer
	handleID uintptr
}

func newPlatformQuickBrowserChromeHost() quickBrowserChromeHost {
	return &darwinQuickBrowserChromeHost{}
}

func (d *darwinQuickBrowserChromeHost) Attach(
	win *application.WebviewWindow,
	appear desktopWindowAppearance,
	initialURL string,
	onAction func(quickBrowserChromeAction),
) bool {
	if win == nil {
		return false
	}
	nsWin := win.NativeWindow()
	if nsWin == nil {
		return false
	}
	id := darwinQBChromeSeq.Add(1)
	darwinQBChromeMu.Lock()
	darwinQBChromeCBs[id] = onAction
	darwinQBChromeMu.Unlock()

	html := buildQuickBrowserChromeBarHTML(true, appear, initialURL)
	cHTML := C.CString(html)
	defer C.free(unsafe.Pointer(cHTML))

	ptr := C.clowderQBChromeAttach(nsWin, C.double(quickBrowserMacRailH), cHTML, C.uintptr_t(id))
	if ptr == nil {
		darwinQBChromeMu.Lock()
		delete(darwinQBChromeCBs, id)
		darwinQBChromeMu.Unlock()
		return false
	}

	d.mu.Lock()
	d.hostPtr = ptr
	d.handleID = id
	d.mu.Unlock()
	return true
}

func (d *darwinQuickBrowserChromeHost) SyncFromPage() (pageURL, pageTitle string, canBack, canFwd bool) {
	d.mu.Lock()
	ptr := d.hostPtr
	d.mu.Unlock()
	if ptr == nil {
		return "", "", false, false
	}
	var cURL, cTitle *C.char
	var cBack, cFwd C.int
	C.clowderQBChromeReadPageState(ptr, &cURL, &cTitle, &cBack, &cFwd)
	if cURL != nil {
		pageURL = C.GoString(cURL)
		C.free(unsafe.Pointer(cURL))
	}
	if cTitle != nil {
		pageTitle = C.GoString(cTitle)
		C.free(unsafe.Pointer(cTitle))
	}
	canBack = cBack != 0
	canFwd = cFwd != 0
	d.UpdateState(pageURL, pageTitle, canBack, canFwd)
	return pageURL, pageTitle, canBack, canFwd
}

func (d *darwinQuickBrowserChromeHost) UpdateState(pageURL, pageTitle string, canBack, canFwd bool) {
	d.mu.Lock()
	ptr := d.hostPtr
	d.mu.Unlock()
	if ptr == nil {
		return
	}
	payload, _ := json.Marshal(map[string]any{
		"url":       pageURL,
		"title":     pageTitle,
		"canGoBack": canBack,
		"canGoFwd":  canFwd,
	})
	js := "window.__qbSetState && window.__qbSetState(" + string(payload) + ");"
	cJS := C.CString(js)
	defer C.free(unsafe.Pointer(cJS))
	C.clowderQBChromeEval(ptr, cJS)
}

func (d *darwinQuickBrowserChromeHost) SetAppearance(appear desktopWindowAppearance) {
	d.mu.Lock()
	ptr := d.hostPtr
	d.mu.Unlock()
	if ptr == nil {
		return
	}
	norm := normalizeQuickBrowserAppearance(appear)
	payload, _ := json.Marshal(map[string]any{
		"dark":  norm.Dark,
		"shell": norm.BackgroundColor,
	})
	js := "window.__qbSetTheme && window.__qbSetTheme(" + string(payload) + ");"
	cJS := C.CString(js)
	defer C.free(unsafe.Pointer(cJS))
	C.clowderQBChromeEval(ptr, cJS)
}

func (d *darwinQuickBrowserChromeHost) FocusAddressBar() {
	d.mu.Lock()
	ptr := d.hostPtr
	d.mu.Unlock()
	if ptr == nil {
		return
	}
	C.clowderQBChromeFocusBar(ptr)
}

func (d *darwinQuickBrowserChromeHost) GoBack() {
	d.mu.Lock()
	ptr := d.hostPtr
	d.mu.Unlock()
	if ptr != nil {
		C.clowderQBChromeNavAction(ptr, 1)
	}
}

func (d *darwinQuickBrowserChromeHost) GoForward() {
	d.mu.Lock()
	ptr := d.hostPtr
	d.mu.Unlock()
	if ptr != nil {
		C.clowderQBChromeNavAction(ptr, 2)
	}
}

func (d *darwinQuickBrowserChromeHost) Reload() {
	d.mu.Lock()
	ptr := d.hostPtr
	d.mu.Unlock()
	if ptr != nil {
		C.clowderQBChromeNavAction(ptr, 3)
	}
}

func (d *darwinQuickBrowserChromeHost) Close() {
	d.mu.Lock()
	ptr := d.hostPtr
	id := d.handleID
	d.hostPtr = nil
	d.handleID = 0
	d.mu.Unlock()
	if id != 0 {
		darwinQBChromeMu.Lock()
		delete(darwinQBChromeCBs, id)
		darwinQBChromeMu.Unlock()
	}
	if ptr != nil {
		C.clowderQBChromeClose(ptr)
	}
}
