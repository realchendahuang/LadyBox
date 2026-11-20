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
		Runtime:               rt,
		GuestAPI:              guestAPI,
		DesktopVisibilityHook: func(bool) error { return nil },
	})
	desktop, err := svc.AcquireDesktopView()
	if err != nil {
		t.Fatal(err)
	}
	defer desktop()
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

func TestPhoneDesktopCloseReleasesOnlyPhoneDisplay(t *testing.T) {
	rt := newFakeRuntime(t)
	changes := make(chan bool, 4)
	svc := New(Deps{
		Runtime:               rt,
		DesktopVisibilityHook: func(show bool) error { changes <- show; return nil },
	})
	computer, err := svc.AcquireDesktopView()
	if err != nil {
		t.Fatal(err)
	}
	if !<-changes {
		t.Fatal("computer not shown")
	}
	phone, err := svc.AcquireDesktopView()
	if err != nil {
		t.Fatal(err)
	}
	phone()
	select {
	case show := <-changes:
		t.Fatalf("phone close changed computer display to %t", show)
	case <-time.After(600 * time.Millisecond):
	}
	computer()
	select {
	case show := <-changes:
		if show {
			t.Fatal("last computer close did not hide")
		}
	case <-time.After(2 * time.Second):
		t.Fatal("phone lease leaked")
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
