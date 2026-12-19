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
	"slices"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/containers/gvisor-tap-vsock/pkg/types"
	"github.com/miekg/dns"
)

var (
	errAccountRouteRevoked = errors.New("account egress route revoked")
	// ErrAccountQuarantined is returned fail-closed when a single account's egress
	// route has been isolated by the per-account circuit breaker while other healthy
	// accounts remain unaffected.
	ErrAccountQuarantined = errors.New("account egress route quarantined")
	// ErrAccountRouteNotFound is returned fail-closed when an explicit non-empty
	// account ID (other than an unbound "default") has no registered egress route.
	ErrAccountRouteNotFound = errors.New("account egress route not configured")
)

// proxyRevisionSwitchReason matches the exact reason set by EgressGate.SyncProxyRevision
// when switching only the global default proxy node. All other GateClosed transitions
// (manual pause, safety check failure, lease expiry, sleep/clock drift, config tamper)
// must globally revoke dedicated per-account routes and tear down active connections.
const proxyRevisionSwitchReason = "代理节点已变更，等待重新检查"

type globalGateSnapshot struct {
	epoch              uint64
	allowed            bool
	fault              bool
	defaultSwitchGrace bool
	primaryEpoch       uint64
	until              time.Time
	anchorWall         time.Time
	anchorRaw          time.Time
	anchorMono         time.Duration
	clock              func() (wall time.Time, mono time.Duration)
}

type globalGateDecision struct {
	epoch              uint64
	allowed            bool
	fault              bool
	defaultSwitchGrace bool
	globalCtx          context.Context
}

type primaryGateObservation struct {
	epoch      uint64
	epochCtx   context.Context
	mode       string
	fault      bool
	reason     string
	configFP   string
	until      time.Time
	anchorWall time.Time
	anchorRaw  time.Time
	anchorMono time.Duration
	clock      func() (wall time.Time, mono time.Duration)
	valid      bool
}

func clockWindowValid(until, anchorWall, anchorRaw time.Time, anchorMono time.Duration, clock func() (time.Time, time.Duration)) bool {
	if until.IsZero() {
		return false
	}
	var wall time.Time
	var skew time.Duration
	if clock != nil {
		w, m := clock()
		wall = w.Round(0)
		if !anchorWall.IsZero() {
			skew = wall.Sub(anchorWall) - (m - anchorMono)
		}
	} else {
		raw := time.Now()
		wall = raw.Round(0)
		if !anchorWall.IsZero() {
			skew = wall.Sub(anchorWall) - raw.Sub(anchorRaw)
		}
	}
	return skew <= GateClockSkewLimit && skew >= -GateClockSkewLimit && wall.Before(until)
}

// AccountRouteSpec defines a live per-account egress route mapping a dedicated
// guest namespace IP (e.g. 192.168.105.101) to a dedicated local Mihomo SOCKS5
// listener endpoint (e.g. socks5://cage:<auth>@127.0.0.1:17901).
type AccountRouteSpec struct {
	AccountID string   `json:"account_id"`
	Aliases   []string `json:"aliases,omitempty"`
	GuestIP   string   `json:"guest_ip"`
	ProxyURL  string   `json:"proxy_url"`
	DNSURL    string   `json:"dns_url,omitempty"`
}

// AccountRouteStatus reports an active per-account concurrent egress route.
type AccountRouteStatus struct {
	AccountID string   `json:"account_id"`
	Aliases   []string `json:"aliases,omitempty"`
	GuestIP   string   `json:"guest_ip"`
	ProxyPort int      `json:"proxy_port"`
}

// AccountHealthStatus reports the live per-account isolation / circuit-breaker
// state for a registered concurrent egress route.
type AccountHealthStatus struct {
	AccountID   string    `json:"account_id"`
	Aliases     []string  `json:"aliases,omitempty"`
	GuestIP     string    `json:"guest_ip"`
	ProxyPort   int       `json:"proxy_port"`
	ActiveConns int       `json:"active_conns"`
	Revoked     bool      `json:"revoked"`
	Reason      string    `json:"reason,omitempty"`
	RevokedAt   time.Time `json:"revoked_at,omitempty"`
}

type accountRouteEntry struct {
	accountID        string
	aliases          []string
	guestIP          netip.Addr
	proxyPort        int
	proxyURL         string
	dnsURL           string
	egress           *Egress
	ctx              context.Context
	cancel           context.CancelFunc
	revoked          atomic.Bool
	quarantined      atomic.Bool
	quarantineCtx    context.Context
	quarantineCancel context.CancelFunc
	quarantineReason string
	quarantineAt     time.Time
}

type trackedConn struct {
	net.Conn
	router      *AccountEgressRouter
	srcIP       netip.Addr
	entry       *accountRouteEntry // nil when dialed via primary default route
	globalEpoch uint64             // non-zero when bound to router's dedicated-account global gate epoch
	onClose     func()
	once        sync.Once
}

func (c *trackedConn) checkValid() error {
	if c.entry != nil {
		if c.entry.quarantined.Load() {
			return ErrAccountQuarantined
		}
		if c.entry.revoked.Load() || c.entry.ctx.Err() != nil {
			return errAccountRouteRevoked
		}
	}
	if c.globalEpoch == 0 {
		return nil
	}
	snap := c.router.globalSnap.Load()
	if snap != nil && snap.epoch == c.globalEpoch && snap.allowed && !snap.fault &&
		clockWindowValid(snap.until, snap.anchorWall, snap.anchorRaw, snap.anchorMono, snap.clock) {
		if c.router.primary != nil {
			pSnap := c.router.primary.snapshot.Load()
			if pSnap != nil && pSnap.epoch == snap.primaryEpoch &&
				(snap.defaultSwitchGrace || pSnap.mode == GateOpen) {
				return nil
			}
		}
	}
	dec := c.router.syncPrimaryGate()
	if !dec.allowed || dec.epoch != c.globalEpoch {
		return ErrGateClosed
	}
	return nil
}

func (c *trackedConn) Read(p []byte) (int, error) {
	if err := c.checkValid(); err != nil {
		_ = c.Close()
		return 0, err
	}
	n, err := c.Conn.Read(p)
	if errors.Is(err, ErrGateClosed) {
		_ = c.Close()
	}
	return n, err
}

func (c *trackedConn) Write(p []byte) (int, error) {
	if err := c.checkValid(); err != nil {
		_ = c.Close()
		return 0, err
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
		if c.onClose != nil {
			c.onClose()
		}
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
//
// Dedicated per-account routes obey the global safety gate fail-closed:
//   - Initial boot / offline mode, manual pause (RevokeNetworkNow / Close),
//     safety check failures, lease expiry, and host sleep/clock drift immediately
//     block new dedicated TCP/DNS requests and tear down all live dedicated conns.
//   - Switching only the global default proxy node (EgressGate.SyncProxyRevision)
//     from a previously open gate preserves live dedicated-account connections
//     within the remaining lease & clock window while revoking default-route traffic.
type AccountEgressRouter struct {
	primary    *EgressGate
	defaultDNS string

	// Lock ordering: syncMu -> primary.mu (release primary.mu) -> mu -> connMu.
	// Never hold any lock while closing underlying net.Conn instances.
	syncMu     sync.Mutex
	globalSnap atomic.Pointer[globalGateSnapshot]

	mu                   sync.RWMutex
	closed               bool
	logger               *slog.Logger
	routes               map[netip.Addr]*accountRouteEntry
	globalEpoch          uint64
	globalAllowed        bool
	globalRevoked        bool
	defaultSwitchGrace   bool
	globalFault          bool
	globalCtx            context.Context
	globalCancel         context.CancelFunc
	lastPrimaryEpoch     uint64
	hasPrimaryEpoch      bool
	lastAuthorizedConfig string
	lastSwitchConfig     string
	graceUntil           time.Time
	graceAnchorWall      time.Time
	graceAnchorRaw       time.Time
	graceAnchorMono      time.Duration
	graceClock           func() (wall time.Time, mono time.Duration)
	graceTimer           *time.Timer
	watchedPrimaryCtx    context.Context
	stopPrimaryWatch     func() bool

	connMu      sync.Mutex
	activeConns map[netip.Addr]map[*trackedConn]struct{}
}

// NewAccountEgressRouter wraps primary with optional per-source-IP account routes.
func NewAccountEgressRouter(primary *EgressGate, defaultDNS string) *AccountEgressRouter {
	if strings.TrimSpace(defaultDNS) == "" {
		defaultDNS = DefaultConfig().DNSURL
	}
	initCtx, initCancel := context.WithCancel(context.Background())
	initCancel() // Closed by default until primary gate is observed open.
	r := &AccountEgressRouter{
		primary:      primary,
		defaultDNS:   defaultDNS,
		logger:       slog.Default(),
		routes:       make(map[netip.Addr]*accountRouteEntry),
		globalCtx:    initCtx,
		globalCancel: initCancel,
		activeConns:  make(map[netip.Addr]map[*trackedConn]struct{}),
	}
	r.publishGlobalSnapshotLocked(0)
	if primary != nil {
		_ = r.syncPrimaryGate()
	}
	return r
}

func (r *AccountEgressRouter) publishGlobalSnapshotLocked(primaryEpoch uint64) {
	r.globalSnap.Store(&globalGateSnapshot{
		epoch:              r.globalEpoch,
		allowed:            r.globalAllowed && !r.closed,
		fault:              r.globalFault,
		defaultSwitchGrace: r.defaultSwitchGrace,
		primaryEpoch:       primaryEpoch,
		until:              r.graceUntil,
		anchorWall:         r.graceAnchorWall,
		anchorRaw:          r.graceAnchorRaw,
		anchorMono:         r.graceAnchorMono,
		clock:              r.graceClock,
	})
}

func (r *AccountEgressRouter) graceClockWindowValidLocked() bool {
	return clockWindowValid(r.graceUntil, r.graceAnchorWall, r.graceAnchorRaw, r.graceAnchorMono, r.graceClock)
}

func (r *AccountEgressRouter) stopGraceTimerLocked() {
	if r.graceTimer != nil {
		r.graceTimer.Stop()
		r.graceTimer = nil
	}
}

func (r *AccountEgressRouter) armGraceTimerLocked() {
	if r.graceTimer != nil || r.graceUntil.IsZero() {
		return
	}
	var now time.Time
	if r.graceClock != nil {
		now, _ = r.graceClock()
		now = now.Round(0)
	} else {
		now = time.Now().Round(0)
	}
	delay := r.graceUntil.Sub(now)
	if delay < 0 {
		delay = 0
	}
	epoch := r.globalEpoch
	r.graceTimer = time.AfterFunc(delay, func() {
		r.mu.RLock()
		stillSame := !r.closed && r.globalEpoch == epoch && r.defaultSwitchGrace
		r.mu.RUnlock()
		if stillSame {
			_ = r.syncPrimaryGate()
		}
	})
}

func (r *AccountEgressRouter) observePrimaryGate() (primaryGateObservation, []*gateConn) {
	g := r.primary
	g.mu.Lock()
	expired := g.checkClockLocked()
	obs := primaryGateObservation{
		epoch:      g.epoch,
		epochCtx:   g.epochContext,
		mode:       g.state.Mode,
		fault:      g.state.Fault,
		reason:     g.state.Reason,
		configFP:   g.state.Configuration,
		until:      g.state.Until,
		anchorWall: g.anchorWall,
		anchorRaw:  g.anchorRaw,
		anchorMono: g.anchorMono,
		clock:      g.clock,
		valid:      g.validLocked(g.epoch),
	}
	g.mu.Unlock()
	return obs, expired
}

func (r *AccountEgressRouter) syncPrimaryGate() globalGateDecision {
	if r == nil || r.primary == nil {
		return globalGateDecision{}
	}
	r.syncMu.Lock()

	obs, expiredPrimary := r.observePrimaryGate()
	closeGateConnections(expiredPrimary)

	var (
		oldGlobalCancel context.CancelFunc
		killedConns     []*trackedConn
		egressesToFlush []*Egress
		revokeReason    string
		logger          *slog.Logger
		decision        globalGateDecision
	)

	r.mu.Lock()
	if r.closed {
		r.mu.Unlock()
		r.syncMu.Unlock()
		return globalGateDecision{}
	}

	if obs.epochCtx != nil && obs.epochCtx != r.watchedPrimaryCtx {
		if r.stopPrimaryWatch != nil {
			r.stopPrimaryWatch()
		}
		r.watchedPrimaryCtx = obs.epochCtx
		r.stopPrimaryWatch = context.AfterFunc(obs.epochCtx, func() {
			_ = r.syncPrimaryGate()
		})
	}

	if r.hasPrimaryEpoch && obs.epoch < r.lastPrimaryEpoch {
		decision = globalGateDecision{
			epoch:              r.globalEpoch,
			allowed:            r.globalAllowed,
			fault:              r.globalFault,
			defaultSwitchGrace: r.defaultSwitchGrace,
			globalCtx:          r.globalCtx,
		}
		r.mu.Unlock()
		r.syncMu.Unlock()
		return decision
	}
	r.hasPrimaryEpoch = true
	r.lastPrimaryEpoch = obs.epoch

	graceValid := r.globalAllowed && r.graceClockWindowValidLocked()
	isDefaultProxySwitch := obs.mode == GateClosed && !obs.fault &&
		obs.reason == proxyRevisionSwitchReason &&
		graceValid &&
		obs.configFP != "" &&
		obs.configFP != r.lastAuthorizedConfig &&
		obs.configFP != r.lastSwitchConfig

	switch {
	case obs.mode == GateOpen && obs.valid && !obs.fault:
		if !r.globalAllowed {
			r.globalEpoch++
			r.globalCtx, r.globalCancel = context.WithCancel(context.Background())
			r.globalAllowed = true
			r.globalRevoked = false
		}
		r.defaultSwitchGrace = false
		r.globalFault = false
		r.lastAuthorizedConfig = obs.configFP
		r.lastSwitchConfig = ""
		r.graceUntil = obs.until
		r.graceAnchorWall = obs.anchorWall
		r.graceAnchorRaw = obs.anchorRaw
		r.graceAnchorMono = obs.anchorMono
		r.graceClock = obs.clock
		r.stopGraceTimerLocked()

	case isDefaultProxySwitch:
		// Global default node switch via EgressGate.SyncProxyRevision: keep
		// dedicated per-account routes alive within the remaining lease & clock
		// window while the primary gate drops default-route traffic.
		r.defaultSwitchGrace = true
		r.globalFault = false
		r.lastSwitchConfig = obs.configFP
		r.armGraceTimerLocked()

	case obs.mode == GateClosed && !obs.fault && obs.reason == proxyRevisionSwitchReason && r.defaultSwitchGrace && graceValid && obs.configFP != "" && obs.configFP == r.lastSwitchConfig:
		// Repeated observation of the same in-progress default proxy switch epoch.
		r.globalFault = false
		r.armGraceTimerLocked()

	case obs.mode == GateChecking && obs.valid && r.defaultSwitchGrace && graceValid:
		// Re-verification immediately following a global default node switch.
		// Fault drills still block new dials/DNS while fault==true.
		r.globalFault = obs.fault
		r.armGraceTimerLocked()

	default:
		// Global pause, safety revocation, check failure, lease expiry, clock drift,
		// config tamper, or unverified initial/offline boot: fail closed immediately
		// and tear down all live dedicated-account connections.
		r.stopGraceTimerLocked()
		wasActive := r.globalAllowed || r.defaultSwitchGrace
		r.globalAllowed = false
		r.defaultSwitchGrace = false
		r.globalFault = obs.fault
		r.lastSwitchConfig = ""
		r.graceUntil = time.Time{}
		r.graceAnchorWall = time.Time{}
		r.graceAnchorRaw = time.Time{}
		r.graceAnchorMono = 0
		r.graceClock = nil
		if wasActive {
			r.globalRevoked = true
			r.globalEpoch++
			oldGlobalCancel = r.globalCancel
			r.globalCtx, r.globalCancel = context.WithCancel(context.Background())
			r.globalCancel()
			revokeReason = obs.reason
			if revokeReason == "" {
				revokeReason = "primary_gate_closed"
			}
		} else if obs.mode == GateClosed && obs.reason != "" {
			r.globalRevoked = true
		}

		r.connMu.Lock()
		for ip, conns := range r.activeConns {
			for tc := range conns {
				killedConns = append(killedConns, tc)
			}
			delete(r.activeConns, ip)
		}
		r.connMu.Unlock()

		if wasActive || len(killedConns) > 0 {
			for _, entry := range r.routes {
				if entry != nil && entry.egress != nil {
					egressesToFlush = append(egressesToFlush, entry.egress)
				}
			}
			logger = r.logger
			if logger == nil {
				logger = slog.Default()
			}
		}
	}

	r.publishGlobalSnapshotLocked(obs.epoch)
	decision = globalGateDecision{
		epoch:              r.globalEpoch,
		allowed:            r.globalAllowed,
		fault:              r.globalFault,
		defaultSwitchGrace: r.defaultSwitchGrace,
		globalCtx:          r.globalCtx,
	}
	r.mu.Unlock()
	r.syncMu.Unlock()

	if oldGlobalCancel != nil {
		oldGlobalCancel()
	}
	for _, eg := range egressesToFlush {
		eg.ClearDNSCache()
		if eg.client != nil {
			if tr, ok := eg.client.Transport.(*http.Transport); ok {
				tr.CloseIdleConnections()
			}
		}
	}
	for _, tc := range killedConns {
		_ = tc.Close()
	}
	if logger != nil && len(killedConns) > 0 {
		logger.Info("account egress global gate kill-switch",
			slog.String("reason", revokeReason),
			slog.Int("closed_conns", len(killedConns)),
		)
	}
	return decision
}

// GlobalRevoked reports whether the global safety gate is currently closed/revoked
// for dedicated per-account routes.
func (r *AccountEgressRouter) GlobalRevoked() bool {
	if r == nil {
		return true
	}
	dec := r.syncPrimaryGate()
	return !dec.allowed || dec.fault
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

func (r *AccountEgressRouter) trackConn(srcIP netip.Addr, entry *accountRouteEntry, quarantineCtx context.Context, conn net.Conn, globalEpoch uint64, onClose func()) (net.Conn, error) {
	ip := srcIP.Unmap()
	r.mu.RLock()
	r.connMu.Lock()
	var failErr error
	if r.closed {
		failErr = ErrGateClosed
	} else if entry != nil {
		if entry.quarantined.Load() || (quarantineCtx != nil && quarantineCtx.Err() != nil) {
			failErr = ErrAccountQuarantined
		} else if entry.revoked.Load() || entry.ctx.Err() != nil || r.routes[ip] != entry {
			failErr = errAccountRouteRevoked
		} else if globalEpoch != 0 && (!r.globalAllowed || r.globalEpoch != globalEpoch || !r.graceClockWindowValidLocked()) {
			failErr = ErrGateClosed
		}
	} else {
		if r.routes[ip] != nil {
			failErr = errAccountRouteRevoked
		}
	}
	if failErr != nil {
		r.connMu.Unlock()
		r.mu.RUnlock()
		_ = conn.SetDeadline(time.Now())
		_ = conn.Close()
		if onClose != nil {
			onClose()
		}
		return nil, failErr
	}
	tc := &trackedConn{
		Conn:        conn,
		router:      r,
		srcIP:       ip,
		entry:       entry,
		globalEpoch: globalEpoch,
		onClose:     onClose,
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
		if acctID == "" {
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
		var cleanAliases []string
		if len(spec.Aliases) > 0 {
			cleanAliases = make([]string, 0, len(spec.Aliases))
			for _, rawAlias := range spec.Aliases {
				alias := strings.TrimSpace(rawAlias)
				if alias == "" || alias == acctID || slices.Contains(cleanAliases, alias) {
					continue
				}
				if prevIP, exists := seenAccounts[alias]; exists {
					return fmt.Errorf("duplicate account route alias %q in account routes (%s and %s)", alias, prevIP, ip)
				}
				seenAccounts[alias] = ip
				cleanAliases = append(cleanAliases, alias)
			}
		}
		dnsURL := strings.TrimSpace(spec.DNSURL)
		if dnsURL == "" {
			dnsURL = r.defaultDNS
		}
		spec.AccountID = acctID
		spec.Aliases = cleanAliases
		spec.GuestIP = ip.String()
		spec.ProxyURL = proxyURL
		spec.DNSURL = dnsURL
		next[ip] = spec
	}

	r.mu.Lock()
	updated := make(map[netip.Addr]*accountRouteEntry, len(next))
	for ip, spec := range next {
		if prev, ok := r.routes[ip]; ok && prev.accountID == spec.AccountID && prev.proxyURL == spec.ProxyURL && prev.dnsURL == spec.DNSURL {
			prev.aliases = slices.Clone(spec.Aliases)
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
					if e.quarantineCancel != nil {
						e.quarantineCancel()
					}
				}
			}
			r.mu.Unlock()
			return fmt.Errorf("init account egress for %q: %w", spec.AccountID, err)
		}
		ctx, cancel := context.WithCancel(context.Background())
		qCtx, qCancel := context.WithCancel(context.Background())
		port := 0
		if u, err := url.Parse(spec.ProxyURL); err == nil {
			if _, p, err := net.SplitHostPort(u.Host); err == nil {
				_, _ = fmt.Sscanf(p, "%d", &port)
			}
		}
		updated[ip] = &accountRouteEntry{
			accountID:        spec.AccountID,
			aliases:          slices.Clone(spec.Aliases),
			guestIP:          ip,
			proxyPort:        port,
			proxyURL:         spec.ProxyURL,
			dnsURL:           spec.DNSURL,
			egress:           eg,
			ctx:              ctx,
			cancel:           cancel,
			quarantineCtx:    qCtx,
			quarantineCancel: qCancel,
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
		if old.quarantineCancel != nil {
			old.quarantineCancel()
		}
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
			Aliases:   slices.Clone(entry.aliases),
			GuestIP:   entry.guestIP.String(),
			ProxyPort: entry.proxyPort,
		})
	}
	return out
}

func (r *AccountEgressRouter) findEntryLocked(accountID string) *accountRouteEntry {
	id := strings.TrimSpace(accountID)
	if id == "" {
		return nil
	}
	for _, entry := range r.routes {
		if entry != nil && (entry.accountID == id || slices.Contains(entry.aliases, id)) {
			return entry
		}
	}
	return nil
}

// RevokeAccount triggers the per-account isolation circuit breaker for a single
// account (matched by account_id or alias). It blocks new TCP/DNS traffic for
// that account, severs ONLY that account's live connections, and flushes ONLY
// that account's DNS cache and idle DoH sockets without disrupting other accounts.
func (r *AccountEgressRouter) RevokeAccount(accountID, reason string) (int, bool) {
	if r == nil {
		return 0, false
	}
	r.mu.Lock()
	entry := r.findEntryLocked(accountID)
	if entry == nil {
		r.mu.Unlock()
		return 0, false
	}
	entry.quarantined.Store(true)
	entry.quarantineReason = strings.TrimSpace(reason)
	entry.quarantineAt = time.Now().UTC()
	oldQCancel := entry.quarantineCancel
	qCtx, qCancel := context.WithCancel(context.Background())
	qCancel()
	entry.quarantineCtx = qCtx
	entry.quarantineCancel = qCancel

	r.connMu.Lock()
	connsMap := r.activeConns[entry.guestIP]
	var killed []*trackedConn
	if len(connsMap) > 0 {
		killed = make([]*trackedConn, 0, len(connsMap))
		for tc := range connsMap {
			killed = append(killed, tc)
		}
		delete(r.activeConns, entry.guestIP)
	}
	r.connMu.Unlock()

	eg := entry.egress
	acctID := entry.accountID
	guestIP := entry.guestIP.String()
	cleanReason := entry.quarantineReason
	logger := r.logger
	if logger == nil {
		logger = slog.Default()
	}
	r.mu.Unlock()

	if oldQCancel != nil {
		oldQCancel()
	}
	if eg != nil {
		eg.ClearDNSCache()
	}
	for _, tc := range killed {
		_ = tc.Close()
	}
	logger.Info("account egress isolated",
		slog.String("account_id", acctID),
		slog.String("guest_ip", guestIP),
		slog.String("reason", cleanReason),
		slog.Int("closed_conns", len(killed)),
	)
	return len(killed), true
}

// ClearAccountRevoke lifts the per-account isolation circuit breaker for
// accountID (matched by account_id or alias) so fresh connections can resume
// once the account's exit passes verification again.
func (r *AccountEgressRouter) ClearAccountRevoke(accountID string) bool {
	if r == nil {
		return false
	}
	r.mu.Lock()
	entry := r.findEntryLocked(accountID)
	if entry == nil {
		r.mu.Unlock()
		return false
	}
	oldQCancel := entry.quarantineCancel
	qCtx, qCancel := context.WithCancel(context.Background())
	entry.quarantineCtx = qCtx
	entry.quarantineCancel = qCancel
	entry.quarantineReason = ""
	entry.quarantineAt = time.Time{}
	entry.quarantined.Store(false)
	r.mu.Unlock()

	if oldQCancel != nil {
		oldQCancel()
	}
	return true
}

// AccountHealth returns a sorted snapshot of all registered per-account routes
// and their current isolation/quarantine state.
func (r *AccountEgressRouter) AccountHealth() []AccountHealthStatus {
	if r == nil {
		return nil
	}
	r.mu.RLock()
	r.connMu.Lock()
	out := make([]AccountHealthStatus, 0, len(r.routes))
	for _, entry := range r.routes {
		if entry == nil {
			continue
		}
		out = append(out, AccountHealthStatus{
			AccountID:   entry.accountID,
			Aliases:     slices.Clone(entry.aliases),
			GuestIP:     entry.guestIP.String(),
			ProxyPort:   entry.proxyPort,
			ActiveConns: len(r.activeConns[entry.guestIP]),
			Revoked:     entry.quarantined.Load(),
			Reason:      entry.quarantineReason,
			RevokedAt:   entry.quarantineAt,
		})
	}
	r.connMu.Unlock()
	r.mu.RUnlock()
	slices.SortFunc(out, func(a, b AccountHealthStatus) int {
		return strings.Compare(a.AccountID, b.AccountID)
	})
	return out
}

// DrainAll synchronously closes all active tracked connections across all
// routes and flushes every route's DNS cache and idle DoH HTTP sockets (used
// on host sleep/wake or uplink transitions).
func (r *AccountEgressRouter) DrainAll(reason string) int {
	if r == nil {
		return 0
	}
	r.mu.RLock()
	egresses := make([]*Egress, 0, len(r.routes))
	for _, entry := range r.routes {
		if entry != nil && entry.egress != nil {
			egresses = append(egresses, entry.egress)
		}
	}
	r.connMu.Lock()
	var killed []*trackedConn
	for ip, conns := range r.activeConns {
		for tc := range conns {
			killed = append(killed, tc)
		}
		delete(r.activeConns, ip)
	}
	r.connMu.Unlock()
	logger := r.logger
	if logger == nil {
		logger = slog.Default()
	}
	r.mu.RUnlock()

	if r.primary != nil && r.primary.raw != nil {
		r.primary.raw.ClearDNSCache()
	}
	for _, eg := range egresses {
		eg.ClearDNSCache()
	}
	for _, tc := range killed {
		_ = tc.Close()
	}
	if len(killed) > 0 {
		logger.Info("account egress drained all connections",
			slog.String("reason", strings.TrimSpace(reason)),
			slog.Int("closed_conns", len(killed)),
		)
	}
	return len(killed)
}

// Close cancels all active account egress contexts, stops primary gate watchers,
// and closes all tracked active connections.
func (r *AccountEgressRouter) Close() {
	if r == nil {
		return
	}
	var (
		stopWatch       func() bool
		oldGlobalCancel context.CancelFunc
		remainingConns  []*trackedConn
	)
	r.mu.Lock()
	r.closed = true
	r.globalAllowed = false
	r.defaultSwitchGrace = false
	r.globalRevoked = true
	r.globalEpoch++
	stopWatch = r.stopPrimaryWatch
	r.stopPrimaryWatch = nil
	r.watchedPrimaryCtx = nil
	r.stopGraceTimerLocked()
	oldGlobalCancel = r.globalCancel
	r.globalCtx, r.globalCancel = context.WithCancel(context.Background())
	r.globalCancel()
	r.publishGlobalSnapshotLocked(r.lastPrimaryEpoch)
	r.connMu.Lock()
	for ip, conns := range r.activeConns {
		for tc := range conns {
			remainingConns = append(remainingConns, tc)
		}
		delete(r.activeConns, ip)
	}
	r.connMu.Unlock()
	r.mu.Unlock()

	if stopWatch != nil {
		stopWatch()
	}
	if oldGlobalCancel != nil {
		oldGlobalCancel()
	}
	for _, tc := range remainingConns {
		_ = tc.Close()
	}
	_ = r.SetRoutes(nil)
}

func (r *AccountEgressRouter) lookupByIP(srcIP netip.Addr) *accountRouteEntry {
	entry, _, _ := r.lookupByIPWithQuarantine(srcIP)
	return entry
}

func (r *AccountEgressRouter) lookup(ctx context.Context) *accountRouteEntry {
	entry, _, _ := r.lookupWithQuarantine(ctx)
	return entry
}

func (r *AccountEgressRouter) lookupByIPWithQuarantine(srcIP netip.Addr) (*accountRouteEntry, context.Context, bool) {
	ip := srcIP.Unmap()
	r.mu.RLock()
	entry := r.routes[ip]
	var qCtx context.Context
	var quarantined bool
	if entry != nil {
		qCtx = entry.quarantineCtx
		quarantined = entry.quarantined.Load()
	}
	r.mu.RUnlock()
	return entry, qCtx, quarantined
}

func (r *AccountEgressRouter) lookupByAccountIDWithQuarantine(accountID string) (*accountRouteEntry, context.Context, bool) {
	id := strings.TrimSpace(accountID)
	if id == "" {
		return nil, nil, false
	}
	r.mu.RLock()
	defer r.mu.RUnlock()
	entry := r.findEntryLocked(id)
	if entry == nil {
		return nil, nil, false
	}
	return entry, entry.quarantineCtx, entry.quarantined.Load()
}

func (r *AccountEgressRouter) lookupWithQuarantine(ctx context.Context) (*accountRouteEntry, context.Context, bool) {
	srcIP, ok := types.SourceIPFromContext(ctx)
	if !ok {
		return nil, nil, false
	}
	return r.lookupByIPWithQuarantine(srcIP)
}

// Allows delegates outbound policy checks to primary, enforcing fail-closed rules
// (public IPv4 TCP only, no LAN/host/UDP/IPv6). When the global safety gate is
// closed (initial boot, offline mode, manual pause, safety check failure, lease
// expiry, or clock drift), registered per-account dedicated routes are ALSO
// blocked. Only during a bounded global default-node switch (SyncProxyRevision)
// from a previously open gate may dedicated account routes continue to pass
// public IPv4 TCP checks while default-IP traffic remains rejected in DialContext.
func (r *AccountEgressRouter) Allows(network string, dst netip.AddrPort) bool {
	if r == nil || r.primary == nil {
		return false
	}
	dec := r.syncPrimaryGate()
	if dec.allowed && !dec.fault && dec.defaultSwitchGrace && network == "tcp" && !isDiagnosticAddress(dst.String()) {
		r.mu.RLock()
		hasRoutes := len(r.routes) > 0
		r.mu.RUnlock()
		if hasRoutes {
			var pub Egress
			if pub.Allows(network, dst) {
				return true
			}
		}
	}
	return r.primary.Allows(network, dst)
}

// DialContext routes TCP connections originating from a dedicated account IP
// strictly through that account's Mihomo listener, and all other traffic through primary.
func (r *AccountEgressRouter) DialContext(ctx context.Context, network, addr string) (net.Conn, error) {
	if network != "tcp" && network != "tcp4" && network != "tcp6" {
		return nil, ErrGateClosed
	}
	trimmedAddr := strings.TrimSpace(addr)
	// Synthetic diagnostic targets (192.0.2.254:80 / legacy 198.18.0.254:80) must never
	// escape to an external upstream proxy and must NOT be tracked in r.activeConns:
	// their lifetime is strictly owned by primary EgressGate (open only during GateChecking
	// and revoked on any primary epoch transition). Tracking them in r.activeConns caused
	// syncPrimaryGate() — invoked immediately by gvisor-tap-vsock's post-dial
	// policy.Allows() recheck — to close the just-opened diagnostic pipe during GateChecking.
	if isDiagnosticAddress(trimmedAddr) {
		r.mu.RLock()
		closed := r.closed
		r.mu.RUnlock()
		if closed || r.primary == nil {
			return nil, ErrGateClosed
		}
		return r.primary.DialContext(ctx, network, trimmedAddr)
	}
	srcIP, hasSrcIP := types.SourceIPFromContext(ctx)
	if hasSrcIP {
		srcIP = srcIP.Unmap()
		if entry, qCtx, quarantined := r.lookupByIPWithQuarantine(srcIP); entry != nil {
			if quarantined || (qCtx != nil && qCtx.Err() != nil) {
				if r.primary != nil {
					r.primary.mu.Lock()
					r.primary.state.Counters.TCPDenied++
					r.primary.mu.Unlock()
				}
				return nil, ErrAccountQuarantined
			}
			if entry.revoked.Load() || entry.ctx.Err() != nil {
				return nil, errAccountRouteRevoked
			}
			dst, parseErr := netip.ParseAddrPort(trimmedAddr)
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
			dec := r.syncPrimaryGate()
			if !dec.allowed || dec.fault {
				if r.primary != nil {
					r.primary.mu.Lock()
					r.primary.state.Counters.TCPDenied++
					r.primary.mu.Unlock()
				}
				return nil, ErrGateClosed
			}
			dialCtx, cancelDial := mergeCancel4(ctx, entry.ctx, qCtx, dec.globalCtx)
			defer cancelDial()
			connCtx, cancelConn := mergeCancel3(entry.ctx, qCtx, dec.globalCtx)
			conn, err := entry.egress.DialContextWithLifetime(dialCtx, connCtx, network, dst.String())
			if err != nil {
				cancelConn()
				return nil, err
			}
			return r.trackConn(srcIP, entry, qCtx, conn, dec.epoch, cancelConn)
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
		return r.trackConn(srcIP, nil, nil, conn, 0, nil)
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

	acctID := strings.TrimSpace(accountID)
	if acctID == "" {
		return r.primary.DialHostContext(ctx, network, target)
	}
	entry, qCtx, quarantined := r.lookupByAccountIDWithQuarantine(acctID)
	if entry == nil {
		// Only an explicitly unbound "default" partition (when no route claims
		// the "default" key or alias) uses the global primary exit. Any other
		// explicit non-empty account ID missing from the route table MUST fail
		// closed so bound/adopted/unknown accounts never silently leak over the
		// global exit IP.
		if acctID == "default" {
			return r.primary.DialHostContext(ctx, network, target)
		}
		return nil, fmt.Errorf("%w: %s", ErrAccountRouteNotFound, acctID)
	}
	if quarantined || (qCtx != nil && qCtx.Err() != nil) {
		r.primary.mu.Lock()
		r.primary.state.Counters.TCPDenied++
		r.primary.mu.Unlock()
		return nil, ErrAccountQuarantined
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
	dialCtx, cancelDial := mergeCancel3(gateDialCtx, entry.ctx, qCtx)
	defer cancelDial()
	connCtx, cancelConn := mergeCancel3(gateEpochCtx, entry.ctx, qCtx)

	rawConn, err := entry.egress.DialContextWithLifetime(dialCtx, connCtx, network, target)
	if err != nil {
		cancelConn()
		return nil, err
	}
	gateTracked, err := r.primary.track(rawConn, epoch)
	if err != nil {
		cancelConn()
		return nil, err
	}
	return r.trackConn(entry.guestIP, entry, qCtx, gateTracked, 0, cancelConn)
}

// ExchangeDNS routes DNS queries from a dedicated account IP through that
// account's dedicated DoH transport, and all other queries through primary.
func (r *AccountEgressRouter) ExchangeDNS(ctx context.Context, query *dns.Msg) (*dns.Msg, error) {
	if entry, qCtx, quarantined := r.lookupWithQuarantine(ctx); entry != nil {
		if quarantined || (qCtx != nil && qCtx.Err() != nil) {
			if r.primary != nil {
				r.primary.mu.Lock()
				r.primary.state.Counters.DNSDenied++
				r.primary.mu.Unlock()
			}
			return nil, ErrAccountQuarantined
		}
		if entry.revoked.Load() || entry.ctx.Err() != nil {
			return nil, errAccountRouteRevoked
		}
		dec := r.syncPrimaryGate()
		if !dec.allowed || dec.fault {
			if r.primary != nil {
				r.primary.mu.Lock()
				r.primary.state.Counters.DNSDenied++
				r.primary.mu.Unlock()
			}
			return nil, ErrGateClosed
		}
		dnsCtx, cancel := mergeCancel4(ctx, entry.ctx, qCtx, dec.globalCtx)
		defer cancel()
		reply, err := entry.egress.ExchangeDNS(dnsCtx, query)
		if err != nil {
			return nil, err
		}
		after := r.syncPrimaryGate()
		if entry.quarantined.Load() || (qCtx != nil && qCtx.Err() != nil) {
			return nil, ErrAccountQuarantined
		}
		if !after.allowed || after.fault || after.epoch != dec.epoch || entry.revoked.Load() || entry.ctx.Err() != nil {
			return nil, ErrGateClosed
		}
		return reply, nil
	}
	if r.primary == nil {
		return nil, ErrGateClosed
	}
	return r.primary.ExchangeDNS(ctx, query)
}

func mergeCancel3(parent, ctxA, ctxB context.Context) (context.Context, context.CancelFunc) {
	ctx, cancel := context.WithCancel(parent)
	var stopA, stopB func() bool
	if ctxA != nil {
		stopA = context.AfterFunc(ctxA, cancel)
	}
	if ctxB != nil {
		stopB = context.AfterFunc(ctxB, cancel)
	}
	return ctx, func() {
		if stopB != nil {
			stopB()
		}
		if stopA != nil {
			stopA()
		}
		cancel()
	}
}

func mergeCancel4(parent, ctxA, ctxB, ctxC context.Context) (context.Context, context.CancelFunc) {
	ctx, cancel := context.WithCancel(parent)
	var stopA, stopB, stopC func() bool
	if ctxA != nil {
		stopA = context.AfterFunc(ctxA, cancel)
	}
	if ctxB != nil {
		stopB = context.AfterFunc(ctxB, cancel)
	}
	if ctxC != nil {
		stopC = context.AfterFunc(ctxC, cancel)
	}
	return ctx, func() {
		if stopC != nil {
			stopC()
		}
		if stopB != nil {
			stopB()
		}
		if stopA != nil {
			stopA()
		}
		cancel()
	}
}
