package server

import (
	"context"
	"errors"
	"net/http"
	"path/filepath"
	"strings"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/engine"
	"github.com/meow-club/clowder-ai-air/internal/plugins"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

// SetPluginsManager attaches the external plugin manager and wires hot-reload cache invalidation + SSE.
func (s *Server) SetPluginsManager(pm *plugins.Manager) {
	s.plugins = pm
	if pm == nil {
		return
	}
	pm.OnReload(func() {
		s.harnessesMu.Lock()
		s.harnessesCache = nil
		s.harnessesMu.Unlock()

		s.cliUpdateMu.Lock()
		if s.cliUpdateMgr != nil {
			s.cliUpdateMgr.ReloadSpecs()
		}
		s.cliUpdateMu.Unlock()

		if s.engine != nil {
			s.engine.Broker().Publish(engine.GlobalTopicKey, engine.SSEEvent{
				Type: "plugins_updated",
				Data: map[string]any{
					"plugins": pm.List(),
					"presets": store.AllCatCafePresets(),
				},
			})
		}

		go func() {
			ctx, cancel := context.WithTimeout(context.Background(), 12*time.Second)
			defer cancel()
			_, _ = s.getHarnesses(ctx, true)
		}()
	})
}

func (s *Server) requirePlugins(w http.ResponseWriter) *plugins.Manager {
	if s.plugins == nil {
		writeErr(w, http.StatusServiceUnavailable, errors.New("插件管理器未初始化"))
		return nil
	}
	return s.plugins
}

func (s *Server) handleListPlugins(w http.ResponseWriter, _ *http.Request) {
	pm := s.requirePlugins(w)
	if pm == nil {
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"plugins": pm.List(),
		"dir":     pm.Dir(),
	})
}

func (s *Server) handleDiscoverPlugins(w http.ResponseWriter, r *http.Request) {
	pm := s.requirePlugins(w)
	if pm == nil {
		return
	}
	q := r.URL.Query()
	refresh := q.Get("refresh") == "1" || strings.EqualFold(q.Get("refresh"), "true")
	direct := q.Get("direct") == "1" || strings.EqualFold(q.Get("direct"), "true")
	resp := pm.Discover(r.Context(), plugins.DiscoverOptions{
		Refresh: refresh,
		Direct:  direct,
	})
	writeJSON(w, http.StatusOK, resp)
}

func (s *Server) handleInstallPlugin(w http.ResponseWriter, r *http.Request) {
	pm := s.requirePlugins(w)
	if pm == nil {
		return
	}
	var req plugins.InstallRequest
	if err := decodeJSON(r, &req); err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	res, err := pm.Install(r.Context(), req)
	if err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"installed": res.Installed,
		"skipped":   res.Skipped,
		"plugins":   pm.List(),
	})
}

func (s *Server) handleCheckPluginUpdates(w http.ResponseWriter, r *http.Request) {
	pm := s.requirePlugins(w)
	if pm == nil {
		return
	}
	items := pm.CheckUpdates(r.Context())
	writeJSON(w, http.StatusOK, map[string]any{
		"updates": items,
	})
}

func (s *Server) handleUpdatePlugin(w http.ResponseWriter, r *http.Request) {
	pm := s.requirePlugins(w)
	if pm == nil {
		return
	}
	id := strings.TrimSpace(r.PathValue("id"))
	info, err := pm.Update(r.Context(), id)
	if err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"plugin":  info,
		"plugins": pm.List(),
	})
}

func (s *Server) handleUpdateAllPlugins(w http.ResponseWriter, r *http.Request) {
	pm := s.requirePlugins(w)
	if pm == nil {
		return
	}
	updated, errs := pm.UpdateAll(r.Context())
	writeJSON(w, http.StatusOK, map[string]any{
		"updated": updated,
		"errors":  errs,
		"plugins": pm.List(),
	})
}

func (s *Server) handleTogglePlugin(w http.ResponseWriter, r *http.Request) {
	pm := s.requirePlugins(w)
	if pm == nil {
		return
	}
	id := strings.TrimSpace(r.PathValue("id"))
	var body struct {
		Enabled bool `json:"enabled"`
	}
	if err := decodeJSON(r, &body); err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	info, err := pm.SetEnabled(id, body.Enabled)
	if err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"plugin":  info,
		"plugins": pm.List(),
	})
}

func (s *Server) handleRemovePlugin(w http.ResponseWriter, r *http.Request) {
	pm := s.requirePlugins(w)
	if pm == nil {
		return
	}
	id := strings.TrimSpace(r.PathValue("id"))
	if err := pm.Remove(id); err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"removed": id,
		"plugins": pm.List(),
	})
}

func (s *Server) handleReloadPlugins(w http.ResponseWriter, _ *http.Request) {
	pm := s.requirePlugins(w)
	if pm == nil {
		return
	}
	list := pm.Reload()
	writeJSON(w, http.StatusOK, map[string]any{
		"plugins": list,
	})
}

func (s *Server) handlePluginAsset(w http.ResponseWriter, r *http.Request) {
	pm := s.requirePlugins(w)
	if pm == nil {
		return
	}
	id := strings.TrimSpace(r.PathValue("id"))
	rel := strings.TrimSpace(r.PathValue("path"))
	filePath, err := pm.ResolveAssetPath(id, rel)
	if err != nil {
		http.NotFound(w, r)
		return
	}
	if sensitivePath(rel) {
		http.NotFound(w, r)
		return
	}
	f, err := openGuardedFile(filepath.Dir(filePath), filePath)
	if err != nil {
		http.NotFound(w, r)
		return
	}
	defer f.Close()
	info, err := f.Stat()
	if err != nil {
		http.NotFound(w, r)
		return
	}
	w.Header().Set("Content-Security-Policy", "sandbox; default-src 'none'; style-src 'unsafe-inline'")
	w.Header().Set("Cache-Control", "private, max-age=300")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	http.ServeContent(w, r, info.Name(), info.ModTime(), f)
}
