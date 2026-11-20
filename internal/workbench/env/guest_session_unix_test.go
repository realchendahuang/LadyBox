//go:build !windows

package env

import (
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"sync/atomic"
	"syscall"
	"testing"
	"time"

	"golang.org/x/sync/errgroup"

	"github.com/sylvinus/agent-vm/internal/guestprofile"
	"github.com/sylvinus/agent-vm/internal/workbench/core"
)

func localGuestSession(t *testing.T) (run func(context.Context, string) (core.GuestSessionReply, bool, error), session *guestSession, starts *atomic.Int32) {
	t.Helper()
	for _, name := range []string{"python3", "bash"} {
		if _, err := exec.LookPath(name); err != nil {
			t.Skip(name + " is unavailable")
		}
	}
	scriptPy := loadTestAssets(t).GuestSessionPy
	lifetime, cancel := context.WithCancel(context.Background())
	session, starts = &guestSession{}, &atomic.Int32{}
	t.Cleanup(func() { session.close(); cancel() })
	command := func(ctx context.Context) *exec.Cmd {
		starts.Add(1)
		return exec.CommandContext(ctx, "python3", "-I", "-u", "-c", scriptPy)
	}
	return func(ctx context.Context, script string) (core.GuestSessionReply, bool, error) {
		return session.run(ctx, lifetime, command, script)
	}, session, starts
}

func TestGuestSessionRunsScriptsOverOneConnection(t *testing.T) {
	run, _, starts := localGuestSession(t)
	ctx := context.Background()
	reply, sent, err := run(ctx, "printf 'out %s' \"$0\"; printf problem >&2; exit 7")
	if err != nil || !sent || reply.Code != 7 || string(reply.Stdout) != "out /bin/bash" || string(reply.Stderr) != "problem" {
		t.Fatalf("reply %+v sent=%v err=%v", reply, sent, err)
	}
	if reply, _, err = run(ctx, "cd /tmp; export LEFT=1"); err != nil || reply.Code != 0 {
		t.Fatal(reply, err)
	}
	if reply, _, err = run(ctx, "printf '%s' \"${LEFT:-unset}\"; test \"$PWD\" != /tmp"); err != nil || reply.Code != 0 || string(reply.Stdout) != "unset" {
		t.Fatalf("state leaked between scripts: %+v %v", reply, err)
	}
	if reply, _, err = run(ctx, "cat; printf done"); err != nil || string(reply.Stdout) != "done" {
		t.Fatalf("stdin was not empty: %+v %v", reply, err)
	}
	if reply, _, err = run(ctx, "printf '多字节 ✓\\n\\0binary'"); err != nil || string(reply.Stdout) != "多字节 ✓\n\x00binary" {
		t.Fatalf("output changed in transit: %q %v", reply.Stdout, err)
	}
	if starts.Load() != 1 {
		t.Fatalf("%d connections were opened for consecutive scripts", starts.Load())
	}
}

func TestGuestSharedPreservesPathWithProfileTemplateText(t *testing.T) {
	h := newTestHarness(t)
	if _, err := guestprofile.Create(h.svc.profile, guestprofile.Options{Username: "alex", AudioName: "speakers"}); err != nil {
		t.Fatal(err)
	}
	scriptPy := loadTestAssets(t).GuestSessionPy
	ctx := t.Context()
	_, sent, err := h.svc.controlSession.run(ctx, ctx, func(ctx context.Context) *exec.Cmd {
		return exec.CommandContext(ctx, "python3", "-I", "-u", "-c", scriptPy)
	}, "true")
	if err != nil || !sent {
		t.Fatalf("opening control connection: sent=%v, err=%v", sent, err)
	}
	const path = "/home/devuser/projects/ws_output"
	reply, sent, err := h.svc.GuestShared(ctx, "printf %s '"+path+"'")
	if err != nil || !sent || reply.Code != 0 || string(reply.Stdout) != path {
		t.Fatalf("path returned by guest: %q, sent=%v, err=%v", reply.Stdout, sent, err)
	}
}

func TestGuestSessionSlowScriptDoesNotDelayOthers(t *testing.T) {
	run, _, starts := localGuestSession(t)
	slow := make(chan error, 1)
	go func() {
		reply, _, err := run(context.Background(), "sleep 1; printf slow")
		if err == nil && string(reply.Stdout) != "slow" {
			err = errors.New("slow script lost its output")
		}
		slow <- err
	}()
	time.Sleep(100 * time.Millisecond)
	started := time.Now()
	var g errgroup.Group
	for i := range 8 {
		i := i
		g.Go(func() error {
			reply, _, err := run(context.Background(), "printf "+strconv.Itoa(i))
			if err != nil || string(reply.Stdout) != strconv.Itoa(i) {
				return fmt.Errorf("script %d: %+v %v", i, reply, err)
			}
			return nil
		})
	}
	if err := g.Wait(); err != nil {
		t.Fatal(err)
	}
	if time.Since(started) > 700*time.Millisecond {
		t.Fatal("quick scripts waited for the slow one")
	}
	if err := <-slow; err != nil {
		t.Fatal(err)
	}
	if starts.Load() != 1 {
		t.Fatal("concurrent scripts opened more connections")
	}
}

func TestGuestSessionCancellationStopsTheScript(t *testing.T) {
	run, _, _ := localGuestSession(t)
	file := filepath.Join(t.TempDir(), "pid")
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan error, 1)
	go func() {
		_, _, err := run(ctx, "sleep 60 & echo $! > "+file+"; wait")
		done <- err
	}()
	var pid int
	for deadline := time.Now().Add(3 * time.Second); time.Now().Before(deadline); time.Sleep(10 * time.Millisecond) {
		if data, err := os.ReadFile(file); err == nil && len(data) > 1 {
			pid, _ = strconv.Atoi(strings.TrimSpace(string(data)))
			break
		}
	}
	if pid == 0 {
		t.Fatal("script did not start")
	}
	cancel()
	if err := <-done; !errors.Is(err, context.Canceled) {
		t.Fatal(err)
	}
	for deadline := time.Now().Add(3 * time.Second); time.Now().Before(deadline); time.Sleep(10 * time.Millisecond) {
		if syscall.Kill(pid, 0) != nil {
			break
		}
	}
	if syscall.Kill(pid, 0) == nil {
		_ = syscall.Kill(pid, syscall.SIGKILL)
		t.Fatal("a cancelled script kept its background process")
	}
	if reply, _, err := run(context.Background(), "printf ok"); err != nil || string(reply.Stdout) != "ok" {
		t.Fatal(reply, err)
	}
}

func TestGuestSessionBoundsOutput(t *testing.T) {
	run, _, _ := localGuestSession(t)
	started := time.Now()
	reply, _, err := run(context.Background(), "yes | head -c 100000000; yes x >&2 | true; head -c 100000 /dev/zero >&2")
	if err != nil || len(reply.Stdout) <= 64<<10 || len(reply.Stdout) > 64<<10+256 || len(reply.Stderr) > 4096 || reply.Code == 0 {
		t.Fatalf("Stdout=%d Stderr=%d Code=%d err=%v", len(reply.Stdout), len(reply.Stderr), reply.Code, err)
	}
	if time.Since(started) > 5*time.Second {
		t.Fatal("an oversized answer was not stopped")
	}
}

func TestGuestSessionFallsBackOnlyBeforeTheScriptIsSent(t *testing.T) {
	session, starts := &guestSession{}, 0
	missing := func(ctx context.Context) *exec.Cmd {
		starts++
		return exec.CommandContext(ctx, filepath.Join(t.TempDir(), "missing"))
	}
	for range 3 {
		if _, sent, err := session.run(context.Background(), context.Background(), missing, "true"); sent || err == nil {
			t.Fatal("an unavailable session claimed to run the script")
		}
	}
	if starts != 1 {
		t.Fatalf("an unavailable session was started %d times", starts)
	}

	run, session, opened := localGuestSession(t)
	done := make(chan error, 1)
	go func() {
		_, sent, err := run(context.Background(), "sleep 30")
		if !sent {
			err = errors.New("a script cut off by the connection was reported as unsent")
		}
		done <- err
	}()
	time.Sleep(200 * time.Millisecond)
	session.close()
	if err := <-done; !errors.Is(err, errGuestSessionEnded) {
		t.Fatal(err)
	}
	if reply, sent, err := run(context.Background(), "printf again"); err != nil || !sent || string(reply.Stdout) != "again" || opened.Load() != 2 {
		t.Fatalf("a closed session did not reopen: %+v %v %v %d", reply, sent, err, opened.Load())
	}
}

func TestGuestSessionToleratesLoginShellOutputAndRejectsOtherServers(t *testing.T) {
	if _, err := exec.LookPath("python3"); err != nil {
		t.Skip("python3 is unavailable")
	}
	scriptPy := loadTestAssets(t).GuestSessionPy
	noisy := func(ctx context.Context) *exec.Cmd {
		return exec.CommandContext(ctx, "bash", "-c", "echo 'Welcome to the guest'; exec python3 -I -u -c \"$0\"", scriptPy)
	}
	session := &guestSession{}
	defer session.close()
	if reply, sent, err := session.run(context.Background(), context.Background(), noisy, "printf ok"); err != nil || !sent || string(reply.Stdout) != "ok" {
		t.Fatalf("%+v %v %v", reply, sent, err)
	}
	other := &guestSession{}
	defer other.close()
	silent := func(ctx context.Context) *exec.Cmd {
		return exec.CommandContext(ctx, "bash", "-c", "echo not-a-session; sleep 30")
	}
	started := time.Now()
	if _, sent, err := other.run(context.Background(), context.Background(), silent, "true"); sent || err == nil {
		t.Fatal("an unknown server was used")
	}
	if time.Since(started) > guestSessionStartup+2*time.Second {
		t.Fatal("startup was not bounded")
	}
}
