package runtime

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	goruntime "runtime"
	"sort"
	"strings"
	"sync"
	"time"
)

const (
	AuthStateLoggedIn  = "logged_in"
	AuthStateLoggedOut = "logged_out"
	AuthStateUnknown   = "unknown"

	loginFlowTimeout          = 5 * time.Minute
	loginFlowRetention        = 15 * time.Minute
	loginOutputMaxBytes       = 8 * 1024
	authStatusCheckTimout     = 3 * time.Second
	postLoginAuthCheckTimeout = 12 * time.Second
	devinAuthCheckTimeout     = 12 * time.Second
	acpLoginInitTimeout       = 15 * time.Second
	acpBrowserLaunchedDelay   = 300 * time.Millisecond
)

// AuthMethodSpec describes one supported CLI sign-in flow (e.g. browser OAuth or device code).
type AuthMethodSpec struct {
	ID            string   `json:"id"`    // "oauth" | "device"
	Label         string   `json:"label"` // "浏览器登录" | "设备码登录"
	Args          []string `json:"-"`     // CLI arguments appended after binary
	ACPAuthMethod string   `json:"-"`     // when non-empty, authenticate over ACP initialize -> authenticate(methodId)
}

// AuthStatus captures the detected local sign-in state for a CLI harness.
type AuthStatus struct {
	State   string `json:"state"`             // "logged_in" | "logged_out" | "unknown"
	Account string `json:"account,omitempty"` // optional email / provider / mode
	Detail  string `json:"detail,omitempty"`
}

// AuthSpec defines how a built-in CLI harness checks login status and launches sign-in.
type AuthSpec struct {
	Methods    []AuthMethodSpec
	ManualHint string
	CheckAuth  func(ctx context.Context, binPath string) AuthStatus
}

// LoginFlowSnapshot is the serializable state of a CLI sign-in process.
type LoginFlowSnapshot struct {
	FlowID          string           `json:"flowId"`
	Adapter         string           `json:"adapter"`
	Label           string           `json:"label"`
	Method          string           `json:"method"`
	MethodLabel     string           `json:"methodLabel"`
	Methods         []AuthMethodSpec `json:"methods,omitempty"`
	Status          string           `json:"status"` // "starting" | "waiting" | "succeeded" | "failed" | "cancelled"
	AuthURL         string           `json:"authUrl,omitempty"`
	BrowserLaunched bool             `json:"browserLaunched,omitempty"`
	UserCode        string           `json:"userCode,omitempty"`
	AcceptsInput    bool             `json:"acceptsInput,omitempty"`
	Account         string           `json:"account,omitempty"`
	Output          string           `json:"output,omitempty"`
	Error           string           `json:"error,omitempty"`
	StartedAt       time.Time        `json:"startedAt"`
	FinishedAt      *time.Time       `json:"finishedAt,omitempty"`
}

// LoginStartOptions customizes a CLI sign-in flow (e.g. isolated CODEX_HOME/CLAUDE_CONFIG_DIR
// when adding an additional account without disturbing the currently active host sign-in).
type LoginStartOptions struct {
	Prepare    func() (map[string]string, []string, error)
	OnFinished func(succeeded bool) (accountLabel string, err error)
	// LoginManager calls Cleanup once after successful preparation, including startup errors.
	Cleanup func()
}

type loginFlow struct {
	mu              sync.Mutex
	snap            LoginFlowSnapshot
	cancel          context.CancelFunc
	stdin           io.WriteCloser
	done            chan struct{}
	shimDir         string
	shimIntercepted bool
	onFinished      func(succeeded bool) (string, error)
	cleanup         func()
	rawAccum        strings.Builder
}

// LoginManager orchestrates interactive CLI sign-in flows (OAuth / device code)
// with process-group cleanup and safe browser-open interception.
type LoginManager struct {
	starts      sync.Map // adapter ID -> *sync.Mutex
	mu          sync.Mutex
	flows       map[string]*loginFlow
	activeByAdp map[string]string // adapterID -> flowID
	onSucceeded func(adapterID string)

	// resolveSpecForTest overrides BuiltinSpecs lookup in tests.
	resolveSpecForTest func(adapterID string) (AdapterSpec, string, bool)
}

func NewLoginManager(onSucceeded func(adapterID string)) *LoginManager {
	return &LoginManager{
		flows:       map[string]*loginFlow{},
		activeByAdp: map[string]string{},
		onSucceeded: onSucceeded,
	}
}

func (m *LoginManager) Start(adapterID, methodID string) (LoginFlowSnapshot, error) {
	return m.StartWithOptions(adapterID, methodID, LoginStartOptions{})
}

func (m *LoginManager) StartWithOptions(adapterID, methodID string, opts LoginStartOptions) (LoginFlowSnapshot, error) {
	adapterID = strings.ToLower(strings.TrimSpace(adapterID))
	if adapterID == "" {
		return LoginFlowSnapshot{}, errors.New("adapter id is required")
	}

	spec, binPath, ok := m.resolveAdapter(adapterID)
	if !ok {
		return LoginFlowSnapshot{}, fmt.Errorf("未找到内置 CLI %q 或本机未安装", adapterID)
	}
	if spec.Auth == nil || len(spec.Auth.Methods) == 0 {
		hint := "该 CLI 暂不支持在猫咖内直接登录"
		if spec.Auth != nil && strings.TrimSpace(spec.Auth.ManualHint) != "" {
			hint = spec.Auth.ManualHint
		}
		return LoginFlowSnapshot{}, errors.New(hint)
	}

	chosen := spec.Auth.Methods[0]
	if reqMethod := strings.ToLower(strings.TrimSpace(methodID)); reqMethod != "" {
		found := false
		for _, cand := range spec.Auth.Methods {
			if strings.EqualFold(cand.ID, reqMethod) {
				chosen = cand
				found = true
				break
			}
		}
		if !found {
			return LoginFlowSnapshot{}, fmt.Errorf("不支持的登录方式 %q", methodID)
		}
	}

	// Serialize preparation through registration, including ordinary sign-ins.
	gate, _ := m.starts.LoadOrStore(adapterID, &sync.Mutex{})
	lock := gate.(*sync.Mutex)
	lock.Lock()
	defer lock.Unlock()
	m.mu.Lock()
	m.pruneLocked(time.Now().UTC())
	prev := m.flows[m.activeByAdp[adapterID]]
	m.mu.Unlock()
	if prev != nil {
		prev.cancelFlow()
		select {
		case <-prev.done:
		case <-time.After(10 * time.Second):
			return LoginFlowSnapshot{}, errors.New("上次登录仍在清理，请稍后重试")
		}
	}
	var extra map[string]string
	var strip []string
	if opts.Prepare != nil {
		var err error
		extra, strip, err = opts.Prepare()
		if err != nil {
			return LoginFlowSnapshot{}, err
		}
	}
	shimDir, shimPath, err := createBrowserInterceptShim()
	if err != nil {
		if opts.Cleanup != nil {
			opts.Cleanup()
		}
		return LoginFlowSnapshot{}, fmt.Errorf("准备登录环境失败: %w", err)
	}

	ctx, cancel := context.WithTimeout(context.Background(), loginFlowTimeout)
	env := buildLoginEnvWithOptions(shimDir, shimPath, extra, strip)
	if spec.ID == "antigravity" {
		env = WithAgyAutoUpdateDisabled(env)
	} else {
		env = WithAgyAutoUpdateDisabledIfAgy(binPath, env)
	}
	homeDir, _ := os.UserHomeDir()

	if strings.TrimSpace(chosen.ACPAuthMethod) != "" {
		flowID := newLoginFlowID()
		now := time.Now().UTC()
		f := &loginFlow{
			snap: LoginFlowSnapshot{
				FlowID:      flowID,
				Adapter:     spec.ID,
				Label:       spec.Label,
				Method:      chosen.ID,
				MethodLabel: chosen.Label,
				Methods:     append([]AuthMethodSpec{}, spec.Auth.Methods...),
				Status:      "starting",
				StartedAt:   now,
			},
			cancel:     cancel,
			stdin:      nil, // Keep nil so SendInput refuses raw text and never corrupts JSON-RPC frames.
			done:       make(chan struct{}),
			shimDir:    shimDir,
			onFinished: opts.OnFinished,
			cleanup:    opts.Cleanup,
		}

		m.mu.Lock()
		m.flows[flowID] = f
		m.activeByAdp[adapterID] = flowID
		m.mu.Unlock()

		go m.watchACPFlow(ctx, f, spec, binPath, homeDir, chosen, env)
		return f.snapshot(), nil
	}

	cmd := exec.CommandContext(ctx, binPath, chosen.Args...)
	if homeDir != "" {
		cmd.Dir = homeDir
	}
	configureProcessGroup(cmd)
	cmd.Env = env

	stdin, err := cmd.StdinPipe()
	if err != nil {
		cancel()
		_ = os.RemoveAll(shimDir)
		if opts.Cleanup != nil {
			opts.Cleanup()
		}
		return LoginFlowSnapshot{}, err
	}
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		cancel()
		_ = os.RemoveAll(shimDir)
		if opts.Cleanup != nil {
			opts.Cleanup()
		}
		return LoginFlowSnapshot{}, err
	}
	stderr, err := cmd.StderrPipe()
	if err != nil {
		cancel()
		_ = os.RemoveAll(shimDir)
		if opts.Cleanup != nil {
			opts.Cleanup()
		}
		return LoginFlowSnapshot{}, err
	}

	if err := cmd.Start(); err != nil {
		cancel()
		_ = os.RemoveAll(shimDir)
		if opts.Cleanup != nil {
			opts.Cleanup()
		}
		return LoginFlowSnapshot{}, fmt.Errorf("启动 %s 登录失败: %w", spec.Label, err)
	}

	flowID := newLoginFlowID()
	now := time.Now().UTC()
	f := &loginFlow{
		snap: LoginFlowSnapshot{
			FlowID:      flowID,
			Adapter:     spec.ID,
			Label:       spec.Label,
			Method:      chosen.ID,
			MethodLabel: chosen.Label,
			Methods:     append([]AuthMethodSpec{}, spec.Auth.Methods...),
			Status:      "starting",
			StartedAt:   now,
		},
		cancel:     cancel,
		stdin:      stdin,
		done:       make(chan struct{}),
		shimDir:    shimDir,
		onFinished: opts.OnFinished,
		cleanup:    opts.Cleanup,
	}

	// Windows handles tree cancellation in cmd.Cancel before the root exits.
	if goruntime.GOOS != "windows" {
		go func() {
			select {
			case <-ctx.Done():
				terminateProcessTree(cmd, 2*time.Second, f.done)
			case <-f.done:
			}
		}()
	}

	m.mu.Lock()
	m.flows[flowID] = f
	m.activeByAdp[adapterID] = flowID
	m.mu.Unlock()

	go m.watchFlow(ctx, f, cmd, stdout, stderr, spec, binPath)

	return f.snapshot(), nil
}

func (m *LoginManager) Get(flowID string) (LoginFlowSnapshot, bool) {
	m.mu.Lock()
	f := m.flows[strings.TrimSpace(flowID)]
	m.mu.Unlock()
	if f == nil {
		return LoginFlowSnapshot{}, false
	}
	return f.snapshot(), true
}

func (m *LoginManager) SendInput(flowID, text string) (LoginFlowSnapshot, error) {
	m.mu.Lock()
	f := m.flows[strings.TrimSpace(flowID)]
	m.mu.Unlock()
	if f == nil {
		return LoginFlowSnapshot{}, errors.New("登录会话不存在或已过期")
	}

	f.mu.Lock()
	defer f.mu.Unlock()
	if f.snap.Status != "starting" && f.snap.Status != "waiting" {
		return f.snap, errors.New("登录会话已结束")
	}
	if f.stdin == nil {
		return f.snap, errors.New("当前登录流程不接受输入")
	}
	line := strings.TrimSpace(text) + "\n"
	if _, err := io.WriteString(f.stdin, line); err != nil {
		return f.snap, fmt.Errorf("发送回调内容失败: %w", err)
	}
	return f.snap, nil
}

func (m *LoginManager) Cancel(flowID string) (LoginFlowSnapshot, bool) {
	m.mu.Lock()
	f := m.flows[strings.TrimSpace(flowID)]
	m.mu.Unlock()
	if f == nil {
		return LoginFlowSnapshot{}, false
	}
	f.cancelFlow()
	return f.snapshot(), true
}

func (f *loginFlow) cancelFlow() {
	f.mu.Lock()
	if f.snap.Status == "starting" || f.snap.Status == "waiting" {
		now := time.Now().UTC()
		f.snap.Status = "cancelled"
		f.snap.FinishedAt = &now
	}
	if f.stdin != nil {
		_ = f.stdin.Close()
		f.stdin = nil
	}
	cancel := f.cancel
	f.mu.Unlock()
	if cancel != nil {
		cancel()
	}
}

func (f *loginFlow) snapshot() LoginFlowSnapshot {
	f.mu.Lock()
	defer f.mu.Unlock()
	cp := f.snap
	cp.Methods = append([]AuthMethodSpec{}, f.snap.Methods...)
	return cp
}

// finishFlow releases the adapter only after credential restoration.
func (m *LoginManager) finishFlow(f *loginFlow, adapterID string) {
	defer close(f.done)
	if f.shimDir != "" {
		_ = os.RemoveAll(f.shimDir)
	}
	if f.cleanup != nil {
		f.cleanup()
	}
	m.mu.Lock()
	if m.activeByAdp[adapterID] == f.snap.FlowID {
		delete(m.activeByAdp, adapterID)
	}
	m.mu.Unlock()
}

func (m *LoginManager) watchFlow(
	ctx context.Context,
	f *loginFlow,
	cmd *exec.Cmd,
	stdout io.ReadCloser,
	stderr io.ReadCloser,
	spec AdapterSpec,
	binPath string,
) {
	defer m.finishFlow(f, spec.ID)

	var wg sync.WaitGroup
	readPipe := func(r io.Reader) {
		defer wg.Done()
		buf := make([]byte, 4096)
		for {
			n, err := r.Read(buf)
			if n > 0 {
				f.ingestChunk(string(buf[:n]))
			}
			if err != nil {
				return
			}
		}
	}
	wg.Add(2)
	go readPipe(stdout)
	go readPipe(stderr)

	wg.Wait()
	waitErr := cmd.Wait()

	f.mu.Lock()
	if f.stdin != nil {
		_ = f.stdin.Close()
		f.stdin = nil
	}
	wasCancelled := f.snap.Status == "cancelled"
	f.mu.Unlock()

	if wasCancelled {
		if f.onFinished != nil {
			_, _ = f.onFinished(false)
		}
		return
	}

	if waitErr == nil {
		m.completeFlowSuccess(f, spec, binPath)
		return
	}
	if f.onFinished != nil {
		_, _ = f.onFinished(false)
	}

	errMsg := waitErr.Error()
	if errors.Is(ctx.Err(), context.DeadlineExceeded) {
		errMsg = "登录超时（超过 5 分钟），请重试"
	} else if parsed := extractLoginErrorMessage(f.snapshot().Output); parsed != "" {
		errMsg = parsed
	}
	m.completeFlowFailure(f, errMsg)
}

type acpAuthMethod struct {
	ID          string `json:"id"`
	Name        string `json:"name"`
	Description string `json:"description"`
}

func (m *LoginManager) watchACPFlow(
	ctx context.Context,
	f *loginFlow,
	spec AdapterSpec,
	binPath string,
	homeDir string,
	chosen AuthMethodSpec,
	env []string,
) {
	defer m.finishFlow(f, spec.ID)

	dialAndInit := func(args []string) (*jsonrpcConn, []acpAuthMethod, error) {
		conn, err := startJSONRPCConn(ctx, binPath, args, homeDir, env, nil, jsonrpcHandlers{
			OnStderr: f.ingestACPChunk,
		})
		if err != nil {
			return nil, nil, err
		}
		initCtx, initCancel := context.WithTimeout(ctx, acpLoginInitTimeout)
		rawInit, err := conn.Call(initCtx, "initialize", map[string]any{
			"protocolVersion":    1,
			"clientCapabilities": map[string]any{},
			"clientInfo": map[string]any{
				"name":    "clowder",
				"version": "2.0",
			},
		})
		initCancel()
		if err != nil {
			closeJSONRPCProbe(conn, nil)
			return nil, nil, err
		}
		var initResp struct {
			AuthMethods []acpAuthMethod `json:"authMethods"`
		}
		_ = json.Unmarshal(rawInit, &initResp)
		return conn, initResp.AuthMethods, nil
	}

	conn, authMethods, err := dialAndInit(chosen.Args)
	if err != nil && ctx.Err() == nil && !errors.Is(err, context.DeadlineExceeded) && len(chosen.Args) > 1 && chosen.Args[0] == "acp" {
		conn, authMethods, err = dialAndInit([]string{"acp"})
	}
	if err != nil {
		if f.isCancelled() {
			if f.onFinished != nil {
				_, _ = f.onFinished(false)
			}
			return
		}
		if f.onFinished != nil {
			_, _ = f.onFinished(false)
		}
		m.completeFlowFailure(f, formatACPLoginError(ctx, err))
		return
	}

	if len(authMethods) > 0 {
		supported := false
		for _, am := range authMethods {
			if am.ID == chosen.ACPAuthMethod {
				supported = true
				break
			}
		}
		if !supported {
			closeJSONRPCProbe(conn, nil)
			if f.onFinished != nil {
				_, _ = f.onFinished(false)
			}
			m.completeFlowFailure(
				f,
				fmt.Sprintf("当前 %s CLI 未提供浏览器登录接口（authMethods 不含 %s），请升级 CLI 或在终端运行 %s auth login", spec.Label, chosen.ACPAuthMethod, spec.Binary),
			)
			return
		}
	}

	authCh, cleanupCall, err := conn.StartCall("authenticate", map[string]any{
		"methodId": chosen.ACPAuthMethod,
	})
	if err != nil {
		closeJSONRPCProbe(conn, nil)
		if f.isCancelled() {
			if f.onFinished != nil {
				_, _ = f.onFinished(false)
			}
			return
		}
		if f.onFinished != nil {
			_, _ = f.onFinished(false)
		}
		m.completeFlowFailure(f, formatACPLoginError(ctx, err))
		return
	}
	defer cleanupCall()

	launchedTimer := time.NewTimer(acpBrowserLaunchedDelay)
	defer launchedTimer.Stop()

	var authErr error
	doneWait := false
	for !doneWait {
		select {
		case res := <-authCh:
			if res.Err != "" {
				authErr = errors.New(res.Err)
			}
			doneWait = true
		case <-ctx.Done():
			authErr = ctx.Err()
			doneWait = true
		case <-launchedTimer.C:
			f.mu.Lock()
			if (f.snap.Status == "starting" || f.snap.Status == "waiting") && !f.shimIntercepted {
				f.snap.BrowserLaunched = true
				f.snap.Status = "waiting"
			}
			f.mu.Unlock()
		}
	}

	closeJSONRPCProbe(conn, nil)

	if f.isCancelled() {
		if f.onFinished != nil {
			_, _ = f.onFinished(false)
		}
		return
	}

	if authErr == nil {
		m.completeFlowSuccess(f, spec, binPath)
		return
	}
	if f.onFinished != nil {
		_, _ = f.onFinished(false)
	}
	m.completeFlowFailure(f, formatACPLoginError(ctx, authErr))
}

func (f *loginFlow) isCancelled() bool {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.snap.Status == "cancelled"
}

func (m *LoginManager) completeFlowSuccess(f *loginFlow, spec AdapterSpec, binPath string) {
	now := time.Now().UTC()
	var account string
	if f.onFinished != nil {
		lbl, finErr := f.onFinished(true)
		if finErr != nil {
			f.mu.Lock()
			if f.snap.Status != "cancelled" {
				f.snap.Status = "failed"
				f.snap.Error = finErr.Error()
				f.snap.FinishedAt = &now
			}
			f.mu.Unlock()
			return
		}
		account = lbl
	} else if spec.Auth != nil && spec.Auth.CheckAuth != nil {
		checkCtx, cancel := context.WithTimeout(context.Background(), postLoginAuthCheckTimeout)
		st := spec.Auth.CheckAuth(checkCtx, binPath)
		cancel()
		account = st.Account
	}
	var shouldNotify bool
	f.mu.Lock()
	if f.snap.Status != "cancelled" {
		f.snap.Status = "succeeded"
		if account != "" {
			f.snap.Account = account
		}
		f.snap.FinishedAt = &now
		shouldNotify = true
	}
	f.mu.Unlock()

	if shouldNotify && m.onSucceeded != nil {
		m.onSucceeded(spec.ID)
	}
}

func (m *LoginManager) completeFlowFailure(f *loginFlow, errMsg string) {
	now := time.Now().UTC()
	f.mu.Lock()
	if f.snap.Status != "cancelled" {
		f.snap.Status = "failed"
		f.snap.Error = errMsg
		f.snap.FinishedAt = &now
	}
	f.mu.Unlock()
}

func formatACPLoginError(ctx context.Context, err error) string {
	if err == nil {
		return ""
	}
	raw := err.Error()
	lower := strings.ToLower(raw)
	if errors.Is(ctx.Err(), context.DeadlineExceeded) || strings.Contains(lower, "timed out") {
		return "登录超时（超过 5 分钟），请重试"
	}
	if strings.Contains(lower, "could not open browser") {
		return fmt.Sprintf("无法自动打开系统浏览器，请使用下方终端命令完成登录（%s）", raw)
	}
	if strings.Contains(lower, "token exchange") {
		return fmt.Sprintf("授权码换取令牌失败，请重试或检查网络代理（%s）", raw)
	}
	return raw
}

func (f *loginFlow) ingestACPChunk(chunk string) {
	cleaned := cleanTerminalChunk(chunk)
	if cleaned == "" {
		return
	}

	f.mu.Lock()
	defer f.mu.Unlock()

	f.rawAccum.WriteString(cleaned)
	full := f.rawAccum.String()
	if len(full) > loginOutputMaxBytes {
		full = full[len(full)-loginOutputMaxBytes:]
	}
	f.snap.Output = strings.TrimSpace(full)

	shimURL, _ := parseAuthURL(full)
	if shimURL != "" {
		f.shimIntercepted = true
		f.snap.BrowserLaunched = false
		if f.snap.AuthURL == "" || len(shimURL) > len(f.snap.AuthURL) {
			f.snap.AuthURL = shimURL
		}
		if f.snap.Status == "starting" {
			f.snap.Status = "waiting"
		}
	}
}

func (f *loginFlow) ingestChunk(chunk string) {
	cleaned := cleanTerminalChunk(chunk)
	if cleaned == "" {
		return
	}

	f.mu.Lock()
	defer f.mu.Unlock()

	f.rawAccum.WriteString(cleaned)
	full := f.rawAccum.String()
	if len(full) > loginOutputMaxBytes {
		full = full[len(full)-loginOutputMaxBytes:]
	}
	f.snap.Output = strings.TrimSpace(full)

	parsedURL, parsedCode, acceptsInput := parseLoginOutput(full)
	if parsedURL != "" && (f.snap.AuthURL == "" || len(parsedURL) > len(f.snap.AuthURL)) {
		f.snap.AuthURL = parsedURL
	}
	if parsedCode != "" {
		f.snap.UserCode = parsedCode
	}
	if acceptsInput {
		f.snap.AcceptsInput = true
	}
	if f.snap.Status == "starting" && (f.snap.AuthURL != "" || f.snap.UserCode != "" || f.snap.Output != "") {
		f.snap.Status = "waiting"
	}
}

func (m *LoginManager) resolveAdapter(adapterID string) (AdapterSpec, string, bool) {
	if m.resolveSpecForTest != nil {
		return m.resolveSpecForTest(adapterID)
	}
	for _, sp := range AllSpecs() {
		if sp.ID != adapterID {
			continue
		}
		if sp.ResolveBinary != nil {
			if p, ok := sp.ResolveBinary(); ok && p != "" {
				return sp, p, true
			}
			return sp, "", false
		}
		if sp.Binary != "" {
			if p, ok := ResolveCLIBinary(sp.Binary); ok {
				return sp, p, true
			}
		}
		return sp, "", false
	}
	return AdapterSpec{}, "", false
}

func (m *LoginManager) pruneLocked(now time.Time) {
	for id, f := range m.flows {
		snap := f.snapshot()
		if m.activeByAdp[snap.Adapter] != id && snap.FinishedAt != nil && now.Sub(*snap.FinishedAt) > loginFlowRetention {
			delete(m.flows, id)
		}
	}
}

func newLoginFlowID() string {
	var b [8]byte
	_, _ = rand.Read(b[:])
	return "login-" + hex.EncodeToString(b[:])
}

// createBrowserInterceptShim creates a temporary directory with a browser-open shim
// (`open` on macOS, `xdg-open` on Linux, and `clowder-browser-shim` for BROWSER).
// When a login CLI tries to auto-open an http(s) URL on the server machine, the shim
// prints the URL to stderr (`[clowder-auth-url] <url>`) and exits 0 instead of popping
// up a stray desktop window — letting the Clowder UI open it in the user's active browser.
func createBrowserInterceptShim() (string, string, error) {
	dir, err := os.MkdirTemp("", "clowder-login-shim-*")
	if err != nil {
		return "", "", err
	}
	if goruntime.GOOS == "windows" {
		// Prefer a native .exe hardlink/copy of companion clowder.exe over a .cmd
		// script: Windows CreateProcessW runs .cmd files through cmd.exe /c, which
		// splits unquoted OAuth URLs on '&' and '=' before the script even starts.
		if cliExe := findCompanionClowderCLIWindows(); cliExe != "" {
			shimExe := filepath.Join(dir, "clowder-browser-shim.exe")
			if err := hardlinkOrCopyFile(cliExe, shimExe); err == nil {
				return dir, shimExe, nil
			}
		}
		cmdScript := windowsBrowserInterceptCmdScript()
		shimPath := filepath.Join(dir, "clowder-browser-shim.cmd")
		if err := os.WriteFile(shimPath, []byte(cmdScript), 0o700); err != nil {
			_ = os.RemoveAll(dir)
			return "", "", err
		}
		return dir, shimPath, nil
	}
	shimScript := `#!/bin/sh
for arg in "$@"; do
  case "$arg" in
    http://*|https://*)
      printf '\n[clowder-auth-url] %s\n' "$arg" >&2
      exit 0
      ;;
  esac
done
exit 0
`
	shimPath := filepath.Join(dir, "clowder-browser-shim")
	if err := os.WriteFile(shimPath, []byte(shimScript), 0o700); err != nil {
		_ = os.RemoveAll(dir)
		return "", "", err
	}
	if goruntime.GOOS == "darwin" {
		_ = os.WriteFile(filepath.Join(dir, "open"), []byte(shimScript), 0o700)
	} else {
		_ = os.WriteFile(filepath.Join(dir, "xdg-open"), []byte(shimScript), 0o700)
	}
	return dir, shimPath, nil
}

// findCompanionClowderCLIWindows locates the console-subsystem clowder.exe
// binary (excluding clowder-desktop.exe, which is built with -H windowsgui and
// has no stderr).
func findCompanionClowderCLIWindows() string {
	isCLIBin := func(p string) bool {
		p = strings.TrimSpace(p)
		if p == "" {
			return false
		}
		if !strings.EqualFold(filepath.Base(p), "clowder.exe") {
			return false
		}
		st, err := os.Stat(p)
		return err == nil && !st.IsDir()
	}
	if envBin := strings.TrimSpace(os.Getenv("CLOWDER_BIN")); isCLIBin(envBin) {
		return envBin
	}
	if exe, err := os.Executable(); err == nil && exe != "" {
		if isCLIBin(exe) {
			return exe
		}
		cand := filepath.Join(filepath.Dir(exe), "clowder.exe")
		if isCLIBin(cand) {
			return cand
		}
	}
	if p, ok := ResolveCLIBinary("clowder"); ok && isCLIBin(p) {
		return p
	}
	return ""
}

func hardlinkOrCopyFile(src, dst string) error {
	if err := os.Link(src, dst); err == nil {
		return nil
	}
	in, err := os.Open(src)
	if err != nil {
		return err
	}
	defer in.Close()
	out, err := os.OpenFile(dst, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o755)
	if err != nil {
		return err
	}
	if _, err := io.Copy(out, in); err != nil {
		_ = out.Close()
		_ = os.Remove(dst)
		return err
	}
	return out.Close()
}

// windowsBrowserInterceptCmdScript generates a fallback .cmd shim when no
// companion clowder.exe is present (safe for quoted URL arguments).
func windowsBrowserInterceptCmdScript() string {
	return "@echo off\r\n" +
		":loop\r\n" +
		"if \"%~1\"==\"\" goto :eof\r\n" +
		"setlocal DisableDelayedExpansion\r\n" +
		"set \"arg=%~1\"\r\n" +
		"setlocal EnableDelayedExpansion\r\n" +
		"if /i \"!arg:~0,7!\"==\"http://\" (\r\n" +
		"  echo [clowder-auth-url] !arg! 1>&2\r\n" +
		"  endlocal & endlocal & exit /b 0\r\n" +
		")\r\n" +
		"if /i \"!arg:~0,8!\"==\"https://\" (\r\n" +
		"  echo [clowder-auth-url] !arg! 1>&2\r\n" +
		"  endlocal & endlocal & exit /b 0\r\n" +
		")\r\n" +
		"endlocal\r\n" +
		"endlocal\r\n" +
		"shift\r\n" +
		"goto :loop\r\n"
}

func buildLoginEnv(shimDir, shimPath string) []string {
	return buildLoginEnvWithOptions(shimDir, shimPath, nil, nil)
}

func buildLoginEnvWithOptions(shimDir, shimPath string, extra map[string]string, strip []string) []string {
	stripSet := map[string]bool{}
	for _, k := range strip {
		stripSet[strings.ToUpper(strings.TrimSpace(k))] = true
	}
	overrideSet := map[string]bool{}
	for k := range extra {
		overrideSet[strings.ToUpper(strings.TrimSpace(k))] = true
	}
	var out []string
	var curPath string
	for _, kv := range os.Environ() {
		k, v, ok := strings.Cut(kv, "=")
		if !ok {
			continue
		}
		uk := strings.ToUpper(k)
		if stripSet[uk] || overrideSet[uk] {
			continue
		}
		switch uk {
		case "PATH":
			curPath = v
			continue
		case "BROWSER", "NO_COLOR", "CLICOLOR", "CLICOLOR_FORCE", "FORCE_COLOR":
			continue
		}
		out = append(out, kv)
	}
	newPath := shimDir
	if curPath != "" {
		newPath = shimDir + string(os.PathListSeparator) + curPath
	}
	out = append(out,
		"PATH="+newPath,
		"BROWSER="+shimPath,
		"NO_COLOR=1",
		"CLICOLOR=0",
		"TERM=dumb",
	)
	for k, v := range extra {
		out = append(out, k+"="+v)
	}
	return out
}

var (
	oscEscapeRe         = regexp.MustCompile(`\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)`)
	httpURLRe           = regexp.MustCompile(`https?://[^\s<>"'` + "`" + `\)\]]+`)
	failedURLLineRe     = regexp.MustCompile(`(?i)\b(?:error|failed|unable to|cannot|refused|timed out)\b`)
	deviceCodeLabeledRe = regexp.MustCompile(`(?i)(?:code|enter|confirm)[^A-Z0-9]{0,28}\b([A-Z0-9]{3,5}-[A-Z0-9]{3,5})\b`)
	deviceCodeLineRe    = regexp.MustCompile(`^\s*([A-Z0-9]{3,5}-[A-Z0-9]{3,5})\s*$`)
	acceptsInputRe      = regexp.MustCompile(`(?i)(?:paste\s+(?:the\s+)?(?:authorization\s+)?(?:url|code|redirect|callback|token)|enter\s+(?:the\s+)?(?:authorization\s+)?(?:code|url|token)|if it doesn't connect)`)
)

func cleanTerminalChunk(s string) string {
	s = oscEscapeRe.ReplaceAllString(s, "")
	s = ansiEscapeRe.ReplaceAllString(s, "")
	s = strings.ReplaceAll(s, "\r\n", "\n")
	s = strings.ReplaceAll(s, "\r", "\n")
	return s
}

// parseAuthURL separates explicit browser-shim URLs (`[clowder-auth-url] ...`) from
// fallback URLs detected in terminal output lines.
func parseAuthURL(raw string) (shimURL, fallbackURL string) {
	lines := strings.Split(raw, "\n")

	// Prefer explicit URL captured by our browser shim if present.
	for _, ln := range lines {
		t := strings.TrimSpace(ln)
		if strings.HasPrefix(t, "[clowder-auth-url] ") {
			u := strings.TrimRight(strings.TrimSpace(strings.TrimPrefix(t, "[clowder-auth-url] ")), ".,;:")
			if strings.HasPrefix(u, "http://") || strings.HasPrefix(u, "https://") {
				shimURL = u
			}
		}
	}
	if shimURL != "" {
		return shimURL, ""
	}

	for i := 0; i < len(lines); i++ {
		ln := lines[i]
		if failedURLLineRe.MatchString(ln) {
			continue
		}
		m := httpURLRe.FindString(ln)
		if m == "" {
			continue
		}
		// Stitch wrapped URL continuation lines (pure non-space URL characters on next line).
		full := m
		for j := i + 1; j < len(lines); j++ {
			next := strings.TrimSpace(lines[j])
			if next == "" || strings.ContainsAny(next, " \t") {
				break
			}
			if strings.HasPrefix(next, "http://") || strings.HasPrefix(next, "https://") || strings.HasPrefix(next, "[") {
				break
			}
			if strings.HasSuffix(next, ":") || failedURLLineRe.MatchString(next) {
				break
			}
			if isURLContinuation(next) {
				full += next
				i = j
			} else {
				break
			}
		}
		full = strings.TrimRight(full, ".,;:")
		if isLikelyAuthURL(full) {
			return "", full
		}
	}
	return "", ""
}

// parseLoginOutput extracts the sign-in URL, optional device code, and whether the CLI
// accepts manual callback URL / code pasted into stdin.
func parseLoginOutput(raw string) (authURL, userCode string, acceptsInput bool) {
	lines := strings.Split(raw, "\n")
	shimURL, fallbackURL := parseAuthURL(raw)
	if shimURL != "" {
		authURL = shimURL
	} else {
		authURL = fallbackURL
	}

	if authURL != "" {
		if u, err := url.Parse(authURL); err == nil {
			for _, key := range []string{"user_code", "code"} {
				if v := strings.TrimSpace(u.Query().Get(key)); v != "" && len(v) <= 16 && strings.Contains(v, "-") {
					userCode = v
					break
				}
			}
		}
	}

	if userCode == "" {
		if m := deviceCodeLabeledRe.FindStringSubmatch(raw); len(m) == 2 {
			userCode = m[1]
		}
	}
	if userCode == "" {
		for _, ln := range lines {
			if m := deviceCodeLineRe.FindStringSubmatch(ln); len(m) == 2 {
				userCode = m[1]
				break
			}
		}
	}

	acceptsInput = acceptsInputRe.MatchString(raw)
	return authURL, userCode, acceptsInput
}

func isURLContinuation(s string) bool {
	if len(s) < 4 {
		return false
	}
	for _, r := range s {
		if (r >= 'a' && r <= 'z') || (r >= 'A' && r <= 'Z') || (r >= '0' && r <= '9') {
			continue
		}
		switch r {
		case '-', '_', '.', '~', '%', '&', '=', '+', '/', '?', '#', ':', '@':
			continue
		default:
			return false
		}
	}
	return true
}

func isLikelyAuthURL(raw string) bool {
	u, err := url.Parse(raw)
	if err != nil || u.Host == "" {
		return false
	}
	host := strings.ToLower(u.Hostname())
	if host == "127.0.0.1" || host == "localhost" || host == "::1" {
		return false
	}
	return true
}

func extractLoginErrorMessage(output string) string {
	lines := strings.Split(strings.TrimSpace(output), "\n")
	for i := len(lines) - 1; i >= 0; i-- {
		ln := strings.TrimSpace(lines[i])
		if ln == "" || strings.HasPrefix(ln, "[clowder-auth-url]") {
			continue
		}
		if failedURLLineRe.MatchString(ln) {
			return ln
		}
	}
	for i := len(lines) - 1; i >= 0; i-- {
		ln := strings.TrimSpace(lines[i])
		if ln != "" && !strings.HasPrefix(ln, "[clowder-auth-url]") {
			return ln
		}
	}
	return ""
}

// --- Per-CLI fast auth status checkers ---

type grokAuthEntry struct {
	Key         string `json:"key"`
	AccessToken string `json:"access_token"`
	Token       string `json:"token"`
	Email       string `json:"email"`
	ExpiresAt   string `json:"expires_at"`
}

// parseGrokAuthJSON supports both Grok Build CLI's nested map schema
// (`{"https://accounts.x.ai": {"key": "...", "email": "...", "expires_at": "..."}}`)
// and flat credential objects.
func parseGrokAuthJSON(raw []byte) (grokAuthEntry, bool, bool) {
	raw = bytes.TrimSpace(raw)
	if len(raw) == 0 {
		return grokAuthEntry{}, false, true
	}
	var flat grokAuthEntry
	if err := json.Unmarshal(raw, &flat); err != nil {
		return grokAuthEntry{}, false, false
	}
	if strings.TrimSpace(flat.Key) != "" || strings.TrimSpace(flat.AccessToken) != "" || strings.TrimSpace(flat.Token) != "" {
		return flat, true, true
	}
	var nested map[string]grokAuthEntry
	if err := json.Unmarshal(raw, &nested); err == nil && len(nested) > 0 {
		keys := make([]string, 0, len(nested))
		for k := range nested {
			keys = append(keys, k)
		}
		sort.Strings(keys)
		for _, k := range keys {
			c := nested[k]
			if strings.TrimSpace(c.Key) != "" || strings.TrimSpace(c.AccessToken) != "" || strings.TrimSpace(c.Token) != "" {
				return c, true, true
			}
		}
	}
	return grokAuthEntry{}, false, true
}

func checkGrokAuth(_ context.Context, _ string) AuthStatus {
	if strings.TrimSpace(os.Getenv("XAI_API_KEY")) != "" {
		return AuthStatus{State: AuthStateLoggedIn, Account: "XAI_API_KEY"}
	}
	grokHome := strings.TrimSpace(os.Getenv("GROK_HOME"))
	if grokHome == "" {
		home, err := os.UserHomeDir()
		if err != nil || home == "" {
			return AuthStatus{State: AuthStateUnknown}
		}
		grokHome = filepath.Join(home, ".grok")
	}
	raw, err := os.ReadFile(filepath.Join(grokHome, "auth.json"))
	if err != nil {
		if os.IsNotExist(err) {
			return AuthStatus{State: AuthStateLoggedOut, Detail: "未登录"}
		}
		return AuthStatus{State: AuthStateUnknown}
	}
	cred, found, validJSON := parseGrokAuthJSON(raw)
	if !validJSON {
		return AuthStatus{State: AuthStateLoggedOut, Detail: "凭证格式无效"}
	}
	if !found {
		return AuthStatus{State: AuthStateLoggedOut, Detail: "未登录"}
	}
	if exp := strings.TrimSpace(cred.ExpiresAt); exp != "" {
		if t, err := time.Parse(time.RFC3339, exp); err == nil && time.Now().After(t) {
			return AuthStatus{State: AuthStateLoggedOut, Account: cred.Email, Detail: "登录已过期"}
		}
	}
	return AuthStatus{State: AuthStateLoggedIn, Account: strings.TrimSpace(cred.Email)}
}

func checkClaudeAuth(ctx context.Context, binPath string) AuthStatus {
	if strings.TrimSpace(os.Getenv("ANTHROPIC_API_KEY")) != "" || strings.TrimSpace(os.Getenv("ANTHROPIC_AUTH_TOKEN")) != "" {
		return AuthStatus{State: AuthStateLoggedIn, Account: "API Key"}
	}
	tctx, cancel := context.WithTimeout(ctx, authStatusCheckTimout)
	defer cancel()
	out, _ := runProbeStdout(tctx, binPath, "auth", "status")
	if len(bytes.TrimSpace(out)) == 0 {
		return AuthStatus{State: AuthStateUnknown}
	}
	var resp struct {
		LoggedIn   bool   `json:"loggedIn"`
		AuthMethod string `json:"authMethod"`
		Email      string `json:"email"`
	}
	if err := json.Unmarshal(out, &resp); err != nil {
		return AuthStatus{State: AuthStateUnknown}
	}
	if resp.LoggedIn {
		acct := strings.TrimSpace(resp.Email)
		if acct == "" {
			acct = strings.TrimSpace(resp.AuthMethod)
		}
		return AuthStatus{State: AuthStateLoggedIn, Account: acct}
	}
	return AuthStatus{State: AuthStateLoggedOut, Detail: "未登录"}
}

func checkCodexAuth(ctx context.Context, binPath string) AuthStatus {
	if strings.TrimSpace(os.Getenv("OPENAI_API_KEY")) != "" {
		return AuthStatus{State: AuthStateLoggedIn, Account: "OPENAI_API_KEY"}
	}
	tctx, cancel := context.WithTimeout(ctx, authStatusCheckTimout)
	defer cancel()
	out, ok := runProbeCombinedOutput(tctx, binPath, "login", "status")
	txt := strings.TrimSpace(ansiEscapeRe.ReplaceAllString(string(out), ""))
	lower := strings.ToLower(txt)
	if strings.Contains(lower, "logged in") {
		acct := strings.TrimSpace(strings.TrimPrefix(txt, "Logged in using "))
		if acct == txt {
			acct = ""
		}
		return AuthStatus{State: AuthStateLoggedIn, Account: acct}
	}
	if strings.Contains(lower, "not logged in") || (!ok && txt != "") {
		return AuthStatus{State: AuthStateLoggedOut, Detail: "未登录"}
	}
	return AuthStatus{State: AuthStateUnknown}
}

func checkDevinAuth(ctx context.Context, binPath string) AuthStatus {
	credPath := devinCredentialsPath()
	if credPath == "" {
		return AuthStatus{State: AuthStateUnknown}
	}
	raw, err := os.ReadFile(credPath)
	if err != nil {
		if os.IsNotExist(err) {
			return AuthStatus{State: AuthStateLoggedOut, Detail: "未登录"}
		}
		return AuthStatus{State: AuthStateUnknown}
	}
	if len(bytes.TrimSpace(raw)) == 0 {
		return AuthStatus{State: AuthStateLoggedOut, Detail: "未登录"}
	}
	// Enrich with real account email via `devin auth status` when binary is available.
	// Devin CLI contacts Devin's servers which can take 3-11s in real networks.
	if strings.TrimSpace(binPath) != "" {
		tctx, cancel := context.WithTimeout(ctx, devinAuthCheckTimeout)
		out, ok := runProbeCombinedOutput(tctx, binPath, "auth", "status")
		cancel()
		if st, parsed := parseDevinAuthStatusOutput(string(out), ok); parsed {
			return st
		}
	}
	return AuthStatus{State: AuthStateLoggedIn, Account: "Devin"}
}

func devinCredentialsPath() string {
	if goruntime.GOOS == "windows" {
		if app := strings.TrimSpace(os.Getenv("APPDATA")); app != "" {
			return filepath.Join(app, "devin", "credentials.toml")
		}
	}
	if xdg := strings.TrimSpace(os.Getenv("XDG_DATA_HOME")); xdg != "" {
		return filepath.Join(xdg, "devin", "credentials.toml")
	}
	home, err := os.UserHomeDir()
	if err != nil || home == "" {
		return ""
	}
	return filepath.Join(home, ".local", "share", "devin", "credentials.toml")
}

func parseDevinAuthStatusOutput(raw string, ok bool) (AuthStatus, bool) {
	cleaned := strings.TrimSpace(ansiEscapeRe.ReplaceAllString(raw, ""))
	if cleaned == "" {
		return AuthStatus{}, false
	}
	lower := strings.ToLower(cleaned)
	// Revoked/expired Devin tokens may still print "Logged in" at the top followed
	// by "Invalid token" / "Authentication required" / "try logging out and logging in again".
	for _, revoked := range []string{
		"not logged in",
		"not authenticated",
		"authentication required",
		"invalid token",
		"try logging out and logging in again",
	} {
		if strings.Contains(lower, revoked) {
			return AuthStatus{State: AuthStateLoggedOut, Detail: "登录已失效"}, true
		}
	}
	if !ok && !strings.Contains(lower, "logged in") {
		return AuthStatus{}, false
	}
	var email, name, tier string
	for _, ln := range strings.Split(cleaned, "\n") {
		k, v, has := strings.Cut(strings.TrimSpace(ln), ":")
		if !has {
			continue
		}
		v = strings.TrimSpace(v)
		switch strings.ToLower(strings.TrimSpace(k)) {
		case "email":
			if email == "" && v != "" {
				email = v
			}
		case "name":
			if name == "" && v != "" {
				name = v
			}
		case "tier":
			if tier == "" && v != "" {
				tier = v
			}
		}
	}
	acct := email
	if acct == "" {
		acct = name
	}
	if acct == "" {
		acct = "Devin"
	}
	if strings.Contains(lower, "logged in") || email != "" {
		return AuthStatus{State: AuthStateLoggedIn, Account: acct, Detail: tier}, true
	}
	return AuthStatus{}, false
}

var agySignedInRe = regexp.MustCompile(`(?i)signed in as\s+([^\s(]+)`)

func checkAntigravityAuth(ctx context.Context, binPath string) AuthStatus {
	if strings.TrimSpace(binPath) == "" {
		return AuthStatus{State: AuthStateUnknown}
	}
	tctx, cancel := context.WithTimeout(ctx, authStatusCheckTimout)
	defer cancel()
	out, ok := runProbeCombinedOutput(tctx, binPath, "login", "--status")
	return parseAntigravityAuthOutput(string(out), ok)
}

func parseAntigravityAuthOutput(raw string, ok bool) AuthStatus {
	txt := strings.TrimSpace(ansiEscapeRe.ReplaceAllString(raw, ""))
	lower := strings.ToLower(txt)
	if strings.Contains(lower, "unknown flag") || strings.Contains(lower, "unknown command") || strings.Contains(lower, "unrecognized") {
		return AuthStatus{State: AuthStateUnknown}
	}
	if m := agySignedInRe.FindStringSubmatch(txt); len(m) == 2 {
		return AuthStatus{State: AuthStateLoggedIn, Account: strings.TrimRight(m[1], ".,;:")}
	}
	if ok && (strings.Contains(lower, "signed in") || strings.Contains(lower, "logged in")) {
		return AuthStatus{State: AuthStateLoggedIn, Account: "Antigravity"}
	}
	if strings.Contains(lower, "not signed in") || strings.Contains(lower, "not logged in") || strings.Contains(lower, "no credentials") || (!ok && txt != "") {
		return AuthStatus{State: AuthStateLoggedOut, Detail: "未登录"}
	}
	return AuthStatus{State: AuthStateUnknown}
}

func checkPiAuth(_ context.Context, _ string) AuthStatus {
	agentDir := strings.TrimSpace(os.Getenv("PI_CODING_AGENT_DIR"))
	if agentDir == "" {
		home, err := os.UserHomeDir()
		if err != nil || home == "" {
			return AuthStatus{State: AuthStateUnknown}
		}
		agentDir = filepath.Join(home, ".pi", "agent")
	}
	var ready []string
	seen := map[string]bool{}
	addReady := func(name string) {
		name = strings.TrimSpace(name)
		if name == "" || seen[name] {
			return
		}
		seen[name] = true
		ready = append(ready, name)
	}

	if raw, err := os.ReadFile(filepath.Join(agentDir, "auth.json")); err == nil {
		var entries map[string]map[string]any
		if json.Unmarshal(raw, &entries) == nil {
			for prov, val := range entries {
				if hasNonEmptyStringField(val, "key", "apiKey", "api_key", "access", "accessToken", "access_token", "token", "refresh") {
					addReady(prov)
				}
			}
		}
	}
	if raw, err := os.ReadFile(filepath.Join(agentDir, "models.json")); err == nil {
		var cfg struct {
			Providers map[string]struct {
				APIKey string `json:"apiKey"`
			} `json:"providers"`
		}
		if json.Unmarshal(raw, &cfg) == nil {
			for prov, p := range cfg.Providers {
				if strings.TrimSpace(p.APIKey) != "" {
					addReady(prov)
				}
			}
		}
	}
	if len(ready) > 0 {
		sort.Strings(ready)
		label := strings.Join(ready, ", ")
		if len(ready) > 2 {
			label = fmt.Sprintf("%s, %s +%d", ready[0], ready[1], len(ready)-2)
		}
		return AuthStatus{State: AuthStateLoggedIn, Account: label}
	}
	for _, envKey := range []string{"ANTHROPIC_API_KEY", "OPENAI_API_KEY", "GEMINI_API_KEY", "OPENROUTER_API_KEY", "DEEPSEEK_API_KEY"} {
		if strings.TrimSpace(os.Getenv(envKey)) != "" {
			return AuthStatus{State: AuthStateLoggedIn, Account: envKey}
		}
	}
	return AuthStatus{State: AuthStateLoggedOut, Detail: "未配置凭证"}
}

var kimiTomlAPIKeyRe = regexp.MustCompile(`(?m)^\s*api_key\s*=\s*"([^"]+)"`)

func checkKimiAuth(_ context.Context, _ string) AuthStatus {
	for _, envKey := range []string{"KIMI_API_KEY", "MOONSHOT_API_KEY"} {
		if strings.TrimSpace(os.Getenv(envKey)) != "" {
			return AuthStatus{State: AuthStateLoggedIn, Account: envKey}
		}
	}
	shareDir := KimiHomeDir()
	if shareDir == "" {
		return AuthStatus{State: AuthStateUnknown}
	}
	for _, credName := range []string{"credentials.json", "auth.json"} {
		if raw, err := os.ReadFile(filepath.Join(shareDir, credName)); err == nil {
			var m map[string]any
			if json.Unmarshal(raw, &m) == nil && hasNonEmptyStringField(m, "access_token", "accessToken", "token", "refresh_token", "api_key", "key") {
				acct, _ := m["email"].(string)
				if strings.TrimSpace(acct) == "" {
					acct = "Kimi"
				}
				return AuthStatus{State: AuthStateLoggedIn, Account: strings.TrimSpace(acct)}
			}
		}
	}
	if raw, err := os.ReadFile(filepath.Join(shareDir, "config.toml")); err == nil {
		if m := kimiTomlAPIKeyRe.FindStringSubmatch(string(raw)); len(m) == 2 && strings.TrimSpace(m[1]) != "" {
			return AuthStatus{State: AuthStateLoggedIn, Account: "config.toml"}
		}
	}
	return AuthStatus{State: AuthStateLoggedOut, Detail: "未登录"}
}

func checkOpenCodeAuth(_ context.Context, _ string) AuthStatus {
	home, _ := os.UserHomeDir()
	var authPaths []string
	if xdg := strings.TrimSpace(os.Getenv("XDG_DATA_HOME")); xdg != "" {
		authPaths = append(authPaths, filepath.Join(xdg, "opencode", "auth.json"))
	}
	if home != "" {
		authPaths = append(authPaths,
			filepath.Join(home, ".local", "share", "opencode", "auth.json"),
			filepath.Join(home, ".opencode", "auth.json"),
		)
	}
	for _, p := range authPaths {
		raw, err := os.ReadFile(p)
		if err != nil {
			continue
		}
		var entries map[string]map[string]any
		if json.Unmarshal(raw, &entries) == nil {
			var ready []string
			for prov, val := range entries {
				if hasNonEmptyStringField(val, "key", "apiKey", "access", "access_token", "token", "refresh") {
					ready = append(ready, prov)
				}
			}
			if len(ready) > 0 {
				sort.Strings(ready)
				label := strings.Join(ready, ", ")
				if len(ready) > 2 {
					label = fmt.Sprintf("%s, %s +%d", ready[0], ready[1], len(ready)-2)
				}
				return AuthStatus{State: AuthStateLoggedIn, Account: label}
			}
		}
	}

	var cfgPaths []string
	if p := strings.TrimSpace(os.Getenv("OPENCODE_CONFIG")); p != "" {
		cfgPaths = append(cfgPaths, p)
	}
	if home != "" {
		cfgPaths = append(cfgPaths,
			filepath.Join(home, ".config", "opencode", "opencode.json"),
			filepath.Join(home, ".opencode", "opencode.json"),
		)
	}
	for _, p := range cfgPaths {
		raw, err := os.ReadFile(p)
		if err != nil {
			continue
		}
		var cfg struct {
			Provider map[string]struct {
				Options map[string]any `json:"options"`
			} `json:"provider"`
		}
		if json.Unmarshal(raw, &cfg) == nil {
			for prov, pr := range cfg.Provider {
				if hasNonEmptyStringField(pr.Options, "apiKey", "api_key", "key", "token") {
					return AuthStatus{State: AuthStateLoggedIn, Account: prov}
				}
			}
		}
	}
	for _, envKey := range []string{"ANTHROPIC_API_KEY", "OPENAI_API_KEY", "OPENROUTER_API_KEY", "GEMINI_API_KEY", "DEEPSEEK_API_KEY"} {
		if strings.TrimSpace(os.Getenv(envKey)) != "" {
			return AuthStatus{State: AuthStateLoggedIn, Account: envKey}
		}
	}
	return AuthStatus{State: AuthStateLoggedOut, Detail: "未登录"}
}

// ExtractDSHAPIKeyFromCredentialsYAML extracts a non-empty DEEPSEEK_API_KEY from
// DSH's `.credentials.yaml` (`version: 1` nested `refs:` block or pre-release flat layout).
// Browser session / platform grant tokens under `records:` do NOT satisfy DSH's
// `deepseek-official` route and are intentionally ignored.
func ExtractDSHAPIKeyFromCredentialsYAML(raw []byte) string {
	lines := strings.Split(string(raw), "\n")
	inRefs := false
	refsIndent := -1
	for _, rawLine := range lines {
		trimmed := strings.TrimSpace(rawLine)
		if trimmed == "" || strings.HasPrefix(trimmed, "#") {
			continue
		}
		indent := len(rawLine) - len(strings.TrimLeft(rawLine, " \t"))
		if inRefs {
			if indent <= refsIndent {
				inRefs = false
			} else if k, v, ok := strings.Cut(trimmed, ":"); ok && strings.TrimSpace(k) == "DEEPSEEK_API_KEY" {
				if val := unquoteYAMLValue(v); val != "" {
					return val
				}
			}
		}
		if indent == 0 {
			if k, v, ok := strings.Cut(trimmed, ":"); ok {
				key := strings.TrimSpace(k)
				if key == "refs" && strings.TrimSpace(stripYAMLComment(v)) == "" {
					inRefs = true
					refsIndent = indent
					continue
				}
				// Support pre-release flat `.credentials.yaml` layout.
				if key == "DEEPSEEK_API_KEY" {
					if val := unquoteYAMLValue(v); val != "" {
						return val
					}
				}
			}
		}
	}
	return ""
}

func stripYAMLComment(v string) string {
	v = strings.TrimSpace(v)
	if v == "" {
		return ""
	}
	if v[0] == '"' || v[0] == '\'' {
		quote := v[0]
		for i := 1; i < len(v); i++ {
			if v[i] == quote && (quote == '\'' || v[i-1] != '\\') {
				return v[:i+1]
			}
		}
		return v
	}
	if idx := strings.Index(v, " #"); idx >= 0 {
		return strings.TrimSpace(v[:idx])
	}
	return v
}

func unquoteYAMLValue(v string) string {
	s := strings.TrimSpace(stripYAMLComment(v))
	if s == "" || s == "null" || s == "~" || s == `""` || s == "''" {
		return ""
	}
	if len(s) >= 2 && ((s[0] == '"' && s[len(s)-1] == '"') || (s[0] == '\'' && s[len(s)-1] == '\'')) {
		s = s[1 : len(s)-1]
	}
	return strings.TrimSpace(s)
}

// HasDSHDesktopAccountGrant reports whether DSH's `.credentials.yaml` contains a
// non-empty `deepseek-account-platform/*` (excluding anonymous `device`) login
// grant token written by DeepSeek Harness Desktop / `dsh` account sign-in.
// Local web `client-connection/browser-session` secrets and device IDs do not count.
func HasDSHDesktopAccountGrant(raw []byte) bool {
	lines := strings.Split(string(raw), "\n")
	inRecords := false
	recordsIndent := -1
	inRecord := false
	recordIndent := -1
	isAccountRecord := false
	inPayload := false
	payloadIndent := -1

	for _, rawLine := range lines {
		trimmed := strings.TrimSpace(rawLine)
		if trimmed == "" || strings.HasPrefix(trimmed, "#") {
			continue
		}
		indent := len(rawLine) - len(strings.TrimLeft(rawLine, " \t"))
		if inRecords && indent <= recordsIndent {
			inRecords = false
			inRecord = false
			isAccountRecord = false
			inPayload = false
		}
		if !inRecords {
			if indent == 0 {
				if k, v, ok := strings.Cut(trimmed, ":"); ok && strings.TrimSpace(k) == "records" && strings.TrimSpace(stripYAMLComment(v)) == "" {
					inRecords = true
					recordsIndent = indent
				}
			}
			continue
		}
		if inRecord && indent <= recordIndent {
			inRecord = false
			isAccountRecord = false
			inPayload = false
		}
		if !inRecord {
			if k, v, ok := strings.Cut(trimmed, ":"); ok && strings.TrimSpace(stripYAMLComment(v)) == "" {
				recKey := strings.Trim(strings.TrimSpace(k), `"'`)
				inRecord = true
				recordIndent = indent
				isAccountRecord = strings.HasPrefix(recKey, "deepseek-account-platform/") && recKey != "deepseek-account-platform/device"
				inPayload = false
			}
			continue
		}
		if !isAccountRecord {
			continue
		}
		if inPayload && indent <= payloadIndent {
			inPayload = false
		}
		if !inPayload {
			if k, v, ok := strings.Cut(trimmed, ":"); ok && strings.TrimSpace(k) == "payload" && strings.TrimSpace(stripYAMLComment(v)) == "" {
				inPayload = true
				payloadIndent = indent
			}
			continue
		}
		if k, v, ok := strings.Cut(trimmed, ":"); ok && strings.TrimSpace(k) == "token" {
			if unquoteYAMLValue(v) != "" {
				return true
			}
		}
	}
	return false
}

func resolveDSHHomeDir(env map[string]string) string {
	if env != nil {
		if d := strings.TrimSpace(env["DSH_HOME"]); d != "" {
			return d
		}
	}
	if d := strings.TrimSpace(os.Getenv("DSH_HOME")); d != "" {
		return d
	}
	home, err := os.UserHomeDir()
	if err != nil || home == "" {
		return ""
	}
	return filepath.Join(home, ".dsh")
}

func hasDeepSeekAPIKey(env map[string]string, stripEnv []string) bool {
	if env != nil {
		if v, ok := env["DEEPSEEK_API_KEY"]; ok {
			if strings.TrimSpace(v) != "" {
				return true
			}
		}
	}
	stripped := false
	for _, k := range stripEnv {
		if strings.EqualFold(strings.TrimSpace(k), "DEEPSEEK_API_KEY") {
			stripped = true
			break
		}
	}
	if !stripped {
		if env == nil || env["DEEPSEEK_API_KEY"] == "" {
			// Respect explicit empty override in env map if key is present.
			_, overridden := env["DEEPSEEK_API_KEY"]
			if !overridden && strings.TrimSpace(os.Getenv("DEEPSEEK_API_KEY")) != "" {
				return true
			}
		}
	}
	dshHome := resolveDSHHomeDir(env)
	if dshHome == "" {
		return false
	}
	if raw, err := os.ReadFile(filepath.Join(dshHome, ".credentials.yaml")); err == nil {
		if ExtractDSHAPIKeyFromCredentialsYAML(raw) != "" {
			return true
		}
	}
	if raw, err := os.ReadFile(filepath.Join(dshHome, ".env")); err == nil {
		for _, ln := range strings.Split(string(raw), "\n") {
			k, v, ok := strings.Cut(strings.TrimSpace(ln), "=")
			if ok && strings.TrimSpace(k) == "DEEPSEEK_API_KEY" && strings.Trim(strings.TrimSpace(v), `"'`) != "" {
				return true
			}
		}
	}
	return false
}

func hasDeepSeekDesktopAccount(env map[string]string) bool {
	dshHome := resolveDSHHomeDir(env)
	if dshHome == "" {
		return false
	}
	raw, err := os.ReadFile(filepath.Join(dshHome, ".credentials.yaml"))
	if err != nil {
		return false
	}
	return HasDSHDesktopAccountGrant(raw)
}

func checkDeepSeekAuth(_ context.Context, _ string) AuthStatus {
	if hasDeepSeekAPIKey(nil, nil) {
		return AuthStatus{State: AuthStateLoggedIn, Account: "DEEPSEEK_API_KEY"}
	}
	if resolveDSHHomeDir(nil) == "" {
		return AuthStatus{State: AuthStateUnknown}
	}
	if hasDeepSeekDesktopAccount(nil) {
		return AuthStatus{State: AuthStateLoggedIn, Account: "DeepSeek 账号"}
	}
	return AuthStatus{State: AuthStateLoggedOut, Detail: "未登录 DeepSeek 桌面版账号或配置 DEEPSEEK_API_KEY"}
}

func checkGeminiAuth(_ context.Context, _ string) AuthStatus {
	for _, envKey := range []string{"GEMINI_API_KEY", "GOOGLE_API_KEY"} {
		if strings.TrimSpace(os.Getenv(envKey)) != "" {
			return AuthStatus{State: AuthStateLoggedIn, Account: envKey}
		}
	}
	if strings.TrimSpace(os.Getenv("GOOGLE_CLOUD_PROJECT")) != "" && strings.TrimSpace(os.Getenv("GOOGLE_GENAI_USE_VERTEXAI")) != "" {
		return AuthStatus{State: AuthStateLoggedIn, Account: "Vertex AI"}
	}
	geminiHome := GeminiConfigDir()
	if geminiHome == "" {
		return AuthStatus{State: AuthStateUnknown}
	}
	var activeEmail string
	if raw, err := os.ReadFile(filepath.Join(geminiHome, "google_accounts.json")); err == nil {
		var acc struct {
			Active string `json:"active"`
		}
		if json.Unmarshal(raw, &acc) == nil && strings.TrimSpace(acc.Active) != "" {
			activeEmail = strings.TrimSpace(acc.Active)
		}
	}
	if raw, err := os.ReadFile(filepath.Join(geminiHome, "oauth_creds.json")); err == nil {
		var m map[string]any
		if json.Unmarshal(raw, &m) == nil && hasNonEmptyStringField(m, "access_token", "refresh_token", "id_token") {
			acct := activeEmail
			if acct == "" {
				acct = "Google OAuth"
			}
			return AuthStatus{State: AuthStateLoggedIn, Account: acct}
		}
	}
	return AuthStatus{State: AuthStateLoggedOut, Detail: "未登录"}
}

func hasNonEmptyStringField(m map[string]any, keys ...string) bool {
	if len(m) == 0 {
		return false
	}
	for _, k := range keys {
		if v, ok := m[k].(string); ok && strings.TrimSpace(v) != "" {
			return true
		}
	}
	return false
}
