package cage

import (
	"bufio"
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"io"
	"math/big"
	"net"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/miekg/dns"
)

func TestEgressSNISniffPreservesSharedAnycastDomainsWithoutFakeIP(t *testing.T) {
	doh := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		b, _ := io.ReadAll(r.Body)
		q := new(dns.Msg)
		if q.Unpack(b) != nil || len(q.Question) != 1 {
			w.WriteHeader(400)
			return
		}
		ans := new(dns.Msg)
		ans.SetReply(q)
		name := q.Question[0].Name
		switch name {
		case "claude.ai.", "api.anthropic.com.":
			// Both domains resolve to the exact same Cloudflare Anycast IP.
			ans.Answer = []dns.RR{&dns.A{
				Hdr: dns.RR_Header{Name: name, Rrtype: dns.TypeA, Class: dns.ClassINET, Ttl: 120},
				A:   net.ParseIP("104.18.1.2").To4(),
			}}
		case "rebind.example.":
			ans.Answer = []dns.RR{
				&dns.A{Hdr: dns.RR_Header{Name: name, Rrtype: dns.TypeA, Class: dns.ClassINET, Ttl: 60}, A: net.ParseIP("104.18.1.2").To4()},
				&dns.A{Hdr: dns.RR_Header{Name: name, Rrtype: dns.TypeA, Class: dns.ClassINET, Ttl: 60}, A: net.ParseIP("127.0.0.1").To4()},
			}
		}
		wire, _ := ans.Pack()
		w.Header().Set("Content-Type", "application/dns-message")
		_, _ = w.Write(wire)
	}))
	defer doh.Close()

	// Real upstream TLS server terminating TLS for both claude.ai and api.anthropic.com
	// so we verify the peeked ClientHello bytes arrive completely unmodified.
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	tmpl := &x509.Certificate{
		SerialNumber:          big.NewInt(1),
		DNSNames:              []string{"claude.ai", "api.anthropic.com"},
		NotBefore:             time.Now().Add(-time.Hour),
		NotAfter:              time.Now().Add(time.Hour),
		IsCA:                  true,
		BasicConstraintsValid: true,
		KeyUsage:              x509.KeyUsageCertSign | x509.KeyUsageDigitalSignature,
		ExtKeyUsage:           []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth},
	}
	certDER, err := x509.CreateCertificate(rand.Reader, tmpl, tmpl, &key.PublicKey, key)
	if err != nil {
		t.Fatal(err)
	}
	roots := x509.NewCertPool()
	parsedCert, _ := x509.ParseCertificate(certDER)
	roots.AddCert(parsedCert)

	originTLS := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = io.WriteString(w, "tls:"+r.TLS.ServerName+":"+r.Host)
	}))
	originTLS.TLS = &tls.Config{
		Certificates: []tls.Certificate{{Certificate: [][]byte{certDER}, PrivateKey: key}},
	}
	originTLS.StartTLS()
	defer originTLS.Close()

	originHTTP := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = io.WriteString(w, "http:"+r.Host)
	}))
	defer originHTTP.Close()

	var mu sync.Mutex
	var observedHosts []string
	proxySrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodConnect {
			w.WriteHeader(405)
			return
		}
		dohHost := strings.TrimPrefix(doh.URL, "https://")
		var upstreamAddr string
		if r.Host == dohHost {
			upstreamAddr = dohHost
		} else {
			mu.Lock()
			observedHosts = append(observedHosts, r.Host)
			mu.Unlock()
			if strings.HasSuffix(r.Host, ":80") {
				upstreamAddr = originHTTP.Listener.Addr().String()
			} else {
				upstreamAddr = originTLS.Listener.Addr().String()
			}
		}
		target, err := net.DialTimeout("tcp", upstreamAddr, 2*time.Second)
		if err != nil {
			w.WriteHeader(502)
			return
		}
		client, rw, err := w.(http.Hijacker).Hijack()
		if err != nil {
			target.Close()
			return
		}
		_, _ = rw.WriteString("HTTP/1.1 200 Connection Established\r\n\r\n")
		_ = rw.Flush()
		go func() { defer client.Close(); defer target.Close(); _, _ = io.Copy(target, rw) }()
		go func() { defer client.Close(); defer target.Close(); _, _ = io.Copy(client, target) }()
	}))
	defer proxySrv.Close()

	cfg := DefaultConfig()
	cfg.ProxyURL = proxySrv.URL
	cfg.DNSURL = doh.URL
	e, err := NewEgress(cfg)
	if err != nil {
		t.Fatal(err)
	}
	e.client.Transport.(*http.Transport).TLSClientConfig = &tls.Config{RootCAs: doh.Client().Transport.(*http.Transport).TLSClientConfig.RootCAs}

	// 198.18.0.0/15 Fake-IP range must stay strictly denied by netguard.
	if e.Allows("tcp", netip.MustParseAddrPort("198.18.1.99:443")) {
		t.Fatal("198.18.0.0/15 fake IP range must remain blocked")
	}

	resolveA := func(domain string) netip.Addr {
		t.Helper()
		reply, err := e.ExchangeDNS(context.Background(), new(dns.Msg).SetQuestion(domain, dns.TypeA))
		if err != nil || len(reply.Answer) == 0 {
			t.Fatalf("resolve %s failed: %v %v", domain, reply, err)
		}
		a, ok := reply.Answer[len(reply.Answer)-1].(*dns.A)
		if !ok {
			t.Fatalf("expected A record for %s, got %T", domain, reply.Answer[len(reply.Answer)-1])
		}
		ip, _ := netip.AddrFromSlice(a.A.To4())
		return ip
	}

	claudeIP := resolveA("claude.ai.")
	apiIP := resolveA("api.anthropic.com.")
	wantRealIP := netip.MustParseAddr("104.18.1.2")
	if claudeIP != wantRealIP || apiIP != wantRealIP {
		t.Fatalf("guest DNS must return real public Anycast IPs without Fake-IP rewriting: got %s and %s, want %s", claudeIP, apiIP, wantRealIP)
	}
	if !e.Allows("tcp", netip.AddrPortFrom(claudeIP, 443)) {
		t.Fatalf("real public IP must be allowed for TCP: %s", claudeIP)
	}
	if e.Allows("udp", netip.AddrPortFrom(claudeIP, 443)) {
		t.Fatal("UDP must remain blocked")
	}

	// Both TLS connections dial the SAME IP (104.18.1.2) on different or identical ports,
	// and SNI peeking restores the exact domain name at the upstream proxy without corrupting TLS.
	dialTLSAndFetch := func(rawTarget, serverName string, fragment bool) string {
		t.Helper()
		rawConn, err := e.DialContext(context.Background(), "tcp", rawTarget)
		if err != nil {
			t.Fatalf("dial %s failed: %v", rawTarget, err)
		}
		conn := rawConn
		if fragment {
			conn = &fragmentingWriteConn{Conn: rawConn, splitAt: 9}
		}
		tlsConn := tls.Client(conn, &tls.Config{ServerName: serverName, RootCAs: roots})
		defer tlsConn.Close()
		req, _ := http.NewRequest(http.MethodGet, "https://"+serverName+"/", nil)
		if err := req.Write(tlsConn); err != nil {
			t.Fatalf("write HTTPS request for %s: %v", serverName, err)
		}
		resp, err := http.ReadResponse(bufio.NewReader(tlsConn), req)
		if err != nil {
			t.Fatalf("read HTTPS response for %s: %v", serverName, err)
		}
		defer resp.Body.Close()
		body, _ := io.ReadAll(resp.Body)
		return string(body)
	}

	if got := dialTLSAndFetch("104.18.1.2:443", "claude.ai", false); got != "tls:claude.ai:claude.ai" {
		t.Fatalf("unexpected claude.ai response: %q", got)
	}
	if got := dialTLSAndFetch("104.18.1.2:9443", "api.anthropic.com", true); got != "tls:api.anthropic.com:api.anthropic.com" {
		t.Fatalf("unexpected fragmented api.anthropic.com response: %q", got)
	}

	// Plain HTTP Host header over the ambiguous IP also restores exact domain:port.
	httpConn, err := e.DialContext(context.Background(), "tcp", "104.18.1.2:80")
	if err != nil {
		t.Fatalf("dial HTTP failed: %v", err)
	}
	defer httpConn.Close()
	_, _ = io.WriteString(httpConn, "GET / HTTP/1.1\r\nHost: claude.ai\r\nConnection: close\r\n\r\n")
	httpResp, err := http.ReadResponse(bufio.NewReader(httpConn), nil)
	if err != nil {
		t.Fatalf("read HTTP response: %v", err)
	}
	httpBody, _ := io.ReadAll(httpResp.Body)
	_ = httpResp.Body.Close()
	if string(httpBody) != "http:claude.ai" {
		t.Fatalf("unexpected HTTP body: %q", string(httpBody))
	}

	mu.Lock()
	gotHosts := append([]string(nil), observedHosts...)
	mu.Unlock()
	wantHosts := []string{"claude.ai:443", "api.anthropic.com:9443", "claude.ai:80"}
	if len(gotHosts) != len(wantHosts) {
		t.Fatalf("observed proxy hosts = %v, want %v", gotHosts, wantHosts)
	}
	for i := range wantHosts {
		if gotHosts[i] != wantHosts[i] {
			t.Fatalf("observed proxy hosts[%d] = %q, want %q", i, gotHosts[i], wantHosts[i])
		}
	}

	// DNS rebinding responses containing loopback/private IPs remain blocked by netguard.
	if _, err := e.ExchangeDNS(context.Background(), new(dns.Msg).SetQuestion("rebind.example.", dns.TypeA)); err != nil {
		t.Fatal(err)
	}
	if e.Allows("tcp", netip.MustParseAddrPort("127.0.0.1:443")) {
		t.Fatal("DNS rebinding loopback address must remain blocked")
	}
}

type fragmentingWriteConn struct {
	net.Conn
	splitAt int
	once    sync.Once
}

func (f *fragmentingWriteConn) Write(p []byte) (int, error) {
	var split bool
	f.once.Do(func() { split = true })
	if split && len(p) > f.splitAt {
		n1, err := f.Conn.Write(p[:f.splitAt])
		if err != nil {
			return n1, err
		}
		n2, err := f.Conn.Write(p[f.splitAt:])
		return n1 + n2, err
	}
	return f.Conn.Write(p)
}
