package plugins

import (
	"encoding/json"
	"fmt"
	"os"
	"path"
	"path/filepath"
	"sort"
	"strings"
	"sync"

	"github.com/meow-club/clowder-ai-air/internal/accounts"
	"github.com/meow-club/clowder-ai-air/internal/cliupdate"
	"github.com/meow-club/clowder-ai-air/internal/library"
	"github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/storage"
	"github.com/meow-club/clowder-ai-air/internal/store"
	"github.com/meow-club/clowder-ai-air/internal/usage"
)

// RegistryFile persists plugin installation provenance and enabled flags under <dataDir>/plugins/registry.json.
type RegistryFile struct {
	Version int                      `json:"version"`
	Plugins map[string]RegistryEntry `json:"plugins"`
}

type RegistryEntry struct {
	ID               string `json:"id"`
	Enabled          bool   `json:"enabled"`
	SourceType       string `json:"sourceType"` // "git" | "archive" | "local" | "manual"
	Source           string `json:"source,omitempty"`
	Subpath          string `json:"subpath,omitempty"`
	Ref              string `json:"ref,omitempty"`
	Commit           string `json:"commit,omitempty"`
	InstalledVersion string `json:"installedVersion,omitempty"`
	InstalledAt      string `json:"installedAt,omitempty"`
	UpdatedAt        string `json:"updatedAt,omitempty"`
}

// PluginInfo is the public status view returned by HTTP APIs and `clowder plugin list`.
type PluginInfo struct {
	ID               string                `json:"id"`
	Name             string                `json:"name"`
	Version          string                `json:"version"`
	Description      string                `json:"description,omitempty"`
	Author           string                `json:"author,omitempty"`
	Homepage         string                `json:"homepage,omitempty"`
	Kind             string                `json:"kind"`
	Color            string                `json:"color,omitempty"`
	IconURL          string                `json:"iconUrl,omitempty"`
	AvatarURL        string                `json:"avatarUrl,omitempty"`
	Enabled          bool                  `json:"enabled"`
	Status           string                `json:"status"` // "active" | "disabled" | "error"
	Error            string                `json:"error,omitempty"`
	SourceType       string                `json:"sourceType"`
	Source           string                `json:"source,omitempty"`
	Subpath          string                `json:"subpath,omitempty"`
	Ref              string                `json:"ref,omitempty"`
	Commit           string                `json:"commit,omitempty"`
	InstalledAt      string                `json:"installedAt,omitempty"`
	UpdatedAt        string                `json:"updatedAt,omitempty"`
	Dir              string                `json:"dir"`
	HasHook          bool                  `json:"hasHook"`
	HookActions      []string              `json:"hookActions,omitempty"`
	Capabilities     []string              `json:"capabilities,omitempty"`
	UiSlots          []UISlotSpec          `json:"uiSlots,omitempty"`
	ContentProviders []ContentProviderSpec `json:"contentProviders,omitempty"`
}

type loadedPlugin struct {
	ID       string
	Dir      string
	Manifest Manifest
	Entry    RegistryEntry
	Enabled  bool
	Err      string
}

// Manager owns external plugin discovery, lifecycle, asset serving, and synchronization
// into Clowder's 6 core harness registries (runtime, accounts, library, usage, cliupdate, store).
type Manager struct {
	opMu     sync.Mutex // Serialize update snapshots and installation without blocking List.
	dir      string
	runners  *runtime.Registry
	mu       sync.RWMutex
	loaded   map[string]*loadedPlugin
	order    []string
	onReload []func()
	discover *discoverState
}

// DefaultPluginsDir returns `<dataDir>/plugins` next to the SQLite database path.
func DefaultPluginsDir(dataPath string) string {
	abs, err := filepath.Abs(dataPath)
	if err != nil {
		abs = dataPath
	}
	return filepath.Join(filepath.Dir(abs), "plugins")
}

// NewManager creates a plugin Manager backed by pluginsDir and optional runtime.Registry.
func NewManager(pluginsDir string, runners *runtime.Registry) *Manager {
	return &Manager{
		dir:     pluginsDir,
		runners: runners,
		loaded:  map[string]*loadedPlugin{},
	}
}

// Dir returns the root plugins storage directory.
func (m *Manager) Dir() string { return m.dir }

// OnReload registers a callback triggered after plugin state changes and all registries are synchronized.
func (m *Manager) OnReload(fn func()) {
	if fn == nil {
		return
	}
	m.mu.Lock()
	m.onReload = append(m.onReload, fn)
	m.mu.Unlock()
}

type pluginRegistryBundle struct {
	rtSpecs     []runtime.AdapterSpec
	storageDirs []storage.PluginCLISpec
	catPresets  []store.CatCafePreset
	libTargets  []library.PluginTargetSpec
	accDrivers  []accounts.AccountDriver
	provSyncers map[string]accounts.PluginProviderSyncer
	quotaSpecs  []usage.QuotaSpec
	cliUpdSpecs []cliupdate.Spec
}

// Reload scans pluginsDir on disk, validates each plugin, atomically updates all 6 core registries,
// and notifies listeners (e.g. HTTP server cache invalidation + SSE broadcast).
func (m *Manager) Reload() []PluginInfo {
	m.mu.Lock()
	reg := m.readRegistryLocked()
	nextLoaded, order, bundle := scanInstalledPlugins(m.dir, reg)
	m.loaded = nextLoaded
	m.order = order
	callbacks := append([]func(){}, m.onReload...)
	m.mu.Unlock()

	m.syncPluginRegistries(bundle)
	for _, cb := range callbacks {
		cb()
	}
	return m.List()
}

func scanInstalledPlugins(dir string, reg RegistryFile) (map[string]*loadedPlugin, []string, pluginRegistryBundle) {
	builtins := builtinIDSet()
	discoveredDirs := map[string]string{}
	if entries, err := os.ReadDir(dir); err == nil {
		for _, e := range entries {
			if !e.IsDir() || strings.HasPrefix(e.Name(), ".") {
				continue
			}
			if id := strings.ToLower(strings.TrimSpace(e.Name())); id != "" {
				discoveredDirs[id] = filepath.Join(dir, e.Name())
			}
		}
	}

	ids := make([]string, 0, len(discoveredDirs))
	for id := range discoveredDirs {
		ids = append(ids, id)
	}
	sort.Strings(ids)

	nextLoaded := map[string]*loadedPlugin{}
	var order []string
	bundle := pluginRegistryBundle{provSyncers: map[string]accounts.PluginProviderSyncer{}}

	for _, dirID := range ids {
		lp := loadSingleInstalledPlugin(dirID, discoveredDirs[dirID], reg, builtins)
		nextLoaded[dirID] = lp
		order = append(order, dirID)
		if lp.Err != "" || !lp.Enabled || lp.Manifest.Kind == "extension" {
			continue
		}
		appendPluginToBundle(&bundle, lp)
	}
	return nextLoaded, order, bundle
}

func loadSingleInstalledPlugin(dirID, dirPath string, reg RegistryFile, builtins map[string]bool) *loadedPlugin {
	entry, hasEntry := reg.Plugins[dirID]
	enabled := true
	if hasEntry {
		enabled = entry.Enabled
	} else {
		entry = RegistryEntry{ID: dirID, Enabled: true, SourceType: "manual"}
	}
	lp := &loadedPlugin{ID: dirID, Dir: dirPath, Entry: entry, Enabled: enabled}
	mf, err := ParseManifest(dirPath)
	switch {
	case err != nil:
		lp.Err = err.Error()
	case mf.ID != dirID:
		lp.Manifest = mf
		lp.Err = fmt.Sprintf("目录名 %q 与清单 id %q 不一致", dirID, mf.ID)
	case builtins[mf.ID]:
		lp.Manifest = mf
		lp.Err = fmt.Sprintf("插件 id %q 与内置 CLI 冲突，已禁用加载", mf.ID)
	default:
		lp.Manifest = mf
	}
	return lp
}

func appendPluginToBundle(bundle *pluginRegistryBundle, lp *loadedPlugin) {
	if d := lp.resolveAccountConfigDir(); d != "" {
		bundle.storageDirs = append(bundle.storageDirs, storage.PluginCLISpec{ID: lp.ID, Label: lp.Manifest.Name, Dirs: []string{d}})
	}
	bundle.rtSpecs = append(bundle.rtSpecs, lp.toRuntimeSpec())
	bundle.catPresets = append(bundle.catPresets, lp.toCatCafePreset())
	if lt, ok := lp.toLibraryTarget(); ok {
		bundle.libTargets = append(bundle.libTargets, lt)
	}
	bundle.accDrivers = append(bundle.accDrivers, lp.toAccountDriver())
	if ps, ok := lp.toProviderSyncer(); ok {
		bundle.provSyncers[lp.Manifest.ID] = ps
	}
	bundle.quotaSpecs = append(bundle.quotaSpecs, lp.toQuotaSpec())
	bundle.cliUpdSpecs = append(bundle.cliUpdSpecs, lp.toCLIUpdateSpec())
}

func (m *Manager) syncPluginRegistries(bundle pluginRegistryBundle) {
	// Synchronize core registries in dependency order.
	runtime.RegisterPluginSpecs(bundle.rtSpecs)
	storage.RegisterPluginCLISpecs(bundle.storageDirs)
	if m.runners != nil {
		m.runners.SyncPluginRunners(bundle.rtSpecs)
	}
	store.RegisterPluginCatCafePresets(bundle.catPresets)
	library.RegisterPluginTargets(bundle.libTargets)
	accounts.RegisterPluginDrivers(bundle.accDrivers)
	accounts.RegisterPluginProviderSyncers(bundle.provSyncers)
	usage.RegisterPluginQuotaSpecs(bundle.quotaSpecs)
	cliupdate.RegisterPluginSpecs(bundle.cliUpdSpecs)
}

// List returns public views of all installed plugins in sorted order.
func (m *Manager) List() []PluginInfo {
	m.mu.RLock()
	defer m.mu.RUnlock()
	out := make([]PluginInfo, 0, len(m.order))
	for _, id := range m.order {
		if lp := m.loaded[id]; lp != nil {
			out = append(out, lp.toInfo())
		}
	}
	return out
}

// SetEnabled enables or disables an installed plugin and reloads registries.
func (m *Manager) SetEnabled(id string, enabled bool) (PluginInfo, error) {
	id = strings.ToLower(strings.TrimSpace(id))
	m.mu.Lock()
	lp, exists := m.loaded[id]
	if !exists {
		m.mu.Unlock()
		return PluginInfo{}, fmt.Errorf("未找到插件 %q", id)
	}
	reg := m.readRegistryLocked()
	entry, ok := reg.Plugins[id]
	if !ok {
		entry = lp.Entry
		entry.ID = id
	}
	entry.Enabled = enabled
	reg.Plugins[id] = entry
	if err := m.writeRegistryLocked(reg); err != nil {
		m.mu.Unlock()
		return PluginInfo{}, err
	}
	m.mu.Unlock()

	m.Reload()
	for _, info := range m.List() {
		if info.ID == id {
			return info, nil
		}
	}
	return PluginInfo{}, fmt.Errorf("未找到插件 %q", id)
}

// Remove uninstalls a plugin directory and registry entry, then reloads registries.
func (m *Manager) Remove(id string) error {
	id = strings.ToLower(strings.TrimSpace(id))
	if !validPluginIDRe.MatchString(id) {
		return fmt.Errorf("无效的插件 id %q", id)
	}
	m.mu.Lock()
	_, loaded := m.loaded[id]
	dirPath := filepath.Join(m.dir, id)
	_, statErr := os.Stat(dirPath)
	if !loaded && statErr != nil {
		m.mu.Unlock()
		return fmt.Errorf("未找到插件 %q", id)
	}
	if err := os.RemoveAll(dirPath); err != nil {
		m.mu.Unlock()
		return err
	}
	reg := m.readRegistryLocked()
	delete(reg.Plugins, id)
	if err := m.writeRegistryLocked(reg); err != nil {
		m.mu.Unlock()
		return err
	}
	m.mu.Unlock()

	m.Reload()
	return nil
}

// ResolveAssetPath safely resolves a plugin static asset URL relative path to a local file.
func (m *Manager) ResolveAssetPath(id, relPath string) (string, error) {
	id = strings.ToLower(strings.TrimSpace(id))
	m.mu.RLock()
	lp, ok := m.loaded[id]
	m.mu.RUnlock()
	if !ok || lp.Dir == "" || lp.Err != "" {
		return "", fmt.Errorf("plugin %q not found", id)
	}
	if lp.Manifest.Kind != "extension" {
		return resolveAssetFile(lp.Dir, relPath, true)
	}
	icon, err := sanitizeAssetRelPath(lp.Manifest.Icon)
	if err != nil {
		return "", os.ErrNotExist
	}
	// pluginAssetURL omits the assets/ prefix. Always resolve the declared file.
	clean, err := sanitizeAssetRelPath(relPath)
	if err != nil || (clean != icon && clean != strings.TrimPrefix(icon, "assets/")) {
		return "", os.ErrNotExist
	}
	return resolveAssetFile(lp.Dir, icon, false)
}

var viewAssetTypes = map[string]string{
	".js": "text/javascript; charset=utf-8", ".mjs": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8",
	".json": "application/json; charset=utf-8", ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg",
	".gif": "image/gif", ".webp": "image/webp", ".svg": "image/svg+xml", ".ico": "image/x-icon",
	".woff": "font/woff", ".woff2": "font/woff2", ".ttf": "font/ttf", ".otf": "font/otf",
}

func inViewScope(rel, entry string) bool {
	prefix := ""
	if dir := path.Dir(entry); dir != "." {
		prefix = dir + "/"
	}
	rest, ok := strings.CutPrefix(rel, prefix)
	return strings.HasPrefix(rel, "assets/") || ok && (!strings.Contains(rest, "/") || strings.HasPrefix(rest, "assets/"))
}

func (m *Manager) OpenView(id, rel string) (*os.File, string, bool, error) {
	m.mu.RLock()
	lp := m.loaded[id]
	m.mu.RUnlock()
	if !validViewPath(rel) || lp == nil || !lp.Enabled || lp.Err != "" || lp.Manifest.Kind != "extension" {
		return nil, "", false, os.ErrNotExist
	}
	html, inStatic := false, false
	for _, s := range lp.Manifest.UiSlots {
		html = html || rel == s.Entry
		inStatic = inStatic || inViewScope(rel, s.Entry)
	}
	for _, p := range lp.Manifest.ContentProviders {
		html = html || rel == p.Entry
		inStatic = inStatic || inViewScope(rel, p.Entry)
	}
	contentType, staticOK := viewAssetTypes[strings.ToLower(path.Ext(rel))]
	if html {
		contentType = "text/html; charset=utf-8"
	} else if !staticOK || !inStatic || strings.Contains("|"+ManifestFileName+"|"+CollectionFileName+"|"+RegistryFileName+"|package.json|package-lock.json|", "|"+strings.ToLower(path.Base(rel))+"|") {
		return nil, "", false, os.ErrNotExist
	}
	root, err := os.OpenRoot(lp.Dir)
	if err != nil {
		return nil, "", false, err
	}
	defer root.Close()
	for p := rel; p != "."; p = path.Dir(p) {
		part, err := root.Lstat(filepath.FromSlash(p))
		if err != nil {
			return nil, "", false, err
		}
		if part.Mode()&(os.ModeSymlink|os.ModeIrregular) != 0 || (p == rel && !part.Mode().IsRegular()) || (p != rel && !part.IsDir()) {
			return nil, "", false, os.ErrNotExist
		}
	}
	f, err := root.Open(filepath.FromSlash(rel))
	return f, contentType, html, err
}

func (lp *loadedPlugin) toInfo() PluginInfo {
	mf := lp.Manifest
	name := mf.Name
	if name == "" {
		name = lp.ID
	}
	ver := mf.Version
	if ver == "" {
		ver = lp.Entry.InstalledVersion
	}
	status := "active"
	if lp.Err != "" {
		status = "error"
	} else if !lp.Enabled {
		status = "disabled"
	}
	var caps []string
	if mf.ID != "" && mf.Kind != "extension" {
		caps = append(caps, "CLI 运行 ("+strings.ToUpper(firstNonEmpty(mf.Runtime.Protocol, "acp"))+")")
		if mf.Library != nil {
			caps = append(caps, "资源库写回")
		}
		if mf.Accounts != nil {
			if mf.Accounts.AcceptsAPIProviders {
				caps = append(caps, "API 服务商同步")
			} else {
				caps = append(caps, "多账号隔离")
			}
		}
		if mf.CLIUpdate != nil {
			caps = append(caps, "版本升级")
		}
		if mf.CatCafe != nil {
			caps = append(caps, "猫咖主题")
		}
	}
	var hookActions []string
	hasHook := mf.Hook != nil && len(mf.Hook.resolveCommand("")) > 0
	if hasHook {
		hookActions = append([]string(nil), mf.Hook.Actions...)
	}
	info := PluginInfo{
		ID:           lp.ID,
		Name:         name,
		Version:      ver,
		Description:  mf.Description,
		Author:       mf.Author,
		Homepage:     mf.Homepage,
		Kind:         firstNonEmpty(mf.Kind, "cli-harness"),
		Color:        mf.Color,
		IconURL:      lp.iconURL(),
		AvatarURL:    lp.avatarURL(),
		Enabled:      lp.Enabled,
		Status:       status,
		Error:        lp.Err,
		SourceType:   firstNonEmpty(lp.Entry.SourceType, "manual"),
		Source:       lp.Entry.Source,
		Subpath:      lp.Entry.Subpath,
		Ref:          lp.Entry.Ref,
		Commit:       shortCommit(lp.Entry.Commit),
		InstalledAt:  lp.Entry.InstalledAt,
		UpdatedAt:    lp.Entry.UpdatedAt,
		Dir:          lp.Dir,
		HasHook:      hasHook,
		HookActions:  hookActions,
		Capabilities: caps,
	}
	if status == "active" && mf.Kind == "extension" {
		info.UiSlots, info.ContentProviders = mf.UiSlots, mf.ContentProviders
	}
	return info
}

func (m *Manager) readRegistryLocked() RegistryFile {
	reg := RegistryFile{
		Version: 1,
		Plugins: map[string]RegistryEntry{},
	}
	p := filepath.Join(m.dir, RegistryFileName)
	raw, err := os.ReadFile(p)
	if err != nil {
		return reg
	}
	if json.Unmarshal(raw, &reg) != nil || reg.Plugins == nil {
		return RegistryFile{Version: 1, Plugins: map[string]RegistryEntry{}}
	}
	if reg.Version == 0 {
		reg.Version = 1
	}
	return reg
}

func (m *Manager) writeRegistryLocked(reg RegistryFile) error {
	if err := os.MkdirAll(m.dir, 0o755); err != nil {
		return err
	}
	if reg.Version == 0 {
		reg.Version = 1
	}
	raw, err := json.MarshalIndent(reg, "", "  ")
	if err != nil {
		return err
	}
	raw = append(raw, '\n')
	p := filepath.Join(m.dir, RegistryFileName)
	tmp := p + ".tmp"
	if err := os.WriteFile(tmp, raw, 0o644); err != nil {
		return err
	}
	return os.Rename(tmp, p)
}
