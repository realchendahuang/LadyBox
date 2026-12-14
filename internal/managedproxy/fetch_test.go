package managedproxy

import (
	"context"
	"errors"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"reflect"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/miekg/dns"
	"go.yaml.in/yaml/v3"
)

func writeDNSAnswer(t *testing.T, w http.ResponseWriter, r *http.Request, mutate func(*dns.Msg)) {
	t.Helper()
	if r.Method != "POST" || r.Header.Get("Content-Type") != "application/dns-message" || r.Header.Get("Accept") != "application/dns-message" {
		t.Error("bootstrap changed its encrypted DNS request contract")
	}
	wire, _ := io.ReadAll(r.Body)
	var q dns.Msg
	if err := q.Unpack(wire); err != nil || len(q.Question) != 1 || q.Question[0].Qtype != dns.TypeA {
		t.Error("invalid bootstrap question", err)
		w.WriteHeader(400)
		return
	}
	answer := new(dns.Msg)
	answer.SetReply(&q)
	answer.Answer = []dns.RR{&dns.A{Hdr: dns.RR_Header{Name: q.Question[0].Name, Rrtype: dns.TypeA, Class: dns.ClassINET, Ttl: 60}, A: net.ParseIP("8.8.8.8").To4()}}
	if mutate != nil {
		mutate(answer)
	}
	wire, err := answer.Pack()
	if err != nil {
		t.Error(err)
	}
	w.Header().Set("Content-Type", "application/dns-message")
	_, _ = w.Write(wire)
}

func TestInfrastructureDNSDoesNotWaitForBlockedResolver(t *testing.T) {
	started, canceled := make(chan struct{}), make(chan struct{})
	release := make(chan struct{})
	server := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/blocked" {
			_, _ = io.Copy(io.Discard, r.Body)
			close(started)
			select {
			case <-r.Context().Done():
				close(canceled)
			case <-release:
			}
			return
		}
		select {
		case <-started:
		case <-r.Context().Done():
			return
		}
		writeDNSAnswer(t, w, r, nil)
	}))
	defer server.Close()
	defer close(release)
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	ip, err := resolveInfrastructureWith(ctx, "example.com", server.Client(), []string{server.URL + "/blocked", server.URL + "/working"})
	if err != nil || ip.String() != "8.8.8.8" {
		t.Fatal("reachable resolver could not bypass blocked one", ip, err)
	}
	select {
	case <-canceled:
	case <-ctx.Done():
		t.Fatal("unused DNS query was not canceled")
	}
}

func TestInfrastructureDNSRejectsInvalidAnswersAndTriesOtherResolver(t *testing.T) {
	for _, tc := range []struct {
		name   string
		mutate func(*dns.Msg)
	}{
		{"wrong ID", func(m *dns.Msg) { m.Id++ }},
		{"not a reply", func(m *dns.Msg) { m.Response = false }},
		{"NXDOMAIN", func(m *dns.Msg) { m.Rcode = dns.RcodeNameError }},
		{"truncated", func(m *dns.Msg) { m.Truncated = true }},
		{"wrong question", func(m *dns.Msg) { m.Question[0].Name = "other.example." }},
		{"private IP", func(m *dns.Msg) { m.Answer[0].(*dns.A).A = net.ParseIP("127.0.0.1").To4() }},
		{"no answer", func(m *dns.Msg) { m.Answer = nil }},
	} {
		t.Run(tc.name, func(t *testing.T) {
			server := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				mutate := tc.mutate
				if r.URL.Path == "/working" {
					mutate = nil
				}
				writeDNSAnswer(t, w, r, mutate)
			}))
			defer server.Close()
			ctx := context.Background()
			if _, err := resolveInfrastructureWith(ctx, "example.com", server.Client(), []string{server.URL + "/invalid"}); err == nil {
				t.Fatal("invalid DNS response was accepted")
			}
			ip, err := resolveInfrastructureWith(ctx, "example.com", server.Client(), []string{server.URL + "/invalid", server.URL + "/working"})
			if err != nil || ip.String() != "8.8.8.8" {
				t.Fatal("valid DNS alternative failed", ip, err)
			}
		})
	}
}

func TestInfrastructureDNSAllUnavailableAndCancellation(t *testing.T) {
	server := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(503)
	}))
	defer server.Close()
	servers := []string{server.URL + "/one", server.URL + "/two"}
	if ip, err := resolveInfrastructureWith(context.Background(), "example.com", server.Client(), servers); err == nil || ip.IsValid() || !strings.Contains(err.Error(), "未使用系统 DNS 回退") {
		t.Fatal("all failed resolvers must fail closed", ip, err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	if _, err := resolveInfrastructureWith(ctx, "example.com", server.Client(), servers); !errors.Is(err, context.Canceled) {
		t.Fatal("cancellation was not preserved", err)
	}
}

func TestRuntimeUsesRedundantBootstrapWithoutChangingBusinessDNS(t *testing.T) {
	s, _ := Load(t.TempDir())
	if err := s.Import("test", "", []byte(testNodes), "source", 0, ""); err != nil {
		t.Fatal(err)
	}
	s.Selected = s.Sources[0].Nodes[0].ID
	wire, err := s.Runtime(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	var config struct {
		DNS struct {
			Default        []string `yaml:"default-nameserver"`
			Proxy          []string `yaml:"proxy-server-nameserver"`
			Names          []string `yaml:"nameserver"`
			Fallback       []string `yaml:"fallback"`
			FallbackFilter struct {
				GeoIP *bool `yaml:"geoip"`
			} `yaml:"fallback-filter"`
		} `yaml:"dns"`
		Rules []string `yaml:"rules"`
	}
	if err := yaml.Unmarshal(wire, &config); err != nil {
		t.Fatal(err)
	}
	wantDefault := BootstrapDNSURLs()
	wantProxy := append(append([]string(nil), BootstrapDNSURLs()...), FallbackBootstrapDNSURLs()...)
	if len(wantDefault) != 2 || !reflect.DeepEqual(config.DNS.Default, wantDefault) {
		t.Fatal("default-nameserver did not stay on primary international DNS services", config.DNS)
	}
	if !reflect.DeepEqual(config.DNS.Proxy, wantProxy) {
		t.Fatal("proxy-server-nameserver did not include primary + encrypted fallback DoH services", config.DNS)
	}
	for _, ep := range append(append([]string(nil), config.DNS.Names...), config.DNS.Fallback...) {
		if strings.Contains(ep, "223.5.5.5") || strings.Contains(ep, "1.12.12.12") {
			t.Fatalf("business DNS must never use mainland DoH endpoints: %v", config.DNS)
		}
	}
	if !reflect.DeepEqual(config.DNS.Names, []string{"https://1.1.1.1/dns-query#" + Group}) ||
		!reflect.DeepEqual(config.DNS.Fallback, []string{"https://8.8.8.8/dns-query#" + Group}) ||
		config.DNS.FallbackFilter.GeoIP == nil || *config.DNS.FallbackFilter.GeoIP ||
		!reflect.DeepEqual(config.Rules, runtimeRulesFor(nil)) {
		t.Fatal("bootstrap fallback changed business routing", config)
	}
}

func TestInfrastructureDNSLiveIntegration(t *testing.T) {
	if os.Getenv("CAGE_TEST_BOOTSTRAP") != "1" {
		t.Skip("explicit host-network DNS test required")
	}
	tr := &http.Transport{Proxy: nil}
	defer tr.CloseIdleConnections()
	client := &http.Client{Transport: tr, Timeout: 8 * time.Second, CheckRedirect: func(*http.Request, []*http.Request) error { return errors.New("redirect refused") }}
	ip, err := resolveInfrastructureWith(context.Background(), "example.com", client, BootstrapDNSURLs())
	if err != nil || !publicIP(ip) {
		t.Fatal("redundant encrypted DNS lookup failed", err)
	}
	// Inspect each service separately as a diagnostic. One may be unreachable
	// on this network; successful combined resolution is the required result.
	for _, endpoint := range BootstrapDNSURLs() {
		t.Run(endpoint, func(t *testing.T) {
			ip, err := resolveInfrastructureWith(context.Background(), "example.com", client, []string{endpoint})
			if err != nil || !publicIP(ip) {
				t.Log("DNS endpoint unavailable on this network", err)
				return
			}
			t.Log("DNS endpoint returned a usable public IPv4")
		})
	}
}

func TestHostSubscriptionUsesChosenProxyAndPinnedPublicIP(t *testing.T) {
	resolver := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { writeDNSAnswer(t, w, r, nil) }))
	defer resolver.Close()
	origin := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Host != "example.com" || r.TLS.ServerName != "example.com" {
			t.Error("subscription authority or TLS name changed")
		}
		io.WriteString(w, "proxies: []")
	}))
	defer origin.Close()
	for _, encrypted := range []bool{false, true} {
		var dnsCalls, sourceCalls atomic.Int32
		proxy := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.Method != "CONNECT" {
				http.Error(w, "unexpected proxy method", 400)
				return
			}
			var upstream string
			switch r.Host {
			case resolver.Listener.Addr().String():
				upstream = r.Host
				dnsCalls.Add(1)
			case "8.8.8.8:443":
				upstream = origin.Listener.Addr().String()
				sourceCalls.Add(1)
			default:
				t.Errorf("unvalidated proxy destination %s", r.Host)
				http.Error(w, "bad target", 400)
				return
			}
			conn, err := net.Dial("tcp", upstream)
			if err != nil {
				t.Error(err)
				return
			}
			defer conn.Close()
			downstream, buf, err := w.(http.Hijacker).Hijack()
			if err != nil {
				t.Error(err)
				return
			}
			defer downstream.Close()
			buf.WriteString("HTTP/1.1 200 Connection Established\r\n\r\n")
			buf.Flush()
			go io.Copy(conn, buf)
			io.Copy(downstream, conn)
		}))
		if encrypted {
			proxy.StartTLS()
		} else {
			proxy.Start()
		}
		defer proxy.Close()
		addr, _ := url.Parse(proxy.URL)
		host := origin.Client().Transport.(*http.Transport).Clone()
		host.ForceAttemptHTTP2 = true
		host.Proxy = http.ProxyURL(addr)
		client := &http.Client{Transport: subscriptionHostTransport{host: host, resolvers: []string{resolver.URL}, fallbacks: []string{resolver.URL + "/unused-fallback"}}}
		data, _, err := Fetch(t.Context(), client, "https://example.com/test-token")
		if err != nil || string(data) != "proxies: []" || dnsCalls.Load() != 1 || sourceCalls.Load() != 1 {
			t.Fatalf("encrypted=%v data=%q err=%v dns=%d source=%d", encrypted, data, err, dnsCalls.Load(), sourceCalls.Load())
		}
		if _, _, err = Fetch(t.Context(), client, "https://127.0.0.1/private"); err == nil {
			t.Fatal("private destination accepted")
		}
	}
}

func TestInfrastructureDNSTieredFallbackAndProxyNoMainland(t *testing.T) {
	// 1. Primary succeeds -> fallback is never contacted.
	t.Run("primary_succeeds_without_touching_fallback", func(t *testing.T) {
		var fallbackCalls atomic.Int32
		srv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.URL.Path == "/fallback" {
				fallbackCalls.Add(1)
			}
			writeDNSAnswer(t, w, r, nil)
		}))
		defer srv.Close()
		ip, err := resolveInfrastructureTiered(context.Background(), "example.com", srv.Client(), []string{srv.URL + "/primary"}, []string{srv.URL + "/fallback"}, time.Second)
		if err != nil || ip.String() != "8.8.8.8" {
			t.Fatalf("unexpected result: ip=%v err=%v", ip, err)
		}
		if fallbackCalls.Load() != 0 {
			t.Fatalf("fallback resolver must not be queried when primary succeeds, got %d calls", fallbackCalls.Load())
		}
	})

	// 2. Primary fails immediately -> fallback triggers immediately without waiting for stagger delay.
	t.Run("primary_error_triggers_immediate_fallback", func(t *testing.T) {
		srv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.URL.Path == "/primary" {
				w.WriteHeader(503)
				return
			}
			writeDNSAnswer(t, w, r, nil)
		}))
		defer srv.Close()
		started := time.Now()
		ip, err := resolveInfrastructureTiered(context.Background(), "example.com", srv.Client(), []string{srv.URL + "/primary"}, []string{srv.URL + "/fallback"}, 3*time.Second)
		if err != nil || ip.String() != "8.8.8.8" {
			t.Fatalf("fallback did not recover after primary failure: ip=%v err=%v", ip, err)
		}
		if elapsed := time.Since(started); elapsed > time.Second {
			t.Fatalf("fallback waited %v instead of firing immediately after primary errors", elapsed)
		}
	})

	// 3. Primary stalls past stagger window -> fallback activates and cancels stalled primary.
	t.Run("primary_stall_triggers_staggered_fallback", func(t *testing.T) {
		stalledCanceled := make(chan struct{})
		release := make(chan struct{})
		defer close(release)
		srv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.URL.Path == "/primary" {
				_, _ = io.Copy(io.Discard, r.Body)
				select {
				case <-r.Context().Done():
					close(stalledCanceled)
				case <-release:
				}
				return
			}
			writeDNSAnswer(t, w, r, nil)
		}))
		defer srv.Close()
		ip, err := resolveInfrastructureTiered(context.Background(), "example.com", srv.Client(), []string{srv.URL + "/primary"}, []string{srv.URL + "/fallback"}, 40*time.Millisecond)
		if err != nil || ip.String() != "8.8.8.8" {
			t.Fatalf("staggered fallback failed: ip=%v err=%v", ip, err)
		}
		select {
		case <-stalledCanceled:
		case <-time.After(time.Second):
			t.Fatal("stalled primary query was not canceled after fallback succeeded")
		}
	})

	// 4. Proxied host subscription fetch (route != nil) never falls back to mainland DoH.
	t.Run("proxied_fetch_forbids_fallback_doh", func(t *testing.T) {
		var fallbackCalls atomic.Int32
		primaryFail := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.WriteHeader(503)
		}))
		defer primaryFail.Close()
		fallbackSrv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			fallbackCalls.Add(1)
			writeDNSAnswer(t, w, r, nil)
		}))
		defer fallbackSrv.Close()
		proxy := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			target, err := net.DialTimeout("tcp", r.Host, time.Second)
			if err != nil {
				http.Error(w, "bad", 502)
				return
			}
			defer target.Close()
			down, buf, err := w.(http.Hijacker).Hijack()
			if err != nil {
				return
			}
			defer down.Close()
			_, _ = buf.WriteString("HTTP/1.1 200 Connection Established\r\n\r\n")
			_ = buf.Flush()
			go io.Copy(target, buf)
			_, _ = io.Copy(down, target)
		}))
		defer proxy.Close()

		proxyURL, _ := url.Parse(proxy.URL)
		baseTr := primaryFail.Client().Transport.(*http.Transport).Clone()
		baseTr.Proxy = http.ProxyURL(proxyURL)
		client := &http.Client{Transport: subscriptionHostTransport{
			host:      baseTr,
			resolvers: []string{primaryFail.URL},
			fallbacks: []string{fallbackSrv.URL},
		}}
		if _, _, err := Fetch(context.Background(), client, "https://example.com/sub"); err == nil {
			t.Fatal("expected proxied fetch to fail when primary DoH fails")
		}
		if fallbackCalls.Load() != 0 {
			t.Fatalf("proxied subscription fetch must never contact fallback DoH, got %d calls", fallbackCalls.Load())
		}
	})
}

func TestFetchRejectsHTMLResponseWithClearError(t *testing.T) {
	cases := []struct {
		name        string
		contentType string
		body        string
	}{
		{"html content-type", "text/html; charset=utf-8", "Just a moment..."},
		{"doctype body with text/plain", "text/plain; charset=utf-8", "  <!DOCTYPE html><html><body>Cloudflare</body></html>"},
		{"bom html tag", "application/octet-stream", "\xef\xbb\xbf<html lang=\"en\"><body>Login required</body></html>"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			srv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				w.Header().Set("Content-Type", tc.contentType)
				_, _ = io.WriteString(w, tc.body)
			}))
			defer srv.Close()
			_, _, err := Fetch(context.Background(), srv.Client(), srv.URL+"/sub")
			if err == nil || !strings.Contains(err.Error(), "HTML") {
				t.Fatalf("expected clear HTML rejection error, got: %v", err)
			}
		})
	}
}
