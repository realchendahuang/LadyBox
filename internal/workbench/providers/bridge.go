package providers

import (
	"bufio"
	"bytes"
	"context"
	"crypto/subtle"
	"crypto/tls"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net"
	"net/http"
	"net/http/httputil"
	"net/netip"
	"net/url"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/sylvinus/agent-vm/internal/cage"
	"github.com/sylvinus/agent-vm/internal/managedproxy"
	"github.com/sylvinus/agent-vm/internal/vzengine"
	"github.com/sylvinus/agent-vm/internal/workbench/core"
	"golang.org/x/net/proxy"
)

const (
	maxBridgeRequestBytes   = 64 << 20 // 64 MiB max request body through HostBridge
	maxBridgeHeaderBytes    = 64 << 10 // 64 KiB max HTTP request headers
	maxBridgeConnsPerHost   = 32
	maxBridgeInFlight       = 32
	bridgeReadHeaderTimeout = 10 * time.Second
	bridgeBodyIdleTimeout   = 15 * time.Second
	bridgeBodyTotalTimeout  = 60 * time.Second
)

var errBridgeBodyTimeout = errors.New("request body read timeout")

// TunnelHandle abstracts an active host-to-guest SSH reverse forwarding process for testability.
type TunnelHandle interface {
	Wait() error
	Close() error
}

// TunnelStarter creates a reverse forwarding tunnel exposing hostAddr on guest 127.0.0.1:guestPort.
type TunnelStarter func(ctx context.Context, guestPort int, hostAddr string) (TunnelHandle, error)

// ProxyResolver looks up the currently active & running managed SOCKS5 proxy endpoint.
type ProxyResolver func(ctx context.Context) (*url.URL, bool, error)

// EgressGateCheck verifies that the primary EgressGate is actively GateOpen
// (neither paused, checking, faulted, revoked, nor lease-expired).
type EgressGateCheck func(ctx context.Context) error

// EgressDialer dials an outbound TCP target through vz-hostagent's fail-closed EgressGate.
type EgressDialer func(ctx context.Context, network, addr string) (net.Conn, error)

// IPLookupFunc resolves hostnames to IP addresses for SSRF verification.
type IPLookupFunc func(ctx context.Context, host string) ([]netip.Addr, error)

var (
	dialEgressViaHASock  = vzengine.DialEgressViaHASock
	errHASockUnavailable = errors.New("vz-hostagent ha.sock unavailable")
)

type bridgeConfig struct {
	providerID     string
	target         ParsedTarget
	networkMode    string
	authMode       string
	apiKey         string
	bridgeToken    string
	modelOverride  string
	preserveModels map[string]bool
	transport      *http.Transport
	proxy          *httputil.ReverseProxy
	haSockActive   atomic.Bool
}

type managedProxyErr struct {
	configured bool
	gateClosed bool
	msg        string
}

func (e managedProxyErr) Error() string { return e.msg }

// ProxyConfigured reports whether the user has a configured & applied managed proxy
// even if the proxy core is momentarily stopped, reloading, or unreachable.
func (e managedProxyErr) ProxyConfigured() bool { return e.configured }

// GateClosed reports whether this error was caused by EgressGate not being GateOpen.
func (e managedProxyErr) GateClosed() bool { return e.gateClosed }

type proxyResolveCache struct {
	mu        sync.Mutex
	checkedAt time.Time
	proxyURL  *url.URL
	ok        bool
	err       error
}

func (c *proxyResolveCache) Invalidate() {
	if c == nil {
		return
	}
	c.mu.Lock()
	c.checkedAt = time.Time{}
	c.proxyURL = nil
	c.ok = false
	c.err = nil
	c.mu.Unlock()
}

func formatEgressGateClosedMsg(err error) string {
	if err != nil {
		if msg := strings.TrimSpace(err.Error()); msg != "" && isCleanUserMessage(msg) {
			return msg
		}
	}
	return "外网安全门控未放行，请先完成安全检查"
}

func (c *proxyResolveCache) Resolve(ctx context.Context, profile, configPath string, networkPaused func() bool, egressGateCheck EgressGateCheck) (*url.URL, bool, error) {
	if networkPaused != nil && networkPaused() {
		return nil, false, managedProxyErr{configured: true, msg: "当前外网已暂停"}
	}
	const positiveTTL = 2 * time.Second
	if c != nil {
		c.mu.Lock()
		cachedHit := c.ok && !c.checkedAt.IsZero() && time.Since(c.checkedAt) < positiveTTL && c.proxyURL != nil
		var cachedURL url.URL
		if cachedHit {
			cachedURL = *c.proxyURL
		}
		c.mu.Unlock()
		if cachedHit {
			// Always re-verify live EgressGate status even on cache hit so lease expiry,
			// safety check failure, or revocation takes effect immediately with zero stale window.
			if egressGateCheck != nil {
				if gateErr := egressGateCheck(ctx); gateErr != nil {
					c.Invalidate()
					return nil, false, managedProxyErr{configured: true, gateClosed: true, msg: formatEgressGateClosedMsg(gateErr)}
				}
			}
			return &cachedURL, true, nil
		}
	}
	u, ok, err := resolveActiveManagedProxy(ctx, profile, configPath, networkPaused, egressGateCheck)
	if c != nil {
		c.mu.Lock()
		if ok && u != nil {
			cp := *u
			c.proxyURL = &cp
			c.ok = true
			c.err = nil
			c.checkedAt = time.Now()
		} else {
			c.proxyURL = nil
			c.ok = false
			c.err = err
			c.checkedAt = time.Time{}
		}
		c.mu.Unlock()
	}
	return u, ok, err
}

// HostBridge runs a strict single-origin loopback reverse proxy on the host and
// supervises the managed SSH reverse tunnel into guest 127.0.0.1:18970.
type HostBridge struct {
	logger          *slog.Logger
	guest           core.GuestExecutor
	runtime         core.RuntimeContext
	proxyResolver   ProxyResolver
	useHASockEgress bool
	networkPaused   func() bool
	egressGateCheck EgressGateCheck
	ipLookup        IPLookupFunc
	tlsConfig       *tls.Config
	tunnelStarter   TunnelStarter
	forbiddenPorts  func() []int

	mu              sync.Mutex
	listener        net.Listener
	server          *http.Server
	serverDone      chan struct{}
	hostAddr        string
	hostPort        int
	tunnelCancel    context.CancelFunc
	tunnelDone      chan struct{}
	tunnelConnected bool
	tunnelErr       string
	closed          bool

	sem              chan struct{}
	bodyIdleTimeout  time.Duration
	bodyTotalTimeout time.Duration

	active atomic.Pointer[bridgeConfig]
}

type hostBridgeOptions struct {
	Logger          *slog.Logger
	Guest           core.GuestExecutor
	Runtime         core.RuntimeContext
	ProxyResolver   ProxyResolver
	UseHASockEgress bool
	NetworkPaused   func() bool
	EgressGateCheck EgressGateCheck
	IPLookup        IPLookupFunc
	TLSConfig       *tls.Config
	TunnelStarter   TunnelStarter
	ForbiddenPorts  func() []int
}

func newHostBridge(opts hostBridgeOptions) *HostBridge {
	logger := opts.Logger
	if logger == nil {
		logger = core.NewDomainLogger(nil, "providers-bridge")
	}
	return &HostBridge{
		logger:           logger,
		guest:            opts.Guest,
		runtime:          opts.Runtime,
		proxyResolver:    opts.ProxyResolver,
		useHASockEgress:  opts.UseHASockEgress,
		networkPaused:    opts.NetworkPaused,
		egressGateCheck:  opts.EgressGateCheck,
		ipLookup:         opts.IPLookup,
		tlsConfig:        opts.TLSConfig,
		tunnelStarter:    opts.TunnelStarter,
		forbiddenPorts:   opts.ForbiddenPorts,
		sem:              make(chan struct{}, maxBridgeInFlight),
		bodyIdleTimeout:  bridgeBodyIdleTimeout,
		bodyTotalTimeout: bridgeBodyTotalTimeout,
	}
}

func resolveActiveManagedProxy(ctx context.Context, profile, configPath string, networkPaused func() bool, egressGateCheck EgressGateCheck) (*url.URL, bool, error) {
	if networkPaused != nil && networkPaused() {
		return nil, false, managedProxyErr{configured: true, msg: "当前外网已暂停"}
	}
	if strings.TrimSpace(profile) == "" || strings.TrimSpace(configPath) == "" {
		return nil, false, managedProxyErr{configured: false, msg: "尚未配置托管代理"}
	}
	cfg, err := core.LoadConfig(configPath)
	if err != nil {
		return nil, false, managedProxyErr{configured: false, msg: "无法读取代理配置"}
	}
	if strings.TrimSpace(cfg.ProxyURL) == "" || strings.TrimSpace(cfg.ProxyRevision) == "" {
		return nil, false, managedProxyErr{configured: false, msg: "尚未配置或应用托管代理节点"}
	}
	if egressGateCheck != nil {
		if gateErr := egressGateCheck(ctx); gateErr != nil {
			return nil, false, managedProxyErr{configured: true, gateClosed: true, msg: formatEgressGateClosedMsg(gateErr)}
		}
	}
	p, err := managedproxy.Applied(profile, cfg.ProxyURL, cfg.ProxyRevision)
	if err != nil {
		return nil, false, managedProxyErr{configured: true, msg: "当前托管代理节点配置不可用"}
	}
	checkCtx, cancel := context.WithTimeout(ctx, 1500*time.Millisecond)
	defer cancel()
	if !managedproxy.Running(checkCtx, profile, p) {
		return nil, false, managedProxyErr{configured: true, msg: "托管代理核心未运行"}
	}
	u, err := url.Parse(p.Endpoint())
	if err != nil {
		return nil, false, managedProxyErr{configured: true, msg: "托管代理地址无效"}
	}
	return u, true, nil
}

type transportOptions struct {
	Target          ParsedTarget
	NetworkMode     string
	SelfPort        int
	ForbiddenPorts  []int
	ProxyResolver   ProxyResolver
	NetworkPaused   func() bool
	EgressGateCheck EgressGateCheck
	EgressDialer    EgressDialer
	IPLookup        IPLookupFunc
	TLSConfig       *tls.Config
	Timeout         time.Duration
}

// buildUpstreamTransport creates an http.Transport locked to the single validated target
// with strict SSRF checks for direct cloud dials and fail-closed proxy enforcement.
func buildUpstreamTransport(opts transportOptions) (*http.Transport, func() string) {
	var lastRoute atomic.Value
	lastRoute.Store("")

	dialTimeout := opts.Timeout
	if dialTimeout <= 0 {
		dialTimeout = 20 * time.Second
	}
	baseDialer := &net.Dialer{
		Timeout:   dialTimeout,
		KeepAlive: 30 * time.Second,
	}
	expectedHostPort := strings.ToLower(targetHostPort(opts.Target.URL))
	expectedHost := strings.ToLower(opts.Target.URL.Hostname())
	expectedPort := strconv.Itoa(opts.Target.Port)

	lookup := opts.IPLookup
	if lookup == nil {
		lookup = func(ctx context.Context, host string) ([]netip.Addr, error) {
			return net.DefaultResolver.LookupNetIP(ctx, "ip", host)
		}
	}

	dialContext := func(ctx context.Context, network, addr string) (net.Conn, error) {
		if network != "tcp" && network != "tcp4" && network != "tcp6" {
			return nil, errors.New("仅允许 TCP 连接")
		}
		if strings.ToLower(addr) != expectedHostPort {
			return nil, errors.New("安全拦截：拒绝向非指定源地址发起连接")
		}

		if opts.Target.Kind == TargetKindLoopback {
			if opts.SelfPort > 0 && opts.Target.Port == opts.SelfPort {
				return nil, errors.New("安全拦截：禁止桥接回环指向自身端口")
			}
			for _, fp := range opts.ForbiddenPorts {
				if fp > 0 && opts.Target.Port == fp {
					return nil, errors.New("安全拦截：禁止桥接回环指向工作台控制端口")
				}
			}
			lastRoute.Store("host_loopback")
			if expectedHost == "localhost" {
				conn, err := baseDialer.DialContext(ctx, "tcp4", net.JoinHostPort("127.0.0.1", expectedPort))
				if err == nil {
					return conn, nil
				}
				return baseDialer.DialContext(ctx, "tcp6", net.JoinHostPort("::1", expectedPort))
			}
			return baseDialer.DialContext(ctx, "tcp", net.JoinHostPort(expectedHost, expectedPort))
		}

		// Cloud target static SSRF validation (applies to direct, proxy, and auto modes).
		parsedLiteralIP, literalIPErr := netip.ParseAddr(expectedHost)
		if literalIPErr == nil {
			if !IsPublicIP(parsedLiteralIP) {
				return nil, fmt.Errorf("安全拦截：目标地址 %s 为私网或保留 IP，已拒绝访问", expectedHost)
			}
		} else if isBlockedLocalCloudDomain(expectedHost) || isAmbiguousNumericHost(expectedHost) {
			return nil, fmt.Errorf("安全拦截：目标地址 %s 不允许作为云端接口地址", expectedHost)
		}

		// Enforce global NetworkPaused kill-switch across ALL cloud modes (including direct).
		if opts.NetworkPaused != nil && opts.NetworkPaused() {
			switch opts.NetworkMode {
			case NetworkModeProxy:
				return nil, errors.New("当前外网已暂停，此供应商设置为强制经托管代理访问，已拒绝外网连接；请恢复外网后再试")
			case NetworkModeDirect:
				return nil, errors.New("当前外网已暂停，已拦截云端供应商直连外网请求；请恢复外网或改用本机回环供应商")
			default:
				return nil, errors.New("当前外网已暂停，已拦截自动模式下的云端直连回退；请恢复外网或改用本机回环供应商")
			}
		}

		// Cloud target routing: auto | direct | proxy.
		if opts.NetworkMode == NetworkModeProxy || opts.NetworkMode == NetworkModeAuto {
			if opts.NetworkMode == NetworkModeProxy && opts.EgressGateCheck != nil {
				if gateErr := opts.EgressGateCheck(ctx); gateErr != nil {
					return nil, fmt.Errorf("此供应商设置为强制经托管代理访问，但外网安全门控未放行：%s", formatEgressGateClosedMsg(gateErr))
				}
			}
			var (
				proxyURL *url.URL
				ok       bool
				proxyErr error
			)
			if opts.ProxyResolver != nil {
				proxyURL, ok, proxyErr = opts.ProxyResolver(ctx)
			}
			if ok && proxyURL != nil {
				if opts.EgressGateCheck != nil {
					if gateErr := opts.EgressGateCheck(ctx); gateErr != nil {
						if opts.NetworkMode == NetworkModeProxy {
							return nil, fmt.Errorf("此供应商设置为强制经托管代理访问，但外网安全门控未放行：%s", formatEgressGateClosedMsg(gateErr))
						}
						return nil, fmt.Errorf("外网安全门控未放行（%s），为防止意外回退宿主机直连已拦截请求；请完成安全检查或将该供应商设为「直连该接口」", formatEgressGateClosedMsg(gateErr))
					}
				}
				if opts.EgressDialer != nil {
					conn, dialErr := opts.EgressDialer(ctx, "tcp", addr)
					if dialErr == nil {
						lastRoute.Store("proxy")
						return conn, nil
					}
					if !errors.Is(dialErr, errHASockUnavailable) {
						if errors.Is(dialErr, cage.ErrGateClosed) {
							return nil, errors.New("外网安全门控未放行，已拒绝经托管代理转发请求；请先完成安全检查")
						}
						return nil, dialErr
					}
				}
				// Do NOT call host plaintext DNS (lookup) before dialing the managed SOCKS5 proxy:
				// static literal-IP and local/ambiguous-domain SSRF checks above already ran, while
				// remote DNS resolution and CIDR REJECT enforcement happen inside Mihomo (#CAGE DoH).
				// Skipping host lookup prevents ISP/LAN DNS leaks and Fake-IP (198.18.0.0/15) false blocks.
				dialer, err := proxy.FromURL(proxyURL, baseDialer)
				if err != nil {
					return nil, errors.New("无法初始化托管代理连接，请检查托管代理配置")
				}
				lastRoute.Store("proxy")
				if cd, ok := dialer.(proxy.ContextDialer); ok {
					return cd.DialContext(ctx, "tcp", addr)
				}
				return dialer.Dial("tcp", addr)
			} else if opts.NetworkMode == NetworkModeProxy {
				if proxyErr != nil && isCleanUserMessage(proxyErr.Error()) {
					return nil, fmt.Errorf("此供应商设置为强制经托管代理访问，但当前代理不可用：%s", proxyErr.Error())
				}
				return nil, errors.New("此供应商设置为强制经托管代理访问，请先配置并启动托管代理")
			} else if opts.NetworkMode == NetworkModeAuto {
				// Fail closed if the user HAS a configured managed proxy that is momentarily
				// stopped/reloading/unreachable or blocked by EgressGate: never silently fall
				// back to host direct IP.
				var cfgErr interface{ ProxyConfigured() bool }
				if proxyErr != nil && errors.As(proxyErr, &cfgErr) && cfgErr.ProxyConfigured() {
					return nil, fmt.Errorf("已配置托管代理但当前不可用（%s），为防止意外回退宿主机直连已拦截请求；请恢复代理或将该供应商设为「直连该接口」", proxyErr.Error())
				}
				if opts.ProxyResolver == nil && opts.EgressGateCheck != nil {
					if gateErr := opts.EgressGateCheck(ctx); gateErr != nil {
						return nil, fmt.Errorf("外网安全门控未放行（%s），为防止意外回退宿主机直连已拦截请求；请完成安全检查或将该供应商设为「直连该接口」", formatEgressGateClosedMsg(gateErr))
					}
				}
			}
		}

		// Direct to the single validated cloud host with strict public-IP SSRF enforcement.
		lastRoute.Store("direct")
		var addrs []netip.Addr
		if literalIPErr == nil {
			addrs = []netip.Addr{parsedLiteralIP}
		} else {
			resolved, err := lookup(ctx, expectedHost)
			if err != nil {
				return nil, fmt.Errorf("无法解析接口域名 %s，请检查网络连接或 DNS 设置", expectedHost)
			}
			addrs = resolved
		}
		if len(addrs) == 0 {
			return nil, fmt.Errorf("接口域名 %s 未返回有效 IP 地址", expectedHost)
		}
		// Reject if ANY resolved address is private, loopback, link-local, or reserved
		// to block dual-record DNS rebinding / SSRF attempts.
		v4 := make([]netip.Addr, 0, len(addrs))
		v6 := make([]netip.Addr, 0, len(addrs))
		for _, rawIP := range addrs {
			ip := rawIP.Unmap()
			if !IsPublicIP(ip) {
				return nil, fmt.Errorf("安全拦截：目标地址 %s 解析到私网或保留 IP，已拒绝直连", expectedHost)
			}
			if ip.Is4() {
				v4 = append(v4, ip)
			} else {
				v6 = append(v6, ip)
			}
		}
		ordered := append(v4, v6...)
		var lastErr error
		for _, ip := range ordered {
			conn, err := baseDialer.DialContext(ctx, "tcp", net.JoinHostPort(ip.String(), expectedPort))
			if err == nil {
				return conn, nil
			}
			lastErr = err
		}
		return nil, lastErr
	}

	tlsCfg := &tls.Config{
		MinVersion: tls.VersionTLS12,
	}
	if opts.TLSConfig != nil {
		tlsCfg = opts.TLSConfig.Clone()
	}

	enableHTTP2 := opts.Target.URL != nil && strings.EqualFold(opts.Target.URL.Scheme, "https")
	tr := &http.Transport{
		Proxy:                 nil,
		DialContext:           dialContext,
		TLSClientConfig:       tlsCfg,
		ForceAttemptHTTP2:     enableHTTP2,
		MaxIdleConns:          16,
		MaxIdleConnsPerHost:   8,
		MaxConnsPerHost:       maxBridgeConnsPerHost,
		IdleConnTimeout:       60 * time.Second,
		TLSHandshakeTimeout:   15 * time.Second,
		ResponseHeaderTimeout: 5 * time.Minute,
		ExpectContinueTimeout: 2 * time.Second,
	}

	routeGetter := func() string {
		if v, ok := lastRoute.Load().(string); ok {
			return v
		}
		return ""
	}
	return tr, routeGetter
}

// joinUpstreamPath joins target base path and incoming request path cleanly while
// preventing double `/v1/v1/...` prefixes and path traversal.
func joinUpstreamPath(basePath, reqPath string) (string, error) {
	if reqPath == "" {
		reqPath = "/"
	}
	if strings.ContainsAny(reqPath, "\\\x00\r\n") {
		return "", errors.New("invalid request path")
	}
	if !strings.HasPrefix(reqPath, "/") {
		reqPath = "/" + reqPath
	}
	for _, seg := range strings.Split(reqPath, "/") {
		if seg == ".." {
			return "", errors.New("invalid request path")
		}
	}
	base := strings.TrimRight(basePath, "/")
	if base == "" {
		return reqPath, nil
	}
	if strings.HasSuffix(base, "/v1") && (reqPath == "/v1" || strings.HasPrefix(reqPath, "/v1/")) {
		base = strings.TrimSuffix(base, "/v1")
	}
	return base + reqPath, nil
}

func extractGuestBridgeToken(r *http.Request) string {
	if auth := strings.TrimSpace(r.Header.Get("Authorization")); auth != "" {
		if len(auth) > 7 && strings.EqualFold(auth[:7], "Bearer ") {
			return strings.TrimSpace(auth[7:])
		}
	}
	if key := strings.TrimSpace(r.Header.Get("x-api-key")); key != "" {
		return key
	}
	return ""
}

func writeAnthropicJSONError(w http.ResponseWriter, status int, errType, message string) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(map[string]any{
		"type": "error",
		"error": map[string]string{
			"type":    errType,
			"message": message,
		},
	})
}

var knownBridgePathSegments = map[string]struct{}{
	"v1": {}, "v2": {}, "api": {}, "anthropic": {}, "openai": {}, "coding": {}, "apps": {},
	"messages": {}, "count_tokens": {}, "models": {}, "batches": {}, "cancel": {}, "results": {},
	"files": {}, "content": {}, "complete": {}, "chat": {}, "completions": {}, "responses": {},
	"embeddings": {}, "embed": {}, "generate": {}, "tags": {}, "show": {}, "ps": {}, "version": {},
	"beta": {}, "health": {}, "healthz": {},
}

func isAllowedBridgeMethod(method, targetKind string) bool {
	switch method {
	case http.MethodGet, http.MethodPost, http.MethodHead:
		return true
	case http.MethodDelete:
		return targetKind != TargetKindLoopback
	default:
		return false
	}
}

var disallowedLoopbackV1Segments = map[string]struct{}{
	"admin": {}, "debug": {}, "internal": {}, "management": {}, "metrics": {},
	"system": {}, "config": {}, "delete": {}, "pprof": {}, "vars": {},
	"settings": {}, "reload": {}, "shutdown": {}, "restart": {},
}

var allowedLoopbackOllamaAPISegments = map[string]struct{}{
	"chat": {}, "generate": {}, "tags": {}, "show": {},
	"embeddings": {}, "embed": {}, "ps": {}, "version": {},
}

// isAllowedLoopbackBridgePath restricts host loopback bridge forwarding to known
// model inference / inspection paths (Anthropic, OpenAI, Magpie, Ollama, OpenRouter),
// blocking host admin, debug, metrics, and destructive management endpoints.
func isAllowedLoopbackBridgePath(reqPath string) bool {
	if reqPath == "" || !strings.HasPrefix(reqPath, "/") || strings.ContainsAny(reqPath, "\\\x00\r\n") {
		return false
	}
	trimmed := strings.TrimRight(reqPath, "/")
	if trimmed == "" {
		return false
	}
	segs := strings.Split(strings.TrimPrefix(trimmed, "/"), "/")
	for _, seg := range segs {
		if seg == "" || seg == "." || seg == ".." {
			return false
		}
	}
	first := strings.ToLower(segs[0])
	switch first {
	case "v1":
		if len(segs) < 2 {
			return false
		}
		_, denied := disallowedLoopbackV1Segments[strings.ToLower(segs[1])]
		return !denied
	case "api":
		if len(segs) != 2 {
			return false
		}
		_, ok := allowedLoopbackOllamaAPISegments[strings.ToLower(segs[1])]
		return ok
	case "messages", "models", "responses", "files":
		return true
	case "chat":
		return len(segs) == 2 && strings.EqualFold(segs[1], "completions")
	case "completions", "complete", "embeddings", "embed", "count_tokens":
		return len(segs) == 1
	case "beta":
		if len(segs) < 2 {
			return false
		}
		_, denied := disallowedLoopbackV1Segments[strings.ToLower(segs[1])]
		return !denied
	default:
		return false
	}
}

type bodyTimeoutKey struct{}

type bodyTimeoutState struct {
	timedOut     atomic.Bool
	bodyDone     atomic.Bool
	nextDeadline atomic.Pointer[time.Time]
}

func (s *bodyTimeoutState) isTimedOut() bool {
	if s == nil {
		return false
	}
	if s.timedOut.Load() {
		return true
	}
	if s.bodyDone.Load() {
		return false
	}
	dl := s.nextDeadline.Load()
	return dl != nil && !time.Now().Before(*dl)
}

func bodyTimeoutFromContext(ctx context.Context) *bodyTimeoutState {
	if ctx == nil {
		return nil
	}
	st, _ := ctx.Value(bodyTimeoutKey{}).(*bodyTimeoutState)
	return st
}

type deadlineBodyReader struct {
	r             io.ReadCloser
	rc            *http.ResponseController
	idleTimeout   time.Duration
	deadline      time.Time
	expectedBytes int64
	bytesRead     int64
	state         *bodyTimeoutState
	onTimeout     func()
}

func (d *deadlineBodyReader) clearDeadline() {
	if d.rc != nil {
		_ = d.rc.SetReadDeadline(time.Time{})
	}
}

func (d *deadlineBodyReader) markDone() {
	if d.state != nil {
		d.state.bodyDone.Store(true)
	}
	d.clearDeadline()
}

func (d *deadlineBodyReader) triggerTimeout() {
	if d.state != nil {
		d.state.timedOut.Store(true)
	}
	d.clearDeadline()
	if d.onTimeout != nil {
		d.onTimeout()
	}
}

func (d *deadlineBodyReader) Read(p []byte) (int, error) {
	// Once the entire request body has been consumed, never re-arm a read deadline
	// on the underlying conn (which may already be in net/http's backgroundRead
	// during a long-lived SSE response).
	if d.state != nil && d.state.bodyDone.Load() {
		return d.r.Read(p)
	}
	now := time.Now()
	if !now.Before(d.deadline) {
		d.triggerTimeout()
		return 0, errBridgeBodyTimeout
	}
	next := d.deadline
	if d.idleTimeout > 0 {
		if idle := now.Add(d.idleTimeout); idle.Before(next) {
			next = idle
		}
	}
	if d.state != nil {
		dl := next
		d.state.nextDeadline.Store(&dl)
	}
	if d.rc != nil {
		_ = d.rc.SetReadDeadline(next)
	}
	n, err := d.r.Read(p)
	if n > 0 {
		d.bytesRead += int64(n)
	}
	if err != nil {
		if errors.Is(err, io.EOF) {
			d.markDone()
			return n, err
		}
		var netErr net.Error
		if errors.As(err, &netErr) && netErr.Timeout() {
			d.triggerTimeout()
			return n, fmt.Errorf("%w: %v", errBridgeBodyTimeout, err)
		}
		d.clearDeadline()
		return n, err
	}
	// For Content-Length requests, clear the read deadline as soon as all
	// expected bytes have been read so subsequent SSE streaming never inherits
	// a stale read deadline.
	if d.expectedBytes > 0 && d.bytesRead >= d.expectedBytes {
		d.markDone()
	}
	return n, nil
}

func (d *deadlineBodyReader) Close() error {
	d.clearDeadline()
	return d.r.Close()
}

func hasUpgradeRequest(h http.Header) bool {
	if strings.TrimSpace(h.Get("Upgrade")) != "" ||
		strings.TrimSpace(h.Get("Sec-WebSocket-Key")) != "" ||
		strings.TrimSpace(h.Get("Sec-WebSocket-Version")) != "" {
		return true
	}
	for _, connVal := range h.Values("Connection") {
		for _, tok := range strings.Split(connVal, ",") {
			if strings.EqualFold(strings.TrimSpace(tok), "upgrade") {
				return true
			}
		}
	}
	return false
}

// sanitizeBridgeLogPath converts an incoming URL path into a normalized template
// so dynamic tenant identifiers or path-embedded secret tokens never enter logs.
func sanitizeBridgeLogPath(rawPath string) string {
	cleaned := strings.TrimSpace(rawPath)
	if cleaned == "" || cleaned == "/" {
		return "/"
	}
	parts := strings.Split(strings.TrimPrefix(cleaned, "/"), "/")
	const maxSegs = 8
	truncated := false
	if len(parts) > maxSegs {
		parts = parts[:maxSegs]
		truncated = true
	}
	out := make([]string, 0, len(parts))
	for _, seg := range parts {
		if seg == "" {
			continue
		}
		lower := strings.ToLower(seg)
		if _, ok := knownBridgePathSegments[lower]; ok {
			out = append(out, lower)
		} else {
			out = append(out, ":segment")
		}
	}
	if len(out) == 0 {
		return "/"
	}
	res := "/" + strings.Join(out, "/")
	if truncated {
		res += "/..."
	}
	return res
}

func (b *HostBridge) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	cfg := b.active.Load()
	if cfg == nil {
		writeAnthropicJSONError(w, http.StatusServiceUnavailable, "service_unavailable", "provider bridge is not active")
		return
	}

	provided := extractGuestBridgeToken(r)
	if len(provided) == 0 || subtle.ConstantTimeCompare([]byte(provided), []byte(cfg.bridgeToken)) != 1 {
		writeAnthropicJSONError(w, http.StatusUnauthorized, "authentication_error", "invalid bridge token")
		return
	}

	if !isAllowedBridgeMethod(r.Method, cfg.target.Kind) {
		writeAnthropicJSONError(w, http.StatusMethodNotAllowed, "invalid_request_error", "HTTP method is not allowed through provider bridge")
		return
	}

	if hasUpgradeRequest(r.Header) {
		writeAnthropicJSONError(w, http.StatusForbidden, "invalid_request_error", "protocol upgrade is not allowed through provider bridge")
		return
	}

	if _, err := joinUpstreamPath(cfg.target.URL.Path, r.URL.Path); err != nil {
		writeAnthropicJSONError(w, http.StatusBadRequest, "invalid_request_error", "invalid request path")
		return
	}

	if cfg.target.Kind == TargetKindLoopback && !isAllowedLoopbackBridgePath(r.URL.Path) {
		writeAnthropicJSONError(w, http.StatusForbidden, "invalid_request_error", "request path is not allowed for loopback provider bridge")
		return
	}

	if b.sem != nil {
		select {
		case b.sem <- struct{}{}:
			defer func() { <-b.sem }()
		default:
			writeAnthropicJSONError(w, http.StatusTooManyRequests, "rate_limit_error", "too many concurrent provider bridge requests")
			return
		}
	}

	if r.Body != nil && r.Body != http.NoBody {
		r.Body = http.MaxBytesReader(w, r.Body, maxBridgeRequestBytes)
		if r.ContentLength != 0 {
			idleTO := b.bodyIdleTimeout
			if idleTO <= 0 {
				idleTO = bridgeBodyIdleTimeout
			}
			totalTO := b.bodyTotalTimeout
			if totalTO <= 0 {
				totalTO = bridgeBodyTotalTimeout
			}
			bodyState := &bodyTimeoutState{}
			bodyCtx, bodyCancel := context.WithCancelCause(context.WithValue(r.Context(), bodyTimeoutKey{}, bodyState))
			defer bodyCancel(nil)
			r = r.WithContext(bodyCtx)
			r.Body = &deadlineBodyReader{
				r:             r.Body,
				rc:            http.NewResponseController(w),
				idleTimeout:   idleTO,
				deadline:      time.Now().Add(totalTO),
				expectedBytes: r.ContentLength,
				state:         bodyState,
				onTimeout: func() {
					bodyCancel(errBridgeBodyTimeout)
				},
			}
		}
	}

	if cfg.modelOverride != "" && shouldRewriteModelBody(r) {
		if err := rewriteRequestBodyModel(r, cfg.modelOverride, cfg.preserveModels); err != nil {
			if errors.Is(err, errBridgeBodyTimeout) || errors.Is(context.Cause(r.Context()), errBridgeBodyTimeout) || bodyTimeoutFromContext(r.Context()).isTimedOut() {
				w.Header().Set("Connection", "close")
				writeAnthropicJSONError(w, http.StatusRequestTimeout, "request_timeout", "request body read timed out")
				return
			}
			var maxBytesErr *http.MaxBytesError
			if errors.As(err, &maxBytesErr) {
				writeAnthropicJSONError(w, http.StatusRequestEntityTooLarge, "invalid_request_error", "request body exceeds 64 MiB limit")
				return
			}
			writeAnthropicJSONError(w, http.StatusBadRequest, "invalid_request_error", "failed to read request body")
			return
		}
	}

	// Enforce live NetworkPaused & EgressGate checks BEFORE forwarding to ReverseProxy so
	// pooled HTTP/1.1 keep-alive and HTTP/2 connections can never bypass a closed or expired gate.
	if cfg.target.Kind == TargetKindCloud {
		if b.networkPaused != nil && b.networkPaused() {
			if cfg.transport != nil {
				cfg.transport.CloseIdleConnections()
			}
			writeAnthropicJSONError(w, http.StatusServiceUnavailable, "egress_paused", "当前外网已暂停，已拦截云端供应商请求；请恢复外网或改用本机回环供应商")
			return
		}
		if cfg.networkMode == NetworkModeProxy || cfg.networkMode == NetworkModeAuto {
			if b.useHASockEgress && b.guest != nil {
				haExists := false
				if instDir := strings.TrimSpace(b.guest.InstanceDir()); instDir != "" {
					if st, err := os.Stat(filepath.Join(instDir, vzengine.HostAgentSock)); err == nil && !st.IsDir() {
						haExists = true
					}
				}
				if haExists {
					if !cfg.haSockActive.Swap(true) && cfg.transport != nil {
						cfg.transport.CloseIdleConnections()
					}
				} else {
					cfg.haSockActive.Store(false)
				}
			}
			if cfg.networkMode == NetworkModeProxy {
				if b.egressGateCheck != nil {
					if gateErr := b.egressGateCheck(r.Context()); gateErr != nil {
						if cfg.transport != nil {
							cfg.transport.CloseIdleConnections()
						}
						writeAnthropicJSONError(w, http.StatusServiceUnavailable, "egress_gate_closed", fmt.Sprintf("此供应商设置为强制经托管代理访问，但外网安全门控未放行：%s", formatEgressGateClosedMsg(gateErr)))
						return
					}
				}
				if b.proxyResolver != nil {
					if proxyURL, ok, proxyErr := b.proxyResolver(r.Context()); !ok || proxyURL == nil {
						if cfg.transport != nil {
							cfg.transport.CloseIdleConnections()
						}
						msg := "此供应商设置为强制经托管代理访问，请先配置并启动托管代理"
						if proxyErr != nil && isCleanUserMessage(proxyErr.Error()) {
							msg = fmt.Sprintf("此供应商设置为强制经托管代理访问，但当前代理不可用：%s", proxyErr.Error())
						}
						writeAnthropicJSONError(w, http.StatusServiceUnavailable, "proxy_unavailable", msg)
						return
					}
				}
			} else {
				// Auto mode: fail closed whenever a managed proxy is configured/active
				// (even if stopped/reloading/unreachable) or EgressGate is not GateOpen,
				// closing pooled keep-alive connections so they cannot bypass the block.
				var (
					blockedType string
					blockedMsg  string
				)
				if b.proxyResolver != nil {
					proxyURL, ok, proxyErr := b.proxyResolver(r.Context())
					if ok && proxyURL != nil {
						if b.egressGateCheck != nil {
							if gateErr := b.egressGateCheck(r.Context()); gateErr != nil {
								blockedType = "egress_gate_closed"
								blockedMsg = fmt.Sprintf("外网安全门控未放行（%s），为防止意外回退宿主机直连已拦截请求；请完成安全检查或将该供应商设为「直连该接口」", formatEgressGateClosedMsg(gateErr))
							}
						}
					} else if proxyErr != nil {
						var gateErr interface{ GateClosed() bool }
						var cfgErr interface{ ProxyConfigured() bool }
						if errors.As(proxyErr, &gateErr) && gateErr.GateClosed() {
							blockedType = "egress_gate_closed"
							blockedMsg = fmt.Sprintf("外网安全门控未放行（%s），为防止意外回退宿主机直连已拦截请求；请完成安全检查或将该供应商设为「直连该接口」", proxyErr.Error())
						} else if errors.As(proxyErr, &cfgErr) && cfgErr.ProxyConfigured() {
							blockedType = "proxy_unavailable"
							blockedMsg = fmt.Sprintf("已配置托管代理但当前不可用（%s），为防止意外回退宿主机直连已拦截请求；请恢复代理或将该供应商设为「直连该接口」", proxyErr.Error())
						}
					}
				} else if b.egressGateCheck != nil {
					if gateErr := b.egressGateCheck(r.Context()); gateErr != nil {
						blockedType = "egress_gate_closed"
						blockedMsg = fmt.Sprintf("外网安全门控未放行（%s），为防止意外回退宿主机直连已拦截请求；请完成安全检查或将该供应商设为「直连该接口」", formatEgressGateClosedMsg(gateErr))
					}
				}
				if blockedMsg != "" {
					if cfg.transport != nil {
						cfg.transport.CloseIdleConnections()
					}
					writeAnthropicJSONError(w, http.StatusServiceUnavailable, blockedType, blockedMsg)
					return
				}
			}
		}
	}

	cfg.proxy.ServeHTTP(w, r)
}

func shouldRewriteModelBody(r *http.Request) bool {
	if r == nil || r.Method != http.MethodPost || r.Body == nil || r.Body == http.NoBody {
		return false
	}
	ct := strings.ToLower(strings.TrimSpace(r.Header.Get("Content-Type")))
	if !strings.HasPrefix(ct, "application/json") {
		return false
	}
	p := strings.TrimRight(strings.TrimSpace(r.URL.Path), "/")
	return strings.HasSuffix(p, "/messages") || strings.HasSuffix(p, "/messages/count_tokens")
}

func rewriteRequestBodyModel(r *http.Request, targetModel string, preserveModels map[string]bool) error {
	raw, err := io.ReadAll(r.Body)
	_ = r.Body.Close()
	if err != nil {
		return err
	}
	out := raw
	var obj map[string]json.RawMessage
	if len(bytes.TrimSpace(raw)) > 0 && json.Unmarshal(raw, &obj) == nil {
		if modelRaw, ok := obj["model"]; ok {
			var curModel string
			if json.Unmarshal(modelRaw, &curModel) == nil && curModel != "" && curModel != targetModel && !preserveModels[curModel] {
				if encoded, mErr := json.Marshal(targetModel); mErr == nil {
					obj["model"] = encoded
					if rewritten, rErr := json.Marshal(obj); rErr == nil {
						out = rewritten
					}
				}
			}
		}
	}
	r.Body = io.NopCloser(bytes.NewReader(out))
	r.ContentLength = int64(len(out))
	r.Header.Set("Content-Length", strconv.Itoa(len(out)))
	r.Header.Del("Transfer-Encoding")
	return nil
}

func (b *HostBridge) buildConfig(provider StoredProvider, target ParsedTarget, bridgeToken, modelOverride string, preserveModels map[string]bool, selfPort int) *bridgeConfig {
	var forbidden []int
	if b.forbiddenPorts != nil {
		forbidden = b.forbiddenPorts()
	}
	var egressDialer EgressDialer
	if b.useHASockEgress && b.guest != nil {
		guest := b.guest
		egressDialer = func(ctx context.Context, _ string, addr string) (net.Conn, error) {
			instDir := strings.TrimSpace(guest.InstanceDir())
			if instDir == "" {
				return nil, errHASockUnavailable
			}
			haSock := filepath.Join(instDir, vzengine.HostAgentSock)
			st, err := os.Stat(haSock)
			if err != nil || st.IsDir() {
				return nil, errHASockUnavailable
			}
			return dialEgressViaHASock(ctx, haSock, "", addr)
		}
	}
	tr, _ := buildUpstreamTransport(transportOptions{
		Target:          target,
		NetworkMode:     provider.NetworkMode,
		SelfPort:        selfPort,
		ForbiddenPorts:  forbidden,
		ProxyResolver:   b.proxyResolver,
		NetworkPaused:   b.networkPaused,
		EgressGateCheck: b.egressGateCheck,
		EgressDialer:    egressDialer,
		IPLookup:        b.ipLookup,
		TLSConfig:       b.tlsConfig,
	})

	apiKey := strings.TrimSpace(provider.APIKey)
	authMode := provider.AuthMode
	providerID := provider.ID

	rp := &httputil.ReverseProxy{
		Transport:     tr,
		FlushInterval: -1, // Immediate flush for Anthropic SSE event streams.
		BufferPool:    core.ProxyBufferPool(),
		Rewrite: func(pr *httputil.ProxyRequest) {
			joinedPath, err := joinUpstreamPath(target.URL.Path, pr.In.URL.Path)
			if err != nil {
				joinedPath = pr.In.URL.Path
			}
			pr.Out.URL.Scheme = target.URL.Scheme
			pr.Out.URL.Host = target.URL.Host
			pr.Out.Host = target.URL.Host
			pr.Out.URL.Path = joinedPath
			pr.Out.URL.RawPath = ""
			pr.Out.URL.RawQuery = pr.In.URL.RawQuery

			// Strip guest-supplied auth, upgrade, and forwarding headers before injecting real host credential.
			pr.Out.Header.Del("Authorization")
			pr.Out.Header.Del("X-Api-Key")
			pr.Out.Header.Del("Proxy-Authorization")
			pr.Out.Header.Del("Cookie")
			pr.Out.Header.Del("Forwarded")
			pr.Out.Header.Del("X-Forwarded-For")
			pr.Out.Header.Del("X-Forwarded-Host")
			pr.Out.Header.Del("X-Forwarded-Proto")
			pr.Out.Header.Del("Upgrade")
			pr.Out.Header.Del("Sec-WebSocket-Key")
			pr.Out.Header.Del("Sec-WebSocket-Version")
			pr.Out.Header.Del("Sec-WebSocket-Protocol")
			pr.Out.Header.Del("Sec-WebSocket-Extensions")
			if hasUpgradeRequest(pr.Out.Header) {
				pr.Out.Header.Del("Connection")
			}

			if apiKey != "" {
				if authMode == AuthModeAPIKey {
					pr.Out.Header.Set("x-api-key", apiKey)
				} else {
					pr.Out.Header.Set("Authorization", "Bearer "+apiKey)
				}
			}
		},
		ModifyResponse: func(resp *http.Response) error {
			if resp.Request != nil && (errors.Is(context.Cause(resp.Request.Context()), errBridgeBodyTimeout) || bodyTimeoutFromContext(resp.Request.Context()).isTimedOut()) {
				return errBridgeBodyTimeout
			}
			// Strip upstream Set-Cookie headers as defense-in-depth against tracking cookies.
			resp.Header.Del("Set-Cookie")
			// Never forward cross-origin 3xx Location redirects to the isolated guest.
			if resp.StatusCode >= 300 && resp.StatusCode < 400 {
				if loc := strings.TrimSpace(resp.Header.Get("Location")); loc != "" {
					resolved, parseErr := target.URL.Parse(loc)
					if parseErr != nil || !SameOrigin(target.NormalizedURL, resolved.String()) {
						return errors.New("安全拦截：上游返回了跨源重定向地址，已拒绝转发以保护隔离边界")
					}
					resp.Header.Set("Location", resolved.RequestURI())
				}
			}
			return nil
		},
		ErrorHandler: func(w http.ResponseWriter, r *http.Request, err error) {
			if errors.Is(err, errBridgeBodyTimeout) || errors.Is(context.Cause(r.Context()), errBridgeBodyTimeout) || bodyTimeoutFromContext(r.Context()).isTimedOut() {
				w.Header().Set("Connection", "close")
				writeAnthropicJSONError(w, http.StatusRequestTimeout, "request_timeout", "request body read timed out")
				return
			}
			if errors.Is(err, context.Canceled) {
				return
			}
			var maxBytesErr *http.MaxBytesError
			if errors.As(err, &maxBytesErr) {
				writeAnthropicJSONError(w, http.StatusRequestEntityTooLarge, "invalid_request_error", "request body exceeds 64 MiB limit")
				return
			}
			safeMsg := scrubSecret(scrubSecret(err.Error(), apiKey), bridgeToken)
			b.logger.Warn("provider bridge upstream error",
				slog.String("provider_id", providerID),
				slog.String("path", sanitizeBridgeLogPath(r.URL.Path)),
				slog.String("error", safeMsg),
			)
			userMsg := "宿主机供应商桥接请求失败，请检查上游地址、网络状态或代理设置"
			if isCleanUserMessage(safeMsg) {
				userMsg = safeMsg
			}
			writeAnthropicJSONError(w, http.StatusBadGateway, "upstream_error", userMsg)
		},
	}

	var preserveCopy map[string]bool
	if len(preserveModels) > 0 {
		preserveCopy = make(map[string]bool, len(preserveModels))
		for k, v := range preserveModels {
			if v {
				preserveCopy[k] = true
			}
		}
	}

	return &bridgeConfig{
		providerID:     providerID,
		target:         target,
		networkMode:    provider.NetworkMode,
		authMode:       authMode,
		apiKey:         apiKey,
		bridgeToken:    bridgeToken,
		modelOverride:  strings.TrimSpace(modelOverride),
		preserveModels: preserveCopy,
		transport:      tr,
		proxy:          rp,
	}
}

// Configure starts the host loopback HTTP server if needed, swaps in the new
// single-origin upstream config & bridge token, and ensures the SSH reverse tunnel is up
// when startTunnel is true.
func (b *HostBridge) Configure(ctx context.Context, provider StoredProvider, target ParsedTarget, bridgeToken string, startTunnel bool) error {
	return b.ConfigureWithModelOverride(ctx, provider, target, bridgeToken, "", nil, startTunnel)
}

// ConfigureWithModelOverride behaves like Configure while optionally rewriting top-level
// JSON "model" fields on /messages requests for zero-restart live model hot-switching.
func (b *HostBridge) ConfigureWithModelOverride(ctx context.Context, provider StoredProvider, target ParsedTarget, bridgeToken, modelOverride string, preserveModels map[string]bool, startTunnel bool) error {
	b.mu.Lock()
	if b.closed {
		b.mu.Unlock()
		return errors.New("供应商桥接服务已关闭")
	}
	if b.listener == nil {
		ln, err := net.Listen("tcp4", "127.0.0.1:0")
		if err != nil {
			b.mu.Unlock()
			b.logger.Warn("start host provider bridge listener failed", slog.Any("err", err))
			return errors.New("无法启动宿主机供应商桥接监听，请检查本机回环网络设置后重试")
		}
		tcpAddr := ln.Addr().(*net.TCPAddr)
		srv := &http.Server{
			Handler:           b,
			MaxHeaderBytes:    maxBridgeHeaderBytes,
			ReadHeaderTimeout: bridgeReadHeaderTimeout,
			IdleTimeout:       90 * time.Second,
			// WriteTimeout must remain 0 so long-lived SSE streaming responses never abort;
			// request body read deadlines are enforced per-request via deadlineBodyReader.
		}
		done := make(chan struct{})
		b.listener = ln
		b.server = srv
		b.serverDone = done
		b.hostAddr = ln.Addr().String()
		b.hostPort = tcpAddr.Port
		go func() {
			defer close(done)
			_ = srv.Serve(ln)
		}()
	}
	hostAddr := b.hostAddr
	hostPort := b.hostPort
	b.mu.Unlock()

	nextCfg := b.buildConfig(provider, target, bridgeToken, modelOverride, preserveModels, hostPort)
	prevCfg := b.active.Swap(nextCfg)
	if prevCfg != nil && prevCfg.transport != nil {
		prevCfg.transport.CloseIdleConnections()
	}

	if !startTunnel {
		return nil
	}
	return b.ensureTunnel(ctx, hostAddr)
}

// ActiveModelOverride returns the active live hot-switch model override (if any).
func (b *HostBridge) ActiveModelOverride() (string, map[string]bool) {
	cfg := b.active.Load()
	if cfg == nil {
		return "", nil
	}
	return cfg.modelOverride, cfg.preserveModels
}

// HostAddr returns the host loopback address ("127.0.0.1:<port>") when listening.
func (b *HostBridge) HostAddr() string {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.hostAddr
}

// HostPort returns the host loopback port currently bound by the bridge, or 0 if stopped.
func (b *HostBridge) HostPort() int {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.hostPort
}

type bridgeSnapshot struct {
	cfg *bridgeConfig
}

func (b *HostBridge) snapshotConfig() bridgeSnapshot {
	return bridgeSnapshot{cfg: b.active.Load()}
}

func (b *HostBridge) restoreConfig(snap bridgeSnapshot) {
	if snap.cfg == nil {
		b.Stop()
		return
	}
	prev := b.active.Swap(snap.cfg)
	if prev != nil && prev != snap.cfg && prev.transport != nil {
		prev.transport.CloseIdleConnections()
	}
}

// ActiveToken returns the currently configured ephemeral bridge token (if active).
func (b *HostBridge) ActiveToken() string {
	cfg := b.active.Load()
	if cfg == nil {
		return ""
	}
	return cfg.bridgeToken
}

// ActiveProviderID returns the provider ID currently configured on the bridge.
func (b *HostBridge) ActiveProviderID() string {
	cfg := b.active.Load()
	if cfg == nil {
		return ""
	}
	return cfg.providerID
}

// Status reports whether the host bridge (and SSH reverse tunnel when configured) is running.
func (b *HostBridge) Status() (running bool, lastErr string) {
	b.mu.Lock()
	defer b.mu.Unlock()
	if b.listener == nil || b.active.Load() == nil {
		return false, b.tunnelErr
	}
	if b.tunnelStarter != nil || b.guest != nil {
		return b.tunnelConnected, b.tunnelErr
	}
	return true, ""
}

// TunnelSupervised reports whether the bridge already has a live tunnel supervisor
// managing initial connection or automatic transient reconnection for the active token.
func (b *HostBridge) TunnelSupervised() bool {
	b.mu.Lock()
	defer b.mu.Unlock()
	if b.listener == nil || b.active.Load() == nil {
		return false
	}
	if b.tunnelStarter == nil && b.guest == nil {
		return true
	}
	return b.tunnelCancel != nil
}

// CloseIdleConnections drops pooled upstream HTTP connections so exit-node changes
// and wake-from-sleep transitions immediately dial fresh connections.
func (b *HostBridge) CloseIdleConnections() {
	if cfg := b.active.Load(); cfg != nil && cfg.transport != nil {
		cfg.transport.CloseIdleConnections()
	}
}

func isCleanUserMessage(msg string) bool {
	trimmed := strings.TrimSpace(msg)
	if trimmed == "" {
		return false
	}
	for _, marker := range []string{"dial tcp", "lookup ", "x509:", "tls:", "EOF", "connection refused", "context deadline", "exit status", "ssh:", "socks5"} {
		if strings.Contains(trimmed, marker) {
			return false
		}
	}
	for _, r := range trimmed {
		if r >= 0x4e00 && r <= 0x9fff {
			return true
		}
	}
	return false
}

func (b *HostBridge) ensureTunnel(ctx context.Context, hostAddr string) error {
	b.mu.Lock()
	if b.closed {
		b.mu.Unlock()
		return errors.New("供应商桥接服务已关闭")
	}
	if b.tunnelConnected && b.tunnelCancel != nil {
		b.mu.Unlock()
		return nil
	}
	// Cancel any stale/reconnecting supervisor before starting a fresh one.
	prevCancel := b.tunnelCancel
	prevDone := b.tunnelDone
	b.tunnelCancel = nil
	b.tunnelDone = nil
	b.tunnelConnected = false
	b.mu.Unlock()

	if prevCancel != nil {
		prevCancel()
	}
	if prevDone != nil {
		<-prevDone
	}

	starter := b.tunnelStarter
	if starter == nil {
		if b.guest == nil {
			// No guest executor attached (e.g. unit test without guest): host listener alone is ready.
			b.mu.Lock()
			b.tunnelConnected = true
			b.tunnelErr = ""
			b.mu.Unlock()
			return nil
		}
		starter = b.startSSHTunnel
	}

	baseCtx := context.Background()
	if b.runtime != nil && b.runtime.LifetimeContext() != nil {
		baseCtx = b.runtime.LifetimeContext()
	}
	tunnelCtx, tunnelCancel := context.WithCancel(baseCtx)
	tunnelDone := make(chan struct{})
	firstReady := make(chan error, 1)

	b.mu.Lock()
	if b.closed {
		b.mu.Unlock()
		tunnelCancel()
		close(tunnelDone)
		return errors.New("供应商桥接服务已关闭")
	}
	b.tunnelCancel = tunnelCancel
	b.tunnelDone = tunnelDone
	b.mu.Unlock()

	go b.superviseTunnel(tunnelCtx, tunnelDone, starter, hostAddr, firstReady)

	select {
	case err := <-firstReady:
		if err != nil {
			tunnelCancel()
			<-tunnelDone
			b.mu.Lock()
			if b.tunnelDone == tunnelDone {
				b.tunnelCancel = nil
				b.tunnelDone = nil
				b.tunnelConnected = false
			}
			b.mu.Unlock()
		}
		return err
	case <-ctx.Done():
		tunnelCancel()
		<-tunnelDone
		b.mu.Lock()
		if b.tunnelDone == tunnelDone {
			b.tunnelCancel = nil
			b.tunnelDone = nil
			b.tunnelConnected = false
		}
		b.mu.Unlock()
		return ctx.Err()
	}
}

func (b *HostBridge) superviseTunnel(
	ctx context.Context,
	done chan struct{},
	starter TunnelStarter,
	hostAddr string,
	firstReady chan<- error,
) {
	defer close(done)
	notifiedFirst := false
	backoff := time.Second

	for {
		if ctx.Err() != nil {
			if !notifiedFirst {
				firstReady <- ctx.Err()
			}
			return
		}
		if b.runtime != nil && !b.runtime.IsVMRunning() {
			b.mu.Lock()
			b.tunnelConnected = false
			b.mu.Unlock()
			if !notifiedFirst {
				firstReady <- errors.New("隔离环境未运行")
			}
			return
		}

		handle, err := starter(ctx, GuestBridgePort, hostAddr)
		if err != nil {
			b.mu.Lock()
			b.tunnelConnected = false
			b.tunnelErr = err.Error()
			b.mu.Unlock()
			if !notifiedFirst {
				firstReady <- err
				return
			}
			select {
			case <-ctx.Done():
				return
			case <-time.After(backoff):
				backoff = min(backoff*2, 5*time.Second)
				continue
			}
		}

		backoff = time.Second
		b.mu.Lock()
		b.tunnelConnected = true
		b.tunnelErr = ""
		b.mu.Unlock()
		if !notifiedFirst {
			notifiedFirst = true
			firstReady <- nil
		} else {
			// Tunnel recovered after transient disconnect or host sleep/wake:
			// flush stale upstream keepalive sockets.
			b.CloseIdleConnections()
		}

		stopHandle := context.AfterFunc(ctx, func() {
			_ = handle.Close()
		})
		waitErr := handle.Wait()
		stopHandle()
		_ = handle.Close()

		b.mu.Lock()
		b.tunnelConnected = false
		if waitErr != nil && ctx.Err() == nil {
			b.tunnelErr = waitErr.Error()
		}
		b.mu.Unlock()

		if ctx.Err() != nil {
			return
		}
		if b.runtime != nil && !b.runtime.IsVMRunning() {
			return
		}
		select {
		case <-ctx.Done():
			return
		case <-time.After(backoff):
			backoff = min(backoff*2, 5*time.Second)
		}
	}
}

const (
	tunnelGracefulEOFTimeout       = 3 * time.Second
	tunnelGracefulTerminateTimeout = 1 * time.Second
	tunnelProcessMarker            = "ladybox-provider-tunnel"
	tunnelRemoteCommand            = `exec /bin/bash --noprofile --norc -c 'printf "READY\n"; exec -a ladybox-provider-tunnel cat >/dev/null'`
)

type sshTunnelHandle struct {
	cancel          context.CancelFunc
	proc            *os.Process
	stdin           io.WriteCloser
	done            chan struct{}
	waitErr         error
	gracefulTimeout time.Duration
	closeMu         sync.Mutex
	closed          bool
}

func (h *sshTunnelHandle) Wait() error {
	<-h.done
	return h.waitErr
}

func (h *sshTunnelHandle) Close() error {
	h.closeMu.Lock()
	if h.closed {
		h.closeMu.Unlock()
		return nil
	}
	h.closed = true
	h.closeMu.Unlock()

	defer h.cancel()

	// Stage 1: Close stdin and wait for OpenSSH to flush SSH_MSG_CHANNEL_EOF so the
	// remote `cat >/dev/null` exits cleanly and guest sshd immediately releases port 18970.
	if h.stdin != nil {
		_ = h.stdin.Close()
	}
	eofTimeout := h.gracefulTimeout
	if eofTimeout <= 0 {
		eofTimeout = tunnelGracefulEOFTimeout
	}
	eofTimer := time.NewTimer(eofTimeout)
	select {
	case <-h.done:
		eofTimer.Stop()
		return nil
	case <-eofTimer.C:
	}

	// Stage 2: Request graceful client termination before resorting to SIGKILL.
	if h.proc != nil {
		_ = h.proc.Signal(os.Interrupt)
		termTimer := time.NewTimer(tunnelGracefulTerminateTimeout)
		select {
		case <-h.done:
			termTimer.Stop()
			return nil
		case <-termTimer.C:
		}
	}

	// Stage 3: Hard-kill fallback via command context cancellation.
	h.cancel()
	<-h.done
	return nil
}

func replaceQuietWithErrorLogLevel(args []string) []string {
	if len(args) <= 1 {
		return args
	}
	out := make([]string, 0, len(args)+1)
	out = append(out, args[0])
	stop := false
	for _, arg := range args[1:] {
		if arg == "--" {
			stop = true
		}
		if !stop && arg == "-q" {
			out = append(out, "-o", "LogLevel=ERROR")
			continue
		}
		out = append(out, arg)
	}
	return out
}

const vsockReverseWatchdogInterval = 10 * time.Second

type vsockReverseTunnelHandle struct {
	haSock   string
	hostAddr string
	done     chan struct{}
	closeMu  sync.Mutex
	closed   bool
	waitErr  error
}

func (h *vsockReverseTunnelHandle) Wait() error {
	<-h.done
	h.closeMu.Lock()
	err := h.waitErr
	h.closeMu.Unlock()
	return err
}

func (h *vsockReverseTunnelHandle) fail(err error) {
	h.closeMu.Lock()
	if h.closed {
		h.closeMu.Unlock()
		return
	}
	h.closed = true
	h.waitErr = err
	h.closeMu.Unlock()
	close(h.done)
}

func (h *vsockReverseTunnelHandle) Close() error {
	h.closeMu.Lock()
	if h.closed {
		h.closeMu.Unlock()
		return nil
	}
	h.closed = true
	h.closeMu.Unlock()
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	_ = vzengine.SetVsockReverseTarget(ctx, h.haSock, "")
	cancel()
	close(h.done)
	return nil
}

func (b *HostBridge) tryStartVsockReverseTunnel(ctx context.Context, guestPort int, hostAddr string) (TunnelHandle, bool) {
	if b.guest == nil || guestPort != int(vzengine.VsockPortHostBridge) {
		return nil, false
	}
	instDir := strings.TrimSpace(b.guest.InstanceDir())
	if instDir == "" {
		return nil, false
	}
	haSock := filepath.Join(instDir, vzengine.HostAgentSock)
	if _, err := os.Stat(haSock); err != nil {
		return nil, false
	}
	checkCtx, cancel := context.WithTimeout(ctx, 1500*time.Millisecond)
	st, err := vzengine.QueryDaemonStatus(checkCtx, haSock)
	cancel()
	if err != nil || st == nil || !st.Running || !st.VsockReady {
		return nil, false
	}
	setCtx, setCancel := context.WithTimeout(ctx, 2*time.Second)
	err = vzengine.SetVsockReverseTarget(setCtx, haSock, hostAddr)
	setCancel()
	if err != nil {
		return nil, false
	}
	h := &vsockReverseTunnelHandle{
		haSock:   haSock,
		hostAddr: hostAddr,
		done:     make(chan struct{}),
	}
	go func() {
		ticker := time.NewTicker(vsockReverseWatchdogInterval)
		defer ticker.Stop()
		for {
			select {
			case <-ctx.Done():
				_ = h.Close()
				return
			case <-h.done:
				return
			case <-ticker.C:
				qCtx, qCancel := context.WithTimeout(ctx, 2*time.Second)
				cur, qErr := vzengine.QueryDaemonStatus(qCtx, haSock)
				qCancel()
				if qErr != nil || cur == nil || !cur.Running || !cur.VsockReady {
					h.fail(errors.New("vsock 反向桥接守护进程状态异常"))
					return
				}
				curTarget := strings.TrimSpace(cur.ReverseTarget)
				if curTarget == "" && cur.ReverseTargets != nil {
					curTarget = strings.TrimSpace(cur.ReverseTargets[vzengine.VsockPortHostBridge])
				}
				if curTarget != hostAddr {
					reCtx, reCancel := context.WithTimeout(ctx, 2*time.Second)
					reErr := vzengine.SetVsockReverseTarget(reCtx, haSock, hostAddr)
					reCancel()
					if reErr != nil {
						h.fail(reErr)
						return
					}
				}
			}
		}
	}()
	return h, true
}

func (b *HostBridge) startSSHTunnel(ctx context.Context, guestPort int, hostAddr string) (TunnelHandle, error) {
	if handle, ok := b.tryStartVsockReverseTunnel(ctx, guestPort, hostAddr); ok {
		return handle, nil
	}
	handle, err := b.startSSHTunnelOnce(ctx, guestPort, hostAddr)
	if err == nil || ctx.Err() != nil || b.guest == nil {
		return handle, err
	}
	// Best-effort crash-recovery: if an orphan tunnel from a hard-killed host still
	// holds guest 127.0.0.1:18970, reap only our tagged helper process and retry once.
	cleanCtx, cancel := context.WithTimeout(ctx, 4*time.Second)
	_, _ = b.guest.GuestQuick(cleanCtx, "pkill -u \"$(id -u)\" -f '"+tunnelProcessMarker+"' 2>/dev/null || true")
	cancel()
	select {
	case <-ctx.Done():
		return nil, ctx.Err()
	case <-time.After(150 * time.Millisecond):
	}
	retryHandle, retryErr := b.startSSHTunnelOnce(ctx, guestPort, hostAddr)
	if retryErr == nil {
		return retryHandle, nil
	}
	return nil, err
}

func (b *HostBridge) startSSHTunnelOnce(ctx context.Context, guestPort int, hostAddr string) (TunnelHandle, error) {
	if b.guest == nil {
		return nil, errors.New("工作区命令执行器不可用")
	}
	// Intentionally decouple the ssh child process context from ctx so cancelling the
	// supervisor triggers graceful stdin-EOF shutdown in sshTunnelHandle.Close() instead
	// of an immediate exec.CommandContext SIGKILL that strands guest sshd-session on :18970.
	cmdCtx, cmdCancel := context.WithCancel(context.Background())
	forward := fmt.Sprintf("127.0.0.1:%d:%s", guestPort, hostAddr)
	cmd := b.guest.SSHCommandWithForwarding(
		cmdCtx,
		"-o", "ControlMaster=no",
		"-o", "ControlPersist=no",
		"-o", "ExitOnForwardFailure=yes",
		"-o", "ServerAliveInterval=15",
		"-o", "ServerAliveCountMax=2",
		"-R", forward,
		"-T", b.guest.SSHTarget(),
		"--", tunnelRemoteCommand,
	)
	if cmd == nil {
		cmdCancel()
		return nil, errors.New("SSH 反向转发命令不可用")
	}
	cmd.Args = replaceQuietWithErrorLogLevel(cmd.Args)

	stdin, err := cmd.StdinPipe()
	if err != nil {
		cmdCancel()
		return nil, err
	}
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		_ = stdin.Close()
		cmdCancel()
		return nil, err
	}
	var stderr core.FileControlStderr
	cmd.Stderr = &stderr

	if err := cmd.Start(); err != nil {
		_ = stdin.Close()
		cmdCancel()
		b.logger.Warn("start provider bridge ssh tunnel failed", slog.Any("err", err))
		return nil, errors.New("无法启动宿主机桥接隧道，请确认隔离环境运行正常后重试")
	}

	readyCh := make(chan error, 1)
	go func() {
		scanner := bufio.NewScanner(stdout)
		for scanner.Scan() {
			if strings.TrimSpace(scanner.Text()) == "READY" {
				readyCh <- nil
				// Drain remaining stdout so remote process never blocks on SIGPIPE.
				_, _ = io.Copy(io.Discard, stdout)
				return
			}
		}
		if scanErr := scanner.Err(); scanErr != nil {
			readyCh <- scanErr
			return
		}
		readyCh <- io.EOF
	}()

	handle := &sshTunnelHandle{
		cancel: cmdCancel,
		proc:   cmd.Process,
		stdin:  stdin,
		done:   make(chan struct{}),
	}
	go func() {
		handle.waitErr = cmd.Wait()
		close(handle.done)
	}()

	startupTimer := time.NewTimer(10 * time.Second)
	defer startupTimer.Stop()

	select {
	case err := <-readyCh:
		if err != nil {
			_ = handle.Close()
			b.logger.Warn("provider bridge ssh tunnel failed to establish", slog.String("stderr", strings.TrimSpace(stderr.String())), slog.Any("err", err))
			return nil, errors.New("宿主机桥接隧道未能建立，请确认隔离环境运行正常后重试")
		}
		return handle, nil
	case <-handle.done:
		_ = handle.Close()
		b.logger.Warn("provider bridge ssh tunnel exited during startup", slog.String("stderr", strings.TrimSpace(stderr.String())), slog.Any("err", handle.waitErr))
		return nil, errors.New("宿主机桥接隧道启动时提前退出，请稍后重试")
	case <-startupTimer.C:
		_ = handle.Close()
		return nil, errors.New("宿主机桥接隧道建立超时")
	case <-ctx.Done():
		_ = handle.Close()
		return nil, ctx.Err()
	}
}

// StopTunnel tears down the guest SSH reverse tunnel while leaving the host bridge stoppable/reusable.
func (b *HostBridge) StopTunnel() {
	b.mu.Lock()
	cancel := b.tunnelCancel
	done := b.tunnelDone
	b.tunnelCancel = nil
	b.tunnelDone = nil
	b.tunnelConnected = false
	b.tunnelErr = ""
	b.mu.Unlock()

	if cancel != nil {
		cancel()
	}
	if done != nil {
		<-done
	}
}

// Stop shuts down both the SSH reverse tunnel and the host loopback bridge HTTP server.
// The bridge can be started again on a subsequent Activate call.
func (b *HostBridge) Stop() {
	b.StopTunnel()

	prevCfg := b.active.Swap(nil)
	if prevCfg != nil && prevCfg.transport != nil {
		prevCfg.transport.CloseIdleConnections()
	}

	b.mu.Lock()
	srv := b.server
	ln := b.listener
	done := b.serverDone
	b.server = nil
	b.listener = nil
	b.serverDone = nil
	b.hostAddr = ""
	b.hostPort = 0
	b.tunnelErr = ""
	b.mu.Unlock()

	if srv != nil {
		_ = srv.Close()
	}
	if ln != nil {
		_ = ln.Close()
	}
	if done != nil {
		<-done
	}
}

// Close permanently stops the bridge and prevents future restarts.
func (b *HostBridge) Close() error {
	b.mu.Lock()
	b.closed = true
	b.mu.Unlock()
	b.Stop()
	return nil
}
