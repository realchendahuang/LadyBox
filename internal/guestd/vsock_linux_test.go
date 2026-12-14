//go:build linux

package guestd

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"net"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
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

func TestDialLoopbackInAccountNetnsIsolationNoSilentFallback(t *testing.T) {
	origDir := accountNetnsDir
	origMapPath := accountNetnsMapPath
	origOpen := accountNetnsOpenFn
	origClose := accountNetnsCloseFn
	origSetns := accountNetnsSetnsFn
	origGettid := accountNetnsGettidFn
	origDial := accountNetnsDialFn
	t.Cleanup(func() {
		accountNetnsDir = origDir
		accountNetnsMapPath = origMapPath
		accountNetnsOpenFn = origOpen
		accountNetnsCloseFn = origClose
		accountNetnsSetnsFn = origSetns
		accountNetnsGettidFn = origGettid
		accountNetnsDialFn = origDial
	})

	const acctA = "aaaaaaaaaaaaaaaaaaaaaaaa"
	sumA := sha256.Sum256([]byte(acctA))
	nsNameA := "ws-" + hex.EncodeToString(sumA[:])[:10]
	fakeNetnsDir := "/fake/run/netns"
	nsPathA := filepath.Join(fakeNetnsDir, nsNameA)
	origTaskPath := "/proc/self/task/4242/ns/net"

	accountNetnsDir = fakeNetnsDir
	accountNetnsGettidFn = func() int { return 4242 }

	// 1. Invalid account ID must be rejected without dialing root netns.
	var dialCalls atomic.Int32
	accountNetnsDialFn = func(context.Context, string) (net.Conn, error) {
		dialCalls.Add(1)
		c1, c2 := net.Pipe()
		_ = c2.Close()
		return c1, nil
	}
	if _, err := dialLoopbackInAccountNetns(context.Background(), "../escape", 43210); err == nil {
		t.Fatal("expected invalid account ID to fail")
	}
	if dialCalls.Load() != 0 {
		t.Fatalf("invalid account ID unexpectedly dialed root netns (%d calls)", dialCalls.Load())
	}

	// 2. Non-ENOENT error (EACCES/EPERM) opening /run/netns/ws-<hash> must fail closed.
	accountNetnsMapPath = filepath.Join(t.TempDir(), "missing-map.json")
	accountNetnsOpenFn = func(path string, _ int, _ uint32) (int, error) {
		if path == nsPathA {
			return -1, unix.EACCES
		}
		return -1, unix.ENOENT
	}
	if _, err := dialLoopbackInAccountNetns(context.Background(), acctA, 43210); !errors.Is(err, unix.EACCES) {
		t.Fatalf("expected EACCES on netns open, got %v", err)
	}
	if dialCalls.Load() != 0 {
		t.Fatalf("EACCES on netns open unexpectedly fell back to root netns (%d calls)", dialCalls.Load())
	}

	// 3. ENOENT when account has no dedicated netns configured (e.g. default / unbound initial login)
	//    keeps compatibility fallback to root netns.
	accountNetnsOpenFn = func(_ string, _ int, _ uint32) (int, error) {
		return -1, unix.ENOENT
	}
	conn, err := dialLoopbackInAccountNetns(context.Background(), "default", 43210)
	if err != nil {
		t.Fatalf("expected default account without netns to fall back to root netns, got %v", err)
	}
	_ = conn.Close()
	if dialCalls.Load() != 1 {
		t.Fatalf("expected 1 root dial for unbound default account, got %d", dialCalls.Load())
	}

	// 4. ENOENT when account-netns.json explicitly binds the account to a dedicated netns
	//    must refuse root fallback.
	mapPath := filepath.Join(t.TempDir(), "account-netns.json")
	if err := os.WriteFile(mapPath, []byte(`{"`+acctA+`":{"ip":"192.168.105.100"}}`), 0o644); err != nil {
		t.Fatal(err)
	}
	accountNetnsMapPath = mapPath
	dialCalls.Store(0)
	if _, err := dialLoopbackInAccountNetns(context.Background(), acctA, 43210); !errors.Is(err, unix.ENOENT) {
		t.Fatalf("expected ENOENT error for configured account missing netns, got %v", err)
	}
	if dialCalls.Load() != 0 {
		t.Fatalf("configured account with missing netns unexpectedly fell back to root netns (%d calls)", dialCalls.Load())
	}

	// 5. ENOENT with malformed account-netns.json must also fail closed.
	if err := os.WriteFile(mapPath, []byte(`{not-json`), 0o644); err != nil {
		t.Fatal(err)
	}
	if _, err := dialLoopbackInAccountNetns(context.Background(), acctA, 43210); err == nil {
		t.Fatal("expected malformed account-netns.json to fail closed")
	}
	if dialCalls.Load() != 0 {
		t.Fatalf("malformed account-netns.json unexpectedly fell back to root netns (%d calls)", dialCalls.Load())
	}

	// 6. Once /run/netns/ws-<hash> exists:
	//    6a) origFD open failure must NOT fall back to root netns.
	var mu sync.Mutex
	var closedFDs []int
	resetClosed := func() {
		mu.Lock()
		closedFDs = nil
		mu.Unlock()
	}
	accountNetnsCloseFn = func(fd int) error {
		mu.Lock()
		closedFDs = append(closedFDs, fd)
		mu.Unlock()
		return nil
	}
	accountNetnsOpenFn = func(path string, _ int, _ uint32) (int, error) {
		switch path {
		case nsPathA:
			return 101, nil
		case origTaskPath:
			return -1, unix.EPERM
		default:
			return -1, unix.ENOENT
		}
	}
	dialCalls.Store(0)
	resetClosed()
	if _, err := dialLoopbackInAccountNetns(context.Background(), acctA, 43210); !errors.Is(err, unix.EPERM) {
		t.Fatalf("expected EPERM on origFD open failure, got %v", err)
	}
	if dialCalls.Load() != 0 {
		t.Fatalf("origFD failure unexpectedly fell back to root netns (%d calls)", dialCalls.Load())
	}

	//    6b) unix.Setns enter failure must NOT fall back to root netns.
	accountNetnsOpenFn = func(path string, _ int, _ uint32) (int, error) {
		switch path {
		case nsPathA:
			return 101, nil
		case origTaskPath:
			return 202, nil
		default:
			return -1, unix.ENOENT
		}
	}
	accountNetnsSetnsFn = func(fd int, _ int) error {
		if fd == 101 {
			return unix.EPERM
		}
		return nil
	}
	dialCalls.Store(0)
	if _, err := dialLoopbackInAccountNetns(context.Background(), acctA, 43210); !errors.Is(err, unix.EPERM) {
		t.Fatalf("expected EPERM on setns failure, got %v", err)
	}
	if dialCalls.Load() != 0 {
		t.Fatalf("setns failure unexpectedly fell back to root netns (%d calls)", dialCalls.Load())
	}

	//    6c) In-namespace dial failure must NOT retry in root netns, and MUST restore origFD.
	var setnsSeq []int
	accountNetnsSetnsFn = func(fd int, _ int) error {
		mu.Lock()
		setnsSeq = append(setnsSeq, fd)
		mu.Unlock()
		return nil
	}
	accountNetnsDialFn = func(context.Context, string) (net.Conn, error) {
		dialCalls.Add(1)
		return nil, syscall.ECONNREFUSED
	}
	dialCalls.Store(0)
	if _, err := dialLoopbackInAccountNetns(context.Background(), acctA, 43210); !errors.Is(err, syscall.ECONNREFUSED) {
		t.Fatalf("expected ECONNREFUSED from in-namespace dial, got %v", err)
	}
	if dialCalls.Load() != 1 {
		t.Fatalf("in-namespace dial failure retried in root netns (dialCalls=%d, want 1)", dialCalls.Load())
	}
	if len(setnsSeq) != 2 || setnsSeq[0] != 101 || setnsSeq[1] != 202 {
		t.Fatalf("expected setns sequence [101 202], got %v", setnsSeq)
	}

	//    6d) In-namespace dial success enters nsFD, dials once, and restores origFD.
	setnsSeq = nil
	dialCalls.Store(0)
	accountNetnsDialFn = func(_ context.Context, addr string) (net.Conn, error) {
		dialCalls.Add(1)
		if !strings.HasSuffix(addr, ":43210") {
			return nil, errors.New("unexpected addr " + addr)
		}
		c1, c2 := net.Pipe()
		_ = c2.Close()
		return c1, nil
	}
	c, err := dialLoopbackInAccountNetns(context.Background(), acctA, 43210)
	if err != nil {
		t.Fatalf("expected in-namespace dial to succeed, got %v", err)
	}
	_ = c.Close()
	if dialCalls.Load() != 1 {
		t.Fatalf("expected 1 dial call inside netns, got %d", dialCalls.Load())
	}
	if len(setnsSeq) != 2 || setnsSeq[0] != 101 || setnsSeq[1] != 202 {
		t.Fatalf("expected setns sequence [101 202], got %v", setnsSeq)
	}
}
