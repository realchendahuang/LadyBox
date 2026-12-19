package browser

import (
	"bufio"
	"bytes"
	"context"
	"crypto/subtle"
	"encoding/base64"
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/sylvinus/agent-vm/internal/cage"
	"github.com/sylvinus/agent-vm/internal/netguard"
	"github.com/sylvinus/agent-vm/internal/workbench/core"
)

const (
	defaultOAuthCallbackTTL = 15 * time.Minute
	defaultPreviewPortTTL   = 6 * time.Hour
	maxProxyHeaderBytes     = 32 << 10
	proxyRelayBufSize       = 32 << 10
)

var (
	errProxyForbidden      = errors.New("proxy destination forbidden")
	errProxyHeaderTooLarge = errors.New("proxy request headers exceed limit")
	proxyBufPool           = sync.Pool{
		New: func() any {
			b := make([]byte, proxyRelayBufSize)
			return &b
		},
	}
)

type loopbackGrant struct {
	port      int
	kind      string // "oauth" | "preview"
	loginID   string
	accountID string
	expiresAt time.Time
}

type trackedProxyConn struct {
	username     string
	accountID    string
	loopbackPort int
	client       net.Conn
	upstream     net.Conn
}

// HostBrowserProxyConfig configures the loopback-only Fail-Closed proxy gateway
// serving the host embedded Electron Chromium browser.
type HostBrowserProxyConfig struct {
	// DialEgress dials public outbound targets and 192.0.2.254:80 diagnostic
	// probes through vz-hostagent's AccountEgressRouter / EgressGate.
	DialEgress func(ctx context.Context, accountID, target string) (net.Conn, error)
	// DialGuestLoopback dials explicitly allowlisted VM loopback ports strictly
	// over AF_VSOCK:9002 (optionally entering accountID's Linux netns).
	DialGuestLoopback func(ctx context.Context, accountID string, port int) (net.Conn, error)
	// ForbiddenHostPorts returns host-local ports (workbench, IDE, host-browser,
	// Mihomo, etc.) that must never be allowlisted or reached via loopback.
	ForbiddenHostPorts func() []int
	Logger             *slog.Logger
}

// HostBrowserProxy exposes a single loopback TCP port speaking both HTTP/HTTPS
// CONNECT and SOCKS5 (RFC 1928/1929, TCP CONNECT only; UDP ASSOCIATE rejected).
// All traffic is strictly fail-closed: unauthenticated requests, private/LAN/IPv6
// targets, non-allowlisted loopback targets, and outbound connections while the
// VM EgressGate is closed are unconditionally refused.
type HostBrowserProxy struct {
	cfg          HostBrowserProxyConfig
	logger       *slog.Logger
	publicPolicy netguard.Policy

	ln    net.Listener
	port  int
	token string

	ctx    context.Context
	cancel context.CancelFunc
	wg     sync.WaitGroup

	mu              sync.Mutex
	closed          bool
	activeAccount   string
	loginAccounts   map[string]string       // loginID -> accountID
	revokedAccounts map[string]string       // accountID -> quarantine reason
	loopbackAllow   map[int][]loopbackGrant // port -> active grants
	activeConns     map[*trackedProxyConn]struct{}
}

// StartHostBrowserProxy starts a Fail-Closed loopback proxy on 127.0.0.1:0.
func StartHostBrowserProxy(parent context.Context, cfg HostBrowserProxyConfig) (*HostBrowserProxy, error) {
	if parent == nil {
		parent = context.Background()
	}
	logger := cfg.Logger
	if logger == nil {
		logger = slog.Default()
	}
	ln, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		return nil, fmt.Errorf("listen host browser proxy: %w", err)
	}
	tcpAddr, ok := ln.Addr().(*net.TCPAddr)
	if !ok || tcpAddr.Port <= 0 {
		_ = ln.Close()
		return nil, errors.New("unexpected host browser proxy listener address")
	}
	ctx, cancel := context.WithCancel(parent)
	p := &HostBrowserProxy{
		cfg:             cfg,
		logger:          logger,
		ln:              ln,
		port:            tcpAddr.Port,
		token:           core.RandomToken(),
		ctx:             ctx,
		cancel:          cancel,
		activeAccount:   "default",
		loginAccounts:   make(map[string]string),
		revokedAccounts: make(map[string]string),
		loopbackAllow:   make(map[int][]loopbackGrant),
		activeConns:     make(map[*trackedProxyConn]struct{}),
	}
	p.wg.Add(1)
	go p.acceptLoop()
	return p, nil
}

// Addr returns "127.0.0.1:<port>".
func (p *HostBrowserProxy) Addr() string {
	if p == nil || p.ln == nil {
		return ""
	}
	return p.ln.Addr().String()
}

// Port returns the bound loopback TCP port.
func (p *HostBrowserProxy) Port() int {
	if p == nil {
		return 0
	}
	return p.port
}

// Token returns the 64-hex random proxy authentication password.
func (p *HostBrowserProxy) Token() string {
	if p == nil {
		return ""
	}
	return p.token
}

// URL returns the unauthenticated loopback proxy URL ("http://127.0.0.1:<port>").
func (p *HostBrowserProxy) URL() string {
	if p == nil || p.port <= 0 {
		return ""
	}
	return fmt.Sprintf("http://127.0.0.1:%d", p.port)
}

// SetActiveAccount updates the default fallback account ID for incognito/login
// partitions that do not specify an explicit account ID.
func (p *HostBrowserProxy) SetActiveAccount(accountID string) {
	if p == nil {
		return
	}
	id := strings.TrimSpace(accountID)
	if id == "" {
		id = "default"
	}
	p.mu.Lock()
	p.activeAccount = id
	p.mu.Unlock()
}

// ActiveAccount returns the currently active browser account ID.
func (p *HostBrowserProxy) ActiveAccount() string {
	if p == nil {
		return "default"
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.activeAccount == "" {
		return "default"
	}
	return p.activeAccount
}

// BindLoginAccount associates an OAuth login session ID with its target account ID
// so login partition traffic exits through that account's bound proxy node.
func (p *HostBrowserProxy) BindLoginAccount(loginID, accountID string) {
	if p == nil {
		return
	}
	loginID = strings.TrimSpace(loginID)
	accountID = strings.TrimSpace(accountID)
	if loginID == "" {
		return
	}
	if accountID == "" {
		accountID = "default"
	}
	p.mu.Lock()
	p.loginAccounts[loginID] = accountID
	p.mu.Unlock()
}

// UnbindLoginAccount removes a login session's account route mapping.
func (p *HostBrowserProxy) UnbindLoginAccount(loginID string) {
	if p == nil {
		return
	}
	loginID = strings.TrimSpace(loginID)
	if loginID == "" {
		return
	}
	p.mu.Lock()
	delete(p.loginAccounts, loginID)
	p.mu.Unlock()
}

func (p *HostBrowserProxy) isForbiddenHostPort(port int) bool {
	if port < 1024 || port > 65535 {
		return true
	}
	if p != nil && port == p.port {
		return true
	}
	// Reserve the Mihomo primary + per-account dedicated listener port range.
	if port >= 17890 && port <= 17999 {
		return true
	}
	if p != nil && p.cfg.ForbiddenHostPorts != nil {
		for _, fp := range p.cfg.ForbiddenHostPorts() {
			if fp > 0 && port == fp {
				return true
			}
		}
	}
	return false
}

// AllowOAuthCallback allowlists a VM loopback port extracted from a Claude
// OAuth redirect_uri so the host browser can deliver the callback into the VM
// via AF_VSOCK:9002.
func (p *HostBrowserProxy) AllowOAuthCallback(loginID, accountID string, port int, ttl time.Duration) error {
	if p == nil {
		return errors.New("host browser proxy unavailable")
	}
	if p.isForbiddenHostPort(port) {
		return fmt.Errorf("loopback port %d is forbidden", port)
	}
	loginID = strings.TrimSpace(loginID)
	if loginID == "" || loginID == defaultDesktopLoginSentinel {
		return errors.New("oauth callback requires an explicit dynamic login session id")
	}
	if ttl <= 0 {
		ttl = defaultOAuthCallbackTTL
	}
	accountID = strings.TrimSpace(accountID)
	if accountID == "" {
		accountID = "default"
	}
	now := time.Now()
	p.mu.Lock()
	defer p.mu.Unlock()
	p.pruneExpiredLoopbackLocked(now)
	if loginID != "" && accountID != "" {
		p.loginAccounts[loginID] = accountID
	}
	grants := p.loopbackAllow[port]
	updated := false
	for i := range grants {
		if grants[i].kind == "oauth" && grants[i].loginID == loginID {
			grants[i].accountID = accountID
			grants[i].expiresAt = now.Add(ttl)
			updated = true
			break
		}
	}
	if !updated {
		grants = append(grants, loopbackGrant{
			port:      port,
			kind:      "oauth",
			loginID:   loginID,
			accountID: accountID,
			expiresAt: now.Add(ttl),
		})
	}
	p.loopbackAllow[port] = grants
	return nil
}

// RevokeOAuthLogin revokes all loopback OAuth callback grants and login account
// bindings associated with loginID, and immediately severs any lingering tunnels
// opened by that login partition.
func (p *HostBrowserProxy) RevokeOAuthLogin(loginID string) {
	if p == nil {
		return
	}
	loginID = strings.TrimSpace(loginID)
	if loginID == "" {
		return
	}
	loginUser := "login:" + loginID
	var toClose []*trackedProxyConn
	revokedPorts := make(map[int]bool)
	p.mu.Lock()
	delete(p.loginAccounts, loginID)
	for port, grants := range p.loopbackAllow {
		kept := grants[:0]
		removedOAuth := false
		for _, g := range grants {
			if g.kind == "oauth" && g.loginID == loginID {
				removedOAuth = true
				continue
			}
			kept = append(kept, g)
		}
		if len(kept) == 0 {
			delete(p.loopbackAllow, port)
			if removedOAuth {
				revokedPorts[port] = true
			}
		} else {
			p.loopbackAllow[port] = kept
		}
	}
	for tc := range p.activeConns {
		if tc.username == loginUser || (tc.loopbackPort > 0 && revokedPorts[tc.loopbackPort]) {
			toClose = append(toClose, tc)
			delete(p.activeConns, tc)
		}
	}
	p.mu.Unlock()
	for _, tc := range toClose {
		if tc.client != nil {
			_ = tc.client.Close()
		}
		if tc.upstream != nil {
			_ = tc.upstream.Close()
		}
	}
}

// AllowPreviewPort registers an explicit VM localhost preview port bound to
// the currently active account and forwarded via AF_VSOCK:9002.
func (p *HostBrowserProxy) AllowPreviewPort(port int, ttl time.Duration) error {
	if p == nil {
		return errors.New("host browser proxy unavailable")
	}
	return p.AllowPreviewPortForAccount(p.ActiveAccount(), port, ttl)
}

// AllowPreviewPortForAccount registers an explicit VM localhost preview port
// bound strictly to accountID so sibling accounts, incognito, and audit
// partitions cannot reach it.
func (p *HostBrowserProxy) AllowPreviewPortForAccount(accountID string, port int, ttl time.Duration) error {
	if p == nil {
		return errors.New("host browser proxy unavailable")
	}
	if p.isForbiddenHostPort(port) {
		return fmt.Errorf("loopback port %d is forbidden", port)
	}
	if ttl <= 0 {
		ttl = defaultPreviewPortTTL
	}
	acct := strings.TrimSpace(accountID)
	if acct == "" {
		acct = "default"
	}
	now := time.Now()
	p.mu.Lock()
	defer p.mu.Unlock()
	p.pruneExpiredLoopbackLocked(now)
	grants := p.loopbackAllow[port]
	updated := false
	for i := range grants {
		if grants[i].kind == "preview" && grants[i].accountID == acct {
			grants[i].expiresAt = now.Add(ttl)
			updated = true
			break
		}
	}
	if !updated {
		grants = append(grants, loopbackGrant{
			port:      port,
			kind:      "preview",
			accountID: acct,
			expiresAt: now.Add(ttl),
		})
	}
	p.loopbackAllow[port] = grants
	return nil
}

// RevokePreviewPort removes a VM localhost preview port from the loopback
// allowlist and immediately severs all active connections targeting that port
// that are no longer authorized by an active OAuth login grant.
func (p *HostBrowserProxy) RevokePreviewPort(port int) {
	if p == nil {
		return
	}
	var toClose []*trackedProxyConn
	p.mu.Lock()
	remainingOAuthLogins := make(map[string]bool)
	if grants, ok := p.loopbackAllow[port]; ok {
		kept := grants[:0]
		for _, g := range grants {
			if g.kind == "preview" {
				continue
			}
			kept = append(kept, g)
			if g.kind == "oauth" && g.loginID != "" {
				remainingOAuthLogins["login:"+g.loginID] = true
			}
		}
		if len(kept) == 0 {
			delete(p.loopbackAllow, port)
		} else {
			p.loopbackAllow[port] = kept
		}
	}
	for tc := range p.activeConns {
		if tc.loopbackPort == port && !remainingOAuthLogins[tc.username] {
			toClose = append(toClose, tc)
			delete(p.activeConns, tc)
		}
	}
	p.mu.Unlock()
	for _, tc := range toClose {
		if tc.client != nil {
			_ = tc.client.Close()
		}
		if tc.upstream != nil {
			_ = tc.upstream.Close()
		}
	}
}

// AllowedLoopbackPorts returns the sorted list of currently allowlisted VM loopback ports.
func (p *HostBrowserProxy) AllowedLoopbackPorts() []int {
	if p == nil {
		return []int{}
	}
	now := time.Now()
	p.mu.Lock()
	defer p.mu.Unlock()
	p.pruneExpiredLoopbackLocked(now)
	out := make([]int, 0, len(p.loopbackAllow))
	for port := range p.loopbackAllow {
		if !p.isForbiddenHostPort(port) {
			out = append(out, port)
		}
	}
	sort.Ints(out)
	return out
}

func (p *HostBrowserProxy) pruneExpiredLoopbackLocked(now time.Time) {
	for port, grants := range p.loopbackAllow {
		kept := grants[:0]
		for _, g := range grants {
			if now.Before(g.expiresAt) {
				kept = append(kept, g)
			}
		}
		if len(kept) == 0 {
			delete(p.loopbackAllow, port)
		} else {
			p.loopbackAllow[port] = kept
		}
	}
}

func (p *HostBrowserProxy) lookupAllowedLoopback(username string, port int) (accountID string, ok bool) {
	if p.isForbiddenHostPort(port) {
		return "", false
	}
	u := strings.TrimSpace(username)
	// Never allow incognito or audit partitions to reach VM loopback ports.
	if u == "audit" || strings.HasPrefix(u, "audit:") || strings.HasPrefix(u, "incognito:") {
		return "", false
	}
	callerLoginID := ""
	if rest, hasLogin := strings.CutPrefix(u, "login:"); hasLogin {
		callerLoginID = strings.TrimSpace(rest)
	}
	callerAcct := p.resolveAccountForProxyUser(u)

	now := time.Now()
	p.mu.Lock()
	defer p.mu.Unlock()
	p.pruneExpiredLoopbackLocked(now)
	grants := p.loopbackAllow[port]
	if len(grants) == 0 {
		return "", false
	}
	for _, g := range grants {
		if g.kind == "preview" {
			// Preview ports are strictly bound to their owning regular account
			// partition; login/incognito/audit/sibling accounts are rejected.
			if callerLoginID != "" {
				continue
			}
			grantAcct := strings.TrimSpace(g.accountID)
			if grantAcct == "" {
				grantAcct = "default"
			}
			if callerAcct == grantAcct {
				return grantAcct, true
			}
		}
		if g.kind == "oauth" {
			// OAuth callback ports are restricted strictly to the matching
			// ephemeral login:<loginID> session; regular web pages cannot probe them.
			if callerLoginID == "" || g.loginID == "" || callerLoginID != g.loginID {
				continue
			}
			grantAcct := strings.TrimSpace(g.accountID)
			if grantAcct == "" {
				grantAcct = "default"
			}
			return grantAcct, true
		}
	}
	return "", false
}

func isAllowedOAuthCallbackPath(rawPath string) bool {
	p := strings.TrimSpace(rawPath)
	if strings.Contains(p, "..") {
		return false
	}
	if p == "" || p == "/" {
		return true
	}
	lower := strings.ToLower(p)
	for _, prefix := range []string{"/callback", "/oauth/callback", "/auth/callback", "/cb"} {
		if lower == prefix || strings.HasPrefix(lower, prefix+"/") {
			return true
		}
	}
	return false
}

// ExtractOAuthCallbackPort parses a Claude OAuth authorization URL's redirect_uri
// and extracts its loopback callback port (http://localhost:<port>/... or
// http://127.0.0.1:<port>/...).
func ExtractOAuthCallbackPort(rawURL string) (int, bool) {
	u, err := url.Parse(strings.TrimSpace(rawURL))
	if err != nil || u.Scheme != "https" {
		return 0, false
	}
	redirectRaw := strings.TrimSpace(u.Query().Get("redirect_uri"))
	if redirectRaw == "" {
		return 0, false
	}
	ru, err := url.Parse(redirectRaw)
	if err != nil || ru.Scheme != "http" || ru.User != nil {
		return 0, false
	}
	host := strings.ToLower(ru.Hostname())
	if host != "localhost" && host != "127.0.0.1" && host != "::1" {
		return 0, false
	}
	if !isAllowedOAuthCallbackPath(ru.Path) {
		return 0, false
	}
	port, err := strconv.Atoi(ru.Port())
	if err != nil || port < 1024 || port > 65535 {
		return 0, false
	}
	return port, true
}

// CloseAllActiveConnections immediately severs all live proxied connections
// (used on gate close, proxy node switch, or account switch).
func (p *HostBrowserProxy) CloseAllActiveConnections() {
	if p == nil {
		return
	}
	p.mu.Lock()
	conns := make([]*trackedProxyConn, 0, len(p.activeConns))
	for tc := range p.activeConns {
		conns = append(conns, tc)
	}
	clear(p.activeConns)
	p.mu.Unlock()
	for _, tc := range conns {
		if tc.client != nil {
			_ = tc.client.Close()
		}
		if tc.upstream != nil {
			_ = tc.upstream.Close()
		}
	}
}

// CloseAccountConnections severs active proxied connections belonging exclusively
// to accountID without disturbing unrelated account partitions.
func (p *HostBrowserProxy) CloseAccountConnections(accountID string) {
	if p == nil {
		return
	}
	id := strings.TrimSpace(accountID)
	if id == "" {
		id = "default"
	}
	var conns []*trackedProxyConn
	p.mu.Lock()
	for tc := range p.activeConns {
		if tc.accountID == id {
			conns = append(conns, tc)
			delete(p.activeConns, tc)
		}
	}
	p.mu.Unlock()
	for _, tc := range conns {
		if tc.client != nil {
			_ = tc.client.Close()
		}
		if tc.upstream != nil {
			_ = tc.upstream.Close()
		}
	}
}

// RevokeAccountEgress quarantines accountID in the host browser proxy: all
// live tunnels belonging to accountID are immediately severed and future public
// egress dials for accountID fail closed with cage.ErrGateClosed until cleared.
func (p *HostBrowserProxy) RevokeAccountEgress(accountID, reason string) int {
	if p == nil {
		return 0
	}
	id := strings.TrimSpace(accountID)
	if id == "" {
		return 0
	}
	cleanReason := strings.TrimSpace(reason)
	if cleanReason == "" {
		cleanReason = "account egress revoked"
	}
	var conns []*trackedProxyConn
	p.mu.Lock()
	if p.revokedAccounts == nil {
		p.revokedAccounts = make(map[string]string)
	}
	p.revokedAccounts[id] = cleanReason
	for tc := range p.activeConns {
		if tc.accountID == id {
			conns = append(conns, tc)
			delete(p.activeConns, tc)
		}
	}
	p.mu.Unlock()
	for _, tc := range conns {
		if tc.client != nil {
			_ = tc.client.Close()
		}
		if tc.upstream != nil {
			_ = tc.upstream.Close()
		}
	}
	return len(conns)
}

// ClearAccountEgressRevoke lifts a per-account egress quarantine previously
// installed via RevokeAccountEgress.
func (p *HostBrowserProxy) ClearAccountEgressRevoke(accountID string) {
	if p == nil {
		return
	}
	id := strings.TrimSpace(accountID)
	if id == "" {
		return
	}
	p.mu.Lock()
	delete(p.revokedAccounts, id)
	p.mu.Unlock()
}

// AccountRevoked reports whether accountID is currently quarantined.
func (p *HostBrowserProxy) AccountRevoked(accountID string) (string, bool) {
	if p == nil {
		return "", false
	}
	id := strings.TrimSpace(accountID)
	if id == "" {
		return "", false
	}
	p.mu.Lock()
	reason, ok := p.revokedAccounts[id]
	p.mu.Unlock()
	return reason, ok
}

// Close stops accepting new proxy connections and closes all active tunnels.
func (p *HostBrowserProxy) Close() error {
	if p == nil {
		return nil
	}
	p.mu.Lock()
	if p.closed {
		p.mu.Unlock()
		return nil
	}
	p.closed = true
	p.mu.Unlock()
	p.cancel()
	err := p.ln.Close()
	p.CloseAllActiveConnections()
	p.wg.Wait()
	return err
}

func (p *HostBrowserProxy) trackConn(username, accountID string, loopbackPort int, client, upstream net.Conn) *trackedProxyConn {
	tc := &trackedProxyConn{
		username:     strings.TrimSpace(username),
		accountID:    accountID,
		loopbackPort: loopbackPort,
		client:       client,
		upstream:     upstream,
	}
	p.mu.Lock()
	_, accountRevoked := p.revokedAccounts[accountID]
	if p.closed || (loopbackPort == 0 && accountID != "" && accountRevoked) {
		p.mu.Unlock()
		_ = client.Close()
		_ = upstream.Close()
		return nil
	}
	p.activeConns[tc] = struct{}{}
	p.mu.Unlock()
	return tc
}

func (p *HostBrowserProxy) untrackConn(tc *trackedProxyConn) {
	if tc == nil {
		return
	}
	p.mu.Lock()
	delete(p.activeConns, tc)
	p.mu.Unlock()
}

func (p *HostBrowserProxy) acceptLoop() {
	defer p.wg.Done()
	for {
		conn, err := p.ln.Accept()
		if err != nil {
			if p.ctx.Err() != nil || errors.Is(err, net.ErrClosed) {
				return
			}
			time.Sleep(25 * time.Millisecond)
			continue
		}
		p.wg.Add(1)
		go func(c net.Conn) {
			defer p.wg.Done()
			p.handleConn(c)
		}(conn)
	}
}

func (p *HostBrowserProxy) handleConn(client net.Conn) {
	defer client.Close()
	stopCancel := context.AfterFunc(p.ctx, func() { _ = client.Close() })
	defer stopCancel()

	_ = client.SetReadDeadline(time.Now().Add(10 * time.Second))
	br := bufio.NewReaderSize(client, 8192)
	first, err := br.Peek(1)
	if err != nil {
		return
	}
	if first[0] == 0x05 {
		p.handleSOCKS5(client, br)
		return
	}
	p.handleHTTP(client, br)
}

func (p *HostBrowserProxy) verifyProxyPassword(password string) bool {
	return subtle.ConstantTimeCompare([]byte(password), []byte(p.token)) == 1
}

func (p *HostBrowserProxy) resolveAccountForProxyUser(username string) string {
	u := strings.TrimSpace(username)
	if u == "" || u == "audit" || strings.HasPrefix(u, "audit:") {
		return ""
	}
	if u == "default" {
		return "default"
	}
	if rest, ok := strings.CutPrefix(u, "login:"); ok {
		loginID := strings.TrimSpace(rest)
		p.mu.Lock()
		mapped := strings.TrimSpace(p.loginAccounts[loginID])
		active := strings.TrimSpace(p.activeAccount)
		p.mu.Unlock()
		if mapped != "" {
			return mapped
		}
		if core.ValidClaudeID(loginID) {
			return loginID
		}
		if active != "" {
			return active
		}
		return "default"
	}
	if rest, ok := strings.CutPrefix(u, "incognito:"); ok {
		acctPart, _, _ := strings.Cut(rest, ":")
		acctPart = strings.TrimSpace(acctPart)
		if acctPart == "default" || core.ValidClaudeID(acctPart) {
			return acctPart
		}
		p.mu.Lock()
		active := strings.TrimSpace(p.activeAccount)
		p.mu.Unlock()
		if active != "" {
			return active
		}
		return "default"
	}
	if core.ValidClaudeID(u) {
		return u
	}
	p.mu.Lock()
	active := strings.TrimSpace(p.activeAccount)
	p.mu.Unlock()
	if active != "" {
		return active
	}
	return "default"
}

func isLoopbackHost(host string) bool {
	h := strings.ToLower(strings.TrimSuffix(strings.TrimSpace(host), "."))
	if h == "localhost" || strings.HasSuffix(h, ".localhost") {
		return true
	}
	if ip, err := netip.ParseAddr(h); err == nil {
		unmapped := ip.Unmap()
		return unmapped.IsLoopback() || unmapped.IsUnspecified()
	}
	return false
}

func isDiagnosticProxyHost(host string, port int) bool {
	if port != 80 {
		return false
	}
	h := strings.TrimSpace(host)
	return h == cage.DiagnosticHost || h == "198.18.0.254"
}

func (p *HostBrowserProxy) dialTarget(ctx context.Context, username, host string, port int) (net.Conn, string, int, error) {
	if port < 1 || port > 65535 {
		return nil, "", 0, errProxyForbidden
	}
	host = strings.TrimSpace(host)
	if host == "" {
		return nil, "", 0, errProxyForbidden
	}

	// 1. Loopback destinations: strictly deny-by-default; allow ONLY explicit
	// allowlisted VM OAuth callback or preview ports dialed over AF_VSOCK:9002.
	if isLoopbackHost(host) {
		grantAccount, allowed := p.lookupAllowedLoopback(username, port)
		if !allowed {
			return nil, "", 0, errProxyForbidden
		}
		if p.cfg.DialGuestLoopback == nil {
			return nil, "", 0, cage.ErrGateClosed
		}
		netnsAcct := grantAccount
		if netnsAcct == "" {
			netnsAcct = p.resolveAccountForProxyUser(username)
		}
		conn, err := p.cfg.DialGuestLoopback(ctx, netnsAcct, port)
		if err != nil {
			return nil, "", 0, err
		}
		return conn, netnsAcct, port, nil
	}

	// 2. Synthetic diagnostic probe host (192.0.2.254:80) -> vz-hostagent EgressGate.
	if isDiagnosticProxyHost(host, port) {
		if p.cfg.DialEgress == nil {
			return nil, "", 0, cage.ErrGateClosed
		}
		conn, err := p.cfg.DialEgress(ctx, "", net.JoinHostPort(host, "80"))
		if err != nil {
			return nil, "", 0, err
		}
		return conn, "", 0, nil
	}

	// 3. Public IP literal or public FQDN validated before touching egress dialer.
	var target string
	if ip, parseErr := netip.ParseAddr(host); parseErr == nil {
		unmapped := ip.Unmap()
		if !unmapped.Is4() || !p.publicPolicy.Allows("tcp", netip.AddrPortFrom(unmapped, uint16(port))) {
			return nil, "", 0, errProxyForbidden
		}
		target = net.JoinHostPort(unmapped.String(), strconv.Itoa(port))
	} else {
		domain := strings.ToLower(strings.TrimSuffix(host, "."))
		if !cage.ValidProxyDomain(domain) {
			return nil, "", 0, errProxyForbidden
		}
		target = net.JoinHostPort(domain, strconv.Itoa(port))
	}

	if p.cfg.DialEgress == nil {
		return nil, "", 0, cage.ErrGateClosed
	}
	accountID := p.resolveAccountForProxyUser(username)
	if reason, revoked := p.AccountRevoked(accountID); revoked {
		return nil, "", 0, fmt.Errorf("%w: %s", cage.ErrGateClosed, reason)
	}
	conn, err := p.cfg.DialEgress(ctx, accountID, target)
	if err != nil {
		return nil, "", 0, err
	}
	return conn, accountID, 0, nil
}

func parseBasicProxyAuth(header string) (user, pass string, ok bool) {
	if header == "" {
		return "", "", false
	}
	scheme, encoded, sep := strings.Cut(strings.TrimSpace(header), " ")
	if !sep || !strings.EqualFold(scheme, "Basic") {
		return "", "", false
	}
	raw, err := base64.StdEncoding.DecodeString(strings.TrimSpace(encoded))
	if err != nil || len(raw) > 1024 {
		return "", "", false
	}
	rawStr := string(raw)
	sepIdx := strings.LastIndexByte(rawStr, ':')
	if sepIdx < 0 {
		return "", "", false
	}
	return rawStr[:sepIdx], rawStr[sepIdx+1:], true
}

func writeHTTPError(conn net.Conn, status int, text, body string, extraHeaders ...string) {
	var b strings.Builder
	fmt.Fprintf(&b, "HTTP/1.1 %d %s\r\n", status, text)
	for _, h := range extraHeaders {
		b.WriteString(h)
		b.WriteString("\r\n")
	}
	b.WriteString("Content-Type: text/plain; charset=utf-8\r\n")
	fmt.Fprintf(&b, "Content-Length: %d\r\n", len(body))
	b.WriteString("Connection: close\r\n\r\n")
	b.WriteString(body)
	_ = conn.SetWriteDeadline(time.Now().Add(5 * time.Second))
	_, _ = io.WriteString(conn, b.String())
}

func readBoundedHTTPHeaderBytes(br *bufio.Reader, maxBytes int) ([]byte, error) {
	var buf []byte
	for {
		line, err := br.ReadSlice('\n')
		if len(buf)+len(line) > maxBytes {
			return nil, errProxyHeaderTooLarge
		}
		buf = append(buf, line...)
		if errors.Is(err, bufio.ErrBufferFull) {
			continue
		}
		if err != nil {
			return nil, err
		}
		if bytes.Equal(line, []byte("\r\n")) || bytes.Equal(line, []byte("\n")) {
			return buf, nil
		}
	}
}

func (p *HostBrowserProxy) handleHTTP(client net.Conn, br *bufio.Reader) {
	hdrBytes, hdrErr := readBoundedHTTPHeaderBytes(br, maxProxyHeaderBytes)
	if hdrErr != nil {
		if errors.Is(hdrErr, errProxyHeaderTooLarge) {
			writeHTTPError(client, http.StatusRequestHeaderFieldsTooLarge, "Request Header Fields Too Large",
				"LadyBox proxy request headers exceed limit")
		}
		return
	}
	reqReader := bufio.NewReaderSize(io.MultiReader(bytes.NewReader(hdrBytes), br), max(len(hdrBytes), 16))
	req, err := http.ReadRequest(reqReader)
	if err != nil {
		return
	}
	defer func() {
		if req.Body != nil {
			_ = req.Body.Close()
		}
	}()
	_ = client.SetReadDeadline(time.Time{})

	user, pass, authOK := parseBasicProxyAuth(req.Header.Get("Proxy-Authorization"))
	if !authOK || !p.verifyProxyPassword(pass) {
		writeHTTPError(client, http.StatusProxyAuthRequired, "Proxy Authentication Required",
			"LadyBox proxy authentication required",
			`Proxy-Authenticate: Basic realm="LadyBox"`)
		return
	}

	if req.Method == http.MethodConnect {
		host, portStr, splitErr := net.SplitHostPort(req.Host)
		if splitErr != nil {
			writeHTTPError(client, http.StatusBadRequest, "Bad Request", "invalid CONNECT host:port")
			return
		}
		port, portErr := strconv.Atoi(portStr)
		if portErr != nil {
			writeHTTPError(client, http.StatusBadRequest, "Bad Request", "invalid CONNECT port")
			return
		}
		dialCtx, cancel := context.WithTimeout(p.ctx, 20*time.Second)
		upstream, accountID, loopbackPort, dialErr := p.dialTarget(dialCtx, user, host, port)
		cancel()
		if dialErr != nil {
			if errors.Is(dialErr, errProxyForbidden) {
				writeHTTPError(client, http.StatusForbidden, "Forbidden", "LadyBox blocked target destination")
				return
			}
			writeHTTPError(client, http.StatusServiceUnavailable, "Service Unavailable", "LadyBox fail-closed proxy blocked outbound request")
			return
		}
		tc := p.trackConn(user, accountID, loopbackPort, client, upstream)
		if tc == nil {
			return
		}
		defer func() {
			_ = upstream.Close()
			p.untrackConn(tc)
		}()
		_ = client.SetWriteDeadline(time.Now().Add(5 * time.Second))
		if _, err := io.WriteString(client, "HTTP/1.1 200 Connection Established\r\n\r\n"); err != nil {
			return
		}
		_ = client.SetWriteDeadline(time.Time{})
		if buffered := reqReader.Buffered(); buffered > 0 {
			if _, err := io.CopyN(upstream, reqReader, int64(buffered)); err != nil {
				return
			}
		}
		if buffered := br.Buffered(); buffered > 0 {
			if _, err := io.CopyN(upstream, br, int64(buffered)); err != nil {
				return
			}
		}
		relayBidirectional(client, upstream)
		return
	}

	// Plain HTTP proxy request (e.g. GET http://192.0.2.254/egress or
	// GET http://localhost:<oauth_port>/callback?code=...).
	if req.URL == nil || !strings.EqualFold(req.URL.Scheme, "http") || req.URL.Hostname() == "" {
		writeHTTPError(client, http.StatusBadRequest, "Bad Request", "unsupported proxy request")
		return
	}
	host := req.URL.Hostname()
	port := 80
	if ps := req.URL.Port(); ps != "" {
		parsed, parseErr := strconv.Atoi(ps)
		if parseErr != nil {
			writeHTTPError(client, http.StatusBadRequest, "Bad Request", "invalid port")
			return
		}
		port = parsed
	}
	dialCtx, cancel := context.WithTimeout(p.ctx, 20*time.Second)
	upstream, accountID, loopbackPort, dialErr := p.dialTarget(dialCtx, user, host, port)
	cancel()
	if dialErr != nil {
		if errors.Is(dialErr, errProxyForbidden) {
			writeHTTPError(client, http.StatusForbidden, "Forbidden", "LadyBox blocked target destination")
			return
		}
		writeHTTPError(client, http.StatusServiceUnavailable, "Service Unavailable", "LadyBox fail-closed proxy blocked outbound request")
		return
	}
	tc := p.trackConn(user, accountID, loopbackPort, client, upstream)
	if tc == nil {
		return
	}
	defer func() {
		_ = upstream.Close()
		p.untrackConn(tc)
	}()

	// Reconstruct request in origin-form without leaking proxy/forwarding/hop-by-hop headers.
	outReq := req.Clone(p.ctx)
	outReq.RequestURI = ""
	outReq.Header = req.Header.Clone()
	isUpgrade := strings.EqualFold(outReq.Header.Get("Upgrade"), "websocket")
	_, hadUserAgent := req.Header["User-Agent"]
	sanitizeProxyRequestHeaders(outReq.Header, hadUserAgent, isUpgrade)
	targetHost := req.URL.Host
	outReq.URL = &url.URL{
		Path:     req.URL.Path,
		RawPath:  req.URL.RawPath,
		RawQuery: req.URL.RawQuery,
	}
	if outReq.URL.Path == "" {
		outReq.URL.Path = "/"
	}
	outReq.Host = targetHost

	if err := outReq.Write(upstream); err != nil {
		return
	}
	if isUpgrade {
		if buffered := reqReader.Buffered(); buffered > 0 {
			if _, err := io.CopyN(upstream, reqReader, int64(buffered)); err != nil {
				return
			}
		}
		if buffered := br.Buffered(); buffered > 0 {
			if _, err := io.CopyN(upstream, br, int64(buffered)); err != nil {
				return
			}
		}
		relayBidirectional(client, upstream)
		return
	}
	upReader := bufio.NewReaderSize(upstream, 8192)
	resp, respErr := http.ReadResponse(upReader, outReq)
	if respErr != nil {
		return
	}
	defer resp.Body.Close()
	// Strip QUIC/HTTP3 upgrade advertisements on plain HTTP responses so browsers
	// never attempt UDP/QUIC bypass outside the TCP-only proxy tunnel.
	resp.Header.Del("Alt-Svc")
	resp.Header.Del("Alternate-Protocol")
	resp.Header.Del("Proxy-Authenticate")
	resp.Close = true
	resp.Header.Set("Connection", "close")
	_ = resp.Write(client)
}

func sanitizeProxyRequestHeaders(h http.Header, hadUserAgent, isUpgrade bool) {
	if h == nil {
		return
	}
	for _, connVal := range h.Values("Connection") {
		for _, tok := range strings.Split(connVal, ",") {
			if name := strings.TrimSpace(tok); name != "" && (!isUpgrade || !strings.EqualFold(name, "upgrade")) {
				h.Del(name)
			}
		}
	}
	for _, key := range []string{
		"Proxy-Authorization",
		"Proxy-Authenticate",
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
		"Keep-Alive",
		"TE",
		"Trailer",
	} {
		h.Del(key)
	}
	if !isUpgrade {
		h.Del("Upgrade")
		h.Set("Connection", "close")
	}
	if !hadUserAgent {
		// Suppress Go's automatic "Go-http-client/1.1" header when client omitted User-Agent.
		h.Set("User-Agent", "")
	}
}

func writeSOCKS5Reply(conn net.Conn, rep byte) {
	_ = conn.SetWriteDeadline(time.Now().Add(5 * time.Second))
	_, _ = conn.Write([]byte{0x05, rep, 0x00, 0x01, 0, 0, 0, 0, 0, 0})
}

func (p *HostBrowserProxy) handleSOCKS5(client net.Conn, br *bufio.Reader) {
	var hdr [2]byte
	if _, err := io.ReadFull(br, hdr[:]); err != nil || hdr[0] != 0x05 {
		return
	}
	nMethods := int(hdr[1])
	if nMethods <= 0 {
		return
	}
	methods := make([]byte, nMethods)
	if _, err := io.ReadFull(br, methods); err != nil {
		return
	}
	hasUserPass := false
	for _, m := range methods {
		if m == 0x02 {
			hasUserPass = true
			break
		}
	}
	if !hasUserPass {
		_, _ = client.Write([]byte{0x05, 0xFF})
		return
	}
	if _, err := client.Write([]byte{0x05, 0x02}); err != nil {
		return
	}

	// RFC 1929 Username/Password subnegotiation.
	var authHdr [2]byte
	if _, err := io.ReadFull(br, authHdr[:]); err != nil || authHdr[0] != 0x01 {
		_, _ = client.Write([]byte{0x01, 0x01})
		return
	}
	uBuf := make([]byte, int(authHdr[1]))
	if _, err := io.ReadFull(br, uBuf); err != nil {
		_, _ = client.Write([]byte{0x01, 0x01})
		return
	}
	pLen, err := br.ReadByte()
	if err != nil {
		_, _ = client.Write([]byte{0x01, 0x01})
		return
	}
	pBuf := make([]byte, int(pLen))
	if _, err := io.ReadFull(br, pBuf); err != nil {
		_, _ = client.Write([]byte{0x01, 0x01})
		return
	}
	if !p.verifyProxyPassword(string(pBuf)) {
		_, _ = client.Write([]byte{0x01, 0x01})
		return
	}
	if _, err := client.Write([]byte{0x01, 0x00}); err != nil {
		return
	}

	// SOCKS5 request header: VER(1) CMD(1) RSV(1) ATYP(1).
	var reqHdr [4]byte
	if _, err := io.ReadFull(br, reqHdr[:]); err != nil || reqHdr[0] != 0x05 {
		return
	}
	cmd := reqHdr[1]
	if cmd != 0x01 {
		// Explicitly refuse UDP ASSOCIATE (0x03) and BIND (0x02).
		writeSOCKS5Reply(client, 0x07)
		return
	}
	var host string
	switch reqHdr[3] {
	case 0x01: // IPv4
		var ip4 [4]byte
		if _, err := io.ReadFull(br, ip4[:]); err != nil {
			return
		}
		host = net.IP(ip4[:]).String()
	case 0x03: // Domain name
		dLen, err := br.ReadByte()
		if err != nil || dLen == 0 {
			writeSOCKS5Reply(client, 0x01)
			return
		}
		dBuf := make([]byte, int(dLen))
		if _, err := io.ReadFull(br, dBuf); err != nil {
			return
		}
		host = string(dBuf)
	case 0x04: // IPv6
		var ip6 [16]byte
		if _, err := io.ReadFull(br, ip6[:]); err != nil {
			return
		}
		host = net.IP(ip6[:]).String()
	default:
		writeSOCKS5Reply(client, 0x08)
		return
	}
	var portBuf [2]byte
	if _, err := io.ReadFull(br, portBuf[:]); err != nil {
		return
	}
	port := int(binary.BigEndian.Uint16(portBuf[:]))
	_ = client.SetReadDeadline(time.Time{})

	dialCtx, cancel := context.WithTimeout(p.ctx, 20*time.Second)
	upstream, accountID, loopbackPort, dialErr := p.dialTarget(dialCtx, string(uBuf), host, port)
	cancel()
	if dialErr != nil {
		if errors.Is(dialErr, errProxyForbidden) {
			writeSOCKS5Reply(client, 0x02) // Connection not allowed by ruleset
			return
		}
		writeSOCKS5Reply(client, 0x05) // Connection refused
		return
	}
	tc := p.trackConn(string(uBuf), accountID, loopbackPort, client, upstream)
	if tc == nil {
		return
	}
	defer func() {
		_ = upstream.Close()
		p.untrackConn(tc)
	}()

	writeSOCKS5Reply(client, 0x00)
	_ = client.SetWriteDeadline(time.Time{})
	if buffered := br.Buffered(); buffered > 0 {
		if _, err := io.CopyN(upstream, br, int64(buffered)); err != nil {
			return
		}
	}
	relayBidirectional(client, upstream)
}

func relayBidirectional(a, b net.Conn) {
	var wg sync.WaitGroup
	wg.Add(2)
	cp := func(dst, src net.Conn) {
		defer wg.Done()
		bufPtr := proxyBufPool.Get().(*[]byte)
		defer proxyBufPool.Put(bufPtr)
		_, _ = io.CopyBuffer(dst, src, *bufPtr)
		if cw, ok := dst.(interface{ CloseWrite() error }); ok {
			_ = cw.CloseWrite()
		}
	}
	go cp(a, b)
	go cp(b, a)
	wg.Wait()
}
