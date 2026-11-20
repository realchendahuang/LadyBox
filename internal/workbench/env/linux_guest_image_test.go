package env

import (
	"context"
	"net/http"
	"path/filepath"
	"slices"
	"testing"

	"github.com/google/uuid"

	"github.com/sylvinus/agent-vm/internal/guestos"
	"github.com/sylvinus/agent-vm/internal/hostimage"
)

func TestUbuntuGuestChoicesMatchSupportedHostArchitectures(t *testing.T) {
	if got := linuxGuestSystems("darwin", "arm64"); !slices.Equal(got, []string{guestos.Ubuntu2204}) {
		t.Fatalf("darwin/arm64 systems = %v", got)
	}
	if got := linuxGuestSystems("darwin", "amd64"); !slices.Equal(got, []string{guestos.Ubuntu2204}) {
		t.Fatalf("darwin/amd64 systems = %v", got)
	}
	if got := linuxGuestSystems("linux", "amd64"); !slices.Equal(got, []string{guestos.Ubuntu2204}) {
		t.Fatalf("linux/amd64 systems = %v", got)
	}
	if got := linuxGuestSystems("windows", "amd64"); !slices.Equal(got, []string{guestos.Ubuntu2204}) {
		t.Fatalf("windows/amd64 systems = %v", got)
	}
	if got := linuxGuestSystems("linux", "arm64"); got != nil {
		t.Fatalf("linux/arm64 systems = %v, want nil", got)
	}
	if got := linuxGuestSystems("darwin", "386"); got != nil {
		t.Fatalf("darwin/386 systems = %v, want nil", got)
	}
}

func TestUbuntuCatalogPlanPreservesArchitectureAndResumeChoice(t *testing.T) {
	profile := t.TempDir()
	for _, arch := range []string{"arm64", "amd64"} {
		plan, err := linuxGuestImagePlan(context.Background(), profile, guestos.Ubuntu2204, arch)
		if err != nil {
			t.Fatalf("linuxGuestImagePlan(%s): %v", arch, err)
		}
		if plan.Host.System != guestos.Ubuntu2204 || plan.Host.Arch != arch || plan.Host.Version != "22.04" {
			t.Fatalf("unexpected plan identity for %s: %+v", arch, plan.Host)
		}
		if plan.URL == "" || plan.Digest == "" {
			t.Fatalf("missing source metadata for %s: %+v", arch, plan)
		}
	}
	if _, err := linuxGuestImagePlan(context.Background(), profile, guestos.Ubuntu2204, "386"); err == nil {
		t.Fatal("expected unsupported arch error")
	}
}

func TestUbuntuSelectionUsesInstallerAndRequiresTrustedDesktop(t *testing.T) {
	h := newTestHarness(t)
	wGet := h.req(http.MethodGet, "/api/environment/guest-systems", h.svc.origin, "", true, false)
	if wGet.Code != http.StatusForbidden {
		t.Fatalf("GET /api/environment/guest-systems without trusted view = %d, want 403", wGet.Code)
	}

	wStart := h.req(http.MethodPost, "/api/start", h.svc.origin, `{"guest_system":"ubuntu-22.04"}`, true, false)
	if wStart.Code != http.StatusConflict {
		t.Fatalf("POST /api/start ubuntu without trusted view = %d, want 409: %s", wStart.Code, wStart.Body.String())
	}
}

func TestUbuntuBoundSystemCannotBeStartedAsDebian(t *testing.T) {
	h := newTestHarness(t)
	if err := guestos.SaveInstallation(h.svc.profile, guestos.Installation{
		Version:    1,
		System:     guestos.Ubuntu2204,
		ID:         uuid.New(),
		SourceKind: guestos.LinuxImageSource,
		Source: hostimage.Plan{
			Host:    hostimage.Identity{System: guestos.Ubuntu2204, Version: "22.04", Arch: "arm64"},
			Version: "22.04",
			Format:  "qcow2",
			Path:    filepath.Join(h.svc.profile, "state", "ubuntu.qcow2"),
		},
	}); err != nil {
		t.Fatal(err)
	}

	w := h.req(http.MethodPost, "/api/start", h.svc.origin, `{"guest_system":"debian"}`, true, true)
	if w.Code != http.StatusConflict {
		t.Fatalf("POST /api/start debian with bound ubuntu = %d, want 409: %s", w.Code, w.Body.String())
	}
}
