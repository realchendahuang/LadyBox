package agent

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/gorilla/websocket"
	"github.com/sylvinus/agent-vm/internal/cage"
	"github.com/sylvinus/agent-vm/internal/guestos"
	"github.com/sylvinus/agent-vm/internal/workbench/core"
	"github.com/sylvinus/agent-vm/internal/workbench/openapi"
)

func init() {
	gin.SetMode(gin.TestMode)
}

type fakeRuntime struct {
	profile        string
	configPath     string
	origin         string
	ready          bool
	closing        bool
	clientOnly     bool
	desktopEntry   bool
	opMu           sync.Mutex
	safetyMu       sync.Mutex
	lifetimeCancel context.CancelFunc
	lifetimeCtx    context.Context
}

func (f *fakeRuntime) Profile() string                                        { return f.profile }
func (f *fakeRuntime) ConfigPath() string                                     { return f.configPath }
func (f *fakeRuntime) Exe() string                                            { return "" }
func (f *fakeRuntime) Origin() string                                         { return f.origin }
func (f *fakeRuntime) InstanceID() string                                     { return "" }
func (f *fakeRuntime) IsReady() bool                                          { return f.ready }
func (f *fakeRuntime) SetReady(v bool)                                        { f.ready = v }
func (f *fakeRuntime) IsClosing() bool                                        { return f.closing }
func (f *fakeRuntime) SetClosing(v bool)                                      { f.closing = v }
func (f *fakeRuntime) IsVMRunning() bool                                      { return false }
func (f *fakeRuntime) IsClientOnly() bool                                     { return f.clientOnly }
func (f *fakeRuntime) IsDesktopEntry() bool                                   { return f.desktopEntry }
func (f *fakeRuntime) LocalVMStorage() bool                                   { return true }
func (f *fakeRuntime) StorageRecoveryRequired() bool                          { return false }
func (f *fakeRuntime) MacSetupPending() bool                                  { return false }
func (f *fakeRuntime) IsGuestUpdateRequired() bool                            { return false }
func (f *fakeRuntime) GuestCredentials() core.GuestCredentials                { return core.GuestCredentials{} }
func (f *fakeRuntime) ToolsNetworkAllowed() bool                              { return false }
func (f *fakeRuntime) DesktopKey() ([]byte, error)                            { return nil, nil }
func (f *fakeRuntime) WindowsCapabilities() (map[string]bool, string, bool)   { return nil, "", false }
func (f *fakeRuntime) WindowsRemoteHome() string                              { return "" }
func (f *fakeRuntime) RefreshWindowsComponents()                              {}
func (f *fakeRuntime) MacOSProfile() *guestos.MacOSProfile                    { return nil }
func (f *fakeRuntime) WindowsProfile() *guestos.WindowsProfile                { return nil }
func (f *fakeRuntime) OpLocker() core.TryLocker                               { return &f.opMu }
func (f *fakeRuntime) OpTryLock() bool                                        { return f.opMu.TryLock() }
func (f *fakeRuntime) OpUnlock()                                              { f.opMu.Unlock() }
func (f *fakeRuntime) SafetyLocker() sync.Locker                              { return &f.safetyMu }
func (f *fakeRuntime) LifetimeContext() context.Context                       { return f.lifetimeCtx }
func (f *fakeRuntime) ControlContext() (context.Context, context.CancelFunc)  { return context.WithCancel(f.lifetimeCtx) }
func (f *fakeRuntime) SetMacSetupProjectsChecked(time.Time)                   {}
func (f *fakeRuntime) NetworkMonitorDone() <-chan struct{}                    { return nil }
func (f *fakeRuntime) IncProjectOperationWaiters()                            {}
func (f *fakeRuntime) DecProjectOperationWaiters()                            {}
func (f *fakeRuntime) LockProjectOperation(context.Context) bool              { return true }
func (f *fakeRuntime) Shutdown()                                              {}
func (f *fakeRuntime) BeginActivity(parent context.Context) (context.Context, func(), error) {
	return parent, func() {}, nil
}

type fakeJobs struct {
	mu      sync.Mutex
	current core.Job
}

func (f *fakeJobs) Launch(c *gin.Context, kind string, run func() error) {
	job, err := f.SubmitJob(kind, run)
	if err != nil {
		core.AbortError(c, http.StatusConflict, err.Error())
		return
	}
	c.JSON(http.StatusAccepted, job)
}

func (f *fakeJobs) SubmitJob(kind string, run func() error) (core.Job, error) {
	err := run()
	f.mu.Lock()
	defer f.mu.Unlock()
	job := core.Job{ID: "012345abcdef", Kind: kind, Running: false}
	if err != nil {
		job.Error = err.Error()
	}
	f.current = job
	return job, err
}

func (f *fakeJobs) Snapshot() core.Job {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.current
}
func (f *fakeJobs) Busy() bool                      { return false }
func (f *fakeJobs) SetMessage(string)               {}
func (f *fakeJobs) OperationContext() context.Context { return context.Background() }
func (f *fakeJobs) ExecutionWriter() io.Writer      { return io.Discard }

type fakePrefs struct {
	mu    sync.Mutex
	prefs core.Preferences
}

func (f *fakePrefs) GetPreferences() core.Preferences {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.prefs
}
func (f *fakePrefs) Workspace() string { return f.prefs.Workspace }
func (f *fakePrefs) SetClientWorkspace(ws string) {
	f.mu.Lock()
	f.prefs.Workspace = ws
	f.mu.Unlock()
}
func (f *fakePrefs) SaveWorkspace(ws string) error {
	f.SetClientWorkspace(ws)
	return nil
}
func (f *fakePrefs) BrowserHomeURL() string {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.prefs.EffectiveBrowserHomeURL()
}
func (f *fakePrefs) SaveBrowserHomeURL(home string) error {
	f.mu.Lock()
	f.prefs.BrowserHomeURL = home
	f.mu.Unlock()
	return nil
}
func (f *fakePrefs) ClaudeTerminalCommand() string {
	return f.GetPreferences().EffectiveClaudeTerminalCommand()
}

type fakeEnv struct {
	prefs   *fakePrefs
	cfgPath string
}

func (f *fakeEnv) StartEnvironment(bool) error                       { return nil }
func (f *fakeEnv) StopEnvironment() error                            { return nil }
func (f *fakeEnv) Attach() error                                     { return nil }
func (f *fakeEnv) PrepareEnvironment() error                         { return nil }
func (f *fakeEnv) SyncMacOSRegion(context.Context, cage.Config) error { return nil }
func (f *fakeEnv) GuestUpdateRequired() bool                         { return false }
func (f *fakeEnv) LinuxSystem() (string, error)                      { return "debian", nil }
func (f *fakeEnv) InvalidateDesktopStatus()                          {}
func (f *fakeEnv) Apply(profile core.SavedProfile, _ bool) error {
	if err := core.WritePrivate(f.cfgPath, profile.Config); err != nil {
		return err
	}
	f.prefs.mu.Lock()
	f.prefs.prefs = profile.Preferences
	f.prefs.mu.Unlock()
	return nil
}

type fakeAuth struct {
	cookieName string
	session    string
	launcher   string
	mu         sync.Mutex
	tickets    map[string]bool
}

func (a *fakeAuth) CookieName() string    { return a.cookieName }
func (a *fakeAuth) SessionToken() string  { return a.session }
func (a *fakeAuth) LauncherToken() string { return a.launcher }
func (a *fakeAuth) HasTrustedView(c *gin.Context) bool {
	cookie, err := c.Cookie(a.cookieName + "-desktop")
	return err == nil && core.EqualSecret(cookie, core.TrustedViewProof(a.launcher))
}
func (a *fakeAuth) HasRemoteWindowsView(*gin.Context) bool { return false }
func (a *fakeAuth) IssueTicket() string {
	token := core.RandomToken()
	a.mu.Lock()
	if a.tickets == nil {
		a.tickets = map[string]bool{}
	}
	a.tickets[token] = true
	a.mu.Unlock()
	return token
}
func (a *fakeAuth) ConsumeTicket(token string) bool {
	a.mu.Lock()
	defer a.mu.Unlock()
	if !a.tickets[token] {
		return false
	}
	delete(a.tickets, token)
	return true
}

type fakeRemote struct {
	isRemote bool
	connID   string
}

func (r *fakeRemote) RouteRemote(*gin.Context) bool { return false }
func (r *fakeRemote) IsRemote() bool                { return r.isRemote }
func (r *fakeRemote) SetRemote(v bool)              { r.isRemote = v }
func (r *fakeRemote) ConnectionID() string          { return r.connID }

type testHarness struct {
	rt     *fakeRuntime
	jobs   *fakeJobs
	prefs  *fakePrefs
	env    *fakeEnv
	auth   *fakeAuth
	remote *fakeRemote
	svc    *Service
	reg    *openapi.Registry
	engine *gin.Engine
	server *httptest.Server
}

func newTestHarness(t *testing.T, extraRoutes func(*openapi.Registry)) *testHarness {
	t.Helper()
	profile := t.TempDir()
	cfgPath := filepath.Join(profile, "config.json")
	cfg := core.DefaultConfig()
	if err := core.WritePrivate(cfgPath, cfg); err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	t.Cleanup(cancel)

	rt := &fakeRuntime{
		profile:        profile,
		configPath:     cfgPath,
		lifetimeCtx:    ctx,
		lifetimeCancel: cancel,
	}
	jobs := &fakeJobs{}
	prefs := &fakePrefs{prefs: core.Preferences{Keyboard: "mac"}}
	env := &fakeEnv{prefs: prefs, cfgPath: cfgPath}
	auth := &fakeAuth{session: core.RandomToken(), launcher: core.RandomToken()}
	remote := &fakeRemote{connID: "local"}

	svc := New(Deps{
		Runtime: rt,
		Jobs:    jobs,
		Prefs:   prefs,
		Env:     env,
		Auth:    auth,
		Remote:  remote,
	})
	reg := openapi.NewRegistry("LadyBox Test", "0.0.1")
	reg.RegisterBuiltinEndpoints()
	svc.RegisterRoutes(reg)

	// Stub minimal session/status/settings routes required by AgentConnect/AgentCall tests.
	api := reg.Group("/api")
	api.POST("/launch", openapi.Operation{Summary: "launch"}, func(c *gin.Context) {
		var in struct {
			Token string `json:"token"`
		}
		if !core.ReadJSON(c, &in) || !core.EqualSecret(in.Token, auth.launcher) {
			core.AbortError(c, http.StatusUnauthorized, "unauthorized")
			return
		}
		identity, _ := core.CurrentController()
		c.JSON(http.StatusOK, core.LaunchResponse{
			ConfigPath:     rt.configPath,
			ClientOnly:     rt.clientOnly,
			DesktopGateway: rt.desktopEntry,
			URL:            rt.origin + "/#" + auth.session,
			Controller:     identity,
		})
	})
	api.POST("/session", openapi.Operation{Summary: "session"}, func(c *gin.Context) {
		var in struct {
			Token string `json:"token"`
		}
		if !core.ReadJSON(c, &in) || !core.EqualSecret(in.Token, auth.session) {
			core.AbortError(c, http.StatusUnauthorized, "unauthorized")
			return
		}
		c.SetCookie(auth.cookieName, auth.session, 3600, "/", "", false, true)
		c.JSON(http.StatusOK, gin.H{"ok": true})
	})
	api.GET("/settings", openapi.Operation{Summary: "settings"}, func(c *gin.Context) {
		loaded, err := core.LoadConfig(rt.configPath)
		if err != nil {
			core.RequestError(c, nil, err)
			return
		}
		c.JSON(http.StatusOK, core.SettingsView(loaded, prefs.GetPreferences()))
	})
	api.GET("/status", openapi.Operation{Summary: "status"}, func(c *gin.Context) {
		if remote.IsRemote() {
			core.AbortError(c, http.StatusConflict, "remote active")
			return
		}
		c.JSON(http.StatusOK, gin.H{"ready": rt.IsReady(), "job": jobs.Snapshot()})
	})
	api.POST("/stop", openapi.Operation{Summary: "stop"}, func(c *gin.Context) {
		if remote.IsRemote() {
			core.AbortError(c, http.StatusConflict, "remote active")
			return
		}
		c.JSON(http.StatusOK, gin.H{"stopped": true})
	})
	if extraRoutes != nil {
		extraRoutes(reg)
	}

	engine := gin.New()
	engine.Use(func(c *gin.Context) {
		p := c.Request.URL.Path
		if p == "/api/launch" || p == "/api/session" {
			c.Next()
			return
		}
		core.SessionAuth(auth.cookieName, auth.session)(c)
	})
	reg.Mount(engine)

	srv := httptest.NewServer(engine)
	t.Cleanup(srv.Close)
	u, _ := url.Parse(srv.URL)
	port, _ := strconv.Atoi(u.Port())
	rt.origin = "http://localhost:" + u.Port()
	auth.cookieName = core.SessionCookieName(rt.origin)

	lock, err := core.OpenControllerLock(profile, os.O_CREATE|os.O_RDWR)
	if err != nil {
		t.Fatal(err)
	}
	if err := core.LockController(lock); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = core.UnlockController(lock); _ = lock.Close() })

	identity, err := core.CurrentController()
	if err != nil {
		t.Fatal(err)
	}
	if err := core.WritePrivate(filepath.Join(profile, "control.json"), core.ControlFile{
		Port:       port,
		Token:      auth.launcher,
		PID:        os.Getpid(),
		Controller: identity,
	}); err != nil {
		t.Fatal(err)
	}

	return &testHarness{
		rt: rt, jobs: jobs, prefs: prefs, env: env, auth: auth, remote: remote,
		svc: svc, reg: reg, engine: engine, server: srv,
	}
}

func (h *testHarness) request(method, path, body string, withSession, withTrusted bool) *httptest.ResponseRecorder {
	r := httptest.NewRequest(method, h.rt.origin+path, strings.NewReader(body))
	if body != "" {
		r.Header.Set("Content-Type", "application/json")
	}
	if withSession {
		r.AddCookie(&http.Cookie{Name: h.auth.cookieName, Value: h.auth.session})
	}
	if withTrusted {
		r.AddCookie(&http.Cookie{Name: h.auth.cookieName + "-desktop", Value: core.TrustedViewProof(h.auth.launcher)})
	}
	w := httptest.NewRecorder()
	h.engine.ServeHTTP(w, r)
	return w
}

func TestAgentAuthenticationAndJobLookup(t *testing.T) {
	h := newTestHarness(t, nil)
	if _, err := AgentCall(context.Background(), h.rt.configPath, "settings.get", nil); err != nil {
		t.Fatal(err)
	}
	if _, err := AgentCall(context.Background(), h.rt.configPath, "status", nil); err != nil {
		t.Fatal(err)
	}
	if w := h.request(http.MethodPost, "/api/agent/settings", `{"patch":{"keyboard":"native"}}`, false, false); w.Code != http.StatusUnauthorized {
		t.Fatalf("agent route bypassed session: %d", w.Code)
	}

	h.jobs.mu.Lock()
	h.jobs.current = core.Job{ID: "012345abcdef", Running: true}
	h.jobs.mu.Unlock()
	if _, err := AgentJob(context.Background(), h.rt.configPath, "012345abcdef"); err != nil {
		t.Fatal(err)
	}
	h.jobs.mu.Lock()
	h.jobs.current = core.Job{ID: "abcdef012345"}
	h.jobs.mu.Unlock()
	_, err := AgentJob(context.Background(), h.rt.configPath, "012345abcdef")
	var ae *AgentError
	if !errors.As(err, &ae) || ae.Code != "job_not_found" {
		t.Fatalf("wrong job accepted: %v", err)
	}
}

func TestAgentSettingsPatchAndPartialExitPolicy(t *testing.T) {
	h := newTestHarness(t, nil)
	h.prefs.mu.Lock()
	h.prefs.prefs.ClaudeTerminalCommand = "claude --verbose"
	h.prefs.mu.Unlock()

	before, err := cage.Load(h.rt.configPath)
	if err != nil {
		t.Fatal(err)
	}
	data, err := AgentCall(context.Background(), h.rt.configPath, "settings.patch", json.RawMessage(`{"patch":{"browser_home_url":"https://example.org/"},"dry_run":true}`))
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(data), "https://example.org/") || h.prefs.GetPreferences().BrowserHomeURL != "" {
		t.Fatalf("dry run modified state: %s", data)
	}
	data, err = AgentCall(context.Background(), h.rt.configPath, "settings.patch", json.RawMessage(`{"patch":{"browser_home_url":"https://example.org/"}}`))
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(data), "https://example.org/") {
		t.Fatalf("homepage was not returned: %s", data)
	}
	if got := h.prefs.GetPreferences(); got.ClaudeTerminalCommand != "claude --verbose" || got.BrowserHomeURL != "https://example.org/" {
		t.Fatalf("preferences lost: %+v", got)
	}
	after, _ := cage.Load(h.rt.configPath)
	if before != after {
		t.Fatal("unrelated network config changed")
	}
	for _, input := range []string{`{"patch":{"proxy_url":"socks5://127.0.0.1:1"}}`, `{"patch":{"keyboard":null}}`, `{"patch":{"keyboard":"invalid"}}`, `{"patch":{}}`} {
		if _, err := AgentCall(context.Background(), h.rt.configPath, "settings.patch", json.RawMessage(input)); err == nil {
			t.Fatalf("accepted invalid patch: %s", input)
		}
	}

	cfg := before
	cfg.ExitPolicy = cage.ExitPolicy{Mode: "dynamic", Scope: "city", IP: "8.8.8.8", CountryCode: "US", Region: "California", City: "Los Angeles"}
	if err := core.WritePrivate(h.rt.configPath, cfg); err != nil {
		t.Fatal(err)
	}
	data, err = AgentCall(context.Background(), h.rt.configPath, "settings.patch", json.RawMessage(`{"patch":{"exit_policy":{"mode":"static"}},"dry_run":true}`))
	if err != nil {
		t.Fatal(err)
	}
	var view core.Settings
	if err := json.Unmarshal(data, &view); err != nil {
		t.Fatal(err)
	}
	if view.ExitPolicy.Mode != "static" || view.ExitPolicy.Scope != "city" || view.ExitPolicy.IP != "8.8.8.8" || view.ExitPolicy.City != "Los Angeles" {
		t.Fatalf("network anchor discarded: %+v", view.ExitPolicy)
	}
	if _, err := AgentCall(context.Background(), h.rt.configPath, "settings.patch", json.RawMessage(`{"patch":{"exit_policy":{"ip":null}},"dry_run":true}`)); err == nil {
		t.Fatal("null cleared network anchor")
	}
}

func TestAgentRedactionNoImplicitStartAndConfigValidation(t *testing.T) {
	input := `{"id":"012345abcdef","clone_key":"` + strings.Repeat("a", 64) + `","workspace":"/Users/test/project","dns_url":"https://1.1.1.1/dns-query","error":"fetch https://secret.example/sub?token=very-secret failed","job":{"log":"password=hidden"}}`
	output := AgentRedact(input)
	if !json.Valid([]byte(output)) || strings.Contains(output, "very-secret") || strings.Contains(output, "hidden") {
		t.Fatal(output)
	}
	for _, value := range []string{"012345abcdef", strings.Repeat("a", 64), "/Users/test/project", "https://1.1.1.1/dns-query"} {
		if !strings.Contains(output, value) {
			t.Fatalf("operational field redacted: %s", output)
		}
	}

	profile := t.TempDir()
	path := filepath.Join(profile, "config.json")
	for _, tc := range []struct{ op, body, code string }{
		{"does.not.exist", "{}", "unknown_operation"},
		{"environment.stop", `{"surprise":true}`, "invalid_input"},
		{"settings.get", "{}", "service_unavailable"},
	} {
		ctx, cancel := context.WithTimeout(context.Background(), time.Second)
		_, err := AgentCall(ctx, path, tc.op, json.RawMessage(tc.body))
		cancel()
		var ae *AgentError
		if !errors.As(err, &ae) || ae.Code != tc.code {
			t.Fatalf("%s: %v", tc.op, err)
		}
	}
	if _, err := os.Stat(path); !os.IsNotExist(err) {
		t.Fatal("read created profile")
	}

	h := newTestHarness(t, nil)
	_, err := AgentCall(context.Background(), filepath.Join(h.rt.profile, "other.json"), "status", nil)
	var ae *AgentError
	if !errors.As(err, &ae) || ae.Code != "config_path_mismatch" {
		t.Fatalf("wrong config accepted: %v", err)
	}
	h.rt.clientOnly = true
	_, err = AgentCall(context.Background(), h.rt.configPath, "status", nil)
	if !errors.As(err, &ae) || ae.Code != "controller_mismatch" {
		t.Fatalf("remote-only client accepted: %v", err)
	}
}

func TestAgentNativeQueueRoutesAndSocketStreaming(t *testing.T) {
	upgrader := websocket.Upgrader{}
	h := newTestHarness(t, func(reg *openapi.Registry) {
		api := reg.Group("/api")
		api.HandleRaw(http.MethodGet, "/diagnostics/export", func(c *gin.Context) {
			c.Data(http.StatusOK, "application/zip", []byte("PK\x03\x04stub"))
		})
		api.GET("/echo/ws", openapi.Operation{Summary: "echo ws", WebSocket: true}, func(c *gin.Context) {
			ws, err := upgrader.Upgrade(c.Writer, c.Request, nil)
			if err != nil {
				return
			}
			defer ws.Close()
			for {
				kind, msg, err := ws.ReadMessage()
				if err != nil {
					return
				}
				if err := ws.WriteMessage(kind, append([]byte("echo:"), msg...)); err != nil {
					return
				}
			}
		})
	})

	// Discover routes via /api/agent/routes
	routesResp, err := AgentRequest(context.Background(), h.rt.configPath, AgentTarget{}, http.MethodGet, "/api/agent/routes", nil, "", "")
	if err != nil {
		t.Fatal(err)
	}
	var routes []string
	_ = json.Unmarshal(routesResp.Data, &routes)
	for _, want := range []string{"POST /api/agent/native", "POST /api/agent/settings", "GET /api/agent/jobs/{id}", "GET /api/agent/routes"} {
		found := false
		for _, r := range routes {
			if r == want {
				found = true
				break
			}
		}
		if !found {
			t.Fatalf("missing registered route %q in %v", want, routes)
		}
	}

	// Native queue security & single-claim lifecycle
	if w := h.request(http.MethodPost, "/api/agent/native", `{"connection_id":"local","request":{"action":"checkUpdates"}}`, true, false); w.Code != http.StatusForbidden {
		t.Fatalf("submission lacked launcher proof: %d", w.Code)
	}
	data, err := AgentCall(context.Background(), h.rt.configPath, "native.submit", json.RawMessage(`{"connection_id":"local","request":{"action":"checkUpdates"}}`))
	if err != nil {
		t.Fatal(err)
	}
	var item NativeItem
	_ = json.Unmarshal(data, &item)
	if item.Status != "pending" {
		t.Fatalf("unexpected native item status: %s", data)
	}
	if w := h.request(http.MethodGet, "/api/agent/native?consumer=window", "", true, false); w.Code != http.StatusForbidden {
		t.Fatalf("ordinary session claimed native request: %d", w.Code)
	}
	ticket := h.auth.IssueTicket()
	regW := h.request(http.MethodPost, "/api/agent/native/window", `{"ticket":"`+ticket+`"}`, true, false)
	var grant NativeWindowResponse
	_ = json.Unmarshal(regW.Body.Bytes(), &grant)
	if regW.Code != http.StatusOK || len(grant.WindowProof) != 64 {
		t.Fatalf("native ticket exchange failed: %d %s", regW.Code, regW.Body.String())
	}
	if replay := h.request(http.MethodPost, "/api/agent/native/window", `{"ticket":"`+ticket+`"}`, true, false); replay.Code != http.StatusForbidden {
		t.Fatalf("native ticket replay accepted: %d", replay.Code)
	}
	claim := func(conn string) *httptest.ResponseRecorder {
		r := httptest.NewRequest(http.MethodGet, h.rt.origin+"/api/agent/native?consumer=window", nil)
		r.Header.Set(core.ConnectionHeader, conn)
		r.Header.Set(core.AgentWindowHeader, grant.WindowProof)
		r.AddCookie(&http.Cookie{Name: h.auth.cookieName, Value: h.auth.session})
		w := httptest.NewRecorder()
		h.engine.ServeHTTP(w, r)
		return w
	}
	if w := claim("old-generation"); strings.Contains(w.Body.String(), item.ID) {
		t.Fatal("wrong window claimed action")
	}
	if w := claim("local"); !strings.Contains(w.Body.String(), item.ID) {
		t.Fatalf("correct window cannot claim: %d %s", w.Code, w.Body.String())
	}
	if w := claim("local"); strings.Contains(w.Body.String(), item.ID) {
		t.Fatal("native operation claimed twice")
	}
	complete := "/api/agent/native/" + item.ID + "/complete"
	for _, body := range []string{`{"result":{"supported":false}}`, `{"result":{"supported":true}}`} {
		if denied := h.request(http.MethodPost, complete, body, true, false); denied.Code != http.StatusForbidden {
			t.Fatalf("ordinary session forged completion: %d", denied.Code)
		}
		r := httptest.NewRequest(http.MethodPost, h.rt.origin+complete, strings.NewReader(body))
		r.Header.Set("Content-Type", "application/json")
		r.Header.Set(core.AgentWindowHeader, grant.WindowProof)
		r.AddCookie(&http.Cookie{Name: h.auth.cookieName, Value: h.auth.session})
		w := httptest.NewRecorder()
		h.engine.ServeHTTP(w, r)
		if w.Code != http.StatusOK {
			t.Fatalf("completion failed: %d %s", w.Code, w.Body.String())
		}
	}
	receipt, err := AgentRequest(context.Background(), h.rt.configPath, AgentTarget{}, http.MethodGet, "/api/agent/native/"+item.ID, nil, "", "")
	if err != nil || !strings.Contains(string(receipt.Data), `"supported":false`) {
		t.Fatalf("immutable receipt failed: %v %s", err, receipt.Data)
	}
	if w := h.request(http.MethodGet, "/api/agent/native/"+item.ID, "", true, false); w.Code != http.StatusForbidden {
		t.Fatalf("untrusted view read native receipt: %d", w.Code)
	}

	// Internal transport rejection & atomic --output preservation
	for _, path := range []string{"/api/agent/native/window", "/api/launch", "/api/session"} {
		_, err := AgentRequest(context.Background(), h.rt.configPath, AgentTarget{}, http.MethodPost, path, strings.NewReader(`{}`), "application/json", "")
		var ae *AgentError
		if !errors.As(err, &ae) || ae.Code != "native_transport_required" {
			t.Fatalf("internal route %s allowed: %v", path, err)
		}
	}
	outPath := filepath.Join(t.TempDir(), "bundle.zip")
	res, err := AgentRequest(context.Background(), h.rt.configPath, AgentTarget{}, http.MethodGet, "/api/diagnostics/export", nil, "", outPath)
	if err != nil || res.Path != outPath {
		t.Fatalf("output download failed: %+v %v", res, err)
	}
	if _, err := AgentRequest(context.Background(), h.rt.configPath, AgentTarget{}, http.MethodGet, "/api/diagnostics/export", nil, "", outPath); err == nil {
		t.Fatal("existing output file overwritten")
	}

	// AgentSocket NDJSON streaming and malformed input rejection
	inR, inW := io.Pipe()
	outR, outW := io.Pipe()
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	done := make(chan error, 1)
	go func() {
		err := AgentSocket(ctx, h.rt.configPath, AgentTarget{}, "/api/echo/ws", inR, outW)
		_ = outW.Close()
		done <- err
	}()
	dec := json.NewDecoder(outR)
	var first struct {
		Status string `json:"status"`
	}
	if err := dec.Decode(&first); err != nil || first.Status != "connected" {
		t.Fatalf("expected connected handshake, got %+v (%v)", first, err)
	}
	if err := json.NewEncoder(inW).Encode(map[string]any{"type": "text", "data": "ping"}); err != nil {
		t.Fatal(err)
	}
	var reply struct {
		Type string `json:"type"`
		Data string `json:"data"`
	}
	if err := dec.Decode(&reply); err != nil || reply.Type != "text" || reply.Data != "echo:ping" {
		t.Fatalf("unexpected socket reply: %+v (%v)", reply, err)
	}
	cancel()
	_ = inW.Close()
	_ = outR.Close()
	if err := <-done; err != nil {
		t.Fatalf("clean cancel returned error: %v", err)
	}

	err = AgentSocket(context.Background(), h.rt.configPath, AgentTarget{}, "/api/echo/ws", io.NopCloser(strings.NewReader("not-json")), io.Discard)
	var sockErr *AgentError
	if !errors.As(err, &sockErr) || sockErr.Code != "invalid_input" {
		t.Fatalf("expected invalid_input for malformed socket NDJSON, got: %v", err)
	}

	h.remote.SetRemote(true)
	if _, err := AgentCall(context.Background(), h.rt.configPath, "environment.stop", json.RawMessage(`{}`)); !errors.As(err, &sockErr) || sockErr.Code != "state_conflict" {
		t.Fatalf("remote target accepted on local call: %v", err)
	}
	if _, err := AgentRequest(context.Background(), h.rt.configPath, AgentTarget{Scope: "desktop"}, http.MethodPost, "/api/stop", strings.NewReader(`{}`), "application/json", ""); !errors.As(err, &sockErr) || sockErr.Code != "invalid_input" {
		t.Fatalf("expected invalid_input for desktop scope workload call: %v", err)
	}
	if _, err := AgentRequest(context.Background(), h.rt.configPath, AgentTarget{Scope: "selected"}, http.MethodPost, "/api/stop", strings.NewReader(`{}`), "application/json", ""); !errors.As(err, &sockErr) || sockErr.Code != "invalid_input" {
		t.Fatalf("expected invalid_input for selected scope without connection: %v", err)
	}
}
