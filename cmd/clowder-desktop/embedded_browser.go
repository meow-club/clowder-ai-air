package main

import (
	"encoding/json"
	"fmt"
	"math"
	"net/http"
	"net/url"

	"github.com/meow-club/clowder-ai-air/internal/opener"
	"github.com/wailsapp/wails/v3/pkg/application"
)

type browserCommand struct {
	Action, TabID, URL string
	Seq                int64
	Rect               [4]float64
	Width, Height      float64
	Pinned             bool
}
type browserChoice struct {
	TabID  string `json:"tabId"`
	Title  string `json:"title"`
	Pinned bool   `json:"pinned"`
}

type browserState struct {
	Limit        []browserChoice `json:"limit,omitempty"`
	TabID        string          `json:"tabId"`
	URL          string          `json:"url"`
	Title        string          `json:"title"`
	NavigationID uint64          `json:"navigationId"`
	Loading      bool            `json:"loading"`
	CanBack      bool            `json:"canBack"`
	CanForward   bool            `json:"canForward"`
	Error        string          `json:"error,omitempty"`
}

func (b *desktopBridge) browserCommand(w http.ResponseWriter, r *http.Request) {
	if r.Method != "POST" {
		http.Error(w, "method not allowed", 405)
		return
	}
	if !b.authorized(r, false) {
		http.Error(w, "unauthorized", 401)
		return
	}
	var c browserCommand
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 32<<10)).Decode(&c); err != nil || c.TabID == "" {
		http.Error(w, "invalid command", 400)
		return
	}
	b.quickBrowserMu.RLock()
	run := b.embedded
	b.quickBrowserMu.RUnlock()
	if run == nil {
		http.Error(w, "unavailable", 503)
		return
	}
	s, err := application.InvokeSyncWithResultAndError(func() (browserState, error) { return run(c) })
	if err != nil {
		writeBridgeJSON(w, 400, map[string]string{"error": err.Error()})
		return
	}
	writeBridgeJSON(w, 200, s)
}

func browserURL(raw string) (string, error) {
	u, err := opener.ValidateURL(raw)
	if err != nil {
		return "", err
	}
	parsed, err := url.Parse(u)
	if err != nil {
		return "", err
	}
	if (parsed.Scheme != "http" && parsed.Scheme != "https") || parsed.Hostname() == "" {
		return "", fmt.Errorf("expected HTTP(S) URL")
	}
	return u, nil
}

func (c browserCommand) bounds(width, height int32) (out [4]int32, ok bool) {
	if c.Width <= 0 || c.Height <= 0 || width <= 0 || height <= 0 {
		return out, false
	}
	for i, k := range c.Rect {
		n, v := width, c.Width
		if i%2 == 1 {
			n, v = height, c.Height
		}
		out[i] = int32(math.Round(max(0, min(1, k/v)) * float64(n)))
	}
	return out, out[2] > out[0] && out[3] > out[1]
}

func (s *browserState) complete(id uint64, success bool, status, code int32) bool {
	if id != s.NavigationID {
		return false
	}
	s.Loading = false
	s.Error = ""
	const cancelled = 14 // COREWEBVIEW2_WEB_ERROR_STATUS_OPERATION_CANCELED
	if !success && status == 0 && code != 0 && code != cancelled {
		s.Error = fmt.Sprintf("WebView2 (WebErrorStatus %d)", code)
	}
	return true
}
