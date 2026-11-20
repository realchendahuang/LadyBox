package claudedesktop

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/sylvinus/agent-vm/internal/cage"
	"github.com/sylvinus/agent-vm/internal/guestos"
	"github.com/sylvinus/agent-vm/internal/workbench/controlws"
	"github.com/sylvinus/agent-vm/internal/workbench/core"
	"github.com/sylvinus/agent-vm/internal/workbench/openapi"
)

func init() {
	gin.SetMode(gin.TestMode)
}

type noopTryLock struct{ sync.Mutex }

type fakeRuntime struct {
	mu          sync.Mutex
	profile     string
	origin      string
	vmRunning   bool
	ready       bool
	toolsNet    bool
	macProfile  *guestos.MacOSProfile
	winProfile  *guestos.WindowsProfile
	ctx         context.Context
	cancel      context.CancelFunc
	opLock      noopTryLock
	safetyLock  sync.Mutex
	desktopKey  []byte
	caps        map[string]bool
	capsOK      bool
	capsRelease string
}

func newFakeRuntime(t *testing.T) *fakeRuntime {
	t.Helper()
	ctx, cancel := context.WithCancel(context.Background())
	t.Cleanup(cancel)
	return &fakeRuntime{
		profile:  t.TempDir(),
		origin:   "http://127.0.0.1:18080",
		ready:    true,
		toolsNet: true,
		ctx:      ctx,
		cancel:   cancel,
	}
}

func (r *fakeRuntime) Profile() string                        { return r.profile }
func (r *fakeRuntime) ConfigPath() string                     { return "" }
func (r *fakeRuntime) Exe() string                            { return "cage" }
func (r *fakeRuntime) Origin() string                         { r.mu.Lock(); defer r.mu.Unlock(); return r.origin }
func (r *fakeRuntime) SetOrigin(origin string)                { r.mu.Lock(); r.origin = origin; r.mu.Unlock() }
func (r *fakeRuntime) InstanceID() string                     { return "test-instance" }
func (r *fakeRuntime) IsReady() bool                          { r.mu.Lock(); defer r.mu.Unlock(); return r.ready }
func (r *fakeRuntime) SetReady(ready bool)                    { r.mu.Lock(); r.ready = ready; r.mu.Unlock() }
func (r *fakeRuntime) IsClosing() bool                        { return false }
func (r *fakeRuntime) SetClosing(bool)                        {}
func (r *fakeRuntime) IsVMRunning() bool                      { r.mu.Lock(); defer r.mu.Unlock(); return r.vmRunning }
func (r *fakeRuntime) SetVMRunning(v bool)                    { r.mu.Lock(); r.vmRunning = v; r.mu.Unlock() }
func (r *fakeRuntime) IsClientOnly() bool                     { return false }
func (r *fakeRuntime) IsDesktopEntry() bool                   { return false }
func (r *fakeRuntime) LocalVMStorage() bool                   { return true }
func (r *fakeRuntime) StorageRecoveryRequired() bool          { return false }
func (r *fakeRuntime) MacSetupPending() bool                  { return false }
func (r *fakeRuntime) IsGuestUpdateRequired() bool            { return false }
func (r *fakeRuntime) GuestCredentials() core.GuestCredentials { return core.GuestCredentials{} }
func (r *fakeRuntime) ToolsNetworkAllowed() bool              { r.mu.Lock(); defer r.mu.Unlock(); return r.toolsNet }
func (r *fakeRuntime) DesktopKey() ([]byte, error)            { return append([]byte(nil), r.desktopKey...), nil }
func (r *fakeRuntime) WindowsCapabilities() (map[string]bool, string, bool) {
	return r.caps, r.capsRelease, r.capsOK
}
func (r *fakeRuntime) WindowsRemoteHome() string                { return "" }
func (r *fakeRuntime) RefreshWindowsComponents()                {}
func (r *fakeRuntime) MacOSProfile() *guestos.MacOSProfile      { r.mu.Lock(); defer r.mu.Unlock(); return r.macProfile }
func (r *fakeRuntime) SetMacOSProfile(p *guestos.MacOSProfile)  { r.mu.Lock(); r.macProfile = p; r.mu.Unlock() }
func (r *fakeRuntime) WindowsProfile() *guestos.WindowsProfile  { r.mu.Lock(); defer r.mu.Unlock(); return r.winProfile }
func (r *fakeRuntime) OpLocker() core.TryLocker                 { return &r.opLock }
func (r *fakeRuntime) OpTryLock() bool                          { return r.opLock.TryLock() }
func (r *fakeRuntime) OpUnlock()                                { r.opLock.Unlock() }
func (r *fakeRuntime) SafetyLocker() sync.Locker                { return &r.safetyLock }
func (r *fakeRuntime) LifetimeContext() context.Context         { return r.ctx }
func (r *fakeRuntime) ControlContext() (context.Context, context.CancelFunc) {
	return context.WithCancel(r.ctx)
}
func (r *fakeRuntime) BeginActivity(parent context.Context) (context.Context, func(), error) {
	if parent == nil {
		parent = r.ctx
	}
	return parent, func() {}, nil
}
func (r *fakeRuntime) SetMacSetupProjectsChecked(time.Time) {}
func (r *fakeRuntime) NetworkMonitorDone() <-chan struct{}  { return nil }
func (r *fakeRuntime) IncProjectOperationWaiters()          {}
func (r *fakeRuntime) DecProjectOperationWaiters()          {}
func (r *fakeRuntime) LockProjectOperation(context.Context) bool {
	return true
}
func (r *fakeRuntime) Shutdown() { r.cancel() }

type fakeAuth struct {
	cookie  string
	session string
}

func newFakeAuth() *fakeAuth {
	var raw [16]byte
	_, _ = rand.Read(raw[:])
	return &fakeAuth{cookie: "cage_session", session: hex.EncodeToString(raw[:])}
}
func (a *fakeAuth) CookieName() string                        { return a.cookie }
func (a *fakeAuth) SessionToken() string                      { return a.session }
func (a *fakeAuth) LauncherToken() string                     { return "" }
func (a *fakeAuth) HasTrustedView(*gin.Context) bool          { return false }
func (a *fakeAuth) HasRemoteWindowsView(*gin.Context) bool    { return false }
func (a *fakeAuth) IssueTicket() string                       { return "" }
func (a *fakeAuth) ConsumeTicket(string) bool                 { return false }

type fakeGuest struct {
	sshFn        func(ctx context.Context, args ...string) *exec.Cmd
	guestQuickFn func(ctx context.Context, cmd string) ([]byte, error)
}

func (g *fakeGuest) Guest(context.Context, string) ([]byte, error)       { return nil, nil }
func (g *fakeGuest) GuestQuick(ctx context.Context, cmd string) ([]byte, error) {
	if g.guestQuickFn != nil {
		return g.guestQuickFn(ctx, cmd)
	}
	return nil, errors.New("guestQuick stub unconfigured")
}
func (g *fakeGuest) GuestControl(context.Context, string, string) ([]byte, error) { return nil, nil }
func (g *fakeGuest) GuestShared(context.Context, string) (core.GuestSessionReply, bool, error) {
	return core.GuestSessionReply{}, false, nil
}
func (g *fakeGuest) SSHCommand(ctx context.Context, args ...string) *exec.Cmd {
	if g.sshFn != nil {
		return g.sshFn(ctx, args...)
	}
	return exec.CommandContext(ctx, "false")
}
func (g *fakeGuest) SSHCommandWithForwarding(ctx context.Context, args ...string) *exec.Cmd {
	return g.SSHCommand(ctx, args...)
}
func (g *fakeGuest) MacOSSSHCommand(ctx context.Context, args ...string) *exec.Cmd {
	return g.SSHCommand(ctx, args...)
}
func (g *fakeGuest) SSHTarget() string                                    { return "test-guest" }
func (g *fakeGuest) LinuxTemplate(script string) (string, error)          { return script, nil }
func (g *fakeGuest) LinuxPathHasPrefix(path, prefix string) bool          { return strings.HasPrefix(path, prefix) }
func (g *fakeGuest) RunMaintenanceScript(context.Context, string, io.Writer, io.Writer) error {
	return nil
}
func (g *fakeGuest) RemoteWindowsCLIWorkspace(string) (string, error) { return "", nil }
func (g *fakeGuest) InspectVMLayout() (bool, bool)                    { return false, false }
func (g *fakeGuest) WindowsStatusHome(context.Context) (string, error) { return "", nil }
func (g *fakeGuest) Credentials() core.GuestCredentials               { return core.GuestCredentials{} }
func (g *fakeGuest) EnvironmentDir() string                           { return "" }
func (g *fakeGuest) InstanceDir() string                              { return "" }
func (g *fakeGuest) Workspace() string                                { return "" }

type fakePrefs struct{ prefs core.Preferences }

func (p *fakePrefs) GetPreferences() core.Preferences  { return p.prefs }
func (p *fakePrefs) Workspace() string                 { return p.prefs.Workspace }
func (p *fakePrefs) SetClientWorkspace(string)         {}
func (p *fakePrefs) SaveWorkspace(string) error        { return nil }
func (p *fakePrefs) BrowserHomeURL() string            { return p.prefs.BrowserHomeURL }
func (p *fakePrefs) SaveBrowserHomeURL(string) error   { return nil }
func (p *fakePrefs) ClaudeTerminalCommand() string     { return p.prefs.EffectiveClaudeTerminalCommand() }

type fakeJobs struct {
	mu  sync.Mutex
	job core.Job
	ctx context.Context
}

func (j *fakeJobs) Launch(c *gin.Context, kind string, _ func() error) {
	c.JSON(http.StatusOK, core.Job{ID: kind, Running: true})
}
func (j *fakeJobs) SubmitJob(kind string, _ func() error) (core.Job, error) {
	return core.Job{ID: kind, Running: true}, nil
}
func (j *fakeJobs) Snapshot() core.Job                { j.mu.Lock(); defer j.mu.Unlock(); return j.job }
func (j *fakeJobs) Busy() bool                        { return false }
func (j *fakeJobs) SetMessage(msg string)             { j.mu.Lock(); j.job.Message = msg; j.mu.Unlock() }
func (j *fakeJobs) OperationContext() context.Context { return j.ctx }
func (j *fakeJobs) ExecutionWriter() io.Writer        { return io.Discard }

type fakeDisplayViews struct{}

func (fakeDisplayViews) AcquireDesktopView() (func(), error)                     { return func() {}, nil }
func (fakeDisplayViews) AcquireBrowserView() (func(), error)                     { return func() {}, nil }
func (fakeDisplayViews) ResetDesktopViews()                                      {}
func (fakeDisplayViews) ResetBrowserViews()                                      {}
func (fakeDisplayViews) BackgroundDesktopViews()                                 {}
func (fakeDisplayViews) BackgroundBrowserViews()                                 {}
func (fakeDisplayViews) StreamVNC(*gin.Context, io.Reader, io.Writer, func())    {}

type fakeSafety struct{}

func (fakeSafety) RunSafetyCheck() error                                       { return nil }
func (fakeSafety) CheckMacOSNetwork() error                                    { return nil }
func (fakeSafety) MacOSGuestObservation(context.Context, map[string]any) (core.MacOSGuestObservation, error) {
	return core.MacOSGuestObservation{}, nil
}
func (fakeSafety) GuestSettingsOK(core.MacOSGuestObservation, cage.Config) bool { return true }
func (fakeSafety) MonitorSafety()                                               {}
func (fakeSafety) CancelMonitor()                                               {}
func (fakeSafety) MonitorNetwork(context.Context)                               {}
func (fakeSafety) MonitorNetworkTick()                                          {}
func (fakeSafety) CheckNetworkIfWanted() error                                  { return nil }
func (fakeSafety) CurrentExitIP() string                                        { return "" }
func (fakeSafety) LocationSnapshot() *core.Location                             { return nil }
func (fakeSafety) NetworkPaused() bool                                          { return false }
func (fakeSafety) ProxyNetworkLost() bool                                       { return false }
func (fakeSafety) PauseVersion() uint64                                         { return 0 }
func (fakeSafety) CurrentNetworkError() string                                  { return "" }
func (fakeSafety) ClearExitObservations()                                       {}
func (fakeSafety) SetMonitorError(string)                                       {}
func (fakeSafety) PauseNetworkNow(string) error                                 { return nil }
func (fakeSafety) RevokeNetworkNow(string, bool) error                          { return nil }
func (fakeSafety) FinishLocationProbe(cage.Config, core.Location, error) error  { return nil }
func (fakeSafety) GateClient() (*cage.GateClient, error)                        { return nil, nil }
func (fakeSafety) PublishGate(cage.GateStatus)                                  {}
func (fakeSafety) RecoverNetwork()                                              {}
func (fakeSafety) SaveNetworkIntent(bool) error                                 { return nil }
func (fakeSafety) ResumeNetworkIntentAt(uint64) error                           { return nil }
func (fakeSafety) RestoreNetworkIntent() error                                  { return nil }
func (fakeSafety) StartWindowsNetwork() error                                   { return nil }
func (fakeSafety) CloseWindowsNetwork()                                         {}
func (fakeSafety) SafetySnapshot() core.SafetySnapshot                          { return core.SafetySnapshot{} }
func (fakeSafety) ApplyWindowsGuestSettings(context.Context, cage.Config) error { return nil }

type fakeBrowser struct{}

func (fakeBrowser) Audit(context.Context) ([]byte, error)                     { return nil, nil }
func (fakeBrowser) AuditNativeBrowser(context.Context, string, any) ([]byte, error) {
	return nil, nil
}
func (fakeBrowser) BrowserAction(context.Context, string, any) ([]byte, error) { return nil, nil }
func (fakeBrowser) SetBrowserHome(context.Context, string) error              { return nil }
func (fakeBrowser) SyncNativeProfile(context.Context) error                   { return nil }
func (fakeBrowser) NoteNativeBrowserUse()                                     {}
func (fakeBrowser) NewWindowsPhoneBrowser(context.Context) (core.NativeBrowserClient, error) {
	return nil, nil
}
func (fakeBrowser) NewMacOSPhoneBrowser(context.Context, func(context.Context) (*exec.Cmd, error)) core.NativeBrowserClient {
	return nil
}
func (fakeBrowser) Close()                                                     {}
func (fakeBrowser) CloseWindowsBrowser()                                       {}
func (fakeBrowser) BrowserStateForHost([]byte) ([]byte, error)                 { return nil, nil }
func (fakeBrowser) ReadFavorites() (core.Favorites, error)                     { return core.Favorites{}, nil }
func (fakeBrowser) ChangeFavorites(*core.FavoriteChange) (core.Favorites, error) {
	return core.Favorites{}, nil
}
func (fakeBrowser) PhoneGuestRequest(context.Context, string, string, []byte, int64) ([]byte, int, error) {
	return nil, 200, nil
}

type fakeEvents struct {
	mu     sync.Mutex
	events []struct {
		typ     string
		payload any
	}
}

func (e *fakeEvents) Publish(eventType string, payload any) uint64 {
	e.mu.Lock()
	defer e.mu.Unlock()
	e.events = append(e.events, struct {
		typ     string
		payload any
	}{eventType, payload})
	return uint64(len(e.events))
}

var _ = controlws.EventDesktopStatus

type testHarness struct {
	svc     *Service
	runtime *fakeRuntime
	auth    *fakeAuth
	guest   *fakeGuest
	events  *fakeEvents
	engine  *gin.Engine
}

func newTestHarness(t *testing.T) *testHarness {
	t.Helper()
	rt := newFakeRuntime(t)
	auth := newFakeAuth()
	guest := &fakeGuest{}
	events := &fakeEvents{}
	svc := New(Deps{
		Runtime:      rt,
		Prefs:        &fakePrefs{},
		Guest:        guest,
		Jobs:         &fakeJobs{ctx: rt.ctx},
		DisplayViews: fakeDisplayViews{},
		Safety:       fakeSafety{},
		Browser:      fakeBrowser{},
		Events:       events,
	})
	t.Cleanup(func() { _ = svc.Close() })
	engine := gin.New()
	engine.Use(
		core.HostCheck(rt.Origin()),
		core.SecurityHeaders(rt.Origin()),
		core.OriginCheck(rt.Origin()),
		core.SessionAuth(auth.CookieName(), auth.SessionToken()),
	)
	reg := openapi.NewRegistry("test", "1.0.0")
	svc.RegisterRoutes(reg)
	reg.Mount(engine)
	return &testHarness{svc: svc, runtime: rt, auth: auth, guest: guest, events: events, engine: engine}
}

func (h *testHarness) request(method, path, origin, body string, session bool) *httptest.ResponseRecorder {
	req := httptest.NewRequest(method, h.runtime.Origin()+path, strings.NewReader(body))
	if origin != "" {
		req.Header.Set("Origin", origin)
	}
	if body != "" {
		req.Header.Set("Content-Type", "application/json")
	}
	if session {
		req.AddCookie(&http.Cookie{Name: h.auth.CookieName(), Value: h.auth.SessionToken()})
	}
	w := httptest.NewRecorder()
	h.engine.ServeHTTP(w, req)
	return w
}

// Unused helper to verify env-less macOS test helper process if needed.
func TestHelperMacOSWindowRelayProcess(t *testing.T) {
	if os.Getenv("CAGE_TEST_MAC_WINDOW_RELAY") != "1" {
		return
	}
}
