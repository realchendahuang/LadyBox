package clipboard

import (
	"context"
	"io"
	"net/http"
	"os/exec"
	"path/filepath"
	"sync"
	"testing"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/sylvinus/agent-vm/internal/guestos"
	"github.com/sylvinus/agent-vm/internal/workbench/core"
	"github.com/sylvinus/agent-vm/internal/workbench/openapi"
)

func init() {
	gin.SetMode(gin.TestMode)
}

type fakeRuntime struct {
	mu         sync.Mutex
	profile    string
	origin     string
	ready      bool
	closing    bool
	vmRunning  bool
	creds      core.GuestCredentials
	macProfile *guestos.MacOSProfile
	winProfile *guestos.WindowsProfile
	ctx        context.Context
}

func newFakeRuntime(t *testing.T) *fakeRuntime {
	t.Helper()
	ctx, cancel := context.WithCancel(context.Background())
	t.Cleanup(cancel)
	return &fakeRuntime{
		profile:   t.TempDir(),
		origin:    "http://127.0.0.1:8080",
		vmRunning: true,
		creds:     core.GuestCredentials{Token: "guest-test-token"},
		ctx:       ctx,
	}
}

func (f *fakeRuntime) setOrigin(o string) {
	f.mu.Lock()
	f.origin = o
	f.mu.Unlock()
}

func (f *fakeRuntime) Profile() string             { return f.profile }
func (f *fakeRuntime) ConfigPath() string          { return filepath.Join(f.profile, "config.json") }
func (f *fakeRuntime) Exe() string                 { return "" }
func (f *fakeRuntime) Origin() string              { f.mu.Lock(); defer f.mu.Unlock(); return f.origin }
func (f *fakeRuntime) InstanceID() string          { return "test-instance" }
func (f *fakeRuntime) IsReady() bool               { f.mu.Lock(); defer f.mu.Unlock(); return f.ready }
func (f *fakeRuntime) SetReady(r bool)             { f.mu.Lock(); f.ready = r; f.mu.Unlock() }
func (f *fakeRuntime) IsClosing() bool             { return f.closing }
func (f *fakeRuntime) SetClosing(c bool)           { f.closing = c }
func (f *fakeRuntime) IsVMRunning() bool           { return f.vmRunning }
func (f *fakeRuntime) IsClientOnly() bool          { return false }
func (f *fakeRuntime) IsDesktopEntry() bool        { return false }
func (f *fakeRuntime) LocalVMStorage() bool        { return true }
func (f *fakeRuntime) StorageRecoveryRequired() bool { return false }
func (f *fakeRuntime) MacSetupPending() bool       { return false }
func (f *fakeRuntime) IsGuestUpdateRequired() bool { return false }
func (f *fakeRuntime) GuestCredentials() core.GuestCredentials {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.creds
}
func (f *fakeRuntime) ToolsNetworkAllowed() bool                   { return false }
func (f *fakeRuntime) DesktopKey() ([]byte, error)                 { return nil, nil }
func (f *fakeRuntime) WindowsCapabilities() (map[string]bool, string, bool) { return nil, "", false }
func (f *fakeRuntime) WindowsRemoteHome() string                   { return "" }
func (f *fakeRuntime) RefreshWindowsComponents()                   {}
func (f *fakeRuntime) MacOSProfile() *guestos.MacOSProfile         { return f.macProfile }
func (f *fakeRuntime) WindowsProfile() *guestos.WindowsProfile     { return f.winProfile }
func (f *fakeRuntime) OpLocker() core.TryLocker                    { return nil }
func (f *fakeRuntime) OpTryLock() bool                             { return true }
func (f *fakeRuntime) OpUnlock()                                   {}
func (f *fakeRuntime) SafetyLocker() sync.Locker                   { return &sync.Mutex{} }
func (f *fakeRuntime) LifetimeContext() context.Context            { return f.ctx }
func (f *fakeRuntime) ControlContext() (context.Context, context.CancelFunc) {
	return context.WithCancel(f.ctx)
}
func (f *fakeRuntime) BeginActivity(p context.Context) (context.Context, func(), error) {
	return p, func() {}, nil
}
func (f *fakeRuntime) SetMacSetupProjectsChecked(time.Time) {}
func (f *fakeRuntime) NetworkMonitorDone() <-chan struct{} {
	ch := make(chan struct{})
	close(ch)
	return ch
}
func (f *fakeRuntime) IncProjectOperationWaiters()        {}
func (f *fakeRuntime) DecProjectOperationWaiters()        {}
func (f *fakeRuntime) LockProjectOperation(context.Context) bool { return true }
func (f *fakeRuntime) Shutdown()                                 {}

type fakeGuestExecutor struct {
	sshCmdFn func(ctx context.Context, args ...string) *exec.Cmd
	sshTarget string
}

func (g *fakeGuestExecutor) Guest(context.Context, string) ([]byte, error)      { return nil, nil }
func (g *fakeGuestExecutor) GuestQuick(context.Context, string) ([]byte, error) { return nil, nil }
func (g *fakeGuestExecutor) GuestControl(context.Context, string, string) ([]byte, error) {
	return nil, nil
}
func (g *fakeGuestExecutor) GuestShared(context.Context, string) (core.GuestSessionReply, bool, error) {
	return core.GuestSessionReply{}, false, nil
}
func (g *fakeGuestExecutor) SSHCommand(ctx context.Context, args ...string) *exec.Cmd {
	if g.sshCmdFn != nil {
		return g.sshCmdFn(ctx, args...)
	}
	return exec.CommandContext(ctx, "ssh", args...)
}
func (g *fakeGuestExecutor) SSHCommandWithForwarding(ctx context.Context, args ...string) *exec.Cmd {
	return g.SSHCommand(ctx, args...)
}
func (g *fakeGuestExecutor) MacOSSSHCommand(ctx context.Context, args ...string) *exec.Cmd {
	return g.SSHCommand(ctx, args...)
}
func (g *fakeGuestExecutor) SSHTarget() string {
	if g.sshTarget != "" {
		return g.sshTarget
	}
	return "cage-guest"
}
func (g *fakeGuestExecutor) LinuxTemplate(s string) (string, error) { return s, nil }
func (g *fakeGuestExecutor) LinuxPathHasPrefix(p, prefix string) bool {
	return len(p) >= len(prefix) && p[:len(prefix)] == prefix
}
func (g *fakeGuestExecutor) RunMaintenanceScript(context.Context, string, io.Writer, io.Writer) error {
	return nil
}
func (g *fakeGuestExecutor) RemoteWindowsCLIWorkspace(p string) (string, error) { return p, nil }
func (g *fakeGuestExecutor) InspectVMLayout() (bool, bool)                      { return true, true }
func (g *fakeGuestExecutor) WindowsStatusHome(context.Context) (string, error)  { return "", nil }
func (g *fakeGuestExecutor) Credentials() core.GuestCredentials                 { return core.GuestCredentials{} }
func (g *fakeGuestExecutor) EnvironmentDir() string                             { return "" }
func (g *fakeGuestExecutor) InstanceDir() string                                { return "" }
func (g *fakeGuestExecutor) Workspace() string                                  { return "" }

type fakeGuestAPI struct {
	fn func(ctx context.Context, token, method, path string, body []byte) ([]byte, error)
}

func (a *fakeGuestAPI) GuestAPI(ctx context.Context, method, path string, body []byte) ([]byte, error) {
	return a.GuestAPIWithToken(ctx, "", method, path, body)
}
func (a *fakeGuestAPI) GuestAPIWithToken(ctx context.Context, token, method, path string, body []byte) ([]byte, error) {
	if a.fn != nil {
		return a.fn(ctx, token, method, path, body)
	}
	return []byte(`{}`), nil
}

type fakeTerminalInspector struct {
	core.TerminalInspector
	readyIDs map[string]bool
}

func (f *fakeTerminalInspector) IsTerminalReady(id string) bool { return f.readyIDs[id] }

func newTestRouter(rt *fakeRuntime, svc *Service, sessionSecret string) http.Handler {
	engine := gin.New()
	engine.Use(func(c *gin.Context) { core.SecurityHeaders(rt.Origin())(c) })
	engine.Use(func(c *gin.Context) { core.OriginCheck(rt.Origin())(c) })
	engine.Use(func(c *gin.Context) { core.SessionAuth(core.SessionCookieName(rt.Origin()), sessionSecret)(c) })
	reg := openapi.NewRegistry("Cage Test", "test")
	svc.RegisterRoutes(reg)
	reg.Mount(engine)
	return engine
}
