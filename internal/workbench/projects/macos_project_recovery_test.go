package projects

import (
	"encoding/json"
	"net/http"
	"strings"
	"sync/atomic"
	"testing"

	"golang.org/x/crypto/ssh"
)

func TestMacOSProjectWaitsForLoginAndRestoresAutomatically(t *testing.T) {
	var loggedIn atomic.Bool
	guest := newMacWorkspaceGuest(t, func(channel ssh.Channel, command string) (uint32, bool) {
		if strings.Contains(command, "/dev/console") && !loggedIn.Load() {
			return 73, true
		}
		return 0, false
	})
	guest.approved.Store(true)
	h := guest.h
	h.service.RestoreProjectShares()
	errs := h.service.ProjectErrors()
	if len(errs) != 1 || errs[0].Recovery != "guest-login" || h.service.ProjectShareCount() != 0 {
		t.Fatalf("missing actionable login state: %+v", errs)
	}
	data, _ := json.Marshal(map[string]any{"workspace": guest.hostPath, "add": false})
	recorder := h.request(http.MethodPost, "/api/projects/open", h.origin, string(data), true)
	if recorder.Code != http.StatusBadRequest || recorder.Header().Get("X-Cage-Recovery") != "guest-login" {
		t.Fatalf("project open lost its recovery action: %d %s", recorder.Code, recorder.Body.String())
	}
	h.service.retryMacOSProjectShares(t.Context())
	if h.service.ProjectShareCount() != 0 {
		t.Fatal("mount started before guest GUI login")
	}
	loggedIn.Store(true)
	h.service.retryMacOSProjectShares(t.Context())
	defer h.service.CloseProjectShares()
	if len(h.service.ProjectErrors()) != 0 || h.service.projectShares[guest.hostPath] == nil {
		t.Fatalf("login did not restore the saved project: %+v", h.service.ProjectErrors())
	}
}

func TestMacOSProjectPrepareReportsSpecificRecovery(t *testing.T) {
	for _, sample := range []struct {
		exit     uint32
		recovery string
	}{
		{73, "guest-login"}, {74, "environment-update"}, {76, "environment-restart"},
		{77, "project-directory"}, {78, "project-directory"}, {79, "environment-update"}, {255, "project-retry"},
	} {
		t.Run(sample.recovery, func(t *testing.T) {
			guest := newMacWorkspaceGuest(t, func(channel ssh.Channel, command string) (uint32, bool) {
				if strings.Contains(command, "/dev/console") {
					return sample.exit, true
				}
				return 0, false
			})
			guest.h.service.RestoreProjectShares()
			errs := guest.h.service.ProjectErrors()
			if len(errs) != 1 || errs[0].Recovery != sample.recovery {
				t.Fatalf("exit %d: %+v", sample.exit, errs)
			}
		})
	}
}

func TestMacOSFailedUnsavedProjectDoesNotBecomeBackgroundGrant(t *testing.T) {
	guest := newMacWorkspaceGuest(t, func(channel ssh.Channel, command string) (uint32, bool) {
		if strings.Contains(command, "/dev/console") {
			return 73, true
		}
		return 0, false
	})
	if _, err := guest.h.service.ConnectProject(t.TempDir(), true); err == nil {
		t.Fatal("expected the guest login precondition")
	}
	if len(guest.h.service.ProjectErrors()) != 0 || guest.h.service.ProjectShareCount() != 0 {
		t.Fatal("an uncompleted new project was scheduled for background sharing")
	}
}
