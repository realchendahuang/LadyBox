package files

import (
	"context"
	"net/http"
	"os/exec"
	"testing"
)

func TestDesktopFileRequestsReportTransportFailureAsUnavailable(t *testing.T) {
	rt := newFakeRuntime(t)
	rt.SetReady(true)
	guest := &fakeGuestExecutor{
		sshCmdFn: func(ctx context.Context, args ...string) *exec.Cmd {
			return exec.CommandContext(ctx, "false")
		},
	}
	svc := New(Deps{Runtime: rt, Guest: guest})
	handler := newTestRouter(rt, svc, "session-secret")
	w := doRequest(handler, rt, http.MethodGet, "/api/input/files/desktop/requests", rt.Origin(), "", true)
	if w.Code != http.StatusServiceUnavailable {
		t.Fatalf("transport failure became bad user input: %d %s", w.Code, w.Body.String())
	}
}
