package server

import (
	"bytes"
	"context"
	"encoding/csv"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"

	"github.com/meow-club/clowder-ai-air/internal/engine"
	"github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/store"
	"github.com/meow-club/clowder-ai-air/internal/usage"
)

func TestUsageEndpoints(t *testing.T) {
	t.Parallel()
	st, err := store.Open(filepath.Join(t.TempDir(), "usage.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()
	runners := runtime.NewDefaultRegistry()
	eng := engine.New(st, runners)
	srv := New(st, eng, runners)
	defer srv.Close()

	ctx := context.Background()

	proj, err := st.EnsureProject(ctx, "demo-proj", t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	ag, err := st.CreateAgent(ctx, store.Agent{
		Name:        "codex-cat",
		DisplayName: "Codex",
		Adapter:     "codex",
		Model:       "gpt-6-sol",
		Available:   true,
	})
	if err != nil {
		t.Fatal(err)
	}
	topic, err := st.CreateTopic(ctx, store.Topic{Title: "API 用量测试", PreferredAgentIDs: []string{ag.ID}}, []string{proj.ID})
	if err != nil {
		t.Fatal(err)
	}
	_, err = st.CreateMessage(ctx, store.Message{
		TopicID:    topic.ID,
		SenderType: store.SenderAgent,
		SenderName: ag.DisplayName,
		AgentID:    ag.ID,
		Content:    "done",
		Status:     store.StatusComplete,
		Usage: &store.Usage{
			InputTokens:     5000,
			OutputTokens:    1200,
			CacheReadTokens: 15000,
			Model:           "gpt-6-sol",
			Adapter:         "codex",
			DurationMS:      3200,
			TTFTMS:          400,
			ToolCalls:       2,
		},
	})
	if err != nil {
		t.Fatal(err)
	}

	// 1. Summary
	req := httptest.NewRequest(http.MethodGet, "/api/v1/usage/summary?period=7d&tz=Asia/Shanghai", nil)
	rec := httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("summary status=%d body=%s", rec.Code, rec.Body.String())
	}
	var sum usage.SummaryResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &sum); err != nil {
		t.Fatal(err)
	}
	if sum.Totals.Calls != 1 || sum.Totals.TotalTokens != 21200 || sum.Totals.CostUSD <= 0 {
		t.Fatalf("unexpected summary totals: %+v", sum.Totals)
	}

	// 2. Save custom settings (CNY + custom model price)
	payload, _ := json.Marshal(usage.Settings{
		Currency: "CNY",
		USDToCNY: 7.3,
		CustomPrices: map[string]usage.ModelPrice{
			"gpt-6-sol": {Input: 100, Output: 200, CacheRead: 10},
		},
	})
	reqPut := httptest.NewRequest(http.MethodPut, "/api/v1/usage/settings", bytes.NewReader(payload))
	recPut := httptest.NewRecorder()
	srv.Handler().ServeHTTP(recPut, reqPut)
	if recPut.Code != http.StatusOK {
		t.Fatalf("save settings status=%d body=%s", recPut.Code, recPut.Body.String())
	}

	// Verify summary reflects custom price & CNY immediately
	req2 := httptest.NewRequest(http.MethodGet, "/api/v1/usage/summary?period=7d", nil)
	rec2 := httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec2, req2)
	var sum2 usage.SummaryResponse
	_ = json.Unmarshal(rec2.Body.Bytes(), &sum2)
	if sum2.Currency != "CNY" || sum2.USDToCNY != 7.3 || len(sum2.ByModel) != 1 || sum2.ByModel[0].PriceSource != "custom" {
		t.Fatalf("custom settings not applied: %+v", sum2)
	}

	// 3. Requests & CSV & Heatmap
	reqLed := httptest.NewRequest(http.MethodGet, "/api/v1/usage/requests?period=7d&splitBy=agent", nil)
	recLed := httptest.NewRecorder()
	srv.Handler().ServeHTTP(recLed, reqLed)
	if recLed.Code != http.StatusOK {
		t.Fatalf("requests status=%d", recLed.Code)
	}
	var led usage.LedgerResponse
	_ = json.Unmarshal(recLed.Body.Bytes(), &led)
	if led.TotalRows != 1 || len(led.Rows) != 1 || led.Rows[0].TopicTitle != "API 用量测试" {
		t.Fatalf("unexpected ledger: %+v", led)
	}

	reqCSV := httptest.NewRequest(http.MethodGet, "/api/v1/usage/requests.csv?period=7d", nil)
	recCSV := httptest.NewRecorder()
	srv.Handler().ServeHTTP(recCSV, reqCSV)
	if recCSV.Code != http.StatusOK || !strings.Contains(recCSV.Body.String(), "gpt-6-sol") {
		t.Fatalf("csv failed status=%d", recCSV.Code)
	}

	reqHM := httptest.NewRequest(http.MethodGet, "/api/v1/usage/heatmap?tz=Asia/Shanghai", nil)
	recHM := httptest.NewRecorder()
	srv.Handler().ServeHTTP(recHM, reqHM)
	if recHM.Code != http.StatusOK {
		t.Fatalf("heatmap status=%d", recHM.Code)
	}
}

func TestUsageRequestsCSVFormulaInjectionAndHeaders(t *testing.T) {
	t.Parallel()
	st, err := store.Open(filepath.Join(t.TempDir(), "usage-csv.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()
	runners := runtime.NewDefaultRegistry()
	eng := engine.New(st, runners)
	srv := New(st, eng, runners)
	defer srv.Close()

	ctx := context.Background()

	proj, err := st.EnsureProject(ctx, "+proj-danger", t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	ag, err := st.CreateAgent(ctx, store.Agent{
		Name:        "agent-csv",
		DisplayName: "@agent-bot",
		Adapter:     "codex",
		Model:       "-model-v1",
		Available:   true,
	})
	if err != nil {
		t.Fatal(err)
	}

	cases := []struct {
		name         string
		topicTitle   string
		model        string
		adapter      string
		errorText    string
		wantTopic    string
		wantModel    string
		wantAdapter  string
		wantError    string
		inputTokens  int
		outputTokens int
	}{
		{
			name:         "issue-170-repro-equals-quotes-commas",
			topicTitle:   `=1+1,"a,b",c`,
			model:        "-model-v1",
			adapter:      "codex",
			errorText:    "\t=HYPERLINK(\"http://example.com\")",
			wantTopic:    `'=1+1,"a,b",c`,
			wantModel:    "'-model-v1",
			wantAdapter:  "codex",
			wantError:    "'\t=HYPERLINK(\"http://example.com\")",
			inputTokens:  120,
			outputTokens: 32,
		},
		{
			name:         "leading-spaces-and-cr-and-newlines",
			topicTitle:   "+SUM(1,2)\nline2",
			model:        "@cmd",
			adapter:      "-codex",
			errorText:    "   +cmd|' /C calc'!A0",
			wantTopic:    "'+SUM(1,2)\nline2",
			wantModel:    "'@cmd",
			wantAdapter:  "'-codex",
			wantError:    "'   +cmd|' /C calc'!A0",
			inputTokens:  200,
			outputTokens: 50,
		},
		{
			name:         "leading-cr-error",
			topicTitle:   "-2+3",
			model:        "=model",
			adapter:      "codex",
			errorText:    "\r=1+1",
			wantTopic:    "'-2+3",
			wantModel:    "'=model",
			wantAdapter:  "codex",
			wantError:    "'\r=1+1",
			inputTokens:  250,
			outputTokens: 60,
		},
		{
			name:         "normal-text-with-commas-quotes-newlines-unchanged",
			topicTitle:   "正常标题, \"带引号\"\n第二行",
			model:        "gpt-6-sol",
			adapter:      "codex",
			errorText:    "rate limited: a=b, retry-after=5",
			wantTopic:    "正常标题, \"带引号\"\n第二行",
			wantModel:    "gpt-6-sol",
			wantAdapter:  "codex",
			wantError:    "rate limited: a=b, retry-after=5",
			inputTokens:  300,
			outputTokens: 80,
		},
	}

	for _, tc := range cases {
		topic, err := st.CreateTopic(ctx, store.Topic{Title: tc.topicTitle, PreferredAgentIDs: []string{ag.ID}}, []string{proj.ID})
		if err != nil {
			t.Fatalf("%s: create topic: %v", tc.name, err)
		}
		_, err = st.CreateMessage(ctx, store.Message{
			TopicID:    topic.ID,
			SenderType: store.SenderAgent,
			SenderName: ag.DisplayName,
			AgentID:    ag.ID,
			Content:    "ok",
			Status:     store.StatusComplete,
			ErrorText:  tc.errorText,
			Usage: &store.Usage{
				InputTokens:  tc.inputTokens,
				OutputTokens: tc.outputTokens,
				Model:        tc.model,
				Adapter:      tc.adapter,
				DurationMS:   8005,
				TTFTMS:       4,
				ToolCalls:    2,
			},
		})
		if err != nil {
			t.Fatalf("%s: create message: %v", tc.name, err)
		}
	}

	reqCSV := httptest.NewRequest(http.MethodGet, `/api/v1/usage/requests.csv?period=7d&tz=UTC`, nil)
	recCSV := httptest.NewRecorder()
	srv.Handler().ServeHTTP(recCSV, reqCSV)

	if recCSV.Code != http.StatusOK {
		t.Fatalf("csv status=%d body=%s", recCSV.Code, recCSV.Body.String())
	}
	if got := recCSV.Header().Get("X-Content-Type-Options"); got != "nosniff" {
		t.Fatalf("X-Content-Type-Options=%q want %q", got, "nosniff")
	}
	if got := recCSV.Header().Get("Content-Type"); got != "text/csv; charset=utf-8" {
		t.Fatalf("Content-Type=%q want text/csv; charset=utf-8", got)
	}

	raw := recCSV.Body.Bytes()
	if !bytes.HasPrefix(raw, []byte{0xEF, 0xBB, 0xBF}) {
		t.Fatalf("expected UTF-8 BOM prefix")
	}
	// Verify raw RFC 4180 escaping on the Issue #170 repro string.
	if !strings.Contains(string(raw), `"'=1+1,""a,b"",c"`) {
		t.Fatalf("expected neutralized and RFC4180-quoted repro cell in CSV:\n%s", string(raw))
	}

	rows, err := csv.NewReader(bytes.NewReader(raw[3:])).ReadAll()
	if err != nil {
		t.Fatalf("parse CSV: %v\nraw:\n%s", err, string(raw))
	}
	if len(rows) != 1+len(cases) {
		t.Fatalf("rows=%d want %d", len(rows), 1+len(cases))
	}

	// Build map by input_tokens (unique per case) since rows are newest-first.
	byInput := make(map[string][]string, len(cases))
	for _, r := range rows[1:] {
		if len(r) != 20 {
			t.Fatalf("unexpected column count %d: %#v", len(r), r)
		}
		byInput[r[7]] = r
	}

	for _, tc := range cases {
		key := ""
		switch tc.inputTokens {
		case 120:
			key = "120"
		case 200:
			key = "200"
		case 250:
			key = "250"
		case 300:
			key = "300"
		}
		row := byInput[key]
		if row == nil {
			t.Fatalf("%s: missing row for input_tokens=%s", tc.name, key)
		}
		// Column 0: standard RFC3339 time must not be quoted with leading apostrophe.
		if strings.HasPrefix(row[0], "'") {
			t.Fatalf("%s: time column unexpectedly prefixed: %q", tc.name, row[0])
		}
		if row[1] != tc.wantTopic {
			t.Fatalf("%s: topic=%q want %q", tc.name, row[1], tc.wantTopic)
		}
		if row[2] != "'+proj-danger" {
			t.Fatalf("%s: project=%q want %q", tc.name, row[2], "'+proj-danger")
		}
		if row[3] != "'@agent-bot" {
			t.Fatalf("%s: agent=%q want %q", tc.name, row[3], "'@agent-bot")
		}
		if row[4] != tc.wantAdapter {
			t.Fatalf("%s: adapter=%q want %q", tc.name, row[4], tc.wantAdapter)
		}
		if row[5] != tc.wantModel {
			t.Fatalf("%s: model=%q want %q", tc.name, row[5], tc.wantModel)
		}
		if row[6] != "complete" {
			t.Fatalf("%s: status=%q want complete", tc.name, row[6])
		}
		// Numeric columns must remain raw numbers without leading single quote.
		for _, idx := range []int{7, 8, 9, 10, 11, 12, 13, 15, 16, 17, 18} {
			if strings.HasPrefix(row[idx], "'") {
				t.Fatalf("%s: numeric col %d unexpectedly prefixed: %q", tc.name, idx, row[idx])
			}
		}
		if row[15] != "8005" || row[16] != "4" || row[18] != "2" {
			t.Fatalf("%s: unexpected numeric metrics duration=%q ttft=%q tools=%q", tc.name, row[15], row[16], row[18])
		}
		if row[19] != tc.wantError {
			t.Fatalf("%s: error=%q want %q", tc.name, row[19], tc.wantError)
		}
	}

	// Verify Content-Disposition sanitizes hostile period characters.
	reqBadPeriod := httptest.NewRequest(http.MethodGet, "/api/v1/usage/requests.csv?period=7d%22%3Bevil", nil)
	recBadPeriod := httptest.NewRecorder()
	srv.Handler().ServeHTTP(recBadPeriod, reqBadPeriod)
	disp := recBadPeriod.Header().Get("Content-Disposition")
	if strings.Contains(disp, ";evil") || strings.Count(disp, `"`) != 2 {
		t.Fatalf("Content-Disposition not sanitized: %q", disp)
	}
}
