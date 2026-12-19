//go:build darwin && cgo

package vzengine

import (
	"context"
	"encoding/json"
	"fmt"
	"net"
	"net/http"
	"net/netip"
	"os"
	"path/filepath"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/containers/gvisor-tap-vsock/pkg/types"
	"github.com/sylvinus/agent-vm/internal/cage"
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

func TestSystemPowerWatcherStartsAndStopsCleanly(t *testing.T) {
	for i := 0; i < 8; i++ {
		stop, err := StartSystemPowerWatcher(func() {}, func() {})
		if err != nil {
			t.Fatalf("iteration %d StartSystemPowerWatcher failed: %v", i, err)
		}
		stop()
	}
}

func newOpenTestGateAndRouter(t *testing.T) (*cage.EgressGate, *cage.AccountEgressRouter, string) {
	t.Helper()
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = ln.Close() })
	go func() {
		for {
			c, err := ln.Accept()
			if err != nil {
				return
			}
			go func(conn net.Conn) {
				defer conn.Close()
				buf := make([]byte, 4096)
				n, err := conn.Read(buf)
				if err != nil || n == 0 {
					return
				}
				_, _ = conn.Write([]byte("HTTP/1.1 200 Connection Established\r\n\r\n"))
				for {
					n, err := conn.Read(buf)
					if n > 0 {
						_, _ = conn.Write(buf[:n])
					}
					if err != nil {
						return
					}
				}
			}(c)
		}
	}()

	proxyURL := "http://cage:tok@" + ln.Addr().String()
	cfg := cage.DefaultConfig()
	cfg.ProxyURL = proxyURL
	gate, err := cage.NewEgressGate(cfg)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { gate.Close("test cleanup") })

	if err := gate.BeginCheck(); err != nil {
		t.Fatal(err)
	}
	st := gate.Status()
	now := st.CheckStartedAt
	requiredIDs := []string{
		"egress_policy", "proxy_transport", "dns_transport", "guest_settings",
		"browser_settings", "filesystem_boundary", "management_boundary",
		"fail_closed", "udp_policy", "ipv6_policy", "exit_consistency",
	}
	checks := make([]cage.SafetyCheck, 0, len(requiredIDs))
	for _, id := range requiredIDs {
		checks = append(checks, cage.SafetyCheck{
			ID:        id,
			Title:     id,
			State:     cage.CheckPassed,
			Critical:  true,
			Evidence:  "ok",
			CheckedAt: now,
		})
	}
	report := cage.SafetyReport{
		ID:            "rep-1",
		Policy:        cage.SafetyPolicyVersion,
		RunID:         st.RunID,
		CheckID:       st.CheckID,
		Configuration: st.Configuration,
		CreatedAt:     now,
		Checks:        checks,
	}
	if err := gate.Grant(report); err != nil {
		t.Fatalf("gate.Grant failed: %v", err)
	}

	router := cage.NewAccountEgressRouter(gate, cfg.DNSURL)
	t.Cleanup(func() { router.Close() })
	return gate, router, proxyURL
}

func TestDaemonPowerHandlersCloseGateDrainRouterAndScheduleFollowUpClockSync(t *testing.T) {
	gate, router, proxyURL := newOpenTestGateAndRouter(t)
	ipA := netip.MustParseAddr("192.168.105.101")
	if err := router.SetRoutes([]cage.AccountRouteSpec{
		{AccountID: "acct-sleep", GuestIP: ipA.String(), ProxyURL: proxyURL},
	}); err != nil {
		t.Fatal(err)
	}
	conn, err := router.DialContext(types.WithSourceIP(context.Background(), ipA), "tcp", "8.8.8.8:443")
	if err != nil {
		t.Fatalf("dial before sleep failed: %v", err)
	}
	defer conn.Close()
	if router.TotalActiveConns() != 1 {
		t.Fatalf("expected 1 active account conn before sleep, got %d", router.TotalActiveConns())
	}

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	var syncCalls atomic.Int32
	onSleep, onWake := newDaemonPowerHandlers(ctx, gate, router, func(context.Context) {
		syncCalls.Add(1)
	}, 40*time.Millisecond, nil)

	// 1. onSleep must immediately close gate and drain active router connections.
	onSleep()
	if st := gate.Status(); st.Mode != cage.GateClosed {
		t.Fatalf("gate mode after onSleep = %q, want closed", st.Mode)
	}
	if router.TotalActiveConns() != 0 {
		t.Fatalf("active conns after onSleep = %d, want 0", router.TotalActiveConns())
	}
	if syncCalls.Load() != 0 {
		t.Fatalf("unexpected clock sync during onSleep: %d", syncCalls.Load())
	}

	// 2. onWake must immediately close gate, drain router, sync clock immediately,
	// and execute a follow-up sync once the followUpDelay elapses.
	onWake()
	deadline := time.Now().Add(2 * time.Second)
	for syncCalls.Load() < 2 && time.Now().Before(deadline) {
		time.Sleep(10 * time.Millisecond)
	}
	if got := syncCalls.Load(); got != 2 {
		t.Fatalf("expected immediate + follow-up clock sync (2 calls), got %d", got)
	}
}

func TestDaemonAccountEgressHealthEndpointAndClientHelpers(t *testing.T) {
	_, router, proxyURL := newOpenTestGateAndRouter(t)
	if err := router.SetRoutes([]cage.AccountRouteSpec{
		{AccountID: "acct-a", Aliases: []string{"alias-a"}, GuestIP: "192.168.105.101", ProxyURL: proxyURL},
		{AccountID: "acct-b", GuestIP: "192.168.105.102", ProxyURL: proxyURL},
	}); err != nil {
		t.Fatal(err)
	}

	connA, err := router.DialContext(types.WithSourceIP(context.Background(), netip.MustParseAddr("192.168.105.101")), "tcp", "8.8.8.8:443")
	if err != nil {
		t.Fatalf("dial acct-a failed: %v", err)
	}
	defer connA.Close()

	tmpDir, err := os.MkdirTemp("/tmp", "lb-health-*")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(tmpDir) })
	haSock := filepath.Join(tmpDir, HostAgentSock)
	ln, err := net.Listen("unix", haSock)
	if err != nil {
		t.Fatal(err)
	}
	defer ln.Close()

	var actionMu sync.Mutex
	var suspended bool
	mux := http.NewServeMux()
	registerDaemonRoutes(mux, "test-vm", &InstanceConfig{}, &Machine{vsock: &VsockBridge{}}, &Netstack{router: router}, &actionMu, &suspended, func() {}, nil)
	srv := &http.Server{Handler: mux}
	go func() { _ = srv.Serve(ln) }()
	defer srv.Close()

	health, err := QueryAccountEgressHealth(context.Background(), haSock)
	if err != nil || len(health) != 2 {
		t.Fatalf("QueryAccountEgressHealth = (%+v, %v), want 2 entries", health, err)
	}
	if health[0].AccountID != "acct-a" || health[0].Revoked || health[0].ActiveConns != 1 {
		t.Fatalf("unexpected initial acct-a health: %+v", health[0])
	}

	closed, err := RevokeAccountEgress(context.Background(), haSock, "alias-a", "ip_drift")
	if err != nil || closed != 1 {
		t.Fatalf("RevokeAccountEgress = (%d, %v), want (1, nil)", closed, err)
	}
	health, err = QueryAccountEgressHealth(context.Background(), haSock)
	if err != nil || !health[0].Revoked || health[0].Reason != "ip_drift" || health[1].Revoked {
		t.Fatalf("unexpected health after revoke: %+v, err=%v", health, err)
	}

	if err := ClearAccountEgressRevoke(context.Background(), haSock, "acct-a"); err != nil {
		t.Fatalf("ClearAccountEgressRevoke failed: %v", err)
	}
	health, err = QueryAccountEgressHealth(context.Background(), haSock)
	if err != nil || health[0].Revoked {
		t.Fatalf("unexpected health after clear: %+v, err=%v", health, err)
	}
}
