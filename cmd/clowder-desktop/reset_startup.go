package main

import (
	"crypto/rand"
	"fmt"
	"html"
	"net/http"
	"os"
	"path/filepath"
	"sync/atomic"

	"github.com/meow-club/clowder-ai-air/internal/opener"
	"github.com/meow-club/clowder-ai-air/internal/procutil"
	"github.com/wailsapp/wails/v3/pkg/application"
)

const resetEnv = "CLOWDER_FACTORY_RESET_NONCE"

// Launch directly so Start errors reach the requesting window. Only this
// child inherits the ticket, and it waits for the old PID before deletion.
func scheduleFactoryReset(nonce string) error {
	exe, err := os.Executable()
	if err != nil {
		return err
	}
	cmd := procutil.Command(exe, os.Args[1:]...)
	cmd.Env = append(os.Environ(), resetEnv+"="+nonce)
	if err := cmd.Start(); err != nil {
		return err
	}
	_ = cmd.Process.Release()
	return nil
}

func (b *desktopBridge) handleFreshReset(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		http.Error(w, "method not allowed", 405)
		return
	}
	if !b.authorized(r, false) {
		http.Error(w, "unauthorized", 401)
		return
	}
	writeBridgeJSON(w, 200, map[string]bool{"freshReset": b.freshReset.Swap(false)})
}

// This window has no backend or database. Never embed the deletion ticket in HTML.
func showResetFailure(db, nonce string, cause error) {
	dir := filepath.Dir(db)
	token := rand.Text()
	var retry atomic.Bool
	var app *application.App
	app = application.New(application.Options{Name: "Clowder AI", Icon: appIcon, RawMessageHandler: func(win application.Window, msg string, _ *application.OriginInfo) {
		switch msg {
		case token + "open":
			if err := opener.OpenFile(dir); err != nil {
				win.SetTitle(err.Error())
			}
		case token + "retry":
			if !retry.CompareAndSwap(false, true) {
				return
			}
			if err := scheduleFactoryReset(nonce); err != nil {
				retry.Store(false)
				win.SetTitle(err.Error())
				return
			}
			app.Quit()
		}
	}})
	page := fmt.Sprintf(`<!doctype html><meta charset="utf-8"><style>body{font:15px/1.6 system-ui;margin:32px;overflow-wrap:anywhere;color-scheme:light dark}h2{color:#c54840}button{font:inherit;padding:6px 12px;margin:4px;border-radius:8px;border:1px solid #8886}button:last-of-type{background:#2863ca;color:white}</style>
 <h2>%s</h2><p>%s</p><code>%s</code><p>%s</p>
 <button onclick="send('open')">%s</button><button onclick="send('retry')">%s</button>
 <script>function send(action){const msg='%s'+action;if(window.chrome?.webview)window.chrome.webview.postMessage(msg);else window.webkit.messageHandlers.external.postMessage(msg)}</script>`,
		dt("清理未完成", "Reset incomplete"), html.EscapeString(dir), html.EscapeString(cause.Error()), dt("已暂停启动。请关闭占用文件的程序，在确认后两分钟内重试。", "Startup paused. Close programs using these files and retry within two minutes of confirmation."), dt("打开数据目录", "Open data folder"), dt("重新尝试清理", "Retry reset"), token)
	app.Window.NewWithOptions(application.WebviewWindowOptions{Title: "Clowder AI", Width: 620, Height: 450, HTML: page})
	if err := app.Run(); err != nil {
		fmt.Fprintln(os.Stderr, cause, err)
	}
}
