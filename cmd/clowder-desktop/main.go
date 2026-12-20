package main

import (
	"context"
	_ "embed"
	"flag"
	"fmt"
	"log"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/applog"
	"github.com/meow-club/clowder-ai-air/internal/i18n"
	"github.com/meow-club/clowder-ai-air/internal/localserver"
	"github.com/meow-club/clowder-ai-air/internal/netproxy"
	"github.com/meow-club/clowder-ai-air/internal/procutil"
	"github.com/meow-club/clowder-ai-air/internal/server"
	"github.com/meow-club/clowder-ai-air/internal/updater"
	"github.com/wailsapp/wails/v3/pkg/application"
	"github.com/wailsapp/wails/v3/pkg/events"
)

var (
	version   = "dev"
	commit    = "none"
	buildDate = "unknown"
)

//go:embed assets/icon.png
var appIcon []byte

//go:embed assets/tray.png
var trayIcon []byte

type backendTarget struct {
	URL      string
	Attached bool
	Instance *localserver.Instance
}

func main() {
	procutil.RestoreHostHomeEnv()
	initPlatformOverlayScrollbars()
	netproxy.InstallDefaultTransport()
	fs := flag.NewFlagSet("clowder-desktop", flag.ContinueOnError)
	addr := fs.String("addr", localserver.DefaultListenAddr, "HTTP listen address")
	dataPath := fs.String("data", localserver.DefaultDBPath(), "SQLite database path")
	// Ignore OS-injected launcher args (e.g. macOS -psn_0_...) without failing startup.
	_ = fs.Parse(filterDesktopArgs(os.Args[1:]))
	if closeLog, logErr := applog.InitFile(localserver.LogPath(*dataPath)); logErr == nil {
		defer closeLog()
	}

	// Capture executable & bundle path before any in-place update retires the bundle aside.
	startExe, _ := localserver.ResolveExecutablePath()
	startExe = strings.TrimSuffix(startExe, " (deleted)")
	startDesktopInst, _ := updater.DetectCurrentDesktopInstall()
	if startDesktopInst != nil {
		switch startDesktopInst.Kind {
		case updater.DesktopKindMacApp:
			updater.RemoveRetiredMacApps(startDesktopInst.Path)
		case updater.DesktopKindWinDir:
			updater.RemoveRetiredWindowsBinaries(startDesktopInst)
		}
	}

	takingOver := localserver.HasHandoverOffer(*dataPath)
	applog.Info("desktop", "start", "version", version, "pid", os.Getpid(), "takingOver", takingOver)
	if !useWailsSingleInstance() && !takingOver {
		if !acquireDesktopInstanceWithWait(*dataPath, 1500*time.Millisecond) {
			log.Println("another Clowder AI desktop instance is already running; exiting duplicate launch")
			return
		}
	}

	var (
		quitting     atomic.Bool
		handedOver   atomic.Bool
		uiReady      atomic.Bool
		uiMu         sync.Mutex
		app          *application.App
		mainWin      *application.WebviewWindow
		tray         *application.SystemTray
		bridge       *desktopBridge
		badgeCtrl    *wailsBadgeController
		quickBrowser *quickBrowserController
	)

	handoverHooks := &localserver.HandoverHooks{
		DesktopEmbedded: true,
		LaunchSuccessor: func(_, listenAddr, dbPath string) error {
			return launchDesktopSuccessor(startDesktopInst, startExe, listenAddr, dbPath)
		},
		BeforeGive: releaseDesktopInstance,
		OnRollback: retakeDesktopInstance,
		OnHandedOver: func(res server.HandoverResult) {
			handedOver.Store(true)
			log.Printf("desktop hot handover: successor pid=%d (%s) is serving %s; hiding predecessor UI while draining %d topic(s)",
				res.NewPID, res.NewVersion, res.Addr, len(res.DrainingTopics))
			uiMu.Lock()
			a, w, t, br, bc, qb := app, mainWin, tray, bridge, badgeCtrl, quickBrowser
			uiMu.Unlock()
			if qb != nil {
				qb.Close()
			}
			if bc != nil {
				bc.Close()
			}
			if br != nil {
				_ = br.Close()
			}
			var invoke func(func())
			if a != nil {
				invoke = application.InvokeAsync
			}
			var hideWin func()
			if w != nil {
				hideWin = func() { w.Hide() }
			}
			var destroyTray func()
			if t != nil {
				destroyTray = t.Destroy
			}
			hideHandedOverDesktopUI(invoke, hideWin, destroyTray)
		},
		OnDrained: func() {
			quitting.Store(true)
			releaseDesktopInstance()
			uiMu.Lock()
			a := app
			uiMu.Unlock()
			if a != nil {
				application.InvokeAsync(func() {
					a.Quit()
				})
			}
		},
	}

	backend, err := resolveOrStartBackend(*addr, *dataPath, version, handoverHooks)
	if err != nil {
		applog.Error("desktop", "startup.failed", "err", err)
		log.Fatalf("clowder desktop startup failed: %v", err)
	}
	applog.Info("desktop", "backend.ready", "url", backend.URL, "attached", backend.Attached)
	// Sync desktop shell locale from the active backend before creating tray & window UI.
	{
		locCtx, locCancel := context.WithTimeout(context.Background(), 1500*time.Millisecond)
		if loc, ok := fetchBackendLocale(locCtx, backend.URL); ok {
			setDesktopLocale(loc)
		}
		locCancel()
	}
	backendCtrl := newDesktopBackendController(backend, *addr, *dataPath, version, handoverHooks, &quitting)
	watchdogStop := make(chan struct{})
	var stopWatchdogOnce sync.Once
	stopWatchdog := func() {
		stopWatchdogOnce.Do(func() {
			close(watchdogStop)
		})
	}
	if !useWailsSingleInstance() && takingOver {
		_ = acquireDesktopInstanceWithWait(*dataPath, 5*time.Second)
	}
	if backend.Instance != nil && backend.Instance.TookOver() && backend.Instance.PredecessorPID() > 0 &&
		startDesktopInst != nil && startDesktopInst.Kind == updater.DesktopKindMacApp {
		predPID := backend.Instance.PredecessorPID()
		appBundle := startDesktopInst.Path
		go func() {
			if waitForPredecessorExit(predPID, 35*time.Minute) {
				updater.RemoveRetiredMacApps(appBundle)
			}
		}()
	}

	showMainWindow := func() {
		if handedOver.Load() {
			return
		}
		uiMu.Lock()
		w := mainWin
		uiMu.Unlock()
		if w == nil {
			return
		}
		if w.IsMinimised() {
			w.UnMinimise()
		}
		w.Show()
		w.Focus()
	}

	safeNotifier := newSafeNotificationService()
	var bridgeErr error
	br, bridgeErr := startDesktopBridge(backend.URL, safeNotifier, showMainWindow)
	if bridgeErr != nil {
		log.Printf("warn: desktop notification bridge unavailable: %v", bridgeErr)
	} else {
		safeNotifier.SetClickHandler(br.EmitNotificationClick)
	}
	uiMu.Lock()
	bridge = br
	uiMu.Unlock()

	cleanupDesktop := sync.OnceFunc(func() {
		quitting.Store(true)
		stopWatchdog()
		releaseDesktopInstance()
		uiMu.Lock()
		curBridge, curBadge, curQB := bridge, badgeCtrl, quickBrowser
		uiMu.Unlock()
		if curQB != nil {
			curQB.Close()
		}
		if curBadge != nil {
			curBadge.Close()
		}
		if curBridge != nil {
			_ = curBridge.Close()
		}
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		_ = backendCtrl.CloseEmbedded(ctx)
	})

	if fallbackIfWebView2Missing(backend.URL, cleanupDesktop) {
		return
	}

	currentBackendURL := func() string { curURL, _, _ := backendCtrl.Current(); return curURL }

	var singleInst *application.SingleInstanceOptions
	if useWailsSingleInstance() {
		singleInst = &application.SingleInstanceOptions{
			UniqueID: "com.clowder-ai.desktop",
			OnSecondInstanceLaunch: func(_ application.SecondInstanceData) {
				showMainWindow()
			},
		}
	}

	var onError func(error)
	if runtime.GOOS == "windows" {
		onError = func(err error) {
			handleDesktopError(err, false, quitting.Load(), uiReady.Load(), currentBackendURL, cleanupDesktop)
		}
	}
	newApp := application.New(application.Options{
		Windows:     application.WindowsOptions{WndProcInterceptor: browserWindowProc},
		Name:        "Clowder AI",
		Description: dt("本地多 Agent 协作工作台", "Local Multi-Agent Collaboration Workbench"),
		Icon:        appIcon,
		Services: []application.Service{
			application.NewService(safeNotifier),
		},
		Mac: application.MacOptions{
			ApplicationShouldTerminateAfterLastWindowClosed: false,
		},
		SingleInstance: singleInst,
		ShouldQuit: func() bool {
			quitting.Store(true)
			return true
		},
		RawMessageHandler: func(win application.Window, message string, origin *application.OriginInfo) {
			uiMu.Lock()
			qb := quickBrowser
			uiMu.Unlock()
			if qb != nil {
				qb.HandleRawMessage(win, message, origin)
			}
		},
		OnShutdown:   cleanupDesktop,
		ErrorHandler: onError,
	})
	uiMu.Lock()
	app = newApp
	uiMu.Unlock()
	if bridge != nil {
		bridge.SetOpenURLHandler(func(rawURL string) error { return openAppURL(newApp, rawURL) })
	}

	// Standard app menu ensures Cmd+C/V/X/A/Z/Q work properly inside macOS WKWebView.
	app.Menu.Set(application.DefaultApplicationMenu())

	windowURL := backend.URL
	if bridge != nil {
		windowURL = bridge.WindowURL(backend.URL)
	}

	newWin := app.Window.NewWithOptions(buildMainWindowOptions(windowURL))
	newWin.OnWindowEvent(events.Common.WindowRuntimeReady, func(*application.WindowEvent) { uiReady.Store(true) })
	newQB := newQuickBrowserController(
		newApp,
		newWin,
		&quitting,
		func(rawURL string) error { return openAppURL(newApp, rawURL) },
		func(pageURL, pageTitle string) {
			if bridge != nil {
				bridge.EmitQuickBrowserQuote(quickBrowserQuoteEvent{URL: pageURL, Title: pageTitle})
			}
		},
	)
	uiMu.Lock()
	mainWin = newWin
	quickBrowser = newQB
	uiMu.Unlock()
	if bridge != nil {
		bridge.SetQuickBrowser(newQB)
		installBrowser(bridge, newWin)
		winCtrl := newWailsWindowController(newWin, bridge.EmitWindowState)
		bridge.SetWindowController(winCtrl)
		newWin.OnWindowEvent(events.Common.WindowFilesDropped, func(e *application.WindowEvent) {
			if e == nil {
				return
			}
			ctx := e.Context()
			ev := buildDesktopFilesDroppedEvent(ctx.DroppedFiles(), ctx.DropTargetDetails())
			bridge.EmitFilesDropped(ev)
		})
	}

	// Closing the window hides it to the system tray so background Agents and MCP stay alive.
	mainWin.RegisterHook(events.Common.WindowClosing, func(e *application.WindowEvent) {
		if !quitting.Load() {
			mainWin.Hide()
			e.Cancel()
		}
	})

	app.Event.OnApplicationEvent(events.Mac.ApplicationShouldHandleReopen, func(_ *application.ApplicationEvent) {
		showMainWindow()
	})

	// System tray
	newTray := app.SystemTray.New()
	newTray.SetIcon(trayIcon)
	newTray.SetTooltip("Clowder AI")
	newBadgeCtrl := newWailsBadgeController(newWin, newTray)
	uiMu.Lock()
	tray = newTray
	badgeCtrl = newBadgeCtrl
	uiMu.Unlock()
	if bridge != nil {
		bridge.SetBadgeController(newBadgeCtrl)
	}
	newWin.OnWindowEvent(events.Common.WindowShow, func(*application.WindowEvent) {
		newBadgeCtrl.Reapply()
	})
	newWin.OnWindowEvent(events.Common.WindowRestore, func(*application.WindowEvent) {
		newBadgeCtrl.Reapply()
	})
	newWin.OnWindowEvent(events.Common.WindowRuntimeReady, func(*application.WindowEvent) {
		newBadgeCtrl.Reapply()
	})

	trayMenu := app.NewMenu()
	openWinItem := trayMenu.Add(dt("打开 Clowder AI", "Open Clowder AI"))
	openWinItem.OnClick(func(_ *application.Context) {
		showMainWindow()
	})
	openBrowserItem := trayMenu.Add(dt("在浏览器中打开", "Open in Browser"))
	openBrowserItem.OnClick(func(_ *application.Context) {
		curURL, _, _ := backendCtrl.Current()
		if curURL != "" {
			if err := openAppURL(app, curURL); err != nil {
				log.Printf("desktop: open browser: %v", err)
			}
		}
	})
	trayMenu.AddSeparator()

	var autostartItem *application.MenuItem
	autostartEnabled, autostartErr := app.Autostart.IsEnabled()
	if autostartErr == nil {
		autostartItem = trayMenu.AddCheckbox(dt("开机自启", "Launch at Login"), autostartEnabled)
		autostartItem.OnClick(func(_ *application.Context) {
			if autostartItem.Checked() {
				if err := app.Autostart.Enable(); err != nil {
					log.Printf("warn: enable autostart: %v", err)
					autostartItem.SetChecked(false)
				}
			} else {
				if err := app.Autostart.Disable(); err != nil {
					log.Printf("warn: disable autostart: %v", err)
					autostartItem.SetChecked(true)
				}
			}
		})
	}

	formatModeLabel := func(urlStr string, attached bool) string {
		if attached {
			return dt(
				fmt.Sprintf("版本 %s · 后台服务 (%s)", version, urlStr),
				fmt.Sprintf("Version %s · External Server (%s)", version, urlStr),
			)
		}
		return dt(
			fmt.Sprintf("版本 %s · 内置服务 (%s)", version, urlStr),
			fmt.Sprintf("Version %s · Embedded Server (%s)", version, urlStr),
		)
	}
	infoItem := trayMenu.Add(formatModeLabel(backend.URL, backend.Attached))
	infoItem.SetEnabled(false)

	var deskUpdater *desktopUpdater
	updateItem := trayMenu.Add(dt("检查更新…", "Check for Updates…"))
	updateItem.OnClick(func(_ *application.Context) {
		if deskUpdater != nil {
			deskUpdater.OnMenuClick()
		}
	})
	deskUpdater = newDesktopUpdater(app, mainWin, backend.URL, backend.Instance, &quitting, updateItem, version)
	if bridge != nil {
		bridge.SetUpdateHandler(deskUpdater)
		bridge.SetBackendRecoverHandler(backendCtrl.RecoverNow)
		deskUpdater.SetCallbacks(bridge.EmitUpdateStatus, bridge.EmitOpenUpdateModal)
	}
	deskUpdater.StartBackgroundLoop()

	trayMenu.AddSeparator()
	quitItem := trayMenu.Add(dt("退出 Clowder AI", "Quit Clowder AI"))
	quitItem.OnClick(func(_ *application.Context) {
		quitting.Store(true)
		app.Quit()
	})
	tray.SetMenu(trayMenu)

	refreshDesktopLocaleUI := func(_ i18n.Locale) {
		curURL, attached, _ := backendCtrl.Current()
		application.InvokeAsync(func() {
			openWinItem.SetLabel(dt("打开 Clowder AI", "Open Clowder AI"))
			openBrowserItem.SetLabel(dt("在浏览器中打开", "Open in Browser"))
			if autostartItem != nil {
				autostartItem.SetLabel(dt("开机自启", "Launch at Login"))
			}
			infoItem.SetLabel(formatModeLabel(curURL, attached))
			if deskUpdater != nil {
				deskUpdater.RefreshLocale()
			}
			quitItem.SetLabel(dt("退出 Clowder AI", "Quit Clowder AI"))
			if badgeCtrl != nil {
				badgeCtrl.RefreshLocale()
			}
		})
	}
	localeWatcher := newDesktopLocaleWatcher(refreshDesktopLocaleUI)
	localeWatcher.Start(backend.URL, watchdogStop)

	backendCtrl.SetOnBackendChanged(func(prevURL string, next *backendTarget) {
		if next == nil {
			return
		}
		uiMu.Lock()
		w, br := mainWin, bridge
		uiMu.Unlock()
		if br != nil {
			_ = br.SetAllowedOrigin(next.URL)
		}
		if deskUpdater != nil {
			deskUpdater.SetBackend(next.URL, next.Instance)
		}
		localeWatcher.SetBackendURL(next.URL)
		nextWindowURL := next.URL
		if br != nil {
			nextWindowURL = br.WindowURL(next.URL)
		}
		urlChanged := normalizeOriginOrURL(prevURL) != normalizeOriginOrURL(next.URL)
		application.InvokeAsync(func() {
			infoItem.SetLabel(formatModeLabel(next.URL, next.Attached))
			if urlChanged && w != nil {
				w.SetURL(nextWindowURL)
			}
		})
	})
	backendCtrl.StartAttachedWatchdog(watchdogStop)

	if err := app.Run(); err != nil {
		if runtime.GOOS == "windows" && handleDesktopError(err, true, quitting.Load(), uiReady.Load(), currentBackendURL, cleanupDesktop) {
			return
		}
		log.Fatalf("clowder desktop exited with error: %v", err)
	}
}

func resolveOrStartBackend(addr, dataPath, ver string, handover *localserver.HandoverHooks) (*backendTarget, error) {
	// 0. If a predecessor is actively offering a hot handover socket for this dataPath,
	// take over immediately instead of attaching to the draining predecessor.
	if !localserver.HasHandoverOffer(dataPath) {
		// 1. Reuse an already-running Clowder server recorded in server.json if healthy.
		if st, err := localserver.ReadState(dataPath); err == nil && strings.TrimSpace(st.Addr) != "" {
			if _, ok := localserver.QueryHealth(st.Addr); ok {
				return &backendTarget{
					URL:      localserver.NormalizeLoopbackURL(st.Addr),
					Attached: true,
				}, nil
			}
		}
		// 2. Non-Windows may reuse a server listening on the requested address.
		// Windows only trusts the server.json identity record above.
		if runtime.GOOS != "windows" {
			if _, ok := localserver.QueryHealth(addr); ok {
				return &backendTarget{URL: localserver.NormalizeLoopbackURL(addr), Attached: true}, nil
			}
		}
	}

	cliBin := resolveCLIBinary()
	opts := localserver.Options{
		Addr:           addr,
		DataPath:       dataPath,
		Version:        ver,
		CLIBinPath:     cliBin,
		SeedCwdProject: false,
		Handover:       handover,
	}
	inst, err := localserver.Start(context.Background(), opts)
	if err != nil && addr != "127.0.0.1:0" {
		// Port may be occupied by an unrelated local app; fall back to an ephemeral loopback port.
		log.Printf("warn: listen %s failed (%v); falling back to ephemeral port", addr, err)
		opts.Addr = "127.0.0.1:0"
		inst, err = localserver.Start(context.Background(), opts)
	}
	if err != nil {
		return nil, fmt.Errorf("start embedded server: %w", err)
	}
	return &backendTarget{
		URL:      inst.URL(),
		Attached: false,
		Instance: inst,
	}, nil
}

func launchDesktopSuccessor(inst *updater.DesktopInstall, fallbackExe, addr, dataPath string) error {
	var extraArgs []string
	if addr != "" && addr != localserver.DefaultListenAddr {
		extraArgs = append(extraArgs, "--addr", addr)
	}
	if dataPath != "" && dataPath != localserver.DefaultDBPath() {
		extraArgs = append(extraArgs, "--data", dataPath)
	}
	if inst != nil {
		return updater.LaunchDesktopBeside(inst, extraArgs...)
	}
	if fallbackExe == "" {
		return fmt.Errorf("desktop executable path is unknown")
	}
	cmd := exec.Command(fallbackExe, extraArgs...)
	cmd.Stdin = nil
	cmd.Stdout = nil
	cmd.Stderr = nil
	if err := cmd.Start(); err != nil {
		return err
	}
	_ = cmd.Process.Release()
	return nil
}

// resolveCLIBinary locates the companion `clowder` CLI executable used by Agents
// for `clowder ping/peer/work/db` and MCP stdio bridges.
func resolveCLIBinary() string {
	binName := "clowder"
	if runtime.GOOS == "windows" {
		binName = "clowder.exe"
	}

	if exe, err := localserver.ResolveExecutablePath(); err == nil && exe != "" {
		exeDir := filepath.Dir(exe)
		candidates := []string{
			// Bundled next to the desktop binary (Windows / Linux)
			filepath.Join(exeDir, binName),
			filepath.Join(exeDir, "bin", binName),
			// Bundled inside macOS .app/Contents/Resources/bin/clowder
			filepath.Join(exeDir, "..", "Resources", "bin", binName),
		}
		for _, c := range candidates {
			if isExecutableFile(c) {
				if abs, err := filepath.Abs(c); err == nil {
					return abs
				}
				return c
			}
		}
	}

	if p, err := exec.LookPath(binName); err == nil && p != "" {
		return p
	}
	if home, err := os.UserHomeDir(); err == nil && home != "" {
		localBin := filepath.Join(home, ".local", "bin", binName)
		if isExecutableFile(localBin) {
			return localBin
		}
	}
	exe, _ := localserver.ResolveExecutablePath()
	return exe
}

func isExecutableFile(path string) bool {
	fi, err := os.Stat(path)
	return err == nil && !fi.IsDir()
}

var hidePredecessorFromDockFn = hidePredecessorFromDock

func hideHandedOverDesktopUI(invoke func(func()), hideWindow func(), destroyTray func()) {
	hide := func() {
		if hideWindow != nil {
			hideWindow()
		}
		if destroyTray != nil {
			destroyTray()
		}
		if hidePredecessorFromDockFn != nil {
			hidePredecessorFromDockFn()
		}
	}
	if invoke != nil {
		invoke(hide)
		return
	}
	hide()
}

func filterDesktopArgs(args []string) []string {
	out := make([]string, 0, len(args))
	for _, a := range args {
		if strings.HasPrefix(a, "-psn_") {
			continue
		}
		out = append(out, a)
	}
	return out
}
