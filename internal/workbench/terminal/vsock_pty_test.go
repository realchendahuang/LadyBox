package terminal

import (
	"bufio"
	"context"
	"fmt"
	"net"
	"net/http"
	"os"
	"os/exec"
	"os/user"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/sylvinus/agent-vm/internal/guestd"
	"github.com/sylvinus/agent-vm/internal/vzengine"
	"github.com/sylvinus/agent-vm/internal/workbench/core"
)

type vsockTestGuest struct {
	core.GuestExecutor
	instDir    string
	sshTarget  string
	sshInvoked atomic.Int32
	sshHook    func(ctx context.Context, args ...string) *exec.Cmd
}

func (g *vsockTestGuest) InstanceDir() string { return g.instDir }
func (g *vsockTestGuest) SSHTarget() string   { return g.sshTarget }
func (g *vsockTestGuest) Guest(context.Context, string) ([]byte, error) {
	return nil, nil
}
func (g *vsockTestGuest) SSHCommand(ctx context.Context, args ...string) *exec.Cmd {
	g.sshInvoked.Add(1)
	if g.sshHook != nil {
		return g.sshHook(ctx, args...)
	}
	return exec.CommandContext(ctx, "/bin/sh", "-c", "printf 'ssh-fallback-ok\\n'; exit 0")
}

type bufferedHijackConn struct {
	net.Conn
	r *bufio.Reader
}

func (c *bufferedHijackConn) Read(p []byte) (int, error) { return c.r.Read(p) }

func startMockHASockPTYServer(t *testing.T, reject bool) (string, *atomic.Int32) {
	t.Helper()
	dir, err := os.MkdirTemp("/tmp", "lb-tpty-*")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(dir) })

	haSock := filepath.Join(dir, vzengine.HostAgentSock)
	ln, err := net.Listen("unix", haSock)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = ln.Close() })

	var ptyConnections atomic.Int32
	var wg sync.WaitGroup
	ctx, cancel := context.WithCancel(context.Background())

	srv := &http.Server{
		Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.URL.Path != "/v1/vsock/connect" || r.URL.Query().Get("port") != fmt.Sprintf("%d", vzengine.VsockPortPTY) {
				http.Error(w, "invalid port", http.StatusBadRequest)
				return
			}
			if reject {
				http.Error(w, "vsock dial failed: connection refused", http.StatusBadGateway)
				return
			}
			hj, ok := w.(http.Hijacker)
			if !ok {
				http.Error(w, "no hijack", http.StatusInternalServerError)
				return
			}
			rawConn, bufRW, err := hj.Hijack()
			if err != nil {
				return
			}
			_, _ = bufRW.WriteString("HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: ladybox-vsock\r\n\r\n")
			if err := bufRW.Flush(); err != nil {
				_ = rawConn.Close()
				return
			}
			ptyConnections.Add(1)
			conn := &bufferedHijackConn{Conn: rawConn, r: bufRW.Reader}
			wg.Add(1)
			go func() {
				defer wg.Done()
				_ = guestd.ServePTYConn(ctx, conn)
			}()
		}),
	}
	go func() { _ = srv.Serve(ln) }()
	t.Cleanup(func() {
		cancel()
		_ = srv.Close()
		wg.Wait()
	})
	return dir, &ptyConnections
}

func TestStartGuestTerminalPTYUsesNativeVsockWithoutSSH(t *testing.T) {
	instDir, ptyConns := startMockHASockPTYServer(t, false)
	curUser, err := user.Current()
	if err != nil || strings.TrimSpace(curUser.Username) == "" {
		t.Fatalf("resolve current user: %v", err)
	}
	if err := vzengine.SaveInstanceConfig(instDir, &vzengine.InstanceConfig{
		Name:     "test-inst",
		WorkUser: curUser.Username,
	}); err != nil {
		t.Fatalf("SaveInstanceConfig failed: %v", err)
	}
	guest := &vsockTestGuest{
		instDir:   instDir,
		sshTarget: "127.0.0.1",
	}
	h := newTerminalHarness(t)
	h.service.deps.Guest = guest

	// Interactive script echoes input and prints stty size after receiving resize + line.
	script := `stty -echo; read -r line; printf 'ECHO:%s SIZE:%s\n' "$line" "$(stty size)"; exit 0`
	ptyFile, cmd, err := h.service.startGuestTerminalPTY(script, 100, 30)
	if err != nil {
		t.Fatalf("startGuestTerminalPTY failed: %v", err)
	}
	if cmd != nil {
		t.Fatalf("expected nil *exec.Cmd for native AF_VSOCK PTY, got %v", cmd)
	}
	if guest.sshInvoked.Load() != 0 {
		t.Fatalf("expected zero SSH invocations when native vsock PTY succeeds, got %d", guest.sshInvoked.Load())
	}
	if ptyConns.Load() != 1 {
		t.Fatalf("expected 1 vsock PTY connection on port 9003, got %d", ptyConns.Load())
	}

	sess, err := h.service.startSessionWithPTY(nil, "/tmp", "shell", core.ClaudeSelection{}, nil, func() (core.TerminalPTY, error) {
		return ptyFile, nil
	})
	if err != nil {
		t.Fatalf("startSessionWithPTY failed: %v", err)
	}

	if err := ptyFile.Resize(132, 42); err != nil {
		t.Fatalf("native vsock PTY Resize failed: %v", err)
	}
	// Give the server a brief moment to apply TIOCSWINSZ before triggering stty size.
	time.Sleep(40 * time.Millisecond)
	if err := sess.EnqueueInput(context.Background(), "native-vsock-ping\n"); err != nil {
		t.Fatalf("EnqueueInput failed: %v", err)
	}

	select {
	case <-sess.Done():
	case <-time.After(5 * time.Second):
		t.Fatalf("vsock terminal session timed out; history=%q", string(sess.History()))
	}

	hist := string(sess.History())
	if !strings.Contains(hist, "ECHO:native-vsock-ping") {
		t.Fatalf("expected echoed input in history, got %q", hist)
	}
	if !strings.Contains(hist, "SIZE:42 132") {
		t.Fatalf("expected native Resize(132, 42) reflected by stty size (rows cols = 42 132), got %q", hist)
	}
}

func TestStartGuestTerminalPTYFailClosesToSSHWhenUserUnresolved(t *testing.T) {
	// Live ha.sock serving port 9003, but neither vz.json/ssh.config nor user@host
	// identifies a guest user: must refuse empty-user root fallback and use SSH.
	instDir, ptyConns := startMockHASockPTYServer(t, false)
	guest := &vsockTestGuest{
		instDir:   instDir,
		sshTarget: "127.0.0.1",
	}
	h := newTerminalHarness(t)
	h.service.deps.Guest = guest

	ptyFile, cmd, err := h.service.startGuestTerminalPTY("ignored", 100, 30)
	if err != nil {
		t.Fatalf("expected SSH fallback when guest user is unresolved, got err: %v", err)
	}
	defer ptyFile.Close()
	if ptyConns.Load() != 0 {
		t.Fatalf("must never dial ws-sessiond PTY with empty user (got %d connections)", ptyConns.Load())
	}
	if cmd == nil || guest.sshInvoked.Load() != 1 {
		t.Fatalf("expected SSH fallback invocation (cmd=%v, count=%d)", cmd, guest.sshInvoked.Load())
	}
	buf := make([]byte, 256)
	n, _ := ptyFile.Read(buf)
	_ = ptyFile.Wait()
	if !strings.Contains(string(buf[:n]), "ssh-fallback-ok") {
		t.Fatalf("unexpected fallback output: %q", string(buf[:n]))
	}
}

type dialerTestGuest struct {
	vsockTestGuest
	gotReq guestd.PTYStartRequest
	called atomic.Int32
}

func (g *dialerTestGuest) DialVsockPTY(ctx context.Context, req guestd.PTYStartRequest) (*guestd.PTYConn, error) {
	g.called.Add(1)
	g.gotReq = req
	c, s := net.Pipe()
	go func() {
		_ = guestd.ServePTYConn(context.Background(), s)
	}()
	return guestd.DialVsockPTY(ctx, c, req)
}

func TestVsockPTYDialerResolvesUserFromInstanceDir(t *testing.T) {
	instDir := t.TempDir()
	curUser, err := user.Current()
	if err != nil || strings.TrimSpace(curUser.Username) == "" {
		t.Fatalf("resolve current user: %v", err)
	}
	if err := vzengine.SaveInstanceConfig(instDir, &vzengine.InstanceConfig{
		Name:     "test-dialer",
		WorkUser: curUser.Username,
	}); err != nil {
		t.Fatalf("SaveInstanceConfig failed: %v", err)
	}
	guest := &dialerTestGuest{
		vsockTestGuest: vsockTestGuest{
			instDir:   instDir,
			sshTarget: "127.0.0.1",
		},
	}
	h := newTerminalHarness(t)
	h.service.deps.Guest = guest

	ptyFile, cmd, err := h.service.startGuestTerminalPTY("printf 'dialer-ok\\n'; exit 0", 100, 30)
	if err != nil {
		t.Fatalf("startGuestTerminalPTY via vsockPTYDialer failed: %v", err)
	}
	defer ptyFile.Close()
	if cmd != nil || guest.sshInvoked.Load() != 0 {
		t.Fatalf("expected native vsockPTYDialer without SSH")
	}
	if guest.called.Load() != 1 {
		t.Fatalf("expected 1 DialVsockPTY call, got %d", guest.called.Load())
	}
	if guest.gotReq.User != curUser.Username {
		t.Fatalf("DialVsockPTY received User=%q, want %q from vz.json", guest.gotReq.User, curUser.Username)
	}
	_ = ptyFile.Wait()
}

func TestStartGuestTerminalPTYFallsBackToSSHWhenVsockUnavailable(t *testing.T) {
	t.Run("missing_ha_sock", func(t *testing.T) {
		guest := &vsockTestGuest{
			instDir:   t.TempDir(), // no ha.sock
			sshTarget: "dev@127.0.0.1",
		}
		h := newTerminalHarness(t)
		h.service.deps.Guest = guest

		ptyFile, cmd, err := h.service.startGuestTerminalPTY("ignored", 100, 30)
		if err != nil {
			t.Fatalf("expected SSH fallback success, got err: %v", err)
		}
		defer ptyFile.Close()
		if cmd == nil || guest.sshInvoked.Load() != 1 {
			t.Fatalf("expected SSH fallback invocation (cmd=%v, count=%d)", cmd, guest.sshInvoked.Load())
		}
		buf := make([]byte, 256)
		n, _ := ptyFile.Read(buf)
		_ = ptyFile.Wait()
		if !strings.Contains(string(buf[:n]), "ssh-fallback-ok") {
			t.Fatalf("unexpected fallback output: %q", string(buf[:n]))
		}
	})

	t.Run("legacy_ws_sessiond_without_port_9003", func(t *testing.T) {
		instDir, _ := startMockHASockPTYServer(t, true /* reject 9003 with 502 */)
		guest := &vsockTestGuest{
			instDir:   instDir,
			sshTarget: "dev@127.0.0.1",
		}
		h := newTerminalHarness(t)
		h.service.deps.Guest = guest

		ptyFile, cmd, err := h.service.startGuestTerminalPTY("ignored", 100, 30)
		if err != nil {
			t.Fatalf("expected SSH fallback when port 9003 rejected, got err: %v", err)
		}
		defer ptyFile.Close()
		if cmd == nil || guest.sshInvoked.Load() != 1 {
			t.Fatalf("expected SSH fallback invocation after 9003 refusal (cmd=%v, count=%d)", cmd, guest.sshInvoked.Load())
		}
		buf := make([]byte, 256)
		n, _ := ptyFile.Read(buf)
		_ = ptyFile.Wait()
		if !strings.Contains(string(buf[:n]), "ssh-fallback-ok") {
			t.Fatalf("unexpected fallback output: %q", string(buf[:n]))
		}
	})
}
