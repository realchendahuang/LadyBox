package ide

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"net"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/sylvinus/agent-vm/internal/workbench/controlws"
	"github.com/sylvinus/agent-vm/internal/workbench/core"
)

const (
	ticketTTL               = 15 * time.Second
	maxTickets              = 64
	maxSessions             = 256
	probeCacheTTL           = 30 * time.Second
	activeSessionPollPeriod = 1500 * time.Millisecond
	sessionPollPeriod       = 2 * time.Second
	maxIdlePollPeriod       = 6 * time.Second
	defaultGuestIDEURL      = "http://127.0.0.1:18443"
)

// Deps supplies external host, guest, project, account, provider, and event dependencies for the IDE domain service.
type Deps struct {
	Runtime         core.RuntimeContext
	Guest           core.GuestExecutor
	Projects        core.ProjectResolver
	Accounts        core.AccountManager
	Providers       core.ProviderController
	Events          core.EventPublisher
	Logger          *slog.Logger
	IDEPort         int
	IDEOrigin       string
	WorkbenchOrigin string
	DesktopEntry    bool
	DialGuestIDE    func(ctx context.Context) (net.Conn, error)
	GuestBaseURL    string
	Now             func() time.Time
}

var _ core.IDEProviderHost = (*Service)(nil)

type idePersistedState struct {
	Mode            string `json:"mode"`
	ActiveProject   string `json:"active_project,omitempty"`
	ActiveAccountID string `json:"active_account_id,omitempty"`
}

type ideTicket struct {
	ExpiresAt         time.Time
	Project           string
	GuestFolder       string
	SessionID         string
	Mode              string
	UpstreamOrigin    string
	UpstreamTicketURL string
}

type ideSession struct {
	CreatedAt      time.Time
	LastUsedAt     time.Time
	UpstreamOrigin string
	UpstreamCookie *http.Cookie
}

type probeCacheEntry struct {
	at        time.Time
	available bool
	running   bool
	codeVer   string
	extVer    string
}

// Service manages the loopback code-server reverse proxy, single-use ticket auth,
// companion extension RPCs, guest Claude account switching, and live session polling.
type Service struct {
	deps   Deps
	logger *slog.Logger
	ctx    context.Context
	cancel context.CancelFunc

	mu                 sync.Mutex
	idePort            int
	ideOrigin          string
	workbenchOrigin    string
	state              idePersistedState
	tickets            map[string]ideTicket
	sessions           map[string]*ideSession
	probeCache         probeCacheEntry
	lastSessionsHash   string
	lastSyncedThemeKey string
	guestAuthCookie    string
	trustedProjects    map[string]bool
	hooksConfigured    map[string]bool
	sessionMeta        ideSessionMetaStore
	relayCtx           context.Context
	relayCancel        context.CancelFunc
	closed             bool

	guestTransport  *http.Transport
	relayTransport  *http.Transport
	pollWake        chan struct{}
	hasLiveSessions atomic.Bool
}

type relayTrackedConn struct {
	net.Conn
	stopOnce  sync.Once
	closeOnce sync.Once
	closeErr  error
	stop      func() bool
}

func (c *relayTrackedConn) closeConn() error {
	c.closeOnce.Do(func() {
		c.closeErr = c.Conn.Close()
	})
	return c.closeErr
}

func (c *relayTrackedConn) Close() error {
	c.stopOnce.Do(func() {
		if c.stop != nil {
			c.stop()
		}
	})
	return c.closeConn()
}

// New constructs an IDE domain Service and loads persisted layout/account preferences when present.
func New(deps Deps) *Service {
	logger := deps.Logger
	if logger == nil {
		logger = core.NewDomainLogger(nil, "ide")
	}
	base := context.Background()
	if deps.Runtime != nil && deps.Runtime.LifetimeContext() != nil {
		base = deps.Runtime.LifetimeContext()
	}
	ctx, cancel := context.WithCancel(base)
	relayCtx, relayCancel := context.WithCancel(ctx)
	wbOrigin := deps.WorkbenchOrigin
	if wbOrigin == "" && deps.Runtime != nil {
		wbOrigin = deps.Runtime.Origin()
	}

	s := &Service{
		deps:            deps,
		logger:          logger,
		ctx:             ctx,
		cancel:          cancel,
		idePort:         deps.IDEPort,
		ideOrigin:       strings.TrimRight(deps.IDEOrigin, "/"),
		workbenchOrigin: strings.TrimRight(wbOrigin, "/"),
		state: idePersistedState{
			Mode:            ModePure,
			ActiveAccountID: "default",
		},
		tickets:         make(map[string]ideTicket),
		sessions:        make(map[string]*ideSession),
		trustedProjects: make(map[string]bool),
		hooksConfigured: make(map[string]bool),
		sessionMeta:     ideSessionMetaStore{Workspaces: make(map[string]map[string]ideSessionMetaEntry)},
		relayCtx:        relayCtx,
		relayCancel:     relayCancel,
		pollWake:        make(chan struct{}, 1),
	}
	s.loadPersistedState()
	s.loadSessionMeta()

	s.guestTransport = &http.Transport{
		Proxy:                 nil,
		ForceAttemptHTTP2:     false,
		MaxIdleConnsPerHost:   8,
		IdleConnTimeout:       60 * time.Second,
		ResponseHeaderTimeout: 30 * time.Second,
		DialContext: func(dialCtx context.Context, _, _ string) (net.Conn, error) {
			return s.dialGuestIDE(dialCtx)
		},
	}
	loopbackDialer := &net.Dialer{Timeout: 5 * time.Second}
	s.relayTransport = &http.Transport{
		Proxy:                 nil,
		ForceAttemptHTTP2:     false,
		MaxIdleConnsPerHost:   8,
		IdleConnTimeout:       60 * time.Second,
		ResponseHeaderTimeout: 30 * time.Second,
		DialContext: func(dialCtx context.Context, network, address string) (net.Conn, error) {
			host, port, err := net.SplitHostPort(address)
			if err != nil {
				return nil, err
			}
			if host != "localhost" && host != "127.0.0.1" {
				return nil, errors.New("refusing non-loopback IDE upstream")
			}
			s.mu.Lock()
			rCtx := s.relayCtx
			s.mu.Unlock()
			if err := rCtx.Err(); err != nil {
				return nil, err
			}
			conn, err := loopbackDialer.DialContext(dialCtx, "tcp4", net.JoinHostPort("127.0.0.1", port))
			if err != nil {
				return nil, err
			}
			tc := &relayTrackedConn{Conn: conn}
			tc.stop = context.AfterFunc(rCtx, func() { _ = tc.closeConn() })
			return tc, nil
		},
	}

	return s
}

// ResetRelaySessions invalidates all gateway-relayed IDE tickets and sessions,
// terminates any live upgraded relay connections, and closes idle upstream connections
// when the desktop gateway disconnects or switches its active workload.
func (s *Service) ResetRelaySessions() {
	s.mu.Lock()
	for tok, t := range s.tickets {
		if t.UpstreamOrigin != "" || t.UpstreamTicketURL != "" {
			delete(s.tickets, tok)
		}
	}
	for tok, sess := range s.sessions {
		if sess != nil && (sess.UpstreamOrigin != "" || sess.UpstreamCookie != nil) {
			delete(s.sessions, tok)
		}
	}
	prevCancel := s.relayCancel
	if !s.closed {
		s.relayCtx, s.relayCancel = context.WithCancel(s.ctx)
	}
	s.mu.Unlock()
	if prevCancel != nil {
		prevCancel()
	}
	if s.relayTransport != nil {
		s.relayTransport.CloseIdleConnections()
	}
}

// Close cancels background polling and closes idle guest/relay HTTP transport connections.
func (s *Service) Close() error {
	s.mu.Lock()
	if s.closed {
		s.mu.Unlock()
		return nil
	}
	s.closed = true
	s.mu.Unlock()

	s.cancel()
	if s.guestTransport != nil {
		s.guestTransport.CloseIdleConnections()
	}
	if s.relayTransport != nil {
		s.relayTransport.CloseIdleConnections()
	}
	return nil
}

// SetOrigin updates the parent workbench Origin used in frame-ancestors CSP directives.
func (s *Service) SetOrigin(workbenchOrigin string) {
	s.mu.Lock()
	s.workbenchOrigin = strings.TrimRight(workbenchOrigin, "/")
	s.mu.Unlock()
}

// SetIDEOrigin updates the secondary loopback port and origin serving the proxied code-server UI.
func (s *Service) SetIDEOrigin(port int, origin string) {
	s.mu.Lock()
	s.idePort = port
	s.ideOrigin = strings.TrimRight(origin, "/")
	s.mu.Unlock()
}

func (s *Service) now() time.Time {
	if s.deps.Now != nil {
		return s.deps.Now()
	}
	return time.Now()
}

func (s *Service) profile() string {
	if s.deps.Runtime != nil {
		return s.deps.Runtime.Profile()
	}
	return ""
}

func (s *Service) stateFilePath() string {
	p := s.profile()
	if p == "" {
		return ""
	}
	return filepath.Join(p, "ide-state.json")
}

func (s *Service) loadPersistedState() {
	path := s.stateFilePath()
	if path == "" {
		return
	}
	b, err := os.ReadFile(path)
	if err != nil {
		return
	}
	var loaded idePersistedState
	if json.Unmarshal(b, &loaded) != nil {
		return
	}
	if loaded.Mode == ModePure || loaded.Mode == ModeIDE {
		s.state.Mode = loaded.Mode
	}
	if loaded.ActiveProject != "" {
		s.state.ActiveProject = loaded.ActiveProject
	}
	if loaded.ActiveAccountID != "" && core.ValidClaudeGuestID(loaded.ActiveAccountID) {
		s.state.ActiveAccountID = loaded.ActiveAccountID
	}
}

func (s *Service) savePersistedStateLocked() error {
	path := s.stateFilePath()
	if path == "" {
		return nil
	}
	return core.WritePrivate(path, s.state)
}

func (s *Service) originAndPort() (string, int, string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	wbOrigin := s.workbenchOrigin
	if wbOrigin == "" && s.deps.Runtime != nil {
		wbOrigin = strings.TrimRight(s.deps.Runtime.Origin(), "/")
	}
	return s.ideOrigin, s.idePort, wbOrigin
}

func (s *Service) expectedIDEHost() string {
	ideOrigin, _, _ := s.originAndPort()
	if ideOrigin == "" {
		return ""
	}
	u, err := url.Parse(ideOrigin)
	if err != nil {
		return ""
	}
	return u.Host
}

func (s *Service) cookieName() string {
	_, port, _ := s.originAndPort()
	if port > 0 {
		return fmt.Sprintf("cage_ide_session_%d", port)
	}
	return "cage_ide_session"
}

func (s *Service) mode() string {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.state.Mode == ModeIDE {
		return ModeIDE
	}
	return ModePure
}

func (s *Service) setMode(mode string, activeProject string) error {
	if mode != ModePure && mode != ModeIDE {
		return errors.New("无效的界面模式")
	}
	s.mu.Lock()
	s.state.Mode = mode
	if activeProject != "" {
		s.state.ActiveProject = activeProject
	}
	err := s.savePersistedStateLocked()
	s.mu.Unlock()
	return err
}

func (s *Service) setActiveProject(project string) {
	if project == "" {
		return
	}
	s.mu.Lock()
	if s.state.ActiveProject != project {
		s.state.ActiveProject = project
		_ = s.savePersistedStateLocked()
	}
	s.mu.Unlock()
}

func (s *Service) guestBaseURL() string {
	if s.deps.GuestBaseURL != "" {
		return strings.TrimRight(s.deps.GuestBaseURL, "/")
	}
	return defaultGuestIDEURL
}

func (s *Service) guestHTTPClient(timeout time.Duration) *http.Client {
	return &http.Client{
		Timeout:   timeout,
		Transport: s.guestTransport,
		CheckRedirect: func(*http.Request, []*http.Request) error {
			return http.ErrUseLastResponse
		},
	}
}

func (s *Service) issueTicket(project, guestFolder, sessionID, mode, upstreamOrigin, upstreamTicketURL string) (string, time.Time) {
	s.mu.Lock()
	defer s.mu.Unlock()
	now := s.now()
	for k, t := range s.tickets {
		if now.After(t.ExpiresAt) {
			delete(s.tickets, k)
		}
	}
	for len(s.tickets) >= maxTickets {
		var oldestKey string
		var oldestExp time.Time
		for k, t := range s.tickets {
			if oldestKey == "" || t.ExpiresAt.Before(oldestExp) {
				oldestKey = k
				oldestExp = t.ExpiresAt
			}
		}
		if oldestKey == "" {
			break
		}
		delete(s.tickets, oldestKey)
	}
	tok := core.RandomToken()
	exp := now.Add(ticketTTL)
	s.tickets[tok] = ideTicket{
		ExpiresAt:         exp,
		Project:           project,
		GuestFolder:       guestFolder,
		SessionID:         sessionID,
		Mode:              mode,
		UpstreamOrigin:    strings.TrimRight(upstreamOrigin, "/"),
		UpstreamTicketURL: upstreamTicketURL,
	}
	return tok, exp
}

func (s *Service) consumeTicket(tok string) (ideTicket, bool) {
	if tok == "" {
		return ideTicket{}, false
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	t, ok := s.tickets[tok]
	delete(s.tickets, tok)
	if !ok || s.now().After(t.ExpiresAt) {
		return ideTicket{}, false
	}
	return t, true
}

func (s *Service) createSession(upstreamOrigin string, upstreamCookie *http.Cookie) string {
	s.mu.Lock()
	defer s.mu.Unlock()
	now := s.now()
	for len(s.sessions) >= maxSessions {
		var oldestKey string
		var oldestUsed time.Time
		for k, sess := range s.sessions {
			if oldestKey == "" || sess.LastUsedAt.Before(oldestUsed) {
				oldestKey = k
				oldestUsed = sess.LastUsedAt
			}
		}
		if oldestKey == "" {
			break
		}
		delete(s.sessions, oldestKey)
	}
	tok := core.RandomToken()
	var cookieCopy *http.Cookie
	if upstreamCookie != nil {
		cp := *upstreamCookie
		cookieCopy = &cp
	}
	s.sessions[tok] = &ideSession{
		CreatedAt:      now,
		LastUsedAt:     now,
		UpstreamOrigin: strings.TrimRight(upstreamOrigin, "/"),
		UpstreamCookie: cookieCopy,
	}
	return tok
}

func (s *Service) lookupSession(tok string) (*ideSession, bool) {
	if tok == "" {
		return nil, false
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	sess, ok := s.sessions[tok]
	if !ok {
		return nil, false
	}
	sess.LastUsedAt = s.now()
	var cookieCopy *http.Cookie
	if sess.UpstreamCookie != nil {
		cp := *sess.UpstreamCookie
		cookieCopy = &cp
	}
	return &ideSession{
		CreatedAt:      sess.CreatedAt,
		LastUsedAt:     sess.LastUsedAt,
		UpstreamOrigin: sess.UpstreamOrigin,
		UpstreamCookie: cookieCopy,
	}, true
}

// Status returns the current IDE capability, availability, mode, and active project state.
func (s *Service) Status(ctx context.Context) IDEStatusResponse {
	avail, running, codeVer, extVer := s.probeGuestIDE(ctx)
	ideOrigin, idePort, _ := s.originAndPort()
	s.mu.Lock()
	st := s.state
	s.mu.Unlock()
	mode := st.Mode
	if mode != ModeIDE {
		mode = ModePure
	}
	accountID := st.ActiveAccountID
	if accountID == "" {
		accountID = "default"
	}
	activeMode := "subscription"
	var providerID, providerName, providerModel string
	if s.deps.Providers != nil {
		if prov := s.deps.Providers.ActiveProvider(); prov.Active {
			activeMode = "provider"
			providerID = prov.ID
			providerName = prov.Name
			providerModel = prov.Model
		}
	}
	return IDEStatusResponse{
		Available:           avail,
		Running:             running,
		Origin:              ideOrigin,
		Port:                idePort,
		Mode:                mode,
		ActiveProject:       st.ActiveProject,
		ActiveAccountID:     accountID,
		ActiveMode:          activeMode,
		ActiveProviderID:    providerID,
		ActiveProviderName:  providerName,
		ActiveProviderModel: providerModel,
		CodeServerVersion:   codeVer,
		ClaudeExtVersion:    extVer,
	}
}

// ActiveAccountID returns the persisted official subscription account ID used when not in provider mode.
func (s *Service) ActiveAccountID() string {
	s.mu.Lock()
	defer s.mu.Unlock()
	if strings.TrimSpace(s.state.ActiveAccountID) == "" {
		return "default"
	}
	return s.state.ActiveAccountID
}

// PublishStatus broadcasts the latest IDE status snapshot on Control WS.
func (s *Service) PublishStatus(ctx context.Context) {
	s.publishStatus(ctx)
}

// InvalidateStateAfterProviderChange resets cached session/probe/trust state and broadcasts fresh ide.status.
func (s *Service) InvalidateStateAfterProviderChange(ctx context.Context) {
	s.mu.Lock()
	s.lastSessionsHash = ""
	s.probeCache = probeCacheEntry{}
	s.guestAuthCookie = ""
	clear(s.trustedProjects)
	clear(s.hooksConfigured)
	s.mu.Unlock()
	s.publishStatus(ctx)
}

// HasActiveSessions reports whether the last guest session poll observed any
// running, active, or waiting-permission Claude Code conversation.
func (s *Service) HasActiveSessions() bool {
	return s != nil && s.hasLiveSessions.Load()
}

// ResetRuntimeCache clears cached probe, session-hash, and trust state and closes idle
// guest/relay HTTP connections when the VM stops or restarts.
func (s *Service) ResetRuntimeCache() {
	s.hasLiveSessions.Store(false)
	s.mu.Lock()
	s.lastSessionsHash = ""
	s.lastSyncedThemeKey = ""
	s.probeCache = probeCacheEntry{}
	s.guestAuthCookie = ""
	clear(s.trustedProjects)
	clear(s.hooksConfigured)
	s.mu.Unlock()
	if s.guestTransport != nil {
		s.guestTransport.CloseIdleConnections()
	}
	if s.relayTransport != nil {
		s.relayTransport.CloseIdleConnections()
	}
}

// WaitForHealthz polls guest code-server /healthz until it responds 200 OK or timeout expires.
func (s *Service) WaitForHealthz(ctx context.Context, timeout time.Duration) bool {
	if timeout <= 0 {
		timeout = 6 * time.Second
	}
	deadline := time.Now().Add(timeout)
	for time.Now().Before(deadline) {
		if s.probeHealthz(ctx) {
			return true
		}
		select {
		case <-ctx.Done():
			return false
		case <-s.ctx.Done():
			return false
		case <-time.After(200 * time.Millisecond):
		}
	}
	return s.probeHealthz(ctx)
}

// HandleProjectsChanged clears stale ActiveProject references after authorized projects
// are removed or updated, persists ide-state.json, and proactively broadcasts fresh
// ide.sessions and ide.status events.
func (s *Service) HandleProjectsChanged(removed []string) {
	var remaining []string
	if s.deps.Projects != nil {
		if paths, err := s.deps.Projects.ProjectPaths(); err == nil {
			remaining = paths
		}
	}
	removedSet := make(map[string]bool, len(removed))
	for _, r := range removed {
		if trimmed := strings.TrimSpace(r); trimmed != "" {
			removedSet[trimmed] = true
		}
	}

	s.mu.Lock()
	active := s.state.ActiveProject
	activeInvalid := active != "" && (removedSet[active] || (s.deps.Projects != nil && !containsString(remaining, active)))
	if activeInvalid {
		if len(remaining) > 0 {
			s.state.ActiveProject = remaining[0]
		} else {
			s.state.ActiveProject = ""
		}
		_ = s.savePersistedStateLocked()
	}
	s.lastSessionsHash = ""
	clear(s.trustedProjects)
	s.mu.Unlock()

	if s.deps.Events == nil {
		return
	}
	ctx, cancel := context.WithTimeout(s.ctx, 5*time.Second)
	defer cancel()
	s.publishSessions(ctx, true)
	s.publishStatus(ctx)
}

func containsString(list []string, target string) bool {
	for _, item := range list {
		if item == target {
			return true
		}
	}
	return false
}

func (s *Service) triggerSessionPoll() {
	if s == nil || s.pollWake == nil {
		return
	}
	select {
	case s.pollWake <- struct{}{}:
	default:
	}
}

func (s *Service) publishSessions(ctx context.Context, force bool) (changed bool, hasLive bool) {
	if s.deps.Events == nil {
		return false, false
	}
	resp, err := s.scanGuestSessions(ctx)
	if err != nil {
		return false, false
	}
	for _, proj := range resp.Projects {
		for _, sess := range proj.Sessions {
			if sess.Running || sess.Active || sess.Activity == ActivityRunning || sess.Activity == ActivityWaitingPermission {
				hasLive = true
				break
			}
		}
		if hasLive {
			break
		}
	}
	s.hasLiveSessions.Store(hasLive)
	digestPayload := resp
	digestPayload.UpdatedAt = ""
	b, marshalErr := json.Marshal(digestPayload)
	if marshalErr != nil {
		return false, hasLive
	}
	sum := sha256.Sum256(b)
	hash := hex.EncodeToString(sum[:])
	s.mu.Lock()
	changed = force || hash != s.lastSessionsHash
	if changed {
		s.lastSessionsHash = hash
	}
	s.mu.Unlock()
	if !changed {
		return false, hasLive
	}
	projRaw, _ := json.Marshal(resp.Projects)
	s.deps.Events.Publish(string(controlws.EventIDESessions), controlws.IDESessionsPayload{
		Projects:      projRaw,
		ActiveProject: resp.ActiveProject,
		UpdatedAt:     resp.UpdatedAt,
		Error:         resp.Error,
	})
	return true, hasLive
}

func (s *Service) publishStatus(ctx context.Context) {
	if s.deps.Events == nil {
		return
	}
	st := s.Status(ctx)
	s.deps.Events.Publish(string(controlws.EventIDEStatus), IDEStatusEventPayload{
		Available:           st.Available,
		Running:             st.Running,
		Origin:              st.Origin,
		Port:                st.Port,
		Mode:                st.Mode,
		ActiveProject:       st.ActiveProject,
		ActiveAccountID:     st.ActiveAccountID,
		ActiveMode:          st.ActiveMode,
		ActiveProviderID:    st.ActiveProviderID,
		ActiveProviderName:  st.ActiveProviderName,
		ActiveProviderModel: st.ActiveProviderModel,
		CodeServerVersion:   st.CodeServerVersion,
		ClaudeExtVersion:    st.ClaudeExtVersion,
		Error:               st.Error,
	})
}

// RunSessionPollLoop periodically indexes guest Claude sessions and emits ide.sessions diffs on Control WS.
// When zero UI subscribers are connected, polling stays completely idle to avoid unnecessary guest wakeups.
func (s *Service) RunSessionPollLoop(ctx context.Context) error {
	delay := sessionPollPeriod
	timer := time.NewTimer(delay)
	defer timer.Stop()

	for {
		shouldScan := s.deps.Events != nil && (s.deps.Runtime == nil || (s.deps.Runtime.IsReady() && !s.deps.Runtime.IsClosing()))
		if shouldScan {
			if counter, ok := s.deps.Events.(core.EventSubscriberCounter); ok && counter.ClientCount() == 0 {
				shouldScan = false
			}
		}

		changed := false
		hasLive := false
		if shouldScan {
			changed, hasLive = s.publishSessions(ctx, false)
		}

		switch {
		case hasLive:
			delay = activeSessionPollPeriod
		case changed:
			delay = sessionPollPeriod
		case delay < maxIdlePollPeriod:
			next := delay + time.Second
			if next > maxIdlePollPeriod {
				next = maxIdlePollPeriod
			}
			delay = next
		}
		if !timer.Stop() {
			select {
			case <-timer.C:
			default:
			}
		}
		timer.Reset(delay)

		select {
		case <-ctx.Done():
			return nil
		case <-s.ctx.Done():
			return nil
		case <-s.pollWake:
			delay = sessionPollPeriod
		case <-timer.C:
		}
	}
}
