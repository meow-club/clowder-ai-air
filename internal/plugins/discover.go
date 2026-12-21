package plugins

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/netproxy"
	"github.com/meow-club/clowder-ai-air/internal/procutil"
)

const (
	// DiscoverTopic is the GitHub repository topic convention for zero-PR plugin discovery.
	DiscoverTopic       = "clowder-plugin"
	OfficialPluginsRepo = "meow-club/clowder-ai-air-plugin"
	discoverCacheFile   = "discover-cache.json"
	discoverTTL         = 10 * time.Minute
	discoverRawFresh    = 10 * time.Minute
	discoverCatalogAge  = 48 * time.Hour
)

// Overridable endpoints for unit tests.
var (
	discoverCatalogURLs = []string{
		"https://raw.githubusercontent.com/meow-club/clowder-ai-air-plugin/dist/discover.json",
		"https://cdn.jsdelivr.net/gh/meow-club/clowder-ai-air-plugin@dist/discover.json",
	}
	discoverGitHubAPI = "https://api.github.com"
	discoverGitHubRaw = "https://raw.githubusercontent.com"
)

// DiscoveredPlugin represents one validated CLI plugin discovered from GitHub (via pre-built catalog or live topic search).
type DiscoveredPlugin struct {
	ID               string   `json:"id"`
	Name             string   `json:"name"`
	Version          string   `json:"version"`
	Description      string   `json:"description,omitempty"`
	Author           string   `json:"author,omitempty"`
	Kind             string   `json:"kind"`
	Color            string   `json:"color,omitempty"`
	IconURL          string   `json:"iconUrl,omitempty"`
	Repo             string   `json:"repo"` // owner/repo
	RepoURL          string   `json:"repoUrl"`
	Source           string   `json:"source"` // canonical https://github.com/<owner>/<repo>.git
	Subpath          string   `json:"subpath,omitempty"`
	DefaultBranch    string   `json:"defaultBranch,omitempty"`
	Owner            string   `json:"owner,omitempty"`
	OwnerAvatar      string   `json:"ownerAvatar,omitempty"`
	Stars            int      `json:"stars"`
	License          string   `json:"license,omitempty"`
	PushedAt         string   `json:"pushedAt,omitempty"`
	Official         bool     `json:"official,omitempty"`
	SourceID         string   `json:"sourceId,omitempty"`
	SourceName       string   `json:"sourceName,omitempty"`
	SourceBadge      string   `json:"sourceBadge,omitempty"`
	HasHook          bool     `json:"hasHook,omitempty"`
	HookActions      []string `json:"hookActions,omitempty"`
	Capabilities     []string `json:"capabilities,omitempty"`
	Installed        bool     `json:"installed,omitempty"`
	InstalledVersion string   `json:"installedVersion,omitempty"`
}

// DiscoverSourceStatus reports per-source discovery counts and non-fatal errors.
type DiscoverSourceStatus struct {
	ID       string `json:"id"`
	Name     string `json:"name"`
	Badge    string `json:"badge,omitempty"`
	Count    int    `json:"count"`
	Error    string `json:"error,omitempty"`
	Official bool   `json:"official,omitempty"`
}

// DiscoverResponse is returned by GET /api/v1/plugins/discover and `clowder plugin discover`.
type DiscoverResponse struct {
	Topic     string                 `json:"topic"`
	Source    string                 `json:"source"` // "catalog" | "github" | "cache" | "merged"
	UpdatedAt string                 `json:"updatedAt,omitempty"`
	Stale     bool                   `json:"stale,omitempty"`
	Error     string                 `json:"error,omitempty"`
	Sources   []DiscoverSourceStatus `json:"sources,omitempty"`
	Plugins   []DiscoveredPlugin     `json:"plugins"`
}

// DiscoverOptions controls how Discover fetches the plugin catalog.
type DiscoverOptions struct {
	Refresh bool // bypass 10-minute TTL cache
	Direct  bool // skip pre-aggregated catalog and query GitHub Search API directly
}

type discoverCatalogDoc struct {
	Version   int                `json:"version"`
	Topic     string             `json:"topic,omitempty"`
	Generated string             `json:"generated"`
	RepoCount int                `json:"repoCount,omitempty"`
	Plugins   []DiscoveredPlugin `json:"plugins"`
}

type discoverDiskCache struct {
	Source             string                 `json:"source"`
	UpdatedAt          string                 `json:"updatedAt"`
	SourcesFingerprint string                 `json:"sourcesFingerprint,omitempty"`
	Sources            []DiscoverSourceStatus `json:"sources,omitempty"`
	Plugins            []DiscoveredPlugin     `json:"plugins"`
}

type discoverRepoMemo struct {
	plugins []DiscoveredPlugin
	soon    bool // fetched within discoverRawFresh after repo push (may see stale raw CDN 404)
}

type discoverState struct {
	mu          sync.Mutex
	cached      *discoverDiskCache
	cachedAt    time.Time
	refreshDone chan struct{}
	repoMemo    map[string]discoverRepoMemo
}

// Discover returns plugins from all active discovery sources (plugin-contributed sources + GitHub).
// Strategy:
//  1. Return fresh (<10m) in-memory or disk cache immediately unless Refresh/Direct is set.
//  2. If an expired cache matching current discovery sources exists, return it immediately
//     with Stale=true and trigger a single-flight background refresh (stale-while-revalidate).
//  3. Query GitHub (pre-aggregated discover.json with jsDelivr fallback, then live GitHub Search API)
//     concurrently with any active host-extension plugin sources.
//  4. Merge results by source priority (higher priority wins on duplicate plugin ID).
//  5. If all sources fail, honestly return stale disk cache alongside the error.
func (m *Manager) Discover(ctx context.Context, opts DiscoverOptions) DiscoverResponse {
	st := m.ensureDiscoverState()
	now := time.Now().UTC()
	customSources := m.ActivePluginSources()
	fp := pluginSourcesFingerprint(customSources)

	// 1. Fast path: fresh cache, or stale-while-revalidate on expired cache.
	if !opts.Refresh && !opts.Direct {
		if resp, ok := m.tryCachedDiscover(st, now, fp); ok {
			if resp.Stale {
				m.triggerBackgroundDiscoverRefresh(st)
			}
			return resp
		}
	}

	// Coalesce concurrent refreshes onto a single in-flight fetch (singleflight).
	if !opts.Direct {
		st.mu.Lock()
		inFlight := st.refreshDone
		if inFlight == nil {
			inFlight = make(chan struct{})
			st.refreshDone = inFlight
			st.mu.Unlock()
			defer func() {
				st.mu.Lock()
				if st.refreshDone == inFlight {
					st.refreshDone = nil
				}
				close(inFlight)
				st.mu.Unlock()
			}()
		} else {
			st.mu.Unlock()
			select {
			case <-inFlight:
				if resp, ok := m.tryCachedDiscover(st, time.Now().UTC(), fp); ok && !resp.Stale {
					return resp
				}
			case <-ctx.Done():
				if resp, ok := m.tryCachedDiscover(st, time.Now().UTC(), fp); ok {
					return resp
				}
			}
		}
	}

	if len(customSources) == 0 {
		return m.discoverGitHubOnly(ctx, st, now, opts, fp)
	}
	return m.discoverMerged(ctx, st, now, opts, customSources, fp)
}

// WarmDiscoverCache preloads the plugin discovery cache in the background shortly after startup
// when no fresh cache is available, so opening the Discover tab feels instant.
func (m *Manager) WarmDiscoverCache(ctx context.Context) {
	if ctx == nil {
		ctx = context.Background()
	}
	go func() {
		timer := time.NewTimer(1500 * time.Millisecond)
		defer timer.Stop()
		select {
		case <-ctx.Done():
			return
		case <-timer.C:
		}
		st := m.ensureDiscoverState()
		fp := pluginSourcesFingerprint(m.ActivePluginSources())
		if resp, ok := m.tryCachedDiscover(st, time.Now().UTC(), fp); ok && !resp.Stale {
			return
		}
		wctx, cancel := context.WithTimeout(ctx, 35*time.Second)
		defer cancel()
		m.Discover(wctx, DiscoverOptions{Refresh: true})
	}()
}

func (m *Manager) triggerBackgroundDiscoverRefresh(st *discoverState) {
	st.mu.Lock()
	already := st.refreshDone != nil
	st.mu.Unlock()
	if already {
		return
	}
	go func() {
		ctx, cancel := context.WithTimeout(context.Background(), 35*time.Second)
		defer cancel()
		m.Discover(ctx, DiscoverOptions{Refresh: true})
	}()
}

func pluginSourcesFingerprint(sources []ActivePluginSource) string {
	if len(sources) == 0 {
		return "github-only"
	}
	parts := make([]string, 0, len(sources))
	for _, s := range sources {
		parts = append(parts, fmt.Sprintf("%s:%s:%s:%s:%d",
			s.PluginID, s.Spec.ID, s.Spec.Repo, s.Spec.Source, s.Spec.Priority))
	}
	sort.Strings(parts)
	return strings.Join(parts, "|")
}

func (m *Manager) discoverGitHubOnly(ctx context.Context, st *discoverState, now time.Time, opts DiscoverOptions, fp string) DiscoverResponse {
	list, src, upd, errMsg := m.fetchGitHubPlugins(ctx, st, now, opts)
	if errMsg == "" {
		statuses := []DiscoverSourceStatus{{ID: "github", Name: "GitHub", Count: len(list)}}
		return m.storeAndBuildDiscoverResponse(st, now, src, upd, fp, list, statuses, "")
	}
	if disk, _, ok := m.readDiscoverCache(); ok && len(disk.Plugins) > 0 {
		return DiscoverResponse{
			Topic: DiscoverTopic, Source: "cache", UpdatedAt: disk.UpdatedAt,
			Stale: true, Error: errMsg, Sources: disk.Sources, Plugins: m.annotateInstalled(disk.Plugins),
		}
	}
	return DiscoverResponse{
		Topic: DiscoverTopic, Source: "github", Error: errMsg,
		Sources: []DiscoverSourceStatus{{ID: "github", Name: "GitHub", Error: errMsg}},
		Plugins: []DiscoveredPlugin{},
	}
}

func (m *Manager) fetchGitHubPlugins(ctx context.Context, st *discoverState, now time.Time, opts DiscoverOptions) (list []DiscoveredPlugin, src, upd, errMsg string) {
	client := netproxy.NewHTTPClient(25 * time.Second)
	var catalogErr error
	if !opts.Direct && !strings.EqualFold(strings.TrimSpace(os.Getenv("CLOWDER_PLUGIN_CATALOG")), "off") {
		items, genAt, err := fetchDiscoverCatalog(ctx, client, now)
		if err == nil {
			return items, "catalog", firstNonEmpty(genAt, now.Format(time.RFC3339)), ""
		}
		catalogErr = err
	}
	items, ghErr := fetchDiscoverFromGitHub(ctx, client, st, now)
	if ghErr == nil {
		return items, "github", now.Format(time.RFC3339), ""
	}
	if catalogErr != nil {
		return nil, "github", "", fmt.Sprintf("预聚合索引与 GitHub 直连均失败: %v", ghErr)
	}
	return nil, "github", "", ghErr.Error()
}

type discoverSourceResult struct {
	status   DiscoverSourceStatus
	priority int
	plugins  []DiscoveredPlugin
	ok       bool
}

func (m *Manager) discoverMerged(ctx context.Context, st *discoverState, now time.Time, opts DiscoverOptions, customSources []ActivePluginSource, fp string) DiscoverResponse {
	results := make([]discoverSourceResult, len(customSources)+1)
	var wg sync.WaitGroup
	for i, cs := range customSources {
		idx, src := i, cs
		wg.Add(1)
		go func() {
			defer wg.Done()
			items, err := src.Discover(ctx, opts)
			res := discoverSourceResult{
				priority: src.Spec.Priority,
				status: DiscoverSourceStatus{
					ID:       src.Spec.ID,
					Name:     src.Spec.Name,
					Badge:    firstNonEmpty(src.Spec.Badge, src.Spec.Name),
					Official: src.Spec.Official,
				},
			}
			if err != nil {
				res.status.Error = err.Error()
			} else {
				res.ok = true
				res.plugins = items
				res.status.Count = len(items)
			}
			results[idx] = res
		}()
	}
	wg.Add(1)
	go func() {
		defer wg.Done()
		items, _, _, errMsg := m.fetchGitHubPlugins(ctx, st, now, opts)
		res := discoverSourceResult{
			priority: 0,
			status:   DiscoverSourceStatus{ID: "github", Name: "GitHub"},
		}
		if errMsg != "" {
			res.status.Error = errMsg
		} else {
			res.ok = true
			res.plugins = items
			res.status.Count = len(items)
		}
		results[len(customSources)] = res
	}()
	wg.Wait()

	sort.SliceStable(results, func(i, j int) bool {
		return results[i].priority > results[j].priority
	})

	var (
		merged   []DiscoveredPlugin
		statuses = make([]DiscoverSourceStatus, 0, len(results))
		seen     = map[string]bool{}
		anyOK    bool
		errParts []string
	)
	for _, r := range results {
		statuses = append(statuses, r.status)
		if r.ok {
			anyOK = true
			for _, it := range r.plugins {
				if seen[it.ID] {
					continue
				}
				seen[it.ID] = true
				merged = append(merged, it)
			}
		} else if r.status.Error != "" {
			errParts = append(errParts, fmt.Sprintf("%s: %s", r.status.Name, r.status.Error))
		}
	}
	if !anyOK {
		combined := strings.Join(errParts, "; ")
		if disk, _, ok := m.readDiscoverCache(); ok && len(disk.Plugins) > 0 {
			return DiscoverResponse{
				Topic: DiscoverTopic, Source: "cache", UpdatedAt: disk.UpdatedAt,
				Stale: true, Error: combined, Sources: statuses, Plugins: m.annotateInstalled(disk.Plugins),
			}
		}
		return DiscoverResponse{
			Topic: DiscoverTopic, Source: "merged", Error: combined,
			Sources: statuses, Plugins: []DiscoveredPlugin{},
		}
	}

	sortDiscoveredPlugins(merged)
	partialErr := ""
	if len(errParts) > 0 {
		partialErr = "部分插件源暂不可达（其余来源已正常加载）：" + strings.Join(errParts, "；")
	}
	return m.storeAndBuildDiscoverResponse(st, now, "merged", now.Format(time.RFC3339), fp, merged, statuses, partialErr)
}

func (m *Manager) invalidateDiscoverCacheIfSourcesChanged() {
	m.mu.Lock()
	st := m.discover
	m.mu.Unlock()
	if st == nil {
		return
	}
	fp := pluginSourcesFingerprint(m.ActivePluginSources())
	st.mu.Lock()
	if st.cached != nil && st.cached.SourcesFingerprint != "" && st.cached.SourcesFingerprint != fp {
		st.cached = nil
		st.cachedAt = time.Time{}
	}
	st.mu.Unlock()
}

func cacheMatchesFingerprint(cached *discoverDiskCache, fp string) bool {
	if cached == nil {
		return false
	}
	// Legacy caches written before SourcesFingerprint was added are treated as stale when custom sources exist.
	if cached.SourcesFingerprint == "" {
		return fp == "github-only"
	}
	return cached.SourcesFingerprint == fp
}

func (m *Manager) tryCachedDiscover(st *discoverState, now time.Time, fp string) (DiscoverResponse, bool) {
	st.mu.Lock()
	if cacheMatchesFingerprint(st.cached, fp) && len(st.cached.Plugins) > 0 {
		cp := cloneDiscoverSlice(st.cached.Plugins)
		src, upd, sources := st.cached.Source, st.cached.UpdatedAt, append([]DiscoverSourceStatus(nil), st.cached.Sources...)
		stale := now.Sub(st.cachedAt) >= discoverTTL
		st.mu.Unlock()
		return DiscoverResponse{Topic: DiscoverTopic, Source: src, UpdatedAt: upd, Stale: stale, Sources: sources, Plugins: m.annotateInstalled(cp)}, true
	}
	st.mu.Unlock()

	if disk, modTime, ok := m.readDiscoverCache(); ok && cacheMatchesFingerprint(&disk, fp) && len(disk.Plugins) > 0 {
		st.mu.Lock()
		st.cached = &disk
		st.cachedAt = modTime
		st.mu.Unlock()
		stale := now.Sub(modTime) >= discoverTTL
		return DiscoverResponse{Topic: DiscoverTopic, Source: "cache", UpdatedAt: disk.UpdatedAt, Stale: stale, Sources: disk.Sources, Plugins: m.annotateInstalled(disk.Plugins)}, true
	}
	return DiscoverResponse{}, false
}

func (m *Manager) storeAndBuildDiscoverResponse(st *discoverState, now time.Time, source, upd, fp string, list []DiscoveredPlugin, statuses []DiscoverSourceStatus, errMsg string) DiscoverResponse {
	cacheDoc := discoverDiskCache{Source: source, UpdatedAt: upd, SourcesFingerprint: fp, Sources: statuses, Plugins: list}
	st.mu.Lock()
	st.cached = &cacheDoc
	st.cachedAt = now
	st.mu.Unlock()
	m.writeDiscoverCache(cacheDoc)
	return DiscoverResponse{
		Topic: DiscoverTopic, Source: source, UpdatedAt: upd, Error: errMsg,
		Sources: statuses, Plugins: m.annotateInstalled(cloneDiscoverSlice(list)),
	}
}

func (m *Manager) ensureDiscoverState() *discoverState {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.discover == nil {
		m.discover = &discoverState{repoMemo: map[string]discoverRepoMemo{}}
	}
	return m.discover
}

func (m *Manager) annotateInstalled(items []DiscoveredPlugin) []DiscoveredPlugin {
	installed := map[string]PluginInfo{}
	for _, info := range m.List() {
		installed[info.ID] = info
	}
	out := make([]DiscoveredPlugin, len(items))
	for i, it := range items {
		if cur, ok := installed[it.ID]; ok {
			it.Installed = true
			it.InstalledVersion = cur.Version
			if it.IconURL == "" && cur.IconURL != "" {
				it.IconURL = cur.IconURL
			}
		} else {
			it.Installed = false
			it.InstalledVersion = ""
		}
		out[i] = it
	}
	return out
}

func (m *Manager) discoverCachePath() string {
	return filepath.Join(m.dir, discoverCacheFile)
}

func (m *Manager) readDiscoverCache() (discoverDiskCache, time.Time, bool) {
	p := m.discoverCachePath()
	fi, err := os.Stat(p)
	if err != nil {
		return discoverDiskCache{}, time.Time{}, false
	}
	raw, err := os.ReadFile(p)
	if err != nil {
		return discoverDiskCache{}, time.Time{}, false
	}
	var doc discoverDiskCache
	if json.Unmarshal(raw, &doc) != nil {
		return discoverDiskCache{}, time.Time{}, false
	}
	return doc, fi.ModTime().UTC(), true
}

func (m *Manager) writeDiscoverCache(doc discoverDiskCache) {
	if m.dir == "" {
		return
	}
	_ = os.MkdirAll(m.dir, 0o755)
	b, err := json.MarshalIndent(doc, "", "  ")
	if err != nil {
		return
	}
	b = append(b, '\n')
	_ = procutil.WriteFileAtomic(m.discoverCachePath(), b, 0o644)
}
