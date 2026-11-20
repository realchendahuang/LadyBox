package env

import (
	"net/http"
	"path/filepath"
	"strings"
	"testing"

	"github.com/google/uuid"

	"github.com/sylvinus/agent-vm/internal/guestos"
)

func TestUnsupportedGuestSystemCannotStartDebian(t *testing.T) {
	h := newTestHarness(t)
	w := h.req(http.MethodPost, "/api/start", h.svc.origin, `{"guest_system":"unsupported-os"}`, true, true)
	if w.Code != http.StatusConflict {
		t.Fatalf("status = %d, want 409: %s", w.Code, w.Body.String())
	}
	if job := h.svc.Snapshot(); job.Running {
		t.Fatalf("unexpected running job for unsupported guest system: %+v", job)
	}
}

func TestIncompleteInstallationPreventsImplicitLinuxStart(t *testing.T) {
	h := newTestHarness(t)
	if err := guestos.SaveInstallation(h.svc.profile, guestos.Installation{
		Version:     1,
		System:      guestos.Windows11,
		ID:          uuid.New(),
		Media:       filepath.Join(t.TempDir(), "win11.iso"),
		SHA256:      strings.Repeat("a", 64),
		EditorTerms: true,
	}); err != nil {
		t.Fatal(err)
	}

	w := h.req(http.MethodPost, "/api/start", h.svc.origin, `{}`, true, true)
	if w.Code != http.StatusConflict {
		t.Fatalf("implicit start with pending Windows install = %d, want 409: %s", w.Code, w.Body.String())
	}
	pending, err := guestos.LoadInstallation(h.svc.profile)
	if err != nil || pending == nil || pending.System != guestos.Windows11 {
		t.Fatalf("pending installation altered: pending=%+v err=%v", pending, err)
	}
}
