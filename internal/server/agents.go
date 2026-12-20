package server

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"strings"

	"github.com/meow-club/clowder-ai-air/internal/accounts"
	"github.com/meow-club/clowder-ai-air/internal/engine"
	"github.com/meow-club/clowder-ai-air/internal/i18n"
	"github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

var errAgentNameConflict = errors.New("agent name conflict")

type agentNameConflictError struct {
	msg string
}

func (e agentNameConflictError) Error() string { return e.msg }
func (e agentNameConflictError) Unwrap() error { return errAgentNameConflict }

func (s *Server) handleListAgents(w http.ResponseWriter, r *http.Request) {
	agents, err := s.listResolvedAgents(r.Context())
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"agents": agents})
}

func normalizeAgentTier(a *store.Agent) error {
	switch a.CodexServiceTier {
	case "", "default", "priority":
	default:
		return errors.New("invalid codexServiceTier")
	}
	if a.Adapter != "codex" {
		a.CodexServiceTier = ""
	}
	return nil
}

func normalizeAgentNameKey(raw string) string {
	return strings.ToLower(strings.TrimSpace(strings.TrimPrefix(strings.TrimSpace(raw), "@")))
}

func agentIdentityKeys(a store.Agent) []string {
	var out []string
	seen := map[string]bool{}
	for _, raw := range []string{a.DisplayName, a.Name} {
		if k := normalizeAgentNameKey(raw); k != "" && !seen[k] {
			seen[k] = true
			out = append(out, k)
		}
	}
	return out
}

func (s *Server) validateAgentNameUnique(ctx context.Context, candidate store.Agent, excludeID string, style store.UIStyle, loc i18n.Locale) error {
	resolvedCand := store.ResolveAgentForStyleAndLocale(candidate, style, loc)
	candKeys := agentIdentityKeys(resolvedCand)
	if len(candKeys) == 0 {
		return nil
	}
	existing, err := s.store.ListAgents(ctx)
	if err != nil {
		return err
	}
	for _, other := range existing {
		if excludeID != "" && other.ID == excludeID {
			continue
		}
		resolvedOther := store.ResolveAgentForStyleAndLocale(other, style, loc)
		otherKeys := map[string]bool{}
		for _, k := range agentIdentityKeys(resolvedOther) {
			otherKeys[k] = true
		}
		for _, ck := range candKeys {
			if otherKeys[ck] {
				label := strings.TrimSpace(resolvedCand.DisplayName)
				if normalizeAgentNameKey(label) != ck {
					label = strings.TrimSpace(resolvedCand.Name)
				}
				if label == "" {
					label = ck
				}
				return agentNameConflictError{
					msg: i18n.Pick(loc,
						fmt.Sprintf("成员名称「%s」已存在，请换一个名称", label),
						fmt.Sprintf("Member name %q already exists. Please choose another name.", label),
					),
				}
			}
		}
	}
	return nil
}

func (s *Server) handleCreateAgent(w http.ResponseWriter, r *http.Request) {
	var in store.Agent
	if err := decodeJSON(r, &in); err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	in.Name = strings.TrimSpace(in.Name)
	in.DisplayName = strings.TrimSpace(in.DisplayName)
	if in.Name == "" {
		writeErr(w, http.StatusBadRequest, errors.New("name is required"))
		return
	}
	if in.DisplayName == "" {
		in.DisplayName = in.Name
	}
	if _, err := s.runners.Get(in.Adapter); err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	if err := normalizeAgentTier(&in); err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	if err := s.validateAgentAccountBinding(r.Context(), in.Adapter, in.AccountID); err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	// If the caller creates a default-following member (customName == false) with a built-in
	// adapter, normalize the persisted canonical name to the adapter's minimal starter name.
	if !in.CustomName {
		if minName := store.MinimalAdapterName(in.Adapter); minName != "" {
			in.Name = minName
			in.DisplayName = minName
		}
	}
	style, _ := s.store.GetUIStyle(r.Context())
	loc := s.store.GetResolvedLocale(r.Context())
	if err := s.validateAgentNameUnique(r.Context(), in, "", style, loc); err != nil {
		if errors.Is(err, errAgentNameConflict) {
			writeErr(w, http.StatusConflict, err)
		} else {
			writeErr(w, http.StatusInternalServerError, err)
		}
		return
	}
	created, err := s.store.CreateAgent(r.Context(), in)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err)
		return
	}
	s.publishAgentsChanged(r.Context(), nil)
	writeJSON(w, http.StatusCreated, s.resolveAgentWithReadiness(r.Context(), created, style))
}

func (s *Server) handleSyncDetectedAgents(w http.ResponseWriter, r *http.Request) {
	var body struct {
		Adapters []string `json:"adapters"`
	}
	if r.Body != nil {
		_ = json.NewDecoder(io.LimitReader(r.Body, 64*1024)).Decode(&body)
	}

	runtime.HydrateProcessPATH(true)
	var (
		ready     []string
		installed []string
		unauth    []string
		target    []string
	)
	if len(body.Adapters) > 0 {
		// Explicit user pick in Settings: allow adding any locally installed adapter requested.
		installed = runtime.DetectInstalledAdapters()
		if installed == nil {
			installed = []string{}
		}
		ready = installed
		unauth = []string{}
		installedSet := make(map[string]bool, len(installed))
		for _, id := range installed {
			installedSet[id] = true
		}
		target = make([]string, 0, len(body.Adapters))
		for _, id := range body.Adapters {
			id = strings.ToLower(strings.TrimSpace(id))
			if installedSet[id] {
				target = append(target, id)
			}
		}
	} else {
		// Automatic scan: only provision adapters that are installed AND not explicitly logged out / missing API key.
		ready, installed, unauth = runtime.DetectReadyAdapters(r.Context())
		target = ready
	}

	created, err := s.store.SyncInstalledAgents(r.Context(), target)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err)
		return
	}
	style, _ := s.store.GetUIStyle(r.Context())
	resolvedCreated := s.EvaluateAgentsReadiness(r.Context(), store.ResolveAgentsForStyle(created, style))
	agents, err := s.listResolvedAgents(r.Context())
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err)
		return
	}

	// Refresh cached harness metadata asynchronously so version/models/auth reflect latest state.
	go func() {
		_, _ = s.getHarnesses(context.Background(), true)
	}()

	if len(created) > 0 {
		s.publishAgentsChanged(r.Context(), agents)
	}

	writeJSON(w, http.StatusOK, map[string]any{
		"created":                resolvedCreated,
		"agents":                 agents,
		"installedAdapters":      installed,
		"readyAdapters":          ready,
		"skippedUnauthenticated": unauth,
	})
}

func (s *Server) handleReorderAgents(w http.ResponseWriter, r *http.Request) {
	var body struct {
		IDs []string `json:"ids"`
	}
	if err := decodeJSON(r, &body); err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	if len(body.IDs) == 0 {
		writeErr(w, http.StatusBadRequest, errors.New("ids is required"))
		return
	}
	if err := s.store.ReorderAgents(r.Context(), body.IDs); err != nil {
		writeErr(w, http.StatusInternalServerError, err)
		return
	}
	agents, err := s.listResolvedAgents(r.Context())
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err)
		return
	}
	s.publishAgentsChanged(r.Context(), agents)
	writeJSON(w, http.StatusOK, map[string]any{"agents": agents})
}

func (s *Server) publishAgentsChanged(ctx context.Context, resolved []store.Agent) {
	if s.engine == nil {
		return
	}
	if resolved == nil {
		var err error
		resolved, err = s.listResolvedAgents(ctx)
		if err != nil {
			return
		}
	}
	s.engine.Broker().Publish(engine.GlobalTopicKey, engine.SSEEvent{
		Type: "agents_changed",
		Data: map[string]any{"agents": resolved},
	})
}

type agentUpdatePayload struct {
	store.Agent
	ResetDefaultName bool `json:"resetDefaultName"`
}

func (s *Server) handleUpdateAgent(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	existing, err := s.store.GetAgent(r.Context(), id)
	if errors.Is(err, store.ErrNotFound) {
		writeErr(w, http.StatusNotFound, err)
		return
	}
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err)
		return
	}

	rawBody, err := io.ReadAll(io.LimitReader(r.Body, 1<<20))
	if err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	var rawFields map[string]json.RawMessage
	if err := json.Unmarshal(rawBody, &rawFields); err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	var req agentUpdatePayload
	if err := json.Unmarshal(rawBody, &req); err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}

	patch, err := s.prepareAgentPatch(r.Context(), existing, req, rawFields)
	if err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}

	style, _ := s.store.GetUIStyle(r.Context())
	loc := s.store.GetResolvedLocale(r.Context())
	resolvedExisting := store.ResolveAgentForStyleAndLocale(existing, style, loc)
	applyAgentUpdateNaming(&patch, existing, req, rawFields, resolvedExisting)

	resolvedPatch := store.ResolveAgentForStyleAndLocale(patch, style, loc)
	nameChanged := normalizeAgentNameKey(resolvedPatch.Name) != normalizeAgentNameKey(resolvedExisting.Name) ||
		normalizeAgentNameKey(resolvedPatch.DisplayName) != normalizeAgentNameKey(resolvedExisting.DisplayName)
	if nameChanged {
		if err := s.validateAgentNameUnique(r.Context(), patch, existing.ID, style, loc); err != nil {
			if errors.Is(err, errAgentNameConflict) {
				writeErr(w, http.StatusConflict, err)
			} else {
				writeErr(w, http.StatusInternalServerError, err)
			}
			return
		}
	}

	updated, err := s.store.UpdateAgent(r.Context(), patch)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err)
		return
	}
	if updated.AccountID != existing.AccountID || updated.Adapter != existing.Adapter {
		_ = s.store.ClearAllAgentSessions(r.Context(), updated.ID)
	}
	s.publishAgentsChanged(r.Context(), nil)
	writeJSON(w, http.StatusOK, s.resolveAgentWithReadiness(r.Context(), updated, style))
}

func (s *Server) prepareAgentPatch(
	ctx context.Context,
	existing store.Agent,
	req agentUpdatePayload,
	rawFields map[string]json.RawMessage,
) (store.Agent, error) {
	_, hasNameField := rawFields["name"]
	_, hasDisplayNameField := rawFields["displayName"]

	patch := req.Agent
	patch.ID = existing.ID
	// Member profile is updated independently via PATCH /api/v1/agents/{id}/profile so
	// routine config saves never overwrite fresh background profile updates.
	patch.Profile = existing.Profile
	if !hasNameField || strings.TrimSpace(patch.Name) == "" {
		patch.Name = existing.Name
	} else {
		patch.Name = strings.TrimSpace(patch.Name)
	}
	if !hasDisplayNameField || strings.TrimSpace(patch.DisplayName) == "" {
		patch.DisplayName = existing.DisplayName
	} else {
		patch.DisplayName = strings.TrimSpace(patch.DisplayName)
	}
	if patch.Color == "" {
		patch.Color = existing.Color
	}
	if patch.Adapter == "" {
		patch.Adapter = existing.Adapter
	}
	if _, err := s.runners.Get(patch.Adapter); err != nil {
		return store.Agent{}, err
	}
	if _, ok := rawFields["codexServiceTier"]; !ok {
		patch.CodexServiceTier = existing.CodexServiceTier
	}
	if err := normalizeAgentTier(&patch); err != nil {
		return store.Agent{}, err
	}
	// Switching harness clears any stale account binding unless the caller passed a valid account for the new adapter.
	if patch.Adapter != existing.Adapter && strings.TrimSpace(patch.AccountID) == existing.AccountID {
		patch.AccountID = ""
	}
	if err := s.validateAgentAccountBinding(ctx, patch.Adapter, patch.AccountID); err != nil {
		return store.Agent{}, err
	}
	return patch, nil
}

func applyAgentUpdateNaming(
	patch *store.Agent,
	existing store.Agent,
	req agentUpdatePayload,
	rawFields map[string]json.RawMessage,
	resolvedExisting store.Agent,
) {
	_, hasNameField := rawFields["name"]
	_, hasDisplayNameField := rawFields["displayName"]
	var explicitCustomName *bool
	if rawCN, ok := rawFields["customName"]; ok && strings.TrimSpace(string(rawCN)) != "null" {
		var b bool
		if err := json.Unmarshal(rawCN, &b); err == nil {
			explicitCustomName = &b
		}
	}
	nameSubmitted := (hasNameField && strings.TrimSpace(req.Agent.Name) != "") ||
		(hasDisplayNameField && strings.TrimSpace(req.Agent.DisplayName) != "")
	if req.ResetDefaultName || (explicitCustomName != nil && !*explicitCustomName) {
		patch.CustomName = false
		if minName := store.MinimalAdapterName(patch.Adapter); minName != "" {
			patch.Name = minName
			patch.DisplayName = minName
		}
	} else if explicitCustomName != nil && *explicitCustomName {
		// Honor explicit rename intent unconditionally (e.g. renaming "Inky" to "砚砚" in English UI).
		patch.CustomName = true
	} else if !existing.CustomName {
		// Keep default-following semantics when the caller omitted name fields or echoed back
		// the currently active resolved name unchanged.
		unchangedResolved := patch.DisplayName == resolvedExisting.DisplayName && patch.Name == resolvedExisting.Name
		if !nameSubmitted || unchangedResolved {
			patch.CustomName = false
			if minName := store.MinimalAdapterName(patch.Adapter); minName != "" {
				patch.Name = minName
				patch.DisplayName = minName
			} else {
				patch.Name = existing.Name
				patch.DisplayName = existing.DisplayName
			}
		} else {
			patch.CustomName = true
		}
	} else {
		patch.CustomName = true
	}
}

func (s *Server) handleUpdateAgentProfile(w http.ResponseWriter, r *http.Request) {
	id := strings.TrimSpace(r.PathValue("id"))
	var patch store.AgentProfilePatch
	if err := decodeJSON(r, &patch); err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	if strings.EqualFold(strings.TrimSpace(r.Header.Get("X-Clowder-Actor")), "agent") {
		patch.ByAgent = true
	}
	var before store.Agent
	var hasBefore bool
	if patch.ByAgent && s.companion != nil {
		if prev, err := s.store.GetAgent(r.Context(), id); err == nil {
			before = prev
			hasBefore = true
		}
	}
	updated, err := s.store.UpdateAgentProfile(r.Context(), id, patch)
	if err != nil {
		switch {
		case errors.Is(err, store.ErrNotFound):
			writeErr(w, http.StatusNotFound, err)
		case errors.Is(err, store.ErrAgentProfileLocked):
			writeErr(w, http.StatusLocked, err)
		default:
			writeErr(w, http.StatusInternalServerError, err)
		}
		return
	}
	if patch.ByAgent && !patch.Clear && s.companion != nil && (!hasBefore || agentProfileContentChanged(before.Profile, updated.Profile)) {
		s.companion.RecordAgentProfileUpdated(updated.ID)
	}
	style, _ := s.store.GetUIStyle(r.Context())
	s.publishAgentsChanged(r.Context(), nil)
	writeJSON(w, http.StatusOK, s.resolveAgentWithReadiness(r.Context(), updated, style))
}

func agentProfileContentChanged(prev, next store.AgentProfile) bool {
	if prev.Summary != next.Summary ||
		prev.Strengths != next.Strengths ||
		prev.Cautions != next.Cautions ||
		prev.Personality != next.Personality ||
		prev.Moments != next.Moments ||
		len(prev.Sources) != len(next.Sources) {
		return true
	}
	for i := range prev.Sources {
		if prev.Sources[i] != next.Sources[i] {
			return true
		}
	}
	return false
}

func (s *Server) validateAgentAccountBinding(ctx context.Context, adapter, accountID string) error {
	accountID = strings.TrimSpace(accountID)
	if accountID == "" || s.accounts == nil {
		return nil
	}
	acc, ok := s.accounts.GetAccountView(ctx, accountID)
	if !ok {
		return errors.New("所选账号不存在或已被移除")
	}
	if strings.HasPrefix(accountID, accounts.ProviderKeyBindingPrefix) {
		adp := strings.ToLower(strings.TrimSpace(adapter))
		for _, cap := range s.accounts.Capabilities() {
			if cap.ID == adp && cap.AcceptsAPIProviders {
				return nil
			}
		}
		return errors.New("当前 CLI 不支持绑定 API 服务商密钥")
	}
	if !strings.EqualFold(acc.Adapter, strings.TrimSpace(adapter)) {
		return errors.New("所选账号与当前 CLI 不匹配")
	}
	return nil
}

func (s *Server) handleDeleteAgent(w http.ResponseWriter, r *http.Request) {
	err := s.store.DeleteAgent(r.Context(), r.PathValue("id"))
	if errors.Is(err, store.ErrNotFound) {
		writeErr(w, http.StatusNotFound, err)
		return
	}
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err)
		return
	}
	s.publishAgentsChanged(r.Context(), nil)
	w.WriteHeader(http.StatusNoContent)
}
