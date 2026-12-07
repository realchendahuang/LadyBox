package cage

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"log/slog"
	"net"
	"net/http"
	"net/netip"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/containers/gvisor-tap-vsock/pkg/types"
)

type fakeConnectProxy struct {
	addr       string
	ln         net.Listener
	dials      atomic.Int64
	active     atomic.Int64
	mu         sync.Mutex
	serverConn []net.Conn
}

func startFakeConnectProxy(t *testing.T) *fakeConnectProxy {
	t.Helper()
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("listen fake connect proxy: %v", err)
	}
	p := &fakeConnectProxy{
		addr: ln.Addr().String(),
		ln:   ln,
	}
	go func() {
		for {
			c, err := ln.Accept()
			if err != nil {
				return
			}
			p.dials.Add(1)
			p.active.Add(1)
			p.mu.Lock()
			p.serverConn = append(p.serverConn, c)
			p.mu.Unlock()
			go func(conn net.Conn) {
				defer func() {
					_ = conn.Close()
					p.active.Add(-1)
				}()
				br := bufio.NewReader(conn)
				req, err := http.ReadRequest(br)
				if err != nil {
					return
				}
				if req.Method != http.MethodConnect {
					_, _ = io.WriteString(conn, "HTTP/1.1 405 Method Not Allowed\r\n\r\n")
					return
				}
				if _, err := io.WriteString(conn, "HTTP/1.1 200 Connection Established\r\n\r\n"); err != nil {
					return
				}
				_, _ = io.Copy(conn, br)
			}(c)
		}
	}()
	t.Cleanup(func() {
		_ = ln.Close()
		p.mu.Lock()
		for _, c := range p.serverConn {
			_ = c.Close()
		}
		p.mu.Unlock()
	})
	return p
}

func (p *fakeConnectProxy) URL(token string) string {
	return fmt.Sprintf("http://cage:%s@%s", token, p.addr)
}

func assertConnEcho(t *testing.T, conn net.Conn, payload string) {
	t.Helper()
	_ = conn.SetDeadline(time.Now().Add(2 * time.Second))
	defer func() { _ = conn.SetDeadline(time.Time{}) }()
	if _, err := io.WriteString(conn, payload); err != nil {
		t.Fatalf("write %q failed: %v", payload, err)
	}
	buf := make([]byte, len(payload))
	if _, err := io.ReadFull(conn, buf); err != nil {
		t.Fatalf("read echo %q failed: %v", payload, err)
	}
	if string(buf) != payload {
		t.Fatalf("echo mismatch: got %q want %q", string(buf), payload)
	}
}

func assertConnClosed(t *testing.T, conn net.Conn, label string) {
	t.Helper()
	_ = conn.SetDeadline(time.Now().Add(500 * time.Millisecond))
	buf := make([]byte, 16)
	n, err := conn.Read(buf)
	if err == nil {
		t.Fatalf("%s: expected closed connection error on Read, got %d bytes", label, n)
	}
}

func TestAccountEgressRouterValidationAndLifecycle(t *testing.T) {
	cfg := DefaultConfig()
	cfg.ProxyURL = "socks5://127.0.0.1:17890"
	gate, err := NewEgressGate(cfg)
	if err != nil {
		t.Fatalf("NewEgressGate: %v", err)
	}
	router := NewAccountEgressRouter(gate, DefaultConfig().DNSURL)
	defer router.Close()

	// Reject non-loopback proxy endpoints (SSRF protection)
	if err := router.SetRoutes([]AccountRouteSpec{{
		AccountID: "acct-1",
		GuestIP:   "192.168.105.101",
		ProxyURL:  "socks5://10.0.0.5:1080",
	}}); err == nil {
		t.Fatalf("expected non-loopback proxy to be rejected")
	}

	// Reject non-private guest IP
	if err := router.SetRoutes([]AccountRouteSpec{{
		AccountID: "acct-1",
		GuestIP:   "1.1.1.1",
		ProxyURL:  "socks5://127.0.0.1:17901",
	}}); err == nil {
		t.Fatalf("expected public guest IP to be rejected")
	}

	// Accept valid concurrent account routes
	if err := router.SetRoutes([]AccountRouteSpec{
		{AccountID: "acct-a", GuestIP: "192.168.105.101", ProxyURL: "socks5://cage:tokA@127.0.0.1:17901"},
		{AccountID: "acct-b", GuestIP: "192.168.105.102", ProxyURL: "socks5://cage:tokB@127.0.0.1:17902"},
	}); err != nil {
		t.Fatalf("SetRoutes valid: %v", err)
	}

	routes := router.Routes()
	if len(routes) != 2 {
		t.Fatalf("expected 2 routes, got %d", len(routes))
	}

	// Lookup matches exact source IP
	ctxA := types.WithSourceIP(context.Background(), netip.MustParseAddr("192.168.105.101"))
	if entry := router.lookup(ctxA); entry == nil || entry.accountID != "acct-a" || entry.proxyPort != 17901 {
		t.Fatalf("unexpected lookup for acct-a: %+v", entry)
	}
	ctxDefault := types.WithSourceIP(context.Background(), netip.MustParseAddr("192.168.105.2"))
	if entry := router.lookup(ctxDefault); entry != nil {
		t.Fatalf("expected nil lookup for default VM IP, got %+v", entry)
	}

	// Updating routes preserves unchanged account-a and revokes removed account-b
	oldB := router.lookup(types.WithSourceIP(context.Background(), netip.MustParseAddr("192.168.105.102")))
	if err := router.SetRoutes([]AccountRouteSpec{
		{AccountID: "acct-a", GuestIP: "192.168.105.101", ProxyURL: "socks5://cage:tokA@127.0.0.1:17901"},
	}); err != nil {
		t.Fatalf("SetRoutes shrink: %v", err)
	}
	if oldB.ctx.Err() == nil {
		t.Fatalf("expected removed account-b route context to be canceled")
	}
}

func TestAccountEgressRouterKillSwitchOnProxyChangeAndRemoval(t *testing.T) {
	proxyDefault := startFakeConnectProxy(t)
	proxyA1 := startFakeConnectProxy(t)
	proxyA2 := startFakeConnectProxy(t)
	proxyB := startFakeConnectProxy(t)
	proxyC := startFakeConnectProxy(t)

	cfg := DefaultConfig()
	cfg.ProxyURL = proxyDefault.URL("default-secret-tok")
	gate, err := NewEgressGate(cfg)
	if err != nil {
		t.Fatalf("NewEgressGate: %v", err)
	}
	defer gate.Close("test complete")
	fixtureGrant(t, gate)

	var logBuf bytes.Buffer
	router := NewAccountEgressRouter(gate, DefaultConfig().DNSURL)
	router.SetLogger(slog.New(slog.NewJSONHandler(&logBuf, nil)))
	defer router.Close()

	ipDefault := netip.MustParseAddr("192.168.105.2")
	ipA := netip.MustParseAddr("192.168.105.101")
	ipB := netip.MustParseAddr("192.168.105.102")
	ipC := netip.MustParseAddr("192.168.105.103")

	if err := router.SetRoutes([]AccountRouteSpec{
		{AccountID: "acct-a", GuestIP: ipA.String(), ProxyURL: proxyA1.URL("secret-a1")},
		{AccountID: "acct-b", GuestIP: ipB.String(), ProxyURL: proxyB.URL("secret-b1")},
		{AccountID: "acct-c", GuestIP: ipC.String(), ProxyURL: proxyC.URL("secret-c1")},
	}); err != nil {
		t.Fatalf("SetRoutes initial: %v", err)
	}

	ctx := context.Background()
	connA1, err := router.DialContext(types.WithSourceIP(ctx, ipA), "tcp", "1.1.1.1:443")
	if err != nil {
		t.Fatalf("dial acct-a #1: %v", err)
	}
	defer connA1.Close()
	connA2, err := router.DialContext(types.WithSourceIP(ctx, ipA), "tcp", "1.1.1.1:443")
	if err != nil {
		t.Fatalf("dial acct-a #2: %v", err)
	}
	defer connA2.Close()
	connB, err := router.DialContext(types.WithSourceIP(ctx, ipB), "tcp", "1.1.1.1:443")
	if err != nil {
		t.Fatalf("dial acct-b: %v", err)
	}
	defer connB.Close()
	connC, err := router.DialContext(types.WithSourceIP(ctx, ipC), "tcp", "1.1.1.1:443")
	if err != nil {
		t.Fatalf("dial acct-c: %v", err)
	}
	defer connC.Close()
	connDefault, err := router.DialContext(types.WithSourceIP(ctx, ipDefault), "tcp", "1.1.1.1:443")
	if err != nil {
		t.Fatalf("dial default: %v", err)
	}
	defer connDefault.Close()

	assertConnEcho(t, connA1, "a1-open")
	assertConnEcho(t, connA2, "a2-open")
	assertConnEcho(t, connB, "b-open")
	assertConnEcho(t, connC, "c-open")
	assertConnEcho(t, connDefault, "def-open")

	if router.ActiveConnCount(ipA) != 2 || router.ActiveConnCount(ipB) != 1 || router.ActiveConnCount(ipC) != 1 || router.ActiveConnCount(ipDefault) != 1 {
		t.Fatalf("unexpected active conn counts: A=%d B=%d C=%d def=%d",
			router.ActiveConnCount(ipA), router.ActiveConnCount(ipB), router.ActiveConnCount(ipC), router.ActiveConnCount(ipDefault))
	}

	// Switch acct-a to proxyA2, remove acct-b, keep acct-c unchanged.
	if err := router.SetRoutes([]AccountRouteSpec{
		{AccountID: "acct-a", GuestIP: ipA.String(), ProxyURL: proxyA2.URL("secret-a2")},
		{AccountID: "acct-c", GuestIP: ipC.String(), ProxyURL: proxyC.URL("secret-c1")},
	}); err != nil {
		t.Fatalf("SetRoutes update: %v", err)
	}

	// Both old acct-a connections and removed acct-b connection must be closed immediately.
	assertConnClosed(t, connA1, "acct-a old conn #1")
	assertConnClosed(t, connA2, "acct-a old conn #2")
	assertConnClosed(t, connB, "acct-b removed conn")

	if router.ActiveConnCount(ipA) != 0 {
		t.Fatalf("expected 0 tracked conns for ipA after proxy change, got %d", router.ActiveConnCount(ipA))
	}
	if router.ActiveConnCount(ipB) != 0 {
		t.Fatalf("expected 0 tracked conns for ipB after removal, got %d", router.ActiveConnCount(ipB))
	}

	// Unchanged acct-c and default VM IP connections must remain alive and functional.
	assertConnEcho(t, connC, "c-still-alive")
	assertConnEcho(t, connDefault, "def-still-alive")
	if router.ActiveConnCount(ipC) != 1 || router.ActiveConnCount(ipDefault) != 1 {
		t.Fatalf("unchanged connections should remain tracked: C=%d def=%d", router.ActiveConnCount(ipC), router.ActiveConnCount(ipDefault))
	}

	// Subsequent dial for acct-a must traverse proxyA2 (not proxyA1).
	connANew, err := router.DialContext(types.WithSourceIP(ctx, ipA), "tcp", "1.1.1.1:443")
	if err != nil {
		t.Fatalf("dial acct-a new proxy: %v", err)
	}
	defer connANew.Close()
	assertConnEcho(t, connANew, "a-via-proxy2")
	if proxyA2.dials.Load() != 1 {
		t.Fatalf("expected proxyA2 dials=1, got %d", proxyA2.dials.Load())
	}

	// Verify structured kill-switch logs contain closed_conns and never leak credentials.
	rawLog := logBuf.String()
	for _, secret := range []string{"secret-a1", "secret-a2", "secret-b1", "secret-c1", "default-secret-tok"} {
		if strings.Contains(rawLog, secret) {
			t.Fatalf("structured log leaked proxy credential %q: %s", secret, rawLog)
		}
	}
	seenClosed := map[string]int{}
	seenReason := map[string]string{}
	for _, line := range strings.Split(strings.TrimSpace(rawLog), "\n") {
		if strings.TrimSpace(line) == "" {
			continue
		}
		var rec struct {
			Msg         string `json:"msg"`
			GuestIP     string `json:"guest_ip"`
			Reason      string `json:"reason"`
			ClosedConns int    `json:"closed_conns"`
		}
		if err := json.Unmarshal([]byte(line), &rec); err != nil {
			t.Fatalf("unmarshal log line %q: %v", line, err)
		}
		if rec.Msg == "account egress route kill-switch" {
			seenClosed[rec.GuestIP] = rec.ClosedConns
			seenReason[rec.GuestIP] = rec.Reason
		}
	}
	if seenClosed[ipA.String()] != 2 || seenReason[ipA.String()] != "proxy_changed" {
		t.Fatalf("expected kill-switch log for ipA (closed=2, reason=proxy_changed), got closed=%d reason=%q logs=%s",
			seenClosed[ipA.String()], seenReason[ipA.String()], rawLog)
	}
	if seenClosed[ipB.String()] != 1 || seenReason[ipB.String()] != "route_removed" {
		t.Fatalf("expected kill-switch log for ipB (closed=1, reason=route_removed), got closed=%d reason=%q logs=%s",
			seenClosed[ipB.String()], seenReason[ipB.String()], rawLog)
	}
	if _, loggedC := seenClosed[ipC.String()]; loggedC {
		t.Fatalf("unchanged ipC must not trigger kill-switch log: %s", rawLog)
	}
}

func TestAccountEgressRouterGlobalDefaultSwitchDoesNotKillDedicatedAccounts(t *testing.T) {
	proxyDefault := startFakeConnectProxy(t)
	proxyDedicated := startFakeConnectProxy(t)
	proxyNewAcct := startFakeConnectProxy(t)

	cfg := DefaultConfig()
	cfg.ProxyURL = proxyDefault.URL("def-tok")
	cfg.ProxyRevision = "rev-1"
	gate, err := NewEgressGate(cfg)
	if err != nil {
		t.Fatalf("NewEgressGate: %v", err)
	}
	defer gate.Close("test complete")
	fixtureGrant(t, gate)

	router := NewAccountEgressRouter(gate, DefaultConfig().DNSURL)
	defer router.Close()

	ipDefault := netip.MustParseAddr("192.168.105.2")
	ipDedicated := netip.MustParseAddr("192.168.105.101")
	ipLaterBound := netip.MustParseAddr("192.168.105.104")

	if err := router.SetRoutes([]AccountRouteSpec{
		{AccountID: "acct-a", GuestIP: ipDedicated.String(), ProxyURL: proxyDedicated.URL("ded-tok")},
	}); err != nil {
		t.Fatalf("SetRoutes: %v", err)
	}

	ctx := context.Background()
	connDefault, err := router.DialContext(types.WithSourceIP(ctx, ipDefault), "tcp", "1.1.1.1:443")
	if err != nil {
		t.Fatalf("dial default: %v", err)
	}
	defer connDefault.Close()
	connDedicated, err := router.DialContext(types.WithSourceIP(ctx, ipDedicated), "tcp", "1.1.1.1:443")
	if err != nil {
		t.Fatalf("dial dedicated: %v", err)
	}
	defer connDedicated.Close()
	connLaterBound, err := router.DialContext(types.WithSourceIP(ctx, ipLaterBound), "tcp", "1.1.1.1:443")
	if err != nil {
		t.Fatalf("dial later-bound via default: %v", err)
	}
	defer connLaterBound.Close()

	assertConnEcho(t, connDefault, "def-1")
	assertConnEcho(t, connDedicated, "ded-1")
	assertConnEcho(t, connLaterBound, "later-1")

	// Adding a dedicated route for ipLaterBound must sever its prior default-route connection,
	// while keeping both ipDedicated and ipDefault alive.
	if err := router.SetRoutes([]AccountRouteSpec{
		{AccountID: "acct-a", GuestIP: ipDedicated.String(), ProxyURL: proxyDedicated.URL("ded-tok")},
		{AccountID: "acct-d", GuestIP: ipLaterBound.String(), ProxyURL: proxyNewAcct.URL("new-tok")},
	}); err != nil {
		t.Fatalf("SetRoutes add ipLaterBound: %v", err)
	}
	assertConnClosed(t, connLaterBound, "later-bound pre-existing default conn")
	assertConnEcho(t, connDedicated, "ded-2")
	assertConnEcho(t, connDefault, "def-2")

	// Switching the global/default proxy revision on primary EgressGate must close default traffic
	// without killing dedicated per-account routes.
	nextCfg := cfg
	nextCfg.ProxyRevision = "rev-2"
	if err := gate.SyncProxyRevision(nextCfg); err != nil {
		t.Fatalf("SyncProxyRevision: %v", err)
	}
	assertConnClosed(t, connDefault, "default conn after global proxy switch")
	assertConnEcho(t, connDedicated, "ded-3-survives-global-switch")
}

func TestAccountEgressRouterSelfCloseUntracksWithoutLeak(t *testing.T) {
	proxyA := startFakeConnectProxy(t)
	proxyB := startFakeConnectProxy(t)

	cfg := DefaultConfig()
	cfg.ProxyURL = proxyA.URL("def")
	gate, err := NewEgressGate(cfg)
	if err != nil {
		t.Fatalf("NewEgressGate: %v", err)
	}
	defer gate.Close("test complete")

	router := NewAccountEgressRouter(gate, DefaultConfig().DNSURL)
	defer router.Close()

	ipA := netip.MustParseAddr("192.168.105.101")
	ipB := netip.MustParseAddr("192.168.105.102")
	if err := router.SetRoutes([]AccountRouteSpec{
		{AccountID: "acct-a", GuestIP: ipA.String(), ProxyURL: proxyA.URL("a")},
		{AccountID: "acct-b", GuestIP: ipB.String(), ProxyURL: proxyB.URL("b")},
	}); err != nil {
		t.Fatalf("SetRoutes: %v", err)
	}

	ctx := context.Background()
	var conns []net.Conn
	for i := 0; i < 6; i++ {
		targetIP := ipA
		if i%2 == 1 {
			targetIP = ipB
		}
		c, err := router.DialContext(types.WithSourceIP(ctx, targetIP), "tcp", "1.1.1.1:443")
		if err != nil {
			t.Fatalf("dial %d: %v", i, err)
		}
		conns = append(conns, c)
	}
	if router.TotalActiveConns() != 6 || router.ActiveConnCount(ipA) != 3 || router.ActiveConnCount(ipB) != 3 {
		t.Fatalf("unexpected tracked counts: total=%d A=%d B=%d", router.TotalActiveConns(), router.ActiveConnCount(ipA), router.ActiveConnCount(ipB))
	}

	for _, c := range conns {
		if err := c.Close(); err != nil {
			t.Fatalf("conn.Close: %v", err)
		}
		// Double-close must be idempotent and safe.
		_ = c.Close()
	}

	if router.TotalActiveConns() != 0 || router.ActiveConnCount(ipA) != 0 || router.ActiveConnCount(ipB) != 0 {
		t.Fatalf("expected zero tracked connections after Close, got total=%d A=%d B=%d",
			router.TotalActiveConns(), router.ActiveConnCount(ipA), router.ActiveConnCount(ipB))
	}
	router.connMu.Lock()
	mapEntries := len(router.activeConns)
	router.connMu.Unlock()
	if mapEntries != 0 {
		t.Fatalf("expected empty activeConns map with zero leaked IP buckets, got %d", mapEntries)
	}
}

func TestAccountEgressRouterConcurrentDialAndSetRoutesRace(t *testing.T) {
	proxy1 := startFakeConnectProxy(t)
	proxy2 := startFakeConnectProxy(t)

	cfg := DefaultConfig()
	cfg.ProxyURL = proxy1.URL("def")
	gate, err := NewEgressGate(cfg)
	if err != nil {
		t.Fatalf("NewEgressGate: %v", err)
	}
	defer gate.Close("test complete")

	router := NewAccountEgressRouter(gate, DefaultConfig().DNSURL)
	router.SetLogger(slog.New(slog.NewTextHandler(io.Discard, nil)))

	ipA := netip.MustParseAddr("192.168.105.101")
	if err := router.SetRoutes([]AccountRouteSpec{
		{AccountID: "acct-a", GuestIP: ipA.String(), ProxyURL: proxy1.URL("p1")},
	}); err != nil {
		t.Fatalf("SetRoutes: %v", err)
	}

	var wg sync.WaitGroup
	stop := make(chan struct{})

	for g := 0; g < 4; g++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			ctxA := types.WithSourceIP(context.Background(), ipA)
			for {
				select {
				case <-stop:
					return
				default:
				}
				c, err := router.DialContext(ctxA, "tcp", "1.1.1.1:443")
				if err != nil {
					continue
				}
				_ = c.SetDeadline(time.Now().Add(50 * time.Millisecond))
				_, _ = io.WriteString(c, "x")
				buf := make([]byte, 1)
				_, _ = c.Read(buf)
				_ = c.Close()
			}
		}()
	}

	for i := 0; i < 20; i++ {
		target := proxy1.URL("p1")
		if i%2 == 1 {
			target = proxy2.URL("p2")
		}
		if err := router.SetRoutes([]AccountRouteSpec{
			{AccountID: "acct-a", GuestIP: ipA.String(), ProxyURL: target},
		}); err != nil {
			t.Fatalf("SetRoutes iteration %d: %v", i, err)
		}
		time.Sleep(2 * time.Millisecond)
	}

	close(stop)
	wg.Wait()
	router.Close()

	if router.TotalActiveConns() != 0 {
		t.Fatalf("expected 0 active connections after router.Close(), got %d", router.TotalActiveConns())
	}
}

func TestAccountEgressRouterBlocksPrivateIPv6NonTCPAndRoutesDiagnostic(t *testing.T) {
	proxyA := startFakeConnectProxy(t)

	var sawConnectUA atomic.Bool
	uaLn, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("listen ua proxy: %v", err)
	}
	defer uaLn.Close()
	go func() {
		for {
			c, err := uaLn.Accept()
			if err != nil {
				return
			}
			go func(conn net.Conn) {
				defer conn.Close()
				req, err := http.ReadRequest(bufio.NewReader(conn))
				if err != nil {
					return
				}
				if req.Header.Get("User-Agent") != "" {
					sawConnectUA.Store(true)
				}
				_, _ = io.WriteString(conn, "HTTP/1.1 200 Connection Established\r\n\r\n")
			}(c)
		}
	}()

	cfg := DefaultConfig()
	cfg.ProxyURL = "http://" + uaLn.Addr().String()
	gate, err := NewEgressGate(cfg)
	if err != nil {
		t.Fatalf("NewEgressGate: %v", err)
	}
	defer gate.Close("test complete")

	router := NewAccountEgressRouter(gate, DefaultConfig().DNSURL)
	defer router.Close()

	// Reject empty/default or duplicate account IDs.
	if err := router.SetRoutes([]AccountRouteSpec{
		{AccountID: "", GuestIP: "192.168.105.101", ProxyURL: proxyA.URL("a")},
	}); err == nil {
		t.Fatal("expected empty account_id to be rejected")
	}
	if err := router.SetRoutes([]AccountRouteSpec{
		{AccountID: "acct-dup", GuestIP: "192.168.105.101", ProxyURL: proxyA.URL("a")},
		{AccountID: "acct-dup", GuestIP: "192.168.105.102", ProxyURL: proxyA.URL("b")},
	}); err == nil {
		t.Fatal("expected duplicate account_id across routes to be rejected")
	}

	ipA := netip.MustParseAddr("192.168.105.101")
	if err := router.SetRoutes([]AccountRouteSpec{
		{AccountID: "acct-a", GuestIP: ipA.String(), ProxyURL: "http://" + uaLn.Addr().String()},
	}); err != nil {
		t.Fatalf("SetRoutes: %v", err)
	}
	ctxA := types.WithSourceIP(context.Background(), ipA)

	// Private, loopback, link-local, IPv6, and UDP must be blocked BEFORE touching upstream proxy.
	beforeCounters := gate.Status().Counters
	for _, blocked := range []string{
		"127.0.0.1:8080",
		"10.0.0.1:443",
		"192.168.1.1:80",
		"169.254.169.254:80",
		"[2606:4700:4700::1111]:443",
	} {
		if _, err := router.DialContext(ctxA, "tcp", blocked); err == nil {
			t.Fatalf("expected dedicated account dial to %s to fail closed", blocked)
		}
	}
	if _, err := router.DialContext(ctxA, "udp", "1.1.1.1:443"); err == nil {
		t.Fatal("expected dedicated account UDP dial to fail closed")
	}
	afterCounters := gate.Status().Counters
	if afterCounters.PrivateDenied <= beforeCounters.PrivateDenied || afterCounters.IPv6Denied <= beforeCounters.IPv6Denied {
		t.Fatalf("expected denied counters to increment: before=%+v after=%+v", beforeCounters, afterCounters)
	}

	// Diagnostic address from dedicated account IP must route to primary gate (closed unless BeginCheck), never upstream.
	if _, err := router.DialContext(ctxA, "tcp", DiagnosticAddress); err == nil {
		t.Fatal("expected diagnostic dial while gate closed to fail")
	}
	if err := gate.BeginCheck(); err != nil {
		t.Fatalf("BeginCheck: %v", err)
	}
	diagConn, err := router.DialContext(ctxA, "tcp", DiagnosticAddress)
	if err != nil {
		t.Fatalf("diagnostic dial during GateChecking failed: %v", err)
	}
	// Leaked proxy headers arriving at diagnostic server must fail with HTTP 400 proxy_header_leak.
	_, _ = io.WriteString(diagConn, "GET / HTTP/1.1\r\nHost: "+DiagnosticHost+"\r\nX-Forwarded-For: 10.0.0.9\r\n\r\n")
	diagResp, err := http.ReadResponse(bufio.NewReader(diagConn), nil)
	_ = diagConn.Close()
	if err != nil {
		t.Fatalf("read diagnostic response: %v", err)
	}
	_ = diagResp.Body.Close()
	if diagResp.StatusCode != http.StatusBadRequest {
		t.Fatalf("expected 400 on leaked X-Forwarded-For header, got %d", diagResp.StatusCode)
	}

	// Clean public TCP dial succeeds and suppresses Go-http-client/1.1 User-Agent on CONNECT.
	pubConn, err := router.DialContext(ctxA, "tcp", "1.1.1.1:443")
	if err != nil {
		t.Fatalf("public dial via dedicated route: %v", err)
	}
	_ = pubConn.Close()
	if sawConnectUA.Load() {
		t.Fatal("expected CONNECT request not to leak Go-http-client User-Agent")
	}
}
