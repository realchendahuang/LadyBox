package guestd

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net"
	"syscall"
	"time"
)

const (
	hostBridgeListenInitialBackoff = 250 * time.Millisecond
	hostBridgeListenMaxBackoff     = 1 * time.Second
)

func isAddrInUseErr(err error) bool {
	return errors.Is(err, syscall.EADDRINUSE)
}

// listenLoopbackWithRetry binds 127.0.0.1:<localPort>. When the port is temporarily
// held (e.g. by a legacy SSH -R fallback tunnel during ws-sessiond hot-upgrade), it
// logs once and retries with bounded backoff until the port becomes free or ctx ends,
// so hostbridge/maintbridge contention never brings down core AF_VSOCK RPC/Dial/PTY.
func listenLoopbackWithRetry(
	ctx context.Context,
	localPort int,
	listenFn func(network, address string) (net.Listener, error),
	logOut io.Writer,
	initialBackoff, maxBackoff time.Duration,
) (net.Listener, error) {
	if listenFn == nil {
		listenFn = net.Listen
	}
	if initialBackoff <= 0 {
		initialBackoff = hostBridgeListenInitialBackoff
	}
	if maxBackoff < initialBackoff {
		maxBackoff = max(initialBackoff, hostBridgeListenMaxBackoff)
	}
	addr := fmt.Sprintf("127.0.0.1:%d", localPort)
	backoff := initialBackoff
	waited := false

	for {
		ln, err := listenFn("tcp", addr)
		if err == nil {
			if waited && logOut != nil {
				fmt.Fprintf(logOut, "vsock-hostbridge: acquired guest %s\n", addr)
			}
			return ln, nil
		}
		if ctx.Err() != nil {
			return nil, ctx.Err()
		}
		if !isAddrInUseErr(err) {
			return nil, fmt.Errorf("listen guest hostbridge %s: %w", addr, err)
		}
		if !waited {
			waited = true
			if logOut != nil {
				fmt.Fprintf(logOut, "vsock-hostbridge: guest %s currently in use, waiting to take over: %v\n", addr, err)
			}
		}
		timer := time.NewTimer(backoff)
		select {
		case <-ctx.Done():
			timer.Stop()
			return nil, ctx.Err()
		case <-timer.C:
		}
		backoff = min(backoff*2, maxBackoff)
	}
}
