package terminal

import (
	"bufio"
	"context"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/sylvinus/agent-vm/internal/guestos"
	"github.com/sylvinus/agent-vm/internal/workbench/core"
	"github.com/sylvinus/agent-vm/internal/workbench/openapi"
)

type fakeRuntime struct {
	mu             sync.Mutex
	profile        string
	origin         string
	ready          bool
	closing        bool
	vmRunning      bool
	creds          core.GuestCredentials
	windowsGuest   *guestos.WindowsProfile
	macosGuest     *guestos.MacOSProfile
	op             sync.Mutex
	lifetimeCtx    context.Context
	lifetimeCancel context.CancelFunc
}

func newFakeRuntime(profile, origin string) *fakeRuntime {
	ctx, cancel := context.WithCancel(context.Background())
	return &fakeRuntime{
		profile:        profile,
		origin:         origin,
		ready:          true,
		vmRunning:      true,
		creds:          core.GuestCredentials{Token: "guest-token"},
		lifetimeCtx:    ctx,
		lifetimeCancel: cancel,
	}
}

func (r *fakeRuntime) Profile() string                                       { return r.profile }
func (r *fakeRuntime) ConfigPath() string                                    { return filepath.Join(r.profile, "config.json") }
func (r *fakeRuntime) Exe() string                                           { return "/usr/local/bin/cage" }
func (r *fakeRuntime) Origin() string                                        { r.mu.Lock(); defer r.mu.Unlock(); return r.origin }
func (r *fakeRuntime) setOrigin(o string)                                    { r.mu.Lock(); r.origin = o; r.mu.Unlock() }
func (r *fakeRuntime) InstanceID() string                                    { return core.RandomToken() }
func (r *fakeRuntime) IsReady() bool                                         { r.mu.Lock(); defer r.mu.Unlock(); return r.ready }
func (r *fakeRuntime) SetReady(v bool)                                       { r.mu.Lock(); r.ready = v; r.mu.Unlock() }
func (r *fakeRuntime) IsClosing() bool                                       { r.mu.Lock(); defer r.mu.Unlock(); return r.closing }
func (r *fakeRuntime) SetClosing(v bool)                                     { r.mu.Lock(); r.closing = v; r.mu.Unlock() }
func (r *fakeRuntime) IsVMRunning() bool                                     { r.mu.Lock(); defer r.mu.Unlock(); return r.vmRunning }
func (r *fakeRuntime) IsClientOnly() bool                                    { return false }
func (r *fakeRuntime) IsDesktopEntry() bool                                  { return false }
func (r *fakeRuntime) LocalVMStorage() bool                                  { return true }
func (r *fakeRuntime) StorageRecoveryRequired() bool                         { return false }
func (r *fakeRuntime) MacSetupPending() bool                                 { return false }
func (r *fakeRuntime) IsGuestUpdateRequired() bool                           { return false }
func (r *fakeRuntime) GuestCredentials() core.GuestCredentials               { return r.creds }
func (r *fakeRuntime) ToolsNetworkAllowed() bool                             { return false }
func (r *fakeRuntime) DesktopKey() ([]byte, error)                           { return nil, nil }
func (r *fakeRuntime) WindowsCapabilities() (map[string]bool, string, bool)  { return nil, "", false }
func (r *fakeRuntime) WindowsRemoteHome() string                             { return "" }
func (r *fakeRuntime) RefreshWindowsComponents()                             {}
func (r *fakeRuntime) MacOSProfile() *guestos.MacOSProfile                   { r.mu.Lock(); defer r.mu.Unlock(); return r.macosGuest }
func (r *fakeRuntime) WindowsProfile() *guestos.WindowsProfile               { r.mu.Lock(); defer r.mu.Unlock(); return r.windowsGuest }
func (r *fakeRuntime) OpLocker() core.TryLocker                              { return &r.op }
func (r *fakeRuntime) OpTryLock() bool                                       { return r.op.TryLock() }
func (r *fakeRuntime) OpUnlock()                                             { r.op.Unlock() }
func (r *fakeRuntime) SafetyLocker() sync.Locker                             { return &sync.Mutex{} }
func (r *fakeRuntime) LifetimeContext() context.Context                      { return r.lifetimeCtx }
func (r *fakeRuntime) ControlContext() (context.Context, context.CancelFunc) { return context.WithCancel(r.lifetimeCtx) }
func (r *fakeRuntime) BeginActivity(parent context.Context) (context.Context, func(), error) {
	if r.IsClosing() {
		return nil, nil, core.ErrJobsClosed
	}
	ctx, cancel := context.WithCancel(parent)
	stop := context.AfterFunc(r.lifetimeCtx, cancel)
	return ctx, func() { stop(); cancel() }, nil
}
func (r *fakeRuntime) SetMacSetupProjectsChecked(time.Time) {}
func (r *fakeRuntime) NetworkMonitorDone() <-chan struct{}  { return nil }
func (r *fakeRuntime) IncProjectOperationWaiters()          {}
func (r *fakeRuntime) DecProjectOperationWaiters()          {}
func (r *fakeRuntime) LockProjectOperation(context.Context) bool {
	return false
}
func (r *fakeRuntime) Shutdown() { r.SetClosing(true); r.lifetimeCancel() }

type fakePrefs struct {
	mu      sync.Mutex
	command string
	ws      string
}

func (p *fakePrefs) GetPreferences() core.Preferences {
	return core.Preferences{Workspace: p.Workspace(), ClaudeTerminalCommand: p.ClaudeTerminalCommand()}
}
func (p *fakePrefs) Workspace() string             { p.mu.Lock(); defer p.mu.Unlock(); return p.ws }
func (p *fakePrefs) SetClientWorkspace(ws string)  { p.mu.Lock(); p.ws = ws; p.mu.Unlock() }
func (p *fakePrefs) SaveWorkspace(ws string) error { p.SetClientWorkspace(ws); return nil }
func (p *fakePrefs) BrowserHomeURL() string        { return core.DefaultBrowserHomeURL }
func (p *fakePrefs) SaveBrowserHomeURL(string) error {
	return nil
}
func (p *fakePrefs) ClaudeTerminalCommand() string {
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.command == "" {
		return "claude"
	}
	return p.command
}

type fakeGuestAPI struct {
	fn func(context.Context, string, string, string, []byte) ([]byte, error)
}

func (g *fakeGuestAPI) GuestAPI(ctx context.Context, method, path string, body []byte) ([]byte, error) {
	return g.GuestAPIWithToken(ctx, "", method, path, body)
}
func (g *fakeGuestAPI) GuestAPIWithToken(ctx context.Context, token, method, path string, body []byte) ([]byte, error) {
	if g.fn != nil {
		return g.fn(ctx, token, method, path, body)
	}
	return nil, errors.New("guest api unavailable")
}

type fakeAccounts struct {
	core.AccountManager
	mu         sync.Mutex
	calls      int
	selectHook func(command, requested string, login bool, workspace string) (core.ClaudeSelection, error)
}

func (a *fakeAccounts) SelectTerminalClaudeAccount(command, requested string, login bool, workspace string) (core.ClaudeSelection, error) {
	a.mu.Lock()
	a.calls++
	hook := a.selectHook
	a.mu.Unlock()
	if hook != nil {
		return hook(command, requested, login, workspace)
	}
	return core.ClaudeSelection{}, nil
}

type fakeProjects struct {
	core.ProjectResolver
}

func (p *fakeProjects) CLIWorkspace(raw string) string { return core.GuestPath(raw) }
func (p *fakeProjects) ConnectProject(ws string, _ bool) (string, error) {
	return ws, nil
}
func (p *fakeProjects) ProjectAdditionalDirectories(string) ([]string, error) { return nil, nil }

type fakeMobile struct {
	core.MobileCoordinator
}

func (m *fakeMobile) TerminalSummaries() []map[string]any { return nil }

type terminalHarness struct {
	profile  string
	origin   string
	session  string
	token    string
	rt       *fakeRuntime
	prefs    *fakePrefs
	guestAPI *fakeGuestAPI
	accounts *fakeAccounts
	service  *Service
	engine   *gin.Engine
}

func newTerminalHarness(t *testing.T) *terminalHarness {
	t.Helper()
	gin.SetMode(gin.TestMode)
	profile := t.TempDir()
	origin := "http://localhost:34567"
	session := core.RandomToken()
	token := core.RandomToken()
	rt := newFakeRuntime(profile, origin)
	prefs := &fakePrefs{}
	guestAPI := &fakeGuestAPI{}
	accounts := &fakeAccounts{}
	svc := New(Deps{
		Runtime:  rt,
		Prefs:    prefs,
		GuestAPI: guestAPI,
		Projects: &fakeProjects{},
		Accounts: accounts,
		Mobile:   &fakeMobile{},
		Profile:  profile,
		Origin:   origin,
	})
	t.Cleanup(func() { rt.lifetimeCancel(); _ = svc.Close() })
	h := &terminalHarness{
		profile:  profile,
		origin:   origin,
		session:  session,
		token:    token,
		rt:       rt,
		prefs:    prefs,
		guestAPI: guestAPI,
		accounts: accounts,
		service:  svc,
	}
	h.setOrigin(origin)
	return h
}

func (h *terminalHarness) setOrigin(origin string) {
	h.origin = origin
	h.service.deps.Origin = origin
	h.rt.setOrigin(origin)
	e := gin.New()
	e.Use(
		core.HostCheck(origin),
		core.OriginCheck(origin),
		core.SessionAuth(core.SessionCookieName(origin), h.session),
		core.PlatformGuard(core.PlatformGuardConfig{
			HasWindowsGuest: h.rt.WindowsProfile() != nil,
			BeginActivity:   h.rt.BeginActivity,
			HasTrustedView: func(c *gin.Context) bool {
				return core.HasTrustedView(c.Request, origin, h.token)
			},
		}),
	)
	reg := openapi.NewRegistry("cage", "test")
	h.service.RegisterRoutes(reg)
	reg.Mount(e)
	h.engine = e
}

func newManager(t *testing.T) *Service {
	t.Helper()
	svc := New(Deps{Profile: t.TempDir()})
	t.Cleanup(func() { _ = svc.Close() })
	return svc
}

func (s *Service) start(cmd *exec.Cmd, workspace, kind string) (*TerminalSession, error) {
	return s.startSession(cmd, workspace, kind, core.ClaudeSelection{}, nil)
}

// This subprocess uses the same platform PTY implementation as workbench SSH.
func TestTerminalServiceChild(t *testing.T) {
	if os.Getenv("CAGE_TERMINAL_SERVICE_CHILD") != "1" {
		return
	}
	fmt.Println("terminal-ready")
	if os.Getenv("CAGE_TERMINAL_SERVICE_MODE") == "blocked-input" {
		time.Sleep(24 * time.Hour)
		os.Exit(0)
	}
	input := bufio.NewScanner(os.Stdin)
	for input.Scan() {
		line := input.Text()
		fmt.Println("child:" + line)
		if line == "exit" {
			os.Exit(0)
		}
	}
	os.Exit(0)
}

func terminalChildCommand(mode string) *exec.Cmd {
	cmd := exec.Command(os.Args[0], "-test.run=^TestTerminalServiceChild$")
	cmd.Env = append(os.Environ(), "CAGE_TERMINAL_SERVICE_CHILD=1", "CAGE_TERMINAL_SERVICE_MODE="+mode)
	return cmd
}

func terminalInputLine(text string) string {
	if runtime.GOOS == "windows" {
		return text + "\r"
	}
	return text + "\n"
}

func awaitTerminalSignal(t *testing.T, done <-chan struct{}) {
	t.Helper()
	select {
	case <-done:
	case <-time.After(10 * time.Second):
		t.Fatal("terminal did not finish")
	}
}

func readTerminalUntil(t *testing.T, sub *terminalSubscription, needle string) string {
	t.Helper()
	text := string(sub.History)
	sub.History = nil
	deadline := time.After(10 * time.Second)
	for !strings.Contains(text, needle) {
		select {
		case chunk, ok := <-sub.Output:
			if !ok {
				t.Fatalf("terminal ended before %q: %q", needle, text)
			}
			text += string(chunk)
		case <-deadline:
			t.Fatalf("terminal did not produce %q: %q", needle, text)
		}
	}
	return text
}

func TestTerminalServiceReconnectKeepsRealProcess(t *testing.T) {
	manager := newManager(t)
	session, err := manager.start(terminalChildCommand("echo"), "/project", "shell")
	if err != nil {
		t.Fatal(err)
	}
	first := session.subscribe()
	readTerminalUntil(t, first, "terminal-ready")
	if _, err := io.WriteString(session.file, terminalInputLine("one")); err != nil {
		t.Fatal(err)
	}
	readTerminalUntil(t, first, "child:one")
	first.Close()
	if !manager.HasLiveTerminals() {
		t.Fatal("detaching viewer ended terminal process")
	}
	if _, err := io.WriteString(session.file, terminalInputLine("two")); err != nil {
		t.Fatal(err)
	}
	second := session.subscribe()
	defer second.Close()
	text := readTerminalUntil(t, second, "child:two")
	if !strings.Contains(text, "child:one") {
		t.Fatalf("reconnection lost history: %q", text)
	}
	if _, err := io.WriteString(session.file, terminalInputLine("exit")); err != nil {
		t.Fatal(err)
	}
	awaitTerminalSignal(t, session.done)
	if manager.HasLiveTerminals() || !session.Summary()["closed"].(bool) {
		t.Fatal("process exit was not published")
	}
	if err := session.file.Wait(); err != nil {
		t.Fatalf("child was killed instead of exiting normally: %v", err)
	}
}

func TestTerminalCloseUnblocksRealPTYInput(t *testing.T) {
	manager := newManager(t)
	session, err := manager.start(terminalChildCommand("blocked-input"), "/project", "shell")
	if err != nil {
		t.Fatal(err)
	}
	sub := session.subscribe()
	defer sub.Close()
	readTerminalUntil(t, sub, "terminal-ready")
	if err := session.file.Resize(120, 40); err != nil {
		t.Fatal(err)
	}
	writeStarted, writeDone := make(chan struct{}), make(chan struct{})
	go func() {
		close(writeStarted)
		_, _ = io.WriteString(session.file, strings.Repeat("input\n", 1<<20))
		close(writeDone)
	}()
	awaitTerminalSignal(t, writeStarted)
	select {
	case <-writeDone:
		t.Fatal("PTY input unexpectedly drained without a reader")
	case <-time.After(20 * time.Millisecond):
	}
	closed := make(chan struct{})
	go func() { _ = manager.Close(); close(closed) }()
	awaitTerminalSignal(t, closed)
	awaitTerminalSignal(t, writeDone)
	awaitTerminalSignal(t, session.done)
	if manager.HasLiveTerminals() {
		t.Fatal("close returned while terminal was live")
	}
}

func TestTerminalManagerClosesConcurrentCreation(t *testing.T) {
	manager := newManager(t)
	begin, created, closed := make(chan struct{}), make(chan struct{}), make(chan struct{})
	var session *TerminalSession
	var createErr error
	go func() {
		<-begin
		session, createErr = manager.start(terminalChildCommand("blocked-input"), "/project", "shell")
		close(created)
	}()
	go func() { <-begin; _ = manager.Close(); close(closed) }()
	close(begin)
	awaitTerminalSignal(t, created)
	awaitTerminalSignal(t, closed)
	if createErr != nil && !errors.Is(createErr, core.ErrTerminalsClosed) {
		t.Fatal(createErr)
	}
	if session != nil {
		awaitTerminalSignal(t, session.done)
	}
	if manager.HasLiveTerminals() {
		t.Fatal("concurrent create published a live session after close")
	}
	if _, err := manager.start(terminalChildCommand("echo"), "", "shell"); !errors.Is(err, core.ErrTerminalsClosed) {
		t.Fatalf("closed manager accepted a process: %v", err)
	}
}

func TestTerminalManagerStopAllowsLaterTerminals(t *testing.T) {
	manager := newManager(t)
	first, err := manager.start(terminalChildCommand("blocked-input"), "/first", "shell")
	if err != nil {
		t.Fatal(err)
	}
	manager.CloseAll()
	awaitTerminalSignal(t, first.done)
	if manager.GetTerminal(first.id) == nil || manager.HasLiveTerminals() {
		t.Fatal("stop discarded closed history or kept process alive")
	}
	second, err := manager.start(terminalChildCommand("blocked-input"), "/second", "claude")
	if err != nil {
		t.Fatal(err)
	}
	if second.title != "Claude 2" {
		t.Fatalf("terminal numbering reset: %s", second.title)
	}
	manager.Remove(second.id)
	awaitTerminalSignal(t, second.done)
	if manager.GetTerminal(second.id) != nil {
		t.Fatal("removed terminal remained visible")
	}
}

type controlledTerminal struct {
	reader      *io.PipeReader
	writer      *io.PipeWriter
	killed      chan struct{}
	waitStarted chan struct{}
	waitRelease chan struct{}
	killOnce    sync.Once
}

func newControlledSession() (*TerminalSession, *controlledTerminal) {
	reader, writer := io.Pipe()
	file := &controlledTerminal{reader: reader, writer: writer, killed: make(chan struct{}), waitStarted: make(chan struct{}), waitRelease: make(chan struct{})}
	session := newTerminalSession(file)
	go session.run()
	return session, file
}
func (f *controlledTerminal) Read(data []byte) (int, error)  { return f.reader.Read(data) }
func (f *controlledTerminal) Write(data []byte) (int, error) { return len(data), nil }
func (f *controlledTerminal) Resize(uint16, uint16) error    { return nil }
func (f *controlledTerminal) Kill() error                    { f.killOnce.Do(func() { close(f.killed) }); return nil }
func (f *controlledTerminal) Wait() error                    { close(f.waitStarted); <-f.waitRelease; return nil }
func (f *controlledTerminal) Close() error                   { _ = f.writer.Close(); return f.reader.Close() }

func TestTerminalEOFReapsProcessBeforeSessionCompletes(t *testing.T) {
	session, file := newControlledSession()
	sub := session.subscribe()
	_ = file.writer.Close()
	awaitTerminalSignal(t, file.killed)
	awaitTerminalSignal(t, file.waitStarted)
	select {
	case <-session.done:
		t.Fatal("EOF completed session before process was reaped")
	default:
	}
	closed := make(chan struct{})
	go func() { session.close(); close(closed) }()
	select {
	case <-closed:
		t.Fatal("close returned before process Wait")
	default:
	}
	close(file.waitRelease)
	awaitTerminalSignal(t, closed)
	if _, ok := <-sub.Output; ok {
		t.Fatal("session completion did not close subscription")
	}
}

func TestTerminalSlowSubscriberDoesNotBlockOutput(t *testing.T) {
	session, file := newControlledSession()
	t.Cleanup(func() { close(file.waitRelease); session.close() })
	slow := session.subscribe()
	fast := session.subscribe()
	defer fast.Close()
	for i := 0; i < 66; i++ {
		chunk := fmt.Sprintf("output-%02d\n", i)
		if _, err := io.WriteString(file.writer, chunk); err != nil {
			t.Fatal(err)
		}
		readTerminalUntil(t, fast, chunk)
	}
	count := 0
	for range slow.Output {
		count++
	}
	if count != 64 {
		t.Fatalf("slow subscriber retained %d chunks", count)
	}
	fast.Close()
	if session.Summary()["closed"].(bool) {
		t.Fatal("subscription closure ended session")
	}
	reconnected := session.subscribe()
	defer reconnected.Close()
	if !strings.Contains(string(reconnected.History), "output-65") {
		t.Fatal("slow client prevented recording terminal history")
	}
}

func TestTerminalQueuedInputKeepsAdmissionOrder(t *testing.T) {
	manager := newManager(t)
	session, err := manager.start(terminalChildCommand("echo"), "/project", "shell")
	if err != nil {
		t.Fatal(err)
	}
	sub := session.subscribe()
	defer sub.Close()
	readTerminalUntil(t, sub, "terminal-ready")
	for _, line := range []string{"first", "second", "third", "exit"} {
		if err := session.EnqueueInput(context.Background(), terminalInputLine(line)); err != nil {
			t.Fatal(err)
		}
	}
	awaitTerminalSignal(t, session.done)
	reconnected := session.subscribe()
	defer reconnected.Close()
	text := string(reconnected.History)
	previous := -1
	for _, line := range []string{"first", "second", "third", "exit"} {
		index := strings.Index(text, "child:"+line)
		if index <= previous {
			t.Fatalf("queued input lost or reordered %s: %q", line, text)
		}
		previous = index
	}
}

// Keep unused http reference clean across platforms.
var _ = http.MethodGet
