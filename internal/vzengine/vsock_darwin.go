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
	"os"
	"path/filepath"
	"runtime"
	"runtime/cgo"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"
	"unsafe"

	"github.com/Code-Hex/vz/v3"
	"golang.org/x/sys/unix"
)

const (
	vsockFDPassReqHeader    = "X-Vsock-FD-Pass" //nolint:gosec // HTTP header name for SCM_RIGHTS FD passing, not a credential.
	vsockFDPassRespHeader   = "X-Vsock-FD"      //nolint:gosec // HTTP header name for SCM_RIGHTS FD passing, not a credential.
	vsockFDPassRespMode     = "scm-rights"
	maxReverseConns         = 256
	reverseLimitLogInterval = 5 * time.Second
)

// VsockBridge manages native AF_VSOCK bidirectional streams on a running
// VZVirtualMachine:
//   - Host -> Guest: DialFD/Dial(port) connects directly to guest ws-sessiond
//     (9001 RPC, 9002 TCP dial, 9003 PTY) with CGo atomic FD takeover + SCM_RIGHTS
//     zero-relay FD passing over ha.sock.
//   - Guest -> Host: Listens on multiple vsock ports (18970 HostBridge, 18961
//     MaintBridge) and forwards each port independently to its registered loopback target.
type VsockBridge struct {
	vm     *vz.VirtualMachine
	logger *slog.Logger

	// dialFDFn is an optional test hook supplying raw socketpair FDs without a live VZ VM.
	dialFDFn func(ctx context.Context, port uint32) (int, error)

	// Optional unexported CGo test seams; nil in production.
	startConnectFn          func(vmPtr, queuePtr unsafe.Pointer, port uint32) *vsockDialState
	bindListenerPortFn      func(vmPtr, queuePtr, listenerPtr unsafe.Pointer, port uint32) error
	teardownListenerFn      func(vmPtr, queuePtr, listenerPtr, delegatePtr unsafe.Pointer, ports []uint32, handle cgo.Handle)
	releaseHandlesFn        func(vmPtr, queuePtr unsafe.Pointer)
	maxReverseConnsOverride int

	mu                  sync.RWMutex
	ctx                 context.Context
	cancel              context.CancelFunc
	stopListenerCancel  func() bool
	vmPtr               unsafe.Pointer
	queuePtr            unsafe.Pointer
	listenerPtr         unsafe.Pointer
	delegatePtr         unsafe.Pointer
	listenerHandle      cgo.Handle
	listeningPorts      map[uint32]struct{}
	reverseTargets      map[uint32]string
	legacyLn            map[uint32]*vz.VirtioSocketListener
	activeReverseSlots  int
	activeReverseConns  map[net.Conn]struct{}
	lastReverseLimitLog time.Time
	reverseDroppedSince int64
	closed              bool
}

// NewVsockBridge creates a VsockBridge attached to vm.
func NewVsockBridge(vm *vz.VirtualMachine, logger *slog.Logger) *VsockBridge {
	ctx, cancel := context.WithCancel(context.Background())
	return &VsockBridge{
		vm:                 vm,
		logger:             logger,
		ctx:                ctx,
		cancel:             cancel,
		listeningPorts:     make(map[uint32]struct{}),
		reverseTargets:     make(map[uint32]string),
		legacyLn:           make(map[uint32]*vz.VirtioSocketListener),
		activeReverseConns: make(map[net.Conn]struct{}),
	}
}

func newVsockBridgeWithHandles(vm *vz.VirtualMachine, vmPtr, queuePtr unsafe.Pointer, logger *slog.Logger) *VsockBridge {
	b := NewVsockBridge(vm, logger)
	if vmPtr != nil && queuePtr != nil {
		cgoRetainVsockHandles(vmPtr, queuePtr)
		b.vmPtr = vmPtr
		b.queuePtr = queuePtr
		runtime.SetFinalizer(b, func(v *VsockBridge) { v.Close() })
	}
	return b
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

func (b *VsockBridge) canDialFD() bool {
	if b == nil {
		return false
	}
	if b.dialFDFn != nil {
		return true
	}
	b.mu.RLock()
	ok := !b.closed && b.vmPtr != nil && b.queuePtr != nil
	b.mu.RUnlock()
	return ok
}

func (b *VsockBridge) startConnect(vmPtr, queuePtr unsafe.Pointer, port uint32) *vsockDialState {
	if b.startConnectFn != nil {
		return b.startConnectFn(vmPtr, queuePtr, port)
	}
	return cgoStartVsockConnect(vmPtr, queuePtr, port)
}

func (b *VsockBridge) bindListenerPort(vmPtr, queuePtr, listenerPtr unsafe.Pointer, port uint32) error {
	if b.bindListenerPortFn != nil {
		return b.bindListenerPortFn(vmPtr, queuePtr, listenerPtr, port)
	}
	return cgoBindVsockListenerPort(vmPtr, queuePtr, listenerPtr, port)
}

func (b *VsockBridge) teardownListener(vmPtr, queuePtr, listenerPtr, delegatePtr unsafe.Pointer, ports []uint32, handle cgo.Handle) {
	if b.teardownListenerFn != nil {
		b.teardownListenerFn(vmPtr, queuePtr, listenerPtr, delegatePtr, ports, handle)
		return
	}
	cgoTeardownVsockListener(vmPtr, queuePtr, listenerPtr, delegatePtr, ports, handle)
}

func (b *VsockBridge) releaseHandles(vmPtr, queuePtr unsafe.Pointer) {
	if b.releaseHandlesFn != nil {
		b.releaseHandlesFn(vmPtr, queuePtr)
		return
	}
	cgoReleaseVsockHandles(vmPtr, queuePtr)
}

// DialFD opens an AF_VSOCK connection to guest port and returns an owned
// close-on-exec file descriptor (atomically detaching VZVirtioSocketConnection's
// internal _fd via [conn close] to eliminate go-vz GC double-close).
func (b *VsockBridge) DialFD(ctx context.Context, port uint32) (int, error) {
	if b == nil {
		return -1, errors.New("vsock bridge unavailable")
	}
	if b.dialFDFn != nil {
		return b.dialFDFn(ctx, port)
	}
	if err := ctx.Err(); err != nil {
		return -1, err
	}
	b.mu.RLock()
	if b.closed {
		b.mu.RUnlock()
		return -1, errors.New("vsock bridge closed")
	}
	if b.vmPtr == nil || b.queuePtr == nil {
		b.mu.RUnlock()
		return -1, errors.New("vsock native CGo handles unavailable")
	}
	// Hold b.mu.RLock across the non-blocking retain + dispatch_async enqueue
	// so Close() cannot release vmPtr/queuePtr before lbvzVsockConnectToPort runs.
	bridgeCtx := b.bridgeContextLocked()
	st := b.startConnect(b.vmPtr, b.queuePtr, port)
	b.mu.RUnlock()
	fd, err := waitVsockDialStateWithBridge(ctx, bridgeCtx, st)
	runtime.KeepAlive(b)
	return fd, err
}

func fdToNetConn(fd int) (net.Conn, error) {
	if fd < 0 {
		return nil, errors.New("invalid vsock file descriptor")
	}
	f := os.NewFile(uintptr(fd), "vsock-conn")
	if f == nil {
		_ = unix.Close(fd)
		return nil, errors.New("failed to wrap vsock file descriptor")
	}
	conn, err := net.FileConn(f)
	_ = f.Close()
	if err != nil {
		return nil, err
	}
	return conn, nil
}

// Dial connects from the host directly to an AF_VSOCK listener port inside the guest.
func (b *VsockBridge) Dial(ctx context.Context, port uint32) (net.Conn, error) {
	if b != nil && b.canDialFD() {
		fd, err := b.DialFD(ctx, port)
		if err != nil {
			return nil, err
		}
		return fdToNetConn(fd)
	}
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

var defaultReverseVsockPorts = []uint32{
	VsockPortHostBridge,
	VsockPortMaintBridge,
	VsockPortBrowserOpen,
}

// StartReverseListener starts listening on VsockPortHostBridge (18970) and
// VsockPortMaintBridge (18961) so guest ws-sessiond can tunnel loopback traffic
// directly over AF_VSOCK into independent host bridges without ssh -R.
func (b *VsockBridge) StartReverseListener(ctx context.Context) error {
	if b == nil {
		return errors.New("vsock bridge unavailable")
	}
	b.mu.Lock()
	if b.closed {
		b.mu.Unlock()
		return nil
	}
	if b.listenerPtr != nil || len(b.legacyLn) > 0 {
		b.mu.Unlock()
		return nil
	}
	if b.vmPtr != nil && b.queuePtr != nil {
		lnPtr, delPtr, handle, err := cgoCreateVsockListener(b)
		if err != nil {
			b.mu.Unlock()
			return err
		}
		bound := make([]uint32, 0, len(defaultReverseVsockPorts))
		for _, port := range defaultReverseVsockPorts {
			if bindErr := b.bindListenerPort(b.vmPtr, b.queuePtr, lnPtr, port); bindErr != nil {
				b.teardownListener(b.vmPtr, b.queuePtr, lnPtr, delPtr, bound, handle)
				b.mu.Unlock()
				return fmt.Errorf("listen vsock port %d: %w", port, bindErr)
			}
			bound = append(bound, port)
		}
		b.listenerPtr = lnPtr
		b.delegatePtr = delPtr
		b.listenerHandle = handle
		if b.listeningPorts == nil {
			b.listeningPorts = make(map[uint32]struct{}, len(bound))
		}
		for _, p := range bound {
			b.listeningPorts[p] = struct{}{}
		}
		b.stopListenerCancel = context.AfterFunc(ctx, func() {
			b.Close()
		})
		b.mu.Unlock()
		return nil
	}
	b.mu.Unlock()

	// Fallback path when CGo handles were not captured.
	dev, err := b.socketDevice()
	if err != nil {
		return err
	}
	for _, port := range defaultReverseVsockPorts {
		ln, listenErr := dev.Listen(port)
		if listenErr != nil {
			return fmt.Errorf("listen vsock port %d: %w", port, listenErr)
		}
		b.mu.Lock()
		if b.closed {
			b.mu.Unlock()
			_ = ln.Close()
			return nil
		}
		b.legacyLn[port] = ln
		b.listeningPorts[port] = struct{}{}
		b.mu.Unlock()

		p := port
		go func() {
			<-ctx.Done()
			_ = ln.Close()
		}()
		go func() {
			for {
				guestConn, acceptErr := ln.Accept()
				if acceptErr != nil {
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
						b.logger.Warn("vsock reverse listener accept error", "port", p, "err", acceptErr)
					}
					time.Sleep(100 * time.Millisecond)
					continue
				}
				go b.forwardReverseConnForPort(ctx, p, guestConn)
			}
		}()
	}
	return nil
}

func validateReverseHostAddr(hostAddr string) (string, error) {
	trimmed := strings.TrimSpace(hostAddr)
	if trimmed == "" {
		return "", nil
	}
	host, portStr, err := net.SplitHostPort(trimmed)
	if err != nil {
		return "", fmt.Errorf("invalid reverse target %q: %w", trimmed, err)
	}
	if host != "127.0.0.1" && host != "::1" && host != "localhost" {
		return "", fmt.Errorf("reverse target host %q must be loopback", host)
	}
	p, err := strconv.Atoi(portStr)
	if err != nil || p < 1 || p > 65535 {
		return "", fmt.Errorf("invalid reverse target port %q", portStr)
	}
	return trimmed, nil
}

// SetReverseTarget configures the loopback host address (e.g. "127.0.0.1:54321")
// that incoming Guest -> Host vsock:18970 streams forward to. Passing "" closes
// forwarding fail-closed without disturbing other reverse ports (e.g. 18961).
func (b *VsockBridge) SetReverseTarget(hostAddr string) error {
	return b.SetReverseTargetForPort(VsockPortHostBridge, hostAddr)
}

// SetReverseTargetForPort configures the loopback host address for a specific
// Guest -> Host AF_VSOCK port (e.g. 18970 HostBridge or 18961 MaintBridge).
func (b *VsockBridge) SetReverseTargetForPort(vsockPort uint32, hostAddr string) error {
	if b == nil {
		return errors.New("vsock bridge unavailable")
	}
	if vsockPort == 0 {
		return errors.New("invalid vsock reverse port 0")
	}
	trimmed, err := validateReverseHostAddr(hostAddr)
	if err != nil {
		return err
	}

	b.mu.Lock()
	defer b.mu.Unlock()
	if b.reverseTargets == nil {
		b.reverseTargets = make(map[uint32]string)
	}
	if trimmed == "" {
		delete(b.reverseTargets, vsockPort)
	} else {
		b.reverseTargets[vsockPort] = trimmed
	}
	if trimmed != "" && !b.closed && b.listenerPtr != nil && b.vmPtr != nil && b.queuePtr != nil {
		if b.listeningPorts == nil {
			b.listeningPorts = make(map[uint32]struct{})
		}
		if _, exists := b.listeningPorts[vsockPort]; !exists {
			if bindErr := b.bindListenerPort(b.vmPtr, b.queuePtr, b.listenerPtr, vsockPort); bindErr == nil {
				b.listeningPorts[vsockPort] = struct{}{}
			}
		}
	}
	return nil
}

// ReverseTarget returns the active host loopback address for VsockPortHostBridge (18970).
func (b *VsockBridge) ReverseTarget() string {
	return b.ReverseTargetForPort(VsockPortHostBridge)
}

// ReverseTargetForPort returns the active host loopback address for vsockPort.
func (b *VsockBridge) ReverseTargetForPort(vsockPort uint32) string {
	if b == nil {
		return ""
	}
	b.mu.RLock()
	defer b.mu.RUnlock()
	return b.reverseTargets[vsockPort]
}

// ReverseTargets returns a snapshot copy of all active vsock reverse port mappings.
func (b *VsockBridge) ReverseTargets() map[uint32]string {
	out := make(map[uint32]string)
	if b == nil {
		return out
	}
	b.mu.RLock()
	defer b.mu.RUnlock()
	for port, addr := range b.reverseTargets {
		if addr != "" {
			out[port] = addr
		}
	}
	return out
}

func (b *VsockBridge) reverseConnLimit() int {
	if b != nil && b.maxReverseConnsOverride > 0 {
		return b.maxReverseConnsOverride
	}
	return maxReverseConns
}

func (b *VsockBridge) bridgeContextLocked() context.Context {
	if b != nil && b.ctx != nil {
		return b.ctx
	}
	return context.Background()
}

func (b *VsockBridge) acquireReverseSlot(vsockPort uint32) (context.Context, string, bool) {
	if b == nil {
		return nil, "", false
	}
	b.mu.Lock()
	if b.closed {
		b.mu.Unlock()
		return nil, "", false
	}
	target := b.reverseTargets[vsockPort]
	if target == "" {
		b.mu.Unlock()
		return nil, "", false
	}
	limit := b.reverseConnLimit()
	if b.activeReverseSlots >= limit {
		b.reverseDroppedSince++
		now := time.Now()
		shouldLog := b.lastReverseLimitLog.IsZero() || now.Sub(b.lastReverseLimitLog) >= reverseLimitLogInterval
		var dropped int64
		if shouldLog {
			dropped = b.reverseDroppedSince
			b.reverseDroppedSince = 0
			b.lastReverseLimitLog = now
		}
		b.mu.Unlock()
		if shouldLog && b.logger != nil {
			b.logger.Warn("vsock reverse connection limit reached; rejecting incoming connection",
				"vsock_port", vsockPort,
				"limit", limit,
				"dropped", dropped,
			)
		}
		return nil, "", false
	}
	b.activeReverseSlots++
	bridgeCtx := b.bridgeContextLocked()
	b.mu.Unlock()
	return bridgeCtx, target, true
}

func (b *VsockBridge) releaseReverseSlot() {
	if b == nil {
		return
	}
	b.mu.Lock()
	if b.activeReverseSlots > 0 {
		b.activeReverseSlots--
	}
	b.mu.Unlock()
}

func (b *VsockBridge) trackReverseConn(c net.Conn) bool {
	if b == nil || c == nil {
		return false
	}
	b.mu.Lock()
	if b.closed {
		b.mu.Unlock()
		return false
	}
	if b.activeReverseConns == nil {
		b.activeReverseConns = make(map[net.Conn]struct{})
	}
	b.activeReverseConns[c] = struct{}{}
	b.mu.Unlock()
	return true
}

func (b *VsockBridge) untrackReverseConn(c net.Conn) {
	if b == nil || c == nil {
		return
	}
	b.mu.Lock()
	delete(b.activeReverseConns, c)
	b.mu.Unlock()
}

func (b *VsockBridge) acceptReverseFD(vsockPort uint32, dupFD int) {
	if dupFD < 0 {
		return
	}
	bridgeCtx, target, ok := b.acquireReverseSlot(vsockPort)
	if !ok {
		_ = unix.Close(dupFD)
		return
	}
	go b.runReverseFDWithSlot(bridgeCtx, vsockPort, target, dupFD)
}

func (b *VsockBridge) forwardReverseFD(vsockPort uint32, dupFD int) {
	if dupFD < 0 {
		return
	}
	bridgeCtx, target, ok := b.acquireReverseSlot(vsockPort)
	if !ok {
		_ = unix.Close(dupFD)
		return
	}
	b.runReverseFDWithSlot(bridgeCtx, vsockPort, target, dupFD)
}

func (b *VsockBridge) runReverseFDWithSlot(ctx context.Context, vsockPort uint32, target string, dupFD int) {
	defer b.releaseReverseSlot()
	guestConn, err := fdToNetConn(dupFD)
	if err != nil {
		return
	}
	b.forwardReverseConnToAddr(ctx, vsockPort, target, guestConn)
}

func (b *VsockBridge) forwardReverseConnForPort(ctx context.Context, vsockPort uint32, guestConn net.Conn) {
	bridgeCtx, target, ok := b.acquireReverseSlot(vsockPort)
	if !ok {
		_ = guestConn.Close()
		return
	}
	defer b.releaseReverseSlot()
	if ctx == nil {
		ctx = bridgeCtx
	} else if bridgeCtx != nil && ctx != bridgeCtx {
		var cancel context.CancelFunc
		ctx, cancel = context.WithCancel(ctx)
		defer cancel()
		stopBridge := context.AfterFunc(bridgeCtx, cancel)
		defer stopBridge()
	}
	b.forwardReverseConnToAddr(ctx, vsockPort, target, guestConn)
}

func (b *VsockBridge) forwardReverseConnToAddr(ctx context.Context, vsockPort uint32, target string, guestConn net.Conn) {
	defer guestConn.Close()
	if !b.trackReverseConn(guestConn) {
		return
	}
	defer b.untrackReverseConn(guestConn)

	stopGuest := context.AfterFunc(ctx, func() {
		_ = guestConn.Close()
	})
	defer stopGuest()

	dialer := &net.Dialer{Timeout: 5 * time.Second}
	hostConn, err := dialer.DialContext(ctx, "tcp", target)
	if err != nil {
		if b.logger != nil && ctx.Err() == nil {
			b.logger.Warn("vsock reverse dial to host target failed", "vsock_port", vsockPort, "target", target, "err", err)
		}
		return
	}
	defer hostConn.Close()
	if !b.trackReverseConn(hostConn) {
		return
	}
	defer b.untrackReverseConn(hostConn)

	stopHost := context.AfterFunc(ctx, func() {
		_ = hostConn.Close()
	})
	defer stopHost()

	pipeBidirectional(guestConn, hostConn)
}

// Close tears down all vsock reverse listeners, cancels active reverse streams,
// and releases retained VM handles.
func (b *VsockBridge) Close() {
	if b == nil {
		return
	}
	b.mu.Lock()
	if b.closed {
		b.mu.Unlock()
		return
	}
	b.closed = true
	cancel := b.cancel
	stopListenerCancel := b.stopListenerCancel
	b.stopListenerCancel = nil
	activeConns := make([]net.Conn, 0, len(b.activeReverseConns))
	for c := range b.activeReverseConns {
		activeConns = append(activeConns, c)
	}
	clear(b.activeReverseConns)
	clear(b.reverseTargets)
	vmPtr, queuePtr := b.vmPtr, b.queuePtr
	b.vmPtr, b.queuePtr = nil, nil
	lnPtr, delPtr, handle := b.listenerPtr, b.delegatePtr, b.listenerHandle
	b.listenerPtr, b.delegatePtr, b.listenerHandle = nil, nil, 0
	ports := make([]uint32, 0, len(b.listeningPorts))
	for p := range b.listeningPorts {
		ports = append(ports, p)
	}
	clear(b.listeningPorts)
	legacy := b.legacyLn
	b.legacyLn = nil
	b.mu.Unlock()

	if stopListenerCancel != nil {
		stopListenerCancel()
	}
	if cancel != nil {
		cancel()
	}
	for _, c := range activeConns {
		if c != nil {
			_ = c.Close()
		}
	}
	for _, ln := range legacy {
		if ln != nil {
			_ = ln.Close()
		}
	}
	if lnPtr != nil || delPtr != nil || handle != 0 {
		b.teardownListener(vmPtr, queuePtr, lnPtr, delPtr, ports, handle)
	}
	if vmPtr != nil || queuePtr != nil {
		b.releaseHandles(vmPtr, queuePtr)
	}
}

func extractUnixConn(c net.Conn) (*net.UnixConn, bool) {
	for c != nil {
		if uc, ok := c.(*net.UnixConn); ok {
			return uc, true
		}
		u, ok := c.(interface{ Unwrap() net.Conn })
		if !ok {
			return nil, false
		}
		c = u.Unwrap()
	}
	return nil, false
}

// HandleConnectHTTP serves POST /v1/vsock/connect?port=<N> on ha.sock.
// When the client sends `X-Vsock-FD-Pass: 1` over a Unix domain socket, it
// transfers the raw vsock FD via SCM_RIGHTS and immediately closes both the
// dup'd FD and ha.sock connection (0 resident goroutines / 0 resident FDs in
// vz-hostagent). For legacy clients or non-Unix test connections, it seamlessly
// falls back to HTTP 101 bidirectional stream relay.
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
	wantsFDPass := strings.TrimSpace(r.Header.Get(vsockFDPassReqHeader)) == "1"
	dialCtx, cancel := context.WithTimeout(r.Context(), 5*time.Second)

	if wantsFDPass && b.canDialFD() {
		dupFD, dialErr := b.DialFD(dialCtx, uint32(portNum))
		cancel()
		if dialErr != nil {
			http.Error(w, "vsock dial failed: "+dialErr.Error(), http.StatusBadGateway)
			return
		}
		hj, ok := w.(http.Hijacker)
		if !ok {
			_ = unix.Close(dupFD)
			http.Error(w, "hijacking unsupported", http.StatusInternalServerError)
			return
		}
		clientConn, bufRW, hjErr := hj.Hijack()
		if hjErr != nil {
			_ = unix.Close(dupFD)
			return
		}
		if unixConn, isUnix := extractUnixConn(clientConn); isUnix {
			_ = clientConn.SetWriteDeadline(time.Now().Add(5 * time.Second))
			_, _ = bufRW.WriteString("HTTP/1.1 200 OK\r\n" + vsockFDPassRespHeader + ": " + vsockFDPassRespMode + "\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
			passed := false
			if flushErr := bufRW.Flush(); flushErr == nil {
				rights := unix.UnixRights(dupFD)
				if _, _, sendErr := unixConn.WriteMsgUnix([]byte{1}, rights, nil); sendErr == nil {
					passed = true
				}
			}
			if passed {
				// macOS XNU uipc_detach/unp_gc caveat: keep dupFD and sender socket open
				// until the client receives SCM_RIGHTS and closes ha.sock (<10µs, bounded to 2s),
				// then immediately close both so vz-hostagent retains 0 FDs and 0 goroutines.
				_ = clientConn.SetReadDeadline(time.Now().Add(2 * time.Second))
				var ack [1]byte
				_, _ = clientConn.Read(ack[:])
			}
			_ = unix.Close(dupFD)
			_ = clientConn.Close()
			return
		}

		// Non-Unix hijacked connection (e.g. TCP httptest server): smoothly fall back to 101 relay.
		vsockConn, wrapErr := fdToNetConn(dupFD)
		if wrapErr != nil {
			_ = clientConn.Close()
			return
		}
		serveHijackedRelay(clientConn, bufRW, vsockConn)
		return
	}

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
	serveHijackedRelay(clientConn, bufRW, vsockConn)
}

func serveHijackedRelay(clientConn net.Conn, bufRW *bufio.ReadWriter, vsockConn net.Conn) {
	serveHijackedRelayWithUpgrade(clientConn, bufRW, vsockConn, "ladybox-vsock")
}

func serveHijackedRelayWithUpgrade(clientConn net.Conn, bufRW *bufio.ReadWriter, upstreamConn net.Conn, protocol string) {
	defer clientConn.Close()
	defer upstreamConn.Close()

	_, _ = bufRW.WriteString("HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: " + protocol + "\r\n\r\n")
	if err := bufRW.Flush(); err != nil {
		return
	}
	// Drain any buffered bytes sent by the client right after the upgrade request.
	if n := bufRW.Reader.Buffered(); n > 0 {
		if _, err := io.CopyN(upstreamConn, bufRW.Reader, int64(n)); err != nil {
			return
		}
	}
	pipeBidirectional(clientConn, upstreamConn)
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

func receiveVsockSCMFD(unixConn *net.UnixConn) (int, error) {
	var msg [16]byte
	oob := make([]byte, unix.CmsgSpace(4*4))
	n, oobn, flags, _, err := unixConn.ReadMsgUnix(msg[:], oob)

	var receivedFDs []int
	if oobn > 0 && oobn <= len(oob) {
		if scms, parseErr := unix.ParseSocketControlMessage(oob[:oobn]); parseErr == nil {
			for i := range scms {
				if fds, rightsErr := unix.ParseUnixRights(&scms[i]); rightsErr == nil {
					for _, fd := range fds {
						if fd >= 0 {
							unix.CloseOnExec(fd)
							receivedFDs = append(receivedFDs, fd)
						}
					}
				}
			}
		}
	}
	closeAll := func(fds []int) {
		for _, fd := range fds {
			_ = unix.Close(fd)
		}
	}

	if err != nil {
		closeAll(receivedFDs)
		return -1, fmt.Errorf("read vsock SCM_RIGHTS fd: %w", err)
	}
	if flags&unix.MSG_CTRUNC != 0 {
		closeAll(receivedFDs)
		return -1, errors.New("vsock SCM_RIGHTS control message truncated")
	}
	if n == 0 || len(receivedFDs) == 0 {
		closeAll(receivedFDs)
		return -1, errors.New("vsock SCM_RIGHTS missing file descriptor")
	}
	if len(receivedFDs) > 1 {
		closeAll(receivedFDs[1:])
	}
	return receivedFDs[0], nil
}

// DialVsockViaHASock opens a direct raw stream to guest AF_VSOCK port via ha.sock,
// negotiating zero-relay SCM_RIGHTS FD passing when supported and falling back to
// HTTP 101 stream relay for legacy servers or non-Unix test transports.
func DialVsockViaHASock(ctx context.Context, haSockPath string, port uint32) (net.Conn, error) {
	dialer := &net.Dialer{Timeout: 3 * time.Second}
	raw, err := dialer.DialContext(ctx, "unix", haSockPath)
	if err != nil {
		return nil, err
	}
	return dialVsockOverConn(ctx, raw, port)
}

func dialVsockOverConn(ctx context.Context, raw net.Conn, port uint32) (net.Conn, error) {
	if deadline, ok := ctx.Deadline(); ok {
		_ = raw.SetDeadline(deadline)
	} else {
		_ = raw.SetDeadline(time.Now().Add(5 * time.Second))
	}
	req := fmt.Sprintf(
		"POST /v1/vsock/connect?port=%d HTTP/1.1\r\nHost: vz-hostagent\r\n%s: 1\r\nConnection: Upgrade\r\nUpgrade: ladybox-vsock\r\n\r\n",
		port, vsockFDPassReqHeader,
	)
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

	// Fast path: zero-relay SCM_RIGHTS FD transfer over ha.sock.
	if resp.StatusCode == http.StatusOK && strings.EqualFold(strings.TrimSpace(resp.Header.Get(vsockFDPassRespHeader)), vsockFDPassRespMode) {
		_ = resp.Body.Close()
		releaseVsockReader(br)
		unixConn, isUnix := extractUnixConn(raw)
		if !isUnix {
			_ = raw.Close()
			return nil, errors.New("vsock SCM_RIGHTS response received on non-unix connection")
		}
		fd, fdErr := receiveVsockSCMFD(unixConn)
		_ = raw.Close()
		if fdErr != nil {
			return nil, fdErr
		}
		vsockConn, wrapErr := fdToNetConn(fd)
		if wrapErr != nil {
			return nil, wrapErr
		}
		_ = vsockConn.SetDeadline(time.Time{})
		return vsockConn, nil
	}

	// Fallback path: legacy HTTP 101 Switching Protocols stream relay.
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

func resolveHASockPath(instDirOrSock string) string {
	trimmed := strings.TrimSpace(instDirOrSock)
	if trimmed == "" {
		return ""
	}
	if strings.HasSuffix(trimmed, ".sock") {
		return trimmed
	}
	if info, err := os.Stat(trimmed); err == nil {
		if info.IsDir() {
			return filepath.Join(trimmed, HostAgentSock)
		}
		if info.Mode()&os.ModeSocket != 0 {
			return trimmed
		}
	}
	return filepath.Join(trimmed, HostAgentSock)
}

// SetVsockReverseTarget updates the host target for Guest->Host vsock:18970 via ha.sock.
func SetVsockReverseTarget(ctx context.Context, haSockPath, hostAddr string) error {
	return SetVsockReverseTargetForPortContext(ctx, haSockPath, VsockPortHostBridge, hostAddr)
}

// SetVsockReverseTargetForPort updates the host loopback target for a specific
// Guest->Host AF_VSOCK port (e.g. VsockPortMaintBridge = 18961 or
// VsockPortHostBridge = 18970) without overwriting other ports.
// Accepts either an instance directory path or a direct ha.sock path.
func SetVsockReverseTargetForPort(instDir string, vsockPort uint32, target string) error {
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	return SetVsockReverseTargetForPortContext(ctx, instDir, vsockPort, target)
}

// SetVsockReverseTargetForPortContext updates the host loopback target for vsockPort with ctx.
func SetVsockReverseTargetForPortContext(ctx context.Context, instDirOrSock string, vsockPort uint32, target string) error {
	if vsockPort == 0 {
		return errors.New("invalid vsock reverse port 0")
	}
	haSockPath := resolveHASockPath(instDirOrSock)
	if haSockPath == "" {
		return errors.New("missing instance directory or ha.sock path")
	}
	payload, err := json.Marshal(struct {
		VsockPort uint32 `json:"vsock_port"`
		HostAddr  string `json:"host_addr"`
	}{
		VsockPort: vsockPort,
		HostAddr:  target,
	})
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
		return fmt.Errorf("set vsock reverse target port %d failed (%d): %s", vsockPort, resp.StatusCode, strings.TrimSpace(string(body)))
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
