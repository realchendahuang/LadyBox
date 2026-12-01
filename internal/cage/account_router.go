package cage

import (
	"context"
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"strings"
	"sync"

	"github.com/containers/gvisor-tap-vsock/pkg/types"
	"github.com/miekg/dns"
)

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
}

// AccountEgressRouter dispatches guest TCP dials and DNS exchanges by source IP:
// traffic from a registered per-account namespace IP exits strictly through that
// account's dedicated Mihomo listener (with fail-closed netguard enforcement),
// while all other guest traffic continues through the primary EgressGate.
type AccountEgressRouter struct {
	primary    *EgressGate
	defaultDNS string

	mu     sync.RWMutex
	routes map[netip.Addr]*accountRouteEntry
}

// NewAccountEgressRouter wraps primary with optional per-source-IP account routes.
func NewAccountEgressRouter(primary *EgressGate, defaultDNS string) *AccountEgressRouter {
	if strings.TrimSpace(defaultDNS) == "" {
		defaultDNS = DefaultConfig().DNSURL
	}
	return &AccountEgressRouter{
		primary:    primary,
		defaultDNS: defaultDNS,
		routes:     make(map[netip.Addr]*accountRouteEntry),
	}
}

// SetRoutes atomically replaces the active per-account concurrent egress table.
// Unchanged routes keep their live transport; removed or re-bound routes have
// their contexts canceled immediately so stale connections are severed fail-closed.
func (r *AccountEgressRouter) SetRoutes(specs []AccountRouteSpec) error {
	next := make(map[netip.Addr]AccountRouteSpec, len(specs))
	for _, spec := range specs {
		ip, err := netip.ParseAddr(strings.TrimSpace(spec.GuestIP))
		if err != nil || !ip.Is4() || !ip.IsPrivate() {
			return fmt.Errorf("invalid account route guest_ip %q", spec.GuestIP)
		}
		u, err := url.Parse(strings.TrimSpace(spec.ProxyURL))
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
		dnsURL := strings.TrimSpace(spec.DNSURL)
		if dnsURL == "" {
			dnsURL = r.defaultDNS
		}
		spec.DNSURL = dnsURL
		next[ip] = spec
	}

	r.mu.Lock()
	defer r.mu.Unlock()

	updated := make(map[netip.Addr]*accountRouteEntry, len(next))
	var toClose []*accountRouteEntry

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
					e.cancel()
				}
			}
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

	for ip, old := range r.routes {
		if cur, ok := updated[ip]; !ok || cur != old {
			toClose = append(toClose, old)
		}
	}
	r.routes = updated

	for _, old := range toClose {
		old.cancel()
		if old.egress != nil && old.egress.client != nil {
			if tr, ok := old.egress.client.Transport.(*http.Transport); ok {
				tr.CloseIdleConnections()
			}
		}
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

// Close cancels all active account egress contexts.
func (r *AccountEgressRouter) Close() {
	_ = r.SetRoutes(nil)
}

func (r *AccountEgressRouter) lookup(ctx context.Context) *accountRouteEntry {
	srcIP, ok := types.SourceIPFromContext(ctx)
	if !ok {
		return nil
	}
	r.mu.RLock()
	entry := r.routes[srcIP]
	r.mu.RUnlock()
	return entry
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
	if entry := r.lookup(ctx); entry != nil {
		if entry.ctx.Err() != nil {
			return nil, errors.New("account egress route revoked")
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
		return entry.egress.DialContext(dialCtx, network, addr)
	}
	if r.primary == nil {
		return nil, ErrGateClosed
	}
	return r.primary.DialContext(ctx, network, addr)
}

// ExchangeDNS routes DNS queries from a dedicated account IP through that
// account's dedicated DoH transport, and all other queries through primary.
func (r *AccountEgressRouter) ExchangeDNS(ctx context.Context, query *dns.Msg) (*dns.Msg, error) {
	if entry := r.lookup(ctx); entry != nil {
		if entry.ctx.Err() != nil {
			return nil, errors.New("account egress route revoked")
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
