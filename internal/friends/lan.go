package friends

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"sort"
	"strconv"
	"strings"
	"testing"
	"time"
)

const (
	lanPacketPath     = "/friends/v1/packet"
	lanHeaderMarker   = "X-Clowder-Friends"
	lanDialTimeout    = 400 * time.Millisecond
	lanRequestTimeout = 3 * time.Second
)

// DetectLocalLANAddrs enumerates non-loopback, non-link-local IPv4 addresses on this machine
// (LAN 192.168/10/172.16-31 and VPN/Tailscale 100.64-127 ranges) formatted as ip:port.
func DetectLocalLANAddrs(port int) []string {
	if port <= 0 {
		return nil
	}
	ifaces, err := net.Interfaces()
	if err != nil {
		return nil
	}
	var addrs []string
	seen := make(map[string]struct{})
	for _, iface := range ifaces {
		if iface.Flags&net.FlagUp == 0 || iface.Flags&net.FlagLoopback != 0 {
			continue
		}
		ifAddrs, err := iface.Addrs()
		if err != nil {
			continue
		}
		for _, a := range ifAddrs {
			var ip net.IP
			switch v := a.(type) {
			case *net.IPNet:
				ip = v.IP
			case *net.IPAddr:
				ip = v.IP
			}
			if ip == nil {
				continue
			}
			ip4 := ip.To4()
			if ip4 == nil || ip4.IsLoopback() || ip4.IsLinkLocalUnicast() || ip4.IsLinkLocalMulticast() || ip4.IsUnspecified() {
				continue
			}
			hostPort := net.JoinHostPort(ip4.String(), strconv.Itoa(port))
			if _, dup := seen[hostPort]; dup {
				continue
			}
			seen[hostPort] = struct{}{}
			addrs = append(addrs, hostPort)
		}
	}
	sort.Slice(addrs, func(i, j int) bool {
		pi := lanAddrPriority(addrs[i])
		pj := lanAddrPriority(addrs[j])
		if pi != pj {
			return pi < pj
		}
		return addrs[i] < addrs[j]
	})
	return addrs
}

func lanAddrPriority(hostPort string) int {
	host, _, err := net.SplitHostPort(hostPort)
	if err != nil {
		return 9
	}
	ip := net.ParseIP(host).To4()
	if ip == nil {
		return 9
	}
	switch {
	case ip[0] == 192 && ip[1] == 168:
		return 0
	case ip[0] == 10:
		return 1
	case ip[0] == 172 && ip[1] >= 16 && ip[1] <= 31:
		return 2
	case ip[0] == 100 && ip[1] >= 64 && ip[1] <= 127:
		return 3 // Tailscale / CGNAT mesh
	default:
		return 4
	}
}

type lanServer struct {
	ln   net.Listener
	srv  *http.Server
	host string
	port int
}

// lanListenHostFor returns loopback during `go test` so ephemeral test binaries
// do not trigger Windows Defender Firewall prompts on 0.0.0.0 binds.
func lanListenHostFor(inTest bool) string {
	if inTest {
		return "127.0.0.1"
	}
	return "0.0.0.0"
}

// listenLAN binds the isolated LAN thin listener. When binding wildcard 0.0.0.0
// on a fixed port, it first probes 127.0.0.1:<port> so Windows/macOS cannot
// coexist a 0.0.0.0:<port> listener alongside an already-occupied loopback port.
func listenLAN(host string, port int) (net.Listener, error) {
	if host == "0.0.0.0" && port > 0 {
		probe, err := net.Listen("tcp4", fmt.Sprintf("127.0.0.1:%d", port))
		if err != nil {
			return nil, fmt.Errorf("loopback port %d already in use: %w", port, err)
		}
		_ = probe.Close()
	}
	return net.Listen("tcp4", fmt.Sprintf("%s:%d", host, port))
}

func startLANServer(port int, onPacket func(ctx context.Context, raw []byte) ([]byte, int, error)) (*lanServer, error) {
	host := lanListenHostFor(testing.Testing())
	ln, err := listenLAN(host, port)
	if err != nil {
		return nil, err
	}
	actualPort := port
	if tcpAddr, ok := ln.Addr().(*net.TCPAddr); ok {
		actualPort = tcpAddr.Port
	}

	mux := http.NewServeMux()
	mux.HandleFunc("POST "+lanPacketPath, func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set(lanHeaderMarker, "1")
		body, err := io.ReadAll(io.LimitReader(r.Body, maxWirePacketBytes+1))
		if err != nil || len(body) == 0 || len(body) > maxWirePacketBytes {
			http.Error(w, "invalid packet", http.StatusBadRequest)
			return
		}
		respBytes, statusCode, err := onPacket(r.Context(), body)
		if err != nil {
			if statusCode == 0 {
				statusCode = http.StatusForbidden
			}
			http.Error(w, err.Error(), statusCode)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write(respBytes)
	})

	srv := &http.Server{
		Handler:           mux,
		ReadHeaderTimeout: 5 * time.Second,
		ReadTimeout:       10 * time.Second,
		WriteTimeout:      12 * time.Second,
	}
	srv.SetKeepAlivesEnabled(false)
	go func() {
		_ = srv.Serve(ln)
	}()
	return &lanServer{ln: ln, srv: srv, host: host, port: actualPort}, nil
}

func (l *lanServer) Close() {
	if l == nil {
		return
	}
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	_ = l.srv.Shutdown(ctx)
	_ = l.ln.Close()
}

var lanHTTPClient = &http.Client{
	Transport: &http.Transport{
		DialContext: (&net.Dialer{
			Timeout:   lanDialTimeout,
			KeepAlive: 30 * time.Second,
		}).DialContext,
		ResponseHeaderTimeout: 2500 * time.Millisecond,
		DisableKeepAlives:     true,
	},
}

func sendLANPacket(ctx context.Context, hostPort string, rawPacket []byte) ([]byte, time.Duration, error) {
	hp := normalizeLANAddr(hostPort)
	if hp == "" {
		return nil, 0, errors.New("invalid lan address")
	}
	reqCtx, cancel := context.WithTimeout(ctx, lanRequestTimeout)
	defer cancel()

	start := time.Now()
	req, err := http.NewRequestWithContext(reqCtx, http.MethodPost, "http://"+hp+lanPacketPath, bytes.NewReader(rawPacket))
	if err != nil {
		return nil, 0, err
	}
	req.Header.Set("Content-Type", "application/json")

	resp, err := lanHTTPClient.Do(req)
	if err != nil {
		return nil, 0, err
	}
	defer resp.Body.Close()

	isClowder := strings.TrimSpace(resp.Header.Get(lanHeaderMarker)) == "1"
	body, err := io.ReadAll(io.LimitReader(resp.Body, maxWirePacketBytes))
	if err != nil {
		// Response headers already arrived, so the peer may have processed the
		// packet even though the ACK body could not be read completely.
		return nil, 0, &lanAckReadError{err: err}
	}
	if resp.StatusCode != http.StatusOK {
		msg := strings.TrimSpace(string(body))
		if msg == "" {
			msg = fmt.Sprintf("http %d", resp.StatusCode)
		}
		return nil, 0, &lanHTTPError{status: resp.StatusCode, msg: msg, isClowder: isClowder}
	}
	return body, time.Since(start), nil
}

type lanHTTPError struct {
	status    int
	msg       string
	isClowder bool
}

func (e *lanHTTPError) Error() string { return e.msg }

// lanAckReadError marks a failure reading the ACK body after HTTP response
// headers arrived: the packet may already have been processed by the peer.
type lanAckReadError struct{ err error }

func (e *lanAckReadError) Error() string { return e.err.Error() }

func (e *lanAckReadError) Unwrap() error { return e.err }

// rankReachableLANAddrs probes TCP reachability in parallel with a tight timeout
// without sending any application payload, returning reachable addresses fastest-first.
func rankReachableLANAddrs(ctx context.Context, addrs []string) []string {
	if len(addrs) <= 1 {
		return addrs
	}
	probeCtx, cancel := context.WithTimeout(ctx, lanDialTimeout)
	defer cancel()

	type probeRes struct {
		addr string
		ok   bool
	}
	ch := make(chan probeRes, len(addrs))
	for _, raw := range addrs {
		a := normalizeLANAddr(raw)
		if a == "" {
			ch <- probeRes{ok: false}
			continue
		}
		go func(target string) {
			d := net.Dialer{Timeout: lanDialTimeout}
			c, err := d.DialContext(probeCtx, "tcp4", target)
			if err != nil {
				ch <- probeRes{addr: target, ok: false}
				return
			}
			_ = c.Close()
			ch <- probeRes{addr: target, ok: true}
		}(a)
	}

	var reachable []string
	for i := 0; i < len(addrs); i++ {
		res := <-ch
		if res.ok {
			reachable = append(reachable, res.addr)
		}
	}
	return reachable
}

// tryLANAddrs probes candidate LAN addresses by TCP reachability first and then sends
// the encrypted packet sequentially to ONE address at a time (never fanning out live
// payloads to multiple addresses). Responses must pass verifyResp (signature + reqId
// binding) before being accepted; unauthenticated 200/404 responses fall through to
// the next address or blind relay. The returned uncertain flag reports whether any
// attempt may have transmitted the packet without a verifiable acknowledgement.
func tryLANAddrs(ctx context.Context, addrs []string, rawPacket []byte, verifyResp func([]byte) error) ([]byte, time.Duration, string, bool, error) {
	if len(addrs) == 0 {
		return nil, 0, "", false, errors.New("no lan addresses")
	}
	candidates := rankReachableLANAddrs(ctx, addrs)
	if len(candidates) == 0 {
		return nil, 0, "", false, errors.New("no reachable lan addresses")
	}

	var lastErr error
	uncertain := false
	for _, addr := range candidates {
		resp, dur, err := sendLANPacket(ctx, addr, rawPacket)
		if err != nil {
			var httpErr *lanHTTPError
			// Only abort fallback on explicit protocol rejections emitted by a real Clowder friend endpoint.
			if errors.As(err, &httpErr) && httpErr.isClowder && (httpErr.status == http.StatusForbidden || httpErr.status == http.StatusTooManyRequests || httpErr.status == http.StatusBadRequest) {
				// Preserve uncertainty from any earlier attempt that may already
				// have reached a peer; a later explicit rejection cannot undo it.
				return nil, dur, addr, uncertain, err
			}
			if lanSendMayHaveReachedPeer(err) {
				uncertain = true
			}
			lastErr = err
			continue
		}
		if verifyResp != nil {
			if verr := verifyResp(resp); verr != nil {
				// A response arrived but could not be authenticated; the packet may
				// still have been processed. Try the next candidate or relay.
				uncertain = true
				lastErr = verr
				continue
			}
		}
		return resp, dur, addr, false, nil
	}
	if lastErr == nil {
		lastErr = errors.New("lan delivery failed")
	}
	return nil, 0, "", uncertain, lastErr
}

// lanSendMayHaveReachedPeer distinguishes dial failures (nothing was sent) from
// failures after the connection was established or after an HTTP response that
// could not be verified.
func lanSendMayHaveReachedPeer(err error) bool {
	var ackErr *lanAckReadError
	if errors.As(err, &ackErr) {
		return true
	}
	var httpErr *lanHTTPError
	if errors.As(err, &httpErr) {
		return true
	}
	var urlErr *url.Error
	if errors.As(err, &urlErr) {
		var opErr *net.OpError
		if errors.As(urlErr.Err, &opErr) && opErr.Op == "dial" {
			return false
		}
		return true
	}
	return false
}
