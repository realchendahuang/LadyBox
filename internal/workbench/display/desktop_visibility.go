package display

import (
	"context"
	"log/slog"
	"net/http"
	"strconv"
	"sync"
	"time"
)

// displayViewDemand tracks reference-counted display visibility leases across
// computer viewers and paired phone viewers, serializing guest transitions so
// a late hide finishes before a new viewer resumes.
type displayViewDemand struct {
	mu           sync.Mutex
	op           sync.Mutex
	viewers      int
	idle         *time.Timer
	known, shown bool // guarded by op
}

func (d *displayViewDemand) apply(update func(bool) error) error {
	d.op.Lock()
	defer d.op.Unlock()
	d.mu.Lock()
	show := d.viewers > 0
	d.mu.Unlock()
	if d.known && d.shown == show {
		return nil
	}
	if err := update(show); err != nil {
		d.known = false
		return err
	}
	d.known, d.shown = true, show
	return nil
}

func (d *displayViewDemand) background(update func(bool) error) {
	d.mu.Lock()
	defer d.mu.Unlock()
	if d.viewers != 0 {
		return
	}
	if d.idle != nil {
		d.idle.Stop()
	}
	d.idle = time.AfterFunc(500*time.Millisecond, func() { _ = d.apply(update) })
}

func (d *displayViewDemand) acquire(update func(bool) error) (func(), error) {
	d.mu.Lock()
	d.viewers++
	if d.idle != nil {
		d.idle.Stop()
		d.idle = nil
	}
	d.mu.Unlock()
	var once sync.Once
	release := func() {
		once.Do(func() {
			d.mu.Lock()
			d.viewers--
			d.mu.Unlock()
			d.background(update)
		})
	}
	if err := d.apply(update); err != nil {
		release()
		return nil, err
	}
	return release, nil
}

func (d *displayViewDemand) reset() {
	d.op.Lock()
	d.known = false
	d.op.Unlock()
}

// AcquireDesktopView acquires a desktop visibility lease, restoring Linux virtual
// X display visibility if needed and returning an idempotent release callback.
func (s *Service) AcquireDesktopView() (func(), error) {
	if s.deps.Runtime != nil && (s.deps.Runtime.WindowsProfile() != nil || s.deps.Runtime.MacOSProfile() != nil) {
		return func() {}, nil
	}
	return s.desktopViews.acquire(s.changeDesktopVisibility)
}

// AcquireBrowserView acquires a browser display lease, ensuring visibility before streaming.
func (s *Service) AcquireBrowserView() (func(), error) {
	return s.browserViews.acquire(s.changeBrowserVisibility)
}

// ResetDesktopViews clears cached desktop visibility state so the next lease reapplies it.
func (s *Service) ResetDesktopViews() {
	s.desktopViews.reset()
}

// ResetBrowserViews clears cached browser visibility state so the next lease reapplies it.
func (s *Service) ResetBrowserViews() {
	s.browserViews.reset()
}

// BackgroundDesktopViews schedules an idle hide check when no desktop viewers remain.
func (s *Service) BackgroundDesktopViews() {
	s.desktopViews.background(s.changeDesktopVisibility)
}

// BackgroundBrowserViews schedules an idle hide check when no browser viewers remain.
func (s *Service) BackgroundBrowserViews() {
	s.browserViews.background(s.changeBrowserVisibility)
}

func (s *Service) updateDesktopVisibility(show bool) error {
	// Linux uses a dedicated virtual X display. Native Windows/macOS capture
	// already follows viewer lifetime and retains its ordinary guest windows.
	if s.deps.Runtime == nil || s.deps.Runtime.WindowsProfile() != nil || s.deps.Runtime.MacOSProfile() != nil || !s.deps.Runtime.IsVMRunning() {
		return nil
	}
	if s.deps.Guest == nil {
		return nil
	}
	ctx, cancel := context.WithTimeout(s.deps.Runtime.LifetimeContext(), 5*time.Second)
	defer cancel()
	if ctx.Err() != nil {
		return ctx.Err()
	}
	script := "/usr/bin/python3 - " + strconv.FormatBool(show) + " <<'CAGE_DESKTOP_VISIBILITY'\n" + s.deps.Assets.LinuxDesktopVisibilityPy + "\nCAGE_DESKTOP_VISIBILITY\n"
	_, err := s.deps.Guest.GuestQuick(ctx, script)
	if err != nil && ctx.Err() == nil {
		s.logger.Warn("应用窗口显示状态未能同步",
			slog.String("source", "desktop-visibility"),
			slog.Bool("show", show),
			slog.Any("error", err),
		)
	}
	return err
}

func (s *Service) changeDesktopVisibility(show bool) error {
	if s.deps.DesktopVisibilityHook != nil {
		return s.deps.DesktopVisibilityHook(show)
	}
	return s.updateDesktopVisibility(show)
}

func (s *Service) changeBrowserVisibility(show bool) error {
	if s.deps.Runtime == nil || s.deps.Runtime.MacOSProfile() != nil || s.deps.Runtime.WindowsProfile() != nil {
		return nil
	}
	if !s.deps.Runtime.IsReady() || s.deps.GuestAPI == nil {
		return nil
	}
	creds := s.deps.Runtime.GuestCredentials()
	ctx, cancel := context.WithTimeout(s.deps.Runtime.LifetimeContext(), 5*time.Second)
	defer cancel()
	_, err := s.deps.GuestAPI.GuestAPIWithToken(ctx, creds.Token, http.MethodPost, "/visibility", []byte(`{"visible":`+strconv.FormatBool(show)+`}`))
	return err
}
