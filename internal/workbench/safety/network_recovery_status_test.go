package safety

import (
	"strings"
	"testing"
	"time"

	"github.com/sylvinus/agent-vm/internal/cage"
)

func TestNetworkRecoveryCountdownAndCombinedErrorMessage(t *testing.T) {
	h := newSafetyHarness(t)
	h.rt.vmRunning.Store(true)
	gate := cage.GateStatus{RunID: "run-1", Epoch: 2, Configuration: "cfg-1", Mode: cage.GateClosed}

	h.svc.SetMonitorError("出口探测超时")
	h.svc.scheduleNetworkRecovery(gate)
	msg := h.svc.CurrentNetworkError()
	if !strings.Contains(msg, "出口探测超时") || !strings.Contains(msg, "秒后自动重新检测外网") {
		t.Fatalf("unexpected combined recovery message: %q", msg)
	}

	h.svc.mu.Lock()
	h.svc.recovery.NextAttempt = time.Now().Add(-time.Second)
	readyMsg := h.svc.currentNetworkErrorLocked()
	h.svc.mu.Unlock()
	if !strings.Contains(readyMsg, "正在准备重新检测外网") {
		t.Fatalf("expected immediate retry message, got %q", readyMsg)
	}
}
