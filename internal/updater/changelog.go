package updater

import (
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"sort"
	"strings"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/netproxy"
)

const defaultRawBase = "https://raw.githubusercontent.com"

var githubRawBase = defaultRawBase

// ChangelogItem represents a single structured user-facing change entry in changelog.json.
type ChangelogItem struct {
	Category string `json:"category"`
	Text     string `json:"text"`
}

// ChangelogEntry represents one release record in changelog.json.
type ChangelogEntry struct {
	Version string          `json:"version"`
	Date    string          `json:"date,omitempty"`
	Items   []ChangelogItem `json:"items"`
}

// FetchChangelog fetches and parses changelog.json at the given git ref (typically a release tag).
func FetchChangelog(repo, ref, currentVersion string) ([]ChangelogEntry, error) {
	repo, _ = ResolveRepoAndAPIBase(repo, "")
	ref = strings.TrimSpace(ref)
	if ref == "" {
		return nil, fmt.Errorf("empty changelog ref")
	}
	rawBase := strings.TrimRight(strings.TrimSpace(githubRawBase), "/")
	if rawBase == "" {
		rawBase = defaultRawBase
	}
	endpoint := fmt.Sprintf("%s/%s/%s/changelog.json", rawBase, repo, url.PathEscape(ref))
	req, err := http.NewRequest(http.MethodGet, endpoint, nil)
	if err != nil {
		return nil, err
	}
	req.Header.Set("Accept", "application/json")
	req.Header.Set("User-Agent", userAgentFor(currentVersion))

	client := netproxy.NewHTTPClient(10 * time.Second)
	resp, err := client.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return nil, fmt.Errorf("HTTP %d", resp.StatusCode)
	}
	var raw []ChangelogEntry
	if err := json.NewDecoder(io.LimitReader(resp.Body, 2<<20)).Decode(&raw); err != nil {
		return nil, err
	}

	out := make([]ChangelogEntry, 0, len(raw))
	seen := map[string]bool{}
	for _, entry := range raw {
		ver := NormalizeVersionTag(entry.Version)
		if ver == "" || seen[ver] {
			continue
		}
		seen[ver] = true
		items := make([]ChangelogItem, 0, len(entry.Items))
		for _, it := range entry.Items {
			cat := strings.TrimSpace(it.Category)
			txt := strings.TrimSpace(it.Text)
			if cat == "" || txt == "" {
				continue
			}
			items = append(items, ChangelogItem{Category: cat, Text: txt})
		}
		if len(items) == 0 {
			continue
		}
		out = append(out, ChangelogEntry{
			Version: ver,
			Date:    strings.TrimSpace(entry.Date),
			Items:   items,
		})
	}
	sort.SliceStable(out, func(i, j int) bool {
		return IsNewerVersion(out[j].Version, out[i].Version)
	})
	return out, nil
}

// FormatChangelogEntryMarkdown renders a structured changelog entry into clean Chinese Markdown
// sections (新功能 / 改进 / 修复) suitable for the in-app update modal.
func FormatChangelogEntryMarkdown(entry ChangelogEntry) string {
	type groupSpec struct {
		key   string
		label string
	}
	specs := []groupSpec{
		{key: "feature", label: "新功能"},
		{key: "improvement", label: "改进"},
		{key: "fix", label: "修复"},
	}
	buckets := map[string][]string{}
	for _, it := range entry.Items {
		cat := strings.ToLower(strings.TrimSpace(it.Category))
		txt := strings.TrimSpace(it.Text)
		if txt == "" {
			continue
		}
		buckets[cat] = append(buckets[cat], txt)
	}
	var lines []string
	for _, sp := range specs {
		items := buckets[sp.key]
		if len(items) == 0 {
			continue
		}
		lines = append(lines, "### "+sp.label, "")
		for _, txt := range items {
			lines = append(lines, "- "+txt)
		}
		lines = append(lines, "")
	}
	return strings.TrimSpace(strings.Join(lines, "\n"))
}

// ReleaseNotesFromChangelog selects structured stable changelog entries for the UI modal:
// when includeHistory is true, it collects all entries strictly newer than currentVersion
// up to targetTag (inclusive); otherwise it returns only the entry matching targetTag.
func ReleaseNotesFromChangelog(repo, currentVersion, targetTag string, latestRel *Release, entries []ChangelogEntry, includeHistory bool) []UpdateReleaseNote {
	return ReleaseNotesFromChangelogForChannel(repo, currentVersion, targetTag, latestRel, entries, ChannelStable, includeHistory)
}

// ReleaseNotesFromChangelogForChannel selects channel-eligible structured changelog entries.
// On ChannelStable, intermediate prerelease entries are skipped unless they match targetTag.
func ReleaseNotesFromChangelogForChannel(repo, currentVersion, targetTag string, latestRel *Release, entries []ChangelogEntry, channel ReleaseChannel, includeHistory bool) []UpdateReleaseNote {
	ch, _ := NormalizeReleaseChannel(string(channel))
	targetNorm := NormalizeVersionTag(targetTag)
	if targetNorm == "" && latestRel != nil {
		targetNorm = NormalizeVersionTag(latestRel.TagName)
	}
	if targetNorm == "" || len(entries) == 0 {
		return nil
	}
	repo, _ = ResolveRepoAndAPIBase(repo, "")
	webBase := strings.TrimRight(strings.TrimSpace(githubWebBase), "/")
	if webBase == "" {
		webBase = defaultWebBase
	}
	curIsSemver := IsReleaseSemver(currentVersion)

	var out []UpdateReleaseNote
	hasTarget := false
	for _, entry := range entries {
		verNorm := NormalizeVersionTag(entry.Version)
		if verNorm == "" {
			continue
		}
		isPre := IsPrereleaseVersion(verNorm)
		if ch != ChannelBeta && isPre && verNorm != targetNorm {
			continue
		}
		if includeHistory {
			if IsNewerVersion(targetNorm, verNorm) {
				continue
			}
			if curIsSemver {
				if !IsNewerVersion(currentVersion, verNorm) {
					continue
				}
			} else if verNorm != targetNorm {
				continue
			}
		} else if verNorm != targetNorm {
			continue
		}
		body := FormatChangelogEntryMarkdown(entry)
		if body == "" {
			continue
		}
		tag := "v" + verNorm
		note := UpdateReleaseNote{
			Tag:         tag,
			Name:        "Clowder AI " + tag,
			Body:        body,
			HTMLURL:     fmt.Sprintf("%s/%s/releases/tag/%s", webBase, repo, url.PathEscape(tag)),
			PublishedAt: entry.Date,
			Prerelease:  isPre,
		}
		if verNorm == targetNorm {
			hasTarget = true
			if latestRel != nil {
				if strings.TrimSpace(latestRel.TagName) != "" {
					note.Tag = strings.TrimSpace(latestRel.TagName)
				}
				if strings.TrimSpace(latestRel.Name) != "" {
					note.Name = strings.TrimSpace(latestRel.Name)
				}
				if strings.TrimSpace(latestRel.HTMLURL) != "" {
					note.HTMLURL = strings.TrimSpace(latestRel.HTMLURL)
				}
				if note.PublishedAt == "" {
					note.PublishedAt = strings.TrimSpace(latestRel.PublishedAt)
				}
				note.Prerelease = note.Prerelease || latestRel.Prerelease || IsPrereleaseVersion(note.Tag)
			}
		}
		out = append(out, note)
	}
	if !hasTarget {
		return nil
	}
	return out
}

// ResolveUIReleaseNotes produces the in-app update modal release notes for latestRel on the stable channel.
func ResolveUIReleaseNotes(apiBase, repo, currentVersion string, latestRel *Release, includeHistory bool) (string, []UpdateReleaseNote) {
	return ResolveUIReleaseNotesForChannel(apiBase, repo, currentVersion, latestRel, ChannelStable, includeHistory)
}

// ResolveUIReleaseNotesForChannel produces the in-app update modal release notes for latestRel.
// It prefers the structured changelog.json at latestRel.TagName so the UI displays clean
// Chinese changelog items without GitHub Release download tables (and avoids extra GitHub API
// calls), falling back to GitHub Releases API payloads when changelog.json is unavailable.
func ResolveUIReleaseNotesForChannel(apiBase, repo, currentVersion string, latestRel *Release, channel ReleaseChannel, includeHistory bool) (string, []UpdateReleaseNote) {
	if latestRel == nil {
		return "", nil
	}
	ch, _ := NormalizeReleaseChannel(string(channel))
	resolvedRepo, resolvedAPI := ResolveRepoAndAPIBase(repo, apiBase)
	allowRawFetch := resolvedAPI == DefaultAPIBase || strings.TrimRight(strings.TrimSpace(githubRawBase), "/") != defaultRawBase
	if allowRawFetch && strings.TrimSpace(latestRel.TagName) != "" {
		if entries, err := FetchChangelog(resolvedRepo, latestRel.TagName, currentVersion); err == nil {
			if notes := ReleaseNotesFromChangelogForChannel(resolvedRepo, currentVersion, latestRel.TagName, latestRel, entries, ch, includeHistory); len(notes) > 0 {
				return notes[0].Body, notes
			}
		}
	}

	if !includeHistory {
		notes := ReleaseNotesFromHistory([]Release{*latestRel})
		return strings.TrimSpace(latestRel.Body), notes
	}

	history, histErr := FetchReleasesForChannel(resolvedAPI, resolvedRepo, currentVersion, ch, 20)
	var collected []Release
	if histErr == nil {
		collected = CollectIntermediateReleasesForChannel(currentVersion, latestRel.TagName, latestRel, history, ch)
	} else {
		collected = []Release{*latestRel}
	}
	return strings.TrimSpace(latestRel.Body), ReleaseNotesFromHistory(collected)
}
