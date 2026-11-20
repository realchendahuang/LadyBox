package env

import (
	"net/http"
	"testing"
)

func TestUnsupportedGuestSystemCannotStartDebian(t *testing.T) {
	h := newTestHarness(t)
	for _, system := range []string{"unsupported-os", "macos", "windows-11", "ubuntu-24.04", "debian-12"} {
		w := h.req(http.MethodPost, "/api/start", h.svc.origin, `{"guest_system":"`+system+`"}`, true, true)
		if w.Code != http.StatusConflict {
			t.Fatalf("%s status = %d, want 409: %s", system, w.Code, w.Body.String())
		}
		if job := h.svc.Snapshot(); job.Running {
			t.Fatalf("unexpected running job for %s: %+v", system, job)
		}
	}
}
