package tailnet

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"os/exec"
	"strings"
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
	ready     bool
	vmRunning bool
	origin    string
	opMu      sync.Mutex
	safetyMu  sync.Mutex
}

func (f *fakeRuntime) Profile() string                                  { return "" }
func (f *fakeRuntime) ConfigPath() string                               { return "" }
func (f *fakeRuntime) Exe() string                                      { return "" }
func (f *fakeRuntime) Origin() string                                   { return f.origin }
func (f *fakeRuntime) InstanceID() string                               { return "" }
func (f *fakeRuntime) IsReady() bool                                    { return f.ready }
func (f *fakeRuntime) SetReady(ready bool)                              { f.ready = ready }
func (f *fakeRuntime) IsClosing() bool                                  { return false }
func (f *fakeRuntime) SetClosing(bool)                                  {}
func (f *fakeRuntime) IsVMRunning() bool                                { return f.vmRunning }
func (f *fakeRuntime) IsClientOnly() bool                               { return false }
func (f *fakeRuntime) IsDesktopEntry() bool                             { return false }
func (f *fakeRuntime) LocalVMStorage() bool                             { return false }
func (f *fakeRuntime) StorageRecoveryRequired() bool                    { return false }
func (f *fakeRuntime) MacSetupPending() bool                            { return false }
func (f *fakeRuntime) IsGuestUpdateRequired() bool                      { return false }
func (f *fakeRuntime) GuestCredentials() core.GuestCredentials          { return core.GuestCredentials{} }
func (f *fakeRuntime) ToolsNetworkAllowed() bool                        { return true }
func (f *fakeRuntime) DesktopKey() ([]byte, error)                      { return nil, nil }
func (f *fakeRuntime) WindowsCapabilities() (map[string]bool, string, bool) { return nil, "", false }
func (f *fakeRuntime) WindowsRemoteHome() string                        { return "" }
func (f *fakeRuntime) RefreshWindowsComponents()                        {}
func (f *fakeRuntime) MacOSProfile() *guestos.MacOSProfile              { return nil }
func (f *fakeRuntime) WindowsProfile() *guestos.WindowsProfile          { return nil }
func (f *fakeRuntime) OpLocker() core.TryLocker                         { return &f.opMu }
func (f *fakeRuntime) OpTryLock() bool                                  { return f.opMu.TryLock() }
func (f *fakeRuntime) OpUnlock()                                        { f.opMu.Unlock() }
func (f *fakeRuntime) SafetyLocker() sync.Locker                        { return &f.safetyMu }
func (f *fakeRuntime) LifetimeContext() context.Context                 { return context.Background() }
func (f *fakeRuntime) ControlContext() (context.Context, context.CancelFunc) {
	return context.WithTimeout(context.Background(), 5*time.Second)
}
func (f *fakeRuntime) BeginActivity(parent context.Context) (context.Context, func(), error) {
	return parent, func() {}, nil
}
func (f *fakeRuntime) SetMacSetupProjectsChecked(time.Time) {}
func (f *fakeRuntime) NetworkMonitorDone() <-chan struct{}  { return nil }
func (f *fakeRuntime) IncProjectOperationWaiters()          {}
func (f *fakeRuntime) DecProjectOperationWaiters()          {}
func (f *fakeRuntime) LockProjectOperation(context.Context) bool {
	return true
}
func (f *fakeRuntime) Shutdown() {}

type fakeJobs struct {
	busy bool
}

func (f *fakeJobs) Launch(c *gin.Context, kind string, run func() error) {
	c.JSON(http.StatusOK, core.Job{ID: "job-1", Kind: kind, Running: true})
}
func (f *fakeJobs) SubmitJob(kind string, run func() error) (core.Job, error) {
	return core.Job{ID: "job-1", Kind: kind}, nil
}
func (f *fakeJobs) Snapshot() core.Job                { return core.Job{Running: f.busy} }
func (f *fakeJobs) Busy() bool                        { return f.busy }
func (f *fakeJobs) SetMessage(string)                 {}
func (f *fakeJobs) OperationContext() context.Context { return context.Background() }
func (f *fakeJobs) ExecutionWriter() io.Writer        { return io.Discard }

type fakeGuestAPI struct {
	handler func(ctx context.Context, method, path string, body []byte) ([]byte, error)
}

func (f *fakeGuestAPI) GuestAPI(ctx context.Context, method, path string, body []byte) ([]byte, error) {
	return f.handler(ctx, method, path, body)
}
func (f *fakeGuestAPI) GuestAPIWithToken(ctx context.Context, _ string, method, path string, body []byte) ([]byte, error) {
	return f.handler(ctx, method, path, body)
}

type fakeGuestExec struct {
	guestFn func(ctx context.Context, command string) ([]byte, error)
}

func (f *fakeGuestExec) Guest(ctx context.Context, command string) ([]byte, error) {
	if f.guestFn != nil {
		return f.guestFn(ctx, command)
	}
	return nil, errors.New("not implemented")
}
func (f *fakeGuestExec) GuestQuick(context.Context, string) ([]byte, error) { return nil, nil }
func (f *fakeGuestExec) GuestControl(context.Context, string, string) ([]byte, error) {
	return nil, nil
}
func (f *fakeGuestExec) GuestShared(context.Context, string) (core.GuestSessionReply, bool, error) {
	return core.GuestSessionReply{}, false, nil
}
func (f *fakeGuestExec) SSHCommand(ctx context.Context, args ...string) *exec.Cmd {
	return exec.CommandContext(ctx, "true", args...)
}
func (f *fakeGuestExec) SSHCommandWithForwarding(ctx context.Context, args ...string) *exec.Cmd {
	return exec.CommandContext(ctx, "true", args...)
}
func (f *fakeGuestExec) MacOSSSHCommand(ctx context.Context, args ...string) *exec.Cmd {
	return exec.CommandContext(ctx, "true", args...)
}
func (f *fakeGuestExec) SSHTarget() string                            { return "lima-test" }
func (f *fakeGuestExec) LinuxTemplate(script string) (string, error)  { return script, nil }
func (f *fakeGuestExec) LinuxPathHasPrefix(string, string) bool       { return false }
func (f *fakeGuestExec) RunMaintenanceScript(context.Context, string, io.Writer, io.Writer) error {
	return nil
}
func (f *fakeGuestExec) RemoteWindowsCLIWorkspace(string) (string, error) { return "", nil }
func (f *fakeGuestExec) InspectVMLayout() (bool, bool)                    { return true, true }
func (f *fakeGuestExec) WindowsStatusHome(context.Context) (string, error) {
	return "", nil
}
func (f *fakeGuestExec) Credentials() core.GuestCredentials { return core.GuestCredentials{} }
func (f *fakeGuestExec) EnvironmentDir() string             { return "" }
func (f *fakeGuestExec) InstanceDir() string                { return "" }
func (f *fakeGuestExec) Workspace() string                  { return "" }

func newTailnetRouter(t *testing.T, svc *Service, origin string) http.Handler {
	t.Helper()
	engine := gin.New()
	engine.Use(
		core.HostCheck(origin),
		core.SecurityHeaders(origin),
		core.OriginCheck(origin),
		core.SessionAuth(core.SessionCookieName(origin), "test-session"),
	)
	reg := openapi.NewRegistry("Test", "1.0.0")
	svc.RegisterRoutes(reg)
	reg.Mount(engine)
	return engine
}

func tailnetRequest(handler http.Handler, method, path, origin, body string, auth bool) *httptest.ResponseRecorder {
	req := httptest.NewRequest(method, "http://localhost:17777"+path, strings.NewReader(body))
	if origin != "" {
		req.Header.Set("Origin", origin)
	}
	if body != "" {
		req.Header.Set("Content-Type", "application/json")
	}
	if auth {
		req.AddCookie(&http.Cookie{Name: core.SessionCookieName("http://localhost:17777"), Value: "test-session"})
	}
	w := httptest.NewRecorder()
	handler.ServeHTTP(w, req)
	return w
}

func TestTailnetAuthorizationURL(t *testing.T) {
	for _, u := range []string{"https://login.tailscale.com/a/abc", "https://login.tailscale.com/c/abc"} {
		if !validTailnetAuthURL(u) {
			t.Fatal(u)
		}
	}
	for _, u := range []string{
		"http://login.tailscale.com/a/abc",
		"https://login.tailscale.com.evil.test/a/abc",
		"https://evil.test/a/abc",
		"https://user@login.tailscale.com/a/abc",
		"https://login.tailscale.com:444/a/abc",
		"javascript:alert(1)",
		"https://login.tailscale.com/admin",
	} {
		if validTailnetAuthURL(u) {
			t.Fatal(u)
		}
	}
}

func TestTailnetBoundaries(t *testing.T) {
	const origin = "http://localhost:17777"
	rt := &fakeRuntime{origin: origin}
	svc := New(Deps{Runtime: rt, Jobs: &fakeJobs{}})
	h := newTailnetRouter(t, svc, origin)

	if w := tailnetRequest(h, http.MethodPost, "/api/tailscale/connect", "https://evil.test", "{}", true); w.Code != http.StatusForbidden {
		t.Fatal(w.Code)
	}
	if w := tailnetRequest(h, http.MethodGet, "/api/tailscale", "", "", false); w.Code != http.StatusUnauthorized {
		t.Fatal(w.Code)
	}
	if w := tailnetRequest(h, http.MethodGet, "/api/tailscale", "", "", true); w.Code != http.StatusConflict {
		t.Fatal(w.Code)
	}
	if w := tailnetRequest(h, http.MethodPost, "/api/tailscale/unknown-action", origin, "{}", true); w.Code != http.StatusNotFound {
		t.Fatal(w.Code)
	}
	for _, path := range []string{"/api/tailscale", "/api/tailscale/login", "/api/tailscale/add-key", "/api/tailscale/open-service"} {
		if !core.MacOSWorkbenchRoute(path) || !core.WindowsWorkbenchRoute(path) {
			t.Fatal(path)
		}
	}
}

func TestTailnetGuestContract(t *testing.T) {
	const origin = "http://localhost:17777"
	rt := &fakeRuntime{ready: true, origin: origin}
	guest := &fakeGuestAPI{
		handler: func(_ context.Context, method, path string, body []byte) ([]byte, error) {
			if method != http.MethodPost || path != "/tailnet" {
				t.Errorf("wrong guest route: %s %s", method, path)
			}
			var input map[string]any
			if err := json.Unmarshal(body, &input); err != nil {
				t.Errorf("invalid input: %v", err)
			}
			if input["action"] == "add-key" {
				return json.Marshal(map[string]string{"tailnet_error": "请粘贴一条有效的 SSH 公钥"})
			}
			return json.Marshal(map[string]any{
				"installed": true,
				"backend":   "NeedsLogin",
				"auth_url":  "https://login.tailscale.com/a/test",
			})
		},
	}
	svc := New(Deps{Runtime: rt, Jobs: &fakeJobs{}, GuestAPI: guest})
	h := newTailnetRouter(t, svc, origin)

	if w := tailnetRequest(h, http.MethodPost, "/api/tailscale/connect", origin, "{}", true); w.Code != http.StatusOK || !strings.Contains(w.Body.String(), "login.tailscale.com") {
		t.Fatalf("connect: %d %s", w.Code, w.Body.String())
	}
	if w := tailnetRequest(h, http.MethodPost, "/api/tailscale/add-key", origin, `{"key":"invalid"}`, true); w.Code != http.StatusBadGateway || !strings.Contains(w.Body.String(), "有效的 SSH 公钥") {
		t.Fatalf("key error: %d %s", w.Code, w.Body.String())
	}
	if w := tailnetRequest(h, http.MethodPost, "/api/tailscale/install", origin, `{}`, true); w.Code != http.StatusOK || !strings.Contains(w.Body.String(), `"tailscale-install"`) {
		t.Fatalf("install: %d %s", w.Code, w.Body.String())
	}
}

func TestTailnetServicePortContract(t *testing.T) {
	const origin = "http://localhost:17777"
	rt := &fakeRuntime{ready: true, origin: origin}
	guest := &fakeGuestAPI{
		handler: func(_ context.Context, _ string, _ string, body []byte) ([]byte, error) {
			var input struct {
				Action string `json:"action"`
				Host   string `json:"host"`
				Port   int    `json:"port"`
			}
			if err := json.Unmarshal(body, &input); err != nil {
				t.Error(err)
			}
			if input.Action != "open-service" || input.Host != "100.88.2.4" || input.Port != 8080 {
				t.Errorf("wrong service input: %+v", input)
			}
			return json.Marshal(map[string]any{
				"installed": true,
				"backend":   "Running",
				"forwards":  []map[string]any{{"host": input.Host, "port": input.Port, "address": "127.0.0.1:32123"}},
			})
		},
	}
	svc := New(Deps{Runtime: rt, Jobs: &fakeJobs{}, GuestAPI: guest})
	h := newTailnetRouter(t, svc, origin)

	if w := tailnetRequest(h, http.MethodPost, "/api/tailscale/open-service", origin, `{"host":"100.88.2.4","port":8080}`, true); w.Code != http.StatusOK || !strings.Contains(w.Body.String(), "127.0.0.1:32123") {
		t.Fatalf("service: %d %s", w.Code, w.Body.String())
	}
	for _, body := range []string{`{"host":"100.88.2.4","port":0}`, `{"host":"100.88.2.4","port":65536}`, `{"host":"100.88.2.4","port":"80"}`, `{"port":80}`} {
		if w := tailnetRequest(h, http.MethodPost, "/api/tailscale/open-service", origin, body, true); w.Code != http.StatusBadRequest {
			t.Fatalf("bad input accepted: %d %s", w.Code, body)
		}
	}
}

func TestRefreshInstalledTailnetSkipsWhenAbsent(t *testing.T) {
	svc := New(Deps{
		Runtime: &fakeRuntime{vmRunning: true},
		Jobs:    &fakeJobs{},
		Guest: &fakeGuestExec{guestFn: func(context.Context, string) ([]byte, error) {
			return []byte(""), nil
		}},
	})
	if err := svc.RefreshInstalledTailnet(); err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
}
