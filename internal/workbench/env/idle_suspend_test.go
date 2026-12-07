package env

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/gorilla/websocket"

	"github.com/sylvinus/agent-vm/internal/cage"
	"github.com/sylvinus/agent-vm/internal/workbench/core"
)

type inspectingFakeDisplay struct {
	mu          sync.Mutex
	activeViews int
}

func (d *inspectingFakeDisplay) AcquireBrowserView() (func(), error) {
	d.mu.Lock()
	d.activeViews++
	d.mu.Unlock()
	return func() {
		d.mu.Lock()
		d.activeViews--
		d.mu.Unlock()
	}, nil
}
func (d *inspectingFakeDisplay) ResetBrowserViews()      {}
func (d *inspectingFakeDisplay) BackgroundBrowserViews() {}
func (d *inspectingFakeDisplay) StreamVNC(*gin.Context, io.Reader, io.Writer, func()) {
}
func (d *inspectingFakeDisplay) HasActiveBrowserViews() bool {
	d.mu.Lock()
	defer d.mu.Unlock()
	return d.activeViews > 0
}
func (d *inspectingFakeDisplay) setActive(n int) {
	d.mu.Lock()
	d.activeViews = n
	d.mu.Unlock()
}

type countingFakeEvents struct {
	fakeEvents
	clients atomic.Int32
}

func (e *countingFakeEvents) ClientCount() int {
	return int(e.clients.Load())
}

func healthyLowCPUStatus() (cage.ResourceStatus, error) {
	return cage.ResourceStatus{
		Version:    1,
		UpdatedAt:  time.Now(),
		CPUPercent: 1.5,
		Guest: &cage.ResourceSample{
			Total:     4 << 30,
			Available: 3 << 30,
		},
	}, nil
}

func waitIdleJobDone(t *testing.T, s *Service) {
	t.Helper()
	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		if !s.Busy() {
			s.idle.mu.Lock()
			suspending := s.idle.suspending
			s.idle.mu.Unlock()
			if !suspending {
				return
			}
		}
		time.Sleep(5 * time.Millisecond)
	}
	t.Fatalf("timed out waiting for idle-suspend job to finish; job=%+v", s.Snapshot())
}

func TestParseIdleSuspendMinutesAndEnvDefault(t *testing.T) {
	cases := []struct {
		raw  string
		want time.Duration
	}{
		{"", 0},
		{"0", 0},
		{"-10", 0},
		{"abc", 0},
		{"1.5", 0},
		{"15", 15 * time.Minute},
		{" 30 ", 30 * time.Minute},
		{"99999999", maxIdleSuspendMinutes * time.Minute},
	}
	for _, tc := range cases {
		if got := parseIdleSuspendMinutes(tc.raw); got != tc.want {
			t.Errorf("parseIdleSuspendMinutes(%q) = %v, want %v", tc.raw, got, tc.want)
		}
	}

	t.Setenv(IdleSuspendMinutesEnv, "")
	hDefault := newTestHarness(t)
	if got := hDefault.svc.IdleSuspendTimeout(); got != 0 {
		t.Fatalf("default idle suspend timeout = %v, want 0 (disabled)", got)
	}
	if hDefault.svc.IdleSuspendState().Enabled {
		t.Fatalf("expected idle suspend disabled by default")
	}

	t.Setenv(IdleSuspendMinutesEnv, "20")
	hEnabled := newTestHarness(t)
	if got := hEnabled.svc.IdleSuspendTimeout(); got != 20*time.Minute {
		t.Fatalf("env idle suspend timeout = %v, want 20m", got)
	}
	if !hEnabled.svc.IdleSuspendState().Enabled {
		t.Fatalf("expected idle suspend enabled when env is 20")
	}
}

func TestIdleSuspendTriggersStopEnvironmentAfterContinuousIdle(t *testing.T) {
	t.Setenv(IdleSuspendMinutesEnv, "")
	disp := &inspectingFakeDisplay{}
	h := newTestHarness(t, func(d *Deps) {
		d.Display = disp
	})

	// Create vz.json so StopEnvironment invokes cage stop --keep-proxy.
	instDir := h.svc.InstanceDir()
	if err := os.MkdirAll(instDir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(instDir, "vz.json"), []byte(`{"name":"test"}`), 0o600); err != nil {
		t.Fatal(err)
	}

	var mu sync.Mutex
	var cageCalls [][]string
	h.svc.runCageHook = func(args ...string) error {
		mu.Lock()
		cageCalls = append(cageCalls, append([]string(nil), args...))
		mu.Unlock()
		return nil
	}

	now := time.Date(2026, 12, 2, 12, 0, 0, 0, time.UTC)
	h.svc.idle.nowFn = func() time.Time { return now }
	h.svc.idle.resourceReader = healthyLowCPUStatus
	h.svc.SetReady(true)
	h.svc.SetIdleSuspendTimeout(15 * time.Minute)

	// First idle observation anchors idleSince.
	if h.svc.evaluateIdleSuspend() {
		t.Fatalf("must not suspend on first idle tick")
	}
	st := h.svc.IdleSuspendState()
	if !st.IdleSince.Equal(now) {
		t.Fatalf("idleSince = %v, want %v", st.IdleSince, now)
	}

	// Just short of the threshold: still no suspend.
	now = now.Add(14*time.Minute + 59*time.Second)
	if h.svc.evaluateIdleSuspend() {
		t.Fatalf("must not suspend before configured timeout")
	}

	// Cross threshold: submits idle-suspend job and invokes StopEnvironment().
	now = now.Add(time.Second)
	if !h.svc.evaluateIdleSuspend() {
		t.Fatalf("expected idle suspend to trigger at 15m")
	}
	waitIdleJobDone(t, h.svc)

	mu.Lock()
	calls := slices.Clone(cageCalls)
	mu.Unlock()
	if len(calls) != 1 || !slices.Equal(calls[0], []string{"stop", "--keep-proxy"}) {
		t.Fatalf("unexpected cage stop calls: %v", calls)
	}
	if h.svc.IsReady() {
		t.Fatalf("expected service ready=false after auto-suspend")
	}
	if got := h.svc.IdleSuspendState().SuspendCount; got != 1 {
		t.Fatalf("SuspendCount = %d, want 1", got)
	}

	// Subsequent evaluations while stopped must remain no-ops.
	now = now.Add(30 * time.Minute)
	if h.svc.evaluateIdleSuspend() {
		t.Fatalf("must not re-trigger auto-suspend while VM is not ready")
	}
}

func TestIdleSuspendResetsTimerOnAnyActivity(t *testing.T) {
	t.Setenv(IdleSuspendMinutesEnv, "")
	disp := &inspectingFakeDisplay{}
	events := &countingFakeEvents{}
	h := newTestHarness(t, func(d *Deps) {
		d.Display = disp
		d.Events = events
	})

	var stopCalls atomic.Int32
	h.svc.idle.stopFn = func() error {
		stopCalls.Add(1)
		h.svc.SetReady(false)
		return nil
	}

	var cpuPercent float64 = 1.0
	var cpuErr error
	var cpuStatusErr string
	var hasGuest = true

	now := time.Date(2026, 12, 2, 13, 0, 0, 0, time.UTC)
	h.svc.idle.nowFn = func() time.Time { return now }
	h.svc.idle.resourceReader = func() (cage.ResourceStatus, error) {
		if cpuErr != nil {
			return cage.ResourceStatus{}, cpuErr
		}
		var g *cage.ResourceSample
		if hasGuest {
			g = &cage.ResourceSample{Total: 4 << 30, Available: 3 << 30}
		}
		return cage.ResourceStatus{
			Version:    1,
			UpdatedAt:  now,
			CPUPercent: cpuPercent,
			Error:      cpuStatusErr,
			Guest:      g,
		}, nil
	}
	h.svc.SetReady(true)
	h.svc.SetIdleSuspendTimeout(15 * time.Minute)

	// Helper: accumulate 14 minutes of idle, introduce an activity, clear it,
	// and verify the timer was completely reset.
	assertResetsOn := func(name string, activate func(), deactivate func(), wantReason string) {
		t.Helper()
		t.Run(name, func(t *testing.T) {
			h.svc.SetReady(true)
			h.svc.SetIdleSuspendTimeout(15 * time.Minute)

			if h.svc.evaluateIdleSuspend() {
				t.Fatalf("unexpected suspend on baseline tick")
			}
			now = now.Add(14 * time.Minute)
			if h.svc.evaluateIdleSuspend() {
				t.Fatalf("unexpected suspend at 14m")
			}

			activate()
			now = now.Add(2 * time.Minute) // total would be 16m if not reset
			if h.svc.evaluateIdleSuspend() {
				t.Fatalf("must not suspend while %s is active", name)
			}
			st := h.svc.IdleSuspendState()
			if !st.IdleSince.IsZero() {
				t.Fatalf("idleSince not reset during %s: %v", name, st.IdleSince)
			}
			if wantReason != "" && st.LastActiveReason != wantReason {
				t.Fatalf("LastActiveReason = %q, want %q", st.LastActiveReason, wantReason)
			}

			deactivate()
			// Re-anchor idle timer after activity ends.
			now = now.Add(10 * time.Second)
			if h.svc.evaluateIdleSuspend() {
				t.Fatalf("must not suspend immediately after %s ends", name)
			}
			now = now.Add(14 * time.Minute)
			if h.svc.evaluateIdleSuspend() {
				t.Fatalf("must not suspend only 14m after %s ended", name)
			}
			if stopCalls.Load() != 0 {
				t.Fatalf("unexpected stop call during %s", name)
			}
		})
	}

	assertResetsOn("live_terminal",
		func() { h.terminals.live = true },
		func() { h.terminals.live = false },
		"active_terminals",
	)
	assertResetsOn("mobile_turn",
		func() { h.mobile.activeTurns = true },
		func() { h.mobile.activeTurns = false },
		"active_mobile_turns",
	)
	assertResetsOn("browser_view",
		func() { disp.setActive(1) },
		func() { disp.setActive(0) },
		"active_browser_views",
	)
	var finishActivity func()
	assertResetsOn("non_control_stream",
		func() {
			events.clients.Store(1)
			_, done1, err := h.svc.BeginActivity(context.Background())
			if err != nil {
				t.Fatal(err)
			}
			_, done2, err := h.svc.BeginActivity(context.Background())
			if err != nil {
				t.Fatal(err)
			}
			finishActivity = func() {
				done2()
				done1()
				events.clients.Store(0)
			}
		},
		func() { finishActivity() },
		"active_browser_views",
	)
	assertResetsOn("running_storage_migration_job",
		func() { h.setJobForTest(Job{ID: "mig", Kind: "storage", Running: true}) },
		func() { h.setJobForTest(Job{}) },
		"job_running",
	)
	assertResetsOn("operation_lock_held_for_snapshot",
		func() { h.svc.op.Lock() },
		func() { h.svc.op.Unlock() },
		"operation_in_progress",
	)
	assertResetsOn("high_cpu_load",
		func() { cpuPercent = 18.4 },
		func() { cpuPercent = 1.2 },
		"cpu_active",
	)
	assertResetsOn("cpu_observation_missing",
		func() { cpuErr = errors.New("expired") },
		func() { cpuErr = nil },
		"cpu_observation_unavailable",
	)
	assertResetsOn("cpu_observation_error",
		func() { cpuStatusErr = "probe failed" },
		func() { cpuStatusErr = "" },
		"cpu_observation_unhealthy",
	)
	assertResetsOn("cpu_guest_sample_nil",
		func() { hasGuest = false },
		func() { hasGuest = true },
		"cpu_observation_unhealthy",
	)

	// Pure Control WS subscriber alone (activityCount == ClientCount) must NOT block idle suspend.
	// Reset baseline timeout after prior subtests before testing passive BeginActivity + explicit NotifyUserActivity.
	h.svc.SetIdleSuspendTimeout(15 * time.Minute)
	events.clients.Store(1)
	_, doneWS, err := h.svc.BeginActivity(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	defer doneWS()

	// Explicit NotifyUserActivity resets an accumulated idle window.
	now = now.Add(time.Minute)
	h.svc.evaluateIdleSuspend() // anchors idleSince = now
	now = now.Add(10 * time.Minute)
	h.svc.NotifyUserActivity()
	now = now.Add(10 * time.Minute)
	if h.svc.evaluateIdleSuspend() {
		t.Fatalf("must not suspend 10m after NotifyUserActivity")
	}
	// Now advance full 15m from the re-anchored tick with only the Control WS open.
	now = now.Add(15 * time.Minute)
	if !h.svc.evaluateIdleSuspend() {
		t.Fatalf("expected auto-suspend after 15m continuous idle with only control WS connected")
	}
	waitIdleJobDone(t, h.svc)
	if stopCalls.Load() != 1 {
		t.Fatalf("stopCalls = %d, want 1", stopCalls.Load())
	}
}

func TestIdleSuspendAbortsIfActivityArrivesDuringJobDispatch(t *testing.T) {
	t.Setenv(IdleSuspendMinutesEnv, "")
	disp := &inspectingFakeDisplay{}
	h := newTestHarness(t, func(d *Deps) {
		d.Display = disp
	})

	var stopCalls atomic.Int32
	h.svc.idle.stopFn = func() error {
		stopCalls.Add(1)
		return nil
	}
	now := time.Date(2026, 12, 2, 14, 0, 0, 0, time.UTC)
	h.svc.idle.nowFn = func() time.Time { return now }
	h.svc.idle.resourceReader = healthyLowCPUStatus
	h.svc.SetReady(true)
	h.svc.SetIdleSuspendTimeout(10 * time.Minute)

	// Hold s.op so the submitted idle-suspend job queues behind it, then make a
	// terminal active before releasing s.op.
	h.svc.op.Lock()
	submitted := h.svc.triggerIdleSuspend(10*time.Minute, now.UnixNano())
	if !submitted {
		h.svc.op.Unlock()
		t.Fatalf("expected triggerIdleSuspend to enqueue job")
	}
	h.terminals.live = true
	h.svc.op.Unlock()

	waitIdleJobDone(t, h.svc)
	if stopCalls.Load() != 0 {
		t.Fatalf("idle suspend must abort when terminal became active before op lock acquired; stopCalls=%d", stopCalls.Load())
	}
	if got := h.svc.IdleSuspendState().LastActiveReason; got != "active_terminals" {
		t.Fatalf("LastActiveReason = %q, want active_terminals", got)
	}
}

func TestIdleSuspendMonitorLoopAndCleanClose(t *testing.T) {
	t.Setenv(IdleSuspendMinutesEnv, "")
	disp := &inspectingFakeDisplay{}
	h := newTestHarness(t, func(d *Deps) {
		d.Display = disp
	})

	suspended := make(chan struct{}, 1)
	h.svc.idle.stopFn = func() error {
		h.svc.SetReady(false)
		select {
		case suspended <- struct{}{}:
		default:
		}
		return nil
	}
	h.svc.idle.resourceReader = healthyLowCPUStatus
	h.svc.SetReady(true)

	// StartMonitors with timeout=0 (disabled): idleSuspendLoop parks cleanly.
	h.svc.StartMonitors()

	// Exercise concurrent runtime mutations to verify zero races.
	var wg sync.WaitGroup
	for range 4 {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for range 10 {
				h.svc.NotifyUserActivity()
				_ = h.svc.IdleSuspendState()
			}
		}()
	}
	wg.Wait()

	// Dynamically enable with a short timeout and confirm background trigger fires.
	h.svc.SetIdleSuspendTimeout(40 * time.Millisecond)

	select {
	case <-suspended:
	case <-time.After(2 * time.Second):
		t.Fatalf("background idleSuspendLoop did not trigger auto-suspend; state=%+v", h.svc.IdleSuspendState())
	}
	waitIdleJobDone(t, h.svc)

	// Close must drain idleSuspendLoop cleanly and promptly.
	closed := make(chan error, 1)
	go func() {
		closed <- h.svc.Close()
	}()
	select {
	case err := <-closed:
		if err != nil {
			t.Fatalf("Close returned error: %v", err)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("Close hung waiting for idleSuspendLoop")
	}
}

func TestIdleSuspendPreferencePrecedencePersistenceAndDynamicUpdate(t *testing.T) {
	// 1. Precedence: runtime override > Preferences.IdleSuspendMinutes > LADYBOX_IDLE_SUSPEND_MINUTES.
	t.Setenv(IdleSuspendMinutesEnv, "45")
	h := newTestHarness(t)
	if got := h.svc.IdleSuspendTimeout(); got != 45*time.Minute {
		t.Fatalf("env fallback timeout = %v, want 45m", got)
	}

	prefs := h.svc.GetPreferences()
	prefs.IdleSuspendMinutes = 30
	h.svc.SetPreferences(prefs)
	if got := h.svc.IdleSuspendTimeout(); got != 30*time.Minute {
		t.Fatalf("preferences timeout = %v, want 30m", got)
	}

	// Resetting Preferences.IdleSuspendMinutes to 0 falls back to env (45m).
	prefs.IdleSuspendMinutes = 0
	h.svc.SetPreferences(prefs)
	if got := h.svc.IdleSuspendTimeout(); got != 45*time.Minute {
		t.Fatalf("preferences=0 fallback timeout = %v, want 45m", got)
	}

	// Explicit SetIdleSuspendTimeout runtime override takes top priority (including 0).
	h.svc.SetIdleSuspendTimeout(15 * time.Minute)
	if got := h.svc.IdleSuspendTimeout(); got != 15*time.Minute {
		t.Fatalf("runtime override timeout = %v, want 15m", got)
	}
	h.svc.SetIdleSuspendTimeout(0)
	if got := h.svc.IdleSuspendTimeout(); got != 0 {
		t.Fatalf("runtime override disable = %v, want 0", got)
	}
	if err := h.svc.Close(); err != nil {
		t.Fatal(err)
	}

	// 2. Settings HTTP round-trip, legacy omission compatibility, validation,
	// smooth idleSince reset on duration change, and live next-poll-cycle pickup.
	t.Setenv(IdleSuspendMinutesEnv, "")
	disp := &inspectingFakeDisplay{}
	h2 := newTestHarness(t, func(d *Deps) {
		d.Display = disp
	})
	defer func() { _ = h2.svc.Close() }()

	var clockMu sync.Mutex
	now := time.Date(2026, 12, 2, 16, 0, 0, 0, time.UTC)
	advanceClock := func(d time.Duration) time.Time {
		clockMu.Lock()
		defer clockMu.Unlock()
		now = now.Add(d)
		return now
	}
	h2.svc.idle.nowFn = func() time.Time {
		clockMu.Lock()
		defer clockMu.Unlock()
		return now
	}
	h2.svc.idle.resourceReader = healthyLowCPUStatus

	var stopCalls atomic.Int32
	suspended := make(chan struct{}, 2)
	h2.svc.idle.stopFn = func() error {
		stopCalls.Add(1)
		h2.svc.SetReady(false)
		select {
		case suspended <- struct{}{}:
		default:
		}
		return nil
	}
	h2.svc.SetReady(true)

	// Reject negative and excessive values on POST /api/settings.
	for _, badBody := range []string{
		`{"keyboard":"mac","dns_url":"https://1.1.1.1/dns-query","timezone":"Etc/UTC","locale":"en_US.UTF-8","browser_language":"en-US","idle_suspend_minutes":-5}`,
		`{"keyboard":"mac","dns_url":"https://1.1.1.1/dns-query","timezone":"Etc/UTC","locale":"en_US.UTF-8","browser_language":"en-US","idle_suspend_minutes":9999999}`,
	} {
		w := h2.req(http.MethodPost, "/api/settings", h2.svc.origin, badBody, true, false)
		if w.Code != http.StatusBadRequest {
			t.Fatalf("POST /api/settings with invalid idle_suspend_minutes (%s) = %d, want 400", badBody, w.Code)
		}
	}

	// Save 60m via Apply and accumulate 25m of continuous idle.
	cfg, err := core.LoadConfig(h2.svc.configPath)
	if err != nil {
		t.Fatal(err)
	}
	p60 := h2.svc.GetPreferences()
	p60.IdleSuspendMinutes = 60
	if err := h2.svc.Apply(core.SavedProfile{Config: cfg, Preferences: p60}, false); err != nil {
		t.Fatalf("Apply 60m: %v", err)
	}
	if h2.svc.evaluateIdleSuspend() {
		t.Fatal("unexpected suspend on initial anchor")
	}
	advanceClock(25 * time.Minute)
	if h2.svc.evaluateIdleSuspend() {
		t.Fatal("unexpected suspend at 25m with 60m timeout")
	}

	// Shorten preference from 60m -> 15m via Apply: idleSince MUST reset smoothly
	// rather than immediately suspending due to prior 25m idle accumulation.
	p15 := h2.svc.GetPreferences()
	p15.IdleSuspendMinutes = 15
	if err := h2.svc.Apply(core.SavedProfile{Config: cfg, Preferences: p15}, false); err != nil {
		t.Fatalf("Apply 15m: %v", err)
	}
	advanceClock(10 * time.Second)
	if h2.svc.evaluateIdleSuspend() {
		t.Fatal("shortening idle_suspend_minutes from 60m to 15m must reset idleSince, not suspend immediately")
	}
	if got := h2.svc.IdleSuspendState().IdleSince; got.IsZero() {
		t.Fatal("expected idleSince to re-anchor at current tick after duration change")
	}

	// Verify workbench.json persisted idle_suspend_minutes=15 and reload works.
	reloaded, err := loadPreferencesTolerant(h2.svc.profile)
	if err != nil {
		t.Fatalf("loadPreferencesTolerant: %v", err)
	}
	if reloaded.IdleSuspendMinutes != 15 {
		t.Fatalf("persisted IdleSuspendMinutes = %d, want 15", reloaded.IdleSuspendMinutes)
	}

	// GET /api/settings exposes idle_suspend_minutes=15; legacy POST omitting the field preserves 15.
	getW := h2.req(http.MethodGet, "/api/settings", "", "", true, false)
	if getW.Code != http.StatusOK {
		t.Fatalf("GET /api/settings = %d", getW.Code)
	}
	var settingsMap map[string]any
	if err := json.Unmarshal(getW.Body.Bytes(), &settingsMap); err != nil {
		t.Fatal(err)
	}
	if got, _ := settingsMap["idle_suspend_minutes"].(float64); int(got) != 15 {
		t.Fatalf("GET /api/settings idle_suspend_minutes = %v, want 15", settingsMap["idle_suspend_minutes"])
	}
	delete(settingsMap, "idle_suspend_minutes")
	legacyBytes, _ := json.Marshal(settingsMap)
	probeW := h2.req(http.MethodPost, "/api/settings", h2.svc.origin, string(legacyBytes), true, false)
	if probeW.Code != http.StatusOK {
		t.Fatalf("legacy POST /api/settings = %d: %s", probeW.Code, probeW.Body.String())
	}
	waitIdleJobDone(t, h2.svc)
	if got := h2.svc.GetPreferences().IdleSuspendMinutes; got != 15 {
		t.Fatalf("legacy POST /api/settings wiped IdleSuspendMinutes: got %d, want 15", got)
	}

	// Explicitly disable (0), start monitor loop with fast pollInterval, then enable via Apply
	// and verify next poll cycle picks up the new preference without needing SetIdleSuspendTimeout.
	p0 := h2.svc.GetPreferences()
	p0.IdleSuspendMinutes = 0
	if err := h2.svc.Apply(core.SavedProfile{Config: cfg, Preferences: p0}, false); err != nil {
		t.Fatalf("Apply 0m: %v", err)
	}
	h2.svc.idle.mu.Lock()
	h2.svc.idle.pollInterval = 15 * time.Millisecond
	h2.svc.idle.mu.Unlock()
	h2.svc.StartMonitors()

	if err := h2.svc.Apply(core.SavedProfile{Config: cfg, Preferences: p15}, false); err != nil {
		t.Fatalf("Apply 15m live: %v", err)
	}
	// Wait until background loop anchors idleSince on the next poll cycle.
	deadline := time.Now().Add(time.Second)
	for time.Now().Before(deadline) {
		if !h2.svc.IdleSuspendState().IdleSince.IsZero() {
			break
		}
		time.Sleep(5 * time.Millisecond)
	}
	if h2.svc.IdleSuspendState().IdleSince.IsZero() {
		t.Fatal("background loop did not anchor idleSince after enabling IdleSuspendMinutes in Apply")
	}

	advanceClock(15*time.Minute + time.Second)
	select {
	case <-suspended:
	case <-time.After(time.Second):
		t.Fatalf("background loop did not auto-suspend after advancing 15m; state=%+v", h2.svc.IdleSuspendState())
	}
	waitIdleJobDone(t, h2.svc)
	if stopCalls.Load() != 1 {
		t.Fatalf("stopCalls = %d, want 1", stopCalls.Load())
	}
}

func TestLockStandardResolutionUpgradesLegacyKasmVNCFrameRate(t *testing.T) {
	h := newTestHarness(t)
	script, err := h.svc.buildLockStandardResolutionScript(false)
	if err != nil {
		t.Fatalf("buildLockStandardResolutionScript: %v", err)
	}
	// Verify fallbackExec and ensure_flags tune legacy FrameRate 60 -> 30 + CompareFB 1 + VideoOutTime 2.
	for _, want := range []string{"-FrameRate 30", "-CompareFB 1", "-VideoOutTime 2", "-TreatLossless 9"} {
		if !containsString(script, want) {
			t.Fatalf("lock standard resolution script missing tuned KasmVNC flag %q", want)
		}
	}
	if err := h.svc.Close(); err != nil {
		t.Fatal(err)
	}
}

func containsString(haystack, needle string) bool {
	return len(needle) == 0 || len(haystack) >= len(needle) && indexOf(haystack, needle) >= 0
}

func indexOf(s, sub string) int {
	for i := 0; i+len(sub) <= len(s); i++ {
		if s[i:i+len(sub)] == sub {
			return i
		}
	}
	return -1
}

var _ core.DisplayViewController = (*inspectingFakeDisplay)(nil)

type bridgeBackedDisplay struct {
	svc any
}

func (b *bridgeBackedDisplay) AcquireBrowserView() (func(), error)                  { return func() {}, nil }
func (b *bridgeBackedDisplay) ResetBrowserViews()                                   {}
func (b *bridgeBackedDisplay) BackgroundBrowserViews()                              {}
func (b *bridgeBackedDisplay) StreamVNC(*gin.Context, io.Reader, io.Writer, func()) {}
func (b *bridgeBackedDisplay) HasActiveBrowserViews() bool {
	return core.InspectActiveBrowserViews(b.svc)
}
func (b *bridgeBackedDisplay) ActiveBrowserViewCount() int {
	return core.CountActiveBrowserViews(b.svc)
}

type countOnlyDisplaySvc struct {
	mu    sync.Mutex
	views int
}

func (c *countOnlyDisplaySvc) ActiveBrowserViewCount() int {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.views
}

func TestReadOnlyAPIPollingDoesNotResetIdleSinceWhileMutatingPostResets(t *testing.T) {
	t.Setenv(IdleSuspendMinutesEnv, "")
	disp := &inspectingFakeDisplay{}
	h := newTestHarness(t, func(d *Deps) {
		d.Display = disp
	})

	var stopCalls atomic.Int32
	h.svc.idle.stopFn = func() error {
		stopCalls.Add(1)
		h.svc.SetReady(false)
		return nil
	}

	var clockMu sync.Mutex
	now := time.Date(2026, 12, 2, 18, 0, 0, 0, time.UTC)
	advance := func(d time.Duration) time.Time {
		clockMu.Lock()
		defer clockMu.Unlock()
		now = now.Add(d)
		return now
	}
	h.svc.idle.nowFn = func() time.Time {
		clockMu.Lock()
		defer clockMu.Unlock()
		return now
	}
	h.svc.idle.resourceReader = healthyLowCPUStatus
	h.svc.SetReady(true)
	h.svc.SetIdleSuspendTimeout(15 * time.Minute)

	// Mount a full router wired with PlatformGuard + Service.BeginActivity matching server.go.
	guarded := gin.New()
	guarded.Use(
		core.HostCheck(h.svc.origin),
		core.OriginCheck(h.svc.origin),
		core.SessionAuth(h.auth.CookieName(), h.auth.session),
		core.PlatformGuard(core.PlatformGuardConfig{
			CheckStorage:   h.svc.RequireStorageReady,
			BeginActivity:  h.svc.BeginActivity,
			HasTrustedView: h.auth.HasTrustedView,
		}),
	)
	h.reg.Mount(guarded)

	sendGuarded := func(method, path, body string) *httptest.ResponseRecorder {
		t.Helper()
		req := httptest.NewRequest(method, h.svc.origin+path, strings.NewReader(body))
		req.Header.Set("Content-Type", "application/json")
		if method != http.MethodGet && method != http.MethodHead {
			req.Header.Set("Origin", h.svc.origin)
		}
		req.AddCookie(&http.Cookie{Name: h.auth.CookieName(), Value: h.auth.session})
		w := httptest.NewRecorder()
		guarded.ServeHTTP(w, req)
		return w
	}

	// Anchor idleSince at t=0.
	if h.svc.evaluateIdleSuspend() {
		t.Fatal("unexpected suspend on anchor tick")
	}
	anchored := h.svc.IdleSuspendState().IdleSince
	if anchored.IsZero() {
		t.Fatal("expected non-zero idleSince anchor")
	}

	// Simulate continuous read-only background UI polling every 5s across 15 minutes.
	for range 180 {
		advance(5 * time.Second)
		for _, pollPath := range []string{"/api/status", "/api/settings", "/api/environment/resources"} {
			if w := sendGuarded(http.MethodGet, pollPath, ""); w.Code != http.StatusOK {
				t.Fatalf("GET %s = %d: %s", pollPath, w.Code, w.Body.String())
			}
		}
	}
	if got := h.svc.IdleSuspendState().IdleSince; !got.Equal(anchored) {
		t.Fatalf("read-only GET polling mutated idleSince: got %v, want %v", got, anchored)
	}
	if !h.svc.evaluateIdleSuspend() {
		t.Fatal("expected idle-suspend to fire at 15m despite continuous read-only GET polling")
	}
	waitIdleJobDone(t, h.svc)
	if stopCalls.Load() != 1 {
		t.Fatalf("stopCalls = %d, want 1", stopCalls.Load())
	}

	// Re-ready VM, accumulate 12m idle, then issue a mutating POST /api/* request: idleSince MUST reset.
	h.svc.SetReady(true)
	advance(time.Minute)
	if h.svc.evaluateIdleSuspend() {
		t.Fatal("unexpected suspend on second anchor")
	}
	advance(12 * time.Minute)
	if w := sendGuarded(http.MethodPost, "/api/diagnostics/events", `{"source":"frontend","level":"info","message":"clicked"}`); w.Code != http.StatusOK {
		t.Fatalf("POST /api/diagnostics/events = %d: %s", w.Code, w.Body.String())
	}
	stAfterPost := h.svc.IdleSuspendState()
	if !stAfterPost.IdleSince.IsZero() || stAfterPost.LastActiveReason != "user_activity" {
		t.Fatalf("expected POST /api/* to reset idleSince with user_activity, got %+v", stAfterPost)
	}
	advance(5 * time.Minute)
	if h.svc.evaluateIdleSuspend() {
		t.Fatal("must not suspend 5m after mutating POST reset")
	}
}

func TestDisplayBridgeDuckTypedDelegationForActiveBrowserViews(t *testing.T) {
	t.Setenv(IdleSuspendMinutesEnv, "")
	underlying := &countOnlyDisplaySvc{views: 2}
	bridge := &bridgeBackedDisplay{svc: underlying}
	h := newTestHarness(t, func(d *Deps) {
		d.Display = bridge
	})

	now := time.Date(2026, 12, 2, 19, 0, 0, 0, time.UTC)
	h.svc.idle.nowFn = func() time.Time { return now }
	h.svc.idle.resourceReader = healthyLowCPUStatus
	h.svc.SetReady(true)
	h.svc.SetIdleSuspendTimeout(10 * time.Minute)

	if h.svc.evaluateIdleSuspend() {
		t.Fatal("must not suspend while delegated browser views are active")
	}
	if got := h.svc.IdleSuspendState().LastActiveReason; got != "active_browser_views" {
		t.Fatalf("LastActiveReason = %q, want active_browser_views", got)
	}

	underlying.mu.Lock()
	underlying.views = 0
	underlying.mu.Unlock()

	now = now.Add(time.Minute)
	if h.svc.evaluateIdleSuspend() {
		t.Fatal("unexpected suspend on anchor after views closed")
	}
	if h.svc.IdleSuspendState().IdleSince.IsZero() {
		t.Fatal("expected idleSince anchored once delegated view count reached 0")
	}
}

type countingAuditBrowser struct {
	fakeBrowser
	calls atomic.Int32
}

func (b *countingAuditBrowser) Audit(ctx context.Context) ([]byte, error) {
	b.calls.Add(1)
	return b.fakeBrowser.Audit(ctx)
}

type blockingMonitorSafety struct {
	fakeSafety
	entered chan struct{}
	release chan struct{}
	once    sync.Once
}

func (s *blockingMonitorSafety) MonitorSafety() {
	s.fakeSafety.MonitorSafety()
	s.once.Do(func() { close(s.entered) })
	<-s.release
}

func TestMonitorLoopSkipsStoppedVMBackoffsBrowserAuditAndReleasesOpLock(t *testing.T) {
	t.Setenv(IdleSuspendMinutesEnv, "")
	disp := &inspectingFakeDisplay{}
	auditor := &countingAuditBrowser{}
	blocker := &blockingMonitorSafety{
		entered: make(chan struct{}),
		release: make(chan struct{}),
	}
	h := newTestHarness(t, func(d *Deps) {
		d.Display = disp
		d.Browser = auditor
		d.Safety = blocker
	})

	var clockMu sync.Mutex
	now := time.Date(2026, 12, 2, 20, 0, 0, 0, time.UTC)
	advance := func(d time.Duration) {
		clockMu.Lock()
		now = now.Add(d)
		clockMu.Unlock()
	}
	h.svc.idle.nowFn = func() time.Time {
		clockMu.Lock()
		defer clockMu.Unlock()
		return now
	}

	// 1. Stopped VM (!IsReady && !IsVMRunning): monitorEnvironmentTick skips Attach & Browser.Audit.
	tStopped := h.svc.startMonitorTiming()
	if changed := h.svc.monitorEnvironmentTick(tStopped); changed || tStopped.result != "vm_stopped" {
		t.Fatalf("stopped VM tick: changed=%v result=%q, want false and vm_stopped", changed, tStopped.result)
	}
	if auditor.calls.Load() != 0 {
		t.Fatalf("stopped VM unexpectedly ran Browser.Audit %d times", auditor.calls.Load())
	}

	// 2. Ready VM with zero active browser views: Browser.Audit backs off from 5s to 30s.
	h.svc.SetReady(true)
	t0 := h.svc.startMonitorTiming()
	h.svc.monitorEnvironmentTick(t0) // initial audit at t=0
	if got := auditor.calls.Load(); got != 1 {
		t.Fatalf("initial ready tick Audit calls = %d, want 1", got)
	}
	for range 5 { // t=5s, 10s, 15s, 20s, 25s
		advance(5 * time.Second)
		tk := h.svc.startMonitorTiming()
		h.svc.monitorEnvironmentTick(tk)
	}
	if got := auditor.calls.Load(); got != 1 {
		t.Fatalf("expected Browser.Audit backed off for <30s without active views, got %d calls", got)
	}
	advance(5 * time.Second) // t=30s -> backoff elapsed
	tk30 := h.svc.startMonitorTiming()
	h.svc.monitorEnvironmentTick(tk30)
	if got := auditor.calls.Load(); got != 2 {
		t.Fatalf("expected Browser.Audit at 30s mark, got %d calls", got)
	}

	// Active browser view restores 5s responsiveness immediately.
	disp.setActive(1)
	advance(5 * time.Second)
	tkActive := h.svc.startMonitorTiming()
	h.svc.monitorEnvironmentTick(tkActive)
	if got := auditor.calls.Load(); got != 3 {
		t.Fatalf("expected immediate 5s Browser.Audit when browser view is active, got %d", got)
	}
	disp.setActive(0)

	// 3. Slow public-network MonitorSafety inside monitorLoop MUST NOT hold s.op.
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	doneLoop := make(chan struct{})
	go func() {
		defer close(doneLoop)
		h.svc.monitorLoop(ctx)
	}()

	select {
	case <-blocker.entered:
	case <-time.After(2 * time.Second):
		t.Fatal("monitorLoop did not enter MonitorSafety")
	}

	// While MonitorSafety is blocked on simulated slow network I/O, foreground operations
	// requiring s.op (OpTryLock / LockProjectOperation) must succeed immediately.
	lockCtx, lockCancel := context.WithTimeout(context.Background(), 200*time.Millisecond)
	defer lockCancel()
	if !h.svc.LockProjectOperation(lockCtx) {
		close(blocker.release)
		t.Fatal("slow MonitorSafety blocked foreground LockProjectOperation on s.op")
	}
	h.svc.OpUnlock()

	cancel()
	close(blocker.release)
	select {
	case <-doneLoop:
	case <-time.After(2 * time.Second):
		t.Fatal("monitorLoop did not exit cleanly")
	}
}

func TestIdleSuspendAndAuditBackoffWithControlWSAndResidentClipboardWS(t *testing.T) {
	t.Setenv(IdleSuspendMinutesEnv, "")
	disp := &inspectingFakeDisplay{}
	events := &countingFakeEvents{}
	auditor := &countingAuditBrowser{}
	h := newTestHarness(t, func(d *Deps) {
		d.Display = disp
		d.Events = events
		d.Browser = auditor
	})

	var stopCalls atomic.Int32
	h.svc.idle.stopFn = func() error {
		stopCalls.Add(1)
		h.svc.SetReady(false)
		return nil
	}

	var clockMu sync.Mutex
	now := time.Date(2026, 12, 2, 21, 0, 0, 0, time.UTC)
	advance := func(d time.Duration) {
		clockMu.Lock()
		now = now.Add(d)
		clockMu.Unlock()
	}
	h.svc.idle.nowFn = func() time.Time {
		clockMu.Lock()
		defer clockMu.Unlock()
		return now
	}
	h.svc.idle.resourceReader = healthyLowCPUStatus
	h.svc.SetReady(true)
	h.svc.SetIdleSuspendTimeout(15 * time.Minute)

	const origin = "http://localhost:17777"
	clipboardDrained := make(chan struct{})

	r := gin.New()
	r.Use(core.PlatformGuard(core.PlatformGuardConfig{
		BeginActivity:  h.svc.BeginActivity,
		CheckStorage:   h.svc.RequireStorageReady,
		HasTrustedView: func(*gin.Context) bool { return true },
	}))
	r.GET("/api/control/ws", func(c *gin.Context) {
		ws, err := core.UpgradeWebSocket(c, origin, false)
		if err != nil {
			return
		}
		defer ws.Close()
		events.clients.Add(1)
		defer events.clients.Add(-1)
		<-c.Request.Context().Done()
	})
	r.GET("/api/clipboard", func(c *gin.Context) {
		ws, err := core.UpgradeWebSocket(c, origin, false)
		if err != nil {
			return
		}
		defer close(clipboardDrained)
		defer ws.Close()
		<-c.Request.Context().Done()
	})
	vncClosedOnServer := make(chan struct{})
	r.GET("/api/vnc", func(c *gin.Context) {
		release, _ := disp.AcquireBrowserView()
		defer close(vncClosedOnServer)
		defer release()
		ws, err := core.UpgradeWebSocket(c, origin, false)
		if err != nil {
			return
		}
		defer ws.Close()
		for {
			if _, _, rErr := ws.ReadMessage(); rErr != nil {
				return
			}
		}
	})

	srv := httptest.NewServer(r)
	defer srv.Close()

	dialWS := func(path string) *websocket.Conn {
		t.Helper()
		wsURL := "ws" + strings.TrimPrefix(srv.URL, "http") + path
		conn, _, err := websocket.DefaultDialer.Dial(wsURL, http.Header{"Origin": []string{origin}})
		if err != nil {
			t.Fatalf("dial %s: %v", path, err)
		}
		return conn
	}

	// Open both resident LadyBox.app connections (/api/control/ws + /api/clipboard) and keep them open.
	ctrlConn := dialWS("/api/control/ws")
	defer ctrlConn.Close()
	clipConn := dialWS("/api/clipboard")
	defer clipConn.Close()

	deadline := time.Now().Add(time.Second)
	for time.Now().Before(deadline) {
		h.svc.mu.Lock()
		act, pass := h.svc.activityCount, h.svc.passiveActivityCount
		h.svc.mu.Unlock()
		if act == 2 && pass == 1 && events.ClientCount() == 1 {
			break
		}
		time.Sleep(5 * time.Millisecond)
	}

	// While /api/vnc is open, active browser view blocks idle_suspend.
	vncConn := dialWS("/api/vnc")
	advance(time.Minute)
	if h.svc.evaluateIdleSuspend() {
		t.Fatal("must not suspend while /api/vnc is connected")
	}
	if got := h.svc.IdleSuspendState().LastActiveReason; got != "active_browser_views" {
		t.Fatalf("LastActiveReason with VNC open = %q, want active_browser_views", got)
	}

	// Simulate window hidden >= 15s: /api/vnc disconnects, while /api/control/ws AND /api/clipboard stay connected!
	_ = vncConn.Close()
	select {
	case <-vncClosedOnServer:
	case <-time.After(time.Second):
		t.Fatal("server VNC handler did not unwind after client close")
	}
	// Wait until PlatformGuard defer finish() decrements activityCount back to 2.
	deadline = time.Now().Add(time.Second)
	for time.Now().Before(deadline) {
		h.svc.mu.Lock()
		act := h.svc.activityCount
		h.svc.mu.Unlock()
		if act == 2 {
			break
		}
		time.Sleep(5 * time.Millisecond)
	}

	if h.svc.hasActiveBrowserViews() {
		t.Fatal("resident /api/control/ws + /api/clipboard must NOT report active browser views after VNC disconnects")
	}

	// Browser.Audit MUST back off to 30s despite resident /api/clipboard WS.
	advance(time.Minute)
	tk0 := h.svc.startMonitorTiming()
	h.svc.monitorEnvironmentTick(tk0)
	if got := auditor.calls.Load(); got != 1 {
		t.Fatalf("Audit calls at anchor = %d, want 1", got)
	}
	for range 5 {
		advance(5 * time.Second)
		tk := h.svc.startMonitorTiming()
		h.svc.monitorEnvironmentTick(tk)
	}
	if got := auditor.calls.Load(); got != 1 {
		t.Fatalf("resident /api/clipboard defeated 30s Browser.Audit backoff: got %d calls", got)
	}
	advance(5 * time.Second) // reaches 30s
	tk30 := h.svc.startMonitorTiming()
	h.svc.monitorEnvironmentTick(tk30)
	if got := auditor.calls.Load(); got != 2 {
		t.Fatalf("Audit calls at 30s = %d, want 2", got)
	}

	// idle_suspend MUST anchor and trigger after 15m despite resident /api/control/ws + /api/clipboard.
	if h.svc.evaluateIdleSuspend() {
		t.Fatal("unexpected suspend on first anchor tick")
	}
	if h.svc.IdleSuspendState().IdleSince.IsZero() {
		t.Fatal("expected idleSince anchored with resident /api/control/ws + /api/clipboard")
	}
	advance(15 * time.Minute)
	if !h.svc.evaluateIdleSuspend() {
		t.Fatalf("expected auto-suspend after 15m with resident /api/control/ws + /api/clipboard; state=%+v", h.svc.IdleSuspendState())
	}
	waitIdleJobDone(t, h.svc)
	if stopCalls.Load() != 1 {
		t.Fatalf("stopCalls = %d, want 1", stopCalls.Load())
	}

	// Close() must still cancel LifetimeContext and wait for the passive /api/clipboard stream to drain.
	if err := h.svc.Close(); err != nil {
		t.Fatalf("Close failed: %v", err)
	}
	select {
	case <-clipboardDrained:
	default:
		t.Fatal("Close() returned before passive /api/clipboard stream finished draining")
	}
}

type lockCheckingSafety struct {
	fakeSafety
	svc                    *Service
	opFreeInMonitorSafety  bool
	opHeldInRecoverNetwork bool
	doneSetInRecover       bool
	recoverCalls           int
}

func (s *lockCheckingSafety) MonitorSafety() {
	s.fakeSafety.MonitorSafety()
	if s.svc.op.TryLock() {
		s.opFreeInMonitorSafety = true
		s.svc.op.Unlock()
	}
}

func (s *lockCheckingSafety) RecoverNetwork() {
	s.recoverCalls++
	s.opHeldInRecoverNetwork = !s.svc.op.TryLock()
	if !s.opHeldInRecoverNetwork {
		s.svc.op.Unlock()
	}
	s.doneSetInRecover = s.svc.NetworkMonitorDone() != nil
}

func TestMonitorNetworkTickRunsRecoverNetworkUnderShortOpLock(t *testing.T) {
	checker := &lockCheckingSafety{}
	h := newTestHarness(t, func(d *Deps) {
		d.Safety = checker
	})
	checker.svc = h.svc

	timing := h.svc.startMonitorTiming()
	h.svc.monitorNetworkTick(timing)
	if !checker.opFreeInMonitorSafety {
		t.Fatal("MonitorSafety must run outside s.op lock")
	}
	if checker.recoverCalls != 1 || !checker.opHeldInRecoverNetwork || !checker.doneSetInRecover {
		t.Fatalf("RecoverNetwork must run under short s.op lock with networkMonitorDone: calls=%d held=%v doneSet=%v",
			checker.recoverCalls, checker.opHeldInRecoverNetwork, checker.doneSetInRecover)
	}

	// When a foreground operation already holds s.op, monitorNetworkTick yields RecoverNetwork without racing.
	h.svc.op.Lock()
	timing2 := h.svc.startMonitorTiming()
	h.svc.monitorNetworkTick(timing2)
	h.svc.op.Unlock()
	if checker.recoverCalls != 1 {
		t.Fatalf("expected RecoverNetwork skipped while foreground holds s.op, got %d calls", checker.recoverCalls)
	}
}

func TestIdleSuspendBlocksWhileIDESessionsActiveAndRespectsExplicitZeroDisableOverEnv(t *testing.T) {
	t.Setenv(IdleSuspendMinutesEnv, "20")
	var ideLive atomic.Bool
	disp := &inspectingFakeDisplay{}
	h := newTestHarness(t, func(d *Deps) {
		d.Display = disp
		d.HasActiveIDESessions = func() bool { return ideLive.Load() }
	})
	defer func() { _ = h.svc.Close() }()

	h.svc.idle.resourceReader = healthyLowCPUStatus
	h.svc.SetReady(true)

	// Without an explicit workbench.json save, env var (20m) applies.
	if got := h.svc.IdleSuspendTimeout(); got != 20*time.Minute {
		t.Fatalf("initial env timeout = %v, want 20m", got)
	}

	// Active Claude Code / IDE session must block idle suspend with active_ide_sessions.
	ideLive.Store(true)
	if h.svc.evaluateIdleSuspend() {
		t.Fatal("must not suspend while IDE session is active")
	}
	if got := h.svc.IdleSuspendState().LastActiveReason; got != "active_ide_sessions" {
		t.Fatalf("LastActiveReason = %q, want active_ide_sessions", got)
	}
	ideLive.Store(false)

	// Explicitly applying IdleSuspendMinutes=0 persists disabled state and overrides env across reloads.
	cfg, err := core.LoadConfig(h.svc.configPath)
	if err != nil {
		t.Fatal(err)
	}
	prefs := h.svc.GetPreferences()
	prefs.IdleSuspendMinutes = 0
	if err := h.svc.Apply(core.SavedProfile{Config: cfg, Preferences: prefs}, false); err != nil {
		t.Fatalf("Apply(idle=0) failed: %v", err)
	}
	if got := h.svc.IdleSuspendTimeout(); got != 0 {
		t.Fatalf("explicitly disabled idle suspend timeout = %v, want 0 (must override env)", got)
	}

	hReload := newTestHarness(t, func(d *Deps) {
		d.Profile = h.svc.profile
		d.ConfigPath = h.svc.configPath
	})
	defer func() { _ = hReload.svc.Close() }()
	if got := hReload.svc.IdleSuspendTimeout(); got != 0 {
		t.Fatalf("reloaded explicitly disabled idle suspend timeout = %v, want 0", got)
	}
}
