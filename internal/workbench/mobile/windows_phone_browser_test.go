package mobile

import (
	"context"
	"net/http"
	"testing"

	"github.com/sylvinus/agent-vm/internal/guestos"
	"github.com/sylvinus/agent-vm/internal/workbench/core"
)

func TestWindowsPhoneBrowserPrivateRelayPreservesPublicPolicyDenial(t *testing.T) {
	s := testServer(t)
	s.runtime.mu.Lock()
	s.runtime.winProfile = &guestos.WindowsProfile{}
	s.runtime.mu.Unlock()
	s.svc.phones.browser.nativeBrowser = fakeNativeBrowserForbidden{}
	_, status, err := s.svc.phoneSurfaceGuest(context.Background(), phoneBrowser, "unused-private-token", "frame", core.PhoneSurfaceInput{ID: "550e8400-e29b-41d4-a716-446655440000"})
	if err != nil || status != http.StatusForbidden {
		t.Fatalf("phone public-only status lost: %d %v", status, err)
	}
	if !core.WindowsWorkbenchRoute("/api/mobile/browser/550e8400-e29b-41d4-a716-446655440000/frame") {
		t.Fatal("Windows phone route contract is invalid")
	}
}
