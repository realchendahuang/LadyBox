package env

import (
	"context"
	"fmt"
	"log/slog"
	"math"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/sylvinus/agent-vm/internal/cage"
	"github.com/sylvinus/agent-vm/internal/workbench/core"
)

const (
	// IdleSuspendMinutesEnv configures idle auto-suspend in minutes.
	// Defaults to 0 (disabled) so long-running user builds or autonomous agents
	// are never suspended unexpectedly unless explicitly enabled.
	IdleSuspendMinutesEnv = "LADYBOX_IDLE_SUSPEND_MINUTES"

	defaultIdleSuspendPollInterval = 15 * time.Second
	defaultIdleSuspendCPUThreshold = 5.0 // percent
	maxIdleSuspendMinutes          = 365 * 24 * 60
)

// IdleSuspendStatus reports the current idle auto-suspend configuration and tracker state.
type IdleSuspendStatus struct {
	Enabled          bool          `json:"enabled"`
	Timeout          time.Duration `json:"timeout"`
	IdleSince        time.Time     `json:"idle_since,omitempty"`
	LastActiveReason string        `json:"last_active_reason,omitempty"`
	SuspendCount     int           `json:"suspend_count"`
}

// Optional duck-typed interfaces for DisplayViewController implementations that
// expose active browser view counts directly.
type browserViewInspector interface {
	HasActiveBrowserViews() bool
}

type browserViewCounter interface {
	ActiveBrowserViewCount() int
}

// idleSuspendController manages conservative idle auto-suspend tracking.
// Locking invariant: mu is a leaf lock; never acquire s.mu, s.op, or s.jobs.mu
// while holding idleSuspendController.mu.
type idleSuspendController struct {
	mu               sync.Mutex
	overrideSet      bool
	overrideTimeout  time.Duration
	envCaptured      bool
	envTimeout       time.Duration
	appliedTimeout   time.Duration
	pollInterval     time.Duration
	cpuThreshold     float64
	idleSince        time.Time
	lastActiveReason string
	suspendCount     int
	suspending       bool
	notify           chan struct{}

	// Lock-free UnixNano timestamp updated on any user/API activity.
	lastActivityNano atomic.Int64

	// Unexported test seams; nil in production.
	nowFn          func() time.Time
	resourceReader func() (cage.ResourceStatus, error)
	stopFn         func() error
}

func validateIdleSuspendMinutes(minutes int) error {
	if minutes < 0 || minutes > maxIdleSuspendMinutes {
		return fmt.Errorf("闲置自动休眠时长必须在 0 到 %d 分钟之间", maxIdleSuspendMinutes)
	}
	return nil
}

func parseIdleSuspendMinutes(raw string) time.Duration {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return 0
	}
	minutes, err := strconv.Atoi(trimmed)
	if err != nil || minutes <= 0 {
		return 0
	}
	if minutes > maxIdleSuspendMinutes {
		minutes = maxIdleSuspendMinutes
	}
	return time.Duration(minutes) * time.Minute
}

func (c *idleSuspendController) initFromEnv() {
	envTimeout := parseIdleSuspendMinutes(os.Getenv(IdleSuspendMinutesEnv))
	c.mu.Lock()
	c.envCaptured = true
	c.envTimeout = envTimeout
	c.appliedTimeout = envTimeout
	c.pollInterval = defaultIdleSuspendPollInterval
	c.cpuThreshold = defaultIdleSuspendCPUThreshold
	if c.notify == nil {
		c.notify = make(chan struct{}, 1)
	}
	c.mu.Unlock()
}

// effectiveIdleSuspendTimeout resolves the active idle auto-suspend timeout:
//  1. Explicit runtime override set via SetIdleSuspendTimeout;
//  2. Persisted Preferences.IdleSuspendMinutes (> 0);
//  3. LADYBOX_IDLE_SUSPEND_MINUTES environment variable fallback (default 0 / disabled).
//
// Whenever the resolved timeout changes (enabled from disabled, disabled, or
// duration changed), idleSince is smoothly reset so a shorter timeout never
// triggers an unexpected immediate suspend from accumulated idle time.
func (s *Service) effectiveIdleSuspendTimeout() time.Duration {
	// Read s.preferences outside s.idle.mu to strictly respect the leaf-lock invariant.
	s.mu.Lock()
	prefMinutes := s.preferences.IdleSuspendMinutes
	prefExplicit := s.idleSuspendConfigured
	s.mu.Unlock()

	s.idle.mu.Lock()
	envCaptured := s.idle.envCaptured
	s.idle.mu.Unlock()
	var uncapturedEnv time.Duration
	if !envCaptured {
		uncapturedEnv = parseIdleSuspendMinutes(os.Getenv(IdleSuspendMinutesEnv))
	}

	s.idle.mu.Lock()
	defer s.idle.mu.Unlock()

	var timeout time.Duration
	switch {
	case s.idle.overrideSet:
		timeout = s.idle.overrideTimeout
	case prefMinutes > 0:
		if prefMinutes > maxIdleSuspendMinutes {
			prefMinutes = maxIdleSuspendMinutes
		}
		timeout = time.Duration(prefMinutes) * time.Minute
	case prefExplicit:
		timeout = 0
	case s.idle.envCaptured:
		timeout = s.idle.envTimeout
	default:
		timeout = uncapturedEnv
	}

	if timeout != s.idle.appliedTimeout {
		s.idle.appliedTimeout = timeout
		s.idle.idleSince = time.Time{}
		if timeout <= 0 {
			s.idle.lastActiveReason = "disabled"
		} else if s.idle.lastActiveReason == "disabled" {
			s.idle.lastActiveReason = ""
		}
	}
	return timeout
}

func (c *idleSuspendController) now() time.Time {
	c.mu.Lock()
	fn := c.nowFn
	c.mu.Unlock()
	if fn != nil {
		return fn()
	}
	return time.Now()
}

func (c *idleSuspendController) signal() {
	c.mu.Lock()
	ch := c.notify
	c.mu.Unlock()
	if ch == nil {
		return
	}
	select {
	case ch <- struct{}{}:
	default:
	}
}

func (c *idleSuspendController) noteActivity() {
	now := c.now().UnixNano()
	for {
		prev := c.lastActivityNano.Load()
		if now <= prev {
			break
		}
		if c.lastActivityNano.CompareAndSwap(prev, now) {
			break
		}
	}
}

// SetIdleSuspendTimeout configures the idle auto-suspend duration at runtime.
// Non-positive durations disable idle auto-suspend.
func (s *Service) SetIdleSuspendTimeout(timeout time.Duration) {
	if timeout < 0 {
		timeout = 0
	}
	s.idle.mu.Lock()
	s.idle.overrideSet = true
	s.idle.overrideTimeout = timeout
	s.idle.appliedTimeout = timeout
	s.idle.idleSince = time.Time{}
	if timeout == 0 {
		s.idle.lastActiveReason = "disabled"
	} else {
		s.idle.lastActiveReason = ""
	}
	if s.idle.notify == nil {
		s.idle.notify = make(chan struct{}, 1)
	}
	s.idle.mu.Unlock()
	s.idle.signal()
}

// IdleSuspendTimeout returns the currently configured idle auto-suspend duration.
// Zero indicates idle auto-suspend is disabled.
func (s *Service) IdleSuspendTimeout() time.Duration {
	return s.effectiveIdleSuspendTimeout()
}

// NotifyUserActivity records explicit user activity and resets the idle timer.
func (s *Service) NotifyUserActivity() {
	s.idle.noteActivity()
	s.idle.mu.Lock()
	s.idle.idleSince = time.Time{}
	s.idle.lastActiveReason = "user_activity"
	s.idle.mu.Unlock()
}

// IdleSuspendState returns a point-in-time snapshot of the idle auto-suspend tracker.
func (s *Service) IdleSuspendState() IdleSuspendStatus {
	timeout := s.effectiveIdleSuspendTimeout()
	s.idle.mu.Lock()
	defer s.idle.mu.Unlock()
	return IdleSuspendStatus{
		Enabled:          timeout > 0,
		Timeout:          timeout,
		IdleSince:        s.idle.idleSince,
		LastActiveReason: s.idle.lastActiveReason,
		SuspendCount:     s.idle.suspendCount,
	}
}

func (s *Service) readIdleResourceStatus() (cage.ResourceStatus, error) {
	s.idle.mu.Lock()
	reader := s.idle.resourceReader
	s.idle.mu.Unlock()
	if reader != nil {
		return reader()
	}
	return cage.ReadResourceStatus(s.InstanceDir())
}

func (s *Service) runIdleSuspendStop() error {
	s.idle.mu.Lock()
	fn := s.idle.stopFn
	s.idle.mu.Unlock()
	if fn != nil {
		return fn()
	}
	return s.StopEnvironment()
}

func (s *Service) hasActiveNonControlStreams() bool {
	s.mu.Lock()
	activeStreams := max(0, s.activityCount-s.passiveActivityCount)
	s.mu.Unlock()
	controlClients := 0
	if counter, ok := s.deps.Events.(core.EventSubscriberCounter); ok {
		if n := counter.ClientCount(); n > 0 {
			controlClients = n
		}
	}
	return activeStreams > controlClients
}

func (s *Service) hasActiveBrowserViews() bool {
	if s.deps.Display != nil {
		if inspector, ok := s.deps.Display.(browserViewInspector); ok && inspector.HasActiveBrowserViews() {
			return true
		}
		if counter, ok := s.deps.Display.(browserViewCounter); ok && counter.ActiveBrowserViewCount() > 0 {
			return true
		}
	}
	return s.hasActiveNonControlStreams()
}

// idleActiveReason returns a non-empty reason if the environment is busy, not
// ready, or cannot be proven idle with low CPU load. Returns "" only when all
// conservative idle preconditions hold simultaneously.
func (s *Service) idleActiveReason(inIdleSuspendJob bool) string {
	if s.IsClosing() {
		return "service_closing"
	}
	if !s.IsReady() {
		return "vm_not_ready"
	}
	if s.StorageRecoveryRequired() {
		return "storage_recovery_required"
	}

	snap := s.jobs.snapshot()
	if snap.Running && (!inIdleSuspendJob || snap.Kind != "idle-suspend") {
		return "job_running"
	}

	s.mu.Lock()
	projectWaiters := s.projectOperationWaiters
	s.mu.Unlock()
	if projectWaiters > 0 {
		return "project_operation_waiting"
	}

	if s.cache != nil {
		if !s.cache.mu.TryLock() {
			return "cache_maintenance_active"
		}
		s.cache.mu.Unlock()
	}

	if s.profile != "" && cage.InstanceJobID(filepath.Join(s.profile, "state"), "base-building") != "" {
		return "setup_in_progress"
	}

	if !inIdleSuspendJob {
		if !s.op.TryLock() {
			return "operation_in_progress"
		}
		s.op.Unlock()
	}

	if s.deps.Terminals != nil && s.deps.Terminals.HasLiveTerminals() {
		return "active_terminals"
	}
	if s.deps.HasActiveIDESessions != nil && s.deps.HasActiveIDESessions() {
		return "active_ide_sessions"
	}
	if s.deps.Mobile != nil && (s.deps.Mobile.HasActiveTurns() || len(s.deps.Mobile.AccountActiveCounts()) > 0) {
		return "active_mobile_turns"
	}
	if s.hasActiveBrowserViews() {
		return "active_browser_views"
	}

	s.idle.mu.Lock()
	cpuThreshold := s.idle.cpuThreshold
	s.idle.mu.Unlock()
	if cpuThreshold <= 0 {
		cpuThreshold = defaultIdleSuspendCPUThreshold
	}

	status, err := s.readIdleResourceStatus()
	if err != nil {
		return "cpu_observation_unavailable"
	}
	if status.Error != "" || status.Guest == nil {
		return "cpu_observation_unhealthy"
	}
	if math.IsNaN(status.CPUPercent) || math.IsInf(status.CPUPercent, 0) || status.CPUPercent > cpuThreshold {
		return "cpu_active"
	}

	return ""
}

// evaluateIdleSuspend performs one conservative idle check and submits an
// idle-suspend job once continuous inactivity meets or exceeds the configured timeout.
func (s *Service) evaluateIdleSuspend() bool {
	timeout := s.effectiveIdleSuspendTimeout()

	s.idle.mu.Lock()
	suspending := s.idle.suspending
	if timeout <= 0 {
		s.idle.idleSince = time.Time{}
		s.idle.lastActiveReason = "disabled"
		s.idle.mu.Unlock()
		return false
	}
	s.idle.mu.Unlock()

	if suspending {
		return false
	}

	now := s.idle.now()
	if reason := s.idleActiveReason(false); reason != "" {
		s.idle.mu.Lock()
		s.idle.idleSince = time.Time{}
		s.idle.lastActiveReason = reason
		s.idle.mu.Unlock()
		return false
	}

	// Re-resolve timeout outside s.idle.mu in case settings changed while checking activity.
	timeout = s.effectiveIdleSuspendTimeout()
	lastAct := s.idle.lastActivityNano.Load()
	shouldTrigger := false

	s.idle.mu.Lock()
	if timeout <= 0 || s.idle.appliedTimeout != timeout || s.idle.suspending {
		s.idle.mu.Unlock()
		return false
	}
	if s.idle.idleSince.IsZero() || (lastAct > 0 && lastAct >= s.idle.idleSince.UnixNano()) {
		s.idle.idleSince = now
		s.idle.lastActiveReason = ""
		s.idle.mu.Unlock()
		return false
	}
	if now.Sub(s.idle.idleSince) >= timeout {
		s.idle.suspending = true
		shouldTrigger = true
	}
	s.idle.mu.Unlock()

	if !shouldTrigger {
		return false
	}
	return s.triggerIdleSuspend(timeout, now.UnixNano())
}

func (s *Service) triggerIdleSuspend(timeout time.Duration, submittedAtNano int64) bool {
	resetSuspending := func(reason string) {
		s.idle.mu.Lock()
		s.idle.suspending = false
		s.idle.idleSince = time.Time{}
		if reason != "" {
			s.idle.lastActiveReason = reason
		}
		s.idle.mu.Unlock()
	}

	_, err := s.SubmitJob("idle-suspend", func() error {
		abortedReason := ""
		defer func() {
			resetSuspending(abortedReason)
		}()

		if s.effectiveIdleSuspendTimeout() <= 0 {
			abortedReason = "disabled"
			return nil
		}
		if s.idle.lastActivityNano.Load() > submittedAtNano {
			abortedReason = "recent_user_activity"
			return nil
		}
		if reason := s.idleActiveReason(true); reason != "" {
			abortedReason = reason
			if s.log != nil {
				s.log.Info("idle auto-suspend aborted due to new activity",
					slog.String("source", "idle-suspend"),
					slog.String("reason", reason))
			}
			return nil
		}
		if s.log != nil {
			s.log.Info("auto-suspending idle environment",
				slog.String("source", "idle-suspend"),
				slog.Duration("idle_timeout", timeout))
		}
		if s.profile != "" {
			_ = s.store().Record("info", "idle-suspend",
				fmt.Sprintf("auto-suspending idle environment after %s of inactivity", timeout))
		}
		if err := s.runIdleSuspendStop(); err != nil {
			abortedReason = "suspend_failed"
			return err
		}
		s.idle.mu.Lock()
		s.idle.suspendCount++
		s.idle.mu.Unlock()
		return nil
	})
	if err != nil {
		resetSuspending("job_submit_declined")
		return false
	}
	return true
}

func (s *Service) idleSuspendLoop(ctx context.Context) {
	for {
		timeout := s.effectiveIdleSuspendTimeout()
		s.idle.mu.Lock()
		interval := s.idle.pollInterval
		if interval <= 0 {
			interval = defaultIdleSuspendPollInterval
		}
		if timeout > 0 && timeout < interval {
			interval = max(10*time.Millisecond, timeout/2)
		}
		if s.idle.notify == nil {
			s.idle.notify = make(chan struct{}, 1)
		}
		notify := s.idle.notify
		s.idle.mu.Unlock()

		timer := time.NewTimer(interval)
		select {
		case <-ctx.Done():
			timer.Stop()
			return
		case <-notify:
			timer.Stop()
			continue
		case <-timer.C:
			if s.effectiveIdleSuspendTimeout() > 0 {
				s.evaluateIdleSuspend()
			}
		}
	}
}
