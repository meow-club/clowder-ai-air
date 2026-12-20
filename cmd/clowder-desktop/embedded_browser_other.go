//go:build !windows

package main

import "github.com/wailsapp/wails/v3/pkg/application"

func installBrowser(*desktopBridge, *application.WebviewWindow) {}

func browserWindowProc(uintptr, uint32, uintptr, uintptr) (uintptr, bool) { return 0, false }
