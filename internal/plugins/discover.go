package plugins

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"path"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/netproxy"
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
	HasHook          bool     `json:"hasHook,omitempty"`
	HookActions      []string `json:"hookActions,omitempty"`
	Capabilities     []string `json:"capabilities,omitempty"`
	Installed        bool     `json:"installed,omitempty"`
	InstalledVersion string   `json:"installedVersion,omitempty"`
}

// DiscoverResponse is returned by GET /api/v1/plugins/discover and `clowder plugin discover`.
type DiscoverResponse struct {
	Topic     string             `json:"topic"`
	Source    string             `json:"source"` // "catalog" | "github" | "cache"
	UpdatedAt string             `json:"updatedAt,omitempty"`
	Stale     bool               `json:"stale,omitempty"`
	Error     string             `json:"error,omitempty"`
	Plugins   []DiscoveredPlugin `json:"plugins"`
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
	Source    string             `json:"source"`
	UpdatedAt string             `json:"updatedAt"`
	Plugins   []DiscoveredPlugin `json:"plugins"`
}

type discoverRepoMemo struct {
	plugins []DiscoveredPlugin
	soon    bool // fetched within discoverRawFresh after repo push (may see stale raw CDN 404)
}

type discoverState struct {
	mu       sync.Mutex
	cached   *discoverDiskCache
	cachedAt time.Time
	repoMemo map[string]discoverRepoMemo
}

// Discover returns community & official plugins tagged with `topic:clowder-plugin`.
// Strategy (inspired by Magpie):
//  1. Return fresh (<10m) in-memory or disk cache immediately unless Refresh is set.
//  2. Fetch pre-aggregated `discover.json` (with jsDelivr mirror fallback), strictly validating
//     every entry so the catalog can never redirect installs away from the actual GitHub repo.
//  3. Fall back to live GitHub Search API (`topic:clowder-plugin archived:false fork:false`) +
//     concurrent raw manifest validation (`clowder-plugin.json` / `clowder-plugins.json`).
//  4. If all network attempts fail, honestly return stale disk cache alongside the error.
func (m *Manager) Discover(ctx context.Context, opts DiscoverOptions) DiscoverResponse {
	st := m.ensureDiscoverState()
	now := time.Now().UTC()

	// 1. Fast path: fresh cache.
	if !opts.Refresh && !opts.Direct {
		if resp, ok := m.tryFreshDiscoverCache(st, now); ok {
			return resp
		}
	}

	client := netproxy.NewHTTPClient(25 * time.Second)

	// 2. Try pre-aggregated catalog first (unless Direct or CLOWDER_PLUGIN_CATALOG=off).
	var catalogErr error
	if !opts.Direct && !strings.EqualFold(strings.TrimSpace(os.Getenv("CLOWDER_PLUGIN_CATALOG")), "off") {
		list, genAt, err := fetchDiscoverCatalog(ctx, client, now)
		if err == nil {
			upd := firstNonEmpty(genAt, now.Format(time.RFC3339))
			return m.storeAndBuildDiscoverResponse(st, now, "catalog", upd, list)
		}
		catalogErr = err
	}

	// 3. Fallback: direct GitHub Search API + raw manifest inspection.
	list, ghErr := fetchDiscoverFromGitHub(ctx, client, st, now)
	if ghErr == nil {
		return m.storeAndBuildDiscoverResponse(st, now, "github", now.Format(time.RFC3339), list)
	}

	// 4. Both failed: return stale disk/memory cache honestly with error message.
	combinedErr := ghErr.Error()
	if catalogErr != nil {
		combinedErr = fmt.Sprintf("预聚合索引与 GitHub 直连均失败: %v", ghErr)
	}
	if disk, _, ok := m.readDiscoverCache(); ok && len(disk.Plugins) > 0 {
		return DiscoverResponse{
			Topic: DiscoverTopic, Source: "cache", UpdatedAt: disk.UpdatedAt,
			Stale: true, Error: combinedErr, Plugins: m.annotateInstalled(disk.Plugins),
		}
	}
	return DiscoverResponse{Topic: DiscoverTopic, Source: "github", Error: combinedErr, Plugins: []DiscoveredPlugin{}}
}

func (m *Manager) tryFreshDiscoverCache(st *discoverState, now time.Time) (DiscoverResponse, bool) {
	st.mu.Lock()
	if st.cached != nil && now.Sub(st.cachedAt) < discoverTTL {
		cp := cloneDiscoverSlice(st.cached.Plugins)
		src, upd := st.cached.Source, st.cached.UpdatedAt
		st.mu.Unlock()
		return DiscoverResponse{Topic: DiscoverTopic, Source: src, UpdatedAt: upd, Plugins: m.annotateInstalled(cp)}, true
	}
	st.mu.Unlock()

	if disk, modTime, ok := m.readDiscoverCache(); ok && now.Sub(modTime) < discoverTTL {
		st.mu.Lock()
		st.cached = &disk
		st.cachedAt = modTime
		st.mu.Unlock()
		return DiscoverResponse{Topic: DiscoverTopic, Source: "cache", UpdatedAt: disk.UpdatedAt, Plugins: m.annotateInstalled(disk.Plugins)}, true
	}
	return DiscoverResponse{}, false
}

func (m *Manager) storeAndBuildDiscoverResponse(st *discoverState, now time.Time, source, upd string, list []DiscoveredPlugin) DiscoverResponse {
	cacheDoc := discoverDiskCache{Source: source, UpdatedAt: upd, Plugins: list}
	st.mu.Lock()
	st.cached = &cacheDoc
	st.cachedAt = now
	st.mu.Unlock()
	m.writeDiscoverCache(cacheDoc)
	return DiscoverResponse{
		Topic: DiscoverTopic, Source: source, UpdatedAt: upd,
		Plugins: m.annotateInstalled(cloneDiscoverSlice(list)),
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
	p := m.discoverCachePath()
	tmp := p + ".tmp"
	if os.WriteFile(tmp, b, 0o644) == nil {
		_ = os.Rename(tmp, p)
	}
}

func fetchDiscoverCatalog(ctx context.Context, client *http.Client, now time.Time) ([]DiscoveredPlugin, string, error) {
	urls := append([]string(nil), discoverCatalogURLs...)
	if envURL := strings.TrimSpace(os.Getenv("CLOWDER_PLUGIN_CATALOG")); envURL != "" && !strings.EqualFold(envURL, "off") {
		urls = append([]string{envURL}, urls...)
	}
	var lastErr error
	for _, u := range urls {
		tctx, cancel := context.WithTimeout(ctx, 10*time.Second)
		body, err := httpGetJSONBytes(tctx, client, u, false)
		cancel()
		if err != nil {
			lastErr = err
			continue
		}
		list, gen, err := parseDiscoverCatalog(body, now)
		if err == nil {
			return list, gen, nil
		}
		lastErr = err
	}
	if lastErr == nil {
		lastErr = errors.New("no catalog url configured")
	}
	return nil, "", lastErr
}

// parseDiscoverCatalog validates a pre-aggregated discover.json payload and enforces
// security invariants: every entry's install source MUST match its GitHub repository.
func parseDiscoverCatalog(raw []byte, now time.Time) ([]DiscoveredPlugin, string, error) {
	var doc discoverCatalogDoc
	if err := json.Unmarshal(raw, &doc); err != nil {
		return nil, "", err
	}
	if doc.Version != 1 {
		return nil, "", fmt.Errorf("unsupported discover catalog version %d", doc.Version)
	}
	genTime, err := time.Parse(time.RFC3339, strings.TrimSpace(doc.Generated))
	if err != nil {
		return nil, "", fmt.Errorf("invalid catalog generated timestamp: %w", err)
	}
	if now.Sub(genTime) > discoverCatalogAge {
		return nil, "", fmt.Errorf("catalog stale (%s)", doc.Generated)
	}
	builtins := builtinIDSet()
	out := make([]DiscoveredPlugin, 0, len(doc.Plugins))
	for _, it := range doc.Plugins {
		clean, ok := sanitizeDiscoveredEntry(it, builtins)
		if !ok {
			continue
		}
		out = append(out, clean)
	}
	sortDiscoveredPlugins(out)
	return out, doc.Generated, nil
}

func sanitizeDiscoveredEntry(it DiscoveredPlugin, builtins map[string]bool) (DiscoveredPlugin, bool) {
	id := strings.ToLower(strings.TrimSpace(it.ID))
	if !validPluginIDRe.MatchString(id) || builtins[id] {
		return DiscoveredPlugin{}, false
	}
	repo := strings.TrimSpace(it.Repo)
	parts := strings.Split(repo, "/")
	if len(parts) != 2 || parts[0] == "" || parts[1] == "" || strings.ContainsAny(repo, " \t\r\n?#\\") || strings.Contains(repo, "..") {
		return DiscoveredPlugin{}, false
	}
	sub := strings.TrimSpace(strings.ReplaceAll(it.Subpath, `\`, "/"))
	if sub != "" {
		if strings.HasPrefix(sub, "/") || strings.Contains(sub, ":") || strings.Contains(sub, "..") {
			return DiscoveredPlugin{}, false
		}
		sub = strings.TrimPrefix(path.Clean("/"+sub), "/")
		if sub == "." || strings.HasPrefix(sub, "..") {
			return DiscoveredPlugin{}, false
		}
	}
	icon := strings.TrimSpace(it.IconURL)
	if icon != "" && !strings.HasPrefix(strings.ToLower(icon), "https://") {
		icon = ""
	}
	it.ID = id
	it.Name = firstNonEmpty(strings.TrimSpace(it.Name), id)
	it.Version = firstNonEmpty(strings.TrimSpace(it.Version), "0.0.0")
	it.Kind = firstNonEmpty(strings.ToLower(strings.TrimSpace(it.Kind)), "cli-harness")
	it.Repo = repo
	// Security invariant: never trust catalog-supplied arbitrary install URLs.
	it.RepoURL = "https://github.com/" + repo
	it.Source = "https://github.com/" + repo + ".git"
	it.Subpath = sub
	it.IconURL = icon
	it.Official = strings.EqualFold(repo, OfficialPluginsRepo)
	return it, true
}

type discoverGHRepo struct {
	FullName      string `json:"full_name"`
	HTMLURL       string `json:"html_url"`
	Description   string `json:"description"`
	Stars         int    `json:"stargazers_count"`
	DefaultBranch string `json:"default_branch"`
	PushedAt      string `json:"pushed_at"`
	Owner         struct {
		Login     string `json:"login"`
		AvatarURL string `json:"avatar_url"`
	} `json:"owner"`
	License *struct {
		SPDX string `json:"spdx_id"`
	} `json:"license"`
}

func searchGitHubPluginRepos(ctx context.Context, client *http.Client) ([]discoverGHRepo, error) {
	var repos []discoverGHRepo
	seen := map[string]bool{}
	for page := 1; page <= 3; page++ {
		q := url.Values{
			"q": {"topic:" + DiscoverTopic + " archived:false fork:false"}, "sort": {"stars"},
			"order": {"desc"}, "per_page": {"100"}, "page": {strconv.Itoa(page)},
		}
		searchURL := strings.TrimRight(discoverGitHubAPI, "/") + "/search/repositories?" + q.Encode()
		tctx, cancel := context.WithTimeout(ctx, 20*time.Second)
		raw, err := httpGetJSONBytes(tctx, client, searchURL, true)
		cancel()
		if err != nil {
			return nil, err
		}
		var pageDoc struct {
			Total int              `json:"total_count"`
			Items []discoverGHRepo `json:"items"`
		}
		if err := json.Unmarshal(raw, &pageDoc); err != nil {
			return nil, err
		}
		for _, it := range pageDoc.Items {
			k := strings.ToLower(strings.TrimSpace(it.FullName))
			if k == "" || seen[k] {
				continue
			}
			seen[k] = true
			repos = append(repos, it)
		}
		if len(pageDoc.Items) < 100 || len(repos) >= pageDoc.Total {
			break
		}
	}
	return repos, nil
}

func fetchDiscoverFromGitHub(ctx context.Context, client *http.Client, st *discoverState, now time.Time) ([]DiscoveredPlugin, error) {
	repos, err := searchGitHubPluginRepos(ctx, client)
	if err != nil {
		return nil, err
	}
	builtins := builtinIDSet()
	var (
		outMu sync.Mutex
		out   []DiscoveredPlugin
		wg    sync.WaitGroup
		sem   = make(chan struct{}, 8)
	)
	for _, r := range repos {
		repo := r
		wg.Add(1)
		go func() {
			defer wg.Done()
			sem <- struct{}{}
			defer func() { <-sem }()
			found := inspectOrCachedGHRepo(ctx, client, st, repo, builtins, now)
			outMu.Lock()
			out = append(out, found...)
			outMu.Unlock()
		}()
	}
	wg.Wait()
	sortDiscoveredPlugins(out)
	return out, nil
}

func inspectOrCachedGHRepo(ctx context.Context, client *http.Client, st *discoverState, repo discoverGHRepo, builtins map[string]bool, now time.Time) []DiscoveredPlugin {
	memoKey := strings.ToLower(repo.FullName) + "@" + repo.PushedAt
	st.mu.Lock()
	memo, hasMemo := st.repoMemo[memoKey]
	st.mu.Unlock()
	if hasMemo && !memo.soon {
		return memo.plugins
	}
	license := ""
	if repo.License != nil && repo.License.SPDX != "" && repo.License.SPDX != "NOASSERTION" {
		license = repo.License.SPDX
	}
	base := DiscoveredPlugin{
		Repo: repo.FullName, RepoURL: "https://github.com/" + repo.FullName,
		Source: "https://github.com/" + repo.FullName + ".git",
		DefaultBranch: firstNonEmpty(repo.DefaultBranch, "main"),
		Owner: firstNonEmpty(repo.Owner.Login, strings.Split(repo.FullName, "/")[0]),
		OwnerAvatar: repo.Owner.AvatarURL, Stars: repo.Stars, License: license,
		PushedAt: repo.PushedAt, Official: strings.EqualFold(repo.FullName, OfficialPluginsRepo),
	}
	found := inspectGitHubRepoPlugins(ctx, client, base, repo.Description, builtins)
	isSoon := false
	if pushed, err := time.Parse(time.RFC3339, repo.PushedAt); err == nil {
		isSoon = now.Sub(pushed) < discoverRawFresh
	}
	st.mu.Lock()
	st.repoMemo[memoKey] = discoverRepoMemo{plugins: found, soon: isSoon}
	st.mu.Unlock()
	return found
}

func inspectGitHubRepoPlugins(ctx context.Context, client *http.Client, base DiscoveredPlugin, repoDesc string, builtins map[string]bool) []DiscoveredPlugin {
	rawBase := strings.TrimRight(discoverGitHubRaw, "/") + "/" + base.Repo + "/" + url.PathEscape(base.DefaultBranch)

	// 1. Single-plugin repo
	tctx, cancel := context.WithTimeout(ctx, 10*time.Second)
	rootRaw, err := httpGetJSONBytes(tctx, client, rawBase+"/"+ManifestFileName, false)
	cancel()
	if err == nil {
		if dp, ok := buildDiscoveredFromManifest(rootRaw, base, "", repoDesc, builtins); ok {
			return []DiscoveredPlugin{dp}
		}
	}

	// 2. Multi-plugin collection repo (`clowder-plugins.json`)
	tctx2, cancel2 := context.WithTimeout(ctx, 10*time.Second)
	colRaw, err := httpGetJSONBytes(tctx2, client, rawBase+"/"+CollectionFileName, false)
	cancel2()
	if err != nil {
		return nil
	}
	var col CollectionManifest
	if json.Unmarshal(colRaw, &col) != nil || len(col.Plugins) == 0 {
		return nil
	}
	var out []DiscoveredPlugin
	for i, item := range col.Plugins {
		if i >= 50 {
			break
		}
		sub := strings.TrimSpace(strings.ReplaceAll(item.Path, `\`, "/"))
		if sub == "" || strings.HasPrefix(sub, "/") || strings.Contains(sub, "..") {
			continue
		}
		sub = strings.TrimPrefix(path.Clean("/"+sub), "/")
		tctx3, cancel3 := context.WithTimeout(ctx, 10*time.Second)
		mfRaw, err := httpGetJSONBytes(tctx3, client, rawBase+"/"+sub+"/"+ManifestFileName, false)
		cancel3()
		if err != nil {
			continue
		}
		if dp, ok := buildDiscoveredFromManifest(mfRaw, base, sub, item.Description, builtins); ok {
			out = append(out, dp)
		}
	}
	return out
}

func buildDiscoveredFromManifest(raw []byte, base DiscoveredPlugin, subpath, fallbackDesc string, builtins map[string]bool) (DiscoveredPlugin, bool) {
	var mf Manifest
	if json.Unmarshal(raw, &mf) != nil {
		return DiscoveredPlugin{}, false
	}
	if err := mf.Validate(); err != nil {
		return DiscoveredPlugin{}, false
	}
	if builtins[mf.ID] {
		return DiscoveredPlugin{}, false
	}
	iconURL := ""
	if mf.Icon != "" {
		if cleanIcon, err := sanitizeAssetRelPath(mf.Icon); err == nil {
			rel := cleanIcon
			if subpath != "" {
				rel = path.Join(subpath, cleanIcon)
			}
			iconURL = strings.TrimRight(discoverGitHubRaw, "/") + "/" + base.Repo + "/" + url.PathEscape(base.DefaultBranch) + "/" + rel
		}
	}
	hasHook := mf.Hook != nil && len(mf.Hook.resolveCommand("")) > 0
	var hookActions []string
	if hasHook {
		hookActions = append([]string(nil), mf.Hook.Actions...)
	}
	var caps []string
	if mf.Kind == "extension" {
		if len(mf.UiSlots) > 0 {
			caps = append(caps, "ui-slot")
		}
		if len(mf.ContentProviders) > 0 {
			caps = append(caps, "content-provider")
		}
	} else {
		caps = append(caps, "CLI 运行 ("+strings.ToUpper(firstNonEmpty(mf.Runtime.Protocol, "acp"))+")")
	}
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

	dp := base
	dp.ID = mf.ID
	dp.Name = mf.Name
	dp.Version = mf.Version
	dp.Description = firstNonEmpty(mf.Description, strings.TrimSpace(fallbackDesc))
	dp.Author = firstNonEmpty(mf.Author, base.Owner)
	dp.Kind = mf.Kind
	dp.Color = mf.Color
	dp.IconURL = iconURL
	dp.Subpath = subpath
	dp.HasHook = hasHook
	dp.HookActions = hookActions
	dp.Capabilities = caps
	return sanitizeDiscoveredEntry(dp, builtins)
}

func httpGetJSONBytes(ctx context.Context, client *http.Client, rawURL string, attachGitHubAuth bool) ([]byte, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, rawURL, nil)
	if err != nil {
		return nil, err
	}
	req.Header.Set("User-Agent", "clowder-l/2.0")
	if attachGitHubAuth {
		req.Header.Set("Accept", "application/vnd.github+json")
		if tok := firstNonEmpty(os.Getenv("GITHUB_TOKEN"), os.Getenv("GH_TOKEN")); tok != "" {
			req.Header.Set("Authorization", "Bearer "+tok)
		}
	}
	resp, err := client.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("HTTP %d from %s", resp.StatusCode, rawURL)
	}
	return io.ReadAll(io.LimitReader(resp.Body, 8*1024*1024))
}

func sortDiscoveredPlugins(list []DiscoveredPlugin) {
	sort.SliceStable(list, func(i, j int) bool {
		if list[i].Official != list[j].Official {
			return list[i].Official
		}
		if list[i].Stars != list[j].Stars {
			return list[i].Stars > list[j].Stars
		}
		return list[i].ID < list[j].ID
	})
}

func cloneDiscoverSlice(in []DiscoveredPlugin) []DiscoveredPlugin {
	out := make([]DiscoveredPlugin, len(in))
	copy(out, in)
	return out
}
