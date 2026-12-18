package main

import (
	"errors"
	"log"
	"net"
	"net/url"
	"os"
	"os/signal"
	"strings"
	"syscall"

	"github.com/meow-club/clowder-ai-air/internal/opener"
	"github.com/wailsapp/wails/v3/pkg/application"
)

var openDesktopBrowser, waitDesktopExit, webView2Installed = openDefaultBrowser, waitForDesktopExitSignal, detectWebView2

func openDefaultBrowser(rawURL string) error {
	return opener.OpenURL(rawURL, opener.URLOptions{})
}

func isWebViewInitError(err error) bool {
	return err != nil && strings.Contains(strings.ToLower(err.Error()), "webview")
}

func isLoopbackHTTPURL(raw string) bool {
	u, err := url.Parse(strings.TrimSpace(raw))
	if err != nil || u.User != nil || (u.Scheme != "http" && u.Scheme != "https") {
		return false
	}
	host := u.Hostname()
	return strings.EqualFold(host, "localhost") || net.ParseIP(host).IsLoopback()
}

func fallbackIfWebView2Missing(rawURL string, cleanup func()) bool {
	if webView2Installed() {
		return false
	}
	runDesktopFallback(errors.New("WebView2 runtime not installed"), rawURL, cleanup)
	return true
}

func runDesktopFallback(cause error, rawURL string, cleanup func()) {
	if !isLoopbackHTTPURL(rawURL) {
		log.Printf("desktop: refusing to open non-loopback URL %q", rawURL)
		return
	}
	log.Printf("desktop: WebView2 unavailable (%v); opening default browser at %s and keeping backend alive until exit signal", cause, rawURL)
	if err := openDesktopBrowser(rawURL); err != nil {
		log.Printf("desktop: open default browser at %s failed: %v", rawURL, err)
	}
	waitDesktopExit()
	cleanup()
}

func handleDesktopError(err error, fromRun, quitting, uiReady bool, backendURL func() string, cleanup func()) bool {
	var fatal *application.FatalError
	cause := err
	if errors.As(err, &fatal) {
		cause = fatal.Unwrap()
	} else if !fromRun || !isWebViewInitError(err) {
		log.Printf("desktop: wails error: %v", err)
		return false
	}
	if quitting || uiReady || (cause != nil && !isWebViewInitError(cause)) {
		log.Printf("desktop: ignored wails error: %v", cause)
		return false
	}
	runDesktopFallback(cause, backendURL(), cleanup)
	return true
}

func waitForDesktopExitSignal() {
	ch := make(chan os.Signal, 1)
	signal.Notify(ch, os.Interrupt, syscall.SIGTERM)
	defer signal.Stop(ch)
	<-ch
}
