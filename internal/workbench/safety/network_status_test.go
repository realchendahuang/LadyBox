package safety

import (
	"context"
	"strings"
	"testing"
	"time"

	"github.com/sylvinus/agent-vm/internal/cage"
	"github.com/sylvinus/agent-vm/internal/workbench/core"
)

func TestSafetySnapshotEpochMonotonicityAndASNEvaluation(t *testing.T) {
	h := newSafetyHarness(t)

	openReport := &cage.SafetyReport{ID: "r1", Policy: cage.SafetyPolicyVersion}
	h.svc.SetMonitorError("stale error")
	h.svc.PublishGate(cage.GateStatus{RunID: "run-a", Epoch: 5, Mode: cage.GateOpen, Report: openReport})
	if h.svc.CurrentNetworkError() != "" {
		t.Fatalf("new open grant did not clear stale monitor error: %q", h.svc.CurrentNetworkError())
	}

	// Older epoch for same RunID must be ignored.
	h.svc.PublishGate(cage.GateStatus{RunID: "run-a", Epoch: 4, Mode: cage.GateClosed, Reason: "stale close"})
	snap := h.svc.SafetySnapshot()
	if snap.Gate == nil || snap.Gate.Epoch != 5 || snap.Gate.Mode != cage.GateOpen {
		t.Fatalf("stale epoch overwrote newer gate status: %+v", snap.Gate)
	}

	// BlockHostingASN rejects hosting ASN when enabled.
	cfg := cage.DefaultConfig()
	cfg.ExitPolicy = cage.ExitPolicy{Mode: "dynamic", Scope: "any"}
	h.proxy.probeByIP = func(context.Context, cage.Config, string) (core.Location, error) {
		return core.Location{
			IP:          "8.8.8.8",
			CountryCode: "US",
			Timezone:    "America/Los_Angeles",
			ASN:         "AS16509",
			CheckedAt:   time.Now(),
		}, nil
	}
	if state, _ := h.svc.CheckExitPolicy(context.Background(), cfg, "8.8.8.8"); state != cage.CheckPassed {
		t.Fatalf("hosting ASN rejected unexpectedly when BlockHostingASN=false: %s", state)
	}
	h.svc.ClearExitObservations()
	h.svc.mu.Lock()
	h.svc.locations["8.8.8.8"] = core.Location{IP: "8.8.8.8", CountryCode: "CN", CheckedAt: time.Now()}
	h.svc.mu.Unlock()
	if state, _ := h.svc.CheckExitPolicy(context.Background(), cfg, "8.8.8.8"); state != cage.CheckFailed {
		t.Fatalf("mainland cached location accepted: %s", state)
	}
	h.svc.ClearExitObservations()
	h.prefs.SetPreferences(core.Preferences{BlockHostingASN: true})
	if state, reason := h.svc.CheckExitPolicy(context.Background(), cfg, "8.8.8.8"); state != cage.CheckFailed || !strings.Contains(reason, "ASN") {
		t.Fatalf("hosting ASN accepted when BlockHostingASN=true: state=%s reason=%q", state, reason)
	}
}
