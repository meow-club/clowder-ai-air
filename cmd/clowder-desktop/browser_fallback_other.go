//go:build !windows

package main

import (
	"errors"

	"github.com/wailsapp/wails/v3/pkg/application"
)

func detectWebView2() bool { return true }

func openDefaultBrowser(string) error { return nil }

func openDesktopExternalURL(app *application.App, rawURL string) error {
	if app == nil {
		return errors.New("desktop application is not initialized")
	}
	return app.Browser.OpenURL(rawURL)
}
