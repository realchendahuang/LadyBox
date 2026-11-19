package cage

import (
	"bufio"
	"context"
	"encoding/base64"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/miekg/dns"
)

func TestExchangeDNSSuppressesIPv6AndSVCBAndBlocksReversePTR(t *testing.T) {
	var dohCalls atomic.Int32
	doh := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		dohCalls.Add(1)
		w.WriteHeader(http.StatusInternalServerError)
	}))
	defer doh.Close()

	cfg := DefaultConfig()
	cfg.DNSURL = doh.URL
	e, err := NewEgress(cfg)
	if err != nil {
		t.Fatal(err)
	}

	for _, qtype := range []uint16{dns.TypeAAAA, dns.TypeHTTPS, dns.TypeSVCB} {
		q := new(dns.Msg).SetQuestion("claude.ai.", qtype)
		reply, err := e.ExchangeDNS(context.Background(), q)
		if err != nil {
			t.Fatalf("qtype %d failed: %v", qtype, err)
		}
		if reply.Rcode != dns.RcodeSuccess || len(reply.Answer) != 0 {
			t.Fatalf("qtype %d was not suppressed cleanly: rcode=%d answers=%v", qtype, reply.Rcode, reply.Answer)
		}
	}

	for _, name := range []string{
		"2.5.168.192.in-addr.arpa.",
		"1.0.0.10.in-addr.arpa.",
		"1.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.8.e.f.ip6.arpa.",
		"router.home.arpa.",
		"gateway.local.",
		"host.internal.",
		"wpad.",
		"workstation.",
	} {
		q := new(dns.Msg).SetQuestion(name, dns.TypePTR)
		reply, err := e.ExchangeDNS(context.Background(), q)
		if err != nil {
			t.Fatalf("reverse/local query %s failed: %v", name, err)
		}
		if reply.Rcode != dns.RcodeNameError || len(reply.Answer) != 0 {
			t.Fatalf("reverse/local query %s was not NXDOMAIN: rcode=%d", name, reply.Rcode)
		}
	}

	if dohCalls.Load() != 0 {
		t.Fatalf("suppressed or private DNS queries reached upstream DoH %d times", dohCalls.Load())
	}
}

func TestGateProxyPreservesDomainAndBlocksDNSRebinding(t *testing.T) {
	doh := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		wire, _ := io.ReadAll(r.Body)
		var q dns.Msg
		if err := q.Unpack(wire); err != nil || len(q.Question) != 1 {
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		ans := new(dns.Msg)
		ans.SetReply(&q)
		name := q.Question[0].Name
		switch strings.ToLower(name) {
		case "api.anthropic.com.":
			ans.Answer = []dns.RR{&dns.A{Hdr: dns.RR_Header{Name: name, Rrtype: dns.TypeA, Class: dns.ClassINET, Ttl: 60}, A: net.ParseIP("160.79.104.10").To4()}}
		case "rebind-loopback.example.":
			ans.Answer = []dns.RR{&dns.A{Hdr: dns.RR_Header{Name: name, Rrtype: dns.TypeA, Class: dns.ClassINET, Ttl: 60}, A: net.ParseIP("127.0.0.1").To4()}}
		case "rebind-mixed.example.":
			ans.Answer = []dns.RR{
				&dns.A{Hdr: dns.RR_Header{Name: name, Rrtype: dns.TypeA, Class: dns.ClassINET, Ttl: 60}, A: net.ParseIP("8.8.8.8").To4()},
				&dns.A{Hdr: dns.RR_Header{Name: name, Rrtype: dns.TypeA, Class: dns.ClassINET, Ttl: 60}, A: net.ParseIP("192.168.1.1").To4()},
			}
		}
		packed, _ := ans.Pack()
		w.Header().Set("Content-Type", "application/dns-message")
		_, _ = w.Write(packed)
	}))
	defer doh.Close()

	var connectedTargets []string
	upstreamProxy := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodConnect {
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		if r.Host == doh.Listener.Addr().String() {
			remote, err := net.Dial("tcp", r.Host)
			if err != nil {
				w.WriteHeader(http.StatusBadGateway)
				return
			}
			defer remote.Close()
			client, buf, err := w.(http.Hijacker).Hijack()
			if err != nil {
				return
			}
			defer client.Close()
			_, _ = buf.WriteString("HTTP/1.1 200 Connection Established\r\n\r\n")
			_ = buf.Flush()
			go func() { _, _ = io.Copy(remote, buf); _ = remote.Close() }()
			_, _ = io.Copy(client, remote)
			return
		}
		connectedTargets = append(connectedTargets, r.Host)
		client, buf, err := w.(http.Hijacker).Hijack()
		if err != nil {
			return
		}
		defer client.Close()
		_, _ = buf.WriteString("HTTP/1.1 200 Connection Established\r\n\r\nok")
		_ = buf.Flush()
	}))
	defer upstreamProxy.Close()

	cfg := DefaultConfig()
	cfg.ProxyURL = upstreamProxy.URL
	cfg.DNSURL = doh.URL
	g, err := NewEgressGate(cfg)
	if err != nil {
		t.Fatal(err)
	}
	defer g.Close("test complete")
	// Trust the local TLS DoH server on the gate's raw client.
	baseTLS := doh.Client().Transport.(*http.Transport).TLSClientConfig.Clone()
	g.raw.client.Transport.(*http.Transport).TLSClientConfig = baseTLS
	fixtureGrant(t, g)

	token := strings.Repeat("b", 64)
	var allowPeer atomic.Bool
	handler, err := GateProxyWithPeerCheck(g, token, func(string) bool { return allowPeer.Load() })
	if err != nil {
		t.Fatal(err)
	}
	broker := httptest.NewServer(handler)
	defer broker.Close()

	doConnect := func(target, authHeader string) int {
		conn, err := net.DialTimeout("tcp", broker.Listener.Addr().String(), 2*time.Second)
		if err != nil {
			t.Fatal(err)
		}
		defer conn.Close()
		_ = conn.SetDeadline(time.Now().Add(3 * time.Second))
		req := fmt.Sprintf("CONNECT %s HTTP/1.1\r\nHost: %s\r\n", target, target)
		if authHeader != "" {
			req += "Proxy-Authorization: " + authHeader + "\r\n"
		}
		req += "\r\n"
		_, _ = io.WriteString(conn, req)
		resp, err := http.ReadResponse(bufio.NewReader(conn), &http.Request{Method: http.MethodConnect})
		if err != nil {
			t.Fatal(err)
		}
		return resp.StatusCode
	}

	// Unverified peer without header -> 407.
	if code := doConnect("api.anthropic.com:443", ""); code != http.StatusProxyAuthRequired {
		t.Fatalf("unverified peer got %d, want 407", code)
	}
	// Verified peer with forged wrong header -> still 407.
	allowPeer.Store(true)
	if code := doConnect("api.anthropic.com:443", "Basic "+base64.StdEncoding.EncodeToString([]byte("proxy:wrong"))); code != http.StatusProxyAuthRequired {
		t.Fatalf("wrong credentials got %d, want 407", code)
	}
	// Verified peer without header -> 200 AND preserves domain name!
	if code := doConnect("api.anthropic.com:443", ""); code != http.StatusOK {
		t.Fatalf("verified peer connect got %d, want 200", code)
	}
	if len(connectedTargets) != 1 || connectedTargets[0] != "api.anthropic.com:443" {
		t.Fatalf("upstream proxy did not receive preserved domain name: %v", connectedTargets)
	}
	// DNS rebinding to loopback or mixed public+private A records -> 403 Forbidden, 0 upstream connects!
	for _, host := range []string{"rebind-loopback.example:443", "rebind-mixed.example:443"} {
		if code := doConnect(host, ""); code != http.StatusForbidden {
			t.Fatalf("rebinding target %s got %d, want 403", host, code)
		}
	}
	if len(connectedTargets) != 1 {
		t.Fatalf("rebinding target reached upstream proxy: %v", connectedTargets)
	}
}

func TestDiagnosticHostMigratedOutOfClashFakeIPRange(t *testing.T) {
	if DiagnosticHost != "192.0.2.254" || strings.HasPrefix(DiagnosticHost, "198.18.") {
		t.Fatalf("DiagnosticHost still in Clash Fake-IP range: %s", DiagnosticHost)
	}
	g := fixtureGate(t)
	if err := g.BeginCheck(); err != nil {
		t.Fatal(err)
	}
	for _, addr := range []string{DiagnosticAddress, legacyDiagnosticAddress} {
		if !g.Allows("tcp", netip.MustParseAddrPort(addr)) {
			t.Fatalf("diagnostic address %s not allowed during GateChecking", addr)
		}
		conn, err := g.DialContext(context.Background(), "tcp", addr)
		if err != nil {
			t.Fatalf("dial %s: %v", addr, err)
		}
		host, _, _ := net.SplitHostPort(addr)
		_, _ = fmt.Fprintf(conn, "GET / HTTP/1.1\r\nHost: %s\r\n\r\n", host)
		resp, err := http.ReadResponse(bufio.NewReader(conn), nil)
		conn.Close()
		if err != nil || resp.StatusCode != http.StatusOK {
			t.Fatalf("diagnostic %s response = %v, %v", addr, resp, err)
		}
	}
	fixtureGrant(t, g)
	for _, addr := range []string{DiagnosticAddress, legacyDiagnosticAddress} {
		if g.Allows("tcp", netip.MustParseAddrPort(addr)) {
			t.Fatalf("diagnostic address %s leaked into GateOpen", addr)
		}
	}
}
