package server

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"net/http"
	"os"
	"strings"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/applog"
	"github.com/meow-club/clowder-ai-air/internal/browser"
	"github.com/meow-club/clowder-ai-air/internal/library"
)

const (
	browserConfigSettingKey      = "clowder_browser_config"
	browserAutoRegisterOptOutKey = "clowder_browser_autoregister_optout"
)

// SetBrowserEnv configures the local server URL and executable path used when
// installing the Chrome extension and registering the clowder-browser MCP server.
func (s *Server) SetBrowserEnv(serverURL, binPath string) {
	s.browserURL = strings.TrimRight(strings.TrimSpace(serverURL), "/")
	s.browserBin = strings.TrimSpace(binPath)
	if s.browserURL != "" {
		browser.Refresh(s.browserURL)
	}
}

func (s *Server) browserServerURL() string {
	if s.browserURL != "" {
		return s.browserURL
	}
	return "http://127.0.0.1:3030"
}

func (s *Server) browserBinPath() string {
	if s.browserBin != "" {
		return s.browserBin
	}
	if exe, err := os.Executable(); err == nil && exe != "" {
		return exe
	}
	return "clowder"
}

func (s *Server) loadBrowserConfig() {
	if s.store == nil || s.browser == nil {
		return
	}
	raw, err := s.store.GetSetting(context.Background(), browserConfigSettingKey)
	if err != nil || strings.TrimSpace(raw) == "" {
		return
	}
	var cfg browser.Config
	if json.Unmarshal([]byte(raw), &cfg) == nil {
		s.browser.SetConfig(cfg)
	}
}

func (s *Server) handleBrowserWS(w http.ResponseWriter, r *http.Request) {
	s.browser.ServeWS(w, r)
}

func (s *Server) handleBrowserMCP(w http.ResponseWriter, r *http.Request) {
	s.browser.ServeMCP(w, r)
}

func (s *Server) handleBrowserCloseSession(w http.ResponseWriter, r *http.Request) {
	sid := strings.TrimSpace(r.PathValue("id"))
	closed := s.browser.CloseSession(r.Context(), sid)
	writeJSON(w, http.StatusOK, map[string]any{"closed": closed})
}

func (s *Server) handleBrowserStatus(w http.ResponseWriter, r *http.Request) {
	writeJSON(w, http.StatusOK, s.browserStatusPayload())
}

func (s *Server) cachedDetectedBrowsers() []browser.BrowserInfo {
	if s.detectBrowsersFn == nil {
		return []browser.BrowserInfo{}
	}
	s.detectedBrowsersMu.Lock()
	defer s.detectedBrowsersMu.Unlock()
	if time.Since(s.detectedBrowsersAt) < 30*time.Second && s.detectedBrowsersCache != nil {
		out := make([]browser.BrowserInfo, len(s.detectedBrowsersCache))
		copy(out, s.detectedBrowsersCache)
		return out
	}
	detected := s.detectBrowsersFn()
	if detected == nil {
		detected = []browser.BrowserInfo{}
	}
	s.detectedBrowsersCache = detected
	s.detectedBrowsersAt = time.Now()
	out := make([]browser.BrowserInfo, len(detected))
	copy(out, detected)
	return out
}

func (s *Server) browserStatusPayload() map[string]any {
	st := s.browser.Status()
	var embedded, extension bool
	for _, b := range st.Browsers {
		embedded = embedded || b.Kind == "embedded"
		extension = extension || b.Kind == "extension"
	}
	return map[string]any{
		"connected": st.Connected, "embeddedConnected": embedded, "extensionConnected": extension,
		"browsers":         st.Browsers,
		"detectedBrowsers": s.cachedDetectedBrowsers(),
		"managedCount":     st.ManagedCount,
		"activeSessions":   st.ActiveSessions,
		"extensionId":      st.ExtensionID,
		"extensionVersion": st.ExtensionVersion,
		"extensionDir":     st.ExtensionDir,
		"extensionWritten": st.ExtensionWritten,
		"config":           st.Config,
		"binPath":          s.browserBinPath(),
		"serverUrl":        s.browserServerURL(),
	}
}

func (s *Server) handleBrowserInstall(w http.ResponseWriter, r *http.Request) {
	var body struct {
		Dir string `json:"dir"`
	}
	if err := decodeOptionalJSON(r, &body); err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	dir := strings.TrimSpace(body.Dir)
	if dir == "" {
		dir = browser.DefaultDir()
	}
	if err := browser.Write(dir, s.browserServerURL()); err != nil {
		writeErr(w, http.StatusInternalServerError, err)
		return
	}
	writeJSON(w, http.StatusOK, s.browserStatusPayload())
}

func (s *Server) handleBrowserClean(w http.ResponseWriter, r *http.Request) {
	closed := s.browser.CleanAll(r.Context())
	writeJSON(w, http.StatusOK, map[string]any{
		"closed": closed,
		"status": s.browserStatusPayload(),
	})
}

func (s *Server) handleBrowserConfig(w http.ResponseWriter, r *http.Request) {
	var cfg browser.Config
	if err := decodeJSON(r, &cfg); err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	applied := s.browser.SetConfig(cfg)
	if s.store != nil {
		if b, err := json.Marshal(applied); err == nil {
			_ = s.store.SetSetting(r.Context(), browserConfigSettingKey, string(b))
		}
	}
	writeJSON(w, http.StatusOK, s.browserStatusPayload())
}

func (s *Server) autoRegisterEmbeddedBrowserMCP() {
	ctx := s.lifeCtx
	if ctx == nil {
		ctx = context.Background()
	}
	if s.store != nil {
		optOut, err := s.store.GetSetting(ctx, browserAutoRegisterOptOutKey)
		if err != nil {
			applog.Warn("browser", "autoregister.optout_read_failed", "err", err)
			return
		}
		if strings.TrimSpace(optOut) == "1" {
			return
		}
	}
	mgr := s.libMgr()
	if view, err := mgr.View(); err == nil {
		for _, m := range view.MCP {
			if m.Name == "clowder-browser" {
				return
			}
		}
	}
	if _, err := mgr.UpsertBuiltinMCP(library.MCPServer{
		Name:      "clowder-browser",
		Transport: "stdio",
		Command:   s.browserBinPath(),
		Args:      []string{"mcp", "browser"},
		Local:     true,
		Disabled:  false,
		Note:      "猫咖内置浏览器工具（桌面端开箱即用，复用本机登录态；也可选配外置 Chrome / Edge 扩展，空闲与退出自动回收托管页）",
	}); err != nil {
		applog.Warn("browser", "autoregister.upsert_failed", "err", err)
	}
}

// handleBrowserEnableMCP registers the built-in `clowder-browser` stdio MCP in
// the Library, syncs it to installed agents, and optionally extracts the Chrome
// extension folder + launches Chrome + Finder when guided extension install is requested.
func (s *Server) handleBrowserEnableMCP(w http.ResponseWriter, r *http.Request) {
	var body struct {
		OpenGuide   bool   `json:"openGuide"`
		BrowserID   string `json:"browserId"`
		BrowserHint string `json:"browserHint"`
	}
	if err := decodeOptionalJSON(r, &body); err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}

	// Re-enabling explicitly clears any previous uninstall opt-out.
	if s.store != nil {
		if err := s.store.SetSetting(r.Context(), browserAutoRegisterOptOutKey, ""); err != nil {
			writeErr(w, http.StatusInternalServerError, err)
			return
		}
	}

	// Step 1: only extract ~/Clowder Browser Extension when user explicitly opens the extension guide
	extDir := browser.DefaultDir()
	if body.OpenGuide {
		_ = browser.Write(extDir, s.browserServerURL())
	}

	// Step 2: register clowder-browser in Library MCP & sync to MCP-capable agents
	mgr := s.libMgr()
	res, err := mgr.UpsertBuiltinMCP(library.MCPServer{
		Name:      "clowder-browser",
		Transport: "stdio",
		Command:   s.browserBinPath(),
		Args:      []string{"mcp", "browser"},
		Local:     true,
		Disabled:  false,
		Note:      "猫咖内置浏览器工具（桌面端开箱即用，复用本机登录态；也可选配外置 Chrome / Edge 扩展，空闲与退出自动回收托管页）",
	})
	if err != nil {
		writeLibError(w, http.StatusInternalServerError, err.Error())
		return
	}
	updatedView, err := mgr.View()
	if err != nil {
		writeLibError(w, http.StatusInternalServerError, err.Error())
		return
	}
	updatedView.Problems = res.Problems

	// Step 3: if extension is not connected yet and caller asked for guided install,
	// open the extensions page in the user's active/preferred Chromium browser.
	// Only pop Finder automatically when direct navigation succeeded; otherwise keep
	// focus on the Clowder guide modal with the exact URL already copied to clipboard.
	st := s.browser.Status()
	var openRes browser.OpenResult
	launchedChrome := false
	if body.OpenGuide && !st.Connected {
		if s.openExtensionsFn != nil {
			resOpen, oerr := s.openExtensionsFn(browser.OpenOptions{
				BrowserID:          body.BrowserID,
				BrowserHint:        body.BrowserHint,
				ActivateOnFallback: false,
			})
			openRes = resOpen
			if oerr == nil && (resOpen.OpenedExtensionsPage || resOpen.ActivatedBrowser) {
				launchedChrome = true
			}
		}
		if openRes.OpenedExtensionsPage && s.revealDirFn != nil {
			if s.revealDirFn(extDir) == nil {
				openRes.RevealedFolder = true
			}
		}
	}

	writeJSON(w, http.StatusOK, map[string]any{
		"sync":           res,
		"view":           updatedView,
		"status":         s.browserStatusPayload(),
		"launchedChrome": launchedChrome,
		"openResult":     openRes,
	})
}

// handleBrowserUninstall performs end-to-end teardown: closes managed Chrome tabs,
// withdraws `clowder-browser` from every Agent via the Library, optionally deletes
// the extracted extension folder when removeFolder is explicitly true (defaults to
// false), and optionally opens Chrome's extension page.
func (s *Server) handleBrowserUninstall(w http.ResponseWriter, r *http.Request) {
	var body struct {
		RemoveFolder bool   `json:"removeFolder"`
		OpenChrome   bool   `json:"openChrome"`
		Dir          string `json:"dir"`
		BrowserID    string `json:"browserId"`
		BrowserHint  string `json:"browserHint"`
	}
	if err := decodeOptionalJSON(r, &body); err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}

	wantRemoveFolder := body.RemoveFolder

	if s.store != nil {
		if err := s.store.SetSetting(r.Context(), browserAutoRegisterOptOutKey, "1"); err != nil {
			writeErr(w, http.StatusInternalServerError, err)
			return
		}
	}

	closedTabs := s.browser.CleanAll(r.Context())

	mgr := s.libMgr()
	var syncRes library.SyncResult
	if view, err := mgr.View(); err == nil {
		for _, m := range view.MCP {
			if m.Name == "clowder-browser" {
				if res, derr := mgr.DeleteMCP("clowder-browser"); derr == nil {
					syncRes = res
				}
				break
			}
		}
	}

	folderRemoved := false
	folderRemoveError := ""
	if wantRemoveFolder {
		dir := strings.TrimSpace(body.Dir)
		if dir == "" {
			dir = browser.DefaultDir()
		}
		removeFn := s.removeBrowserDirFn
		if removeFn == nil {
			removeFn = browser.Remove
		}
		if err := removeFn(dir); err != nil {
			folderRemoveError = err.Error()
		} else {
			folderRemoved = true
		}
	}

	launchedChrome := false
	var openRes browser.OpenResult
	if body.OpenChrome && s.openExtensionsFn != nil {
		if resOpen, oerr := s.openExtensionsFn(browser.OpenOptions{
			BrowserID:          body.BrowserID,
			BrowserHint:        body.BrowserHint,
			ExtensionID:        browser.ExtensionID,
			ActivateOnFallback: true,
		}); oerr == nil {
			openRes = resOpen
			launchedChrome = resOpen.OpenedExtensionsPage || resOpen.ActivatedBrowser
		}
	}

	updatedView, err := mgr.View()
	if err != nil {
		writeLibError(w, http.StatusInternalServerError, err.Error())
		return
	}
	updatedView.Problems = syncRes.Problems
	resp := map[string]any{
		"closedTabs":     closedTabs,
		"folderRemoved":  folderRemoved,
		"launchedChrome": launchedChrome,
		"openResult":     openRes,
		"sync":           syncRes,
		"view":           updatedView,
		"status":         s.browserStatusPayload(),
	}
	if folderRemoveError != "" {
		resp["folderRemoveError"] = folderRemoveError
	}
	writeJSON(w, http.StatusOK, resp)
}

func (s *Server) handleBrowserOpenChrome(w http.ResponseWriter, r *http.Request) {
	var body struct {
		FocusExtension     bool   `json:"focusExtension"`
		RevealFolder       bool   `json:"revealFolder"`
		OpenBrowser        *bool  `json:"openBrowser"`
		ActivateOnFallback *bool  `json:"activateOnFallback"`
		BrowserID          string `json:"browserId"`
		BrowserHint        string `json:"browserHint"`
	}
	if err := decodeOptionalJSON(r, &body); err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}

	wantBrowser := true
	if body.OpenBrowser != nil {
		wantBrowser = *body.OpenBrowser
	}
	activateOnFallback := true
	if body.ActivateOnFallback != nil {
		activateOnFallback = *body.ActivateOnFallback
	}

	extDir := browser.DefaultDir()
	extID := ""
	if body.FocusExtension {
		extID = browser.ExtensionID
	}

	var (
		openRes browser.OpenResult
		openErr error
	)
	if wantBrowser && s.openExtensionsFn != nil {
		openRes, openErr = s.openExtensionsFn(browser.OpenOptions{
			BrowserID:          body.BrowserID,
			BrowserHint:        body.BrowserHint,
			ExtensionID:        extID,
			ActivateOnFallback: activateOnFallback,
		})
	}

	if body.RevealFolder {
		_ = browser.Write(extDir, s.browserServerURL())
		if s.revealDirFn != nil && (openRes.OpenedExtensionsPage || activateOnFallback || !wantBrowser) {
			if s.revealDirFn(extDir) == nil {
				openRes.RevealedFolder = true
			}
		}
	}

	if openErr != nil && !openRes.RevealedFolder {
		writeErr(w, http.StatusInternalServerError, openErr)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"ok":         openErr == nil,
		"openResult": openRes,
		"status":     s.browserStatusPayload(),
	})
}

func (s *Server) DesktopBrowserToken() string { return s.desktopBrowserToken }
func (s *Server) initDesktopBrowser(db string) error {
	var buf [32]byte
	rand.Read(buf[:])
	token := hex.EncodeToString(buf[:])
	if err := writeDesktopCredential(db+".browser-desktop.token", []byte(token)); err != nil {
		return err
	}
	s.desktopBrowserToken = token
	s.browser.SetDesktopToken(token)
	s.browser.SetOnEmbeddedConnected(s.autoRegisterEmbeddedBrowserMCP)
	return nil
}
