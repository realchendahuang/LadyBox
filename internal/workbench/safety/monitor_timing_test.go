package safety

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/sylvinus/agent-vm/internal/cage"
	"github.com/sylvinus/agent-vm/internal/diagnostics"
	"github.com/sylvinus/agent-vm/internal/workbench/core"
)

func readNetworkMonitorEvents(t *testing.T, profile string) []diagnostics.Event {
	t.Helper()
	matches, err := filepath.Glob(filepath.Join(profile, "logs", "*.jsonl"))
	if err != nil {
		t.Fatal(err)
	}
	var out []diagnostics.Event
	for _, path := range matches {
		data, err := os.ReadFile(path)
		if err != nil {
			t.Fatal(err)
		}
		for _, line := range strings.Split(strings.TrimSpace(string(data)), "\n") {
			if line == "" {
				continue
			}
			var ev diagnostics.Event
			if err := json.Unmarshal([]byte(line), &ev); err != nil {
				t.Fatal(err)
			}
			if ev.Source == "network-monitor" {
				out = append(out, ev)
			}
		}
	}
	return out
}

func TestMonitorTimingLockSkipAndVerifiedAgeLogging(t *testing.T) {
	h := newSafetyHarness(t)
	h.rt.vmRunning.Store(true)
	gate := h.startGate(t)
	if err := gate.BeginCheck(); err != nil {
		t.Fatal(err)
	}
	cfg, _ := core.LoadConfig(h.configPath)
	report := newSafetyReport(gate.Status(), cfg)
	for i := range report.Checks {
		report.Checks[i].State = cage.CheckPassed
		report.Checks[i].Evidence = "ok"
		report.Checks[i].CheckedAt = time.Now()
	}
	if err := gate.Grant(report); err != nil {
		t.Fatal(err)
	}

	h.svc.mu.Lock()
	h.svc.verifiedAt = time.Now().Add(-1500 * time.Millisecond)
	h.svc.mu.Unlock()

	prevProbe := probeHostExitIP
	probeHostExitIP = func(context.Context, cage.Config) (string, error) { return "8.8.8.8", nil }
	t.Cleanup(func() { probeHostExitIP = prevProbe })

	// Two lock skips followed by a clean tick must report consecutive_lock_skips=2.
	h.rt.OpLocker().Lock()
	h.svc.MonitorNetworkTick()
	h.svc.MonitorNetworkTick()
	h.rt.OpLocker().Unlock()
	h.svc.MonitorNetworkTick()

	events := readNetworkMonitorEvents(t, h.profile)
	if len(events) == 0 {
		t.Fatal("expected network-monitor event in diagnostics store")
	}
	last := events[len(events)-1]
	for _, want := range []string{"monitor=full", "result=ok", "consecutive_lock_skips=2", "verified_age_ms=", "proxy_health_ms=", "gate_renew_ms=", "exit_ip_ms=", "subscriptions_ms="} {
		if !strings.Contains(last.Message, want) {
			t.Fatalf("missing timing field %q in %q", want, last.Message)
		}
	}
}

func TestMonitorTimingAttributesSlowProbeAndRedactsErrors(t *testing.T) {
	h := newSafetyHarness(t)
	timing := newMonitorTiming(h.svc.logger, "full")
	timing.stage("exit_ip")
	timing.record("renew_error", 0, errors.New("probe failed https://user:private-probe-secret@proxy.example/check token=private-probe-secret"))

	events := readNetworkMonitorEvents(t, h.profile)
	if len(events) == 0 {
		t.Fatal("expected network-monitor error event")
	}
	msg := events[len(events)-1].Message
	if strings.Contains(msg, "private-probe-secret") {
		t.Fatalf("monitor timing leaked secret error token: %s", msg)
	}
	if !strings.Contains(msg, "result=renew_error") || !strings.Contains(msg, "exit_ip_ms=") {
		t.Fatalf("unexpected timing error record: %s", msg)
	}
}

func TestMonitorNetworkThrottlesEdgeTraceAndRevokesOnHardOrRepeatedFailures(t *testing.T) {
	h := newSafetyHarness(t)
	h.rt.vmRunning.Store(true)
	gate := h.startGate(t)
	if err := gate.BeginCheck(); err != nil {
		t.Fatal(err)
	}
	cfg, _ := core.LoadConfig(h.configPath)
	report := newSafetyReport(gate.Status(), cfg)
	for i := range report.Checks {
		report.Checks[i].State = cage.CheckPassed
		report.Checks[i].Evidence = "ok"
		report.Checks[i].CheckedAt = time.Now()
	}
	if err := gate.Grant(report); err != nil {
		t.Fatal(err)
	}

	var edgeCalls, fastCalls int
	prevEdge := probeHostExitIP
	prevFast := probeHostExitIPFast
	probeHostExitIP = func(context.Context, cage.Config) (string, error) {
		edgeCalls++
		return "8.8.8.8", nil
	}
	probeHostExitIPFast = func(context.Context, cage.Config) (string, error) {
		fastCalls++
		return "8.8.8.8", nil
	}
	t.Cleanup(func() {
		probeHostExitIP = prevEdge
		probeHostExitIPFast = prevFast
	})

	// Seed recent verified trace state -> immediate 5s ticks must not hammer external endpoints.
	now := time.Now()
	h.svc.mu.Lock()
	h.svc.lastTraceVerifiedAt = now
	h.svc.nextTraceVerifyDelay = 20 * time.Minute
	h.svc.lastTraceVerifiedIP = "8.8.8.8"
	h.svc.lastTraceConfig = cfg.Fingerprint()
	h.svc.lastExitProbeAt = now
	h.svc.nextExitProbeDelay = 45 * time.Second
	h.svc.mu.Unlock()

	h.svc.MonitorNetworkTick()
	h.svc.MonitorNetworkTick()
	if edgeCalls != 0 || fastCalls != 0 {
		t.Fatalf("expected 0 external probes inside throttle window, got edge=%d fast=%d", edgeCalls, fastCalls)
	}

	// Expire lightweight probe window -> must use fast IPv4 echo without hitting claude.ai trace.
	h.svc.mu.Lock()
	h.svc.lastExitProbeAt = time.Now().Add(-time.Minute)
	h.svc.mu.Unlock()
	h.svc.MonitorNetworkTick()
	if fastCalls != 1 || edgeCalls != 0 {
		t.Fatalf("expected lightweight probe only (fast=1, edge=0), got fast=%d edge=%d", fastCalls, edgeCalls)
	}

	// Simulate IP change observed by fast probe -> must upgrade to full edge trace verification.
	probeHostExitIPFast = func(context.Context, cage.Config) (string, error) {
		fastCalls++
		return "1.1.1.1", nil
	}
	h.svc.mu.Lock()
	h.svc.lastExitProbeAt = time.Now().Add(-time.Minute)
	h.svc.mu.Unlock()
	h.svc.MonitorNetworkTick()
	if edgeCalls != 1 {
		t.Fatalf("expected full edge trace upgrade on IP change, got edge=%d", edgeCalls)
	}

	// Simulate 3 consecutive probe errors -> must revoke gate rather than silently renewing.
	probeHostExitIPFast = func(context.Context, cage.Config) (string, error) {
		return "", errors.New("proxy timeout")
	}
	for i := 0; i < maxConsecutiveExitProbeErrors; i++ {
		h.svc.mu.Lock()
		h.svc.lastExitProbeAt = time.Now().Add(-time.Minute)
		h.svc.mu.Unlock()
		h.svc.MonitorNetworkTick()
	}
	if gate.Status().Mode != cage.GateClosed {
		t.Fatalf("expected gate to close after %d consecutive exit probe failures, mode=%s", maxConsecutiveExitProbeErrors, gate.Status().Mode)
	}
}

func TestMonitorTimingSuppressesSteadyHeartbeatAndLogsChangesOrSlowTicks(t *testing.T) {
	h := newSafetyHarness(t)
	h.rt.vmRunning.Store(true)
	gate := h.startGate(t)

	// Steady closed-gate MonitorSafety (monitor=safety) ticks must write 0 events to events.jsonl.
	h.svc.MonitorSafety()
	h.svc.MonitorSafety()
	h.svc.MonitorSafety()
	if events := readNetworkMonitorEvents(t, h.profile); len(events) != 0 {
		t.Fatalf("expected 0 steady monitor=safety heartbeat logs, got %d: %+v", len(events), events)
	}

	// Gate mode transition (closed -> open) must log exactly one state-change event, then go silent again.
	if err := gate.BeginCheck(); err != nil {
		t.Fatal(err)
	}
	cfg, _ := core.LoadConfig(h.configPath)
	report := newSafetyReport(gate.Status(), cfg)
	for i := range report.Checks {
		report.Checks[i].State = cage.CheckPassed
		report.Checks[i].Evidence = "ok"
		report.Checks[i].CheckedAt = time.Now()
	}
	if err := gate.Grant(report); err != nil {
		t.Fatal(err)
	}
	now := time.Now()
	h.svc.mu.Lock()
	h.svc.lastTraceVerifiedAt = now
	h.svc.nextTraceVerifyDelay = 20 * time.Minute
	h.svc.lastTraceVerifiedIP = "8.8.8.8"
	h.svc.lastTraceConfig = cfg.Fingerprint()
	h.svc.lastExitProbeAt = now
	h.svc.nextExitProbeDelay = 45 * time.Second
	h.svc.mu.Unlock()

	h.svc.MonitorSafety()
	eventsAfterChange := readNetworkMonitorEvents(t, h.profile)
	if len(eventsAfterChange) != 1 {
		t.Fatalf("expected 1 event on closed->open state change, got %d: %+v", len(eventsAfterChange), eventsAfterChange)
	}
	h.svc.MonitorSafety()
	h.svc.MonitorSafety()
	if events := readNetworkMonitorEvents(t, h.profile); len(events) != 1 {
		t.Fatalf("expected steady open-gate ticks to stay silent, got %d events", len(events))
	}

	// Slow tick (>= 2000ms) must still be recorded even with result=ok and skips=0.
	slow := h.svc.newMonitorTiming("safety")
	slow.setGateMode(cage.GateOpen)
	slow.start = time.Now().Add(-2100 * time.Millisecond)
	slow.record("ok", 0, nil)
	if events := readNetworkMonitorEvents(t, h.profile); len(events) != 2 {
		t.Fatalf("expected slow tick to be logged, got %d events", len(events))
	}
}
