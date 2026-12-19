package main

import (
	"crypto/subtle"
	"encoding/json"
	"fmt"
	"net"
	"net/url"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/opener"
	"github.com/wailsapp/wails/v3/pkg/application"
	"github.com/wailsapp/wails/v3/pkg/events"
)

const (
	quickBrowserWindowName   = "quick-browser"
	quickBrowserDefaultTitle = "随手看网页 · Clowder AI"
	quickBrowserDefaultW     = 580
	quickBrowserMinAutoW     = 480
	quickBrowserMaxAutoW     = 680
	quickBrowserDefaultH     = 860
	quickBrowserMinW         = 420
	quickBrowserMinH         = 360
	quickBrowserDockGap      = 8
	quickBrowserMaxURLLen    = 4096
)

type quickBrowserDockedLayout struct {
	NextMain     application.Rect
	Browser      application.Rect
	MainAdjusted bool
	Docked       bool
}

type quickBrowserOpener interface {
	Open(rawURL string) error
	Hide()
}

type quickBrowserRawMessage struct {
	Marker int    `json:"__clowderQB"`
	Token  string `json:"token"`
	Action string `json:"action"`
	URL    string `json:"url"`
	Title  string `json:"title"`
}

type quickBrowserQuoteEvent struct {
	URL   string `json:"url"`
	Title string `json:"title,omitempty"`
}

// quickBrowserController manages a single reusable lightweight native WebView
// preview window (Little Arc style) for inspecting arbitrary external webpages
// without leaving Clowder AI.
type quickBrowserController struct {
	app          *application.App
	mainWin      *application.WebviewWindow
	quitting     *atomic.Bool
	openExternal func(string) error
	onSendToChat func(url, title string)

	nonce     string
	overlayJS string

	mu                sync.Mutex
	win               *application.WebviewWindow
	closing           bool
	visible           bool
	docked            bool
	preferredWidth    int
	didAdjustMain     bool
	savedMainBounds   application.Rect
	savedMainWasMax   bool
	dockedMainBounds  application.Rect
	lastBrowserBounds application.Rect
	syncIgnoreUntil   time.Time
	hasLoadedURL      bool
	currentURL        string
	currentTitle      string
}

func newQuickBrowserController(
	app *application.App,
	mainWin *application.WebviewWindow,
	quitting *atomic.Bool,
	openExternal func(string) error,
	onSendToChat func(url, title string),
) *quickBrowserController {
	nonce, err := generateBridgeToken()
	if err != nil {
		// Fallback to a static marker only if crypto/rand fails; practically unreachable.
		nonce = "clowder-qb-fallback"
	}
	ctrl := &quickBrowserController{
		app:          app,
		mainWin:      mainWin,
		quitting:     quitting,
		openExternal: openExternal,
		onSendToChat: onSendToChat,
		nonce:        nonce,
		overlayJS:    buildQuickBrowserOverlayJS(nonce, runtime.GOOS == "darwin"),
	}
	if mainWin != nil {
		follow := func(_ *application.WindowEvent) {
			ctrl.followMainWindow()
		}
		mainWin.OnWindowEvent(events.Common.WindowDidMove, follow)
		mainWin.OnWindowEvent(events.Common.WindowDidResize, follow)
		mainWin.OnWindowEvent(events.Common.WindowHide, func(_ *application.WindowEvent) {
			ctrl.hideWithoutRestoringMain()
		})
	}
	return ctrl
}

// computeQuickBrowserDockedLayout places the Quick Browser immediately to the
// right of the main window (macOS WeChat side-by-side style), matching its top
// Y and height. When space to the right is insufficient, it shifts or shrinks
// the main window within the active screen's work area so the two windows never
// overlap.
func computeQuickBrowserDockedLayout(
	main application.Rect,
	work application.Rect,
	preferredBrowserW int,
	mainMinW int,
	browserMinW int,
	gap int,
) quickBrowserDockedLayout {
	if work.Width <= 0 || work.Height <= 0 || main.Width <= 0 || main.Height <= 0 {
		w := preferredBrowserW
		if w <= 0 {
			w = quickBrowserDefaultW
		}
		h := main.Height
		if h <= 0 {
			h = quickBrowserDefaultH
		}
		return quickBrowserDockedLayout{
			NextMain: main,
			Browser: application.Rect{
				X:      main.X + main.Width + gap,
				Y:      main.Y,
				Width:  w,
				Height: h,
			},
			MainAdjusted: false,
			Docked:       true,
		}
	}

	targetW := preferredBrowserW
	if targetW <= 0 {
		targetW = (work.Width * 38) / 100
		if targetW < quickBrowserMinAutoW {
			targetW = quickBrowserMinAutoW
		}
		if targetW > quickBrowserMaxAutoW {
			targetW = quickBrowserMaxAutoW
		}
	}
	if targetW < browserMinW {
		targetW = browserMinW
	}

	// Clamp vertical span cleanly within the screen work area.
	y := main.Y
	h := main.Height
	if h > work.Height {
		h = work.Height
	}
	if h < quickBrowserMinH {
		h = quickBrowserMinH
	}
	if y < work.Y {
		y = work.Y
	}
	if y+h > work.Y+work.Height {
		y = work.Y + work.Height - h
	}

	workRight := work.X + work.Width
	availRight := workRight - (main.X + main.Width + gap)

	// Case 1: Enough room to the right of main without touching main at all.
	if availRight >= targetW {
		return quickBrowserDockedLayout{
			NextMain: main,
			Browser: application.Rect{
				X:      main.X + main.Width + gap,
				Y:      y,
				Width:  targetW,
				Height: h,
			},
			MainAdjusted: false,
			Docked:       true,
		}
	}

	// Case 2: Both windows fit at full width if main shifts left inside work area.
	if main.Width+gap+targetW <= work.Width {
		nextMainX := workRight - targetW - gap - main.Width
		if nextMainX < work.X {
			nextMainX = work.X
		}
		nextMain := application.Rect{
			X:      nextMainX,
			Y:      y,
			Width:  main.Width,
			Height: h,
		}
		return quickBrowserDockedLayout{
			NextMain: nextMain,
			Browser: application.Rect{
				X:      nextMain.X + nextMain.Width + gap,
				Y:      y,
				Width:  targetW,
				Height: h,
			},
			MainAdjusted: nextMain != main,
			Docked:       true,
		}
	}

	// Case 3: Main is wide (e.g. near full-screen width); smoothly split work
	// area between main (>= mainMinW) and browser (>= browserMinW).
	if mainMinW+gap+browserMinW <= work.Width {
		maxBrowserW := work.Width - mainMinW - gap
		browserW := targetW
		if browserW > maxBrowserW {
			browserW = maxBrowserW
		}
		if browserW < browserMinW {
			browserW = browserMinW
		}
		mainW := work.Width - gap - browserW
		nextMain := application.Rect{
			X:      work.X,
			Y:      y,
			Width:  mainW,
			Height: h,
		}
		return quickBrowserDockedLayout{
			NextMain: nextMain,
			Browser: application.Rect{
				X:      nextMain.X + nextMain.Width + gap,
				Y:      y,
				Width:  browserW,
				Height: h,
			},
			MainAdjusted: nextMain != main,
			Docked:       true,
		}
	}

	// Case 4: Ultra-narrow display fallback — keep browser on the right edge of work area.
	browserW := browserMinW
	if browserW > work.Width {
		browserW = work.Width
	}
	return quickBrowserDockedLayout{
		NextMain: main,
		Browser: application.Rect{
			X:      workRight - browserW,
			Y:      y,
			Width:  browserW,
			Height: h,
		},
		MainAdjusted: false,
		Docked:       false,
	}
}

func approxEqualRect(a, b application.Rect, tol int) bool {
	abs := func(v int) int {
		if v < 0 {
			return -v
		}
		return v
	}
	return abs(a.X-b.X) <= tol &&
		abs(a.Y-b.Y) <= tol &&
		abs(a.Width-b.Width) <= tol &&
		abs(a.Height-b.Height) <= tol
}

// applyWindowRect sets size BEFORE position so macOS Cocoa's bottom-left frame
// anchoring aligns top-left Y and height identically with the companion window.
func applyWindowRect(w *application.WebviewWindow, r application.Rect) {
	if w == nil || r.Width <= 0 || r.Height <= 0 {
		return
	}
	w.SetSize(r.Width, r.Height)
	w.SetPosition(r.X, r.Y)
}

func workAreaForWindow(w *application.WebviewWindow) application.Rect {
	if w == nil {
		return application.Rect{}
	}
	if sc, err := w.GetScreen(); err == nil && sc != nil {
		if sc.WorkArea.Width > 0 && sc.WorkArea.Height > 0 {
			return sc.WorkArea
		}
		if sc.Bounds.Width > 0 && sc.Bounds.Height > 0 {
			return sc.Bounds
		}
	}
	return application.Rect{}
}

// normalizeQuickBrowserURL accepts either a full http(s) URL or a shorthand
// address typed by the user (e.g. "github.com/org/repo" or "localhost:3000")
// and returns a validated http/https URL. Unsafe schemes are rejected.
func normalizeQuickBrowserURL(raw string) (string, error) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return "", fmt.Errorf("URL is empty")
	}
	if len(trimmed) > quickBrowserMaxURLLen {
		return "", fmt.Errorf("URL exceeds maximum length")
	}
	for _, r := range trimmed {
		if r < 0x20 || r == 0x7f {
			return "", fmt.Errorf("URL contains control characters")
		}
	}

	candidate := trimmed
	if !strings.Contains(candidate, "://") {
		// Reject explicit non-http(s) schemes like javascript:, data:, file:, mailto:.
		if colon := strings.IndexByte(candidate, ':'); colon > 0 {
			prefix := strings.ToLower(candidate[:colon])
			if isLikelyScheme(prefix) && !looksLikeHostPort(candidate, colon) {
				return "", fmt.Errorf("unsupported URL scheme %q", prefix)
			}
		}
		if prefersHTTPForShorthand(candidate) {
			candidate = "http://" + candidate
		} else {
			candidate = "https://" + candidate
		}
	}

	parsed, err := url.Parse(candidate)
	if err != nil {
		return "", fmt.Errorf("invalid URL: %w", err)
	}
	scheme := strings.ToLower(parsed.Scheme)
	if scheme != "http" && scheme != "https" {
		return "", fmt.Errorf("unsupported URL scheme %q", parsed.Scheme)
	}
	if strings.TrimSpace(parsed.Hostname()) == "" {
		return "", fmt.Errorf("URL host is empty")
	}
	// Delegate final safety checks to opener.ValidateURL so both paths enforce identical rules.
	safe, err := opener.ValidateURL(parsed.String())
	if err != nil {
		return "", err
	}
	return safe, nil
}

func isLikelyScheme(prefix string) bool {
	if prefix == "" {
		return false
	}
	for i, r := range prefix {
		isLetter := (r >= 'a' && r <= 'z') || (r >= 'A' && r <= 'Z')
		isDigit := r >= '0' && r <= '9'
		if i == 0 {
			if !isLetter {
				return false
			}
			continue
		}
		if !isLetter && !isDigit && r != '+' && r != '-' && r != '.' {
			return false
		}
	}
	return true
}

// looksLikeHostPort returns true when the substring after ':' begins with a
// TCP port number (e.g. "localhost:3000/path" or "127.0.0.1:8080").
func looksLikeHostPort(s string, colon int) bool {
	rest := s[colon+1:]
	if rest == "" {
		return false
	}
	digits := 0
	for i := 0; i < len(rest); i++ {
		c := rest[i]
		if c >= '0' && c <= '9' {
			digits++
			continue
		}
		if c == '/' || c == '?' || c == '#' {
			break
		}
		return false
	}
	return digits > 0 && digits <= 5
}

func prefersHTTPForShorthand(hostPath string) bool {
	host := hostPath
	if idx := strings.IndexAny(host, "/?#"); idx >= 0 {
		host = host[:idx]
	}
	lower := strings.ToLower(host)
	if lower == "localhost" || strings.HasPrefix(lower, "localhost:") || strings.HasPrefix(lower, "[::1]") {
		return true
	}
	bareHost := host
	if h, _, err := net.SplitHostPort(host); err == nil {
		bareHost = h
	}
	ip := net.ParseIP(strings.Trim(bareHost, "[]"))
	if ip == nil {
		return false
	}
	return ip.IsLoopback() || ip.IsPrivate() || ip.IsLinkLocalUnicast()
}

func formatQuickBrowserTitle(pageTitle, pageURL string) string {
	title := strings.TrimSpace(pageTitle)
	host := ""
	if u, err := url.Parse(strings.TrimSpace(pageURL)); err == nil && u.Host != "" {
		host = u.Host
	}
	if title != "" {
		runes := []rune(title)
		if len(runes) > 72 {
			title = string(runes[:72]) + "…"
		}
		if host != "" && !strings.Contains(strings.ToLower(title), strings.ToLower(host)) {
			return title + " — " + host
		}
		return title
	}
	if host != "" {
		return host + " · Clowder AI"
	}
	return quickBrowserDefaultTitle
}

// Open opens rawURL in the reusable preview window. When rawURL is empty, it
// reveals the last visited page or opens the built-in minimal URL start page.
func (c *quickBrowserController) Open(rawURL string) error {
	if c == nil || c.app == nil {
		return fmt.Errorf("quick browser unavailable")
	}
	target := strings.TrimSpace(rawURL)
	if target != "" {
		normalized, err := normalizeQuickBrowserURL(target)
		if err != nil {
			return err
		}
		target = normalized
	}

	c.mu.Lock()
	if c.closing {
		c.mu.Unlock()
		return fmt.Errorf("quick browser closing")
	}
	existing := c.win
	if target != "" {
		c.currentURL = target
		c.currentTitle = ""
		c.hasLoadedURL = true
	}
	c.mu.Unlock()

	c.invokeUI(func() {
		if existing != nil {
			if target != "" {
				existing.SetTitle(formatQuickBrowserTitle("", target))
				existing.SetURL(target)
			}
			c.mu.Lock()
			alreadyVisible := c.visible
			c.mu.Unlock()
			c.dockAndShow(existing, alreadyVisible)
			return
		}
		c.createAndShowWindow(target)
	})
	return nil
}

func (c *quickBrowserController) invokeUI(fn func()) {
	if c == nil || c.app == nil || fn == nil {
		return
	}
	application.InvokeAsync(fn)
}

func (c *quickBrowserController) createAndShowWindow(initialURL string) {
	c.mu.Lock()
	if c.closing {
		c.mu.Unlock()
		return
	}
	if c.win != nil {
		w := c.win
		alreadyVisible := c.visible
		c.mu.Unlock()
		if initialURL != "" {
			w.SetTitle(formatQuickBrowserTitle("", initialURL))
			w.SetURL(initialURL)
		}
		c.dockAndShow(w, alreadyVisible)
		return
	}
	c.mu.Unlock()

	opts := application.WebviewWindowOptions{
		Name:             quickBrowserWindowName,
		Title:            formatQuickBrowserTitle("", initialURL),
		Width:            quickBrowserDefaultW,
		Height:           quickBrowserDefaultH,
		MinWidth:         quickBrowserMinW,
		MinHeight:        quickBrowserMinH,
		BackgroundColour: application.NewRGB(250, 249, 246),
		JS:               c.overlayJS,
		KeyBindings: map[string]func(window application.Window){
			"CmdOrCtrl+W": func(_ application.Window) {
				c.Hide()
			},
			"CmdOrCtrl+R": func(w application.Window) {
				if ww, ok := w.(*application.WebviewWindow); ok {
					ww.Reload()
				}
			},
			"CmdOrCtrl+L": func(w application.Window) {
				if ww, ok := w.(*application.WebviewWindow); ok {
					ww.ExecJS("window.dispatchEvent(new CustomEvent('__clowder_qb_focus_url'));")
				}
			},
			"CmdOrCtrl+[": func(w application.Window) {
				if ww, ok := w.(*application.WebviewWindow); ok {
					ww.ExecJS("window.history.back();")
				}
			},
			"CmdOrCtrl+]": func(w application.Window) {
				if ww, ok := w.(*application.WebviewWindow); ok {
					ww.ExecJS("window.history.forward();")
				}
			},
			"CmdOrCtrl+O": func(_ application.Window) {
				c.openCurrentInExternalBrowser()
			},
		},
	}
	if initialURL != "" {
		opts.URL = initialURL
	} else {
		opts.HTML = buildQuickBrowserStartPageHTML(c.nonce)
	}

	win := c.app.Window.NewWithOptions(opts)

	// Re-inject the idempotent Closed Shadow DOM control capsule after every
	// navigation on both macOS and Windows so it survives cross-origin hops.
	reinject := func(_ *application.WindowEvent) {
		win.ExecJS(c.overlayJS)
	}
	win.OnWindowEvent(events.Mac.WebViewDidFinishNavigation, reinject)
	win.OnWindowEvent(events.Windows.WebViewNavigationCompleted, reinject)

	// Track user's resized width and automatically undock if dragged away manually.
	win.OnWindowEvent(events.Common.WindowDidResize, func(_ *application.WindowEvent) {
		c.onBrowserGeometryChanged(win, true)
	})
	win.OnWindowEvent(events.Common.WindowDidMove, func(_ *application.WindowEvent) {
		c.onBrowserGeometryChanged(win, false)
	})

	// Closing hides the preview window so reopening is instant and preserves
	// browsing context, while smoothly restoring the main window if we shifted/shrunk it.
	win.RegisterHook(events.Common.WindowClosing, func(e *application.WindowEvent) {
		c.mu.Lock()
		forceClose := c.closing || (c.quitting != nil && c.quitting.Load())
		c.mu.Unlock()
		if !forceClose {
			e.Cancel()
			c.hideAndRestoreMain(win)
		}
	})

	c.mu.Lock()
	if c.closing {
		c.mu.Unlock()
		win.Close()
		return
	}
	c.win = win
	c.mu.Unlock()

	c.dockAndShow(win, false)
}

func (c *quickBrowserController) dockAndShow(win *application.WebviewWindow, alreadyVisible bool) {
	if win == nil {
		return
	}
	if alreadyVisible {
		win.Show()
		win.Focus()
		return
	}

	if c.mainWin != nil && !c.mainWin.IsFullscreen() && !c.mainWin.IsMinimised() {
		mainBounds := c.mainWin.Bounds()
		wasMax := c.mainWin.IsMaximised()
		work := workAreaForWindow(c.mainWin)

		c.mu.Lock()
		prefW := c.preferredWidth
		c.mu.Unlock()

		layout := computeQuickBrowserDockedLayout(
			mainBounds,
			work,
			prefW,
			mainWindowMinWidth,
			quickBrowserMinW,
			quickBrowserDockGap,
		)

		c.mu.Lock()
		c.syncIgnoreUntil = time.Now().Add(500 * time.Millisecond)
		c.visible = true
		c.docked = layout.Docked
		c.lastBrowserBounds = layout.Browser
		c.dockedMainBounds = layout.NextMain
		if layout.MainAdjusted {
			if !c.didAdjustMain {
				c.savedMainBounds = mainBounds
				c.savedMainWasMax = wasMax
			}
			c.didAdjustMain = true
		} else {
			c.didAdjustMain = false
		}
		c.mu.Unlock()

		if layout.MainAdjusted {
			if wasMax {
				c.mainWin.UnMaximise()
			}
			applyWindowRect(c.mainWin, layout.NextMain)
		}
		applyWindowRect(win, layout.Browser)
		win.Show()
		win.Focus()
		return
	}

	c.mu.Lock()
	c.visible = true
	c.docked = false
	c.didAdjustMain = false
	c.mu.Unlock()

	win.Center()
	win.Show()
	win.Focus()
}

func (c *quickBrowserController) followMainWindow() {
	if c == nil || c.mainWin == nil {
		return
	}
	c.mu.Lock()
	win := c.win
	if win == nil || !c.visible || !c.docked || time.Now().Before(c.syncIgnoreUntil) {
		c.mu.Unlock()
		return
	}
	prefW := c.preferredWidth
	lastBrowser := c.lastBrowserBounds
	c.mu.Unlock()

	if c.mainWin.IsFullscreen() || c.mainWin.IsMinimised() {
		return
	}

	mainBounds := c.mainWin.Bounds()
	work := workAreaForWindow(c.mainWin)
	width := prefW
	if width <= 0 {
		width = lastBrowser.Width
	}
	if width < quickBrowserMinW {
		width = quickBrowserDefaultW
	}
	target := application.Rect{
		X:      mainBounds.X + mainBounds.Width + quickBrowserDockGap,
		Y:      mainBounds.Y,
		Width:  width,
		Height: mainBounds.Height,
	}
	if work.Width > 0 && work.Height > 0 {
		workRight := work.X + work.Width
		if target.X+target.Width > workRight {
			avail := workRight - target.X
			if avail >= quickBrowserMinW {
				target.Width = avail
			} else {
				target.Width = quickBrowserMinW
				target.X = workRight - target.Width
			}
		}
		if target.Height > work.Height {
			target.Height = work.Height
		}
		if target.Y < work.Y {
			target.Y = work.Y
		}
		if target.Y+target.Height > work.Y+work.Height {
			target.Y = work.Y + work.Height - target.Height
		}
	}

	if approxEqualRect(target, lastBrowser, 2) {
		return
	}

	c.mu.Lock()
	c.syncIgnoreUntil = time.Now().Add(250 * time.Millisecond)
	c.lastBrowserBounds = target
	c.mu.Unlock()

	applyWindowRect(win, target)
}

func (c *quickBrowserController) onBrowserGeometryChanged(win *application.WebviewWindow, resized bool) {
	if c == nil || win == nil {
		return
	}
	c.mu.Lock()
	if !c.visible || time.Now().Before(c.syncIgnoreUntil) {
		c.mu.Unlock()
		return
	}
	docked := c.docked
	c.mu.Unlock()

	cur := win.Bounds()
	c.mu.Lock()
	c.lastBrowserBounds = cur
	if resized && cur.Width >= quickBrowserMinW {
		c.preferredWidth = cur.Width
	}
	if docked && !resized && c.mainWin != nil {
		mainBounds := c.mainWin.Bounds()
		expectedX := mainBounds.X + mainBounds.Width + quickBrowserDockGap
		dx := cur.X - expectedX
		if dx < 0 {
			dx = -dx
		}
		dy := cur.Y - mainBounds.Y
		if dy < 0 {
			dy = -dy
		}
		if dx > 28 || dy > 28 {
			c.docked = false
		}
	}
	c.mu.Unlock()
}

func (c *quickBrowserController) hideAndRestoreMain(win *application.WebviewWindow) {
	if win == nil {
		return
	}
	c.mu.Lock()
	shouldRestore := c.didAdjustMain
	savedBounds := c.savedMainBounds
	savedWasMax := c.savedMainWasMax
	expectedMain := c.dockedMainBounds
	c.visible = false
	c.didAdjustMain = false
	c.syncIgnoreUntil = time.Now().Add(450 * time.Millisecond)
	c.mu.Unlock()

	win.Hide()

	if shouldRestore && c.mainWin != nil && !c.mainWin.IsFullscreen() && !c.mainWin.IsMinimised() {
		if approxEqualRect(c.mainWin.Bounds(), expectedMain, 24) {
			if savedWasMax {
				c.mainWin.Maximise()
			} else if savedBounds.Width > 0 && savedBounds.Height > 0 {
				applyWindowRect(c.mainWin, savedBounds)
			}
		}
	}
	c.focusMainWindow()
}

func (c *quickBrowserController) hideWithoutRestoringMain() {
	if c == nil {
		return
	}
	c.mu.Lock()
	w := c.win
	wasVisible := c.visible
	c.visible = false
	c.mu.Unlock()
	if w != nil && wasVisible {
		c.invokeUI(func() {
			w.Hide()
		})
	}
}

func (c *quickBrowserController) Hide() {
	if c == nil {
		return
	}
	c.mu.Lock()
	w := c.win
	c.mu.Unlock()
	if w == nil {
		return
	}
	c.invokeUI(func() {
		c.hideAndRestoreMain(w)
	})
}

func (c *quickBrowserController) Close() {
	if c == nil {
		return
	}
	c.mu.Lock()
	c.closing = true
	w := c.win
	c.win = nil
	c.mu.Unlock()
	if w == nil {
		return
	}
	c.invokeUI(func() {
		w.Hide()
		w.Close()
	})
}

func (c *quickBrowserController) focusMainWindow() {
	if c.mainWin == nil {
		return
	}
	c.mainWin.Show()
	c.mainWin.Focus()
}

func (c *quickBrowserController) openCurrentInExternalBrowser() {
	c.mu.Lock()
	u := c.currentURL
	c.mu.Unlock()
	if u == "" || c.openExternal == nil {
		return
	}
	if safe, err := opener.ValidateURL(u); err == nil {
		_ = c.openExternal(safe)
	}
}

// HandleRawMessage processes authenticated messages posted from the preview
// window's Closed Shadow DOM control capsule or start page.
func (c *quickBrowserController) HandleRawMessage(win application.Window, message string, origin *application.OriginInfo) bool {
	if c == nil || win == nil || win.Name() != quickBrowserWindowName {
		return false
	}
	if origin != nil && !origin.IsMainFrame {
		return false
	}
	trimmed := strings.TrimSpace(message)
	if !strings.HasPrefix(trimmed, "{") {
		return false
	}
	var msg quickBrowserRawMessage
	if err := json.Unmarshal([]byte(trimmed), &msg); err != nil {
		return false
	}
	if msg.Marker != 1 {
		return false
	}
	if len(msg.Token) != len(c.nonce) || subtle.ConstantTimeCompare([]byte(msg.Token), []byte(c.nonce)) != 1 {
		return false
	}

	switch msg.Action {
	case "sync":
		pageURL := strings.TrimSpace(msg.URL)
		pageTitle := strings.TrimSpace(msg.Title)
		if pageURL != "" {
			if safe, err := opener.ValidateURL(pageURL); err == nil {
				c.mu.Lock()
				c.currentURL = safe
				c.currentTitle = pageTitle
				c.hasLoadedURL = true
				w := c.win
				c.mu.Unlock()
				if w != nil {
					title := formatQuickBrowserTitle(pageTitle, safe)
					c.invokeUI(func() {
						w.SetTitle(title)
					})
				}
			}
		}
		return true

	case "navigate":
		target, err := normalizeQuickBrowserURL(msg.URL)
		if err != nil {
			return true
		}
		c.mu.Lock()
		c.currentURL = target
		c.currentTitle = ""
		c.hasLoadedURL = true
		w := c.win
		c.mu.Unlock()
		if w != nil {
			title := formatQuickBrowserTitle("", target)
			c.invokeUI(func() {
				w.SetTitle(title)
				w.SetURL(target)
			})
		}
		return true

	case "open-external":
		raw := strings.TrimSpace(msg.URL)
		if raw == "" {
			c.mu.Lock()
			raw = c.currentURL
			c.mu.Unlock()
		}
		if safe, err := opener.ValidateURL(raw); err == nil && c.openExternal != nil {
			_ = c.openExternal(safe)
		}
		return true

	case "send-to-chat":
		raw := strings.TrimSpace(msg.URL)
		title := strings.TrimSpace(msg.Title)
		c.mu.Lock()
		if raw == "" {
			raw = c.currentURL
		}
		if title == "" {
			title = c.currentTitle
		}
		c.mu.Unlock()
		if safe, err := opener.ValidateURL(raw); err == nil && c.onSendToChat != nil {
			c.onSendToChat(safe, title)
			c.invokeUI(func() {
				c.focusMainWindow()
			})
		}
		return true

	case "close":
		c.Hide()
		return true
	}
	return false
}

func buildQuickBrowserStartPageHTML(nonce string) string {
	tokenJSON, _ := json.Marshal(nonce)
	return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>随手看网页 · Clowder AI</title>
<style>
  :root {
    color-scheme: light dark;
    --bg: #f6f4ef;
    --card: #ffffff;
    --ink: #1f2328;
    --muted: #656d76;
    --line: rgba(15, 23, 42, 0.11);
    --focus: #2563eb;
    --shadow: 0 10px 30px rgba(15, 23, 42, 0.06);
  }
  @media (prefers-color-scheme: dark) {
    :root {
      --bg: #17191d;
      --card: #21242a;
      --ink: #eef0f4;
      --muted: #9aa3b2;
      --line: rgba(255, 255, 255, 0.12);
      --focus: #60a5fa;
      --shadow: 0 12px 32px rgba(0, 0, 0, 0.36);
    }
  }
  * { box-sizing: border-box; }
  html, body {
    margin: 0;
    height: 100%;
    background: var(--bg);
    color: var(--ink);
    font-family: -apple-system, BlinkMacSystemFont, "Noto Sans SC", "Segoe UI", sans-serif;
    -webkit-font-smoothing: antialiased;
  }
  .wrap {
    min-height: 100%;
    display: flex;
    align-items: center;
    justify-content: center;
    padding: 32px 24px 72px;
  }
  .panel {
    width: 100%;
    max-width: 560px;
  }
  h1 {
    margin: 0 0 8px;
    font-size: 18px;
    font-weight: 600;
    letter-spacing: -0.01em;
  }
  p {
    margin: 0 0 18px;
    font-size: 13px;
    color: var(--muted);
    line-height: 1.5;
  }
  form {
    display: flex;
    align-items: center;
    gap: 8px;
    background: var(--card);
    border: 1px solid var(--line);
    border-radius: 12px;
    padding: 6px 6px 6px 14px;
    box-shadow: var(--shadow);
  }
  form:focus-within {
    border-color: var(--focus);
  }
  input {
    flex: 1;
    min-width: 0;
    border: 0;
    outline: 0;
    background: transparent;
    color: var(--ink);
    font-size: 14px;
    line-height: 28px;
  }
  button {
    border: 0;
    border-radius: 8px;
    padding: 0 14px;
    height: 32px;
    background: var(--ink);
    color: var(--card);
    font-size: 13px;
    font-weight: 500;
    cursor: pointer;
  }
  button:hover { opacity: 0.88; }
  .hint {
    margin-top: 12px;
    font-size: 12px;
    color: var(--muted);
  }
</style>
</head>
<body>
<div class="wrap">
  <div class="panel">
    <h1>随手看网页</h1>
    <p>输入任意网址直接预览，关闭窗口会自动保留登录态与浏览位置。</p>
    <form id="f">
      <input id="u" type="text" placeholder="github.com/... 或 localhost:3000" autocomplete="off" spellcheck="false" autofocus />
      <button type="submit">前往</button>
    </form>
    <div class="hint">提示：按 Ctrl/Cmd+L 可随时切换网址，按 Ctrl/Cmd+W 收起窗口。</div>
  </div>
</div>
<script>
(function(){
  const TOKEN = ` + string(tokenJSON) + `;
  function post(payload) {
    const raw = JSON.stringify(Object.assign({ __clowderQB: 1, token: TOKEN }, payload));
    try {
      if (window.webkit && window.webkit.messageHandlers && window.webkit.messageHandlers.external) {
        window.webkit.messageHandlers.external.postMessage(raw);
        return;
      }
      if (window.chrome && window.chrome.webview && typeof window.chrome.webview.postMessage === "function") {
        window.chrome.webview.postMessage(raw);
      }
    } catch (_) {}
  }
  const form = document.getElementById("f");
  const input = document.getElementById("u");
  form.addEventListener("submit", function(e) {
    e.preventDefault();
    const val = (input.value || "").trim();
    if (!val) return;
    post({ action: "navigate", url: val });
  });
  window.addEventListener("__clowder_qb_focus_url", function() {
    input.focus();
    input.select();
  });
})();
</script>
</body>
</html>`
}

func buildQuickBrowserOverlayJS(nonce string, isMac bool) string {
	tokenJSON, _ := json.Marshal(nonce)
	mod := "Ctrl+"
	if isMac {
		mod = "⌘"
	}
	modJSON, _ := json.Marshal(mod)
	return `(function(){
  if (!window.location || (window.location.protocol !== "http:" && window.location.protocol !== "https:")) return;
  if (document.getElementById("__clowder_qb_host")) return;

  const TOKEN = ` + string(tokenJSON) + `;
  const MOD = ` + string(modJSON) + `;

  function post(payload) {
    const raw = JSON.stringify(Object.assign({ __clowderQB: 1, token: TOKEN }, payload));
    try {
      if (window.webkit && window.webkit.messageHandlers && window.webkit.messageHandlers.external) {
        window.webkit.messageHandlers.external.postMessage(raw);
        return true;
      }
      if (window.chrome && window.chrome.webview && typeof window.chrome.webview.postMessage === "function") {
        window.chrome.webview.postMessage(raw);
        return true;
      }
    } catch (_) {}
    return false;
  }

  // Keep target="_blank" and window.open links working inside WKWebView instead of
  // silently dropping clicks when a webpage opens a new tab.
  if (!window.__clowderQBPatchLinks) {
    window.__clowderQBPatchLinks = true;
    document.addEventListener("click", function(e) {
      if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
      const el = e.target && e.target.closest ? e.target.closest("a[href]") : null;
      if (!el || el.hasAttribute("download")) return;
      const target = (el.getAttribute("target") || "").trim().toLowerCase();
      if (target !== "_blank") return;
      const href = el.href;
      if (!href || !/^https?:\/\//i.test(href)) return;
      e.preventDefault();
      window.location.href = href;
    }, true);

    const origOpen = window.open;
    window.open = function(url, target, features) {
      if (typeof url === "string" && /^https?:\/\//i.test(url.trim())) {
        window.location.href = url.trim();
        return window;
      }
      return origOpen ? origOpen.call(window, url, target, features) : null;
    };
  }

  const host = document.createElement("div");
  host.id = "__clowder_qb_host";
  host.style.cssText = "all:initial;position:fixed;inset:0;pointer-events:none;z-index:2147483647;";
  const shadow = host.attachShadow({ mode: "closed" });

  const style = document.createElement("style");
  style.textContent = ` + "`" + `
    :host {
      all: initial;
      font-family: -apple-system, BlinkMacSystemFont, "Noto Sans SC", "Segoe UI", sans-serif;
    }
    .bar {
      position: fixed;
      left: 50%;
      bottom: 14px;
      transform: translateX(-50%);
      display: flex;
      align-items: center;
      gap: 2px;
      height: 36px;
      padding: 0 6px;
      border-radius: 18px;
      background: rgba(252, 251, 249, 0.92);
      color: #1f2328;
      border: 1px solid rgba(15, 23, 42, 0.11);
      box-shadow: 0 8px 26px rgba(15, 23, 42, 0.14), 0 1px 2px rgba(15, 23, 42, 0.06);
      backdrop-filter: blur(16px);
      -webkit-backdrop-filter: blur(16px);
      pointer-events: auto;
      max-width: calc(100vw - 24px);
      transition: opacity 140ms ease, transform 140ms ease;
    }
    .bar.hidden { display: none; }
    .mini {
      position: fixed;
      right: 16px;
      bottom: 16px;
      width: 34px;
      height: 34px;
      border-radius: 17px;
      display: none;
      align-items: center;
      justify-content: center;
      background: rgba(252, 251, 249, 0.90);
      color: #1f2328;
      border: 1px solid rgba(15, 23, 42, 0.12);
      box-shadow: 0 6px 20px rgba(15, 23, 42, 0.14);
      backdrop-filter: blur(14px);
      -webkit-backdrop-filter: blur(14px);
      cursor: pointer;
      pointer-events: auto;
      padding: 0;
    }
    .mini.visible { display: flex; }
    .mini:hover { background: rgba(255, 255, 255, 0.98); }
    .btn {
      width: 28px;
      height: 28px;
      border: 0;
      border-radius: 14px;
      background: transparent;
      color: inherit;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      cursor: pointer;
      padding: 0;
      flex: 0 0 auto;
      opacity: 0.78;
      transition: background 110ms ease, opacity 110ms ease, color 110ms ease;
    }
    .btn:hover { background: rgba(15, 23, 42, 0.07); opacity: 1; }
    .btn:active { background: rgba(15, 23, 42, 0.12); }
    .btn.ok { color: #16a34a; opacity: 1; }
    .sep {
      width: 1px;
      height: 14px;
      background: rgba(15, 23, 42, 0.11);
      margin: 0 3px;
      flex: 0 0 auto;
    }
    .url-btn {
      border: 0;
      background: rgba(15, 23, 42, 0.04);
      color: inherit;
      height: 26px;
      padding: 0 10px;
      border-radius: 13px;
      font-size: 12px;
      line-height: 26px;
      max-width: 280px;
      min-width: 110px;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      cursor: text;
      text-align: left;
      font-family: inherit;
    }
    .url-btn:hover { background: rgba(15, 23, 42, 0.08); }
    .url-form { display: none; align-items: center; }
    .url-form.editing { display: flex; }
    .url-btn.editing { display: none; }
    .url-input {
      width: min(360px, 46vw);
      height: 26px;
      padding: 0 10px;
      border-radius: 13px;
      border: 1px solid rgba(37, 99, 235, 0.55);
      background: #ffffff;
      color: #1f2328;
      font-size: 12px;
      outline: 0;
      font-family: inherit;
    }
    svg { width: 14px; height: 14px; stroke: currentColor; fill: none; stroke-width: 1.9; stroke-linecap: round; stroke-linejoin: round; }
    @media (prefers-color-scheme: dark) {
      .bar, .mini {
        background: rgba(28, 30, 35, 0.90);
        color: #eef0f4;
        border-color: rgba(255, 255, 255, 0.13);
        box-shadow: 0 10px 28px rgba(0, 0, 0, 0.44);
      }
      .mini:hover { background: rgba(38, 41, 48, 0.96); }
      .btn:hover { background: rgba(255, 255, 255, 0.10); }
      .btn:active { background: rgba(255, 255, 255, 0.16); }
      .btn.ok { color: #4ade80; }
      .sep { background: rgba(255, 255, 255, 0.13); }
      .url-btn { background: rgba(255, 255, 255, 0.07); }
      .url-btn:hover { background: rgba(255, 255, 255, 0.12); }
      .url-input { background: #16181d; color: #eef0f4; border-color: rgba(96, 165, 250, 0.65); }
    }
  ` + "`" + `;
  shadow.appendChild(style);

  const ICONS = {
    back: '<svg viewBox="0 0 24 24"><path d="M15 18l-6-6 6-6"/></svg>',
    fwd: '<svg viewBox="0 0 24 24"><path d="M9 18l6-6-6-6"/></svg>',
    reload: '<svg viewBox="0 0 24 24"><path d="M21 12a9 9 0 1 1-2.64-6.36"/><path d="M21 3v6h-6"/></svg>',
    copy: '<svg viewBox="0 0 24 24"><rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>',
    check: '<svg viewBox="0 0 24 24"><path d="M20 6L9 17l-5-5"/></svg>',
    chat: '<svg viewBox="0 0 24 24"><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/></svg>',
    ext: '<svg viewBox="0 0 24 24"><path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"/><path d="M15 3h6v6"/><path d="M10 14L21 3"/></svg>',
    fold: '<svg viewBox="0 0 24 24"><path d="M6 9l6 6 6-6"/></svg>',
    globe: '<svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="9"/><path d="M3 12h18"/><path d="M12 3a14 14 0 0 1 0 18"/><path d="M12 3a14 14 0 0 0 0 18"/></svg>'
  };

  function makeBtn(icon, title, onClick) {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "btn";
    b.title = title;
    b.setAttribute("aria-label", title);
    b.innerHTML = icon;
    b.addEventListener("click", onClick);
    return b;
  }

  function flashCheck(btn, origIcon) {
    btn.classList.add("ok");
    btn.innerHTML = ICONS.check;
    clearTimeout(btn.__t);
    btn.__t = setTimeout(function() {
      btn.classList.remove("ok");
      btn.innerHTML = origIcon;
    }, 1200);
  }

  const bar = document.createElement("div");
  bar.className = "bar";

  const mini = document.createElement("button");
  mini.type = "button";
  mini.className = "mini";
  mini.title = "展开猫咖浏览控制条";
  mini.setAttribute("aria-label", "展开猫咖浏览控制条");
  mini.innerHTML = ICONS.globe;

  const btnBack = makeBtn(ICONS.back, "后退 (" + MOD + "[)", function() { window.history.back(); });
  const btnFwd = makeBtn(ICONS.fwd, "前进 (" + MOD + "])", function() { window.history.forward(); });
  const btnReload = makeBtn(ICONS.reload, "刷新 (" + MOD + "R)", function() { window.location.reload(); });

  const sep1 = document.createElement("span");
  sep1.className = "sep";

  const urlBtn = document.createElement("button");
  urlBtn.type = "button";
  urlBtn.className = "url-btn";
  urlBtn.title = "点击编辑网址 (" + MOD + "L)";

  const urlForm = document.createElement("form");
  urlForm.className = "url-form";
  const urlInput = document.createElement("input");
  urlInput.type = "text";
  urlInput.className = "url-input";
  urlInput.autocomplete = "off";
  urlInput.spellcheck = false;
  urlForm.appendChild(urlInput);

  const sep2 = document.createElement("span");
  sep2.className = "sep";

  const btnCopy = makeBtn(ICONS.copy, "复制当前链接", function() {
    const href = window.location.href;
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(href).then(function() { flashCheck(btnCopy, ICONS.copy); }).catch(function(){});
    }
  });

  const btnChat = makeBtn(ICONS.chat, "发回猫咖输入框", function() {
    post({ action: "send-to-chat", url: window.location.href, title: document.title || "" });
    flashCheck(btnChat, ICONS.chat);
  });

  const btnExt = makeBtn(ICONS.ext, "在默认浏览器中打开 (" + MOD + "O)", function() {
    post({ action: "open-external", url: window.location.href });
  });

  const btnFold = makeBtn(ICONS.fold, "收起控制条", function() {
    bar.classList.add("hidden");
    mini.classList.add("visible");
  });

  mini.addEventListener("click", function() {
    mini.classList.remove("visible");
    bar.classList.remove("hidden");
  });

  function formatDisplayURL(raw) {
    try {
      const u = new URL(raw);
      const path = (u.pathname && u.pathname !== "/") ? u.pathname : "";
      return u.host + path;
    } catch (_) {
      return raw;
    }
  }

  function startEdit() {
    mini.classList.remove("visible");
    bar.classList.remove("hidden");
    urlInput.value = window.location.href;
    urlBtn.classList.add("editing");
    urlForm.classList.add("editing");
    urlInput.focus();
    urlInput.select();
  }

  function stopEdit() {
    urlBtn.classList.remove("editing");
    urlForm.classList.remove("editing");
  }

  urlBtn.addEventListener("click", startEdit);
  urlInput.addEventListener("blur", stopEdit);
  urlInput.addEventListener("keydown", function(e) {
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      stopEdit();
    }
  });
  urlForm.addEventListener("submit", function(e) {
    e.preventDefault();
    const val = (urlInput.value || "").trim();
    stopEdit();
    if (!val) return;
    post({ action: "navigate", url: val });
  });

  window.addEventListener("__clowder_qb_focus_url", startEdit);

  bar.appendChild(btnBack);
  bar.appendChild(btnFwd);
  bar.appendChild(btnReload);
  bar.appendChild(sep1);
  bar.appendChild(urlBtn);
  bar.appendChild(urlForm);
  bar.appendChild(sep2);
  bar.appendChild(btnCopy);
  bar.appendChild(btnChat);
  bar.appendChild(btnExt);
  bar.appendChild(btnFold);

  shadow.appendChild(bar);
  shadow.appendChild(mini);

  let lastSynced = "";
  function syncState() {
    const href = window.location.href;
    const title = document.title || "";
    urlBtn.textContent = formatDisplayURL(href);
    const key = href + "\n" + title;
    if (key !== lastSynced) {
      lastSynced = key;
      post({ action: "sync", url: href, title: title });
    }
  }

  function mount() {
    const parent = document.documentElement || document.body;
    if (!parent || document.getElementById("__clowder_qb_host")) return;
    parent.appendChild(host);
    syncState();
  }

  if (document.documentElement) {
    mount();
  } else {
    document.addEventListener("DOMContentLoaded", mount, { once: true });
  }

  // Track SPA navigations & title updates (GitHub Turbo, Next.js, etc.).
  const origPush = history.pushState;
  const origReplace = history.replaceState;
  if (origPush) {
    history.pushState = function() {
      const r = origPush.apply(this, arguments);
      setTimeout(syncState, 0);
      return r;
    };
  }
  if (origReplace) {
    history.replaceState = function() {
      const r = origReplace.apply(this, arguments);
      setTimeout(syncState, 0);
      return r;
    };
  }
  window.addEventListener("popstate", syncState);
  window.addEventListener("hashchange", syncState);

  try {
    const titleEl = document.querySelector("title");
    if (titleEl && typeof MutationObserver !== "undefined") {
      new MutationObserver(syncState).observe(titleEl, { childList: true, characterData: true, subtree: true });
    }
  } catch (_) {}
})();`
}
