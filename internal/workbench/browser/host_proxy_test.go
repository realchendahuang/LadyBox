package browser

import (
	"bufio"
	"context"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/sylvinus/agent-vm/internal/cage"
	"github.com/sylvinus/agent-vm/internal/vzengine"
	"github.com/sylvinus/agent-vm/internal/workbench/core"
)

func startEchoServer(t *testing.T, reply string) (addr string, closeFn func()) {
	t.Helper()
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("listen echo: %v", err)
	}
	var wg sync.WaitGroup
	wg.Add(1)
	go func() {
		defer wg.Done()
		for {
			c, err := ln.Accept()
			if err != nil {
				return
			}
			go func(conn net.Conn) {
				defer conn.Close()
				_, _ = io.WriteString(conn, reply)
				buf := make([]byte, 128)
				_, _ = conn.Read(buf)
			}(c)
		}
	}()
	return ln.Addr().String(), func() {
		_ = ln.Close()
		wg.Wait()
	}
}

func basicProxyHeader(user, pass string) string {
	return "Basic " + base64.StdEncoding.EncodeToString([]byte(user+":"+pass))
}

func TestParseBasicProxyAuthColonInUsername(t *testing.T) {
	token := strings.Repeat("a", 64)
	cases := []string{
		"default",
		"0123456789abcdef01234567",
		"login:0123456789abcdef01234567",
		"incognito:0123456789abcdef01234567:1700000000",
		"audit:0123456789abcdef01234567:req-1",
	}
	for _, wantUser := range cases {
		u, pw, ok := parseBasicProxyAuth(basicProxyHeader(wantUser, token))
		if !ok || u != wantUser || pw != token {
			t.Fatalf("parseBasicProxyAuth(%q) = (%q, %q, %v), want (%q, token, true)", wantUser, u, pw, ok, wantUser)
		}
	}
}

func TestHostBrowserProxyHTTPConnectAndAuth(t *testing.T) {
	echoAddr, stopEcho := startEchoServer(t, "HELLO-UPSTREAM\n")
	defer stopEcho()

	var (
		mu         sync.Mutex
		gotAcct    string
		gotTarget  string
		dialCalled int
	)
	proxy, err := StartHostBrowserProxy(context.Background(), HostBrowserProxyConfig{
		DialEgress: func(ctx context.Context, accountID, target string) (net.Conn, error) {
			mu.Lock()
			gotAcct = accountID
			gotTarget = target
			dialCalled++
			mu.Unlock()
			return net.DialTimeout("tcp", echoAddr, 2*time.Second)
		},
	})
	if err != nil {
		t.Fatalf("StartHostBrowserProxy: %v", err)
	}
	defer proxy.Close()

	// 1. Missing auth -> 407 Proxy Authentication Required
	conn, err := net.DialTimeout("tcp", proxy.Addr(), 2*time.Second)
	if err != nil {
		t.Fatalf("dial proxy: %v", err)
	}
	_, _ = io.WriteString(conn, "CONNECT api.anthropic.com:443 HTTP/1.1\r\nHost: api.anthropic.com:443\r\n\r\n")
	resp, err := http.ReadResponse(bufio.NewReader(conn), nil)
	if err != nil {
		t.Fatalf("read 407: %v", err)
	}
	_ = conn.Close()
	if resp.StatusCode != http.StatusProxyAuthRequired {
		t.Fatalf("missing auth status = %d, want 407", resp.StatusCode)
	}

	// 2. Colon-containing username (incognito:<24hex>:<epoch>) -> 200 + routed to <24hex>
	acctID := "abcdef0123456789abcdef01"
	conn, err = net.DialTimeout("tcp", proxy.Addr(), 2*time.Second)
	if err != nil {
		t.Fatalf("dial proxy: %v", err)
	}
	defer conn.Close()
	_, _ = fmt.Fprintf(conn, "CONNECT api.anthropic.com:443 HTTP/1.1\r\nHost: api.anthropic.com:443\r\nProxy-Authorization: %s\r\n\r\n",
		basicProxyHeader("incognito:"+acctID+":1700000001", proxy.Token()))
	br := bufio.NewReader(conn)
	resp, err = http.ReadResponse(br, &http.Request{Method: http.MethodConnect})
	if err != nil {
		t.Fatalf("read CONNECT response: %v", err)
	}
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("CONNECT status = %d, want 200", resp.StatusCode)
	}
	line, err := br.ReadString('\n')
	if err != nil || line != "HELLO-UPSTREAM\n" {
		t.Fatalf("tunneled banner = %q (err=%v), want HELLO-UPSTREAM", line, err)
	}
	mu.Lock()
	if gotAcct != acctID || gotTarget != "api.anthropic.com:443" || dialCalled != 1 {
		t.Fatalf("unexpected dial args: acct=%q target=%q calls=%d", gotAcct, gotTarget, dialCalled)
	}
	mu.Unlock()
}

func TestHostBrowserProxySOCKS5StrictAuthAndNoUDP(t *testing.T) {
	echoAddr, stopEcho := startEchoServer(t, "SOCKS-OK\n")
	defer stopEcho()

	acctID := "111122223333444455556666"
	var lastAcct atomic.Value
	proxy, err := StartHostBrowserProxy(context.Background(), HostBrowserProxyConfig{
		DialEgress: func(ctx context.Context, accountID, target string) (net.Conn, error) {
			lastAcct.Store(accountID)
			return net.DialTimeout("tcp", echoAddr, 2*time.Second)
		},
	})
	if err != nil {
		t.Fatalf("StartHostBrowserProxy: %v", err)
	}
	defer proxy.Close()
	proxy.BindLoginAccount("login-sess-1", acctID)

	// 1. No-auth (0x00) must be rejected with 0x05 0xFF
	c, err := net.DialTimeout("tcp", proxy.Addr(), 2*time.Second)
	if err != nil {
		t.Fatalf("dial socks: %v", err)
	}
	_, _ = c.Write([]byte{0x05, 0x01, 0x00})
	var sel [2]byte
	if _, err := io.ReadFull(c, sel[:]); err != nil {
		t.Fatalf("read method select: %v", err)
	}
	_ = c.Close()
	if sel != [2]byte{0x05, 0xFF} {
		t.Fatalf("no-auth reply = %x, want 05ff", sel)
	}

	socksAuth := func(t *testing.T, user string) net.Conn {
		t.Helper()
		conn, err := net.DialTimeout("tcp", proxy.Addr(), 2*time.Second)
		if err != nil {
			t.Fatalf("dial socks: %v", err)
		}
		_, _ = conn.Write([]byte{0x05, 0x01, 0x02})
		var m [2]byte
		if _, err := io.ReadFull(conn, m[:]); err != nil || m != [2]byte{0x05, 0x02} {
			t.Fatalf("method select = %x (err=%v)", m, err)
		}
		pass := proxy.Token()
		authReq := append([]byte{0x01, byte(len(user))}, []byte(user)...)
		authReq = append(authReq, byte(len(pass)))
		authReq = append(authReq, []byte(pass)...)
		_, _ = conn.Write(authReq)
		var authRep [2]byte
		if _, err := io.ReadFull(conn, authRep[:]); err != nil || authRep != [2]byte{0x01, 0x00} {
			t.Fatalf("rfc1929 auth reply = %x (err=%v)", authRep, err)
		}
		return conn
	}

	// 2. UDP ASSOCIATE (0x03) MUST be rejected with 0x07 (command not supported)
	cUDP := socksAuth(t, "default")
	defer cUDP.Close()
	_, _ = cUDP.Write([]byte{0x05, 0x03, 0x00, 0x01, 0, 0, 0, 0, 0, 0})
	var udpRep [10]byte
	if _, err := io.ReadFull(cUDP, udpRep[:]); err != nil {
		t.Fatalf("read udp reply: %v", err)
	}
	if udpRep[1] != 0x07 {
		t.Fatalf("UDP ASSOCIATE rep = 0x%02x, want 0x07", udpRep[1])
	}

	// 3. CONNECT with login:<id> routes to bound accountID
	cConn := socksAuth(t, "login:login-sess-1")
	defer cConn.Close()
	host := "claude.ai"
	req := []byte{0x05, 0x01, 0x00, 0x03, byte(len(host))}
	req = append(req, []byte(host)...)
	var portBuf [2]byte
	binary.BigEndian.PutUint16(portBuf[:], 443)
	req = append(req, portBuf[:]...)
	_, _ = cConn.Write(req)
	var rep [10]byte
	if _, err := io.ReadFull(cConn, rep[:]); err != nil {
		t.Fatalf("read connect reply: %v", err)
	}
	if rep[1] != 0x00 {
		t.Fatalf("SOCKS5 CONNECT rep = 0x%02x, want 0x00", rep[1])
	}
	line, err := bufio.NewReader(cConn).ReadString('\n')
	if err != nil || line != "SOCKS-OK\n" {
		t.Fatalf("socks tunnel payload = %q (err=%v)", line, err)
	}
	if got, _ := lastAcct.Load().(string); got != acctID {
		t.Fatalf("login partition routed to account %q, want %q", got, acctID)
	}
}

func TestHostBrowserProxyBlocksPrivateIPv6AndLocalDomains(t *testing.T) {
	var dialCalls atomic.Int32
	proxy, err := StartHostBrowserProxy(context.Background(), HostBrowserProxyConfig{
		DialEgress: func(ctx context.Context, accountID, target string) (net.Conn, error) {
			dialCalls.Add(1)
			return nil, errors.New("should never dial blocked target")
		},
		DialGuestLoopback: func(ctx context.Context, accountID string, port int) (net.Conn, error) {
			dialCalls.Add(1)
			return nil, errors.New("should never dial unallowlisted loopback")
		},
	})
	if err != nil {
		t.Fatalf("StartHostBrowserProxy: %v", err)
	}
	defer proxy.Close()

	blockedTargets := []string{
		"127.0.0.1:8080",
		"localhost:8080",
		"10.0.0.1:443",
		"192.168.1.5:443",
		"169.254.169.254:80",
		"[::1]:8080",
		"[2001:4860:4860::8888]:443",
		"printer.local:443",
		"host.lima.internal:80",
	}
	for _, target := range blockedTargets {
		conn, err := net.DialTimeout("tcp", proxy.Addr(), 2*time.Second)
		if err != nil {
			t.Fatalf("dial proxy for %s: %v", target, err)
		}
		_, _ = fmt.Fprintf(conn, "CONNECT %s HTTP/1.1\r\nHost: %s\r\nProxy-Authorization: %s\r\n\r\n",
			target, target, basicProxyHeader("default", proxy.Token()))
		resp, err := http.ReadResponse(bufio.NewReader(conn), &http.Request{Method: http.MethodConnect})
		_ = conn.Close()
		if err != nil {
			t.Fatalf("read response for %s: %v", target, err)
		}
		if resp.StatusCode != http.StatusForbidden {
			t.Fatalf("target %s status = %d, want 403", target, resp.StatusCode)
		}
	}
	if dialCalls.Load() != 0 {
		t.Fatalf("blocked targets caused %d upstream dial calls", dialCalls.Load())
	}
}

func TestHostBrowserProxyLoopbackAllowlistAndOAuthLifecycle(t *testing.T) {
	// Mock guest OAuth callback HTTP server reached ONLY via DialGuestLoopback.
	oauthSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte("OAUTH-CALLBACK-OK:" + r.URL.RawQuery))
	}))
	defer oauthSrv.Close()
	oauthAddr := strings.TrimPrefix(oauthSrv.URL, "http://")

	var (
		mu           sync.Mutex
		gotLoopAcct  string
		gotLoopPort  int
		egressCalled int
	)
	proxy, err := StartHostBrowserProxy(context.Background(), HostBrowserProxyConfig{
		ForbiddenHostPorts: func() []int { return []int{28888} },
		DialEgress: func(ctx context.Context, accountID, target string) (net.Conn, error) {
			mu.Lock()
			egressCalled++
			mu.Unlock()
			return nil, errors.New("loopback must not dial egress")
		},
		DialGuestLoopback: func(ctx context.Context, accountID string, port int) (net.Conn, error) {
			mu.Lock()
			gotLoopAcct = accountID
			gotLoopPort = port
			mu.Unlock()
			return net.DialTimeout("tcp", oauthAddr, 2*time.Second)
		},
	})
	if err != nil {
		t.Fatalf("StartHostBrowserProxy: %v", err)
	}
	defer proxy.Close()

	// Forbidden host/system/Mihomo ports must be rejected from allowlist.
	for _, badPort := range []int{80, 443, 17890, 17912, 28888, proxy.Port()} {
		if err := proxy.AllowPreviewPort(badPort, time.Minute); err == nil {
			t.Fatalf("AllowPreviewPort(%d) unexpectedly succeeded", badPort)
		}
	}

	// ExtractOAuthCallbackPort validation.
	authURL := "https://claude.ai/oauth/authorize?client_id=abc&redirect_uri=" + url.QueryEscape("http://localhost:41234/callback")
	port, ok := ExtractOAuthCallbackPort(authURL)
	if !ok || port != 41234 {
		t.Fatalf("ExtractOAuthCallbackPort = (%d, %v), want (41234, true)", port, ok)
	}
	if _, ok := ExtractOAuthCallbackPort("http://claude.ai/oauth/authorize?redirect_uri=http%3A%2F%2Flocalhost%3A41234%2Fcb"); ok {
		t.Fatal("non-https auth URL should be rejected")
	}
	if _, ok := ExtractOAuthCallbackPort("https://claude.ai/oauth/authorize?redirect_uri=http%3A%2F%2Fevil.com%3A41234%2Fcb"); ok {
		t.Fatal("non-loopback redirect_uri should be rejected")
	}

	// Before allowlisting: plain HTTP to localhost:41234 -> 403.
	proxyURL, _ := url.Parse(fmt.Sprintf("http://%s:%s@%s", "login:l1", proxy.Token(), proxy.Addr()))
	client := &http.Client{Transport: &http.Transport{Proxy: http.ProxyURL(proxyURL)}}
	resp, err := client.Get("http://localhost:41234/callback?code=xyz")
	if err != nil {
		t.Fatalf("GET before allowlist: %v", err)
	}
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("before allowlist status = %d, want 403", resp.StatusCode)
	}

	// Allowlist for account -> succeeds via DialGuestLoopback with account netns affinity!
	acctID := "aabbccddeeff001122334455"
	if err := proxy.AllowOAuthCallback("l1", acctID, 41234, time.Minute); err != nil {
		t.Fatalf("AllowOAuthCallback: %v", err)
	}
	resp, err = client.Get("http://localhost:41234/callback?code=xyz")
	if err != nil {
		t.Fatalf("GET after allowlist: %v", err)
	}
	body, _ := io.ReadAll(resp.Body)
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusOK || string(body) != "OAUTH-CALLBACK-OK:code=xyz" {
		t.Fatalf("after allowlist = %d %q", resp.StatusCode, string(body))
	}
	mu.Lock()
	if gotLoopAcct != acctID || gotLoopPort != 41234 || egressCalled != 0 {
		t.Fatalf("unexpected loopback dial: acct=%q port=%d egress=%d", gotLoopAcct, gotLoopPort, egressCalled)
	}
	mu.Unlock()

	// Revoke login -> immediately returns 403 again.
	proxy.RevokeOAuthLogin("l1")
	client.CloseIdleConnections()
	resp, err = client.Get("http://localhost:41234/callback?code=xyz")
	if err != nil {
		t.Fatalf("GET after revoke: %v", err)
	}
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("after revoke status = %d, want 403", resp.StatusCode)
	}
}

func TestHostBrowserProxyDiagnosticAndFailClosed503(t *testing.T) {
	proxy, err := StartHostBrowserProxy(context.Background(), HostBrowserProxyConfig{
		DialEgress: func(ctx context.Context, accountID, target string) (net.Conn, error) {
			if target == cage.DiagnosticAddress {
				clientConn, serverConn := net.Pipe()
				go func() {
					defer serverConn.Close()
					_, _ = http.ReadRequest(bufio.NewReader(serverConn))
					_, _ = io.WriteString(serverConn, "HTTP/1.1 503 Service Unavailable\r\nContent-Type: application/json\r\nContent-Length: 19\r\nConnection: close\r\n\r\n{\"error\":\"faulted\"}")
				}()
				return clientConn, nil
			}
			return nil, cage.ErrGateClosed
		},
	})
	if err != nil {
		t.Fatalf("StartHostBrowserProxy: %v", err)
	}
	defer proxy.Close()

	proxyURL, _ := url.Parse(fmt.Sprintf("http://audit:default:1:%s@%s", proxy.Token(), proxy.Addr()))
	client := &http.Client{Transport: &http.Transport{Proxy: http.ProxyURL(proxyURL)}}
	resp, err := client.Get("http://" + cage.DiagnosticHost + "/egress")
	if err != nil {
		t.Fatalf("GET diagnostic fault: %v", err)
	}
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusServiceUnavailable {
		t.Fatalf("diagnostic fault status = %d, want 503", resp.StatusCode)
	}

	// GateClosed on regular external host must also return 503 fail-closed.
	resp2, err := client.Get("http://example.com/")
	if err != nil {
		t.Fatalf("GET closed gate: %v", err)
	}
	_ = resp2.Body.Close()
	if resp2.StatusCode != http.StatusServiceUnavailable {
		t.Fatalf("gate closed status = %d, want 503", resp2.StatusCode)
	}
}

type fakeRuntimeForHostBridge struct {
	core.RuntimeContext
	ctx   context.Context
	token string
	ready bool
}

func (f *fakeRuntimeForHostBridge) LifetimeContext() context.Context { return f.ctx }
func (f *fakeRuntimeForHostBridge) IsReady() bool                    { return f.ready }
func (f *fakeRuntimeForHostBridge) IsClosing() bool                  { return false }
func (f *fakeRuntimeForHostBridge) Origin() string                   { return "http://127.0.0.1:17777" }
func (f *fakeRuntimeForHostBridge) ConfigPath() string               { return "" }
func (f *fakeRuntimeForHostBridge) Profile() string                  { return "" }
func (f *fakeRuntimeForHostBridge) GuestCredentials() core.GuestCredentials {
	return core.GuestCredentials{Token: f.token}
}

func TestHostBrowserBridgePolicyPushAndGuestOpenBridge(t *testing.T) {
	hostToken := strings.Repeat("b", 64)
	guestToken := strings.Repeat("c", 64)

	var (
		mu             sync.Mutex
		policies       []RuntimePolicy
		loginOpens     []map[string]any
		cleanups       []string
		originSeen     bool
		badAuthSeen    bool
		policyReceived = make(chan struct{}, 8)
	)
	electronSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		if r.Header.Get("Origin") != "" {
			originSeen = true
		}
		if r.Header.Get("Authorization") != "Bearer "+hostToken {
			badAuthSeen = true
			mu.Unlock()
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		mu.Unlock()
		switch r.URL.Path {
		case "/runtime-policy":
			var p RuntimePolicy
			if err := json.NewDecoder(r.Body).Decode(&p); err != nil {
				w.WriteHeader(http.StatusBadRequest)
				return
			}
			mu.Lock()
			policies = append(policies, p)
			mu.Unlock()
			select {
			case policyReceived <- struct{}{}:
			default:
			}
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"ok":true}`))
		case "/login-open":
			var body map[string]any
			_ = json.NewDecoder(r.Body).Decode(&body)
			mu.Lock()
			loginOpens = append(loginOpens, body)
			mu.Unlock()
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"id":"tab-oauth-1"}`))
		case "/login-finish":
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"ok":true}`))
		case "/account-cleanup":
			var body struct {
				AccountID string `json:"account_id"`
			}
			_ = json.NewDecoder(r.Body).Decode(&body)
			mu.Lock()
			cleanups = append(cleanups, body.AccountID)
			mu.Unlock()
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"ok":true}`))
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer electronSrv.Close()

	rt := &fakeRuntimeForHostBridge{
		ctx:   context.Background(),
		token: guestToken,
		ready: true,
	}
	svc := New(Deps{Runtime: rt, IDEPort: 18888})
	defer svc.Close()

	// Reject non-loopback or invalid token.
	if err := svc.SetHostBrowser("http://evil.com:9999", hostToken, "electron"); err == nil {
		t.Fatal("expected non-127.0.0.1 host browser URL to fail")
	}
	if err := svc.SetHostBrowser(electronSrv.URL, "short-token", "electron"); err == nil {
		t.Fatal("expected short token to fail")
	}

	if err := svc.SetHostBrowser(electronSrv.URL, hostToken, "electron"); err != nil {
		t.Fatalf("SetHostBrowser: %v", err)
	}
	if !svc.IsHostBrowserMode() || svc.BrowserMode() != BrowserModeHostNative {
		t.Fatalf("expected host-native mode, got active=%v mode=%q", svc.IsHostBrowserMode(), svc.BrowserMode())
	}

	select {
	case <-policyReceived:
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for initial /runtime-policy push")
	}

	// Switch account and cleanup account.
	acctID := "fedcba9876543210fedcba98"
	if err := svc.SwitchHostAccount(context.Background(), acctID); err != nil {
		t.Fatalf("SwitchHostAccount: %v", err)
	}
	if err := svc.CleanupHostAccount(context.Background(), acctID); err != nil {
		t.Fatalf("CleanupHostAccount: %v", err)
	}

	// Test GuestOpenBridge security & OAuth port auto-allowlist/revoke.
	svc.mu.Lock()
	bridgeAddr := svc.guestOpenBridge.Addr()
	proxy := svc.hostProxy
	svc.mu.Unlock()

	// Origin header must be rejected with 403.
	reqBadOrigin, _ := http.NewRequest(http.MethodPost, "http://"+bridgeAddr+"/login-open", strings.NewReader(`{}`))
	reqBadOrigin.Header.Set("Authorization", "Bearer "+guestToken)
	reqBadOrigin.Header.Set("Origin", "https://evil.example")
	resp, err := http.DefaultClient.Do(reqBadOrigin)
	if err != nil {
		t.Fatalf("guestOpenBridge origin test: %v", err)
	}
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("guestOpenBridge with Origin status = %d, want 403", resp.StatusCode)
	}

	// Valid /login-open from guest ws-open auto-allowlists redirect_uri port 45678 and forwards account_id to Electron.
	oauthURL := "https://claude.ai/oauth/authorize?redirect_uri=" + url.QueryEscape("http://127.0.0.1:45678/callback")
	openPayload, _ := json.Marshal(map[string]string{"url": oauthURL, "login": acctID, "account_id": acctID})
	reqOpen, _ := http.NewRequest(http.MethodPost, "http://"+bridgeAddr+"/login-open", strings.NewReader(string(openPayload)))
	reqOpen.Header.Set("Authorization", "Bearer "+guestToken)
	reqOpen.Header.Set("Content-Type", "application/json")
	resp, err = http.DefaultClient.Do(reqOpen)
	if err != nil {
		t.Fatalf("guestOpenBridge /login-open: %v", err)
	}
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("guestOpenBridge /login-open status = %d, want 200", resp.StatusCode)
	}
	if ports := proxy.AllowedLoopbackPorts(); len(ports) != 1 || ports[0] != 45678 {
		t.Fatalf("expected OAuth callback port 45678 allowlisted, got %v", ports)
	}

	// Invalid account_id in /login-open is rejected Fail-Closed with 400.
	badAcctPayload, _ := json.Marshal(map[string]string{"url": oauthURL, "login": acctID, "account_id": "../evil"})
	reqBadAcct, _ := http.NewRequest(http.MethodPost, "http://"+bridgeAddr+"/login-open", strings.NewReader(string(badAcctPayload)))
	reqBadAcct.Header.Set("Authorization", "Bearer "+guestToken)
	reqBadAcct.Header.Set("Content-Type", "application/json")
	respBadAcct, err := http.DefaultClient.Do(reqBadAcct)
	if err != nil {
		t.Fatalf("guestOpenBridge invalid account_id: %v", err)
	}
	_ = respBadAcct.Body.Close()
	if respBadAcct.StatusCode != http.StatusBadRequest {
		t.Fatalf("guestOpenBridge invalid account_id status = %d, want 400", respBadAcct.StatusCode)
	}

	// /login-finish revokes port 45678.
	finishPayload, _ := json.Marshal(map[string]string{"login": acctID})
	reqFinish, _ := http.NewRequest(http.MethodPost, "http://"+bridgeAddr+"/login-finish", strings.NewReader(string(finishPayload)))
	reqFinish.Header.Set("Authorization", "Bearer "+guestToken)
	reqFinish.Header.Set("Content-Type", "application/json")
	resp, err = http.DefaultClient.Do(reqFinish)
	if err != nil {
		t.Fatalf("guestOpenBridge /login-finish: %v", err)
	}
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("guestOpenBridge /login-finish status = %d, want 200", resp.StatusCode)
	}
	if ports := proxy.AllowedLoopbackPorts(); len(ports) != 0 {
		t.Fatalf("expected OAuth callback port revoked, got %v", ports)
	}

	mu.Lock()
	defer mu.Unlock()
	if originSeen || badAuthSeen {
		t.Fatalf("unexpected Electron auth/origin violation: originSeen=%v badAuthSeen=%v", originSeen, badAuthSeen)
	}
	if len(policies) == 0 {
		t.Fatal("expected at least one RuntimePolicy pushed")
	}
	last := policies[len(policies)-1]
	if last.AccountID != acctID || last.ProxyPort != proxy.Port() || last.WorkbenchPort != 17777 || last.IDEPort != 18888 {
		t.Fatalf("unexpected last RuntimePolicy: %+v", last)
	}
	if len(loginOpens) != 1 || loginOpens[0]["account_id"] != acctID || len(cleanups) != 1 || cleanups[0] != acctID {
		t.Fatalf("unexpected forwards: loginOpens=%+v cleanups=%v", loginOpens, cleanups)
	}
	if _, err := strconv.Atoi(strings.Split(bridgeAddr, ":")[1]); err != nil {
		t.Fatalf("invalid bridgeAddr: %s", bridgeAddr)
	}
}

func TestHostBrowserProxyStripsForwardingHeadersAltSvcAndIsolatesOAuthCallbackByAccount(t *testing.T) {
	var (
		mu          sync.Mutex
		seenHeaders http.Header
	)
	upstreamSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		seenHeaders = r.Header.Clone()
		mu.Unlock()
		w.Header().Set("Alt-Svc", `h3=":443"; ma=86400`)
		w.Header().Set("Alternate-Protocol", "443:quic")
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte("CLEAN-HTTP-OK"))
	}))
	defer upstreamSrv.Close()
	upAddr := strings.TrimPrefix(upstreamSrv.URL, "http://")

	echoAddr, stopEcho := startEchoServer(t, "TUNNEL-OPEN\n")
	defer stopEcho()

	proxy, err := StartHostBrowserProxy(context.Background(), HostBrowserProxyConfig{
		DialEgress: func(ctx context.Context, accountID, target string) (net.Conn, error) {
			if strings.HasSuffix(target, ":80") {
				return net.DialTimeout("tcp", upAddr, 2*time.Second)
			}
			return net.DialTimeout("tcp", echoAddr, 2*time.Second)
		},
		DialGuestLoopback: func(ctx context.Context, accountID string, port int) (net.Conn, error) {
			return net.DialTimeout("tcp", upAddr, 2*time.Second)
		},
	})
	if err != nil {
		t.Fatalf("StartHostBrowserProxy: %v", err)
	}
	defer proxy.Close()

	// 1. Plain HTTP proxy request strips forwarding/proxy headers and strips Alt-Svc on response.
	rawConn, err := net.DialTimeout("tcp", proxy.Addr(), 2*time.Second)
	if err != nil {
		t.Fatalf("dial proxy: %v", err)
	}
	rawReq := strings.Join([]string{
		"GET http://example.com/check HTTP/1.1",
		"Host: example.com",
		"Proxy-Authorization: " + basicProxyHeader("default", proxy.Token()),
		"Proxy-Connection: keep-alive",
		"Connection: X-Custom-Hop, Keep-Alive",
		"X-Custom-Hop: secret-hop",
		"X-Forwarded-For: 192.168.1.50",
		"X-Forwarded-Host: macbook.local",
		"Forwarded: for=192.168.1.50;proto=http",
		"Via: 1.1 host-proxy",
		"X-Real-IP: 192.168.1.50",
		"Client-IP: 192.168.1.50",
		"",
		"",
	}, "\r\n")
	if _, err := io.WriteString(rawConn, rawReq); err != nil {
		t.Fatalf("write raw HTTP proxy req: %v", err)
	}
	resp, err := http.ReadResponse(bufio.NewReader(rawConn), nil)
	if err != nil {
		t.Fatalf("read HTTP proxy resp: %v", err)
	}
	respBody, _ := io.ReadAll(resp.Body)
	_ = resp.Body.Close()
	_ = rawConn.Close()
	if resp.StatusCode != http.StatusOK || string(respBody) != "CLEAN-HTTP-OK" {
		t.Fatalf("unexpected response: %d %q", resp.StatusCode, string(respBody))
	}
	if resp.Header.Get("Alt-Svc") != "" || resp.Header.Get("Alternate-Protocol") != "" {
		t.Fatalf("expected Alt-Svc / Alternate-Protocol stripped, got %+v", resp.Header)
	}
	mu.Lock()
	for _, forbidden := range []string{
		"Proxy-Authorization", "Proxy-Connection", "X-Custom-Hop",
		"X-Forwarded-For", "X-Forwarded-Host", "Forwarded", "Via", "X-Real-Ip", "Client-Ip",
	} {
		if got := seenHeaders.Get(forbidden); got != "" {
			mu.Unlock()
			t.Fatalf("proxy leaked header %s=%q to upstream", forbidden, got)
		}
	}
	if ua := seenHeaders.Get("User-Agent"); ua != "" {
		mu.Unlock()
		t.Fatalf("proxy injected User-Agent %q when client omitted it", ua)
	}
	mu.Unlock()

	// 2. OAuth callback grant for acctA must reject sibling partitions AND regular web pages with 403;
	// ONLY the exact ephemeral login:login-a session is permitted.
	acctA := "aaaaaaaaaaaaaaaaaaaaaaaa"
	acctB := "bbbbbbbbbbbbbbbbbbbbbbbb"
	if err := proxy.AllowOAuthCallback("login-a", acctA, 43210, time.Minute); err != nil {
		t.Fatalf("AllowOAuthCallback: %v", err)
	}
	if err := proxy.AllowOAuthCallback("", acctA, 43210, time.Minute); err == nil {
		t.Fatal("expected empty loginID to be rejected by AllowOAuthCallback")
	}
	if err := proxy.AllowOAuthCallback(defaultDesktopLoginSentinel, acctA, 43210, time.Minute); err == nil {
		t.Fatal("expected desktop sentinel loginID to be rejected by AllowOAuthCallback")
	}
	makeClient := func(user string) *http.Client {
		u, _ := url.Parse(fmt.Sprintf("http://%s:%s@%s", user, proxy.Token(), proxy.Addr()))
		return &http.Client{Transport: &http.Transport{Proxy: http.ProxyURL(u), DisableKeepAlives: true}}
	}
	for _, wrongUser := range []string{acctA, acctB, "incognito:" + acctB + ":1", "incognito:" + acctA + ":1", "audit:" + acctA + ":1234", "login:login-b"} {
		r, err := makeClient(wrongUser).Get("http://localhost:43210/callback?code=steal")
		if err != nil {
			t.Fatalf("GET from %s: %v", wrongUser, err)
		}
		_ = r.Body.Close()
		if r.StatusCode != http.StatusForbidden {
			t.Fatalf("expected 403 when %s probes acctA OAuth callback port, got %d", wrongUser, r.StatusCode)
		}
	}
	r, err := makeClient("login:login-a").Get("http://localhost:43210/callback?code=ok")
	if err != nil {
		t.Fatalf("GET from login:login-a: %v", err)
	}
	_ = r.Body.Close()
	if r.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 for authorized login:login-a on OAuth callback port, got %d", r.StatusCode)
	}

	// Single-account "default" OAuth grant allows ONLY "login:login-default" and rejects regular pages / acctA / audit / incognito.
	if err := proxy.AllowOAuthCallback("login-default", "default", 43211, time.Minute); err != nil {
		t.Fatalf("AllowOAuthCallback default: %v", err)
	}
	for _, wrongDefaultUser := range []string{"default", acctA, "audit:default:abcd", "incognito:default:1"} {
		r, err := makeClient(wrongDefaultUser).Get("http://localhost:43211/callback?code=steal")
		if err != nil {
			t.Fatalf("GET default callback from %s: %v", wrongDefaultUser, err)
		}
		_ = r.Body.Close()
		if r.StatusCode != http.StatusForbidden {
			t.Fatalf("expected 403 when %s probes default OAuth callback port, got %d", wrongDefaultUser, r.StatusCode)
		}
	}
	rDef, err := makeClient("login:login-default").Get("http://localhost:43211/callback?code=ok")
	if err != nil {
		t.Fatalf("GET default callback from login:login-default: %v", err)
	}
	_ = rDef.Body.Close()
	if rDef.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 for login:login-default on default OAuth callback port, got %d", rDef.StatusCode)
	}

	// 3. CloseAccountConnections(acctA) severs acctA tunnel without closing acctB tunnel.
	openTunnel := func(user string) net.Conn {
		c, err := net.DialTimeout("tcp", proxy.Addr(), 2*time.Second)
		if err != nil {
			t.Fatalf("dial tunnel %s: %v", user, err)
		}
		_, _ = fmt.Fprintf(c, "CONNECT claude.ai:443 HTTP/1.1\r\nHost: claude.ai:443\r\nProxy-Authorization: %s\r\n\r\n",
			basicProxyHeader(user, proxy.Token()))
		br := bufio.NewReader(c)
		res, err := http.ReadResponse(br, &http.Request{Method: http.MethodConnect})
		if err != nil || res.StatusCode != http.StatusOK {
			t.Fatalf("tunnel %s connect = %v %+v", user, err, res)
		}
		_, _ = br.ReadString('\n')
		return c
	}
	tunA := openTunnel(acctA)
	defer tunA.Close()
	tunB := openTunnel(acctB)
	defer tunB.Close()
	tunEphemeralLogin := openTunnel("login:login-a")
	defer tunEphemeralLogin.Close()

	// RevokeOAuthLogin("login-a") severs ephemeral login:login-a and revokes port 43210,
	// while keeping persistent Account A's claude.ai browsing tunnel alive!
	proxy.RevokeOAuthLogin("login-a")
	_ = tunEphemeralLogin.SetReadDeadline(time.Now().Add(500 * time.Millisecond))
	if _, err := tunEphemeralLogin.Read(make([]byte, 8)); err == nil {
		t.Fatal("expected ephemeral login:login-a tunnel to close on RevokeOAuthLogin")
	}
	rRevoked, err := makeClient(acctA).Get("http://localhost:43210/callback?code=late")
	if err != nil {
		t.Fatalf("GET after RevokeOAuthLogin: %v", err)
	}
	_ = rRevoked.Body.Close()
	if rRevoked.StatusCode != http.StatusForbidden {
		t.Fatalf("expected 403 after RevokeOAuthLogin, got %d", rRevoked.StatusCode)
	}
	proxy.mu.Lock()
	aliveBeforeAcctClose := len(proxy.activeConns)
	proxy.mu.Unlock()
	if aliveBeforeAcctClose != 2 {
		t.Fatalf("expected persistent tunnels tunA and tunB to remain alive after RevokeOAuthLogin, got %d", aliveBeforeAcctClose)
	}

	proxy.CloseAccountConnections(acctA)
	_ = tunA.SetReadDeadline(time.Now().Add(500 * time.Millisecond))
	if _, err := tunA.Read(make([]byte, 8)); err == nil {
		t.Fatal("expected acctA tunnel to close after CloseAccountConnections(acctA)")
	}
	// tunB remains tracked and open until proxy.Close().
	proxy.mu.Lock()
	remaining := len(proxy.activeConns)
	proxy.mu.Unlock()
	if remaining != 1 {
		t.Fatalf("expected 1 remaining active connection (acctB), got %d", remaining)
	}
}

func TestHostBrowserProxyEnforcesMaxProxyHeaderBytes(t *testing.T) {
	// Spin up an upstream echo server for verifying large POST bodies still succeed.
	upstreamLn, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer upstreamLn.Close()
	upstreamPort := upstreamLn.Addr().(*net.TCPAddr).Port
	upstreamSrv := &http.Server{
		Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			body, _ := io.ReadAll(r.Body)
			w.WriteHeader(http.StatusOK)
			_, _ = fmt.Fprintf(w, "received=%d", len(body))
		}),
	}
	go func() { _ = upstreamSrv.Serve(upstreamLn) }()
	defer upstreamSrv.Close()

	proxy, err := StartHostBrowserProxy(context.Background(), HostBrowserProxyConfig{
		DialGuestLoopback: func(ctx context.Context, _ string, port int) (net.Conn, error) {
			return (&net.Dialer{Timeout: 2 * time.Second}).DialContext(ctx, "tcp4", net.JoinHostPort("127.0.0.1", strconv.Itoa(port)))
		},
	})
	if err != nil {
		t.Fatalf("StartHostBrowserProxy: %v", err)
	}
	defer proxy.Close()
	if err := proxy.AllowPreviewPort(upstreamPort, time.Minute); err != nil {
		t.Fatalf("AllowPreviewPort: %v", err)
	}

	sendRawAndReadStatus := func(rawReq string) int {
		t.Helper()
		c, err := net.DialTimeout("tcp4", proxy.Addr(), 2*time.Second)
		if err != nil {
			t.Fatalf("dial proxy: %v", err)
		}
		defer c.Close()
		_ = c.SetDeadline(time.Now().Add(3 * time.Second))
		_, _ = io.WriteString(c, rawReq)
		resp, err := http.ReadResponse(bufio.NewReader(c), &http.Request{Method: http.MethodGet})
		if err != nil {
			t.Fatalf("read error response: %v", err)
		}
		defer resp.Body.Close()
		return resp.StatusCode
	}

	// 1. Single oversized header line (> maxProxyHeaderBytes) -> 431 Request Header Fields Too Large.
	hugeSingle := fmt.Sprintf("CONNECT example.com:443 HTTP/1.1\r\nHost: example.com:443\r\nProxy-Authorization: %s\r\nX-Huge: %s\r\n\r\n",
		basicProxyHeader("default", proxy.Token()), strings.Repeat("A", maxProxyHeaderBytes+1024))
	if got := sendRawAndReadStatus(hugeSingle); got != http.StatusRequestHeaderFieldsTooLarge {
		t.Fatalf("single oversized header status = %d, want 431", got)
	}

	// 2. Many small headers exceeding maxProxyHeaderBytes in aggregate -> 431 Request Header Fields Too Large.
	var many strings.Builder
	fmt.Fprintf(&many, "CONNECT example.com:443 HTTP/1.1\r\nHost: example.com:443\r\nProxy-Authorization: %s\r\n",
		basicProxyHeader("default", proxy.Token()))
	for i := 0; i < 600; i++ {
		fmt.Fprintf(&many, "X-Pad-%04d: %s\r\n", i, strings.Repeat("B", 64))
	}
	many.WriteString("\r\n")
	if got := sendRawAndReadStatus(many.String()); got != http.StatusRequestHeaderFieldsTooLarge {
		t.Fatalf("aggregate oversized headers status = %d, want 431", got)
	}

	// 3. Normal headers with >32 KiB POST body (64 KiB) MUST still pass through completely intact!
	proxyURL, _ := url.Parse(fmt.Sprintf("http://default:%s@%s", proxy.Token(), proxy.Addr()))
	client := &http.Client{
		Timeout: 5 * time.Second,
		Transport: &http.Transport{
			Proxy: http.ProxyURL(proxyURL),
		},
	}
	bigBody := strings.Repeat("Z", 64<<10)
	resp, err := client.Post(fmt.Sprintf("http://127.0.0.1:%d/upload", upstreamPort), "text/plain", strings.NewReader(bigBody))
	if err != nil {
		t.Fatalf("large POST through proxy failed: %v", err)
	}
	defer resp.Body.Close()
	gotBody, _ := io.ReadAll(resp.Body)
	if resp.StatusCode != http.StatusOK || string(gotBody) != fmt.Sprintf("received=%d", len(bigBody)) {
		t.Fatalf("unexpected large POST response: status=%d body=%q", resp.StatusCode, string(gotBody))
	}
}

func TestHostBrowserProxyPreservesDefaultAccountAndOAuthNetns(t *testing.T) {
	echoAddr, stopEcho := startEchoServer(t, "OK\n")
	defer stopEcho()
	oauthSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte("DEF-OAUTH-OK"))
	}))
	defer oauthSrv.Close()
	oauthAddr := strings.TrimPrefix(oauthSrv.URL, "http://")

	var (
		mu             sync.Mutex
		egressAccounts []string
		loopAccounts   []string
	)
	proxy, err := StartHostBrowserProxy(context.Background(), HostBrowserProxyConfig{
		DialEgress: func(ctx context.Context, accountID, _ string) (net.Conn, error) {
			mu.Lock()
			egressAccounts = append(egressAccounts, accountID)
			mu.Unlock()
			return net.DialTimeout("tcp", echoAddr, 2*time.Second)
		},
		DialGuestLoopback: func(ctx context.Context, accountID string, _ int) (net.Conn, error) {
			mu.Lock()
			loopAccounts = append(loopAccounts, accountID)
			mu.Unlock()
			return net.DialTimeout("tcp", oauthAddr, 2*time.Second)
		},
	})
	if err != nil {
		t.Fatalf("StartHostBrowserProxy: %v", err)
	}
	defer proxy.Close()

	// 1. Proxy user resolution preserves "default" (never collapses it to ""), while "audit" maps to "".
	proxy.BindLoginAccount("login-def", "default")
	cases := []struct {
		user string
		want string
	}{
		{"default", "default"},
		{"login:login-def", "default"},
		{"incognito:default:1700000001", "default"},
		{"audit", ""},
		{"audit:default:req-1", ""},
	}
	for _, tc := range cases {
		if got := proxy.resolveAccountForProxyUser(tc.user); got != tc.want {
			t.Fatalf("resolveAccountForProxyUser(%q) = %q, want %q", tc.user, got, tc.want)
		}
	}

	// 2. CONNECT as "default" forwards accountID="default" to DialEgress and is closable via CloseAccountConnections("default").
	openConnect := func(user string) net.Conn {
		t.Helper()
		c, err := net.DialTimeout("tcp", proxy.Addr(), 2*time.Second)
		if err != nil {
			t.Fatalf("dial proxy: %v", err)
		}
		_, _ = fmt.Fprintf(c, "CONNECT claude.ai:443 HTTP/1.1\r\nHost: claude.ai:443\r\nProxy-Authorization: %s\r\n\r\n",
			basicProxyHeader(user, proxy.Token()))
		br := bufio.NewReader(c)
		resp, err := http.ReadResponse(br, &http.Request{Method: http.MethodConnect})
		if err != nil || resp.StatusCode != http.StatusOK {
			_ = c.Close()
			t.Fatalf("CONNECT %q failed: err=%v resp=%+v", user, err, resp)
		}
		_, _ = br.ReadString('\n')
		return c
	}
	defConn := openConnect("default")
	defer defConn.Close()
	otherID := "aaaaaaaaaaaaaaaaaaaaaaaa"
	otherConn := openConnect(otherID)
	defer otherConn.Close()

	mu.Lock()
	gotEgress := append([]string(nil), egressAccounts...)
	mu.Unlock()
	if len(gotEgress) != 2 || gotEgress[0] != "default" || gotEgress[1] != otherID {
		t.Fatalf("DialEgress accountIDs = %v, want [default %s]", gotEgress, otherID)
	}

	proxy.CloseAccountConnections("default")
	_ = defConn.SetReadDeadline(time.Now().Add(500 * time.Millisecond))
	if _, err := defConn.Read(make([]byte, 8)); err == nil {
		t.Fatal("expected default tunnel closed by CloseAccountConnections(\"default\")")
	}

	// 3. OAuth callback for "default" allows ONLY "login:login-def" (rejecting regular "default" web pages)
	// and passes accountID="default" into DialGuestLoopback for netns:default routing.
	if err := proxy.AllowOAuthCallback("login-def", "default", 43299, time.Minute); err != nil {
		t.Fatalf("AllowOAuthCallback: %v", err)
	}
	{
		uDef, _ := url.Parse(fmt.Sprintf("http://%s:%s@%s", "default", proxy.Token(), proxy.Addr()))
		clientDef := &http.Client{Transport: &http.Transport{Proxy: http.ProxyURL(uDef), DisableKeepAlives: true}}
		respDef, err := clientDef.Get("http://localhost:43299/callback?code=steal")
		if err != nil {
			t.Fatalf("OAuth GET (default): %v", err)
		}
		_ = respDef.Body.Close()
		if respDef.StatusCode != http.StatusForbidden {
			t.Fatalf("OAuth GET (default) status = %d, want 403", respDef.StatusCode)
		}
	}
	{
		uLogin, _ := url.Parse(fmt.Sprintf("http://%s:%s@%s", "login:login-def", proxy.Token(), proxy.Addr()))
		clientLogin := &http.Client{Transport: &http.Transport{Proxy: http.ProxyURL(uLogin), DisableKeepAlives: true}}
		respLogin, err := clientLogin.Get("http://localhost:43299/callback?code=ok")
		if err != nil {
			t.Fatalf("OAuth GET (login:login-def): %v", err)
		}
		_ = respLogin.Body.Close()
		if respLogin.StatusCode != http.StatusOK {
			t.Fatalf("OAuth GET (login:login-def) status = %d, want 200", respLogin.StatusCode)
		}
	}
	mu.Lock()
	gotLoop := append([]string(nil), loopAccounts...)
	mu.Unlock()
	if len(gotLoop) != 1 || gotLoop[0] != "default" {
		t.Fatalf("DialGuestLoopback accountIDs = %v, want [default]", gotLoop)
	}

	// 4. Service.dialHostBrowserEgress applies ResolveHostEgressAccount before calling DialHostEgress.
	var resolvedSeen []string
	svc := New(Deps{
		ResolveHostEgressAccount: func(id string) string {
			if id == "default" {
				return "111111111111111111111111"
			}
			return id
		},
		DialHostEgress: func(ctx context.Context, accountID, _ string) (net.Conn, error) {
			resolvedSeen = append(resolvedSeen, accountID)
			return net.DialTimeout("tcp", echoAddr, 2*time.Second)
		},
	})
	defer svc.Close()
	c, err := svc.dialHostBrowserEgress(context.Background(), "default", "claude.ai:443")
	if err != nil {
		t.Fatalf("dialHostBrowserEgress: %v", err)
	}
	_ = c.Close()
	if len(resolvedSeen) != 1 || resolvedSeen[0] != "111111111111111111111111" {
		t.Fatalf("resolved accountIDs = %v, want [111111111111111111111111]", resolvedSeen)
	}
}

type stubGuestInstanceDir struct {
	core.GuestExecutor
	dir string
}

func (s *stubGuestInstanceDir) InstanceDir() string { return s.dir }

func TestDialGuestLoopbackForProxyStrictAccountValidation(t *testing.T) {
	dir, err := os.MkdirTemp("/tmp", "lb-hb-netns-*")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(dir) })

	haSock := filepath.Join(dir, vzengine.HostAgentSock)
	ln, err := net.Listen("unix", haSock)
	if err != nil {
		t.Fatal(err)
	}
	defer ln.Close()

	var (
		mu      sync.Mutex
		targets []string
	)
	srv := &http.Server{
		Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			hj, ok := w.(http.Hijacker)
			if !ok {
				http.Error(w, "no hijack", http.StatusInternalServerError)
				return
			}
			conn, rw, hjErr := hj.Hijack()
			if hjErr != nil {
				return
			}
			_, _ = rw.WriteString("HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: ladybox-vsock\r\n\r\n")
			_ = rw.Flush()
			go func() {
				defer conn.Close()
				line, _ := bufio.NewReader(conn).ReadString('\n')
				mu.Lock()
				targets = append(targets, strings.TrimSpace(line))
				mu.Unlock()
				_, _ = io.WriteString(conn, "OK\n")
			}()
		}),
	}
	go func() { _ = srv.Serve(ln) }()
	defer srv.Close()

	svc := New(Deps{Guest: &stubGuestInstanceDir{dir: dir}})
	defer svc.Close()

	// Invalid non-empty account ID must fail closed and NEVER silently strip netns:<id>.
	if _, err := svc.dialGuestLoopbackForProxy(context.Background(), "../bad-acct", 43210); err == nil {
		t.Fatal("expected invalid accountID to be rejected")
	}
	mu.Lock()
	if len(targets) != 0 {
		mu.Unlock()
		t.Fatalf("invalid accountID unexpectedly dialed ha.sock: %v", targets)
	}
	mu.Unlock()

	// Valid "default" and 24-hex account IDs must send netns:<id>:127.0.0.1:<port>.
	for _, tc := range []struct {
		acct string
		want string
	}{
		{"default", "netns:default:127.0.0.1:43210"},
		{"aaaaaaaaaaaaaaaaaaaaaaaa", "netns:aaaaaaaaaaaaaaaaaaaaaaaa:127.0.0.1:43210"},
		{"", "127.0.0.1:43210"},
	} {
		c, dialErr := svc.dialGuestLoopbackForProxy(context.Background(), tc.acct, 43210)
		if dialErr != nil {
			t.Fatalf("dialGuestLoopbackForProxy(%q): %v", tc.acct, dialErr)
		}
		_ = c.Close()
	}
	mu.Lock()
	defer mu.Unlock()
	wantTargets := []string{
		"netns:default:127.0.0.1:43210",
		"netns:aaaaaaaaaaaaaaaaaaaaaaaa:127.0.0.1:43210",
		"127.0.0.1:43210",
	}
	if len(targets) != len(wantTargets) {
		t.Fatalf("targets = %v, want %v", targets, wantTargets)
	}
	for i := range wantTargets {
		if targets[i] != wantTargets[i] {
			t.Fatalf("targets[%d] = %q, want %q", i, targets[i], wantTargets[i])
		}
	}
}

func TestHostBrowserProxyPreviewPortAccountBindingAndRevokeSeversActiveConns(t *testing.T) {
	echoAddr, stopEcho := startEchoServer(t, "PREVIEW-OK\n")
	defer stopEcho()
	_, portStr, _ := net.SplitHostPort(echoAddr)
	echoPort, _ := strconv.Atoi(portStr)

	proxy, err := StartHostBrowserProxy(context.Background(), HostBrowserProxyConfig{
		DialGuestLoopback: func(ctx context.Context, accountID string, port int) (net.Conn, error) {
			return net.DialTimeout("tcp", echoAddr, 2*time.Second)
		},
	})
	if err != nil {
		t.Fatalf("StartHostBrowserProxy: %v", err)
	}
	defer proxy.Close()

	acctA := "aaaaaaaaaaaaaaaaaaaaaaaa"
	acctB := "bbbbbbbbbbbbbbbbbbbbbbbb"
	if err := proxy.AllowPreviewPortForAccount(acctA, echoPort, time.Minute); err != nil {
		t.Fatalf("AllowPreviewPortForAccount: %v", err)
	}

	connectStatus := func(user string) (int, net.Conn) {
		c, err := net.DialTimeout("tcp", proxy.Addr(), 2*time.Second)
		if err != nil {
			t.Fatalf("dial proxy: %v", err)
		}
		target := fmt.Sprintf("127.0.0.1:%d", echoPort)
		_, _ = fmt.Fprintf(c, "CONNECT %s HTTP/1.1\r\nHost: %s\r\nProxy-Authorization: %s\r\n\r\n",
			target, target, basicProxyHeader(user, proxy.Token()))
		br := bufio.NewReader(c)
		resp, err := http.ReadResponse(br, &http.Request{Method: http.MethodConnect})
		if err != nil {
			_ = c.Close()
			t.Fatalf("read CONNECT for %s: %v", user, err)
		}
		if resp.StatusCode == http.StatusOK {
			_, _ = br.ReadString('\n')
			return resp.StatusCode, c
		}
		_ = c.Close()
		return resp.StatusCode, nil
	}

	// Sibling account, incognito, audit, and login partitions MUST be rejected with 403.
	for _, forbidden := range []string{
		acctB,
		"default",
		"incognito:" + acctA + ":1",
		"audit:" + acctA + ":req1",
		"login:l1",
	} {
		code, conn := connectStatus(forbidden)
		if conn != nil {
			_ = conn.Close()
		}
		if code != http.StatusForbidden {
			t.Fatalf("expected 403 for %s accessing acctA preview port, got %d", forbidden, code)
		}
	}

	// Owning account A is permitted and holds an active tunnel.
	code, tun := connectStatus(acctA)
	if code != http.StatusOK || tun == nil {
		t.Fatalf("expected 200 for owning account %s, got %d", acctA, code)
	}
	defer tun.Close()

	// RevokePreviewPort MUST immediately sever the live tunnel!
	proxy.RevokePreviewPort(echoPort)
	_ = tun.SetReadDeadline(time.Now().Add(500 * time.Millisecond))
	if _, err := tun.Read(make([]byte, 8)); err == nil {
		t.Fatal("expected active preview tunnel to close immediately on RevokePreviewPort")
	}

	// New connections after revoke are rejected with 403.
	codeAfter, connAfter := connectStatus(acctA)
	if connAfter != nil {
		_ = connAfter.Close()
	}
	if codeAfter != http.StatusForbidden {
		t.Fatalf("expected 403 after RevokePreviewPort, got %d", codeAfter)
	}
}

func TestHostBrowserProxyPerAccountQuarantineParity(t *testing.T) {
	// Long-lived TCP server that echoes lines until client closes.
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("listen echo: %v", err)
	}
	defer ln.Close()
	go func() {
		for {
			c, err := ln.Accept()
			if err != nil {
				return
			}
			go func(conn net.Conn) {
				defer conn.Close()
				sc := bufio.NewScanner(conn)
				for sc.Scan() {
					_, _ = fmt.Fprintf(conn, "ECHO:%s\n", sc.Text())
				}
			}(c)
		}
	}()

	var (
		mu         sync.Mutex
		dialedAcct []string
	)
	proxy, err := StartHostBrowserProxy(context.Background(), HostBrowserProxyConfig{
		DialEgress: func(ctx context.Context, accountID, target string) (net.Conn, error) {
			mu.Lock()
			dialedAcct = append(dialedAcct, accountID)
			mu.Unlock()
			return net.DialTimeout("tcp", ln.Addr().String(), 2*time.Second)
		},
	})
	if err != nil {
		t.Fatalf("StartHostBrowserProxy: %v", err)
	}
	defer proxy.Close()

	acctA := "111111111111111111111111"
	acctB := "222222222222222222222222"
	proxy.BindLoginAccount("loginA", acctA)

	openTunnel := func(user string) (int, net.Conn, *bufio.Reader) {
		c, err := net.DialTimeout("tcp", proxy.Addr(), 2*time.Second)
		if err != nil {
			t.Fatalf("dial proxy: %v", err)
		}
		_, _ = fmt.Fprintf(c, "CONNECT example.com:443 HTTP/1.1\r\nHost: example.com:443\r\nProxy-Authorization: %s\r\n\r\n",
			basicProxyHeader(user, proxy.Token()))
		br := bufio.NewReader(c)
		resp, err := http.ReadResponse(br, &http.Request{Method: http.MethodConnect})
		if err != nil {
			_ = c.Close()
			t.Fatalf("read CONNECT for %s: %v", user, err)
		}
		if resp.StatusCode == http.StatusOK {
			return resp.StatusCode, c, br
		}
		_ = c.Close()
		return resp.StatusCode, nil, nil
	}

	// Open live tunnels for both Account A and Account B.
	codeA, tunA, brA := openTunnel(acctA)
	if codeA != http.StatusOK || tunA == nil {
		t.Fatalf("expected 200 for acctA, got %d", codeA)
	}
	defer tunA.Close()
	codeB, tunB, brB := openTunnel(acctB)
	if codeB != http.StatusOK || tunB == nil {
		t.Fatalf("expected 200 for acctB, got %d", codeB)
	}
	defer tunB.Close()

	_, _ = io.WriteString(tunA, "pingA\n")
	if line, err := brA.ReadString('\n'); err != nil || line != "ECHO:pingA\n" {
		t.Fatalf("acctA initial echo = (%q, %v)", line, err)
	}
	_, _ = io.WriteString(tunB, "pingB\n")
	if line, err := brB.ReadString('\n'); err != nil || line != "ECHO:pingB\n" {
		t.Fatalf("acctB initial echo = (%q, %v)", line, err)
	}

	// Revoke ONLY Account A.
	closedCount := proxy.RevokeAccountEgress(acctA, "dedicated exit IP tainted")
	if closedCount != 1 {
		t.Fatalf("expected 1 severed tunnel for acctA, got %d", closedCount)
	}
	if reason, revoked := proxy.AccountRevoked(acctA); !revoked || !strings.Contains(reason, "tainted") {
		t.Fatalf("AccountRevoked(acctA) = (%q, %v)", reason, revoked)
	}

	// Account A's active tunnel must close immediately.
	_ = tunA.SetReadDeadline(time.Now().Add(500 * time.Millisecond))
	if _, err := brA.ReadByte(); err == nil {
		t.Fatal("expected acctA live tunnel to sever immediately on RevokeAccountEgress")
	}

	// Account B's live tunnel MUST remain open and relaying cleanly!
	_, _ = io.WriteString(tunB, "still-alive\n")
	_ = tunB.SetReadDeadline(time.Now().Add(500 * time.Millisecond))
	if line, err := brB.ReadString('\n'); err != nil || line != "ECHO:still-alive\n" {
		t.Fatalf("acctB tunnel disturbed by acctA revoke: (%q, %v)", line, err)
	}

	// New public dials for acctA (regular, incognito, and login partition) MUST fail closed (503) without invoking DialEgress.
	mu.Lock()
	dialsBefore := len(dialedAcct)
	mu.Unlock()
	for _, user := range []string{acctA, "incognito:" + acctA + ":1", "login:loginA"} {
		code, conn, _ := openTunnel(user)
		if conn != nil {
			_ = conn.Close()
		}
		if code != http.StatusServiceUnavailable {
			t.Fatalf("expected 503 fail-closed for revoked %s, got %d", user, code)
		}
	}
	mu.Lock()
	dialsAfterRevoked := len(dialedAcct)
	mu.Unlock()
	if dialsAfterRevoked != dialsBefore {
		t.Fatalf("DialEgress was invoked %d times for quarantined acctA!", dialsAfterRevoked-dialsBefore)
	}

	// New dials for sibling Account B MUST still succeed.
	codeB2, tunB2, _ := openTunnel(acctB)
	if codeB2 != http.StatusOK || tunB2 == nil {
		t.Fatalf("expected 200 for sibling acctB while acctA quarantined, got %d", codeB2)
	}
	_ = tunB2.Close()

	// Clear quarantine -> Account A dials succeed again.
	proxy.ClearAccountEgressRevoke(acctA)
	codeA2, tunA2, _ := openTunnel(acctA)
	if codeA2 != http.StatusOK || tunA2 == nil {
		t.Fatalf("expected 200 for acctA after ClearAccountEgressRevoke, got %d", codeA2)
	}
	_ = tunA2.Close()

	// Verify Service propagates pre-existing account quarantine when hostProxy starts lazily.
	svc := New(Deps{})
	defer svc.Close()
	svc.RevokeAccountProxyEgress(acctA, "pre-start quarantine")
	hostToken := strings.Repeat("d", 64)
	electronSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"ok":true}`))
	}))
	defer electronSrv.Close()
	if err := svc.SetHostBrowser(electronSrv.URL, hostToken, "electron"); err != nil {
		t.Fatalf("SetHostBrowser: %v", err)
	}
	svc.mu.Lock()
	startedProxy := svc.hostProxy
	svc.mu.Unlock()
	if _, revoked := startedProxy.AccountRevoked(acctA); !revoked {
		t.Fatal("expected lazily started HostBrowserProxy to inherit pre-start account quarantine")
	}
	svc.ClearAccountProxyEgressRevoke(acctA)
	if _, revoked := startedProxy.AccountRevoked(acctA); revoked {
		t.Fatal("expected ClearAccountProxyEgressRevoke to clear quarantine on HostBrowserProxy")
	}
}
