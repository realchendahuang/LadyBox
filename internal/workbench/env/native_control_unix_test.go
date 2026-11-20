//go:build !windows

package env

import (
	"context"
	"encoding/json"
	"errors"
	"sync"
	"testing"
	"time"

	"github.com/sylvinus/agent-vm/internal/workbench/core"
)

type fakeNativeConn struct {
	mu        sync.Mutex
	requestFn func(input any, output any, closed <-chan struct{}) error
	closed    bool
	closeCh   chan struct{}
	once      sync.Once
}

func (f *fakeNativeConn) Request(input any, output any) error {
	return f.requestFn(input, output, f.closeCh)
}

func (f *fakeNativeConn) Close() {
	f.mu.Lock()
	f.closed = true
	f.mu.Unlock()
	if f.closeCh != nil {
		f.once.Do(func() { close(f.closeCh) })
	}
}

func (f *fakeNativeConn) isClosed() bool {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.closed
}

func TestNativeControlReusesOneConnectionForPolls(t *testing.T) {
	var nc nativeControl
	defer nc.close()

	opens := 0
	var conns []*fakeNativeConn
	open := func() (core.NativeWindowConnection, error) {
		opens++
		c := &fakeNativeConn{
			closeCh: make(chan struct{}),
			requestFn: func(input any, output any, _ <-chan struct{}) error {
				raw, err := json.Marshal(input)
				if err != nil {
					return err
				}
				return json.Unmarshal(raw, output)
			},
		}
		conns = append(conns, c)
		return c, nil
	}

	for i := range 3 {
		var out map[string]int
		if !nc.exchange(context.Background(), open, map[string]int{"seq": i}, &out) {
			t.Fatalf("poll %d failed", i)
		}
		if out["seq"] != i {
			t.Fatalf("poll %d output = %+v", i, out)
		}
	}
	if opens != 1 {
		t.Fatalf("open calls = %d, want 1 reused connection", opens)
	}
	nc.close()
	if !conns[0].isClosed() {
		t.Fatal("expected nativeControl.close to close pooled connection")
	}
}

func TestNativeControlStopsWaitingAndBacksOffWhenTheGuestDoesNotAnswer(t *testing.T) {
	var nc nativeControl
	defer nc.close()

	opens := 0
	openFail := func() (core.NativeWindowConnection, error) {
		opens++
		return nil, errors.New("guest refused connection")
	}
	var out map[string]any
	if nc.exchange(context.Background(), openFail, map[string]any{"ping": true}, &out) {
		t.Fatal("expected initial open failure to return false")
	}
	if nc.exchange(context.Background(), openFail, map[string]any{"ping": true}, &out) {
		t.Fatal("expected backed-off call to return false")
	}
	if opens != 1 {
		t.Fatalf("backoff did not suppress immediate retry: opens=%d", opens)
	}

	// Reset retry window and verify context cancellation drops a hanging connection.
	nc.retryAt = time.Time{}
	var hanging *fakeNativeConn
	openHang := func() (core.NativeWindowConnection, error) {
		hanging = &fakeNativeConn{
			closeCh: make(chan struct{}),
			requestFn: func(_ any, _ any, closed <-chan struct{}) error {
				<-closed
				return errors.New("closed")
			},
		}
		return hanging, nil
	}
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Millisecond)
	defer cancel()
	if nc.exchange(ctx, openHang, map[string]any{"ping": true}, &out) {
		t.Fatal("expected timed-out poll to return false")
	}
	if hanging == nil || !hanging.isClosed() {
		t.Fatal("expected context timeout to close hanging connection")
	}
}
