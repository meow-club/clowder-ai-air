package migration

import (
	"encoding/json"
	"errors"
	"fmt"
	"net/url"
	"os"
	"os/user"
	"path/filepath"
	"slices"
	"strconv"
	"strings"

	"github.com/meow-club/clowder-ai-air/internal/accounts"
	"github.com/meow-club/clowder-ai-air/internal/procutil"
)

type CatSummary struct {
	ID       string `json:"id,omitempty"`
	Name     string `json:"name,omitempty"`
	Nickname string `json:"nickname,omitempty"`
	ClientID string `json:"clientId,omitempty"`
	Model    string `json:"model,omitempty"`
	Role     string `json:"role,omitempty"`
}

type ProviderPreview struct {
	Name        string `json:"name"`
	Protocol    string `json:"protocol"`
	Host        string `json:"host,omitempty"`
	ModelsCount int    `json:"modelsCount"`
}

type SourceSummary struct {
	Cats             []CatSummary      `json:"cats,omitempty"`
	MCPs             []string          `json:"mcps,omitempty"`
	Providers        []ProviderPreview `json:"providers,omitempty"`
	SkippedProviders []SkippedProvider `json:"skippedProviders,omitempty"`
	MemoryDBs        []string          `json:"memoryDbs,omitempty"`
}

type Source struct {
	Root    string         `json:"rootDir"`
	Active  string         `json:"activeDir"`
	Cafe    string         `json:"catCafeDir"`
	Kind    string         `json:"kind"`
	Epoch   int            `json:"epoch"`
	Counts  map[string]int `json:"counts"`
	Files   map[string]any `json:"files"`
	Summary SourceSummary  `json:"summary,omitempty"`
}

func read(path string, v any) error {
	b, e := os.ReadFile(path)
	if errors.Is(e, os.ErrNotExist) {
		return nil
	}
	if e != nil {
		return e
	}
	return json.Unmarshal(b, v)
}

func exists(p string, dir bool) bool {
	f, e := os.Stat(p)
	return e == nil && ((dir && f.IsDir()) || (!dir && f.Mode().IsRegular()))
}

func resolveUserStateRoot(root string) (string, bool) {
	usDir := filepath.Join(root, "user-state")
	if !exists(usDir, true) {
		return root, true
	}
	if u, e := user.Current(); e == nil && u.Uid != "" {
		current := filepath.Join(usDir, u.Uid, "Clowder AI")
		if exists(current, true) {
			return current, true
		}
	}
	// A restored installation may belong to a previous Windows SID.
	entries, err := os.ReadDir(usDir)
	if err != nil {
		return "", false
	}
	var dirs []os.DirEntry
	for _, entry := range entries {
		if entry.IsDir() {
			dirs = append(dirs, entry)
		}
	}
	if len(dirs) != 1 {
		return "", false
	}
	return filepath.Join(usDir, dirs[0].Name(), "Clowder AI"), true
}

func Detect(path string) []Source {
	j := filepath.Join
	roots := []string{path}
	if path == "" {
		home, _ := os.UserHomeDir()
		roots = []string{
			j(home, "Library", "Application Support", "Clowder AI"),
			j(home, ".config", "Clowder AI"),
			j(home, "clowder-workspace"),
			j(home, ".cat-cafe"),
		}
		if app := os.Getenv("LOCALAPPDATA"); app != "" {
			roots = append([]string{j(app, "Clowder AI")}, roots...)
		}
		roots = append(roots, extraDefaultRoots()...)
	}
	out := []Source{}
	seen := map[string]bool{}
	for _, root := range roots {
		root, e := filepath.Abs(root)
		if e != nil {
			continue
		}
		resolved, ok := resolveUserStateRoot(root)
		if !ok {
			continue
		}
		s, ok := scan(resolved)
		if !ok {
			continue
		}
		key := procutil.PathKey(s.Active)
		if seen[key] {
			continue
		}
		seen[key] = true
		out = append(out, s)
	}
	return out
}

func parseCats(catalogPath string) (int, []CatSummary) {
	if catalogPath == "" {
		return 0, nil
	}
	var cats struct {
		Breeds []struct {
			ID              string `json:"id"`
			Name            string `json:"name"`
			DisplayName     string `json:"displayName"`
			Nickname        string `json:"nickname"`
			RoleDescription string `json:"roleDescription"`
			Variants        []struct {
				ID              string `json:"id"`
				Name            string `json:"name"`
				DisplayName     string `json:"displayName"`
				Nickname        string `json:"nickname"`
				ClientID        string `json:"clientId"`
				Model           string `json:"model"`
				RoleDescription string `json:"roleDescription"`
			} `json:"variants"`
		} `json:"breeds"`
	}
	if read(catalogPath, &cats) != nil {
		return 0, nil
	}
	var summaries []CatSummary
	count := 0
	for _, b := range cats.Breeds {
		bName := strings.TrimSpace(b.DisplayName)
		if bName == "" {
			bName = strings.TrimSpace(b.Name)
		}
		count += len(b.Variants)
		for _, v := range b.Variants {
			name := strings.TrimSpace(v.DisplayName)
			if name == "" {
				name = strings.TrimSpace(v.Name)
			}
			if name == "" {
				name = bName
			}
			nick := strings.TrimSpace(v.Nickname)
			if nick == "" {
				nick = strings.TrimSpace(b.Nickname)
			}
			role := strings.TrimSpace(v.RoleDescription)
			if role == "" {
				role = strings.TrimSpace(b.RoleDescription)
			}
			summaries = append(summaries, CatSummary{
				ID:       strings.TrimSpace(v.ID),
				Name:     name,
				Nickname: nick,
				ClientID: strings.TrimSpace(v.ClientID),
				Model:    strings.TrimSpace(v.Model),
				Role:     role,
			})
		}
	}
	return count, summaries
}

func parseExternalMCPs(capFile, mcpResolvedFile string) []string {
	seen := map[string]bool{}
	if capFile != "" {
		var doc struct {
			Capabilities []struct {
				ID      string `json:"id"`
				Type    string `json:"type"`
				Source  string `json:"source"`
				Enabled *bool  `json:"enabled"`
			} `json:"capabilities"`
		}
		if read(capFile, &doc) == nil {
			for _, item := range doc.Capabilities {
				if strings.ToLower(strings.TrimSpace(item.Type)) != "mcp" {
					continue
				}
				if strings.ToLower(strings.TrimSpace(item.Source)) == "cat-cafe" {
					continue
				}
				if item.Enabled != nil && !*item.Enabled {
					continue
				}
				id := strings.TrimSpace(item.ID)
				if id != "" {
					seen[id] = true
				}
			}
		}
	}
	if mcpResolvedFile != "" {
		var raw map[string]json.RawMessage
		if read(mcpResolvedFile, &raw) == nil {
			for k, val := range raw {
				k = strings.TrimSpace(k)
				if k == "" || strings.HasPrefix(strings.ToLower(k), "cat-cafe") {
					continue
				}
				var entry struct {
					Resolver string `json:"resolver"`
					Command  string `json:"command"`
					URL      string `json:"url"`
				}
				if json.Unmarshal(val, &entry) != nil {
					continue
				}
				if strings.TrimSpace(entry.Resolver) == "" && strings.TrimSpace(entry.Command) == "" && strings.TrimSpace(entry.URL) == "" {
					continue
				}
				seen[k] = true
			}
		}
	}
	if len(seen) == 0 {
		return nil
	}
	out := make([]string, 0, len(seen))
	for id := range seen {
		out = append(out, id)
	}
	slices.Sort(out)
	return out
}

func scan(root string) (Source, bool) {
	s, ok := resolveLegacySourcePaths(root)
	if !ok {
		return s, false
	}
	catalog := existingFile(s.Cafe, "cat-catalog.json")
	prefs := existingFile(s.Cafe, "user-preferences.json")
	capFile := existingFile(s.Cafe, "capabilities.json")
	mcpResolvedFile := existingFile(s.Cafe, "mcp-resolved.json")

	catCount, catSummaries := parseCats(catalog)
	mcps := parseExternalMCPs(capFile, mcpResolvedFile)
	acc, db, skills, ns, transcripts, nt := discoverLegacySourceAssets(s.Active, s.Cafe)
	if catalog == "" && prefs == "" && len(acc)+len(db)+len(skills)+len(mcps) == 0 && transcripts == "" {
		return s, false
	}

	provs, skippedProvs, _ := InspectProviders(s.Cafe, false)
	provPreviews := buildProviderPreviews(provs)
	s.Counts = map[string]int{
		"cats":        catCount,
		"providers":   len(provs),
		"memories":    len(db),
		"skills":      ns,
		"mcps":        len(mcps),
		"transcripts": nt,
	}
	s.Files = map[string]any{
		"catCatalog":      catalog,
		"accounts":        acc,
		"userPreferences": prefs,
		"capabilities":    capFile,
		"mcpResolved":     mcpResolvedFile,
		"memoryDbs":       db,
		"skillsDirs":      skills,
		"transcriptsDir":  transcripts,
	}
	s.Summary = SourceSummary{
		Cats:             catSummaries,
		MCPs:             mcps,
		Providers:        provPreviews,
		SkippedProviders: skippedProvs,
		MemoryDBs:        db,
	}
	return s, true
}

func resolveLegacySourcePaths(root string) (Source, bool) {
	j := filepath.Join
	s := Source{Root: root, Active: root, Kind: "workspace", Epoch: 1}
	var ptr struct {
		ActiveEpoch        int
		ActiveRelativeRoot string
	}
	pointer := j(root, "storage-epoch.json")
	if exists(pointer, false) {
		if read(pointer, &ptr) != nil || ptr.ActiveEpoch < 1 {
			return s, false
		}
		s.Epoch = ptr.ActiveEpoch
		slot := "epochs/v" + strconv.Itoa(s.Epoch)
		rel := ptr.ActiveRelativeRoot
		if rel == "" {
			rel = "."
			if s.Epoch > 1 {
				rel = slot
			}
		}
		if rel != "." && rel != slot {
			return s, false
		}
		s.Active = j(root, rel)
	}
	a := s.Active
	c := j(a, ".cat-cafe")
	if filepath.Base(a) == ".cat-cafe" {
		c = a
		s.Kind = "global"
	} else if exists(j(a, "project", ".cat-cafe"), true) {
		c = j(a, "project", ".cat-cafe")
		s.Kind = "desktop"
	}
	s.Cafe = c
	return s, true
}

func existingFile(dir, name string) string {
	p := filepath.Join(dir, name)
	if exists(p, false) {
		return p
	}
	return ""
}

func discoverLegacySourceAssets(active, cafe string) (acc, db, skills []string, skillCount int, transcripts string, transcriptCount int) {
	j := filepath.Join
	acc, db, skills = []string{}, []string{}, []string{}
	for _, name := range []string{"accounts.json", "provider-profiles.json"} {
		if p := existingFile(cafe, name); p != "" {
			acc = append(acc, p)
		}
	}
	for _, d := range []string{active, j(active, "global"), j(cafe, "plugin-host", "memory"), cafe} {
		for _, name := range []string{"evidence.sqlite", "event-memory.sqlite", "global_knowledge.sqlite"} {
			p := j(d, name)
			if exists(p, false) && !slices.Contains(db, p) {
				db = append(db, p)
			}
		}
	}
	for _, p := range []string{j(active, "cat-cafe-skills"), j(active, "project", "cat-cafe-skills"), j(cafe, "skills")} {
		if entries, e := os.ReadDir(p); e == nil {
			skills = append(skills, p)
			for _, v := range entries {
				if exists(j(p, v.Name(), "SKILL.md"), false) {
					skillCount++
				}
			}
		}
	}
	if p := j(active, "data", "transcripts"); exists(p, true) {
		transcripts = p
		entries, _ := os.ReadDir(p)
		transcriptCount = len(entries)
	}
	return acc, db, skills, skillCount, transcripts, transcriptCount
}

func buildProviderPreviews(provs []accounts.CreateAPIProviderRequest) []ProviderPreview {
	provPreviews := make([]ProviderPreview, 0, len(provs))
	for _, p := range provs {
		host := ""
		if u, err := url.Parse(strings.TrimSpace(p.BaseURL)); err == nil && u.Scheme != "" && u.Host != "" {
			host = fmt.Sprintf("%s://%s", u.Scheme, u.Host)
		}
		provPreviews = append(provPreviews, ProviderPreview{
			Name:        p.Name,
			Protocol:    p.Protocol,
			Host:        host,
			ModelsCount: len(p.Models),
		})
	}
	return provPreviews
}
