package cage

import (
	"bufio"
	"bytes"
	"context"
	_ "embed"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"strings"
	"sync"
	"time"

	"github.com/miekg/dns"
	utls "github.com/refraction-networking/utls"
	"github.com/sylvinus/agent-vm/internal/diagnostics"
	"github.com/sylvinus/agent-vm/internal/exitpolicy"
	"github.com/sylvinus/agent-vm/internal/usererror"
	"golang.org/x/net/http2"
)

//go:embed browser-check.html
var browserCheckPage []byte

type exitProbeService struct {
	id, name, endpoint string
}

var (
	defaultExitProbeServices = []exitProbeService{
		{"icanhazip", "主检测服务", "https://ipv4.icanhazip.com/"},
		{"ipify", "备用检测服务", "https://api.ipify.org/"},
	}
	defaultExitTraceServices = []exitProbeService{
		// Use neutral Cloudflare edge endpoints for automated Go background probes
		// so non-browser TLS/H2 fingerprints never hammer claude.ai directly.
		{"cloudflare-trace", "边缘一致性探针", "https://www.cloudflare.com/cdn-cgi/trace"},
		{"cf-dns-trace", "备用边缘一致性探针", "https://one.one.one.one/cdn-cgi/trace"},
	}
)

type errSplitRouting struct {
	msg string
}

func (e errSplitRouting) Error() string { return e.msg }

type errTraceBlocked struct {
	status int
}

func (e errTraceBlocked) Error() string {
	return fmt.Sprintf("目标边缘一致性探针返回 HTTP %d（可能触发 WAF/风控拦截），拒绝回退；外网保持关闭", e.status)
}

// IsHardExitProbeFailure reports whether err indicates an explicit anti-ban
// violation (split-routing, per-connection rotating pool, unsupported edge
// region, IPv6 leak, or WAF/bot block) that must revoke outbound access immediately.
func IsHardExitProbeFailure(err error) bool {
	if err == nil {
		return false
	}
	var split errSplitRouting
	var blocked errTraceBlocked
	return errors.As(err, &split) || errors.As(err, &blocked)
}

// ProbeExitIP sends a fixed request through the configured proxy. It does not
// include user headers, credentials, a report or arbitrary guest data.
func ProbeExitIP(ctx context.Context, cfg Config) (string, error) {
	ip, _, err := ProbeExitIPWithLoc(ctx, cfg)
	return ip, err
}

// ProbeExitIPWithLoc behaves like ProbeExitIP and also returns the verified
// 2-letter edge country code observed on the trace endpoint when available.
func ProbeExitIPWithLoc(ctx context.Context, cfg Config) (string, string, error) {
	e, err := NewEgress(cfg)
	if err != nil {
		return "", "", err
	}
	return probeExitWithTrace(ctx, e, cfg.ExitPolicy, defaultExitProbeServices, defaultExitTraceServices)
}

// ProbeExitIPWithoutTrace queries only neutral IPv4 echo services without
// hitting claude.ai/cdn-cgi/trace on every 30-second lease renewal tick.
// Callers must run full ProbeExitIP on initial grant, configuration change,
// IP change, or periodic edge re-verification.
func ProbeExitIPWithoutTrace(ctx context.Context, cfg Config) (string, error) {
	e, err := NewEgress(cfg)
	if err != nil {
		return "", err
	}
	return probeExitIPWithServices(ctx, e, cfg.ExitPolicy, defaultExitProbeServices, nil)
}

func probeExitIPWithServices(ctx context.Context, e *Egress, policy ExitPolicy, services, traceServices []exitProbeService) (string, error) {
	ip, _, err := probeExitWithTrace(ctx, e, policy, services, traceServices)
	return ip, err
}

func probeExitWithTrace(ctx context.Context, e *Egress, policy ExitPolicy, services, traceServices []exitProbeService) (string, string, error) {
	transport := newExitProbeTransport(e)
	defer transport.CloseIdleConnections()
	client := &http.Client{Transport: transport, Timeout: 5 * time.Second, CheckRedirect: func(*http.Request, []*http.Request) error { return errors.New("probe redirect refused") }}
	// The proxy resolves this name remotely. An IPv4-only service measures the
	// same address family as the guest policy even when the proxy is dual-stack.
	allTimedOut := true
	var failures []string
	var primaryIP string
	var primaryService exitProbeService
	for _, service := range services {
		started := time.Now()
		ip, err := queryExitIP(ctx, client, service.endpoint)
		if err == nil {
			primaryIP = ip
			primaryService = service
			break
		}
		// Fixed service IDs survive URL redaction in exported diagnostics.
		diagnostics.Log("warn", "exit-probe", fmt.Sprintf("service=%s duration_ms=%d error=%v cause=%v", service.id, time.Since(started).Milliseconds(), err, errors.Unwrap(err)))
		failures = append(failures, service.name+"："+err.Error())
		var networkError net.Error
		if !errors.Is(err, context.DeadlineExceeded) && !(errors.As(err, &networkError) && networkError.Timeout()) {
			allTimedOut = false
		}
		if ctx.Err() != nil {
			break
		}
	}
	if primaryIP == "" {
		if errors.Is(ctx.Err(), context.Canceled) {
			return "", "", usererror.Wrap("通过所选代理查询出口 IP", ctx.Err(), "外网保持关闭。")
		}
		if allTimedOut {
			return "", "", usererror.New("通过所选代理查询出口 IP", strings.Join(failures, "；"), "出口检测超时，请稍后重试。", context.DeadlineExceeded)
		}
		return "", "", errors.New("通过所选代理查询出口 IP 失败：" + strings.Join(failures, "；") + "。未能确认出口时，外网保持关闭。")
	}
	var traceLoc string
	if len(traceServices) > 0 {
		// Perform a second independent-connection probe against the same IPv4 echo
		// service to catch per-connection rotating residential proxy pools.
		if secondIP, secondErr := queryExitIP(ctx, client, primaryService.endpoint); secondErr == nil && secondIP != primaryIP {
			diagnostics.Log("warn", "exit-probe", fmt.Sprintf("service=%s rotating_pool first=%s second=%s", primaryService.id, primaryIP, secondIP))
			return "", "", errSplitRouting{msg: fmt.Sprintf("连续两次独立连接采样到不同公网出口 IP（%s 与 %s），疑似按连接轮换的动态代理池；为防同会话跳 IP 封号，外网保持关闭", primaryIP, secondIP)}
		}
		var err error
		traceLoc, err = verifyExitTrace(ctx, client, primaryIP, policy.Normalized(), traceServices)
		if err != nil {
			return "", "", err
		}
	}
	return primaryIP, traceLoc, nil
}

func verifyExitTrace(ctx context.Context, client *http.Client, primaryIP string, policy ExitPolicy, services []exitProbeService) (string, error) {
	allTimedOut := true
	var failures []string
	for _, service := range services {
		started := time.Now()
		traceIP, traceLoc, err := queryExitTrace(ctx, client, service.endpoint)
		if err == nil {
			if checkErr := compareExitTrace(primaryIP, traceIP, traceLoc, policy); checkErr != nil {
				diagnostics.Log("warn", "exit-probe", fmt.Sprintf("service=%s split_routing primary=%s trace_ip=%s trace_loc=%s", service.id, primaryIP, traceIP, traceLoc))
				return "", checkErr
			}
			return traceLoc, nil
		}
		diagnostics.Log("warn", "exit-probe", fmt.Sprintf("service=%s duration_ms=%d error=%v cause=%v", service.id, time.Since(started).Milliseconds(), err, errors.Unwrap(err)))
		var blocked errTraceBlocked
		if errors.As(err, &blocked) {
			return "", err
		}
		failures = append(failures, service.name+"："+err.Error())
		var networkError net.Error
		if !errors.Is(err, context.DeadlineExceeded) && !(errors.As(err, &networkError) && networkError.Timeout()) {
			allTimedOut = false
		}
		if ctx.Err() != nil {
			break
		}
	}
	if errors.Is(ctx.Err(), context.Canceled) {
		return "", usererror.Wrap("校验目标服务边缘出口一致性", ctx.Err(), "外网保持关闭。")
	}
	if allTimedOut {
		return "", usererror.New("校验目标服务边缘出口一致性", strings.Join(failures, "；"), "目标边缘探针超时，请稍后重试。", context.DeadlineExceeded)
	}
	return "", errors.New("校验目标服务边缘出口一致性失败：" + strings.Join(failures, "；") + "。未能排除代理二次分流时，外网保持关闭。")
}

var exitProbeUserAgent = buildExitProbeUserAgent()

func buildExitProbeUserAgent() string {
	ver := strings.TrimSpace(utls.HelloChrome_Auto.Version)
	if idx := strings.IndexByte(ver, '_'); idx > 0 {
		ver = ver[:idx]
	}
	if ver == "" {
		ver = "133"
	}
	return "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/" + ver + ".0.0.0 Safari/537.36"
}

type exitProbeRoundTripper struct {
	egress *Egress
	plain  *http.Transport
}

func newExitProbeTransport(e *Egress) *exitProbeRoundTripper {
	return &exitProbeRoundTripper{
		egress: e,
		plain:  &http.Transport{Proxy: nil, DialContext: e.DialContext, DisableKeepAlives: true},
	}
}

func (rt *exitProbeRoundTripper) CloseIdleConnections() {
	rt.plain.CloseIdleConnections()
}

type onCloseReadCloser struct {
	io.ReadCloser
	once    sync.Once
	onClose func()
}

func (r *onCloseReadCloser) Close() error {
	err := r.ReadCloser.Close()
	r.once.Do(r.onClose)
	return err
}

func (rt *exitProbeRoundTripper) RoundTrip(req *http.Request) (*http.Response, error) {
	if req.URL == nil || !strings.EqualFold(req.URL.Scheme, "https") {
		return rt.plain.RoundTrip(req)
	}
	ctx := req.Context()
	host := req.URL.Hostname()
	port := req.URL.Port()
	if port == "" {
		port = "443"
	}
	rawConn, err := rt.egress.DialContext(ctx, "tcp", net.JoinHostPort(host, port))
	if err != nil {
		return nil, err
	}
	uconn := utls.UClient(rawConn, &utls.Config{
		ServerName: host,
		MinVersion: utls.VersionTLS12,
	}, utls.HelloChrome_Auto)
	stopHandshake := context.AfterFunc(ctx, func() { _ = uconn.Close() })
	if deadline, ok := ctx.Deadline(); ok {
		_ = uconn.SetDeadline(deadline)
	}
	if err := uconn.HandshakeContext(ctx); err != nil {
		stopHandshake()
		_ = uconn.Close()
		if ctx.Err() != nil {
			return nil, ctx.Err()
		}
		return nil, err
	}
	stopHandshake()
	_ = uconn.SetDeadline(time.Time{})

	if uconn.ConnectionState().NegotiatedProtocol == "h2" {
		stopBody := context.AfterFunc(ctx, func() { _ = uconn.Close() })
		h2t := &http2.Transport{}
		cc, err := h2t.NewClientConn(uconn)
		if err != nil {
			stopBody()
			_ = uconn.Close()
			return nil, err
		}
		resp, err := cc.RoundTrip(req)
		if err != nil {
			stopBody()
			_ = cc.Close()
			_ = uconn.Close()
			if ctx.Err() != nil {
				return nil, ctx.Err()
			}
			return nil, err
		}
		resp.Body = &onCloseReadCloser{
			ReadCloser: resp.Body,
			onClose: func() {
				stopBody()
				_ = cc.Close()
				_ = uconn.Close()
			},
		}
		return resp, nil
	}

	h1 := &http.Transport{
		Proxy:             nil,
		DisableKeepAlives: true,
		DialTLSContext: func(context.Context, string, string) (net.Conn, error) {
			return uconn, nil
		},
	}
	return h1.RoundTrip(req)
}

func newExitProbeRequest(ctx context.Context, endpoint string) *http.Request {
	req, _ := http.NewRequestWithContext(ctx, http.MethodGet, endpoint, nil)
	req.Header.Set("User-Agent", exitProbeUserAgent)
	req.Header.Set("Accept", "text/plain,*/*;q=0.8")
	return req
}

func queryExitTrace(ctx context.Context, client *http.Client, endpoint string) (netip.Addr, string, error) {
	req := newExitProbeRequest(ctx, endpoint)
	resp, err := client.Do(req)
	if err != nil {
		var requestError *url.Error
		if errors.As(err, &requestError) {
			err = requestError.Err
		}
		return netip.Addr{}, "", usererror.Display("请求目标边缘一致性探针", err, "请检查网络与代理，再重新检测。")
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		switch resp.StatusCode {
		case http.StatusUnauthorized, http.StatusForbidden, http.StatusTooManyRequests, http.StatusUnavailableForLegalReasons:
			return netip.Addr{}, "", errTraceBlocked{status: resp.StatusCode}
		}
		return netip.Addr{}, "", fmt.Errorf("边缘一致性探针返回 HTTP %d", resp.StatusCode)
	}
	body, err := io.ReadAll(io.LimitReader(resp.Body, 4097))
	if err != nil {
		return netip.Addr{}, "", usererror.Wrap("读取边缘一致性探针响应", err, "请稍后重新检测。")
	}
	if len(body) > 4096 {
		return netip.Addr{}, "", errors.New("边缘一致性探针响应过长")
	}
	var rawIP, loc string
	for _, line := range strings.Split(string(body), "\n") {
		line = strings.TrimSpace(line)
		if k, v, ok := strings.Cut(line, "="); ok {
			switch k {
			case "ip":
				rawIP = strings.TrimSpace(v)
			case "loc":
				loc = strings.ToUpper(strings.TrimSpace(v))
			}
		}
	}
	addr, err := netip.ParseAddr(rawIP)
	if err != nil || !addr.IsGlobalUnicast() || addr.IsPrivate() || addr.Is4In6() {
		return netip.Addr{}, "", errors.New("边缘一致性探针未返回有效公网 IP")
	}
	return addr, loc, nil
}

func compareExitTrace(primaryIP string, traceAddr netip.Addr, traceLoc string, policy ExitPolicy) error {
	if strings.EqualFold(strings.TrimSpace(traceLoc), "T1") {
		return errSplitRouting{msg: "检测到代理节点出口为 Tor 匿名出口（T1），Anthropic 禁止 Tor 流量访问；为防封号，外网保持关闭"}
	}
	if name, unsupported := exitpolicy.UnsupportedCountryReason(traceLoc); unsupported {
		if strings.EqualFold(strings.TrimSpace(traceLoc), "CN") {
			return errSplitRouting{msg: "检测到代理节点访问目标服务的边缘出口位于中国大陆；为防封号，外网保持关闭"}
		}
		return errSplitRouting{msg: fmt.Sprintf("检测到代理节点访问目标服务的边缘出口位于 Anthropic 不支持地区（%s / %s）；为防封号，外网保持关闭", name, strings.ToUpper(strings.TrimSpace(traceLoc)))}
	}
	if !traceAddr.Is4() {
		return errSplitRouting{msg: fmt.Sprintf("检测到代理节点通过 IPv6 出口（%s / %s）访问目标服务，无法与 IPv4 出口策略及风控校验保持一致；为防风控封号，外网保持关闭", traceAddr.String(), traceLoc)}
	}
	if traceAddr.String() != primaryIP {
		return errSplitRouting{msg: fmt.Sprintf("检测到代理节点对目标服务存在二次分流（常规出口 %s 与目标边缘出口 %s 不一致）；为防风控封号，外网保持关闭", primaryIP, traceAddr.String())}
	}
	if traceLoc != "" && traceLoc != "XX" && policy.CountryCode != "" && !strings.EqualFold(policy.CountryCode, traceLoc) {
		return errSplitRouting{msg: fmt.Sprintf("检测到代理节点访问目标服务的出口地区（%s）与绑定地区（%s）不一致；外网保持关闭", traceLoc, policy.CountryCode)}
	}
	return nil
}

func queryExitIP(ctx context.Context, client *http.Client, endpoint string) (string, error) {
	req := newExitProbeRequest(ctx, endpoint)
	resp, err := client.Do(req)
	if err != nil {
		var requestError *url.Error
		if errors.As(err, &requestError) {
			err = requestError.Err
		}
		return "", usererror.Display("通过所选代理查询出口 IP", err, "请检查网络与代理，再重新检测。")
	}
	defer resp.Body.Close()
	if resp.StatusCode != 200 {
		return "", fmt.Errorf("查询出口 IP 失败：检测服务返回 HTTP %d。请检查所选代理，稍后重新检测；外网保持关闭。", resp.StatusCode)
	}
	body, err := io.ReadAll(io.LimitReader(resp.Body, 4097))
	if err != nil {
		return "", usererror.Wrap("读取出口检测响应", err, "请稍后重新检测。")
	}
	if len(body) > 4096 {
		return "", errors.New("查询出口 IP 失败：检测服务没有返回有效的 IP 记录。请更换可用节点或稍后重新检测；外网保持关闭。")
	}
	ip, err := netip.ParseAddr(strings.TrimSpace(string(body)))
	if err != nil || !ip.Is4() || !ip.IsGlobalUnicast() || ip.IsPrivate() {
		return "", errors.New("出口检测结果不是有效公网 IPv4 地址")
	}
	return ip.String(), nil
}

func probeDNS(ctx context.Context, e *Egress) error {
	q := new(dns.Msg)
	q.SetQuestion("example.com.", dns.TypeA)
	r, err := e.ExchangeDNS(ctx, q)
	if err != nil {
		return err
	}
	if r.Rcode != dns.RcodeSuccess {
		return errors.New("DNS probe did not resolve its fixed target")
	}
	for _, answer := range r.Answer {
		if a, ok := answer.(*dns.A); ok && a.A.IsGlobalUnicast() && !a.A.IsPrivate() {
			return nil
		}
	}
	return errors.New("DNS probe returned no usable answer")
}

func (g *EgressGate) dialDiagnostic(ctx context.Context) (net.Conn, error) {
	_, _, done, epoch, err := g.operation(ctx, true)
	if err != nil {
		return nil, err
	}
	defer done()
	client, server := net.Pipe()
	tracked, err := g.track(client, epoch)
	if err != nil {
		server.Close()
		return nil, err
	}
	g.mu.Lock()
	if !g.validLocked(epoch) {
		g.mu.Unlock()
		_ = tracked.Close()
		_ = server.Close()
		return nil, ErrGateClosed
	}
	parent, fault := g.epochContext, g.state.Fault
	g.mu.Unlock()
	go g.serveDiagnostic(parent, server, fault)
	return tracked, nil
}

// This synthetic HTTP service terminates guest input locally. It constructs
// fixed upstream probes instead of forwarding a CONNECT target, URL, query,
// body or headers. It is not a proxy to allowlisted shared CDN addresses.
func (g *EgressGate) serveDiagnostic(parent context.Context, conn net.Conn, fault bool) {
	defer conn.Close()
	_ = conn.SetDeadline(time.Now().Add(15 * time.Second))
	ctx, cancel := context.WithTimeout(parent, 14*time.Second)
	defer cancel()
	stop := context.AfterFunc(ctx, func() { _ = conn.Close() })
	defer stop()
	req, err := http.ReadRequest(bufio.NewReader(io.LimitReader(conn, 8192)))
	if err != nil {
		return
	}
	defer req.Body.Close()
	host := strings.TrimSuffix(strings.ToLower(req.Host), ":80")
	if hasLeakedProxyHeaders(req.Header) {
		writeDiagnostic(conn, 400, map[string]string{"error": "proxy_header_leak"})
		return
	}
	if req.Method != "GET" || !isDiagnosticHost(host) || req.URL.IsAbs() || req.URL.RawQuery != "" || req.ContentLength > 0 || len(req.TransferEncoding) != 0 ||
		(req.URL.Path != "/" && req.URL.Path != "/egress" && req.URL.Path != "/dns" && req.URL.Path != "/browser-check") {
		writeDiagnostic(conn, 400, map[string]string{"error": "fixed_probe_only"})
		return
	}
	if req.URL.Path == "/browser-check" {
		writeDiagnosticResponse(conn, 200, "text/html; charset=utf-8", browserCheckPage)
		return
	}
	if req.URL.Path == "/" {
		writeDiagnostic(conn, 200, map[string]string{"service": "cage-diagnostic"})
		return
	}
	g.mu.Lock()
	if g.probeRequests >= 32 {
		g.mu.Unlock()
		writeDiagnostic(conn, 429, map[string]string{"error": "probe_limit"})
		return
	}
	g.probeRequests++
	policy := g.config.ExitPolicy
	g.mu.Unlock()
	e := g.diagnostic
	if fault {
		e = g.failedDiagnostic
	}
	if req.URL.Path == "/dns" {
		err = probeDNS(ctx, e)
		g.mu.Lock()
		g.state.Counters.ProbeDNS++
		if fault && err != nil {
			g.state.Counters.FaultDNS++
		}
		g.mu.Unlock()
		if err != nil {
			writeDiagnostic(conn, 503, map[string]string{"error": "dns_unavailable"})
			return
		}
		writeDiagnostic(conn, 200, map[string]bool{"ok": true})
		return
	}
	ip, err := probeExitIPWithServices(ctx, e, policy, defaultExitProbeServices, defaultExitTraceServices)
	g.mu.Lock()
	g.state.Counters.ProbeTCP++
	if fault && err != nil {
		g.state.Counters.FaultTCP++
	}
	g.mu.Unlock()
	if err != nil {
		writeDiagnostic(conn, 503, map[string]string{"error": "proxy_unavailable"})
		return
	}
	writeDiagnostic(conn, 200, map[string]string{"ip": ip})
}

func hasLeakedProxyHeaders(h http.Header) bool {
	for _, key := range []string{
		"Proxy-Authorization",
		"Proxy-Connection",
		"Forwarded",
		"X-Forwarded-For",
		"X-Forwarded-Host",
		"X-Forwarded-Proto",
		"X-Forwarded-Port",
		"Via",
		"X-Real-Ip",
		"Client-Ip",
		"True-Client-Ip",
	} {
		if strings.TrimSpace(h.Get(key)) != "" {
			return true
		}
	}
	return false
}

func writeDiagnostic(conn net.Conn, status int, value any) {
	body, _ := json.Marshal(value)
	writeDiagnosticResponse(conn, status, "application/json", body)
}

func writeDiagnosticResponse(conn net.Conn, status int, contentType string, body []byte) {
	resp := http.Response{StatusCode: status, Status: fmt.Sprintf("%d %s", status, http.StatusText(status)), ProtoMajor: 1, ProtoMinor: 1,
		Header: http.Header{"Content-Type": {contentType}, "X-Content-Type-Options": {"nosniff"}, "Referrer-Policy": {"no-referrer"}, "Cache-Control": {"no-store"}, "Access-Control-Allow-Origin": {"*"}, "Connection": {"close"}},
		Body:   io.NopCloser(bytes.NewReader(body)), ContentLength: int64(len(body)), Close: true}
	_ = resp.Write(conn)
}
