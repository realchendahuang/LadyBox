package remote

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/sylvinus/agent-vm/internal/workbench/core"
)

type gatewayLocalFixture struct {
	endpoint              *httptest.Server
	connections, commands atomic.Int32
	releaseOwnedIdleCalls atomic.Int32
	releaseUnusedCalls    atomic.Int32
	connectErr            error
	connectGate           chan struct{}
	status                DesktopLocalStatus
	release               func(DesktopLocalStatus, bool) error
	releaseOwnedIdle      func(DesktopLocalStatus) (bool, error)
	owned                 bool
}

func gatewayFixture(t *testing.T) (*testHarness, *gatewayLocalFixture) {
	t.Helper()
	f := &gatewayLocalFixture{status: DesktopLocalStatus{Known: true, Available: true}}
	f.endpoint = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		f.commands.Add(1)
		_, _ = w.Write([]byte(`{"upstream":"local-controller"}`))
	}))
	t.Cleanup(f.endpoint.Close)
	h := newTestHarness(t, func(deps *Deps) {
		deps.Local = f
	}, func(r *gin.Engine) {
		r.GET("/api/status", func(c *gin.Context) { c.JSON(http.StatusOK, gin.H{"ok": true}) })
		r.GET("/api/settings", func(c *gin.Context) { c.JSON(http.StatusOK, gin.H{"ok": true}) })
	})
	return h, f
}

func (f *gatewayLocalFixture) Connect(ctx context.Context) (*Session, error) {
	f.connections.Add(1)
	if f.connectGate != nil {
		select {
		case <-f.connectGate:
		case <-ctx.Done():
			return nil, ctx.Err()
		}
	}
	if f.connectErr != nil {
		return nil, f.connectErr
	}
	return &Session{
		Origin:    f.endpoint.URL,
		Client:    f.endpoint.Client(),
		Transport: f.endpoint.Client().Transport,
		Context:   ctx,
		Manifest:  core.PublicManifest{Platform: "linux", InstanceID: strings.Repeat("a", 64)},
	}, nil
}

func (f *gatewayLocalFixture) Status(context.Context) (DesktopLocalStatus, error) {
	return f.status, nil
}

func (f *gatewayLocalFixture) Release(_ context.Context, expected DesktopLocalStatus, stop bool) error {
	if f.release == nil {
		return errors.New("unexpected release")
	}
	return f.release(expected, stop)
}

func (f *gatewayLocalFixture) ReleaseOwnedIdle(_ context.Context, expected DesktopLocalStatus) (bool, error) {
	f.releaseOwnedIdleCalls.Add(1)
	if f.releaseOwnedIdle != nil {
		return f.releaseOwnedIdle(expected)
	}
	return f.owned, nil
}

func (f *gatewayLocalFixture) ReleaseUnused(context.Context, *Session) error {
	f.releaseUnusedCalls.Add(1)
	return nil
}

func candidateState(t *testing.T, d *DesktopGateway, want string) *core.DesktopCandidate {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		c := d.Context().Candidate
		if c != nil && c.Connection.State == want {
			return c
		}
		time.Sleep(5 * time.Millisecond)
	}
	t.Fatalf("candidate did not reach %s: %+v", want, d.Context().Candidate)
	return nil
}

func gatewayRequest(h *testHarness, path, generation string) *httptest.ResponseRecorder {
	r := httptest.NewRequest(http.MethodGet, h.origin+path, nil)
	r.AddCookie(&http.Cookie{Name: core.SessionCookieName(h.origin), Value: h.session})
	if generation != "" {
		r.Header.Set(core.ConnectionHeader, generation)
	}
	w := httptest.NewRecorder()
	h.engine.ServeHTTP(w, r)
	return w
}

func chooseLocal(t *testing.T, d *DesktopGateway, id string) string {
	t.Helper()
	c, e := d.Prepare(SwitchRequest{ConnectionID: id, Mode: "local"})
	if e != nil {
		t.Fatal(e)
	}
	candidateState(t, d, "connected")
	if e = d.Commit(context.Background(), SwitchRequest{ConnectionID: id, CandidateID: c.ID}); e != nil {
		t.Fatal(e)
	}
	return c.ID
}

func TestDesktopLocalGatewayLifecycleAndStaleIDs(t *testing.T) {
	h, f := gatewayFixture(t)
	d := h.service.Gateway()
	none := d.Context().ConnectionID
	if c := d.Context(); c.Mode != "none" || c.ConnectionID == "" || f.connections.Load() != 0 {
		t.Fatal("cold shell started a local controller", c)
	}
	if got := gatewayRequest(h, "/api/settings", none); got.Code != http.StatusConflict {
		t.Fatal("unselected view exposed a local business API", got.Code)
	}
	if _, err := d.Prepare(SwitchRequest{ConnectionID: none, Mode: "remote"}); err == nil {
		t.Fatal("gateway accepted unsupported remote mode")
	}
	local := chooseLocal(t, d, none)
	if got := gatewayRequest(h, "/api/status", local); got.Code != http.StatusOK || !strings.Contains(got.Body.String(), "local-controller") {
		t.Fatal("selected view did not go to the local controller", got.Code, got.Body.String())
	}
	if err := d.Disconnect(context.Background(), SwitchRequest{ConnectionID: local}); err != nil {
		t.Fatal(err)
	}
	second := chooseLocal(t, d, d.Context().ConnectionID)
	if second == local {
		t.Fatal("local reconnection reused a generation")
	}
	for _, stale := range []string{"", none, "local", local} {
		if got := gatewayRequest(h, "/api/status", stale); got.Code != http.StatusConflict {
			t.Fatalf("obsolete ID %q reached local runtime, code %d", stale, got.Code)
		}
	}
	if got := gatewayRequest(h, "/api/status", second); got.Code != http.StatusOK {
		t.Fatal("current connection rejected", got.Code)
	}
}

func TestDesktopLocalCandidateFailurePreservesGenerationGuard(t *testing.T) {
	h, f := gatewayFixture(t)
	d := h.service.Gateway()
	none := d.Context().ConnectionID
	f.connectErr = errors.New("controller unavailable")
	failed, err := d.Prepare(SwitchRequest{ConnectionID: none, Mode: "local"})
	if err != nil {
		t.Fatal(err)
	}
	candidateState(t, d, "failed")
	if got := gatewayRequest(h, "/api/status", failed.ID); got.Code != http.StatusConflict {
		t.Fatal("uncommitted candidate dispatched a business API", got.Code)
	}
	if err = d.Commit(context.Background(), SwitchRequest{ConnectionID: none, CandidateID: failed.ID}); err == nil {
		t.Fatal("failed candidate committed")
	}
	if err = d.CancelCandidate(SwitchRequest{ConnectionID: none, CandidateID: failed.ID}); err != nil {
		t.Fatal(err)
	}
	f.connectErr = nil
	local := chooseLocal(t, d, d.Context().ConnectionID)
	f.status = DesktopLocalStatus{Available: true, Known: true, ServiceRunning: true, ControllerID: "current-controller"}
	if err = d.StopLocalCard(context.Background(), SwitchRequest{ConnectionID: local, LocalControllerID: "wrong-id"}); err == nil {
		t.Fatal("wrong controller ID stopped local controller")
	}
	stopped := false
	f.release = func(observed DesktopLocalStatus, stop bool) error {
		stopped = stop && observed.ControllerID == "current-controller"
		return nil
	}
	if err = d.StopLocalCard(context.Background(), SwitchRequest{ConnectionID: local, LocalControllerID: "current-controller"}); err != nil {
		t.Fatal(err)
	}
	if !stopped || d.Context().Mode != "none" || d.Context().ConnectionID == local {
		t.Fatalf("stop local card left stale active view: stopped=%v ctx=%+v", stopped, d.Context())
	}
}

func TestDesktopGatewayReleaseOwnedIdleRespectsRunningWorkload(t *testing.T) {
	h, f := gatewayFixture(t)
	d := h.service.Gateway()
	f.owned = true

	// 1. "Keep running and quit": VM running -> must NOT release local controller.
	f.status = DesktopLocalStatus{Available: true, Known: true, ServiceRunning: true, Running: true, ControllerID: "ctrl-1"}
	released, err := d.ReleaseOwnedIdle(context.Background())
	if err != nil || released || f.releaseOwnedIdleCalls.Load() != 0 {
		t.Fatalf("running VM must never be released on quit: released=%v err=%v calls=%d", released, err, f.releaseOwnedIdleCalls.Load())
	}

	// 2. Live terminals or busy job -> must NOT release local controller.
	f.status = DesktopLocalStatus{Available: true, Known: true, ServiceRunning: true, LiveTerminals: 1, ControllerID: "ctrl-1"}
	if released, err = d.ReleaseOwnedIdle(context.Background()); err != nil || released || f.releaseOwnedIdleCalls.Load() != 0 {
		t.Fatalf("live terminals must not be released: released=%v err=%v calls=%d", released, err, f.releaseOwnedIdleCalls.Load())
	}
	f.status = DesktopLocalStatus{Available: true, Known: true, ServiceRunning: true, Busy: true, ControllerID: "ctrl-1"}
	if released, err = d.ReleaseOwnedIdle(context.Background()); err != nil || released || f.releaseOwnedIdleCalls.Load() != 0 {
		t.Fatalf("busy controller must not be released: released=%v err=%v calls=%d", released, err, f.releaseOwnedIdleCalls.Load())
	}

	// 3. Idle after "stop and quit" or cold quit -> MUST release owned idle controller.
	f.status = DesktopLocalStatus{Available: true, Known: true, ServiceRunning: true, Running: false, LiveTerminals: 0, Busy: false, ControllerID: "ctrl-1"}
	var observedID string
	f.releaseOwnedIdle = func(st DesktopLocalStatus) (bool, error) {
		observedID = st.ControllerID
		return true, nil
	}
	released, err = d.ReleaseOwnedIdle(context.Background())
	if err != nil || !released || f.releaseOwnedIdleCalls.Load() != 1 || observedID != "ctrl-1" {
		t.Fatalf("idle controller was not released: released=%v err=%v calls=%d id=%q", released, err, f.releaseOwnedIdleCalls.Load(), observedID)
	}
}

type shutdownTrackingRuntime struct {
	*fakeRuntime
	onShutdown func()
}

func (r *shutdownTrackingRuntime) IsDesktopEntry() bool { return true }
func (r *shutdownTrackingRuntime) Shutdown() {
	if r.onShutdown != nil {
		r.onShutdown()
	}
}

func TestWatchDesktopOwnersReleasesIdleLocalBeforeShutdown(t *testing.T) {
	prevPoll := desktopOwnerPollInterval
	desktopOwnerPollInterval = 15 * time.Millisecond
	t.Cleanup(func() { desktopOwnerPollInterval = prevPoll })

	for _, tc := range []struct {
		name            string
		running         bool
		wantReleaseCall bool
	}{
		{name: "idle_quit_releases_local", running: false, wantReleaseCall: true},
		{name: "keep_running_preserves_local", running: true, wantReleaseCall: false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			f := &gatewayLocalFixture{
				owned: true,
				status: DesktopLocalStatus{
					Available:      true,
					Known:          true,
					ServiceRunning: true,
					Running:        tc.running,
					ControllerID:   "ctrl-" + tc.name,
				},
			}
			var releaseObservedBeforeShutdown atomic.Bool
			shutdownCh := make(chan struct{})
			rt := &shutdownTrackingRuntime{
				fakeRuntime: newFakeRuntime(t.TempDir(), "http://localhost:17777", strings.Repeat("b", 64)),
				onShutdown: func() {
					releaseObservedBeforeShutdown.Store(f.releaseOwnedIdleCalls.Load() > 0)
					close(shutdownCh)
				},
			}
			svc := New(Deps{
				Runtime: rt,
				Local:   f,
			})
			defer func() { _ = svc.Close() }()

			// Register a guaranteed non-existent PID as the sole window owner so the
			// watcher detects owner exit on its very next tick.
			svc.ownerMu.Lock()
			svc.windowOwners = map[int]bool{99999999: true}
			svc.ownerMu.Unlock()

			select {
			case <-shutdownCh:
			case <-time.After(3 * time.Second):
				t.Fatal("watchDesktopOwners did not trigger shutdown after owner exited")
			}
			if got := f.releaseOwnedIdleCalls.Load() > 0; got != tc.wantReleaseCall {
				t.Fatalf("releaseOwnedIdle called=%v, want %v", got, tc.wantReleaseCall)
			}
			if tc.wantReleaseCall && !releaseObservedBeforeShutdown.Load() {
				t.Fatal("ReleaseOwnedIdle must run before gateway Shutdown")
			}
		})
	}
}

func TestDesktopGatewayConcurrentDualWindowReusesCandidateAndCommitsIdempotently(t *testing.T) {
	h, f := gatewayFixture(t)
	d := h.service.Gateway()
	f.connectGate = make(chan struct{})
	none := d.Context().ConnectionID

	// Two desktop windows concurrently prepare local connection on the same generation.
	var (
		wg sync.WaitGroup
		c1 *core.DesktopCandidate
		c2 *core.DesktopCandidate
		e1 error
		e2 error
	)
	wg.Add(2)
	go func() {
		defer wg.Done()
		c1, e1 = d.Prepare(SwitchRequest{ConnectionID: none, Mode: "local"})
	}()
	go func() {
		defer wg.Done()
		c2, e2 = d.Prepare(SwitchRequest{ConnectionID: none, Mode: "local"})
	}()
	wg.Wait()

	if e1 != nil || e2 != nil {
		t.Fatalf("concurrent dual-window Prepare failed: e1=%v e2=%v", e1, e2)
	}
	if c1 == nil || c2 == nil || c1.ID != c2.ID {
		t.Fatalf("concurrent Prepare did not reuse the same candidate: c1=%+v c2=%+v", c1, c2)
	}

	close(f.connectGate)
	candidateState(t, d, "connected")
	if got := f.connections.Load(); got != 1 {
		t.Fatalf("expected exactly 1 Connect() call across dual windows, got %d", got)
	}

	// Both windows concurrently commit the shared candidate; neither should receive 409.
	var commitErr1, commitErr2 error
	wg.Add(2)
	go func() {
		defer wg.Done()
		commitErr1 = d.Commit(context.Background(), SwitchRequest{ConnectionID: none, CandidateID: c1.ID})
	}()
	go func() {
		defer wg.Done()
		commitErr2 = d.Commit(context.Background(), SwitchRequest{ConnectionID: none, CandidateID: c2.ID})
	}()
	wg.Wait()

	if commitErr1 != nil || commitErr2 != nil {
		t.Fatalf("concurrent Commit for shared candidate failed: err1=%v err2=%v", commitErr1, commitErr2)
	}
	if got := d.Context(); got.Mode != "local" || got.ConnectionID != c1.ID {
		t.Fatalf("unexpected context after dual-window commit: %+v", got)
	}
}

func TestDesktopGatewayOnSelectionChangedInvokedOnCommitAndDisconnect(t *testing.T) {
	var resets atomic.Int32
	f := &gatewayLocalFixture{status: DesktopLocalStatus{Known: true, Available: true}}
	f.endpoint = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"ok":true}`))
	}))
	t.Cleanup(f.endpoint.Close)

	h := newTestHarness(t, func(deps *Deps) {
		deps.Local = f
		deps.OnSelectionChanged = func() {
			resets.Add(1)
		}
	}, nil)
	d := h.service.Gateway()

	none := d.Context().ConnectionID
	localID := chooseLocal(t, d, none)
	if got := resets.Load(); got != 1 {
		t.Fatalf("expected OnSelectionChanged called once on Commit, got %d", got)
	}
	if err := d.Disconnect(context.Background(), SwitchRequest{ConnectionID: localID}); err != nil {
		t.Fatal(err)
	}
	if got := resets.Load(); got != 2 {
		t.Fatalf("expected OnSelectionChanged called again on Disconnect, got %d", got)
	}
}

func TestDesktopGatewayCancelDoesNotBlockOnFailedLaunchCleanup(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("unix executable script fixture")
	}
	dir := t.TempDir()
	profile := filepath.Join(dir, "local")
	config := filepath.Join(profile, "config.json")
	// Fake controller binary that exits immediately without writing control.json.
	fakeExe := filepath.Join(dir, "fake-cage")
	if err := os.WriteFile(fakeExe, []byte("#!/bin/sh\nexit 0\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	localCtrl := NewDesktopLocalController(config, fakeExe)
	d := newDesktopGateway(localCtrl, nil, nil)
	defer d.close()

	none := d.Context().ConnectionID
	cand, err := d.Prepare(SwitchRequest{ConnectionID: none, Mode: "local"})
	if err != nil {
		t.Fatal(err)
	}
	// Let Connect spawn fake-cage and enter the 32s bootstrap poll loop.
	time.Sleep(150 * time.Millisecond)

	start := time.Now()
	if err := d.CancelCandidate(SwitchRequest{ConnectionID: none, CandidateID: cand.ID}); err != nil {
		t.Fatalf("CancelCandidate failed: %v", err)
	}
	if elapsed := time.Since(start); elapsed > 2*time.Second {
		t.Fatalf("CancelCandidate blocked on releaseFailedLaunch for %v (must not stall d.change.Lock())", elapsed)
	}

	// Verify gateway close also completes immediately without hanging.
	closeStart := time.Now()
	d.close()
	if elapsed := time.Since(closeStart); elapsed > 2*time.Second {
		t.Fatalf("DesktopGateway.close blocked for %v", elapsed)
	}
}

func TestDesktopGatewayDualWindowCancelRefCountProtectsRemainingWaiter(t *testing.T) {
	t.Run("window1_cancel_preserves_candidate_for_window2_commit", func(t *testing.T) {
		h, f := gatewayFixture(t)
		d := h.service.Gateway()
		f.connectGate = make(chan struct{})
		none := d.Context().ConnectionID

		c1, err := d.Prepare(SwitchRequest{ConnectionID: none, Mode: "local"})
		if err != nil {
			t.Fatal(err)
		}
		c2, err := d.Prepare(SwitchRequest{ConnectionID: none, Mode: "local"})
		if err != nil {
			t.Fatal(err)
		}
		if c1.ID != c2.ID {
			t.Fatalf("expected shared candidate ID, got %q vs %q", c1.ID, c2.ID)
		}

		// Window 1 cancels while Window 2 is still waiting: candidate must NOT be discarded.
		if err := d.CancelCandidate(SwitchRequest{ConnectionID: none, CandidateID: c1.ID}); err != nil {
			t.Fatalf("window 1 cancel failed: %v", err)
		}
		if got := d.Context().Candidate; got == nil || got.ID != c1.ID {
			t.Fatalf("candidate unexpectedly discarded while window 2 still waiting: %+v", got)
		}
		if got := f.releaseUnusedCalls.Load(); got != 0 {
			t.Fatalf("ReleaseUnused called prematurely (%d times)", got)
		}

		// Allow Connect to complete and let Window 2 commit cleanly.
		close(f.connectGate)
		candidateState(t, d, "connected")
		if err := d.Commit(context.Background(), SwitchRequest{ConnectionID: none, CandidateID: c2.ID}); err != nil {
			t.Fatalf("window 2 commit failed after window 1 cancel: %v", err)
		}
		if got := d.Context(); got.Mode != "local" || got.ConnectionID != c2.ID {
			t.Fatalf("unexpected active context after window 2 commit: %+v", got)
		}
	})

	t.Run("final_waiter_cancel_discards_candidate_and_releases_unused", func(t *testing.T) {
		h, f := gatewayFixture(t)
		d := h.service.Gateway()
		none := d.Context().ConnectionID

		c1, err := d.Prepare(SwitchRequest{ConnectionID: none, Mode: "local"})
		if err != nil {
			t.Fatal(err)
		}
		c2, err := d.Prepare(SwitchRequest{ConnectionID: none, Mode: "local"})
		if err != nil || c1.ID != c2.ID {
			t.Fatalf("expected reused candidate: c1=%+v c2=%+v err=%v", c1, c2, err)
		}
		candidateState(t, d, "connected")

		// First cancel decrements waiters 2 -> 1 without discarding.
		if err := d.CancelCandidate(SwitchRequest{ConnectionID: none, CandidateID: c1.ID}); err != nil {
			t.Fatal(err)
		}
		if d.Context().Candidate == nil || f.releaseUnusedCalls.Load() != 0 {
			t.Fatalf("candidate discarded too early: cand=%+v releaseUnused=%d", d.Context().Candidate, f.releaseUnusedCalls.Load())
		}

		// Second cancel decrements waiters 1 -> 0 and discards + calls ReleaseUnused.
		if err := d.CancelCandidate(SwitchRequest{ConnectionID: none, CandidateID: c2.ID}); err != nil {
			t.Fatal(err)
		}
		if d.Context().Candidate != nil {
			t.Fatalf("candidate not cleared after final waiter cancelled: %+v", d.Context().Candidate)
		}
		if got := f.releaseUnusedCalls.Load(); got != 1 {
			t.Fatalf("expected 1 ReleaseUnused call after final cancel, got %d", got)
		}
	})
}
