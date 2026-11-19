package cage

import (
	"context"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
)

func TestProbeExitIPDetectsSplitRoutingFraud(t *testing.T) {
	for _, tc := range []struct {
		name        string
		primaryBody string
		claudeCode  int
		claudeBody  string
		cfCode      int
		cfBody      string
		policy      ExitPolicy
		wantIP      string
		wantErr     string
		wantCFCalls int32
	}{
		{
			name:        "consistent-ipv4-exit",
			primaryBody: "8.8.8.8\n",
			claudeCode:  200,
			claudeBody:  "fl=29f50\nh=claude.ai\nip=8.8.8.8\nloc=US\n",
			policy:      ExitPolicy{Mode: "static", IP: "8.8.8.8", CountryCode: "US"},
			wantIP:      "8.8.8.8",
		},
		{
			name:        "airport-ai-split-routing-different-ipv4",
			primaryBody: "8.8.8.8\n",
			claudeCode:  200,
			claudeBody:  "fl=29f50\nh=claude.ai\nip=1.1.1.1\nloc=SG\n",
			cfCode:      200,
			cfBody:      "ip=8.8.8.8\nloc=US\n",
			wantErr:     "二次分流",
			wantCFCalls: 0, // Must fail immediately on primary Claude edge mismatch without masking via fallback!
		},
		{
			name:        "dual-stack-ipv6-leak-to-mainland-china",
			primaryBody: "8.8.8.8\n",
			claudeCode:  200,
			claudeBody:  "h=claude.ai\nip=240e:390:1::1\nloc=CN\n",
			wantErr:     "中国大陆",
			wantCFCalls: 0,
		},
		{
			name:        "dual-stack-ipv6-country-mismatch",
			primaryBody: "8.8.8.8\n",
			claudeCode:  200,
			claudeBody:  "h=claude.ai\nip=2606:4700::1\nloc=HK\n",
			policy:      ExitPolicy{Mode: "dynamic", Scope: "country", CountryCode: "US"},
			wantErr:     "不支持地区",
			wantCFCalls: 0,
		},
		{
			name:        "ipv4-unsupported-region-hk-mo-ru-rejected",
			primaryBody: "8.8.8.8\n",
			claudeCode:  200,
			claudeBody:  "h=claude.ai\nip=8.8.8.8\nloc=HK\n",
			policy:      ExitPolicy{Mode: "dynamic", Scope: "any"},
			wantErr:     "不支持地区",
			wantCFCalls: 0,
		},
		{
			name:        "ipv4-unsupported-region-ru-rejected",
			primaryBody: "8.8.8.8\n",
			claudeCode:  200,
			claudeBody:  "h=claude.ai\nip=8.8.8.8\nloc=RU\n",
			policy:      ExitPolicy{Mode: "dynamic", Scope: "any"},
			wantErr:     "不支持地区",
			wantCFCalls: 0,
		},
		{
			name:        "dynamic-any-rejects-ipv6-exit",
			primaryBody: "8.8.8.8\n",
			claudeCode:  200,
			claudeBody:  "h=claude.ai\nip=2606:4700::1\nloc=US\n",
			policy:      ExitPolicy{Mode: "dynamic", Scope: "any"},
			wantErr:     "IPv6",
			wantCFCalls: 0,
		},
		{
			name:        "fallback-trace-catches-split-routing-when-primary-unavailable",
			primaryBody: "8.8.8.8\n",
			claudeCode:  503,
			claudeBody:  "unavailable",
			cfCode:      200,
			cfBody:      "h=www.cloudflare.com\nip=9.9.9.9\nloc=JP\n",
			wantErr:     "二次分流",
			wantCFCalls: 1,
		},
		{
			name:        "fallback-trace-passes-when-consistent",
			primaryBody: "8.8.8.8\n",
			claudeCode:  503,
			claudeBody:  "unavailable",
			cfCode:      200,
			cfBody:      "h=www.cloudflare.com\nip=8.8.8.8\nloc=US\n",
			wantIP:      "8.8.8.8",
			wantCFCalls: 1,
		},
		{
			name:        "blocked-claude-trace-refuses-cloudflare-fallback",
			primaryBody: "8.8.8.8\n",
			claudeCode:  403,
			claudeBody:  "forbidden",
			cfCode:      200,
			cfBody:      "h=www.cloudflare.com\nip=8.8.8.8\nloc=US\n",
			wantErr:     "HTTP 403",
			wantCFCalls: 0,
		},
		{
			name:        "dual-stack-ipv6-rejected-for-static-policy",
			primaryBody: "8.8.8.8\n",
			claudeCode:  200,
			claudeBody:  "h=claude.ai\nip=2606:4700::1\nloc=US\n",
			policy:      ExitPolicy{Mode: "static", IP: "8.8.8.8", CountryCode: "US"},
			wantErr:     "IPv6",
			wantCFCalls: 0,
		},
		{
			name:        "dual-stack-ipv6-rejected-for-region-policy",
			primaryBody: "8.8.8.8\n",
			claudeCode:  200,
			claudeBody:  "h=claude.ai\nip=2606:4700::1\nloc=US\n",
			policy:      ExitPolicy{Mode: "dynamic", Scope: "region", CountryCode: "US", Region: "US-CA"},
			wantErr:     "IPv6",
			wantCFCalls: 0,
		},
		{
			name:        "dual-stack-ipv6-rejected-for-asn-policy",
			primaryBody: "8.8.8.8\n",
			claudeCode:  200,
			claudeBody:  "h=claude.ai\nip=2606:4700::1\nloc=US\n",
			policy:      ExitPolicy{Mode: "dynamic", Scope: "country", CountryCode: "US", ASN: "13335"},
			wantErr:     "IPv6",
			wantCFCalls: 0,
		},
		{
			name:        "dual-stack-ipv6-rejected-when-loc-unknown",
			primaryBody: "8.8.8.8\n",
			claudeCode:  200,
			claudeBody:  "h=claude.ai\nip=2606:4700::1\nloc=XX\n",
			policy:      ExitPolicy{Mode: "dynamic", Scope: "country", CountryCode: "US"},
			wantErr:     "IPv6",
			wantCFCalls: 0,
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var cfCalls atomic.Int32
			server := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				switch r.URL.Path {
				case "/primary":
					_, _ = io.WriteString(w, tc.primaryBody)
				case "/claude-trace":
					w.WriteHeader(tc.claudeCode)
					_, _ = io.WriteString(w, tc.claudeBody)
				case "/cf-trace":
					cfCalls.Add(1)
					w.WriteHeader(tc.cfCode)
					_, _ = io.WriteString(w, tc.cfBody)
				default:
					w.WriteHeader(404)
				}
			}))
			defer server.Close()

			proxy := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				remote, err := net.Dial("tcp", server.Listener.Addr().String())
				if err != nil {
					w.WriteHeader(502)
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
			}))
			defer proxy.Close()

			cfg := DefaultConfig()
			cfg.ProxyURL = proxy.URL
			e, err := NewEgress(cfg)
			if err != nil {
				t.Fatal(err)
			}
			// Inject test root CA on a dedicated test check via x509 fallback or custom transport test helper:
			// Since probeExitIPWithServices creates its own http.Transport using e.DialContext,
			// test HTTP endpoints directly over the proxy tunnel using server's plain HTTP mirror.
			plainUpstream := httptest.NewServer(server.Config.Handler)
			defer plainUpstream.Close()
			plainProxy := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				remote, err := net.Dial("tcp", plainUpstream.Listener.Addr().String())
				if err != nil {
					w.WriteHeader(502)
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
			}))
			defer plainProxy.Close()

			cfg.ProxyURL = plainProxy.URL
			e, err = NewEgress(cfg)
			if err != nil {
				t.Fatal(err)
			}
			services := []exitProbeService{{"primary", "主检测服务", "https://" + plainUpstream.Listener.Addr().String()}}
			_ = services
			ip, err := probeExitIPWithServices(
				context.Background(),
				e,
				tc.policy,
				[]exitProbeService{{"primary", "主检测服务", plainUpstream.URL + "/primary"}},
				[]exitProbeService{
					{"claude-trace", "目标边缘一致性探针", plainUpstream.URL + "/claude-trace"},
					{"cloudflare-trace", "边缘回退一致性探针", plainUpstream.URL + "/cf-trace"},
				},
			)
			if tc.wantErr != "" {
				if err == nil || ip != "" || !strings.Contains(err.Error(), tc.wantErr) {
					t.Fatalf("got (%q, %v), want error containing %q", ip, err, tc.wantErr)
				}
			} else if err != nil || ip != tc.wantIP {
				t.Fatalf("got (%q, %v), want (%q, nil)", ip, err, tc.wantIP)
			}
			if cfCalls.Load() != tc.wantCFCalls {
				t.Fatalf("fallback trace calls = %d, want %d", cfCalls.Load(), tc.wantCFCalls)
			}
		})
	}
}

func TestProbeExitIPDetectsRotatingProxyPoolOnConsecutiveQueries(t *testing.T) {
	var hits atomic.Int32
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/primary":
			if hits.Add(1) == 1 {
				_, _ = io.WriteString(w, "8.8.8.8\n")
			} else {
				_, _ = io.WriteString(w, "1.1.1.1\n")
			}
		case "/claude-trace":
			_, _ = io.WriteString(w, "h=claude.ai\nip=8.8.8.8\nloc=US\n")
		default:
			w.WriteHeader(404)
		}
	}))
	defer upstream.Close()
	proxy := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		remote, err := net.Dial("tcp", upstream.Listener.Addr().String())
		if err != nil {
			w.WriteHeader(502)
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
	}))
	defer proxy.Close()
	cfg := DefaultConfig()
	cfg.ProxyURL = proxy.URL
	e, err := NewEgress(cfg)
	if err != nil {
		t.Fatal(err)
	}
	ip, err := probeExitIPWithServices(
		context.Background(),
		e,
		ExitPolicy{Mode: "dynamic", Scope: "country", CountryCode: "US"},
		[]exitProbeService{{"primary", "主检测服务", upstream.URL + "/primary"}},
		[]exitProbeService{{"claude-trace", "目标边缘一致性探针", upstream.URL + "/claude-trace"}},
	)
	if err == nil || ip != "" || !strings.Contains(err.Error(), "轮换") {
		t.Fatalf("expected rotating pool detection error, got (%q, %v)", ip, err)
	}
}
