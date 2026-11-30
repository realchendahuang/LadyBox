package managedproxy

import (
	"bytes"
	"context"
	"crypto/tls"
	"errors"
	"io"
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"strconv"
	"strings"
	"time"

	"github.com/miekg/dns"
	"github.com/sylvinus/agent-vm/internal/hostproxy"
)

// BootstrapClient serves only explicitly host-routed subscription requests.
func BootstrapClient() *http.Client {
	return &http.Client{Transport: subscriptionHostTransport{
		host:      hostproxy.NewTransport(),
		resolvers: BootstrapDNSURLs(),
		fallbacks: FallbackBootstrapDNSURLs(),
	}, Timeout: 30 * time.Second, CheckRedirect: func(r *http.Request, via []*http.Request) error {
		if len(via) >= 3 || r.URL.Scheme != "https" || r.URL.User != nil {
			return errors.New("订阅重定向被拒绝")
		}
		return nil
	}}
}

type subscriptionHostTransport struct {
	host      *http.Transport
	resolvers []string
	fallbacks []string
}

func (t subscriptionHostTransport) RoundTrip(req *http.Request) (*http.Response, error) {
	// Resolve routing for the original hostname (including on redirects).
	// Pin both DoH and the subscription transfer to the selected route.
	routing := req.Clone(req.Context())
	routing.URL.Path, routing.URL.RawPath, routing.URL.RawQuery = "", "", ""
	route, err := t.host.Proxy(routing)
	if err != nil {
		return nil, err
	}
	tr := t.host.Clone()
	tr.Proxy = http.ProxyURL(route)
	tr.DisableKeepAlives = true
	host := req.URL.Hostname()
	ip, err := netip.ParseAddr(host)
	if err != nil {
		dnsClient := &http.Client{Transport: tr, CheckRedirect: func(*http.Request, []*http.Request) error { return errors.New("DNS redirect refused") }}
		// When host proxy routing is active, never send subscription domain lookups
		// to mainland DoH fallbacks. Only direct host connections fall back after
		// primary international DoH resolvers fail or exceed the stagger window.
		var fallbacks []string
		if route == nil {
			fallbacks = t.fallbacks
		}
		ip, err = resolveInfrastructureTiered(req.Context(), host, dnsClient, t.resolvers, fallbacks, infrastructureFallbackDelay)
		if err != nil {
			return nil, err
		}
	}
	if !publicIP(ip) {
		return nil, errors.New("订阅服务器必须使用公网地址")
	}

	// CONNECT (or SOCKS) must address the validated IP, while HTTP Host and
	// TLS SNI/certificate checks still use the subscription's original name.
	// DoH requests may still be finishing, so configure a separate transport.
	target := tr.Clone()
	if target.TLSClientConfig == nil {
		target.TLSClientConfig = &tls.Config{}
	}
	if route != nil && route.Scheme == "https" {
		// The outer TLS handshake authenticates the proxy, independently of
		// the inner TLS session established through its CONNECT tunnel.
		outer := target.TLSClientConfig.Clone()
		outer.ServerName, outer.NextProtos = route.Hostname(), []string{"http/1.1"}
		target.DialTLSContext = (&tls.Dialer{Config: outer, NetDialer: &net.Dialer{Timeout: 10 * time.Second}}).DialContext
	}
	target.TLSClientConfig.ServerName = host
	pinned := req.Clone(req.Context())
	pinned.Host = req.URL.Host
	pinned.URL.Host = ip.String()
	if port := req.URL.Port(); port != "" {
		pinned.URL.Host = net.JoinHostPort(ip.String(), port)
	}
	return target.RoundTrip(pinned)
}

func usageSummary(raw string) string {
	parts := []string{}
	for _, field := range strings.Split(raw, ";") {
		kv := strings.SplitN(strings.TrimSpace(field), "=", 2)
		if len(kv) != 2 {
			continue
		}
		if kv[0] != "upload" && kv[0] != "download" && kv[0] != "total" && kv[0] != "expire" {
			continue
		}
		if _, err := strconv.ParseUint(kv[1], 10, 64); err == nil {
			parts = append(parts, kv[0]+"="+kv[1])
		}
	}
	return strings.Join(parts, "; ")
}
func publicIP(ip netip.Addr) bool {
	return ip.Is4() && ip.IsGlobalUnicast() && !ip.IsPrivate() && !ip.IsLoopback() && !ip.IsLinkLocalUnicast() && !netip.MustParsePrefix("100.64.0.0/10").Contains(ip) && !netip.MustParsePrefix("198.18.0.0/15").Contains(ip)
}

const infrastructureFallbackDelay = 1500 * time.Millisecond

// BootstrapDNSURLs returns the primary international numeric DoH resolvers
// shared by host downloads and the core's node resolver.
func BootstrapDNSURLs() []string {
	return []string{
		"https://1.1.1.1/dns-query",
		"https://8.8.8.8/dns-query",
	}
}

// FallbackBootstrapDNSURLs returns China-reachable encrypted DoH resolvers used
// strictly as a second-stage fallback for direct host connections when all
// primary resolvers fail or stall past infrastructureFallbackDelay.
func FallbackBootstrapDNSURLs() []string {
	return []string{
		"https://223.5.5.5/dns-query",
		"https://1.12.12.12/dns-query",
	}
}

func resolveInfrastructureWith(ctx context.Context, host string, client *http.Client, servers []string) (netip.Addr, error) {
	return resolveInfrastructureTiered(ctx, host, client, servers, nil, 0)
}

func resolveInfrastructureTiered(ctx context.Context, host string, client *http.Client, primary, fallback []string, stagger time.Duration) (netip.Addr, error) {
	ctx, cancel := context.WithTimeout(ctx, 8*time.Second)
	defer cancel()
	q := new(dns.Msg)
	q.SetQuestion(dns.Fqdn(host), dns.TypeA)
	wire, err := q.Pack()
	if err != nil {
		return netip.Addr{}, errors.New("代理基础设施域名无效")
	}
	type result struct {
		ip  netip.Addr
		err error
	}
	total := len(primary) + len(fallback)
	if total == 0 {
		return netip.Addr{}, errors.New("代理基础设施 DNS 均不可用或未返回公网 IPv4；请检查主机网络后重试，未使用系统 DNS 回退")
	}
	results := make(chan result, total)
	launch := func(servers []string) {
		for _, srv := range servers {
			server := srv
			go func() {
				ip, err := queryInfrastructureDNS(ctx, client, server, q, wire)
				results <- result{ip, err}
			}()
		}
	}

	// Stage 1: query only the primary international resolvers first so mainland
	// DoH endpoints are never contacted when primary DoH is reachable.
	launch(primary)
	remaining := len(primary)
	fallbackStarted := len(fallback) == 0

	var staggerTimer *time.Timer
	var staggerC <-chan time.Time
	startFallback := func() {
		if fallbackStarted {
			return
		}
		fallbackStarted = true
		if staggerTimer != nil {
			staggerTimer.Stop()
		}
		staggerC = nil
		launch(fallback)
		remaining += len(fallback)
	}
	if !fallbackStarted {
		if len(primary) == 0 || stagger <= 0 {
			startFallback()
		} else {
			staggerTimer = time.NewTimer(stagger)
			defer staggerTimer.Stop()
			staggerC = staggerTimer.C
		}
	}

	for remaining > 0 || !fallbackStarted {
		if remaining == 0 && !fallbackStarted {
			startFallback()
		}
		select {
		case <-ctx.Done():
			return netip.Addr{}, ctx.Err()
		case <-staggerC:
			startFallback()
		case res := <-results:
			remaining--
			if res.err == nil {
				return res.ip, nil
			}
		}
	}
	return netip.Addr{}, errors.New("代理基础设施 DNS 均不可用或未返回公网 IPv4；请检查主机网络后重试，未使用系统 DNS 回退")
}

func queryInfrastructureDNS(ctx context.Context, client *http.Client, server string, q *dns.Msg, wire []byte) (netip.Addr, error) {
	req, err := http.NewRequestWithContext(ctx, "POST", server, bytes.NewReader(wire))
	if err != nil {
		return netip.Addr{}, err
	}
	req.Header.Set("Content-Type", "application/dns-message")
	req.Header.Set("Accept", "application/dns-message")
	resp, err := client.Do(req)
	if err != nil {
		return netip.Addr{}, errors.New("代理基础设施域名解析失败")
	}
	defer resp.Body.Close()
	wire, err = io.ReadAll(io.LimitReader(resp.Body, 65536))
	var answer dns.Msg
	if err != nil || resp.StatusCode != 200 || answer.Unpack(wire) != nil || answer.Id != q.Id ||
		!answer.Response || answer.Truncated || answer.Rcode != dns.RcodeSuccess || len(answer.Question) != 1 ||
		!strings.EqualFold(answer.Question[0].Name, q.Question[0].Name) || answer.Question[0].Qtype != dns.TypeA || answer.Question[0].Qclass != dns.ClassINET {
		return netip.Addr{}, errors.New("代理基础设施 DNS 响应无效")
	}
	for _, rr := range answer.Answer {
		if a, ok := rr.(*dns.A); ok {
			if ip, ok := netip.AddrFromSlice(a.A); ok && publicIP(ip.Unmap()) {
				return ip.Unmap(), nil
			}
		}
	}
	return netip.Addr{}, errors.New("代理基础设施域名没有可用公网 IPv4")
}
func Fetch(ctx context.Context, client *http.Client, rawURL string) ([]byte, string, error) {
	u, err := url.Parse(rawURL)
	if err != nil || u.Scheme != "https" || u.Hostname() == "" || u.User != nil || u.Fragment != "" {
		return nil, "", errors.New("订阅需要完整的 HTTPS 网址，不支持地址内用户名和密码")
	}
	req, err := http.NewRequestWithContext(ctx, "GET", u.String(), nil)
	if err != nil {
		return nil, "", errors.New("订阅网址无效")
	}
	req.Header.Set("User-Agent", "clash.meta/v1.18.9")
	res, err := client.Do(req)
	if err != nil {
		return nil, "", errors.New("订阅下载失败，请检查下载路径和服务地址")
	}
	defer res.Body.Close()
	if res.StatusCode != 200 {
		return nil, "", errors.New("订阅服务器返回 HTTP " + strconv.Itoa(res.StatusCode))
	}
	b, err := io.ReadAll(io.LimitReader(res.Body, MaxImport+1))
	if err != nil || len(b) > MaxImport {
		return nil, "", errors.New("订阅下载中断或超过 8 MiB")
	}
	if looksLikeHTMLResponse(res.Header.Get("Content-Type"), b) {
		return nil, "", errors.New("订阅服务器返回了 HTML 网页而非 Clash/Mihomo 节点配置，可能是订阅已过期、触发 Cloudflare/人机验证或链接不正确；请核对订阅地址")
	}
	usage := "" // Keep only known numeric metadata; never echo arbitrary headers.
	if raw := res.Header.Get("Subscription-Userinfo"); len(raw) < 300 {
		usage = usageSummary(raw)
	}
	return b, usage, nil
}

func looksLikeHTMLResponse(contentType string, body []byte) bool {
	ct := strings.ToLower(contentType)
	if strings.Contains(ct, "text/html") || strings.Contains(ct, "application/xhtml") {
		return true
	}
	trimmed := bytes.TrimPrefix(body, []byte{0xEF, 0xBB, 0xBF})
	trimmed = bytes.TrimSpace(trimmed)
	if len(trimmed) == 0 {
		return false
	}
	prefix := strings.ToLower(string(trimmed[:min(len(trimmed), 64)]))
	return strings.HasPrefix(prefix, "<!doctype html") || strings.HasPrefix(prefix, "<html")
}
