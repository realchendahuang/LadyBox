package terminal

import (
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"syscall"
	"time"

	"github.com/sylvinus/agent-vm/internal/guestd"
	"github.com/sylvinus/agent-vm/internal/vzengine"
	"github.com/sylvinus/agent-vm/internal/workbench/core"
	"github.com/sylvinus/agent-vm/internal/workbench/guestconn"
)

const vsockPTYDialTimeout = 1500 * time.Millisecond

// vsockPTYDialer is an optional interface that a GuestExecutor (or test fake)
// may implement to establish native AF_VSOCK interactive PTY streams directly.
type vsockPTYDialer interface {
	DialVsockPTY(ctx context.Context, req guestd.PTYStartRequest) (*guestd.PTYConn, error)
}

// vsockTerminalPTY adapts a framed guestd.PTYConn to core.TerminalPTY with
// zero external /usr/bin/ssh subprocess overhead and native window Resize.
type vsockTerminalPTY struct {
	conn *guestd.PTYConn
}

var _ core.TerminalPTY = (*vsockTerminalPTY)(nil)

func newVsockTerminalPTY(conn *guestd.PTYConn) *vsockTerminalPTY {
	return &vsockTerminalPTY{conn: conn}
}

func (p *vsockTerminalPTY) Read(b []byte) (int, error) {
	return p.conn.Read(b)
}

func (p *vsockTerminalPTY) Write(b []byte) (int, error) {
	return p.conn.Write(b)
}

func (p *vsockTerminalPTY) Resize(cols, rows uint16) error {
	return p.conn.Resize(cols, rows)
}

func (p *vsockTerminalPTY) Kill() error {
	// Deliver SIGHUP so interactive shells and tmux clients detach cleanly,
	// then close the transport to unblock pending readers/waiters.
	_ = p.conn.Signal(int(syscall.SIGHUP))
	return p.conn.Close()
}

func (p *vsockTerminalPTY) Wait() error {
	code, err := p.conn.Wait()
	if err != nil {
		return err
	}
	if code != 0 {
		return fmt.Errorf("vsock pty exited with code %d", code)
	}
	return nil
}

func (p *vsockTerminalPTY) Close() error {
	return p.conn.Close()
}

// startGuestTerminalPTY launches script inside the guest using native AF_VSOCK
// PTY (port 9003 via ha.sock) whenever available, seamlessly falling back to
// OpenSSH + local PTY when ha.sock is unavailable or guest ws-sessiond does not
// yet serve port 9003.
func (s *Service) startGuestTerminalPTY(script string, cols, rows uint16) (core.TerminalPTY, *exec.Cmd, error) {
	if ptyConn, err := s.dialNativeVsockPTY(script, cols, rows); err == nil && ptyConn != nil {
		return newVsockTerminalPTY(ptyConn), nil, nil
	}
	if s.deps.Guest == nil {
		return nil, nil, core.ErrTerminalStart
	}
	cmd := s.deps.Guest.SSHCommand(s.lifetimeContext(), "-tt", s.deps.Guest.SSHTarget(), "--", script)
	file, err := core.StartTerminalPTY(cmd, cols, rows)
	if err != nil {
		return nil, nil, err
	}
	return file, cmd, nil
}

func (s *Service) dialNativeVsockPTY(script string, cols, rows uint16) (*guestd.PTYConn, error) {
	if s.deps.Guest == nil {
		return nil, os.ErrNotExist
	}
	instDir := s.safeGuestInstanceDir()
	guestUser := s.resolveGuestPTYUser(instDir)
	if guestUser == "" {
		// ws-sessiond runs as root inside the guest and treats an empty User as
		// "keep daemon UID (root)". Fail closed to SSH rather than spawning a root shell.
		return nil, errors.New("guest pty user unresolved; refusing root fallback")
	}

	req := guestd.PTYStartRequest{
		User:    guestUser,
		Command: []string{"/bin/bash", "-c", script},
		Env: []string{
			"TERM=xterm-256color",
			"COLORTERM=truecolor",
			"WORKBENCH_TERMINAL=1",
		},
		Cols: cols,
		Rows: rows,
	}

	if dialer, ok := s.deps.Guest.(vsockPTYDialer); ok {
		ctx, cancel := context.WithTimeout(s.lifetimeContext(), vsockPTYDialTimeout)
		defer cancel()
		return dialer.DialVsockPTY(ctx, req)
	}

	if instDir == "" {
		return nil, os.ErrNotExist
	}
	haSock := filepath.Join(instDir, vzengine.HostAgentSock)
	if _, err := os.Stat(haSock); err != nil {
		return nil, err
	}

	ctx, cancel := context.WithTimeout(s.lifetimeContext(), vsockPTYDialTimeout)
	defer cancel()

	rawConn, err := vzengine.DialVsockViaHASock(ctx, haSock, vzengine.VsockPortPTY)
	if err != nil {
		return nil, err
	}
	return guestd.DialVsockPTY(ctx, rawConn, req)
}

func (s *Service) safeGuestInstanceDir() (dir string) {
	if s.deps.Guest == nil {
		return ""
	}
	// Guard against test doubles that embed a nil core.GuestExecutor without
	// implementing InstanceDir().
	defer func() {
		if recover() != nil {
			dir = ""
		}
	}()
	return strings.TrimSpace(s.deps.Guest.InstanceDir())
}

func (s *Service) resolveGuestPTYUser(instDir string) string {
	if instDir != "" {
		if cfg, err := vzengine.LoadInstanceConfig(instDir); err == nil && cfg != nil && strings.TrimSpace(cfg.WorkUser) != "" {
			return strings.TrimSpace(cfg.WorkUser)
		}
		if ep, err := guestconn.ParseSSHConfig(filepath.Join(instDir, vzengine.SSHConfig)); err == nil && strings.TrimSpace(ep.User) != "" {
			return strings.TrimSpace(ep.User)
		}
	}
	if s.deps.Guest != nil {
		var target string
		func() {
			defer func() { _ = recover() }()
			target = strings.TrimSpace(s.deps.Guest.SSHTarget())
		}()
		if user, _, ok := strings.Cut(target, "@"); ok && strings.TrimSpace(user) != "" {
			return strings.TrimSpace(user)
		}
	}
	return ""
}
