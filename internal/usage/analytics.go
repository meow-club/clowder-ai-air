package usage

import (
	"context"
	"encoding/csv"
	"fmt"
	"io"
	"math"
	"sort"
	"strconv"
	"strings"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/store"
)

// Period represents a query window: today | 24h | 7d | 30d | 90d | all | YYYY-MM-DD..YYYY-MM-DD.
type Period string

const (
	PeriodToday Period = "today"
	Period24h   Period = "24h"
	Period7d    Period = "7d"
	Period30d   Period = "30d"
	Period90d   Period = "90d"
	PeriodAll   Period = "all"
)

// ParseLocation resolves an IANA timezone string, falling back to time.Local.
func ParseLocation(tz string) *time.Location {
	tz = strings.TrimSpace(tz)
	if tz == "" {
		return time.Local
	}
	loc, err := time.LoadLocation(tz)
	if err != nil {
		return time.Local
	}
	return loc
}

// ResolveRange returns [since, until) in UTC, whether buckets should be hourly, and normalized period string.
func ResolveRange(periodRaw, fromRaw, toRaw string, loc *time.Location, now time.Time) (since, until time.Time, hourly bool, normalized string) {
	if loc == nil {
		loc = time.Local
	}
	localNow := now.In(loc)
	todayStart := time.Date(localNow.Year(), localNow.Month(), localNow.Day(), 0, 0, 0, 0, loc)

	// Explicit custom date range takes precedence when both from and to are provided.
	if fromRaw != "" || toRaw != "" {
		f, fErr := time.ParseInLocation("2006-01-02", strings.TrimSpace(fromRaw), loc)
		t, tErr := time.ParseInLocation("2006-01-02", strings.TrimSpace(toRaw), loc)
		if fErr == nil && tErr == nil {
			if t.Before(f) {
				f, t = t, f
			}
			s := f.UTC()
			u := t.AddDate(0, 0, 1).UTC()
			spanDays := int(t.Sub(f).Hours()/24) + 1
			return s, u, spanDays <= 2, f.Format("2006-01-02") + ".." + t.Format("2006-01-02")
		}
	}

	p := strings.TrimSpace(periodRaw)
	if strings.Contains(p, "..") {
		parts := strings.SplitN(p, "..", 2)
		if len(parts) == 2 {
			return ResolveRange("", parts[0], parts[1], loc, now)
		}
	}

	switch Period(p) {
	case PeriodToday:
		return todayStart.UTC(), todayStart.AddDate(0, 0, 1).UTC(), true, string(PeriodToday)
	case Period24h:
		// Align to the start of the hour 23 hours ago so we get 24 clean hourly buckets.
		end := localNow.Truncate(time.Hour).Add(time.Hour)
		start := end.Add(-24 * time.Hour)
		return start.UTC(), end.UTC(), true, string(Period24h)
	case Period7d:
		return todayStart.AddDate(0, 0, -6).UTC(), todayStart.AddDate(0, 0, 1).UTC(), false, string(Period7d)
	case Period90d:
		return todayStart.AddDate(0, 0, -89).UTC(), todayStart.AddDate(0, 0, 1).UTC(), false, string(Period90d)
	case PeriodAll:
		return time.Time{}, time.Time{}, false, string(PeriodAll)
	default:
		// Default 30d
		return todayStart.AddDate(0, 0, -29).UTC(), todayStart.AddDate(0, 0, 1).UTC(), false, string(Period30d)
	}
}

type Totals struct {
	InputTokens      int     `json:"inputTokens"`
	OutputTokens     int     `json:"outputTokens"`
	CacheReadTokens  int     `json:"cacheReadTokens"`
	CacheWriteTokens int     `json:"cacheWriteTokens"`
	ReasoningTokens  int     `json:"reasoningTokens"`
	TotalTokens      int     `json:"totalTokens"`
	CacheHitRate     float64 `json:"cacheHitRate"` // 0..1
	Calls            int     `json:"calls"`
	Errors           int     `json:"errors"`
	ToolCalls        int     `json:"toolCalls"`
	CostUSD          float64 `json:"costUsd"`
	DurationMS       int64   `json:"durationMs"`
	MedianTPS        float64 `json:"medianTps"`
	MedianTTFTMS     int64   `json:"medianTtftMs"`
	SpeedSamples     int     `json:"speedSamples"`
}

type Bucket struct {
	Key              string  `json:"key"`
	Label            string  `json:"label"`
	InputTokens      int     `json:"inputTokens"`
	OutputTokens     int     `json:"outputTokens"`
	CacheReadTokens  int     `json:"cacheReadTokens"`
	CacheWriteTokens int     `json:"cacheWriteTokens"`
	ReasoningTokens  int     `json:"reasoningTokens"`
	TotalTokens      int     `json:"totalTokens"`
	Calls            int     `json:"calls"`
	Errors           int     `json:"errors"`
	CostUSD          float64 `json:"costUsd"`
}

type AgentGroup struct {
	AgentID      string     `json:"agentId"`
	Name         string     `json:"name"`
	Avatar       string     `json:"avatar,omitempty"`
	Color        string     `json:"color,omitempty"`
	Adapter      string     `json:"adapter,omitempty"`
	Totals       Totals     `json:"totals"`
	LastActiveAt *time.Time `json:"lastActiveAt,omitempty"`
}

type ModelGroup struct {
	Model       string      `json:"model"`
	DisplayName string      `json:"displayName,omitempty"`
	Adapter     string      `json:"adapter,omitempty"`
	Price       *ModelPrice `json:"price,omitempty"`
	PriceSource string      `json:"priceSource"` // custom | catalog | reported | unpriced
	Totals      Totals      `json:"totals"`
}

type ProjectGroup struct {
	ProjectID string `json:"projectId"`
	Name      string `json:"name"`
	Totals    Totals `json:"totals"`
}

type TopicGroup struct {
	TopicID      string     `json:"topicId"`
	Title        string     `json:"title"`
	ProjectID    string     `json:"projectId,omitempty"`
	ProjectName  string     `json:"projectName,omitempty"`
	Totals       Totals     `json:"totals"`
	LastActiveAt *time.Time `json:"lastActiveAt,omitempty"`
}

type HourBucket struct {
	Hour    int     `json:"hour"` // 0..23
	Calls   int     `json:"calls"`
	Tokens  int     `json:"tokens"`
	CostUSD float64 `json:"costUsd"`
}

type SpeedRow struct {
	Model        string  `json:"model"`
	DisplayName  string  `json:"displayName,omitempty"`
	Adapter      string  `json:"adapter,omitempty"`
	Samples      int     `json:"samples"`
	MedianTPS    float64 `json:"medianTps"`
	MedianTTFTMS int64   `json:"medianTtftMs"`
	AvgOutput    int     `json:"avgOutput"`
}

type SummaryResponse struct {
	Period         string         `json:"period"`
	Hourly         bool           `json:"hourly"`
	Currency       string         `json:"currency"`
	USDToCNY       float64        `json:"usdToCny"`
	Totals         Totals         `json:"totals"`
	ActiveTopics   int            `json:"activeTopics"`
	Buckets        []Bucket       `json:"buckets"`
	ByAgent        []AgentGroup   `json:"byAgent"`
	ByModel        []ModelGroup   `json:"byModel"`
	ByProject      []ProjectGroup `json:"byProject"`
	ByTopic        []TopicGroup   `json:"byTopic"`
	ByHour         []HourBucket   `json:"byHour"`
	Speeds         []SpeedRow     `json:"speeds"`
	UnpricedModels []string       `json:"unpricedModels"`
}

// Filter restricts ledger rows and heatmap computations.
type Filter struct {
	AgentID   string
	Model     string
	ProjectID string
	TopicID   string
	Status    string // all | ok | error
	Day       string // YYYY-MM-DD in loc
	Query     string
	SplitBy   string // model | agent | project
	Loc       *time.Location
}

type LedgerRow struct {
	MessageID        string    `json:"messageId"`
	TopicID          string    `json:"topicId"`
	TopicTitle       string    `json:"topicTitle"`
	Channel          string    `json:"channel"`
	AgentID          string    `json:"agentId"`
	AgentName        string    `json:"agentName"`
	AgentAvatar      string    `json:"agentAvatar,omitempty"`
	AgentColor       string    `json:"agentColor,omitempty"`
	Adapter          string    `json:"adapter,omitempty"`
	Model            string    `json:"model"`
	ProjectID        string    `json:"projectId,omitempty"`
	ProjectName      string    `json:"projectName,omitempty"`
	Status           string    `json:"status"`
	ErrorText        string    `json:"errorText,omitempty"`
	InputTokens      int       `json:"inputTokens"`
	OutputTokens     int       `json:"outputTokens"`
	CacheReadTokens  int       `json:"cacheReadTokens"`
	CacheWriteTokens int       `json:"cacheWriteTokens"`
	ReasoningTokens  int       `json:"reasoningTokens"`
	TotalTokens      int       `json:"totalTokens"`
	CostUSD          float64   `json:"costUsd"`
	PriceSource      string    `json:"priceSource"`
	DurationMS       int64     `json:"durationMs"`
	TTFTMS           int64     `json:"ttftMs"`
	TPS              float64   `json:"tps"`
	ToolCalls        int       `json:"toolCalls"`
	CreatedAt        time.Time `json:"createdAt"`
}

type SplitSeries struct {
	Key     string    `json:"key"`
	Label   string    `json:"label"`
	Color   string    `json:"color,omitempty"`
	Total   float64   `json:"total"`
	Tokens  int       `json:"tokens"`
	Calls   int       `json:"calls"`
	CostUSD float64   `json:"costUsd"`
	Values  []int     `json:"values"` // tokens aligned with Buckets
	Costs   []float64 `json:"costs"`  // USD aligned with Buckets
	Counts  []int     `json:"counts"` // calls aligned with Buckets
}

type FilterOption struct {
	ID    string `json:"id"`
	Label string `json:"label"`
	Count int    `json:"count"`
}

type LedgerResponse struct {
	Period    string         `json:"period"`
	Hourly    bool           `json:"hourly"`
	Currency  string         `json:"currency"`
	USDToCNY  float64        `json:"usdToCny"`
	Totals    Totals         `json:"totals"`
	TotalRows int            `json:"totalRows"`
	Offset    int            `json:"offset"`
	Limit     int            `json:"limit"`
	Rows      []LedgerRow    `json:"rows"`
	Buckets   []Bucket       `json:"buckets"`
	SplitBy   string         `json:"splitBy"`
	Series    []SplitSeries  `json:"series"`
	Speeds    []SpeedRow     `json:"speeds"`
	Agents    []FilterOption `json:"agents"`
	Models    []FilterOption `json:"models"`
	Projects  []FilterOption `json:"projects"`
}

type HeatmapDay struct {
	Date    string  `json:"date"` // YYYY-MM-DD
	Tokens  int     `json:"tokens"`
	Calls   int     `json:"calls"`
	CostUSD float64 `json:"costUsd"`
}

type HeatmapResponse struct {
	StartDate string       `json:"startDate"`
	EndDate   string       `json:"endDate"`
	Days      []HeatmapDay `json:"days"`
	MaxTokens int          `json:"maxTokens"`
	MaxCalls  int          `json:"maxCalls"`
	MaxCost   float64      `json:"maxCost"`
}

type enrichedRow struct {
	raw         store.UsageCallRow
	model       string
	priceKey    string
	adapter     string
	in          int
	out         int
	cacheRead   int
	cacheWrite  int
	reasoning   int
	total       int
	costUSD     float64
	priced      bool
	priceSource string
	durationMS  int64
	ttftMS      int64
	tps         float64
	toolCalls   int
	isErr       bool
}

func enrichRows(rows []store.UsageCallRow, pricer *Pricer) []enrichedRow {
	out := make([]enrichedRow, 0, len(rows))
	for _, r := range rows {
		var er enrichedRow
		er.raw = r
		er.isErr = r.Status == store.StatusError || r.Status == store.StatusInterrupted
		rawModel := strings.TrimSpace(r.AgentModel)
		er.adapter = strings.TrimSpace(r.AgentAdapter)
		if r.Usage != nil {
			if strings.TrimSpace(r.Usage.Model) != "" {
				rawModel = strings.TrimSpace(r.Usage.Model)
			}
			if strings.TrimSpace(r.Usage.Adapter) != "" {
				er.adapter = strings.TrimSpace(r.Usage.Adapter)
			}
			er.in = maxInt(0, r.Usage.InputTokens)
			er.out = maxInt(0, r.Usage.OutputTokens)
			er.cacheRead = maxInt(0, r.Usage.CacheReadTokens)
			er.cacheWrite = maxInt(0, r.Usage.CacheWriteTokens)
			er.reasoning = maxInt(0, r.Usage.ReasoningTokens)
			er.durationMS = maxInt64(0, r.Usage.DurationMS)
			er.ttftMS = maxInt64(0, r.Usage.TTFTMS)
			er.toolCalls = maxInt(0, r.Usage.ToolCalls)
		}
		er.model = cleanModelID(rawModel)
		er.priceKey = normalizeModelKey(rawModel)
		// Keep model empty when neither the CLI nor the agent config recorded one,
		// rather than fabricating a fake "<adapter>-default" model name.
		// Total billed/processed tokens (same semantics as Magpie: uncached in + out + cache read + cache write)
		er.total = er.in + er.out + er.cacheRead + er.cacheWrite
		er.costUSD, er.priced, er.priceSource = pricer.Cost(er.priceKey, r.Usage)
		er.tps = computeTPS(er.out, er.durationMS, er.ttftMS, er.isErr)
		out = append(out, er)
	}
	return out
}

func computeTPS(output int, durationMS, ttftMS int64, isErr bool) float64 {
	if isErr || output < 20 || durationMS <= 0 {
		return 0
	}
	genMS := durationMS
	if ttftMS > 0 && durationMS-ttftMS >= 250 {
		genMS = durationMS - ttftMS
	}
	if genMS < 250 {
		return 0
	}
	tps := float64(output) / (float64(genMS) / 1000.0)
	if tps > 5000 || math.IsNaN(tps) || math.IsInf(tps, 0) {
		return 0
	}
	return math.Round(tps*10) / 10
}

type totalsAcc struct {
	t     Totals
	tps   []float64
	ttfts []int64
}

func (a *totalsAcc) add(r enrichedRow) {
	a.t.InputTokens += r.in
	a.t.OutputTokens += r.out
	a.t.CacheReadTokens += r.cacheRead
	a.t.CacheWriteTokens += r.cacheWrite
	a.t.ReasoningTokens += r.reasoning
	a.t.TotalTokens += r.total
	a.t.Calls++
	if r.isErr {
		a.t.Errors++
	}
	a.t.ToolCalls += r.toolCalls
	a.t.CostUSD += r.costUSD
	a.t.DurationMS += r.durationMS
	if r.tps > 0 {
		a.tps = append(a.tps, r.tps)
	}
	if !r.isErr && r.ttftMS > 0 {
		a.ttfts = append(a.ttfts, r.ttftMS)
	}
}

func (a *totalsAcc) finalize() Totals {
	res := a.t
	promptTotal := res.InputTokens + res.CacheReadTokens + res.CacheWriteTokens
	if promptTotal > 0 {
		res.CacheHitRate = math.Round(float64(res.CacheReadTokens)/float64(promptTotal)*1000) / 1000
	}
	if len(a.tps) > 0 {
		res.SpeedSamples = len(a.tps)
		res.MedianTPS = math.Round(medianFloat(a.tps)*10) / 10
	}
	if len(a.ttfts) > 0 {
		res.MedianTTFTMS = medianInt64(a.ttfts)
	}
	return res
}

func medianFloat(vals []float64) float64 {
	if len(vals) == 0 {
		return 0
	}
	s := append([]float64(nil), vals...)
	sort.Float64s(s)
	m := len(s) / 2
	if len(s)%2 == 1 {
		return s[m]
	}
	return (s[m-1] + s[m]) / 2
}

func medianInt64(vals []int64) int64 {
	if len(vals) == 0 {
		return 0
	}
	s := append([]int64(nil), vals...)
	sort.Slice(s, func(i, j int) bool { return s[i] < s[j] })
	m := len(s) / 2
	if len(s)%2 == 1 {
		return s[m]
	}
	return (s[m-1] + s[m]) / 2
}

// BuildSummary computes the full Overview & Sessions analytics payload for a period.
func BuildSummary(ctx context.Context, st *store.Store, periodRaw, fromRaw, toRaw string, loc *time.Location, now time.Time) (SummaryResponse, error) {
	if loc == nil {
		loc = time.Local
	}
	settings := LoadSettings(ctx, st)
	pricer := NewPricer(settings.CustomPrices)
	since, until, hourly, normPeriod := ResolveRange(periodRaw, fromRaw, toRaw, loc, now)

	rawRows, err := st.ListUsageRows(ctx, since, until)
	if err != nil {
		return SummaryResponse{}, err
	}
	rows := enrichRows(rawRows, pricer)

	var grand totalsAcc
	agentMap := map[string]*struct {
		meta AgentGroup
		acc  totalsAcc
	}{}
	modelMap := map[string]*struct {
		meta   ModelGroup
		acc    totalsAcc
		outSum int
	}{}
	projectMap := map[string]*struct {
		meta ProjectGroup
		acc  totalsAcc
	}{}
	topicMap := map[string]*struct {
		meta TopicGroup
		acc  totalsAcc
	}{}
	hourBuckets := make([]HourBucket, 24)
	for i := 0; i < 24; i++ {
		hourBuckets[i].Hour = i
	}
	unpricedSet := map[string]bool{}

	buckets, bucketIdx := initBuckets(since, until, hourly, rows, loc, now)

	for _, r := range rows {
		grand.add(r)

		// Bucket aggregation
		lt := r.raw.CreatedAt.In(loc)
		bKey := bucketKey(lt, hourly)
		if idx, ok := bucketIdx[bKey]; ok {
			b := &buckets[idx]
			b.InputTokens += r.in
			b.OutputTokens += r.out
			b.CacheReadTokens += r.cacheRead
			b.CacheWriteTokens += r.cacheWrite
			b.ReasoningTokens += r.reasoning
			b.TotalTokens += r.total
			b.Calls++
			if r.isErr {
				b.Errors++
			}
			b.CostUSD += r.costUSD
		}

		// Hour-of-day distribution
		h := lt.Hour()
		if h >= 0 && h < 24 {
			hourBuckets[h].Calls++
			hourBuckets[h].Tokens += r.total
			hourBuckets[h].CostUSD += r.costUSD
		}

		// Agent group
		aKey := r.raw.AgentID
		if aKey == "" {
			aKey = r.raw.AgentName
		}
		ag := agentMap[aKey]
		if ag == nil {
			ag = &struct {
				meta AgentGroup
				acc  totalsAcc
			}{
				meta: AgentGroup{
					AgentID: aKey,
					Name:    firstNonEmpty(r.raw.AgentName, aKey, "Unknown"),
					Avatar:  r.raw.AgentAvatar,
					Color:   r.raw.AgentColor,
					Adapter: r.adapter,
				},
			}
			agentMap[aKey] = ag
		}
		ag.acc.add(r)
		tCopy := r.raw.CreatedAt
		if ag.meta.LastActiveAt == nil || tCopy.After(*ag.meta.LastActiveAt) {
			ag.meta.LastActiveAt = &tCopy
		}

		// Model group
		mKey := r.model
		mg := modelMap[mKey]
		if mg == nil {
			var mpPtr *ModelPrice
			if mKey != "" {
				if mp, ok := pricer.Lookup(r.priceKey); ok {
					mpCopy := mp
					mpPtr = &mpCopy
				}
			}
			display := ""
			if mKey == "" {
				display = "未记录模型"
			} else if mpPtr != nil && mpPtr.Display != "" {
				display = mpPtr.Display
			}
			mg = &struct {
				meta   ModelGroup
				acc    totalsAcc
				outSum int
			}{
				meta: ModelGroup{
					Model:       mKey,
					DisplayName: display,
					Adapter:     r.adapter,
					Price:       mpPtr,
					PriceSource: r.priceSource,
				},
			}
			modelMap[mKey] = mg
		}
		mg.acc.add(r)
		mg.outSum += r.out
		if mKey != "" && !r.priced && r.total > 0 {
			unpricedSet[mKey] = true
		}

		// Project group
		pID := r.raw.ProjectID
		pName := r.raw.ProjectName
		if pID == "" {
			pID = "__none__"
			pName = "未关联项目"
		}
		pg := projectMap[pID]
		if pg == nil {
			pg = &struct {
				meta ProjectGroup
				acc  totalsAcc
			}{
				meta: ProjectGroup{ProjectID: pID, Name: pName},
			}
			projectMap[pID] = pg
		}
		pg.acc.add(r)

		// Topic group
		tID := r.raw.TopicID
		tg := topicMap[tID]
		if tg == nil {
			tg = &struct {
				meta TopicGroup
				acc  totalsAcc
			}{
				meta: TopicGroup{
					TopicID:     tID,
					Title:       firstNonEmpty(r.raw.TopicTitle, "未命名话题"),
					ProjectID:   r.raw.ProjectID,
					ProjectName: r.raw.ProjectName,
				},
			}
			topicMap[tID] = tg
		}
		tg.acc.add(r)
		if tg.meta.LastActiveAt == nil || tCopy.After(*tg.meta.LastActiveAt) {
			tg.meta.LastActiveAt = &tCopy
		}
	}

	byAgent := make([]AgentGroup, 0, len(agentMap))
	for _, g := range agentMap {
		g.meta.Totals = g.acc.finalize()
		byAgent = append(byAgent, g.meta)
	}
	sort.Slice(byAgent, func(i, j int) bool {
		if byAgent[i].Totals.TotalTokens != byAgent[j].Totals.TotalTokens {
			return byAgent[i].Totals.TotalTokens > byAgent[j].Totals.TotalTokens
		}
		return byAgent[i].Totals.Calls > byAgent[j].Totals.Calls
	})

	byModel := make([]ModelGroup, 0, len(modelMap))
	speeds := make([]SpeedRow, 0, len(modelMap))
	for _, g := range modelMap {
		g.meta.Totals = g.acc.finalize()
		byModel = append(byModel, g.meta)
		if g.meta.Totals.SpeedSamples > 0 {
			avgOut := 0
			if g.meta.Totals.Calls > 0 {
				avgOut = g.outSum / g.meta.Totals.Calls
			}
			speeds = append(speeds, SpeedRow{
				Model:        g.meta.Model,
				DisplayName:  g.meta.DisplayName,
				Adapter:      g.meta.Adapter,
				Samples:      g.meta.Totals.SpeedSamples,
				MedianTPS:    g.meta.Totals.MedianTPS,
				MedianTTFTMS: g.meta.Totals.MedianTTFTMS,
				AvgOutput:    avgOut,
			})
		}
	}
	sort.Slice(byModel, func(i, j int) bool {
		if byModel[i].Totals.TotalTokens != byModel[j].Totals.TotalTokens {
			return byModel[i].Totals.TotalTokens > byModel[j].Totals.TotalTokens
		}
		return byModel[i].Totals.Calls > byModel[j].Totals.Calls
	})
	sort.Slice(speeds, func(i, j int) bool {
		return speeds[i].MedianTPS > speeds[j].MedianTPS
	})

	byProject := make([]ProjectGroup, 0, len(projectMap))
	for _, g := range projectMap {
		g.meta.Totals = g.acc.finalize()
		byProject = append(byProject, g.meta)
	}
	sort.Slice(byProject, func(i, j int) bool {
		if byProject[i].Totals.TotalTokens != byProject[j].Totals.TotalTokens {
			return byProject[i].Totals.TotalTokens > byProject[j].Totals.TotalTokens
		}
		return byProject[i].Totals.Calls > byProject[j].Totals.Calls
	})

	byTopic := make([]TopicGroup, 0, len(topicMap))
	for _, g := range topicMap {
		g.meta.Totals = g.acc.finalize()
		byTopic = append(byTopic, g.meta)
	}
	sort.Slice(byTopic, func(i, j int) bool {
		if byTopic[i].Totals.TotalTokens != byTopic[j].Totals.TotalTokens {
			return byTopic[i].Totals.TotalTokens > byTopic[j].Totals.TotalTokens
		}
		if byTopic[i].LastActiveAt != nil && byTopic[j].LastActiveAt != nil {
			return byTopic[i].LastActiveAt.After(*byTopic[j].LastActiveAt)
		}
		return byTopic[i].Totals.Calls > byTopic[j].Totals.Calls
	})

	unpriced := make([]string, 0, len(unpricedSet))
	for m := range unpricedSet {
		unpriced = append(unpriced, m)
	}
	sort.Strings(unpriced)

	return SummaryResponse{
		Period:         normPeriod,
		Hourly:         hourly,
		Currency:       settings.Currency,
		USDToCNY:       settings.USDToCNY,
		Totals:         grand.finalize(),
		ActiveTopics:   len(topicMap),
		Buckets:        buckets,
		ByAgent:        byAgent,
		ByModel:        byModel,
		ByProject:      byProject,
		ByTopic:        byTopic,
		ByHour:         hourBuckets,
		Speeds:         speeds,
		UnpricedModels: unpriced,
	}, nil
}

// BuildLedger computes filtered paginated call rows, split trend series, and speed ranks.
func BuildLedger(ctx context.Context, st *store.Store, periodRaw, fromRaw, toRaw string, f Filter, offset, limit int, now time.Time) (LedgerResponse, error) {
	return buildLedger(ctx, st, periodRaw, fromRaw, toRaw, f, offset, limit, 500, now)
}

func buildLedger(ctx context.Context, st *store.Store, periodRaw, fromRaw, toRaw string, f Filter, offset, limit, maxLimit int, now time.Time) (LedgerResponse, error) {
	if f.Loc == nil {
		f.Loc = time.Local
	}
	if maxLimit <= 0 {
		maxLimit = 500
	}
	if limit <= 0 || limit > maxLimit {
		limit = min(50, maxLimit)
	}
	if offset < 0 {
		offset = 0
	}
	splitBy := strings.TrimSpace(f.SplitBy)
	if splitBy != "agent" && splitBy != "project" {
		splitBy = "model"
	}

	settings := LoadSettings(ctx, st)
	pricer := NewPricer(settings.CustomPrices)
	since, until, hourly, normPeriod := ResolveRange(periodRaw, fromRaw, toRaw, f.Loc, now)

	// Narrow to single day if clicked from heatmap/bar chart.
	if f.Day != "" {
		if d, err := time.ParseInLocation("2006-01-02", strings.TrimSpace(f.Day), f.Loc); err == nil {
			since = d.UTC()
			until = d.AddDate(0, 0, 1).UTC()
			hourly = true
		}
	}

	rawRows, err := st.ListUsageRows(ctx, since, until)
	if err != nil {
		return LedgerResponse{}, err
	}
	allEnriched := enrichRows(rawRows, pricer)

	// Build facet options from the period's full rows before applying individual facet filters.
	agentOpts := map[string]*FilterOption{}
	modelOpts := map[string]*FilterOption{}
	projectOpts := map[string]*FilterOption{}
	for _, r := range allEnriched {
		aID := firstNonEmpty(r.raw.AgentID, r.raw.AgentName)
		if opt := agentOpts[aID]; opt != nil {
			opt.Count++
		} else {
			agentOpts[aID] = &FilterOption{ID: aID, Label: firstNonEmpty(r.raw.AgentName, aID), Count: 1}
		}
		mID := r.model
		mLabel := r.model
		if mID == "" {
			mID = "__unknown__"
			mLabel = "未记录模型"
		}
		if opt := modelOpts[mID]; opt != nil {
			opt.Count++
		} else {
			modelOpts[mID] = &FilterOption{ID: mID, Label: mLabel, Count: 1}
		}
		pID := r.raw.ProjectID
		pLabel := r.raw.ProjectName
		if pID == "" {
			pID = "__none__"
			pLabel = "未关联项目"
		}
		if opt := projectOpts[pID]; opt != nil {
			opt.Count++
		} else {
			projectOpts[pID] = &FilterOption{ID: pID, Label: pLabel, Count: 1}
		}
	}

	filtered := make([]enrichedRow, 0, len(allEnriched))
	for _, r := range allEnriched {
		if matchesFilter(r, f) {
			filtered = append(filtered, r)
		}
	}

	buckets, bucketIdx := initBuckets(since, until, hourly, filtered, f.Loc, now)
	var grand totalsAcc
	seriesMap := map[string]*SplitSeries{}
	speedMap := map[string]*struct {
		model    string
		priceKey string
		adapter  string
		acc      totalsAcc
		outSum   int
	}{}

	for _, r := range filtered {
		grand.add(r)
		lt := r.raw.CreatedAt.In(f.Loc)
		bKey := bucketKey(lt, hourly)
		bPos, hasB := bucketIdx[bKey]
		if hasB {
			b := &buckets[bPos]
			b.InputTokens += r.in
			b.OutputTokens += r.out
			b.CacheReadTokens += r.cacheRead
			b.CacheWriteTokens += r.cacheWrite
			b.ReasoningTokens += r.reasoning
			b.TotalTokens += r.total
			b.Calls++
			if r.isErr {
				b.Errors++
			}
			b.CostUSD += r.costUSD
		}

		// Split series
		sKey, sLabel, sColor := splitKeyOf(r, splitBy)
		ser := seriesMap[sKey]
		if ser == nil {
			ser = &SplitSeries{
				Key:    sKey,
				Label:  sLabel,
				Color:  sColor,
				Values: make([]int, len(buckets)),
				Costs:  make([]float64, len(buckets)),
				Counts: make([]int, len(buckets)),
			}
			seriesMap[sKey] = ser
		}
		ser.Tokens += r.total
		ser.Calls++
		ser.CostUSD += r.costUSD
		ser.Total += float64(r.total)
		if hasB {
			ser.Values[bPos] += r.total
			ser.Costs[bPos] += r.costUSD
			ser.Counts[bPos]++
		}

		// Speeds
		sm := speedMap[r.model]
		if sm == nil {
			sm = &struct {
				model    string
				priceKey string
				adapter  string
				acc      totalsAcc
				outSum   int
			}{model: r.model, priceKey: r.priceKey, adapter: r.adapter}
			speedMap[r.model] = sm
		}
		sm.acc.add(r)
		sm.outSum += r.out
	}

	series := make([]SplitSeries, 0, len(seriesMap))
	for _, s := range seriesMap {
		series = append(series, *s)
	}
	sort.Slice(series, func(i, j int) bool {
		if series[i].Tokens != series[j].Tokens {
			return series[i].Tokens > series[j].Tokens
		}
		return series[i].Calls > series[j].Calls
	})

	speeds := make([]SpeedRow, 0, len(speedMap))
	for _, sm := range speedMap {
		t := sm.acc.finalize()
		if t.SpeedSamples == 0 {
			continue
		}
		avgOut := 0
		if t.Calls > 0 {
			avgOut = sm.outSum / t.Calls
		}
		display := ""
		if sm.priceKey != "" {
			if mp, ok := pricer.Lookup(sm.priceKey); ok {
				display = mp.Display
			}
		}
		if display == "" {
			if mp, ok := pricer.Lookup(sm.model); ok {
				display = mp.Display
			}
		}
		speeds = append(speeds, SpeedRow{
			Model:        sm.model,
			DisplayName:  display,
			Adapter:      sm.adapter,
			Samples:      t.SpeedSamples,
			MedianTPS:    t.MedianTPS,
			MedianTTFTMS: t.MedianTTFTMS,
			AvgOutput:    avgOut,
		})
	}
	sort.Slice(speeds, func(i, j int) bool { return speeds[i].MedianTPS > speeds[j].MedianTPS })

	// Reverse order (newest first) for table display.
	totalRows := len(filtered)
	pageRows := make([]LedgerRow, 0, minInt(limit, maxInt(0, totalRows-offset)))
	for i := totalRows - 1 - offset; i >= 0 && len(pageRows) < limit; i-- {
		pageRows = append(pageRows, toLedgerRow(filtered[i]))
	}

	return LedgerResponse{
		Period:    normPeriod,
		Hourly:    hourly,
		Currency:  settings.Currency,
		USDToCNY:  settings.USDToCNY,
		Totals:    grand.finalize(),
		TotalRows: totalRows,
		Offset:    offset,
		Limit:     limit,
		Rows:      pageRows,
		Buckets:   buckets,
		SplitBy:   splitBy,
		Series:    series,
		Speeds:    speeds,
		Agents:    sortOptions(agentOpts),
		Models:    sortOptions(modelOpts),
		Projects:  sortOptions(projectOpts),
	}, nil
}

// BuildHeatmap computes daily usage over the last 53 weeks (371 days) ending today in f.Loc.
func BuildHeatmap(ctx context.Context, st *store.Store, f Filter, now time.Time) (HeatmapResponse, error) {
	if f.Loc == nil {
		f.Loc = time.Local
	}
	settings := LoadSettings(ctx, st)
	pricer := NewPricer(settings.CustomPrices)

	localNow := now.In(f.Loc)
	endDay := time.Date(localNow.Year(), localNow.Month(), localNow.Day(), 0, 0, 0, 0, f.Loc)
	// Align start to Sunday 52 weeks before current week's Sunday (GitHub/Magpie 53-week grid).
	weekday := int(endDay.Weekday()) // 0 = Sun
	startDay := endDay.AddDate(0, 0, -(52*7 + weekday))

	rawRows, err := st.ListUsageRows(ctx, startDay.UTC(), endDay.AddDate(0, 0, 1).UTC())
	if err != nil {
		return HeatmapResponse{}, err
	}
	rows := enrichRows(rawRows, pricer)

	dayMap := map[string]*HeatmapDay{}
	var days []HeatmapDay
	for d := startDay; !d.After(endDay); d = d.AddDate(0, 0, 1) {
		key := d.Format("2006-01-02")
		days = append(days, HeatmapDay{Date: key})
	}
	for i := range days {
		dayMap[days[i].Date] = &days[i]
	}

	fNoDay := f
	fNoDay.Day = ""
	for _, r := range rows {
		if !matchesFilter(r, fNoDay) {
			continue
		}
		key := r.raw.CreatedAt.In(f.Loc).Format("2006-01-02")
		if d := dayMap[key]; d != nil {
			d.Tokens += r.total
			d.Calls++
			d.CostUSD += r.costUSD
		}
	}

	var maxTok, maxCalls int
	var maxCost float64
	for _, d := range days {
		if d.Tokens > maxTok {
			maxTok = d.Tokens
		}
		if d.Calls > maxCalls {
			maxCalls = d.Calls
		}
		if d.CostUSD > maxCost {
			maxCost = d.CostUSD
		}
	}

	return HeatmapResponse{
		StartDate: startDay.Format("2006-01-02"),
		EndDate:   endDay.Format("2006-01-02"),
		Days:      days,
		MaxTokens: maxTok,
		MaxCalls:  maxCalls,
		MaxCost:   maxCost,
	}, nil
}

// WriteCSV streams all matching ledger rows (unpaginated, up to 100,000, newest first) as UTF-8 CSV.
func WriteCSV(ctx context.Context, st *store.Store, w io.Writer, periodRaw, fromRaw, toRaw string, f Filter, now time.Time) error {
	if f.Loc == nil {
		f.Loc = time.Local
	}
	res, err := buildLedger(ctx, st, periodRaw, fromRaw, toRaw, f, 0, 100000, 100000, now)
	if err != nil {
		return err
	}
	// UTF-8 BOM so Excel opens Chinese topic/agent names cleanly.
	_, _ = w.Write([]byte{0xEF, 0xBB, 0xBF})
	cw := csv.NewWriter(w)
	header := []string{
		"time", "topic", "project", "agent", "adapter", "model", "status",
		"input_tokens", "cache_read_tokens", "cache_write_tokens", "output_tokens", "reasoning_tokens", "total_tokens",
		"cost_usd", "price_source", "duration_ms", "ttft_ms", "tps", "tool_calls", "error",
	}
	if err := cw.Write(header); err != nil {
		return err
	}
	for _, r := range res.Rows {
		rec := []string{
			r.CreatedAt.In(f.Loc).Format(time.RFC3339),
			r.TopicTitle,
			r.ProjectName,
			r.AgentName,
			r.Adapter,
			r.Model,
			r.Status,
			strconv.Itoa(r.InputTokens),
			strconv.Itoa(r.CacheReadTokens),
			strconv.Itoa(r.CacheWriteTokens),
			strconv.Itoa(r.OutputTokens),
			strconv.Itoa(r.ReasoningTokens),
			strconv.Itoa(r.TotalTokens),
			fmt.Sprintf("%.6f", r.CostUSD),
			r.PriceSource,
			strconv.FormatInt(r.DurationMS, 10),
			strconv.FormatInt(r.TTFTMS, 10),
			fmt.Sprintf("%.1f", r.TPS),
			strconv.Itoa(r.ToolCalls),
			r.ErrorText,
		}
		if err := cw.Write(rec); err != nil {
			return err
		}
	}
	cw.Flush()
	return cw.Error()
}

func matchesFilter(r enrichedRow, f Filter) bool {
	if f.AgentID != "" && r.raw.AgentID != f.AgentID {
		return false
	}
	if f.Model != "" {
		if f.Model == "__unknown__" {
			if r.model != "" {
				return false
			}
		} else if !strings.EqualFold(r.model, f.Model) {
			return false
		}
	}
	if f.ProjectID != "" {
		if f.ProjectID == "__none__" {
			if r.raw.ProjectID != "" {
				return false
			}
		} else if r.raw.ProjectID != f.ProjectID {
			return false
		}
	}
	if f.TopicID != "" && r.raw.TopicID != f.TopicID {
		return false
	}
	switch strings.ToLower(strings.TrimSpace(f.Status)) {
	case "ok", "complete":
		if r.isErr {
			return false
		}
	case "error", "err":
		if !r.isErr {
			return false
		}
	}
	if f.Day != "" {
		if r.raw.CreatedAt.In(f.Loc).Format("2006-01-02") != strings.TrimSpace(f.Day) {
			return false
		}
	}
	if q := strings.ToLower(strings.TrimSpace(f.Query)); q != "" {
		hay := strings.ToLower(strings.Join([]string{
			r.raw.TopicTitle, r.raw.AgentName, r.model, r.adapter, r.raw.ProjectName, r.raw.ErrorText,
		}, " "))
		if !strings.Contains(hay, q) {
			return false
		}
	}
	return true
}

func toLedgerRow(r enrichedRow) LedgerRow {
	return LedgerRow{
		MessageID:        r.raw.MessageID,
		TopicID:          r.raw.TopicID,
		TopicTitle:       firstNonEmpty(r.raw.TopicTitle, "未命名话题"),
		Channel:          string(r.raw.Channel),
		AgentID:          r.raw.AgentID,
		AgentName:        firstNonEmpty(r.raw.AgentName, r.raw.AgentID),
		AgentAvatar:      r.raw.AgentAvatar,
		AgentColor:       r.raw.AgentColor,
		Adapter:          r.adapter,
		Model:            r.model,
		ProjectID:        r.raw.ProjectID,
		ProjectName:      r.raw.ProjectName,
		Status:           string(r.raw.Status),
		ErrorText:        r.raw.ErrorText,
		InputTokens:      r.in,
		OutputTokens:     r.out,
		CacheReadTokens:  r.cacheRead,
		CacheWriteTokens: r.cacheWrite,
		ReasoningTokens:  r.reasoning,
		TotalTokens:      r.total,
		CostUSD:          r.costUSD,
		PriceSource:      r.priceSource,
		DurationMS:       r.durationMS,
		TTFTMS:           r.ttftMS,
		TPS:              r.tps,
		ToolCalls:        r.toolCalls,
		CreatedAt:        r.raw.CreatedAt,
	}
}

func splitKeyOf(r enrichedRow, splitBy string) (key, label, color string) {
	switch splitBy {
	case "agent":
		k := firstNonEmpty(r.raw.AgentID, r.raw.AgentName, "unknown")
		return k, firstNonEmpty(r.raw.AgentName, k), r.raw.AgentColor
	case "project":
		if r.raw.ProjectID == "" {
			return "__none__", "未关联项目", ""
		}
		return r.raw.ProjectID, r.raw.ProjectName, ""
	default:
		if r.model == "" {
			return "__unknown__", "未记录模型", ""
		}
		return r.model, r.model, ""
	}
}

func initBuckets(since, until time.Time, hourly bool, rows []enrichedRow, loc *time.Location, now time.Time) ([]Bucket, map[string]int) {
	localNow := now.In(loc)
	start := since.In(loc)
	end := until.In(loc)

	if since.IsZero() {
		if len(rows) > 0 {
			first := rows[0].raw.CreatedAt.In(loc)
			start = time.Date(first.Year(), first.Month(), first.Day(), 0, 0, 0, 0, loc)
		} else {
			start = time.Date(localNow.Year(), localNow.Month(), localNow.Day(), 0, 0, 0, 0, loc).AddDate(0, 0, -29)
		}
		end = time.Date(localNow.Year(), localNow.Month(), localNow.Day(), 0, 0, 0, 0, loc).AddDate(0, 0, 1)
	}

	buckets := make([]Bucket, 0, 32)
	idx := map[string]int{}

	if hourly {
		for t := start; t.Before(end); t = t.Add(time.Hour) {
			k := bucketKey(t, true)
			if _, exists := idx[k]; exists {
				continue
			}
			idx[k] = len(buckets)
			buckets = append(buckets, Bucket{
				Key:   k,
				Label: t.Format("15:00"),
			})
		}
		return buckets, idx
	}

	startDay := time.Date(start.Year(), start.Month(), start.Day(), 0, 0, 0, 0, loc)
	for d := startDay; d.Before(end); d = d.AddDate(0, 0, 1) {
		k := bucketKey(d, false)
		if _, exists := idx[k]; exists {
			continue
		}
		idx[k] = len(buckets)
		buckets = append(buckets, Bucket{
			Key:   k,
			Label: d.Format("01/02"),
		})
	}
	return buckets, idx
}

func bucketKey(t time.Time, hourly bool) string {
	if hourly {
		return t.Format("2006-01-02T15")
	}
	return t.Format("2006-01-02")
}

func sortOptions(m map[string]*FilterOption) []FilterOption {
	out := make([]FilterOption, 0, len(m))
	for _, v := range m {
		out = append(out, *v)
	}
	sort.Slice(out, func(i, j int) bool {
		if out[i].Count != out[j].Count {
			return out[i].Count > out[j].Count
		}
		return out[i].Label < out[j].Label
	})
	return out
}

func firstNonEmpty(vals ...string) string {
	for _, v := range vals {
		if s := strings.TrimSpace(v); s != "" {
			return s
		}
	}
	return ""
}

func maxInt(a, b int) int {
	if a > b {
		return a
	}
	return b
}

func minInt(a, b int) int {
	if a < b {
		return a
	}
	return b
}

func maxInt64(a, b int64) int64 {
	if a > b {
		return a
	}
	return b
}
