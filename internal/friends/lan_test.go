package friends

import (
	"context"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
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

func TestDispatchPacketKeepsUncertainAfterLaterExplicitRejection(t *testing.T) {
	ctx := context.Background()
	fm, _ := setupPrivacyTestHost(t)
	on, zero := true, 0
	if _, err := fm.UpdateProfile(ctx, nil, nil, nil, &on, &zero, nil); err != nil {
		t.Fatalf("enable sender LAN: %v", err)
	}

	var uncertainHits atomic.Int32
	uncertainSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = io.Copy(io.Discard, r.Body)
		uncertainHits.Add(1)
		w.Header().Set("Content-Length", "128")
		w.WriteHeader(http.StatusOK)
		if fl, ok := w.(http.Flusher); ok {
			fl.Flush()
		}
		hj, ok := w.(http.Hijacker)
		if !ok {
			return
		}
		conn, buf, err := hj.Hijack()
		if err != nil {
			return
		}
		_, _ = buf.WriteString(`{"partial":`)
		_ = buf.Flush()
		_ = conn.Close()
	}))
	defer uncertainSrv.Close()

	rejectedSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = io.Copy(io.Discard, r.Body)
		w.Header().Set(lanHeaderMarker, "1")
		http.Error(w, "rejected", http.StatusForbidden)
	}))
	defer rejectedSrv.Close()

	addrs := []string{
		uncertainSrv.Listener.Addr().String(),
		rejectedSrv.Listener.Addr().String(),
	}
	for attempt := 0; attempt < 10; attempt++ {
		before := uncertainHits.Load()
		resp, _, _, _, err := fm.dispatchPacket(ctx, "peer-lan", addrs, []byte(`{"reqId":"r1"}`), false, nil)
		if uncertainHits.Load() == before {
			// rankReachableLANAddrs probes candidates in parallel; retry until the
			// candidate whose ACK body was truncated is attempted before the one
			// that explicitly rejects.
			continue
		}
		if err == nil || resp != nil {
			t.Fatalf("expected unknown delivery failure, got resp=%v err=%v", resp, err)
		}
		if !errors.Is(err, ErrDeliveryUnknown) {
			t.Fatalf("explicit rejection after uncertain LAN attempt must stay ErrDeliveryUnknown, got %v", err)
		}
		return
	}
	t.Fatalf("uncertain LAN candidate was never attempted before the rejecting one")
}
