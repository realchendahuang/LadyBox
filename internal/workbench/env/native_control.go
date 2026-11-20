package env

import (
	"context"
	"encoding/json"
	"errors"
	"sync"
	"time"

	"github.com/sylvinus/agent-vm/internal/workbench/core"
)

const (
	nativeControlIdle  = 30 * time.Second
	nativeControlRetry = 10 * time.Second
)

// nativeControl carries idempotent polls to a macOS or Windows guest over one
// connection. Opening one per poll costs an SSH key exchange or a relay
// process with its pairing handshake, while file requests, caret status and
// application status arrive every second or two. Requests that change guest
// state keep a connection of their own, so a failed poll can be repeated.
type nativeControl struct {
	slot    chan struct{}
	once    sync.Once
	conn    core.NativeWindowConnection
	retryAt time.Time
	idle    *time.Timer
	used    time.Time
}

func (n *nativeControl) acquire(ctx context.Context) bool {
	n.once.Do(func() { n.slot = make(chan struct{}, 1) })
	select {
	case n.slot <- struct{}{}:
		return true
	case <-ctx.Done():
		return false
	}
}

func (n *nativeControl) release() { <-n.slot }

func (n *nativeControl) drop() {
	if n.conn != nil {
		n.conn.Close()
		n.conn = nil
	}
}

// exchange sends one request and decodes the response into output. ok is false
// when no valid reply arrived on the shared connection; the caller then uses a
// dedicated connection of its own.
func (n *nativeControl) exchange(ctx context.Context, open func() (core.NativeWindowConnection, error), input any, output any) bool {
	if !n.acquire(ctx) {
		return false
	}
	defer n.release()
	fresh := n.conn == nil
	if fresh {
		if time.Now().Before(n.retryAt) {
			return false
		}
		conn, err := open()
		if err != nil {
			n.retryAt = time.Now().Add(nativeControlRetry)
			return false
		}
		n.conn = conn
	}
	conn := n.conn
	// Closing the connection is the only way to end a blocked read.
	stop := context.AfterFunc(ctx, conn.Close)
	err := conn.Request(input, output)
	if !stop() || err != nil {
		n.drop()
		if fresh && ctx.Err() == nil {
			n.retryAt = time.Now().Add(nativeControlRetry)
		}
		return false
	}
	n.used = time.Now()
	if n.idle == nil {
		n.idle = time.AfterFunc(nativeControlIdle, n.expire)
	} else {
		n.idle.Reset(nativeControlIdle)
	}
	return true
}

func (n *nativeControl) expire() {
	if !n.acquire(context.Background()) {
		return
	}
	defer n.release()
	if time.Since(n.used) >= nativeControlIdle {
		n.drop()
	}
}

func (n *nativeControl) close() {
	if !n.acquire(context.Background()) {
		return
	}
	defer n.release()
	if n.idle != nil {
		n.idle.Stop()
	}
	n.drop()
	n.retryAt = time.Time{}
}

// WindowsDesktopQuick reuses a persistent Windows desktop RPC pipe for idempotent
// read polls, falling back to a one-shot WindowsDesktopRequest when unavailable.
func (s *Service) WindowsDesktopQuick(ctx context.Context, action string, input map[string]any, output any) error {
	if s.deps.Desktop == nil {
		return errors.New("Windows 桌面控制器未初始化")
	}
	request := make(map[string]any, len(input)+1)
	for key, value := range input {
		request[key] = value
	}
	request["action"] = action
	open := func() (core.NativeWindowConnection, error) {
		return s.deps.Desktop.WindowsWindowConnection(s.LifetimeContext())
	}
	if s.nativeControl.exchange(ctx, open, request, output) {
		return nil
	}
	if ctx.Err() != nil {
		return ctx.Err()
	}
	return s.deps.Desktop.WindowsDesktopRequest(ctx, action, input, output)
}

// MacOSWindowQuick reuses a persistent SSH channel to the guest window socket
// for idempotent read polls, falling back to MacOSWindowCall when unavailable.
func (s *Service) MacOSWindowQuick(parent context.Context, input core.MacOSWindowRequest) ([]byte, error) {
	if s.deps.Desktop == nil {
		return nil, errors.New("macOS 桌面控制器未初始化")
	}
	shared := input
	shared.KeepAlive = true
	line, err := json.Marshal(shared)
	if err == nil && len(line) <= 8000 {
		ctx, cancel := context.WithTimeout(parent, 12*time.Second)
		open := func() (core.NativeWindowConnection, error) {
			openCtx, openCancel := context.WithCancel(s.LifetimeContext())
			return s.deps.Desktop.StartWindowConnection(
				s.SSHCommand(openCtx, "-T", s.SSHTarget(), "--", `exec /usr/bin/nc -U "$HOME/Library/Caches/local.ws.GuestClaudeWindow/window.sock"`),
				openCancel,
			)
		}
		var reply json.RawMessage
		ok := s.nativeControl.exchange(ctx, open, shared, &reply)
		cancel()
		if ok && json.Valid(reply) {
			return reply, nil
		}
	}
	if parent.Err() != nil {
		return nil, parent.Err()
	}
	return s.deps.Desktop.MacOSWindowCall(parent, input)
}
