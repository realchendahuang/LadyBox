package claudedesktop

import (
	"net/http"
	"testing"

	"github.com/sylvinus/agent-vm/internal/guestos"
)

func TestMacOSClaudeRouteCannotRequestProjectPanel(t *testing.T) {
	h := newTestHarness(t)
	body := `{"action":"project-frame","project":"/Users/guest/Projects/aaaaaaaaaaaaaaaaaaaaaaaa"}`
	// A project grant must be checked by the separate approval route.
	for _, tc := range []struct {
		profile *guestos.MacOSProfile
		status  int
	}{
		{nil, http.StatusNotFound},
		{&guestos.MacOSProfile{Instance: "mac", User: "guest"}, http.StatusBadRequest},
	} {
		h.runtime.SetMacOSProfile(tc.profile)
		response := h.request(http.MethodPost, "/api/macos/claude/window", h.runtime.Origin(), body, true)
		if response.Code != tc.status {
			t.Fatalf("got %d, want %d", response.Code, tc.status)
		}
	}
}
