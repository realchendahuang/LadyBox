//go:build darwin

package vzengine

import (
	"bufio"
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net"
	"net/http"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/Code-Hex/vz/v3"
)

// VsockBridge manages native AF_VSOCK bidirectional streams on a running
// VZVirtualMachine:
//   - Host -> Guest: Dial(port) connects directly to guest ws-sessiond (9001 RPC, 9002 TCP dial)
//   - Guest -> Host: Listen(18970) forwards guest HostBridge requests directly to
//     a dynamically registered loopback target (zero SSH -R reverse tunnel!).
type VsockBridge struct {
	vm     *vz.VirtualMachine
	logger *slog.Logger

	mu            sync.RWMutex
	reverseTarget string
	reverseLn     *vz.VirtioSocketListener
	closed        bool
}

// NewVsockBridge creates a VsockBridge attached to vm and starts listening on
// VsockPortHostBridge (18970) for Guest -> Host reverse provider bridge traffic.
func NewVsockBridge(vm *vz.VirtualMachine, logger *slog.Logger) *VsockBridge {
	return &VsockBridge{
		vm:     vm,
		logger: logger,
	}
}

func (b *VsockBridge) socketDevice() (*vz.VirtioSocketDevice, error) {
	if b == nil || b.vm == nil {
		return nil, errors.New("vsock bridge not attached to VM")
	}
	devs := b.vm.SocketDevices()
	if len(devs) == 0 || devs[0] == nil {
		return nil, errors.New("VM has no virtio socket device")
	}
	return devs[0], nil
}

// Dial connects from the host directly to an AF_VSOCK listener port inside the guest.
func (b *VsockBridge) Dial(ctx context.Context, port uint32) (net.Conn, error) {
	dev, err := b.socketDevice()
	if err != nil {
		return nil, err
	}
	type dialResult struct {
		conn net.Conn
		err  error
	}
	ch := make(chan dialResult, 1)
	go func() {
		c, e := dev.Connect(port)
		ch <- dialResult{conn: c, err: e}
	}()
	select {
	case <-ctx.Done():
		go func() {
			if res := <-ch; res.conn != nil {
				_ = res.conn.Close()
			}
		}()
		return nil, ctx.Err()
	case res := <-ch:
		return res.conn, res.err
	}
}

// StartReverseListener starts listening on VsockPortHostBridge (18970) so guest
// ws-sessiond can forward 127.0.0.1:18970 traffic directly over AF_VSOCK into
// the host provider HostBridge without maintaining an ssh -R subprocess.
func (b *VsockBridge) StartReverseListener(ctx context.Context) error {
	dev, err := b.socketDevice()
	if err != nil {
		return err
	}
	ln, err := dev.Listen(VsockPortHostBridge)
	if err != nil {
		return fmt.Errorf("listen vsock port %d: %w", VsockPortHostBridge, err)
	}
	b.mu.Lock()
	if b.closed {
		b.mu.Unlock()
		_ = ln.Close()
		return nil
	}
	b.reverseLn = ln
	b.mu.Unlock()

	go func() {
		<-ctx.Done()
		_ = ln.Close()
	}()
	go func() {
		for {
			guestConn, err := ln.Accept()
			if err != nil {
				if ctx.Err() != nil {
					return
				}
				b.mu.RLock()
				closed := b.closed
				b.mu.RUnlock()
				if closed {
					return
				}
				if b.logger != nil {
					b.logger.Warn("vsock reverse listener accept error", "port", VsockPortHostBridge, "err", err)
				}
				time.Sleep(100 * time.Millisecond)
				continue
			}
			go b.forwardReverseConn(ctx, guestConn)
		}
	}()
	return nil
}

// SetReverseTarget configures the loopback host address (e.g. "127.0.0.1:54321")
// that incoming Guest -> Host vsock:18970 streams forward to. Passing "" closes
// forwarding fail-closed.
func (b *VsockBridge) SetReverseTarget(hostAddr string) error {
	trimmed := strings.TrimSpace(hostAddr)
	if trimmed != "" {
		host, portStr, err := net.SplitHostPort(trimmed)
		if err != nil {
			return fmt.Errorf("invalid reverse target %q: %w", trimmed, err)
		}
		if host != "127.0.0.1" && host != "::1" && host != "localhost" {
			return fmt.Errorf("reverse target host %q must be loopback", host)
		}
		p, err := strconv.Atoi(portStr)
		if err != nil || p < 1 || p > 65535 {
			return fmt.Errorf("invalid reverse target port %q", portStr)
		}
	}
	b.mu.Lock()
	b.reverseTarget = trimmed
	b.mu.Unlock()
	return nil
}

// ReverseTarget returns the active host loopback address for vsock:18970.
func (b *VsockBridge) ReverseTarget() string {
	b.mu.RLock()
	defer b.mu.RUnlock()
	return b.reverseTarget
}

func (b *VsockBridge) forwardReverseConn(ctx context.Context, guestConn net.Conn) {
	defer guestConn.Close()
	target := b.ReverseTarget()
	if target == "" {
		return
	}
	dialer := &net.Dialer{Timeout: 5 * time.Second}
	hostConn, err := dialer.DialContext(ctx, "tcp", target)
	if err != nil {
		if b.logger != nil {
			b.logger.Warn("vsock reverse dial to host target failed", "target", target, "err", err)
		}
		return
	}
	defer hostConn.Close()
	pipeBidirectional(guestConn, hostConn)
}

// Close tears down the vsock reverse listener.
func (b *VsockBridge) Close() {
	if b == nil {
		return
	}
	b.mu.Lock()
	b.closed = true
	b.reverseTarget = ""
	ln := b.reverseLn
	b.reverseLn = nil
	b.mu.Unlock()
	if ln != nil {
		_ = ln.Close()
	}
}

// HandleConnectHTTP serves POST /v1/vsock/connect?port=<N> on ha.sock using
// HTTP connection hijacking so any local LadyBox client (guestd, guestconn,
// KasmVNC, code-server proxy) can open a raw bidirectional AF_VSOCK stream
// directly into the guest with zero SSH overhead.
func (b *VsockBridge) HandleConnectHTTP(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	portNum, err := strconv.ParseUint(strings.TrimSpace(r.URL.Query().Get("port")), 10, 32)
	if err != nil || portNum == 0 {
		http.Error(w, "invalid vsock port", http.StatusBadRequest)
		return
	}
	dialCtx, cancel := context.WithTimeout(r.Context(), 5*time.Second)
	vsockConn, err := b.Dial(dialCtx, uint32(portNum))
	cancel()
	if err != nil {
		http.Error(w, "vsock dial failed: "+err.Error(), http.StatusBadGateway)
		return
	}
	hj, ok := w.(http.Hijacker)
	if !ok {
		_ = vsockConn.Close()
		http.Error(w, "hijacking unsupported", http.StatusInternalServerError)
		return
	}
	clientConn, bufRW, err := hj.Hijack()
	if err != nil {
		_ = vsockConn.Close()
		return
	}
	defer clientConn.Close()
	defer vsockConn.Close()

	_, _ = bufRW.WriteString("HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: ladybox-vsock\r\n\r\n")
	if err := bufRW.Flush(); err != nil {
		return
	}

	// Drain any buffered bytes sent by the client right after the upgrade request.
	if n := bufRW.Reader.Buffered(); n > 0 {
		if _, err := io.CopyN(vsockConn, bufRW.Reader, int64(n)); err != nil {
			return
		}
	}
	pipeBidirectional(clientConn, vsockConn)
}

const vsockCopyBufferSize = 128 << 10 // 128 KiB pooled relay buffer

var vsockCopyBufPool = sync.Pool{
	New: func() any {
		b := make([]byte, vsockCopyBufferSize)
		return &b
	},
}

func pipeBidirectional(a, b net.Conn) {
	var wg sync.WaitGroup
	wg.Add(2)
	cp := func(dst, src net.Conn) {
		defer wg.Done()
		bufPtr := vsockCopyBufPool.Get().(*[]byte)
		defer vsockCopyBufPool.Put(bufPtr)
		_, _ = io.CopyBuffer(dst, src, *bufPtr)
		if cw, ok := dst.(interface{ CloseWrite() error }); ok {
			_ = cw.CloseWrite()
		}
	}
	go cp(a, b)
	go cp(b, a)
	wg.Wait()
}

const vsockReaderBufferSize = 4096

var vsockReaderPool = sync.Pool{
	New: func() any {
		return bufio.NewReaderSize(nil, vsockReaderBufferSize)
	},
}

func acquireVsockReader(r io.Reader) *bufio.Reader {
	br := vsockReaderPool.Get().(*bufio.Reader)
	br.Reset(r)
	return br
}

func releaseVsockReader(br *bufio.Reader) {
	if br == nil {
		return
	}
	br.Reset(nil)
	vsockReaderPool.Put(br)
}

// DialVsockViaHASock opens a direct raw stream to guest AF_VSOCK port via ha.sock.
func DialVsockViaHASock(ctx context.Context, haSockPath string, port uint32) (net.Conn, error) {
	dialer := &net.Dialer{Timeout: 3 * time.Second}
	raw, err := dialer.DialContext(ctx, "unix", haSockPath)
	if err != nil {
		return nil, err
	}
	if deadline, ok := ctx.Deadline(); ok {
		_ = raw.SetDeadline(deadline)
	} else {
		_ = raw.SetDeadline(time.Now().Add(5 * time.Second))
	}
	req := fmt.Sprintf("POST /v1/vsock/connect?port=%d HTTP/1.1\r\nHost: vz-hostagent\r\nConnection: Upgrade\r\nUpgrade: ladybox-vsock\r\n\r\n", port)
	if _, err := io.WriteString(raw, req); err != nil {
		_ = raw.Close()
		return nil, err
	}
	br := acquireVsockReader(raw)
	resp, err := http.ReadResponse(br, nil)
	if err != nil {
		releaseVsockReader(br)
		_ = raw.Close()
		return nil, err
	}
	if resp.StatusCode != http.StatusSwitchingProtocols {
		body, _ := io.ReadAll(io.LimitReader(resp.Body, 4096))
		_ = resp.Body.Close()
		releaseVsockReader(br)
		_ = raw.Close()
		return nil, fmt.Errorf("vsock connect port %d rejected (%d): %s", port, resp.StatusCode, strings.TrimSpace(string(body)))
	}
	_ = resp.Body.Close()
	_ = raw.SetDeadline(time.Time{})
	return newBufferedConn(raw, br, true), nil
}

// DialGuestTCPViaVsock opens a direct stream to guest loopback address (e.g.
// "127.0.0.1:18443") via native AF_VSOCK port 9002 (ws-sessiond TCP dialer),
// bypassing SSH encryption and multiplexing completely.
func DialGuestTCPViaVsock(ctx context.Context, haSockPath, guestAddr string) (net.Conn, error) {
	conn, err := DialVsockViaHASock(ctx, haSockPath, VsockPortDial)
	if err != nil {
		return nil, err
	}
	if deadline, ok := ctx.Deadline(); ok {
		_ = conn.SetDeadline(deadline)
	} else {
		_ = conn.SetDeadline(time.Now().Add(5 * time.Second))
	}
	if _, err := io.WriteString(conn, strings.TrimSpace(guestAddr)+"\n"); err != nil {
		_ = conn.Close()
		return nil, err
	}
	br := acquireVsockReader(conn)
	line, err := br.ReadString('\n')
	if err != nil {
		releaseVsockReader(br)
		_ = conn.Close()
		return nil, err
	}
	line = strings.TrimSpace(line)
	if line != "OK" {
		releaseVsockReader(br)
		_ = conn.Close()
		return nil, fmt.Errorf("guest vsock dial %s failed: %s", guestAddr, line)
	}
	_ = conn.SetDeadline(time.Time{})
	return newBufferedConn(conn, br, true), nil
}

type vsockHASockContextKey struct{}

var vsockControlHTTPClient = &http.Client{
	Timeout: 5 * time.Second,
	Transport: &http.Transport{
		MaxIdleConns:        8,
		MaxIdleConnsPerHost: 2,
		IdleConnTimeout:     30 * time.Second,
		DialContext: func(dialCtx context.Context, _, _ string) (net.Conn, error) {
			sockPath, _ := dialCtx.Value(vsockHASockContextKey{}).(string)
			if sockPath == "" {
				return nil, errors.New("missing ha.sock path in request context")
			}
			return (&net.Dialer{Timeout: 2 * time.Second}).DialContext(dialCtx, "unix", sockPath)
		},
	},
}

func vsockControlEndpointURL(haSockPath, requestPath string) string {
	sum := sha256.Sum256([]byte(haSockPath))
	return "http://" + hex.EncodeToString(sum[:16]) + ".vz-hostagent" + requestPath
}

// SetVsockReverseTarget updates the host target for Guest->Host vsock:18970 via ha.sock.
func SetVsockReverseTarget(ctx context.Context, haSockPath, hostAddr string) error {
	payload, err := json.Marshal(struct {
		HostAddr string `json:"host_addr"`
	}{HostAddr: hostAddr})
	if err != nil {
		return err
	}
	reqCtx := context.WithValue(ctx, vsockHASockContextKey{}, haSockPath)
	req, err := http.NewRequestWithContext(reqCtx, http.MethodPost, vsockControlEndpointURL(haSockPath, "/v1/vsock/reverse-target"), bytes.NewReader(payload))
	if err != nil {
		return err
	}
	req.Host = "vz-hostagent"
	req.Header.Set("Content-Type", "application/json")
	resp, err := vsockControlHTTPClient.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		body, _ := io.ReadAll(io.LimitReader(resp.Body, 4096))
		return fmt.Errorf("set vsock reverse target failed (%d): %s", resp.StatusCode, strings.TrimSpace(string(body)))
	}
	_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 4096))
	return nil
}

type bufferedConn struct {
	net.Conn
	direct atomic.Bool
	mu     sync.Mutex
	r      *bufio.Reader
	pooled bool
}

func newBufferedConn(conn net.Conn, br *bufio.Reader, pooled bool) *bufferedConn {
	if bc, ok := conn.(*bufferedConn); ok && bc.direct.Load() {
		conn = bc.Conn
	}
	if br == nil || br.Buffered() == 0 {
		if pooled && br != nil {
			releaseVsockReader(br)
		}
		c := &bufferedConn{Conn: conn}
		c.direct.Store(true)
		return c
	}
	return &bufferedConn{
		Conn:   conn,
		r:      br,
		pooled: pooled,
	}
}

func (c *bufferedConn) releaseReaderLocked() {
	if c.r != nil {
		if c.pooled {
			releaseVsockReader(c.r)
		} else {
			c.r.Reset(nil)
		}
		c.r = nil
		c.pooled = false
	}
	c.direct.Store(true)
}

func (c *bufferedConn) Read(p []byte) (int, error) {
	if c.direct.Load() {
		return c.Conn.Read(p)
	}
	if len(p) == 0 {
		return 0, nil
	}
	c.mu.Lock()
	if c.r == nil {
		c.mu.Unlock()
		return c.Conn.Read(p)
	}
	if c.r.Buffered() == 0 {
		c.releaseReaderLocked()
		c.mu.Unlock()
		return c.Conn.Read(p)
	}
	// Because c.r.Buffered() > 0 and len(p) > 0, bufio.Reader.Read copies strictly
	// from its internal buffer slice without blocking on c.Conn.Read.
	n, err := c.r.Read(p)
	if c.r.Buffered() == 0 {
		c.releaseReaderLocked()
	}
	c.mu.Unlock()
	return n, err
}

func (c *bufferedConn) Close() error {
	err := c.Conn.Close()
	c.mu.Lock()
	c.releaseReaderLocked()
	c.mu.Unlock()
	return err
}

func (c *bufferedConn) CloseWrite() error {
	if cw, ok := c.Conn.(interface{ CloseWrite() error }); ok {
		return cw.CloseWrite()
	}
	return errors.ErrUnsupported
}
