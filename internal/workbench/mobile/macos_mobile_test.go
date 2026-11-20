package mobile

import (
	"context"
	"net/http"
	"path/filepath"
	"strings"
	"testing"

	"github.com/sylvinus/agent-vm/internal/guestos"
	"github.com/sylvinus/agent-vm/internal/workbench/core"
)

func TestMacOSPhoneRequiresCurrentRoomAndAccountUnlock(t *testing.T) {
	s := testServer(t)
	s.runtime.mu.Lock()
	s.runtime.macProfile = &guestos.MacOSProfile{Instance: "mac", User: "cage"}
	s.runtime.mu.Unlock()

	workspace := t.TempDir()
	if err := core.WritePrivate(filepath.Join(s.profile, "environment.json"), map[string]string{"directory": workspace}); err != nil {
		t.Fatal(err)
	}
	room, cancel := context.WithCancel(context.Background())
	t.Cleanup(cancel)
	s.svc.phones.record = &phoneRecord{}
	s.svc.phones.roomCtx, s.svc.phones.roomProof = room, "current-private-room"
	path := "/api/mobile/cli/projects"
	for _, proof := range []string{"", "expired-private-room"} {
		if response := windowsPhoneRequest(t, s, http.MethodGet, path, "", proof); response.Code != http.StatusForbidden {
			t.Fatalf("untrusted phone admitted: %d", response.Code)
		}
	}
	response := windowsPhoneRequest(t, s, http.MethodGet, path, "", s.svc.phones.roomProof)
	if response.Code != http.StatusOK || !strings.Contains(response.Body.String(), `"shared_sessions":true`) {
		t.Fatalf("Mac phone could not read shared projects: %d %s", response.Code, response.Body.String())
	}
	if response := windowsPhoneRequest(t, s, http.MethodGet, "/api/settings", "", s.svc.phones.roomProof); response.Code != http.StatusForbidden {
		t.Fatal("phone proof allowed desktop administration")
	}
	cancel()
	if response := windowsPhoneRequest(t, s, http.MethodGet, path, "", s.svc.phones.roomProof); response.Code != http.StatusForbidden {
		t.Fatal("revoked phone retained access")
	}
}

func TestMacOSPhoneMediaUsesBoundGuestProject(t *testing.T) {
	s := testServer(t)
	s.runtime.mu.Lock()
	s.runtime.macProfile = &guestos.MacOSProfile{Instance: "mac", User: "cage"}
	s.runtime.mu.Unlock()
	workspace := t.TempDir()
	guest := s.svc.cliWorkspace(workspace)
	name, err := mediaFileName(guest, guest, guest+"/images/example.png")
	if err != nil || name != filepath.Join("images", "example.png") {
		t.Fatalf("guest media did not resolve within host project: %q %v", name, err)
	}
	if _, err := mediaFileName(guest, guest, guest+"/../outside.png"); err == nil {
		t.Fatal("guest media escaped its bound project")
	}
}

func TestMacOSPhoneBrowserPreservesPublicNetworkDenial(t *testing.T) {
	s := testServer(t)
	s.runtime.mu.Lock()
	s.runtime.macProfile = &guestos.MacOSProfile{Instance: "mac", User: "cage"}
	s.runtime.mu.Unlock()
	s.svc.phones.browser.nativeBrowser = fakeNativeBrowserForbidden{}
	_, status, err := s.svc.phoneSurfaceGuest(context.Background(), phoneBrowser, "", "frame", core.PhoneSurfaceInput{ID: "550e8400-e29b-41d4-a716-446655440000"})
	if err != nil || status != http.StatusForbidden {
		t.Fatalf("native public-network denial changed: %d %v", status, err)
	}
	if !core.MacOSWorkbenchRoute("/api/mobile/browser/550e8400-e29b-41d4-a716-446655440000/frame") {
		t.Fatal("native phone browser route remains unavailable")
	}
}
