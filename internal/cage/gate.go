package cage

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"net"
	"net/http"
	"net/netip"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/miekg/dns"
)

const (
	GateClosed              = "closed"
	GateChecking            = "checking"
	GateOpen                = "open"
	GateLease               = 90 * time.Second
	GateClockSkewLimit      = 5 * time.Second
	DiagnosticHost          = "192.0.2.254"
	DiagnosticAddress       = "192.0.2.254:80"
	legacyDiagnosticHost    = "198.18.0.254"
	legacyDiagnosticAddress = "198.18.0.254:80"
)

func isDiagnosticHost(host string) bool {
	return host == DiagnosticHost || host == legacyDiagnosticHost
}

func isDiagnosticAddress(addr string) bool {
	return addr == DiagnosticAddress || addr == legacyDiagnosticAddress
}

var ErrGateClosed = errors.New("LadyBox 外网未放行，请在工作台完成关键检查")

type GateCounters struct {
	TCPDenied     uint64 `json:"tcp_denied"`
	UDPDenied     uint64 `json:"udp_denied"`
	IPv6Denied    uint64 `json:"ipv6_denied"`
	PrivateDenied uint64 `json:"private_denied"`
	DNSDenied     uint64 `json:"dns_denied"`
	ProbeTCP      uint64 `json:"probe_tcp"`
	ProbeDNS      uint64 `json:"probe_dns"`
	FaultTCP      uint64 `json:"fault_tcp"`
	FaultDNS      uint64 `json:"fault_dns"`
}

type GateStatus struct {
	IPv6LinkProbeCheck string        `json:"ipv6_link_probe_check,omitempty"`
	Epoch              uint64        `json:"epoch"`
	PolicyVerified     bool          `json:"policy_verified"`
	Policy             string        `json:"policy"`
	RunID              string        `json:"run_id"`
	CheckID            string        `json:"check_id,omitempty"`
	CheckStartedAt     time.Time     `json:"check_started_at,omitempty"`
	Configuration      string        `json:"configuration"`
	Mode               string        `json:"mode"`
	Fault              bool          `json:"fault"`
	Until              time.Time     `json:"until"`
	Reason             string        `json:"reason,omitempty"`
	Counters           GateCounters  `json:"counters"`
	Connections        int           `json:"connections"`
	Report             *SafetyReport `json:"report,omitempty"`
}

type gateSnapshot struct {
	epoch      uint64
	mode       string
	until      time.Time
	anchorWall time.Time
	anchorRaw  time.Time
	anchorMono time.Duration
	clock      func() (wall time.Time, mono time.Duration)
}

// EgressGate is owned by the hostagent, not by the guest or browser UI.
// Checking permits only the bounded synthetic diagnostic service. Public TCP
// and arbitrary DNS remain closed until the complete report is accepted.
type EgressGate struct {
	config                            Config
	mu                                sync.Mutex
	snapshot                          atomic.Pointer[gateSnapshot]
	raw, diagnostic, failedDiagnostic *Egress
	state                             GateStatus
	epoch                             uint64
	epochContext                      context.Context
	cancel                            context.CancelFunc
	timer                             *time.Timer
	connections                       map[*gateConn]struct{}
	probeRequests                     int
	clock                             func() (wall time.Time, mono time.Duration)
	anchorWall                        time.Time
	anchorMono                        time.Duration
	anchorRaw                         time.Time
}

func NewEgressGate(cfg Config) (*EgressGate, error) {
	raw, err := NewEgress(cfg)
	if err != nil {
		return nil, err
	}
	diagnostic, err := NewEgress(cfg)
	if err != nil {
		return nil, err
	}
	failed, err := NewEgress(cfg)
	if err != nil {
		return nil, err
	}
	failed.connect = unavailableProxy{}
	diagnostic.client.Transport.(*http.Transport).DisableKeepAlives = true
	failed.client.Transport.(*http.Transport).DisableKeepAlives = true
	ctx, cancel := context.WithCancel(context.Background())
	var id [16]byte
	if _, err = rand.Read(id[:]); err != nil {
		cancel()
		return nil, err
	}
	g := &EgressGate{config: cfg, raw: raw, diagnostic: diagnostic, failedDiagnostic: failed,
		epochContext: ctx, cancel: cancel, connections: make(map[*gateConn]struct{}),
		state: GateStatus{Policy: SafetyPolicyVersion, RunID: hex.EncodeToString(id[:]), Configuration: cfg.Fingerprint(), Mode: GateClosed, Reason: "等待关键检查"}}
	g.publishSnapshotLocked()
	// DoH pools must obey revocation too; only this private transport can dial
	// the configured resolver hostname without accepting a guest-supplied host.
	raw.client.Transport.(*http.Transport).DialContext = g.dialDNS
	return g, nil
}

func (g *EgressGate) publishSnapshotLocked() {
	g.snapshot.Store(&gateSnapshot{
		epoch:      g.epoch,
		mode:       g.state.Mode,
		until:      g.state.Until,
		anchorWall: g.anchorWall,
		anchorRaw:  g.anchorRaw,
		anchorMono: g.anchorMono,
		clock:      g.clock,
	})
}

// SyncProxyRevision revokes every old connection/report while preserving the
// VM. A new proxy generation may carry its node's exit policy. Transports and
// guest settings stay identical. Completing a previously empty anchor is also
// allowed; both changes revoke authorization and require a fresh safety report.
func (g *EgressGate) SyncProxyRevision(cfg Config) error {
	if err := cfg.Validate(); err != nil {
		return err
	}
	g.mu.Lock()
	before, after := g.config, cfg
	oldPolicy, newPolicy := before.ExitPolicy.Normalized(), after.ExitPolicy.Normalized()
	initialBinding := oldPolicy.NeedsBinding() && !newPolicy.NeedsBinding() &&
		oldPolicy.Mode == newPolicy.Mode && oldPolicy.Scope == newPolicy.Scope &&
		(oldPolicy.IP == "" || oldPolicy.IP == newPolicy.IP) &&
		(oldPolicy.CountryCode == "" || oldPolicy.CountryCode == newPolicy.CountryCode) &&
		(oldPolicy.Region == "" || oldPolicy.Region == newPolicy.Region) &&
		(oldPolicy.City == "" || oldPolicy.City == newPolicy.City) &&
		(oldPolicy.Timezone == "" || oldPolicy.Timezone == newPolicy.Timezone) &&
		(oldPolicy.ASN == "" || oldPolicy.ASN == newPolicy.ASN)
	if before.ProxyRevision != after.ProxyRevision || initialBinding {
		before.ExitPolicy, after.ExitPolicy = ExitPolicy{}, ExitPolicy{}
	}
	before.ProxyRevision, after.ProxyRevision = "", ""
	if !before.Equal(after) || cfg.ProxyRevision == "" {
		g.mu.Unlock()
		return errors.New("出口地址或环境设置变化需要重启环境")
	}
	connections := g.transitionLocked(GateClosed, false, "代理节点已变更，等待重新检查")
	g.config = cfg
	g.state.Configuration = cfg.Fingerprint()
	g.state.Report = nil
	g.mu.Unlock()
	g.raw.ClearDNSCache()
	closeGateConnections(connections)
	return nil
}

func (g *EgressGate) recordClockAnchorLocked() time.Time {
	if g.clock != nil {
		w, m := g.clock()
		g.anchorWall = w.Round(0)
		g.anchorMono = m
		return g.anchorWall
	}
	raw := time.Now()
	g.anchorRaw = raw
	g.anchorWall = raw.Round(0)
	return g.anchorWall
}

func (g *EgressGate) nowAndSkewLocked() (time.Time, time.Duration) {
	if g.clock != nil {
		w, m := g.clock()
		wall := w.Round(0)
		if g.anchorWall.IsZero() {
			return wall, 0
		}
		return wall, wall.Sub(g.anchorWall) - (m - g.anchorMono)
	}
	raw := time.Now()
	wall := raw.Round(0)
	if g.anchorWall.IsZero() {
		return wall, 0
	}
	return wall, wall.Sub(g.anchorWall) - raw.Sub(g.anchorRaw)
}

func (g *EgressGate) checkClockLocked() []*gateConn {
	if g.state.Mode == GateClosed {
		return nil
	}
	wall, skew := g.nowAndSkewLocked()
	if skew > GateClockSkewLimit || skew < -GateClockSkewLimit {
		return g.transitionLocked(GateClosed, false, "检测到系统休眠或时钟跳变，外网已关闭，等待重新检查")
	}
	if !wall.Before(g.state.Until) {
		return g.transitionLocked(GateClosed, false, "检查或监测授权已到期")
	}
	return nil
}

func (g *EgressGate) Status() GateStatus {
	g.mu.Lock()
	expired := g.checkClockLocked()
	s := g.state
	s.Epoch = g.epoch
	s.PolicyVerified = g.raw.Allows("tcp", netip.MustParseAddrPort("1.1.1.1:443")) &&
		!g.raw.Allows("udp", netip.MustParseAddrPort("1.1.1.1:3478")) &&
		!g.raw.Allows("icmp", netip.MustParseAddrPort("1.1.1.1:1")) &&
		!g.raw.Allows("tcp", netip.MustParseAddrPort("[2606:4700:4700::1111]:443")) &&
		!g.raw.Allows("tcp", netip.MustParseAddrPort("127.0.0.1:17777"))
	s.Connections = len(g.connections)
	if s.Report != nil {
		r := *s.Report
		r.Checks = append([]SafetyCheck(nil), r.Checks...)
		s.Report = &r
	}
	g.mu.Unlock()
	closeGateConnections(expired)
	return s
}

func (g *EgressGate) validLocked(epoch uint64) bool {
	if g.epoch != epoch || g.state.Mode == GateClosed {
		return false
	}
	wall, skew := g.nowAndSkewLocked()
	if skew > GateClockSkewLimit || skew < -GateClockSkewLimit {
		return false
	}
	return wall.Before(g.state.Until)
}

func (g *EgressGate) armLocked(duration time.Duration) {
	now, _ := g.nowAndSkewLocked()
	g.armUntilLocked(now.Add(duration))
}

func (g *EgressGate) armUntilLocked(until time.Time) {
	if g.timer != nil {
		g.timer.Stop()
	}
	now := g.recordClockAnchorLocked()
	until = until.Round(0)
	g.state.Until = until
	g.publishSnapshotLocked()
	delay := until.Sub(now)
	if delay < 0 {
		delay = 0
	}
	epoch := g.epoch
	g.timer = time.AfterFunc(delay, func() {
		g.mu.Lock()
		if epoch != g.epoch {
			g.mu.Unlock()
			return
		}
		connections := g.checkClockLocked()
		g.mu.Unlock()
		closeGateConnections(connections)
	})
}

// Caller holds mu; connection closure happens after unlocking. The epoch is
// invalidated before any connection can finish registering after a revoke.
func (g *EgressGate) transitionLocked(mode string, fault bool, reason string) []*gateConn {
	g.cancel()
	if g.timer != nil {
		g.timer.Stop()
	}
	g.epoch++
	g.epochContext, g.cancel = context.WithCancel(context.Background())
	g.state.Mode, g.state.Fault, g.state.Reason = mode, fault, reason
	g.state.Until = time.Time{}
	g.anchorWall = time.Time{}
	g.anchorRaw = time.Time{}
	g.anchorMono = 0
	if mode == GateClosed {
		g.state.CheckID = ""
	}
	g.publishSnapshotLocked()
	connections := make([]*gateConn, 0, len(g.connections))
	for c := range g.connections {
		connections = append(connections, c)
	}
	g.connections = make(map[*gateConn]struct{})
	return connections
}

func closeGateConnections(connections []*gateConn) {
	for _, c := range connections {
		_ = c.Close()
	}
}

func (g *EgressGate) Close(reason string) {
	g.mu.Lock()
	connections := g.transitionLocked(GateClosed, false, reason)
	g.mu.Unlock()
	g.raw.ClearDNSCache()
	closeGateConnections(connections)
}

// DrainConnectionsOnDrift closes all active tracked connections and flushes
// cached DNS mappings plus idle DoH HTTP sockets so long-lived HTTP/2 or
// WebSocket sessions cannot stay pinned to a previous exit IP or host uplink.
// When the gate is currently GateOpen within a valid lease, the authorization
// lease is preserved while advancing the connection epoch so existing sockets
// fail closed and fresh connections dial over the updated path.
func (g *EgressGate) DrainConnectionsOnDrift(reason string) int {
	g.mu.Lock()
	expired := g.checkClockLocked()
	var connections []*gateConn
	if g.state.Mode == GateOpen && g.validLocked(g.epoch) {
		until := g.state.Until
		g.cancel()
		g.epoch++
		g.epochContext, g.cancel = context.WithCancel(context.Background())
		connections = make([]*gateConn, 0, len(g.connections))
		for c := range g.connections {
			connections = append(connections, c)
		}
		g.connections = make(map[*gateConn]struct{})
		g.armUntilLocked(until)
	} else {
		connections = make([]*gateConn, 0, len(g.connections))
		for c := range g.connections {
			connections = append(connections, c)
		}
		g.connections = make(map[*gateConn]struct{})
	}
	g.mu.Unlock()
	g.raw.ClearDNSCache()
	closeGateConnections(expired)
	closeGateConnections(connections)
	return len(connections) + len(expired)
}

func (g *EgressGate) BeginCheck() error {
	var id [16]byte
	if _, err := rand.Read(id[:]); err != nil {
		return err
	}
	g.mu.Lock()
	connections := g.transitionLocked(GateChecking, false, "关键检查进行中")
	now, _ := g.nowAndSkewLocked()
	g.state.CheckID = hex.EncodeToString(id[:])
	g.state.IPv6LinkProbeCheck = ""
	g.state.CheckStartedAt = now
	g.probeRequests = 0
	g.armUntilLocked(now.Add(3 * time.Minute))
	g.mu.Unlock()
	closeGateConnections(connections)
	return nil
}

func (g *EgressGate) SetFault(fault bool) error {
	g.mu.Lock()
	expired := g.checkClockLocked()
	if g.state.Mode != GateChecking || !g.validLocked(g.epoch) {
		g.mu.Unlock()
		closeGateConnections(expired)
		return ErrGateClosed
	}
	until := g.state.Until
	connections := g.transitionLocked(GateChecking, fault, "关键检查进行中")
	g.armUntilLocked(until)
	g.mu.Unlock()
	closeGateConnections(expired)
	closeGateConnections(connections)
	return nil
}

func (g *EgressGate) Grant(report SafetyReport) error {
	g.mu.Lock()
	expired := g.checkClockLocked()
	now, _ := g.nowAndSkewLocked()
	if g.state.Mode != GateChecking || !g.validLocked(g.epoch) || report.CheckID != g.state.CheckID || report.CreatedAt.Round(0).Before(g.state.CheckStartedAt) {
		g.mu.Unlock()
		closeGateConnections(expired)
		return errors.New("检测会话已失效，请重新检测")
	}
	if err := report.Authorizes(g.state.RunID, g.state.Configuration, now); err != nil {
		g.mu.Unlock()
		closeGateConnections(expired)
		return err
	}
	connections := g.transitionLocked(GateOpen, false, "")
	g.state.CheckID = ""
	report.Checks = append([]SafetyCheck(nil), report.Checks...)
	g.state.Report = &report
	g.armReportLeaseLocked(report)
	g.mu.Unlock()
	closeGateConnections(expired)
	closeGateConnections(connections)
	return nil
}

func (g *EgressGate) Renew(reportID string) error {
	g.mu.Lock()
	expired := g.checkClockLocked()
	now, _ := g.nowAndSkewLocked()
	if g.state.Mode != GateOpen || !g.validLocked(g.epoch) || g.state.Report == nil || g.state.Report.ID != reportID {
		g.mu.Unlock()
		closeGateConnections(expired)
		return ErrGateClosed
	}
	if err := g.state.Report.Authorizes(g.state.RunID, g.state.Configuration, now); err != nil {
		g.mu.Unlock()
		closeGateConnections(expired)
		return err
	}
	g.armReportLeaseLocked(*g.state.Report)
	g.mu.Unlock()
	closeGateConnections(expired)
	return nil
}

func (g *EgressGate) armReportLeaseLocked(report SafetyReport) {
	now, _ := g.nowAndSkewLocked()
	until := now.Add(GateLease)
	if expiry := report.CreatedAt.Round(0).Add(SafetyReportLifetime); expiry.Before(until) {
		until = expiry
	}
	g.armUntilLocked(until)
}

func (g *EgressGate) Allows(network string, dst netip.AddrPort) bool {
	g.mu.Lock()
	expired := g.checkClockLocked()
	active := g.validLocked(g.epoch)
	if active && g.state.Mode == GateChecking && network == "tcp" && isDiagnosticAddress(dst.String()) {
		g.mu.Unlock()
		closeGateConnections(expired)
		return true
	}
	public := g.raw.Allows(network, dst)
	if active && g.state.Mode == GateOpen && public {
		g.mu.Unlock()
		closeGateConnections(expired)
		return true
	}
	switch network {
	case "tcp":
		g.state.Counters.TCPDenied++
	case "udp":
		g.state.Counters.UDPDenied++
	}
	if dst.Addr().Is6() {
		g.state.Counters.IPv6Denied++
	}
	if !g.raw.public.Allows("tcp", dst) {
		g.state.Counters.PrivateDenied++
	}
	g.mu.Unlock()
	closeGateConnections(expired)
	return false
}

func (g *EgressGate) operation(ctx context.Context, diagnostic bool) (context.Context, context.Context, func(), uint64, error) {
	g.mu.Lock()
	expired := g.checkClockLocked()
	if !g.validLocked(g.epoch) || (!diagnostic && g.state.Mode != GateOpen) || (diagnostic && g.state.Mode != GateChecking) {
		g.mu.Unlock()
		closeGateConnections(expired)
		return nil, nil, nil, 0, ErrGateClosed
	}
	epochCtx := g.epochContext
	child, cancel := context.WithCancel(ctx)
	stop := context.AfterFunc(epochCtx, cancel)
	epoch := g.epoch
	g.mu.Unlock()
	closeGateConnections(expired)
	return child, epochCtx, func() { stop(); cancel() }, epoch, nil
}

func (g *EgressGate) track(c net.Conn, epoch uint64) (net.Conn, error) {
	g.mu.Lock()
	expired := g.checkClockLocked()
	if !g.validLocked(epoch) || len(g.connections) >= 1024 {
		g.mu.Unlock()
		closeGateConnections(expired)
		_ = c.SetDeadline(time.Now())
		_ = c.Close()
		return nil, ErrGateClosed
	}
	wrapped := &gateConn{Conn: c, gate: g, epoch: epoch}
	g.connections[wrapped] = struct{}{}
	g.mu.Unlock()
	closeGateConnections(expired)
	return wrapped, nil
}

func (g *EgressGate) DialContext(ctx context.Context, network, addr string) (net.Conn, error) {
	dst, err := netip.ParseAddrPort(addr)
	if err != nil || (network != "tcp" && network != "tcp4" && network != "tcp6") {
		return nil, ErrGateClosed
	}
	if isDiagnosticAddress(addr) {
		return g.dialDiagnostic(ctx)
	}
	if !g.raw.Allows("tcp", dst) {
		return nil, ErrGateClosed
	}
	return g.dialDNS(ctx, network, addr)
}

// DialHostContext enforces the same fail-closed gate, diagnostic probe, and
// netguard policies as DialContext while also accepting public FQDNs for
// host-side embedded browser tunnels (resolved strictly remotely by the proxy,
// never by the host OS resolver).
func (g *EgressGate) DialHostContext(ctx context.Context, network, addr string) (net.Conn, error) {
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
		return g.dialDiagnostic(ctx)
	}
	if ip, parseErr := netip.ParseAddr(host); parseErr == nil {
		dst := netip.AddrPortFrom(ip.Unmap(), uint16(port))
		if !g.raw.Allows("tcp", dst) {
			g.mu.Lock()
			g.state.Counters.TCPDenied++
			if ip.Is6() {
				g.state.Counters.IPv6Denied++
			}
			if !g.raw.public.Allows("tcp", dst) {
				g.state.Counters.PrivateDenied++
			}
			g.mu.Unlock()
			return nil, ErrGateClosed
		}
		return g.dialDNS(ctx, network, dst.String())
	}
	domain := strings.ToLower(strings.TrimSuffix(host, "."))
	if !validProxyDomain(domain) {
		g.mu.Lock()
		g.state.Counters.TCPDenied++
		g.state.Counters.PrivateDenied++
		g.mu.Unlock()
		return nil, ErrGateClosed
	}
	return g.dialDNS(ctx, network, net.JoinHostPort(domain, strconv.Itoa(port)))
}

// Shared guarded dial; the resolver is the only caller allowed to supply names.
func (g *EgressGate) dialDNS(ctx context.Context, network, addr string) (net.Conn, error) {
	dialCtx, epochCtx, done, epoch, err := g.operation(ctx, false)
	if err != nil {
		return nil, err
	}
	defer done()
	c, err := g.raw.DialContextWithLifetime(dialCtx, epochCtx, network, addr)
	if err != nil {
		return nil, err
	}
	return g.track(c, epoch)
}

func (g *EgressGate) ExchangeDNS(ctx context.Context, query *dns.Msg) (*dns.Msg, error) {
	ctx, _, done, epoch, err := g.operation(ctx, false)
	if err != nil {
		g.mu.Lock()
		g.state.Counters.DNSDenied++
		g.mu.Unlock()
		return nil, err
	}
	defer done()
	r, err := g.raw.ExchangeDNS(ctx, query)
	g.mu.Lock()
	expired := g.checkClockLocked()
	valid := g.validLocked(epoch)
	g.mu.Unlock()
	closeGateConnections(expired)
	if !valid {
		return nil, ErrGateClosed
	}
	return r, err
}

type gateConn struct {
	net.Conn
	gate  *EgressGate
	epoch uint64
	once  sync.Once
}

func (c *gateConn) valid() bool {
	snap := c.gate.snapshot.Load()
	if snap != nil && snap.epoch == c.epoch && snap.mode != GateClosed && !snap.until.IsZero() {
		var wall time.Time
		var skew time.Duration
		if snap.clock != nil {
			w, m := snap.clock()
			wall = w.Round(0)
			if !snap.anchorWall.IsZero() {
				skew = wall.Sub(snap.anchorWall) - (m - snap.anchorMono)
			}
		} else {
			raw := time.Now()
			wall = raw.Round(0)
			if !snap.anchorWall.IsZero() {
				skew = wall.Sub(snap.anchorWall) - raw.Sub(snap.anchorRaw)
			}
		}
		if skew <= GateClockSkewLimit && skew >= -GateClockSkewLimit && wall.Before(snap.until) {
			return true
		}
	}
	c.gate.mu.Lock()
	expired := c.gate.checkClockLocked()
	ok := c.gate.validLocked(c.epoch)
	c.gate.mu.Unlock()
	closeGateConnections(expired)
	return ok
}
func (c *gateConn) Read(b []byte) (int, error) {
	if !c.valid() {
		_ = c.Close()
		return 0, ErrGateClosed
	}
	return c.Conn.Read(b)
}
func (c *gateConn) Write(b []byte) (int, error) {
	if !c.valid() {
		_ = c.Close()
		return 0, ErrGateClosed
	}
	return c.Conn.Write(b)
}

func (c *gateConn) CloseWrite() error {
	return closeWrite(c.Conn)
}

func (c *gateConn) Close() error {
	var err error
	c.once.Do(func() {
		_ = c.Conn.SetDeadline(time.Now())
		err = c.Conn.Close()
		c.gate.mu.Lock()
		delete(c.gate.connections, c)
		c.gate.mu.Unlock()
	})
	return err
}

type unavailableProxy struct{}

func (unavailableProxy) DialContext(context.Context, string, string) (net.Conn, error) {
	return nil, errors.New("proxy outage drill")
}
