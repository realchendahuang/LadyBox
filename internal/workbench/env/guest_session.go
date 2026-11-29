package env

import (
	"bufio"
	"context"
	"errors"
	"fmt"
	"io"
	"os/exec"
	"strconv"
	"strings"
	"sync"
	"time"

	"al.essio.dev/pkg/shellescape"
	"golang.org/x/sync/errgroup"

	"github.com/sylvinus/agent-vm/internal/guestd"
	"github.com/sylvinus/agent-vm/internal/workbench/core"
)

const (
	guestSessionReady   = "CAGE-GUEST-SESSION 1"
	guestSessionIdle    = 30 * time.Second
	guestSessionRetry   = 30 * time.Second
	guestSessionStartup = 5 * time.Second
)

var errGuestSessionEnded = errors.New("guest control session ended")

// guestSession carries control scripts to a Linux guest over one SSH
// connection. Opening a connection per script costs a key exchange, a login
// shell and several processes on both sides, while status polls and display
// changes arrive every second or two. It closes after a short idle period.
type guestSession struct {
	mu      sync.Mutex
	conn    *guestSessionConn
	retryAt time.Time
	idle    *time.Timer
}

type guestSessionConn struct {
	cancel  context.CancelFunc
	stdin   io.WriteCloser
	writing sync.Mutex
	mu      sync.Mutex
	waiting map[uint64]chan core.GuestSessionReply
	next    uint64
	ended   chan struct{}
	workers errgroup.Group
}

func (c *guestSessionConn) close() {
	c.cancel()
	_ = c.stdin.Close()
}

func (c *guestSessionConn) alive() bool {
	select {
	case <-c.ended:
		return false
	default:
		return true
	}
}

func (c *guestSessionConn) receive(output *bufio.Reader, done func()) {
	defer done()
	defer close(c.ended)
	defer c.close()
	for {
		line, err := output.ReadString('\n')
		if err != nil {
			return
		}
		fields := strings.Fields(line)
		if len(fields) != 5 || fields[0] != "D" {
			return
		}
		id, idErr := strconv.ParseUint(fields[1], 10, 64)
		code, codeErr := strconv.Atoi(fields[2])
		outSize, outErr := strconv.Atoi(fields[3])
		errSize, errErr := strconv.Atoi(fields[4])
		if idErr != nil || codeErr != nil || outErr != nil || errErr != nil || outSize < 0 || outSize > 1<<20 || errSize < 0 || errSize > 1<<16 {
			return
		}
		data := make([]byte, outSize+errSize)
		if _, err = io.ReadFull(output, data); err != nil {
			return
		}
		c.mu.Lock()
		waiter := c.waiting[id]
		delete(c.waiting, id)
		c.mu.Unlock()
		if waiter != nil {
			waiter <- core.GuestSessionReply{Code: code, Stdout: data[:outSize], Stderr: data[outSize:]}
		}
	}
}

// openGuestSession starts the server on the guest. The command's stdin and
// stdout belong to the returned connection.
func openGuestSession(parent context.Context, command func(context.Context) *exec.Cmd) (*guestSessionConn, error) {
	ctx, cancel := context.WithCancel(parent)
	cmd := command(ctx)
	stdin, err := cmd.StdinPipe()
	if err != nil {
		cancel()
		return nil, err
	}
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		cancel()
		return nil, err
	}
	if err = cmd.Start(); err != nil {
		cancel()
		return nil, err
	}
	conn := &guestSessionConn{
		cancel:  cancel,
		stdin:   stdin,
		waiting: map[uint64]chan core.GuestSessionReply{},
		ended:   make(chan struct{}),
	}
	output := bufio.NewReaderSize(stdout, 64<<10)
	ready := make(chan error, 1)
	conn.workers.Go(func() error {
		// A login shell may print before the server starts.
		for range 64 {
			line, err := output.ReadString('\n')
			if err != nil {
				ready <- err
				return nil //nolint:nilerr // startup failure is reported over the ready channel
			}
			if strings.TrimSpace(line) == guestSessionReady {
				ready <- nil
				return nil
			}
		}
		ready <- errors.New("guest control session did not start")
		return nil
	})
	select {
	case err = <-ready:
	case <-time.After(guestSessionStartup):
		err = errors.New("guest control session start timed out")
	case <-ctx.Done():
		err = ctx.Err()
	}
	if err != nil {
		conn.close()
		_ = cmd.Wait()
		_ = conn.workers.Wait()
		return nil, err
	}
	_ = conn.workers.Wait()
	conn.workers.Go(func() error {
		conn.receive(output, func() { _ = cmd.Wait() })
		return nil
	})
	return conn, nil
}

// run sends one script. sent reports whether the guest may have started it:
// when false, the caller can safely use a connection of its own instead.
func (g *guestSession) run(ctx context.Context, lifetime context.Context, command func(context.Context) *exec.Cmd, script string) (reply core.GuestSessionReply, sent bool, err error) {
	g.mu.Lock()
	conn := g.conn
	if conn == nil || !conn.alive() {
		g.conn = nil
		if time.Now().Before(g.retryAt) {
			g.mu.Unlock()
			return reply, false, errGuestSessionEnded
		}
		g.mu.Unlock()

		opened, openErr := openGuestSession(lifetime, command)
		if openErr != nil {
			g.mu.Lock()
			g.retryAt = time.Now().Add(guestSessionRetry)
			g.mu.Unlock()
			return reply, false, openErr
		}

		g.mu.Lock()
		if g.conn != nil && g.conn.alive() {
			conn = g.conn
			g.mu.Unlock()
			opened.close()
			g.mu.Lock()
			conn = g.conn
			if conn == nil || !conn.alive() {
				g.mu.Unlock()
				return reply, false, errGuestSessionEnded
			}
		} else {
			g.conn = opened
			conn = opened
		}
	}
	if g.idle != nil {
		g.idle.Stop()
	}
	conn.mu.Lock()
	conn.next++
	id, waiter := conn.next, make(chan core.GuestSessionReply, 1)
	conn.waiting[id] = waiter
	conn.mu.Unlock()
	g.mu.Unlock()
	defer g.release(conn)
	forget := func() { conn.mu.Lock(); delete(conn.waiting, id); conn.mu.Unlock() }
	conn.writing.Lock()
	_, err = io.WriteString(conn.stdin, fmt.Sprintf("R %d %d\n%s", id, len(script), script))
	conn.writing.Unlock()
	if err != nil {
		// A partial request never runs: the server needs its full length.
		forget()
		conn.close()
		return reply, false, err
	}
	select {
	case reply = <-waiter:
		return reply, true, nil
	case <-ctx.Done():
		forget()
		conn.writing.Lock()
		_, _ = io.WriteString(conn.stdin, fmt.Sprintf("C %d\n", id))
		conn.writing.Unlock()
		return reply, true, ctx.Err()
	case <-conn.ended:
		forget()
		return reply, true, errGuestSessionEnded
	}
}

func (g *guestSession) release(conn *guestSessionConn) {
	g.mu.Lock()
	defer g.mu.Unlock()
	conn.mu.Lock()
	busy := len(conn.waiting) > 0
	conn.mu.Unlock()
	if busy || g.conn != conn {
		return
	}
	if g.idle != nil {
		g.idle.Stop()
	}
	g.idle = time.AfterFunc(guestSessionIdle, func() {
		g.mu.Lock()
		defer g.mu.Unlock()
		conn.mu.Lock()
		busy := len(conn.waiting) > 0
		conn.mu.Unlock()
		if g.conn == conn && !busy {
			g.conn = nil
			conn.close()
		}
	})
}

// close ends the connection; a script still running on it reports an error.
func (g *guestSession) close() {
	g.mu.Lock()
	defer g.mu.Unlock()
	if g.idle != nil {
		g.idle.Stop()
	}
	if g.conn != nil {
		g.conn.close()
		g.conn = nil
	}
	g.retryAt = time.Time{}
}

func (s *Service) guestSessionCommand(ctx context.Context) *exec.Cmd {
	return s.SSHCommand(ctx, "-T", s.SSHTarget(), "--", "exec /usr/bin/python3 -I -u -c "+shellescape.Quote(s.deps.Assets.GuestSessionPy))
}

// GuestShared runs a script on the persistent shared guest session when available.
func (s *Service) GuestShared(ctx context.Context, script string) (reply core.GuestSessionReply, ok bool, err error) {
	if s.deps.Assets.GuestSessionPy == "" {
		return reply, false, nil
	}
	return s.controlSession.run(ctx, s.LifetimeContext(), s.guestSessionCommand, script)
}

// GuestQuick executes an idempotent guest control script, preferring the
// unified ladybox-guestd Go daemon over the shared multiplexed SSH transport
// before falling back to the legacy Python session or isolated SSH command.
func (s *Service) GuestQuick(ctx context.Context, script string) ([]byte, error) {
	if s.sshPool != nil {
		var res guestd.ExecResult
		if err := s.CallGuestRPC(ctx, "exec", guestd.ExecRequest{Script: script, MaxStdout: 64 << 10}, &res); err == nil {
			if len(res.Stdout) > 64<<10 {
				return nil, errors.New("guest control response exceeded its limit")
			}
			if res.Code != 0 {
				return nil, fmt.Errorf("guest control script: exit status %d", res.Code)
			}
			return res.Stdout, nil
		}
	}
	reply, ok, err := s.GuestShared(ctx, script)
	if !ok {
		return s.Guest(ctx, script)
	}
	if err != nil {
		return nil, err
	}
	if len(reply.Stdout) > 64<<10 {
		return nil, errors.New("guest control response exceeded its limit")
	}
	if reply.Code != 0 {
		return nil, fmt.Errorf("guest control script: exit status %d", reply.Code)
	}
	return reply.Stdout, nil
}
