package usage

import (
	"context"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"
	"time"
)

func TestGoogleAIUltraQuota(t *testing.T) {
	ctx := context.Background()
	const auth = `{"google-ai-ultra":{"type":"oauth","access":"first","refresh":"r","expires":1797648013276,"dpopKey":{},"dpopNonce":"n"}}`
	const response = `{"remainingPercentage":94.9,"resetTime":"2027-01-01T08:00:00Z","modelUsages":[{"modelId":"b","usedPercentage":20},{"modelId":"a","usedPercentage":20},{"modelId":"gemini-4-neon","usedPercentage":60}]}`

	dir := t.TempDir()
	now := time.UnixMilli(1797648013000)
	m := &QuotaService{piAgentDirFn: func() string { return dir }}
	if _, ok := m.probeGoogleAIUltra(ctx, now); ok {
		t.Fatal("unexpected card")
	}
	save := func(raw string) {
		t.Helper()
		if err := os.WriteFile(filepath.Join(dir, "auth.json"), []byte(raw), 0600); err != nil {
			t.Fatal(err)
		}
	}
	save(auth)

	for _, status := range []int{200, 401, 403, 0} {
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if status == 0 {
				t.Error("expired credential sent")
				return
			}
			w.WriteHeader(status)
			fmt.Fprint(w, response)
		}))
		m.httpClient = srv.Client()
		m.googleAIUltraBaseURL = srv.URL
		if status == 0 {
			now = now.Add(time.Minute)
		}
		card, ok := m.probeGoogleAIUltra(ctx, now)
		if !ok {
			t.Fatal("missing card")
		}
		srv.Close()
		if status == 200 {
			if card.Error != "" || len(card.Windows) != 2 || card.Windows[0].UsedPercent != 5.1 || card.Windows[1].Display == "" {
				t.Fatalf("%+v", card)
			}
		} else if card.Error == "" {
			t.Fatalf("missing error for %d", status)
		}
	}

}
