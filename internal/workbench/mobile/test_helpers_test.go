package mobile

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/google/uuid"
	"github.com/sylvinus/agent-vm/internal/cage"
	"github.com/sylvinus/agent-vm/internal/paths"
	"github.com/sylvinus/agent-vm/internal/workbench/core"
	"github.com/sylvinus/agent-vm/internal/workbench/openapi"
)

func init() {
	gin.SetMode(gin.TestMode)
}

func loadEmbeddedAssetsForTest(t testing.TB) core.EmbeddedAssets {
	t.Helper()
	read := func(name string) string {
		b, err := os.ReadFile(filepath.Join("..", name))
		if err != nil {
			t.Fatalf("read asset %s: %v", name, err)
		}
		return string(b)
	}
	return core.EmbeddedAssets{
		CLIChannelPy:          read("cli_channel.py"),
		CLIChannelResumeMD:    read("cli_channel.resume.md"),
		ClaudeAccountResumeMD: read("claude_account_resume.md"),
		MobileCLISupervisorPy: read("mobile_cli_supervisor.py"),
		MobileCLIIdentityPy:   read("mobile_cli_identity.py"),
	}
}

type testHarness struct {
	t         *testing.T
	profile   string
	instDir   string
	cfgPath   string
	svc       *Service
	registry  *openapi.Registry
	runtime   *fakeRuntime
	prefs     *fakePrefs
	guest     *fakeGuest
	jobs      *fakeJobs
	display   *fakeDisplay
	safety    *fakeSafety
	browser   *fakeBrowser
	projects  *fakeProjects
	terminals *fakeTerminals
	accounts  *fakeAccounts
	auth      *fakeAuth
	remote    *fakeRemote
	events    *fakeEvents
}

func testServer(t *testing.T) *testHarness {
	t.Helper()
	profile := t.TempDir()
	instDir := filepath.Join(profile, "instance")
	if err := os.MkdirAll(instDir, 0700); err != nil {
		t.Fatal(err)
	}
	cfgPath := filepath.Join(profile, "cage.yaml")
	cfg := core.DefaultConfig()
	if data, err := json.Marshal(cfg); err == nil {
		_ = os.WriteFile(cfgPath, data, 0600)
	}
	lifeCtx, lifeCancel := context.WithCancel(context.Background())

	h := &testHarness{
		t:       t,
		profile: profile,
		instDir: instDir,
		cfgPath: cfgPath,
	}
	h.runtime = &fakeRuntime{
		h:          h,
		origin:     "http://127.0.0.1:18080",
		lifeCtx:    lifeCtx,
		lifeCancel: lifeCancel,
	}
	h.prefs = &fakePrefs{
		profile: profile,
		prefs:   core.Preferences{ClaudeTerminalCommand: "claude", Keyboard: "native"},
	}
	h.guest = &fakeGuest{h: h}
	h.jobs = &fakeJobs{}
	h.display = &fakeDisplay{}
	h.safety = &fakeSafety{h: h}
	h.browser = &fakeBrowser{h: h}
	h.projects = &fakeProjects{h: h}
	h.terminals = &fakeTerminals{h: h, sessions: map[string]*testTerminalSession{}}
	h.accounts = &fakeAccounts{h: h}
	h.auth = &fakeAuth{
		h:       h,
		session: core.RandomToken(),
		token:   core.RandomToken(),
		tickets: map[string]bool{},
	}
	h.remote = &fakeRemote{}
	h.events = &fakeEvents{}

	h.svc = New(Deps{
		Runtime:      h.runtime,
		Prefs:        h.prefs,
		Guest:        h.guest,
		Jobs:         h.jobs,
		DisplayViews: h.display,
		Safety:       h.safety,
		Browser:      h.browser,
		Projects:     h.projects,
		Terminals:    h.terminals,
		Accounts:     h.accounts,
		Auth:         h.auth,
		Events:       h.events,
		Assets:       loadEmbeddedAssetsForTest(t),
	})
	h.registry = openapi.NewRegistry("LadyBox Workbench Test API", "0.0.0-test")
	h.svc.RegisterRoutes(h.registry)

	// Minimal cross-domain test endpoints needed by existing mobile & session metadata specs.
	h.registry.POST("/api/session", openapi.Operation{OperationID: "testCreateSession", Request: struct {
		Token string `json:"token"`
	}{}, Response: OKResponse{}}, func(c *gin.Context) {
		var v struct {
			Token string `json:"token"`
		}
		if !core.ReadJSON(c, &v) {
			return
		}
		if !h.auth.ConsumeTicket(v.Token) {
			core.AbortError(c, http.StatusUnauthorized, "invalid ticket")
			return
		}
		http.SetCookie(c.Writer, &http.Cookie{
			Name:     h.auth.CookieName(),
			Value:    h.auth.session,
			Path:     "/",
			HttpOnly: true,
			SameSite: http.SameSiteStrictMode,
			MaxAge:   86400 * 30,
		})
		c.JSON(http.StatusOK, OKResponse{OK: true})
	})
	h.registry.GET("/api/terminals", openapi.Operation{OperationID: "testListTerminals", Response: []map[string]any{}}, func(c *gin.Context) {
		c.JSON(http.StatusOK, h.svc.TerminalSummaries())
	})
	h.registry.DELETE("/api/terminals/{id}", openapi.Operation{OperationID: "testDeleteTerminal", Response: OKResponse{}}, func(c *gin.Context) {
		id := c.Param("id")
		term := h.terminals.GetTerminal(id)
		if term == nil {
			c.AbortWithStatus(http.StatusNotFound)
			return
		}
		sharedID, _ := term.Summary()["cli_session_id"].(string)
		h.terminals.Remove(id)
		if sharedID != "" {
			if err := h.svc.SetSessionArchived(sharedID, true, nil); err != nil && !errors.Is(err, os.ErrNotExist) {
				core.RequestError(c, h.svc.logger, err)
				return
			}
		}
		c.JSON(http.StatusOK, OKResponse{OK: true})
	})
	h.registry.POST("/api/terminals", openapi.Operation{OperationID: "testCreateTerminal", Request: core.TerminalRequest{}, Response: map[string]any{}}, func(c *gin.Context) {
		var req core.TerminalRequest
		if !core.ReadJSON(c, &req) {
			return
		}
		req.RequestContext = c.Request.Context()
		term, err := h.terminals.CreateTerminal(req)
		if err != nil {
			core.AbortError(c, http.StatusConflict, err.Error())
			return
		}
		c.JSON(http.StatusOK, term.Summary())
	})
	h.registry.GET("/api/settings", openapi.Operation{OperationID: "testGetSettings", Response: map[string]any{}}, func(c *gin.Context) {
		c.JSON(http.StatusOK, map[string]any{})
	})

	t.Cleanup(func() {
		lifeCancel()
		_ = h.svc.Close()
	})
	return h
}

func (h *testHarness) handler() http.Handler {
	engine := gin.New()
	engine.Use(func(c *gin.Context) {
		core.OriginCheck(h.runtime.Origin())(c)
	})
	engine.Use(func(c *gin.Context) {
		core.SessionAuth(h.auth.CookieName(), h.auth.session)(c)
	})
	engine.Use(func(c *gin.Context) {
		guard := core.PlatformGuard(core.PlatformGuardConfig{
			DesktopEntry:   h.runtime.IsDesktopEntry(),
			HandleRemote:   func(gc *gin.Context) bool { return h.remote.RouteRemote(gc) },
			BeginActivity:  h.runtime.BeginActivity,
			HasTrustedView: h.auth.HasTrustedView,
		})
		guard(c)
	})
	h.registry.Mount(engine)
	return engine
}

func (h *testHarness) beginClose() {
	h.runtime.mu.Lock()
	h.runtime.closing = true
	h.runtime.mu.Unlock()
	h.runtime.lifeCancel()
}

func request(h *testHarness, method, path, origin, body string, authed bool) *httptest.ResponseRecorder {
	r := httptest.NewRequest(method, h.runtime.Origin()+path, strings.NewReader(body))
	if origin != "" {
		r.Header.Set("Origin", origin)
	}
	if body != "" {
		r.Header.Set("Content-Type", "application/json")
	}
	if authed {
		r.AddCookie(&http.Cookie{Name: h.auth.CookieName(), Value: h.auth.session})
	}
	w := httptest.NewRecorder()
	h.handler().ServeHTTP(w, r)
	return w
}

func grantTestGate(t *testing.T, gate *cage.EgressGate) {
	t.Helper()
	state := gate.Status()
	report := cage.SafetyReport{
		Policy:        cage.SafetyPolicyVersion,
		ID:            "test-gate",
		RunID:         state.RunID,
		CheckID:       state.CheckID,
		Configuration: state.Configuration,
		CreatedAt:     time.Now(),
	}
	for _, check := range []string{"egress_policy", "proxy_transport", "dns_transport", "guest_settings", "browser_settings", "filesystem_boundary", "management_boundary", "fail_closed", "udp_policy", "ipv6_policy", "exit_consistency"} {
		report.Checks = append(report.Checks, cage.SafetyCheck{
			ID:        check,
			Title:     check,
			Critical:  true,
			State:     cage.CheckPassed,
			Evidence:  "isolated fixture",
			CheckedAt: report.CreatedAt,
		})
	}
	if err := gate.Grant(report); err != nil {
		t.Fatal(err)
	}
}

func grantedToolUpdateServer(t *testing.T) (*testHarness, *cage.EgressGate) {
	t.Helper()
	h := testServer(t)
	cfg, err := core.LoadConfig(h.cfgPath)
	if err != nil {
		t.Fatal(err)
	}
	gate, err := cage.NewEgressGate(cfg)
	if err != nil {
		t.Fatal(err)
	}
	stop, err := cage.StartGateControl(h.cfgPath, h.instDir, gate)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(stop)
	if err := gate.BeginCheck(); err != nil {
		t.Fatal(err)
	}
	grantTestGate(t, gate)
	h.runtime.SetReady(true)
	return h, gate
}

type fakeRuntime struct {
	h          *testHarness
	mu         sync.Mutex
	origin     string
	ready      bool
	closing    bool
	desktop    bool
	updateReq  bool
	op         tryMutex
	safetyMu   sync.Mutex
	lifeCtx    context.Context
	lifeCancel context.CancelFunc
	activities sync.WaitGroup
}

type tryMutex struct {
	mu sync.Mutex
}

func (m *tryMutex) Lock()         { m.mu.Lock() }
func (m *tryMutex) Unlock()       { m.mu.Unlock() }
func (m *tryMutex) TryLock() bool { return m.mu.TryLock() }

func (r *fakeRuntime) Profile() string               { return r.h.profile }
func (r *fakeRuntime) ConfigPath() string            { return r.h.cfgPath }
func (r *fakeRuntime) Exe() string                   { return os.Args[0] }
func (r *fakeRuntime) InstanceID() string            { return "test-instance" }
func (r *fakeRuntime) Origin() string                { r.mu.Lock(); defer r.mu.Unlock(); return r.origin }
func (r *fakeRuntime) SetOrigin(origin string)       { r.mu.Lock(); r.origin = origin; r.mu.Unlock() }
func (r *fakeRuntime) IsReady() bool                 { r.mu.Lock(); defer r.mu.Unlock(); return r.ready }
func (r *fakeRuntime) SetReady(v bool)               { r.mu.Lock(); r.ready = v; r.mu.Unlock() }
func (r *fakeRuntime) IsClosing() bool               { r.mu.Lock(); defer r.mu.Unlock(); return r.closing }
func (r *fakeRuntime) SetClosing(v bool)             { r.mu.Lock(); r.closing = v; r.mu.Unlock() }
func (r *fakeRuntime) IsVMRunning() bool             { return r.IsReady() && !r.IsClosing() }
func (r *fakeRuntime) IsDesktopEntry() bool          { r.mu.Lock(); defer r.mu.Unlock(); return r.desktop }
func (r *fakeRuntime) LocalVMStorage() bool          { return true }
func (r *fakeRuntime) StorageRecoveryRequired() bool { return false }
func (r *fakeRuntime) IsGuestUpdateRequired() bool {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.updateReq
}
func (r *fakeRuntime) GuestCredentials() core.GuestCredentials {
	return core.GuestCredentials{Token: "guest-token", DisplayScale: 1}
}
func (r *fakeRuntime) ToolsNetworkAllowed() bool        { return true }
func (r *fakeRuntime) DesktopKey() ([]byte, error)      { return nil, nil }
func (r *fakeRuntime) OpLocker() core.TryLocker         { return &r.op }
func (r *fakeRuntime) OpTryLock() bool                  { return r.op.TryLock() }
func (r *fakeRuntime) OpUnlock()                        { r.op.Unlock() }
func (r *fakeRuntime) SafetyLocker() sync.Locker        { return &r.safetyMu }
func (r *fakeRuntime) LifetimeContext() context.Context { return r.lifeCtx }
func (r *fakeRuntime) ControlContext() (context.Context, context.CancelFunc) {
	return context.WithCancel(r.lifeCtx)
}
func (r *fakeRuntime) BeginActivity(parent context.Context) (context.Context, func(), error) {
	r.mu.Lock()
	closing := r.closing
	r.mu.Unlock()
	if closing || r.lifeCtx.Err() != nil {
		return nil, nil, core.ErrJobsClosed
	}
	ctx, cancel := context.WithCancel(parent)
	stop := context.AfterFunc(r.lifeCtx, cancel)
	r.activities.Add(1)
	var once sync.Once
	return ctx, func() {
		once.Do(func() {
			stop()
			cancel()
			r.activities.Done()
		})
	}, nil
}
func (r *fakeRuntime) NetworkMonitorDone() <-chan struct{} {
	ch := make(chan struct{})
	close(ch)
	return ch
}
func (r *fakeRuntime) IncProjectOperationWaiters()               {}
func (r *fakeRuntime) DecProjectOperationWaiters()               {}
func (r *fakeRuntime) LockProjectOperation(context.Context) bool { return true }
func (r *fakeRuntime) Shutdown()                                 { r.h.beginClose() }

type fakePrefs struct {
	mu      sync.Mutex
	profile string
	prefs   core.Preferences
}

func (p *fakePrefs) GetPreferences() core.Preferences {
	p.mu.Lock()
	defer p.mu.Unlock()
	return p.prefs
}
func (p *fakePrefs) Workspace() string {
	p.mu.Lock()
	ws := p.prefs.Workspace
	p.mu.Unlock()
	if ws != "" {
		return ws
	}
	return filepath.Join(p.profile, "workspace")
}
func (p *fakePrefs) SetClientWorkspace(ws string)  { p.mu.Lock(); p.prefs.Workspace = ws; p.mu.Unlock() }
func (p *fakePrefs) SaveWorkspace(ws string) error { p.SetClientWorkspace(ws); return nil }
func (p *fakePrefs) BrowserHomeURL() string {
	p.mu.Lock()
	defer p.mu.Unlock()
	return p.prefs.BrowserHomeURL
}
func (p *fakePrefs) SaveBrowserHomeURL(u string) error {
	p.mu.Lock()
	p.prefs.BrowserHomeURL = u
	p.mu.Unlock()
	return nil
}
func (p *fakePrefs) ClaudeTerminalCommand() string {
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.prefs.ClaudeTerminalCommand == "" {
		return "claude"
	}
	return p.prefs.ClaudeTerminalCommand
}

type fakeGuest struct {
	h *testHarness
}

func (g *fakeGuest) Guest(context.Context, string) ([]byte, error)      { return nil, nil }
func (g *fakeGuest) GuestQuick(context.Context, string) ([]byte, error) { return nil, nil }
func (g *fakeGuest) GuestControl(context.Context, string, string) ([]byte, error) {
	return nil, nil
}
func (g *fakeGuest) GuestShared(context.Context, string) (core.GuestSessionReply, bool, error) {
	return core.GuestSessionReply{}, false, nil
}
func (g *fakeGuest) SSHCommand(ctx context.Context, args ...string) *exec.Cmd {
	cfg := filepath.Join(g.h.instDir, "ssh.config")
	all := append([]string{"-F", cfg}, args...)
	return exec.CommandContext(ctx, "ssh", all...)
}
func (g *fakeGuest) SSHCommandWithForwarding(ctx context.Context, args ...string) *exec.Cmd {
	return g.SSHCommand(ctx, args...)
}
func (g *fakeGuest) SSHTarget() string                        { return "cage-guest" }
func (g *fakeGuest) LinuxTemplate(s string) (string, error)   { return s, nil }
func (g *fakeGuest) LinuxPathHasPrefix(p, prefix string) bool { return strings.HasPrefix(p, prefix) }
func (g *fakeGuest) RunMaintenanceScript(context.Context, string, io.Writer, io.Writer) error {
	return nil
}
func (g *fakeGuest) InspectVMLayout() (bool, bool)      { return true, true }
func (g *fakeGuest) Credentials() core.GuestCredentials { return g.h.runtime.GuestCredentials() }
func (g *fakeGuest) EnvironmentDir() string {
	b, err := os.ReadFile(filepath.Join(g.h.profile, "environment.json"))
	if err != nil {
		return ""
	}
	var env struct {
		Directory string `json:"directory"`
	}
	_ = json.Unmarshal(b, &env)
	return env.Directory
}
func (g *fakeGuest) InstanceDir() string { return g.h.instDir }
func (g *fakeGuest) Workspace() string   { return g.h.prefs.Workspace() }

type fakeJobs struct {
	mu  sync.Mutex
	job core.Job
}

func (j *fakeJobs) Launch(_ *gin.Context, kind string, run func() error) {
	_, _ = j.SubmitJob(kind, run)
}
func (j *fakeJobs) SubmitJob(kind string, run func() error) (core.Job, error) {
	j.mu.Lock()
	job := core.Job{ID: uuid.NewString(), Kind: kind, Running: true}
	j.job = job
	j.mu.Unlock()
	if run != nil {
		err := run()
		j.mu.Lock()
		j.job.Running = false
		if err != nil {
			j.job.Error = err.Error()
		}
		job = j.job
		j.mu.Unlock()
	}
	return job, nil
}
func (j *fakeJobs) Snapshot() core.Job                { j.mu.Lock(); defer j.mu.Unlock(); return j.job }
func (j *fakeJobs) SetJob(job core.Job)               { j.mu.Lock(); j.job = job; j.mu.Unlock() }
func (j *fakeJobs) Busy() bool                        { j.mu.Lock(); defer j.mu.Unlock(); return j.job.Running }
func (j *fakeJobs) SetMessage(string)                 {}
func (j *fakeJobs) OperationContext() context.Context { return context.Background() }
func (j *fakeJobs) ExecutionWriter() io.Writer        { return io.Discard }

type fakeDisplay struct{}

func (d *fakeDisplay) AcquireBrowserView() (func(), error)                  { return func() {}, nil }
func (d *fakeDisplay) ResetBrowserViews()                                   {}
func (d *fakeDisplay) BackgroundBrowserViews()                              {}
func (d *fakeDisplay) StreamVNC(*gin.Context, io.Reader, io.Writer, func()) {}

type fakeSafety struct {
	mu           sync.Mutex
	networkPause bool
	proxyLost    bool
	h            *testHarness
	instDir      string
}

func (s *fakeSafety) GateClient() (*cage.GateClient, error) {
	d := s.instDir
	if d == "" && s.h != nil {
		d = s.h.instDir
	}
	return cage.OpenGateClient(d)
}
func (s *fakeSafety) RunSafetyCheck() error                                       { return nil }
func (s *fakeSafety) MonitorSafety()                                              {}
func (s *fakeSafety) CancelMonitor()                                              {}
func (s *fakeSafety) MonitorNetwork(context.Context)                              {}
func (s *fakeSafety) MonitorNetworkTick()                                         {}
func (s *fakeSafety) CheckNetworkIfWanted() error                                 { return nil }
func (s *fakeSafety) CurrentExitIP() string                                       { return "" }
func (s *fakeSafety) LocationSnapshot() *core.Location                            { return nil }
func (s *fakeSafety) NetworkPaused() bool                                         { s.mu.Lock(); defer s.mu.Unlock(); return s.networkPause }
func (s *fakeSafety) ProxyNetworkLost() bool                                      { s.mu.Lock(); defer s.mu.Unlock(); return s.proxyLost }
func (s *fakeSafety) PauseVersion() uint64                                        { return 0 }
func (s *fakeSafety) CurrentNetworkError() string                                 { return "" }
func (s *fakeSafety) ClearExitObservations()                                      {}
func (s *fakeSafety) SetMonitorError(string)                                      {}
func (s *fakeSafety) PauseNetworkNow(string) error                                { return nil }
func (s *fakeSafety) RevokeNetworkNow(string, bool) error                         { return nil }
func (s *fakeSafety) FinishLocationProbe(cage.Config, core.Location, error) error { return nil }
func (s *fakeSafety) PublishGate(cage.GateStatus)                                 {}
func (s *fakeSafety) RecoverNetwork()                                             {}
func (s *fakeSafety) SaveNetworkIntent(bool) error                                { return nil }
func (s *fakeSafety) ResumeNetworkIntentAt(uint64) error                          { return nil }
func (s *fakeSafety) RestoreNetworkIntent() error                                 { return nil }
func (s *fakeSafety) SafetySnapshot() core.SafetySnapshot                         { return core.SafetySnapshot{} }

type fakeBrowser struct {
	h         *testHarness
	mu        sync.Mutex
	transport http.RoundTripper
}

func (b *fakeBrowser) SetTransport(rt http.RoundTripper) {
	b.mu.Lock()
	b.transport = rt
	b.mu.Unlock()
}

func (b *fakeBrowser) Audit(context.Context) ([]byte, error) { return nil, nil }
func (b *fakeBrowser) BrowserAction(context.Context, string, any) ([]byte, error) { return nil, nil }
func (b *fakeBrowser) SetBrowserHome(context.Context, string) error               { return nil }
func (b *fakeBrowser) Close()                                                     {}
func (b *fakeBrowser) BrowserStateForHost(body []byte) ([]byte, error) {
	return body, nil
}

type fakeHTTPStatusErr struct {
	status int
	msg    string
}

func (e fakeHTTPStatusErr) Error() string   { return e.msg }
func (e fakeHTTPStatusErr) HTTPStatus() int { return e.status }

type fakeProjects struct {
	h *testHarness
}

func (p *fakeProjects) sharedList() []string {
	var saved []string
	data, err := os.ReadFile(filepath.Join(p.h.profile, "shared-projects.json"))
	if err == nil {
		_ = json.Unmarshal(data, &saved)
	}
	return saved
}

func (p *fakeProjects) rememberSharedProject(path string) error {
	cleaned := filepath.Clean(path)
	list := p.sharedList()
	if slices.Contains(list, cleaned) {
		return nil
	}
	list = append(list, cleaned)
	return core.WritePrivate(filepath.Join(p.h.profile, "shared-projects.json"), list)
}

func (p *fakeProjects) ProjectPaths() ([]string, error) {
	seen := map[string]bool{}
	var out []string
	add := func(dir string) {
		if dir == "" {
			return
		}
		if real, err := paths.Real(dir); err == nil {
			dir = real
		}
		if !seen[dir] {
			seen[dir] = true
			out = append(out, dir)
		}
	}
	if env := p.h.guest.EnvironmentDir(); env != "" {
		add(env)
	}
	if ws := p.h.prefs.GetPreferences().Workspace; ws != "" {
		add(ws)
	}
	for _, s := range p.sharedList() {
		add(s)
	}
	return out, nil
}

func (p *fakeProjects) ProjectWorkspace(raw string) (string, error) {
	cleaned := paths.Host(raw)
	all, err := p.ProjectPaths()
	if err != nil {
		return "", err
	}
	for _, allowed := range all {
		if paths.Equal(cleaned, allowed) {
			return allowed, nil
		}
	}
	return "", errors.New("项目未授权或已不可用")
}

func (p *fakeProjects) ProjectGroups() ([]core.ProjectGroup, error) {
	all, err := p.ProjectPaths()
	if err != nil {
		return nil, err
	}
	out := make([]core.ProjectGroup, 0, len(all))
	for _, d := range all {
		out = append(out, core.ProjectGroup{Workspace: d, Name: filepath.Base(d), Folders: []string{d}})
	}
	return out, nil
}
func (p *fakeProjects) ProjectFolders(ws string) ([]string, error)            { return []string{ws}, nil }
func (p *fakeProjects) ProjectAdditionalDirectories(string) ([]string, error) { return nil, nil }
func (p *fakeProjects) ProjectErrors() []core.ProjectShareError               { return nil }
func (p *fakeProjects) ProjectShareCount() int                                { return 0 }
func (p *fakeProjects) ProjectMountModes() map[string]string                  { return nil }
func (p *fakeProjects) VirtioFSUpgradeAvailable() bool                        { return false }
func (p *fakeProjects) CLIWorkspace(raw string) string                        { return core.GuestPath(raw) }
func (p *fakeProjects) ConnectProject(ws string, _ bool) (string, error) {
	return p.ProjectWorkspace(ws)
}
func (p *fakeProjects) EnsureProjectShare(string) error         { return nil }
func (p *fakeProjects) RestoreProjectShares()                   {}
func (p *fakeProjects) CloseProjectShares()                     {}
func (p *fakeProjects) RequireCurrentLinuxTransferMount() error { return nil }

type testTerminalSession struct {
	mu                sync.Mutex
	id                string
	title             string
	workspace         string
	kind              string
	sharedID          string
	connectionID      string
	conversationEnded bool
	closed            bool
	done              chan struct{}
	cliStartupDone    chan struct{}
	history           []byte
	enqueueFn         func(context.Context, string) error
	ptyKillFn         func()
}

func (t *testTerminalSession) ID() string { return t.id }
func (t *testTerminalSession) Summary() map[string]any {
	t.mu.Lock()
	defer t.mu.Unlock()
	closed := t.closed
	select {
	case <-t.done:
		closed = true
	default:
	}
	return map[string]any{
		"id":             t.id,
		"title":          t.title,
		"closed":         closed,
		"workspace":      t.workspace,
		"kind":           t.kind,
		"cli_session_id": t.sharedID,
	}
}
func (t *testTerminalSession) OwnsConversation() bool {
	t.mu.Lock()
	defer t.mu.Unlock()
	return !t.closed && !t.conversationEnded
}
func (t *testTerminalSession) Done() <-chan struct{} { return t.done }
func (t *testTerminalSession) History() []byte {
	t.mu.Lock()
	defer t.mu.Unlock()
	return append([]byte(nil), t.history...)
}
func (t *testTerminalSession) EnqueueInput(ctx context.Context, input string) error {
	t.mu.Lock()
	fn := t.enqueueFn
	t.mu.Unlock()
	if fn != nil {
		return fn(ctx, input)
	}
	return nil
}
func (t *testTerminalSession) StartCLIStartup() {
	t.mu.Lock()
	if t.cliStartupDone == nil {
		t.cliStartupDone = make(chan struct{})
	}
	t.mu.Unlock()
}
func (t *testTerminalSession) FinishCLIStartup() {
	t.mu.Lock()
	if t.cliStartupDone != nil {
		select {
		case <-t.cliStartupDone:
		default:
			close(t.cliStartupDone)
		}
	}
	t.mu.Unlock()
}
func (t *testTerminalSession) SetConversation(sharedID, connID string) {
	t.mu.Lock()
	t.sharedID = sharedID
	t.connectionID = connID
	t.conversationEnded = false
	t.mu.Unlock()
}
func (t *testTerminalSession) SetConversationEnded() {
	t.mu.Lock()
	t.conversationEnded = true
	t.mu.Unlock()
}
func (t *testTerminalSession) close() {
	t.mu.Lock()
	if t.closed {
		t.mu.Unlock()
		return
	}
	t.closed = true
	kill := t.ptyKillFn
	select {
	case <-t.done:
	default:
		close(t.done)
	}
	t.mu.Unlock()
	if kill != nil {
		kill()
	}
}

type fakeTerminals struct {
	h          *testHarness
	mu         sync.Mutex
	sessions   map[string]*testTerminalSession
	createHook func(core.TerminalRequest) (core.TerminalHandle, error)
}

func (ft *fakeTerminals) HasLiveTerminals() bool {
	ft.mu.Lock()
	defer ft.mu.Unlock()
	for _, s := range ft.sessions {
		if !s.closed {
			return true
		}
	}
	return false
}
func (ft *fakeTerminals) TerminalSnapshots() []map[string]any {
	ft.mu.Lock()
	list := make([]map[string]any, 0, len(ft.sessions))
	for _, s := range ft.sessions {
		list = append(list, s.Summary())
	}
	ft.mu.Unlock()
	return list
}
func (ft *fakeTerminals) CanStart() error             { return nil }
func (ft *fakeTerminals) IsTerminalReady(string) bool { return ft.h.runtime.IsReady() }
func (ft *fakeTerminals) GetTerminal(id string) core.TerminalHandle {
	ft.mu.Lock()
	defer ft.mu.Unlock()
	s := ft.sessions[id]
	if s == nil {
		return nil
	}
	return s
}
func (ft *fakeTerminals) TerminalForConversation(connID string) core.TerminalHandle {
	ft.mu.Lock()
	defer ft.mu.Unlock()
	for _, s := range ft.sessions {
		s.mu.Lock()
		match := s.connectionID == connID && !s.closed
		s.mu.Unlock()
		if match {
			return s
		}
	}
	return nil
}
func (ft *fakeTerminals) ExistingClaudeLogin(string, bool) (core.TerminalHandle, error) {
	return nil, nil
}
func (ft *fakeTerminals) CreateTerminal(input core.TerminalRequest) (core.TerminalHandle, error) {
	if ft.createHook != nil {
		return ft.createHook(input)
	}
	return nil, errors.New("no terminal launcher configured")
}
func (ft *fakeTerminals) CreateTerminalLocked(input core.TerminalRequest) (core.TerminalHandle, error) {
	return ft.CreateTerminal(input)
}
func (ft *fakeTerminals) StartSessionWithPTY(*exec.Cmd, string, string, core.ClaudeSelection, func(), func() (core.TerminalPTY, error)) (core.TerminalHandle, error) {
	return nil, errors.New("PTY launch not implemented in fakeTerminals")
}
func (ft *fakeTerminals) ReadClaudeGuestSnapshot(context.Context, string) (core.ClaudeGuestSnapshot, error) {
	return core.ClaudeGuestSnapshot{}, nil
}
func (ft *fakeTerminals) ReadClaudeGuestUsage(context.Context, string, string) (core.ClaudeGuestSnapshot, error) {
	return core.ClaudeGuestSnapshot{}, nil
}
func (ft *fakeTerminals) RestorePersistedTerminals(context.Context) {}
func (ft *fakeTerminals) Remove(id string) {
	ft.mu.Lock()
	s := ft.sessions[id]
	delete(ft.sessions, id)
	ft.mu.Unlock()
	if s != nil {
		s.close()
	}
}
func (ft *fakeTerminals) CloseAll() {
	ft.mu.Lock()
	all := make([]*testTerminalSession, 0, len(ft.sessions))
	for id, s := range ft.sessions {
		all = append(all, s)
		delete(ft.sessions, id)
	}
	ft.mu.Unlock()
	for _, s := range all {
		s.close()
	}
}
func (ft *fakeTerminals) Close() error { ft.CloseAll(); return nil }

type fakeAccounts struct {
	h  *testHarness
	mu sync.Mutex
}

func (a *fakeAccounts) ActiveAccounts() []string { return nil }
func (a *fakeAccounts) LoadClaudeAccountsForDeviceCheck() ([]core.AccountIsolationSummary, error) {
	return nil, nil
}
func (a *fakeAccounts) EvaluateSharedExitWarningForAccounts() string { return "" }
func (a *fakeAccounts) SelectClaudeAccount(string, bool, string) (core.ClaudeSelection, error) {
	return core.ClaudeSelection{}, nil
}
func (a *fakeAccounts) SelectTerminalClaudeAccount(string, string, bool, string) (core.ClaudeSelection, error) {
	return core.ClaudeSelection{}, nil
}
func (a *fakeAccounts) DefaultManagedShellAccount(string) core.ClaudeSelection {
	return core.ClaudeSelection{}
}
func (a *fakeAccounts) DefaultAccountBindingError() error                { return nil }
func (a *fakeAccounts) NoteClaudeSelection(string, string)               {}
func (a *fakeAccounts) ConfirmClaudeLogin(context.Context, string) error { return nil }
func (a *fakeAccounts) ClaudeExitBindingErrorByID(string) error { return nil }
func (a *fakeAccounts) ResolveActiveGuestAccount(id string) (string, error) {
	if id == "" {
		return "default", nil
	}
	return id, nil
}
func (a *fakeAccounts) DiscoverableGuestIDs() ([]string, error) { return []string{"default"}, nil }
func (a *fakeAccounts) MatchGuestConfigAccount(string, bool) (core.ClaudeSelection, string, bool) {
	return core.ClaudeSelection{}, "", false
}
func (a *fakeAccounts) AccountLabel(string) string                  { return "" }
func (a *fakeAccounts) DefaultClaudeSubject(context.Context) string { return "" }
func (a *fakeAccounts) ValidateClaudeSelection(core.ClaudeSelection) error {
	return nil
}

type fakeAuth struct {
	h       *testHarness
	mu      sync.Mutex
	session string
	token   string
	tickets map[string]bool
}

func (a *fakeAuth) CookieName() string {
	if a.h != nil && a.h.runtime != nil {
		if u, err := url.Parse(a.h.runtime.Origin()); err == nil && u.Port() != "" {
			return "cage_session_" + u.Port()
		}
	}
	return "cage_session"
}
func (a *fakeAuth) SessionToken() string  { return a.session }
func (a *fakeAuth) LauncherToken() string { return a.token }
func (a *fakeAuth) HasTrustedView(c *gin.Context) bool {
	ck, err := c.Cookie(a.CookieName() + "-desktop")
	return err == nil && core.EqualSecret(ck, core.TrustedViewProof(a.token))
}
func (a *fakeAuth) IssueTicket() string {
	t := core.RandomToken()
	a.mu.Lock()
	a.tickets[t] = true
	a.mu.Unlock()
	return t
}
func (a *fakeAuth) ConsumeTicket(token string) bool {
	a.mu.Lock()
	defer a.mu.Unlock()
	if a.tickets[token] {
		delete(a.tickets, token)
		return true
	}
	return false
}

type fakeRemote struct {
	mu     sync.Mutex
	remote bool
}

func (r *fakeRemote) SetRemote(v bool)     { r.mu.Lock(); r.remote = v; r.mu.Unlock() }
func (r *fakeRemote) IsRemote() bool       { r.mu.Lock(); defer r.mu.Unlock(); return r.remote }
func (r *fakeRemote) ConnectionID() string { return "remote-test" }
func (r *fakeRemote) RouteRemote(c *gin.Context) bool {
	if !r.IsRemote() {
		return false
	}
	core.AbortErrorCode(c, http.StatusConflict, "remote_disconnected", "SSH 远程会话未连接")
	return true
}

type fakeEvents struct{}

func (e *fakeEvents) Publish(string, any) uint64 { return 0 }
