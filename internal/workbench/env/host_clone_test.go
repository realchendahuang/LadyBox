package env

import (
	"encoding/json"
	"net/http"
	"os"
	"path/filepath"
	"runtime"
	"testing"

	"github.com/google/uuid"

	"github.com/sylvinus/agent-vm/internal/guestos"
	"github.com/sylvinus/agent-vm/internal/hostimage"
)

func seedMacOSKitForTest(t *testing.T, exeDir string) {
	t.Helper()
	for _, rel := range []string{
		"prepare-macos-media.sh",
		"provision-macos-workbench.sh",
		"project/ws-sshfs",
		"native-browser/macos-native-browser.mjs",
		"ws-finish-initial-setup",
		"ws-guest-check",
	} {
		p := filepath.Join(exeDir, "guest-os", rel)
		if err := os.MkdirAll(filepath.Dir(p), 0700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(p, []byte("stub"), 0700); err != nil {
			t.Fatal(err)
		}
	}
}

func TestHostClonePreviewReusesPendingChoiceAndExistingDisk(t *testing.T) {
	if runtime.GOOS != "darwin" || runtime.GOARCH != "arm64" {
		t.Skip("macOS Apple Silicon host-clone fixture requires darwin/arm64")
	}
	exeDir := t.TempDir()
	seedMacOSKitForTest(t, exeDir)
	h := newTestHarness(t, func(d *Deps) {
		d.Exe = filepath.Join(exeDir, "workbench")
	})

	media := filepath.Join(h.svc.profile, "state", "disk.ipsw")
	if err := os.MkdirAll(filepath.Dir(media), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(media, []byte("cached-media"), 0600); err != nil {
		t.Fatal(err)
	}
	expectedPlan := hostimage.Plan{
		Host:    hostimage.Identity{System: "macos", Version: "26.4", Build: "25E001", Arch: "arm64"},
		Version: "26.4",
		Build:   "25E001",
		Format:  "ipsw",
		Path:    media,
		Digest:  "sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
		Bytes:   1024,
	}
	installID := uuid.New()
	if err := guestos.SaveInstallation(h.svc.profile, guestos.Installation{
		Version: 1,
		System:  guestos.MacOS,
		ID:      installID,
		Source:  expectedPlan,
	}); err != nil {
		t.Fatal(err)
	}
	// Fresh install (before disk exists) reserves 32 GiB; once disk starts, reserve drops to 0.
	w := h.req(http.MethodGet, "/api/environment/guest-systems/clone", h.svc.origin, "", true, true)
	if w.Code != http.StatusOK {
		t.Fatalf("GET /api/environment/guest-systems/clone = %d: %s", w.Code, w.Body.String())
	}
	var resp HostCloneResponse
	if err := json.Unmarshal(w.Body.Bytes(), &resp); err != nil {
		t.Fatal(err)
	}
	if resp.Key != expectedPlan.Key() || resp.Plan.Path != media {
		t.Fatalf("clone preview did not reuse pending plan: %+v", resp)
	}
	if resp.MinimumFreeGiB != 32 || resp.InstallationStarted {
		t.Fatalf("expected unstarted min=32 GiB and started=false, got min=%d started=%v", resp.MinimumFreeGiB, resp.InstallationStarted)
	}
}

func TestPendingLinuxCloneRetryReturnsToInstallerAdmission(t *testing.T) {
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

	wClone := h.req(http.MethodGet, "/api/environment/guest-systems/clone", h.svc.origin, "", true, true)
	if wClone.Code == http.StatusOK {
		t.Fatalf("expected host-clone preview to reject pending linux-image install, got 200: %s", wClone.Body.String())
	}

	view, err := h.svc.guestInstallView()
	if err != nil {
		t.Fatal(err)
	}
	if view.Pending == nil || view.Pending.SourceKind != guestos.LinuxImageSource {
		t.Fatalf("pending linux-image install lost: %+v", view.Pending)
	}
	if !view.Reselect {
		t.Fatal("expected unstarted linux-image install to allow reselect")
	}

	wStart := h.req(http.MethodPost, "/api/start", h.svc.origin, `{"guest_system":"debian"}`, true, true)
	if wStart.Code != http.StatusConflict {
		t.Fatalf("starting debian over bound ubuntu = %d, want 409: %s", wStart.Code, wStart.Body.String())
	}
}
