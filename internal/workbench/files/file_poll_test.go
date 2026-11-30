package files

import (
	"bytes"
	"context"
	"log/slog"
	"net/http"
	"os/exec"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/sylvinus/agent-vm/internal/workbench/core"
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

type sharedNoSocketGuest struct {
	fakeGuestExecutor
	probes atomic.Int32
}

func (g *sharedNoSocketGuest) GuestShared(context.Context, string) (core.GuestSessionReply, bool, error) {
	g.probes.Add(1)
	return core.GuestSessionReply{
		Code:   7,
		Stdout: []byte("CAGE_FILE_NO_SOCKET\n"),
	}, true, nil
}

func TestRunDesktopPollLoopSilentlyPausesWhenSocketAbsentUntilVMRestart(t *testing.T) {
	rt := newFakeRuntime(t)
	rt.SetReady(true)
	guest := &sharedNoSocketGuest{}
	var logBuf bytes.Buffer
	logger := slog.New(slog.NewTextHandler(&logBuf, &slog.HandlerOptions{Level: slog.LevelInfo}))
	svc := New(Deps{Runtime: rt, Guest: guest, Logger: logger})
	svc.pollInterval = 15 * time.Millisecond

	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan error, 1)
	go func() {
		done <- svc.RunDesktopPollLoop(ctx)
	}()

	time.Sleep(110 * time.Millisecond)
	if got := guest.probes.Load(); got != 1 {
		cancel()
		<-done
		t.Fatalf("expected exactly 1 probe while desktop socket absent, got %d", got)
	}
	if strings.Contains(logBuf.String(), "level=ERROR") || strings.Contains(logBuf.String(), "desktop file request failed") {
		cancel()
		<-done
		t.Fatalf("missing desktop socket must not log error, got: %s", logBuf.String())
	}

	// Simulate VM stop + restart -> loop should probe once again.
	rt.SetReady(false)
	time.Sleep(45 * time.Millisecond)
	rt.SetReady(true)
	time.Sleep(80 * time.Millisecond)
	cancel()
	<-done

	if got := guest.probes.Load(); got != 2 {
		t.Fatalf("expected exactly 2 probes across one VM restart cycle, got %d", got)
	}
}
