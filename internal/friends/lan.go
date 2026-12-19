package friends

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"sort"
	"strconv"
	"strings"
	"time"
)

const (
	lanPacketPath      = "/friends/v1/packet"
	lanDialTimeout     = 450 * time.Millisecond
	lanRequestTimeout  = 4 * time.Second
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
	// Prefer RFC1918 private LAN addresses first, then CGNAT/Tailscale, then others.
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
	port int
}

func startLANServer(port int, onPacket func(ctx context.Context, raw []byte) ([]byte, int, error)) (*lanServer, error) {
	addr := fmt.Sprintf("0.0.0.0:%d", port)
	ln, err := net.Listen("tcp4", addr)
	if err != nil {
		return nil, err
	}
	actualPort := port
	if tcpAddr, ok := ln.Addr().(*net.TCPAddr); ok {
		actualPort = tcpAddr.Port
	}

	mux := http.NewServeMux()
	mux.HandleFunc("POST "+lanPacketPath, func(w http.ResponseWriter, r *http.Request) {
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
	return &lanServer{ln: ln, srv: srv, port: actualPort}, nil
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
		MaxIdleConnsPerHost: 4,
		IdleConnTimeout:     45 * time.Second,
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

	body, err := io.ReadAll(io.LimitReader(resp.Body, maxWirePacketBytes))
	if err != nil {
		return nil, 0, err
	}
	if resp.StatusCode != http.StatusOK {
		msg := strings.TrimSpace(string(body))
		if msg == "" {
			msg = fmt.Sprintf("http %d", resp.StatusCode)
		}
		return nil, 0, &lanHTTPError{status: resp.StatusCode, msg: msg}
	}
	return body, time.Since(start), nil
}

type lanHTTPError struct {
	status int
	msg    string
}

func (e *lanHTTPError) Error() string { return e.msg }

// tryLANAddrs races up to len(addrs) LAN addresses concurrently with a tight dial timeout,
// returning the first successful response or an explicit 4xx rejection from the peer.
func tryLANAddrs(ctx context.Context, addrs []string, rawPacket []byte) ([]byte, time.Duration, string, error) {
	if len(addrs) == 0 {
		return nil, 0, "", errors.New("no lan addresses")
	}
	if len(addrs) == 1 {
		resp, dur, err := sendLANPacket(ctx, addrs[0], rawPacket)
		return resp, dur, addrs[0], err
	}
	raceCtx, cancel := context.WithCancel(ctx)
	defer cancel()

	type attempt struct {
		resp []byte
		dur  time.Duration
		addr string
		err  error
	}
	ch := make(chan attempt, len(addrs))
	for _, addr := range addrs {
		a := addr
		go func() {
			resp, dur, err := sendLANPacket(raceCtx, a, rawPacket)
			ch <- attempt{resp: resp, dur: dur, addr: a, err: err}
		}()
	}

	var first4xx *attempt
	var lastErr error
	for i := 0; i < len(addrs); i++ {
		res := <-ch
		if res.err == nil {
			cancel()
			return res.resp, res.dur, res.addr, nil
		}
		var httpErr *lanHTTPError
		if errors.As(res.err, &httpErr) && httpErr.status >= 400 && httpErr.status < 500 {
			cp := res
			first4xx = &cp
			cancel()
			return nil, res.dur, res.addr, res.err
		}
		lastErr = res.err
	}
	if first4xx != nil {
		return nil, first4xx.dur, first4xx.addr, first4xx.err
	}
	return nil, 0, "", lastErr
}
