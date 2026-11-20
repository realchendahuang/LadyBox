package env

import (
	"encoding/json"
	"net/http"
	"os"
	"path/filepath"
	"testing"

	"github.com/sylvinus/agent-vm/internal/cage"
	"github.com/sylvinus/agent-vm/internal/guestos"
	"github.com/sylvinus/agent-vm/internal/guestprofile"
)

func TestCreationPreferencesSurviveRetry(t *testing.T) {
	h := newTestHarness(t)
	opts := guestprofile.Options{
		Hostname: "lady-dev",
		Username: "alice",
	}
	if err := h.svc.prepareGuestProfile(&opts, guestos.Debian13); err != nil {
		t.Fatalf("initial prepareGuestProfile: %v", err)
	}
	loaded, err := guestprofile.Load(h.svc.profile)
	if err != nil || loaded == nil {
		t.Fatalf("guestprofile.Load err=%v profile=%v", err, loaded)
	}
	if loaded.Options.Hostname != "lady-dev" || loaded.Options.Username != "alice" {
		t.Fatalf("unexpected saved profile options: %+v", loaded.Options)
	}
	if err := h.svc.prepareGuestProfile(&opts, guestos.Debian13); err != nil {
		t.Fatalf("identical retry failed: %v", err)
	}
	changed := guestprofile.Options{Hostname: "other-host", Username: "alice"}
	if err := h.svc.prepareGuestProfile(&changed, guestos.Debian13); err == nil {
		t.Fatal("expected error when retrying with modified creation options")
	}
}

func TestGuestProfilePreviewRequiresTrustedWindow(t *testing.T) {
	h := newTestHarness(t)
	for _, tc := range []struct {
		method string
		path   string
		body   string
	}{
		{http.MethodGet, "/api/environment/guest-profile", ""},
		{http.MethodPost, "/api/environment/guest-profile/preview", `{"hostname":"custom"}`},
	} {
		w := h.req(tc.method, tc.path, h.svc.origin, tc.body, true, false)
		if w.Code != http.StatusForbidden {
			t.Fatalf("%s %s without trusted view = %d, want 403", tc.method, tc.path, w.Code)
		}
	}

	wGet := h.req(http.MethodGet, "/api/environment/guest-profile", h.svc.origin, "", true, true)
	if wGet.Code != http.StatusOK {
		t.Fatalf("GET /api/environment/guest-profile = %d: %s", wGet.Code, wGet.Body.String())
	}
	var resp GuestProfileResponse
	if err := json.Unmarshal(wGet.Body.Bytes(), &resp); err != nil {
		t.Fatal(err)
	}
	if !resp.Editable {
		t.Fatal("expected Editable true for fresh environment without guest profile")
	}

	wPreview := h.req(http.MethodPost, "/api/environment/guest-profile/preview", h.svc.origin, `{"hostname":"preview-box","username":"alice"}`, true, true)
	if wPreview.Code != http.StatusOK {
		t.Fatalf("POST /api/environment/guest-profile/preview = %d: %s", wPreview.Code, wPreview.Body.String())
	}
	var preview guestprofile.Options
	if err := json.Unmarshal(wPreview.Body.Bytes(), &preview); err != nil {
		t.Fatal(err)
	}
	if preview.Hostname != "preview-box" || preview.Username != "alice" {
		t.Fatalf("unexpected preview options: %+v", preview)
	}
}

func TestLegacyContainerRetainsItsGuestAccounts(t *testing.T) {
	h := newTestHarness(t)
	instance := cage.InstanceName(h.svc.profile, h.svc.EnvironmentDir())
	vmDir := filepath.Join(h.svc.profile, "state", "lima", instance)
	if err := os.MkdirAll(vmDir, 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(vmDir, "lima.yaml"), []byte("{}"), 0600); err != nil {
		t.Fatal(err)
	}

	if err := h.svc.prepareGuestProfile(nil, guestos.Debian13); err != nil {
		t.Fatalf("prepareGuestProfile nil on legacy env: %v", err)
	}
	if loaded, err := guestprofile.Load(h.svc.profile); err != nil || loaded != nil {
		t.Fatalf("legacy env should not synthesize guestprofile: loaded=%v err=%v", loaded, err)
	}
	opts := guestprofile.Options{Hostname: "overwrite"}
	if err := h.svc.prepareGuestProfile(&opts, guestos.Debian13); err == nil {
		t.Fatal("expected existing legacy env to reject custom creation profile")
	}
}

func TestReselectValidatesSavedGraphicsWhenPreferencesOmitted(t *testing.T) {
	h := newTestHarness(t)
	if _, err := guestprofile.CreateForPlatform(h.svc.profile, guestprofile.Options{
		Hostname:        "linux-gfx",
		GraphicsBackend: "vulkan",
	}, "linux"); err != nil {
		t.Fatal(err)
	}
	if err := h.svc.prepareGuestProfile(nil, guestos.MacOS); err == nil {
		t.Fatal("expected saved Linux-only graphics option to fail validation against macOS guest")
	}
	if err := h.svc.prepareGuestProfile(nil, guestos.Debian13); err != nil {
		t.Fatalf("expected saved Linux graphics option to succeed for Debian: %v", err)
	}
}
