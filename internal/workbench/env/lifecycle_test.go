package env

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/gin-gonic/gin"
	"golang.org/x/sync/errgroup"

	"github.com/sylvinus/agent-vm/internal/cage"
	"github.com/sylvinus/agent-vm/internal/diagnostics"
	"github.com/sylvinus/agent-vm/internal/guestprofile"
	"github.com/sylvinus/agent-vm/internal/managedproxy"
	"github.com/sylvinus/agent-vm/internal/workbench/controlws"
	"github.com/sylvinus/agent-vm/internal/workbench/core"
	"github.com/sylvinus/agent-vm/internal/workbench/openapi"
)

func init() {
	gin.SetMode(gin.TestMode)
}

type publishedEvent struct {
	Type    string
	Payload any
}

type fakeEvents struct {
	mu     sync.Mutex
	events []publishedEvent
	seq    uint64
}

func (f *fakeEvents) Publish(eventType string, payload any) uint64 {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.seq++
	f.events = append(f.events, publishedEvent{Type: eventType, Payload: payload})
	return f.seq
}

func (f *fakeEvents) count(eventType string) int {
	f.mu.Lock()
	defer f.mu.Unlock()
	n := 0
	for _, ev := range f.events {
		if ev.Type == eventType {
			n++
		}
	}
	return n
}

func (f *fakeEvents) all() []publishedEvent {
	f.mu.Lock()
	defer f.mu.Unlock()
	return append([]publishedEvent(nil), f.events...)
}

type fakeAuth struct {
	origin  string
	token   string
	session string
}

func (f *fakeAuth) CookieName() string        { return core.SessionCookieName(f.origin) }
func (f *fakeAuth) SessionToken() string      { return f.session }
func (f *fakeAuth) LauncherToken() string     { return f.token }
func (f *fakeAuth) IssueTicket() string       { return core.RandomToken() }
func (f *fakeAuth) ConsumeTicket(string) bool { return false }
func (f *fakeAuth) HasTrustedView(c *gin.Context) bool {
	if c == nil || c.Request == nil {
		return false
	}
	return core.HasTrustedView(c.Request, f.origin, f.token)
}

type fakeSafety struct {
	mu               sync.Mutex
	snapshot         core.SafetySnapshot
	location         *core.Location
	networkError     string
	paused           bool
	proxyLost        bool
	pauseVersion     uint64
	gateClient       *cage.GateClient
	gateErr          error
	checkErr         error
	checkCalls       int
	monitorCalls     int
	cancelCalls      int
	revokeCalls      int
	pauseCalls       int
	saveIntentCalls  int
	saveIntentErr    error
	checkWantedCalls int
}

func (f *fakeSafety) RunSafetyCheck() error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.checkCalls++
	return f.checkErr
}
func (f *fakeSafety) MonitorSafety() {
	f.mu.Lock()
	f.monitorCalls++
	f.mu.Unlock()
}
func (f *fakeSafety) CancelMonitor() {
	f.mu.Lock()
	f.cancelCalls++
	f.mu.Unlock()
}
func (f *fakeSafety) MonitorNetwork(context.Context) {}
func (f *fakeSafety) MonitorNetworkTick()            { f.MonitorSafety() }
func (f *fakeSafety) CheckNetworkIfWanted() error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.checkWantedCalls++
	if f.paused {
		return nil
	}
	if f.checkErr != nil {
		return core.NetworkCheckError{Err: f.checkErr}
	}
	return nil
}
func (f *fakeSafety) CurrentExitIP() string {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.snapshot.ExitIP
}
func (f *fakeSafety) LocationSnapshot() *core.Location {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.location
}
func (f *fakeSafety) NetworkPaused() bool {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.paused
}
func (f *fakeSafety) ProxyNetworkLost() bool {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.proxyLost
}
func (f *fakeSafety) PauseVersion() uint64 {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.pauseVersion
}
func (f *fakeSafety) CurrentNetworkError() string {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.networkError
}
func (f *fakeSafety) ClearExitObservations() {
	f.mu.Lock()
	f.snapshot = core.SafetySnapshot{}
	f.mu.Unlock()
}
func (f *fakeSafety) SetMonitorError(err string) {
	f.mu.Lock()
	f.snapshot.Error = err
	f.mu.Unlock()
}
func (f *fakeSafety) PauseNetworkNow(string) error {
	f.mu.Lock()
	f.paused = true
	f.pauseCalls++
	f.pauseVersion++
	f.mu.Unlock()
	return nil
}
func (f *fakeSafety) RevokeNetworkNow(_ string, pause bool) error {
	f.mu.Lock()
	if pause {
		f.paused = true
	}
	f.revokeCalls++
	f.mu.Unlock()
	return nil
}
func (f *fakeSafety) FinishLocationProbe(_ cage.Config, loc core.Location, _ error) error {
	f.mu.Lock()
	f.location = &loc
	f.mu.Unlock()
	return nil
}
func (f *fakeSafety) GateClient() (*cage.GateClient, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.gateClient == nil && f.gateErr == nil {
		return nil, errors.New("no gate client configured")
	}
	return f.gateClient, f.gateErr
}
func (f *fakeSafety) PublishGate(state cage.GateStatus) {
	f.mu.Lock()
	s := state
	f.snapshot.Gate = &s
	f.mu.Unlock()
}
func (f *fakeSafety) RecoverNetwork() {}
func (f *fakeSafety) SaveNetworkIntent(paused bool) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.saveIntentCalls++
	if f.saveIntentErr != nil {
		return f.saveIntentErr
	}
	f.paused = paused
	return nil
}
func (f *fakeSafety) ResumeNetworkIntentAt(uint64) error { return nil }
func (f *fakeSafety) RestoreNetworkIntent() error        { return nil }
func (f *fakeSafety) SafetySnapshot() core.SafetySnapshot {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.snapshot
}

type fakeProxy struct {
	mu           sync.Mutex
	closedGates  []string
	probeLoc     core.Location
	probeErr     error
	savedConfigs []cage.Config
	physIface    string
	physErr      error
}

func (f *fakeProxy) CloseProxyGate(reason string) error {
	f.mu.Lock()
	f.closedGates = append(f.closedGates, reason)
	f.mu.Unlock()
	return nil
}
func (f *fakeProxy) RebindProxyInterface()  {}
func (f *fakeProxy) MonitorProxyInterface() {}
func (f *fakeProxy) EnsureProxyActive(_ context.Context, cfg cage.Config) (cage.Config, error) {
	return cfg, nil
}
func (f *fakeProxy) ActivateProxy(managedproxy.Store, cage.Config) error { return nil }
func (f *fakeProxy) CheckProxyHealth(context.Context) error              { return nil }
func (f *fakeProxy) RefreshProxySubscriptions(context.Context)           {}
func (f *fakeProxy) SaveExitPolicyConfig(cfg cage.Config) error {
	f.mu.Lock()
	f.savedConfigs = append(f.savedConfigs, cfg)
	f.mu.Unlock()
	return nil
}
func (f *fakeProxy) PhysicalProxyInterface(context.Context) (string, error) {
	return f.physIface, f.physErr
}
func (f *fakeProxy) AutoRegionSettings(cfg cage.Config, _ core.Preferences, _ core.Location) cage.Config {
	return cfg
}
func (f *fakeProxy) ProbeLocation(context.Context, cage.Config) (core.Location, error) {
	return f.probeLoc, f.probeErr
}
func (f *fakeProxy) ProbeLocationForIP(context.Context, cage.Config, string) (core.Location, error) {
	return f.probeLoc, f.probeErr
}
func (f *fakeProxy) IncompleteExitSamples(string, error, core.NetworkObservation, error, core.NetworkObservation, error) string {
	return ""
}

type fakeProjects struct {
	mu           sync.Mutex
	paths        []string
	groups       []core.ProjectGroup
	errors       []core.ProjectShareError
	mountModes   map[string]string
	ensureErr    error
	closedShares int
	restored     int
}

func (f *fakeProjects) ProjectPaths() ([]string, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	return append([]string{}, f.paths...), nil
}
func (f *fakeProjects) ProjectWorkspace(path string) (string, error) { return path, nil }
func (f *fakeProjects) ProjectGroups() ([]core.ProjectGroup, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.groups == nil {
		return []core.ProjectGroup{}, nil
	}
	return append([]core.ProjectGroup{}, f.groups...), nil
}
func (f *fakeProjects) ProjectFolders(string) ([]string, error)               { return nil, nil }
func (f *fakeProjects) ProjectAdditionalDirectories(string) ([]string, error) { return nil, nil }
func (f *fakeProjects) ProjectErrors() []core.ProjectShareError {
	f.mu.Lock()
	defer f.mu.Unlock()
	return append([]core.ProjectShareError{}, f.errors...)
}
func (f *fakeProjects) ProjectShareCount() int { return len(f.paths) }
func (f *fakeProjects) ProjectMountModes() map[string]string {
	f.mu.Lock()
	defer f.mu.Unlock()
	if len(f.mountModes) == 0 {
		return nil
	}
	out := make(map[string]string, len(f.mountModes))
	for k, v := range f.mountModes {
		out[k] = v
	}
	return out
}
func (f *fakeProjects) CLIWorkspace(raw string) string { return raw }
func (f *fakeProjects) ConnectProject(ws string, _ bool) (string, error) { return ws, nil }
func (f *fakeProjects) EnsureProjectShare(string) error                  { return f.ensureErr }
func (f *fakeProjects) RestoreProjectShares()                            { f.mu.Lock(); f.restored++; f.mu.Unlock() }
func (f *fakeProjects) CloseProjectShares()                              { f.mu.Lock(); f.closedShares++; f.mu.Unlock() }
func (f *fakeProjects) RequireCurrentLinuxTransferMount() error          { return nil }

type fakeTerminals struct {
	live   bool
	closed int
}

func (f *fakeTerminals) HasLiveTerminals() bool                             { return f.live }
func (f *fakeTerminals) TerminalSnapshots() []map[string]any                { return nil }
func (f *fakeTerminals) CanStart() error                                    { return nil }
func (f *fakeTerminals) IsTerminalReady(string) bool                        { return false }
func (f *fakeTerminals) GetTerminal(string) core.TerminalHandle             { return nil }
func (f *fakeTerminals) TerminalForConversation(string) core.TerminalHandle { return nil }
func (f *fakeTerminals) ExistingClaudeLogin(string, bool) (core.TerminalHandle, error) {
	return nil, nil
}
func (f *fakeTerminals) CreateTerminal(core.TerminalRequest) (core.TerminalHandle, error) {
	return nil, nil
}
func (f *fakeTerminals) CreateTerminalLocked(core.TerminalRequest) (core.TerminalHandle, error) {
	return nil, nil
}
func (f *fakeTerminals) StartSessionWithPTY(*exec.Cmd, string, string, core.ClaudeSelection, func(), func() (core.TerminalPTY, error)) (core.TerminalHandle, error) {
	return nil, nil
}
func (f *fakeTerminals) ReadClaudeGuestSnapshot(context.Context, string) (core.ClaudeGuestSnapshot, error) {
	return core.ClaudeGuestSnapshot{}, nil
}
func (f *fakeTerminals) ReadClaudeGuestUsage(context.Context, string, string) (core.ClaudeGuestSnapshot, error) {
	return core.ClaudeGuestSnapshot{}, nil
}
func (f *fakeTerminals) RestorePersistedTerminals(context.Context) {}
func (f *fakeTerminals) Remove(string)                             {}
func (f *fakeTerminals) CloseAll()                                 { f.closed++ }
func (f *fakeTerminals) Close() error                              { f.closed++; return nil }

type fakeMobile struct {
	activeTurns  bool
	activeCounts map[string]int
	stopped      int
}

func (f *fakeMobile) HasActiveTurns() bool { return f.activeTurns }
func (f *fakeMobile) HasActiveAccountTurn(string) bool {
	return f.activeTurns
}
func (f *fakeMobile) StopAllTurns()                         { f.stopped++ }
func (f *fakeMobile) MobileAuthorized(context.Context) bool { return false }
func (f *fakeMobile) AuthorizedMobileSession(*gin.Context) (core.MobileSession, bool) {
	return core.MobileSession{}, false
}
func (f *fakeMobile) AuthorizedMobileSessionRecord(*gin.Context) (core.MobileSession, bool, bool) {
	return core.MobileSession{}, false, false
}
func (f *fakeMobile) MobileRecord(string) (*core.MobileRecord, error)                  { return nil, nil }
func (f *fakeMobile) SaveMobileRecordTerminalID(string, string) error                  { return nil }
func (f *fakeMobile) CheckFoldersIdle(context.Context, []string, []string, bool) error { return nil }
func (f *fakeMobile) PrepareCLIConnection(core.TerminalHandle, string)                 {}
func (f *fakeMobile) TerminalConversationView(context.Context, string) (core.MobileSession, error) {
	return core.MobileSession{}, nil
}
func (f *fakeMobile) TerminalConversationAction(context.Context, string, map[string]any) (core.MobileSession, error) {
	return core.MobileSession{}, nil
}
func (f *fakeMobile) PrepareTerminalConversation(string, core.ClaudeSelection, string) (string, *core.MobileRecord, error) {
	return "", nil, nil
}
func (f *fakeMobile) StopTerminalConversation(context.Context, core.MobileSession, string) (core.MobileSession, error) {
	return core.MobileSession{}, nil
}
func (f *fakeMobile) SetSessionArchived(string, bool, context.Context) error { return nil }
func (f *fakeMobile) TerminalSummaries() []map[string]any                    { return nil }
func (f *fakeMobile) AccountActiveCounts() map[string]int                    { return f.activeCounts }
func (f *fakeMobile) ConversationLocker() sync.Locker                        { return &sync.Mutex{} }
func (f *fakeMobile) RunCLIChannel(context.Context, string, any, any) error  { return nil }

type fakeBrowser struct {
	auditErr     error
	setHomeErr   error
	setHomeURL   string
	setHomeCalls int
	closedAll    int
}

func (f *fakeBrowser) Audit(context.Context) ([]byte, error)                      { return []byte(`{}`), f.auditErr }
func (f *fakeBrowser) BrowserAction(context.Context, string, any) ([]byte, error) { return nil, nil }
func (f *fakeBrowser) SetBrowserHome(_ context.Context, home string) error {
	f.setHomeCalls++
	f.setHomeURL = home
	return f.setHomeErr
}
func (f *fakeBrowser) Close()                                       { f.closedAll++ }
func (f *fakeBrowser) BrowserStateForHost(b []byte) ([]byte, error) { return b, nil }

type fakeDisplay struct{}

func (f *fakeDisplay) AcquireBrowserView() (func(), error)                  { return func() {}, nil }
func (f *fakeDisplay) ResetBrowserViews()                                   {}
func (f *fakeDisplay) BackgroundBrowserViews()                              {}
func (f *fakeDisplay) StreamVNC(*gin.Context, io.Reader, io.Writer, func()) {}

func loadTestAssets(t *testing.T) core.EmbeddedAssets {
	t.Helper()
	read := func(name string) string {
		b, err := os.ReadFile(filepath.Join("..", name))
		if err != nil {
			t.Fatalf("read test asset %s: %v", name, err)
		}
		return string(b)
	}
	return core.EmbeddedAssets{
		GuestSessionPy:     read("guest-session.py"),
		CacheMaintenancePy: read("cache_maintenance.py"),
	}
}

type testHarness struct {
	svc       *Service
	router    *gin.Engine
	reg       *openapi.Registry
	events    *fakeEvents
	safety    *fakeSafety
	proxy     *fakeProxy
	projects  *fakeProjects
	terminals *fakeTerminals
	mobile    *fakeMobile
	browser   *fakeBrowser
	auth      *fakeAuth
}

func newTestHarness(t *testing.T, customize ...func(*Deps)) *testHarness {
	t.Helper()
	profile := t.TempDir()
	cfgPath := filepath.Join(profile, "config.json")
	c := cage.DefaultConfig()
	p, _ := managedproxy.Load(profile)
	p.Auth = strings.Repeat("secret", 8)
	if err := p.Import("test", "", []byte(`proxies: [{name: qa, type: socks5, server: 127.0.0.1, port: 1}]`), "source", 0, ""); err != nil {
		t.Fatal(err)
	}
	p.Selected = p.Sources[0].Nodes[0].ID
	p.Revision = "test-revision"
	if err := p.Save(profile); err != nil {
		t.Fatal(err)
	}
	c.ProxyURL = p.Endpoint()
	c.ProxyRevision = p.Revision
	if err := core.WritePrivate(cfgPath, c); err != nil {
		t.Fatal(err)
	}

	origin := "http://localhost:17777"
	token := strings.Repeat("a", 64)
	session := strings.Repeat("b", 64)
	store := diagnostics.New(profile)
	events := &fakeEvents{}
	safety := &fakeSafety{}
	proxy := &fakeProxy{}
	projects := &fakeProjects{}
	terminals := &fakeTerminals{}
	mobile := &fakeMobile{}
	browser := &fakeBrowser{}
	auth := &fakeAuth{origin: origin, token: token, session: session}

	deps := Deps{
		Profile:    profile,
		ConfigPath: cfgPath,
		Origin:     origin,
		InstanceID: "test-instance",
		Token:      token,
		Identity:   core.ControllerIdentity{Version: "test", Build: strings.Repeat("0", 64), Protocol: 1, PID: os.Getpid()},
		Store:      store,
		Logger:     core.NewDomainLogger(store, "workbench.env"),
		Assets:     loadTestAssets(t),
		Events:     events,
		Safety:     safety,
		Proxy:      proxy,
		Browser:    browser,
		Display:    &fakeDisplay{},
		Projects:   projects,
		Terminals:  terminals,
		Mobile:     mobile,
		Auth:       auth,
	}
	for _, fn := range customize {
		fn(&deps)
	}
	svc := New(deps)
	reg := openapi.NewRegistry("LadyBox Test", "0.0.0")
	svc.RegisterRoutes(reg)

	router := gin.New()
	router.Use(
		core.HostCheck(origin),
		core.SecurityHeaders(origin),
		core.OriginCheck(origin),
		core.SessionAuth(auth.CookieName(), session),
	)
	reg.Mount(router)

	t.Cleanup(func() { _ = svc.Close() })

	return &testHarness{
		svc:       svc,
		router:    router,
		reg:       reg,
		events:    events,
		safety:    safety,
		proxy:     proxy,
		projects:  projects,
		terminals: terminals,
		mobile:    mobile,
		browser:   browser,
		auth:      auth,
	}
}

func (h *testHarness) req(method, path, origin, body string, auth, trusted bool) *httptest.ResponseRecorder {
	r := httptest.NewRequest(method, h.svc.origin+path, strings.NewReader(body))
	if origin != "" {
		r.Header.Set("Origin", origin)
	}
	r.Header.Set("Content-Type", "application/json")
	if auth {
		r.AddCookie(&http.Cookie{Name: h.auth.CookieName(), Value: h.auth.session})
	}
	if trusted {
		r.AddCookie(&http.Cookie{Name: h.auth.CookieName() + "-desktop", Value: core.TrustedViewProof(h.auth.token)})
	}
	w := httptest.NewRecorder()
	h.router.ServeHTTP(w, r)
	return w
}

func (h *testHarness) setJobForTest(job Job) {
	h.svc.jobs.mu.Lock()
	defer h.svc.jobs.mu.Unlock()
	h.svc.jobs.state = job
}

func awaitJobSignal(t *testing.T, signal <-chan struct{}) {
	t.Helper()
	select {
	case <-signal:
	case <-time.After(3 * time.Second):
		t.Fatal("job did not reach expected state")
	}
}

func awaitJobIdle(t *testing.T, manager *jobManager) Job {
	t.Helper()
	deadline := time.After(3 * time.Second)
	tick := time.NewTicker(time.Millisecond)
	defer tick.Stop()
	for {
		state := manager.snapshot()
		if !state.Running {
			return state
		}
		select {
		case <-deadline:
			t.Fatal("job remained running")
		case <-tick.C:
		}
	}
}

func TestCloseBackgroundCancelsControlAndSafetyChecks(t *testing.T) {
	h := newTestHarness(t)
	control, cancelControl := h.svc.ControlContext()
	defer cancelControl()
	if deadline, ok := control.Deadline(); !ok || time.Until(deadline) > 5*time.Second {
		t.Fatal("guest control has no bounded deadline")
	}
	h.svc.CloseBackground()
	if control.Err() != context.Canceled {
		t.Fatalf("control survived controller shutdown: %v", control.Err())
	}
	if h.safety.cancelCalls == 0 {
		t.Fatal("BeginClose did not cancel safety monitor")
	}
	late, cancelLate := h.svc.ControlContext()
	defer cancelLate()
	if late.Err() != context.Canceled {
		t.Fatal("new control request survived controller shutdown")
	}
}

func TestClosingControllerCannotStartMonitors(t *testing.T) {
	s := New(Deps{})
	s.closing = true
	var g errgroup.Group
	for range 8 {
		g.Go(func() error {
			s.StartMonitors()
			if s.LifetimeContext().Err() != context.Canceled {
				t.Error("closing service created a live context")
			}
			return nil
		})
	}
	s.CloseBackground()
	if err := g.Wait(); err != nil {
		t.Fatal(err)
	}
	s.CloseBackground()
}

func TestCloseBackgroundDrainsStartedMonitorLoops(t *testing.T) {
	s := New(Deps{Profile: t.TempDir()})
	s.op.Lock()
	defer s.op.Unlock()
	s.StartMonitors()
	done := make(chan struct{})
	go func() { s.CloseBackground(); close(done) }()
	select {
	case <-done:
	case <-time.After(time.Second):
		t.Fatal("started monitor loops survived shutdown")
	}
}

func TestCloseBackgroundWaitsForJobAndRejectsNewWork(t *testing.T) {
	s := New(Deps{})
	started := make(chan struct{})
	cancelled := make(chan struct{})
	release := make(chan struct{})
	done := make(chan struct{})
	var releaseOnce sync.Once
	finishJob := func() { releaseOnce.Do(func() { close(release) }) }
	defer finishJob()
	_, err := s.jobs.submit(&s.op, "start", 0, nil, nil, func() error {
		ctx := s.jobs.execution().ctx
		close(started)
		<-ctx.Done()
		close(cancelled)
		<-release
		return ctx.Err()
	})
	if err != nil {
		t.Fatal(err)
	}
	select {
	case <-started:
	case <-time.After(time.Second):
		t.Fatal("job did not start")
	}
	go func() {
		s.CloseBackground()
		close(done)
	}()
	select {
	case <-cancelled:
	case <-time.After(time.Second):
		t.Fatal("shutdown did not cancel the job")
	}
	select {
	case <-done:
		t.Fatal("shutdown returned before the job released its resources")
	default:
	}
	if _, err := s.jobs.submit(&s.op, "stop", 0, nil, nil, func() error {
		t.Error("shutdown admitted a new job")
		return nil
	}); !errors.Is(err, errJobsClosed) {
		t.Fatalf("new submission after shutdown: %v", err)
	}
	finishJob()
	select {
	case <-done:
	case <-time.After(time.Second):
		t.Fatal("shutdown did not finish after the job returned")
	}
	if job := s.jobs.snapshot(); job.Running || job.Message != "已取消" {
		t.Fatalf("shutdown left a running job: %+v", job)
	}
}

func TestOpenAPISpecAndControlWSEvents(t *testing.T) {
	h := newTestHarness(t)
	spec := h.reg.Spec()
	if spec.OpenAPI == "" || len(spec.Paths) == 0 {
		t.Fatal("expected populated OpenAPI 3.1 spec")
	}
	for _, requiredPath := range []string{
		"/api/status", "/api/settings", "/api/settings/probe", "/api/start", "/api/stop", "/api/restart", "/api/restore",
		"/api/client/about", "/api/appearance",
		"/api/diagnostics", "/api/diagnostics/events", "/api/diagnostics/export",
		"/api/environment/initialization", "/api/environment/versions", "/api/environment/update", "/api/environment/tools",
		"/api/environment/guest-profile", "/api/environment/guest-profile/preview",
		"/api/environment/cache/inventory", "/api/environment/cache/clean", "/api/environment/cache/restore", "/api/environment/cache/purge",
		"/api/environment/storage", "/api/environment/storage/recover",
		"/api/environment/resources",
	} {
		if _, ok := spec.Paths[requiredPath]; !ok {
			t.Fatalf("OpenAPI spec missing %s", requiredPath)
		}
	}

	h.svc.SetReady(true)
	if h.events.count(string(controlws.EventStatus)) == 0 {
		t.Fatal("SetReady did not emit controlws status event")
	}
	before := h.events.count(string(controlws.EventDiagnostics))
	w := h.req(http.MethodPost, "/api/diagnostics/events", h.svc.origin, `{"source":"frontend","level":"warn","message":"token=abc ui warn"}`, true, false)
	if w.Code != http.StatusOK {
		t.Fatalf("diagnostics event failed: %d %s", w.Code, w.Body.String())
	}
	if h.events.count(string(controlws.EventDiagnostics)) != before+1 {
		t.Fatal("diagnostics event endpoint did not publish controlws diagnostics event")
	}
	all := h.events.all()
	last := all[len(all)-1]
	payload, ok := last.Payload.(controlws.DiagnosticsPayload)
	if !ok || payload.Source != "frontend" || payload.Level != "warn" {
		t.Fatalf("unexpected diagnostics payload: %#v", last)
	}
	_ = slices.Contains([]string{}, "")
}

func TestUnifiedMonitorSuppressesSteadyStateLogChurn(t *testing.T) {
	h := newTestHarness(t)
	ctx, cancel := context.WithCancel(context.Background())
	var ticks int
	go h.svc.runUnifiedMonitor(ctx, 5*time.Millisecond, func(timing *monitorTiming) bool {
		ticks++
		if ticks >= 5 {
			cancel()
		}
		return false
	})
	<-ctx.Done()
	// Give goroutine a moment to exit cleanly.
	time.Sleep(15 * time.Millisecond)

	rawLog, err := os.ReadFile(filepath.Join(h.svc.profile, "logs", "events.jsonl"))
	if err != nil && !os.IsNotExist(err) {
		t.Fatal(err)
	}
	monitorEvents := 0
	for _, line := range strings.Split(strings.TrimSpace(string(rawLog)), "\n") {
		if line == "" {
			continue
		}
		var ev diagnostics.Event
		if json.Unmarshal([]byte(line), &ev) == nil && ev.Source == "network-monitor" {
			monitorEvents++
		}
	}
	if monitorEvents > 1 {
		t.Fatalf("expected at most 1 initial monitor record during steady-state ticks, got %d", monitorEvents)
	}

	var f monitorLogFilter
	fast := &monitorTiming{result: "completed"}
	if !f.shouldRecord(fast, false, false, 0, 10*time.Millisecond) {
		t.Fatal("first tick should be recorded")
	}
	if f.shouldRecord(fast, false, false, 0, 10*time.Millisecond) {
		t.Fatal("identical steady-state fast tick should be suppressed")
	}
	if !f.shouldRecord(fast, false, false, 0, slowMonitorTickThreshold) {
		t.Fatal("slow tick should be recorded")
	}
	if !f.shouldRecord(fast, true, true, 0, 10*time.Millisecond) {
		t.Fatal("ready state transition should be recorded")
	}
	busy := &monitorTiming{result: "operation_lock_busy"}
	if !f.shouldRecord(busy, true, false, 1, 10*time.Millisecond) {
		t.Fatal("first lock skip should be recorded")
	}
	if f.shouldRecord(busy, true, false, 2, 10*time.Millisecond) {
		t.Fatal("second consecutive lock skip should be throttled")
	}
	if !f.shouldRecord(busy, true, false, 3, 10*time.Millisecond) {
		t.Fatal("third consecutive lock skip should be recorded")
	}
}

func TestPreferencesConcurrentSavesAvoidLostUpdate(t *testing.T) {
	h := newTestHarness(t)
	var wg sync.WaitGroup
	for i := range 20 {
		wg.Add(2)
		go func(idx int) {
			defer wg.Done()
			if err := h.svc.SaveWorkspace("/tmp/ws-final"); err != nil {
				t.Errorf("SaveWorkspace %d: %v", idx, err)
			}
		}(i)
		go func(idx int) {
			defer wg.Done()
			if err := h.svc.SaveBrowserHomeURL("https://claude.ai/"); err != nil {
				t.Errorf("SaveBrowserHomeURL %d: %v", idx, err)
			}
		}(i)
	}
	wg.Wait()

	raw, err := os.ReadFile(filepath.Join(h.svc.profile, "workbench.json"))
	if err != nil {
		t.Fatal(err)
	}
	var persisted core.Preferences
	if err := json.Unmarshal(raw, &persisted); err != nil {
		t.Fatal(err)
	}
	if persisted.Workspace != "/tmp/ws-final" || persisted.BrowserHomeURL != "https://claude.ai/" {
		t.Fatalf("lost update detected on disk: %+v", persisted)
	}
}

func TestBuildLockStandardResolutionScriptUsesGuestProfileAndPreservesFlags(t *testing.T) {
	h := newTestHarness(t)
	gp, err := guestprofile.CreateForPlatform(h.svc.profile, guestprofile.Options{
		Username:        "alice99",
		BrowserUsername: "clairew35",
	}, "linux")
	if err != nil {
		t.Fatal(err)
	}

	lockOnScript, err := h.svc.buildLockStandardResolutionScript(true)
	if err != nil {
		t.Fatalf("buildLockStandardResolutionScript(true) failed: %v", err)
	}
	if strings.Contains(lockOnScript, "/home/webuser/") {
		t.Fatalf("lock=true script leaked hardcoded /home/webuser/: %s", lockOnScript)
	}
	for _, want := range []string{
		gp.BrowserHomePath() + "/.vnc/passwd",
		"-DisableBasicAuth",
		"-SendCutText=0",
		"-geometry 1920x1080",
		"parse_service_execstart",
		"atomic_write",
	} {
		if !strings.Contains(lockOnScript, want) {
			t.Fatalf("lock=true script missing %q:\n%s", want, lockOnScript)
		}
	}

	lockOffScript, err := h.svc.buildLockStandardResolutionScript(false)
	if err != nil {
		t.Fatalf("buildLockStandardResolutionScript(false) failed: %v", err)
	}
	for _, want := range []string{
		"sudo rm -f /etc/systemd/system/ws-display.service.d/10-standard-res.conf",
		"-DisableBasicAuth",
		"-SendCutText=0",
		"parse_service_execstart",
	} {
		if !strings.Contains(lockOffScript, want) {
			t.Fatalf("lock=false script missing %q:\n%s", want, lockOffScript)
		}
	}
}

func TestBuildLockStandardResolutionScriptPythonExecStartCases(t *testing.T) {
	if _, err := exec.LookPath("python3"); err != nil {
		t.Skip("python3 unavailable")
	}
	h := newTestHarness(t)
	gp, err := guestprofile.CreateForPlatform(h.svc.profile, guestprofile.Options{
		Username:        "alice99",
		BrowserUsername: "clairew35",
	}, "linux")
	if err != nil {
		t.Fatal(err)
	}
	lockOnScript, err := h.svc.buildLockStandardResolutionScript(true)
	if err != nil {
		t.Fatal(err)
	}
	const head = "<<'PYDISPLAY'\n"
	s := strings.Index(lockOnScript, head)
	if s < 0 {
		t.Fatalf("missing PYDISPLAY heredoc in script")
	}
	rest := lockOnScript[s+len(head):]
	e := strings.Index(rest, "\nPYDISPLAY")
	if e < 0 {
		t.Fatalf("unterminated PYDISPLAY heredoc")
	}
	pyCode := rest[:e]

	fallbackPrefix := "CAGE_FALLBACK_EXEC='"
	fs := strings.Index(lockOnScript, fallbackPrefix)
	if fs < 0 {
		t.Fatal("missing CAGE_FALLBACK_EXEC")
	}
	fRest := lockOnScript[fs+len(fallbackPrefix):]
	fe := strings.Index(fRest, "'")
	if fe < 0 {
		t.Fatal("unterminated CAGE_FALLBACK_EXEC")
	}
	fallbackExec := fRest[:fe]

	cases := []struct {
		name     string
		unit     string
		lock     string
		wantUnit []string
		wantDrop []string
		noDropin bool
	}{
		{
			name: "continuation_lines_and_eol_noWebsocket_and_geometry_equals",
			unit: "[Unit]\nDescription=Display\n[Service]\nExecStart=/usr/local/bin/ws-log-run \\\n  /usr/bin/Xkasmvnc :77 -depth 24 \\\n  # inline comment\n  -geometry=1440x900 \\\n  -PasswordFile " + gp.BrowserHomePath() + "/.vnc/passwd \\\n  -noWebsocket\nRestart=always\n",
			lock: "1",
			wantUnit: []string{
				"ExecStart=/usr/local/bin/ws-log-run /usr/bin/Xkasmvnc :77 -depth 24 -geometry=1440x900 -PasswordFile " + gp.BrowserHomePath() + "/.vnc/passwd -noWebsocket -DisableBasicAuth -SendCutText=0",
				"Restart=always",
			},
			wantDrop: []string{
				"[Service]\nExecStart=\nExecStart=",
				"-depth 24",
				"-geometry 1920x1080",
				"-DisableBasicAuth",
				"-SendCutText=0",
				gp.BrowserHomePath() + "/.vnc/passwd",
			},
		},
		{
			name: "missing_geometry_inserts_1920x1080",
			unit: "[Service]\nExecStart=/usr/local/bin/ws-log-run /usr/bin/Xkasmvnc :77 -depth 24 -noWebsocket\n",
			lock: "1",
			wantUnit: []string{
				"-noWebsocket -DisableBasicAuth -SendCutText=0",
			},
			wantDrop: []string{
				"/usr/bin/Xkasmvnc :77 -geometry 1920x1080 -depth 24 -noWebsocket -DisableBasicAuth -SendCutText=0",
			},
		},
		{
			name: "missing_unit_uses_fallback_exec",
			unit: "",
			lock: "1",
			wantDrop: []string{
				"/usr/bin/Xkasmvnc :77 -geometry 1920x1080",
				gp.BrowserHomePath() + "/.vnc/passwd",
				"-DisableBasicAuth",
				"-SendCutText=0",
			},
		},
		{
			name: "lock_off_still_upgrades_unit_without_writing_dropin",
			unit: "[Service]\nExecStart=/usr/local/bin/ws-log-run /usr/bin/Xkasmvnc :77 -geometry 2880x1800 -noWebsocket\n",
			lock: "0",
			wantUnit: []string{
				"-geometry 2880x1800 -noWebsocket -DisableBasicAuth -SendCutText=0",
			},
			noDropin: true,
		},
		{
			name: "unterminated_quote_in_unit_falls_back_safely_lock_on",
			unit: "[Service]\nExecStart=/usr/local/bin/ws-log-run /usr/bin/Xkasmvnc :77 -name \"unterminated -geometry 1440x900\n",
			lock: "1",
			wantUnit: []string{
				`-name "unterminated`,
			},
			wantDrop: []string{
				"/usr/bin/Xkasmvnc :77 -geometry 1920x1080",
				gp.BrowserHomePath() + "/.vnc/passwd",
				"-DisableBasicAuth",
				"-SendCutText=0",
			},
		},
		{
			name: "unterminated_quote_in_unit_lock_off_does_not_crash",
			unit: "[Service]\nExecStart=/usr/local/bin/ws-log-run /usr/bin/Xkasmvnc :77 -name 'unterminated\n",
			lock: "0",
			wantUnit: []string{
				`-name 'unterminated`,
			},
			noDropin: true,
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			dir := t.TempDir()
			unitPath := filepath.Join(dir, "ws-display.service")
			dropinPath := filepath.Join(dir, "ws-display.service.d", "10-standard-res.conf")
			if tc.unit != "" {
				if err := os.WriteFile(unitPath, []byte(tc.unit), 0o644); err != nil {
					t.Fatal(err)
				}
			}
			runOnce := func() {
				cmd := exec.Command("python3", "-c", pyCode)
				cmd.Env = append(os.Environ(),
					"CAGE_DISPLAY_UNIT="+unitPath,
					"CAGE_DISPLAY_DROPIN="+dropinPath,
					"CAGE_LOCK_STANDARD_RESOLUTION="+tc.lock,
					"CAGE_FALLBACK_EXEC="+fallbackExec,
				)
				if out, err := cmd.CombinedOutput(); err != nil {
					t.Fatalf("PYDISPLAY failed: %v\n%s", err, out)
				}
			}
			runOnce()
			var unitAfter1, dropAfter1 []byte
			if tc.unit != "" {
				var err error
				unitAfter1, err = os.ReadFile(unitPath)
				if err != nil {
					t.Fatal(err)
				}
				for _, want := range tc.wantUnit {
					if !strings.Contains(string(unitAfter1), want) {
						t.Fatalf("unit missing %q:\n%s", want, unitAfter1)
					}
				}
			}
			if tc.noDropin {
				if _, err := os.Stat(dropinPath); !os.IsNotExist(err) {
					t.Fatalf("expected no drop-in for lock=0, stat=%v", err)
				}
			} else {
				var err error
				dropAfter1, err = os.ReadFile(dropinPath)
				if err != nil {
					t.Fatal(err)
				}
				for _, want := range tc.wantDrop {
					if !strings.Contains(string(dropAfter1), want) {
						t.Fatalf("drop-in missing %q:\n%s", want, dropAfter1)
					}
				}
			}
			// Second execution must be idempotent.
			runOnce()
			if tc.unit != "" {
				unitAfter2, _ := os.ReadFile(unitPath)
				if string(unitAfter2) != string(unitAfter1) {
					t.Fatalf("unit rewrite not idempotent:\n1:\n%s\n2:\n%s", unitAfter1, unitAfter2)
				}
			}
			if !tc.noDropin {
				dropAfter2, _ := os.ReadFile(dropinPath)
				if string(dropAfter2) != string(dropAfter1) {
					t.Fatalf("drop-in rewrite not idempotent:\n1:\n%s\n2:\n%s", dropAfter1, dropAfter2)
				}
			}
		})
	}
}

func TestExitPolicyChangeHotAppliesWithoutRestartingVM(t *testing.T) {
	h := newTestHarness(t)

	// Configure a managed proxy so RequireManagedProxy passes and ExitPolicy validation runs.
	p, err := managedproxy.Load(h.svc.profile)
	if err != nil {
		t.Fatal(err)
	}
	yamlNodes := "proxies:\n  - {name: tokyo-1, type: socks5, server: 127.0.0.1, port: 1081}\n"
	if err := p.Import("residential", "", []byte(yamlNodes), "res", 0, ""); err != nil {
		t.Fatal(err)
	}
	p.Selected = p.Sources[0].Nodes[0].ID
	p.Revision = "rev-1"
	if err := p.Save(h.svc.profile); err != nil {
		t.Fatal(err)
	}
	cfg := cage.DefaultConfig()
	cfg.ProxyURL = p.Endpoint()
	cfg.ProxyRevision = p.Revision
	cfg.ExitPolicy = cage.ExitPolicy{Mode: "dynamic", Scope: "any"}.Normalized()
	if err := core.WritePrivate(h.svc.configPath, cfg); err != nil {
		t.Fatal(err)
	}

	// Mark VM running & ready, and intercept any cage stop/up invocation.
	h.svc.SetReady(true)
	var cageCalls [][]string
	h.svc.runCageHook = func(args ...string) error {
		cageCalls = append(cageCalls, append([]string(nil), args...))
		return nil
	}
	h.proxy.probeLoc = core.Location{
		IP:          "203.0.113.42",
		CountryCode: "JP",
		Timezone:    cfg.Timezone,
		ASN:         "AS2516 KDDI",
	}

	nextCfg := cfg
	nextCfg.ExitPolicy = cage.ExitPolicy{
		Mode:        "dynamic",
		Scope:       "country",
		CountryCode: "JP",
	}.Normalized()
	prefs := h.svc.GetPreferences()

	if err := h.svc.Apply(core.SavedProfile{Config: nextCfg, Preferences: prefs}, true); err != nil {
		t.Fatalf("Apply ExitPolicy hot change failed: %v", err)
	}
	if len(cageCalls) != 0 {
		t.Fatalf("ExitPolicy-only change must not stop or restart VM, got cage calls: %v", cageCalls)
	}
	h.proxy.mu.Lock()
	savedCount := len(h.proxy.savedConfigs)
	h.proxy.mu.Unlock()
	if savedCount != 1 {
		t.Fatalf("expected SaveExitPolicyConfig called once, got %d", savedCount)
	}
	h.safety.mu.Lock()
	safetyChecks := h.safety.checkCalls
	h.safety.mu.Unlock()
	if safetyChecks != 1 {
		t.Fatalf("expected Safety.RunSafetyCheck() called once for hot apply, got %d", safetyChecks)
	}
}

func TestStartEnvironmentPassesShortLivedVerifiedExitProbeOnlyToUp(t *testing.T) {
	h := newTestHarness(t)
	if err := h.svc.PrepareEnvironment(); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(h.svc.profile, "state"), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(h.svc.profile, "state", ".agent-vm-base-version"), []byte("1"), 0o600); err != nil {
		t.Fatal(err)
	}

	cfg, err := core.LoadConfig(h.svc.configPath)
	if err != nil {
		t.Fatal(err)
	}
	cfg.ExitPolicy = cage.ExitPolicy{Mode: "dynamic", Scope: "country", CountryCode: "JP"}.Normalized()
	if err := core.WritePrivate(h.svc.configPath, cfg); err != nil {
		t.Fatal(err)
	}

	// Pretend managed proxy is already running on the bound physical interface so ActivateProxy is unnecessary.
	h.proxy.physIface = ""
	h.proxy.probeLoc = core.Location{
		IP:          "203.0.113.77",
		CountryCode: "JP",
		Timezone:    cfg.Timezone,
		ASN:         "AS2516 KDDI",
	}

	booted := false
	var observedEnvDuringUp string
	var secondProbeTriggered bool
	origProbe := probeExitIPWithLocFn
	origSSH := runMaintenanceSSHScriptFn
	origHASock := maintenanceHASockOverride
	t.Cleanup(func() {
		probeExitIPWithLocFn = origProbe
		runMaintenanceSSHScriptFn = origSSH
		maintenanceHASockOverride = origHASock
	})
	maintenanceHASockOverride = func(string) string { return "" }
	probeExitIPWithLocFn = func(context.Context, cage.Config) (string, string, error) {
		secondProbeTriggered = true
		return "203.0.113.77", "JP", nil
	}
	runMaintenanceSSHScriptFn = func(context.Context, string, cage.Config, string, io.Writer, io.Writer) error {
		return nil
	}

	lookupEnvValue := func(env []string, key string) (string, bool) {
		prefix := key + "="
		for _, entry := range env {
			if val, ok := strings.CutPrefix(entry, prefix); ok {
				return val, true
			}
		}
		return "", false
	}

	h.svc.runCageEnvHook = func(extraEnv []string, args ...string) error {
		if slices.Equal(args, []string{"up"}) {
			// Process-global environment must NEVER be mutated during cage invocation.
			if got := os.Getenv(verifiedExitProbeEnv); got != "" {
				t.Errorf("process-global %s mutated during cage up: %q", verifiedExitProbeEnv, got)
			}
			childEnv := mergeChildEnv(os.Environ(), extraEnv)
			observedEnvDuringUp, _ = lookupEnvValue(childEnv, verifiedExitProbeEnv)
			// Simulate child process reading its own cmd.Env inside StartGuestServices.
			t.Setenv(verifiedExitProbeEnv, observedEnvDuringUp)
			err := StartGuestServices(context.Background(), h.svc.configPath, io.Discard, io.Discard)
			t.Setenv(verifiedExitProbeEnv, "")
			if err != nil {
				return err
			}
			booted = true
		}
		return nil
	}
	h.svc.attachHook = func() error {
		if !booted {
			return errors.New("not started yet")
		}
		return nil
	}

	if err := h.svc.StartEnvironment(true); err != nil {
		t.Fatalf("StartEnvironment failed: %v", err)
	}
	if observedEnvDuringUp == "" {
		t.Fatal("expected LADYBOX_VERIFIED_EXIT_PROBE to be passed to cage up via child extraEnv")
	}
	if secondProbeTriggered {
		t.Fatal("StartGuestServices inside cage up should reuse verified exit probe without a second ProbeExitIPWithLoc call")
	}
	if leaked := os.Getenv(verifiedExitProbeEnv); leaked != "" {
		t.Fatalf("LADYBOX_VERIFIED_EXIT_PROBE leaked into controller environment after StartEnvironment: %q", leaked)
	}

	// When ProbeLocation fails, LADYBOX_VERIFIED_EXIT_PROBE must be stripped from child cmd.Env
	// while leaving process-global os.Environ() untouched.
	booted = false
	observedEnvDuringUp = "stale"
	t.Setenv(verifiedExitProbeEnv, "stale-inherited-value")
	h.proxy.probeErr = errors.New("proxy unreachable")
	h.svc.runCageEnvHook = func(extraEnv []string, args ...string) error {
		if slices.Equal(args, []string{"up"}) {
			if got := os.Getenv(verifiedExitProbeEnv); got != "stale-inherited-value" {
				t.Errorf("process-global %s was mutated instead of scoped to child env: got %q", verifiedExitProbeEnv, got)
			}
			childEnv := mergeChildEnv(os.Environ(), extraEnv)
			observedEnvDuringUp, _ = lookupEnvValue(childEnv, verifiedExitProbeEnv)
			booted = true
		}
		return nil
	}
	if err := h.svc.StartEnvironment(true); err != nil {
		t.Fatalf("StartEnvironment offline fallback failed: %v", err)
	}
	if observedEnvDuringUp != "" {
		t.Fatalf("expected empty verified probe env in child cmd.Env when ProbeLocation failed, got %q", observedEnvDuringUp)
	}

	// StopEnvironmentCold must pass LADYBOX_COLD_STOP=1 via child extraEnv without mutating process env.
	if err := os.MkdirAll(h.svc.InstanceDir(), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(h.svc.InstanceDir(), "vz.json"), []byte(`{}`), 0o600); err != nil {
		t.Fatal(err)
	}
	var observedColdStop string
	h.svc.runCageEnvHook = func(extraEnv []string, args ...string) error {
		if len(args) > 0 && args[0] == "stop" {
			if got := os.Getenv("LADYBOX_COLD_STOP"); got != "" {
				t.Errorf("process-global LADYBOX_COLD_STOP mutated: %q", got)
			}
			childEnv := mergeChildEnv(os.Environ(), extraEnv)
			observedColdStop, _ = lookupEnvValue(childEnv, "LADYBOX_COLD_STOP")
		}
		return nil
	}
	if err := h.svc.StopEnvironmentCold(); err != nil {
		t.Fatalf("StopEnvironmentCold failed: %v", err)
	}
	if observedColdStop != "1" {
		t.Fatalf("expected LADYBOX_COLD_STOP=1 in child cmd.Env, got %q", observedColdStop)
	}
}
