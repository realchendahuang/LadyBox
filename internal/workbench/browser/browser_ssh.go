package browser

import (
	"context"
	"errors"
	"io"
	"net"
	"sync"

	"github.com/sylvinus/agent-vm/internal/workbench/core"
)

// Browser control goes through this instance's authenticated SSH connection.
// It prefers the shared multiplexed Go SSH transport and falls back to an
// explicit `ssh -W` subprocess only when native dialing is unavailable.
func (s *Service) dialGuestBrowser(ctx context.Context, lifetime context.Context) (net.Conn, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	if s.deps.Guest == nil {
		return nil, errors.New("工作区命令执行器不可用")
	}
	if dialer, ok := s.deps.Guest.(core.GuestTCPDialer); ok {
		if conn, err := dialer.DialGuestTCP(ctx, "127.0.0.1:18500"); err == nil {
			return conn, nil
		}
	}
	processContext, cancel := context.WithCancel(lifetime)
	cmd := s.deps.Guest.SSHCommand(processContext, "-T", "-W", "127.0.0.1:18500", s.deps.Guest.SSHTarget())
	input, err := cmd.StdinPipe()
	if err != nil {
		cancel()
		return nil, err
	}
	output, err := cmd.StdoutPipe()
	if err != nil {
		_ = input.Close()
		cancel()
		return nil, err
	}
	local, remote := net.Pipe()
	conn := &browserSSHConnection{Conn: local, cancel: cancel}
	stop := context.AfterFunc(ctx, func() { _ = conn.Close() })
	defer stop()
	if err := cmd.Start(); err != nil {
		_ = conn.Close()
		_ = remote.Close()
		_ = input.Close()
		_ = output.Close()
		return nil, err
	}
	written := make(chan struct{})
	go func() {
		defer close(written)
		_, _ = io.Copy(input, remote)
		_ = input.Close()
	}()
	go func() {
		_, _ = io.Copy(remote, output)
		_ = remote.Close()
		cancel()
		<-written
		_ = cmd.Wait()
	}()
	if err := ctx.Err(); err != nil {
		_ = conn.Close()
		return nil, err
	}
	return conn, nil
}

type browserSSHConnection struct {
	net.Conn
	cancel context.CancelFunc
	once   sync.Once
}

func (c *browserSSHConnection) Close() error {
	c.once.Do(c.cancel)
	return c.Conn.Close()
}
