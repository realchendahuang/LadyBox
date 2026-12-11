package proxy

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/gin-gonic/gin"

	"github.com/sylvinus/agent-vm/internal/cage"
	"github.com/sylvinus/agent-vm/internal/managedproxy"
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
	vmRunning  atomic.Bool
	closing    atomic.Bool
	ready      atomic.Bool
	opMu       sync.Mutex
	safetyMu   sync.Mutex
	ctx        context.Context
	cancel     context.CancelFunc
}

func (f *fakeRuntime) Profile() string                         { return f.profile }
func (f *fakeRuntime) ConfigPath() string                      { return f.configPath }
func (f *fakeRuntime) Exe() string                             { return "" }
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
func (f *fakeRuntime) GuestCredentials() core.GuestCredentials { return core.GuestCredentials{} }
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
	cancel  context.CancelFunc
	opCtx   context.Context
	active  string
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
		err := core.ErrJobBusy
		f.mu.Unlock()
		return core.Job{}, err
	}
	if f.cancel != nil {
		f.cancel()
	}
	f.seq++
	id := "job-" + string(rune('0'+f.seq%10)) + time.Now().Format("150405.000")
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
		if f.state.ID != id {
			f.mu.Unlock()
			return
		}
		if ctx.Err() != nil {
			f.state.Running = false
			f.state.Canceled = true
			f.mu.Unlock()
			return
		}
		f.opCtx = ctx
		f.active = id
		f.mu.Unlock()

		err := run()

		f.mu.Lock()
		if f.active == id {
			f.active = ""
			f.opCtx = context.Background()
		}
		if f.state.ID == id {
			f.cancel = nil
			f.state.Running = false
			if errors.Is(err, context.Canceled) {
				f.state.Canceled = true
			} else if err != nil {
				f.state.Error = err.Error()
			}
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

func (f *fakeJobs) Busy() bool {
	return f.Snapshot().Running
}

func (f *fakeJobs) SetMessage(message string) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.state.Running {
		f.state.Message = message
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

func (f *fakeJobs) wait() { f.workers.Wait() }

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
func (f *fakePrefs) Workspace() string { return f.GetPreferences().Workspace }
func (f *fakePrefs) SetClientWorkspace(w string) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.prefs.Workspace = w
}
func (f *fakePrefs) SaveWorkspace(w string) error {
	f.SetClientWorkspace(w)
	return nil
}
func (f *fakePrefs) BrowserHomeURL() string          { return f.GetPreferences().EffectiveBrowserHomeURL() }
func (f *fakePrefs) SaveBrowserHomeURL(string) error { return nil }
func (f *fakePrefs) ClaudeTerminalCommand() string {
	return f.GetPreferences().EffectiveClaudeTerminalCommand()
}

type fakeGuest struct {
	profile string
	envDir  string
}

func (f *fakeGuest) Guest(context.Context, string) ([]byte, error)                { return nil, nil }
func (f *fakeGuest) GuestQuick(context.Context, string) ([]byte, error)           { return nil, nil }
func (f *fakeGuest) GuestControl(context.Context, string, string) ([]byte, error) { return nil, nil }
func (f *fakeGuest) GuestShared(context.Context, string) (core.GuestSessionReply, bool, error) {
	return core.GuestSessionReply{}, false, nil
}
func (f *fakeGuest) SSHCommand(ctx context.Context, args ...string) *exec.Cmd {
	return exec.CommandContext(ctx, "true", args...)
}
func (f *fakeGuest) SSHCommandWithForwarding(ctx context.Context, args ...string) *exec.Cmd {
	return exec.CommandContext(ctx, "true", args...)
}
func (f *fakeGuest) SSHTarget() string                      { return "" }
func (f *fakeGuest) LinuxTemplate(s string) (string, error) { return s, nil }
func (f *fakeGuest) LinuxPathHasPrefix(string, string) bool { return false }
func (f *fakeGuest) RunMaintenanceScript(context.Context, string, io.Writer, io.Writer) error {
	return nil
}
func (f *fakeGuest) InspectVMLayout() (bool, bool)      { return true, true }
func (f *fakeGuest) Credentials() core.GuestCredentials { return core.GuestCredentials{} }
func (f *fakeGuest) EnvironmentDir() string             { return f.envDir }
func (f *fakeGuest) InstanceDir() string                { return "" }
func (f *fakeGuest) Workspace() string                  { return "" }

type fakeEnv struct {
	stopCalls       int
	startCalls      int
	lastStartSyncTZ bool
	stopErr         error
	startErr        error
}

func (f *fakeEnv) StartEnvironment(syncTZ bool) error {
	f.startCalls++
	f.lastStartSyncTZ = syncTZ
	return f.startErr
}
func (f *fakeEnv) StopEnvironment() error              { f.stopCalls++; return f.stopErr }
func (f *fakeEnv) Attach() error                       { return nil }
func (f *fakeEnv) PrepareEnvironment() error           { return nil }
func (f *fakeEnv) Apply(core.SavedProfile, bool) error { return nil }
func (f *fakeEnv) GuestUpdateRequired() bool           { return false }

type fakeSafety struct {
	mu              sync.Mutex
	profile         string
	envDir          string
	paused          bool
	networkLost     bool
	pauseVersion    uint64
	monitorErr      string
	networkErr      string
	runCheckCalls   int
	clearCalls      int
	resumedVersions []uint64
	intentSaved     []bool
	publishedGates  []cage.GateStatus
}

func (f *fakeSafety) gateClient() (*cage.GateClient, error) {
	return cage.OpenGateClient(filepath.Join(f.profile, "state", "lima", cage.InstanceName(f.profile, f.envDir)))
}
func (f *fakeSafety) RunSafetyCheck() error {
	f.mu.Lock()
	f.runCheckCalls++
	f.mu.Unlock()
	return nil
}
func (f *fakeSafety) MonitorSafety()                   {}
func (f *fakeSafety) CancelMonitor()                   {}
func (f *fakeSafety) MonitorNetwork(context.Context)   {}
func (f *fakeSafety) MonitorNetworkTick()              {}
func (f *fakeSafety) CheckNetworkIfWanted() error      { return nil }
func (f *fakeSafety) CurrentExitIP() string            { return "" }
func (f *fakeSafety) LocationSnapshot() *core.Location { return nil }
func (f *fakeSafety) NetworkPaused() bool {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.paused
}
func (f *fakeSafety) ProxyNetworkLost() bool {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.networkLost
}
func (f *fakeSafety) PauseVersion() uint64 {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.pauseVersion
}
func (f *fakeSafety) CurrentNetworkError() string {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.networkErr != "" {
		return f.networkErr
	}
	return f.monitorErr
}
func (f *fakeSafety) ClearExitObservations() {
	f.mu.Lock()
	f.clearCalls++
	f.mu.Unlock()
}
func (f *fakeSafety) SetMonitorError(err string) {
	f.mu.Lock()
	f.monitorErr = err
	f.mu.Unlock()
}
func (f *fakeSafety) PauseNetworkNow(reason string) error {
	return f.RevokeNetworkNow(reason, true)
}
func (f *fakeSafety) RevokeNetworkNow(reason string, pause bool) error {
	client, err := f.gateClient()
	if err == nil {
		if _, closeErr := client.Close(context.Background(), reason); closeErr != nil {
			return closeErr
		}
	}
	f.mu.Lock()
	if pause {
		f.paused = true
		f.pauseVersion++
		f.intentSaved = append(f.intentSaved, true)
	}
	f.networkErr = reason
	f.mu.Unlock()
	return nil
}
func (f *fakeSafety) FinishLocationProbe(cage.Config, core.Location, error) error { return nil }
func (f *fakeSafety) GateClient() (*cage.GateClient, error)                       { return f.gateClient() }
func (f *fakeSafety) PublishGate(state cage.GateStatus) {
	f.mu.Lock()
	f.publishedGates = append(f.publishedGates, state)
	f.mu.Unlock()
}
func (f *fakeSafety) RecoverNetwork() {}
func (f *fakeSafety) SaveNetworkIntent(paused bool) error {
	f.mu.Lock()
	f.intentSaved = append(f.intentSaved, paused)
	f.mu.Unlock()
	return core.WritePrivate(filepath.Join(f.profile, "network-intent.json"), struct {
		Paused bool `json:"paused"`
	}{Paused: paused})
}
func (f *fakeSafety) ResumeNetworkIntentAt(generation uint64) error {
	f.mu.Lock()
	if f.pauseVersion != generation {
		f.mu.Unlock()
		return nil
	}
	f.paused = false
	f.resumedVersions = append(f.resumedVersions, generation)
	f.mu.Unlock()
	return core.WritePrivate(filepath.Join(f.profile, "network-intent.json"), struct {
		Paused bool `json:"paused"`
	}{Paused: false})
}
func (f *fakeSafety) RestoreNetworkIntent() error         { return nil }
func (f *fakeSafety) SafetySnapshot() core.SafetySnapshot { return core.SafetySnapshot{} }

type proxyHarness struct {
	t          *testing.T
	svc        *Service
	rt         *fakeRuntime
	jobs       *fakeJobs
	prefs      *fakePrefs
	guest      *fakeGuest
	env        *fakeEnv
	safety     *fakeSafety
	router     *gin.Engine
	reg        *openapi.Registry
	profile    string
	configPath string
	envDir     string
	origin     string
	session    string
}

func newProxyHarness(t *testing.T) *proxyHarness {
	t.Helper()
	profile := t.TempDir()
	envDir := filepath.Join(profile, "env")
	if err := os.MkdirAll(envDir, 0755); err != nil {
		t.Fatal(err)
	}
	configPath := filepath.Join(profile, "config.json")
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
	}
	rt.ready.Store(true)
	jobs := newFakeJobs(rt.OpLocker())
	prefs := &fakePrefs{prefs: core.Preferences{Keyboard: "mac"}}
	guest := &fakeGuest{profile: profile, envDir: envDir}
	env := &fakeEnv{}
	safety := &fakeSafety{profile: profile, envDir: envDir}
	svc := New(Deps{
		Runtime: rt,
		Jobs:    jobs,
		Prefs:   prefs,
		Guest:   guest,
		Env:     env,
		Safety:  safety,
		OnNetworkLost: func(lost bool) {
			safety.mu.Lock()
			safety.networkLost = lost
			safety.mu.Unlock()
		},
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
	reg := openapi.NewRegistry("LadyBox Proxy Test", "1.0.0")
	svc.RegisterRoutes(reg)
	reg.Mount(engine)

	return &proxyHarness{
		t:          t,
		svc:        svc,
		rt:         rt,
		jobs:       jobs,
		prefs:      prefs,
		guest:      guest,
		env:        env,
		safety:     safety,
		router:     engine,
		reg:        reg,
		profile:    profile,
		configPath: configPath,
		envDir:     envDir,
		origin:     origin,
		session:    session,
	}
}

func (h *proxyHarness) request(method, path, origin, body string, auth bool) *httptest.ResponseRecorder {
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

func TestFailedSubscriptionRefreshKeepsWorkingNodesAndSecretsPrivate(t *testing.T) {
	h := newProxyHarness(t)
	listener, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer listener.Close()
	go func() {
		for {
			conn, e := listener.Accept()
			if e != nil {
				return
			}
			_ = conn.Close()
		}
	}()
	cfg, err := core.LoadConfig(h.configPath)
	if err != nil {
		t.Fatal(err)
	}
	p, _ := managedproxy.Load(h.profile)
	p.Port = listener.Addr().(*net.TCPAddr).Port
	cfg.ProxyURL = p.Endpoint()
	if err = core.WritePrivate(h.configPath, cfg); err != nil {
		t.Fatal(err)
	}
	if err = p.Import("source", "https://example.com/sub?token=private-subscription", []byte(`proxies: [{name: qa, type: socks5, server: 127.0.0.1, port: 1080, password: private-node-password}]`), "source", 24, ""); err != nil {
		t.Fatal(err)
	}
	p.Selected = p.Sources[0].Nodes[0].ID
	if err = p.Save(h.profile); err != nil {
		t.Fatal(err)
	}
	before := p.Sources[0]
	if err = h.svc.changeProxy("refresh", ProxyInput{ID: "source"}, nil); err == nil {
		t.Fatal("broken subscription accepted")
	}
	after, err := managedproxy.Load(h.profile)
	if err != nil {
		t.Fatal(err)
	}
	if after.Sources[0].Nodes[0].ID != before.Nodes[0].ID || after.Selected != p.Selected || !after.Sources[0].Updated.Equal(before.Updated) || after.Sources[0].Error == "" {
		t.Fatal("failed refresh replaced last good data")
	}
	w := h.request("GET", "/api/proxy", h.origin, "", true)
	if w.Code != http.StatusOK {
		t.Fatal(w.Code, w.Body.String())
	}
	for _, secret := range []string{"private-subscription", "private-node-password", p.Auth} {
		if strings.Contains(w.Body.String(), secret) {
			t.Fatal("status leaked proxy credentials")
		}
	}
	if w = h.request("POST", "/api/proxy/stop", h.origin, `{}`, false); w.Code != http.StatusUnauthorized {
		t.Fatalf("proxy mutation accepted without authentication: %d", w.Code)
	}
}

func TestRemovedMigrationEntryAndAuthBoundaries(t *testing.T) {
	h := newProxyHarness(t)
	if w := h.request("POST", "/api/proxy/migrate", h.origin, `{}`, true); w.Code != http.StatusNotFound {
		t.Fatalf("removed migration entry accepted: %d", w.Code)
	}
	if w := h.request("POST", "/api/proxy/stop", "https://attacker.example", `{}`, true); w.Code != http.StatusForbidden {
		t.Fatalf("cross-origin mutation accepted: %d", w.Code)
	}
	if w := h.request("POST", "/api/proxy/delay", h.origin, `{}`, true); w.Code != http.StatusBadRequest {
		t.Fatalf("missing node_id accepted: %d", w.Code)
	}
	if w := h.request("GET", "/api/proxy/connections", h.origin, "", true); w.Code != http.StatusOK {
		t.Fatalf("connections status failed: %d", w.Code)
	}
	logsW := h.request("GET", "/api/proxy/logs", h.origin, "", true)
	if logsW.Code != http.StatusOK {
		t.Fatalf("logs status failed: %d", logsW.Code)
	}
	var logsResp LogsResponse
	if err := json.Unmarshal(logsW.Body.Bytes(), &logsResp); err != nil {
		t.Fatal(err)
	}
	spec := h.reg.Spec()
	for _, wantPath := range []string{"/api/proxy", "/api/proxy/delay", "/api/proxy/connections", "/api/proxy/logs", "/api/proxy/{action}"} {
		if _, ok := spec.Paths[wantPath]; !ok {
			t.Fatalf("missing OpenAPI path %s", wantPath)
		}
	}
}

func TestSyncDedicatedListenersMutexAndRollbackOnReloadFailure(t *testing.T) {
	h := newProxyHarness(t)
	profile := h.profile

	origRunning := proxyCoreRunning
	origReload := reloadProxyCoreListeners
	t.Cleanup(func() {
		proxyCoreRunning = origRunning
		reloadProxyCoreListeners = origReload
	})

	initial := managedproxy.Store{
		Version:  1,
		Selected: "node-us",
		Port:     17890,
		Auth:     managedproxy.Token(),
		Sources: []managedproxy.Source{{
			ID:   "src-1",
			Name: "initial-name",
			Nodes: []managedproxy.Node{
				{ID: "node-us", Name: "US-1", Type: "socks5", Config: map[string]any{"name": "US-1", "type": "socks5", "server": "1.1.1.1", "port": 1080}},
				{ID: "node-jp", Name: "JP-1", Type: "socks5", Config: map[string]any{"name": "JP-1", "type": "socks5", "server": "2.2.2.2", "port": 1080}},
			},
		}},
	}
	if err := initial.Save(profile); err != nil {
		t.Fatalf("save initial store: %v", err)
	}

	// 1. When Mihomo is running and ReloadListeners fails, sources.json MUST roll back cleanly.
	proxyCoreRunning = func(context.Context, string, managedproxy.Store) bool { return true }
	reloadProxyCoreListeners = func(context.Context, string, managedproxy.Store) error {
		return errors.New("simulated mihomo reload failure")
	}
	_, _, err := h.svc.SyncDedicatedListeners(context.Background(), []managedproxy.DedicatedListener{
		{ID: "acct-aaaaaaaaaaaaaaaaaaaaaaaa", Label: "A", NodeID: "node-jp"},
	})
	if err == nil {
		t.Fatal("expected SyncDedicatedListeners to fail when ReloadListeners fails")
	}
	afterRollback, err := managedproxy.Load(profile)
	if err != nil {
		t.Fatalf("load store after rollback: %v", err)
	}
	if len(afterRollback.Listeners) != 0 {
		t.Fatalf("expected sources.json listeners rolled back to empty, got %+v", afterRollback.Listeners)
	}

	// 2. When ReloadListeners succeeds, concurrent SyncDedicatedListeners + changeProxy("edit") share mutateMu with no lost updates.
	reloadProxyCoreListeners = func(context.Context, string, managedproxy.Store) error { return nil }
	var wg sync.WaitGroup
	errs := make(chan error, 2)
	wg.Add(2)
	go func() {
		defer wg.Done()
		_, _, syncErr := h.svc.SyncDedicatedListeners(context.Background(), []managedproxy.DedicatedListener{
			{ID: "acct-aaaaaaaaaaaaaaaaaaaaaaaa", Label: "A", NodeID: "node-jp"},
		})
		errs <- syncErr
	}()
	go func() {
		defer wg.Done()
		errs <- h.svc.changeProxy("edit", ProxyInput{ID: "src-1", Name: "renamed-sub", Interval: 6}, nil)
	}()
	wg.Wait()
	close(errs)
	for e := range errs {
		if e != nil {
			t.Fatalf("concurrent proxy mutation failed: %v", e)
		}
	}
	finalStore, err := managedproxy.Load(profile)
	if err != nil {
		t.Fatalf("load final store: %v", err)
	}
	if len(finalStore.Sources) != 1 || finalStore.Sources[0].Name != "renamed-sub" {
		t.Fatalf("edit mutation lost during concurrent SyncDedicatedListeners: %+v", finalStore.Sources)
	}
	if len(finalStore.Listeners) != 1 || finalStore.Listeners[0].ID != "acct-aaaaaaaaaaaaaaaaaaaaaaaa" {
		t.Fatalf("dedicated listener lost during concurrent edit: %+v", finalStore.Listeners)
	}
}
