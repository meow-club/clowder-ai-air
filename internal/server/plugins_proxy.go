package server

import (
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/plugins"
	"github.com/meow-club/clowder-ai-air/internal/procutil"
)

type pluginGrant struct {
	pluginID, topic, path, digest string
	expires                       time.Time
	generation                    any
}

func (s *Server) registerPluginSlotRoutes() {
	// Grants never reach the frame. A reload revokes them even if the same
	// plugin id is subsequently re-enabled.
	var mu sync.Mutex
	grants := map[string]pluginGrant{}
	s.mux.HandleFunc("GET /api/v1/plugins/{id}/surface/{entry...}", func(w http.ResponseWriter, r *http.Request) {
		pm := s.requirePlugins(w)
		if pm == nil {
			return
		}
		for _, p := range pm.Active() {
			if p.ID != r.PathValue("id") {
				continue
			}
			for _, group := range [][]plugins.Surface{p.Manifest.UISlots, p.Manifest.ContentProviders} {
				for _, item := range group {
					if item.Entry != r.PathValue("entry") {
						continue
					}
					data, err := pluginBytes(p.Dir, filepath.FromSlash(item.Entry))
					if err != nil {
						http.NotFound(w, r)
						return
					}
					w.Header().Set("Cache-Control", "no-store")
					w.Header().Set("Content-Security-Policy", "sandbox allow-scripts allow-forms; default-src 'none'; frame-ancestors 'self'; base-uri 'none'; form-action 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:")
					w.Header().Set("X-Content-Type-Options", "nosniff")
					w.Header().Set("Referrer-Policy", "no-referrer")
					w.Header().Set("Content-Type", "text/html; charset=utf-8")
					_, _ = w.Write(data)
					return
				}
			}
		}
		http.NotFound(w, r)
	})
	serve := func(w http.ResponseWriter, r *http.Request) {
		pm := s.requirePlugins(w)
		if pm == nil {
			return
		}
		w.Header().Set("Cache-Control", "no-store")
		var in struct{ TopicID, Path, Handle string }
		deny := func() {
			writeErr(w, http.StatusForbidden, errors.New("文件授权已失效或文件已更改，请重新打开"))
		}
		origin := r.Header.Get("Origin")
		if (origin != "" && origin != "http://"+r.Host && origin != "https://"+r.Host) || r.Header.Get("Sec-Fetch-Site") == "cross-site" || json.NewDecoder(http.MaxBytesReader(w, r.Body, 16384)).Decode(&in) != nil {
			deny()
			return
		}
		g := pluginGrant{pluginID: r.PathValue("id"), topic: in.TopicID, path: in.Path}
		reading := strings.HasSuffix(r.URL.Path, "/read")
		if reading {
			mu.Lock()
			g = grants[in.Handle]
			mu.Unlock()
			if g.pluginID != r.PathValue("id") || !g.expires.After(time.Now()) {
				deny()
				return
			}
		}
		ext := strings.ToLower(filepath.Ext(g.path))
		allowed := false
		for _, p := range pm.Active() {
			if p.ID != g.pluginID || reading && g.generation != p {
				continue
			}
			for _, cp := range p.Manifest.ContentProviders {
				if slices.Contains(cp.Extensions, ext) {
					allowed = true
					g.generation = p
				}
			}
		}
		if !allowed || g.topic == "" {
			deny()
			return
		}
		tp, err := s.store.GetTopic(r.Context(), g.topic)
		if err != nil {
			deny()
			return
		}
		for _, root := range s.collectTopicScopedRoots(r.Context(), tp) {
			rel := g.path
			if filepath.IsAbs(rel) {
				rel, err = filepath.Rel(root, rel)
			}
			if err != nil || !filepath.IsLocal(rel) || strings.ContainsAny(rel, ":\x00") {
				continue
			}
			// Resolve the trusted root separately (e.g. Windows RUNNER~1).
			// Reject aliases below it, including a report.docx link to .env.
			base, rootErr := filepath.EvalSymlinks(root)
			if rootErr != nil || strings.Contains("/"+filepath.ToSlash(rel), "/.") {
				continue
			}
			resolved, resolveErr := filepath.EvalSymlinks(filepath.Join(root, rel))
			if resolveErr != nil || !procutil.SamePath(resolved, filepath.Join(base, rel)) {
				continue
			}
			data, err := pluginBytes(base, rel)
			if err != nil {
				continue
			}
			sum := sha256.Sum256(data)
			digest := hex.EncodeToString(sum[:])
			if reading {
				if g.digest != digest {
					deny()
					return
				}
				w.Header().Set("Content-Type", "application/octet-stream")
				w.Header().Set("X-Content-Type-Options", "nosniff")
				_, _ = w.Write(data)
				return
			}
			key := rand.Text()
			g.path, g.digest, g.expires = filepath.Join(root, rel), digest, time.Now().Add(5*time.Minute)
			mu.Lock()
			for id, grant := range grants {
				if time.Now().After(grant.expires) || len(grants) >= 256 {
					delete(grants, id)
				}
			}
			grants[key] = g
			mu.Unlock()
			writeJSON(w, http.StatusOK, map[string]string{"handle": key, "name": filepath.Base(rel), "sha256": digest})
			return
		}
		deny()
	}
	s.mux.HandleFunc("POST /api/v1/plugins/{id}/handle", serve)
	s.mux.HandleFunc("POST /api/v1/plugins/{id}/read", serve)
}

func pluginBytes(root, rel string) ([]byte, error) {
	f, err := os.OpenInRoot(root, rel)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	st, err := f.Stat()
	if err != nil || !st.Mode().IsRegular() || st.Size() > maxWorkFileBytes {
		return nil, os.ErrInvalid
	}
	data, err := io.ReadAll(io.LimitReader(f, maxWorkFileBytes+1))
	if len(data) > maxWorkFileBytes {
		return nil, os.ErrInvalid
	}
	return data, err
}
