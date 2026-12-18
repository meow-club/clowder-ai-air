package cliupdate

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	goruntime "runtime"
	"strings"
	"sync"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/netproxy"
	"github.com/meow-club/clowder-ai-air/internal/procutil"
	"github.com/meow-club/clowder-ai-air/internal/runtime"
)

const (
	latestFreshTTL = 15 * time.Minute
	brewFreshTTL   = time.Hour
	errorRetryTTL  = 10 * time.Minute
	versionTTL     = 24 * time.Hour
	upgradeTimeout = 10 * time.Minute
	verifyTimeout  = 25 * time.Second
)

// WorkingTopicRef identifies an active topic currently running an agent backed by a CLI.
type WorkingTopicRef struct {
	TopicID   string `json:"topicId"`
	Title     string `json:"title"`
	AgentID   string `json:"agentId,omitempty"`
	AgentName string `json:"agentName,omitempty"`
}

// WorkingTopicsError is returned when upgrading a CLI that is actively running in one or more topics
// and force=false.
type WorkingTopicsError struct {
	CLIID  string
	Label  string
	Topics []WorkingTopicRef
}

func (e *WorkingTopicsError) Error() string {
	names := make([]string, 0, len(e.Topics))
	for _, tp := range e.Topics {
		if tp.Title != "" {
			names = append(names, "「"+tp.Title+"」")
		}
	}
	if len(names) == 0 {
		return fmt.Sprintf("%s 当前有话题正在干活中，建议空闲后再升级", e.Label)
	}
	return fmt.Sprintf("%s 正在被话题 %s 使用中，建议空闲后再升级", e.Label, strings.Join(names, "、"))
}

// CLIStatus describes one built-in CLI's detected install state, versions, and upgrade progress.
type CLIStatus struct {
	ID              string             `json:"id"`
	Label           string             `json:"label"`
	Binary          string             `json:"binary"`
	Color           string             `json:"color,omitempty"`
	IconURL         string             `json:"iconUrl,omitempty"`
	Installed       bool               `json:"installed"`
	Path            string             `json:"path,omitempty"`
	RealPath        string             `json:"realPath,omitempty"`
	Version         string             `json:"version,omitempty"`
	Latest          string             `json:"latest,omitempty"`
	UpdateAvailable bool               `json:"updateAvailable"`
	Via             string             `json:"via,omitempty"`
	ViaLabel        string             `json:"viaLabel,omitempty"`
	Command         string             `json:"command,omitempty"`
	InstallHint     string             `json:"installHint,omitempty"`
	Install         *InstallCapability `json:"install,omitempty"`
	State           string             `json:"state"` // "idle" | "installing" | "updating" | "verifying" | "error"
	Step            string             `json:"step,omitempty"`
	Progress        int                `json:"progress,omitempty"`
	Error           string             `json:"error,omitempty"`
	ErrorOutput     string             `json:"errorOutput,omitempty"`
	WorkingTopics   []WorkingTopicRef  `json:"workingTopics,omitempty"`
	CheckedAt       string             `json:"checkedAt,omitempty"`
}

// BatchFailure records a single failure during UpdateAll.
type BatchFailure struct {
	ID    string `json:"id"`
	Label string `json:"label"`
	Error string `json:"error"`
}

// BatchStatus tracks an in-progress or recently completed "Update All" run.
type BatchStatus struct {
	Running      bool           `json:"running"`
	Total        int            `json:"total"`
	Done         int            `json:"done"`
	CurrentID    string         `json:"currentId,omitempty"`
	CurrentLabel string         `json:"currentLabel,omitempty"`
	Changed      []string       `json:"changed,omitempty"`
	Skipped      []string       `json:"skipped,omitempty"`
	Failed       []BatchFailure `json:"failed,omitempty"`
	FinishedAt   string         `json:"finishedAt,omitempty"`
}

// Snapshot is the complete state exposed by GET /api/v1/cli-updates and SSE events.
type Snapshot struct {
	CLIs           []CLIStatus  `json:"clis"`
	Checking       bool         `json:"checking"`
	UpdatableCount int          `json:"updatableCount"`
	CheckedAt      string       `json:"checkedAt,omitempty"`
	Batch          *BatchStatus `json:"batch,omitempty"`
}

// Options configures a Manager instance.
type Options struct {
	Specs           []Spec
	HTTPClient      *http.Client
	WorkingTopicsFn func(ctx context.Context) map[string][]WorkingTopicRef
	OnChange        func(snap Snapshot)
	OnUpdated       func(adapterID string)
}

// Manager probes local CLI versions, checks upstream registries in the background,
// and executes safe, serialized in-place CLI upgrades.
type Manager struct {
	customSpecs    bool
	specs          []Spec
	specByID       map[string]Spec
	client         *http.Client
	downloadClient *http.Client
	workingFn      func(ctx context.Context) map[string][]WorkingTopicRef
	onChange       func(snap Snapshot)
	onUpdated      func(adapterID string)

	versions memo
	latests  memo

	mu        sync.Mutex
	items     map[string]CLIStatus
	checking  bool
	checkedAt string
	batch     *BatchStatus

	// locks serializes upgrades/installs that share the same package manager / prefix
	// (e.g. brew, winget, or npm with the same global prefix) while allowing
	// independent managers and vendor installers to run in parallel.
	locks keyedLocker

	// Test / override seams
	resolveBinFn   func(sp Spec) (string, bool)
	detectPlanFn   func(ctx context.Context, sp Spec, bin, ver string) (string, *InstallPlan)
	probeVersionFn func(ctx context.Context, bin string, env []string) (string, int, error)
	latestFn       func(ctx context.Context, sp Spec, plan *InstallPlan) (string, error)
	runCmdFn       func(ctx context.Context, cmd []string, env []string) ([]byte, error)
	installEnvFn   func() installEnv
	runScriptFn    func(ctx context.Context, kind, shellBin, script string, endsWithSetup bool, env []string) ([]byte, error)
	hydratePathFn  func(refresh bool)
}

// NewManager creates a Manager covering all runtime.BuiltinSpecs() by default.
func NewManager(opts Options) *Manager {
	customSpecs := len(opts.Specs) > 0
	specs := opts.Specs
	if !customSpecs {
		specs = AllSpecs()
	}
	client := opts.HTTPClient
	if client == nil {
		client = netproxy.NewHTTPClient(8 * time.Second)
	}
	downloadClient := &http.Client{
		Transport: netproxy.NewTransport(),
	}
	if opts.HTTPClient != nil {
		downloadClient = opts.HTTPClient
	}
	byID := make(map[string]Spec, len(specs))
	items := make(map[string]CLIStatus, len(specs))
	env := defaultInstallEnv()
	for _, sp := range specs {
		byID[sp.ID] = sp
		cap := resolveInstallCap(sp, env)
		items[sp.ID] = CLIStatus{
			ID:          sp.ID,
			Label:       sp.Label,
			Binary:      sp.Binary,
			Color:       sp.Color,
			IconURL:     sp.IconURL,
			InstallHint: effectiveInstallHint(sp, cap),
			Install:     cap,
			State:       "idle",
		}
	}
	m := &Manager{
		customSpecs:    customSpecs,
		specs:          specs,
		specByID:       byID,
		client:         client,
		downloadClient: downloadClient,
		workingFn:      opts.WorkingTopicsFn,
		onChange:       opts.OnChange,
		onUpdated:      opts.OnUpdated,
		items:          items,
	}
	m.resolveBinFn = ResolveSpecBinary
	m.detectPlanFn = DetectInstallPlan
	m.probeVersionFn = defaultProbeVersion
	m.latestFn = m.defaultFetchLatest
	m.runCmdFn = defaultRunCommand
	m.installEnvFn = defaultInstallEnv
	m.hydratePathFn = runtime.HydrateProcessPATH
	return m
}

// ReloadSpecs refreshes dynamic specs (built-in + active plugins) while preserving cached status
// for unchanged CLIs. No-op when Manager was constructed with explicit custom Specs.
func (m *Manager) ReloadSpecs() {
	if m == nil || m.customSpecs {
		return
	}
	next := AllSpecs()
	m.mu.Lock()
	nextByID := make(map[string]Spec, len(next))
	nextItems := make(map[string]CLIStatus, len(next))
	env := m.getInstallEnv()
	for _, sp := range next {
		nextByID[sp.ID] = sp
		cap := resolveInstallCap(sp, env)
		if prev, ok := m.items[sp.ID]; ok {
			prev.Label = sp.Label
			prev.Binary = sp.Binary
			prev.Color = sp.Color
			prev.IconURL = sp.IconURL
			prev.InstallHint = effectiveInstallHint(sp, cap)
			prev.Install = cap
			nextItems[sp.ID] = prev
		} else {
			nextItems[sp.ID] = CLIStatus{
				ID:          sp.ID,
				Label:       sp.Label,
				Binary:      sp.Binary,
				Color:       sp.Color,
				IconURL:     sp.IconURL,
				InstallHint: effectiveInstallHint(sp, cap),
				Install:     cap,
				State:       "idle",
			}
		}
	}
	m.specs = next
	m.specByID = nextByID
	m.items = nextItems
	m.mu.Unlock()
}

// Snapshot returns the current state enriched with live working-topic info.
func (m *Manager) Snapshot(ctx context.Context) Snapshot {
	var working map[string][]WorkingTopicRef
	if m.workingFn != nil {
		working = m.workingFn(ctx)
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.buildSnapshotLocked(working)
}

func (m *Manager) buildSnapshotLocked(working map[string][]WorkingTopicRef) Snapshot {
	clis := make([]CLIStatus, 0, len(m.specs))
	updatable := 0
	for _, sp := range m.specs {
		st := m.items[sp.ID]
		if working != nil {
			if wt := working[sp.ID]; len(wt) > 0 {
				cp := make([]WorkingTopicRef, len(wt))
				copy(cp, wt)
				st.WorkingTopics = cp
			} else {
				st.WorkingTopics = nil
			}
		}
		if st.Installed && st.UpdateAvailable {
			updatable++
		}
		clis = append(clis, st)
	}
	var batchCopy *BatchStatus
	if m.batch != nil {
		b := *m.batch
		if len(b.Changed) > 0 {
			b.Changed = append([]string(nil), b.Changed...)
		}
		if len(b.Skipped) > 0 {
			b.Skipped = append([]string(nil), b.Skipped...)
		}
		if len(b.Failed) > 0 {
			b.Failed = append([]BatchFailure(nil), b.Failed...)
		}
		batchCopy = &b
	}
	return Snapshot{
		CLIs:           clis,
		Checking:       m.checking,
		UpdatableCount: updatable,
		CheckedAt:      m.checkedAt,
		Batch:          batchCopy,
	}
}

func (m *Manager) emitChange(ctx context.Context) {
	if m.onChange == nil {
		return
	}
	m.onChange(m.Snapshot(ctx))
}

// CheckAll concurrently inspects all built-in CLIs for installed versions, install methods,
// and latest upstream versions. When force is true, cached registry responses are expired first.
func (m *Manager) CheckAll(ctx context.Context, force bool) Snapshot {
	m.mu.Lock()
	if m.checking {
		snap := m.buildSnapshotLocked(nil)
		m.mu.Unlock()
		return snap
	}
	m.checking = true
	m.mu.Unlock()

	if force {
		m.latests.expireAll()
		m.versions.expireAll()
	}
	m.emitChange(ctx)

	var wg sync.WaitGroup
	nowStr := time.Now().UTC().Format(time.RFC3339)

	for _, sp := range m.specs {
		wg.Add(1)
		go func(spec Spec) {
			defer wg.Done()
			next := m.inspectOne(ctx, spec, nowStr)
			m.mu.Lock()
			cur := m.items[spec.ID]
			// Never clobber an active install or upgrade in progress.
			if cur.State == "installing" || cur.State == "updating" || cur.State == "verifying" {
				m.mu.Unlock()
				return
			}
			// Preserve recent failure message if still in same state unless force recheck cleared it.
			if !force && cur.State == "error" && ((cur.Installed && cur.Version == next.Version && next.UpdateAvailable) || (!cur.Installed && !next.Installed)) {
				next.State = cur.State
				next.Error = cur.Error
				next.ErrorOutput = cur.ErrorOutput
			}
			m.items[spec.ID] = next
			m.mu.Unlock()
		}(sp)
	}
	wg.Wait()

	m.mu.Lock()
	m.checking = false
	m.checkedAt = nowStr
	m.mu.Unlock()

	snap := m.Snapshot(ctx)
	if m.onChange != nil {
		m.onChange(snap)
	}
	return snap
}

func (m *Manager) inspectOne(ctx context.Context, sp Spec, nowStr string) CLIStatus {
	cap := resolveInstallCap(sp, m.getInstallEnv())
	st := CLIStatus{
		ID:          sp.ID,
		Label:       sp.Label,
		Binary:      sp.Binary,
		Color:       sp.Color,
		IconURL:     sp.IconURL,
		InstallHint: effectiveInstallHint(sp, cap),
		Install:     cap,
		State:       "idle",
		CheckedAt:   nowStr,
	}

	bin, ok := m.resolveBinFn(sp)
	if !ok || strings.TrimSpace(bin) == "" {
		return st
	}
	st.Installed = true
	st.Path = bin

	realPath, plan := m.detectPlanFn(ctx, sp, bin, "")
	if realPath == "" {
		realPath = bin
	}
	st.RealPath = realPath

	ver := m.readInstalledVersion(ctx, sp, bin, realPath)
	st.Version = ver

	// Re-detect plan if spec has version-line routing (e.g. OpenCode 1.x vs 2.x).
	if sp.LinePackage != nil && ver != "" {
		realPath, plan = m.detectPlanFn(ctx, sp, bin, ver)
		if realPath != "" {
			st.RealPath = realPath
		}
	}

	if plan == nil {
		if (sp.ID == "deepseek" && (runtime.IsDSHDesktopPath(realPath) || runtime.IsDSHDesktopPath(bin))) ||
			(sp.ID == "codex" && (runtime.IsCodexDesktopPath(realPath) || runtime.IsCodexDesktopPath(bin))) {
			st.Via = "desktop"
			st.ViaLabel = "桌面版内置"
			return st
		}
		st.Via = "unknown"
		st.ViaLabel = "需手动更新"
		return st
	}

	st.Via = plan.Via
	st.ViaLabel = plan.ViaLabel
	st.Command = plan.CommandString()

	latest := m.readLatestVersion(ctx, sp, plan)
	st.Latest = latest
	st.UpdateAvailable = st.Version != "" && st.Latest != "" && Newer(st.Latest, st.Version)
	return st
}

func (m *Manager) readInstalledVersion(ctx context.Context, sp Spec, bin, realPath string) string {
	// Fast path: read bundled desktopVersion from DeepSeek Harness Desktop's runtime.json
	// without spawning Electron.
	if sp.ID == "deepseek" {
		if v := runtime.ReadDSHDesktopVersion(realPath); v != "" {
			return v
		}
		if v := runtime.ReadDSHDesktopVersion(bin); v != "" {
			return v
		}
	}
	// Fast path: read version straight from package.json when installed in node_modules.
	if len(sp.NPM) > 0 {
		if v := npmPackageVersion(realPath, sp.NPM); v != "" {
			return v
		}
	}
	if sp.SkipVersionProbe {
		return ""
	}
	stamp := binaryStamp(realPath)
	return m.versions.get(realPath, stamp, versionTTL, 5*time.Minute, func() (string, error) {
		pctx, cancel := context.WithTimeout(ctx, 5*time.Second)
		defer cancel()
		out, _, err := m.probeVersionFn(pctx, bin, os.Environ())
		v := ParseVersion(out)
		if v == "" {
			if err != nil {
				return "", err
			}
			return "", errors.New("version not found")
		}
		return v, nil
	})
}

func (m *Manager) readLatestVersion(ctx context.Context, sp Spec, plan *InstallPlan) string {
	if plan == nil {
		return ""
	}
	key := plan.Via + ":" + plan.Pkg
	if plan.LatestFn != nil {
		key = "fn:" + sp.ID
	}
	if plan.Via == "self" && plan.LatestFn == nil && plan.Pkg == "" {
		return ""
	}
	ttl := latestFreshTTL
	if plan.Via == "brew" || plan.Via == "winget" {
		ttl = brewFreshTTL
	}
	return m.latests.get(key, "", ttl, errorRetryTTL, func() (string, error) {
		return m.latestFn(ctx, sp, plan)
	})
}

func (m *Manager) defaultFetchLatest(ctx context.Context, sp Spec, plan *InstallPlan) (string, error) {
	if plan == nil {
		return "", errors.New("no install plan")
	}
	if plan.LatestFn != nil {
		return plan.LatestFn(ctx, m.client)
	}
	switch plan.Via {
	case "brew":
		bctx, cancel := context.WithTimeout(ctx, 15*time.Second)
		defer cancel()
		return fetchBrewLatest(bctx, plan.BrewBin, plan.Pkg, plan.Cask)
	case "winget":
		wctx, cancel := context.WithTimeout(ctx, 15*time.Second)
		defer cancel()
		return fetchWinGetLatest(wctx, plan.WinGetBin, plan.Pkg)
	case "uv", "pipx":
		if plan.Pkg == "" {
			return "", errors.New("missing pypi package")
		}
		pctx, cancel := context.WithTimeout(ctx, 8*time.Second)
		defer cancel()
		return fetchPyPILatest(pctx, m.client, plan.Pkg)
	case "npm", "bun", "pnpm", "self":
		if plan.Pkg == "" {
			return "", nil
		}
		nctx, cancel := context.WithTimeout(ctx, 8*time.Second)
		defer cancel()
		return fetchNPMLatest(nctx, m.client, plan.Pkg)
	default:
		return "", nil
	}
}

// InstallOne downloads and installs a missing CLI using the host-OS-appropriate official installer
// or local package manager, emitting progress updates over OnChange and refreshing detection afterwards.
func (m *Manager) InstallOne(ctx context.Context, id string) (CLIStatus, error) {
	m.mu.Lock()
	sp, ok := m.specByID[id]
	if !ok {
		m.mu.Unlock()
		return CLIStatus{}, fmt.Errorf("未知 CLI %q", id)
	}
	cur := m.items[id]
	if cur.State == "installing" || cur.State == "updating" || cur.State == "verifying" {
		m.mu.Unlock()
		return cur, nil
	}
	m.mu.Unlock()

	plan := resolveFreshInstallPlan(sp, m.getInstallEnv())
	if plan == nil || !plan.Cap.CanInstall {
		msg := fmt.Sprintf("%s 暂不支持自动安装，请按官方说明手动安装", sp.Label)
		if plan != nil && plan.Cap.MissingPrereq != "" {
			msg = fmt.Sprintf("安装 %s 需要先安装 %s", sp.Label, plan.Cap.MissingPrereq)
		} else if plan != nil && plan.Cap.Note != "" {
			msg = plan.Cap.Note
		}
		m.setItemError(id, msg, "")
		m.emitChange(ctx)
		return m.getItem(id), errors.New(msg)
	}

	m.mu.Lock()
	cur = m.items[sp.ID]
	if cur.State == "installing" || cur.State == "updating" || cur.State == "verifying" {
		m.mu.Unlock()
		return cur, nil
	}
	capCopy := plan.Cap
	cur.Install = &capCopy
	cur.InstallHint = effectiveInstallHint(sp, &capCopy)
	cur.State = "installing"
	cur.Step = "准备安装…"
	cur.Progress = 0
	cur.Error = ""
	cur.ErrorOutput = ""
	m.items[sp.ID] = cur
	m.mu.Unlock()
	m.emitChange(ctx)

	lockKey := plan.LockKey
	if lockKey == "" {
		lockKey = "install:" + sp.ID
	}
	unlock, acquired := m.locks.tryLock(lockKey)
	if !acquired {
		m.mu.Lock()
		st := m.items[sp.ID]
		st.State = "installing"
		st.Step = "等待同类安装完成…"
		st.Progress = 0
		m.items[sp.ID] = st
		m.mu.Unlock()
		m.emitChange(ctx)

		var lockErr error
		unlock, lockErr = m.locks.lock(ctx, lockKey)
		if lockErr != nil {
			m.setItemError(sp.ID, "安装已取消", "")
			m.emitChange(ctx)
			return m.getItem(sp.ID), lockErr
		}
	}
	defer unlock()

	report := func(step string, pct int) {
		m.mu.Lock()
		st := m.items[sp.ID]
		if st.State != "installing" {
			m.mu.Unlock()
			return
		}
		st.Step = step
		st.Progress = pct
		m.items[sp.ID] = st
		m.mu.Unlock()
		m.emitChange(ctx)
	}

	ictx, cancel := context.WithTimeout(ctx, upgradeTimeout)
	defer cancel()

	out, err := m.executeFreshInstall(ictx, sp, plan, report)

	// Verify installation
	m.mu.Lock()
	st := m.items[sp.ID]
	st.State = "verifying"
	st.Step = "检测已安装版本…"
	st.Progress = 95
	m.items[sp.ID] = st
	m.mu.Unlock()
	m.emitChange(ctx)

	if m.hydratePathFn != nil {
		m.hydratePathFn(true)
	}

	nowStr := time.Now().UTC().Format(time.RFC3339)
	after := m.inspectOne(ctx, sp, nowStr)

	// Even when a vendor installer script exits non-zero during trailing setup/PATH tweaks,
	// treat the install as succeeded if the CLI binary is now genuinely detected.
	if after.Installed {
		after.State = "idle"
		after.Step = ""
		after.Progress = 0
		after.Error = ""
		after.ErrorOutput = ""
		m.mu.Lock()
		m.items[sp.ID] = after
		m.mu.Unlock()
		m.emitChange(ctx)
		if m.onUpdated != nil {
			m.onUpdated(sp.ID)
		}
		return after, nil
	}

	tail := lastNonEmptyLines(string(out), 6)
	var msg string
	switch {
	case errors.Is(ictx.Err(), context.DeadlineExceeded):
		msg = "安装超时，请检查网络或代理后重试"
	case err != nil:
		msg = fmt.Sprintf("安装失败：%s", err.Error())
	default:
		msg = fmt.Sprintf("安装程序已结束，但仍未检测到 %s 可执行文件，请检查终端环境或重试", sp.Label)
	}
	m.setItemError(sp.ID, msg, tail)
	m.emitChange(ctx)
	return m.getItem(sp.ID), errors.New(msg)
}

func (m *Manager) getInstallEnv() installEnv {
	if m.installEnvFn != nil {
		return m.installEnvFn()
	}
	return defaultInstallEnv()
}

func resolveInstallCap(sp Spec, env installEnv) *InstallCapability {
	plan := resolveFreshInstallPlan(sp, env)
	if plan == nil {
		return nil
	}
	cp := plan.Cap
	return &cp
}

func effectiveInstallHint(sp Spec, cap *InstallCapability) string {
	if cap != nil {
		if strings.TrimSpace(cap.Command) != "" {
			return cap.Command
		}
		if strings.TrimSpace(cap.Note) != "" {
			return cap.Note
		}
	}
	return sp.InstallHint
}

// UpdateOne upgrades a single built-in CLI in place using its detected package manager or self-updater.
// Independent package managers and vendor self-updaters run in parallel; upgrades sharing the same
// package manager / prefix queue automatically with visible status updates.
// When force is false and topics are currently running on that CLI, it returns *WorkingTopicsError.
func (m *Manager) UpdateOne(ctx context.Context, id string, force bool) (CLIStatus, error) {
	sp, ok := m.specByID[id]
	if !ok {
		return CLIStatus{}, fmt.Errorf("未知 CLI %q", id)
	}

	if !force && m.workingFn != nil {
		if wt := m.workingFn(ctx)[id]; len(wt) > 0 {
			return m.getItem(id), &WorkingTopicsError{CLIID: id, Label: sp.Label, Topics: wt}
		}
	}

	return m.runUpgrade(ctx, sp)
}

// UpdateAll upgrades all currently updatable CLIs concurrently across independent package managers
// (while serializing CLIs that share the same package manager / prefix lock).
// When force is false, CLIs currently running in active topics are skipped and reported in Batch.Skipped.
func (m *Manager) UpdateAll(ctx context.Context, force bool) Snapshot {
	var targets []Spec
	m.mu.Lock()
	if m.batch != nil && m.batch.Running {
		snap := m.buildSnapshotLocked(nil)
		m.mu.Unlock()
		return snap
	}
	for _, sp := range m.specs {
		st := m.items[sp.ID]
		if st.Installed && st.UpdateAvailable && st.State != "updating" && st.State != "verifying" {
			targets = append(targets, sp)
		}
	}
	if len(targets) == 0 {
		m.mu.Unlock()
		return m.Snapshot(ctx)
	}
	m.batch = &BatchStatus{
		Running:      true,
		Total:        len(targets),
		Done:         0,
		CurrentID:    targets[0].ID,
		CurrentLabel: targets[0].Label,
	}
	m.mu.Unlock()
	m.emitChange(ctx)

	var wg sync.WaitGroup
	for _, sp := range targets {
		wg.Add(1)
		go func(spec Spec) {
			defer wg.Done()
			if ctx.Err() != nil {
				m.mu.Lock()
				if m.batch != nil {
					m.batch.Done++
				}
				m.mu.Unlock()
				return
			}
			if !force && m.workingFn != nil {
				if wt := m.workingFn(ctx)[spec.ID]; len(wt) > 0 {
					m.mu.Lock()
					if m.batch != nil {
						m.batch.Skipped = append(m.batch.Skipped, fmt.Sprintf("%s（%d 个话题干活中）", spec.Label, len(wt)))
						m.batch.Done++
					}
					m.mu.Unlock()
					m.emitChange(ctx)
					return
				}
			}

			before := m.getItem(spec.ID).Version
			after, err := m.runUpgrade(ctx, spec)

			m.mu.Lock()
			if m.batch != nil {
				if err != nil {
					m.batch.Failed = append(m.batch.Failed, BatchFailure{
						ID:    spec.ID,
						Label: spec.Label,
						Error: err.Error(),
					})
				} else if after.Version != "" && before != "" && after.Version != before {
					m.batch.Changed = append(m.batch.Changed, fmt.Sprintf("%s %s → %s", spec.Label, before, after.Version))
				} else {
					m.batch.Changed = append(m.batch.Changed, spec.Label)
				}
				m.batch.Done++
				m.refreshBatchCurrentLocked()
			}
			m.mu.Unlock()
			m.emitChange(ctx)
		}(sp)
	}
	wg.Wait()

	m.mu.Lock()
	if m.batch != nil {
		m.batch.Running = false
		m.batch.CurrentID = ""
		m.batch.CurrentLabel = ""
		m.batch.FinishedAt = time.Now().UTC().Format(time.RFC3339)
	}
	m.mu.Unlock()

	snap := m.Snapshot(ctx)
	if m.onChange != nil {
		m.onChange(snap)
	}
	return snap
}

func (m *Manager) refreshBatchCurrentLocked() {
	if m.batch == nil {
		return
	}
	for _, sp := range m.specs {
		st := m.items[sp.ID]
		if st.State == "updating" || st.State == "verifying" {
			m.batch.CurrentID = sp.ID
			m.batch.CurrentLabel = sp.Label
			return
		}
	}
	m.batch.CurrentID = ""
	m.batch.CurrentLabel = ""
}

func upgradeLockKey(cliID string, plan *InstallPlan) string {
	if plan == nil {
		return "self:" + cliID
	}
	switch plan.Via {
	case "self", "":
		return "self:" + cliID
	case "npm", "pnpm", "bun":
		p := strings.ToLower(strings.TrimSpace(filepath.ToSlash(plan.Prefix)))
		if p == "" {
			return plan.Via
		}
		return plan.Via + ":" + p
	case "brew", "winget", "uv", "pipx":
		return plan.Via
	default:
		return plan.Via + ":" + cliID
	}
}

func (m *Manager) runUpgrade(ctx context.Context, sp Spec) (CLIStatus, error) {
	// Atomically claim this CLI so duplicate clicks don't launch concurrent runs,
	// and surface immediate UI feedback before waiting on any package-manager lock.
	m.mu.Lock()
	cur := m.items[sp.ID]
	if cur.State == "installing" || cur.State == "updating" || cur.State == "verifying" {
		m.mu.Unlock()
		return cur, nil
	}
	beforeVer := cur.Version
	cur.State = "updating"
	cur.Step = "准备升级…"
	cur.Error = ""
	cur.ErrorOutput = ""
	m.items[sp.ID] = cur
	m.mu.Unlock()
	m.emitChange(ctx)

	bin, ok := m.resolveBinFn(sp)
	if !ok || strings.TrimSpace(bin) == "" {
		err := fmt.Errorf("未检测到本机已安装的 %s", sp.Label)
		m.setItemError(sp.ID, err.Error(), "")
		m.emitChange(ctx)
		return m.getItem(sp.ID), err
	}

	realPath, plan := m.detectPlanFn(ctx, sp, bin, beforeVer)
	if realPath == "" {
		realPath = bin
	}
	if beforeVer == "" {
		beforeVer = m.readInstalledVersion(ctx, sp, bin, realPath)
		if sp.LinePackage != nil && beforeVer != "" {
			realPath, plan = m.detectPlanFn(ctx, sp, bin, beforeVer)
		}
	}
	if plan == nil || len(plan.Cmd) == 0 {
		err := fmt.Errorf("无法确定 %s（%s）的安装来源，请按原安装方式手动升级", sp.Label, bin)
		m.setItemError(sp.ID, err.Error(), "")
		m.emitChange(ctx)
		return m.getItem(sp.ID), err
	}

	cmdArgs := append([]string(nil), plan.Cmd...)
	if sp.Target && plan.Via == "self" {
		if latest := m.readLatestVersion(ctx, sp, plan); Newer(latest, beforeVer) {
			cmdArgs = append(cmdArgs, latest)
		}
	}

	lockKey := upgradeLockKey(sp.ID, plan)
	unlock, acquired := m.locks.tryLock(lockKey)
	if !acquired {
		m.mu.Lock()
		st := m.items[sp.ID]
		st.Installed = true
		st.Path = bin
		st.RealPath = realPath
		st.Via = plan.Via
		st.ViaLabel = plan.ViaLabel
		st.Command = plan.CommandString()
		st.State = "updating"
		st.Step = "等待同类升级完成…"
		st.Error = ""
		st.ErrorOutput = ""
		m.items[sp.ID] = st
		m.mu.Unlock()
		m.emitChange(ctx)

		var lockErr error
		unlock, lockErr = m.locks.lock(ctx, lockKey)
		if lockErr != nil {
			m.setItemError(sp.ID, "升级已取消", "")
			m.emitChange(ctx)
			return m.getItem(sp.ID), lockErr
		}
	}
	defer unlock()

	m.mu.Lock()
	st := m.items[sp.ID]
	st.Installed = true
	st.Path = bin
	st.RealPath = realPath
	st.Via = plan.Via
	st.ViaLabel = plan.ViaLabel
	st.Command = plan.CommandString()
	st.State = "updating"
	st.Step = "执行 " + filepath.Base(cmdArgs[0]) + "…"
	st.Error = ""
	st.ErrorOutput = ""
	m.items[sp.ID] = st
	m.mu.Unlock()
	m.emitChange(ctx)

	uctx, cancel := context.WithTimeout(ctx, upgradeTimeout)
	defer cancel()

	env := buildUpgradeEnv(plan)
	out, err := m.runCmdFn(uctx, cmdArgs, env)
	if err == nil && len(plan.ReshimCmd) > 0 {
		reshimKey := "reshim:" + strings.ToLower(filepath.Base(plan.ReshimCmd[0]))
		if unlockReshim, rErr := m.locks.lock(uctx, reshimKey); rErr == nil {
			_, _ = m.runCmdFn(uctx, plan.ReshimCmd, env)
			unlockReshim()
		}
	}

	// Verify step
	m.mu.Lock()
	st = m.items[sp.ID]
	st.State = "verifying"
	st.Step = "校验版本…"
	m.items[sp.ID] = st
	m.mu.Unlock()
	m.emitChange(ctx)

	m.versions.forget(realPath)
	if (plan.Via == "brew" || plan.Via == "winget") && plan.Pkg != "" {
		m.latests.forget(plan.Via + ":" + plan.Pkg)
	}

	if err != nil {
		tail := lastNonEmptyLines(string(out), 4)
		msg := fmt.Sprintf("升级命令执行失败：%s", err.Error())
		if errors.Is(uctx.Err(), context.DeadlineExceeded) {
			msg = "升级超时，请检查网络或代理后重试"
		}
		m.setItemError(sp.ID, msg, tail)
		m.emitChange(ctx)
		return m.getItem(sp.ID), errors.New(msg)
	}

	// Re-inspect the binary after upgrade.
	nowStr := time.Now().UTC().Format(time.RFC3339)
	after := m.inspectOne(ctx, sp, nowStr)

	// If npm install succeeded with exit 0 but binary fails --version (missing optional native pkg),
	// retry once with --include=optional (same mend strategy as Magpie #2128).
	if !sp.SkipVersionProbe && plan.Via == "npm" && after.Installed && after.Path != "" {
		if broken := m.checkBrokenBinary(ctx, after.Path, env); broken != "" {
			mendCmd := append([]string(nil), cmdArgs...)
			targetVer := after.Version
			if targetVer == "" {
				targetVer = "latest"
			}
			mendCmd[len(mendCmd)-1] = plan.Pkg + "@" + targetVer
			mendCmd = append(mendCmd, "--include=optional")
			if _, mendErr := m.runCmdFn(uctx, mendCmd, env); mendErr == nil {
				m.versions.forget(after.RealPath)
				after = m.inspectOne(ctx, sp, nowStr)
				broken = m.checkBrokenBinary(ctx, after.Path, env)
			}
			if broken != "" {
				msg := fmt.Sprintf("%s 升级后自检异常：%s", sp.Label, broken)
				after.State = "error"
				after.Error = msg
				after.ErrorOutput = broken
				m.mu.Lock()
				m.items[sp.ID] = after
				m.mu.Unlock()
				m.emitChange(ctx)
				return after, errors.New(msg)
			}
		}
	}

	if after.UpdateAvailable && beforeVer != "" && after.Version == beforeVer {
		msg := fmt.Sprintf("执行完成但版本仍为 %s（最新 %s），请检查终端环境或镜像缓存", after.Version, after.Latest)
		after.State = "error"
		after.Error = msg
		after.ErrorOutput = lastNonEmptyLines(string(out), 4)
		m.mu.Lock()
		m.items[sp.ID] = after
		m.mu.Unlock()
		m.emitChange(ctx)
		return after, errors.New(msg)
	}

	after.State = "idle"
	after.Step = ""
	after.Error = ""
	after.ErrorOutput = ""
	m.mu.Lock()
	m.items[sp.ID] = after
	m.mu.Unlock()
	m.emitChange(ctx)

	if m.onUpdated != nil {
		m.onUpdated(sp.ID)
	}
	return after, nil
}

func (m *Manager) checkBrokenBinary(ctx context.Context, bin string, env []string) string {
	vctx, cancel := context.WithTimeout(ctx, verifyTimeout)
	defer cancel()
	out, code, err := m.probeVersionFn(vctx, bin, env)
	if err == nil || vctx.Err() != nil || code <= 0 || code == 127 || ParseVersion(out) != "" {
		return ""
	}
	if tail := lastNonEmptyLines(out, 2); tail != "" {
		return tail
	}
	return fmt.Sprintf("exit status %d", code)
}

func (m *Manager) setItemError(id, msg, tail string) {
	m.mu.Lock()
	defer m.mu.Unlock()
	st := m.items[id]
	st.State = "error"
	st.Step = ""
	st.Progress = 0
	st.Error = msg
	st.ErrorOutput = tail
	m.items[id] = st
}

func (m *Manager) getItem(id string) CLIStatus {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.items[id]
}

func buildUpgradeEnv(plan *InstallPlan) []string {
	env := prependPathEnv(os.Environ(), plan.PathFirst)
	env = netproxy.ApplyProxyEnv(env, "https://registry.npmjs.org")
	return append(env,
		"NONINTERACTIVE=1",
		"HOMEBREW_NO_ENV_HINTS=1",
		"NO_COLOR=1",
		"CLINE_NO_AUTO_UPDATE=1",
	)
}

func defaultRunCommand(ctx context.Context, cmdArgs []string, env []string) ([]byte, error) {
	cmd := exec.CommandContext(ctx, cmdArgs[0], cmdArgs[1:]...)
	procutil.HideWindow(cmd)
	cmd.Stdin = nil
	if home, err := os.UserHomeDir(); err == nil && home != "" {
		cmd.Dir = home
	}
	cmd.Env = env
	return cmd.CombinedOutput()
}

func defaultProbeVersion(ctx context.Context, bin string, env []string) (string, int, error) {
	cmd := exec.CommandContext(ctx, bin, "--version")
	procutil.HideWindow(cmd)
	cmd.Stdin = nil
	cmd.Env = env
	out, err := cmd.CombinedOutput()
	code := 0
	if err != nil {
		code = -1
		var ee *exec.ExitError
		if errors.As(err, &ee) {
			code = ee.ExitCode()
		}
	}
	return string(out), code, err
}

func binaryStamp(realPath string) string {
	st, err := os.Stat(realPath)
	if err != nil {
		return realPath
	}
	extra := ""
	if strings.HasSuffix(strings.ToLower(filepath.ToSlash(realPath)), "/.pi/agent/bin/pi") {
		curFile := filepath.Join(filepath.Dir(filepath.Dir(realPath)), "install", "current-version")
		if raw, rErr := os.ReadFile(curFile); rErr == nil {
			extra = "|" + strings.TrimSpace(string(raw))
		}
	}
	return fmt.Sprintf("%s|%d|%d|%s%s", realPath, st.Size(), st.ModTime().UnixNano(), goruntime.GOOS, extra)
}

// ---- keyed per-manager lock ----

type keyedLocker struct {
	mu    sync.Mutex
	locks map[string]chan struct{}
}

func (l *keyedLocker) get(key string) chan struct{} {
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.locks == nil {
		l.locks = map[string]chan struct{}{}
	}
	ch := l.locks[key]
	if ch == nil {
		ch = make(chan struct{}, 1)
		l.locks[key] = ch
	}
	return ch
}

func (l *keyedLocker) tryLock(key string) (func(), bool) {
	ch := l.get(key)
	select {
	case ch <- struct{}{}:
		return func() { <-ch }, true
	default:
		return nil, false
	}
}

func (l *keyedLocker) lock(ctx context.Context, key string) (func(), error) {
	ch := l.get(key)
	select {
	case ch <- struct{}{}:
		return func() { <-ch }, nil
	case <-ctx.Done():
		return nil, ctx.Err()
	}
}

// ---- single-flight TTL memo ----

type memo struct {
	mu sync.Mutex
	m  map[string]*memoEntry
}

type memoEntry struct {
	v     string
	stamp string
	until time.Time
	ready chan struct{}
}

func (m *memo) get(key, stamp string, okTTL, failTTL time.Duration, ask func() (string, error)) string {
	m.mu.Lock()
	if m.m == nil {
		m.m = map[string]*memoEntry{}
	}
	e := m.m[key]
	if e != nil && e.stamp == stamp && (e.ready != nil || time.Now().Before(e.until)) {
		ready := e.ready
		m.mu.Unlock()
		if ready != nil {
			<-ready
			m.mu.Lock()
			v := e.v
			m.mu.Unlock()
			return v
		}
		return e.v
	}
	prev := ""
	if e != nil && e.stamp == stamp {
		prev = e.v
	}
	e = &memoEntry{v: prev, stamp: stamp, ready: make(chan struct{})}
	m.m[key] = e
	m.mu.Unlock()

	v, err := ask()

	m.mu.Lock()
	if err == nil && v != "" {
		e.v = v
		e.until = time.Now().Add(okTTL)
	} else {
		e.until = time.Now().Add(failTTL)
	}
	close(e.ready)
	e.ready = nil
	out := e.v
	m.mu.Unlock()
	return out
}

func (m *memo) forget(key string) {
	m.mu.Lock()
	if e := m.m[key]; e != nil && e.ready == nil {
		delete(m.m, key)
	}
	m.mu.Unlock()
}

func (m *memo) expireAll() {
	m.mu.Lock()
	for _, e := range m.m {
		if e.ready == nil {
			e.until = time.Time{}
		}
	}
	m.mu.Unlock()
}
