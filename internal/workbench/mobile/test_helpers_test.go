package mobile

import (
	"bufio"
	"bytes"
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"os/exec"
	"path"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/google/uuid"
	"github.com/sylvinus/agent-vm/internal/cage"
	"github.com/sylvinus/agent-vm/internal/guestos"
	"github.com/sylvinus/agent-vm/internal/mobilelink"
	"github.com/sylvinus/agent-vm/internal/paths"
	"github.com/sylvinus/agent-vm/internal/workbench/core"
	"github.com/sylvinus/agent-vm/internal/workbench/openapi"
	"golang.org/x/crypto/ssh"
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
	desktop   *fakeDesktop
	projects  *fakeProjects
	terminals *fakeTerminals
	accounts  *fakeAccounts
	auth      *fakeAuth
	remote    *fakeRemote
	events    *fakeEvents

	winProjectShares map[string]*winProjectShareFixture
	macSSHAddr       string
	macKey           ed25519.PrivateKey
}

type winProjectShareFixture struct {
	id, path, grant string
	done            chan struct{}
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
		t:                t,
		profile:          profile,
		instDir:          instDir,
		cfgPath:          cfgPath,
		winProjectShares: map[string]*winProjectShareFixture{},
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
	h.desktop = &fakeDesktop{h: h}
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
		Desktop:      h.desktop,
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
	h.registry.GET("/api/favorites", openapi.Operation{OperationID: "testGetFavorites", Response: core.Favorites{}}, func(c *gin.Context) {
		f, err := h.browser.ChangeFavorites(nil)
		if err != nil {
			core.RequestError(c, h.svc.logger, err)
			return
		}
		c.JSON(http.StatusOK, f)
	})
	h.registry.POST("/api/favorites", openapi.Operation{OperationID: "testPostFavorites", Request: core.FavoriteChange{}, Response: core.Favorites{}}, func(c *gin.Context) {
		var ch core.FavoriteChange
		if !core.ReadJSON(c, &ch) {
			return
		}
		f, err := h.browser.ChangeFavorites(&ch)
		if err != nil {
			core.RequestError(c, h.svc.logger, err)
			return
		}
		c.JSON(http.StatusOK, f)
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
			ClientOnly:       h.runtime.IsClientOnly(),
			DesktopEntry:     h.runtime.IsDesktopEntry(),
			HasWindowsGuest:  h.runtime.WindowsProfile() != nil,
			WindowsRemote:    h.runtime.WindowsProfile() != nil && h.runtime.WindowsProfile().Remote(),
			HasMacOSGuest:    h.runtime.MacOSProfile() != nil,
			MacSetupPending:  func() bool { return h.runtime.MacSetupPending() },
			HandleRemote:     func(gc *gin.Context) bool { return h.remote.RouteRemote(gc) },
			BeginActivity:    h.runtime.BeginActivity,
			HasTrustedView:   h.auth.HasTrustedView,
			HasRemoteWinView: h.auth.HasRemoteWindowsView,
			PairedPhoneRoom:  h.svc.PairedPhoneRoom,
			HasPhoneHeader:   func(gc *gin.Context) bool { return gc.GetHeader(mobilelink.PhoneRoomHeader) != "" },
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

func pairedHostRequest(h *testHarness, method, path, body string) *httptest.ResponseRecorder {
	return request(h, method, path, h.runtime.Origin(), body, true)
}

func windowsPhoneRequest(t *testing.T, h *testHarness, method, path, body, proof string) *httptest.ResponseRecorder {
	t.Helper()
	r := httptest.NewRequest(method, h.runtime.Origin()+path, strings.NewReader(body))
	r.Header.Set("Origin", h.runtime.Origin())
	if body != "" {
		r.Header.Set("Content-Type", "application/json")
	}
	r.AddCookie(&http.Cookie{Name: h.auth.CookieName(), Value: h.auth.session})
	if proof != "" {
		r.Header.Set(mobilelink.PhoneRoomHeader, proof)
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
	clientOnly bool
	desktop    bool
	winProfile *guestos.WindowsProfile
	macProfile *guestos.MacOSProfile
	winCaps    map[string]bool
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

func (m *tryMutex) Lock()        { m.mu.Lock() }
func (m *tryMutex) Unlock()      { m.mu.Unlock() }
func (m *tryMutex) TryLock() bool { return m.mu.TryLock() }

func (r *fakeRuntime) Profile() string             { return r.h.profile }
func (r *fakeRuntime) ConfigPath() string          { return r.h.cfgPath }
func (r *fakeRuntime) Exe() string                 { return os.Args[0] }
func (r *fakeRuntime) InstanceID() string          { return "test-instance" }
func (r *fakeRuntime) Origin() string              { r.mu.Lock(); defer r.mu.Unlock(); return r.origin }
func (r *fakeRuntime) SetOrigin(origin string)     { r.mu.Lock(); r.origin = origin; r.mu.Unlock() }
func (r *fakeRuntime) IsReady() bool               { r.mu.Lock(); defer r.mu.Unlock(); return r.ready }
func (r *fakeRuntime) SetReady(v bool)             { r.mu.Lock(); r.ready = v; r.mu.Unlock() }
func (r *fakeRuntime) IsClosing() bool             { r.mu.Lock(); defer r.mu.Unlock(); return r.closing }
func (r *fakeRuntime) SetClosing(v bool)           { r.mu.Lock(); r.closing = v; r.mu.Unlock() }
func (r *fakeRuntime) IsVMRunning() bool           { return r.IsReady() && !r.IsClosing() }
func (r *fakeRuntime) IsClientOnly() bool          { r.mu.Lock(); defer r.mu.Unlock(); return r.clientOnly }
func (r *fakeRuntime) IsDesktopEntry() bool        { r.mu.Lock(); defer r.mu.Unlock(); return r.desktop }
func (r *fakeRuntime) LocalVMStorage() bool        { return true }
func (r *fakeRuntime) StorageRecoveryRequired() bool { return false }
func (r *fakeRuntime) MacSetupPending() bool       { return false }
func (r *fakeRuntime) IsGuestUpdateRequired() bool { r.mu.Lock(); defer r.mu.Unlock(); return r.updateReq }
func (r *fakeRuntime) GuestCredentials() core.GuestCredentials {
	return core.GuestCredentials{Token: "guest-token", DisplayScale: 1}
}
func (r *fakeRuntime) ToolsNetworkAllowed() bool { return true }
func (r *fakeRuntime) DesktopKey() ([]byte, error) { return nil, nil }
func (r *fakeRuntime) WindowsCapabilities() (map[string]bool, string, bool) {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.winProfile == nil {
		return nil, "", false
	}
	return r.winCaps, "", true
}
func (r *fakeRuntime) WindowsRemoteHome() string                { return "" }
func (r *fakeRuntime) RefreshWindowsComponents()              {}
func (r *fakeRuntime) MacOSProfile() *guestos.MacOSProfile    { r.mu.Lock(); defer r.mu.Unlock(); return r.macProfile }
func (r *fakeRuntime) WindowsProfile() *guestos.WindowsProfile { r.mu.Lock(); defer r.mu.Unlock(); return r.winProfile }
func (r *fakeRuntime) OpLocker() core.TryLocker               { return &r.op }
func (r *fakeRuntime) OpTryLock() bool                        { return r.op.TryLock() }
func (r *fakeRuntime) OpUnlock()                              { r.op.Unlock() }
func (r *fakeRuntime) SafetyLocker() sync.Locker              { return &r.safetyMu }
func (r *fakeRuntime) LifetimeContext() context.Context       { return r.lifeCtx }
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
func (r *fakeRuntime) SetMacSetupProjectsChecked(time.Time)     {}
func (r *fakeRuntime) NetworkMonitorDone() <-chan struct{}       { ch := make(chan struct{}); close(ch); return ch }
func (r *fakeRuntime) IncProjectOperationWaiters()              {}
func (r *fakeRuntime) DecProjectOperationWaiters()              {}
func (r *fakeRuntime) LockProjectOperation(context.Context) bool { return true }
func (r *fakeRuntime) Shutdown()                                { r.h.beginClose() }

type fakePrefs struct {
	mu      sync.Mutex
	profile string
	prefs   core.Preferences
}

func (p *fakePrefs) GetPreferences() core.Preferences { p.mu.Lock(); defer p.mu.Unlock(); return p.prefs }
func (p *fakePrefs) Workspace() string {
	p.mu.Lock()
	ws := p.prefs.Workspace
	p.mu.Unlock()
	if ws != "" {
		return ws
	}
	return filepath.Join(p.profile, "workspace")
}
func (p *fakePrefs) SetClientWorkspace(ws string)     { p.mu.Lock(); p.prefs.Workspace = ws; p.mu.Unlock() }
func (p *fakePrefs) SaveWorkspace(ws string) error    { p.SetClientWorkspace(ws); return nil }
func (p *fakePrefs) BrowserHomeURL() string           { p.mu.Lock(); defer p.mu.Unlock(); return p.prefs.BrowserHomeURL }
func (p *fakePrefs) SaveBrowserHomeURL(u string) error { p.mu.Lock(); p.prefs.BrowserHomeURL = u; p.mu.Unlock(); return nil }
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

func (g *fakeGuest) Guest(context.Context, string) ([]byte, error)       { return nil, nil }
func (g *fakeGuest) GuestQuick(context.Context, string) ([]byte, error)  { return nil, nil }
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
func (g *fakeGuest) MacOSSSHCommand(ctx context.Context, args ...string) *exec.Cmd {
	return g.SSHCommand(ctx, args...)
}
func (g *fakeGuest) SSHTarget() string                        { return "cage-guest" }
func (g *fakeGuest) LinuxTemplate(s string) (string, error)   { return s, nil }
func (g *fakeGuest) LinuxPathHasPrefix(p, prefix string) bool { return strings.HasPrefix(p, prefix) }
func (g *fakeGuest) RunMaintenanceScript(context.Context, string, io.Writer, io.Writer) error {
	return nil
}
func (g *fakeGuest) RemoteWindowsCLIWorkspace(p string) (string, error) { return p, nil }
func (g *fakeGuest) InspectVMLayout() (bool, bool)                      { return true, true }
func (g *fakeGuest) WindowsStatusHome(context.Context) (string, error)  { return "", nil }
func (g *fakeGuest) Credentials() core.GuestCredentials                 { return g.h.runtime.GuestCredentials() }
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

type fakeDisplay struct {
	desktopVisible func(bool) error
}

func (d *fakeDisplay) AcquireDesktopView() (func(), error) {
	if d.desktopVisible != nil {
		if err := d.desktopVisible(true); err != nil {
			return nil, err
		}
	}
	return func() {
		if d.desktopVisible != nil {
			_ = d.desktopVisible(false)
		}
	}, nil
}
func (d *fakeDisplay) AcquireBrowserView() (func(), error)                         { return func() {}, nil }
func (d *fakeDisplay) ResetDesktopViews()                                          {}
func (d *fakeDisplay) ResetBrowserViews()                                          {}
func (d *fakeDisplay) BackgroundDesktopViews()                                     {}
func (d *fakeDisplay) BackgroundBrowserViews()                                     {}
func (d *fakeDisplay) StreamVNC(*gin.Context, io.Reader, io.Writer, func())        {}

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
func (s *fakeSafety) RunSafetyCheck() error                { return nil }
func (s *fakeSafety) CheckMacOSNetwork() error             { return nil }
func (s *fakeSafety) MacOSGuestObservation(context.Context, map[string]any) (core.MacOSGuestObservation, error) {
	return core.MacOSGuestObservation{}, nil
}
func (s *fakeSafety) GuestSettingsOK(core.MacOSGuestObservation, cage.Config) bool { return true }
func (s *fakeSafety) MonitorSafety()                                               {}
func (s *fakeSafety) CancelMonitor()                                               {}
func (s *fakeSafety) MonitorNetwork(context.Context)                               {}
func (s *fakeSafety) MonitorNetworkTick()                                          {}
func (s *fakeSafety) CheckNetworkIfWanted() error                                  { return nil }
func (s *fakeSafety) CurrentExitIP() string                                        { return "" }
func (s *fakeSafety) LocationSnapshot() *core.Location                             { return nil }
func (s *fakeSafety) NetworkPaused() bool                                          { s.mu.Lock(); defer s.mu.Unlock(); return s.networkPause }
func (s *fakeSafety) ProxyNetworkLost() bool                                       { s.mu.Lock(); defer s.mu.Unlock(); return s.proxyLost }
func (s *fakeSafety) PauseVersion() uint64                                         { return 0 }
func (s *fakeSafety) CurrentNetworkError() string                                  { return "" }
func (s *fakeSafety) ClearExitObservations()                                       {}
func (s *fakeSafety) SetMonitorError(string)                                       {}
func (s *fakeSafety) PauseNetworkNow(string) error                                 { return nil }
func (s *fakeSafety) RevokeNetworkNow(string, bool) error                          { return nil }
func (s *fakeSafety) FinishLocationProbe(cage.Config, core.Location, error) error  { return nil }
func (s *fakeSafety) PublishGate(cage.GateStatus)                                  {}
func (s *fakeSafety) RecoverNetwork()                                              {}
func (s *fakeSafety) SaveNetworkIntent(bool) error                                 { return nil }
func (s *fakeSafety) ResumeNetworkIntentAt(uint64) error                           { return nil }
func (s *fakeSafety) RestoreNetworkIntent() error                                  { return nil }
func (s *fakeSafety) StartWindowsNetwork() error                                   { return nil }
func (s *fakeSafety) CloseWindowsNetwork()                                         {}
func (s *fakeSafety) SafetySnapshot() core.SafetySnapshot                          { return core.SafetySnapshot{} }
func (s *fakeSafety) ApplyWindowsGuestSettings(context.Context, cage.Config) error { return nil }

type fakeBrowser struct {
	h           *testHarness
	mu          sync.Mutex
	favoritesMu sync.Mutex
	transport   http.RoundTripper
}

func (b *fakeBrowser) SetTransport(rt http.RoundTripper) {
	b.mu.Lock()
	b.transport = rt
	b.mu.Unlock()
}

func (b *fakeBrowser) PhoneGuestRequest(ctx context.Context, _ string, reqPath string, body []byte, limit int64) ([]byte, int, error) {
	b.mu.Lock()
	rt := b.transport
	b.mu.Unlock()
	if rt == nil {
		return nil, http.StatusServiceUnavailable, errors.New("no browser transport configured")
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, "http://guest.local"+reqPath, bytes.NewReader(body))
	if err != nil {
		return nil, http.StatusBadRequest, err
	}
	req.Header.Set("Content-Type", "application/json")
	resp, err := rt.RoundTrip(req)
	if err != nil {
		return nil, http.StatusBadGateway, err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return nil, resp.StatusCode, nil
	}
	out, err := io.ReadAll(io.LimitReader(resp.Body, limit))
	return out, http.StatusOK, err
}

func (b *fakeBrowser) ReadFavorites() (core.Favorites, error) {
	f := core.Favorites{Items: []core.Favorite{}, Folders: []core.FavoriteFolder{}}
	raw, err := os.ReadFile(filepath.Join(b.h.profile, "favorites.json"))
	if os.IsNotExist(err) {
		return f, nil
	}
	if err != nil {
		return f, err
	}
	_ = json.Unmarshal(raw, &f)
	if f.Items == nil {
		f.Items = []core.Favorite{}
	}
	if f.Folders == nil {
		f.Folders = []core.FavoriteFolder{}
	}
	return f, nil
}

func (b *fakeBrowser) ChangeFavorites(input *core.FavoriteChange) (core.Favorites, error) {
	b.favoritesMu.Lock()
	defer b.favoritesMu.Unlock()
	f, err := b.ReadFavorites()
	if err != nil || input == nil {
		return f, err
	}
	switch input.Action {
	case "save_folder":
		if input.ID == "" {
			f.Folders = append(f.Folders, core.FavoriteFolder{ID: core.RandomToken()[:24], Title: input.Title})
		}
	case "save":
		if input.ID == "" {
			f.Items = append(f.Items, core.Favorite{ID: core.RandomToken()[:24], Title: input.Title, URL: input.URL, FolderID: input.FolderID})
		}
	case "delete":
		f.Items = slices.DeleteFunc(f.Items, func(it core.Favorite) bool { return it.ID == input.ID })
		f.Folders = slices.DeleteFunc(f.Folders, func(fl core.FavoriteFolder) bool { return fl.ID == input.ID })
	}
	err = core.WritePrivate(filepath.Join(b.h.profile, "favorites.json"), f)
	return f, err
}

func (b *fakeBrowser) Audit(context.Context) ([]byte, error)                     { return nil, nil }
func (b *fakeBrowser) AuditNativeBrowser(context.Context, string, any) ([]byte, error) {
	return nil, nil
}
func (b *fakeBrowser) BrowserAction(context.Context, string, any) ([]byte, error) { return nil, nil }
func (b *fakeBrowser) SetBrowserHome(context.Context, string) error               { return nil }
func (b *fakeBrowser) SyncNativeProfile(context.Context) error                    { return nil }
func (b *fakeBrowser) NoteNativeBrowserUse()                                      {}
func (b *fakeBrowser) NewWindowsPhoneBrowser(context.Context) (core.NativeBrowserClient, error) {
	return nil, nil
}
func (b *fakeBrowser) NewMacOSPhoneBrowser(context.Context, func(context.Context) (*exec.Cmd, error)) core.NativeBrowserClient {
	return nil
}
func (b *fakeBrowser) Close()               {}
func (b *fakeBrowser) CloseWindowsBrowser() {}
func (b *fakeBrowser) BrowserStateForHost(body []byte) ([]byte, error) {
	return body, nil
}

type fakeHTTPStatusErr struct {
	status int
	msg    string
}

func (e fakeHTTPStatusErr) Error() string   { return e.msg }
func (e fakeHTTPStatusErr) HTTPStatus() int { return e.status }

type fakeNativeBrowserForbidden struct{}

func (fakeNativeBrowserForbidden) Request(context.Context, string, string, any) ([]byte, error) {
	return nil, fakeHTTPStatusErr{status: http.StatusForbidden, msg: "forbidden"}
}
func (fakeNativeBrowserForbidden) Close() {}

type fakeDesktop struct {
	h          *testHarness
	startFn    func() error
	macCallFn  func(context.Context, core.MacOSWindowRequest) ([]byte, error)
}

func (d *fakeDesktop) StartClaudeDesktop() error {
	if d.startFn != nil {
		return d.startFn()
	}
	return nil
}

func (d *fakeDesktop) WindowsWindowConnection(ctx context.Context) (core.NativeWindowConnection, error) {
	cmd, err := guestos.WindowsRelayCommand(ctx, d.h.profile, "desktop")
	if err != nil {
		return nil, err
	}
	stdin, err := cmd.StdinPipe()
	if err != nil {
		return nil, err
	}
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		return nil, err
	}
	if err := cmd.Start(); err != nil {
		return nil, err
	}
	conn := &testWindowConn{
		cmd:     cmd,
		stdin:   stdin,
		scanner: bufio.NewScanner(stdout),
	}
	conn.scanner.Buffer(make([]byte, 65536), 64<<20)
	return conn, nil
}

func (d *fakeDesktop) MacOSWindowCall(ctx context.Context, input core.MacOSWindowRequest) ([]byte, error) {
	if d.macCallFn != nil {
		return d.macCallFn(ctx, input)
	}
	if d.h.macSSHAddr != "" {
		return dialMacWindowCall(ctx, d.h.macSSHAddr, input)
	}
	return nil, errors.New("no macOS window relay configured")
}
func (d *fakeDesktop) WindowsDesktopRequest(context.Context, string, any, any) error { return nil }
func (d *fakeDesktop) WindowsDesktopQuick(context.Context, string, any, any) error   { return nil }
func (d *fakeDesktop) MacOSWindowQuick(ctx context.Context, input core.MacOSWindowRequest) ([]byte, error) {
	return d.MacOSWindowCall(ctx, input)
}
func (d *fakeDesktop) MacOSDesktopFileCall(context.Context, core.MacOSWindowRequest) (map[string]any, error) {
	return nil, nil
}
func (d *fakeDesktop) InvalidateDesktopStatus() {}
func (d *fakeDesktop) DeviceDesktopState(context.Context) (*core.DesktopStatusSummary, error) {
	return &core.DesktopStatusSummary{}, nil
}
func (d *fakeDesktop) StartWindowConnection(*exec.Cmd, context.CancelFunc) (core.NativeWindowConnection, error) {
	return nil, nil
}
func (d *fakeDesktop) ServeWindowRFB(io.ReadWriter, core.WindowsWindowFrame, func(map[string]any, any) error) error {
	return nil
}
func (d *fakeDesktop) TransientWindowFrame(code string) bool         { return core.TransientWindowFrame(code) }
func (d *fakeDesktop) WindowsGuestKeysym(key uint32, _ string) uint32 { return key }
func (d *fakeDesktop) MacOSWindowRPC(*gin.Context, core.MacOSWindowRequest) {
}
func (d *fakeDesktop) MacOSPasteDesktopImage(context.Context, []byte, core.MacOSWindowRequest) (map[string]any, error) {
	return nil, nil
}
func (d *fakeDesktop) ValidMacOSAttachmentPath(string, string) bool { return false }
func (d *fakeDesktop) WindowsSaveAttachment(context.Context, string, io.Reader) (map[string]any, error) {
	return nil, nil
}
func (d *fakeDesktop) GuestDesktopDownloads(context.Context, string, string) ([]core.BrowserDownloadInfo, error) {
	return nil, nil
}

type testWindowConn struct {
	mu      sync.Mutex
	closed  bool
	cmd     *exec.Cmd
	stdin   io.WriteCloser
	scanner *bufio.Scanner
}

func (c *testWindowConn) Request(input, output any) error {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.closed {
		return errors.New("window connection closed")
	}
	encoded, err := json.Marshal(input)
	if err != nil {
		return err
	}
	if _, err := c.stdin.Write(append(encoded, '\n')); err != nil {
		return err
	}
	if !c.scanner.Scan() {
		if err := c.scanner.Err(); err != nil {
			return err
		}
		return io.EOF
	}
	var wrapper struct {
		Error string `json:"error"`
	}
	line := c.scanner.Bytes()
	if json.Unmarshal(line, &wrapper) == nil && wrapper.Error != "" {
		return core.WindowsWindowFailure{Code: wrapper.Error}
	}
	if output == nil {
		return nil
	}
	return json.Unmarshal(line, output)
}

func (c *testWindowConn) Close() {
	c.mu.Lock()
	if c.closed {
		c.mu.Unlock()
		return
	}
	c.closed = true
	_ = c.stdin.Close()
	c.mu.Unlock()
	if c.cmd.Process != nil {
		_ = c.cmd.Wait()
	}
}

func dialMacWindowCall(ctx context.Context, addr string, input core.MacOSWindowRequest) ([]byte, error) {
	cfg := &ssh.ClientConfig{
		User:            "devuser",
		HostKeyCallback: ssh.InsecureIgnoreHostKey(),
	}
	dialer := net.Dialer{}
	rawConn, err := dialer.DialContext(ctx, "tcp", addr)
	if err != nil {
		return nil, err
	}
	defer rawConn.Close()
	stop := context.AfterFunc(ctx, func() { _ = rawConn.Close() })
	defer stop()
	sshConn, chans, reqs, err := ssh.NewClientConn(rawConn, addr, cfg)
	if err != nil {
		return nil, err
	}
	client := ssh.NewClient(sshConn, chans, reqs)
	defer client.Close()
	sess, err := client.NewSession()
	if err != nil {
		return nil, err
	}
	defer sess.Close()
	data, err := json.Marshal(input)
	if err != nil {
		return nil, err
	}
	sess.Stdin = bytes.NewReader(append(data, '\n'))
	return sess.Output("window.sock")
}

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
func (p *fakeProjects) ProjectFolders(ws string) ([]string, error)               { return []string{ws}, nil }
func (p *fakeProjects) ProjectAdditionalDirectories(string) ([]string, error)    { return nil, nil }
func (p *fakeProjects) ProjectErrors() []core.ProjectShareError                  { return nil }
func (p *fakeProjects) ProjectShareCount() int                                   { return 0 }
func (p *fakeProjects) ClientWorkspace() string                                  { return p.h.prefs.Workspace() }
func (p *fakeProjects) CLIWorkspace(raw string) string                           { return p.h.svc.cliWorkspace(raw) }
func (p *fakeProjects) WindowsProjectHistory() map[string]string                 { return nil }
func (p *fakeProjects) ConnectProject(ws string, _ bool) (string, error)         { return p.ProjectWorkspace(ws) }
func (p *fakeProjects) EnsureProjectShare(string) error                          { return nil }
func (p *fakeProjects) RestoreProjectShares()                                    {}
func (p *fakeProjects) CloseProjectShares()                                      {}
func (p *fakeProjects) RetryMacOSProjectShares()                                 {}
func (p *fakeProjects) CheckMacOSSetupProjects(context.Context) error            { return nil }
func (p *fakeProjects) IsMacOSProjectApproved(string) bool                       { return true }
func (p *fakeProjects) WindowsVMLayoutProjectSharesValid(string, []string) bool  { return true }
func (p *fakeProjects) RecoverClientMounts(context.Context) error                { return nil }
func (p *fakeProjects) RequireCurrentLinuxTransferMount() error                  { return nil }
func (p *fakeProjects) WindowsProjectForHost(ws string) (string, string, string, error) {
	share := p.h.winProjectShares[ws]
	if share == nil {
		return "", "", "", errors.New("Windows 项目授权已断开，请重新连接项目")
	}
	select {
	case <-share.done:
		return "", "", "", errors.New("Windows 项目授权已断开，请重新连接项目")
	default:
	}
	return share.id, share.path, share.grant, nil
}
func (p *fakeProjects) WindowsProjectForGuest(guestPath string) (string, string, string, error) {
	for _, share := range p.h.winProjectShares {
		if strings.EqualFold(share.path, guestPath) {
			select {
			case <-share.done:
				continue
			default:
			}
			return share.id, share.path, share.grant, nil
		}
	}
	return "", "", "", errors.New("Windows 项目授权已断开，请重新连接项目")
}
func (p *fakeProjects) MacOSProjectPath(user, hostPath string) string {
	digest := sha256.Sum256([]byte(hostPath))
	return path.Join("/Users", user, "Projects", fmt.Sprintf("%x", digest[:12]))
}
func (p *fakeProjects) MacOSLegacyProjectPath(user, hostPath string) string {
	digest := sha256.Sum256([]byte(hostPath))
	return path.Join("/Users", user, "Cage", "Projects", fmt.Sprintf("%x", digest[:12]))
}
func (p *fakeProjects) IsClientMountPath(string) bool { return false }
func (p *fakeProjects) IsClientMountLive(string) bool { return true }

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
func (ft *fakeTerminals) CanStart() error           { return nil }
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
	if ft.h.svc != nil && ft.h.svc.isWindowsGuest() {
		return ft.h.svc.CreateWindowsCLITerminal(input)
	}
	return nil, errors.New("no terminal launcher configured")
}
func (ft *fakeTerminals) CreateTerminalLocked(input core.TerminalRequest) (core.TerminalHandle, error) {
	return ft.CreateTerminal(input)
}
func (ft *fakeTerminals) StartSessionWithPTY(*exec.Cmd, string, string, core.ClaudeSelection, func(), func() (core.TerminalPTY, error)) (core.TerminalHandle, error) {
	return nil, errors.New("PTY launch not implemented in fakeTerminals")
}
func (ft *fakeTerminals) StartWindowsGuestTerminalRequest(*exec.Cmd, any) (core.TerminalPTY, error) {
	return nil, nil
}
func (ft *fakeTerminals) ReadClaudeGuestSnapshot(context.Context, string) (core.ClaudeGuestSnapshot, error) {
	return core.ClaudeGuestSnapshot{}, nil
}
func (ft *fakeTerminals) ReadClaudeGuestUsage(context.Context, string, string) (core.ClaudeGuestSnapshot, error) {
	return core.ClaudeGuestSnapshot{}, nil
}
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
	h            *testHarness
	mu           sync.Mutex
	switchPolicy string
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
func (a *fakeAccounts) DefaultAccountBindingError() error        { return nil }
func (a *fakeAccounts) NoteClaudeSelection(string, string)       {}
func (a *fakeAccounts) ReadWindowsClaudeAccount(ctx context.Context, mode, id, subject string) (core.ClaudeGuestSnapshot, error) {
	var result core.ClaudeGuestSnapshot
	if !core.ValidClaudeGuestID(id) {
		return result, errors.New("Claude 账号 ID 无效")
	}
	err := a.h.svc.WindowsCLIRequest(ctx, map[string]any{"action": "account", "mode": mode, "account": id, "subject": subject}, &result)
	return result, err
}
func (a *fakeAccounts) ConfirmClaudeLogin(context.Context, string) error { return nil }
func (a *fakeAccounts) ClaudeExitBindingErrorByID(string) error         { return nil }
func (a *fakeAccounts) SwitchClaudeAccount(context.Context, string, core.ClaudeSwitchInput, bool) error {
	return nil
}
func (a *fakeAccounts) CancelClaudeSwitch(context.Context, string, string) error { return nil }
func (a *fakeAccounts) MonitorClaudeAccount(core.TerminalHandle, string)         {}
func (a *fakeAccounts) DiscoverableGuestIDs() ([]string, error)                 { return []string{"default"}, nil }
func (a *fakeAccounts) MatchGuestConfigAccount(string, bool) (core.ClaudeSelection, string, bool) {
	return core.ClaudeSelection{}, "", false
}
func (a *fakeAccounts) AccountLabel(string) string                 { return "" }
func (a *fakeAccounts) DefaultClaudeSubject(context.Context) string { return "" }
func (a *fakeAccounts) ValidateClaudeSelection(core.ClaudeSelection) error {
	return nil
}
func (a *fakeAccounts) SwitchPolicy() (string, error) {
	a.mu.Lock()
	defer a.mu.Unlock()
	return a.switchPolicy, nil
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
func (a *fakeAuth) HasRemoteWindowsView(c *gin.Context) bool {
	return core.HasRemoteWindowsView(c.Request, a.h.runtime.Origin(), a.token)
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

func (r *fakeRemote) SetRemote(v bool)       { r.mu.Lock(); r.remote = v; r.mu.Unlock() }
func (r *fakeRemote) IsRemote() bool         { r.mu.Lock(); defer r.mu.Unlock(); return r.remote }
func (r *fakeRemote) ConnectionID() string   { return "remote-test" }
func (r *fakeRemote) RouteRemote(c *gin.Context) bool {
	if !r.IsRemote() {
		return false
	}
	core.AbortErrorCode(c, http.StatusConflict, "remote_disconnected", "SSH 远程会话未连接")
	return true
}

type fakeEvents struct{}

func (e *fakeEvents) Publish(string, any) uint64 { return 0 }

func newMacWorkspaceGuest(t *testing.T, handler func(ssh.Channel, string) (uint32, bool)) *testHarness {
	t.Helper()
	h := testServer(t)
	h.runtime.mu.Lock()
	h.runtime.macProfile = &guestos.MacOSProfile{Instance: "mac", User: "devuser"}
	h.runtime.mu.Unlock()

	hostPath, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	if err := core.WritePrivate(filepath.Join(h.profile, "environment.json"), map[string]string{"directory": hostPath}); err != nil {
		t.Fatal(err)
	}
	h.prefs.SetClientWorkspace(hostPath)
	h.runtime.SetReady(true)

	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = listener.Close() })
	_, key, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	signer, err := ssh.NewSignerFromKey(key)
	if err != nil {
		t.Fatal(err)
	}
	config := &ssh.ServerConfig{NoClientAuth: true}
	config.AddHostKey(signer)
	h.macSSHAddr = listener.Addr().String()
	h.macKey = key

	go func() {
		for {
			conn, err := listener.Accept()
			if err != nil {
				return
			}
			go func() {
				server, channels, requests, err := ssh.NewServerConn(conn, config)
				if err != nil {
					_ = conn.Close()
					return
				}
				defer server.Close()
				go ssh.DiscardRequests(requests)
				for target := range channels {
					if target.ChannelType() != "session" {
						_ = target.Reject(ssh.UnknownChannelType, "session required")
						continue
					}
					ch, reqs, err := target.Accept()
					if err != nil {
						return
					}
					func() {
						defer ch.Close()
						for req := range reqs {
							if req.Type != "exec" {
								_ = req.Reply(false, nil)
								continue
							}
							var in struct{ Command string }
							if ssh.Unmarshal(req.Payload, &in) != nil {
								return
							}
							_ = req.Reply(true, nil)
							code, handled := handler(ch, in.Command)
							if !handled {
								code = 1
							}
							_, _ = ch.SendRequest("exit-status", false, ssh.Marshal(struct{ Status uint32 }{code}))
							return
						}
					}()
				}
			}()
		}
	}()
	return h
}

