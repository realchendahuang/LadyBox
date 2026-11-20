package safety

import (
	"testing"
	"time"
)

func TestNetworkRecoveryBackoffGenerationAndPauseCancellation(t *testing.T) {
	h := newSafetyHarness(t)
	h.rt.vmRunning.Store(true)
	gate := h.startGate(t)
	if err := gate.BeginCheck(); err != nil {
		t.Fatal(err)
	}

	status := gate.Status()
	for i := 1; i <= len(networkRecoveryBackoff)+1; i++ {
		wantAttempt := i
		if wantAttempt > len(networkRecoveryBackoff) {
			wantAttempt = len(networkRecoveryBackoff)
		}
		h.svc.scheduleNetworkRecovery(status)
		h.svc.mu.Lock()
		got := h.svc.recovery
		h.svc.mu.Unlock()
		if !got.Scheduled || got.Attempted != wantAttempt || got.NextAttempt.IsZero() {
			t.Fatalf("unexpected recovery attempt %d: %+v", i, got)
		}
	}

	// New epoch resets attempt counter.
	status.Epoch++
	h.svc.scheduleNetworkRecovery(status)
	h.svc.mu.Lock()
	resetAttempt := h.svc.recovery.Attempted
	h.svc.mu.Unlock()
	if resetAttempt != 1 {
		t.Fatalf("new gate epoch did not reset backoff attempt counter: %d", resetAttempt)
	}

	// Due recovery calls Proxy.RebindProxyInterface and safety check.
	h.svc.mu.Lock()
	h.svc.recovery.NextAttempt = time.Now().Add(-time.Second)
	h.svc.mu.Unlock()
	h.svc.RecoverNetwork()
	h.proxy.mu.Lock()
	rebinds := h.proxy.rebindCalls
	h.proxy.mu.Unlock()
	if rebinds != 1 {
		t.Fatalf("expected RebindProxyInterface call on due recovery, got %d", rebinds)
	}

	// Manual pause clears scheduled recovery.
	h.svc.scheduleNetworkRecovery(status)
	if err := h.svc.PauseNetworkNow("手动暂停"); err != nil {
		t.Fatal(err)
	}
	h.svc.mu.Lock()
	scheduledAfterPause := h.svc.recovery.Scheduled
	h.svc.mu.Unlock()
	if scheduledAfterPause {
		t.Fatal("manual pause did not clear pending network recovery")
	}
}
