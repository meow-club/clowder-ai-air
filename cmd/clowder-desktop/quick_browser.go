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
	quickBrowserWindowName       = "quick-browser"
	quickBrowserDefaultW         = 580
	quickBrowserMinAutoW         = 480
	quickBrowserMaxAutoW         = 680
	quickBrowserDefaultH         = 860
	quickBrowserMinW             = 420
	quickBrowserMinH             = 360
	quickBrowserDockGap          = 8
	quickBrowserMacRailH         = 38
	quickBrowserMacMultiTabRailH = 70
	quickBrowserMaxURLLen        = 4096
)

func quickBrowserDefaultWindowTitle() string {
	return dt("随手看网页 · Clowder AI", "Quick Browser · Clowder AI")
}

var quickBrowserDetachedSeq atomic.Uint64

type quickBrowserChromeAction struct {
	Action string
	TabID  int
	URL    string
	Title  string
}

type quickBrowserChromeHost interface {
	Attach(win *application.WebviewWindow, appear desktopWindowAppearance, initialURL, pageHelperJS, startPageHTML string, onAction func(quickBrowserChromeAction)) bool
	OpenTab(rawURL string, forceNew bool) int
	SelectTab(tabID int)
	SelectTabByIndex(index int)
	CycleTab(delta int)
	CloseTab(tabID int) int
	NavigateActive(rawURL string)
	SyncFromPage() (pageURL, pageTitle string, canBack, canFwd bool, tabCount int)
	SetAppearance(appear desktopWindowAppearance)
	FocusAddressBar()
	GoBack()
	GoForward()
	Reload()
	Close()
}

type quickBrowserDockedLayout struct {
	NextMain     application.Rect
	Browser      application.Rect
	MainAdjusted bool
	Docked       bool
}

type quickBrowserOpener interface {
	Open(rawURL string) error
	Hide()
	SetAppearance(req desktopWindowAppearance)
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

	windowName   string
	detached     bool
	onClosed     func()
	nonce        string
	overlayJS    string
	pageHelperJS string

	mu                sync.Mutex
	win               *application.WebviewWindow
	chromeHost        quickBrowserChromeHost
	detachedCtrls     map[*quickBrowserController]struct{}
	appearance        desktopWindowAppearance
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
		app:           app,
		mainWin:       mainWin,
		quitting:      quitting,
		openExternal:  openExternal,
		onSendToChat:  onSendToChat,
		windowName:    quickBrowserWindowName,
		detachedCtrls: make(map[*quickBrowserController]struct{}),
		nonce:         nonce,
		appearance: desktopWindowAppearance{
			Dark:            false,
			BackgroundColor: "#f5f1ea",
		},
		overlayJS:    buildQuickBrowserOverlayJS(nonce, runtime.GOOS == "darwin"),
		pageHelperJS: buildQuickBrowserPageHelperJS(nonce),
	}
	if mainWin != nil {
		follow := func(_ *application.WindowEvent) {
			ctrl.followMainWindow()
		}
		mainWin.OnWindowEvent(events.Common.WindowDidMove, follow)
		mainWin.OnWindowEvent(events.Common.WindowDidResize, follow)
		mainWin.OnWindowEvent(events.Common.WindowFullscreen, func(_ *application.WindowEvent) {
			ctrl.onMainFullscreenChanged(true)
		})
		mainWin.OnWindowEvent(events.Common.WindowUnFullscreen, func(_ *application.WindowEvent) {
			ctrl.onMainFullscreenChanged(false)
		})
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

func screenBoundsForWindow(w *application.WebviewWindow) application.Rect {
	if w == nil {
		return application.Rect{}
	}
	if sc, err := w.GetScreen(); err == nil && sc != nil {
		if sc.Bounds.Width > 0 && sc.Bounds.Height > 0 {
			return sc.Bounds
		}
		if sc.WorkArea.Width > 0 && sc.WorkArea.Height > 0 {
			return sc.WorkArea
		}
	}
	return application.Rect{}
}

// computeQuickBrowserFullscreenLayout places the Quick Browser cleanly as a
// right-side floating panel inside a macOS/Windows Fullscreen Space without
// covering the left chat pane or forcing the app out of fullscreen.
func computeQuickBrowserFullscreenLayout(
	screen application.Rect,
	preferredBrowserW int,
	browserMinW int,
) application.Rect {
	const inset = 12
	if screen.Width <= 0 || screen.Height <= 0 {
		return application.Rect{X: 120, Y: 40, Width: quickBrowserDefaultW, Height: quickBrowserDefaultH}
	}
	maxW := (screen.Width * 75) / 100
	if maxW < browserMinW {
		maxW = screen.Width - inset*2
	}
	w := preferredBrowserW
	if w <= 0 {
		w = (screen.Width * 44) / 100
		if w < 520 {
			w = 520
		}
		if w > 760 {
			w = 760
		}
	}
	if w < browserMinW {
		w = browserMinW
	}
	if w > maxW {
		w = maxW
	}
	h := screen.Height - inset*2
	if h < quickBrowserMinH {
		h = screen.Height
	}
	x := screen.X + screen.Width - w - inset
	if x < screen.X+inset {
		x = screen.X + inset
	}
	y := screen.Y + inset
	return application.Rect{X: x, Y: y, Width: w, Height: h}
}

func buildQuickBrowserWindowOptionsForOS(
	goos string,
	initialURL string,
	appear desktopWindowAppearance,
	nonce string,
	overlayJS string,
	keyBindings map[string]func(window application.Window),
) application.WebviewWindowOptions {
	bg := application.NewRGB(245, 241, 234)
	if r, g, b, err := parseHexRGB(appear.BackgroundColor); err == nil {
		bg = application.NewRGB(r, g, b)
	} else if appear.Dark {
		bg = application.NewRGB(28, 27, 25)
	}

	opts := application.WebviewWindowOptions{
		Name:             quickBrowserWindowName,
		Title:            formatQuickBrowserTitle("", initialURL),
		Width:            quickBrowserDefaultW,
		Height:           quickBrowserDefaultH,
		MinWidth:         quickBrowserMinW,
		MinHeight:        quickBrowserMinH,
		Frameless:        supportsCustomTitlebarForOS(goos),
		BackgroundColour: bg,
		Mac: application.MacWindow{
			CornerType: application.MacWindowCornerTypeRounded,
			// Use NSPanel + FullScreenAuxiliary|MoveToActiveSpace so opening the
			// Quick Browser while the main window is in a macOS Fullscreen Space
			// overlays cleanly in the active Space instead of triggering a black
			// FullScreenPrimary Space transition.
			WindowClass:        application.MacWindowClassPanel,
			CollectionBehavior: application.MacWindowCollectionBehaviorMoveToActiveSpace | application.MacWindowCollectionBehaviorFullScreenAuxiliary,
		},
		Windows: application.WindowsWindow{
			Theme:                             application.SystemDefault,
			DisableFramelessWindowDecorations: false,
			NonClientRegionSupport:            true,
		},
		JS:          overlayJS + "\n" + buildQuickBrowserThemeSyncJS(appear),
		KeyBindings: keyBindings,
	}
	if initialURL != "" {
		opts.URL = initialURL
	} else {
		opts.HTML = buildQuickBrowserStartPageHTML(nonce, goos == "darwin", appear, true)
	}
	return opts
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
	return quickBrowserDefaultWindowTitle()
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
			c.mu.Lock()
			ch := c.chromeHost
			alreadyVisible := c.visible
			c.mu.Unlock()
			if target != "" {
				existing.SetTitle(formatQuickBrowserTitle("", target))
				if ch != nil {
					ch.OpenTab(target, false)
				} else {
					existing.SetURL(target)
				}
			}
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
	appear := c.appearance
	c.mu.Unlock()

	chromeHost := newPlatformQuickBrowserChromeHost()
	hasPlatformChrome := chromeHost != nil

	keyBindings := map[string]func(window application.Window){
		"CmdOrCtrl+W": func(_ application.Window) {
			c.closeActiveTabOrWindow()
		},
		"CmdOrCtrl+T": func(_ application.Window) {
			c.mu.Lock()
			ch := c.chromeHost
			c.mu.Unlock()
			if ch != nil {
				ch.OpenTab("", true)
				ch.FocusAddressBar()
			}
		},
		"CmdOrCtrl+R": func(w application.Window) {
			c.mu.Lock()
			ch := c.chromeHost
			c.mu.Unlock()
			if ch != nil {
				ch.Reload()
				return
			}
			if ww, ok := w.(*application.WebviewWindow); ok {
				ww.Reload()
			}
		},
		"CmdOrCtrl+L": func(w application.Window) {
			c.mu.Lock()
			ch := c.chromeHost
			c.mu.Unlock()
			if ch != nil {
				ch.FocusAddressBar()
				return
			}
			if ww, ok := w.(*application.WebviewWindow); ok {
				ww.ExecJS("window.dispatchEvent(new CustomEvent('__clowder_qb_focus_url'));")
			}
		},
		"CmdOrCtrl+[": func(w application.Window) {
			c.mu.Lock()
			ch := c.chromeHost
			c.mu.Unlock()
			if ch != nil {
				ch.GoBack()
				return
			}
			if ww, ok := w.(*application.WebviewWindow); ok {
				ww.ExecJS("window.history.back();")
			}
		},
		"CmdOrCtrl+]": func(w application.Window) {
			c.mu.Lock()
			ch := c.chromeHost
			c.mu.Unlock()
			if ch != nil {
				ch.GoForward()
				return
			}
			if ww, ok := w.(*application.WebviewWindow); ok {
				ww.ExecJS("window.history.forward();")
			}
		},
		"CmdOrCtrl+O": func(_ application.Window) {
			c.openCurrentInExternalBrowser()
		},
		"Ctrl+Tab": func(_ application.Window) {
			c.mu.Lock()
			ch := c.chromeHost
			c.mu.Unlock()
			if ch != nil {
				ch.CycleTab(1)
				c.syncNativeChromeFromPage()
			}
		},
		"Ctrl+Shift+Tab": func(_ application.Window) {
			c.mu.Lock()
			ch := c.chromeHost
			c.mu.Unlock()
			if ch != nil {
				ch.CycleTab(-1)
				c.syncNativeChromeFromPage()
			}
		},
	}
	for i := 1; i <= 9; i++ {
		idx := i - 1
		if i == 9 {
			idx = -1
		}
		keyBindings[fmt.Sprintf("CmdOrCtrl+%d", i)] = func(_ application.Window) {
			c.mu.Lock()
			ch := c.chromeHost
			c.mu.Unlock()
			if ch != nil {
				ch.SelectTabByIndex(idx)
				c.syncNativeChromeFromPage()
			}
		}
	}

	injectedJS := c.overlayJS
	if hasPlatformChrome {
		injectedJS = c.pageHelperJS
	}
	startHTMLNoRail := buildQuickBrowserStartPageHTML(c.nonce, runtime.GOOS == "darwin", appear, false)
	opts := buildQuickBrowserWindowOptionsForOS(runtime.GOOS, initialURL, appear, c.nonce, injectedJS, keyBindings)
	if c.windowName != "" {
		opts.Name = c.windowName
	}
	if initialURL == "" && hasPlatformChrome {
		opts.HTML = startHTMLNoRail
	}

	win := c.app.Window.NewWithOptions(opts)

	attachedChrome := false
	if chromeHost != nil {
		attachedChrome = chromeHost.Attach(win, appear, initialURL, c.pageHelperJS, startHTMLNoRail, c.handleChromeAction)
		if !attachedChrome {
			chromeHost = nil
		}
	}

	// Re-inject the idempotent script after every navigation so target="_blank"
	// patching, quiet scrollbars, and (when using fallback overlay) the topbar
	// survive cross-origin hops.
	reinject := func(_ *application.WindowEvent) {
		c.mu.Lock()
		curAppear := c.appearance
		ch := c.chromeHost
		c.mu.Unlock()
		if ch != nil {
			win.ExecJS(c.pageHelperJS + "\n" + buildQuickBrowserThemeSyncJS(curAppear))
			c.syncNativeChromeFromPage()
			return
		}
		win.ExecJS(c.overlayJS + "\n" + buildQuickBrowserThemeSyncJS(curAppear))
	}
	win.OnWindowEvent(events.Mac.WebViewDidCommitNavigation, func(_ *application.WindowEvent) {
		c.syncNativeChromeFromPage()
	})
	win.OnWindowEvent(events.Mac.WebViewDidFinishNavigation, reinject)
	win.OnWindowEvent(events.Windows.WebViewNavigationCompleted, reinject)

	// Track user's resized width and automatically undock if dragged away manually.
	win.OnWindowEvent(events.Common.WindowDidResize, func(_ *application.WindowEvent) {
		c.onBrowserGeometryChanged(win, true)
	})
	win.OnWindowEvent(events.Common.WindowDidMove, func(_ *application.WindowEvent) {
		c.onBrowserGeometryChanged(win, false)
	})

	// Docked companion window hides on close (instant reopen + restores main window);
	// detached independent browser windows close and tear down cleanly.
	win.RegisterHook(events.Common.WindowClosing, func(e *application.WindowEvent) {
		c.mu.Lock()
		forceClose := c.detached || c.closing || (c.quitting != nil && c.quitting.Load())
		c.mu.Unlock()
		if !forceClose {
			e.Cancel()
			c.hideAndRestoreMain(win)
			return
		}
		if c.detached {
			c.cleanupDetachedResources()
		}
	})

	c.mu.Lock()
	if c.closing {
		c.mu.Unlock()
		if chromeHost != nil {
			chromeHost.Close()
		}
		win.Close()
		return
	}
	c.win = win
	c.chromeHost = chromeHost
	c.mu.Unlock()

	if c.detached {
		c.showDetachedWindow(win)
		return
	}
	c.dockAndShow(win, false)
}

func (c *quickBrowserController) showDetachedWindow(win *application.WebviewWindow) {
	if win == nil {
		return
	}
	c.mu.Lock()
	c.visible = true
	c.docked = false
	c.didAdjustMain = false
	c.mu.Unlock()

	isFS := c.mainWin != nil && c.mainWin.IsFullscreen()
	win.SetAlwaysOnTop(isFS)
	if isFS {
		fsRect := computeQuickBrowserFullscreenLayout(screenBoundsForWindow(c.mainWin), 660, quickBrowserMinW)
		fsRect.X -= 28
		fsRect.Y += 20
		applyWindowRect(win, fsRect)
	} else {
		win.SetSize(820, 760)
		win.Center()
	}
	win.Show()
	win.Focus()
}

func (c *quickBrowserController) cleanupDetachedResources() {
	c.mu.Lock()
	ch := c.chromeHost
	onClosed := c.onClosed
	c.chromeHost = nil
	c.win = nil
	c.visible = false
	c.closing = true
	c.onClosed = nil
	c.mu.Unlock()
	if ch != nil {
		ch.Close()
	}
	if onClosed != nil {
		onClosed()
	}
}

func (c *quickBrowserController) closeActiveTabOrWindow() {
	c.mu.Lock()
	ch := c.chromeHost
	c.mu.Unlock()
	if ch != nil {
		_, _, _, _, tabCount := ch.SyncFromPage()
		if tabCount > 1 {
			// Close only the currently active tab by reading active ID via 0 sentinel:
			// chromeHost.CloseTab(-1) isn't used; pass active tab via JS or read state.
			if remaining := ch.CloseTab(0); remaining > 0 {
				c.syncNativeChromeFromPage()
				return
			}
		}
	}
	if c.detached {
		c.Close()
		return
	}
	c.Hide()
}

func (c *quickBrowserController) spawnDetachedWindow(rawURL string) {
	if c == nil || c.app == nil {
		return
	}
	seq := quickBrowserDetachedSeq.Add(1)
	nonce, err := generateBridgeToken()
	if err != nil {
		nonce = fmt.Sprintf("clowder-qb-detached-%d", seq)
	}
	c.mu.Lock()
	appear := c.appearance
	c.mu.Unlock()

	child := &quickBrowserController{
		app:           c.app,
		mainWin:       c.mainWin,
		quitting:      c.quitting,
		openExternal:  c.openExternal,
		onSendToChat:  c.onSendToChat,
		windowName:    fmt.Sprintf("%s-detached-%d", quickBrowserWindowName, seq),
		detached:      true,
		detachedCtrls: make(map[*quickBrowserController]struct{}),
		nonce:         nonce,
		appearance:    appear,
		overlayJS:     buildQuickBrowserOverlayJS(nonce, runtime.GOOS == "darwin"),
		pageHelperJS:  buildQuickBrowserPageHelperJS(nonce),
	}
	child.onClosed = func() {
		c.mu.Lock()
		delete(c.detachedCtrls, child)
		c.mu.Unlock()
	}
	c.mu.Lock()
	if c.detachedCtrls == nil {
		c.detachedCtrls = make(map[*quickBrowserController]struct{})
	}
	c.detachedCtrls[child] = struct{}{}
	c.mu.Unlock()

	_ = child.Open(rawURL)
}

func (c *quickBrowserController) syncNativeChromeFromPage() {
	c.mu.Lock()
	ch := c.chromeHost
	w := c.win
	c.mu.Unlock()
	if ch == nil {
		return
	}
	pageURL, pageTitle, _, _, _ := ch.SyncFromPage()
	if pageURL != "" {
		if safe, err := opener.ValidateURL(pageURL); err == nil {
			c.mu.Lock()
			c.currentURL = safe
			c.currentTitle = pageTitle
			c.hasLoadedURL = true
			c.mu.Unlock()
			if w != nil {
				title := formatQuickBrowserTitle(pageTitle, safe)
				c.invokeUI(func() {
					w.SetTitle(title)
				})
			}
		}
	}
}

func (c *quickBrowserController) handleChromeAction(act quickBrowserChromeAction) {
	switch act.Action {
	case "tab-state":
		pageURL := strings.TrimSpace(act.URL)
		pageTitle := strings.TrimSpace(act.Title)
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
	case "navigate":
		target, err := normalizeQuickBrowserURL(act.URL)
		if err != nil {
			return
		}
		c.mu.Lock()
		c.currentURL = target
		c.currentTitle = ""
		c.hasLoadedURL = true
		w := c.win
		ch := c.chromeHost
		c.mu.Unlock()
		if ch != nil {
			ch.NavigateActive(target)
		} else if w != nil {
			c.invokeUI(func() {
				w.SetURL(target)
			})
		}
		if w != nil {
			title := formatQuickBrowserTitle("", target)
			c.invokeUI(func() {
				w.SetTitle(title)
			})
		}
	case "new-tab":
		target := ""
		if trimmed := strings.TrimSpace(act.URL); trimmed != "" {
			normalized, err := normalizeQuickBrowserURL(trimmed)
			if err != nil {
				return
			}
			target = normalized
		}
		c.mu.Lock()
		ch := c.chromeHost
		c.mu.Unlock()
		if ch != nil {
			ch.OpenTab(target, target == "")
			if target == "" {
				ch.FocusAddressBar()
			}
			c.syncNativeChromeFromPage()
		}
	case "select-tab":
		c.mu.Lock()
		ch := c.chromeHost
		c.mu.Unlock()
		if ch != nil {
			ch.SelectTab(act.TabID)
			c.syncNativeChromeFromPage()
		}
	case "close-tab":
		c.mu.Lock()
		ch := c.chromeHost
		c.mu.Unlock()
		if ch != nil {
			if remaining := ch.CloseTab(act.TabID); remaining > 0 {
				c.syncNativeChromeFromPage()
				return
			}
		}
		if c.detached {
			c.Close()
			return
		}
		c.Hide()
	case "detach":
		raw := strings.TrimSpace(act.URL)
		if raw == "" {
			c.mu.Lock()
			raw = c.currentURL
			c.mu.Unlock()
		}
		target := ""
		if raw != "" {
			if safe, err := opener.ValidateURL(raw); err == nil {
				target = safe
			}
		}
		c.spawnDetachedWindow(target)
		c.mu.Lock()
		ch := c.chromeHost
		c.mu.Unlock()
		if ch != nil {
			if remaining := ch.CloseTab(act.TabID); remaining > 0 {
				c.syncNativeChromeFromPage()
				return
			}
		}
		if !c.detached {
			c.Hide()
		}
	case "open-external":
		raw := strings.TrimSpace(act.URL)
		if raw == "" {
			c.mu.Lock()
			raw = c.currentURL
			c.mu.Unlock()
		}
		if safe, err := opener.ValidateURL(raw); err == nil && c.openExternal != nil {
			_ = c.openExternal(safe)
		}
	case "send-to-chat":
		raw := strings.TrimSpace(act.URL)
		title := strings.TrimSpace(act.Title)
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
	case "close":
		if c.detached {
			c.Close()
			return
		}
		c.Hide()
	}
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
		win.SetAlwaysOnTop(false)
		applyWindowRect(win, layout.Browser)
		win.Show()
		win.Focus()
		return
	}

	// Main window is in fullscreen (or minimised/unavailable): overlay the
	// preview panel cleanly on the right side of the active display inside the
	// Fullscreen Space and keep it above the fullscreen main window while open.
	c.mu.Lock()
	prefW := c.preferredWidth
	c.syncIgnoreUntil = time.Now().Add(500 * time.Millisecond)
	c.visible = true
	c.docked = false
	c.didAdjustMain = false
	c.mu.Unlock()

	isFS := c.mainWin != nil && c.mainWin.IsFullscreen()
	win.SetAlwaysOnTop(isFS)
	if isFS {
		fsRect := computeQuickBrowserFullscreenLayout(screenBoundsForWindow(c.mainWin), prefW, quickBrowserMinW)
		c.mu.Lock()
		c.lastBrowserBounds = fsRect
		c.mu.Unlock()
		applyWindowRect(win, fsRect)
	} else {
		win.Center()
	}
	win.Show()
	win.Focus()
}

func (c *quickBrowserController) onMainFullscreenChanged(fullscreen bool) {
	if c == nil {
		return
	}
	c.mu.Lock()
	win := c.win
	vis := c.visible
	c.mu.Unlock()
	if win == nil || !vis {
		return
	}
	c.invokeUI(func() {
		if fullscreen {
			c.dockAndShow(win, false)
			return
		}
		win.SetAlwaysOnTop(false)
		c.dockAndShow(win, false)
	})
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

// SetAppearance mirrors the main Clowder window's active shell surface & dark
// mode onto the Quick Browser backing colour and unified top rail.
func (c *quickBrowserController) SetAppearance(req desktopWindowAppearance) {
	if c == nil {
		return
	}
	normalized := normalizeQuickBrowserAppearance(req)
	c.mu.Lock()
	c.appearance = normalized
	w := c.win
	ch := c.chromeHost
	children := make([]*quickBrowserController, 0, len(c.detachedCtrls))
	for child := range c.detachedCtrls {
		children = append(children, child)
	}
	c.mu.Unlock()
	for _, child := range children {
		child.SetAppearance(normalized)
	}
	if ch != nil {
		ch.SetAppearance(normalized)
	}
	if w == nil {
		return
	}
	syncJS := buildQuickBrowserThemeSyncJS(normalized)
	r, g, b, err := parseHexRGB(normalized.BackgroundColor)
	c.invokeUI(func() {
		if err == nil {
			w.SetBackgroundColour(application.NewRGB(r, g, b))
		}
		w.ExecJS(syncJS)
	})
}

func normalizeQuickBrowserAppearance(req desktopWindowAppearance) desktopWindowAppearance {
	bg := strings.TrimSpace(req.BackgroundColor)
	if _, _, _, err := parseHexRGB(bg); err != nil {
		if req.Dark {
			bg = "#1c1b19"
		} else {
			bg = "#f5f1ea"
		}
	}
	return desktopWindowAppearance{
		Dark:            req.Dark,
		BackgroundColor: bg,
	}
}

func buildQuickBrowserThemeSyncJS(req desktopWindowAppearance) string {
	norm := normalizeQuickBrowserAppearance(req)
	payload, _ := json.Marshal(map[string]any{
		"dark":  norm.Dark,
		"shell": norm.BackgroundColor,
	})
	return "window.dispatchEvent(new CustomEvent('__clowder_qb_theme',{detail:" + string(payload) + "}));"
}

func (c *quickBrowserController) Close() {
	if c == nil {
		return
	}
	c.mu.Lock()
	c.closing = true
	w := c.win
	ch := c.chromeHost
	children := make([]*quickBrowserController, 0, len(c.detachedCtrls))
	for child := range c.detachedCtrls {
		children = append(children, child)
	}
	c.detachedCtrls = nil
	c.win = nil
	c.chromeHost = nil
	c.mu.Unlock()
	for _, child := range children {
		child.Close()
	}
	if ch != nil {
		ch.Close()
	}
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
// window's Closed Shadow DOM control capsule, page helper, or start page.
func (c *quickBrowserController) HandleRawMessage(win application.Window, message string, origin *application.OriginInfo) bool {
	if c == nil || win == nil {
		return false
	}
	expectedName := c.windowName
	if expectedName == "" {
		expectedName = quickBrowserWindowName
	}
	if win.Name() != expectedName {
		c.mu.Lock()
		children := make([]*quickBrowserController, 0, len(c.detachedCtrls))
		for child := range c.detachedCtrls {
			children = append(children, child)
		}
		c.mu.Unlock()
		for _, child := range children {
			if child.HandleRawMessage(win, message, origin) {
				return true
			}
		}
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
				ch := c.chromeHost
				c.mu.Unlock()
				if ch != nil {
					c.syncNativeChromeFromPage()
				}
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
		ch := c.chromeHost
		c.mu.Unlock()
		if ch != nil {
			ch.NavigateActive(target)
		} else if w != nil {
			title := formatQuickBrowserTitle("", target)
			c.invokeUI(func() {
				w.SetTitle(title)
				w.SetURL(target)
			})
		}
		return true

	case "new-tab":
		target, err := normalizeQuickBrowserURL(msg.URL)
		if err != nil {
			return true
		}
		c.mu.Lock()
		ch := c.chromeHost
		w := c.win
		c.mu.Unlock()
		if ch != nil {
			ch.OpenTab(target, false)
			c.syncNativeChromeFromPage()
		} else if w != nil {
			c.invokeUI(func() {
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

func buildQuickBrowserStartPageHTML(nonce string, isMac bool, appear desktopWindowAppearance, includeRail bool) string {
	tokenJSON, _ := json.Marshal(nonce)
	norm := normalizeQuickBrowserAppearance(appear)
	railH := 36
	mod := "Ctrl+"
	if isMac {
		railH = quickBrowserMacRailH
		mod = "⌘"
	}
	darkAttr := ""
	if norm.Dark {
		darkAttr = ` data-theme="dark"`
	}
	langAttr := string(currentDesktopLocale())
	railTitle := dt("随手看网页", "Quick Browser")
	closeLabel := dt("收起窗口", "Hide window")
	docTitle := quickBrowserDefaultWindowTitle()
	startDesc := dt(
		"输入任意网址在右侧并排预览，收起后会自动保留登录态与位置。",
		"Enter any URL to preview side-by-side. Login state and position are preserved when hidden.",
	)
	urlPlaceholder := dt("github.com/... 或 localhost:3000", "github.com/... or localhost:3000")
	goLabel := dt("前往", "Go")
	hintText := dt(
		fmt.Sprintf("按 %sL 随时编辑网址 · 按 %sW 收起", mod, mod),
		fmt.Sprintf("Press %sL to edit URL · Press %sW to hide", mod, mod),
	)
	railHTML := ""
	wrapOffset := 0
	if includeRail {
		wrapOffset = railH
		railHTML = fmt.Sprintf(`<header class="rail" id="rail">
  <span class="rail-title">%s</span>
  <button type="button" class="rail-btn" id="close" title="%s (%sW)" aria-label="%s">
    <svg viewBox="0 0 24 24"><path d="M18 6L6 18"/><path d="M6 6l12 12"/></svg>
  </button>
</header>`, railTitle, closeLabel, mod, closeLabel)
	}
	return fmt.Sprintf(`<!doctype html>
<html lang="%s"%s>
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>%s</title>
<style>
  :root {
    --shell: %s;
    --paper: #ffffff;
    --ink: #2d2823;
    --ink-2: #5a5147;
    --ink-3: #8a7f73;
    --line: rgba(55, 53, 47, 0.10);
    --btn-hover: rgba(74, 56, 38, 0.075);
    --focus: rgba(55, 53, 47, 0.28);
    --shadow: 0 8px 24px rgba(45, 40, 35, 0.05);
  }
  :root[data-theme="dark"] {
    --paper: #23211e;
    --ink: #f2ede6;
    --ink-2: #c4bdb4;
    --ink-3: #928a80;
    --line: rgba(255, 255, 255, 0.10);
    --btn-hover: rgba(255, 244, 232, 0.09);
    --focus: rgba(255, 244, 232, 0.28);
    --shadow: 0 10px 28px rgba(0, 0, 0, 0.34);
  }
  * { box-sizing: border-box; }
  ::-webkit-scrollbar, *::-webkit-scrollbar { width: 8px; height: 8px; }
  ::-webkit-scrollbar-track, ::-webkit-scrollbar-corner, *::-webkit-scrollbar-track, *::-webkit-scrollbar-corner { background: transparent; }
  ::-webkit-scrollbar-button, *::-webkit-scrollbar-button { display: none; width: 0; height: 0; }
  ::-webkit-scrollbar-thumb, *::-webkit-scrollbar-thumb {
    background-color: rgba(74, 56, 38, 0.16);
    background-clip: content-box;
    border: 2px solid transparent;
    border-radius: 999px;
    min-height: 32px;
    min-width: 32px;
  }
  ::-webkit-scrollbar-thumb:hover, *::-webkit-scrollbar-thumb:hover { background-color: rgba(74, 56, 38, 0.30); border-width: 1px; }
  :root[data-theme="dark"] ::-webkit-scrollbar-thumb, :root[data-theme="dark"]::-webkit-scrollbar-thumb { background-color: rgba(255, 244, 232, 0.16); }
  :root[data-theme="dark"] ::-webkit-scrollbar-thumb:hover, :root[data-theme="dark"]::-webkit-scrollbar-thumb:hover { background-color: rgba(255, 244, 232, 0.30); }
  html, body {
    margin: 0;
    height: 100%%;
    background: var(--shell);
    color: var(--ink);
    font-family: -apple-system, BlinkMacSystemFont, "Noto Sans SC", "Segoe UI", sans-serif;
    -webkit-font-smoothing: antialiased;
  }
  .rail {
    height: %dpx;
    padding: 0 10px;
    display: flex;
    align-items: center;
    justify-content: space-between;
    border-bottom: 1px solid var(--line);
    user-select: none;
    -webkit-app-region: drag;
    app-region: drag;
  }
  .rail-title {
    font-size: 12px;
    font-weight: 500;
    color: var(--ink-2);
    padding-left: 4px;
  }
  .rail-btn {
    width: 26px;
    height: 26px;
    border: 0;
    border-radius: 6px;
    background: transparent;
    color: var(--ink-2);
    display: inline-flex;
    align-items: center;
    justify-content: center;
    cursor: pointer;
    -webkit-app-region: no-drag;
    app-region: no-drag;
  }
  .rail-btn:hover { background: var(--btn-hover); color: var(--ink); }
  .rail-btn svg { width: 14px; height: 14px; stroke: currentColor; fill: none; stroke-width: 1.8; stroke-linecap: round; stroke-linejoin: round; }
  .wrap {
    min-height: calc(100%% - %dpx);
    display: flex;
    align-items: center;
    justify-content: center;
    padding: 28px 24px 64px;
  }
  .panel { width: 100%%; max-width: 460px; }
  h1 { margin: 0 0 6px; font-size: 16px; font-weight: 600; letter-spacing: -0.01em; }
  p { margin: 0 0 16px; font-size: 12.5px; color: var(--ink-3); line-height: 1.5; }
  form {
    display: flex;
    align-items: center;
    gap: 8px;
    background: var(--paper);
    border: 1px solid var(--line);
    border-radius: 10px;
    padding: 5px 5px 5px 12px;
    box-shadow: var(--shadow);
  }
  form:focus-within { border-color: var(--focus); }
  input {
    flex: 1;
    min-width: 0;
    border: 0;
    outline: 0;
    background: transparent;
    color: var(--ink);
    font-size: 13.5px;
    line-height: 28px;
  }
  button[type="submit"] {
    border: 0;
    border-radius: 7px;
    padding: 0 12px;
    height: 28px;
    background: var(--ink);
    color: var(--paper);
    font-size: 12.5px;
    font-weight: 500;
    cursor: pointer;
  }
  button[type="submit"]:hover { opacity: 0.88; }
  .hint { margin-top: 10px; font-size: 11.5px; color: var(--ink-3); }
</style>
</head>
<body>
%s
<div class="wrap">
  <div class="panel">
    <h1>%s</h1>
    <p>%s</p>
    <form id="f">
      <input id="u" type="text" placeholder="%s" autocomplete="off" spellcheck="false" autofocus />
      <button type="submit">%s</button>
    </form>
    <div class="hint">%s</div>
  </div>
</div>
<script>
(function(){
  const TOKEN = %s;
  const IS_MAC = %v;
  function postRaw(msg) {
    try {
      if (window.webkit && window.webkit.messageHandlers && window.webkit.messageHandlers.external) {
        window.webkit.messageHandlers.external.postMessage(msg);
        return;
      }
      if (window.chrome && window.chrome.webview && typeof window.chrome.webview.postMessage === "function") {
        window.chrome.webview.postMessage(msg);
      }
    } catch (_) {}
  }
  function post(payload) {
    postRaw(JSON.stringify(Object.assign({ __clowderQB: 1, token: TOKEN }, payload)));
  }
  const rail = document.getElementById("rail");
  if (rail) {
    rail.addEventListener("mousedown", function(e) {
      if (!IS_MAC || e.button !== 0 || e.detail !== 1) return;
      if (e.target && e.target.closest && e.target.closest("button,input,a")) return;
      postRaw("wails:drag");
    });
  }
  const closeBtn = document.getElementById("close");
  if (closeBtn) {
    closeBtn.addEventListener("click", function() {
      post({ action: "close" });
    });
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
  window.addEventListener("__clowder_qb_theme", function(e) {
    const d = e && e.detail ? e.detail : null;
    if (!d) return;
    if (d.shell) document.documentElement.style.setProperty("--shell", d.shell);
    if (d.dark) document.documentElement.setAttribute("data-theme", "dark");
    else document.documentElement.removeAttribute("data-theme");
  });
})();
</script>
</body>
</html>`, langAttr, darkAttr, docTitle, norm.BackgroundColor, railH, wrapOffset, railHTML, railTitle, startDesc, urlPlaceholder, goLabel, hintText, string(tokenJSON), isMac)
}

// buildQuickBrowserChromeBarHTML builds the standalone top toolbar (and
// collapsible multi-tab strip) loaded into the independent native chrome
// WKWebView on macOS, physically separated above the webpage WKWebView(s).
func buildQuickBrowserChromeBarHTML(isMac bool, appear desktopWindowAppearance, initialURL string) string {
	norm := normalizeQuickBrowserAppearance(appear)
	railH := 36
	mod := "Ctrl+"
	if isMac {
		railH = quickBrowserMacRailH
		mod = "⌘"
	}
	darkAttr := ""
	if norm.Dark {
		darkAttr = ` data-theme="dark"`
	}
	initURLJSON, _ := json.Marshal(strings.TrimSpace(initialURL))
	langAttr := string(currentDesktopLocale())
	newTabLbl := dt("新建标签页", "New tab")
	backLbl := dt("后退", "Back")
	fwdLbl := dt("前进", "Forward")
	reloadLbl := dt("刷新", "Reload")
	editURLLbl := dt("点击编辑网址", "Click to edit URL")
	urlInputPH := dt("输入网址回车前往…", "Enter URL and press Enter…")
	copyLbl := dt("复制当前链接", "Copy current link")
	chatLbl := dt("发回猫咖输入框", "Send to Clowder composer")
	detachLbl := dt("拆成独立窗口", "Detach to standalone window")
	extLbl := dt("在默认浏览器中打开", "Open in default browser")
	closeLbl := dt("收起窗口", "Hide window")
	defaultDispJSON, _ := json.Marshal(dt("随手看网页", "Quick Browser"))
	newTabTitleJSON, _ := json.Marshal(dt("新标签页", "New Tab"))
	closeTabTitleJSON, _ := json.Marshal(dt("关闭标签页", "Close tab"))
	return fmt.Sprintf(`<!doctype html>
<html lang="%s"%s>
<head>
<meta charset="utf-8" />
<style>
  :root {
    --qb-shell: %s;
    --qb-ink: #5a5147;
    --qb-ink-strong: #2d2823;
    --qb-ink-muted: #8a7f73;
    --qb-pill-bg: rgba(74, 56, 38, 0.058);
    --qb-pill-hover: rgba(74, 56, 38, 0.095);
    --qb-btn-hover: rgba(74, 56, 38, 0.075);
    --qb-btn-active: rgba(74, 56, 38, 0.12);
    --qb-tab-active: #ffffff;
    --qb-tab-shadow: 0 1px 2px rgba(45, 40, 35, 0.07), 0 0 0 1px rgba(55, 53, 47, 0.08);
    --qb-hairline: rgba(55, 53, 47, 0.09);
    --qb-input-bg: #ffffff;
    --qb-input-ring: rgba(55, 53, 47, 0.24);
    --qb-ok: #16a34a;
  }
  :root[data-theme="dark"] {
    --qb-ink: #c4bdb4;
    --qb-ink-strong: #f2ede6;
    --qb-ink-muted: #928a80;
    --qb-pill-bg: rgba(255, 244, 232, 0.065);
    --qb-pill-hover: rgba(255, 244, 232, 0.11);
    --qb-btn-hover: rgba(255, 244, 232, 0.09);
    --qb-btn-active: rgba(255, 244, 232, 0.15);
    --qb-tab-active: #2a2723;
    --qb-tab-shadow: 0 1px 2px rgba(0, 0, 0, 0.28), 0 0 0 1px rgba(255, 255, 255, 0.09);
    --qb-hairline: rgba(255, 255, 255, 0.085);
    --qb-input-bg: #262421;
    --qb-input-ring: rgba(255, 244, 232, 0.26);
    --qb-ok: #4ade80;
  }
  * { box-sizing: border-box; }
  html, body {
    margin: 0;
    padding: 0;
    width: 100%%;
    height: 100%%;
    overflow: hidden;
    background: var(--qb-shell);
    color: var(--qb-ink);
    font-family: -apple-system, BlinkMacSystemFont, "Noto Sans SC", "Segoe UI", sans-serif;
    -webkit-font-smoothing: antialiased;
    user-select: none;
  }
  .chrome {
    display: flex;
    flex-direction: column;
    width: 100%%;
    height: 100%%;
  }
  .tab-strip {
    display: none;
    align-items: center;
    height: 32px;
    padding: 4px 10px 0;
    gap: 4px;
    border-bottom: 1px solid var(--qb-hairline);
    min-width: 0;
  }
  .chrome.has-tabs .tab-strip {
    display: flex;
  }
  .chrome.has-tabs #newTabInline {
    display: none;
  }
  .tabs-scroll {
    display: flex;
    align-items: center;
    gap: 4px;
    flex: 1 1 auto;
    min-width: 0;
    overflow-x: auto;
    overflow-y: hidden;
    scrollbar-width: none;
    padding-bottom: 4px;
  }
  .tabs-scroll::-webkit-scrollbar { display: none; }
  .tab {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    height: 24px;
    padding: 0 6px 0 9px;
    border-radius: 6px;
    border: 0;
    background: transparent;
    color: var(--qb-ink-muted);
    font-size: 11.5px;
    max-width: 184px;
    min-width: 68px;
    flex: 0 1 auto;
    cursor: pointer;
    transition: background 110ms ease, color 110ms ease;
    font-family: inherit;
  }
  .tab:hover {
    background: var(--qb-btn-hover);
    color: var(--qb-ink-strong);
  }
  .tab.active {
    background: var(--qb-tab-active);
    color: var(--qb-ink-strong);
    font-weight: 500;
    box-shadow: var(--qb-tab-shadow);
  }
  .tab-label {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    flex: 1 1 auto;
    text-align: left;
    min-width: 0;
  }
  .tab-x {
    width: 16px;
    height: 16px;
    border-radius: 4px;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    flex: 0 0 auto;
    opacity: 0;
    transition: opacity 100ms ease, background 100ms ease;
  }
  .tab.active .tab-x,
  .tab:hover .tab-x {
    opacity: 0.72;
  }
  .tab-x:hover {
    opacity: 1 !important;
    background: var(--qb-btn-active);
  }
  .tab-x svg { width: 10px; height: 10px; }
  .tab-add {
    width: 24px;
    height: 24px;
    margin-bottom: 4px;
    border: 0;
    border-radius: 6px;
    background: transparent;
    color: var(--qb-ink);
    display: inline-flex;
    align-items: center;
    justify-content: center;
    cursor: pointer;
    flex: 0 0 auto;
  }
  .tab-add:hover { background: var(--qb-btn-hover); color: var(--qb-ink-strong); }
  .rail {
    height: %dpx;
    flex: 0 0 %dpx;
    padding: 0 10px;
    display: grid;
    grid-template-columns: auto minmax(0, 1fr) auto;
    align-items: center;
    column-gap: 8px;
    border-bottom: 1px solid var(--qb-hairline);
  }
  .group {
    display: inline-flex;
    align-items: center;
    gap: 2px;
    min-width: 0;
  }
  .center {
    display: flex;
    align-items: center;
    justify-content: center;
    min-width: 0;
    padding: 0 2px;
  }
  .btn {
    width: 26px;
    height: 26px;
    border: 0;
    border-radius: 6px;
    background: transparent;
    color: var(--qb-ink);
    display: inline-flex;
    align-items: center;
    justify-content: center;
    cursor: pointer;
    padding: 0;
    flex: 0 0 auto;
    transition: background 110ms ease, color 110ms ease, opacity 110ms ease;
  }
  .btn:hover:not(:disabled) { background: var(--qb-btn-hover); color: var(--qb-ink-strong); }
  .btn:active:not(:disabled) { background: var(--qb-btn-active); }
  .btn:disabled { opacity: 0.34; cursor: default; }
  .btn.ok { color: var(--qb-ok); }
  .sep {
    width: 1px;
    height: 13px;
    background: var(--qb-hairline);
    margin: 0 3px;
    flex: 0 0 auto;
  }
  .url-btn {
    border: 0;
    background: var(--qb-pill-bg);
    color: var(--qb-ink);
    height: 25px;
    padding: 0 10px;
    border-radius: 7px;
    font-size: 12px;
    line-height: 25px;
    width: min(100%%, 340px);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    cursor: text;
    text-align: center;
    font-family: inherit;
    transition: background 120ms ease, color 120ms ease;
  }
  .url-btn:hover { background: var(--qb-pill-hover); color: var(--qb-ink-strong); }
  .url-form { display: none; align-items: center; width: min(100%%, 380px); }
  .url-form.editing { display: flex; }
  .url-btn.editing { display: none; }
  .url-input {
    width: 100%%;
    height: 25px;
    padding: 0 10px;
    border-radius: 7px;
    border: 1px solid var(--qb-input-ring);
    background: var(--qb-input-bg);
    color: var(--qb-ink-strong);
    font-size: 12px;
    outline: 0;
    font-family: inherit;
  }
  svg { width: 14px; height: 14px; stroke: currentColor; fill: none; stroke-width: 1.8; stroke-linecap: round; stroke-linejoin: round; }
</style>
</head>
<body>
<div class="chrome" id="chrome">
  <div class="tab-strip" id="tabStrip">
    <div class="tabs-scroll" id="tabsScroll"></div>
    <button type="button" class="tab-add" id="newTabStrip" title="%s (%sT)" aria-label="%s">
      <svg viewBox="0 0 24 24"><path d="M12 5v14"/><path d="M5 12h14"/></svg>
    </button>
  </div>
  <header class="rail" id="rail">
    <div class="group">
      <button type="button" class="btn" id="back" title="%s (%s[)" aria-label="%s" disabled>
        <svg viewBox="0 0 24 24"><path d="M15 18l-6-6 6-6"/></svg>
      </button>
      <button type="button" class="btn" id="fwd" title="%s (%s])" aria-label="%s" disabled>
        <svg viewBox="0 0 24 24"><path d="M9 18l6-6-6-6"/></svg>
      </button>
      <button type="button" class="btn" id="reload" title="%s (%sR)" aria-label="%s">
        <svg viewBox="0 0 24 24"><path d="M21 12a9 9 0 1 1-2.64-6.36"/><path d="M21 3v6h-6"/></svg>
      </button>
    </div>
    <div class="center">
      <button type="button" class="url-btn" id="urlBtn" title="%s (%sL)"></button>
      <form class="url-form" id="urlForm">
        <input type="text" class="url-input" id="urlInput" placeholder="%s" autocomplete="off" spellcheck="false" />
      </form>
    </div>
    <div class="group">
      <button type="button" class="btn" id="newTabInline" title="%s (%sT)" aria-label="%s">
        <svg viewBox="0 0 24 24"><path d="M12 5v14"/><path d="M5 12h14"/></svg>
      </button>
      <button type="button" class="btn" id="copy" title="%s" aria-label="%s">
        <svg viewBox="0 0 24 24"><rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>
      </button>
      <button type="button" class="btn" id="chat" title="%s" aria-label="%s">
        <svg viewBox="0 0 24 24"><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/></svg>
      </button>
      <button type="button" class="btn" id="detach" title="%s" aria-label="%s">
        <svg viewBox="0 0 24 24"><rect x="3" y="4" width="14" height="12" rx="2"/><path d="M7 20h12a2 2 0 0 0 2-2V9"/></svg>
      </button>
      <button type="button" class="btn" id="ext" title="%s (%sO)" aria-label="%s">
        <svg viewBox="0 0 24 24"><path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"/><path d="M15 3h6v6"/><path d="M10 14L21 3"/></svg>
      </button>
      <span class="sep"></span>
      <button type="button" class="btn" id="close" title="%s (%sW)" aria-label="%s">
        <svg viewBox="0 0 24 24"><path d="M18 6L6 18"/><path d="M6 6l12 12"/></svg>
      </button>
    </div>
  </header>
</div>
<script>
(function(){
  const CHECK = '<svg viewBox="0 0 24 24"><path d="M20 6L9 17l-5-5"/></svg>';
  const CLOSE_XS = '<svg viewBox="0 0 24 24"><path d="M18 6L6 18"/><path d="M6 6l12 12"/></svg>';
  let currentURL = %s;
  let currentTitle = "";
  let activeTabId = 1;

  function send(payload) {
    try {
      window.webkit.messageHandlers.clowderQBChrome.postMessage(payload);
    } catch (_) {}
  }

  function formatDisplay(raw) {
    if (!raw) return %s;
    try {
      const u = new URL(raw);
      const path = (u.pathname && u.pathname !== "/") ? u.pathname : "";
      return u.host + path;
    } catch (_) {
      return raw;
    }
  }

  function formatTabTitle(tab) {
    const t = (tab && tab.title ? String(tab.title) : "").trim();
    if (t) return t;
    const u = (tab && tab.url ? String(tab.url) : "").trim();
    if (!u) return %s;
    try {
      return new URL(u).host || u;
    } catch (_) {
      return u;
    }
  }

  function flash(btn) {
    if (!btn.__orig) btn.__orig = btn.innerHTML;
    btn.classList.add("ok");
    btn.innerHTML = CHECK;
    clearTimeout(btn.__t);
    btn.__t = setTimeout(function() {
      btn.classList.remove("ok");
      btn.innerHTML = btn.__orig;
    }, 1200);
  }

  const chromeEl = document.getElementById("chrome");
  const tabStrip = document.getElementById("tabStrip");
  const tabsScroll = document.getElementById("tabsScroll");
  const rail = document.getElementById("rail");
  const btnBack = document.getElementById("back");
  const btnFwd = document.getElementById("fwd");
  const btnReload = document.getElementById("reload");
  const urlBtn = document.getElementById("urlBtn");
  const urlForm = document.getElementById("urlForm");
  const urlInput = document.getElementById("urlInput");
  const btnNewInline = document.getElementById("newTabInline");
  const btnNewStrip = document.getElementById("newTabStrip");
  const btnCopy = document.getElementById("copy");
  const btnChat = document.getElementById("chat");
  const btnDetach = document.getElementById("detach");
  const btnExt = document.getElementById("ext");
  const btnClose = document.getElementById("close");

  urlBtn.textContent = formatDisplay(currentURL);

  function bindDrag(el) {
    el.addEventListener("mousedown", function(e) {
      if (e.button !== 0 || e.detail !== 1) return;
      if (e.target && e.target.closest && e.target.closest("button,input,form,a,.tab")) return;
      send({ action: "drag" });
    });
    el.addEventListener("dblclick", function(e) {
      if (e.button !== 0) return;
      if (e.target && e.target.closest && e.target.closest("button,input,form,a,.tab")) return;
      send({ action: "dblclick" });
    });
  }
  bindDrag(rail);
  bindDrag(tabStrip);

  btnBack.addEventListener("click", function() { send({ action: "back" }); });
  btnFwd.addEventListener("click", function() { send({ action: "forward" }); });
  btnReload.addEventListener("click", function() { send({ action: "reload" }); });
  btnNewInline.addEventListener("click", function() { send({ action: "new-tab" }); });
  btnNewStrip.addEventListener("click", function() { send({ action: "new-tab" }); });
  btnCopy.addEventListener("click", function() { send({ action: "copy" }); flash(btnCopy); });
  btnChat.addEventListener("click", function() { send({ action: "send-to-chat", tabId: activeTabId, url: currentURL, title: currentTitle }); flash(btnChat); });
  btnDetach.addEventListener("click", function() { send({ action: "detach", tabId: activeTabId, url: currentURL, title: currentTitle }); });
  btnExt.addEventListener("click", function() { send({ action: "open-external", tabId: activeTabId, url: currentURL }); });
  btnClose.addEventListener("click", function() { send({ action: "close" }); });

  function startEdit() {
    urlInput.value = currentURL || "";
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
      stopEdit();
    }
  });
  urlForm.addEventListener("submit", function(e) {
    e.preventDefault();
    const val = (urlInput.value || "").trim();
    stopEdit();
    if (!val) return;
    send({ action: "navigate", tabId: activeTabId, url: val });
  });

  function renderTabs(data) {
    const tabs = Array.isArray(data.tabs) ? data.tabs : [];
    activeTabId = typeof data.activeTabId === "number" ? data.activeTabId : (tabs[0] ? tabs[0].id : 1);
    if (tabs.length >= 2) chromeEl.classList.add("has-tabs");
    else chromeEl.classList.remove("has-tabs");

    tabsScroll.textContent = "";
    let activeTab = null;
    for (let i = 0; i < tabs.length; i++) {
      const t = tabs[i];
      const isAct = t.id === activeTabId;
      if (isAct) activeTab = t;
      const el = document.createElement("div");
      el.className = "tab" + (isAct ? " active" : "");
      el.title = (t.title ? t.title + "\n" : "") + (t.url || "");

      const lbl = document.createElement("span");
      lbl.className = "tab-label";
      lbl.textContent = formatTabTitle(t);
      el.appendChild(lbl);

      const x = document.createElement("span");
      x.className = "tab-x";
      x.title = %s;
      x.innerHTML = CLOSE_XS;
      x.addEventListener("click", function(ev) {
        ev.stopPropagation();
        send({ action: "close-tab", tabId: t.id });
      });
      el.appendChild(x);

      el.addEventListener("click", function() {
        if (!isAct) send({ action: "select-tab", tabId: t.id });
      });
      el.addEventListener("auxclick", function(ev) {
        if (ev.button === 1) {
          ev.preventDefault();
          send({ action: "close-tab", tabId: t.id });
        }
      });
      tabsScroll.appendChild(el);
    }

    if (activeTab) {
      currentURL = activeTab.url || "";
      currentTitle = activeTab.title || "";
      urlBtn.textContent = formatDisplay(currentURL);
      btnBack.disabled = !activeTab.canGoBack;
      btnFwd.disabled = !activeTab.canGoFwd;
    }
  }

  window.__qbFocusUrl = startEdit;
  window.__qbSetTabs = renderTabs;
  window.__qbSetTheme = function(t) {
    if (!t) return;
    if (t.shell) document.documentElement.style.setProperty("--qb-shell", t.shell);
    if (t.dark) document.documentElement.setAttribute("data-theme", "dark");
    else document.documentElement.removeAttribute("data-theme");
  };
})();
</script>
</body>
</html>`,
		langAttr, darkAttr, norm.BackgroundColor, railH, railH,
		newTabLbl, mod, newTabLbl,
		backLbl, mod, backLbl,
		fwdLbl, mod, fwdLbl,
		reloadLbl, mod, reloadLbl,
		editURLLbl, mod, urlInputPH,
		newTabLbl, mod, newTabLbl,
		copyLbl, copyLbl,
		chatLbl, chatLbl,
		detachLbl, detachLbl,
		extLbl, mod, extLbl,
		closeLbl, mod, closeLbl,
		string(initURLJSON),
		string(defaultDispJSON),
		string(newTabTitleJSON),
		string(closeTabTitleJSON),
	)
}

// buildQuickBrowserPageHelperJS is injected into each inner webpage WKWebView
// when the native split topbar is active: zero injected topbar DOM and zero
// padding-top hacks — only new-tab forwarding (target="_blank" / Cmd+click),
// quiet thin scrollbars, and SPA navigation state sync.
func buildQuickBrowserPageHelperJS(nonce string) string {
	tokenJSON, _ := json.Marshal(nonce)
	return `(function(){
  if (!window.location || (window.location.protocol !== "http:" && window.location.protocol !== "https:")) return;
  if (window.__clowderQBHelperInstalled) return;
  window.__clowderQBHelperInstalled = true;

  const TOKEN = ` + string(tokenJSON) + `;

  function post(payload) {
    const raw = JSON.stringify(Object.assign({ __clowderQB: 1, token: TOKEN }, payload));
    try {
      if (window.webkit && window.webkit.messageHandlers && window.webkit.messageHandlers.external) {
        window.webkit.messageHandlers.external.postMessage(raw);
      } else if (window.chrome && window.chrome.webview && typeof window.chrome.webview.postMessage === "function") {
        window.chrome.webview.postMessage(raw);
      }
    } catch (_) {}
  }

  // Open target="_blank", Cmd/Ctrl+click, and window.open links in a new tab
  // inside the Quick Browser window instead of silently dropping them.
  document.addEventListener("click", function(e) {
    if (e.defaultPrevented || e.button !== 0 || e.shiftKey || e.altKey) return;
    const el = e.target && e.target.closest ? e.target.closest("a[href]") : null;
    if (!el || el.hasAttribute("download")) return;
    const target = (el.getAttribute("target") || "").trim().toLowerCase();
    const wantNewTab = target === "_blank" || e.metaKey || e.ctrlKey;
    if (!wantNewTab) return;
    const href = el.href;
    if (!href || !/^https?:\/\//i.test(href)) return;
    e.preventDefault();
    post({ action: "new-tab", url: href });
  }, true);

  const origOpen = window.open;
  window.open = function(url, target, features) {
    if (typeof url === "string" && /^https?:\/\//i.test(url.trim())) {
      post({ action: "new-tab", url: url.trim() });
      return window;
    }
    return origOpen ? origOpen.call(window, url, target, features) : null;
  };

  if (!document.getElementById("__clowder_qb_page_style")) {
    const pageStyle = document.createElement("style");
    pageStyle.id = "__clowder_qb_page_style";
    pageStyle.textContent =
      "html,body{scrollbar-width:thin !important;scrollbar-color:var(--clowder-qb-sb,rgba(74,56,38,0.22)) transparent !important;}" +
      "*::-webkit-scrollbar{width:8px !important;height:8px !important;}" +
      "*::-webkit-scrollbar-track,*::-webkit-scrollbar-corner{background:transparent !important;}" +
      "*::-webkit-scrollbar-button{display:none !important;width:0 !important;height:0 !important;}" +
      "*::-webkit-scrollbar-thumb{background-color:var(--clowder-qb-sb,rgba(74,56,38,0.18)) !important;background-clip:content-box !important;border:2px solid transparent !important;border-radius:999px !important;min-height:32px !important;min-width:32px !important;}" +
      "*::-webkit-scrollbar-thumb:hover{background-color:var(--clowder-qb-sb-hover,rgba(74,56,38,0.32)) !important;border-width:1px !important;}" +
      "*::-webkit-scrollbar-thumb:active{background-color:var(--clowder-qb-sb-active,rgba(74,56,38,0.44)) !important;border-width:1px !important;}" +
      "@media(prefers-color-scheme:dark){:root{--clowder-qb-sb:rgba(255,244,232,0.22);--clowder-qb-sb-hover:rgba(255,244,232,0.36);--clowder-qb-sb-active:rgba(255,244,232,0.48);}}";
    (document.head || document.documentElement).appendChild(pageStyle);
  }

  window.addEventListener("__clowder_qb_theme", function(e) {
    const d = e && e.detail ? e.detail : null;
    if (!d) return;
    if (d.dark) {
      document.documentElement.style.setProperty("--clowder-qb-sb", "rgba(255, 244, 232, 0.18)");
      document.documentElement.style.setProperty("--clowder-qb-sb-hover", "rgba(255, 244, 232, 0.32)");
      document.documentElement.style.setProperty("--clowder-qb-sb-active", "rgba(255, 244, 232, 0.44)");
    } else {
      document.documentElement.style.setProperty("--clowder-qb-sb", "rgba(74, 56, 38, 0.16)");
      document.documentElement.style.setProperty("--clowder-qb-sb-hover", "rgba(74, 56, 38, 0.30)");
      document.documentElement.style.setProperty("--clowder-qb-sb-active", "rgba(74, 56, 38, 0.42)");
    }
  });

  let lastSynced = "";
  function syncState() {
    const href = window.location.href;
    const title = document.title || "";
    const key = href + "\n" + title;
    if (key !== lastSynced) {
      lastSynced = key;
      post({ action: "sync", url: href, title: title });
    }
  }
  syncState();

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

func buildQuickBrowserOverlayJS(nonce string, isMac bool) string {
	tokenJSON, _ := json.Marshal(nonce)
	mod := "Ctrl+"
	railH := 36
	if isMac {
		mod = "⌘"
		railH = 38
	}
	modJSON, _ := json.Marshal(mod)
	isMacStr := "false"
	if isMac {
		isMacStr = "true"
	}
	railHStr := fmt.Sprintf("%d", railH)
	return `(function(){
  if (!window.location || (window.location.protocol !== "http:" && window.location.protocol !== "https:")) return;
  if (document.getElementById("__clowder_qb_host")) return;

  const TOKEN = ` + string(tokenJSON) + `;
  const MOD = ` + string(modJSON) + `;
  const IS_MAC = ` + isMacStr + `;
  const RAIL_H = ` + railHStr + `;

  function postRaw(msg) {
    try {
      if (window.webkit && window.webkit.messageHandlers && window.webkit.messageHandlers.external) {
        window.webkit.messageHandlers.external.postMessage(msg);
        return true;
      }
      if (window.chrome && window.chrome.webview && typeof window.chrome.webview.postMessage === "function") {
        window.chrome.webview.postMessage(msg);
        return true;
      }
    } catch (_) {}
    return false;
  }

  function post(payload) {
    return postRaw(JSON.stringify(Object.assign({ __clowderQB: 1, token: TOKEN }, payload)));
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

  // Reserve exact top rail height and apply Clowder's unified quiet pill scrollbars
  // to both the document viewport and inner scrollable containers.
  if (!document.getElementById("__clowder_qb_page_style")) {
    const pageStyle = document.createElement("style");
    pageStyle.id = "__clowder_qb_page_style";
    pageStyle.textContent =
      "html{padding-top:" + RAIL_H + "px !important;scroll-padding-top:" + RAIL_H + "px !important;}" +
      ":root,html,body,*{scrollbar-width:auto !important;scrollbar-color:auto !important;}" +
      "::-webkit-scrollbar,*::-webkit-scrollbar{width:8px !important;height:8px !important;}" +
      "::-webkit-scrollbar-track,::-webkit-scrollbar-corner,*::-webkit-scrollbar-track,*::-webkit-scrollbar-corner{background:transparent !important;}" +
      "::-webkit-scrollbar-button,*::-webkit-scrollbar-button{display:none !important;width:0 !important;height:0 !important;}" +
      "::-webkit-scrollbar-thumb,*::-webkit-scrollbar-thumb{background-color:var(--clowder-qb-sb,rgba(74,56,38,0.16)) !important;background-clip:content-box !important;border:2px solid transparent !important;border-radius:999px !important;min-height:32px !important;min-width:32px !important;}" +
      "::-webkit-scrollbar-thumb:hover,*::-webkit-scrollbar-thumb:hover{background-color:var(--clowder-qb-sb-hover,rgba(74,56,38,0.30)) !important;border-width:1px !important;}" +
      "::-webkit-scrollbar-thumb:active,*::-webkit-scrollbar-thumb:active{background-color:var(--clowder-qb-sb-active,rgba(74,56,38,0.42)) !important;border-width:1px !important;}" +
      "@media(prefers-color-scheme:dark){:root{--clowder-qb-sb:rgba(255,244,232,0.18);--clowder-qb-sb-hover:rgba(255,244,232,0.32);--clowder-qb-sb-active:rgba(255,244,232,0.44);}}";
    (document.head || document.documentElement).appendChild(pageStyle);
  }

  const host = document.createElement("div");
  host.id = "__clowder_qb_host";
  host.style.cssText = "all:initial;position:fixed;top:0;left:0;right:0;height:" + RAIL_H + "px;pointer-events:none;z-index:2147483647;";
  const shadow = host.attachShadow({ mode: "closed" });

  const style = document.createElement("style");
  style.textContent = ` + "`" + `
    :host {
      all: initial;
      font-family: -apple-system, BlinkMacSystemFont, "Noto Sans SC", "Segoe UI", sans-serif;
      --qb-shell: #f5f1ea;
      --qb-ink: #5a5147;
      --qb-ink-strong: #2d2823;
      --qb-pill-bg: rgba(74, 56, 38, 0.058);
      --qb-pill-hover: rgba(74, 56, 38, 0.095);
      --qb-btn-hover: rgba(74, 56, 38, 0.075);
      --qb-btn-active: rgba(74, 56, 38, 0.12);
      --qb-hairline: rgba(55, 53, 47, 0.09);
      --qb-input-bg: #ffffff;
      --qb-input-ring: rgba(55, 53, 47, 0.24);
      --qb-ok: #16a34a;
    }
    .rail.is-dark {
      --qb-shell: #1c1b19;
      --qb-ink: #c4bdb4;
      --qb-ink-strong: #f2ede6;
      --qb-pill-bg: rgba(255, 244, 232, 0.065);
      --qb-pill-hover: rgba(255, 244, 232, 0.11);
      --qb-btn-hover: rgba(255, 244, 232, 0.09);
      --qb-btn-active: rgba(255, 244, 232, 0.15);
      --qb-hairline: rgba(255, 255, 255, 0.085);
      --qb-input-bg: #262421;
      --qb-input-ring: rgba(255, 244, 232, 0.26);
      --qb-ok: #4ade80;
    }
    .rail {
      position: fixed;
      top: 0;
      left: 0;
      right: 0;
      height: ` + railHStr + `px;
      padding: 0 10px;
      display: grid;
      grid-template-columns: auto minmax(0, 1fr) auto;
      align-items: center;
      column-gap: 8px;
      background: var(--qb-shell);
      color: var(--qb-ink);
      border-bottom: 1px solid var(--qb-hairline);
      box-sizing: border-box;
      user-select: none;
      pointer-events: auto;
      -webkit-app-region: drag;
      app-region: drag;
      -webkit-font-smoothing: antialiased;
    }
    .group {
      display: inline-flex;
      align-items: center;
      gap: 2px;
      min-width: 0;
      -webkit-app-region: no-drag;
      app-region: no-drag;
    }
    .center {
      display: flex;
      align-items: center;
      justify-content: center;
      min-width: 0;
      padding: 0 2px;
    }
    .btn {
      width: 26px;
      height: 26px;
      border: 0;
      border-radius: 6px;
      background: transparent;
      color: var(--qb-ink);
      display: inline-flex;
      align-items: center;
      justify-content: center;
      cursor: pointer;
      padding: 0;
      flex: 0 0 auto;
      transition: background 110ms ease, color 110ms ease;
      -webkit-app-region: no-drag;
      app-region: no-drag;
    }
    .btn:hover { background: var(--qb-btn-hover); color: var(--qb-ink-strong); }
    .btn:active { background: var(--qb-btn-active); }
    .btn.ok { color: var(--qb-ok); }
    .sep {
      width: 1px;
      height: 13px;
      background: var(--qb-hairline);
      margin: 0 3px;
      flex: 0 0 auto;
    }
    .url-btn {
      border: 0;
      background: var(--qb-pill-bg);
      color: var(--qb-ink);
      height: 25px;
      padding: 0 10px;
      border-radius: 7px;
      font-size: 12px;
      line-height: 25px;
      width: min(100%, 340px);
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      cursor: text;
      text-align: center;
      font-family: inherit;
      transition: background 120ms ease, color 120ms ease;
      -webkit-app-region: no-drag;
      app-region: no-drag;
    }
    .url-btn:hover { background: var(--qb-pill-hover); color: var(--qb-ink-strong); }
    .url-form { display: none; align-items: center; width: min(100%, 380px); -webkit-app-region: no-drag; app-region: no-drag; }
    .url-form.editing { display: flex; }
    .url-btn.editing { display: none; }
    .url-input {
      width: 100%;
      height: 25px;
      padding: 0 10px;
      border-radius: 7px;
      border: 1px solid var(--qb-input-ring);
      background: var(--qb-input-bg);
      color: var(--qb-ink-strong);
      font-size: 12px;
      outline: 0;
      box-sizing: border-box;
      font-family: inherit;
    }
    svg { width: 14px; height: 14px; stroke: currentColor; fill: none; stroke-width: 1.8; stroke-linecap: round; stroke-linejoin: round; }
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
    close: '<svg viewBox="0 0 24 24"><path d="M18 6L6 18"/><path d="M6 6l12 12"/></svg>'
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

  const rail = document.createElement("header");
  rail.className = "rail";

  rail.addEventListener("mousedown", function(e) {
    if (!IS_MAC || e.button !== 0 || e.detail !== 1) return;
    if (e.target && e.target.closest && e.target.closest("button,input,form,a")) return;
    postRaw("wails:drag");
  });
  rail.addEventListener("dblclick", function(e) {
    if (!IS_MAC || e.button !== 0) return;
    if (e.target && e.target.closest && e.target.closest("button,input,form,a")) return;
    postRaw("wails:drag:doubleclick");
  });

  const leftGroup = document.createElement("div");
  leftGroup.className = "group";
  const btnBack = makeBtn(ICONS.back, ` + fmt.Sprintf("%q", dt("后退", "Back")) + ` + " (" + MOD + "[)", function() { window.history.back(); });
  const btnFwd = makeBtn(ICONS.fwd, ` + fmt.Sprintf("%q", dt("前进", "Forward")) + ` + " (" + MOD + "])", function() { window.history.forward(); });
  const btnReload = makeBtn(ICONS.reload, ` + fmt.Sprintf("%q", dt("刷新", "Reload")) + ` + " (" + MOD + "R)", function() { window.location.reload(); });
  leftGroup.appendChild(btnBack);
  leftGroup.appendChild(btnFwd);
  leftGroup.appendChild(btnReload);

  const center = document.createElement("div");
  center.className = "center";

  const urlBtn = document.createElement("button");
  urlBtn.type = "button";
  urlBtn.className = "url-btn";
  urlBtn.title = ` + fmt.Sprintf("%q", dt("点击编辑网址", "Click to edit URL")) + ` + " (" + MOD + "L)";

  const urlForm = document.createElement("form");
  urlForm.className = "url-form";
  const urlInput = document.createElement("input");
  urlInput.type = "text";
  urlInput.className = "url-input";
  urlInput.autocomplete = "off";
  urlInput.spellcheck = false;
  urlForm.appendChild(urlInput);

  center.appendChild(urlBtn);
  center.appendChild(urlForm);

  const rightGroup = document.createElement("div");
  rightGroup.className = "group";

  const btnCopy = makeBtn(ICONS.copy, ` + fmt.Sprintf("%q", dt("复制当前链接", "Copy current link")) + `, function() {
    const href = window.location.href;
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(href).then(function() { flashCheck(btnCopy, ICONS.copy); }).catch(function(){});
    }
  });

  const btnChat = makeBtn(ICONS.chat, ` + fmt.Sprintf("%q", dt("发回猫咖输入框", "Send to Clowder composer")) + `, function() {
    post({ action: "send-to-chat", url: window.location.href, title: document.title || "" });
    flashCheck(btnChat, ICONS.chat);
  });

  const btnExt = makeBtn(ICONS.ext, ` + fmt.Sprintf("%q", dt("在默认浏览器中打开", "Open in default browser")) + ` + " (" + MOD + "O)", function() {
    post({ action: "open-external", url: window.location.href });
  });

  const sep = document.createElement("span");
  sep.className = "sep";

  const btnClose = makeBtn(ICONS.close, ` + fmt.Sprintf("%q", dt("收起窗口", "Hide window")) + ` + " (" + MOD + "W)", function() {
    post({ action: "close" });
  });

  rightGroup.appendChild(btnCopy);
  rightGroup.appendChild(btnChat);
  rightGroup.appendChild(btnExt);
  rightGroup.appendChild(sep);
  rightGroup.appendChild(btnClose);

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
  window.addEventListener("__clowder_qb_theme", function(e) {
    const d = e && e.detail ? e.detail : null;
    if (!d) return;
    if (d.dark) {
      rail.classList.add("is-dark");
      document.documentElement.style.setProperty("--clowder-qb-sb", "rgba(255, 244, 232, 0.18)");
      document.documentElement.style.setProperty("--clowder-qb-sb-hover", "rgba(255, 244, 232, 0.32)");
      document.documentElement.style.setProperty("--clowder-qb-sb-active", "rgba(255, 244, 232, 0.44)");
    } else {
      rail.classList.remove("is-dark");
      document.documentElement.style.setProperty("--clowder-qb-sb", "rgba(74, 56, 38, 0.16)");
      document.documentElement.style.setProperty("--clowder-qb-sb-hover", "rgba(74, 56, 38, 0.30)");
      document.documentElement.style.setProperty("--clowder-qb-sb-active", "rgba(74, 56, 38, 0.42)");
    }
    if (d.shell) rail.style.setProperty("--qb-shell", d.shell);
  });

  rail.appendChild(leftGroup);
  rail.appendChild(center);
  rail.appendChild(rightGroup);
  shadow.appendChild(rail);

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
