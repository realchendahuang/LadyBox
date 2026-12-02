//go:build darwin && cgo

package vzengine

import (
	"context"
	"encoding/json"
	"fmt"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/sylvinus/agent-vm/internal/guestd"
)

func TestSystemWakeWatcherStartsAndStopsCleanly(t *testing.T) {
	// Rapid start/stop stress loop exercises the pthread_mutex_t guard between
	// CFRunLoopSourceSignal+CFRunLoopWakeUp and CFRunLoop teardown/CFRelease.
	for i := 0; i < 15; i++ {
		stop, err := StartSystemWakeWatcher(func() {})
		if err != nil {
			t.Fatalf("iteration %d StartSystemWakeWatcher failed: %v", i, err)
		}
		done := make(chan struct{})
		go func() {
			var wg sync.WaitGroup
			for j := 0; j < 2; j++ {
				wg.Add(1)
				go func() {
					defer wg.Done()
					stop()
				}()
			}
			wg.Wait()
			close(done)
		}()
		select {
		case <-done:
		case <-time.After(3 * time.Second):
			t.Fatalf("iteration %d StartSystemWakeWatcher stop timed out", i)
		}
	}
}

func TestRequestDaemonClockSyncViaHASock(t *testing.T) {
	tmpDir, err := os.MkdirTemp("/tmp", "lb-clk-*")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(tmpDir) })

	var slewCalls atomic.Int32
	var gotHostUnixMs atomic.Int64

	rpc := newPersistentVsockRPC(func(ctx context.Context) (net.Conn, error) {
		c, s := net.Pipe()
		go serveMockGuestdNDJSON(s, func(req guestd.Request) (any, error) {
			if req.Method != "clock.slew" {
				return nil, fmt.Errorf("unexpected method %q", req.Method)
			}
			var cr guestd.ClockSlewRequest
			if err := json.Unmarshal(req.Params, &cr); err != nil {
				return nil, err
			}
			slewCalls.Add(1)
			gotHostUnixMs.Store(cr.HostUnixMs)
			return guestd.ClockSlewResult{DeltaMs: 420, Method: "slew"}, nil
		})
		return c, nil
	})
	defer rpc.Close()

	haSock := filepath.Join(tmpDir, HostAgentSock)
	ln, err := net.Listen("unix", haSock)
	if err != nil {
		t.Fatal(err)
	}
	defer ln.Close()

	machine := &Machine{
		vsock: &VsockBridge{},
		rpc:   rpc,
	}
	var actionMu sync.Mutex
	var suspended bool
	mux := http.NewServeMux()
	registerDaemonRoutes(mux, "test-vm", &InstanceConfig{FastSuspend: true}, machine, &Netstack{}, &actionMu, &suspended, func() {}, nil)

	srv := &http.Server{Handler: mux}
	go func() { _ = srv.Serve(ln) }()
	defer srv.Close()

	before := time.Now().UnixMilli()
	if err := RequestDaemonClockSync(context.Background(), haSock); err != nil {
		t.Fatalf("RequestDaemonClockSync failed: %v", err)
	}
	after := time.Now().UnixMilli()

	if slewCalls.Load() != 1 {
		t.Fatalf("expected 1 clock.slew RPC call, got %d", slewCalls.Load())
	}
	ts := gotHostUnixMs.Load()
	if ts < before-1000 || ts > after+1000 {
		t.Fatalf("host_unix_ms out of range: got %d not in [%d, %d]", ts, before, after)
	}

	// Verify GET is rejected with 405.
	req, _ := http.NewRequestWithContext(context.Background(), http.MethodGet, "http://vz-hostagent/v1/vz/clock-sync", nil)
	resp, err := haHTTPClient(haSock, 3*time.Second).Do(req)
	if err != nil {
		t.Fatalf("GET /v1/vz/clock-sync request failed: %v", err)
	}
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusMethodNotAllowed {
		t.Fatalf("GET /v1/vz/clock-sync status=%d want 405", resp.StatusCode)
	}
}
