//go:build darwin

package vzengine

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net"
	"strings"
	"sync"
	"time"

	"github.com/sylvinus/agent-vm/internal/guestd"
)

// persistentVsockRPC maintains a single long-lived NDJSON RPC client over
// AF_VSOCK (port 9001) with thread-safe lazy dial and automatic reconnect on
// broken streams, avoiding per-probe vsock connection churn.
type persistentVsockRPC struct {
	dial func(ctx context.Context) (net.Conn, error)

	mu                      sync.Mutex
	client                  *guestd.Client
	closed                  bool
	legacyNoResourcesSample bool
}

func newPersistentVsockRPC(dial func(ctx context.Context) (net.Conn, error)) *persistentVsockRPC {
	return &persistentVsockRPC{dial: dial}
}

func newBridgePersistentVsockRPC(bridge *VsockBridge) *persistentVsockRPC {
	return newPersistentVsockRPC(func(ctx context.Context) (net.Conn, error) {
		if bridge == nil {
			return nil, errors.New("vsock bridge unavailable")
		}
		return bridge.Dial(ctx, VsockPortRPC)
	})
}

// IsConnected reports whether an active vsock RPC client stream is currently open.
func (p *persistentVsockRPC) IsConnected() bool {
	if p == nil {
		return false
	}
	p.mu.Lock()
	c := p.client
	closed := p.closed
	p.mu.Unlock()
	return !closed && c != nil && c.Alive()
}

func (p *persistentVsockRPC) ensureClient(ctx context.Context) (*guestd.Client, error) {
	if p == nil || p.dial == nil {
		return nil, errors.New("vsock rpc client unconfigured")
	}
	p.mu.Lock()
	if p.closed {
		p.mu.Unlock()
		return nil, errors.New("vsock rpc client closed")
	}
	if p.client != nil && p.client.Alive() {
		c := p.client
		p.mu.Unlock()
		return c, nil
	}
	stale := p.client
	p.client = nil
	p.mu.Unlock()

	if stale != nil {
		_ = stale.Close()
	}

	dialCtx := ctx
	if _, hasDeadline := ctx.Deadline(); !hasDeadline {
		var cancel context.CancelFunc
		dialCtx, cancel = context.WithTimeout(ctx, 3*time.Second)
		defer cancel()
	}
	conn, err := p.dial(dialCtx)
	if err != nil {
		return nil, err
	}
	fresh := guestd.NewClient(conn, conn, conn)

	p.mu.Lock()
	if p.closed {
		p.mu.Unlock()
		_ = fresh.Close()
		return nil, errors.New("vsock rpc client closed")
	}
	if p.client != nil && p.client.Alive() {
		existing := p.client
		p.mu.Unlock()
		_ = fresh.Close()
		return existing, nil
	}
	p.client = fresh
	// A fresh connection may reach an upgraded ws-sessiond; re-probe modern RPCs.
	p.legacyNoResourcesSample = false
	p.mu.Unlock()
	return fresh, nil
}

func (p *persistentVsockRPC) invalidate(stale *guestd.Client) {
	if p == nil {
		return
	}
	p.mu.Lock()
	if p.client != stale {
		p.mu.Unlock()
		return
	}
	p.client = nil
	p.mu.Unlock()
	if stale != nil {
		_ = stale.Close()
	}
}

// Call invokes one RPC method over the persistent vsock stream, transparently
// reconnecting and retrying once when a cached connection drops.
func (p *persistentVsockRPC) Call(ctx context.Context, method string, params any, out any) error {
	c, err := p.ensureClient(ctx)
	if err != nil {
		return err
	}
	err = c.Call(ctx, method, params, out)
	if err == nil {
		return nil
	}
	if ctx.Err() != nil || !shouldReconnectOnRPCError(c, err) {
		return err
	}
	p.invalidate(c)

	fresh, dialErr := p.ensureClient(ctx)
	if dialErr != nil {
		return err
	}
	retryErr := fresh.Call(ctx, method, params, out)
	if retryErr != nil && shouldReconnectOnRPCError(fresh, retryErr) {
		p.invalidate(fresh)
	}
	return retryErr
}

// Reset drops the current cached RPC stream without permanently closing p so the
// next Call dials a fresh vsock connection (e.g. after restarting ws-sessiond).
func (p *persistentVsockRPC) Reset() {
	if p == nil {
		return
	}
	p.mu.Lock()
	c := p.client
	p.client = nil
	p.legacyNoResourcesSample = false
	p.mu.Unlock()
	if c != nil {
		_ = c.Close()
	}
}

// Close shuts down the persistent vsock RPC connection.
func (p *persistentVsockRPC) Close() error {
	if p == nil {
		return nil
	}
	p.mu.Lock()
	p.closed = true
	c := p.client
	p.client = nil
	p.mu.Unlock()
	if c != nil {
		return c.Close()
	}
	return nil
}

// SampleResources invokes the zero-fork "resources.sample" RPC on ws-sessiond.
func (p *persistentVsockRPC) SampleResources(ctx context.Context) (*guestd.ResourcesSampleResult, error) {
	var res guestd.ResourcesSampleResult
	if err := p.Call(ctx, "resources.sample", nil, &res); err != nil {
		return nil, err
	}
	return &res, nil
}

// PrepareSuspend invokes "system.prepare_suspend" so guestd flushes dirty pages
// and drops clean page cache before VZ balloon reclamation and Pause.
func (p *persistentVsockRPC) PrepareSuspend(ctx context.Context) (*guestd.PrepareSuspendResult, error) {
	var res guestd.PrepareSuspendResult
	if err := p.Call(ctx, "system.prepare_suspend", nil, &res); err != nil {
		return nil, err
	}
	return &res, nil
}

// SyncClock calls "clock.slew" (supported by all ws-sessiond versions) to smoothly
// align guest wall-clock time with the host.
func (p *persistentVsockRPC) SyncClock(ctx context.Context) (*guestd.ClockSlewResult, error) {
	var res guestd.ClockSlewResult
	req := guestd.ClockSlewRequest{HostUnixMs: time.Now().UnixMilli()}
	if err := p.Call(ctx, "clock.slew", req, &res); err != nil {
		return nil, err
	}
	return &res, nil
}

// ReadGuestResources collects guest memory/CPU/balloon telemetry in the exact text
// format expected by cage.StartResourceManager. It prefers the zero-fork
// "resources.sample" RPC and gracefully falls back to "exec" with probeScript
// when connected to an older ws-sessiond binary that predates "resources.sample".
func (p *persistentVsockRPC) ReadGuestResources(ctx context.Context, probeScript string) ([]byte, error) {
	callCtx := ctx
	if _, hasDeadline := ctx.Deadline(); !hasDeadline {
		var cancel context.CancelFunc
		callCtx, cancel = context.WithTimeout(ctx, 2*time.Second)
		defer cancel()
	}

	p.mu.Lock()
	useLegacy := p.legacyNoResourcesSample && p.client != nil && p.client.Alive()
	p.mu.Unlock()

	if !useLegacy {
		res, err := p.SampleResources(callCtx)
		if err == nil {
			if strings.TrimSpace(res.Raw) != "" {
				return []byte(res.Raw), nil
			}
			// If a mock/server returned structured metrics without Raw, fall back
			// to probeScript so cage.parseResources always gets valid lines.
			useLegacy = true
		} else if isUnknownRPCMethodErr(err, "resources.sample") {
			p.mu.Lock()
			p.legacyNoResourcesSample = true
			p.mu.Unlock()
			useLegacy = true
		} else {
			return nil, err
		}
	}

	if strings.TrimSpace(probeScript) == "" {
		return nil, errors.New("guest resource probe script is empty")
	}

	var execRes guestd.ExecResult
	// Populate both Script (required by legacy ws-sessiond) and Cmd ["/bin/sh", "-c", probeScript]
	// (supported by upgraded ws-sessiond) so fallback works across every guestd revision.
	execReq := guestd.ExecRequest{
		Script:     probeScript,
		Cmd:        []string{"/bin/sh", "-c", probeScript},
		TimeoutSec: 3,
	}
	if err := p.Call(callCtx, "exec", execReq, &execRes); err != nil {
		return nil, err
	}
	if execRes.Code != 0 {
		errMsg := strings.TrimSpace(string(execRes.Stderr))
		if errMsg != "" {
			return nil, fmt.Errorf("guest resource probe exited %d: %s", execRes.Code, errMsg)
		}
		return nil, fmt.Errorf("guest resource probe exited %d", execRes.Code)
	}
	return execRes.Stdout, nil
}

func shouldReconnectOnRPCError(c *guestd.Client, err error) bool {
	if c == nil || !c.Alive() {
		return true
	}
	if errors.Is(err, io.EOF) || errors.Is(err, io.ErrUnexpectedEOF) || errors.Is(err, net.ErrClosed) {
		return true
	}
	msg := strings.ToLower(err.Error())
	return strings.Contains(msg, "stream closed") ||
		strings.Contains(msg, "client closed") ||
		strings.Contains(msg, "write timeout") ||
		strings.Contains(msg, "broken pipe") ||
		strings.Contains(msg, "connection reset")
}

func isUnknownRPCMethodErr(err error, method string) bool {
	if err == nil {
		return false
	}
	msg := strings.ToLower(err.Error())
	if strings.Contains(msg, "unknown method") || strings.Contains(msg, "method not found") {
		return true
	}
	return method != "" && strings.Contains(msg, strings.ToLower(method)) && strings.Contains(msg, "unknown")
}
