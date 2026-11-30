package env

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"slices"
	"testing"

	"github.com/sylvinus/agent-vm/internal/cage"
	"github.com/sylvinus/agent-vm/internal/workbench/core"
)

func removeManagedProxyForOfflineTest(t *testing.T, h *testHarness) {
	t.Helper()
	_ = os.RemoveAll(filepath.Join(h.svc.profile, "proxy"))
	cfg := cage.DefaultConfig()
	if err := core.WritePrivate(h.svc.configPath, cfg); err != nil {
		t.Fatal(err)
	}
	if err := h.svc.PrepareEnvironment(); err != nil {
		t.Fatal(err)
	}
}

func startOfflineGateForEnvTest(t *testing.T, h *testHarness) (*cage.EgressGate, *cage.GateClient) {
	t.Helper()
	cfg, err := core.LoadConfig(h.svc.configPath)
	if err != nil {
		t.Fatal(err)
	}
	instDir := h.svc.InstanceDir()
	if err := os.MkdirAll(instDir, 0o700); err != nil {
		t.Fatal(err)
	}
	gate, err := cage.NewEgressGate(cfg)
	if err != nil {
		t.Fatal(err)
	}
	gate.Close("未配置代理，当前处于离线隔离状态")
	stop, err := cage.StartGateControl(h.svc.configPath, instDir, gate)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(stop)
	client, err := cage.OpenGateClient(instDir)
	if err != nil {
		t.Fatal(err)
	}
	h.safety.gateClient = client
	return gate, client
}

func TestStartEnvironmentWithoutProxyAlreadyAttachedStaysOffline(t *testing.T) {
	h := newTestHarness(t)
	removeManagedProxyForOfflineTest(t, h)
	gate, client := startOfflineGateForEnvTest(t, h)

	h.proxy.physErr = errors.New("physical interface should not be probed without proxy")
	h.proxy.probeErr = errors.New("exit location should not be probed without proxy")
	h.svc.attachHook = func() error { return nil }
	h.svc.runCageHook = func(args ...string) error {
		t.Fatalf("unexpected runCage call on already-attached offline VM: %v", args)
		return nil
	}

	if err := h.svc.StartEnvironment(true); err != nil {
		t.Fatalf("StartEnvironment without proxy failed: %v", err)
	}
	if h.safety.checkWantedCalls != 0 {
		t.Fatalf("expected 0 CheckNetworkIfWanted calls offline, got %d", h.safety.checkWantedCalls)
	}
	if !slices.Contains(h.proxy.closedGates, offlineNoProxyReason) {
		t.Fatalf("expected offline closeProxyGate reason, got %v", h.proxy.closedGates)
	}
	if st := gate.Status(); st.Mode != cage.GateClosed || st.Reason != offlineNoProxyReason {
		t.Fatalf("expected gate closed with offline reason, got %+v", st)
	}
	if snap := h.safety.SafetySnapshot(); snap.Gate == nil || snap.Gate.Mode != cage.GateClosed || snap.Gate.Reason != offlineNoProxyReason {
		t.Fatalf("expected published GateClosed snapshot, got %+v", snap.Gate)
	}
	if _, err := client.BeginCheck(context.Background()); err == nil {
		t.Fatal("BeginCheck unexpectedly allowed without a managed proxy")
	}
}

func TestStartEnvironmentWithoutProxyFreshBootRunsSetupUpAndStaysOffline(t *testing.T) {
	h := newTestHarness(t)
	removeManagedProxyForOfflineTest(t, h)
	gate, client := startOfflineGateForEnvTest(t, h)

	h.proxy.physErr = errors.New("physical interface should not be probed without proxy")
	h.proxy.probeErr = errors.New("exit location should not be probed without proxy")

	var cageCalls [][]string
	booted := false
	h.svc.runCageHook = func(args ...string) error {
		cageCalls = append(cageCalls, append([]string(nil), args...))
		if len(args) > 0 && args[0] == "up" {
			booted = true
		}
		return nil
	}
	h.svc.attachHook = func() error {
		if !booted {
			return errors.New("环境尚未启动")
		}
		return nil
	}

	if err := h.svc.StartEnvironment(true); err != nil {
		t.Fatalf("fresh offline StartEnvironment failed: %v", err)
	}
	if len(cageCalls) != 2 || !slices.Equal(cageCalls[0], []string{"setup"}) || !slices.Equal(cageCalls[1], []string{"up"}) {
		t.Fatalf("expected [setup, up] runCage calls, got %v", cageCalls)
	}
	if h.safety.checkWantedCalls != 0 {
		t.Fatalf("expected 0 CheckNetworkIfWanted calls offline, got %d", h.safety.checkWantedCalls)
	}
	if !slices.Contains(h.proxy.closedGates, offlineNoProxyReason) {
		t.Fatalf("expected closeProxyGate with offline reason, got %v", h.proxy.closedGates)
	}
	if st := gate.Status(); st.Mode != cage.GateClosed || st.Reason != offlineNoProxyReason {
		t.Fatalf("expected gate closed after offline boot, got %+v", st)
	}
	if snap := h.safety.SafetySnapshot(); snap.Gate == nil || snap.Gate.Mode != cage.GateClosed {
		t.Fatalf("expected published offline GateClosed status, got %+v", snap.Gate)
	}
	if _, err := client.BeginCheck(context.Background()); err == nil {
		t.Fatal("BeginCheck unexpectedly allowed on fresh offline VM without proxy")
	}
}
