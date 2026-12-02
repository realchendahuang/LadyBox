//go:build linux

package guestd

import (
	"bufio"
	"context"
	"errors"
	"fmt"
	"io"
	"net"
	"os"
	"strconv"
	"strings"
	"sync"
	"time"

	"golang.org/x/sys/unix"
)

type vsockListener struct {
	fd int
}

func listenVsock(port uint32) (*vsockListener, error) {
	fd, err := unix.Socket(unix.AF_VSOCK, unix.SOCK_STREAM|unix.SOCK_CLOEXEC, 0)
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
	return &vsockListener{fd: fd}, nil
}

func (l *vsockListener) Accept() (net.Conn, error) {
	nfd, _, err := unix.Accept4(l.fd, unix.SOCK_CLOEXEC)
	if err != nil {
		return nil, err
	}
	return &vsockConn{f: os.NewFile(uintptr(nfd), "vsock-conn")}, nil
}

func (l *vsockListener) Close() error {
	_ = unix.Shutdown(l.fd, unix.SHUT_RDWR)
	return unix.Close(l.fd)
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
	return &vsockConn{f: os.NewFile(uintptr(fd), "vsock-host")}, nil
}

type vsockConn struct {
	f *os.File
}

func (c *vsockConn) Read(p []byte) (int, error)         { return c.f.Read(p) }
func (c *vsockConn) Write(p []byte) (int, error)        { return c.f.Write(p) }
func (c *vsockConn) Close() error                       { return c.f.Close() }
func (c *vsockConn) CloseWrite() error                  { return unix.Shutdown(int(c.f.Fd()), unix.SHUT_WR) }
func (c *vsockConn) LocalAddr() net.Addr                { return vsockAddr("vsock-local") }
func (c *vsockConn) RemoteAddr() net.Addr               { return vsockAddr("vsock-remote") }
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
	go func() {
		<-ctx.Done()
		_ = ln.Close()
	}()
	for {
		conn, err := ln.Accept()
		if err != nil {
			if ctx.Err() != nil {
				return ctx.Err()
			}
			continue
		}
		go func(c net.Conn) {
			defer c.Close()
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
	go func() {
		<-ctx.Done()
		_ = ln.Close()
	}()
	for {
		conn, err := ln.Accept()
		if err != nil {
			if ctx.Err() != nil {
				return ctx.Err()
			}
			continue
		}
		go handleVsockDial(ctx, conn)
	}
}

func handleVsockDial(ctx context.Context, conn net.Conn) {
	defer conn.Close()
	br := bufio.NewReader(conn)
	line, err := br.ReadString('\n')
	if err != nil {
		return
	}
	target := strings.TrimSpace(line)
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
	dialer := &net.Dialer{Timeout: 5 * time.Second}
	dst, err := dialer.DialContext(ctx, "tcp", net.JoinHostPort("127.0.0.1", strconv.Itoa(p)))
	if err != nil {
		_, _ = io.WriteString(conn, "ERR "+err.Error()+"\n")
		return
	}
	defer dst.Close()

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
	go func() {
		<-ctx.Done()
		_ = ln.Close()
	}()
	for {
		conn, err := ln.Accept()
		if err != nil {
			if ctx.Err() != nil {
				return ctx.Err()
			}
			continue
		}
		go func(c net.Conn) {
			_ = ServePTYConn(ctx, c)
		}(conn)
	}
}

// ServeVsockHostBridge listens on guest 127.0.0.1:<localPort> and tunnels every
// accepted connection over AF_VSOCK (CID=HOST, port=vsockPort) directly into
// host vzengine's VsockBridge -> providers HostBridge (replaces ssh -R!).
func ServeVsockHostBridge(ctx context.Context, localPort int, vsockPort uint32) error {
	ln, err := net.Listen("tcp", fmt.Sprintf("127.0.0.1:%d", localPort))
	if err != nil {
		return fmt.Errorf("listen guest hostbridge 127.0.0.1:%d: %w", localPort, err)
	}
	go func() {
		<-ctx.Done()
		_ = ln.Close()
	}()
	for {
		client, err := ln.Accept()
		if err != nil {
			if ctx.Err() != nil || errors.Is(err, net.ErrClosed) {
				return ctx.Err()
			}
			continue
		}
		go func(c net.Conn) {
			defer c.Close()
			upstream, dialErr := dialVsockHost(vsockPort)
			if dialErr != nil {
				return
			}
			defer upstream.Close()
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
