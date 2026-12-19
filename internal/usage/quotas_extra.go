package usage

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"math"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"time"

	clowderruntime "github.com/meow-club/clowder-ai-air/internal/runtime"
)

func defaultOpenCodeAuthPath() string { return clowderruntime.OpenCodeAuthPath() }
func defaultPiAgentDir() string       { return clowderruntime.PiAgentDir() }
func defaultKimiHome() string         { return clowderruntime.KimiHomeDir() }
func defaultDSHHome() string          { return clowderruntime.DSHHomeDir() }
func defaultDevinCredPath() string    { return clowderruntime.DevinCredPath() }
func defaultGrokHome() string         { return clowderruntime.GrokHomeDir() }

var agyStatusEmailRe = regexp.MustCompile(`(?i)signed in as\s+([^\s(]+)`)

func defaultAgyTokenPath() string { return clowderruntime.AgyTokenPath() }

func (qs *QuotaService) probeAgyAccount(ctx context.Context, bin string) string {
	tctx, cancel := context.WithTimeout(ctx, 3*time.Second)
	defer cancel()
	stdout, stderr, err := qs.runCmdFn(tctx, "", clowderruntime.WithAgyAutoUpdateDisabled(nil), bin, "login", "--status")
	if err != nil && len(stdout) == 0 && len(stderr) == 0 {
		return ""
	}
	combined := strings.TrimSpace(ansiStripRE.ReplaceAllString(string(stdout)+"\n"+string(stderr), ""))
	if m := agyStatusEmailRe.FindStringSubmatch(combined); len(m) == 2 {
		return strings.TrimRight(m[1], ".,;:")
	}
	return ""
}

func (qs *QuotaService) probeAgyPlan(ctx context.Context) string {
	qs.mu.Lock()
	provider := qs.agyAuthProvider
	qs.mu.Unlock()

	var raw []byte
	if provider != nil {
		raw = provider(ctx)
	}
	if len(bytes.TrimSpace(raw)) == 0 && qs.agyTokenPathFn != nil {
		if p := strings.TrimSpace(qs.agyTokenPathFn()); p != "" {
			if b, err := os.ReadFile(p); err == nil {
				raw = b
			}
		}
	}
	accessTok := clowderruntime.ExtractAntigravityAccessToken(raw)
	if accessTok == "" {
		return ""
	}
	pctx, cancel := context.WithTimeout(ctx, 4*time.Second)
	defer cancel()
	plan, err := clowderruntime.FetchAntigravityPlan(pctx, qs.httpClient, qs.agyCodeAssistBaseURL, accessTok)
	if err != nil {
		return ""
	}
	return plan
}

// --- 4. Zhipu GLM Coding Plan / Z.ai Quota Probe ---

func (qs *QuotaService) discoverZaiCredential() (apiKey, baseURL, source string) {
	if k := strings.TrimSpace(qs.envLookupFn("ZHIPU_API_KEY")); k != "" {
		return k, qs.zaiCNBaseURL, "ZHIPU_API_KEY"
	}
	if k := strings.TrimSpace(qs.envLookupFn("ZAI_API_KEY")); k != "" {
		return k, qs.zaiGlobalURL, "ZAI_API_KEY"
	}
	piDir := qs.piAgentDirFn()
	if piDir == "" {
		return "", "", ""
	}
	raw, err := os.ReadFile(filepath.Join(piDir, "auth.json"))
	if err != nil {
		return "", "", ""
	}
	var entries map[string]struct {
		Key    string `json:"key"`
		APIKey string `json:"apiKey"`
		Token  string `json:"token"`
	}
	if json.Unmarshal(raw, &entries) != nil {
		return "", "", ""
	}
	for _, cand := range []struct {
		name string
		cn   bool
	}{
		{"zai-coding-cn", true},
		{"zhipu-coding", true},
		{"zhipu", true},
		{"bigmodel", true},
		{"zai-coding", false},
		{"zai", false},
	} {
		e, ok := entries[cand.name]
		if !ok {
			continue
		}
		key := firstNonEmpty(e.Key, e.APIKey, e.Token)
		if key == "" {
			continue
		}
		if cand.cn {
			return key, qs.zaiCNBaseURL, cand.name
		}
		return key, qs.zaiGlobalURL, cand.name
	}
	return "", "", ""
}

func (qs *QuotaService) probeZai(ctx context.Context, now time.Time) (QuotaCard, bool) {
	apiKey, baseURL, source := qs.discoverZaiCredential()
	if apiKey == "" || baseURL == "" {
		return QuotaCard{}, false
	}

	reqCtx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	endpoint := strings.TrimRight(baseURL, "/") + "/api/monitor/usage/quota/limit"
	req, err := http.NewRequestWithContext(reqCtx, http.MethodGet, endpoint, nil)
	if err != nil {
		return QuotaCard{}, false
	}
	// Zhipu / Z.ai monitor endpoint takes the raw API key in Authorization header.
	req.Header.Set("Authorization", apiKey)
	req.Header.Set("Accept", "application/json")

	card := QuotaCard{
		Provider: "zai",
		Name:     "GLM Coding Plan",
		Account:  source,
		Windows:  []QuotaWindow{},
	}

	resp, err := qs.httpClient.Do(req)
	if err != nil {
		card.Error = fmt.Sprintf("请求失败: %v", err)
		return card, true
	}
	defer resp.Body.Close()
	body, _ := io.ReadAll(io.LimitReader(resp.Body, 512<<10))
	if resp.StatusCode == http.StatusUnauthorized || resp.StatusCode == http.StatusForbidden {
		card.Error = "API Key 无效或已失效"
		return card, true
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		card.Error = fmt.Sprintf("上游返回 HTTP %d", resp.StatusCode)
		return card, true
	}

	plan, ws, ok, errMsg := parseZaiQuotaJSON(body)
	if !ok {
		if errMsg != "" {
			card.Error = errMsg
			return card, true
		}
		// Pay-as-you-go key with no coding plan limits: stay quiet.
		return QuotaCard{}, false
	}
	card.Plan = plan
	card.Windows = ws
	tNow := now
	card.ReadAt = &tNow
	return card, true
}

func parseZaiQuotaJSON(body []byte) (plan string, windows []QuotaWindow, ok bool, errMsg string) {
	var r struct {
		Success *bool  `json:"success"`
		Code    int    `json:"code"`
		Msg     string `json:"msg"`
		Data    *struct {
			Level  string `json:"level"`
			Limits []struct {
				Type          string   `json:"type"`
				Unit          int      `json:"unit"`
				Number        int      `json:"number"`
				Percentage    *float64 `json:"percentage"`
				NextResetTime int64    `json:"nextResetTime"`
			} `json:"limits"`
		} `json:"data"`
	}
	if err := json.Unmarshal(body, &r); err != nil {
		return "", nil, false, "无法解析智谱额度响应"
	}
	if (r.Success != nil && !*r.Success) || r.Data == nil {
		msg := strings.TrimSpace(r.Msg)
		lower := strings.ToLower(msg)
		// Non-plan / expired pay-as-you-go key: stay quiet rather than showing a noisy error card.
		if msg == "" || strings.Contains(lower, "不存在") || strings.Contains(lower, "no coding plan") || strings.Contains(lower, "not found") {
			return "", nil, false, ""
		}
		return "", nil, false, msg
	}
	if len(r.Data.Limits) == 0 {
		return "", nil, false, ""
	}

	ws := make([]QuotaWindow, 0, len(r.Data.Limits))
	for _, l := range r.Data.Limits {
		var used float64
		if l.Percentage != nil {
			used = math.Min(100, math.Max(0, math.Round(*l.Percentage*10)/10))
		}
		w := QuotaWindow{UsedPercent: used}
		if l.NextResetTime > 0 {
			t := time.UnixMilli(l.NextResetTime).UTC()
			w.ResetsAt = &t
		}
		switch {
		case strings.EqualFold(l.Type, "TIME_LIMIT"):
			w.Name = "MCP · 月度"
			w.SpanSeconds = 30 * 86400
		case l.Unit == 3:
			n := l.Number
			if n <= 0 {
				n = 5
			}
			w.Name = fmt.Sprintf("%d 小时", n)
			w.SpanSeconds = int64(n) * 3600
		case l.Unit == 6:
			w.Name = "7 天"
			w.SpanSeconds = 7 * 86400
		default:
			w.Name = "额度"
		}
		ws = append(ws, w)
	}
	sort.SliceStable(ws, func(i, j int) bool {
		si, sj := ws[i].SpanSeconds, ws[j].SpanSeconds
		if si == 0 {
			si = math.MaxInt64
		}
		if sj == 0 {
			sj = math.MaxInt64
		}
		return si < sj
	})
	return strings.TrimSpace(r.Data.Level), ws, true, ""
}

// --- 5. Kimi Code / Moonshot Quota & Balance Probe ---

var (
	kimiKeyRe     = regexp.MustCompile(`(?m)^\s*api_key\s*=\s*"([^"]+)"`)
	kimiBaseURLRe = regexp.MustCompile(`(?m)^\s*base_url\s*=\s*"([^"]+)"`)
)

func (qs *QuotaService) discoverKimiCredential() (token, baseURL, mode, account string) {
	kimiDir := qs.kimiHomeFn()
	if kimiDir != "" {
		for _, fname := range []string{"credentials.json", "auth.json"} {
			raw, err := os.ReadFile(filepath.Join(kimiDir, fname))
			if err != nil {
				continue
			}
			var cred struct {
				AccessToken string `json:"access_token"`
				Token       string `json:"token"`
				APIKey      string `json:"api_key"`
				Email       string `json:"email"`
			}
			if json.Unmarshal(raw, &cred) == nil {
				if tok := firstNonEmpty(cred.AccessToken, cred.Token, cred.APIKey); tok != "" {
					return tok, qs.kimiCodeBaseURL, "coding", strings.TrimSpace(cred.Email)
				}
			}
		}
		if raw, err := os.ReadFile(filepath.Join(kimiDir, "config.toml")); err == nil {
			src := string(raw)
			if km := kimiKeyRe.FindStringSubmatch(src); len(km) == 2 && strings.TrimSpace(km[1]) != "" {
				key := strings.TrimSpace(km[1])
				var cfgBase string
				if bm := kimiBaseURLRe.FindStringSubmatch(src); len(bm) == 2 {
					cfgBase = strings.TrimSpace(bm[1])
				}
				if strings.Contains(cfgBase, "/coding") || strings.Contains(cfgBase, "api.kimi.") {
					u := cfgBase
					if u == "" {
						u = qs.kimiCodeBaseURL
					}
					return key, u, "coding", "Kimi Code"
				}
				if strings.Contains(cfgBase, "moonshot.ai") {
					return key, qs.moonshotAIURL, "moonshot", "Moonshot AI"
				}
				if strings.Contains(cfgBase, "moonshot.cn") {
					return key, qs.moonshotCNURL, "moonshot", "Moonshot CN"
				}
				return key, qs.kimiCodeBaseURL, "coding", "Kimi Code"
			}
		}
	}
	if k := strings.TrimSpace(qs.envLookupFn("KIMI_API_KEY")); k != "" {
		return k, qs.kimiCodeBaseURL, "coding", "KIMI_API_KEY"
	}
	if k := strings.TrimSpace(qs.envLookupFn("MOONSHOT_API_KEY")); k != "" {
		return k, qs.moonshotCNURL, "moonshot", "MOONSHOT_API_KEY"
	}
	return "", "", "", ""
}

func (qs *QuotaService) probeKimi(ctx context.Context, now time.Time) (QuotaCard, bool) {
	token, baseURL, mode, account := qs.discoverKimiCredential()
	if token == "" || baseURL == "" {
		return QuotaCard{}, false
	}

	reqCtx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()

	if mode == "moonshot" {
		endpoint := strings.TrimRight(baseURL, "/") + "/v1/users/me/balance"
		req, err := http.NewRequestWithContext(reqCtx, http.MethodGet, endpoint, nil)
		if err != nil {
			return QuotaCard{}, false
		}
		req.Header.Set("Authorization", "Bearer "+token)
		req.Header.Set("Accept", "application/json")

		card := QuotaCard{
			Provider: "kimi",
			Name:     "Moonshot · Kimi",
			Account:  account,
			Windows:  []QuotaWindow{},
		}
		resp, err := qs.httpClient.Do(req)
		if err != nil {
			card.Error = fmt.Sprintf("请求失败: %v", err)
			return card, true
		}
		defer resp.Body.Close()
		body, _ := io.ReadAll(io.LimitReader(resp.Body, 256<<10))
		if resp.StatusCode == http.StatusUnauthorized || resp.StatusCode == http.StatusForbidden {
			card.Error = "API Key 无效或已失效"
			return card, true
		}
		if resp.StatusCode < 200 || resp.StatusCode >= 300 {
			card.Error = fmt.Sprintf("上游返回 HTTP %d", resp.StatusCode)
			return card, true
		}
		var r struct {
			Data struct {
				Available any `json:"available_balance"`
			} `json:"data"`
		}
		if json.Unmarshal(body, &r) != nil {
			card.Error = "无法解析 Moonshot 余额响应"
			return card, true
		}
		val := anyFloat(r.Data.Available)
		if val < 0 {
			return QuotaCard{}, false
		}
		sign := "¥"
		if strings.Contains(baseURL, "moonshot.ai") {
			sign = "$"
		}
		card.Balance = fmt.Sprintf("%s%.2f", sign, val)
		card.Windows = []QuotaWindow{{Name: "可用余额", Display: card.Balance}}
		tNow := now
		card.ReadAt = &tNow
		return card, true
	}

	endpoint := strings.TrimRight(baseURL, "/") + "/usages"
	req, err := http.NewRequestWithContext(reqCtx, http.MethodGet, endpoint, nil)
	if err != nil {
		return QuotaCard{}, false
	}
	req.Header.Set("Authorization", "Bearer "+token)
	req.Header.Set("Accept", "application/json")

	card := QuotaCard{
		Provider: "kimi",
		Name:     "Kimi Code",
		Account:  account,
		Windows:  []QuotaWindow{},
	}
	resp, err := qs.httpClient.Do(req)
	if err != nil {
		card.Error = fmt.Sprintf("请求失败: %v", err)
		return card, true
	}
	defer resp.Body.Close()
	body, _ := io.ReadAll(io.LimitReader(resp.Body, 512<<10))
	if resp.StatusCode == http.StatusUnauthorized || resp.StatusCode == http.StatusForbidden {
		card.Error = "登录态已失效，请重新运行 kimi login"
		return card, true
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		card.Error = fmt.Sprintf("上游返回 HTTP %d", resp.StatusCode)
		return card, true
	}
	ws, ok := parseKimiCodeUsageJSON(body)
	if !ok {
		return QuotaCard{}, false
	}
	card.Windows = ws
	tNow := now
	card.ReadAt = &tNow
	return card, true
}

// ParseKimiCodeUsageJSON parses Kimi Code `/usages` responses (supporting modern
// `limits[]`, `usage`, and legacy `usages` schemas) into normalized QuotaWindows.
func ParseKimiCodeUsageJSON(body []byte) ([]QuotaWindow, bool) {
	return parseKimiCodeUsageJSON(body)
}

func parseKimiCodeUsageJSON(body []byte) ([]QuotaWindow, bool) {
	type row map[string]any
	var r struct {
		Usage  row            `json:"usage"`
		Usages map[string]row `json:"usages"`
		Limits []struct {
			Window row `json:"window"`
			Detail row `json:"detail"`
		} `json:"limits"`
	}
	if err := json.Unmarshal(body, &r); err != nil {
		return nil, false
	}

	resetOf := func(d row) *time.Time {
		for _, k := range []string{"resetTime", "resetAt", "reset_at", "reset_time"} {
			if s, _ := d[k].(string); s != "" {
				if t, err := time.Parse(time.RFC3339Nano, s); err == nil {
					utc := t.UTC()
					return &utc
				}
			}
			if n := anyFloat(d[k]); n > 0 {
				t := time.Unix(int64(n), 0).UTC()
				if n > 1e11 {
					t = time.UnixMilli(int64(n)).UTC()
				}
				return &t
			}
		}
		return nil
	}

	makeWin := func(d row, name string, spanSecs int64) (QuotaWindow, bool) {
		lim := anyFloat(d["limit"])
		if lim <= 0 {
			return QuotaWindow{}, false
		}
		used := anyFloat(d["used"])
		if used < 0 {
			rem := anyFloat(d["remaining"])
			if rem < 0 {
				return QuotaWindow{}, false
			}
			used = lim - rem
		}
		pct := math.Min(100, math.Max(0, math.Round((used/lim)*1000)/10))
		return QuotaWindow{
			Name:        name,
			UsedPercent: pct,
			SpanSeconds: spanSecs,
			ResetsAt:    resetOf(d),
		}, true
	}

	var out []QuotaWindow
	for _, l := range r.Limits {
		d := l.Detail
		if d == nil {
			d = l.Window
		}
		dur := anyFloat(l.Window["duration"])
		unit, _ := l.Window["timeUnit"].(string)
		var spanSecs int64
		switch {
		case strings.Contains(unit, "MINUTE"):
			spanSecs = int64(dur) * 60
		case strings.Contains(unit, "HOUR"):
			spanSecs = int64(dur) * 3600
		case strings.Contains(unit, "DAY"):
			spanSecs = int64(dur) * 86400
		case strings.Contains(unit, "WEEK"):
			spanSecs = int64(dur) * 7 * 86400
		case strings.Contains(unit, "MONTH"):
			spanSecs = int64(dur) * 30 * 86400
		}
		name := formatWindowSpan(spanSecs)
		if spanSecs == 30*86400 {
			name = "月度"
		}
		if w, ok := makeWin(d, name, spanSecs); ok {
			out = append(out, w)
		}
	}
	if len(out) == 0 && r.Usage != nil {
		if w, ok := makeWin(r.Usage, "7 天", 7*86400); ok {
			out = append(out, w)
		}
	}
	for _, spec := range []struct {
		key      string
		camel    string
		name     string
		spanSecs int64
	}{
		{"limit_5h", "limit5h", "5 小时", 5 * 3600},
		{"limit_7d", "limit7d", "7 天", 7 * 86400},
		{"limit_month_total", "limitMonthTotal", "月度", 30 * 86400},
		{"limit_month_code", "limitMonthCode", "月度", 30 * 86400},
	} {
		d := r.Usages[spec.key]
		if d == nil {
			d = r.Usages[spec.camel]
		}
		if d == nil {
			continue
		}
		ratio := anyFloat(d["used_ratio"])
		if ratio < 0 {
			ratio = anyFloat(d["usedRatio"])
		}
		if ratio < 0 {
			continue
		}
		pct := math.Min(100, math.Max(0, math.Round(ratio*1000)/10))
		// Avoid duplicating same span already added.
		dup := false
		for i := range out {
			if out[i].SpanSeconds == spec.spanSecs {
				out[i] = QuotaWindow{Name: spec.name, UsedPercent: pct, SpanSeconds: spec.spanSecs, ResetsAt: resetOf(d)}
				dup = true
				break
			}
		}
		if !dup {
			out = append(out, QuotaWindow{Name: spec.name, UsedPercent: pct, SpanSeconds: spec.spanSecs, ResetsAt: resetOf(d)})
		}
	}
	if len(out) == 0 {
		return nil, false
	}
	sort.SliceStable(out, func(i, j int) bool {
		si, sj := out[i].SpanSeconds, out[j].SpanSeconds
		if si == 0 {
			si = math.MaxInt64
		}
		if sj == 0 {
			sj = math.MaxInt64
		}
		return si < sj
	})
	return out, true
}

// --- 6. DeepSeek API Balance Probe ---

func (qs *QuotaService) discoverDeepSeekKey() (key, source string) {
	if k := strings.TrimSpace(qs.envLookupFn("DEEPSEEK_API_KEY")); k != "" {
		return k, "DEEPSEEK_API_KEY"
	}
	dshDir := qs.dshHomeFn()
	if dshDir == "" {
		return "", ""
	}
	raw, err := os.ReadFile(filepath.Join(dshDir, ".env"))
	if err != nil {
		return "", ""
	}
	for _, ln := range strings.Split(string(raw), "\n") {
		k, v, ok := strings.Cut(strings.TrimSpace(ln), "=")
		if ok && strings.TrimSpace(k) == "DEEPSEEK_API_KEY" {
			val := strings.Trim(strings.TrimSpace(v), `"'`)
			if val != "" {
				return val, "~/.dsh/.env"
			}
		}
	}
	return "", ""
}

func (qs *QuotaService) probeDeepSeek(ctx context.Context, now time.Time) (QuotaCard, bool) {
	apiKey, source := qs.discoverDeepSeekKey()
	if apiKey == "" {
		return QuotaCard{}, false
	}

	reqCtx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	endpoint := strings.TrimRight(qs.deepseekBaseURL, "/") + "/user/balance"
	req, err := http.NewRequestWithContext(reqCtx, http.MethodGet, endpoint, nil)
	if err != nil {
		return QuotaCard{}, false
	}
	req.Header.Set("Authorization", "Bearer "+apiKey)
	req.Header.Set("Accept", "application/json")

	card := QuotaCard{
		Provider: "deepseek",
		Name:     "DeepSeek API",
		Account:  source,
		Windows:  []QuotaWindow{},
	}
	resp, err := qs.httpClient.Do(req)
	if err != nil {
		card.Error = fmt.Sprintf("请求失败: %v", err)
		return card, true
	}
	defer resp.Body.Close()
	body, _ := io.ReadAll(io.LimitReader(resp.Body, 256<<10))
	if resp.StatusCode == http.StatusUnauthorized || resp.StatusCode == http.StatusForbidden {
		card.Error = "DeepSeek API Key 无效"
		return card, true
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		card.Error = fmt.Sprintf("上游返回 HTTP %d", resp.StatusCode)
		return card, true
	}

	balance, windows, held, ok := ParseDeepSeekBalanceJSON(body)
	if !ok {
		card.Error = "无法解析 DeepSeek 余额响应"
		return card, true
	}
	card.Balance = balance
	card.Windows = windows
	card.Held = held
	tNow := now
	card.ReadAt = &tNow
	return card, true
}

// ParseDeepSeekBalanceJSON parses DeepSeek `/user/balance` JSON into a combined balance
// string, per-currency windows (splitting topped-up and granted balances), and held flag.
func ParseDeepSeekBalanceJSON(body []byte) (balance string, windows []QuotaWindow, held bool, ok bool) {
	var r struct {
		IsAvailable  bool `json:"is_available"`
		BalanceInfos []struct {
			Currency        string `json:"currency"`
			TotalBalance    string `json:"total_balance"`
			GrantedBalance  string `json:"granted_balance"`
			ToppedUpBalance string `json:"topped_up_balance"`
		} `json:"balance_infos"`
	}
	if json.Unmarshal(body, &r) != nil || len(r.BalanceInfos) == 0 {
		return "", nil, false, false
	}

	var parts []string
	windows = []QuotaWindow{}
	for _, info := range r.BalanceInfos {
		sign := currencySymbol(info.Currency)
		tot, err := strconv.ParseFloat(strings.TrimSpace(info.TotalBalance), 64)
		if err != nil {
			continue
		}
		parts = append(parts, fmt.Sprintf("%s%.2f", sign, tot))
		granted, _ := strconv.ParseFloat(strings.TrimSpace(info.GrantedBalance), 64)
		topped, _ := strconv.ParseFloat(strings.TrimSpace(info.ToppedUpBalance), 64)
		if granted > 0 && topped > 0 {
			windows = append(windows,
				QuotaWindow{Name: "充值余额", Display: fmt.Sprintf("%s%.2f", sign, topped)},
				QuotaWindow{Name: "赠送余额", Display: fmt.Sprintf("%s%.2f", sign, granted)},
			)
		} else {
			windows = append(windows, QuotaWindow{
				Name:    "账户余额",
				Display: fmt.Sprintf("%s%.2f", sign, tot),
			})
		}
	}
	if len(parts) == 0 {
		return "", nil, false, false
	}
	return strings.Join(parts, " · "), windows, !r.IsAvailable, true
}

func currencySymbol(code string) string {
	switch strings.ToUpper(strings.TrimSpace(code)) {
	case "CNY", "RMB":
		return "¥"
	case "USD":
		return "$"
	case "EUR":
		return "€"
	default:
		if code != "" {
			return strings.ToUpper(code) + " "
		}
		return ""
	}
}

// --- 7. Devin Quota & Status Probe (GetUserStatus Connect-RPC + `devin auth status` fallback) ---

func (qs *QuotaService) probeDevin(ctx context.Context, now time.Time) (QuotaCard, bool) {
	credPath := qs.devinCredPathFn()
	if credPath == "" {
		return QuotaCard{}, false
	}
	raw, err := os.ReadFile(credPath)
	if err != nil || len(bytes.TrimSpace(raw)) == 0 {
		return QuotaCard{}, false
	}

	cred := clowderruntime.ParseDevinCredentialsTOML(raw)
	if cred.HasWindsurfKey || qs.devinServerURL != "" {
		st, status, fetchErr := clowderruntime.FetchDevinUserStatus(ctx, qs.httpClient, cred, qs.devinServerURL)
		if fetchErr == nil {
			ws := make([]QuotaWindow, 0, len(st.Windows))
			for _, w := range st.Windows {
				ws = append(ws, QuotaWindow{
					Name:        w.Name,
					UsedPercent: w.UsedPercent,
					SpanSeconds: w.SpanSeconds,
					ResetsAt:    w.ResetsAt,
					Display:     w.Display,
				})
			}
			tNow := now
			return QuotaCard{
				Provider: "devin",
				Name:     "Devin",
				Account:  st.Account,
				Plan:     st.Plan,
				Until:    st.Until,
				Windows:  ws,
				ReadAt:   &tNow,
				Held:     st.LimitReached,
			}, true
		}
		if status == http.StatusUnauthorized || status == http.StatusForbidden {
			return QuotaCard{
				Provider: "devin",
				Name:     "Devin",
				Windows:  []QuotaWindow{},
				Error:    "Devin 登录态已失效，请运行 devin auth login 重新登录",
			}, true
		}
		if bin, berr := qs.lookPathFn("devin"); berr != nil || bin == "" {
			return QuotaCard{
				Provider: "devin",
				Name:     "Devin",
				Windows:  []QuotaWindow{},
				Error:    fmt.Sprintf("查询失败: %v", fetchErr),
			}, true
		}
	}

	bin, err := qs.lookPathFn("devin")
	if err != nil || bin == "" {
		return QuotaCard{}, false
	}

	reqCtx, cancel := context.WithTimeout(ctx, 12*time.Second)
	defer cancel()
	stdout, stderr, runErr := qs.runCmdFn(reqCtx, "", nil, bin, "auth", "status")
	txt := strings.TrimSpace(ansiStripRE.ReplaceAllString(string(stdout)+"\n"+string(stderr), ""))
	if txt == "" {
		return QuotaCard{}, false
	}
	lower := strings.ToLower(txt)
	for _, revoked := range []string{
		"not logged in",
		"not authenticated",
		"authentication required",
		"invalid token",
		"try logging out and logging in again",
	} {
		if strings.Contains(lower, revoked) {
			return QuotaCard{}, false
		}
	}
	if runErr != nil && !strings.Contains(lower, "logged in") {
		return QuotaCard{}, false
	}

	var email, name, tier, plan, membership string
	for _, ln := range strings.Split(txt, "\n") {
		k, v, has := strings.Cut(strings.TrimSpace(ln), ":")
		if !has {
			continue
		}
		v = strings.TrimSpace(v)
		switch strings.ToLower(strings.TrimSpace(k)) {
		case "email":
			if email == "" {
				email = v
			}
		case "name":
			if name == "" {
				name = v
			}
		case "tier":
			if tier == "" {
				tier = v
			}
		case "plan":
			if plan == "" {
				plan = v
			}
		case "team membership":
			if membership == "" {
				membership = v
			}
		}
	}
	if email == "" && tier == "" && plan == "" {
		return QuotaCard{}, false
	}

	card := QuotaCard{
		Provider: "devin",
		Name:     "Devin",
		Account:  firstNonEmpty(email, name),
		Plan:     firstNonEmpty(tier, plan),
		Windows:  []QuotaWindow{},
	}
	statusDisp := "订阅生效中"
	if strings.EqualFold(membership, "approved") {
		statusDisp = "已激活 · " + firstNonEmpty(tier, plan, "Active")
	} else if tier != "" {
		statusDisp = tier
	}
	card.Windows = append(card.Windows, QuotaWindow{
		Name:    "账户状态",
		Display: statusDisp,
	})
	tNow := now
	card.ReadAt = &tNow
	return card, true
}

// --- 8. Grok Plan Usage Probe (cli-chat-proxy.grok.com/v1/billing + `grok usage --json` fallback) ---

func (qs *QuotaService) refreshGrokAuthFile(ctx context.Context, grokHome string) (clowderruntime.GrokCredential, bool) {
	bin, err := qs.lookPathFn("grok")
	if err != nil || bin == "" {
		return clowderruntime.GrokCredential{}, false
	}
	reqCtx, cancel := context.WithTimeout(ctx, 12*time.Second)
	defer cancel()
	var env []string
	if grokHome != "" {
		env = append(os.Environ(), "GROK_HOME="+grokHome)
	}
	_, _, _ = qs.runCmdFn(reqCtx, "", env, bin, "models")
	raw, err := os.ReadFile(filepath.Join(grokHome, "auth.json"))
	if err != nil {
		return clowderruntime.GrokCredential{}, false
	}
	return clowderruntime.ParseGrokAuthJSON(raw)
}

func (qs *QuotaService) probeGrok(ctx context.Context, now time.Time) (QuotaCard, bool) {
	grokHome := qs.grokHomeFn()
	if grokHome == "" {
		return QuotaCard{}, false
	}
	raw, err := os.ReadFile(filepath.Join(grokHome, "auth.json"))
	if err != nil {
		return QuotaCard{}, false
	}
	cred, ok := clowderruntime.ParseGrokAuthJSON(raw)
	if !ok {
		return QuotaCard{}, false
	}

	refreshed := false
	if cred.NeedsRefresh(now) {
		refreshed = true
		if fresh, fok := qs.refreshGrokAuthFile(ctx, grokHome); fok {
			cred = fresh
		}
	}

	reqCtx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	st, status, fetchErr := clowderruntime.FetchGrokBilling(reqCtx, qs.httpClient, qs.grokBaseURL, cred.Key)
	if status == http.StatusUnauthorized && !refreshed {
		refreshed = true
		if fresh, fok := qs.refreshGrokAuthFile(ctx, grokHome); fok && fresh.Key != "" {
			cred = fresh
			st, status, fetchErr = clowderruntime.FetchGrokBilling(reqCtx, qs.httpClient, qs.grokBaseURL, cred.Key)
		}
	}
	if fetchErr == nil && len(st.Windows) > 0 {
		ws := make([]QuotaWindow, 0, len(st.Windows))
		for _, w := range st.Windows {
			ws = append(ws, QuotaWindow{
				Name:        w.Name,
				UsedPercent: w.UsedPercent,
				SpanSeconds: w.SpanSeconds,
				ResetsAt:    w.ResetsAt,
				Display:     w.Display,
			})
		}
		tNow := now
		return QuotaCard{
			Provider: "grok",
			Name:     "Grok",
			Account:  cred.Email,
			Plan:     st.Plan,
			Windows:  ws,
			ReadAt:   &tNow,
		}, true
	}
	if status == http.StatusUnauthorized || status == http.StatusForbidden {
		return QuotaCard{
			Provider: "grok",
			Name:     "Grok",
			Account:  cred.Email,
			Windows:  []QuotaWindow{},
			Error:    "Grok 登录态已失效，请运行 grok login 重新登录",
		}, true
	}

	// Fallback: try `grok usage --json` in case future CLI versions support it directly.
	if bin, err := qs.lookPathFn("grok"); err == nil && bin != "" {
		cliCtx, cliCancel := context.WithTimeout(ctx, 8*time.Second)
		defer cliCancel()
		stdout, _, runErr := qs.runCmdFn(cliCtx, "", nil, bin, "usage", "--json")
		if runErr == nil || len(bytes.TrimSpace(stdout)) > 0 {
			if plan, ws, pok := parseGrokUsageJSON(stdout, now); pok {
				tNow := now
				return QuotaCard{
					Provider: "grok",
					Name:     "Grok",
					Account:  cred.Email,
					Plan:     plan,
					Windows:  ws,
					ReadAt:   &tNow,
				}, true
			}
		}
	}

	if fetchErr != nil {
		return QuotaCard{
			Provider: "grok",
			Name:     "Grok",
			Account:  cred.Email,
			Windows:  []QuotaWindow{},
			Error:    fmt.Sprintf("查询 Grok 额度失败: %v", fetchErr),
		}, true
	}
	return QuotaCard{}, false
}

func readGrokSignedInEmail(raw []byte) (string, bool) {
	type entry struct {
		Key         string `json:"key"`
		AccessToken string `json:"access_token"`
		Token       string `json:"token"`
		Email       string `json:"email"`
	}
	var flat entry
	if json.Unmarshal(raw, &flat) == nil && firstNonEmpty(flat.Key, flat.AccessToken, flat.Token) != "" {
		return strings.TrimSpace(flat.Email), true
	}
	var nested map[string]entry
	if json.Unmarshal(raw, &nested) == nil && len(nested) > 0 {
		keys := make([]string, 0, len(nested))
		for k := range nested {
			keys = append(keys, k)
		}
		sort.Strings(keys)
		for _, k := range keys {
			c := nested[k]
			if firstNonEmpty(c.Key, c.AccessToken, c.Token) != "" {
				return strings.TrimSpace(c.Email), true
			}
		}
	}
	return "", false
}

func parseGrokUsageJSON(raw []byte, now time.Time) (string, []QuotaWindow, bool) {
	raw = bytes.TrimSpace(raw)
	if len(raw) == 0 || raw[0] != '{' {
		return "", nil, false
	}
	var payload struct {
		Plan    string `json:"plan"`
		Tier    string `json:"tier"`
		Windows []struct {
			Name              string   `json:"name"`
			Label             string   `json:"label"`
			UsedPercent       float64  `json:"used_percent"`
			UsedPercentCamel  float64  `json:"usedPercent"`
			RemainingPercent  *float64 `json:"remaining_percent"`
			WindowSeconds     int64    `json:"window_seconds"`
			ResetAt           string   `json:"reset_at"`
			ResetsAt          string   `json:"resets_at"`
			ResetAfterSeconds int64    `json:"reset_after_seconds"`
		} `json:"windows"`
	}
	if err := json.Unmarshal(raw, &payload); err != nil || len(payload.Windows) == 0 {
		return "", nil, false
	}
	ws := make([]QuotaWindow, 0, len(payload.Windows))
	for _, w := range payload.Windows {
		pct := w.UsedPercent
		if pct == 0 && w.UsedPercentCamel > 0 {
			pct = w.UsedPercentCamel
		}
		if pct == 0 && w.RemainingPercent != nil {
			pct = 100 - *w.RemainingPercent
		}
		pct = math.Min(100, math.Max(0, math.Round(pct*10)/10))
		name := firstNonEmpty(w.Label, w.Name)
		if name == "" {
			name = formatWindowSpan(w.WindowSeconds)
		}
		qw := QuotaWindow{
			Name:        name,
			UsedPercent: pct,
			SpanSeconds: w.WindowSeconds,
		}
		if ts := firstNonEmpty(w.ResetsAt, w.ResetAt); ts != "" {
			if t, err := time.Parse(time.RFC3339Nano, ts); err == nil {
				utc := t.UTC()
				qw.ResetsAt = &utc
			}
		} else if w.ResetAfterSeconds > 0 {
			t := now.Add(time.Duration(w.ResetAfterSeconds) * time.Second).UTC()
			qw.ResetsAt = &t
		}
		ws = append(ws, qw)
	}
	if len(ws) == 0 {
		return "", nil, false
	}
	return firstNonEmpty(payload.Plan, payload.Tier), ws, true
}

// --- 9. Gemini CLI Quota Probe (Google Code Assist) ---

func defaultGeminiHome() string { return clowderruntime.GeminiConfigDir() }

func (qs *QuotaService) discoverGeminiOAuth() (accessToken, account, project string, present bool) {
	dir := ""
	if qs.geminiHomeFn != nil {
		dir = qs.geminiHomeFn()
	}
	if dir == "" {
		return "", "", "", false
	}
	raw, err := os.ReadFile(filepath.Join(dir, "oauth_creds.json"))
	if err != nil {
		return "", "", "", false
	}
	var creds struct {
		AccessToken string `json:"access_token"`
		Token       string `json:"token"`
		Email       string `json:"email"`
		Project     string `json:"project"`
	}
	if json.Unmarshal(raw, &creds) != nil {
		return "", "", "", false
	}
	tok := firstNonEmpty(creds.AccessToken, creds.Token)
	if tok == "" {
		return "", "", "", false
	}
	acc := strings.TrimSpace(creds.Email)
	if acc == "" {
		if gaRaw, err := os.ReadFile(filepath.Join(dir, "google_accounts.json")); err == nil {
			var ga struct {
				Active string `json:"active"`
			}
			if json.Unmarshal(gaRaw, &ga) == nil {
				acc = strings.TrimSpace(ga.Active)
			}
		}
	}
	proj := firstNonEmpty(creds.Project, qs.envLookupFn("GOOGLE_CLOUD_PROJECT"))
	return tok, acc, proj, true
}

func (qs *QuotaService) probeGemini(ctx context.Context, now time.Time) (QuotaCard, bool) {
	token, account, project, present := qs.discoverGeminiOAuth()
	if !present {
		return QuotaCard{}, false
	}

	card := QuotaCard{
		Provider: "gemini",
		Name:     "Gemini CLI",
		Account:  account,
		Windows:  []QuotaWindow{},
	}

	plan, windows, status, err := ProbeGeminiCodeAssist(ctx, qs.httpClient, qs.geminiBaseURL, token, project, now)
	if err != nil {
		if status == http.StatusUnauthorized || status == http.StatusForbidden {
			card.Error = "OAuth 凭据已过期，请运行 gemini 重新登录"
		} else {
			card.Error = fmt.Sprintf("查询失败: %v", err)
		}
		return card, true
	}
	card.Plan = plan
	card.Windows = windows
	tNow := now
	card.ReadAt = &tNow
	return card, true
}

// ProbeGeminiCodeAssist queries Google Code Assist loadCodeAssist + retrieveUserQuota
// for a single Gemini CLI OAuth access token. Shared by QuotaService and accounts.geminiDriver.
func ProbeGeminiCodeAssist(
	ctx context.Context,
	client *http.Client,
	baseURL string,
	token string,
	project string,
	now time.Time,
) (plan string, windows []QuotaWindow, status int, err error) {
	if client == nil {
		client = http.DefaultClient
	}
	base := strings.TrimRight(strings.TrimSpace(baseURL), "/")
	if base == "" {
		base = "https://cloudcode-pa.googleapis.com"
	}
	reqCtx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()

	call := func(endpoint string, reqBody any, out any) (int, error) {
		payload, err := json.Marshal(reqBody)
		if err != nil {
			return 0, err
		}
		req, err := http.NewRequestWithContext(reqCtx, http.MethodPost, endpoint, bytes.NewReader(payload))
		if err != nil {
			return 0, err
		}
		req.Header.Set("Authorization", "Bearer "+token)
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("Accept", "application/json")
		resp, err := client.Do(req)
		if err != nil {
			return 0, err
		}
		defer resp.Body.Close()
		body, _ := io.ReadAll(io.LimitReader(resp.Body, 512<<10))
		if resp.StatusCode < 200 || resp.StatusCode >= 300 {
			return resp.StatusCode, fmt.Errorf("HTTP %d", resp.StatusCode)
		}
		if out != nil && len(bytes.TrimSpace(body)) > 0 {
			if err := json.Unmarshal(body, out); err != nil {
				return resp.StatusCode, err
			}
		}
		return resp.StatusCode, nil
	}

	loadBody := map[string]any{
		"metadata": map[string]any{
			"ideType":    "IDE_UNSPECIFIED",
			"platform":   "PLATFORM_UNSPECIFIED",
			"pluginType": "GEMINI",
		},
	}
	if project != "" {
		loadBody["cloudaicompanionProject"] = project
	}
	var loadResp struct {
		CloudaicompanionProject string `json:"cloudaicompanionProject"`
		CurrentTier             *struct {
			ID   string `json:"id"`
			Name string `json:"name"`
		} `json:"currentTier"`
	}
	status, err = call(base+"/v1internal:loadCodeAssist", loadBody, &loadResp)
	if err != nil {
		return "", nil, status, err
	}
	if loadResp.CurrentTier != nil {
		plan = firstNonEmpty(loadResp.CurrentTier.Name, loadResp.CurrentTier.ID)
	}
	projID := firstNonEmpty(loadResp.CloudaicompanionProject, project)
	if projID == "" {
		return plan, []QuotaWindow{{Name: "账号状态", Display: "已登录（未绑定 GCP 项目）"}}, http.StatusOK, nil
	}

	var quotaResp struct {
		Buckets []struct {
			ModelID           string   `json:"modelId"`
			RemainingFraction *float64 `json:"remainingFraction"`
			ResetTime         string   `json:"resetTime"`
		} `json:"buckets"`
	}
	status, err = call(base+"/v1internal:retrieveUserQuota", map[string]any{"project": projID}, &quotaResp)
	if err != nil {
		return plan, nil, status, err
	}

	seen := map[string]bool{}
	var ws []QuotaWindow
	for _, b := range quotaResp.Buckets {
		id := strings.TrimSpace(b.ModelID)
		if id == "" || seen[id] || strings.HasSuffix(id, "_vertex") || b.RemainingFraction == nil {
			continue
		}
		seen[id] = true
		used := (1.0 - *b.RemainingFraction) * 100.0
		used = math.Min(100, math.Max(0, math.Round(used*10)/10))
		qw := QuotaWindow{
			Name:        id,
			UsedPercent: used,
		}
		if ts := strings.TrimSpace(b.ResetTime); ts != "" {
			if t, parseErr := time.Parse(time.RFC3339, ts); parseErr == nil {
				utc := t.UTC()
				qw.ResetsAt = &utc
				qw.SpanSeconds = 24 * 3600
			}
		}
		ws = append(ws, qw)
	}
	sort.Slice(ws, func(i, j int) bool { return ws[i].Name < ws[j].Name })
	if len(ws) == 0 {
		ws = []QuotaWindow{{Name: "账号状态", Display: "已登录"}}
	}
	_ = now
	return plan, ws, http.StatusOK, nil
}

func (qs *QuotaService) callGeminiCodeAssist(ctx context.Context, endpoint, token string, reqBody any, out any) (int, error) {
	b, err := json.Marshal(reqBody)
	if err != nil {
		return 0, err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, endpoint, bytes.NewReader(b))
	if err != nil {
		return 0, err
	}
	req.Header.Set("Authorization", "Bearer "+token)
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("User-Agent", "GeminiCLI/0.1.0 (darwin; arm64)")
	resp, err := qs.httpClient.Do(req)
	if err != nil {
		return 0, err
	}
	defer resp.Body.Close()
	body, _ := io.ReadAll(io.LimitReader(resp.Body, 512<<10))
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return resp.StatusCode, fmt.Errorf("HTTP %d", resp.StatusCode)
	}
	if err := json.Unmarshal(body, out); err != nil {
		return resp.StatusCode, err
	}
	return resp.StatusCode, nil
}

func (qs *QuotaService) probeGoogleAIUltra(ctx context.Context, now time.Time) (QuotaCard, bool) {
	dir := qs.piAgentDirFn()
	if dir == "" {
		return QuotaCard{}, false
	}
	raw, err := os.ReadFile(filepath.Join(dir, "auth.json"))
	if err != nil {
		return QuotaCard{}, false
	}
	cred, ok := clowderruntime.ParsePiGoogleAIUltraAuthJSON(raw)
	if !ok {
		return QuotaCard{}, false
	}
	card := QuotaCard{Provider: "google-ai-ultra", Name: "Google AI Ultra", Account: "Pi · 第三方 Agent 共享池", Plan: "Ultra", ReadAt: &now}

	const expiredHint = "访问令牌已过期，向 Pi 发一条消息即可自动刷新；若授权已满 7 天，请在终端运行 pi 并执行 /login google-ai-ultra。"
	const forbiddenHint = "Google 拒绝了额度查询（403），请确认账号已订阅 Google AI Ultra，或在终端运行 pi 并执行 /login google-ai-ultra 重新授权。"
	if cred.Access == "" || (cred.ExpiresAt != nil && !cred.ExpiresAt.After(now)) {
		card.Error = expiredHint
		return card, true
	}
	reqCtx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	q, status, err := clowderruntime.FetchGoogleAIUltraQuota(reqCtx, qs.httpClient, qs.googleAIUltraBaseURL, cred.Access)
	if err != nil {
		switch status {
		case http.StatusUnauthorized:
			card.Error = expiredHint
		case http.StatusForbidden:
			card.Error = forbiddenHint
		default:
			card.Error = fmt.Sprintf("查询失败: %v", err)
		}
		return card, true
	}
	card.Windows = []QuotaWindow{{Name: "月度共享额度", UsedPercent: q.UsedPercent, SpanSeconds: 30 * 86400, ResetsAt: q.ResetTime}}
	if models := clowderruntime.FormatGoogleAIUltraModelUsages(q.ModelUsages); models != "" {
		card.Windows = append(card.Windows, QuotaWindow{Name: "已用占比", Display: models})
	}
	return card, true
}
