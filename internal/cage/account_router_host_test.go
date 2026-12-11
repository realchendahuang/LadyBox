package cage

import (
	"bufio"
	"context"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"
)

func startMockHTTPConnectProxy(t *testing.T, label string) (proxyURL string, targets *[]string, mu *sync.Mutex, closeFn func()) {
	t.Helper()
	var m sync.Mutex
	var recorded []string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodConnect {
			w.WriteHeader(http.StatusMethodNotAllowed)
			return
		}
		m.Lock()
		recorded = append(recorded, r.Host)
		m.Unlock()
		hj, ok := w.(http.Hijacker)
		if !ok {
			w.WriteHeader(http.StatusInternalServerError)
			return
		}
		conn, rw, err := hj.Hijack()
		if err != nil {
			return
		}
		defer conn.Close()
		_, _ = rw.WriteString("HTTP/1.1 200 Connection Established\r\n\r\n")
		_ = rw.Flush()
		_, _ = io.WriteString(conn, "PROXY:"+label+"\n")
		buf := make([]byte, 64)
		_, _ = conn.Read(buf)
	}))
	return srv.URL, &recorded, &m, srv.Close
}

func TestEgressGateDialHostContextFailClosedFaultAndKillSwitch(t *testing.T) {
	proxyURL, targets, mu, closeProxy := startMockHTTPConnectProxy(t, "primary")
	defer closeProxy()

	cfg := DefaultConfig()
	cfg.ProxyURL = proxyURL
	gate, err := NewEgressGate(cfg)
	if err != nil {
		t.Fatalf("NewEgressGate: %v", err)
	}
	defer gate.Close("test complete")

	// 1. GateClosed: must reject both public FQDN and diagnostic host.
	if _, err := gate.DialHostContext(context.Background(), "tcp", "api.anthropic.com:443"); !errors.Is(err, ErrGateClosed) {
		t.Fatalf("GateClosed public dial err = %v, want ErrGateClosed", err)
	}
	if _, err := gate.DialHostContext(context.Background(), "tcp", DiagnosticAddress); !errors.Is(err, ErrGateClosed) {
		t.Fatalf("GateClosed diagnostic dial err = %v, want ErrGateClosed", err)
	}

	// 2. GateChecking: blocks normal traffic, allows 192.0.2.254:80 diagnostic, and injects 503 + FaultTCP on SetFault(true).
	if err := gate.BeginCheck(); err != nil {
		t.Fatalf("BeginCheck: %v", err)
	}
	beforeFault := gate.Status()
	if _, err := gate.DialHostContext(context.Background(), "tcp", "api.anthropic.com:443"); !errors.Is(err, ErrGateClosed) {
		t.Fatalf("GateChecking normal dial err = %v, want ErrGateClosed", err)
	}
	gate.SetFault(true)
	diagConn, err := gate.DialHostContext(context.Background(), "tcp", DiagnosticAddress)
	if err != nil {
		t.Fatalf("GateChecking diagnostic dial with SetFault(true) failed: %v", err)
	}
	_, _ = io.WriteString(diagConn, "GET /egress HTTP/1.1\r\nHost: "+DiagnosticHost+"\r\n\r\n")
	resp, err := http.ReadResponse(bufio.NewReader(diagConn), nil)
	_ = diagConn.Close()
	if err != nil {
		t.Fatalf("read diagnostic 503: %v", err)
	}
	if resp.StatusCode != http.StatusServiceUnavailable {
		t.Fatalf("diagnostic SetFault(true) status = %d, want 503", resp.StatusCode)
	}
	gate.SetFault(false)
	afterFault := gate.Status()
	if afterFault.Counters.FaultTCP <= beforeFault.Counters.FaultTCP {
		t.Fatalf("expected FaultTCP to increment: before=%d after=%d", beforeFault.Counters.FaultTCP, afterFault.Counters.FaultTCP)
	}

	// 3. Grant GateOpen: blocks private IP / IPv6 / .local, allows public FQDN, and Close() severs active host conn.
	if err := gate.Grant(fixtureSafetyReport(gate)); err != nil {
		t.Fatalf("Grant: %v", err)
	}
	for _, blocked := range []string{"127.0.0.1:80", "10.0.0.1:443", "192.168.1.1:443", "[2001:4860:4860::8888]:443", "foo.local:443"} {
		if _, err := gate.DialHostContext(context.Background(), "tcp", blocked); err == nil {
			t.Fatalf("expected blocked host target %q to fail", blocked)
		}
	}

	conn, err := gate.DialHostContext(context.Background(), "tcp", "api.anthropic.com:443")
	if err != nil {
		t.Fatalf("GateOpen DialHostContext: %v", err)
	}
	br := bufio.NewReader(conn)
	banner, err := br.ReadString('\n')
	if err != nil || banner != "PROXY:primary\n" {
		t.Fatalf("unexpected banner = %q (err=%v)", banner, err)
	}

	// Trigger kill-switch: gate.Close() must immediately sever conn!
	gate.Close("test kill-switch")
	_ = conn.SetReadDeadline(time.Now().Add(2 * time.Second))
	if _, err := br.ReadByte(); err == nil {
		t.Fatal("expected active host connection to be severed on gate.Close()")
	}
	_ = conn.Close()

	mu.Lock()
	if len(*targets) != 1 || (*targets)[0] != "api.anthropic.com:443" {
		t.Fatalf("unexpected proxied targets: %v", *targets)
	}
	mu.Unlock()
}

func TestAccountEgressRouterDialAccountHostContextRoutingAndKillSwitch(t *testing.T) {
	primaryURL, _, _, closePrimary := startMockHTTPConnectProxy(t, "primary")
	defer closePrimary()
	acctURL, _, _, closeAcct := startMockHTTPConnectProxy(t, "acct-jp")
	defer closeAcct()

	cfg := DefaultConfig()
	cfg.ProxyURL = primaryURL
	gate, err := NewEgressGate(cfg)
	if err != nil {
		t.Fatalf("NewEgressGate: %v", err)
	}
	defer gate.Close("test complete")
	router := NewAccountEgressRouter(gate, cfg.DNSURL)

	acctID := "abcdef0123456789abcdef01"
	if err := router.SetRoutes([]AccountRouteSpec{{
		AccountID: acctID,
		GuestIP:   "192.168.105.100",
		ProxyURL:  acctURL,
	}}); err != nil {
		t.Fatalf("SetRoutes: %v", err)
	}

	// Primary gate closed -> bound account MUST STILL BE FAIL-CLOSED!
	if _, err := router.DialAccountHostContext(context.Background(), acctID, "tcp", "claude.ai:443"); !errors.Is(err, ErrGateClosed) {
		t.Fatalf("bound account dial while gate closed = %v, want ErrGateClosed", err)
	}

	fixtureGrant(t, gate)

	// Bound account exits through its dedicated proxy ("acct-jp").
	cAcct, err := router.DialAccountHostContext(context.Background(), acctID, "tcp", "claude.ai:443")
	if err != nil {
		t.Fatalf("bound account dial: %v", err)
	}
	brAcct := bufio.NewReader(cAcct)
	line, err := brAcct.ReadString('\n')
	if err != nil || strings.TrimSpace(line) != "PROXY:acct-jp" {
		t.Fatalf("bound account banner = %q (err=%v), want PROXY:acct-jp", line, err)
	}

	// Unbound / default account exits through primary gate ("primary").
	cDef, err := router.DialAccountHostContext(context.Background(), "default", "tcp", "claude.ai:443")
	if err != nil {
		t.Fatalf("default account dial: %v", err)
	}
	lineDef, err := bufio.NewReader(cDef).ReadString('\n')
	_ = cDef.Close()
	if err != nil || strings.TrimSpace(lineDef) != "PROXY:primary" {
		t.Fatalf("default account banner = %q (err=%v), want PROXY:primary", lineDef, err)
	}

	// Removing route immediately severs bound account's active host connection!
	if err := router.SetRoutes(nil); err != nil {
		t.Fatalf("clear routes: %v", err)
	}
	_ = cAcct.SetReadDeadline(time.Now().Add(2 * time.Second))
	if _, err := brAcct.ReadByte(); err == nil {
		t.Fatal("expected bound account host connection severed on SetRoutes(nil)")
	}
	_ = cAcct.Close()

	// After route removal, explicit non-default account MUST fail closed (never fall back to primary).
	if _, err := router.DialAccountHostContext(context.Background(), acctID, "tcp", "claude.ai:443"); !errors.Is(err, ErrAccountRouteNotFound) {
		t.Fatalf("removed account dial err = %v, want ErrAccountRouteNotFound", err)
	}
}

func TestAccountEgressRouterDefaultAdoptedAndUnknownFailClosed(t *testing.T) {
	primaryURL, primaryTargets, primaryMu, closePrimary := startMockHTTPConnectProxy(t, "primary")
	defer closePrimary()
	defURL, _, _, closeDef := startMockHTTPConnectProxy(t, "acct-default")
	defer closeDef()
	adoptedURL, _, _, closeAdopted := startMockHTTPConnectProxy(t, "acct-adopted")
	defer closeAdopted()
	managedURL, _, _, closeManaged := startMockHTTPConnectProxy(t, "acct-managed")
	defer closeManaged()

	cfg := DefaultConfig()
	cfg.ProxyURL = primaryURL
	gate, err := NewEgressGate(cfg)
	if err != nil {
		t.Fatalf("NewEgressGate: %v", err)
	}
	defer gate.Close("test complete")
	fixtureGrant(t, gate)

	router := NewAccountEgressRouter(gate, cfg.DNSURL)
	defer router.Close()

	defAcctID := "111111111111111111111111"
	adoptedAcctID := "222222222222222222222222"
	adoptedProfileID := "333333333333333333333333"
	managedAcctID := "444444444444444444444444"

	// Duplicate alias collision across routes must be rejected.
	if err := router.SetRoutes([]AccountRouteSpec{
		{AccountID: defAcctID, Aliases: []string{"default"}, GuestIP: "192.168.105.100", ProxyURL: defURL},
		{AccountID: adoptedAcctID, Aliases: []string{"default"}, GuestIP: "192.168.105.101", ProxyURL: adoptedURL},
	}); err == nil {
		t.Fatal("expected duplicate alias across routes to be rejected")
	}

	if err := router.SetRoutes([]AccountRouteSpec{
		{AccountID: defAcctID, Aliases: []string{"default"}, GuestIP: "192.168.105.100", ProxyURL: defURL},
		{AccountID: adoptedAcctID, Aliases: []string{adoptedProfileID}, GuestIP: "192.168.105.101", ProxyURL: adoptedURL},
		{AccountID: managedAcctID, GuestIP: "192.168.105.102", ProxyURL: managedURL},
	}); err != nil {
		t.Fatalf("SetRoutes: %v", err)
	}

	expectBanner := func(accountKey, want string) {
		t.Helper()
		c, err := router.DialAccountHostContext(context.Background(), accountKey, "tcp", "claude.ai:443")
		if err != nil {
			t.Fatalf("DialAccountHostContext(%q): %v", accountKey, err)
		}
		defer c.Close()
		line, err := bufio.NewReader(c).ReadString('\n')
		if err != nil || strings.TrimSpace(line) != want {
			t.Fatalf("DialAccountHostContext(%q) banner = %q (err=%v), want %q", accountKey, strings.TrimSpace(line), err, want)
		}
	}

	// Bound default account routes via its dedicated exit whether addressed as "default" or canonical ID.
	expectBanner("default", "PROXY:acct-default")
	expectBanner(defAcctID, "PROXY:acct-default")

	// Adopted account routes via its dedicated exit whether addressed by ProfileID or canonical ID.
	expectBanner(adoptedProfileID, "PROXY:acct-adopted")
	expectBanner(adoptedAcctID, "PROXY:acct-adopted")

	// Standard managed account routes via its dedicated exit.
	expectBanner(managedAcctID, "PROXY:acct-managed")

	// Unknown explicit non-empty accounts MUST fail closed and NEVER touch primary.
	for _, unknown := range []string{"999999999999999999999999", "unknown-account", "stale-profile"} {
		if _, err := router.DialAccountHostContext(context.Background(), unknown, "tcp", "claude.ai:443"); !errors.Is(err, ErrAccountRouteNotFound) {
			t.Fatalf("unknown account %q err = %v, want ErrAccountRouteNotFound", unknown, err)
		}
	}
	primaryMu.Lock()
	leakedToPrimary := len(*primaryTargets)
	primaryMu.Unlock()
	if leakedToPrimary != 0 {
		t.Fatalf("expected 0 dials to primary for bound/unknown accounts, got %d", leakedToPrimary)
	}

	// Empty accountID (audit/global) explicitly routes via primary.
	expectBanner("", "PROXY:primary")
}
