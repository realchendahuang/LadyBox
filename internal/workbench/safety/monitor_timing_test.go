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
