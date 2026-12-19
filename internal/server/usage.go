package server

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/accounts"
	"github.com/meow-club/clowder-ai-air/internal/engine"
	"github.com/meow-club/clowder-ai-air/internal/usage"
)

func (s *Server) handleUsageSummary(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	loc := usage.ParseLocation(q.Get("tz"))
	res, err := usage.BuildSummary(r.Context(), s.store, q.Get("period"), q.Get("from"), q.Get("to"), loc, time.Now())
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err)
		return
	}
	writeJSON(w, http.StatusOK, res)
}

func (s *Server) handleUsageRequests(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	loc := usage.ParseLocation(q.Get("tz"))
	offset, _ := strconv.Atoi(q.Get("offset"))
	limit, _ := strconv.Atoi(q.Get("limit"))
	if limit <= 0 {
		limit = 50
	}
	f := usageFilterFromQuery(r, loc)
	res, err := usage.BuildLedger(r.Context(), s.store, q.Get("period"), q.Get("from"), q.Get("to"), f, offset, limit, time.Now())
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err)
		return
	}
	writeJSON(w, http.StatusOK, res)
}

func (s *Server) handleUsageRequestsCSV(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	loc := usage.ParseLocation(q.Get("tz"))
	f := usageFilterFromQuery(r, loc)
	now := time.Now()
	stamp := strings.TrimSpace(q.Get("period"))
	if stamp == "" {
		stamp = "30d"
	}
	stamp = strings.ReplaceAll(stamp, ":", "-")
	if f.Day != "" {
		stamp = "day-" + f.Day
	}
	w.Header().Set("Content-Type", "text/csv; charset=utf-8")
	w.Header().Set("Content-Disposition", fmt.Sprintf(`attachment; filename="clowder-usage-%s-%s.csv"`, stamp, now.In(loc).Format("2006-01-02")))
	if err := usage.WriteCSV(r.Context(), s.store, w, q.Get("period"), q.Get("from"), q.Get("to"), f, now); err != nil {
		// Headers may already be sent; log silently if partial.
		return
	}
}

func (s *Server) handleUsageHeatmap(w http.ResponseWriter, r *http.Request) {
	loc := usage.ParseLocation(r.URL.Query().Get("tz"))
	f := usageFilterFromQuery(r, loc)
	res, err := usage.BuildHeatmap(r.Context(), s.store, f, time.Now())
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err)
		return
	}
	writeJSON(w, http.StatusOK, res)
}

func (s *Server) handleUsageQuotas(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	force := q.Get("refresh") == "1" || q.Get("refresh") == "true"
	days := 7
	if raw := strings.TrimSpace(q.Get("days")); raw != "" {
		if n, err := strconv.Atoi(raw); err == nil {
			days = n
		}
	}
	provider := strings.TrimSpace(q.Get("provider"))
	accountID := strings.TrimSpace(q.Get("accountId"))
	if force {
		s.probeVaultQuotasForRefresh(r.Context(), provider, accountID)
	}
	res := s.quotas.GetQuotas(r.Context(), force && accountID == "", provider, days)
	res = s.enrichAndLocalizeQuotas(r.Context(), res, !force)
	writeJSON(w, http.StatusOK, res)
}

func (s *Server) handleRefreshUsageQuotas(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	days := 7
	if raw := strings.TrimSpace(q.Get("days")); raw != "" {
		if n, err := strconv.Atoi(raw); err == nil {
			days = n
		}
	}
	provider := strings.TrimSpace(q.Get("provider"))
	accountID := strings.TrimSpace(q.Get("accountId"))

	refreshLive := true
	if accountID != "" && s.accounts != nil {
		// Single-account refresh: probe that vault account directly; only also refresh
		// QuotaService live cache when the targeted account is currently active.
		if view, ok := s.accounts.GetAccountView(r.Context(), accountID); ok {
			if provider == "" {
				provider = adapterToUsageProvider(view.Adapter)
			}
			refreshLive = view.Active
		}
		_, _ = s.accounts.ProbeQuota(r.Context(), accountID)
	} else {
		s.probeVaultQuotasForRefresh(r.Context(), provider, "")
	}

	var res usage.QuotasResponse
	if refreshLive {
		res = s.quotas.GetQuotas(r.Context(), true, provider, days)
	} else {
		res = s.quotas.GetQuotas(r.Context(), false, "", days)
	}
	res = s.enrichAndLocalizeQuotas(r.Context(), res, false)
	if s.engine != nil {
		s.engine.Broker().Publish(engine.GlobalTopicKey, engine.SSEEvent{
			Type: "usage_quotas_updated",
			Data: res,
		})
	}
	writeJSON(w, http.StatusOK, res)
}

const secondaryQuotaTTL = 5 * time.Minute

func adapterToUsageProvider(adapter string) string {
	switch strings.ToLower(strings.TrimSpace(adapter)) {
	case accounts.AdapterAntigravity:
		return "agy"
	case accounts.AdapterCodex:
		return "codex"
	case accounts.AdapterClaude:
		return "claude"
	case accounts.AdapterDevin:
		return "devin"
	case accounts.AdapterGrok:
		return "grok"
	case accounts.AdapterKimi:
		return "kimi"
	case accounts.AdapterDeepSeek:
		return "deepseek"
	case accounts.AdapterGemini:
		return "gemini"
	case accounts.AdapterPi:
		return "google-ai-ultra"
	default:
		return strings.ToLower(strings.TrimSpace(adapter))
	}
}

func usageProviderDisplayName(provider, fallback string) string {
	switch strings.ToLower(strings.TrimSpace(provider)) {
	case "codex":
		return "Codex · ChatGPT"
	case "agy":
		return "Antigravity"
	case "claude":
		return "Claude Code"
	case "devin":
		return "Devin"
	case "grok":
		return "Grok"
	case "kimi":
		return "Kimi Code"
	case "deepseek":
		return "DeepSeek"
	case "gemini":
		return "Gemini CLI"
	case "google-ai-ultra":
		return "Google AI Ultra"
	default:
		if fallback != "" {
			return fallback
		}
		return provider
	}
}

func accountEligibleForUsageQuota(acc accounts.AccountView, caps map[string]accounts.AdapterCapability) bool {
	capInfo, ok := caps[acc.Adapter]
	if !ok || !capInfo.SupportsQuota {
		return false
	}
	// Pi BYOK profiles (e.g. openai-codex / zai-coding-cn) are not subscription quota cards
	// unless backed by Google AI Ultra OAuth.
	if acc.Adapter == accounts.AdapterPi {
		if strings.EqualFold(strings.TrimSpace(acc.Plan), "Ultra") {
			return true
		}
		if acc.Quota != nil && strings.EqualFold(strings.TrimSpace(acc.Quota.Plan), "Ultra") {
			return true
		}
		return strings.Contains(strings.ToLower(acc.User), "google-ai-ultra")
	}
	return true
}

func accountViewToQuotaCard(acc accounts.AccountView, provider, fallbackName string) usage.QuotaCard {
	active := acc.Active
	accountLabel := strings.TrimSpace(acc.Email)
	if accountLabel == "" {
		accountLabel = strings.TrimSpace(acc.User)
	}
	alias := strings.TrimSpace(acc.Alias)
	if alias == accountLabel || alias == strings.TrimSpace(acc.User) || alias == strings.TrimSpace(acc.Email) {
		alias = ""
	}
	var until *time.Time
	if acc.Until != nil && acc.Until.After(time.Now().UTC()) {
		until = acc.Until
	}
	card := usage.QuotaCard{
		Provider:  provider,
		Name:      usageProviderDisplayName(provider, fallbackName),
		AccountID: acc.ID,
		Account:   accountLabel,
		Alias:     alias,
		Active:    &active,
		Plan:      strings.TrimSpace(acc.Plan),
		Until:     until,
		Windows:   []usage.QuotaWindow{},
	}
	if acc.Lapsed != "" {
		card.Error = "登录态已过期，请重新登录"
	}
	if acc.Quota != nil {
		if strings.TrimSpace(acc.Quota.Plan) != "" {
			card.Plan = strings.TrimSpace(acc.Quota.Plan)
		}
		if strings.TrimSpace(acc.Quota.Balance) != "" {
			card.Balance = strings.TrimSpace(acc.Quota.Balance)
		}
		if acc.Quota.Until != nil {
			card.Until = acc.Quota.Until
		}
		if acc.Quota.ReadAt != nil {
			card.ReadAt = acc.Quota.ReadAt
		}
		if strings.TrimSpace(acc.Quota.Error) != "" {
			card.Error = strings.TrimSpace(acc.Quota.Error)
		}
		if len(acc.Quota.Windows) > 0 {
			wins := make([]usage.QuotaWindow, 0, len(acc.Quota.Windows))
			for _, w := range acc.Quota.Windows {
				wins = append(wins, usage.QuotaWindow{
					Name:        w.Name,
					Group:       w.Group,
					UsedPercent: w.UsedPercent,
					SpanSeconds: w.SpanSeconds,
					ResetsAt:    w.ResetsAt,
					Display:     w.Display,
				})
			}
			card.Windows = wins
		}
	}
	return card
}

func (s *Server) probeVaultQuotasForRefresh(ctx context.Context, onlyProvider, accountID string) {
	if s.accounts == nil {
		return
	}
	if accountID != "" {
		_, _ = s.accounts.ProbeQuota(ctx, accountID)
		return
	}
	snap := s.accounts.List(ctx)
	caps := make(map[string]accounts.AdapterCapability, len(snap.Adapters))
	for _, c := range snap.Adapters {
		caps[c.ID] = c
	}
	onlyNorm := strings.ToLower(strings.TrimSpace(onlyProvider))
	if onlyNorm == accounts.AdapterAntigravity {
		onlyNorm = "agy"
	}
	var targets []string
	for _, acc := range snap.Accounts {
		if acc.Active || acc.Lapsed != "" {
			continue
		}
		if !accountEligibleForUsageQuota(acc, caps) {
			continue
		}
		prov := adapterToUsageProvider(acc.Adapter)
		if onlyNorm != "" && prov != onlyNorm {
			continue
		}
		targets = append(targets, acc.ID)
	}
	if len(targets) == 0 {
		return
	}
	var wg sync.WaitGroup
	for _, id := range targets {
		id := id
		wg.Add(1)
		go func() {
			defer wg.Done()
			_, _ = s.accounts.ProbeQuota(ctx, id)
		}()
	}
	wg.Wait()
}

func (s *Server) triggerSecondaryQuotaProbe(ids []string) {
	if s.accounts == nil || len(ids) == 0 {
		return
	}
	s.secondaryQuotaMu.Lock()
	if s.secondaryQuotaInFlight == nil {
		s.secondaryQuotaInFlight = map[string]bool{}
	}
	var toProbe []string
	for _, id := range ids {
		if !s.secondaryQuotaInFlight[id] {
			s.secondaryQuotaInFlight[id] = true
			toProbe = append(toProbe, id)
		}
	}
	s.secondaryQuotaMu.Unlock()
	if len(toProbe) == 0 {
		return
	}

	go func() {
		defer func() {
			s.secondaryQuotaMu.Lock()
			for _, id := range toProbe {
				delete(s.secondaryQuotaInFlight, id)
			}
			s.secondaryQuotaMu.Unlock()
		}()
		ctx, cancel := context.WithTimeout(s.lifeCtx, 25*time.Second)
		defer cancel()
		var wg sync.WaitGroup
		for _, id := range toProbe {
			id := id
			wg.Add(1)
			go func() {
				defer wg.Done()
				_, _ = s.accounts.ProbeQuota(ctx, id)
			}()
		}
		wg.Wait()
		s.publishEnrichedUsageQuotas(context.Background())
	}()
}

func (s *Server) publishEnrichedUsageQuotas(ctx context.Context) {
	if s.engine == nil || s.quotas == nil {
		return
	}
	res := s.quotas.GetQuotas(ctx, false, "", 0)
	res = s.enrichAndLocalizeQuotas(ctx, res, false)
	s.engine.Broker().Publish(engine.GlobalTopicKey, engine.SSEEvent{
		Type: "usage_quotas_updated",
		Data: res,
	})
}

func (s *Server) enrichAndLocalizeQuotas(ctx context.Context, res usage.QuotasResponse, triggerBgProbe bool) usage.QuotasResponse {
	res = s.enrichQuotasWithAccounts(ctx, res, triggerBgProbe)
	return usage.LocalizeQuotasResponse(res, s.store.GetResolvedLocale(ctx))
}

func (s *Server) enrichQuotasWithAccounts(ctx context.Context, res usage.QuotasResponse, triggerBgProbe bool) usage.QuotasResponse {
	if s.accounts == nil {
		return res
	}
	snap := s.accounts.List(ctx)
	if len(snap.Accounts) == 0 {
		return res
	}
	caps := make(map[string]accounts.AdapterCapability, len(snap.Adapters))
	for _, c := range snap.Adapters {
		caps[c.ID] = c
	}

	// Group eligible vault accounts by usage provider ID (active first, then secondary).
	byProv := map[string][]accounts.AccountView{}
	provOrder := make([]string, 0, len(snap.Adapters))
	seenProv := map[string]bool{}
	for _, acc := range snap.Accounts {
		if !accountEligibleForUsageQuota(acc, caps) {
			continue
		}
		prov := adapterToUsageProvider(acc.Adapter)
		if !seenProv[prov] {
			seenProv[prov] = true
			provOrder = append(provOrder, prov)
		}
		byProv[prov] = append(byProv[prov], acc)
	}
	if len(byProv) == 0 {
		return res
	}
	for prov, list := range byProv {
		// Ensure active account is first within each provider group.
		ordered := make([]accounts.AccountView, 0, len(list))
		for _, a := range list {
			if a.Active {
				ordered = append(ordered, a)
			}
		}
		for _, a := range list {
			if !a.Active {
				ordered = append(ordered, a)
			}
		}
		byProv[prov] = ordered
	}

	now := time.Now().UTC()
	var staleSecondaryIDs []string
	out := make([]usage.QuotaCard, 0, len(res.Cards)+len(snap.Accounts))
	consumedProv := map[string]bool{}

	for _, card := range res.Cards {
		prov := strings.ToLower(strings.TrimSpace(card.Provider))
		vaultAccs := byProv[prov]
		if len(vaultAccs) == 0 {
			out = append(out, card)
			continue
		}
		consumedProv[prov] = true

		// Attach metadata from the matching vault account (prefer exact email/user match,
		// falling back to the active account when the live card omits account email).
		matchedIdx := -1
		cardAcctLower := strings.ToLower(strings.TrimSpace(card.Account))
		if cardAcctLower != "" {
			for i, acc := range vaultAccs {
				if strings.EqualFold(acc.Email, cardAcctLower) || strings.EqualFold(acc.User, cardAcctLower) {
					matchedIdx = i
					break
				}
			}
		}
		if matchedIdx < 0 {
			for i, acc := range vaultAccs {
				if acc.Active {
					matchedIdx = i
					break
				}
			}
		}
		if matchedIdx >= 0 {
			acc := vaultAccs[matchedIdx]
			active := acc.Active
			card.AccountID = acc.ID
			card.Active = &active
			if strings.TrimSpace(card.Account) == "" {
				if strings.TrimSpace(acc.Email) != "" {
					card.Account = strings.TrimSpace(acc.Email)
				} else {
					card.Account = strings.TrimSpace(acc.User)
				}
			}
			if accAlias := strings.TrimSpace(acc.Alias); accAlias != "" &&
				accAlias != strings.TrimSpace(card.Account) &&
				accAlias != strings.TrimSpace(acc.User) &&
				accAlias != strings.TrimSpace(acc.Email) {
				card.Alias = accAlias
			}
			vaultPlan := strings.TrimSpace(acc.Plan)
			if acc.Quota != nil && strings.TrimSpace(acc.Quota.Plan) != "" {
				vaultPlan = strings.TrimSpace(acc.Quota.Plan)
			}
			if vaultPlan != "" {
				if strings.TrimSpace(card.Plan) == "" ||
					strings.EqualFold(
						strings.ReplaceAll(strings.TrimSpace(card.Plan), " ", ""),
						strings.ReplaceAll(vaultPlan, " ", ""),
					) {
					card.Plan = vaultPlan
				}
			}
			if card.Until == nil {
				if acc.Quota != nil && acc.Quota.Until != nil && acc.Quota.Until.After(now) {
					card.Until = acc.Quota.Until
				} else if acc.Until != nil && acc.Until.After(now) {
					card.Until = acc.Until
				}
			}
		}
		out = append(out, card)

		// Append all remaining accounts for the same provider immediately after the live card.
		for i, acc := range vaultAccs {
			if i == matchedIdx {
				continue
			}
			if acc.Lapsed == "" && (acc.Quota == nil || acc.Quota.ReadAt == nil || now.Sub(*acc.Quota.ReadAt) >= secondaryQuotaTTL) {
				staleSecondaryIDs = append(staleSecondaryIDs, acc.ID)
			}
			out = append(out, accountViewToQuotaCard(acc, prov, card.Name))
		}
	}

	// Include any quota-supporting vault accounts whose provider had no card from QuotaService
	// yet (e.g., cached quota already probed in Settings -> Accounts).
	for _, prov := range provOrder {
		if consumedProv[prov] {
			continue
		}
		for _, acc := range byProv[prov] {
			if acc.Quota == nil || (len(acc.Quota.Windows) == 0 && acc.Quota.Balance == "" && acc.Quota.Error == "") {
				continue
			}
			out = append(out, accountViewToQuotaCard(acc, prov, caps[acc.Adapter].Label))
		}
	}

	res.Cards = out
	if triggerBgProbe && len(staleSecondaryIDs) > 0 {
		res.Refreshing = true
		s.triggerSecondaryQuotaProbe(staleSecondaryIDs)
	}
	return res
}

func (s *Server) handleGetUsageSettings(w http.ResponseWriter, r *http.Request) {
	cfg := usage.LoadSettings(r.Context(), s.store)
	writeJSON(w, http.StatusOK, cfg)
}

func (s *Server) handleSaveUsageSettings(w http.ResponseWriter, r *http.Request) {
	var in usage.Settings
	if err := json.NewDecoder(r.Body).Decode(&in); err != nil {
		writeErr(w, http.StatusBadRequest, fmt.Errorf("invalid JSON payload"))
		return
	}
	saved, err := usage.SaveSettings(r.Context(), s.store, in)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err)
		return
	}
	writeJSON(w, http.StatusOK, saved)
}

func usageFilterFromQuery(r *http.Request, loc *time.Location) usage.Filter {
	q := r.URL.Query()
	return usage.Filter{
		AgentID:   strings.TrimSpace(q.Get("agentId")),
		Model:     strings.TrimSpace(q.Get("model")),
		ProjectID: strings.TrimSpace(q.Get("projectId")),
		TopicID:   strings.TrimSpace(q.Get("topicId")),
		Status:    strings.TrimSpace(q.Get("status")),
		Day:       strings.TrimSpace(q.Get("day")),
		Query:     strings.TrimSpace(q.Get("q")),
		SplitBy:   strings.TrimSpace(q.Get("splitBy")),
		Loc:       loc,
	}
}
