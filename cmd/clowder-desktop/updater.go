package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"net/http"
	"os"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/handoff"
	"github.com/meow-club/clowder-ai-air/internal/localserver"
	"github.com/meow-club/clowder-ai-air/internal/server"
	"github.com/meow-club/clowder-ai-air/internal/updater"
	"github.com/wailsapp/wails/v3/pkg/application"
)

const (
	autoCheckInitialDelay      = 15 * time.Second
	autoCheckInterval          = 1 * time.Hour
	defaultQuitWatchdogTimeout = 8 * time.Second
)

type desktopUpdater struct {
	app                 *application.App
	mainWin             *application.WebviewWindow
	backendURL          string
	embedded            *localserver.Instance
	quitting            *atomic.Bool
	menuItem            *application.MenuItem
	repo                string
	apiBase             string
	currentVersion      string
	onStateChange       func(updater.UpdateStatus)
	onOpenModal         func()
	scheduleRelaunchFn  func(*updater.DesktopInstall, time.Duration) error
	quitAppFn           func()
	forceExitFn         func(int)
	quitWatchdogTimeout time.Duration

	mu             sync.Mutex
	busy           bool
	notifiedTag    string
	pendingRestart bool
	pendingTag     string
	pendingInstall *updater.DesktopInstall
	pendingRelease *updater.Release
	status         updater.UpdateStatus
}

func newDesktopUpdater(
	app *application.App,
	mainWin *application.WebviewWindow,
	backendURL string,
	embedded *localserver.Instance,
	quitting *atomic.Bool,
	menuItem *application.MenuItem,
	currentVersion string,
) *desktopUpdater {
	repo, apiBase := updater.ResolveRepoAndAPIBase("", "")
	u := &desktopUpdater{
		app:                 app,
		mainWin:             mainWin,
		backendURL:          backendURL,
		embedded:            embedded,
		quitting:            quitting,
		menuItem:            menuItem,
		repo:                repo,
		apiBase:             apiBase,
		currentVersion:      currentVersion,
		scheduleRelaunchFn:  updater.ScheduleDesktopRelaunch,
		quitWatchdogTimeout: defaultQuitWatchdogTimeout,
		status: updater.UpdateStatus{
			Managed:             true,
			RuntimeKind:         "desktop",
			SupportsHotHandover: handoff.Supported(),
			CurrentVersion:      currentVersion,
			State:               updater.UpdateStateIdle,
		},
	}
	if app != nil {
		u.forceExitFn = os.Exit
	}
	return u
}

func (u *desktopUpdater) SetCallbacks(onStateChange func(updater.UpdateStatus), onOpenModal func()) {
	u.mu.Lock()
	u.onStateChange = onStateChange
	u.onOpenModal = onOpenModal
	u.mu.Unlock()
}

func (u *desktopUpdater) SetBackend(backendURL string, embedded *localserver.Instance) {
	u.mu.Lock()
	u.backendURL = backendURL
	u.embedded = embedded
	u.mu.Unlock()
}

func (u *desktopUpdater) getBackend() (string, *localserver.Instance) {
	u.mu.Lock()
	defer u.mu.Unlock()
	return u.backendURL, u.embedded
}

func (u *desktopUpdater) Status() updater.UpdateStatus {
	u.mu.Lock()
	defer u.mu.Unlock()
	return u.copyStatusLocked()
}

func (u *desktopUpdater) copyStatusLocked() updater.UpdateStatus {
	st := u.status
	if len(st.Releases) > 0 {
		rels := make([]updater.UpdateReleaseNote, len(st.Releases))
		for i, rel := range st.Releases {
			if len(rel.Items) > 0 {
				items := make([]updater.ChangelogItem, len(rel.Items))
				copy(items, rel.Items)
				rel.Items = items
			}
			rels[i] = rel
		}
		st.Releases = rels
	}
	if len(st.WorkingTopics) > 0 {
		wt := make([]string, len(st.WorkingTopics))
		copy(wt, st.WorkingTopics)
		st.WorkingTopics = wt
	}
	return st
}

func (u *desktopUpdater) updateStatus(fn func(st *updater.UpdateStatus)) updater.UpdateStatus {
	u.mu.Lock()
	fn(&u.status)
	snap := u.copyStatusLocked()
	cb := u.onStateChange
	u.mu.Unlock()
	if cb != nil {
		cb(snap)
	}
	return snap
}

func (u *desktopUpdater) setMenuLabel(label string, enabled bool) {
	if u.menuItem == nil {
		return
	}
	u.menuItem.SetLabel(label)
	u.menuItem.SetEnabled(enabled)
}

func (u *desktopUpdater) StartBackgroundLoop() {
	if strings.TrimSpace(os.Getenv("CLOWDER_DISABLE_AUTO_UPDATE")) == "1" {
		return
	}
	forceCheck := strings.TrimSpace(os.Getenv("CLOWDER_FORCE_UPDATE_CHECK")) == "1"
	// Only run silent periodic checks on tagged release builds; local dev/commit builds
	// can still trigger manual checks from the UI or tray menu at any time.
	if !forceCheck && !updater.IsReleaseSemver(u.currentVersion) {
		return
	}
	go func() {
		timer := time.NewTimer(autoCheckInitialDelay)
		defer timer.Stop()
		<-timer.C
		if u.quitting != nil && u.quitting.Load() {
			return
		}
		u.checkInBackground()

		ticker := time.NewTicker(autoCheckInterval)
		defer ticker.Stop()
		for range ticker.C {
			if u.quitting != nil && u.quitting.Load() {
				return
			}
			u.checkInBackground()
		}
	}()
}

// OnMenuClick handles clicking the tray's "检查更新…" / "发现新版本…" / "点击重启" menu item.
func (u *desktopUpdater) OnMenuClick() {
	u.mu.Lock()
	pendingRestart := u.pendingRestart
	install := u.pendingInstall
	tag := u.pendingTag
	hasAvailable := u.status.Available
	onOpenModal := u.onOpenModal
	u.mu.Unlock()

	if pendingRestart && install != nil {
		go u.tryRestartNow(install, tag, false)
		return
	}
	if hasAvailable && onOpenModal != nil {
		u.showWindow()
		onOpenModal()
		return
	}

	go func() {
		st := u.CheckSync(true)
		if st.Available && onOpenModal != nil {
			u.showWindow()
			onOpenModal()
		}
	}()
}

func (u *desktopUpdater) showWindow() {
	if u.mainWin == nil {
		return
	}
	if u.mainWin.IsMinimised() {
		u.mainWin.UnMinimise()
	}
	u.mainWin.Show()
	u.mainWin.Focus()
}

// CheckAuto honors the shared auto-check preference before contacting GitHub,
// returning the cached status untouched when automatic checks are disabled or
// the backend preference cannot be read.
func (u *desktopUpdater) CheckAuto() updater.UpdateStatus {
	backendURL, _ := u.getBackend()
	client := http.Client{Timeout: 3 * time.Second}
	resp, err := client.Get(strings.TrimRight(backendURL, "/") + "/api/v1/update/auto-check")
	if err != nil {
		return u.Status()
	}
	defer resp.Body.Close()
	var cfg struct {
		Enabled bool `json:"enabled"`
	}
	if resp.StatusCode == http.StatusOK && json.NewDecoder(resp.Body).Decode(&cfg) == nil && cfg.Enabled {
		return u.CheckSync(false)
	}
	return u.Status()
}

// Read the shared preference on every tick, including when the backend runs
// in a separate process. Skip this tick if the preference cannot be read.
func (u *desktopUpdater) checkInBackground() {
	_ = u.CheckAuto()
}

func (u *desktopUpdater) fetchUpdateChannel() updater.ReleaseChannel {
	backendURL, _ := u.getBackend()
	if strings.TrimSpace(backendURL) == "" {
		return updater.ChannelStable
	}
	client := http.Client{Timeout: 3 * time.Second}
	resp, err := client.Get(strings.TrimRight(backendURL, "/") + "/api/v1/update/channel")
	if err != nil {
		return updater.ChannelStable
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return updater.ChannelStable
	}
	var cfg struct {
		Channel string `json:"channel"`
	}
	if json.NewDecoder(resp.Body).Decode(&cfg) != nil {
		return updater.ChannelStable
	}
	ch, ok := updater.NormalizeReleaseChannel(cfg.Channel)
	if !ok {
		return updater.ChannelStable
	}
	return ch
}

// CheckSync checks GitHub Releases synchronously and returns the latest UpdateStatus.
func (u *desktopUpdater) CheckSync(interactive bool) updater.UpdateStatus {
	u.mu.Lock()
	if u.busy || u.pendingRestart {
		snap := u.copyStatusLocked()
		u.mu.Unlock()
		return snap
	}
	u.busy = true
	u.mu.Unlock()

	defer func() {
		u.mu.Lock()
		u.busy = false
		u.mu.Unlock()
	}()

	channel := u.fetchUpdateChannel()
	u.setMenuLabel("正在检查更新…", false)
	u.updateStatus(func(st *updater.UpdateStatus) {
		st.Channel = channel
		st.State = updater.UpdateStateChecking
		st.Error = ""
	})

	rel, asset, hasUpdate, err := updater.CheckDesktopRelease(updater.DesktopReleaseOptions{
		CurrentVersion: u.currentVersion,
		Channel:        channel,
		Repo:           u.repo,
		APIBase:        u.apiBase,
		GOOS:           runtime.GOOS,
		GOARCH:         runtime.GOARCH,
	})

	u.setMenuLabel("检查更新…", true)
	nowStr := time.Now().UTC().Format(time.RFC3339)

	if err != nil {
		snap := u.updateStatus(func(st *updater.UpdateStatus) {
			st.CheckedAt = nowStr
			st.Channel = channel
			if st.Available {
				st.State = updater.UpdateStateAvailable
			} else {
				st.State = updater.UpdateStateError
			}
			st.Error = err.Error()
		})
		if interactive && (u.mainWin == nil || !u.mainWin.IsVisible()) {
			u.showErrorDialog("检查更新失败", err.Error())
		} else if !interactive {
			log.Printf("auto-update check skipped: %v", err)
		}
		return snap
	}

	isPre := rel.Prerelease || updater.IsPrereleaseVersion(rel.TagName)
	if !hasUpdate {
		releaseBody, releaseNotes := updater.ResolveUIReleaseNotesForChannel(u.apiBase, u.repo, u.currentVersion, rel, channel, false)
		snap := u.updateStatus(func(st *updater.UpdateStatus) {
			st.CheckedAt = nowStr
			st.Channel = channel
			st.State = updater.UpdateStateUpToDate
			st.Available = false
			st.LatestVersion = rel.TagName
			st.LatestPrerelease = isPre
			st.ReleaseName = strings.TrimSpace(rel.Name)
			st.ReleaseBody = releaseBody
			st.ReleaseURL = strings.TrimSpace(rel.HTMLURL)
			st.PublishedAt = strings.TrimSpace(rel.PublishedAt)
			st.Releases = releaseNotes
			st.CanSelfUpdate = false
			st.UnsupportedReason = ""
			st.WorkingTopics = nil
			st.Error = ""
		})
		if interactive && (u.mainWin == nil || !u.mainWin.IsVisible()) {
			u.showInfoDialog("已是最新版本", fmt.Sprintf("当前已是最新版本 %s（%s）。", rel.TagName, u.currentVersion))
		}
		return snap
	}

	releaseBody, releaseNotes := updater.ResolveUIReleaseNotesForChannel(u.apiBase, u.repo, u.currentVersion, rel, channel, true)

	install, canSelfUpdate := updater.DetectCurrentDesktopInstall()
	unsupportedReason := ""
	if !canSelfUpdate {
		unsupportedReason = "当前为源码或非打包运行方式，请前往发布页下载安装包，或在仓库执行 `clowder update --from-source`。"
	} else if asset == nil {
		canSelfUpdate = false
		unsupportedReason = fmt.Sprintf("Release %s 未包含当前平台的桌面安装包（%s）。", rel.TagName, updater.DesktopAssetName(rel.TagName, runtime.GOOS, runtime.GOARCH))
	}

	u.mu.Lock()
	u.pendingRelease = rel
	if canSelfUpdate {
		u.pendingInstall = install
	} else {
		u.pendingInstall = nil
	}
	u.notifiedTag = rel.TagName
	u.mu.Unlock()

	u.setMenuLabel("发现新版本 "+rel.TagName+"…", true)
	return u.updateStatus(func(st *updater.UpdateStatus) {
		st.CheckedAt = nowStr
		st.Channel = channel
		st.State = updater.UpdateStateAvailable
		st.Available = true
		st.LatestVersion = rel.TagName
		st.LatestPrerelease = isPre
		st.ReleaseName = strings.TrimSpace(rel.Name)
		st.ReleaseBody = releaseBody
		st.ReleaseURL = strings.TrimSpace(rel.HTMLURL)
		st.PublishedAt = strings.TrimSpace(rel.PublishedAt)
		st.Releases = releaseNotes
		st.CanSelfUpdate = canSelfUpdate
		st.UnsupportedReason = unsupportedReason
		st.WorkingTopics = nil
		st.Error = ""
	})
}

// Apply triggers downloading, verifying, installing, and restarting to the latest release.
func (u *desktopUpdater) Apply() (updater.UpdateStatus, error) {
	u.mu.Lock()
	if u.pendingRestart && u.pendingInstall != nil {
		install := u.pendingInstall
		tag := u.pendingTag
		snap := u.copyStatusLocked()
		u.mu.Unlock()
		go u.tryRestartNow(install, tag, true)
		return snap, nil
	}
	if u.busy {
		snap := u.copyStatusLocked()
		u.mu.Unlock()
		return snap, nil
	}
	if !u.status.Available || u.pendingRelease == nil {
		snap := u.copyStatusLocked()
		u.mu.Unlock()
		return snap, errors.New("当前没有待安装的新版本")
	}
	if !u.status.CanSelfUpdate || u.pendingInstall == nil {
		reason := u.status.UnsupportedReason
		if reason == "" {
			reason = "当前运行方式不支持应用内自动更新"
		}
		snap := u.copyStatusLocked()
		u.mu.Unlock()
		return snap, errors.New(reason)
	}
	rel := u.pendingRelease
	install := u.pendingInstall
	u.busy = true
	u.mu.Unlock()

	snap := u.updateStatus(func(st *updater.UpdateStatus) {
		st.State = updater.UpdateStateDownloading
		st.Error = ""
	})
	go u.performUpdate(rel, install)
	return snap, nil
}

// Restart triggers restarting into an already-installed pending update.
func (u *desktopUpdater) Restart() (updater.UpdateStatus, error) {
	u.mu.Lock()
	if !u.pendingRestart || u.pendingInstall == nil {
		snap := u.copyStatusLocked()
		u.mu.Unlock()
		return snap, errors.New("当前没有待重启的新版本")
	}
	install := u.pendingInstall
	tag := u.pendingTag
	u.mu.Unlock()

	snap := u.updateStatus(func(st *updater.UpdateStatus) {
		st.State = updater.UpdateStateRestarting
		st.Error = ""
	})
	go u.tryRestartNow(install, tag, true)
	return snap, nil
}

// OpenReleasePage opens the latest release HTML URL in the user's browser.
func (u *desktopUpdater) OpenReleasePage() error {
	u.mu.Lock()
	urlStr := strings.TrimSpace(u.status.ReleaseURL)
	u.mu.Unlock()
	if urlStr == "" {
		urlStr = fmt.Sprintf("https://github.com/%s/releases", u.repo)
	}
	if u.app == nil {
		return errors.New("desktop application is not initialized")
	}
	return openAppURL(u.app, urlStr)
}

func (u *desktopUpdater) performUpdate(rel *updater.Release, install *updater.DesktopInstall) {
	defer func() {
		u.mu.Lock()
		u.busy = false
		u.mu.Unlock()
	}()

	u.setMenuLabel("正在下载更新 "+rel.TagName+"…", false)
	u.updateStatus(func(st *updater.UpdateStatus) {
		st.State = updater.UpdateStateDownloading
		st.Error = ""
	})

	tag, err := updater.UpdateDesktopFromGitHubRelease(updater.DesktopReleaseOptions{
		Install:        install,
		CurrentVersion: u.currentVersion,
		TargetVersion:  rel.TagName,
		Repo:           u.repo,
		APIBase:        u.apiBase,
		GOOS:           runtime.GOOS,
		GOARCH:         runtime.GOARCH,
		Force:          true,
	})
	if err != nil {
		u.setMenuLabel("发现新版本 "+rel.TagName+"…", true)
		u.updateStatus(func(st *updater.UpdateStatus) {
			st.State = updater.UpdateStateError
			st.Error = err.Error()
		})
		return
	}

	u.mu.Lock()
	u.pendingRestart = true
	u.pendingTag = tag
	u.pendingInstall = install
	u.mu.Unlock()

	u.setMenuLabel("已就绪 "+tag+" · 点击重启", true)
	u.updateStatus(func(st *updater.UpdateStatus) {
		st.State = updater.UpdateStateRestarting
		st.LatestVersion = tag
		st.Error = ""
	})

	u.tryRestartNow(install, tag, false)
}

func (u *desktopUpdater) tryRestartNow(install *updater.DesktopInstall, tag string, forceRestart bool) {
	backendURL, embedded := u.getBackend()
	// 1. Embedded desktop on Unix: hand off the live socket to the new desktop app
	// immediately even while topics are working; this process hides and drains silently.
	if embedded != nil && handoff.Supported() {
		ctx, cancel := context.WithTimeout(context.Background(), 45*time.Second)
		_, err := embedded.Handover(ctx, server.HandoverRequest{Reason: "desktop update " + tag})
		cancel()
		if err == nil {
			return
		}
		log.Printf("warn: desktop hot handover failed (%v); falling back to idle-guarded relaunch", err)
	}

	// 2. Attached desktop (external server): hot-reload the external server if supported,
	// then relaunch this thin desktop shell without interrupting any running agents.
	if embedded == nil {
		if handoff.Supported() {
			ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
			_, _ = localserver.RequestHandover(ctx, backendURL, server.HandoverRequest{
				ExePath: install.CLIBinPath,
				Reason:  "desktop update " + tag,
			})
			cancel()
		}
		if err := u.scheduleRelaunch(install, 1*time.Second); err != nil {
			u.updateStatus(func(st *updater.UpdateStatus) {
				st.State = updater.UpdateStateError
				st.Error = fmt.Sprintf("已成功更新至 %s，但自动重启失败（%v），请退出后重新打开 Clowder AI。", tag, err)
			})
			return
		}
		u.quitForRelaunch()
		return
	}

	// 3. Fallback (Windows or handover failure): guard against interrupting active topics unless forced.
	if !forceRestart {
		if working, err := updater.QueryWorkingTopics(backendURL); err == nil && len(working) > 0 {
			u.updateStatus(func(st *updater.UpdateStatus) {
				st.State = updater.UpdateStateWaitingIdle
				st.WorkingTopics = working
				st.Error = ""
			})
			return
		}
	}

	if err := u.scheduleRelaunch(install, 1*time.Second); err != nil {
		u.updateStatus(func(st *updater.UpdateStatus) {
			st.State = updater.UpdateStateError
			st.Error = fmt.Sprintf("已成功更新至 %s，但自动重启失败（%v），请退出后重新打开 Clowder AI。", tag, err)
		})
		return
	}
	u.quitForRelaunch()
}

func (u *desktopUpdater) scheduleRelaunch(install *updater.DesktopInstall, delay time.Duration) error {
	if u.scheduleRelaunchFn != nil {
		return u.scheduleRelaunchFn(install, delay)
	}
	return updater.ScheduleDesktopRelaunch(install, delay)
}

// quitForRelaunch terminates the outgoing desktop process cleanly after a
// relauncher has been scheduled, armed with a bounded watchdog so a stalled
// UI/WebView2/background teardown can never leave the relauncher blocked on
// the OS single-instance lock.
func (u *desktopUpdater) quitForRelaunch() {
	if u.quitting != nil {
		u.quitting.Store(true)
	}
	if u.forceExitFn != nil {
		timeout := u.quitWatchdogTimeout
		if timeout <= 0 {
			timeout = defaultQuitWatchdogTimeout
		}
		exitFn := u.forceExitFn
		_, embedded := u.getBackend()
		go func() {
			timer := time.NewTimer(timeout)
			defer timer.Stop()
			<-timer.C
			log.Printf("warn: desktop quit exceeded %s during update relaunch; forcing exit so updated app can start", timeout)
			releaseDesktopInstance()
			if embedded != nil && !embedded.HandedOff() {
				ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
				_ = embedded.Close(ctx)
				cancel()
			}
			exitFn(0)
		}()
	}
	if u.quitAppFn != nil {
		u.quitAppFn()
		return
	}
	if u.app != nil {
		win := u.mainWin
		app := u.app
		application.InvokeAsync(func() {
			if win != nil {
				win.Hide()
			}
			app.Quit()
		})
	}
}

func (u *desktopUpdater) showInfoDialog(title, msg string) {
	if u.app == nil {
		return
	}
	dlg := u.app.Dialog.Info().SetTitle(title).SetMessage(msg)
	if u.mainWin != nil && u.mainWin.IsVisible() {
		dlg.AttachToWindow(u.mainWin)
	}
	dlg.Show()
}

func (u *desktopUpdater) showErrorDialog(title, msg string) {
	if u.app == nil {
		return
	}
	dlg := u.app.Dialog.Error().SetTitle(title).SetMessage(msg)
	if u.mainWin != nil && u.mainWin.IsVisible() {
		dlg.AttachToWindow(u.mainWin)
	}
	dlg.Show()
}
