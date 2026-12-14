//go:build linux

package guestd

import (
	"bufio"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"os"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"time"

	"golang.org/x/sys/unix"
)

type vsockListener struct {
	mu       sync.Mutex
	cond     *sync.Cond
	fd       int
	wakeR    int
	wakeW    int
	closed   bool
	fdsGone  bool
	inAccept int
}

func listenVsock(port uint32) (*vsockListener, error) {
	fd, err := unix.Socket(unix.AF_VSOCK, unix.SOCK_STREAM|unix.SOCK_CLOEXEC|unix.SOCK_NONBLOCK, 0)
	if err != nil {
		return nil, fmt.Errorf("socket AF_VSOCK: %w", err)
	}
	sa := &unix.SockaddrVM{
		CID:  unix.VMADDR_CID_ANY,
		Port: port,
	}
	if err := unix.Bind(fd, sa); err != nil {
		_ = unix.Close(fd)
		return nil, fmt.Errorf("bind AF_VSOCK port %d: %w", port, err)
	}
	if err := unix.Listen(fd, 128); err != nil {
		_ = unix.Close(fd)
		return nil, fmt.Errorf("listen AF_VSOCK port %d: %w", port, err)
	}
	var wake [2]int
	if err := unix.Pipe2(wake[:], unix.O_CLOEXEC|unix.O_NONBLOCK); err != nil {
		_ = unix.Close(fd)
		return nil, fmt.Errorf("pipe2 AF_VSOCK wakeup: %w", err)
	}
	l := &vsockListener{
		fd:    fd,
		wakeR: wake[0],
		wakeW: wake[1],
	}
	l.cond = sync.NewCond(&l.mu)
	return l, nil
}

var (
	vsockAccept4Fn = unix.Accept4
	vsockCloseFn   = unix.Close
)

func isAllowedVsockPeer(sa unix.Sockaddr) (uint32, uint32, bool) {
	vmSA, ok := sa.(*unix.SockaddrVM)
	if !ok || vmSA == nil {
		return 0, 0, false
	}
	return vmSA.CID, vmSA.Port, vmSA.CID == unix.VMADDR_CID_HOST && isAllowedVsockPeerCID(vmSA.CID)
}

func (l *vsockListener) Accept() (net.Conn, error) {
	l.mu.Lock()
	if l.closed {
		l.mu.Unlock()
		return nil, net.ErrClosed
	}
	l.inAccept++
	fd, wakeR := l.fd, l.wakeR
	l.mu.Unlock()

	defer func() {
		l.mu.Lock()
		l.inAccept--
		if l.closed && l.inAccept == 0 {
			l.cond.Broadcast()
		}
		l.mu.Unlock()
	}()

	pfds := []unix.PollFd{
		{Fd: int32(fd), Events: unix.POLLIN},
		{Fd: int32(wakeR), Events: unix.POLLIN},
	}
	for {
		nfd, sa, err := vsockAccept4Fn(fd, unix.SOCK_CLOEXEC|unix.SOCK_NONBLOCK)
		if err == nil {
			cid, port, allowed := isAllowedVsockPeer(sa)
			if !allowed {
				_ = vsockCloseFn(nfd)
				fmt.Fprintf(os.Stderr, "ws-sessiond: rejected non-host AF_VSOCK peer cid=%d port=%d\n", cid, port)
				continue
			}
			return &vsockConn{
				f:          os.NewFile(uintptr(nfd), "vsock-conn"),
				remoteAddr: vsockAddr(fmt.Sprintf("vsock://%d:%d", cid, port)),
			}, nil
		}
		if err == unix.EINTR {
			continue
		}
		if err != unix.EAGAIN && err != unix.EWOULDBLOCK {
			l.mu.Lock()
			isClosed := l.closed
			l.mu.Unlock()
			if isClosed {
				return nil, net.ErrClosed
			}
			return nil, err
		}

		pfds[0].Revents = 0
		pfds[1].Revents = 0
		_, pollErr := unix.Poll(pfds, -1)
		if pollErr != nil {
			if pollErr == unix.EINTR {
				continue
			}
			l.mu.Lock()
			isClosed := l.closed
			l.mu.Unlock()
			if isClosed {
				return nil, net.ErrClosed
			}
			return nil, pollErr
		}
		if pfds[1].Revents != 0 {
			return nil, net.ErrClosed
		}
		if pfds[0].Revents&(unix.POLLERR|unix.POLLHUP|unix.POLLNVAL) != 0 {
			l.mu.Lock()
			isClosed := l.closed
			l.mu.Unlock()
			if isClosed {
				return nil, net.ErrClosed
			}
		}
	}
}

func (l *vsockListener) Close() error {
	l.mu.Lock()
	if !l.closed {
		l.closed = true
		if l.wakeW >= 0 {
			_, _ = unix.Write(l.wakeW, []byte{1})
		}
	}
	for l.inAccept > 0 {
		l.cond.Wait()
	}
	var closeErr error
	if !l.fdsGone {
		l.fdsGone = true
		if l.fd >= 0 {
			closeErr = unix.Close(l.fd)
			l.fd = -1
		}
		if l.wakeR >= 0 {
			_ = unix.Close(l.wakeR)
			l.wakeR = -1
		}
		if l.wakeW >= 0 {
			_ = unix.Close(l.wakeW)
			l.wakeW = -1
		}
	}
	l.mu.Unlock()
	return closeErr
}

func dialVsockHost(port uint32) (net.Conn, error) {
	fd, err := unix.Socket(unix.AF_VSOCK, unix.SOCK_STREAM|unix.SOCK_CLOEXEC, 0)
	if err != nil {
		return nil, fmt.Errorf("socket AF_VSOCK: %w", err)
	}
	sa := &unix.SockaddrVM{
		CID:  unix.VMADDR_CID_HOST,
		Port: port,
	}
	if err := unix.Connect(fd, sa); err != nil {
		_ = unix.Close(fd)
		return nil, fmt.Errorf("connect AF_VSOCK host:%d: %w", port, err)
	}
	if err := unix.SetNonblock(fd, true); err != nil {
		_ = unix.Close(fd)
		return nil, fmt.Errorf("setnonblock AF_VSOCK host:%d: %w", port, err)
	}
	return &vsockConn{f: os.NewFile(uintptr(fd), "vsock-host")}, nil
}

type vsockConn struct {
	f          *os.File
	remoteAddr vsockAddr
}

func (c *vsockConn) Read(p []byte) (int, error)  { return c.f.Read(p) }
func (c *vsockConn) Write(p []byte) (int, error) { return c.f.Write(p) }
func (c *vsockConn) Close() error                { return c.f.Close() }
func (c *vsockConn) CloseWrite() error {
	raw, err := c.f.SyscallConn()
	if err != nil {
		return err
	}
	var shutErr error
	if err := raw.Control(func(fd uintptr) {
		shutErr = unix.Shutdown(int(fd), unix.SHUT_WR)
	}); err != nil {
		return err
	}
	return shutErr
}
func (c *vsockConn) LocalAddr() net.Addr { return vsockAddr("vsock-local") }
func (c *vsockConn) RemoteAddr() net.Addr {
	if c.remoteAddr != "" {
		return c.remoteAddr
	}
	return vsockAddr("vsock-remote")
}
func (c *vsockConn) SetDeadline(t time.Time) error      { return c.f.SetDeadline(t) }
func (c *vsockConn) SetReadDeadline(t time.Time) error  { return c.f.SetReadDeadline(t) }
func (c *vsockConn) SetWriteDeadline(t time.Time) error { return c.f.SetWriteDeadline(t) }

type vsockAddr string

func (a vsockAddr) Network() string { return "vsock" }
func (a vsockAddr) String() string  { return string(a) }

// ServeVsockRPC accepts AF_VSOCK connections on port and serves NDJSON RPC
// concurrently on each stream (replaces SSH ws-sessiond --stdio).
func ServeVsockRPC(ctx context.Context, port uint32) error {
	ln, err := listenVsock(port)
	if err != nil {
		return err
	}
	defer ln.Close()
	stop := context.AfterFunc(ctx, func() {
		_ = ln.Close()
	})
	defer stop()
	for {
		conn, err := ln.Accept()
		if err != nil {
			if ctx.Err() != nil {
				return ctx.Err()
			}
			if errors.Is(err, net.ErrClosed) {
				return err
			}
			time.Sleep(25 * time.Millisecond)
			continue
		}
		go func(c net.Conn) {
			defer c.Close()
			stopConn := context.AfterFunc(ctx, func() { _ = c.Close() })
			defer stopConn()
			_ = ServeStream(ctx, c, c)
		}(conn)
	}
}

// ServeVsockDial accepts AF_VSOCK connections on port, reads a single line
// "127.0.0.1:<port>\n" (strictly loopback only), dials the guest loopback TCP
// service (code-server, KasmVNC, browser-agent, localhost preview), writes
// "OK\n", and relays bidirectionally with zero SSH overhead.
func ServeVsockDial(ctx context.Context, port uint32) error {
	ln, err := listenVsock(port)
	if err != nil {
		return err
	}
	defer ln.Close()
	stop := context.AfterFunc(ctx, func() {
		_ = ln.Close()
	})
	defer stop()
	for {
		conn, err := ln.Accept()
		if err != nil {
			if ctx.Err() != nil {
				return ctx.Err()
			}
			if errors.Is(err, net.ErrClosed) {
				return err
			}
			time.Sleep(25 * time.Millisecond)
			continue
		}
		go handleVsockDial(ctx, conn)
	}
}

var (
	accountNetnsDir      = "/run/netns"
	accountNetnsMapPath  = "/etc/workbench/account-netns.json"
	accountNetnsOpenFn   = unix.Open
	accountNetnsCloseFn  = unix.Close
	accountNetnsSetnsFn  = unix.Setns
	accountNetnsGettidFn = unix.Gettid
	accountNetnsDialFn   = func(ctx context.Context, addr string) (net.Conn, error) {
		dialer := &net.Dialer{Timeout: 5 * time.Second}
		return dialer.DialContext(ctx, "tcp", addr)
	}
)

type accountNetnsMapEntry struct {
	IP string `json:"ip"`
}

func accountRequiresDedicatedNetns(accountID string) (bool, error) {
	if accountNetnsMapPath == "" {
		return false, nil
	}
	raw, err := os.ReadFile(accountNetnsMapPath)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return false, nil
		}
		return false, err
	}
	var entries map[string]accountNetnsMapEntry
	if err := json.Unmarshal(raw, &entries); err != nil {
		return false, err
	}
	entry, ok := entries[accountID]
	return ok && strings.TrimSpace(entry.IP) != "", nil
}

func dialLoopbackInAccountNetns(ctx context.Context, accountID string, port int) (net.Conn, error) {
	addr := net.JoinHostPort("127.0.0.1", strconv.Itoa(port))
	if !validAccountNetnsID(accountID) {
		fmt.Fprintf(os.Stderr, "ws-sessiond: rejected loopback netns dial for invalid account %q port=%d\n", accountID, port)
		return nil, fmt.Errorf("invalid account netns id %q", accountID)
	}
	sum := sha256.Sum256([]byte(accountID))
	nsName := "ws-" + hex.EncodeToString(sum[:])[:10]
	nsPath := filepath.Join(accountNetnsDir, nsName)
	nsFD, err := accountNetnsOpenFn(nsPath, unix.O_RDONLY|unix.O_CLOEXEC, 0)
	if err != nil {
		if errors.Is(err, unix.ENOENT) || os.IsNotExist(err) {
			// Only allow root netns compatibility fallback when the account genuinely
			// has no dedicated netns configured yet (e.g. default/unbound/initial login).
			required, cfgErr := accountRequiresDedicatedNetns(accountID)
			if cfgErr != nil {
				fmt.Fprintf(os.Stderr, "ws-sessiond: failed to read %s while netns %s missing for account %s (refusing root fallback): %v\n", accountNetnsMapPath, nsName, accountID, cfgErr)
				return nil, fmt.Errorf("inspect account netns map for %s: %w", accountID, cfgErr)
			}
			if required {
				fmt.Fprintf(os.Stderr, "ws-sessiond: dedicated netns %s missing for configured account %s (refusing root fallback): %v\n", nsName, accountID, err)
				return nil, fmt.Errorf("account netns %s missing for configured account %s: %w", nsName, accountID, err)
			}
			return accountNetnsDialFn(ctx, addr)
		}
		fmt.Fprintf(os.Stderr, "ws-sessiond: open account netns %s failed (refusing root fallback): %v\n", nsPath, err)
		return nil, fmt.Errorf("open account netns %s: %w", nsName, err)
	}
	defer accountNetnsCloseFn(nsFD)

	// Switch only a locked OS thread to the account's netns for the dial, then
	// restore its original network namespace immediately before unlocking.
	// Once /run/netns/ws-<hash> exists, NEVER silently fall back to root netns
	// on origFD open, setns, or in-namespace dial failure.
	type dialRes struct {
		conn net.Conn
		err  error
	}
	ch := make(chan dialRes, 1)
	go func() {
		runtime.LockOSThread()
		origPath := fmt.Sprintf("/proc/self/task/%d/ns/net", accountNetnsGettidFn())
		origFD, origErr := accountNetnsOpenFn(origPath, unix.O_RDONLY|unix.O_CLOEXEC, 0)
		if origErr != nil {
			runtime.UnlockOSThread()
			fmt.Fprintf(os.Stderr, "ws-sessiond: open original netns %s for account %s failed (refusing root fallback): %v\n", origPath, accountID, origErr)
			ch <- dialRes{err: fmt.Errorf("open original netns %s: %w", origPath, origErr)}
			return
		}
		defer accountNetnsCloseFn(origFD)
		if setnsErr := accountNetnsSetnsFn(nsFD, unix.CLONE_NEWNET); setnsErr != nil {
			runtime.UnlockOSThread()
			fmt.Fprintf(os.Stderr, "ws-sessiond: enter account netns %s for account %s failed (refusing root fallback): %v\n", nsName, accountID, setnsErr)
			ch <- dialRes{err: fmt.Errorf("enter account netns %s: %w", nsName, setnsErr)}
			return
		}
		c, dialErr := accountNetnsDialFn(ctx, addr)
		if restoreErr := accountNetnsSetnsFn(origFD, unix.CLONE_NEWNET); restoreErr != nil {
			// Never return a mis-namespaced OS thread to the Go runtime pool.
			fmt.Fprintf(os.Stderr, "ws-sessiond: restore original netns after account %s (%s) dial failed: %v\n", accountID, nsName, restoreErr)
			if dialErr != nil {
				ch <- dialRes{err: fmt.Errorf("dial %s in account netns %s: %w", addr, nsName, dialErr)}
				return
			}
			ch <- dialRes{conn: c}
			return
		}
		runtime.UnlockOSThread()
		if dialErr != nil {
			fmt.Fprintf(os.Stderr, "ws-sessiond: dial %s in account netns %s (%s) failed (refusing root fallback): %v\n", addr, nsName, accountID, dialErr)
			ch <- dialRes{err: fmt.Errorf("dial %s in account netns %s: %w", addr, nsName, dialErr)}
			return
		}
		ch <- dialRes{conn: c}
	}()
	res := <-ch
	return res.conn, res.err
}

func handleVsockDial(ctx context.Context, conn net.Conn) {
	defer conn.Close()
	stopConn := context.AfterFunc(ctx, func() { _ = conn.Close() })
	defer stopConn()
	br := bufio.NewReader(conn)
	line, err := br.ReadString('\n')
	if err != nil {
		return
	}
	target := strings.TrimSpace(line)
	accountNetns := ""
	if rest, ok := strings.CutPrefix(target, "netns:"); ok {
		acctID, addrPart, sep := strings.Cut(rest, ":")
		if !sep || !validAccountNetnsID(acctID) {
			_, _ = io.WriteString(conn, "ERR invalid netns target\n")
			return
		}
		accountNetns = acctID
		target = addrPart
	}
	host, portStr, err := net.SplitHostPort(target)
	if err != nil {
		_, _ = io.WriteString(conn, "ERR invalid target\n")
		return
	}
	if host != "127.0.0.1" && host != "::1" && host != "localhost" {
		_, _ = io.WriteString(conn, "ERR non-loopback target forbidden\n")
		return
	}
	p, err := strconv.Atoi(portStr)
	if err != nil || p < 1 || p > 65535 {
		_, _ = io.WriteString(conn, "ERR invalid port\n")
		return
	}
	var dst net.Conn
	if accountNetns != "" {
		dst, err = dialLoopbackInAccountNetns(ctx, accountNetns, p)
	} else {
		dialer := &net.Dialer{Timeout: 5 * time.Second}
		dst, err = dialer.DialContext(ctx, "tcp", net.JoinHostPort("127.0.0.1", strconv.Itoa(p)))
	}
	if err != nil {
		_, _ = io.WriteString(conn, "ERR "+err.Error()+"\n")
		return
	}
	defer dst.Close()
	stopDst := context.AfterFunc(ctx, func() { _ = dst.Close() })
	defer stopDst()

	if _, err := io.WriteString(conn, "OK\n"); err != nil {
		return
	}
	if n := br.Buffered(); n > 0 {
		if _, err := io.CopyN(dst, br, int64(n)); err != nil {
			return
		}
	}
	pipeBoth(conn, dst)
}

// ServeVsockPTY accepts AF_VSOCK connections on port (default 9003) and serves
// framed interactive PTY sessions concurrently without SSH subprocess overhead.
func ServeVsockPTY(ctx context.Context, port uint32) error {
	ln, err := listenVsock(port)
	if err != nil {
		return err
	}
	defer ln.Close()
	stop := context.AfterFunc(ctx, func() {
		_ = ln.Close()
	})
	defer stop()
	for {
		conn, err := ln.Accept()
		if err != nil {
			if ctx.Err() != nil {
				return ctx.Err()
			}
			if errors.Is(err, net.ErrClosed) {
				return err
			}
			time.Sleep(25 * time.Millisecond)
			continue
		}
		go func(c net.Conn) {
			defer c.Close()
			stopConn := context.AfterFunc(ctx, func() { _ = c.Close() })
			defer stopConn()
			_ = ServePTYConn(ctx, c)
		}(conn)
	}
}

// ServeVsockHostBridge listens on guest 127.0.0.1:<localPort> and tunnels every
// accepted connection over AF_VSOCK (CID=HOST, port=vsockPort) directly into
// host vzengine's VsockBridge -> providers HostBridge (replaces ssh -R!).
func ServeVsockHostBridge(ctx context.Context, localPort int, vsockPort uint32) error {
	ln, err := listenLoopbackWithRetry(
		ctx,
		localPort,
		net.Listen,
		os.Stderr,
		hostBridgeListenInitialBackoff,
		hostBridgeListenMaxBackoff,
	)
	if err != nil {
		return err
	}
	defer ln.Close()
	stop := context.AfterFunc(ctx, func() {
		_ = ln.Close()
	})
	defer stop()
	for {
		client, err := ln.Accept()
		if err != nil {
			if ctx.Err() != nil || errors.Is(err, net.ErrClosed) {
				return ctx.Err()
			}
			time.Sleep(25 * time.Millisecond)
			continue
		}
		go func(c net.Conn) {
			defer c.Close()
			stopClient := context.AfterFunc(ctx, func() { _ = c.Close() })
			defer stopClient()
			upstream, dialErr := dialVsockHost(vsockPort)
			if dialErr != nil {
				return
			}
			defer upstream.Close()
			stopUpstream := context.AfterFunc(ctx, func() { _ = upstream.Close() })
			defer stopUpstream()
			pipeBoth(c, upstream)
		}(client)
	}
}

const vsockRelayBufSize = 32 << 10

var vsockRelayBufPool = sync.Pool{
	New: func() any {
		b := make([]byte, vsockRelayBufSize)
		return &b
	},
}

func pipeBoth(a, b net.Conn) {
	var wg sync.WaitGroup
	wg.Add(2)
	cp := func(dst, src net.Conn) {
		defer wg.Done()
		bufPtr := vsockRelayBufPool.Get().(*[]byte)
		defer vsockRelayBufPool.Put(bufPtr)
		_, _ = io.CopyBuffer(dst, src, *bufPtr)
		if cw, ok := dst.(interface{ CloseWrite() error }); ok {
			_ = cw.CloseWrite()
		}
	}
	go cp(a, b)
	go cp(b, a)
	wg.Wait()
}
