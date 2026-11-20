package browser

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"image"
	"image/color"
	"image/png"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"sync"
	"testing"

	"github.com/gin-gonic/gin"
	"github.com/sylvinus/agent-vm/internal/guestos"
	"github.com/sylvinus/agent-vm/internal/workbench/controlws"
	"github.com/sylvinus/agent-vm/internal/workbench/core"
	"github.com/sylvinus/agent-vm/internal/workbench/openapi"
)

func init() {
	gin.SetMode(gin.TestMode)
}

type browserTransport func(*http.Request) (*http.Response, error)

func (fn browserTransport) RoundTrip(r *http.Request) (*http.Response, error) { return fn(r) }

func testPNG(t *testing.T) string {
	t.Helper()
	img := image.NewNRGBA(image.Rect(0, 0, 1, 1))
	img.SetNRGBA(0, 0, color.NRGBA{R: 0x12, G: 0x34, B: 0x56, A: 0xff})
	var buf bytes.Buffer
	if err := png.Encode(&buf, img); err != nil {
		t.Fatal(err)
	}
	return base64.StdEncoding.EncodeToString(buf.Bytes())
}

type fakeTryMutex struct {
	sync.Mutex
}

func (m *fakeTryMutex) TryLock() bool { return m.Mutex.TryLock() }

type fakeRuntime struct {
	core.RuntimeContext
	mu         sync.Mutex
	profile    string
	origin     string
	ready      bool
	closing    bool
	creds      core.GuestCredentials
	macProfile *guestos.MacOSProfile
	winProfile *guestos.WindowsProfile
	ctx        context.Context
	cancel     context.CancelFunc
	activities sync.WaitGroup
	opMu       fakeTryMutex
}

func newFakeRuntime(t *testing.T) *fakeRuntime {
	t.Helper()
	ctx, cancel := context.WithCancel(context.Background())
	t.Cleanup(cancel)
	return &fakeRuntime{
		profile: t.TempDir(),
		origin:  "http://localhost:17777",
		creds:   core.GuestCredentials{Token: "guest-test-token"},
		ctx:     ctx,
		cancel:  cancel,
	}
}

func (f *fakeRuntime) Profile() string             { return f.profile }
func (f *fakeRuntime) ConfigPath() string          { return filepath.Join(f.profile, "env.json") }
func (f *fakeRuntime) Origin() string              { f.mu.Lock(); defer f.mu.Unlock(); return f.origin }
func (f *fakeRuntime) InstanceID() string          { return "test-instance" }
func (f *fakeRuntime) IsReady() bool               { f.mu.Lock(); defer f.mu.Unlock(); return f.ready }
func (f *fakeRuntime) SetReady(r bool)             { f.mu.Lock(); f.ready = r; f.mu.Unlock() }
func (f *fakeRuntime) IsClosing() bool             { f.mu.Lock(); defer f.mu.Unlock(); return f.closing }
func (f *fakeRuntime) SetClosing(c bool)           { f.mu.Lock(); f.closing = c; f.mu.Unlock() }
func (f *fakeRuntime) MacOSProfile() *guestos.MacOSProfile     { f.mu.Lock(); defer f.mu.Unlock(); return f.macProfile }
func (f *fakeRuntime) WindowsProfile() *guestos.WindowsProfile { f.mu.Lock(); defer f.mu.Unlock(); return f.winProfile }
func (f *fakeRuntime) OpLocker() core.TryLocker                { return &f.opMu }
func (f *fakeRuntime) OpTryLock() bool                         { return f.opMu.TryLock() }
func (f *fakeRuntime) OpUnlock()                               { f.opMu.Unlock() }
func (f *fakeRuntime) LockProjectOperation(context.Context) bool {
	return f.opMu.TryLock()
}
func (f *fakeRuntime) LifetimeContext() context.Context { return f.ctx }
func (f *fakeRuntime) GuestCredentials() core.GuestCredentials {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.creds
}
func (f *fakeRuntime) SetToken(token string) {
	f.mu.Lock()
	f.creds.Token = token
	f.mu.Unlock()
}
func (f *fakeRuntime) beginClose() {
	f.mu.Lock()
	f.closing = true
	f.ready = false
	f.creds = core.GuestCredentials{}
	f.mu.Unlock()
	f.cancel()
}
func (f *fakeRuntime) BeginActivity(parent context.Context) (context.Context, func(), error) {
	f.mu.Lock()
	if f.closing {
		f.mu.Unlock()
		return nil, nil, core.ErrJobsClosed
	}
	lifetime := f.ctx
	f.activities.Add(1)
	f.mu.Unlock()
	ctx, cancel := context.WithCancel(parent)
	stop := context.AfterFunc(lifetime, cancel)
	var once sync.Once
	return ctx, func() {
		once.Do(func() {
			stop()
			cancel()
			f.activities.Done()
		})
	}, nil
}

type fakePreferences struct {
	core.PreferencesProvider
	mu                      sync.Mutex
	profile                 string
	workspace               string
	browserHomeURL          string
	claudeTerminalCommand   string
}

func (p *fakePreferences) Workspace() string {
	p.mu.Lock()
	defer p.mu.Unlock()
	return p.workspace
}

func (p *fakePreferences) SetWorkspace(w string) {
	p.mu.Lock()
	p.workspace = w
	p.mu.Unlock()
}

func (p *fakePreferences) BrowserHomeURL() string {
	p.mu.Lock()
	defer p.mu.Unlock()
	return p.browserHomeURL
}

func (p *fakePreferences) SaveBrowserHomeURL(home string) error {
	p.mu.Lock()
	defer p.mu.Unlock()
	payload := map[string]string{
		"browser_home_url":        home,
		"claude_terminal_command": p.claudeTerminalCommand,
		"workspace":               p.workspace,
	}
	if err := core.WritePrivate(filepath.Join(p.profile, "workbench.json"), payload); err != nil {
		return err
	}
	p.browserHomeURL = home
	return nil
}

type fakeGuestExecutor struct {
	core.GuestExecutor
	rt        *fakeRuntime
	envDir    string
	sshTarget string
	sshCmdFn  func(ctx context.Context, args ...string) *exec.Cmd
}

func (g *fakeGuestExecutor) instanceDir() string {
	return filepath.Join(g.rt.Profile(), "instances", g.rt.InstanceID())
}

func (g *fakeGuestExecutor) EnvironmentDir() string {
	if g.envDir != "" {
		return g.envDir
	}
	return core.EnvironmentWorkspace(g.rt.Profile())
}

func (g *fakeGuestExecutor) SSHTarget() string {
	if g.sshTarget != "" {
		return g.sshTarget
	}
	return "cage-guest"
}

func (g *fakeGuestExecutor) SSHCommand(ctx context.Context, args ...string) *exec.Cmd {
	if g.sshCmdFn != nil {
		return g.sshCmdFn(ctx, args...)
	}
	cfgPath := filepath.Join(g.instanceDir(), "ssh.config")
	if _, err := os.Stat(cfgPath); err == nil {
		full := append([]string{"-F", cfgPath}, args...)
		return exec.CommandContext(ctx, "ssh", full...)
	}
	return exec.CommandContext(ctx, "ssh", args...)
}

func (g *fakeGuestExecutor) MacOSSSHCommand(ctx context.Context, args ...string) *exec.Cmd {
	return g.SSHCommand(ctx, args...)
}

type sharedProjectsFile struct {
	Paths []string `json:"paths"`
}

type fakeProjects struct {
	core.ProjectResolver
	mu            sync.Mutex
	profile       string
	prefs         *fakePreferences
	connectErr    error
	winProjects   map[string]struct{ ID, Path, Grant string }
	winHistory    map[string]string
	clientMountFn func(string) bool
}

func (p *fakeProjects) ProjectPaths() ([]string, error) {
	var paths []string
	if p.prefs != nil {
		if ws := p.prefs.Workspace(); ws != "" {
			paths = append(paths, ws)
		}
	}
	if data, err := os.ReadFile(filepath.Join(p.profile, "projects.json")); err == nil {
		var saved sharedProjectsFile
		if err := json.Unmarshal(data, &saved); err == nil {
			paths = append(paths, saved.Paths...)
		}
	}
	return paths, nil
}

func (p *fakeProjects) ConnectProject(ws string, _ bool) (string, error) {
	if p.connectErr != nil {
		return "", p.connectErr
	}
	all, _ := p.ProjectPaths()
	for _, allowed := range all {
		if ws == allowed {
			return allowed, nil
		}
	}
	return "", fmt.Errorf("请先通过打开项目允许访问 %s", ws)
}

func (p *fakeProjects) CLIWorkspace(ws string) string { return core.GuestPath(ws) }

func (p *fakeProjects) IsClientMountPath(path string) bool {
	if p.clientMountFn != nil {
		return p.clientMountFn(path)
	}
	return false
}

func (p *fakeProjects) MacOSProjectPath(user, hostPath string) string {
	return "/Users/" + user + "/Projects/" + filepath.Base(hostPath)
}

func (p *fakeProjects) MacOSLegacyProjectPath(user, hostPath string) string {
	return "/Volumes/Cage/" + user + "/" + filepath.Base(hostPath)
}

func (p *fakeProjects) WindowsProjectForHost(ws string) (string, string, string, error) {
	p.mu.Lock()
	defer p.mu.Unlock()
	if info, ok := p.winProjects[ws]; ok {
		return info.ID, info.Path, info.Grant, nil
	}
	return "", "", "", fmt.Errorf("未连接项目 %s", ws)
}

func (p *fakeProjects) WindowsProjectHistory() map[string]string {
	p.mu.Lock()
	defer p.mu.Unlock()
	out := make(map[string]string, len(p.winHistory))
	for k, v := range p.winHistory {
		out[k] = v
	}
	return out
}

func (p *fakeProjects) projectWorkspace(guestPath string) (string, error) {
	paths, err := p.ProjectPaths()
	if err != nil {
		return "", err
	}
	for _, hostPath := range paths {
		if core.GuestPath(hostPath) == guestPath {
			return hostPath, nil
		}
	}
	return "", fmt.Errorf("unshared project path %s", guestPath)
}

type fakeFiles struct {
	core.FilesBridge
}

func (f *fakeFiles) NativeDownloadForHost(item core.BrowserDownloadInfo) core.BrowserDownloadInfo {
	return item
}

func (f *fakeFiles) DiscardMissingNativeDownloads([]core.BrowserDownloadInfo) {}

func (f *fakeFiles) RetryNativeDownload(string) (bool, error) { return false, nil }

func (f *fakeFiles) NativeDownloadRevision() uint64 { return 0 }

type fakeDisplay struct {
	core.DisplayViewController
}

type fakeDesktop struct {
	core.DesktopController
	winReqFn   func(ctx context.Context, action string, input any, output any) error
	winQuickFn func(ctx context.Context, action string, input any, output any) error
	rfbFn      func(conn io.ReadWriter, current core.WindowsWindowFrame, request func(map[string]any, any) error) error
}

func (d *fakeDesktop) WindowsDesktopRequest(ctx context.Context, action string, input any, output any) error {
	if d.winReqFn != nil {
		return d.winReqFn(ctx, action, input, output)
	}
	return nil
}

func (d *fakeDesktop) WindowsDesktopQuick(ctx context.Context, action string, input any, output any) error {
	if d.winQuickFn != nil {
		return d.winQuickFn(ctx, action, input, output)
	}
	return d.WindowsDesktopRequest(ctx, action, input, output)
}

func (d *fakeDesktop) ServeWindowRFB(conn io.ReadWriter, current core.WindowsWindowFrame, request func(map[string]any, any) error) error {
	if d.rfbFn != nil {
		return d.rfbFn(conn, current, request)
	}
	return nil
}

type publishedBrowserEvent struct {
	Type    string
	Payload controlws.BrowserEventPayload
}

type fakeEventRecorder struct {
	mu     sync.Mutex
	events []publishedBrowserEvent
}

func (r *fakeEventRecorder) Publish(eventType string, payload any) uint64 {
	r.mu.Lock()
	defer r.mu.Unlock()
	if ev, ok := payload.(controlws.BrowserEventPayload); ok {
		r.events = append(r.events, publishedBrowserEvent{Type: eventType, Payload: ev})
	}
	return uint64(len(r.events))
}

func (r *fakeEventRecorder) snapshot() []publishedBrowserEvent {
	r.mu.Lock()
	defer r.mu.Unlock()
	return append([]publishedBrowserEvent(nil), r.events...)
}

type testEnv struct {
	rt       *fakeRuntime
	prefs    *fakePreferences
	guest    *fakeGuestExecutor
	projects *fakeProjects
	files    *fakeFiles
	display  *fakeDisplay
	desktop  *fakeDesktop
	events   *fakeEventRecorder
	svc      *Service
	origin   string
	session  string
	token    string
}

func newTestEnv(t *testing.T) *testEnv {
	t.Helper()
	rt := newFakeRuntime(t)
	prefs := &fakePreferences{profile: rt.Profile()}
	guest := &fakeGuestExecutor{rt: rt}
	projects := &fakeProjects{
		profile:     rt.Profile(),
		prefs:       prefs,
		winProjects: make(map[string]struct{ ID, Path, Grant string }),
		winHistory:  make(map[string]string),
	}
	files := &fakeFiles{}
	display := &fakeDisplay{}
	desktop := &fakeDesktop{}
	events := &fakeEventRecorder{}
	svc := New(Deps{
		Runtime:     rt,
		Preferences: prefs,
		Guest:       guest,
		Projects:    projects,
		Files:       files,
		Display:     display,
		Desktop:     desktop,
		Events:      events,
	})
	t.Cleanup(svc.Close)
	return &testEnv{
		rt:       rt,
		prefs:    prefs,
		guest:    guest,
		projects: projects,
		files:    files,
		display:  display,
		desktop:  desktop,
		events:   events,
		svc:      svc,
		origin:   rt.Origin(),
		session:  "session-secret",
		token:    "desktop-view-token",
	}
}

func (e *testEnv) setBrowserControl(client *browserClient) {
	e.svc.mu.Lock()
	e.svc.browserControl = client
	e.svc.mu.Unlock()
}

func (e *testEnv) setWindowsBrowserControl(client *WindowsBrowserClient) {
	e.svc.mu.Lock()
	e.svc.windowsBrowserControl = client
	e.svc.mu.Unlock()
}

func (e *testEnv) router() http.Handler {
	engine := gin.New()
	engine.Use(func(c *gin.Context) { core.SecurityHeaders(e.origin)(c) })
	engine.Use(func(c *gin.Context) { core.OriginCheck(e.origin)(c) })
	engine.Use(func(c *gin.Context) { core.SessionAuth(core.SessionCookieName(e.origin), e.session)(c) })
	engine.Use(func(c *gin.Context) {
		ctx, finish, err := e.rt.BeginActivity(c.Request.Context())
		if err != nil {
			core.AbortError(c, http.StatusServiceUnavailable, "后台正在更新，请重新打开 Cage。")
			return
		}
		defer finish()
		c.Request = c.Request.WithContext(ctx)
		c.Next()
	})
	engine.Use(core.InterruptOnCancel())
	reg := openapi.NewRegistry("Cage Browser Test", "test")
	e.svc.RegisterRoutes(reg)
	reg.Mount(engine)
	return engine
}

func (e *testEnv) request(method, path, origin, body string, withAuth bool) *httptest.ResponseRecorder {
	req := httptest.NewRequest(method, e.origin+path, bytes.NewBufferString(body))
	if body != "" && (method == http.MethodPost || method == http.MethodPut || method == http.MethodPatch) {
		if body[0] == '{' {
			req.Header.Set("Content-Type", "application/json")
		} else {
			req.Header.Set("Content-Type", "application/octet-stream")
		}
	}
	if origin != "" {
		req.Header.Set("Origin", origin)
	}
	if withAuth {
		req.AddCookie(&http.Cookie{Name: core.SessionCookieName(e.origin), Value: e.session})
	}
	w := httptest.NewRecorder()
	e.router().ServeHTTP(w, req)
	return w
}

func (e *testEnv) trustedRequest(method, path string, body []byte) *httptest.ResponseRecorder {
	req := httptest.NewRequest(method, e.origin+path, bytes.NewReader(body))
	req.Header.Set("Origin", e.origin)
	req.Header.Set("Content-Type", "application/json")
	req.AddCookie(&http.Cookie{Name: core.SessionCookieName(e.origin), Value: e.session})
	req.AddCookie(&http.Cookie{Name: core.SessionCookieName(e.origin) + "-desktop", Value: core.TrustedViewProof(e.token)})
	w := httptest.NewRecorder()
	e.router().ServeHTTP(w, req)
	return w
}

func (e *testEnv) closeService() error {
	e.rt.beginClose()
	e.svc.Close()
	e.rt.activities.Wait()
	return nil
}

func browserClientForTest(t *testing.T, env *testEnv, transport http.RoundTripper) *browserClient {
	t.Helper()
	client := newBrowserClient(env.svc.lifetimeContext(), nil)
	client.http.Transport = transport
	t.Cleanup(client.close)
	return client
}

// Keep the production URL, authentication and redirect policy while routing
// the socket to a private HTTP server. No request reaches the real guest port.
func localBrowserClient(t *testing.T, parent context.Context, server *httptest.Server) *browserClient {
	t.Helper()
	client := newBrowserClient(parent, nil)
	client.http.Transport.(*http.Transport).DialContext = func(ctx context.Context, network, address string) (net.Conn, error) {
		if address != "127.0.0.1:18500" {
			return nil, fmt.Errorf("unexpected browser address: %s", address)
		}
		return (&net.Dialer{}).DialContext(ctx, network, server.Listener.Addr().String())
	}
	t.Cleanup(client.close)
	return client
}
