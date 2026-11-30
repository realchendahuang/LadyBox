package projects

import (
	"context"
	"encoding/json"
	"io"
	"net"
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

	"al.essio.dev/pkg/shellescape"
	"github.com/gin-gonic/gin"
	"github.com/lima-vm/sshocker/pkg/reversesshfs"
	"github.com/pkg/sftp"
	"github.com/sylvinus/agent-vm/internal/cage"
	"github.com/sylvinus/agent-vm/internal/guard"
	"github.com/sylvinus/agent-vm/internal/mounts"
	"github.com/sylvinus/agent-vm/internal/paths"
	"github.com/sylvinus/agent-vm/internal/workbench/core"
	"github.com/sylvinus/agent-vm/internal/workbench/openapi"
)

type fakeRuntime struct {
	mu                 sync.Mutex
	profile            string
	origin             string
	ready              bool
	closing            bool
	vmRunning          bool
	desktopEntry       bool
	op                 sync.Mutex
	networkMonitorDone chan struct{}
	waiters            int
	lifetimeCtx        context.Context
	lifetimeCancel     context.CancelFunc
}

func newFakeRuntime(profile, origin string) *fakeRuntime {
	ctx, cancel := context.WithCancel(context.Background())
	return &fakeRuntime{profile: profile, origin: origin, lifetimeCtx: ctx, lifetimeCancel: cancel}
}

func (r *fakeRuntime) Profile() string                         { return r.profile }
func (r *fakeRuntime) ConfigPath() string                      { return filepath.Join(r.profile, "config.json") }
func (r *fakeRuntime) Exe() string                             { return "/usr/local/bin/cage" }
func (r *fakeRuntime) Origin() string                          { return r.origin }
func (r *fakeRuntime) InstanceID() string                      { return core.RandomToken() }
func (r *fakeRuntime) IsReady() bool                           { r.mu.Lock(); defer r.mu.Unlock(); return r.ready }
func (r *fakeRuntime) SetReady(v bool)                         { r.mu.Lock(); r.ready = v; r.mu.Unlock() }
func (r *fakeRuntime) IsClosing() bool                         { r.mu.Lock(); defer r.mu.Unlock(); return r.closing }
func (r *fakeRuntime) SetClosing(v bool)                       { r.mu.Lock(); r.closing = v; r.mu.Unlock() }
func (r *fakeRuntime) IsVMRunning() bool                       { r.mu.Lock(); defer r.mu.Unlock(); return r.vmRunning }
func (r *fakeRuntime) IsDesktopEntry() bool                    { r.mu.Lock(); defer r.mu.Unlock(); return r.desktopEntry }
func (r *fakeRuntime) LocalVMStorage() bool                    { return true }
func (r *fakeRuntime) StorageRecoveryRequired() bool           { return false }
func (r *fakeRuntime) IsGuestUpdateRequired() bool             { return false }
func (r *fakeRuntime) GuestCredentials() core.GuestCredentials { return core.GuestCredentials{} }
func (r *fakeRuntime) ToolsNetworkAllowed() bool               { return false }
func (r *fakeRuntime) DesktopKey() ([]byte, error)             { return nil, nil }
func (r *fakeRuntime) OpLocker() core.TryLocker                { return &r.op }
func (r *fakeRuntime) OpTryLock() bool                         { return r.op.TryLock() }
func (r *fakeRuntime) OpUnlock()                               { r.op.Unlock() }
func (r *fakeRuntime) SafetyLocker() sync.Locker               { return &sync.Mutex{} }
func (r *fakeRuntime) LifetimeContext() context.Context        { return r.lifetimeCtx }
func (r *fakeRuntime) ControlContext() (context.Context, context.CancelFunc) {
	return context.WithCancel(r.lifetimeCtx)
}
func (r *fakeRuntime) BeginActivity(parent context.Context) (context.Context, func(), error) {
	if r.IsClosing() {
		return nil, nil, ErrJobsClosed
	}
	return parent, func() {}, nil
}
func (r *fakeRuntime) NetworkMonitorDone() <-chan struct{} {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.networkMonitorDone
}
func (r *fakeRuntime) IncProjectOperationWaiters() { r.mu.Lock(); r.waiters++; r.mu.Unlock() }
func (r *fakeRuntime) DecProjectOperationWaiters() { r.mu.Lock(); r.waiters--; r.mu.Unlock() }
func (r *fakeRuntime) LockProjectOperation(context.Context) bool {
	return false
}
func (r *fakeRuntime) Shutdown() { r.SetClosing(true); r.lifetimeCancel() }

type fakePrefs struct {
	mu              sync.Mutex
	profile         string
	prefs           core.Preferences
	clientWorkspace string
}

func (p *fakePrefs) GetPreferences() core.Preferences {
	p.mu.Lock()
	defer p.mu.Unlock()
	return p.prefs
}
func (p *fakePrefs) Workspace() string {
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.clientWorkspace != "" {
		return p.clientWorkspace
	}
	return p.prefs.Workspace
}
func (p *fakePrefs) SetClientWorkspace(ws string) { p.mu.Lock(); p.clientWorkspace = ws; p.mu.Unlock() }
func (p *fakePrefs) SaveWorkspace(ws string) error {
	p.mu.Lock()
	next := p.prefs
	next.Workspace = ws
	p.mu.Unlock()
	if err := core.WritePrivate(filepath.Join(p.profile, "workbench.json"), next); err != nil {
		return err
	}
	p.mu.Lock()
	p.clientWorkspace = ""
	p.prefs.Workspace = ws
	p.mu.Unlock()
	return nil
}
func (p *fakePrefs) BrowserHomeURL() string          { return core.DefaultBrowserHomeURL }
func (p *fakePrefs) SaveBrowserHomeURL(string) error { return nil }
func (p *fakePrefs) ClaudeTerminalCommand() string {
	return p.GetPreferences().EffectiveClaudeTerminalCommand()
}

type fakeAuth struct {
	origin  string
	session string
	token   string
}

func (a *fakeAuth) CookieName() string    { return core.SessionCookieName(a.origin) }
func (a *fakeAuth) SessionToken() string  { return a.session }
func (a *fakeAuth) LauncherToken() string { return a.token }
func (a *fakeAuth) HasTrustedView(c *gin.Context) bool {
	return core.HasTrustedView(c.Request, a.origin, a.token)
}
func (a *fakeAuth) IssueTicket() string       { return core.RandomToken()[:16] }
func (a *fakeAuth) ConsumeTicket(string) bool { return true }

type fakeJobs struct {
	mu  sync.Mutex
	job core.Job
}

func (j *fakeJobs) Launch(*gin.Context, string, func() error)        {}
func (j *fakeJobs) SubmitJob(string, func() error) (core.Job, error) { return core.Job{}, nil }
func (j *fakeJobs) Snapshot() core.Job                               { j.mu.Lock(); defer j.mu.Unlock(); return j.job }
func (j *fakeJobs) Busy() bool                                       { return j.Snapshot().Running }
func (j *fakeJobs) SetMessage(string)                                {}
func (j *fakeJobs) OperationContext() context.Context                { return context.Background() }
func (j *fakeJobs) ExecutionWriter() io.Writer                       { return io.Discard }

type fakeGuest struct {
	rt             *fakeRuntime
	profile        string
	sharesOK       bool
	inspectHook    func() (bool, bool)
	guestFn        func(context.Context, string) ([]byte, error)
	guestControlFn func(context.Context, string, string) ([]byte, error)
	sshCommandFn   func(context.Context, ...string) *exec.Cmd
}

func (g *fakeGuest) Guest(ctx context.Context, command string) ([]byte, error) {
	if g.guestFn != nil {
		return g.guestFn(ctx, command)
	}
	return g.GuestControl(ctx, command, "")
}
func (g *fakeGuest) GuestQuick(ctx context.Context, command string) ([]byte, error) {
	return g.Guest(ctx, command)
}
func (g *fakeGuest) GuestControl(ctx context.Context, script, domain string) ([]byte, error) {
	if g.guestControlFn != nil {
		return g.guestControlFn(ctx, script, domain)
	}
	command := "exec /bin/bash --noprofile --norc -c " + shellescape.Quote(script)
	cmd := g.SSHCommand(ctx, "-T", g.SSHTarget(), "--", command)
	return cmd.Output()
}
func (g *fakeGuest) GuestShared(context.Context, string) (core.GuestSessionReply, bool, error) {
	return core.GuestSessionReply{}, false, nil
}
func (g *fakeGuest) SSHCommand(ctx context.Context, args ...string) *exec.Cmd {
	if g.sshCommandFn != nil {
		return g.sshCommandFn(ctx, args...)
	}
	return exec.CommandContext(ctx, "false")
}
func (g *fakeGuest) SSHCommandWithForwarding(ctx context.Context, args ...string) *exec.Cmd {
	return g.SSHCommand(ctx, args...)
}
func (g *fakeGuest) SSHTarget() string {
	return "cage-vm"
}
func (g *fakeGuest) LinuxTemplate(string) (string, error)   { return "", nil }
func (g *fakeGuest) LinuxPathHasPrefix(string, string) bool { return false }
func (g *fakeGuest) RunMaintenanceScript(context.Context, string, io.Writer, io.Writer) error {
	return nil
}
func (g *fakeGuest) InspectVMLayout() (bool, bool) {
	if g.inspectHook != nil {
		return g.inspectHook()
	}
	return g.sharesOK, true
}
func (g *fakeGuest) Credentials() core.GuestCredentials { return core.GuestCredentials{} }
func (g *fakeGuest) EnvironmentDir() string             { return core.EnvironmentWorkspace(g.profile) }
func (g *fakeGuest) InstanceDir() string {
	return filepath.Join(g.profile, "state", "lima", cage.InstanceName(g.profile, g.EnvironmentDir()))
}
func (g *fakeGuest) Workspace() string { return "" }

type fakeProxy struct {
	core.ProxyGateController
	closedReason string
}

func (p *fakeProxy) CloseProxyGate(reason string) error { p.closedReason = reason; return nil }

type fakeBrowser struct {
	core.BrowserController
	action func(context.Context, string, any) ([]byte, error)
}

func (b *fakeBrowser) BrowserAction(ctx context.Context, act string, body any) ([]byte, error) {
	if b.action != nil {
		return b.action(ctx, act, body)
	}
	return []byte(`{"tabs":[]}`), nil
}

type fakeTerminals struct {
	core.TerminalInspector
	sessions []map[string]any
}

func (t *fakeTerminals) TerminalSnapshots() []map[string]any { return t.sessions }

type fakeMobile struct {
	core.MobileCoordinator
	idleErr error
}

func (m *fakeMobile) CheckFoldersIdle(context.Context, []string, []string, bool) error {
	return m.idleErr
}

type projectsHarness struct {
	profile  string
	origin   string
	session  string
	token    string
	rt       *fakeRuntime
	prefs    *fakePrefs
	auth     *fakeAuth
	jobs     *fakeJobs
	guest    *fakeGuest
	proxy    *fakeProxy
	browser  *fakeBrowser
	terminal *fakeTerminals
	mobile   *fakeMobile
	service  *Service
	engine   *gin.Engine
}

func newProjectsHarness(t *testing.T) *projectsHarness {
	t.Helper()
	gin.SetMode(gin.TestMode)
	profile := t.TempDir()
	origin := "http://localhost:23456"
	session := core.RandomToken()
	token := core.RandomToken()
	rt := newFakeRuntime(profile, origin)
	prefs := &fakePrefs{profile: profile}
	auth := &fakeAuth{origin: origin, session: session, token: token}
	jobs := &fakeJobs{}
	guest := &fakeGuest{rt: rt, profile: profile, sharesOK: true}
	proxy := &fakeProxy{}
	browser := &fakeBrowser{}
	terminal := &fakeTerminals{}
	mobile := &fakeMobile{}
	svc := New(Deps{
		Runtime:  rt,
		Prefs:    prefs,
		Auth:     auth,
		Jobs:     jobs,
		Guest:    guest,
		Proxy:    proxy,
		Browser:  browser,
		Terminal: terminal,
		Mobile:   mobile,
		Profile:  profile,
	})
	t.Cleanup(func() { _ = svc.Close(); rt.lifetimeCancel() })

	e := gin.New()
	e.Use(
		core.HostCheck(origin),
		core.OriginCheck(origin),
		core.SessionAuth(core.SessionCookieName(origin), session),
		core.PlatformGuard(core.PlatformGuardConfig{
			BeginActivity:  rt.BeginActivity,
			HasTrustedView: auth.HasTrustedView,
		}),
	)
	reg := openapi.NewRegistry("cage", "test")
	svc.RegisterRoutes(reg)
	reg.Mount(e)

	return &projectsHarness{
		profile:  profile,
		origin:   origin,
		session:  session,
		token:    token,
		rt:       rt,
		prefs:    prefs,
		auth:     auth,
		jobs:     jobs,
		guest:    guest,
		proxy:    proxy,
		browser:  browser,
		terminal: terminal,
		mobile:   mobile,
		service:  svc,
		engine:   e,
	}
}

func (h *projectsHarness) request(method, target, origin, body string, withCookie bool) *httptest.ResponseRecorder {
	return h.requestContext(context.Background(), method, target, origin, body, withCookie, false)
}

func (h *projectsHarness) trustedRequest(method, target string, body []byte) *httptest.ResponseRecorder {
	return h.requestContext(context.Background(), method, target, h.origin, string(body), true, true)
}

func (h *projectsHarness) requestContext(ctx context.Context, method, target, origin, body string, withCookie, withTrustedView bool) *httptest.ResponseRecorder {
	r := httptest.NewRequestWithContext(ctx, method, h.origin+target, strings.NewReader(body))
	r.Header.Set("Content-Type", "application/json")
	if origin != "" {
		r.Header.Set("Origin", origin)
	}
	if withCookie {
		r.AddCookie(&http.Cookie{Name: core.SessionCookieName(h.origin), Value: h.session})
	}
	if withTrustedView {
		r.AddCookie(&http.Cookie{Name: h.auth.CookieName() + "-desktop", Value: core.TrustedViewProof(h.token)})
	}
	w := httptest.NewRecorder()
	h.engine.ServeHTTP(w, r)
	return w
}

func awaitJobSignal(t *testing.T, ch <-chan struct{}) {
	t.Helper()
	select {
	case <-ch:
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for signal")
	}
}

func isolatedGitConfig(t *testing.T) string {
	t.Helper()
	path := filepath.Join(t.TempDir(), "gitconfig")
	t.Setenv("GIT_CONFIG_GLOBAL", path)
	return path
}

func TestProjectSelectionKeepsExistingSharesAndPersistsGrants(t *testing.T) {
	h := newProjectsHarness(t)
	h.rt.SetReady(true)
	h.prefs.SaveWorkspace(h.guest.EnvironmentDir())
	a, _ := filepath.EvalSymlinks(t.TempDir())
	b, _ := filepath.EvalSymlinks(t.TempDir())
	h.service.projectShares = map[string]*projectShare{a: {done: make(chan struct{})}, b: {done: make(chan struct{})}}
	for _, dir := range []string{a, b, a} {
		body, _ := json.Marshal(OpenProjectRequest{Workspace: dir, Add: true, Activate: true})
		if w := h.request(http.MethodPost, "/api/projects/open", h.origin, string(body), true); w.Code != http.StatusOK {
			t.Fatalf("open %q failed: %d %s", dir, w.Code, w.Body.String())
		}
		if h.prefs.Workspace() != dir {
			t.Fatalf("workspace not activated: %q want %q", h.prefs.Workspace(), dir)
		}
		if !h.rt.IsReady() || h.service.ProjectShareCount() != 2 {
			t.Fatal("project selection mutated readiness or closed existing shares")
		}
	}
	var saved sharedProjects
	data, err := os.ReadFile(filepath.Join(h.profile, "projects.json"))
	if err != nil || json.Unmarshal(data, &saved) != nil || len(saved.Paths) != 2 {
		t.Fatal("explicitly opened projects were not persisted uniquely", err, string(data))
	}
	badBody, _ := json.Marshal(OpenProjectRequest{Workspace: h.profile, Add: true, Activate: true})
	if w := h.request(http.MethodPost, "/api/projects/open", h.origin, string(badBody), true); w.Code != http.StatusBadRequest {
		t.Fatal("private directory accepted as a project", w.Code)
	}
	if h.service.workspace() != a || !h.rt.IsReady() {
		t.Fatal("failed project selection changed the active workspace")
	}
}

func TestLiveProjectTransportConfinesReadsAndAllowsGitWrites(t *testing.T) {
	parent := t.TempDir()
	root := filepath.Join(parent, "project")
	if err := os.MkdirAll(filepath.Join(root, ".git"), 0700); err != nil {
		t.Fatal(err)
	}
	outside := filepath.Join(parent, "secret")
	if err := os.WriteFile(outside, []byte("private"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(parent, filepath.Join(root, "escape")); err != nil {
		t.Fatal(err)
	}
	server, conn := net.Pipe()
	done := make(chan struct{})
	go func() {
		defer close(done)
		_ = reversesshfs.ServeConfined(server, root, false, nil)
	}()
	client, err := sftp.NewClientPipe(conn, conn)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = client.Close(); _ = conn.Close(); <-done }()
	file, err := client.Create(filepath.Join(root, "note.txt"))
	if err != nil {
		t.Fatal(err)
	}
	if _, err = file.Write([]byte("shared")); err != nil {
		t.Fatal(err)
	}
	_ = file.Close()
	data, err := os.ReadFile(filepath.Join(root, "note.txt"))
	if err != nil || string(data) != "shared" {
		t.Fatal("project write did not reach the host")
	}
	for _, p := range []string{outside, filepath.Join(root, "escape", "secret")} {
		f, err := client.Open(p)
		if err == nil {
			_ = f.Close()
			t.Fatalf("read escaped selected project: %s", p)
		}
	}
	if err := exerciseProjectGitWrites(client, filepath.ToSlash(root)); err != nil {
		t.Fatal(err)
	}
	f, err := client.Open(filepath.Join(root, "note.txt"))
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()
	got, err := io.ReadAll(f)
	if err != nil || string(got) != "shared" {
		t.Fatal("shared file read failed")
	}
}

// Git writes temporary objects and lock files, then renames or removes them.
func exerciseProjectGitWrites(client *sftp.Client, root string) error {
	for _, dir := range []string{".git/objects/ab", ".git/refs/heads", ".git/logs/refs/heads", ".git/hooks", ".vscode", ".claude", ".hg/store"} {
		if err := client.MkdirAll(root + "/" + dir); err != nil {
			return err
		}
	}
	for _, name := range []string{".git/config", ".git/index", ".git/HEAD", ".git/refs/heads/main", ".git/logs/refs/heads/main", ".git/objects/ab/object", ".git/hooks/pre-commit", ".env", ".vscode/settings.json", ".claude/settings.json", ".hg/store/data", "private.key"} {
		file, err := client.Create(root + "/" + name + ".lock")
		if err != nil {
			return err
		}
		_, err = file.Write([]byte("git-write"))
		closeErr := file.Close()
		if err != nil {
			return err
		}
		if closeErr != nil {
			return closeErr
		}
		if err = client.PosixRename(root+"/"+name+".lock", root+"/"+name); err != nil {
			return err
		}
	}
	return client.Remove(root + "/.git/objects/ab/object")
}

func TestProjectListComesFromSavedDirectories(t *testing.T) {
	h := newProjectsHarness(t)
	var expected []string
	for i := 0; i < 15; i++ {
		path := t.TempDir()
		if err := h.service.rememberSharedProject(path); err != nil {
			t.Fatal(err)
		}
		expected = append(expected, path)
	}
	if err := h.service.rememberSharedProject(expected[2]); err != nil {
		t.Fatal(err)
	}
	reloaded := New(Deps{
		Runtime: newFakeRuntime(h.profile, h.origin),
		Prefs:   &fakePrefs{profile: h.profile, prefs: core.Preferences{Workspace: expected[2]}},
		Profile: h.profile,
	})
	paths, err := reloaded.ProjectPaths()
	if err != nil || !slices.Equal(paths, expected) {
		t.Fatalf("saved project list was truncated, reordered, or lost: %v %v", paths, err)
	}
}

func TestRestoreProjectSharesReportsTheFailedDirectoryAndReason(t *testing.T) {
	h := newProjectsHarness(t)
	connected, _ := filepath.EvalSymlinks(t.TempDir())
	executable, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	executable, err = filepath.EvalSymlinks(executable)
	if err != nil {
		t.Fatal(err)
	}
	blocked := filepath.Dir(executable)
	h.prefs.prefs.Workspace = connected
	h.service.projectShares = map[string]*projectShare{connected: {done: make(chan struct{})}}
	for _, path := range []string{blocked, connected} {
		if err := h.service.rememberSharedProject(path); err != nil {
			t.Fatal(err)
		}
	}
	h.service.RestoreProjectShares()
	errs := h.service.ProjectErrors()
	if len(errs) != 1 || errs[0].Path != blocked || !strings.Contains(errs[0].Message, "正在运行的工作台程序") {
		t.Fatalf("failure did not identify the blocked project and executable protection: %+v", errs)
	}
	if h.service.projectShares[connected] == nil {
		t.Fatal("one failed directory disconnected a healthy project")
	}
}

func TestProjectReconnectClearsOnlyItsOwnWarning(t *testing.T) {
	h := newProjectsHarness(t)
	connected, _ := filepath.EvalSymlinks(t.TempDir())
	parent, _ := filepath.EvalSymlinks(t.TempDir())
	missing := filepath.Join(parent, "missing")
	h.service.projectErrors = []core.ProjectShareError{
		{Path: connected, Message: "previous connection failed"},
		{Path: missing, Message: "directory unavailable"},
	}
	h.service.projectShares = map[string]*projectShare{connected: {done: make(chan struct{})}}
	if err := h.service.EnsureProjectShare(missing); err == nil || len(h.service.ProjectErrors()) != 2 {
		t.Fatal("a failed reconnect cleared a warning")
	}
	if err := h.service.EnsureProjectShare(connected); err != nil {
		t.Fatal(err)
	}
	errs := h.service.ProjectErrors()
	if len(errs) != 1 || errs[0].Path != missing {
		t.Fatalf("reconnect did not preserve the other directory's warning: %+v", errs)
	}
	if err := os.Mkdir(missing, 0700); err != nil {
		t.Fatal(err)
	}
	h.service.projectShares[missing] = &projectShare{done: make(chan struct{})}
	if err := h.service.EnsureProjectShare(missing); err != nil || len(h.service.ProjectErrors()) != 0 {
		t.Fatalf("successful reconnect left a stale warning: %v, %+v", err, h.service.ProjectErrors())
	}
}

func TestProjectActionsResolveExplicitDirectoryWithoutSwitchingProject(t *testing.T) {
	h := newProjectsHarness(t)
	a, _ := filepath.EvalSymlinks(t.TempDir())
	b, _ := filepath.EvalSymlinks(t.TempDir())
	h.prefs.prefs.Workspace = b
	h.rt.SetReady(true)
	if err := h.service.rememberSharedProject(a); err != nil {
		t.Fatal(err)
	}
	h.service.projectShares = map[string]*projectShare{a: {done: make(chan struct{})}}
	resolved, err := h.service.ConnectProject(a, false)
	if err != nil || resolved != a || h.service.workspace() != b {
		t.Fatalf("explicit project resolve mutated workspace: resolved=%q err=%v active=%q", resolved, err, h.service.workspace())
	}
	if got := h.service.CLIWorkspace(a); got != linuxProjectPath("/home/devuser", a) {
		t.Fatalf("unexpected CLI workspace: %q", got)
	}
	for _, unshared := range []string{t.TempDir(), h.profile} {
		if _, err := h.service.ProjectWorkspace(unshared); err == nil {
			t.Fatalf("unopened directory accepted: %q", unshared)
		}
	}
	if h.service.workspace() != b {
		t.Fatal("rejected lookup changed active workspace")
	}
}

func TestGuardedWritesBlockGitHooks(t *testing.T) {
	t.Setenv("AGENT_VM_GUARDED_WRITES", "deny")
	stateDir := t.TempDir()
	g, err := guard.Load(stateDir, "test-vm")
	if err != nil {
		t.Fatal(err)
	}
	prev := reversesshfs.Guard
	reversesshfs.Guard = g.Allow
	t.Cleanup(func() { reversesshfs.Guard = prev })

	root := t.TempDir()
	if err := os.MkdirAll(filepath.Join(root, ".git", "hooks"), 0700); err != nil {
		t.Fatal(err)
	}
	server, conn := net.Pipe()
	done := make(chan struct{})
	go func() {
		defer close(done)
		_ = reversesshfs.ServeConfinedVirtual(server, root, false, nil)
	}()
	client, err := sftp.NewClientPipe(conn, conn)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = client.Close(); _ = conn.Close(); <-done }()

	if _, err := client.Create("/.git/hooks/pre-commit"); err == nil {
		t.Fatal("guarded .git/hooks/pre-commit write was allowed")
	}
	file, err := client.Create("/normal.txt")
	if err != nil {
		t.Fatalf("ordinary project file blocked: %v", err)
	}
	_, _ = file.Write([]byte("ok"))
	_ = file.Close()
}

func TestProjectPathHelpersUseNormalizedEquality(t *testing.T) {
	if !equalProjectPath("/tmp/demo/", "/tmp/demo") {
		t.Fatal("equalProjectPath should normalize trailing slash")
	}
	if !containsProjectPath([]string{"/tmp/alpha", "/tmp/beta"}, "/tmp/beta/") {
		t.Fatal("containsProjectPath should match normalized path")
	}
	base := t.TempDir()
	proj := filepath.Join(base, "Project")
	child := filepath.Join(proj, "Sub", "Nested")
	sibling := filepath.Join(base, "Project-Other")
	for _, dir := range []string{child, sibling} {
		if err := os.MkdirAll(dir, 0o700); err != nil {
			t.Fatal(err)
		}
	}
	if rel, ok := strictRelativeSubpath(proj, child); !ok || rel != "Sub/Nested" {
		t.Fatalf("strictRelativeSubpath valid child = (%q, %v), want (Sub/Nested, true)", rel, ok)
	}
	if rel, ok := strictRelativeSubpath(proj, proj); ok || rel != "" {
		t.Fatalf("strictRelativeSubpath identical path = (%q, %v), want (\"\", false)", rel, ok)
	}
	if rel, ok := strictRelativeSubpath(proj, sibling); ok || rel != "" {
		t.Fatalf("strictRelativeSubpath sibling prefix = (%q, %v), want (\"\", false)", rel, ok)
	}
	prevWin, prevNoCase := paths.Windows, paths.NoCase
	paths.Windows = func() bool { return true }
	paths.NoCase = func() bool { return true }
	t.Cleanup(func() {
		paths.Windows = prevWin
		paths.NoCase = prevNoCase
	})
	if !equalProjectPath(`c:\Users\Dev\Proj`, `C:/users/dev/proj`) {
		t.Fatal("equalProjectPath should match Windows paths case-insensitively")
	}
	// On case-insensitive host FS (macOS/Windows), mixed-case lookup resolves and matches.
	lowerProj := filepath.Join(base, "project")
	if _, err := os.Stat(lowerProj); err == nil {
		if rel, ok := strictRelativeSubpath(lowerProj, child); !ok || rel != "Sub/Nested" {
			t.Fatalf("strictRelativeSubpath case-insensitive child = (%q, %v), want (Sub/Nested, true)", rel, ok)
		}
	}
}

func TestSSHFSHostReadonlyNamesBlockGitWritesAndRenameImmediately(t *testing.T) {
	root := t.TempDir()
	for _, dir := range []string{
		filepath.Join(root, ".git", "hooks"),
		filepath.Join(root, ".git", "modules", "sub", "hooks"),
		filepath.Join(root, ".hg"),
	} {
		if err := os.MkdirAll(dir, 0o700); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.WriteFile(filepath.Join(root, ".git", "config"), []byte("[core]\n"), 0o600); err != nil {
		t.Fatal(err)
	}

	server, conn := net.Pipe()
	done := make(chan struct{})
	go func() {
		defer close(done)
		_ = reversesshfs.ServeConfinedVirtual(server, root, false, slices.Clone(mounts.BaseNames))
	}()
	client, err := sftp.NewClientPipe(conn, conn)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = client.Close(); _ = conn.Close(); <-done }()

	// Host-side readonlyNames must immediately reject .git writes, nested submodule hook writes, and .git renames.
	for _, forbidden := range []string{
		"/.git/hooks/pre-commit",
		"/.git/config",
		"/.git/modules/sub/hooks/post-checkout",
		"/.hg/hgrc",
	} {
		if f, err := client.Create(forbidden); err == nil {
			_ = f.Close()
			t.Fatalf("host-side sshfs readonlyNames allowed write to %s", forbidden)
		}
	}
	if err := client.PosixRename("/.git", "/.git.orig"); err == nil {
		t.Fatal("host-side sshfs readonlyNames allowed renaming .git")
	}

	// Regular project files remain writable.
	f, err := client.Create("/app.txt")
	if err != nil {
		t.Fatalf("regular file create failed: %v", err)
	}
	_, _ = f.Write([]byte("ok"))
	_ = f.Close()
}
