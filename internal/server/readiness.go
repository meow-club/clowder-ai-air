package server

import (
	"context"
	"strings"

	"github.com/meow-club/clowder-ai-air/internal/i18n"
	"github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

type agentAuthFailureKey struct {
	adapter   string
	accountID string
	memberID  string
	provider  string
}

func makeAuthFailureKey(adapter, accountID string) agentAuthFailureKey {
	return agentAuthFailureKey{
		adapter:   strings.ToLower(strings.TrimSpace(adapter)),
		accountID: strings.TrimSpace(accountID),
	}
}

func memberFailureKey(a store.Agent) agentAuthFailureKey {
	k := makeAuthFailureKey(a.Adapter, a.AccountID)
	if k.adapter == "deepseek" && k.accountID == "" {
		k.memberID = a.ID
		k.provider = runtime.DSHModelTupleProvider(a.Model)
	}
	return k
}

func isBuiltinAdapter(adapter string) bool {
	_, ok := runtime.FindSpec(adapter)
	return ok
}

// EvaluateAgentsReadiness annotates resolved agents with runtime readiness metadata
// (`RuntimeUnavailable` / `RuntimeUnavailableReason`).
// Policy: conservatively keep `unknown` states callable (e.g. offline/probe timeout/unwarmed cache),
// and mark an agent unavailable only when its CLI is confirmed missing, logged out / missing API key,
// vault-lapsed, or hit a confirmed runtime auth failure.
func (s *Server) EvaluateAgentsReadiness(ctx context.Context, agents []store.Agent) []store.Agent {
	if s == nil || len(agents) == 0 {
		return agents
	}
	loc := i18n.LocaleZhCN
	if s.store != nil {
		loc = s.store.GetResolvedLocale(ctx)
	}
	harnessMap := s.snapshotHarnessesMap()
	failures := s.snapshotAuthFailures()

	out := make([]store.Agent, len(agents))
	for i, a := range agents {
		out[i] = s.evaluateSingleAgentReadiness(a, loc, harnessMap, failures)
	}
	return out
}

func (s *Server) snapshotHarnessesMap() map[string]runtime.DetectedHarness {
	s.harnessesMu.Lock()
	defer s.harnessesMu.Unlock()
	if len(s.harnessesCache) == 0 {
		return nil
	}
	m := make(map[string]runtime.DetectedHarness, len(s.harnessesCache))
	for _, h := range s.harnessesCache {
		m[strings.ToLower(strings.TrimSpace(h.ID))] = h
	}
	return m
}

func (s *Server) snapshotAuthFailures() map[agentAuthFailureKey]string {
	s.authFailureMu.RLock()
	defer s.authFailureMu.RUnlock()
	if len(s.runtimeAuthFailures) == 0 {
		return nil
	}
	m := make(map[agentAuthFailureKey]string, len(s.runtimeAuthFailures))
	for k, v := range s.runtimeAuthFailures {
		m[k] = v
	}
	return m
}

func (s *Server) evaluateSingleAgentReadiness(
	a store.Agent,
	loc i18n.Locale,
	harnessMap map[string]runtime.DetectedHarness,
	failures map[agentAuthFailureKey]string,
) store.Agent {
	a.RuntimeUnavailable = false
	a.RuntimeUnavailableReason = ""
	adapter := strings.ToLower(strings.TrimSpace(a.Adapter))
	if !isBuiltinAdapter(adapter) {
		return a
	}
	if harnessMap != nil {
		if h, ok := harnessMap[adapter]; ok && !h.Installed {
			a.RuntimeUnavailable = true
			a.RuntimeUnavailableReason = i18n.Pick(loc, "CLI 未安装", "CLI not installed")
			return a
		}
	}

	// Explicit account / API provider key binding overrides host default login state.
	if strings.TrimSpace(a.AccountID) != "" {
		if s.accounts != nil {
			if st := s.accounts.CheckAgentAccountReadiness(adapter, a.AccountID); st.ExplicitlyInvalid {
				a.RuntimeUnavailable = true
				a.RuntimeUnavailableReason = st.Reason
				return a
			}
		}
		if reason, failed := failures[makeAuthFailureKey(adapter, a.AccountID)]; failed {
			a.RuntimeUnavailable = true
			a.RuntimeUnavailableReason = reason
		}
		return a
	}

	// Default (unbound) member: consult cached CLI auth probe, vault lapsed state, and live turn auth failures.
	if harnessMap != nil {
		if h, ok := harnessMap[adapter]; ok && h.AuthStatus == runtime.AuthStateLoggedOut {
			reason := strings.TrimSpace(h.AuthDetail)
			if reason == "" {
				reason = i18n.Pick(loc, "未登录或未配置有效凭证", "Not signed in or missing valid credentials")
			}
			a.RuntimeUnavailable = true
			a.RuntimeUnavailableReason = reason
			return a
		}
	}
	h := harnessMap[adapter]
	providerReady := h.AuthStatus == runtime.AuthStateLoggedIn && strings.TrimSpace(h.AuthProvider) != ""
	if s.accounts != nil && !providerReady {
		if st := s.accounts.CheckAgentAccountReadiness(adapter, ""); st.ExplicitlyInvalid {
			a.RuntimeUnavailable = true
			a.RuntimeUnavailableReason = st.Reason
			return a
		}
	}
	if reason, failed := failures[memberFailureKey(a)]; failed {
		a.RuntimeUnavailable = true
		a.RuntimeUnavailableReason = reason
	}
	return a
}

// ReportAgentAuthFailure records a confirmed runtime auth/missing-key failure for an agent
// and immediately broadcasts updated agent readiness over SSE.
func (s *Server) ReportAgentAuthFailure(agent store.Agent, reason string) {
	if s == nil {
		return
	}
	adapter := strings.ToLower(strings.TrimSpace(agent.Adapter))
	if !isBuiltinAdapter(adapter) {
		return
	}
	reason = strings.TrimSpace(reason)
	if reason == "" {
		loc := i18n.LocaleZhCN
		if s.store != nil {
			loc = s.store.GetResolvedLocale(context.Background())
		}
		reason = i18n.Pick(loc, "未登录或凭证无效", "Not signed in or invalid credentials")
	}
	key := memberFailureKey(agent)
	s.authFailureMu.Lock()
	if s.runtimeAuthFailures == nil {
		s.runtimeAuthFailures = map[agentAuthFailureKey]string{}
	}
	prev, existed := s.runtimeAuthFailures[key]
	s.runtimeAuthFailures[key] = reason
	s.authFailureMu.Unlock()

	if !existed || prev != reason {
		s.publishAgentsChanged(context.Background(), nil)
	}
}

// ClearAgentAuthFailure removes any recorded runtime auth failure for an agent after a successful turn.
func (s *Server) ClearAgentAuthFailure(agent store.Agent) {
	if s == nil {
		return
	}
	key := memberFailureKey(agent)
	s.authFailureMu.Lock()
	_, existed := s.runtimeAuthFailures[key]
	if existed {
		delete(s.runtimeAuthFailures, key)
	}
	s.authFailureMu.Unlock()

	if existed {
		s.publishAgentsChanged(context.Background(), nil)
	}
}

// ClearAdapterAuthFailures drops runtime auth failures for an adapter (or all adapters when empty)
// after credentials, accounts, or API providers change.
func (s *Server) ClearAdapterAuthFailures(adapter string) bool {
	if s == nil {
		return false
	}
	needle := strings.ToLower(strings.TrimSpace(adapter))
	s.authFailureMu.Lock()
	changed := false
	for k := range s.runtimeAuthFailures {
		if needle == "" || k.adapter == needle {
			delete(s.runtimeAuthFailures, k)
			changed = true
		}
	}
	s.authFailureMu.Unlock()
	return changed
}

func (s *Server) listResolvedAgents(ctx context.Context) ([]store.Agent, error) {
	agents, err := s.store.ListResolvedAgents(ctx)
	if err != nil {
		return nil, err
	}
	return s.EvaluateAgentsReadiness(ctx, agents), nil
}

func (s *Server) resolveAgentWithReadiness(ctx context.Context, a store.Agent, style store.UIStyle) store.Agent {
	loc := s.store.GetResolvedLocale(ctx)
	resolved := store.ResolveAgentForStyleAndLocale(a, style, loc)
	if evaluated := s.EvaluateAgentsReadiness(ctx, []store.Agent{resolved}); len(evaluated) == 1 {
		return evaluated[0]
	}
	return resolved
}
