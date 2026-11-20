package env

import (
	"context"
	"errors"
	"log/slog"
	"os"
	"path/filepath"
	"time"

	"golang.org/x/sync/errgroup"

	"github.com/sylvinus/agent-vm/internal/diagnostics"
	"github.com/sylvinus/agent-vm/internal/managedproxy"
	"github.com/sylvinus/agent-vm/internal/workbench/controlws"
	"github.com/sylvinus/agent-vm/internal/workbench/core"
)

func (s *Service) lifetimeContextLocked() context.Context {
	if s.lifeContext == nil {
		s.lifeContext, s.lifeCancel = context.WithCancel(context.Background())
		if s.closing {
			s.lifeCancel()
		}
	}
	return s.lifeContext
}

// LifetimeContext returns the service-scoped context canceled when Service closes.
func (s *Service) LifetimeContext() context.Context {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.lifetimeContextLocked()
}

// StartMonitors starts periodic diagnostics cleanup, environment health polling,
// safety checks, and network monitoring on errgroup goroutines.
func (s *Service) StartMonitors() {
	s.mu.Lock()
	if s.closing {
		s.mu.Unlock()
		return
	}
	ctx := s.lifetimeContextLocked()
	g := &errgroup.Group{}
	s.monitors = g
	macos := s.macosGuest != nil
	s.mu.Unlock()

	g.Go(func() error {
		ticker := time.NewTicker(time.Hour)
		defer ticker.Stop()
		for {
			select {
			case <-ctx.Done():
				return nil
			case <-ticker.C:
				if err := s.store().Clean(); err != nil {
					s.log.Error("log cleanup failed", slog.String("source", "diagnostics"), slog.Any("error", err))
					s.publishDiagnostics("error", "diagnostics", "log cleanup failed: "+err.Error())
				} else {
					s.publishDiagnosticSummary()
				}
			}
		}
	})
	g.Go(func() error {
		s.monitor(ctx)
		return nil
	})
	g.Go(func() error {
		ticker := time.NewTicker(5 * time.Second)
		defer ticker.Stop()
		for ctx.Err() == nil {
			// Long-running maintenance jobs own their own monitor and stop it
			// before changing guest components. Other jobs cancel observation.
			if !s.Busy() && s.deps.Safety != nil {
				s.deps.Safety.MonitorSafety()
			}
			select {
			case <-ctx.Done():
				return nil
			case <-ticker.C:
			}
		}
		return nil
	})
	g.Go(func() error {
		// macOS performs both probes from the same tick. Its periodic SSH
		// attestation otherwise races this loop for the lifecycle lock.
		if !macos && s.deps.Safety != nil {
			s.monitorNetwork(ctx)
		}
		return nil
	})
}

// BeginClose seals workbench admission and cancels service work without waiting.
func (s *Service) BeginClose() {
	s.mu.Lock()
	s.closing = true
	s.lifetimeContextLocked()
	s.lifeCancel()
	s.mu.Unlock()
	if s.deps.Safety != nil {
		s.deps.Safety.CancelMonitor()
	}
}

// CloseBackground stops all jobs and waits for background monitors to drain
// outside the operation lock.
func (s *Service) CloseBackground() {
	s.BeginClose()
	s.jobs.close()
	s.mu.Lock()
	g := s.monitors
	s.monitors = nil
	s.mu.Unlock()
	if g != nil {
		_ = g.Wait()
	}
	_ = s.bgTasks.Wait()
}

// BeginActivity registers a stream or long-lived child operation so Close waits for cleanup.
func (s *Service) BeginActivity(parent context.Context) (context.Context, func(), error) {
	s.mu.Lock()
	if s.closing {
		s.mu.Unlock()
		return nil, nil, errJobsClosed
	}
	lifetime := s.lifetimeContextLocked()
	s.activityCount++
	s.mu.Unlock()
	ctx, cancel := context.WithCancel(parent)
	stop := context.AfterFunc(lifetime, cancel)
	done := func() {
		stop()
		cancel()
		s.mu.Lock()
		s.activityCount--
		if s.activityCount == 0 && s.activityIdle != nil {
			close(s.activityIdle)
			s.activityIdle = nil
		}
		s.mu.Unlock()
	}
	return ctx, done, nil
}

func (s *Service) waitActivities() {
	s.mu.Lock()
	if s.activityCount == 0 {
		s.mu.Unlock()
		return
	}
	if s.activityIdle == nil {
		s.activityIdle = make(chan struct{})
	}
	idle := s.activityIdle
	s.mu.Unlock()
	<-idle
}

// Close releases host connections while retaining the guest VM and disk.
func (s *Service) Close() error {
	s.closeOnce.Do(func() {
		s.BeginClose()
		if s.deps.Terminals != nil {
			_ = s.deps.Terminals.Close()
		}
		s.CloseBackground()
		s.waitActivities()
		s.op.Lock()
		defer s.op.Unlock()
		s.closeMacOSScreenSharing()
		if s.deps.Projects != nil {
			s.deps.Projects.CloseProjectShares()
		}
		if s.deps.Browser != nil {
			s.deps.Browser.CloseWindowsBrowser()
		}
		if s.windowsGuest != nil {
			s.closeErr = s.closeProxyGate("控制服务正在退出，外网保持关闭")
		}
		if s.deps.Safety != nil {
			s.deps.Safety.CloseWindowsNetwork()
		}
		s.mu.Lock()
		s.ready = false
		s.credentials = core.GuestCredentials{}
		s.mu.Unlock()
		if s.deps.Browser != nil {
			s.deps.Browser.Close()
		}
		s.controlSession.close()
		s.nativeControl.close()
		if s.windowsGuest == nil {
			s.closeErr = errors.Join(s.closeErr, s.closeProxyGate("控制服务正在退出，外网保持关闭"))
		}
		s.closeErr = errors.Join(s.closeErr, managedproxy.Stop(s.profile))
		if s.controlPublished {
			if err := os.Remove(filepath.Join(s.profile, "control.json")); err != nil && !os.IsNotExist(err) {
				s.closeErr = errors.Join(s.closeErr, err)
			}
		}
	})
	return s.closeErr
}

// ControlContext returns a short timeout context bound to the service lifetime.
func (s *Service) ControlContext() (context.Context, context.CancelFunc) {
	return context.WithTimeout(s.LifetimeContext(), 5*time.Second)
}

func (s *Service) publishDiagnosticSummary() {
	if s.deps.Events == nil {
		return
	}
	info, err := s.store().Info()
	if err != nil {
		return
	}
	s.deps.Events.Publish(string(controlws.EventDiagnostics), controlws.DiagnosticsPayload{
		SizeBytes: info.Bytes,
		Count:     info.Files,
	})
}

func (s *Service) store() *diagnostics.Store {
	if s.deps.Store != nil {
		return s.deps.Store
	}
	return diagnostics.New(s.profile)
}
