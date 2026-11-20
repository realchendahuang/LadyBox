package safety

import (
	"os"
	"path/filepath"
	"testing"

	"github.com/sylvinus/agent-vm/internal/cage"
)

func TestNetworkIntentPersistenceAndFailClosedRestore(t *testing.T) {
	h := newSafetyHarness(t)
	if err := h.svc.RestoreNetworkIntent(); err != nil || h.svc.NetworkPaused() {
		t.Fatalf("missing intent should start unpaused: paused=%v err=%v", h.svc.NetworkPaused(), err)
	}

	h.rt.vmRunning.Store(true)
	gate := h.startGate(t)
	if err := gate.BeginCheck(); err != nil {
		t.Fatal(err)
	}

	v0 := h.svc.PauseVersion()
	if err := h.svc.PauseNetworkNow("手动关闭"); err != nil {
		t.Fatal(err)
	}
	v1 := h.svc.PauseVersion()
	if v1 <= v0 || !h.svc.NetworkPaused() || gate.Status().Mode != cage.GateClosed {
		t.Fatalf("pause failed: v0=%d v1=%d paused=%v mode=%s", v0, v1, h.svc.NetworkPaused(), gate.Status().Mode)
	}

	// Stale generation from before pause must NOT resume the pause.
	if err := h.svc.ResumeNetworkIntentAt(v0); err != nil {
		t.Fatal(err)
	}
	if !h.svc.NetworkPaused() {
		t.Fatal("stale resume generation cleared later manual pause")
	}

	// Current generation clears pause cleanly.
	if err := h.svc.ResumeNetworkIntentAt(v1); err != nil {
		t.Fatal(err)
	}
	if h.svc.NetworkPaused() {
		t.Fatal("matching generation failed to resume pause")
	}

	// Corrupt intent file fails closed.
	intentPath := filepath.Join(h.profile, "network-intent.json")
	if err := os.WriteFile(intentPath, []byte("{corrupt"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := h.svc.RestoreNetworkIntent(); err == nil || !h.svc.NetworkPaused() || h.svc.CurrentNetworkError() == "" {
		t.Fatalf("corrupt intent file did not fail closed: err=%v paused=%v netErr=%q", err, h.svc.NetworkPaused(), h.svc.CurrentNetworkError())
	}
}
