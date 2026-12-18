package server

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"os"
	"path/filepath"
	"strings"

	"github.com/meow-club/clowder-ai-air/internal/library"
	"github.com/meow-club/clowder-ai-air/internal/memory"
	"github.com/meow-club/clowder-ai-air/internal/relay"
)

// SetMemoryDir overrides the directory used for the independent memory.db.
// In production it defaults to the directory containing the host database.
func (s *Server) SetMemoryDir(dir string) {
	dir = strings.TrimSpace(dir)
	events := make(chan memory.Event, 64)
	opts := append([]memory.Option{memory.WithDeferredAuto()}, s.memoryOptions(events)...)
	if dir == "" || !memoryDBExists(dir) {
		opts = append([]memory.Option{memory.WithLazyOpen()}, opts...)
	}
	svc, _ := memory.NewService(dir, opts...)
	s.memoryMu.Lock()
	s.memoryDir = dir
	old := s.memory
	s.memory = svc
	s.memoryMu.Unlock()
	if s.engine != nil {
		s.engine.SetMemoryNotifier(events)
	}
	if old != nil {
		_ = old.Close()
	}
}

func (s *Server) memoryOptions(events chan memory.Event) []memory.Option {
	return []memory.Option{
		memory.WithProviderPool(memoryProviderPool{s: s}),
		memory.WithEvents(events),
		memory.WithTopicResolver(s.resolveMemoryTopic),
		memory.WithInstalledChecker(s.memoryInstalled),
	}
}

func (s *Server) initMemory() {
	s.memoryMu.Lock()
	dir := strings.TrimSpace(s.memoryDir)
	s.memoryMu.Unlock()
	if dir == "" && s.store != nil {
		if p := s.store.Path(); p != "" && p != ":memory:" {
			dir = filepath.Dir(p)
		}
	}
	events := make(chan memory.Event, 64)
	opts := append([]memory.Option{memory.WithDeferredAuto()}, s.memoryOptions(events)...)
	if dir == "" || !memoryDBExists(dir) {
		opts = append([]memory.Option{memory.WithLazyOpen()}, opts...)
	}
	svc, _ := memory.NewService(dir, opts...)
	s.memoryMu.Lock()
	s.memory = svc
	s.memoryMu.Unlock()
	if s.engine != nil {
		s.engine.SetMemoryNotifier(events)
	}
}

func memoryDBExists(dir string) bool {
	if strings.TrimSpace(dir) == "" {
		return false
	}
	_, err := os.Stat(filepath.Join(dir, "memory.db"))
	return err == nil
}

func (s *Server) memoryService() *memory.Service {
	s.memoryMu.Lock()
	svc := s.memory
	s.memoryMu.Unlock()
	if svc == nil {
		s.initMemory()
		s.memoryMu.Lock()
		svc = s.memory
		s.memoryMu.Unlock()
	}
	return svc
}

func (s *Server) closeMemory() {
	s.memoryMu.Lock()
	svc := s.memory
	s.memory = nil
	s.memoryMu.Unlock()
	if svc != nil {
		_ = svc.Close()
	}
}

func (s *Server) memoryInstalled() bool {
	if s.library == nil {
		return false
	}
	view, err := s.library.View()
	if err != nil {
		return false
	}
	for _, m := range view.MCP {
		if m.Name == "clowder-memory" {
			return true
		}
	}
	return false
}

func (s *Server) resolveMemoryTopic(ctx context.Context, topicID string) (memory.TopicContext, error) {
	topicID = strings.TrimSpace(topicID)
	if s.store == nil || topicID == "" {
		return memory.TopicContext{}, nil
	}
	tp, err := s.store.GetTopic(ctx, topicID)
	if err != nil {
		return memory.TopicContext{}, err
	}
	tc := memory.TopicContext{Agent: strings.TrimSpace(tp.LeadAgentID)}
	if len(tp.Projects) > 0 {
		tc.Project = strings.TrimSpace(tp.Projects[0].Path)
	}
	if tc.Agent == "" && len(tp.ParticipantAgentIDs) > 0 {
		tc.Agent = strings.TrimSpace(tp.ParticipantAgentIDs[len(tp.ParticipantAgentIDs)-1])
	}
	if tc.Agent == "" && len(tp.PreferredAgentIDs) > 0 {
		tc.Agent = strings.TrimSpace(tp.PreferredAgentIDs[0])
	}
	return tc, nil
}

func (s *Server) memoryActor(r *http.Request) memory.Actor {
	actor := memory.Actor{Agent: strings.TrimSpace(r.Header.Get(memory.HeaderAgentID))}
	if topicID := strings.TrimSpace(r.Header.Get(memory.HeaderTopicID)); topicID != "" {
		if tc, err := s.resolveMemoryTopic(r.Context(), topicID); err == nil {
			actor.Project = tc.Project
		}
	}
	return actor
}

type memoryProviderPool struct {
	s *Server
}

func (p memoryProviderPool) ProviderBindings() []memory.ProviderOption {
	mgr := p.s.accounts
	if mgr == nil {
		return []memory.ProviderOption{}
	}
	raw := mgr.ProviderBindings()
	out := make([]memory.ProviderOption, 0, len(raw))
	for _, b := range raw {
		out = append(out, memory.ProviderOption{BindingID: b.BindingID, Label: b.Label, Models: b.Models})
	}
	return out
}

func (p memoryProviderPool) ResolveProviderBinding(bindingID string) (memory.ProviderConfig, error) {
	mgr := p.s.accounts
	if mgr == nil {
		return memory.ProviderConfig{}, errors.New("provider pool not initialized")
	}
	r, err := mgr.ResolveProviderBinding(bindingID)
	if err != nil {
		return memory.ProviderConfig{}, err
	}
	return memory.ProviderConfig{
		BindingID: r.BindingID,
		Label:     r.Label,
		BaseURL:   r.BaseURL,
		APIKey:    r.APIKey,
		Protocol:  r.Protocol,
		Models:    r.Models,
	}, nil
}

func (s *Server) registerMemoryRoutes() {
	s.mux.HandleFunc("POST /api/v1/memory/mcp", s.localMemoryOnly(s.handleMemoryMCP))
	s.mux.HandleFunc("GET /api/v1/memory/status", s.localMemoryOnly(s.handleMemoryStatus))
	s.mux.HandleFunc("PUT /api/v1/memory/config", s.localMemoryOnly(s.handleMemoryConfig))
	s.mux.HandleFunc("POST /api/v1/memory/enable-mcp", s.localMemoryOnly(s.handleMemoryEnableMCP))
	s.mux.HandleFunc("POST /api/v1/memory/uninstall", s.localMemoryOnly(s.handleMemoryUninstall))
	s.mux.HandleFunc("GET /api/v1/memory/items", s.localMemoryOnly(s.handleMemoryItems))
	s.mux.HandleFunc("PUT /api/v1/memory/items/{id}", s.localMemoryOnly(s.handleMemoryUpdateItem))
	s.mux.HandleFunc("DELETE /api/v1/memory/items/{id}", s.localMemoryOnly(s.handleMemoryDeleteItem))
	s.mux.HandleFunc("GET /api/v1/memory/dreams", s.localMemoryOnly(s.handleMemoryDreams))
	s.mux.HandleFunc("POST /api/v1/memory/dreams/{id}/rollback", s.localMemoryOnly(s.handleMemoryDreamRollback))
	s.mux.HandleFunc("POST /api/v1/memory/access", s.localMemoryOnly(s.handleMemoryAccess))
}

func (s *Server) localMemoryOnly(next http.HandlerFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if relay.IsRemoteTunnel(r.Context()) {
			writeErr(w, http.StatusForbidden, errors.New("memory API is local-only"))
			return
		}
		next(w, r)
	}
}

func (s *Server) memoryStatusPayload(ctx context.Context) (map[string]any, error) {
	st, err := s.memoryService().Status(ctx)
	if err != nil {
		return nil, err
	}
	return map[string]any{
		"installed":   st.Installed,
		"config":      st.Config,
		"providers":   st.Providers,
		"revocations": st.Revocations,
		"mcp": map[string]any{
			"command": s.browserBinPath(),
			"args":    []string{"mcp", "memory"},
		},
	}, nil
}

func writeMemoryError(w http.ResponseWriter, err error) {
	switch {
	case errors.Is(err, memory.ErrInvalid):
		writeErr(w, http.StatusBadRequest, err)
	case errors.Is(err, memory.ErrNotFound):
		writeErr(w, http.StatusNotFound, err)
	case errors.Is(err, memory.ErrConflict):
		writeErr(w, http.StatusConflict, err)
	case errors.Is(err, memory.ErrDenied):
		writeErr(w, http.StatusForbidden, err)
	default:
		writeErr(w, http.StatusInternalServerError, err)
	}
}

func (s *Server) handleMemoryMCP(w http.ResponseWriter, r *http.Request) {
	s.memoryService().ServeMCP(w, r, s.memoryActor(r))
}

func (s *Server) handleMemoryStatus(w http.ResponseWriter, r *http.Request) {
	payload, err := s.memoryStatusPayload(r.Context())
	if err != nil {
		writeMemoryError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, payload)
}

func (s *Server) handleMemoryConfig(w http.ResponseWriter, r *http.Request) {
	svc := s.memoryService()
	cfg, err := svc.GetConfig(r.Context())
	if err != nil {
		writeMemoryError(w, err)
		return
	}
	if err := json.NewDecoder(r.Body).Decode(&cfg); err != nil {
		writeErr(w, http.StatusBadRequest, errors.New("invalid config payload"))
		return
	}
	if _, err := svc.SetConfig(r.Context(), cfg); err != nil {
		writeMemoryError(w, err)
		return
	}
	payload, err := s.memoryStatusPayload(r.Context())
	if err != nil {
		writeMemoryError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, payload)
}

func (s *Server) handleMemoryEnableMCP(w http.ResponseWriter, r *http.Request) {
	mgr := s.libMgr()
	view, err := mgr.View()
	if err != nil {
		writeLibError(w, http.StatusInternalServerError, err.Error())
		return
	}
	var agents []string
	for _, srv := range view.MCP {
		if srv.Name == "clowder-memory" {
			agents = append([]string{}, srv.Agents...)
			break
		}
	}
	if len(agents) == 0 {
		for _, t := range view.Targets {
			if t.CanMCP {
				agents = append(agents, t.ID)
			}
		}
	}
	res, err := mgr.UpsertMCP(library.MCPServer{
		Name:      "clowder-memory",
		Transport: "stdio",
		Command:   s.browserBinPath(),
		Args:      []string{"mcp", "memory"},
		Agents:    agents,
		Local:     true,
		Disabled:  false,
		Note:      "猫咖内置长期记忆（独立 memory.db，按全局/项目/成员隔离，默认不开启自动提炼）",
	})
	if err != nil {
		writeLibError(w, http.StatusInternalServerError, err.Error())
		return
	}
	updatedView, err := mgr.View()
	if err != nil {
		writeLibError(w, http.StatusInternalServerError, err.Error())
		return
	}
	updatedView.Problems = res.Problems
	status, err := s.memoryStatusPayload(r.Context())
	if err != nil {
		writeMemoryError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"view":   updatedView,
		"sync":   res,
		"status": status,
	})
}

func (s *Server) handleMemoryUninstall(w http.ResponseWriter, r *http.Request) {
	mgr := s.libMgr()
	var syncRes library.SyncResult
	if view, err := mgr.View(); err != nil {
		writeLibError(w, http.StatusInternalServerError, err.Error())
		return
	} else {
		for _, m := range view.MCP {
			if m.Name == "clowder-memory" {
				if res, derr := mgr.DeleteMCP("clowder-memory"); derr == nil {
					syncRes = res
				} else {
					writeLibError(w, http.StatusInternalServerError, derr.Error())
					return
				}
				break
			}
		}
	}
	updatedView, err := mgr.View()
	if err != nil {
		writeLibError(w, http.StatusInternalServerError, err.Error())
		return
	}
	updatedView.Problems = syncRes.Problems
	status, err := s.memoryStatusPayload(r.Context())
	if err != nil {
		writeMemoryError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"view":   updatedView,
		"sync":   syncRes,
		"status": status,
	})
}

func (s *Server) handleMemoryItems(w http.ResponseWriter, r *http.Request) {
	items, err := s.memoryService().ListItems(r.Context(), r.URL.Query().Get("q"))
	if err != nil {
		writeMemoryError(w, err)
		return
	}
	if items == nil {
		items = []memory.ItemView{}
	}
	writeJSON(w, http.StatusOK, map[string]any{"items": items})
}

func (s *Server) handleMemoryUpdateItem(w http.ResponseWriter, r *http.Request) {
	id := strings.TrimSpace(r.PathValue("id"))
	if id == "" {
		writeErr(w, http.StatusBadRequest, errors.New("id is required"))
		return
	}
	var body struct {
		Text string `json:"text"`
		Kind string `json:"kind"`
	}
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
		writeErr(w, http.StatusBadRequest, errors.New("invalid item payload"))
		return
	}
	if err := s.memoryService().UpdateItem(r.Context(), id, body.Text, body.Kind); err != nil {
		writeMemoryError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

func (s *Server) handleMemoryDeleteItem(w http.ResponseWriter, r *http.Request) {
	id := strings.TrimSpace(r.PathValue("id"))
	if id == "" {
		writeErr(w, http.StatusBadRequest, errors.New("id is required"))
		return
	}
	if err := s.memoryService().DeleteItem(r.Context(), id); err != nil {
		writeMemoryError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

func (s *Server) handleMemoryDreams(w http.ResponseWriter, r *http.Request) {
	runs, err := s.memoryService().ListDreams(r.Context())
	if err != nil {
		writeMemoryError(w, err)
		return
	}
	if runs == nil {
		runs = []memory.DreamRunView{}
	}
	writeJSON(w, http.StatusOK, map[string]any{"runs": runs})
}

func (s *Server) handleMemoryDreamRollback(w http.ResponseWriter, r *http.Request) {
	id := strings.TrimSpace(r.PathValue("id"))
	if id == "" {
		writeErr(w, http.StatusBadRequest, errors.New("id is required"))
		return
	}
	if err := s.memoryService().RollbackDream(r.Context(), id); err != nil {
		writeMemoryError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

func (s *Server) canonicalMemoryProject(ctx context.Context, raw string) string {
	raw = strings.TrimSpace(raw)
	if raw == "" || s.store == nil {
		return raw
	}
	projects, err := s.store.ListProjects(ctx)
	if err != nil {
		return raw
	}
	for _, p := range projects {
		if p.ID == raw && strings.TrimSpace(p.Path) != "" {
			return strings.TrimSpace(p.Path)
		}
	}
	return raw
}

func (s *Server) handleMemoryAccess(w http.ResponseWriter, r *http.Request) {
	var body struct {
		ProjectID string `json:"projectId"`
		AgentID   string `json:"agentId"`
		Revoked   bool   `json:"revoked"`
	}
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
		writeErr(w, http.StatusBadRequest, errors.New("invalid access payload"))
		return
	}
	projectOwner := s.canonicalMemoryProject(r.Context(), body.ProjectID)
	if err := s.memoryService().SetAccess(r.Context(), projectOwner, body.AgentID, body.Revoked); err != nil {
		writeMemoryError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}
