package plugins

import (
	"archive/tar"
	"archive/zip"
	"compress/gzip"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/netproxy"
	"github.com/meow-club/clowder-ai-air/internal/procutil"
	"github.com/meow-club/clowder-ai-air/internal/runtime"
)

// InstallRequest describes where and how to install one or more plugins.
type InstallRequest struct {
	// Source may be a local directory path, a Git URL (https://, ssh://, git@..., github.com/owner/repo, or owner/repo),
	// or a direct .tar.gz / .tgz / .zip URL.
	Source string `json:"source"`
	// Subpath optionally selects a single plugin subdirectory inside a multi-plugin repository.
	Subpath string `json:"subpath,omitempty"`
	// Ref optionally specifies a git branch, tag, or commit.
	Ref string `json:"ref,omitempty"`
	// Only optionally restricts installation to specific plugin IDs when installing a multi-plugin repository.
	Only []string `json:"only,omitempty"`
}

// InstallResult reports the plugins installed or upgraded by an operation.
type InstallResult struct {
	Installed []PluginInfo `json:"installed"`
	Skipped   []string     `json:"skipped,omitempty"`
}

// UpdateCheckItem reports remote update availability for one installed plugin.
type UpdateCheckItem struct {
	ID              string `json:"id"`
	CurrentVersion  string `json:"currentVersion"`
	CurrentCommit   string `json:"currentCommit,omitempty"`
	LatestVersion   string `json:"latestVersion,omitempty"`
	LatestCommit    string `json:"latestCommit,omitempty"`
	UpdateAvailable bool   `json:"updateAvailable"`
	SourceType      string `json:"sourceType"`
	Source          string `json:"source,omitempty"`
	Error           string `json:"error,omitempty"`
}

type discoveredPlugin struct {
	Manifest Manifest
	Dir      string
	Subpath  string
}

func normalizeSource(raw string) (sourceType string, normalized string) {
	s := strings.TrimSpace(raw)
	if s == "" {
		return "", ""
	}
	// Existing local path takes precedence.
	if expanded := expandOSPath(s); expanded != "" {
		if _, err := os.Stat(expanded); err == nil {
			if abs, err := filepath.Abs(expanded); err == nil {
				return "local", abs
			}
			return "local", expanded
		}
	}
	lower := strings.ToLower(s)
	if strings.HasPrefix(lower, "http://") || strings.HasPrefix(lower, "https://") {
		if strings.HasSuffix(lower, ".tar.gz") || strings.HasSuffix(lower, ".tgz") || strings.HasSuffix(lower, ".zip") {
			return "archive", s
		}
		return "git", s
	}
	if strings.HasPrefix(lower, "git@") || strings.HasPrefix(lower, "ssh://") || strings.HasPrefix(lower, "file://") {
		return "git", s
	}
	if strings.HasPrefix(lower, "github.com/") {
		return "git", "https://" + s
	}
	// Shorthand "owner/repo" (no spaces, single slash, not starting with . or /).
	if !strings.HasPrefix(s, ".") && !strings.HasPrefix(s, "/") && !strings.ContainsAny(s, ` \:`) {
		if parts := strings.Split(s, "/"); len(parts) == 2 && parts[0] != "" && parts[1] != "" {
			return "git", "https://github.com/" + s + ".git"
		}
	}
	return "local", expandOSPath(s)
}

// Install fetches, validates, installs (or updates) one or more plugins, then reloads active registries.
func (m *Manager) Install(ctx context.Context, req InstallRequest) (InstallResult, error) {
	srcType, src := normalizeSource(req.Source)
	if src == "" {
		return InstallResult{}, errors.New("请提供插件源地址（Git 仓库 URL、压缩包 URL 或本地路径）")
	}

	tmpDir, err := os.MkdirTemp("", "clowder-plugin-fetch-*")
	if err != nil {
		return InstallResult{}, err
	}
	defer os.RemoveAll(tmpDir)

	var rootDir string
	var commit string
	switch srcType {
	case "local":
		st, err := os.Stat(src)
		if err != nil {
			return InstallResult{}, fmt.Errorf("本地插件路径不存在: %w", err)
		}
		if !st.IsDir() {
			return InstallResult{}, fmt.Errorf("本地插件路径必须是目录: %s", src)
		}
		rootDir = src
	case "git":
		rootDir = filepath.Join(tmpDir, "repo")
		commit, err = fetchGitSource(ctx, src, strings.TrimSpace(req.Ref), rootDir)
		if err != nil {
			return InstallResult{}, err
		}
	case "archive":
		rootDir = filepath.Join(tmpDir, "extract")
		if err := downloadAndExtractArchive(ctx, src, rootDir); err != nil {
			return InstallResult{}, err
		}
	default:
		return InstallResult{}, fmt.Errorf("不支持的插件来源类型: %s", srcType)
	}

	discovered, err := discoverPluginsInDir(rootDir, strings.TrimSpace(req.Subpath))
	if err != nil {
		return InstallResult{}, err
	}
	if len(discovered) == 0 {
		return InstallResult{}, fmt.Errorf("未在源目录中找到有效的 %s", ManifestFileName)
	}

	onlySet := map[string]bool{}
	for _, id := range req.Only {
		if s := strings.ToLower(strings.TrimSpace(id)); s != "" {
			onlySet[s] = true
		}
	}
	builtins := builtinIDSet()

	m.mu.Lock()
	reg := m.readRegistryLocked()
	var installedIDs []string
	var skipped []string
	now := time.Now().UTC().Format(time.RFC3339)

	for _, dp := range discovered {
		id := dp.Manifest.ID
		if len(onlySet) > 0 && !onlySet[id] {
			continue
		}
		if builtins[id] {
			skipped = append(skipped, fmt.Sprintf("%s（与内置 CLI 同名，已跳过）", id))
			continue
		}
		if err := installPluginDirAtomic(m.dir, id, dp.Dir); err != nil {
			m.mu.Unlock()
			return InstallResult{}, fmt.Errorf("安装插件 %q 失败: %w", id, err)
		}
		prev, existed := reg.Plugins[id]
		installedAt := now
		enabled := true
		if existed {
			if prev.InstalledAt != "" {
				installedAt = prev.InstalledAt
			}
			enabled = prev.Enabled
		}
		reg.Plugins[id] = RegistryEntry{
			ID:               id,
			Enabled:          enabled,
			SourceType:       srcType,
			Source:           src,
			Subpath:          dp.Subpath,
			Ref:              strings.TrimSpace(req.Ref),
			Commit:           commit,
			InstalledVersion: dp.Manifest.Version,
			InstalledAt:      installedAt,
			UpdatedAt:        now,
		}
		installedIDs = append(installedIDs, id)
	}
	if len(installedIDs) == 0 {
		m.mu.Unlock()
		if len(skipped) > 0 {
			return InstallResult{Skipped: skipped}, fmt.Errorf("没有可安装的插件: %s", strings.Join(skipped, "; "))
		}
		return InstallResult{}, errors.New("未匹配到任何可安装的插件")
	}
	if err := m.writeRegistryLocked(reg); err != nil {
		m.mu.Unlock()
		return InstallResult{}, err
	}
	m.mu.Unlock()

	m.Reload()

	all := m.List()
	byID := make(map[string]PluginInfo, len(all))
	for _, info := range all {
		byID[info.ID] = info
	}
	out := make([]PluginInfo, 0, len(installedIDs))
	for _, id := range installedIDs {
		if info, ok := byID[id]; ok {
			out = append(out, info)
		}
	}
	return InstallResult{Installed: out, Skipped: skipped}, nil
}

// CheckUpdates checks remote git/local sources for newer commits or versions without mutating installed files.
func (m *Manager) CheckUpdates(ctx context.Context) []UpdateCheckItem {
	m.mu.Lock()
	reg := m.readRegistryLocked()
	entries := make([]RegistryEntry, 0, len(reg.Plugins))
	for _, e := range reg.Plugins {
		entries = append(entries, e)
	}
	m.mu.Unlock()

	sort.Slice(entries, func(i, j int) bool { return entries[i].ID < entries[j].ID })

	// Cache ls-remote per (source, ref) so multi-plugin repos only hit git once.
	type remoteKey struct{ src, ref string }
	remoteCache := map[remoteKey]struct {
		commit string
		err    error
	}{}

	out := make([]UpdateCheckItem, 0, len(entries))
	for _, e := range entries {
		item := UpdateCheckItem{
			ID:             e.ID,
			CurrentVersion: e.InstalledVersion,
			CurrentCommit:  shortCommit(e.Commit),
			SourceType:     e.SourceType,
			Source:         e.Source,
		}
		switch e.SourceType {
		case "git":
			k := remoteKey{src: e.Source, ref: e.Ref}
			cached, ok := remoteCache[k]
			if !ok {
				c, err := resolveRemoteGitHead(ctx, e.Source, e.Ref)
				cached = struct {
					commit string
					err    error
				}{commit: c, err: err}
				remoteCache[k] = cached
			}
			if cached.err != nil {
				item.Error = cached.err.Error()
			} else if cached.commit != "" {
				item.LatestCommit = shortCommit(cached.commit)
				item.UpdateAvailable = e.Commit == "" || !strings.EqualFold(e.Commit, cached.commit)
			}
		case "local":
			srcDir := e.Source
			if e.Subpath != "" {
				srcDir = filepath.Join(srcDir, filepath.FromSlash(e.Subpath))
			}
			if mf, err := ParseManifest(srcDir); err == nil {
				item.LatestVersion = mf.Version
				item.UpdateAvailable = mf.Version != e.InstalledVersion
			} else {
				item.Error = err.Error()
			}
		case "archive":
			item.UpdateAvailable = false
		}
		out = append(out, item)
	}
	return out
}

// Update upgrades a single installed plugin from its recorded source.
func (m *Manager) Update(ctx context.Context, id string) (PluginInfo, error) {
	id = strings.ToLower(strings.TrimSpace(id))
	m.mu.Lock()
	reg := m.readRegistryLocked()
	entry, ok := reg.Plugins[id]
	m.mu.Unlock()
	if !ok {
		return PluginInfo{}, fmt.Errorf("插件 %q 未在注册表中登记来源，请先通过 install 覆盖安装", id)
	}
	if strings.TrimSpace(entry.Source) == "" {
		return PluginInfo{}, fmt.Errorf("插件 %q 缺少来源地址，无法自动更新", id)
	}
	res, err := m.Install(ctx, InstallRequest{
		Source:  entry.Source,
		Subpath: entry.Subpath,
		Ref:     entry.Ref,
		Only:    []string{id},
	})
	if err != nil {
		return PluginInfo{}, err
	}
	if len(res.Installed) == 0 {
		return PluginInfo{}, fmt.Errorf("更新后未找到插件 %q", id)
	}
	return res.Installed[0], nil
}

// UpdateAll upgrades all installed plugins that have a recorded source.
func (m *Manager) UpdateAll(ctx context.Context) (updated []PluginInfo, errs []string) {
	m.mu.Lock()
	reg := m.readRegistryLocked()
	// Group plugins sharing the same (sourceType, source, ref) to avoid cloning a collection repo repeatedly.
	type groupKey struct {
		srcType string
		source  string
		ref     string
	}
	groups := map[groupKey][]RegistryEntry{}
	for _, e := range reg.Plugins {
		if strings.TrimSpace(e.Source) == "" {
			continue
		}
		k := groupKey{srcType: e.SourceType, source: e.Source, ref: e.Ref}
		groups[k] = append(groups[k], e)
	}
	m.mu.Unlock()

	for k, list := range groups {
		ids := make([]string, 0, len(list))
		subpath := ""
		if len(list) == 1 {
			subpath = list[0].Subpath
		}
		for _, e := range list {
			ids = append(ids, e.ID)
		}
		res, err := m.Install(ctx, InstallRequest{
			Source:  k.source,
			Subpath: subpath,
			Ref:     k.ref,
			Only:    ids,
		})
		if err != nil {
			errs = append(errs, fmt.Sprintf("%s: %v", strings.Join(ids, ","), err))
			continue
		}
		updated = append(updated, res.Installed...)
	}
	return updated, errs
}

func discoverPluginsInDir(rootDir, subpath string) ([]discoveredPlugin, error) {
	absRoot, err := filepath.Abs(rootDir)
	if err != nil {
		return nil, err
	}
	if subpath != "" {
		cleanSub := filepath.Clean(filepath.FromSlash(subpath))
		target := filepath.Join(absRoot, cleanSub)
		if !procutil.HasPathPrefix(target, absRoot) {
			return nil, fmt.Errorf("subpath %q 越界", subpath)
		}
		mf, err := ParseManifest(target)
		if err != nil {
			return nil, err
		}
		return []discoveredPlugin{{
			Manifest: mf,
			Dir:      target,
			Subpath:  filepath.ToSlash(cleanSub),
		}}, nil
	}

	// 1. Single-plugin repository (clowder-plugin.json at root).
	if _, err := os.Stat(filepath.Join(absRoot, ManifestFileName)); err == nil {
		mf, err := ParseManifest(absRoot)
		if err != nil {
			return nil, err
		}
		return []discoveredPlugin{{Manifest: mf, Dir: absRoot, Subpath: ""}}, nil
	}

	// 2. Collection index (`clowder-plugins.json`).
	if raw, err := os.ReadFile(filepath.Join(absRoot, CollectionFileName)); err == nil {
		var col CollectionManifest
		if err := json.Unmarshal(raw, &col); err != nil {
			return nil, fmt.Errorf("解析 %s 失败: %w", CollectionFileName, err)
		}
		var out []discoveredPlugin
		for _, item := range col.Plugins {
			rel := filepath.Clean(filepath.FromSlash(strings.TrimSpace(item.Path)))
			if rel == "" || rel == "." {
				continue
			}
			target := filepath.Join(absRoot, rel)
			if !procutil.HasPathPrefix(target, absRoot) {
				return nil, fmt.Errorf("合集路径 %q 越界", item.Path)
			}
			mf, err := ParseManifest(target)
			if err != nil {
				return nil, fmt.Errorf("合集插件 %q 无效: %w", item.Path, err)
			}
			out = append(out, discoveredPlugin{
				Manifest: mf,
				Dir:      target,
				Subpath:  filepath.ToSlash(rel),
			})
		}
		if len(out) > 0 {
			return out, nil
		}
	}

	// 3. Convention scan: `plugins/*/clowder-plugin.json` or direct child `*/clowder-plugin.json`.
	scanBases := []string{filepath.Join(absRoot, "plugins"), absRoot}
	seen := map[string]bool{}
	var out []discoveredPlugin
	for _, base := range scanBases {
		entries, err := os.ReadDir(base)
		if err != nil {
			continue
		}
		for _, e := range entries {
			if !e.IsDir() || strings.HasPrefix(e.Name(), ".") {
				continue
			}
			cand := filepath.Join(base, e.Name())
			if _, err := os.Stat(filepath.Join(cand, ManifestFileName)); err != nil {
				continue
			}
			mf, err := ParseManifest(cand)
			if err != nil {
				return nil, fmt.Errorf("插件目录 %s 无效: %w", e.Name(), err)
			}
			if seen[mf.ID] {
				continue
			}
			seen[mf.ID] = true
			rel, _ := filepath.Rel(absRoot, cand)
			out = append(out, discoveredPlugin{
				Manifest: mf,
				Dir:      cand,
				Subpath:  filepath.ToSlash(rel),
			})
		}
		if len(out) > 0 {
			break
		}
	}
	return out, nil
}

// Overridable GitHub endpoints for unit tests.
var (
	githubCodeloadBase = "https://codeload.github.com"
	githubHTTPSBase    = "https://github.com"
)

func isHTTPURL(raw string) bool {
	lower := strings.ToLower(strings.TrimSpace(raw))
	return strings.HasPrefix(lower, "http://") || strings.HasPrefix(lower, "https://")
}

func isFullHexSHA(s string) bool {
	s = strings.TrimSpace(s)
	if len(s) != 40 {
		return false
	}
	for i := 0; i < len(s); i++ {
		c := s[i]
		if !((c >= '0' && c <= '9') || (c >= 'a' && c <= 'f') || (c >= 'A' && c <= 'F')) {
			return false
		}
	}
	return true
}

func parseGitHubHTTPSRepo(repoURL string) (owner, repo string, ok bool) {
	u, err := url.Parse(strings.TrimSpace(repoURL))
	if err != nil || u == nil || u.User != nil {
		return "", "", false
	}
	scheme := strings.ToLower(u.Scheme)
	if scheme != "https" && scheme != "http" {
		return "", "", false
	}
	allowedHost := "github.com"
	if baseURL, err := url.Parse(strings.TrimSpace(githubHTTPSBase)); err == nil && baseURL != nil && baseURL.Host != "" {
		allowedHost = baseURL.Host
	}
	if !strings.EqualFold(u.Host, "github.com") && !strings.EqualFold(u.Host, allowedHost) {
		return "", "", false
	}
	trimmed := strings.Trim(u.Path, "/")
	parts := strings.Split(trimmed, "/")
	if len(parts) != 2 {
		return "", "", false
	}
	owner = strings.TrimSpace(parts[0])
	repo = strings.TrimSuffix(strings.TrimSpace(parts[1]), ".git")
	if owner == "" || repo == "" || strings.Contains(owner, "..") || strings.Contains(repo, "..") ||
		strings.ContainsAny(owner, " \t\r\n?#\\") || strings.ContainsAny(repo, " \t\r\n?#\\") {
		return "", "", false
	}
	return owner, repo, true
}

func gitCommandEnv(repoURL string) []string {
	env := os.Environ()
	if isHTTPURL(repoURL) {
		env = netproxy.ApplyProxyEnv(env, repoURL)
	}
	return append(env, "GIT_TERMINAL_PROMPT=0")
}

// fetchGitSource downloads a git repository source. For public GitHub HTTPS repos it
// prefers direct HTTP tarball download (honoring netproxy / system proxy and requiring
// no local git binary), falling back to proxy-aware git clone on error (e.g. private repos).
func fetchGitSource(ctx context.Context, repoURL, ref, destDir string) (string, error) {
	if owner, repo, ok := parseGitHubHTTPSRepo(repoURL); ok {
		commit, httpErr := fetchGitHubArchive(ctx, repoURL, owner, repo, ref, destDir)
		if httpErr == nil {
			return commit, nil
		}
		_ = os.RemoveAll(destDir)
		if _, lookErr := exec.LookPath("git"); lookErr != nil {
			return "", fmt.Errorf("下载 GitHub 插件失败: %w（本机未安装 git，无法回退 git clone）", httpErr)
		}
		commit, gitErr := gitCloneShallow(ctx, repoURL, ref, destDir)
		if gitErr == nil {
			return commit, nil
		}
		return "", fmt.Errorf("下载 GitHub 插件失败（HTTP 下载: %v；git clone 回退: %v）", httpErr, gitErr)
	}
	return gitCloneShallow(ctx, repoURL, ref, destDir)
}

func fetchGitHubArchive(ctx context.Context, repoURL, owner, repo, ref, destDir string) (string, error) {
	ref = strings.TrimSpace(ref)
	var commit string
	if isFullHexSHA(ref) {
		commit = strings.ToLower(ref)
	} else if c, err := httpGitLSRemote(ctx, repoURL, ref); err == nil && c != "" {
		commit = c
	}

	tarRef := commit
	if tarRef == "" {
		tarRef = ref
	}
	if tarRef == "" {
		tarRef = "HEAD"
	}
	tarURL := strings.TrimRight(githubCodeloadBase, "/") + "/" + url.PathEscape(owner) + "/" + url.PathEscape(repo) + "/tar.gz/" + url.PathEscape(tarRef)
	if err := downloadAndExtractArchiveFormat(ctx, tarURL, destDir, "tar.gz"); err != nil {
		return "", err
	}
	return commit, nil
}

// resolveRemoteGitHead resolves the remote commit SHA for update checks, preferring
// Git Smart HTTP (proxy-aware, zero git dependency) for HTTP(S) repositories.
func resolveRemoteGitHead(ctx context.Context, repoURL, ref string) (string, error) {
	ref = strings.TrimSpace(ref)
	if isFullHexSHA(ref) {
		return strings.ToLower(ref), nil
	}
	if isHTTPURL(repoURL) {
		commit, httpErr := httpGitLSRemote(ctx, repoURL, ref)
		if httpErr == nil && commit != "" {
			return commit, nil
		}
		if _, lookErr := exec.LookPath("git"); lookErr != nil {
			if httpErr != nil {
				return "", httpErr
			}
			return "", errors.New("检查远端更新失败: 未能解析远端 commit 且本机未安装 git")
		}
		if commit, gitErr := gitLSRemoteHead(ctx, repoURL, ref); gitErr == nil {
			return commit, nil
		} else if httpErr != nil {
			return "", fmt.Errorf("检查远端更新失败（HTTP: %v；git 回退: %v）", httpErr, gitErr)
		} else {
			return "", gitErr
		}
	}
	return gitLSRemoteHead(ctx, repoURL, ref)
}

func httpGitLSRemote(ctx context.Context, repoURL, ref string) (string, error) {
	tctx, cancel := context.WithTimeout(ctx, 20*time.Second)
	defer cancel()

	endpoint := strings.TrimRight(strings.TrimSpace(repoURL), "/") + "/info/refs?service=git-upload-pack"
	client := netproxy.NewHTTPClient(20 * time.Second)
	req, err := http.NewRequestWithContext(tctx, http.MethodGet, endpoint, nil)
	if err != nil {
		return "", err
	}
	req.Header.Set("User-Agent", "git/2.40.0")
	resp, err := client.Do(req)
	if err != nil {
		return "", fmt.Errorf("请求远端仓库信息失败: %w", err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return "", fmt.Errorf("远端仓库返回 HTTP %d", resp.StatusCode)
	}
	body, err := io.ReadAll(io.LimitReader(resp.Body, 4*1024*1024))
	if err != nil {
		return "", err
	}
	refs := parseGitPktLineRefs(body)
	if len(refs) == 0 {
		return "", errors.New("未解析到远端 Git 引用")
	}
	target := strings.TrimSpace(ref)
	if target == "" || strings.EqualFold(target, "HEAD") {
		if sha := refs["HEAD"]; sha != "" {
			return sha, nil
		}
		return "", errors.New("远端仓库缺少 HEAD 引用")
	}
	for _, candidate := range []string{
		target,
		"refs/heads/" + target,
		"refs/tags/" + target + "^{}",
		"refs/tags/" + target,
	} {
		if sha := refs[candidate]; sha != "" {
			return sha, nil
		}
	}
	return "", fmt.Errorf("远端仓库未找到引用 %q", target)
}

func parseGitPktLineRefs(data []byte) map[string]string {
	refs := map[string]string{}
	i := 0
	for i+4 <= len(data) {
		n, err := strconv.ParseInt(string(data[i:i+4]), 16, 32)
		if err != nil {
			break
		}
		i += 4
		if n == 0 {
			continue // flush-pkt
		}
		if n < 4 {
			break
		}
		payloadLen := int(n) - 4
		if i+payloadLen > len(data) {
			break
		}
		line := string(data[i : i+payloadLen])
		i += payloadLen
		if strings.HasPrefix(line, "#") {
			continue
		}
		if nul := strings.IndexByte(line, 0); nul >= 0 {
			line = line[:nul]
		}
		line = strings.TrimSpace(line)
		fields := strings.Fields(line)
		if len(fields) >= 2 && isFullHexSHA(fields[0]) {
			refs[fields[1]] = strings.ToLower(fields[0])
		}
	}
	return refs
}

func gitCloneShallow(ctx context.Context, repoURL, ref, destDir string) (string, error) {
	tctx, cancel := context.WithTimeout(ctx, 90*time.Second)
	defer cancel()

	args := []string{"clone", "--depth", "1"}
	if ref != "" {
		args = append(args, "--branch", ref)
	}
	args = append(args, repoURL, destDir)

	env := gitCommandEnv(repoURL)
	cmd := procutil.CommandContext(tctx, "git", args...)
	cmd.Env = env
	if out, err := cmd.CombinedOutput(); err != nil {
		// Fallback when ref is a commit SHA (shallow --branch does not accept raw commit hash).
		if ref != "" {
			_ = os.RemoveAll(destDir)
			c2 := procutil.CommandContext(tctx, "git", "clone", repoURL, destDir)
			c2.Env = env
			if out2, err2 := c2.CombinedOutput(); err2 != nil {
				return "", fmt.Errorf("git clone 失败: %s", strings.TrimSpace(string(out2)))
			}
			co := procutil.CommandContext(tctx, "git", "-C", destDir, "checkout", ref)
			co.Env = env
			if out3, err3 := co.CombinedOutput(); err3 != nil {
				return "", fmt.Errorf("git checkout %s 失败: %s", ref, strings.TrimSpace(string(out3)))
			}
		} else {
			return "", fmt.Errorf("git clone 失败: %s", strings.TrimSpace(string(out)))
		}
	}

	revCmd := procutil.CommandContext(tctx, "git", "-C", destDir, "rev-parse", "HEAD")
	revOut, err := revCmd.Output()
	if err != nil {
		return "", nil
	}
	return strings.TrimSpace(string(revOut)), nil
}

func gitLSRemoteHead(ctx context.Context, repoURL, ref string) (string, error) {
	tctx, cancel := context.WithTimeout(ctx, 20*time.Second)
	defer cancel()
	target := ref
	if target == "" {
		target = "HEAD"
	}
	cmd := procutil.CommandContext(tctx, "git", "ls-remote", repoURL, target)
	cmd.Env = gitCommandEnv(repoURL)
	out, err := cmd.CombinedOutput()
	if err != nil {
		return "", fmt.Errorf("检查远端更新失败: %s", strings.TrimSpace(string(out)))
	}
	for _, line := range strings.Split(strings.TrimSpace(string(out)), "\n") {
		fields := strings.Fields(line)
		if len(fields) >= 1 && len(fields[0]) >= 7 {
			return fields[0], nil
		}
	}
	return "", nil
}

func downloadAndExtractArchive(ctx context.Context, rawURL, destDir string) error {
	return downloadAndExtractArchiveFormat(ctx, rawURL, destDir, "")
}

func downloadAndExtractArchiveFormat(ctx context.Context, rawURL, destDir, format string) error {
	tctx, cancel := context.WithTimeout(ctx, 90*time.Second)
	defer cancel()
	client := netproxy.NewHTTPClient(90 * time.Second)
	req, err := http.NewRequestWithContext(tctx, http.MethodGet, rawURL, nil)
	if err != nil {
		return err
	}
	resp, err := client.Do(req)
	if err != nil {
		return fmt.Errorf("下载插件压缩包失败: %w", err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return fmt.Errorf("下载插件压缩包失败: HTTP %d", resp.StatusCode)
	}

	tmpFile, err := os.CreateTemp("", "clowder-plugin-arc-*")
	if err != nil {
		return err
	}
	tmpPath := tmpFile.Name()
	defer os.Remove(tmpPath)
	if _, err := io.Copy(tmpFile, io.LimitReader(resp.Body, 64*1024*1024)); err != nil {
		tmpFile.Close()
		return err
	}
	tmpFile.Close()

	if err := os.MkdirAll(destDir, 0o755); err != nil {
		return err
	}
	useZip := strings.EqualFold(format, "zip")
	if format == "" {
		lower := strings.ToLower(rawURL)
		useZip = strings.HasSuffix(lower, ".zip")
	}
	if useZip {
		if err := extractZipSafe(tmpPath, destDir); err != nil {
			return err
		}
	} else {
		if err := extractTarGzSafe(tmpPath, destDir); err != nil {
			return err
		}
	}

	// Unwrap single top-level directory (common in GitHub tarballs/zips).
	entries, err := os.ReadDir(destDir)
	if err == nil && len(entries) == 1 && entries[0].IsDir() {
		inner := filepath.Join(destDir, entries[0].Name())
		tmpInner := filepath.Join(destDir, fmt.Sprintf(".clowder-unwrap-%d", time.Now().UnixNano()))
		if os.Rename(inner, tmpInner) == nil {
			inner = tmpInner
		}
		subEntries, _ := os.ReadDir(inner)
		for _, se := range subEntries {
			_ = os.Rename(filepath.Join(inner, se.Name()), filepath.Join(destDir, se.Name()))
		}
		_ = os.RemoveAll(inner)
	}
	return nil
}

func extractZipSafe(zipPath, destDir string) error {
	zr, err := zip.OpenReader(zipPath)
	if err != nil {
		return err
	}
	defer zr.Close()
	absDest, err := filepath.Abs(destDir)
	if err != nil {
		return err
	}
	for _, f := range zr.File {
		target := filepath.Join(absDest, filepath.FromSlash(f.Name))
		if !procutil.HasPathPrefix(target, absDest) {
			return fmt.Errorf("压缩包路径越界: %s", f.Name)
		}
		if f.FileInfo().IsDir() {
			if err := os.MkdirAll(target, 0o755); err != nil {
				return err
			}
			continue
		}
		if err := os.MkdirAll(filepath.Dir(target), 0o755); err != nil {
			return err
		}
		rc, err := f.Open()
		if err != nil {
			return err
		}
		out, err := os.OpenFile(target, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, f.Mode()&0o755|0o644)
		if err != nil {
			rc.Close()
			return err
		}
		_, copyErr := io.Copy(out, io.LimitReader(rc, 32*1024*1024))
		out.Close()
		rc.Close()
		if copyErr != nil {
			return copyErr
		}
	}
	return nil
}

func extractTarGzSafe(tgzPath, destDir string) error {
	f, err := os.Open(tgzPath)
	if err != nil {
		return err
	}
	defer f.Close()
	gr, err := gzip.NewReader(f)
	if err != nil {
		return err
	}
	defer gr.Close()
	tr := tar.NewReader(gr)
	absDest, err := filepath.Abs(destDir)
	if err != nil {
		return err
	}
	for {
		hdr, err := tr.Next()
		if err == io.EOF {
			break
		}
		if err != nil {
			return err
		}
		target := filepath.Join(absDest, filepath.FromSlash(hdr.Name))
		if !procutil.HasPathPrefix(target, absDest) {
			return fmt.Errorf("压缩包路径越界: %s", hdr.Name)
		}
		switch hdr.Typeflag {
		case tar.TypeDir:
			if err := os.MkdirAll(target, 0o755); err != nil {
				return err
			}
		case tar.TypeReg:
			if err := os.MkdirAll(filepath.Dir(target), 0o755); err != nil {
				return err
			}
			out, err := os.OpenFile(target, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, os.FileMode(hdr.Mode)&0o755|0o644)
			if err != nil {
				return err
			}
			_, copyErr := io.Copy(out, io.LimitReader(tr, 32*1024*1024))
			out.Close()
			if copyErr != nil {
				return copyErr
			}
		}
	}
	return nil
}

func installPluginDirAtomic(pluginsDir, id, srcDir string) error {
	if err := os.MkdirAll(pluginsDir, 0o755); err != nil {
		return err
	}
	stageDir, err := os.MkdirTemp(pluginsDir, ".stage-"+id+"-*")
	if err != nil {
		return err
	}
	cleanupStage := true
	defer func() {
		if cleanupStage {
			_ = os.RemoveAll(stageDir)
		}
	}()

	if err := copyDirRecursive(srcDir, stageDir); err != nil {
		return err
	}
	// Verify copied directory still parses cleanly.
	if _, err := ParseManifest(stageDir); err != nil {
		return err
	}

	finalDir := filepath.Join(pluginsDir, id)
	backupDir := filepath.Join(pluginsDir, ".backup-"+id+"-"+fmt.Sprintf("%d", time.Now().UnixNano()))
	hadOld := false
	if _, err := os.Stat(finalDir); err == nil {
		if err := os.Rename(finalDir, backupDir); err != nil {
			return err
		}
		hadOld = true
	}
	if err := os.Rename(stageDir, finalDir); err != nil {
		if hadOld {
			_ = os.Rename(backupDir, finalDir)
		}
		return err
	}
	cleanupStage = false
	if hadOld {
		_ = os.RemoveAll(backupDir)
	}
	return nil
}

func copyDirRecursive(src, dst string) error {
	return filepath.WalkDir(src, func(p string, d os.DirEntry, err error) error {
		if err != nil {
			return err
		}
		rel, err := filepath.Rel(src, p)
		if err != nil {
			return err
		}
		if rel == "." {
			return nil
		}
		// Skip .git metadata and macOS clutter.
		base := d.Name()
		if base == ".git" || base == ".DS_Store" {
			if d.IsDir() {
				return filepath.SkipDir
			}
			return nil
		}
		target := filepath.Join(dst, rel)
		if d.IsDir() {
			return os.MkdirAll(target, 0o755)
		}
		if d.Type()&os.ModeSymlink != 0 {
			// Skip symlinks pointing outside source dir for safety.
			return nil
		}
		info, err := d.Info()
		if err != nil {
			return err
		}
		if err := os.MkdirAll(filepath.Dir(target), 0o755); err != nil {
			return err
		}
		in, err := os.Open(p)
		if err != nil {
			return err
		}
		defer in.Close()
		out, err := os.OpenFile(target, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, info.Mode()&0o755|0o644)
		if err != nil {
			return err
		}
		_, copyErr := io.Copy(out, in)
		closeErr := out.Close()
		if copyErr != nil {
			return copyErr
		}
		return closeErr
	})
}

func builtinIDSet() map[string]bool {
	m := map[string]bool{}
	for _, sp := range runtime.BuiltinSpecs() {
		m[strings.ToLower(strings.TrimSpace(sp.ID))] = true
	}
	m["mock"] = true
	return m
}

func shortCommit(c string) string {
	c = strings.TrimSpace(c)
	if len(c) > 7 {
		return c[:7]
	}
	return c
}
