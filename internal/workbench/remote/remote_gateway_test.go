package remote

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/sylvinus/agent-vm/internal/workbench/core"
	"github.com/sylvinus/agent-vm/internal/workbench/openapi"
)

type fakeAuth struct {
	mu      sync.Mutex
	origin  string
	session string
	token   string
	tickets map[string]time.Time
}

func (a *fakeAuth) CookieName() string    { return core.SessionCookieName(a.origin) }
func (a *fakeAuth) SessionToken() string  { return a.session }
func (a *fakeAuth) LauncherToken() string { return a.token }
func (a *fakeAuth) HasTrustedView(c *gin.Context) bool {
	return core.HasTrustedView(c.Request, a.origin, a.token)
}
func (a *fakeAuth) IssueTicket() string {
	a.mu.Lock()
	defer a.mu.Unlock()
	if a.tickets == nil {
		a.tickets = make(map[string]time.Time)
	}
	t := core.RandomToken()[:16]
	a.tickets[t] = time.Now().Add(time.Minute)
	return t
}
func (a *fakeAuth) ConsumeTicket(token string) bool {
	a.mu.Lock()
	defer a.mu.Unlock()
	exp, ok := a.tickets[token]
	delete(a.tickets, token)
	return ok && time.Now().Before(exp)
}
func (a *fakeAuth) expireTicket(token string) {
	a.mu.Lock()
	if a.tickets == nil {
		a.tickets = make(map[string]time.Time)
	}
	a.tickets[token] = expireNow()
	a.mu.Unlock()
}

type fakeRuntime struct {
	mu         sync.Mutex
	profile    string
	configPath string
	origin     string
	instanceID string
	closing    bool
	op         sync.Mutex
}

func newFakeRuntime(profile, origin, instanceID string) *fakeRuntime {
	return &fakeRuntime{profile: profile, configPath: filepath.Join(profile, "config.json"), origin: origin, instanceID: instanceID}
}

func (r *fakeRuntime) Profile() string                         { return r.profile }
func (r *fakeRuntime) ConfigPath() string                      { return r.configPath }
func (r *fakeRuntime) Exe() string                             { return "/usr/local/bin/cage" }
func (r *fakeRuntime) Origin() string                          { return r.origin }
func (r *fakeRuntime) InstanceID() string                      { return r.instanceID }
func (r *fakeRuntime) IsReady() bool                           { return true }
func (r *fakeRuntime) SetReady(bool)                           {}
func (r *fakeRuntime) IsClosing() bool                         { r.mu.Lock(); defer r.mu.Unlock(); return r.closing }
func (r *fakeRuntime) SetClosing(v bool)                       { r.mu.Lock(); r.closing = v; r.mu.Unlock() }
func (r *fakeRuntime) IsVMRunning() bool                       { return false }
func (r *fakeRuntime) IsDesktopEntry() bool                    { return false }
func (r *fakeRuntime) LocalVMStorage() bool                    { return false }
func (r *fakeRuntime) StorageRecoveryRequired() bool           { return false }
func (r *fakeRuntime) IsGuestUpdateRequired() bool             { return false }
func (r *fakeRuntime) GuestCredentials() core.GuestCredentials { return core.GuestCredentials{} }
func (r *fakeRuntime) ToolsNetworkAllowed() bool               { return false }
func (r *fakeRuntime) DesktopKey() ([]byte, error)             { return nil, nil }
func (r *fakeRuntime) OpLocker() core.TryLocker                { return &r.op }
func (r *fakeRuntime) OpTryLock() bool                         { return r.op.TryLock() }
func (r *fakeRuntime) OpUnlock()                               { r.op.Unlock() }
func (r *fakeRuntime) SafetyLocker() sync.Locker               { return &sync.Mutex{} }
func (r *fakeRuntime) LifetimeContext() context.Context        { return context.Background() }
func (r *fakeRuntime) ControlContext() (context.Context, context.CancelFunc) {
	return context.WithCancel(context.Background())
}
func (r *fakeRuntime) BeginActivity(parent context.Context) (context.Context, func(), error) {
	return parent, func() {}, nil
}
func (r *fakeRuntime) NetworkMonitorDone() <-chan struct{} { return nil }
func (r *fakeRuntime) IncProjectOperationWaiters()         {}
func (r *fakeRuntime) DecProjectOperationWaiters()         {}
func (r *fakeRuntime) LockProjectOperation(context.Context) bool {
	return false
}
func (r *fakeRuntime) Shutdown() {}

type fakeJobs struct {
	mu  sync.Mutex
	job core.Job
	op  core.TryLocker
}

func (j *fakeJobs) Launch(c *gin.Context, kind string, run func() error) {
	job, err := j.SubmitJob(kind, run)
	if err != nil {
		core.AbortError(c, http.StatusConflict, err.Error())
		return
	}
	c.JSON(http.StatusOK, job)
}

func (j *fakeJobs) SubmitJob(kind string, run func() error) (core.Job, error) {
	j.mu.Lock()
	job := core.Job{ID: core.RandomToken()[:12], Kind: kind, Running: true}
	j.job = job
	j.mu.Unlock()
	go func() {
		if j.op != nil {
			j.op.Lock()
			defer j.op.Unlock()
		}
		err := run()
		j.mu.Lock()
		if j.job.ID == job.ID {
			j.job.Running = false
			if err != nil {
				j.job.Error = err.Error()
			}
		}
		j.mu.Unlock()
	}()
	return job, nil
}

func (j *fakeJobs) Snapshot() core.Job {
	j.mu.Lock()
	defer j.mu.Unlock()
	return j.job
}

func (j *fakeJobs) Busy() bool                        { return j.Snapshot().Running }
func (j *fakeJobs) SetMessage(string)                 {}
func (j *fakeJobs) OperationContext() context.Context { return context.Background() }
func (j *fakeJobs) ExecutionWriter() io.Writer        { return io.Discard }
func (j *fakeJobs) setJobForTest(job core.Job)        { j.mu.Lock(); j.job = job; j.mu.Unlock() }

type fakeTerminals struct {
	mu   sync.Mutex
	live []string
}

func (t *fakeTerminals) SetLive(id string) {
	t.mu.Lock()
	t.live = []string{id}
	t.mu.Unlock()
}

func (t *fakeTerminals) HasLiveTerminals() bool {
	t.mu.Lock()
	defer t.mu.Unlock()
	return len(t.live) > 0
}

func (t *fakeTerminals) TerminalSnapshots() []map[string]any {
	t.mu.Lock()
	defer t.mu.Unlock()
	out := make([]map[string]any, 0, len(t.live))
	for _, id := range t.live {
		out = append(out, map[string]any{"id": id, "closed": false})
	}
	return out
}

func (t *fakeTerminals) CanStart() error                                    { return nil }
func (t *fakeTerminals) IsTerminalReady(string) bool                        { return false }
func (t *fakeTerminals) GetTerminal(string) core.TerminalHandle             { return nil }
func (t *fakeTerminals) TerminalForConversation(string) core.TerminalHandle { return nil }
func (t *fakeTerminals) ExistingClaudeLogin(string, bool) (core.TerminalHandle, error) {
	return nil, nil
}
func (t *fakeTerminals) CreateTerminal(core.TerminalRequest) (core.TerminalHandle, error) {
	return nil, nil
}
func (t *fakeTerminals) CreateTerminalLocked(core.TerminalRequest) (core.TerminalHandle, error) {
	return nil, nil
}
func (t *fakeTerminals) CloseAll() {
	t.mu.Lock()
	t.live = nil
	t.mu.Unlock()
}
func (t *fakeTerminals) Remove(string) {}
func (t *fakeTerminals) Close() error  { return nil }

// Ensure fakeTerminals implements core.TerminalInspector completely.
type fullFakeTerminals struct {
	fakeTerminals
}

func (t *fullFakeTerminals) StartSessionWithPTY(_ *exec.Cmd, _, _ string, _ core.ClaudeSelection, _ func(), _ func() (core.TerminalPTY, error)) (core.TerminalHandle, error) {
	return nil, nil
}
func (t *fullFakeTerminals) ReadClaudeGuestSnapshot(context.Context, string) (core.ClaudeGuestSnapshot, error) {
	return core.ClaudeGuestSnapshot{}, nil
}
func (t *fullFakeTerminals) ReadClaudeGuestUsage(context.Context, string, string) (core.ClaudeGuestSnapshot, error) {
	return core.ClaudeGuestSnapshot{}, nil
}
func (t *fullFakeTerminals) RestorePersistedTerminals(context.Context) {}

type fakeEnvLifecycle struct {
	core.EnvLifecycle
	onStop func() error
}

func (e *fakeEnvLifecycle) StopEnvironment() error {
	if e.onStop != nil {
		return e.onStop()
	}
	return nil
}

type fakeMobile struct {
	core.MobileCoordinator
}

func (m *fakeMobile) HasActiveTurns() bool { return false }

type testHarness struct {
	profile  string
	origin   string
	session  string
	token    string
	auth     *fakeAuth
	runtime  *fakeRuntime
	jobs     *fakeJobs
	terminal *fullFakeTerminals
	service  *Service
	engine   *gin.Engine
	extra    func(*gin.Engine)
}

func newTestHarness(t *testing.T, customize func(*Deps), extra func(*gin.Engine)) *testHarness {
	t.Helper()
	gin.SetMode(gin.TestMode)
	profile := t.TempDir()
	origin := "http://localhost:12345"
	session := core.RandomToken()
	token := core.RandomToken()
	instanceID := core.RandomToken()
	rt := newFakeRuntime(profile, origin, instanceID)
	auth := &fakeAuth{origin: origin, session: session, token: token}
	jobs := &fakeJobs{op: rt.OpLocker()}
	term := &fullFakeTerminals{}
	id, _ := core.CurrentController()
	deps := Deps{
		Runtime:  rt,
		Auth:     auth,
		Jobs:     jobs,
		Terminal: term,
		Mobile:   &fakeMobile{},
		Identity: id,
	}
	if customize != nil {
		customize(&deps)
	}
	svc := New(deps)
	t.Cleanup(func() { _ = svc.Close() })
	h := &testHarness{
		profile:  profile,
		origin:   origin,
		session:  session,
		token:    token,
		auth:     auth,
		runtime:  rt,
		jobs:     jobs,
		terminal: term,
		service:  svc,
		extra:    extra,
	}
	h.rebuildRouter()
	return h
}

func (h *testHarness) setOrigin(origin string) {
	h.origin = origin
	h.auth.origin = origin
	h.runtime.origin = origin
	h.rebuildRouter()
}

func (h *testHarness) rebuildRouter() {
	e := gin.New()
	e.Use(
		core.HostCheck(h.origin),
		core.OriginCheck(h.origin),
		core.SessionAuth(core.SessionCookieName(h.origin), h.session),
		core.PlatformGuard(core.PlatformGuardConfig{
			HandleRemote:   h.service.RouteRemote,
			HasTrustedView: h.auth.HasTrustedView,
		}),
	)
	reg := openapi.NewRegistry("cage", "test")
	h.service.RegisterRoutes(reg)
	reg.Mount(e)
	e.POST("/api/launch", func(c *gin.Context) {
		var in struct {
			Token string `json:"token"`
		}
		if !core.ReadJSON(c, &in) || !core.VerifyLauncherToken(c, in.Token, h.token) {
			return
		}
		c.JSON(http.StatusOK, core.LaunchResponse{
			ConfigPath: h.runtime.ConfigPath(),
			URL:        h.origin + "/?launch=1#" + h.auth.IssueTicket(),
			Controller: h.service.currentIdentity(),
		})
	})
	e.POST("/api/session", func(c *gin.Context) {
		var in struct {
			Token string `json:"token"`
		}
		if !core.ReadJSON(c, &in) || !h.auth.ConsumeTicket(in.Token) {
			core.AbortError(c, http.StatusUnauthorized, "bad ticket")
			return
		}
		http.SetCookie(c.Writer, &http.Cookie{
			Name:     core.SessionCookieName(h.origin),
			Value:    h.session,
			Path:     "/",
			HttpOnly: true,
			SameSite: http.SameSiteStrictMode,
		})
		c.JSON(http.StatusOK, OKResponse{OK: true})
	})
	e.GET("/api/terminals", func(c *gin.Context) {
		c.JSON(http.StatusOK, []any{})
	})
	if h.extra != nil {
		h.extra(e)
	}
	h.engine = e
}

func (h *testHarness) request(method, target, origin, body string, withCookie bool) *httptest.ResponseRecorder {
	r := httptest.NewRequest(method, h.origin+target, strings.NewReader(body))
	r.Header.Set("Content-Type", "application/json")
	if origin != "" {
		r.Header.Set("Origin", origin)
	}
	if withCookie {
		r.AddCookie(&http.Cookie{Name: core.SessionCookieName(h.origin), Value: h.session})
	}
	w := httptest.NewRecorder()
	h.engine.ServeHTTP(w, r)
	return w
}

func writeJSON(w http.ResponseWriter, status int, value any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(value)
}

func decodeStrictJSON(w http.ResponseWriter, r *http.Request, dst any) bool {
	d := json.NewDecoder(http.MaxBytesReader(w, r.Body, 64<<10))
	d.DisallowUnknownFields()
	if err := d.Decode(dst); err != nil {
		http.Error(w, "invalid json", http.StatusBadRequest)
		return false
	}
	return true
}

func TestClientContextKeepsLocalSessionAndOriginBoundary(t *testing.T) {
	var h *testHarness
	h = newTestHarness(t, nil, func(r *gin.Engine) {
		r.POST("/api/stop", func(c *gin.Context) { h.jobs.Launch(c, "stop", func() error { return nil }) })
	})
	if got := h.request(http.MethodGet, "/api/client/context", "", "", false).Code; got != http.StatusUnauthorized {
		t.Fatalf("unauthenticated context request: %d", got)
	}
	if got := h.request(http.MethodGet, "/api/client/context", "", "", true).Code; got != http.StatusOK {
		t.Fatalf("local connection management failed: %d", got)
	}
	if got := h.request(http.MethodPost, "/api/client/disconnect", "https://untrusted.example", "{}", true).Code; got != http.StatusForbidden {
		t.Fatalf("cross-origin connection mutation: %d", got)
	}
	r := httptest.NewRequest(http.MethodPost, h.origin+"/api/stop", strings.NewReader("{}"))
	r.Header.Set("Origin", h.origin)
	r.Header.Set("Content-Type", "application/json")
	r.Header.Set(core.ConnectionHeader, "previous-remote-connection")
	r.AddCookie(&http.Cookie{Name: core.SessionCookieName(h.origin), Value: h.session})
	w := httptest.NewRecorder()
	h.engine.ServeHTTP(w, r)
	if w.Code != http.StatusConflict {
		t.Fatalf("stale connection request reached local runtime: %d", w.Code)
	}
}

func TestRemoteIdentityPersistsAndQuarantinesCorruptFile(t *testing.T) {
	profile := t.TempDir()
	first, err := EnsureRemoteInstance(profile)
	if err != nil {
		t.Fatal(err)
	}
	again, err := EnsureRemoteInstance(profile)
	if err != nil || first != again {
		t.Fatal("identity changed on reconnect", err)
	}
	other, err := EnsureRemoteInstance(t.TempDir())
	if err != nil || first == other {
		t.Fatal("different instances share an identity", err)
	}

	path := filepath.Join(profile, "remote-instance.json")
	for _, tc := range []struct {
		name    string
		payload []byte
	}{
		{name: "invalid_id", payload: []byte(`{"id":"invalid"}`)},
		{name: "truncated_json", payload: []byte(`{"id":"abc`)},
		{name: "zero_bytes", payload: []byte{}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			caseProfile := t.TempDir()
			casePath := filepath.Join(caseProfile, "remote-instance.json")
			if err := os.WriteFile(casePath, tc.payload, 0o600); err != nil {
				t.Fatal(err)
			}
			regen, err := EnsureRemoteInstance(caseProfile)
			if err != nil {
				t.Fatalf("EnsureRemoteInstance should recover from %s, got err=%v", tc.name, err)
			}
			if !core.IsValidRemoteInstanceID(regen) {
				t.Fatalf("regenerated ID invalid: %q", regen)
			}
			matches, globErr := filepath.Glob(casePath + ".corrupt.*")
			if globErr != nil || len(matches) != 1 {
				t.Fatalf("expected 1 quarantined backup for %s, got %v (err=%v)", tc.name, matches, globErr)
			}
			preserved, readErr := os.ReadFile(matches[0])
			if readErr != nil || string(preserved) != string(tc.payload) {
				t.Fatalf("quarantined backup did not preserve original bytes: got=%q want=%q err=%v", string(preserved), string(tc.payload), readErr)
			}
			// Subsequent load returns the persisted regenerated ID stably.
			stable, err := EnsureRemoteInstance(caseProfile)
			if err != nil || stable != regen {
				t.Fatalf("regenerated ID did not persist: got=%q want=%q err=%v", stable, regen, err)
			}
		})
	}

	// Symlink file must still be rejected without touching target.
	symProfile := t.TempDir()
	targetFile := filepath.Join(symProfile, "outside.json")
	if err := os.WriteFile(targetFile, []byte(`{"id":"invalid"}`), 0o600); err != nil {
		t.Fatal(err)
	}
	symPath := filepath.Join(symProfile, "remote-instance.json")
	if err := os.Symlink(targetFile, symPath); err == nil {
		if _, err := EnsureRemoteInstance(symProfile); err == nil {
			t.Fatal("symlink remote-instance.json must be rejected")
		}
	}
	_ = path
}

func TestRemoteManifestReportsAudioFalse(t *testing.T) {
	h := newTestHarness(t, nil, nil)
	w := h.request(http.MethodGet, "/api/remote/manifest", "", "", true)
	if w.Code != http.StatusOK {
		t.Fatalf("GET /api/remote/manifest got %d: %s", w.Code, w.Body.String())
	}
	var entry RemoteEntry
	if err := json.Unmarshal(w.Body.Bytes(), &entry); err != nil {
		t.Fatal(err)
	}
	audio, ok := entry.Capabilities["audio"]
	if !ok || audio {
		t.Fatalf("expected manifest capabilities.audio == false, got present=%v val=%v (%+v)", ok, audio, entry.Capabilities)
	}
}

func TestRemoteRoutePassesThroughProjectsDirectoriesLocally(t *testing.T) {
	called := false
	h := newTestHarness(t, nil, func(r *gin.Engine) {
		r.GET("/api/projects/directories", func(c *gin.Context) {
			called = true
			c.JSON(http.StatusOK, gin.H{"selectable": true})
		})
	})
	w := h.request(http.MethodGet, "/api/projects/directories", "", "", true)
	if w.Code != http.StatusOK || !called {
		t.Fatalf("expected local route passthrough: code=%d called=%v", w.Code, called)
	}
}

func TestRouteRemoteReusesSingleReverseProxyWithBufferPool(t *testing.T) {
	largeBody := strings.Repeat("A", 96<<10) // 96 KiB > 32 KiB BufferPool chunk
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusOK)
		_, _ = io.WriteString(w, `{"payload":"`+largeBody+`"}`)
	}))
	defer upstream.Close()

	svc := New(Deps{})
	defer svc.Close()

	p1 := svc.getReverseProxy()
	p2 := svc.getReverseProxy()
	if p1 == nil || p1 != p2 {
		t.Fatalf("expected single reused *httputil.ReverseProxy instance, got p1=%p p2=%p", p1, p2)
	}
	if p1.BufferPool == nil {
		t.Fatal("expected shared 32 KiB BufferPool attached to remote ReverseProxy")
	}

	gw := newDesktopGateway(nil, nil, nil)
	connID := gw.SetActiveSessionForTest(context.Background(), &Session{
		Origin:    upstream.URL,
		Transport: upstream.Client().Transport,
		Context:   context.Background(),
	})
	svc.desktop = gw

	router := gin.New()
	router.Use(func(c *gin.Context) {
		if svc.RouteRemote(c) {
			c.Abort()
			return
		}
		c.Next()
	})

	for i := range 3 {
		req := httptest.NewRequest(http.MethodGet, "http://localhost:17777/api/status?connection="+connID, nil)
		w := httptest.NewRecorder()
		router.ServeHTTP(w, req)
		if w.Code != http.StatusOK {
			t.Fatalf("iter %d: RouteRemote status = %d, body=%s", i, w.Code, w.Body.String())
		}
		if !strings.Contains(w.Body.String(), largeBody) {
			t.Fatalf("iter %d: proxied payload truncated (len=%d)", i, w.Body.Len())
		}
		if svc.getReverseProxy() != p1 {
			t.Fatal("ReverseProxy instance changed across RouteRemote requests")
		}
	}
}
