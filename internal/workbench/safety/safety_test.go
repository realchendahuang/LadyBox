package safety

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/containers/gvisor-tap-vsock/pkg/types"
	"github.com/gin-gonic/gin"
	"github.com/miekg/dns"

	"github.com/sylvinus/agent-vm/internal/cage"
	"github.com/sylvinus/agent-vm/internal/managedproxy"
	"github.com/sylvinus/agent-vm/internal/workbench/controlws"
	"github.com/sylvinus/agent-vm/internal/workbench/core"
	"github.com/sylvinus/agent-vm/internal/workbench/openapi"
)

func init() {
	gin.SetMode(gin.TestMode)
}

type fakeRuntime struct {
	profile    string
	configPath string
	origin     string
	exe        string
	vmRunning  atomic.Bool
	closing    atomic.Bool
	ready      atomic.Bool
	opMu       sync.Mutex
	safetyMu   sync.Mutex
	ctx        context.Context
	cancel     context.CancelFunc
	creds      core.GuestCredentials
}

func (f *fakeRuntime) Profile() string                         { return f.profile }
func (f *fakeRuntime) ConfigPath() string                      { return f.configPath }
func (f *fakeRuntime) Exe() string                             { return f.exe }
func (f *fakeRuntime) Origin() string                          { return f.origin }
func (f *fakeRuntime) InstanceID() string                      { return "" }
func (f *fakeRuntime) IsReady() bool                           { return f.ready.Load() }
func (f *fakeRuntime) SetReady(ready bool)                     { f.ready.Store(ready) }
func (f *fakeRuntime) IsClosing() bool                         { return f.closing.Load() }
func (f *fakeRuntime) SetClosing(closing bool)                 { f.closing.Store(closing) }
func (f *fakeRuntime) IsVMRunning() bool                       { return f.vmRunning.Load() }
func (f *fakeRuntime) IsDesktopEntry() bool                    { return false }
func (f *fakeRuntime) LocalVMStorage() bool                    { return false }
func (f *fakeRuntime) StorageRecoveryRequired() bool           { return false }
func (f *fakeRuntime) IsGuestUpdateRequired() bool             { return false }
func (f *fakeRuntime) GuestCredentials() core.GuestCredentials { return f.creds }
func (f *fakeRuntime) ToolsNetworkAllowed() bool               { return true }
func (f *fakeRuntime) DesktopKey() ([]byte, error)             { return nil, nil }
func (f *fakeRuntime) OpLocker() core.TryLocker                { return &f.opMu }
func (f *fakeRuntime) OpTryLock() bool                         { return f.opMu.TryLock() }
func (f *fakeRuntime) OpUnlock()                               { f.opMu.Unlock() }
func (f *fakeRuntime) SafetyLocker() sync.Locker               { return &f.safetyMu }
func (f *fakeRuntime) LifetimeContext() context.Context        { return f.ctx }
func (f *fakeRuntime) ControlContext() (context.Context, context.CancelFunc) {
	return context.WithTimeout(f.ctx, 5*time.Second)
}
func (f *fakeRuntime) BeginActivity(parent context.Context) (context.Context, func(), error) {
	return parent, func() {}, nil
}
func (f *fakeRuntime) NetworkMonitorDone() <-chan struct{}       { return nil }
func (f *fakeRuntime) IncProjectOperationWaiters()               {}
func (f *fakeRuntime) DecProjectOperationWaiters()               {}
func (f *fakeRuntime) LockProjectOperation(context.Context) bool { return true }
func (f *fakeRuntime) Shutdown()                                 { f.cancel() }

type fakeJobs struct {
	mu      sync.Mutex
	op      sync.Locker
	state   core.Job
	opCtx   context.Context
	cancel  context.CancelFunc
	workers sync.WaitGroup
	seq     int
}

func newFakeJobs(op sync.Locker) *fakeJobs {
	return &fakeJobs{op: op, opCtx: context.Background()}
}

func (f *fakeJobs) Launch(c *gin.Context, kind string, run func() error) {
	job, err := f.SubmitJob(kind, run)
	if err != nil {
		core.AbortErrorCode(c, http.StatusConflict, "job_busy", err.Error())
		return
	}
	c.JSON(http.StatusOK, job)
}

func (f *fakeJobs) SubmitJob(kind string, run func() error) (core.Job, error) {
	f.mu.Lock()
	if f.state.Running && kind != "stop" {
		f.mu.Unlock()
		return core.Job{}, core.ErrJobBusy
	}
	if f.cancel != nil {
		f.cancel()
	}
	f.seq++
	id := "sjob-" + time.Now().Format("150405.000")
	ctx, cancel := context.WithCancel(context.Background())
	f.cancel = cancel
	f.state = core.Job{ID: id, Kind: kind, Running: true, Message: "正在准备…"}
	job := f.state
	f.mu.Unlock()

	f.workers.Add(1)
	go func() {
		defer f.workers.Done()
		defer cancel()
		f.op.Lock()
		defer f.op.Unlock()
		f.mu.Lock()
		f.opCtx = ctx
		f.mu.Unlock()
		err := run()
		f.mu.Lock()
		f.opCtx = context.Background()
		f.cancel = nil
		f.state.Running = false
		if err != nil {
			f.state.Error = err.Error()
		}
		f.mu.Unlock()
	}()
	return job, nil
}

func (f *fakeJobs) Snapshot() core.Job {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.state
}
func (f *fakeJobs) Busy() bool { return f.Snapshot().Running }
func (f *fakeJobs) SetMessage(msg string) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.state.Running {
		f.state.Message = msg
	}
}
func (f *fakeJobs) OperationContext() context.Context {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.opCtx != nil {
		return f.opCtx
	}
	return context.Background()
}
func (f *fakeJobs) ExecutionWriter() io.Writer { return io.Discard }
func (f *fakeJobs) wait()                      { f.workers.Wait() }

type fakePrefs struct {
	mu    sync.Mutex
	prefs core.Preferences
}

func (f *fakePrefs) GetPreferences() core.Preferences {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.prefs
}
func (f *fakePrefs) SetPreferences(p core.Preferences) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.prefs = p
}
func (f *fakePrefs) Workspace() string               { return f.GetPreferences().Workspace }
func (f *fakePrefs) SetClientWorkspace(w string)     {}
func (f *fakePrefs) SaveWorkspace(string) error      { return nil }
func (f *fakePrefs) BrowserHomeURL() string          { return f.GetPreferences().EffectiveBrowserHomeURL() }
func (f *fakePrefs) SaveBrowserHomeURL(string) error { return nil }
func (f *fakePrefs) ClaudeTerminalCommand() string {
	return f.GetPreferences().EffectiveClaudeTerminalCommand()
}

type fakeGuest struct {
	profile        string
	envDir         string
	instanceDir    string
	workspace      string
	guestFn        func(ctx context.Context, cmd string) ([]byte, error)
	guestControlFn func(ctx context.Context, script, source string) ([]byte, error)
	inspectFn      func() (bool, bool)
}

func (f *fakeGuest) Guest(ctx context.Context, cmd string) ([]byte, error) {
	if f.guestFn != nil {
		return f.guestFn(ctx, cmd)
	}
	return nil, errors.New("guest not stubbed")
}
func (f *fakeGuest) GuestQuick(context.Context, string) ([]byte, error) { return nil, nil }
func (f *fakeGuest) GuestControl(ctx context.Context, script, source string) ([]byte, error) {
	if f.guestControlFn != nil {
		return f.guestControlFn(ctx, script, source)
	}
	return nil, errors.New("guestControl not stubbed")
}
func (f *fakeGuest) GuestShared(context.Context, string) (core.GuestSessionReply, bool, error) {
	return core.GuestSessionReply{}, false, nil
}
func (f *fakeGuest) SSHCommand(ctx context.Context, args ...string) *exec.Cmd {
	return exec.CommandContext(ctx, "true", args...)
}
func (f *fakeGuest) SSHCommandWithForwarding(ctx context.Context, args ...string) *exec.Cmd {
	return exec.CommandContext(ctx, "true", args...)
}
func (f *fakeGuest) SSHTarget() string                      { return "lima-test" }
func (f *fakeGuest) LinuxTemplate(s string) (string, error) { return s, nil }
func (f *fakeGuest) LinuxPathHasPrefix(string, string) bool { return false }
func (f *fakeGuest) RunMaintenanceScript(context.Context, string, io.Writer, io.Writer) error {
	return nil
}
func (f *fakeGuest) InspectVMLayout() (bool, bool) {
	if f.inspectFn != nil {
		return f.inspectFn()
	}
	return true, true
}
func (f *fakeGuest) Credentials() core.GuestCredentials { return core.GuestCredentials{} }
func (f *fakeGuest) EnvironmentDir() string             { return f.envDir }
func (f *fakeGuest) InstanceDir() string                { return f.instanceDir }
func (f *fakeGuest) Workspace() string                  { return f.workspace }

type fakeGuestAPI struct {
	handler func(ctx context.Context, method, path string, body []byte) ([]byte, error)
}

func (f *fakeGuestAPI) GuestAPI(ctx context.Context, method, path string, body []byte) ([]byte, error) {
	if f.handler != nil {
		return f.handler(ctx, method, path, body)
	}
	return nil, errors.New("guestAPI not stubbed")
}
func (f *fakeGuestAPI) GuestAPIWithToken(ctx context.Context, _ string, method, path string, body []byte) ([]byte, error) {
	return f.GuestAPI(ctx, method, path, body)
}

type fakeProxy struct {
	mu            sync.Mutex
	ensureActive  func(ctx context.Context, cfg cage.Config) (cage.Config, error)
	probeLocation func(ctx context.Context, cfg cage.Config) (core.Location, error)
	probeByIP     func(ctx context.Context, cfg cage.Config, ip string) (core.Location, error)
	healthErr     error
	savedConfigs  []cage.Config
	rebindCalls   int
	monitorCalls  int
	refreshCalls  int
}

func (f *fakeProxy) CloseProxyGate(string) error { return nil }
func (f *fakeProxy) RebindProxyInterface() {
	f.mu.Lock()
	f.rebindCalls++
	f.mu.Unlock()
}
func (f *fakeProxy) MonitorProxyInterface() {
	f.mu.Lock()
	f.monitorCalls++
	f.mu.Unlock()
}
func (f *fakeProxy) EnsureProxyActive(ctx context.Context, cfg cage.Config) (cage.Config, error) {
	if f.ensureActive != nil {
		return f.ensureActive(ctx, cfg)
	}
	return cfg, nil
}
func (f *fakeProxy) ActivateProxy(managedproxy.Store, cage.Config) error { return nil }
func (f *fakeProxy) CheckProxyHealth(context.Context) error              { return f.healthErr }
func (f *fakeProxy) RefreshProxySubscriptions(context.Context) {
	f.mu.Lock()
	f.refreshCalls++
	f.mu.Unlock()
}
func (f *fakeProxy) SaveExitPolicyConfig(cfg cage.Config) error {
	f.mu.Lock()
	f.savedConfigs = append(f.savedConfigs, cfg)
	f.mu.Unlock()
	return nil
}
func (f *fakeProxy) PhysicalProxyInterface(context.Context) (string, error) { return "en0", nil }
func (f *fakeProxy) AutoRegionSettings(cfg cage.Config, _ core.Preferences, _ core.Location) cage.Config {
	return cfg
}
func (f *fakeProxy) ProbeLocation(ctx context.Context, cfg cage.Config) (core.Location, error) {
	if f.probeLocation != nil {
		return f.probeLocation(ctx, cfg)
	}
	return core.Location{IP: "8.8.8.8", CountryCode: "US", Timezone: "America/Los_Angeles", CheckedAt: time.Now()}, nil
}
func (f *fakeProxy) ProbeLocationForIP(ctx context.Context, cfg cage.Config, ip string) (core.Location, error) {
	if f.probeByIP != nil {
		return f.probeByIP(ctx, cfg, ip)
	}
	return core.Location{IP: ip, CountryCode: "US", Timezone: "America/Los_Angeles", CheckedAt: time.Now()}, nil
}
func (f *fakeProxy) IncompleteExitSamples(hostIP string, hostErr error, terminal core.NetworkObservation, terminalErr error, browser core.NetworkObservation, browserErr error) string {
	var missing []string
	if hostErr != nil || hostIP == "" {
		missing = append(missing, "宿主：未采样")
	}
	if terminalErr != nil || terminal.Status != 200 || terminal.IP == "" {
		missing = append(missing, "虚拟机终端：未采样")
	}
	if browserErr != nil || browser.Status != 200 || browser.IP == "" {
		missing = append(missing, "浏览器：未采样")
	}
	if len(missing) == 0 {
		return ""
	}
	return "出口采样不完整：" + strings.Join(missing, "；")
}

type fakeBrowser struct{}

func (f *fakeBrowser) Audit(context.Context) ([]byte, error)                      { return nil, nil }
func (f *fakeBrowser) BrowserAction(context.Context, string, any) ([]byte, error) { return nil, nil }
func (f *fakeBrowser) SetBrowserHome(context.Context, string) error               { return nil }
func (f *fakeBrowser) Close()                                                     {}
func (f *fakeBrowser) BrowserStateForHost([]byte) ([]byte, error)                 { return nil, nil }

type fakeProjects struct {
	paths          []string
	shareCount     int
	cliWorkspaceFn func(string) string
}

func (f *fakeProjects) ProjectPaths() ([]string, error)                       { return f.paths, nil }
func (f *fakeProjects) ProjectWorkspace(path string) (string, error)          { return path, nil }
func (f *fakeProjects) ProjectGroups() ([]core.ProjectGroup, error)           { return nil, nil }
func (f *fakeProjects) ProjectFolders(string) ([]string, error)               { return nil, nil }
func (f *fakeProjects) ProjectAdditionalDirectories(string) ([]string, error) { return nil, nil }
func (f *fakeProjects) ProjectErrors() []core.ProjectShareError               { return nil }
func (f *fakeProjects) ProjectShareCount() int                                { return f.shareCount }
func (f *fakeProjects) ProjectMountModes() map[string]string                  { return nil }
func (f *fakeProjects) ClientWorkspace() string                               { return "" }
func (f *fakeProjects) CLIWorkspace(raw string) string {
	if f.cliWorkspaceFn != nil {
		return f.cliWorkspaceFn(raw)
	}
	return raw
}
func (f *fakeProjects) ConnectProject(string, bool) (string, error) {
	return "", nil
}
func (f *fakeProjects) EnsureProjectShare(string) error         { return nil }
func (f *fakeProjects) RestoreProjectShares()                   {}
func (f *fakeProjects) CloseProjectShares()                     {}
func (f *fakeProjects) RequireCurrentLinuxTransferMount() error { return nil }

type fakeAccounts struct {
	summaries     []core.AccountIsolationSummary
	sharedWarning string
}

func (f *fakeAccounts) ActiveAccounts() []string { return nil }
func (f *fakeAccounts) LoadClaudeAccountsForDeviceCheck() ([]core.AccountIsolationSummary, error) {
	return f.summaries, nil
}
func (f *fakeAccounts) EvaluateSharedExitWarningForAccounts() string { return f.sharedWarning }

type fakeAuth struct {
	trustedView atomic.Bool
}

func (f *fakeAuth) CookieName() string               { return "cage_session" }
func (f *fakeAuth) SessionToken() string             { return strings.Repeat("b", 64) }
func (f *fakeAuth) LauncherToken() string            { return "" }
func (f *fakeAuth) HasTrustedView(*gin.Context) bool { return f.trustedView.Load() }
func (f *fakeAuth) IssueTicket() string              { return "" }
func (f *fakeAuth) ConsumeTicket(string) bool        { return false }

type recordedEvent struct {
	topic   string
	payload controlws.SafetyPayload
}

type fakeEvents struct {
	mu     sync.Mutex
	events []recordedEvent
	seq    uint64
}

func (f *fakeEvents) Publish(eventType string, payload any) uint64 {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.seq++
	if sp, ok := payload.(controlws.SafetyPayload); ok {
		f.events = append(f.events, recordedEvent{topic: eventType, payload: sp})
	}
	return f.seq
}

type safetyHarness struct {
	t          *testing.T
	svc        *Service
	rt         *fakeRuntime
	jobs       *fakeJobs
	prefs      *fakePrefs
	guest      *fakeGuest
	guestAPI   *fakeGuestAPI
	proxy      *fakeProxy
	browser    *fakeBrowser
	projects   *fakeProjects
	accounts   *fakeAccounts
	auth       *fakeAuth
	events     *fakeEvents
	router     *gin.Engine
	reg        *openapi.Registry
	profile    string
	configPath string
	envDir     string
	instDir    string
	origin     string
	session    string
}

func loadProbeAssets(t *testing.T) core.EmbeddedAssets {
	t.Helper()
	py, _ := os.ReadFile(filepath.Join("..", "safety_probe.py"))
	return core.EmbeddedAssets{
		SafetyProbePy: string(py),
	}
}

func newSafetyHarness(t *testing.T) *safetyHarness {
	t.Helper()
	profile := t.TempDir()
	envDir := filepath.Join(profile, "env")
	if err := os.MkdirAll(envDir, 0755); err != nil {
		t.Fatal(err)
	}
	instDir := filepath.Join(profile, "state", "lima", cage.InstanceName(profile, envDir))
	if err := os.MkdirAll(instDir, 0755); err != nil {
		t.Fatal(err)
	}
	configPath := filepath.Join(profile, "config.json")
	c := cage.DefaultConfig()
	c.ExitPolicy = cage.ExitPolicy{Mode: "dynamic", Scope: "any"}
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
	if err := core.WritePrivate(configPath, c); err != nil {
		t.Fatal(err)
	}

	origin := "http://localhost:17777"
	session := strings.Repeat("b", 64)
	ctx, cancel := context.WithCancel(context.Background())
	rt := &fakeRuntime{
		profile:    profile,
		configPath: configPath,
		origin:     origin,
		ctx:        ctx,
		cancel:     cancel,
		creds:      core.GuestCredentials{Token: "guest-token"},
	}
	rt.ready.Store(true)
	jobs := newFakeJobs(rt.OpLocker())
	prefs := &fakePrefs{prefs: core.Preferences{Keyboard: "mac"}}
	guest := &fakeGuest{profile: profile, envDir: envDir, instanceDir: instDir, workspace: envDir}
	guestAPI := &fakeGuestAPI{}
	proxy := &fakeProxy{}
	browser := &fakeBrowser{}
	projects := &fakeProjects{}
	accounts := &fakeAccounts{}
	auth := &fakeAuth{}
	auth.trustedView.Store(true)
	events := &fakeEvents{}

	svc := New(Deps{
		Runtime:  rt,
		Jobs:     jobs,
		Prefs:    prefs,
		Guest:    guest,
		GuestAPI: guestAPI,
		Proxy:    proxy,
		Browser:  browser,
		Projects: projects,
		Accounts: accounts,
		Auth:     auth,
		Events:   events,
		Assets:   loadProbeAssets(t),
	})
	t.Cleanup(func() {
		cancel()
		jobs.wait()
		_ = svc.Close()
	})

	engine := gin.New()
	engine.Use(
		core.HostCheck(origin),
		core.SecurityHeaders(origin),
		core.OriginCheck(origin),
		core.SessionAuth(core.SessionCookieName(origin), session),
	)
	reg := openapi.NewRegistry("LadyBox Safety Test", "1.0.0")
	svc.RegisterRoutes(reg)
	reg.Mount(engine)

	return &safetyHarness{
		t:          t,
		svc:        svc,
		rt:         rt,
		jobs:       jobs,
		prefs:      prefs,
		guest:      guest,
		guestAPI:   guestAPI,
		proxy:      proxy,
		browser:    browser,
		projects:   projects,
		accounts:   accounts,
		auth:       auth,
		events:     events,
		router:     engine,
		reg:        reg,
		profile:    profile,
		configPath: configPath,
		envDir:     envDir,
		instDir:    instDir,
		origin:     origin,
		session:    session,
	}
}

func (h *safetyHarness) startGate(t *testing.T) *cage.EgressGate {
	t.Helper()
	cfg, err := core.LoadConfig(h.configPath)
	if err != nil {
		t.Fatal(err)
	}
	if err := core.WritePrivate(filepath.Join(h.instDir, "cage-running.json"), map[string]int{"pid": os.Getpid()}); err != nil {
		t.Fatal(err)
	}
	gate, err := cage.NewEgressGate(cfg)
	if err != nil {
		t.Fatal(err)
	}
	stop, err := cage.StartGateControl(h.configPath, h.instDir, gate)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(stop)
	return gate
}

func (h *safetyHarness) request(method, path, origin, body string, auth bool) *httptest.ResponseRecorder {
	r := httptest.NewRequest(method, h.origin+path, strings.NewReader(body))
	if origin != "" {
		r.Header.Set("Origin", origin)
	}
	if body != "" {
		r.Header.Set("Content-Type", "application/json")
	}
	if auth {
		r.AddCookie(&http.Cookie{Name: core.SessionCookieName(h.origin), Value: h.session})
	}
	w := httptest.NewRecorder()
	h.router.ServeHTTP(w, r)
	return w
}

func TestSafetyRoutesControlWSPauseAndOpenAPIRegistry(t *testing.T) {
	h := newSafetyHarness(t)
	h.rt.vmRunning.Store(true)
	gate := h.startGate(t)
	if err := gate.BeginCheck(); err != nil {
		t.Fatal(err)
	}

	if w := h.request("GET", "/api/safety/report", h.origin, "", true); w.Code != http.StatusNotFound {
		t.Fatalf("expected 404 before any report, got %d", w.Code)
	}
	if w := h.request("POST", "/api/safety/close", h.origin, "{}", false); w.Code != http.StatusUnauthorized {
		t.Fatalf("expected 401 unauth, got %d", w.Code)
	}

	w := h.request("POST", "/api/safety/close", h.origin, "{}", true)
	if w.Code != http.StatusOK {
		t.Fatalf("pause failed: %d %s", w.Code, w.Body.String())
	}
	var pauseResp SafetyPauseResponse
	if err := json.Unmarshal(w.Body.Bytes(), &pauseResp); err != nil || !pauseResp.Paused {
		t.Fatalf("unexpected pause payload: %s (%v)", w.Body.String(), err)
	}
	if !h.svc.NetworkPaused() || gate.Status().Mode != cage.GateClosed {
		t.Fatal("gate did not close on pause")
	}

	h.events.mu.Lock()
	eventCount := len(h.events.events)
	var last recordedEvent
	if eventCount > 0 {
		last = h.events.events[eventCount-1]
	}
	h.events.mu.Unlock()
	if eventCount == 0 || last.topic != string(controlws.EventSafety) || last.payload.Gate == nil || last.payload.Gate.Mode != cage.GateClosed {
		t.Fatalf("expected Control WS safety event with closed gate, got %+v", last)
	}

	report := cage.SafetyReport{
		Policy:        cage.SafetyPolicyVersion,
		ID:            "rep-1",
		RunID:         gate.Status().RunID,
		CheckID:       "chk-1",
		Configuration: "cfg-fp",
		CreatedAt:     time.Now(),
		Checks: []cage.SafetyCheck{
			{ID: "egress_policy", Title: "出站", State: cage.CheckPassed, Critical: true, Evidence: "ok", CheckedAt: time.Now()},
		},
	}
	h.svc.publishReport(report)
	repW := h.request("GET", "/api/safety/report", h.origin, "", true)
	if repW.Code != http.StatusOK || !strings.Contains(repW.Body.String(), safetyExportScopeDescription) {
		t.Fatalf("unexpected report export: %d %s", repW.Code, repW.Body.String())
	}

	spec := h.reg.Spec()
	for _, wantPath := range []string{"/api/safety/check", "/api/safety/close", "/api/safety/report", "/api/environment/device-check"} {
		if _, ok := spec.Paths[wantPath]; !ok {
			t.Fatalf("missing OpenAPI path %s", wantPath)
		}
	}
}

func TestBrowserExitObservationRetriesTransientFailureAndChecksMismatch(t *testing.T) {
	h := newSafetyHarness(t)
	cfg := cage.DefaultConfig()
	attempts := 0
	h.guestAPI.handler = func(_ context.Context, _ string, _ string, _ []byte) ([]byte, error) {
		attempts++
		status := http.StatusServiceUnavailable
		ip := ""
		if attempts == 2 {
			status = http.StatusOK
			ip = "8.8.8.8"
		}
		return json.Marshal(browserObservation{
			Timezone:         cfg.Timezone,
			ExpectedTimezone: cfg.Timezone,
			Language:         cfg.BrowserLanguage,
			Platform:         "Linux x86_64",
			Network:          core.NetworkObservation{Status: status, IP: ip},
		})
	}
	obs, err := h.svc.browserExitObservation(context.Background(), cfg)
	if err != nil || attempts != 2 || obs.Network.IP != "8.8.8.8" {
		t.Fatalf("transient 503 browser exit probe did not retry once: attempts=%d obs=%+v err=%v", attempts, obs, err)
	}

	if mismatch := browserSettingsMismatch(browserObservation{
		Timezone:         "Asia/Shanghai",
		ExpectedTimezone: cfg.Timezone,
		Language:         "en-US",
		Platform:         "Linux x86_64",
	}, cfg); mismatch == "" {
		t.Fatal("mismatched browser timezone accepted")
	}
	if mismatch := browserSettingsMismatch(browserObservation{
		Timezone:         cfg.Timezone,
		ExpectedTimezone: cfg.Timezone,
		Language:         "ja",
		Platform:         "Linux x86_64",
	}, cage.Config{Timezone: cfg.Timezone, BrowserLanguage: "ja-JP"}); mismatch != "" {
		t.Fatalf("Chromium ja tag for ja-JP rejected: %s", mismatch)
	}
}

func TestRevokeNetworkNowTearsDownDedicatedAccountConnectionsAndBlocksDNS(t *testing.T) {
	h := newSafetyHarness(t)

	// Start a mock HTTP CONNECT proxy for both the primary gate and the dedicated account route.
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("listen proxy: %v", err)
	}
	t.Cleanup(func() { _ = ln.Close() })
	go func() {
		for {
			c, accErr := ln.Accept()
			if accErr != nil {
				return
			}
			go func(conn net.Conn) {
				defer conn.Close()
				br := bufio.NewReader(conn)
				req, reqErr := http.ReadRequest(br)
				if reqErr != nil || req.Method != http.MethodConnect {
					return
				}
				_, _ = io.WriteString(conn, "HTTP/1.1 200 Connection Established\r\n\r\n")
				_, _ = io.Copy(conn, br)
			}(c)
		}
	}()

	// Configure a managed proxy store matching config.json so StartGateControl accepts Grant/Close.
	p, err := managedproxy.Load(h.rt.profile)
	if err != nil {
		t.Fatal(err)
	}
	if err := p.Import("test", "", []byte(`proxies: [{name: us, type: socks5, server: 1.1.1.1, port: 1080}]`), "src1", 0, ""); err != nil {
		t.Fatal(err)
	}
	p.Selected = p.Sources[0].Nodes[0].ID
	p.Revision = "rev-test-1"
	if err := p.Save(h.rt.profile); err != nil {
		t.Fatal(err)
	}
	cfg := cage.DefaultConfig()
	cfg.ProxyURL = p.Endpoint()
	cfg.ProxyRevision = p.Revision
	if err := core.WritePrivate(h.rt.configPath, cfg); err != nil {
		t.Fatal(err)
	}

	gateCfg := cfg
	gateCfg.ProxyURL = "http://" + ln.Addr().String()
	gate, err := cage.NewEgressGate(gateCfg)
	if err != nil {
		t.Fatalf("NewEgressGate: %v", err)
	}
	defer gate.Close("test complete")

	instDir := h.guest.instanceDir
	if err := os.MkdirAll(instDir, 0o700); err != nil {
		t.Fatal(err)
	}
	stopControl, err := cage.StartGateControl(h.rt.configPath, instDir, gate)
	if err != nil {
		t.Fatalf("StartGateControl: %v", err)
	}
	defer stopControl()

	router := cage.NewAccountEgressRouter(gate, gateCfg.DNSURL)
	defer router.Close()

	ipDed := netip.MustParseAddr("192.168.105.101")
	if err := router.SetRoutes([]cage.AccountRouteSpec{{
		AccountID: "acct-dedicated-safety",
		GuestIP:   ipDed.String(),
		ProxyURL:  "http://" + ln.Addr().String(),
	}}); err != nil {
		t.Fatalf("SetRoutes: %v", err)
	}

	grantGate := func(tb testing.TB) {
		tb.Helper()
		if err := gate.BeginCheck(); err != nil {
			tb.Fatalf("BeginCheck: %v", err)
		}
		st := gate.Status()
		var checks []cage.SafetyCheck
		for _, id := range []string{"egress_policy", "proxy_transport", "dns_transport", "guest_settings", "browser_settings", "filesystem_boundary", "management_boundary", "fail_closed", "udp_policy", "ipv6_policy", "exit_consistency"} {
			checks = append(checks, cage.SafetyCheck{ID: id, Title: id, Critical: true, State: cage.CheckPassed, Evidence: "synthetic unit-test evidence", CheckedAt: st.CheckStartedAt})
		}
		report := cage.SafetyReport{
			ID:            "rpt-" + time.Now().Format("150405.000000000"),
			RunID:         st.RunID,
			CheckID:       st.CheckID,
			Policy:        st.Policy,
			Configuration: st.Configuration,
			CreatedAt:     st.CheckStartedAt,
			Checks:        checks,
		}
		if err := gate.Grant(report); err != nil {
			tb.Fatalf("Grant: %v", err)
		}
	}

	ctxDed := types.WithSourceIP(context.Background(), ipDed)
	pubDst := netip.MustParseAddrPort("1.1.1.1:443")

	for _, tc := range []struct {
		name  string
		pause bool
		msg   string
	}{
		{"PauseNetworkNow", true, "已手动暂停外网"},
		{"RevokeNetworkNow safety failure", false, "出口位于受限地区（CN），外网已关闭"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			grantGate(t)
			conn, err := router.DialContext(ctxDed, "tcp", "1.1.1.1:443")
			if err != nil {
				t.Fatalf("DialContext under GateOpen: %v", err)
			}
			_ = conn.SetDeadline(time.Now().Add(2 * time.Second))
			if _, err := io.WriteString(conn, "ping"); err != nil {
				t.Fatalf("write ping: %v", err)
			}
			buf := make([]byte, 4)
			if _, err := io.ReadFull(conn, buf); err != nil || string(buf) != "ping" {
				t.Fatalf("read echo: %q %v", buf, err)
			}
			_ = conn.SetDeadline(time.Time{})

			// Park a reader to prove proactive teardown without any new client write.
			readDone := make(chan error, 1)
			go func() {
				b := make([]byte, 16)
				_, rErr := conn.Read(b)
				readDone <- rErr
			}()
			time.Sleep(10 * time.Millisecond)

			if err := h.svc.RevokeNetworkNow(tc.msg, tc.pause); err != nil {
				t.Fatalf("RevokeNetworkNow: %v", err)
			}
			select {
			case rErr := <-readDone:
				if rErr == nil {
					t.Fatal("expected live dedicated conn Read to fail after RevokeNetworkNow")
				}
			case <-time.After(2 * time.Second):
				t.Fatal("live dedicated conn was not severed by RevokeNetworkNow")
			}
			_ = conn.Close()

			if router.Allows("tcp", pubDst) {
				t.Fatal("Allows still permitted traffic after RevokeNetworkNow")
			}
			if _, err := router.DialContext(ctxDed, "tcp", "1.1.1.1:443"); !errors.Is(err, cage.ErrGateClosed) {
				t.Fatalf("DialContext after RevokeNetworkNow = %v, want ErrGateClosed", err)
			}
			if _, err := router.ExchangeDNS(ctxDed, new(dns.Msg).SetQuestion("claude.ai.", dns.TypeA)); !errors.Is(err, cage.ErrGateClosed) {
				t.Fatalf("ExchangeDNS after RevokeNetworkNow = %v, want ErrGateClosed", err)
			}
		})
	}
}
