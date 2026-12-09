//go:build linux

package guestd

import (
	"errors"
	"net"
	"os"
	"sync"
	"syscall"
	"testing"
	"time"

	"golang.org/x/sys/unix"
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

func TestIsAllowedVsockPeerLinux(t *testing.T) {
	if cid, port, ok := isAllowedVsockPeer(&unix.SockaddrVM{CID: unix.VMADDR_CID_HOST, Port: 54321}); !ok || cid != unix.VMADDR_CID_HOST || port != 54321 {
		t.Fatalf("expected host CID peer allowed, got cid=%d port=%d ok=%v", cid, port, ok)
	}
	for _, sa := range []unix.Sockaddr{
		nil,
		&unix.SockaddrVM{CID: unix.VMADDR_CID_LOCAL, Port: 1234},
		&unix.SockaddrVM{CID: 3, Port: 1234},
		&unix.SockaddrVM{CID: unix.VMADDR_CID_ANY, Port: 1234},
		&unix.SockaddrInet4{Port: 1234},
	} {
		if _, _, ok := isAllowedVsockPeer(sa); ok {
			t.Fatalf("expected non-host sockaddr %#v to be rejected", sa)
		}
	}
}

func TestVsockListenerAcceptRejectsNonHostCID(t *testing.T) {
	origAccept := vsockAccept4Fn
	origClose := vsockCloseFn
	t.Cleanup(func() {
		vsockAccept4Fn = origAccept
		vsockCloseFn = origClose
	})

	rPipe, wPipe, err := os.Pipe()
	if err != nil {
		t.Fatal(err)
	}
	defer rPipe.Close()
	defer wPipe.Close()

	var (
		mu        sync.Mutex
		calls     int
		closedFDs []int
	)
	vsockAccept4Fn = func(_ int, _ int) (int, unix.Sockaddr, error) {
		mu.Lock()
		defer mu.Unlock()
		calls++
		switch calls {
		case 1:
			return 901, &unix.SockaddrVM{CID: unix.VMADDR_CID_LOCAL, Port: 1111}, nil
		case 2:
			return 902, &unix.SockaddrVM{CID: 3, Port: 2222}, nil
		default:
			dupFD, dupErr := unix.Dup(int(rPipe.Fd()))
			if dupErr != nil {
				return -1, nil, dupErr
			}
			return dupFD, &unix.SockaddrVM{CID: unix.VMADDR_CID_HOST, Port: 3333}, nil
		}
	}
	vsockCloseFn = func(fd int) error {
		mu.Lock()
		closedFDs = append(closedFDs, fd)
		mu.Unlock()
		return nil
	}

	ln := &vsockListener{fd: -1, wakeR: -1, wakeW: -1}
	ln.cond = sync.NewCond(&ln.mu)

	conn, err := ln.Accept()
	if err != nil {
		t.Fatalf("Accept failed: %v", err)
	}
	defer conn.Close()

	if got := conn.RemoteAddr().String(); got != "vsock://2:3333" {
		t.Fatalf("unexpected accepted remote addr %q", got)
	}
	mu.Lock()
	defer mu.Unlock()
	if len(closedFDs) != 2 || closedFDs[0] != 901 || closedFDs[1] != 902 {
		t.Fatalf("expected non-host fds [901 902] to be closed immediately, got %v", closedFDs)
	}
}
