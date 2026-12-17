package server

import (
	"bytes"
	"context"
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

	proj, err := st.EnsureProject(ctx, "demo-proj", "/tmp/demo-proj")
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
	srv.ownerHandler().ServeHTTP(rec, req)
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
	srv.ownerHandler().ServeHTTP(recPut, reqPut)
	if recPut.Code != http.StatusOK {
		t.Fatalf("save settings status=%d body=%s", recPut.Code, recPut.Body.String())
	}

	// Verify summary reflects custom price & CNY immediately
	req2 := httptest.NewRequest(http.MethodGet, "/api/v1/usage/summary?period=7d", nil)
	rec2 := httptest.NewRecorder()
	srv.ownerHandler().ServeHTTP(rec2, req2)
	var sum2 usage.SummaryResponse
	_ = json.Unmarshal(rec2.Body.Bytes(), &sum2)
	if sum2.Currency != "CNY" || sum2.USDToCNY != 7.3 || len(sum2.ByModel) != 1 || sum2.ByModel[0].PriceSource != "custom" {
		t.Fatalf("custom settings not applied: %+v", sum2)
	}

	// 3. Requests & CSV & Heatmap
	reqLed := httptest.NewRequest(http.MethodGet, "/api/v1/usage/requests?period=7d&splitBy=agent", nil)
	recLed := httptest.NewRecorder()
	srv.ownerHandler().ServeHTTP(recLed, reqLed)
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
	srv.ownerHandler().ServeHTTP(recCSV, reqCSV)
	if recCSV.Code != http.StatusOK || !strings.Contains(recCSV.Body.String(), "gpt-6-sol") {
		t.Fatalf("csv failed status=%d", recCSV.Code)
	}

	reqHM := httptest.NewRequest(http.MethodGet, "/api/v1/usage/heatmap?tz=Asia/Shanghai", nil)
	recHM := httptest.NewRecorder()
	srv.ownerHandler().ServeHTTP(recHM, reqHM)
	if recHM.Code != http.StatusOK {
		t.Fatalf("heatmap status=%d", recHM.Code)
	}
}
