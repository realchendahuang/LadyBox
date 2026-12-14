//go:build darwin

package vzengine

import (
	"bytes"
	"context"
	"errors"
	"net"
	"os"
	"runtime"
	"sync"
	"sync/atomic"
	"syscall"
	"testing"
	"time"

	"github.com/Code-Hex/vz/v3"
)

func TestResolveSafeMTUAndDgramFullFrameRoundTrip(t *testing.T) {
	sysctlMax := readLocalDgramMaxDgram()
	mtu := ResolveSafeMTU()
	t.Logf("macOS sysctl net.local.dgram.maxdgram=%d, ResolveSafeMTU()=%d", sysctlMax, mtu)

	if mtu < DefaultMTU || mtu > PreferredHighMTU {
		t.Fatalf("ResolveSafeMTU()=%d out of valid bounds [%d, %d]", mtu, DefaultMTU, PreferredHighMTU)
	}

	serverFile, vzFile, err := createDgramSocketPair()
	if err != nil {
		t.Fatalf("createDgramSocketPair failed: %v", err)
	}
	defer serverFile.Close()
	defer vzFile.Close()

	// Verify Apple VZFileHandleNetworkDeviceAttachment accepts the negotiated MTU.
	att, err := vz.NewFileHandleNetworkDeviceAttachment(vzFile)
	if err != nil {
		t.Fatalf("NewFileHandleNetworkDeviceAttachment failed: %v", err)
	}
	if mtu > DefaultMTU {
		if err := att.SetMaximumTransmissionUnit(mtu); err != nil {
			t.Fatalf("VZ SetMaximumTransmissionUnit(%d) failed: %v", mtu, err)
		}
		if got := att.MaximumTransmissionUnit(); got != mtu {
			t.Fatalf("VZ MaximumTransmissionUnit()=%d want %d", got, mtu)
		}
	}

	// Send and receive full-MTU Ethernet frames (payload + 14B Ethernet + 4B VLAN + 4B FCS)
	// in both directions on the real socketpair and assert 0 EMSGSIZE / 0 packet loss.
	frameLen := mtu + ethernetFrameOverhead
	sendFrame := bytes.Repeat([]byte{0x42}, frameLen)
	sendFrame[0] = 0xde
	sendFrame[1] = 0xad
	sendFrame[frameLen-2] = 0xbe
	sendFrame[frameLen-1] = 0xef

	recvBuf := make([]byte, frameLen+128)
	for _, pair := range []struct {
		name   string
		tx, rx int
	}{
		{"host_to_vz", int(serverFile.Fd()), int(vzFile.Fd())},
		{"vz_to_host", int(vzFile.Fd()), int(serverFile.Fd())},
	} {
		n, err := syscall.Write(pair.tx, sendFrame)
		if err != nil {
			t.Fatalf("%s write full Ethernet frame (%d bytes, MTU=%d) failed: %v", pair.name, frameLen, mtu, err)
		}
		if n != frameLen {
			t.Fatalf("%s short write: got %d want %d", pair.name, n, frameLen)
		}
		m, err := syscall.Read(pair.rx, recvBuf)
		if err != nil {
			t.Fatalf("%s read full Ethernet frame (%d bytes) failed: %v", pair.name, frameLen, err)
		}
		if m != frameLen || !bytes.Equal(recvBuf[:m], sendFrame) {
			t.Fatalf("%s received frame mismatch: got %d bytes want %d", pair.name, m, frameLen)
		}
	}
}

func TestSelectSafeMTUFallbackTiers(t *testing.T) {
	if got := selectSafeMTU(2048, func(_, frame int) bool { return frame <= 65536 }); got != PreferredHighMTU {
		t.Fatalf("probe allows >=4160: got %d want %d", got, PreferredHighMTU)
	}
	if got := selectSafeMTU(2048, func(_, frame int) bool { return frame <= 2048 }); got != fallbackMediumMTU {
		t.Fatalf("probe capped at 2048: got %d want %d", got, fallbackMediumMTU)
	}
	if got := selectSafeMTU(2048, func(_, frame int) bool { return frame <= 1600 }); got != DefaultMTU {
		t.Fatalf("probe capped at 1600: got %d want %d", got, DefaultMTU)
	}
	if got := selectSafeMTU(4160, nil); got != PreferredHighMTU {
		t.Fatalf("sysctl-only 4160: got %d want %d", got, PreferredHighMTU)
	}
	if got := selectSafeMTU(2048, nil); got != fallbackMediumMTU {
		t.Fatalf("sysctl-only 2048: got %d want %d", got, fallbackMediumMTU)
	}
	if got := selectSafeMTU(1500, nil); got != DefaultMTU {
		t.Fatalf("sysctl-only 1500: got %d want %d", got, DefaultMTU)
	}
}

type dgramObservedConn struct {
	net.Conn
	setReadDeadlineCalls atomic.Int32
	writeCalls           atomic.Int32
	closed               atomic.Int32

	mu           sync.Mutex
	failENOBUFS  int // <0 means always return ENOBUFS
	returnClosed bool
}

func (c *dgramObservedConn) SetReadDeadline(t time.Time) error {
	c.setReadDeadlineCalls.Add(1)
	if c.Conn != nil {
		return c.Conn.SetReadDeadline(t)
	}
	return nil
}

func (c *dgramObservedConn) Read(b []byte) (int, error) {
	c.mu.Lock()
	closed := c.returnClosed
	c.mu.Unlock()
	if closed {
		return 0, net.ErrClosed
	}
	if len(b) > 0 {
		b[0] = 0x7f
		return 1, nil
	}
	return 0, nil
}

func (c *dgramObservedConn) Write(b []byte) (int, error) {
	c.writeCalls.Add(1)
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.failENOBUFS != 0 {
		if c.failENOBUFS > 0 {
			c.failENOBUFS--
		}
		return 0, syscall.ENOBUFS
	}
	return len(b), nil
}

func (c *dgramObservedConn) Close() error {
	c.closed.Add(1)
	if c.Conn != nil {
		return c.Conn.Close()
	}
	return nil
}

func TestDgramRetryConnZeroPerPacketDeadlineAndBoundedENOBUFS(t *testing.T) {
	obs := &dgramObservedConn{}
	dgram := newDgramRetryConn(obs)

	if got := obs.setReadDeadlineCalls.Load(); got != 1 {
		t.Fatalf("expected 1 SetReadDeadline call at construction, got %d", got)
	}
	if !dgram.RetriesENOBUFS() {
		t.Fatalf("expected RetriesENOBUFS() == true")
	}

	buf := make([]byte, 64)
	for i := 0; i < 500; i++ {
		n, err := dgram.Read(buf)
		if err != nil || n != 1 || buf[0] != 0x7f {
			t.Fatalf("Read(%d) = (%d, %v), want (1, nil)", i, n, err)
		}
	}
	if got := obs.setReadDeadlineCalls.Load(); got != 1 {
		t.Fatalf("hot-path Read invoked SetReadDeadline %d extra times, want 0", got-1)
	}

	obs.mu.Lock()
	obs.returnClosed = true
	obs.mu.Unlock()
	if _, err := dgram.Read(buf); !errors.Is(err, net.ErrClosed) {
		t.Fatalf("expected closed Read error to wrap net.ErrClosed, got %v", err)
	}

	// Transient ENOBUFS succeeds after retry.
	obs.mu.Lock()
	obs.failENOBUFS = 4
	obs.mu.Unlock()
	obs.writeCalls.Store(0)
	if n, err := dgram.Write([]byte("frame")); err != nil || n != 5 {
		t.Fatalf("transient ENOBUFS Write = (%d, %v), want (5, nil)", n, err)
	}
	if got := obs.writeCalls.Load(); got != 5 {
		t.Fatalf("transient ENOBUFS writeCalls = %d, want 5", got)
	}

	// Persistent ENOBUFS stops after dgramENOBUFSMaxRetries + 1 attempts and returns ENOBUFS.
	obs.mu.Lock()
	obs.failENOBUFS = -1
	obs.mu.Unlock()
	obs.writeCalls.Store(0)
	if _, err := dgram.Write([]byte("frame")); !errors.Is(err, syscall.ENOBUFS) {
		t.Fatalf("persistent ENOBUFS Write err = %v, want ENOBUFS", err)
	}
	if got := obs.writeCalls.Load(); got != dgramENOBUFSMaxRetries+1 {
		t.Fatalf("persistent ENOBUFS writeCalls = %d, want %d", got, dgramENOBUFSMaxRetries+1)
	}
}

func TestStartNetstackWithTunedTCPStackCleanLifecycle(t *testing.T) {
	baselineGoroutines := runtime.NumGoroutine()

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	ns, err := StartNetstack(ctx, NetstackOptions{
		GuestMAC: "5a:94:ef:e4:0c:ee",
		MTU:      DefaultMTU,
	})
	if err != nil {
		t.Fatalf("StartNetstack failed (check TCP stack options): %v", err)
	}

	if ns.VZFile() == nil {
		ns.Close()
		t.Fatalf("expected non-nil VZFile")
	}
	if ns.SSHLocalPort() <= 0 {
		ns.Close()
		t.Fatalf("expected bound SSHLocalPort, got %d", ns.SSHLocalPort())
	}

	ns.Close()

	deadline := time.Now().Add(2 * time.Second)
	for runtime.NumGoroutine() > baselineGoroutines+2 && time.Now().Before(deadline) {
		time.Sleep(10 * time.Millisecond)
	}
	if after := runtime.NumGoroutine(); after > baselineGoroutines+2 {
		t.Fatalf("Netstack.Close leaked background goroutines: baseline=%d after=%d", baselineGoroutines, after)
	}
}

func TestDgramSocketBufferTieredFallbackAndNoSilentSwallow(t *testing.T) {
	// 1. Verify real socketpair achieves >= 1 MiB SO_RCVBUF and SO_SNDBUF on macOS.
	sFile, cFile, err := createDgramSocketPair()
	if err != nil {
		t.Fatalf("createDgramSocketPair failed: %v", err)
	}
	defer sFile.Close()
	defer cFile.Close()

	for _, f := range []*os.File{sFile, cFile} {
		rcv, rErr := syscall.GetsockoptInt(int(f.Fd()), syscall.SOL_SOCKET, syscall.SO_RCVBUF)
		snd, sErr := syscall.GetsockoptInt(int(f.Fd()), syscall.SOL_SOCKET, syscall.SO_SNDBUF)
		if rErr != nil || sErr != nil {
			t.Fatalf("GetsockoptInt failed: rErr=%v sErr=%v", rErr, sErr)
		}
		if rcv < 1<<20 {
			t.Fatalf("SO_RCVBUF = %d, expected >= 1 MiB", rcv)
		}
		if snd < 1<<20 {
			t.Fatalf("SO_SNDBUF = %d, expected >= 1 MiB", snd)
		}
	}

	// 2. Verify tiered fallback selects the highest supported tier when higher tiers return EINVAL.
	var tried []int
	chosen, err := setSocketBufTiered(func(sz int) error {
		tried = append(tried, sz)
		if sz > 4<<20 {
			return syscall.EINVAL
		}
		return nil
	}, dgramRcvBufTiers)
	if err != nil {
		t.Fatalf("setSocketBufTiered unexpected error: %v", err)
	}
	if chosen != 4<<20 || len(tried) != 3 || tried[0] != 8<<20 || tried[1] != 6<<20 || tried[2] != 4<<20 {
		t.Fatalf("unexpected tier progression: chosen=%d tried=%v", chosen, tried)
	}

	// 3. Verify all-tiers failure returns explicit error instead of silently falling back to 4KB default.
	if _, err := setSocketBufTiered(func(int) error { return syscall.EINVAL }, dgramRcvBufTiers); !errors.Is(err, syscall.EINVAL) {
		t.Fatalf("expected EINVAL when all buffer tiers fail, got %v", err)
	}
}

type flakyAcceptListener struct {
	mu           sync.Mutex
	transientErr error
	maxErrors    int
	calls        int
	closed       bool
}

func (l *flakyAcceptListener) Accept() (net.Conn, error) {
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.closed {
		return nil, net.ErrClosed
	}
	l.calls++
	if l.maxErrors > 0 && l.calls > l.maxErrors {
		return nil, net.ErrClosed
	}
	return nil, l.transientErr
}

func (l *flakyAcceptListener) Close() error {
	l.mu.Lock()
	l.closed = true
	l.mu.Unlock()
	return nil
}

func (l *flakyAcceptListener) Addr() net.Addr {
	return &net.TCPAddr{IP: net.IPv4(127, 0, 0, 1), Port: 2222}
}

func TestServeSSHForwarderBackoffOnTransientAcceptErrorsAndCtxCancel(t *testing.T) {
	// 1. Consecutive EMFILE errors back off exponentially (5+10+20+40+80 = 155ms) instead of spinning.
	ns := &Netstack{}
	ln := &flakyAcceptListener{transientErr: syscall.EMFILE, maxErrors: 5}
	start := time.Now()
	ns.serveSSHForwarder(context.Background(), ln)
	elapsed := time.Since(start)
	if elapsed < 100*time.Millisecond {
		t.Fatalf("expected exponential backoff across 5 transient accept errors (>=100ms), got %v", elapsed)
	}
	if ln.calls != 6 {
		t.Fatalf("expected 6 Accept calls (5 EMFILE + 1 ErrClosed), got %d", ln.calls)
	}

	// 2. Context cancellation during backoff exits promptly without hanging.
	ln2 := &flakyAcceptListener{transientErr: syscall.EMFILE, maxErrors: 0}
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() {
		defer close(done)
		ns.serveSSHForwarder(ctx, ln2)
	}()
	time.Sleep(25 * time.Millisecond)
	cancelStart := time.Now()
	cancel()
	select {
	case <-done:
		if time.Since(cancelStart) > 150*time.Millisecond {
			t.Fatalf("serveSSHForwarder took too long to exit after ctx cancel: %v", time.Since(cancelStart))
		}
	case <-time.After(time.Second):
		t.Fatal("serveSSHForwarder did not exit on ctx cancel during accept backoff")
	}
}
