package projects

import (
	"errors"
	"testing"

	"github.com/sylvinus/agent-vm/internal/workbench/core"
)

func TestRequireCurrentLinuxTransferMountEnforcesRestartOnStaleLayout(t *testing.T) {
	t.Run("stale running linux VM closes gate and requires restart", func(t *testing.T) {
		h := newProjectsHarness(t)
		h.rt.SetReady(true)
		h.rt.mu.Lock()
		h.rt.vmRunning = true
		h.rt.mu.Unlock()
		h.guest.sharesOK = false

		err := h.service.RequireCurrentLinuxTransferMount()
		var failure *core.ProjectShareError
		if !errors.As(err, &failure) || failure.Recovery != "environment-restart" || h.rt.IsReady() || h.proxy.closedReason == "" {
			t.Fatalf("stale live mount accepted: err=%v ready=%v proxy=%q", err, h.rt.IsReady(), h.proxy.closedReason)
		}
		if !h.rt.IsVMRunning() {
			t.Fatal("restart guard unexpectedly changed vmRunning")
		}
	})

	t.Run("current share or stopped or non-lima runtime passes", func(t *testing.T) {
		h := newProjectsHarness(t)
		h.guest.sharesOK = true
		h.rt.mu.Lock()
		h.rt.vmRunning = true
		h.rt.mu.Unlock()
		if err := h.service.RequireCurrentLinuxTransferMount(); err != nil {
			t.Fatalf("valid live mount rejected: %v", err)
		}

		h.guest.sharesOK = false
		h.rt.mu.Lock()
		h.rt.vmRunning = false
		h.rt.mu.Unlock()
		if err := h.service.RequireCurrentLinuxTransferMount(); err != nil {
			t.Fatalf("stopped VM rejected: %v", err)
		}
	})
}
