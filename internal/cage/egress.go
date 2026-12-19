package cage

import (
	"bufio"
	"bytes"
	"context"
	"crypto/tls"
	"encoding/base64"
	"encoding/binary"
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
	"github.com/sylvinus/agent-vm/internal/netguard"
	"github.com/sylvinus/agent-vm/internal/usererror"
	"golang.org/x/net/proxy"
)

const (
	maxDNSHostsPerIP          = 32
	maxForwardDNSCacheEntries = 512
	minForwardDNSCacheTTL     = 15 * time.Second
	maxForwardDNSCacheTTL     = 300 * time.Second
)

type dnsHostEntry struct {
	host      string
	hosts     map[string]time.Time
	ambiguous bool
	expires   time.Time
}

type dnsCacheKey struct {
	qname  string
	qtype  uint16
	qclass uint16
}

type dnsCacheEntry struct {
	wire    []byte
	expires time.Time
}

var connectReaderPool = sync.Pool{
	New: func() any {
		return bufio.NewReaderSize(nil, 4096)
	},
}

func acquireConnectReader(r io.Reader) *bufio.Reader {
	br := connectReaderPool.Get().(*bufio.Reader)
	br.Reset(r)
	return br
}

func releaseConnectReader(br *bufio.Reader) {
	if br == nil {
		return
	}
	br.Reset(nil)
	connectReaderPool.Put(br)
}

// defaultPublicEgressPolicy is an immutable public-internet-only netguard
// policy (Open=false, no Allow exceptions, no Domain restrictions) used as a
// safe fallback for zero-value Egress helpers (such as AccountEgressRouter.Allows).
var defaultPublicEgressPolicy = netguard.PublicOnly()

// newPublicEgressPolicy explicitly constructs the default public-internet-only
// egress policy (blocking loopback, RFC1918, link-local, metadata, CGNAT, host
// interfaces, and other reserved ranges) instead of relying on an embedded
// zero-value netguard.Policy struct.
func newPublicEgressPolicy() *netguard.Policy {
	return netguard.PublicOnly()
}

// Egress has one upstream and no direct fallback. It lives in the hostagent,
// outside the VM. The guest never receives the upstream credentials.
type Egress struct {
	upstream  *url.URL
	dnsURL    string
	dnsHostIP netip.Addr
	client    *http.Client
	public    *netguard.Policy
	connect   proxy.ContextDialer
	dnsMu     sync.Mutex
	dnsHosts  map[netip.Addr]dnsHostEntry
	dnsCache  map[dnsCacheKey]dnsCacheEntry
	dnsNow    func() time.Time
}

func (e *Egress) publicPolicy() *netguard.Policy {
	if e != nil && e.public != nil {
		return e.public
	}
	return defaultPublicEgressPolicy
}

// The SOCKS handshake runs on our socket so TCP half-close remains available
// to the relay after authentication. DialContext returns a net.Conn wrapper.
type socksHandshaker interface {
	DialWithConn(context.Context, net.Conn, string, string) (net.Addr, error)
}

func NewEgress(c Config) (*Egress, error) {
	if err := c.Validate(); err != nil {
		return nil, err
	}
	u, _ := url.Parse(c.ProxyURL)
	var dnsHostIP netip.Addr
	if du, err := url.Parse(c.DNSURL); err == nil {
		dnsHostIP, _ = netip.ParseAddr(du.Hostname())
	}
	e := &Egress{
		upstream:  u,
		dnsURL:    c.DNSURL,
		dnsHostIP: dnsHostIP,
		public:    newPublicEgressPolicy(),
		connect:   &net.Dialer{Timeout: 20 * time.Second, KeepAlive: 30 * time.Second},
		dnsHosts:  make(map[netip.Addr]dnsHostEntry),
		dnsCache:  make(map[dnsCacheKey]dnsCacheEntry),
	}
	e.client = &http.Client{
		Timeout: 20 * time.Second,
		Transport: &http.Transport{
			Proxy:               nil,
			DialContext:         e.DialContext,
			ForceAttemptHTTP2:   true,
			MaxIdleConns:        16,
			MaxIdleConnsPerHost: 8,
			IdleConnTimeout:     90 * time.Second,
		},
		CheckRedirect: func(*http.Request, []*http.Request) error { return errors.New("DNS redirect refused") },
	}
	return e, nil
}

func (e *Egress) nowDNS() time.Time {
	if e.dnsNow != nil {
		return e.dnsNow()
	}
	return time.Now()
}

func isBlockedLocalDomain(name string) bool {
	n := strings.ToLower(strings.TrimSuffix(strings.TrimSpace(name), "."))
	return n == "" || !strings.Contains(n, ".") ||
		n == "localhost" || strings.HasSuffix(n, ".localhost") ||
		strings.HasSuffix(n, ".internal") || strings.HasSuffix(n, ".local") ||
		n == "in-addr.arpa" || strings.HasSuffix(n, ".in-addr.arpa") ||
		n == "ip6.arpa" || strings.HasSuffix(n, ".ip6.arpa") ||
		n == "home.arpa" || strings.HasSuffix(n, ".home.arpa")
}

func isAllASCIIDigits(s string) bool {
	if s == "" {
		return false
	}
	for i := 0; i < len(s); i++ {
		if s[i] < '0' || s[i] > '9' {
			return false
		}
	}
	return true
}

func isNumericIPv4Label(s string) bool {
	if isAllASCIIDigits(s) {
		return true
	}
	if len(s) > 2 && s[0] == '0' && (s[1] == 'x' || s[1] == 'X') {
		for i := 2; i < len(s); i++ {
			ch := s[i]
			if !((ch >= '0' && ch <= '9') || (ch >= 'a' && ch <= 'f') || (ch >= 'A' && ch <= 'F')) {
				return false
			}
		}
		return true
	}
	return false
}

func validProxyDomain(name string) bool {
	if len(name) == 0 || len(name) > 253 || isBlockedLocalDomain(name) {
		return false
	}
	if _, err := netip.ParseAddr(name); err == nil {
		return false
	}
	labels := strings.Split(name, ".")
	allNumeric := true
	for _, label := range labels {
		if len(label) == 0 || len(label) > 63 || label[0] == '-' || label[len(label)-1] == '-' {
			return false
		}
		for i := 0; i < len(label); i++ {
			ch := label[i]
			if !(ch >= 'a' && ch <= 'z' || ch >= '0' && ch <= '9' || ch == '-') {
				return false
			}
		}
		if !isNumericIPv4Label(label) {
			allNumeric = false
		}
	}
	// Reject non-standard numeric IPv4 shorthands (e.g. 0177.0.0.1, 127.1,
	// 0x7f.0.0.1, 0x7f.1, 2130706433) and all-numeric/hex TLDs that OS
	// resolvers or upstream proxies may parse as loopback/private IPv4 literals.
	if allNumeric || isNumericIPv4Label(labels[len(labels)-1]) {
		return false
	}
	return true
}

// ValidProxyDomain reports whether name is a safe public FQDN eligible for remote proxy resolution.
func ValidProxyDomain(name string) bool {
	return validProxyDomain(strings.ToLower(strings.TrimSuffix(strings.TrimSpace(name), ".")))
}

func (e *Egress) isAllowedDNSIP(ip netip.Addr) bool {
	if !ip.IsValid() {
		return false
	}
	unmapped := ip.Unmap().WithZone("")
	if !unmapped.IsValid() {
		return false
	}
	return e.publicPolicy().Allows("tcp", netip.AddrPortFrom(unmapped, 443))
}

func (e *Egress) filterDNSRecords(records []dns.RR) (filtered []dns.RR, blockedAddr bool) {
	if len(records) == 0 {
		return records, false
	}
	out := make([]dns.RR, 0, len(records))
	for _, rr := range records {
		switch rec := rr.(type) {
		case *dns.A:
			ip, ok := netip.AddrFromSlice(rec.A.To4())
			if !ok || !e.isAllowedDNSIP(ip) {
				blockedAddr = true
				continue
			}
		case *dns.AAAA:
			ip, ok := netip.AddrFromSlice(rec.AAAA.To16())
			if !ok || !e.isAllowedDNSIP(ip) {
				blockedAddr = true
				continue
			}
		}
		out = append(out, rr)
	}
	return out, blockedAddr
}

func (e *Egress) filterDNSResponse(q *dns.Msg, answer *dns.Msg) *dns.Msg {
	if answer == nil {
		return nil
	}
	filteredAns, blockedAns := e.filterDNSRecords(answer.Answer)
	// Reject any DNS response containing a loopback/private/link-local/reserved
	// answer record outright (including mixed public+private DNS rebinding replies).
	if blockedAns {
		refused := new(dns.Msg)
		refused.SetRcode(q, dns.RcodeNameError)
		return refused
	}
	answer.Answer = filteredAns
	answer.Ns, _ = e.filterDNSRecords(answer.Ns)
	answer.Extra, _ = e.filterDNSRecords(answer.Extra)
	return answer
}

func (e *Egress) recordDNSHost(qname string, answers []dns.RR) {
	if !validProxyDomain(qname) || len(answers) == 0 {
		return
	}
	now := time.Now()
	e.dnsMu.Lock()
	defer e.dnsMu.Unlock()
	if e.dnsHosts == nil {
		e.dnsHosts = make(map[netip.Addr]dnsHostEntry)
	}
	for _, rr := range answers {
		a, ok := rr.(*dns.A)
		if !ok {
			continue
		}
		ip, ok := netip.AddrFromSlice(a.A.To4())
		if !ok || !e.isAllowedDNSIP(ip) || ip == e.dnsHostIP {
			continue
		}
		ttl := max(60*time.Second, min(10*time.Minute, time.Duration(a.Hdr.Ttl)*time.Second))
		expires := now.Add(ttl)
		if existing, found := e.dnsHosts[ip]; found && now.Before(existing.expires) {
			if existing.ambiguous || existing.host != qname {
				hosts := existing.hosts
				if hosts == nil {
					hosts = make(map[string]time.Time, 2)
					if existing.host != "" {
						hosts[existing.host] = existing.expires
					}
				}
				for h, exp := range hosts {
					if !now.Before(exp) {
						delete(hosts, h)
					}
				}
				if _, exists := hosts[qname]; !exists && len(hosts) >= maxDNSHostsPerIP {
					var oldestHost string
					var oldestExp time.Time
					for h, exp := range hosts {
						if oldestHost == "" || exp.Before(oldestExp) {
							oldestHost = h
							oldestExp = exp
						}
					}
					if oldestHost != "" {
						delete(hosts, oldestHost)
					}
				}
				hosts[qname] = expires
				if existing.expires.After(expires) {
					expires = existing.expires
				}
				e.dnsHosts[ip] = dnsHostEntry{hosts: hosts, ambiguous: true, expires: expires}
				continue
			}
		}
		if len(e.dnsHosts) >= 2048 {
			for k, v := range e.dnsHosts {
				if !now.Before(v.expires) {
					delete(e.dnsHosts, k)
				}
			}
			if len(e.dnsHosts) >= 2048 {
				for k := range e.dnsHosts {
					delete(e.dnsHosts, k)
					break
				}
			}
		}
		e.dnsHosts[ip] = dnsHostEntry{host: qname, expires: expires}
	}
}

func (e *Egress) restoreDestinationHost(addr string) (target string, allowedHosts map[string]struct{}, ambiguous bool, port string) {
	host, p, err := net.SplitHostPort(addr)
	if err != nil {
		return addr, nil, false, ""
	}
	ip, err := netip.ParseAddr(host)
	if err != nil || !ip.Is4() || ip == e.dnsHostIP {
		return addr, nil, false, p
	}
	now := time.Now()
	e.dnsMu.Lock()
	entry, ok := e.dnsHosts[ip]
	if ok && !now.Before(entry.expires) {
		delete(e.dnsHosts, ip)
		ok = false
	}
	var allowed map[string]struct{}
	if ok && entry.ambiguous {
		allowed = make(map[string]struct{}, len(entry.hosts))
		for h, exp := range entry.hosts {
			if now.Before(exp) {
				allowed[h] = struct{}{}
			} else {
				delete(entry.hosts, h)
			}
		}
	}
	e.dnsMu.Unlock()
	if !ok {
		return addr, nil, false, p
	}
	if entry.ambiguous {
		return addr, allowed, true, p
	}
	if entry.host == "" {
		return addr, nil, false, p
	}
	return net.JoinHostPort(entry.host, p), nil, false, p
}

func (e *Egress) Allows(network string, dst netip.AddrPort) bool {
	// UDP and ICMP have no fallback. Guest DNS uses the dedicated DoH path.
	if network != "tcp" {
		return false
	}
	addr := dst.Addr().Unmap()
	if !addr.Is4() {
		return false
	}
	return e.publicPolicy().Allows(network, dst)
}

type bufferedConn struct {
	net.Conn
	reader *bufio.Reader
}

func (c *bufferedConn) Read(p []byte) (int, error) {
	if c.reader == nil {
		return c.Conn.Read(p)
	}
	n, err := c.reader.Read(p)
	if c.reader.Buffered() == 0 {
		releaseConnectReader(c.reader)
		c.reader = nil
	}
	return n, err
}

func (c *bufferedConn) CloseWrite() error { return closeWrite(c.Conn) }

func closeWrite(c net.Conn) error {
	if w, ok := c.(interface{ CloseWrite() error }); ok {
		return w.CloseWrite()
	}
	return errors.ErrUnsupported
}

func proxyConnectionError(ctx context.Context, action string, err error) error {
	// Closing a stalled handshake on cancellation can report net.ErrClosed.
	// Preserve the operation deadline so exit monitoring can classify a timeout.
	if ctx.Err() != nil {
		err = ctx.Err()
	} else if deadline, ok := ctx.Deadline(); ok && !time.Now().Before(deadline) {
		// The socket deadline can fire before the context timer publishes Err.
		var timeout net.Error
		if errors.As(err, &timeout) && timeout.Timeout() {
			err = errors.Join(context.DeadlineExceeded, err)
		}
	}
	return usererror.Wrap(action, err, "请检查代理；请求不会改为直连。")
}

// ClearDNSCache drops all cached IP->domain mappings, forward DoH responses,
// and idle DoH HTTP connections (called on exit node switch, drift, or revocation).
func (e *Egress) ClearDNSCache() {
	if e == nil {
		return
	}
	e.dnsMu.Lock()
	clear(e.dnsHosts)
	clear(e.dnsCache)
	e.dnsMu.Unlock()
	if e.client != nil {
		e.client.CloseIdleConnections()
	}
}

func forwardDNSCacheKey(q *dns.Msg) (dnsCacheKey, bool) {
	if q == nil || q.Opcode != dns.OpcodeQuery || len(q.Question) != 1 {
		return dnsCacheKey{}, false
	}
	qname := strings.ToLower(strings.TrimSuffix(strings.TrimSpace(q.Question[0].Name), "."))
	if !validProxyDomain(qname) || strings.HasSuffix(qname, ".invalid") {
		return dnsCacheKey{}, false
	}
	qclass := q.Question[0].Qclass
	if qclass == 0 {
		qclass = dns.ClassINET
	}
	return dnsCacheKey{qname: qname, qtype: q.Question[0].Qtype, qclass: qclass}, true
}

func (e *Egress) lookupDNSCache(q *dns.Msg) (*dns.Msg, bool) {
	key, ok := forwardDNSCacheKey(q)
	if !ok {
		return nil, false
	}
	now := e.nowDNS()
	e.dnsMu.Lock()
	entry, found := e.dnsCache[key]
	if found && !now.Before(entry.expires) {
		delete(e.dnsCache, key)
		found = false
	}
	var cloned []byte
	if found && len(entry.wire) >= 2 {
		cloned = make([]byte, len(entry.wire))
		copy(cloned, entry.wire)
		binary.BigEndian.PutUint16(cloned[:2], q.Id)
	}
	e.dnsMu.Unlock()
	if len(cloned) < 2 {
		return nil, false
	}
	msg := new(dns.Msg)
	if err := msg.Unpack(cloned); err != nil {
		return nil, false
	}
	if key.qtype == dns.TypeA && len(msg.Answer) > 0 {
		e.recordDNSHost(key.qname, msg.Answer)
	}
	return msg, true
}

func (e *Egress) storeDNSCache(q *dns.Msg, answer *dns.Msg) {
	key, ok := forwardDNSCacheKey(q)
	if !ok || answer == nil || answer.Rcode != dns.RcodeSuccess {
		return
	}
	wire, err := answer.Pack()
	if err != nil || len(wire) < 2 {
		return
	}
	ttl := minForwardDNSCacheTTL
	if len(answer.Answer) > 0 {
		minRR := uint32(maxForwardDNSCacheTTL / time.Second)
		hasRR := false
		for _, rr := range answer.Answer {
			if h := rr.Header(); h != nil {
				if !hasRR || h.Ttl < minRR {
					minRR = h.Ttl
					hasRR = true
				}
			}
		}
		if hasRR {
			ttl = max(minForwardDNSCacheTTL, min(maxForwardDNSCacheTTL, time.Duration(minRR)*time.Second))
		}
	}
	storedWire := make([]byte, len(wire))
	copy(storedWire, wire)

	now := e.nowDNS()
	expires := now.Add(ttl)
	e.dnsMu.Lock()
	defer e.dnsMu.Unlock()
	if e.dnsCache == nil {
		e.dnsCache = make(map[dnsCacheKey]dnsCacheEntry)
	}
	if _, exists := e.dnsCache[key]; !exists && len(e.dnsCache) >= maxForwardDNSCacheEntries {
		for k, v := range e.dnsCache {
			if !now.Before(v.expires) {
				delete(e.dnsCache, k)
			}
		}
		if len(e.dnsCache) >= maxForwardDNSCacheEntries {
			var oldestKey dnsCacheKey
			var oldestExp time.Time
			hasOldest := false
			for k, v := range e.dnsCache {
				if !hasOldest || v.expires.Before(oldestExp) {
					oldestKey = k
					oldestExp = v.expires
					hasOldest = true
				}
			}
			if hasOldest {
				delete(e.dnsCache, oldestKey)
			}
		}
	}
	e.dnsCache[key] = dnsCacheEntry{wire: storedWire, expires: expires}
}

// DialContext is used for all guest TCP connections and DoH. DNS names are
// passed to the proxy without resolving them on the host; when multiple domains
// share one Anycast IPv4 address, initial TLS SNI / HTTP Host bytes disambiguate
// the exact target domain without exposing synthetic Fake-IPs to the guest.
func (e *Egress) DialContext(ctx context.Context, network, addr string) (net.Conn, error) {
	return e.DialContextWithLifetime(ctx, context.Background(), network, addr)
}

// DialContextWithLifetime dials using dialCtx for the initial proxy TCP connect
// while binding any deferred SNI negotiation to connCtx (such as EgressGate's epoch).
func (e *Egress) DialContextWithLifetime(dialCtx, connCtx context.Context, network, addr string) (net.Conn, error) {
	if network != "tcp" && network != "tcp4" && network != "tcp6" {
		return nil, errors.New("LadyBox 仅允许通过 TCP 转发外网请求")
	}
	restored, allowedHosts, ambiguous, port := e.restoreDestinationHost(addr)
	ctx, cancel := context.WithTimeout(dialCtx, 20*time.Second)
	defer cancel()
	rawConn, err := e.openUpstreamConn(ctx)
	if err != nil {
		return nil, err
	}
	if ambiguous && port != "" {
		return newSniffConn(connCtx, e, rawConn, restored, port, allowedHosts), nil
	}
	tun, err := e.negotiateUpstream(ctx, rawConn, restored)
	if err != nil {
		_ = rawConn.Close()
		return nil, err
	}
	return tun, nil
}

func (e *Egress) openUpstreamConn(ctx context.Context) (net.Conn, error) {
	if strings.HasPrefix(e.upstream.Scheme, "socks5") {
		c, err := e.connect.DialContext(ctx, "tcp", e.upstream.Host)
		if err != nil {
			return nil, proxyConnectionError(ctx, "连接指定 SOCKS5 代理", err)
		}
		return c, nil
	}
	conn, err := e.connect.DialContext(ctx, "tcp", e.upstream.Host)
	if err != nil {
		return nil, proxyConnectionError(ctx, "连接指定代理", err)
	}
	if e.upstream.Scheme == "https" {
		upstreamConn := conn
		stopCancel := context.AfterFunc(ctx, func() { _ = upstreamConn.Close() })
		defer stopCancel()
		if deadline, yes := ctx.Deadline(); yes {
			_ = conn.SetDeadline(deadline)
		}
		t := tls.Client(conn, &tls.Config{ServerName: e.upstream.Hostname(), MinVersion: tls.VersionTLS12})
		if err = t.HandshakeContext(ctx); err != nil {
			_ = conn.Close()
			return nil, proxyConnectionError(ctx, "验证 HTTPS 代理的加密连接", err)
		}
		_ = t.SetDeadline(time.Time{})
		return t, nil
	}
	return conn, nil
}

func (e *Egress) negotiateUpstream(ctx context.Context, conn net.Conn, addr string) (net.Conn, error) {
	if strings.HasPrefix(e.upstream.Scheme, "socks5") {
		var auth *proxy.Auth
		if e.upstream.User != nil {
			p, _ := e.upstream.User.Password()
			auth = &proxy.Auth{User: e.upstream.User.Username(), Password: p}
		}
		d, err := proxy.SOCKS5("tcp", e.upstream.Host, auth, nil)
		if err != nil {
			return nil, errors.New("invalid SOCKS5 configuration")
		}
		handshake, ok := d.(socksHandshaker)
		if !ok {
			return nil, errors.New("SOCKS5 dialer cannot negotiate on an existing connection")
		}
		if _, err := handshake.DialWithConn(ctx, conn, "tcp", addr); err != nil {
			return nil, proxyConnectionError(ctx, "连接指定 SOCKS5 代理", err)
		}
		return conn, nil
	}
	// Cancellation must interrupt a stalled CONNECT response, not only the
	// initial TCP connect. Stop the callback before returning a live tunnel.
	upstreamConn := conn
	stopCancel := context.AfterFunc(ctx, func() { _ = upstreamConn.Close() })
	defer stopCancel()
	if deadline, yes := ctx.Deadline(); yes {
		_ = conn.SetDeadline(deadline)
	}
	req := &http.Request{Method: http.MethodConnect, URL: &url.URL{Opaque: addr}, Host: addr, Header: make(http.Header)}
	// Suppress Go's default "Go-http-client/1.1" User-Agent on CONNECT tunnels.
	req.Header.Set("User-Agent", "")
	if e.upstream.User != nil {
		p, _ := e.upstream.User.Password()
		req.Header.Set("Proxy-Authorization", "Basic "+base64.StdEncoding.EncodeToString([]byte(e.upstream.User.Username()+":"+p)))
	}
	if err := req.Write(conn); err != nil {
		return nil, proxyConnectionError(ctx, "发送代理 CONNECT 请求", err)
	}
	r := acquireConnectReader(conn)
	resp, err := http.ReadResponse(r, req)
	if err != nil {
		releaseConnectReader(r)
		return nil, proxyConnectionError(ctx, "读取代理 CONNECT 响应", err)
	}
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		releaseConnectReader(r)
		return nil, fmt.Errorf("代理拒绝 CONNECT 请求（HTTP %d）；请求不会改为直连", resp.StatusCode)
	}
	_ = conn.SetDeadline(time.Time{})
	if r.Buffered() == 0 {
		releaseConnectReader(r)
		return conn, nil
	}
	return &bufferedConn{Conn: conn, reader: r}, nil
}

// ExchangeDNS forwards DNS wire messages over HTTPS via the same upstream.
// It never calls the host resolver, even when the upstream fails.
func (e *Egress) ExchangeDNS(ctx context.Context, q *dns.Msg) (*dns.Msg, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	for _, question := range q.Question {
		// The exit policy monitors IPv4 TCP only. Suppress AAAA as well as
		// SVCB/HTTPS parameter records so ipv6hint and alpn="h3" QUIC hints
		// never leak to guest resolvers or browsers.
		if question.Qtype == dns.TypeAAAA || question.Qtype == dns.TypeHTTPS || question.Qtype == dns.TypeSVCB {
			r := new(dns.Msg)
			r.SetReply(q)
			return r, nil
		}
		if isBlockedLocalDomain(question.Name) {
			r := new(dns.Msg)
			r.SetRcode(q, dns.RcodeNameError)
			return r, nil
		}
	}
	if cached, ok := e.lookupDNSCache(q); ok {
		return cached, nil
	}
	wire, err := q.Pack()
	if err != nil {
		return nil, err
	}
	// Keep the original total deadline, but allow a fresh connection after an
	// intermittent EOF or overloaded DoH server. Every attempt uses this same
	// proxy-only transport and the configured endpoint.
	ctx, cancel := context.WithTimeout(ctx, 20*time.Second)
	defer cancel()
	for attempt := 0; attempt < 3; attempt++ {
		if ctx.Err() != nil {
			return nil, ctx.Err()
		}
		attemptCtx, done := context.WithTimeout(ctx, 6*time.Second)
		var answer *dns.Msg
		var retry bool
		answer, retry, err = e.exchangeDNSOnce(attemptCtx, q, wire)
		done()
		if err == nil || !retry {
			if err == nil && answer != nil {
				answer = e.filterDNSResponse(q, answer)
				if answer.Rcode == dns.RcodeSuccess {
					if len(q.Question) == 1 && q.Question[0].Qtype == dns.TypeA {
						qname := strings.ToLower(strings.TrimSuffix(q.Question[0].Name, "."))
						e.recordDNSHost(qname, answer.Answer)
					}
					e.storeDNSCache(q, answer)
				}
			}
			return answer, err
		}
		if attempt < 2 {
			select {
			case <-ctx.Done():
				return nil, ctx.Err()
			case <-time.After(time.Duration(attempt+1) * 150 * time.Millisecond):
			}
		}
	}
	return nil, err
}

func (e *Egress) exchangeDNSOnce(ctx context.Context, q *dns.Msg, wire []byte) (*dns.Msg, bool, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, e.dnsURL, bytes.NewReader(wire))
	if err != nil {
		return nil, false, errors.New("invalid DNS request")
	}
	req.Header.Set("Content-Type", "application/dns-message")
	req.Header.Set("Accept", "application/dns-message")
	req.Header.Set("User-Agent", "")
	resp, err := e.client.Do(req)
	if err != nil {
		return nil, true, errors.New("LadyBox 加密 DNS 上游暂不可用，请检查当前所选代理与 DoH 地址配置")
	}
	defer resp.Body.Close()
	if resp.StatusCode != 200 {
		return nil, resp.StatusCode == 429 || resp.StatusCode >= 500, fmt.Errorf("LadyBox 加密 DNS 上游返回 HTTP %d", resp.StatusCode)
	}
	body, err := io.ReadAll(io.LimitReader(resp.Body, 65536))
	if err != nil {
		return nil, true, errors.New("加密 DNS 上游响应不完整")
	}
	r := new(dns.Msg)
	if err = r.Unpack(body); err != nil {
		return nil, false, errors.New("加密 DNS 上游响应格式无效")
	}
	if !r.Response || r.Id != q.Id {
		return nil, false, errors.New("加密 DNS 上游响应与请求不匹配")
	}
	return r, false, nil
}
