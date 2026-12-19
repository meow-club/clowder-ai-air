//go:build windows

package main

import (
	"fmt"
	"sync"
	"syscall"

	"github.com/wailsapp/wails/v3/pkg/application"
	"github.com/wailsapp/wails/v3/pkg/w32"
)

type windowsDockBadge struct {
	mu      sync.Mutex
	win     *application.WebviewWindow
	taskbar *w32.ITaskbarList3
}

func newPlatformDockBadge(win *application.WebviewWindow) platformDockBadge {
	return &windowsDockBadge{win: win}
}

func (w *windowsDockBadge) SetLabel(label string) error {
	if w.win == nil {
		return nil
	}
	var pngBytes []byte
	var desc *uint16
	if label != "" {
		var err error
		pngBytes, err = renderBadgePNG(label)
		if err != nil {
			return err
		}
		desc, _ = syscall.UTF16PtrFromString(dt(fmt.Sprintf("%s 条待读", label), fmt.Sprintf("%s unread", label)))
	}

	return application.InvokeSyncWithError(func() error {
		w.mu.Lock()
		defer w.mu.Unlock()
		if w.win == nil {
			return nil
		}
		native := w.win.NativeWindow()
		if native == nil {
			return nil
		}
		if w.taskbar == nil {
			tb, err := w32.NewTaskbarList3()
			if err != nil {
				return err
			}
			w.taskbar = tb
		}
		hwnd := w32.HWND(uintptr(native))
		if label == "" {
			return w.taskbar.SetOverlayIcon(hwnd, 0, nil)
		}
		hicon, err := w32.CreateSmallHIconFromImage(pngBytes)
		if err != nil {
			return err
		}
		defer w32.DestroyIcon(hicon)
		return w.taskbar.SetOverlayIcon(hwnd, hicon, desc)
	})
}

func (w *windowsDockBadge) Close() {
	if application.Get() == nil {
		return
	}
	application.InvokeAsync(func() {
		w.mu.Lock()
		defer w.mu.Unlock()
		if w.taskbar != nil {
			if w.win != nil {
				if native := w.win.NativeWindow(); native != nil {
					_ = w.taskbar.SetOverlayIcon(w32.HWND(uintptr(native)), 0, nil)
				}
			}
			w.taskbar.Release()
			w.taskbar = nil
		}
	})
}
