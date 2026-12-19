package server

import (
	"encoding/json"
	"fmt"
	"net/http"
	"strconv"
	"strings"
	"time"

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
	res := s.quotas.GetQuotas(r.Context(), force, strings.TrimSpace(q.Get("provider")), days)
	res = usage.LocalizeQuotasResponse(res, s.store.GetResolvedLocale(r.Context()))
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
	res := s.quotas.GetQuotas(r.Context(), true, strings.TrimSpace(q.Get("provider")), days)
	res = usage.LocalizeQuotasResponse(res, s.store.GetResolvedLocale(r.Context()))
	writeJSON(w, http.StatusOK, res)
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
