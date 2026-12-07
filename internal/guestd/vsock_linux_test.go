//go:build linux

package guestd

import (
	"errors"
	"net"
	"syscall"
	"testing"
	"time"
)

func TestVsockListenerCloseUnblocksIdleAcceptImmediately(t *testing.T) {
	const testPort uint32 = 39123
	ln, err := listenVsock(testPort)
	if err != nil {
		if errors.Is(err, syscall.EAFNOSUPPORT) || errors.Is(err, syscall.EPROTONOSUPPORT) {
			t.Skipf("AF_VSOCK unsupported in this Linux environment: %v", err)
		}
		t.Fatalf("listenVsock(%d): %v", testPort, err)
	}

	acceptDone := make(chan error, 1)
	go func() {
		c, aErr := ln.Accept()
		if c != nil {
			_ = c.Close()
		}
		acceptDone <- aErr
	}()

	// Give Accept time to park inside unix.Poll.
	time.Sleep(50 * time.Millisecond)

	start := time.Now()
	if err := ln.Close(); err != nil {
		t.Fatalf("Close: %v", err)
	}
	if elapsed := time.Since(start); elapsed > 500*time.Millisecond {
		t.Fatalf("Close took too long (%v); idle vsock Accept may be wedged", elapsed)
	}

	select {
	case aErr := <-acceptDone:
		if !errors.Is(aErr, net.ErrClosed) {
			t.Fatalf("expected net.ErrClosed from Accept after Close, got %v", aErr)
		}
	case <-time.After(500 * time.Millisecond):
		t.Fatal("Accept remained blocked after Close")
	}

	// Verify the AF_VSOCK port was fully released and can be rebound immediately.
	ln2, err := listenVsock(testPort)
	if err != nil {
		t.Fatalf("rebind AF_VSOCK port %d immediately after Close failed: %v", testPort, err)
	}
	_ = ln2.Close()
}
