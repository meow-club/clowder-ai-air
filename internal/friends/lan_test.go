package friends

import (
	"context"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestTryLANAddrsMarksTruncatedAckBodyUncertain(t *testing.T) {
	fake := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = io.Copy(io.Discard, r.Body)
		w.Header().Set("Content-Length", "128")
		w.WriteHeader(http.StatusOK)
		if fl, ok := w.(http.Flusher); ok {
			fl.Flush()
		}
		hj, ok := w.(http.Hijacker)
		if !ok {
			t.Errorf("test server ResponseWriter does not support hijacking")
			return
		}
		conn, buf, err := hj.Hijack()
		if err != nil {
			t.Errorf("hijack failed: %v", err)
			return
		}
		_, _ = buf.WriteString(`{"partial":`)
		_ = buf.Flush()
		_ = conn.Close()
	}))
	defer fake.Close()

	addr := strings.TrimPrefix(fake.URL, "http://")
	resp, _, _, uncertain, err := tryLANAddrs(context.Background(), []string{addr}, []byte(`{"reqId":"r1"}`), nil)
	if err == nil || resp != nil {
		t.Fatalf("truncated ACK body must fail: resp=%v err=%v", resp, err)
	}
	if !uncertain {
		t.Fatalf("truncated ACK body after HTTP 200 headers must be uncertain: %v", err)
	}
	if !errors.Is(err, io.ErrUnexpectedEOF) {
		t.Fatalf("expected wrapped unexpected EOF, got %v", err)
	}
	if !lanSendMayHaveReachedPeer(err) {
		t.Fatalf("lanSendMayHaveReachedPeer = false for truncated ACK body")
	}
}
