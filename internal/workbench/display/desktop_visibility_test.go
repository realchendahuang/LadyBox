package display

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"testing"
	"time"
)

func TestBrowserVisibilityUsesGuestControllerAndIndependentDemand(t *testing.T) {
	rt := newFakeRuntime(t)
	rt.SetReady(true)
	changes := make(chan bool, 4)
	guestAPI := &fakeGuestAPI{
		fn: func(ctx context.Context, token, method, path string, body []byte) ([]byte, error) {
			if method != http.MethodPost || path != "/visibility" {
				t.Errorf("unexpected browser visibility request: %s %s", method, path)
			}
			var input struct {
				Visible bool `json:"visible"`
			}
			if err := json.Unmarshal(body, &input); err != nil {
				t.Error(err)
			}
			changes <- input.Visible
			return []byte(`{"ok":true}`), nil
		},
	}
	svc := New(Deps{
		Runtime:  rt,
		GuestAPI: guestAPI,
	})
	first, err := svc.AcquireBrowserView()
	if err != nil {
		t.Fatal(err)
	}
	if !<-changes {
		t.Fatal("browser was not restored before viewing")
	}
	second, err := svc.AcquireBrowserView()
	if err != nil {
		t.Fatal(err)
	}
	first()
	select {
	case <-changes:
		t.Fatal("one browser viewer hid another viewer's window")
	case <-time.After(600 * time.Millisecond):
	}
	second()
	select {
	case visible := <-changes:
		if visible {
			t.Fatal("browser stayed visible without its viewers")
		}
	case <-time.After(2 * time.Second):
		t.Fatal("Desktop viewing prevented the browser from hiding")
	}
}

func TestDesktopViewsKeepAnotherViewerVisible(t *testing.T) {
	var demand displayViewDemand
	changes := make(chan bool, 4)
	update := func(show bool) error { changes <- show; return nil }
	first, err := demand.acquire(update)
	if err != nil {
		t.Fatal(err)
	}
	if !<-changes {
		t.Fatal("first viewer did not restore window")
	}
	second, err := demand.acquire(update)
	if err != nil {
		t.Fatal(err)
	}
	first()
	first()
	select {
	case show := <-changes:
		t.Fatalf("closing one viewer changed display to %t", show)
	case <-time.After(600 * time.Millisecond):
	}
	second()
	select {
	case show := <-changes:
		if show {
			t.Fatal("last viewer did not hide window")
		}
	case <-time.After(2 * time.Second):
		t.Fatal("last viewer left display running")
	}
}

func TestDesktopNewViewerWaitsForPendingHide(t *testing.T) {
	var demand displayViewDemand
	hiding, finishHide := make(chan struct{}), make(chan struct{})
	cleanup := make(chan struct{})
	hides := 0
	update := func(show bool) error {
		if !show {
			hides++
			if hides == 1 {
				close(hiding)
				<-finishHide
			} else {
				close(cleanup)
			}
		}
		return nil
	}
	release, err := demand.acquire(update)
	if err != nil {
		t.Fatal(err)
	}
	release()
	<-hiding
	resumed := make(chan func(), 1)
	go func() { release, _ := demand.acquire(update); resumed <- release }()
	select {
	case <-resumed:
		close(finishHide)
		t.Fatal("new viewer resumed before old hide completed")
	case <-time.After(100 * time.Millisecond):
	}
	close(finishHide)
	release = <-resumed
	release()
	<-cleanup
}

func TestDesktopFailedRestoreReleasesItsViewer(t *testing.T) {
	var demand displayViewDemand
	if _, err := demand.acquire(func(bool) error { return errors.New("guest unavailable") }); err == nil {
		t.Fatal("failed restore accepted")
	}
	changes := make(chan bool, 4)
	release, err := demand.acquire(func(show bool) error { changes <- show; return nil })
	if err != nil {
		t.Fatal(err)
	}
	if !<-changes {
		t.Fatal("restore was not retried")
	}
	release()
	select {
	case show := <-changes:
		if show {
			t.Fatal("failed restore retained a display lease")
		}
	case <-time.After(2 * time.Second):
		t.Fatal("viewer leaked after failure")
	}
}

func TestBrowserViewActiveCountAndKnownShownFastPath(t *testing.T) {
	rt := newFakeRuntime(t)
	rt.SetReady(true)
	var apiCalls int
	var failNext bool
	guestAPI := &fakeGuestAPI{
		fn: func(ctx context.Context, token, method, path string, body []byte) ([]byte, error) {
			apiCalls++
			if failNext {
				return nil, errors.New("guest visibility failed")
			}
			return []byte(`{"ok":true}`), nil
		},
	}
	svc := New(Deps{
		Runtime:  rt,
		GuestAPI: guestAPI,
	})

	if svc.HasActiveBrowserViews() || svc.ActiveBrowserViewCount() != 0 {
		t.Fatalf("initial active browser views = (%v, %d), want (false, 0)", svc.HasActiveBrowserViews(), svc.ActiveBrowserViewCount())
	}

	failNext = true
	if _, err := svc.AcquireBrowserView(); err == nil {
		t.Fatal("expected failed visibility restore error")
	}
	if svc.HasActiveBrowserViews() || svc.ActiveBrowserViewCount() != 0 {
		t.Fatalf("after failed acquire active views = (%v, %d), want (false, 0)", svc.HasActiveBrowserViews(), svc.ActiveBrowserViewCount())
	}

	failNext = false
	callsBeforeFirst := apiCalls
	rel1, err := svc.AcquireBrowserView()
	if err != nil {
		t.Fatal(err)
	}
	if !svc.HasActiveBrowserViews() || svc.ActiveBrowserViewCount() != 1 {
		t.Fatalf("after 1st acquire active views = (%v, %d), want (true, 1)", svc.HasActiveBrowserViews(), svc.ActiveBrowserViewCount())
	}
	if apiCalls != callsBeforeFirst+1 {
		t.Fatalf("expected 1 visibility API call on cold acquire, got %d", apiCalls-callsBeforeFirst)
	}

	// Second acquire while known && shown must take 0ms fast path with zero GuestAPI calls.
	rel2, err := svc.AcquireBrowserView()
	if err != nil {
		t.Fatal(err)
	}
	if !svc.HasActiveBrowserViews() || svc.ActiveBrowserViewCount() != 2 {
		t.Fatalf("after 2nd acquire active views = (%v, %d), want (true, 2)", svc.HasActiveBrowserViews(), svc.ActiveBrowserViewCount())
	}
	if apiCalls != callsBeforeFirst+1 {
		t.Fatalf("known && shown fast path triggered unexpected visibility API call (total=%d)", apiCalls)
	}

	// Release first viewer (including duplicate release idempotency) -> count drops to 1.
	rel1()
	rel1()
	if !svc.HasActiveBrowserViews() || svc.ActiveBrowserViewCount() != 1 {
		t.Fatalf("after 1st release active views = (%v, %d), want (true, 1)", svc.HasActiveBrowserViews(), svc.ActiveBrowserViewCount())
	}

	// Release last viewer -> count immediately drops to 0 so idle_suspend is unblocked.
	rel2()
	if svc.HasActiveBrowserViews() || svc.ActiveBrowserViewCount() != 0 {
		t.Fatalf("after all releases active views = (%v, %d), want (false, 0)", svc.HasActiveBrowserViews(), svc.ActiveBrowserViewCount())
	}
}
