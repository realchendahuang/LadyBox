package display

import (
	"context"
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
	inFlight     int
	idle         *time.Timer
	known, shown bool
}

func (d *displayViewDemand) apply(update func(bool) error) error {
	d.mu.Lock()
	d.inFlight++
	d.mu.Unlock()
	return d.applyInFlight(update)
}

func (d *displayViewDemand) applyInFlight(update func(bool) error) error {
	d.op.Lock()
	defer func() {
		d.mu.Lock()
		d.inFlight--
		d.mu.Unlock()
		d.op.Unlock()
	}()
	d.mu.Lock()
	show := d.viewers > 0
	if d.known && d.shown == show {
		d.mu.Unlock()
		return nil
	}
	d.mu.Unlock()
	if err := update(show); err != nil {
		d.mu.Lock()
		d.known = false
		d.mu.Unlock()
		return err
	}
	d.mu.Lock()
	d.known, d.shown = true, show
	d.mu.Unlock()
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
	fastReady := d.inFlight == 0 && d.known && d.shown
	if !fastReady {
		d.inFlight++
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
	if fastReady {
		return release, nil
	}
	if err := d.applyInFlight(update); err != nil {
		release()
		return nil, err
	}
	return release, nil
}

func (d *displayViewDemand) reset() {
	d.op.Lock()
	d.mu.Lock()
	d.known = false
	d.mu.Unlock()
	d.op.Unlock()
}

func (d *displayViewDemand) activeCount() int {
	d.mu.Lock()
	n := d.viewers
	d.mu.Unlock()
	if n < 0 {
		return 0
	}
	return n
}

func (d *displayViewDemand) isKnownShown() bool {
	d.mu.Lock()
	ready := d.inFlight == 0 && d.known && d.shown
	d.mu.Unlock()
	return ready
}

// AcquireBrowserView acquires a browser display lease, ensuring visibility before streaming.
func (s *Service) AcquireBrowserView() (func(), error) {
	return s.browserViews.acquire(s.changeBrowserVisibility)
}

// HasActiveBrowserViews reports whether any browser display viewer lease is currently active.
func (s *Service) HasActiveBrowserViews() bool {
	return s.ActiveBrowserViewCount() > 0
}

// ActiveBrowserViewCount returns the number of currently active browser display viewer leases.
func (s *Service) ActiveBrowserViewCount() int {
	if s == nil {
		return 0
	}
	return s.browserViews.activeCount()
}

// ResetBrowserViews clears cached browser visibility state so the next lease reapplies it.
func (s *Service) ResetBrowserViews() {
	s.browserViews.reset()
}

// BackgroundBrowserViews schedules an idle hide check when no browser viewers remain.
func (s *Service) BackgroundBrowserViews() {
	s.browserViews.background(s.changeBrowserVisibility)
}

func (s *Service) changeBrowserVisibility(show bool) error {
	if s.deps.Runtime == nil || !s.deps.Runtime.IsReady() || s.deps.GuestAPI == nil {
		return nil
	}
	creds := s.deps.Runtime.GuestCredentials()
	ctx, cancel := context.WithTimeout(s.deps.Runtime.LifetimeContext(), 5*time.Second)
	defer cancel()
	_, err := s.deps.GuestAPI.GuestAPIWithToken(ctx, creds.Token, http.MethodPost, "/visibility", []byte(`{"visible":`+strconv.FormatBool(show)+`}`))
	return err
}
