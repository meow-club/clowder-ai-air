package server

import (
	"context"
	"encoding/json"
	"errors"
	"log"
	"net/http"
	goruntime "runtime"
	"sort"
	"strconv"
	"strings"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/engine"
	"github.com/meow-club/clowder-ai-air/internal/i18n"
	"github.com/meow-club/clowder-ai-air/internal/procutil"
	"github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

func (s *Server) handleHealth(w http.ResponseWriter, r *http.Request) {
	adapters := s.runners.Adapters()
	sort.Strings(adapters)
	resp := map[string]any{
		"status":   "ok",
		"adapters": adapters,
		"os":       goruntime.GOOS,
	}
	if s.version != "" {
		resp["version"] = s.version
	}
	policy := s.currentHostRelayPolicy()
	if s.relay != nil {
		policy = s.relay.Policy()
	}
	if policy.DisableRemoteDevices {
		resp["remoteDevicesDisabled"] = true
	}
	if policy.DisablePublicRelay {
		resp["publicRelayDisabled"] = true
	}
	writeJSON(w, http.StatusOK, resp)
}

func (s *Server) handleSearch(w http.ResponseWriter, r *http.Request) {
	q := strings.TrimSpace(r.URL.Query().Get("q"))
	limit := 30
	if raw := strings.TrimSpace(r.URL.Query().Get("limit")); raw != "" {
		if n, err := strconv.Atoi(raw); err == nil && n > 0 {
			limit = n
		}
	}
	res, err := s.store.Search(r.Context(), store.SearchOptions{
		Query:     q,
		ProjectID: strings.TrimSpace(r.URL.Query().Get("project_id")),
		TopicID:   strings.TrimSpace(r.URL.Query().Get("topic_id")),
		Channel:   strings.TrimSpace(r.URL.Query().Get("channel")),
		Archived:  strings.TrimSpace(r.URL.Query().Get("archived")),
		Limit:     limit,
	})
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err)
		return
	}
	writeJSON(w, http.StatusOK, res)
}

// triggerAsyncHarnessRefresh schedules a tracked background harness refresh that is
// cancelled and reaped when Server.Close() runs.
func (s *Server) triggerAsyncHarnessRefresh(refresh bool, timeout time.Duration) {
	s.lifeMu.Lock()
	if s.lifeClosed {
		s.lifeMu.Unlock()
		return
	}
	parent := s.lifeCtx
	s.bgWG.Add(1)
	s.lifeMu.Unlock()

	go func() {
		defer s.bgWG.Done()
		ctx, cancel := context.WithTimeout(parent, timeout)
		defer cancel()
		_, _ = s.getHarnesses(ctx, refresh)
	}()
}

// WarmHarnesses asynchronously primes the local harness & model cache after startup.
func (s *Server) WarmHarnesses(ctx context.Context) {
	s.lifeMu.Lock()
	if s.lifeClosed {
		s.lifeMu.Unlock()
		return
	}
	lifeCtx := s.lifeCtx
	s.bgWG.Add(1)
	s.lifeMu.Unlock()

	go func() {
		defer s.bgWG.Done()
		if ctx == nil {
			ctx = lifeCtx
		} else {
			var cancel context.CancelFunc
			ctx, cancel = context.WithCancel(ctx)
			stop := context.AfterFunc(lifeCtx, cancel)
			defer stop()
			defer cancel()
		}
		_, _ = s.getHarnesses(ctx, false)
	}()
}

func (s *Server) getHarnesses(ctx context.Context, refresh bool) ([]runtime.DetectedHarness, error) {
	return s.getHarnessesWithOptions(ctx, refresh, true)
}

func (s *Server) getHarnessesWithOptions(ctx context.Context, refresh bool, autoProvision bool) ([]runtime.DetectedHarness, error) {
	for {
		s.harnessesMu.Lock()
		if !refresh && len(s.harnessesCache) > 0 {
			cached := s.harnessesCache
			s.harnessesMu.Unlock()
			return cached, nil
		}
		if ch := s.harnessesInFlight; ch != nil {
			s.harnessesMu.Unlock()
			select {
			case <-ch:
				// Another caller finished probing; re-check cache.
				refresh = false
				continue
			case <-ctx.Done():
				return nil, ctx.Err()
			}
		}
		ch := make(chan struct{})
		s.harnessesInFlight = ch
		s.harnessesMu.Unlock()

		return s.probeAndCacheHarnesses(refresh, autoProvision, ch)
	}
}

func (s *Server) probeAndCacheHarnesses(refresh bool, autoProvision bool, inFlightCh chan struct{}) ([]runtime.DetectedHarness, error) {
	finishInFlight := func() {
		s.harnessesInFlight = nil
		close(inFlightCh)
	}
	if refresh {
		runtime.HydrateProcessPATH(true)
		if s.accounts != nil {
			s.accounts.InvalidateCache()
		}
	}
	// Use a server-scoped bounded context so one cancelled HTTP tab does not abort shared warmup,
	// while Server.Close() cancels and reaps in-flight CLI probe subprocesses promptly.
	baseCtx := s.lifeCtx
	if baseCtx == nil {
		baseCtx = context.Background()
	}
	if err := baseCtx.Err(); err != nil {
		s.harnessesMu.Lock()
		finishInFlight()
		s.harnessesMu.Unlock()
		return nil, err
	}
	probeCtx, cancel := context.WithTimeout(baseCtx, 15*time.Second)
	detect := runtime.DetectLocalHarnesses
	if s.detectHarnessesFn != nil {
		detect = s.detectHarnessesFn
	}
	detected := detect(probeCtx)
	cancel()
	if err := baseCtx.Err(); err != nil {
		s.harnessesMu.Lock()
		finishInFlight()
		s.harnessesMu.Unlock()
		return nil, err
	}

	s.harnessesMu.Lock()
	preserveCachedLiveModels(detected, s.harnessesCache)
	s.harnessesCache = detected
	finishInFlight()
	s.harnessesMu.Unlock()
	for _, h := range detected {
		if h.Installed && h.AuthStatus == runtime.AuthStateLoggedIn {
			s.ClearAdapterAuthFailures(h.ID)
		}
	}
	s.syncNewLibraryTargets()
	if autoProvision {
		s.maybeAutoProvisionAgents(baseCtx, readyAdaptersFromHarnesses(detected))
		s.publishAgentsChanged(context.Background(), nil)
	}
	return detected, nil
}

func (s *Server) lifeCtxOrBg() context.Context {
	if s != nil && s.lifeCtx != nil {
		return s.lifeCtx
	}
	return context.Background()
}

func readyAdaptersFromHarnesses(detected []runtime.DetectedHarness) []string {
	ready := make([]string, 0, len(detected))
	for _, h := range detected {
		if !h.Installed || h.AuthStatus != runtime.AuthStateLoggedIn {
			continue
		}
		if h.CompatStatus != runtime.CompatStatusCompatible {
			continue
		}
		ready = append(ready, h.ID)
	}
	return ready
}

func (s *Server) isAdapterCompatibleForProvision(adapter string) bool {
	adp := strings.ToLower(strings.TrimSpace(adapter))
	if adp == "" {
		return false
	}
	if hm := s.snapshotHarnessesMap(); hm != nil {
		if h, ok := hm[adp]; ok {
			return h.Installed && h.CompatStatus == runtime.CompatStatusCompatible
		}
	}
	return false
}

// maybeAutoProvisionAgents idempotently seeds starter agents on a blank install
// strictly when agents == 0 and agents_auto_seeded != "1".
func (s *Server) maybeAutoProvisionAgents(ctx context.Context, readyAdapters []string) int {
	return s.maybeAutoProvisionAgentsWithAccounts(ctx, readyAdapters, nil)
}

func (s *Server) maybeAutoProvisionAgentsWithAccounts(ctx context.Context, readyAdapters []string, accountByAdapter map[string]string) int {
	if s == nil || s.store == nil || len(readyAdapters) == 0 {
		return 0
	}
	if ctx == nil {
		ctx = context.Background()
	}
	if ctx.Err() != nil {
		return 0
	}
	s.autoProvisionMu.Lock()
	defer s.autoProvisionMu.Unlock()
	created, err := s.store.AutoProvisionAgentsWithAccounts(ctx, readyAdapters, accountByAdapter)
	if err != nil {
		log.Printf("warn: auto-provision agents: %v", err)
		return 0
	}
	return len(created)
}

func (s *Server) maybeAutoProvisionForAdapter(ctx context.Context, adapter string) int {
	return s.maybeAutoProvisionForAdaptersWithAccounts(ctx, []string{adapter}, nil)
}

func (s *Server) maybeAutoProvisionForAdapterWithAccount(ctx context.Context, adapter, accountID string) int {
	adp := strings.ToLower(strings.TrimSpace(adapter))
	var bindings map[string]string
	if adp != "" && strings.TrimSpace(accountID) != "" {
		bindings = map[string]string{adp: strings.TrimSpace(accountID)}
	}
	return s.maybeAutoProvisionForAdaptersWithAccounts(ctx, []string{adp}, bindings)
}

func (s *Server) maybeAutoProvisionForAdaptersWithAccounts(ctx context.Context, adapters []string, accountByAdapter map[string]string) int {
	if s == nil || s.store == nil || len(adapters) == 0 {
		return 0
	}
	seen := make(map[string]bool, len(adapters))
	installed := make([]string, 0, len(adapters))
	for _, raw := range adapters {
		adp := strings.ToLower(strings.TrimSpace(raw))
		if adp == "" || seen[adp] {
			continue
		}
		seen[adp] = true
		if s.isAdapterCompatibleForProvision(adp) {
			installed = append(installed, adp)
		}
	}
	return s.maybeAutoProvisionAgentsWithAccounts(ctx, installed, accountByAdapter)
}

func preserveCachedLiveModels(detected, cached []runtime.DetectedHarness) {
	if len(cached) == 0 {
		return
	}
	prevByID := make(map[string]runtime.DetectedHarness, len(cached))
	for _, prev := range cached {
		prevByID[prev.ID] = prev
	}
	for i := range detected {
		cur := detected[i]
		if cur.ModelsSource == "live" || !cur.Installed {
			continue
		}
		if cur.CompatStatus == runtime.CompatStatusOutdated || cur.CompatStatus == runtime.CompatStatusIncompatible {
			continue
		}
		if prev, ok := prevByID[cur.ID]; ok && prev.Installed && prev.ModelsSource == "live" &&
			procutil.SamePath(prev.Path, cur.Path) && prev.Version == cur.Version {
			detected[i].Models = prev.Models
			detected[i].ModelOptions = prev.ModelOptions
			detected[i].ModelsSource = prev.ModelsSource
			detected[i].DefaultModel = prev.DefaultModel
			detected[i].DefaultModelLabel = prev.DefaultModelLabel
			detected[i].DefaultEffortLevels = prev.DefaultEffortLevels
			detected[i].DefaultEffort = prev.DefaultEffort
		}
	}
}

func (s *Server) handleListHarnesses(w http.ResponseWriter, r *http.Request) {
	refresh := r.URL.Query().Get("refresh") == "1" || r.URL.Query().Get("refresh") == "true"

	detected, err := s.getHarnesses(r.Context(), refresh)
	if err != nil {
		writeErr(w, http.StatusRequestTimeout, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"harnesses": detected})
}

func (s *Server) lookupDefaultEffort(_ context.Context, adapter, model string) string {
	adapter = strings.TrimSpace(adapter)
	model = strings.TrimSpace(model)
	if adapter == "" || strings.EqualFold(adapter, "mock") {
		return ""
	}
	s.harnessesMu.Lock()
	cached := s.harnessesCache
	s.harnessesMu.Unlock()
	for _, h := range cached {
		if !strings.EqualFold(h.ID, adapter) {
			continue
		}
		if model != "" {
			for _, opt := range h.ModelOptions {
				if strings.EqualFold(opt.ID, model) && strings.TrimSpace(opt.DefaultEffort) != "" {
					return strings.TrimSpace(opt.DefaultEffort)
				}
			}
		}
		if strings.TrimSpace(h.DefaultEffort) != "" {
			return strings.TrimSpace(h.DefaultEffort)
		}
	}
	for _, spec := range runtime.AllSpecs() {
		if strings.EqualFold(spec.ID, adapter) {
			return strings.TrimSpace(spec.DefaultEffort)
		}
	}
	return ""
}

func (s *Server) handleStartHarnessLogin(w http.ResponseWriter, r *http.Request) {
	id := strings.TrimSpace(r.PathValue("id"))
	var body struct {
		Method string `json:"method"`
	}
	if err := decodeOptionalJSON(r, &body); err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	snap, err := s.loginMgr.Start(id, body.Method)
	if err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"flow": snap})
}

func (s *Server) handleGetHarnessLogin(w http.ResponseWriter, r *http.Request) {
	flowID := strings.TrimSpace(r.PathValue("flowId"))
	snap, ok := s.loginMgr.Get(flowID)
	if !ok {
		writeErr(w, http.StatusNotFound, errors.New("login flow not found"))
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"flow": snap})
}

func (s *Server) handleHarnessLoginInput(w http.ResponseWriter, r *http.Request) {
	flowID := strings.TrimSpace(r.PathValue("flowId"))
	var body struct {
		Text string `json:"text"`
	}
	if err := decodeJSON(r, &body); err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	if strings.TrimSpace(body.Text) == "" {
		writeErr(w, http.StatusBadRequest, errors.New("input text is required"))
		return
	}
	snap, err := s.loginMgr.SendInput(flowID, body.Text)
	if err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"flow": snap})
}

func (s *Server) handleCancelHarnessLogin(w http.ResponseWriter, r *http.Request) {
	flowID := strings.TrimSpace(r.PathValue("flowId"))
	snap, ok := s.loginMgr.Cancel(flowID)
	if !ok {
		writeErr(w, http.StatusNotFound, errors.New("login flow not found"))
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"flow": snap})
}

func (s *Server) handleRetryAgent(w http.ResponseWriter, r *http.Request) {
	topicID := strings.TrimSpace(r.PathValue("id"))
	var body struct {
		AgentID string `json:"agentId"`
	}
	if err := decodeJSON(r, &body); err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	if err := s.engine.RetryAgent(r.Context(), topicID, body.AgentID); err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

// --- UI Style & Locale ---

func (s *Server) buildUIStyleSnapshot(ctx context.Context) (map[string]any, error) {
	style, err := s.store.GetUIStyle(ctx)
	if err != nil {
		return nil, err
	}
	localePref, err := s.store.GetLocalePref(ctx)
	if err != nil {
		return nil, err
	}
	resolvedLocale := i18n.ResolveLocale(localePref)
	rawAgents, err := s.store.ListAgents(ctx)
	if err != nil {
		return nil, err
	}
	resolvedAgents := store.ResolveAgentsForStyleAndLocale(rawAgents, style, resolvedLocale)
	agents := s.EvaluateAgentsReadiness(ctx, resolvedAgents)
	return map[string]any{
		"style":          style,
		"locale":         localePref,
		"resolvedLocale": resolvedLocale,
		"presets":        store.AllCatCafePresetsForLocale(resolvedLocale),
		"agents":         agents,
	}, nil
}

func (s *Server) handleGetUIStyle(w http.ResponseWriter, r *http.Request) {
	snap, err := s.buildUIStyleSnapshot(r.Context())
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err)
		return
	}
	writeJSON(w, http.StatusOK, snap)
}

func (s *Server) handleSetUIStyle(w http.ResponseWriter, r *http.Request) {
	var raw map[string]json.RawMessage
	if err := decodeJSON(r, &raw); err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	rawStyle, hasStyle := raw["style"]
	rawLocale, hasLocale := raw["locale"]
	if !hasStyle && !hasLocale {
		writeErr(w, http.StatusBadRequest, errors.New("at least one of style or locale is required"))
		return
	}
	var parsedStyle store.UIStyle
	if hasStyle {
		var styleStr string
		if strings.TrimSpace(string(rawStyle)) == "null" || json.Unmarshal(rawStyle, &styleStr) != nil {
			writeErr(w, http.StatusBadRequest, errors.New("style must be catcafe or minimal"))
			return
		}
		parsed, ok := store.ParseUIStyle(styleStr)
		if !ok {
			writeErr(w, http.StatusBadRequest, errors.New("style must be catcafe or minimal"))
			return
		}
		parsedStyle = parsed
	}
	var parsedLocale i18n.LocalePref
	if hasLocale {
		var localeStr string
		if strings.TrimSpace(string(rawLocale)) == "null" || json.Unmarshal(rawLocale, &localeStr) != nil {
			writeErr(w, http.StatusBadRequest, errors.New("locale must be auto, zh-CN, or en"))
			return
		}
		parsed, ok := i18n.ParseLocalePref(localeStr)
		if !ok {
			writeErr(w, http.StatusBadRequest, errors.New("locale must be auto, zh-CN, or en"))
			return
		}
		parsedLocale = parsed
	}
	if hasStyle {
		if err := s.store.SetUIStyle(r.Context(), parsedStyle); err != nil {
			writeErr(w, http.StatusInternalServerError, err)
			return
		}
	}
	if hasLocale {
		if err := s.store.SetLocalePref(r.Context(), parsedLocale); err != nil {
			writeErr(w, http.StatusInternalServerError, err)
			return
		}
	}
	snap, err := s.buildUIStyleSnapshot(r.Context())
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err)
		return
	}
	s.engine.Broker().Publish(engine.GlobalTopicKey, engine.SSEEvent{
		Type: "ui_style_changed",
		Data: snap,
	})
	writeJSON(w, http.StatusOK, snap)
}
