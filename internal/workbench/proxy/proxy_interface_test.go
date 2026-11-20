package proxy

import (
	"context"
	"errors"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/sylvinus/agent-vm/internal/cage"
	"github.com/sylvinus/agent-vm/internal/managedproxy"
	"github.com/sylvinus/agent-vm/internal/workbench/core"
)

func interfaceMonitorHarness(t *testing.T) (*proxyHarness, *cage.EgressGate) {
	t.Helper()
	h := newProxyHarness(t)
	h.rt.vmRunning.Store(true)
	listener, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = listener.Close() })
	cfg, _ := core.LoadConfig(h.configPath)
	p, _ := managedproxy.Load(h.profile)
	p.Port = listener.Addr().(*net.TCPAddr).Port
	if err = p.Save(h.profile); err != nil {
		t.Fatal(err)
	}
	cfg.ProxyURL = p.Endpoint()
	if err := core.WritePrivate(h.configPath, cfg); err != nil {
		t.Fatal(err)
	}
	port := listener.Addr().(*net.TCPAddr).Port
	if err := os.MkdirAll(filepath.Join(h.profile, "proxy"), 0700); err != nil {
		t.Fatal(err)
	}
	data := []byte("interface-name: en0\nmixed-port: " + strconv.Itoa(port) + "\n")
	if err := os.WriteFile(filepath.Join(h.profile, "proxy", "config.yaml"), data, 0600); err != nil {
		t.Fatal(err)
	}
	dir := filepath.Join(h.profile, "state", "lima", cage.InstanceName(h.profile, h.envDir))
	if err := core.WritePrivate(filepath.Join(dir, "cage-running.json"), map[string]int{"pid": os.Getpid()}); err != nil {
		t.Fatal(err)
	}
	gate, err := cage.NewEgressGate(cfg)
	if err != nil {
		t.Fatal(err)
	}
	stop, err := cage.StartGateControl(h.configPath, dir, gate)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(stop)
	if err := gate.BeginCheck(); err != nil {
		t.Fatal(err)
	}
	return h, gate
}

func TestInterfaceRecoveryRevokesGateAndPreservesManualPause(t *testing.T) {
	previous := physicalProxyInterface
	t.Cleanup(func() { physicalProxyInterface = previous })
	for _, tc := range []struct {
		name, next   string
		paused, lost bool
	}{
		{"Wi-Fi to Ethernet", "en7", false, false},
		{"Ethernet while paused", "en7", true, false},
		{"same interface after outage", "en0", false, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			h, gate := interfaceMonitorHarness(t)
			h.safety.mu.Lock()
			h.safety.paused = tc.paused
			h.safety.networkLost = tc.lost
			h.safety.mu.Unlock()
			h.svc.setNetworkLost(tc.lost)

			physicalProxyInterface = func(context.Context) (string, error) { return tc.next, nil }
			// Keep the recovery queued: assert the synchronous revocation before
			// any core can restart, then cancel through the normal stop path.
			h.rt.OpLocker().Lock()
			h.svc.MonitorProxyInterface()
			snap := h.jobs.Snapshot()
			queued := snap.Kind == "proxy-network" && snap.Running
			paused := h.safety.NetworkPaused()
			closed := gate.Status().Mode == cage.GateClosed
			finished := make(chan struct{})
			if _, err := h.jobs.SubmitJob("stop", func() error { close(finished); return nil }); err != nil {
				h.rt.OpLocker().Unlock()
				t.Fatal(err)
			}
			h.rt.OpLocker().Unlock()
			select {
			case <-finished:
			case <-time.After(time.Second):
				t.Fatal("stop could not cancel network recovery")
			}
			h.jobs.wait()
			if !h.rt.OpTryLock() {
				t.Fatal("operation lock remained held after stop")
			}
			h.rt.OpUnlock()
			if !queued || !closed || paused != tc.paused {
				t.Fatalf("queued=%v closed=%v paused=%v; wanted pause=%v", queued, closed, paused, tc.paused)
			}
		})
	}
}

func TestMissingPhysicalInterfaceClosesGateWithoutUnboundFallback(t *testing.T) {
	h, gate := interfaceMonitorHarness(t)
	previous := physicalProxyInterface
	t.Cleanup(func() { physicalProxyInterface = previous })
	physicalProxyInterface = func(context.Context) (string, error) { return "", errors.New("physical network unavailable") }
	h.svc.MonitorProxyInterface()
	if gate.Status().Mode != cage.GateClosed || h.safety.NetworkPaused() || !h.svc.IsNetworkLost() || h.jobs.Snapshot().Running || h.safety.CurrentNetworkError() == "" {
		t.Fatal("missing uplink did not preserve offline recovery state")
	}
	data, _ := os.ReadFile(filepath.Join(h.profile, "proxy", "config.yaml"))
	if !strings.Contains(string(data), "interface-name: en0") {
		t.Fatal("missing uplink removed the existing binding")
	}
	_ = http.StatusOK
}
