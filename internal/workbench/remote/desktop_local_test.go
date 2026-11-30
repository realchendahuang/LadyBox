package remote

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"sync"
	"testing"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/sylvinus/agent-vm/internal/host"
	"github.com/sylvinus/agent-vm/internal/workbench/core"
	"github.com/sylvinus/agent-vm/internal/workbench/openapi"
)

func TestDesktopLocalProbeLeavesColdProfileUntouched(t *testing.T) {
	root := t.TempDir()
	exe, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	d := NewDesktopLocalController(filepath.Join(root, "local", "config.json"), exe)
	st, err := d.Status(context.Background())
	if err != nil || !st.Available || !st.Known || st.Running || st.ServiceRunning {
		t.Fatalf("cold probe: %+v %v", st, err)
	}
	if entries, err := os.ReadDir(root); err != nil || len(entries) != 0 {
		t.Fatalf("probe initialized a local workload: %v %v", entries, err)
	}
}

func TestDesktopLocalReleaseHasIndependentLauncherGuards(t *testing.T) {
	h := newTestHarness(t, nil, nil)
	path := filepath.Join(h.profile, "state", "lima", "fixture", "cage-running.json")
	if err := os.MkdirAll(filepath.Dir(path), 0700); err != nil {
		t.Fatal(err)
	}
	if err := core.WritePrivate(path, map[string]int{"pid": os.Getpid()}); err != nil {
		t.Fatal(err)
	}
	observed := h.service.DesktopLocalSnapshot().ControllerID
	for _, tc := range []struct {
		name, token, identity string
		stop                  bool
		status                int
	}{
		{"browser cookie cannot stop", "", observed, true, http.StatusUnauthorized},
		{"previous controller", h.token, "previous", true, http.StatusConflict},
		{"idle handoff cannot stop workload", h.token, observed, false, http.StatusConflict},
	} {
		t.Run(tc.name, func(t *testing.T) {
			b, _ := json.Marshal(DesktopLocalRequest{Token: tc.token, ControllerID: tc.identity, Running: true, Stop: tc.stop})
			got := h.request(http.MethodPost, "/api/desktop-local/release", h.origin, string(b), true)
			if got.Code != tc.status || h.jobs.Snapshot().ID != "" {
				t.Fatalf("result=%d, job=%+v", got.Code, h.jobs.Snapshot())
			}
		})
	}
	h.jobs.setJobForTest(core.Job{ID: "another-completed-job"})
	b, _ := json.Marshal(DesktopLocalRequest{Token: h.token, ControllerID: observed, Running: true, Stop: true})
	if w := h.request(http.MethodPost, "/api/desktop-local/release", h.origin, string(b), true); w.Code != http.StatusConflict {
		t.Fatalf("old workload confirmation was accepted: %d", w.Code)
	}
}

func TestDesktopLocalStopMustFinishItsOwnJobBeforeHandoff(t *testing.T) {
	exited := make(chan struct{})
	var h *testHarness
	h = newTestHarness(t, func(deps *Deps) {
		deps.Env = &fakeEnvLifecycle{
			onStop: func() error {
				h.terminal.CloseAll()
				return nil
			},
		}
		deps.HandoffLocked = func(c *gin.Context) {
			h.runtime.OpUnlock()
			c.JSON(http.StatusOK, HandoffStoppingResponse{Stopping: true})
			close(exited)
		}
	}, nil)
	h.terminal.SetLive("live")

	release := func(input DesktopLocalRequest) (int, DesktopLocalReply) {
		input.Token = h.token
		b, _ := json.Marshal(input)
		w := h.request(http.MethodPost, "/api/desktop-local/release", h.origin, string(b), false)
		var reply DesktopLocalReply
		if w.Code == http.StatusOK {
			if err := json.Unmarshal(w.Body.Bytes(), &reply); err != nil {
				t.Fatal(err)
			}
		}
		return w.Code, reply
	}
	view := h.service.DesktopLocalSnapshot()
	code, job := release(DesktopLocalRequest{ControllerID: view.ControllerID, Terminals: 1, Stop: true})
	if code != http.StatusOK || !job.JobRunning || job.JobID == "" {
		t.Fatalf("stop %d %+v", code, job)
	}
	deadline := time.Now().Add(5 * time.Second)
	for {
		view = h.service.DesktopLocalSnapshot()
		if !view.JobRunning || time.Now().After(deadline) {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}
	if view.JobID != job.JobID || view.JobFailed || view.JobRunning || view.LiveTerminals != 0 {
		t.Fatalf("job outcome %+v", view)
	}
	if code, _ := release(DesktopLocalRequest{ControllerID: view.ControllerID, JobID: "different"}); code != http.StatusConflict {
		t.Fatalf("handoff for different job %d", code)
	}
	if code, _ := release(DesktopLocalRequest{ControllerID: view.ControllerID, JobID: job.JobID}); code != http.StatusOK {
		t.Fatalf("handoff %d", code)
	}
	select {
	case <-exited:
	case <-time.After(time.Second):
		t.Fatal("approved idle owner did not exit")
	}
}

// TestServeShutdownHandoff acts as the minimal isolated controller subprocess invoked by
// TestDesktopLocalAuthenticatedViewAndIdleExit when CAGE_TEST_SHUTDOWN_CONFIG is set.
func TestServeShutdownHandoff(t *testing.T) {
	configPath := os.Getenv("CAGE_TEST_SHUTDOWN_CONFIG")
	if configPath == "" {
		return
	}
	profile := filepath.Dir(configPath)
	if err := host.EnsurePrivateDir(profile); err != nil {
		t.Fatal(err)
	}
	lock, err := core.OpenControllerLock(profile, os.O_CREATE|os.O_RDWR)
	if err != nil {
		t.Fatal(err)
	}
	defer lock.Close()
	if err := core.LockControllerForStart(lock); err != nil {
		t.Fatal(err)
	}
	defer func() { _ = core.UnlockController(lock) }()

	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	port := listener.Addr().(*net.TCPAddr).Port
	origin := fmt.Sprintf("http://127.0.0.1:%d", port)
	originLocalhost := fmt.Sprintf("http://localhost:%d", port)
	id, err := core.CurrentController()
	if err != nil {
		t.Fatal(err)
	}
	instanceID, err := EnsureRemoteInstance(profile)
	if err != nil {
		t.Fatal(err)
	}
	token := core.RandomToken()
	session := core.RandomToken()
	controlPath := filepath.Join(profile, "control.json")
	if err := core.WritePrivate(controlPath, core.ControlFile{
		Port:       port,
		Token:      token,
		PID:        os.Getpid(),
		Controller: id,
	}); err != nil {
		t.Fatal(err)
	}
	defer os.Remove(controlPath)

	auth := &fakeAuth{origin: originLocalhost, session: session, token: token}
	rt := newFakeRuntime(profile, originLocalhost, instanceID)
	rt.configPath = configPath

	gin.SetMode(gin.TestMode)
	engine := gin.New()
	engine.Use(core.HostCheck(originLocalhost), core.OriginCheck(originLocalhost), core.SessionAuth(core.SessionCookieName(originLocalhost), session))
	var svc *Service
	var server *http.Server
	var shutdownOnce sync.Once
	shutdown := func() {
		shutdownOnce.Do(func() {
			rt.SetClosing(true)
			ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
			defer cancel()
			_ = server.Shutdown(ctx)
			_ = server.Close()
		})
	}
	svc = New(Deps{
		Runtime:  rt,
		Auth:     auth,
		Jobs:     &fakeJobs{},
		Terminal: &fullFakeTerminals{},
		Mobile:   &fakeMobile{},
		Identity: id,
		HandoffLocked: func(c *gin.Context) {
			rt.OpUnlock()
			c.JSON(http.StatusOK, HandoffStoppingResponse{Stopping: true})
			_ = http.NewResponseController(c.Writer).Flush()
			go shutdown()
		},
	})
	defer func() { _ = svc.Close() }()

	engine.Use(core.PlatformGuard(core.PlatformGuardConfig{
		HandleRemote: svc.RouteRemote,
		HasTrustedView: func(c *gin.Context) bool {
			return core.HasTrustedView(c.Request, originLocalhost, token)
		},
	}))

	reg := openapi.NewRegistry("cage", "test")
	svc.RegisterRoutes(reg)
	reg.Mount(engine)
	engine.POST("/api/launch", func(c *gin.Context) {
		var in struct {
			Token string `json:"token"`
		}
		if !core.ReadJSON(c, &in) || !core.VerifyLauncherToken(c, in.Token, token) {
			return
		}
		c.JSON(http.StatusOK, core.LaunchResponse{
			ConfigPath: configPath,
			URL:        originLocalhost + "/?launch=1#" + auth.IssueTicket(),
			Controller: id,
		})
	})
	engine.POST("/api/session", func(c *gin.Context) {
		var in struct {
			Token string `json:"token"`
		}
		if !core.ReadJSON(c, &in) || !auth.ConsumeTicket(in.Token) {
			core.AbortError(c, http.StatusUnauthorized, "bad ticket")
			return
		}
		http.SetCookie(c.Writer, &http.Cookie{
			Name:     core.SessionCookieName(originLocalhost),
			Value:    session,
			Path:     "/",
			HttpOnly: true,
			SameSite: http.SameSiteStrictMode,
		})
		c.JSON(http.StatusOK, OKResponse{OK: true})
	})
	engine.GET("/api/status", func(c *gin.Context) {
		c.JSON(http.StatusOK, gin.H{"ready": true})
	})

	_ = origin
	server = &http.Server{Handler: engine, ReadHeaderTimeout: 5 * time.Second}
	if err := server.Serve(listener); err != nil && !errors.Is(err, http.ErrServerClosed) {
		t.Fatal(err)
	}
}

// A real local controller subprocess owns the lock and launch ticket. This test verifies
// that closing a view preserves its controller and that only its reported identity can release it.
func TestDesktopLocalAuthenticatedViewAndIdleExit(t *testing.T) {
	profile := filepath.Join(t.TempDir(), "local")
	config := filepath.Join(profile, "config.json")
	exe, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 25*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, exe, "-test.run=^TestServeShutdownHandoff$", "-test.timeout=25s")
	cmd.Env = append(os.Environ(), "CAGE_TEST_SHUTDOWN_CONFIG="+config)
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	done := make(chan struct{})
	var waitErr error
	go func() { waitErr = cmd.Wait(); close(done) }()
	t.Cleanup(func() {
		cancel()
		select {
		case <-done:
		case <-time.After(3 * time.Second):
		}
	})
	d := NewDesktopLocalController(config, exe)
	var st DesktopLocalStatus
	for {
		st, err = d.Status(ctx)
		if err == nil && st.Known && st.ServiceRunning {
			break
		}
		select {
		case <-ctx.Done():
			t.Fatal("controller did not start")
		case <-done:
			t.Fatal("controller exited", waitErr)
		case <-time.After(50 * time.Millisecond):
		}
	}
	session, err := d.Connect(ctx)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = session.Close() })
	req, _ := http.NewRequestWithContext(ctx, http.MethodGet, session.Origin+"/api/status", nil)
	req.Header.Set("Cookie", "untrusted=123")
	req.Header.Set("Origin", "https://not-the-controller.invalid")
	res, err := session.Client.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	res.Body.Close()
	if res.StatusCode != http.StatusOK {
		t.Fatalf("authenticated view: %d", res.StatusCode)
	}
	if err = session.Close(); err != nil {
		t.Fatal(err)
	}
	after, err := d.Status(ctx)
	if err != nil || !after.ServiceRunning || after.ControllerID != st.ControllerID {
		t.Fatalf("view closed controller: %+v %v", after, err)
	}
	if released, err := d.(*DesktopLocal).ReleaseOwnedIdle(ctx, after); err != nil || released {
		t.Fatalf("independently started service auto-release: released=%v err=%v", released, err)
	}
	if after, err = d.Status(ctx); err != nil || !after.ServiceRunning || after.ControllerID != st.ControllerID {
		t.Fatalf("independent owner was lost: %+v %v", after, err)
	}
	stale := st
	stale.ControllerID = fmt.Sprintf("%064x", 1)
	if err = d.Release(ctx, stale, false); err == nil {
		t.Fatal("stale handoff accepted")
	}
	if err = d.Release(ctx, st, false); err != nil {
		t.Fatal(err)
	}
	<-done
	if waitErr != nil {
		t.Fatal(waitErr)
	}
	if _, err := os.Stat(filepath.Join(profile, "control.json")); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("released controller record still exists: %v", err)
	}
}

// A desktop-launched local controller (bearing CAGE_DESKTOP_START_ID) kept alive across
// a prior "keep running and quit" session must be adopted on reattach so a subsequent
// idle or stop-and-quit exit releases it cleanly without leaving an orphan process.
func TestDesktopLocalAdoptsDesktopLaunchedControllerAndReleasesIdle(t *testing.T) {
	profile := filepath.Join(t.TempDir(), "local")
	config := filepath.Join(profile, "config.json")
	exe, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 25*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, exe, "-test.run=^TestServeShutdownHandoff$", "-test.timeout=25s")
	cmd.Env = append(os.Environ(),
		"CAGE_TEST_SHUTDOWN_CONFIG="+config,
		"CAGE_DESKTOP_START_ID=prior-desktop-launch-token",
	)
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	done := make(chan struct{})
	var waitErr error
	go func() { waitErr = cmd.Wait(); close(done) }()
	t.Cleanup(func() {
		cancel()
		select {
		case <-done:
		case <-time.After(3 * time.Second):
		}
	})
	d := NewDesktopLocalController(config, exe)
	var st DesktopLocalStatus
	for {
		st, err = d.Status(ctx)
		if err == nil && st.Known && st.ServiceRunning {
			break
		}
		select {
		case <-ctx.Done():
			t.Fatal("controller did not start")
		case <-done:
			t.Fatal("controller exited", waitErr)
		case <-time.After(50 * time.Millisecond):
		}
	}
	session, err := d.Connect(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if err = session.Close(); err != nil {
		t.Fatal(err)
	}
	after, err := d.Status(ctx)
	if err != nil || !after.ServiceRunning {
		t.Fatalf("expected controller running before ReleaseOwnedIdle: %+v %v", after, err)
	}
	released, err := d.ReleaseOwnedIdle(ctx, after)
	if err != nil || !released {
		t.Fatalf("adopted desktop-launched idle controller was not released: released=%v err=%v", released, err)
	}
	<-done
	if waitErr != nil {
		t.Fatal(waitErr)
	}
	if _, err := os.Stat(filepath.Join(profile, "control.json")); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("released controller record still exists: %v", err)
	}
}
