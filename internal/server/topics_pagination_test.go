package server

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/meow-club/clowder-ai-air/internal/store"
)

func TestListTopicsPaginationAndArchivedCount(t *testing.T) {
	t.Parallel()
	srv, _ := setupIngressTestServer(t)
	h := srv.Handler()
	ctx := context.Background()

	// Seed 7 active topics and 3 archived topics.
	for i := 0; i < 7; i++ {
		if _, err := srv.store.CreateTopic(ctx, store.Topic{
			Title: fmt.Sprintf("Active %02d", i),
		}, nil); err != nil {
			t.Fatalf("create active %d: %v", i, err)
		}
	}
	for i := 0; i < 3; i++ {
		if _, err := srv.store.CreateTopic(ctx, store.Topic{
			Title:    fmt.Sprintf("Archived %02d", i),
			Archived: true,
		}, nil); err != nil {
			t.Fatalf("create archived %d: %v", i, err)
		}
	}

	fetch := func(qs string) (int, []store.Topic, int, string) {
		t.Helper()
		req := httptest.NewRequest(http.MethodGet, "/api/v1/topics"+qs, nil)
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, req)
		if rec.Code != http.StatusOK {
			return rec.Code, nil, 0, rec.Body.String()
		}
		var payload struct {
			Topics        []store.Topic `json:"topics"`
			ArchivedCount int           `json:"archivedCount"`
		}
		if err := json.Unmarshal(rec.Body.Bytes(), &payload); err != nil {
			t.Fatalf("decode %q response: %v body=%s", qs, err, rec.Body.String())
		}
		return rec.Code, payload.Topics, payload.ArchivedCount, rec.Body.String()
	}

	// 1. Default (no limit/offset) stays backward-compatible and returns all active topics + archivedCount.
	code, allActive, archCount, _ := fetch("")
	if code != http.StatusOK || len(allActive) != 7 || archCount != 3 {
		t.Fatalf("default list: code=%d len=%d archivedCount=%d", code, len(allActive), archCount)
	}

	// 2. Paginate active topics across non-divisible page sizes (3 + 3 + 1 + 0).
	var collected []string
	for offset := 0; offset < 12; offset += 3 {
		code, page, cnt, _ := fetch(fmt.Sprintf("?limit=3&offset=%d", offset))
		if code != http.StatusOK || cnt != 3 {
			t.Fatalf("page offset=%d: code=%d archivedCount=%d", offset, code, cnt)
		}
		for _, tp := range page {
			collected = append(collected, tp.ID)
		}
	}
	if len(collected) != len(allActive) {
		t.Fatalf("collected %d topics across pages, want %d", len(collected), len(allActive))
	}
	for i, tp := range allActive {
		if collected[i] != tp.ID {
			t.Fatalf("page order mismatch at %d: got %s want %s", i, collected[i], tp.ID)
		}
	}

	// 3. Limit-only and offset-only queries.
	code, firstTwo, _, _ := fetch("?limit=2")
	if code != http.StatusOK || len(firstTwo) != 2 || firstTwo[0].ID != allActive[0].ID || firstTwo[1].ID != allActive[1].ID {
		t.Fatalf("limit-only mismatch: code=%d got=%v", code, firstTwo)
	}
	code, afterFive, _, _ := fetch("?offset=5")
	if code != http.StatusOK || len(afterFive) != 2 || afterFive[0].ID != allActive[5].ID || afterFive[1].ID != allActive[6].ID {
		t.Fatalf("offset-only mismatch: code=%d got=%v", code, afterFive)
	}

	// 4. archived=only and archived=all with pagination keep accurate archivedCount.
	code, allArchived, archCnt, _ := fetch("?archived=only")
	if code != http.StatusOK || len(allArchived) != 3 || archCnt != 3 {
		t.Fatalf("archived=only full: code=%d len=%d archivedCount=%d", code, len(allArchived), archCnt)
	}
	code, archPage, archCnt, _ := fetch("?archived=only&limit=2&offset=1")
	if code != http.StatusOK || len(archPage) != 2 || archCnt != 3 || archPage[0].ID != allArchived[1].ID || archPage[1].ID != allArchived[2].ID {
		t.Fatalf("archived=only paged: code=%d len=%d archivedCount=%d", code, len(archPage), archCnt)
	}
	code, allCombinedPage, archCnt, _ := fetch("?archived=all&limit=4&offset=0")
	if code != http.StatusOK || len(allCombinedPage) != 4 || archCnt != 3 {
		t.Fatalf("archived=all paged: code=%d len=%d archivedCount=%d", code, len(allCombinedPage), archCnt)
	}

	// 5. Invalid limit/offset parameters must fail cleanly with 400.
	invalidQueries := []string{
		"?limit=0",
		"?limit=-1",
		"?limit=1001",
		"?limit=abc",
		"?limit=1.5",
		"?offset=-1",
		"?offset=xyz",
		"?limit=10&offset=-3",
	}
	for _, qs := range invalidQueries {
		code, _, _, body := fetch(qs)
		if code != http.StatusBadRequest {
			t.Fatalf("query %q: expected 400, got %d body=%s", qs, code, body)
		}
	}
}
