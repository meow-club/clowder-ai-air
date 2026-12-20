package server

import (
	"context"
	"errors"
	"io"
	"net/http"
	"regexp"
	"strings"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/engine"
	"github.com/meow-club/clowder-ai-air/internal/plugins"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

// SetPluginsManager attaches the external plugin manager and wires host registry sync,
// hot-reload cache invalidation, and SSE notifications.
func (s *Server) SetPluginsManager(pm *plugins.Manager) {
	s.plugins = pm
	if pm == nil {
		return
	}
	AttachPluginRegistries(pm)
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
			loc := s.store.GetResolvedLocale(context.Background())
			s.engine.Broker().Publish(engine.GlobalTopicKey, engine.SSEEvent{
				Type: "plugins_updated",
				Data: map[string]any{
					"plugins": pm.List(),
					"presets": store.AllCatCafePresetsForLocale(loc),
				},
			})
		}

		s.triggerAsyncHarnessRefresh(true, 12*time.Second)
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
	var body struct {
		ID string `json:"id"`
	}
	if err := decodeJSON(r, &body); err != nil && !errors.Is(err, io.EOF) {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	items := pm.CheckUpdates(r.Context(), strings.TrimSpace(body.ID))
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
	info, result, err := pm.Update(r.Context(), id)
	if err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"result":  result,
		"plugin":  info,
		"plugins": pm.List(),
	})
}

func (s *Server) handleUpdateAllPlugins(w http.ResponseWriter, r *http.Request) {
	pm := s.requirePlugins(w)
	if pm == nil {
		return
	}
	var body struct {
		IDs []string `json:"ids"`
	}
	if err := decodeJSON(r, &body); err != nil && !errors.Is(err, io.EOF) {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	updated, errs, results := pm.UpdateAll(r.Context(), body.IDs...)
	writeJSON(w, http.StatusOK, map[string]any{
		"results": results,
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
	w.Header().Set("Referrer-Policy", "no-referrer")
	w.Header().Set("Content-Security-Policy", "sandbox; default-src 'none';")
	w.Header().Set("Cache-Control", "no-cache")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	http.ServeFile(w, r, filePath)
}

var pluginViewHostRe = regexp.MustCompile(`^[A-Za-z0-9.\-:\[\]]+$`)

func (s *Server) handlePluginView(w http.ResponseWriter, r *http.Request) {
	pm := s.requirePlugins(w)
	if pm == nil {
		return
	}
	id := r.PathValue("id")
	if id != strings.ToLower(strings.TrimSpace(id)) {
		http.NotFound(w, r)
		return
	}
	f, contentType, isHTML, err := pm.OpenView(id, r.PathValue("path"))
	if err != nil {
		http.NotFound(w, r)
		return
	}
	defer f.Close()
	w.Header().Set("Content-Type", contentType)
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("Referrer-Policy", "no-referrer")
	w.Header().Set("Content-Security-Policy", "sandbox; default-src 'none';")
	if isHTML {
		own := ""
		if pluginViewHostRe.MatchString(r.Host) {
			scheme := "http"
			if r.TLS != nil {
				scheme = "https"
			}
			own = " " + scheme + "://" + r.Host + "/api/v1/plugins/" + id + "/view/"
		}
		w.Header().Set("Content-Security-Policy", "sandbox allow-scripts; default-src 'none'; base-uri 'none'; form-action 'none'; frame-src 'none'; object-src 'none'; connect-src 'none'; frame-ancestors 'self'; "+
			"script-src 'unsafe-inline'"+own+"; style-src 'unsafe-inline'"+own+"; img-src data:"+own+"; font-src data:"+own+";")
	}
	http.ServeContent(w, r, "", time.Time{}, f)
}
