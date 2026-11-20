package files

import (
	"bytes"
	"context"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os/exec"
	"path/filepath"
	"sync"
	"testing"

	"github.com/gin-gonic/gin"
	"github.com/sylvinus/agent-vm/internal/workbench/controlws"
	"github.com/sylvinus/agent-vm/internal/workbench/core"
	"github.com/sylvinus/agent-vm/internal/workbench/openapi"
)

func init() {
	gin.SetMode(gin.TestMode)
}

const testBrowserFileID = "34e399c1-78fe-4cf1-93b0-d7fef431b211"

type fakeRuntime struct {
	core.RuntimeContext
	mu         sync.Mutex
	profile    string
	origin     string
	ready      bool
	closing    bool
	creds      core.GuestCredentials
	ctx        context.Context
	cancel     context.CancelFunc
	activities sync.WaitGroup
	opMu       fakeTryMutex
}

type fakeTryMutex struct {
	sync.Mutex
}

func (m *fakeTryMutex) TryLock() bool { return m.Mutex.TryLock() }

func newFakeRuntime(t *testing.T) *fakeRuntime {
	t.Helper()
	ctx, cancel := context.WithCancel(context.Background())
	t.Cleanup(cancel)
	return &fakeRuntime{
		profile: t.TempDir(),
		origin:  "http://127.0.0.1:17777",
		creds:   core.GuestCredentials{Token: "guest-token"},
		ctx:     ctx,
		cancel:  cancel,
	}
}

func (f *fakeRuntime) setOrigin(origin string) { f.mu.Lock(); f.origin = origin; f.mu.Unlock() }
func (f *fakeRuntime) Profile() string         { return f.profile }
func (f *fakeRuntime) ConfigPath() string      { return filepath.Join(f.profile, "config.json") }
func (f *fakeRuntime) Origin() string          { f.mu.Lock(); defer f.mu.Unlock(); return f.origin }
func (f *fakeRuntime) InstanceID() string      { return "test-instance" }
func (f *fakeRuntime) IsReady() bool           { f.mu.Lock(); defer f.mu.Unlock(); return f.ready }
func (f *fakeRuntime) SetReady(r bool)         { f.mu.Lock(); f.ready = r; f.mu.Unlock() }
func (f *fakeRuntime) IsClosing() bool         { f.mu.Lock(); defer f.mu.Unlock(); return f.closing }
func (f *fakeRuntime) SetClosing(c bool)       { f.mu.Lock(); f.closing = c; f.mu.Unlock() }
func (f *fakeRuntime) beginClose() {
	f.SetClosing(true)
	f.cancel()
	f.activities.Wait()
}
func (f *fakeRuntime) GuestCredentials() core.GuestCredentials {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.creds
}
func (f *fakeRuntime) OpLocker() core.TryLocker { return &f.opMu }
func (f *fakeRuntime) OpTryLock() bool          { return f.opMu.TryLock() }
func (f *fakeRuntime) OpUnlock()                { f.opMu.Unlock() }
func (f *fakeRuntime) LockProjectOperation(context.Context) bool {
	return f.opMu.TryLock()
}
func (f *fakeRuntime) LifetimeContext() context.Context { return f.ctx }
func (f *fakeRuntime) BeginActivity(parent context.Context) (context.Context, func(), error) {
	if f.IsClosing() {
		return nil, nil, core.ErrJobsClosed
	}
	f.activities.Add(1)
	var once sync.Once
	return parent, func() { once.Do(f.activities.Done) }, nil
}

type fakeGuestExecutor struct {
	core.GuestExecutor
	envDir    string
	sshTarget string
	sshCmdFn  func(ctx context.Context, args ...string) *exec.Cmd
}

func (g *fakeGuestExecutor) EnvironmentDir() string { return g.envDir }
func (g *fakeGuestExecutor) SSHTarget() string {
	if g.sshTarget != "" {
		return g.sshTarget
	}
	return "cage-guest"
}
func (g *fakeGuestExecutor) LinuxTemplate(s string) (string, error) { return s, nil }
func (g *fakeGuestExecutor) GuestShared(context.Context, string) (core.GuestSessionReply, bool, error) {
	return core.GuestSessionReply{}, false, nil
}
func (g *fakeGuestExecutor) SSHCommand(ctx context.Context, args ...string) *exec.Cmd {
	if g.sshCmdFn != nil {
		return g.sshCmdFn(ctx, args...)
	}
	return exec.CommandContext(ctx, "ssh", args...)
}
func (g *fakeGuestExecutor) LinuxPathHasPrefix(p, prefix string) bool {
	return len(p) >= len(prefix) && p[:len(prefix)] == prefix
}

type fakeGuestAPI struct {
	core.GuestAPIExecutor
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

type fakeProjectResolver struct {
	core.ProjectResolver
	paths      []string
	connectErr error
}

func (p *fakeProjectResolver) ProjectPaths() ([]string, error) { return p.paths, nil }
func (p *fakeProjectResolver) ConnectProject(ws string, _ bool) (string, error) {
	if p.connectErr != nil {
		return "", p.connectErr
	}
	return "", fmt.Errorf("请先通过打开项目允许访问 %s", ws)
}
func (p *fakeProjectResolver) CLIWorkspace(ws string) string { return core.GuestPath(ws) }

type fakeTerminalInspector struct {
	core.TerminalInspector
	ready map[string]bool
}

func (f *fakeTerminalInspector) IsTerminalReady(id string) bool { return f.ready[id] }

type fakeEventRecorder struct {
	mu     sync.Mutex
	events []publishedEvent
}

type publishedEvent struct {
	Type    string
	Payload controlws.DownloadsPayload
}

func (r *fakeEventRecorder) Publish(eventType string, payload any) uint64 {
	r.mu.Lock()
	defer r.mu.Unlock()
	if dl, ok := payload.(controlws.DownloadsPayload); ok {
		r.events = append(r.events, publishedEvent{Type: eventType, Payload: dl})
	}
	return uint64(len(r.events))
}

func (r *fakeEventRecorder) snapshot() []publishedEvent {
	r.mu.Lock()
	defer r.mu.Unlock()
	return append([]publishedEvent(nil), r.events...)
}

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

func doRequest(handler http.Handler, rt *fakeRuntime, method, path, origin, body string, withAuth bool) *httptest.ResponseRecorder {
	req := httptest.NewRequest(method, rt.Origin()+path, bytes.NewBufferString(body))
	if body != "" && (method == http.MethodPost || method == http.MethodPut || method == http.MethodPatch) {
		if len(body) > 0 && body[0] == '{' {
			req.Header.Set("Content-Type", "application/json")
		} else {
			req.Header.Set("Content-Type", "application/octet-stream")
		}
	}
	if origin != "" {
		req.Header.Set("Origin", origin)
	}
	if withAuth {
		req.AddCookie(&http.Cookie{Name: core.SessionCookieName(rt.Origin()), Value: "session-secret"})
	}
	w := httptest.NewRecorder()
	handler.ServeHTTP(w, req)
	return w
}
