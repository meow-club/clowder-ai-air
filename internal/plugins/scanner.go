package plugins

import (
	"crypto/sha256"
	"encoding/binary"
	"fmt"
	"io"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strconv"
	"strings"
)

var (
	extName = regexp.MustCompile(`^\.[a-z0-9]{1,16}$`)
	uiSlots = map[string]bool{"composer_toolbar": true, "sidebar_nav": true, "scene_tab": true, "settings_tab": true}
	hooks   = map[string]bool{"turn.before": true, "turn.after": true, "topic.sealed": true}
	scopes  = map[string]bool{"global": true, "project": true, "agent": true}
)

func localPath(s string) bool {
	if !filepath.IsLocal(s) || s == "" || strings.ContainsAny(s, "\\:\x00") {
		return false
	}
	for _, p := range strings.Split(s, "/") {
		if p == "" || p == "." || p == ".." {
			return false
		}
	}
	return true
}

func binaryPath(dir, name string) string {
	p := filepath.FromSlash(name)
	if filepath.Separator == '\\' && !strings.EqualFold(filepath.Ext(p), ".exe") {
		p += ".exe"
	}
	return filepath.Join(dir, p)
}

func validURL(raw string) bool {
	u, err := url.Parse(raw)
	if err != nil || u.Scheme != "http" || u.User != nil || u.Fragment != "" || u.Hostname() != "127.0.0.1" {
		return false
	}
	p := u.Port()
	n, err := strconv.Atoi(p)
	return p != "" && err == nil && n > 0 && n < 65536
}

func (m *Manifest) validateV2() error {
	if m.Kind != "" && !slices.Contains([]string{"extension", "ui-slot", "content-provider", "mcp-server"}, m.Kind) {
		return fmt.Errorf("unsupported kind %q", m.Kind)
	}
	if m.Hook != nil {
		return fmt.Errorf("plugins: v1 hook is not a v2 capability")
	}
	if m.Icon != "" && (!localPath(m.Icon) || strings.EqualFold(filepath.Ext(m.Icon), ".svg")) {
		return fmt.Errorf("invalid icon path")
	}
	for _, group := range [][]Surface{m.UISlots, m.ContentProviders} {
		for _, e := range group {
			if !localPath(e.Entry) || !strings.HasSuffix(e.Entry, ".html") {
				return fmt.Errorf("invalid entry %q", e.Entry)
			}
		}
	}
	want, seen := []string{}, map[string]bool{}
	for _, s := range m.UISlots {
		if !uiSlots[s.Slot] || seen[s.Slot] {
			return fmt.Errorf("plugins: invalid ui slot %q", s.Slot)
		}
		seen[s.Slot] = true
	}
	if len(m.UISlots) > 0 {
		want = append(want, "ui-slot")
	}
	names, urls, hasHTTP := map[string]bool{}, map[string]bool{}, false
	for _, s := range m.MCPServers {
		if !validPluginIDRe.MatchString(s.Name) || len(m.ID)+1+len(s.Name) > 32 || names[s.Name] {
			return fmt.Errorf("plugins: invalid mcp name %q", s.Name)
		}
		names[s.Name] = true
		if len(s.Command) > 0 && !localPath(s.Command[0]) {
			return fmt.Errorf("plugins: invalid command %q", s.Command[0])
		}
		switch s.Transport {
		case "http":
			if !validURL(s.URL) || urls[s.URL] {
				return fmt.Errorf("plugins: invalid mcp url %q", s.URL)
			}
			urls[s.URL], hasHTTP = true, true
		case "stdio":
			if s.URL != "" || len(s.Command) == 0 {
				return fmt.Errorf("plugins: invalid stdio mcp %q", s.Name)
			}
		default:
			return fmt.Errorf("plugins: invalid transport %q", s.Transport)
		}
		seenScope := map[string]bool{}
		for _, sc := range s.Scopes {
			if !scopes[sc] || seenScope[sc] {
				return fmt.Errorf("plugins: invalid scope %q", sc)
			}
			seenScope[sc] = true
		}
	}
	if len(m.MCPServers) > 0 {
		want = append(want, "mcp-server")
	}
	seenExt := map[string]bool{}
	for _, c := range m.ContentProviders {
		if len(c.Extensions) == 0 {
			return fmt.Errorf("missing extensions")
		}
		for _, e := range c.Extensions {
			if !extName.MatchString(e) || seenExt[e] {
				return fmt.Errorf("plugins: invalid extension %q", e)
			}
			seenExt[e] = true
		}
	}
	if len(m.ContentProviders) > 0 {
		want = append(want, "content-provider")
	}
	if len(m.Hooks) > 0 && !hasHTTP {
		return fmt.Errorf("plugins: hooks require http mcp server")
	}
	seen = map[string]bool{}
	for _, h := range m.Hooks {
		if !hooks[h] || seen[h] {
			return fmt.Errorf("plugins: invalid hook %q", h)
		}
		seen[h] = true
	}
	if len(want) == 0 {
		return fmt.Errorf("missing extensions")
	}
	if m.Kind != "" && m.Kind != "extension" && !slices.Contains(want, m.Kind) {
		return fmt.Errorf("plugins: kind %q is not declared", m.Kind)
	}
	if m.Capabilities == nil {
		m.Capabilities = want
	} else {
		got := append([]string(nil), m.Capabilities...)
		slices.Sort(got)
		slices.Sort(want)
		if !slices.Equal(got, want) {
			return fmt.Errorf("plugins: capabilities mismatch")
		}
	}
	return nil
}

func scanPackage(dir string, mf Manifest) (string, error) {
	files := map[string]bool{}
	h := sha256.New()
	err := filepath.WalkDir(dir, func(p string, d os.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if p == dir {
			if !d.IsDir() {
				return os.ErrInvalid
			}
			return nil
		}
		if d.Name() == ".git" || d.Name() == ".DS_Store" {
			if d.IsDir() {
				return filepath.SkipDir
			}
			return nil
		}
		rel, err := filepath.Rel(dir, p)
		rel = filepath.ToSlash(rel)
		if err != nil || !localPath(rel) || d.Type()&os.ModeSymlink != 0 {
			return fmt.Errorf("unsafe package path %q", rel)
		}
		if d.IsDir() {
			return nil
		}
		if !d.Type().IsRegular() {
			return os.ErrInvalid
		}
		file, err := os.OpenInRoot(dir, rel)
		if err != nil {
			return err
		}
		defer file.Close()
		stat, err := file.Stat()
		if err != nil {
			return err
		}
		files[rel] = true
		binary.Write(h, binary.BigEndian, uint64(len(rel)))
		h.Write([]byte(rel))
		binary.Write(h, binary.BigEndian, uint64(stat.Size()))
		_, err = io.Copy(h, file)
		return err
	})
	if err != nil {
		return "", err
	}
	if mf.SchemaVersion == 2 {
		for _, group := range [][]Surface{mf.UISlots, mf.ContentProviders} {
			for _, e := range group {
				if !files[e.Entry] {
					return "", fmt.Errorf("missing entry %q", e.Entry)
				}
			}
		}
		for _, s := range mf.MCPServers {
			if len(s.Command) > 0 && !files[filepath.ToSlash(binaryPath("", s.Command[0]))] {
				return "", fmt.Errorf("missing command %q", s.Command[0])
			}
		}
	}
	return fmt.Sprintf("%x", h.Sum(nil)), nil
}
