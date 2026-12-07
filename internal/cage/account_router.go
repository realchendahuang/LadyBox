package cage

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/containers/gvisor-tap-vsock/pkg/types"
	"github.com/miekg/dns"
)

var errAccountRouteRevoked = errors.New("account egress route revoked")

// AccountRouteSpec defines a live per-account egress route mapping a dedicated
// guest namespace IP (e.g. 192.168.105.101) to a dedicated local Mihomo SOCKS5
// listener endpoint (e.g. socks5://cage:<auth>@127.0.0.1:17901).
type AccountRouteSpec struct {
	AccountID string `json:"account_id"`
	GuestIP   string `json:"guest_ip"`
	ProxyURL  string `json:"proxy_url"`
	DNSURL    string `json:"dns_url,omitempty"`
}

// AccountRouteStatus reports an active per-account concurrent egress route.
type AccountRouteStatus struct {
	AccountID string `json:"account_id"`
	GuestIP   string `json:"guest_ip"`
	ProxyPort int    `json:"proxy_port"`
}

type accountRouteEntry struct {
	accountID string
	guestIP   netip.Addr
	proxyPort int
	proxyURL  string
	dnsURL    string
	egress    *Egress
	ctx       context.Context
	cancel    context.CancelFunc
	revoked   atomic.Bool
}

type trackedConn struct {
	net.Conn
	router *AccountEgressRouter
	srcIP  netip.Addr
	entry  *accountRouteEntry // nil when dialed via primary default route
	once   sync.Once
}

func (c *trackedConn) Read(p []byte) (int, error) {
	if c.entry != nil && c.entry.revoked.Load() {
		_ = c.Close()
		return 0, errAccountRouteRevoked
	}
	n, err := c.Conn.Read(p)
	if errors.Is(err, ErrGateClosed) {
		_ = c.Close()
	}
	return n, err
}

func (c *trackedConn) Write(p []byte) (int, error) {
	if c.entry != nil && c.entry.revoked.Load() {
		_ = c.Close()
		return 0, errAccountRouteRevoked
	}
	n, err := c.Conn.Write(p)
	if errors.Is(err, ErrGateClosed) {
		_ = c.Close()
	}
	return n, err
}

func (c *trackedConn) CloseWrite() error {
	return closeWrite(c.Conn)
}

func (c *trackedConn) Close() error {
	var err error
	c.once.Do(func() {
		_ = c.Conn.SetDeadline(time.Now())
		err = c.Conn.Close()
		c.router.untrackConn(c)
	})
	return err
}

type connKillBatch struct {
	guestIP      netip.Addr
	accountID    string
	reason       string
	oldProxyPort int
	newProxyPort int
	conns        []*trackedConn
}

// AccountEgressRouter dispatches guest TCP dials and DNS exchanges by source IP:
// traffic from a registered per-account namespace IP exits strictly through that
// account's dedicated Mihomo listener (with fail-closed netguard enforcement),
// while all other guest traffic continues through the primary EgressGate.
type AccountEgressRouter struct {
	primary    *EgressGate
	defaultDNS string

	// Lock ordering: always acquire mu before connMu, and never hold either lock
	// while closing underlying net.Conn instances.
	mu     sync.RWMutex
	logger *slog.Logger
	routes map[netip.Addr]*accountRouteEntry

	connMu      sync.Mutex
	activeConns map[netip.Addr]map[*trackedConn]struct{}
}

// NewAccountEgressRouter wraps primary with optional per-source-IP account routes.
func NewAccountEgressRouter(primary *EgressGate, defaultDNS string) *AccountEgressRouter {
	if strings.TrimSpace(defaultDNS) == "" {
		defaultDNS = DefaultConfig().DNSURL
	}
	return &AccountEgressRouter{
		primary:     primary,
		defaultDNS:  defaultDNS,
		logger:      slog.Default(),
		routes:      make(map[netip.Addr]*accountRouteEntry),
		activeConns: make(map[netip.Addr]map[*trackedConn]struct{}),
	}
}

// SetLogger overrides the structured logger used for route kill-switch events.
func (r *AccountEgressRouter) SetLogger(logger *slog.Logger) {
	if logger == nil {
		logger = slog.Default()
	}
	r.mu.Lock()
	r.logger = logger
	r.mu.Unlock()
}

// ActiveConnCount returns the number of currently tracked live connections for srcIP.
func (r *AccountEgressRouter) ActiveConnCount(srcIP netip.Addr) int {
	ip := srcIP.Unmap()
	r.connMu.Lock()
	n := len(r.activeConns[ip])
	r.connMu.Unlock()
	return n
}

// TotalActiveConns returns the total number of currently tracked live connections across all source IPs.
func (r *AccountEgressRouter) TotalActiveConns() int {
	r.connMu.Lock()
	total := 0
	for _, conns := range r.activeConns {
		total += len(conns)
	}
	r.connMu.Unlock()
	return total
}

func (r *AccountEgressRouter) trackConn(srcIP netip.Addr, entry *accountRouteEntry, conn net.Conn) (net.Conn, error) {
	ip := srcIP.Unmap()
	r.mu.RLock()
	r.connMu.Lock()
	routeValid := false
	if entry != nil {
		routeValid = !entry.revoked.Load() && entry.ctx.Err() == nil && r.routes[ip] == entry
	} else {
		routeValid = r.routes[ip] == nil
	}
	if !routeValid {
		r.connMu.Unlock()
		r.mu.RUnlock()
		_ = conn.SetDeadline(time.Now())
		_ = conn.Close()
		return nil, errAccountRouteRevoked
	}
	tc := &trackedConn{
		Conn:   conn,
		router: r,
		srcIP:  ip,
		entry:  entry,
	}
	conns := r.activeConns[ip]
	if conns == nil {
		conns = make(map[*trackedConn]struct{})
		r.activeConns[ip] = conns
	}
	conns[tc] = struct{}{}
	r.connMu.Unlock()
	r.mu.RUnlock()
	return tc, nil
}

func (r *AccountEgressRouter) untrackConn(c *trackedConn) {
	r.connMu.Lock()
	if conns, ok := r.activeConns[c.srcIP]; ok {
		delete(conns, c)
		if len(conns) == 0 {
			delete(r.activeConns, c.srcIP)
		}
	}
	r.connMu.Unlock()
}

// SetRoutes atomically replaces the active per-account concurrent egress table.
// Unchanged routes keep their live transport and connections; removed, re-bound,
// or newly overridden source IPs immediately close all existing active connections
// and cancel their contexts fail-closed so long-lived HTTP/2 / WebSocket sessions
// can never keep transmitting over a previous exit node.
func (r *AccountEgressRouter) SetRoutes(specs []AccountRouteSpec) error {
	next := make(map[netip.Addr]AccountRouteSpec, len(specs))
	seenAccounts := make(map[string]netip.Addr, len(specs))
	for _, spec := range specs {
		acctID := strings.TrimSpace(spec.AccountID)
		if acctID == "" || acctID == "default" {
			return fmt.Errorf("invalid account route account_id %q", spec.AccountID)
		}
		ip, err := netip.ParseAddr(strings.TrimSpace(spec.GuestIP))
		if err != nil || !ip.Is4() || !ip.IsPrivate() {
			return fmt.Errorf("invalid account route guest_ip %q", spec.GuestIP)
		}
		ip = ip.Unmap()
		proxyURL := strings.TrimSpace(spec.ProxyURL)
		u, err := url.Parse(proxyURL)
		if err != nil || (u.Scheme != "socks5" && u.Scheme != "socks5h" && u.Scheme != "http") {
			return fmt.Errorf("invalid account route proxy_url scheme for %q", spec.AccountID)
		}
		hostIP, err := netip.ParseAddr(u.Hostname())
		if err != nil || !hostIP.IsLoopback() {
			return fmt.Errorf("account route proxy must be loopback for %q", spec.AccountID)
		}
		if _, exists := next[ip]; exists {
			return fmt.Errorf("duplicate guest_ip %s in account routes", ip)
		}
		if prevIP, exists := seenAccounts[acctID]; exists {
			return fmt.Errorf("duplicate account_id %q in account routes (%s and %s)", acctID, prevIP, ip)
		}
		seenAccounts[acctID] = ip
		dnsURL := strings.TrimSpace(spec.DNSURL)
		if dnsURL == "" {
			dnsURL = r.defaultDNS
		}
		spec.AccountID = acctID
		spec.GuestIP = ip.String()
		spec.ProxyURL = proxyURL
		spec.DNSURL = dnsURL
		next[ip] = spec
	}

	r.mu.Lock()
	updated := make(map[netip.Addr]*accountRouteEntry, len(next))
	for ip, spec := range next {
		if prev, ok := r.routes[ip]; ok && prev.accountID == spec.AccountID && prev.proxyURL == spec.ProxyURL && prev.dnsURL == spec.DNSURL {
			updated[ip] = prev
			continue
		}
		cfg := DefaultConfig()
		cfg.ProxyURL = spec.ProxyURL
		cfg.DNSURL = spec.DNSURL
		eg, err := NewEgress(cfg)
		if err != nil {
			for _, e := range updated {
				if existing, ok := r.routes[e.guestIP]; !ok || existing != e {
					e.revoked.Store(true)
					e.cancel()
				}
			}
			r.mu.Unlock()
			return fmt.Errorf("init account egress for %q: %w", spec.AccountID, err)
		}
		ctx, cancel := context.WithCancel(context.Background())
		port := 0
		if u, err := url.Parse(spec.ProxyURL); err == nil {
			if _, p, err := net.SplitHostPort(u.Host); err == nil {
				_, _ = fmt.Sscanf(p, "%d", &port)
			}
		}
		updated[ip] = &accountRouteEntry{
			accountID: spec.AccountID,
			guestIP:   ip,
			proxyPort: port,
			proxyURL:  spec.ProxyURL,
			dnsURL:    spec.DNSURL,
			egress:    eg,
			ctx:       ctx,
			cancel:    cancel,
		}
	}

	var toClose []*accountRouteEntry
	var killBatches []connKillBatch

	r.connMu.Lock()
	detachConnsLocked := func(ip netip.Addr) []*trackedConn {
		conns := r.activeConns[ip]
		if len(conns) == 0 {
			return nil
		}
		list := make([]*trackedConn, 0, len(conns))
		for tc := range conns {
			list = append(list, tc)
		}
		delete(r.activeConns, ip)
		return list
	}

	for ip, old := range r.routes {
		cur, exists := updated[ip]
		if exists && cur == old {
			continue
		}
		old.revoked.Store(true)
		toClose = append(toClose, old)

		reason := "route_removed"
		newPort := 0
		if exists {
			newPort = cur.proxyPort
			if cur.proxyURL != old.proxyURL {
				reason = "proxy_changed"
			} else {
				reason = "route_updated"
			}
		}
		killBatches = append(killBatches, connKillBatch{
			guestIP:      ip,
			accountID:    old.accountID,
			reason:       reason,
			oldProxyPort: old.proxyPort,
			newProxyPort: newPort,
			conns:        detachConnsLocked(ip),
		})
	}

	// If a source IP previously had active connections via the default/primary route
	// and is now assigned a dedicated account route, sever those pre-existing
	// default-route connections without touching other unchanged/default source IPs.
	for ip, cur := range updated {
		if _, existed := r.routes[ip]; existed {
			continue
		}
		if conns := detachConnsLocked(ip); len(conns) > 0 {
			killBatches = append(killBatches, connKillBatch{
				guestIP:      ip,
				accountID:    cur.accountID,
				reason:       "route_added",
				newProxyPort: cur.proxyPort,
				conns:        conns,
			})
		}
	}

	r.routes = updated
	logger := r.logger
	if logger == nil {
		logger = slog.Default()
	}
	r.connMu.Unlock()
	r.mu.Unlock()

	for _, old := range toClose {
		old.cancel()
		if old.egress != nil {
			old.egress.ClearDNSCache()
			if old.egress.client != nil {
				if tr, ok := old.egress.client.Transport.(*http.Transport); ok {
					tr.CloseIdleConnections()
				}
			}
		}
	}

	for _, batch := range killBatches {
		for _, tc := range batch.conns {
			_ = tc.Close()
		}
		logger.Info("account egress route kill-switch",
			slog.String("guest_ip", batch.guestIP.String()),
			slog.String("account_id", batch.accountID),
			slog.String("reason", batch.reason),
			slog.Int("old_proxy_port", batch.oldProxyPort),
			slog.Int("new_proxy_port", batch.newProxyPort),
			slog.Int("closed_conns", len(batch.conns)),
		)
	}
	return nil
}

// Routes returns a redacted snapshot of active concurrent account routes.
func (r *AccountEgressRouter) Routes() []AccountRouteStatus {
	r.mu.RLock()
	defer r.mu.RUnlock()
	out := make([]AccountRouteStatus, 0, len(r.routes))
	for _, entry := range r.routes {
		out = append(out, AccountRouteStatus{
			AccountID: entry.accountID,
			GuestIP:   entry.guestIP.String(),
			ProxyPort: entry.proxyPort,
		})
	}
	return out
}

// Close cancels all active account egress contexts and closes their active connections.
func (r *AccountEgressRouter) Close() {
	_ = r.SetRoutes(nil)
}

func (r *AccountEgressRouter) lookupByIP(srcIP netip.Addr) *accountRouteEntry {
	ip := srcIP.Unmap()
	r.mu.RLock()
	entry := r.routes[ip]
	r.mu.RUnlock()
	return entry
}

func (r *AccountEgressRouter) lookupByAccountID(accountID string) *accountRouteEntry {
	id := strings.TrimSpace(accountID)
	if id == "" || id == "default" {
		return nil
	}
	r.mu.RLock()
	defer r.mu.RUnlock()
	for _, entry := range r.routes {
		if entry != nil && entry.accountID == id {
			return entry
		}
	}
	return nil
}

func (r *AccountEgressRouter) lookup(ctx context.Context) *accountRouteEntry {
	srcIP, ok := types.SourceIPFromContext(ctx)
	if !ok {
		return nil
	}
	return r.lookupByIP(srcIP)
}

// Allows delegates outbound policy checks to primary, enforcing fail-closed rules
// (public IPv4 TCP only, no LAN/host/UDP/IPv6). When the primary gate is closed
// for offline mode, registered per-account dedicated routes remain blocked too
// unless the primary gate allows outbound or a dedicated route is active with
// valid non-private public TCP target.
func (r *AccountEgressRouter) Allows(network string, dst netip.AddrPort) bool {
	if r.primary == nil {
		return false
	}
	if r.primary.Allows(network, dst) {
		return true
	}
	// If primary gate is closed solely because no global default proxy is set,
	// allow public TCP destinations when at least one dedicated account route is active;
	// DialContext will still strictly reject non-account source IPs via primary.DialContext.
	r.mu.RLock()
	hasRoutes := len(r.routes) > 0
	r.mu.RUnlock()
	if hasRoutes && network == "tcp" {
		var pub Egress
		return pub.Allows(network, dst)
	}
	return false
}

// DialContext routes TCP connections originating from a dedicated account IP
// strictly through that account's Mihomo listener, and all other traffic through primary.
func (r *AccountEgressRouter) DialContext(ctx context.Context, network, addr string) (net.Conn, error) {
	if network != "tcp" && network != "tcp4" && network != "tcp6" {
		return nil, ErrGateClosed
	}
	srcIP, hasSrcIP := types.SourceIPFromContext(ctx)
	if hasSrcIP {
		srcIP = srcIP.Unmap()
		if entry := r.lookupByIP(srcIP); entry != nil {
			if entry.revoked.Load() || entry.ctx.Err() != nil {
				return nil, errAccountRouteRevoked
			}
			// Synthetic diagnostic targets (192.0.2.254:80) must never escape to an
			// external upstream proxy; delegate strictly to the primary EgressGate.
			if isDiagnosticAddress(addr) {
				if r.primary == nil {
					return nil, ErrGateClosed
				}
				return r.primary.DialContext(ctx, network, addr)
			}
			dst, parseErr := netip.ParseAddrPort(strings.TrimSpace(addr))
			if parseErr != nil || !entry.egress.Allows("tcp", dst) {
				if r.primary != nil {
					r.primary.mu.Lock()
					r.primary.state.Counters.TCPDenied++
					if parseErr == nil {
						if dst.Addr().Is6() {
							r.primary.state.Counters.IPv6Denied++
						}
						if !r.primary.raw.public.Allows("tcp", dst) {
							r.primary.state.Counters.PrivateDenied++
						}
					} else {
						r.primary.state.Counters.PrivateDenied++
					}
					r.primary.mu.Unlock()
				}
				return nil, ErrGateClosed
			}
			if r.primary != nil {
				// Still enforce the global kill-switch / offline gate when explicitly paused/closed
				// if there is a fault, while respecting per-account dedicated listeners.
				if status := r.primary.Status(); status.Fault {
					return nil, ErrGateClosed
				}
			}
			dialCtx, cancel := mergeCancel(ctx, entry.ctx)
			defer cancel()
			conn, err := entry.egress.DialContextWithLifetime(dialCtx, entry.ctx, network, dst.String())
			if err != nil {
				return nil, err
			}
			return r.trackConn(srcIP, entry, conn)
		}
	}
	if r.primary == nil {
		return nil, ErrGateClosed
	}
	conn, err := r.primary.DialContext(ctx, network, addr)
	if err != nil {
		return nil, err
	}
	if hasSrcIP {
		return r.trackConn(srcIP, nil, conn)
	}
	return conn, nil
}

// DialAccountHostContext routes a host-side embedded browser TCP tunnel through
// the target account's dedicated Mihomo listener when bound, or through the
// primary EgressGate otherwise. It is strictly fail-closed:
//   - Only TCP to public IPv4 literals or valid public FQDNs is permitted
//     (plus 192.0.2.254:80 diagnostic probes during GateChecking).
//   - Any non-GateOpen primary gate state (closed, paused, checking, faulted,
//     expired, clock-skewed) blocks all public outbound connections across all
//     accounts and immediately severs existing live tunnels.
func (r *AccountEgressRouter) DialAccountHostContext(ctx context.Context, accountID, network, addr string) (net.Conn, error) {
	if r == nil || r.primary == nil {
		return nil, ErrGateClosed
	}
	if network != "tcp" && network != "tcp4" && network != "tcp6" {
		return nil, ErrGateClosed
	}
	host, portStr, err := net.SplitHostPort(strings.TrimSpace(addr))
	if err != nil {
		return nil, ErrGateClosed
	}
	port, err := strconv.Atoi(portStr)
	if err != nil || port < 1 || port > 65535 {
		return nil, ErrGateClosed
	}
	host = strings.TrimSpace(host)
	normalized := net.JoinHostPort(host, strconv.Itoa(port))
	if isDiagnosticAddress(normalized) {
		return r.primary.DialHostContext(ctx, network, normalized)
	}
	var target string
	if ip, parseErr := netip.ParseAddr(host); parseErr == nil {
		dst := netip.AddrPortFrom(ip.Unmap(), uint16(port))
		if !r.primary.raw.Allows("tcp", dst) {
			r.primary.mu.Lock()
			r.primary.state.Counters.TCPDenied++
			if ip.Is6() {
				r.primary.state.Counters.IPv6Denied++
			}
			if !r.primary.raw.public.Allows("tcp", dst) {
				r.primary.state.Counters.PrivateDenied++
			}
			r.primary.mu.Unlock()
			return nil, ErrGateClosed
		}
		target = dst.String()
	} else {
		domain := strings.ToLower(strings.TrimSuffix(host, "."))
		if !validProxyDomain(domain) {
			r.primary.mu.Lock()
			r.primary.state.Counters.TCPDenied++
			r.primary.state.Counters.PrivateDenied++
			r.primary.mu.Unlock()
			return nil, ErrGateClosed
		}
		target = net.JoinHostPort(domain, strconv.Itoa(port))
	}

	entry := r.lookupByAccountID(accountID)
	if entry == nil {
		return r.primary.DialHostContext(ctx, network, target)
	}
	if entry.revoked.Load() || entry.ctx.Err() != nil {
		return nil, errAccountRouteRevoked
	}
	// Require the primary gate to be actively GateOpen (and bind the tunnel to
	// both the global gate epoch and the per-account route context) so pausing
	// networking, sleep/wake clock skew, lease expiry, OR route revocation all
	// immediately sever active host browser connections.
	gateDialCtx, gateEpochCtx, gateDone, epoch, err := r.primary.operation(ctx, false)
	if err != nil {
		return nil, err
	}
	defer gateDone()
	dialCtx, cancelDial := mergeCancel(gateDialCtx, entry.ctx)
	defer cancelDial()
	connCtx, cancelConn := mergeCancel(gateEpochCtx, entry.ctx)
	defer cancelConn()

	rawConn, err := entry.egress.DialContextWithLifetime(dialCtx, connCtx, network, target)
	if err != nil {
		return nil, err
	}
	gateTracked, err := r.primary.track(rawConn, epoch)
	if err != nil {
		return nil, err
	}
	return r.trackConn(entry.guestIP, entry, gateTracked)
}

// ExchangeDNS routes DNS queries from a dedicated account IP through that
// account's dedicated DoH transport, and all other queries through primary.
func (r *AccountEgressRouter) ExchangeDNS(ctx context.Context, query *dns.Msg) (*dns.Msg, error) {
	if entry := r.lookup(ctx); entry != nil {
		if entry.revoked.Load() || entry.ctx.Err() != nil {
			return nil, errAccountRouteRevoked
		}
		if r.primary != nil {
			if status := r.primary.Status(); status.Fault {
				return nil, ErrGateClosed
			}
		}
		dnsCtx, cancel := mergeCancel(ctx, entry.ctx)
		defer cancel()
		return entry.egress.ExchangeDNS(dnsCtx, query)
	}
	if r.primary == nil {
		return nil, ErrGateClosed
	}
	return r.primary.ExchangeDNS(ctx, query)
}

func mergeCancel(parent, routeCtx context.Context) (context.Context, context.CancelFunc) {
	ctx, cancel := context.WithCancel(parent)
	stop := context.AfterFunc(routeCtx, cancel)
	return ctx, func() {
		stop()
		cancel()
	}
}
