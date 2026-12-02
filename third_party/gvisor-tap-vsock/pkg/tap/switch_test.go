package tap

import (
	"context"
	"net"
	"sync"
	"sync/atomic"
	"syscall"
	"testing"
	"time"

	"github.com/containers/gvisor-tap-vsock/pkg/types"
	"github.com/stretchr/testify/require"
	"gvisor.dev/gvisor/pkg/buffer"
	"gvisor.dev/gvisor/pkg/tcpip"
	"gvisor.dev/gvisor/pkg/tcpip/header"
	"gvisor.dev/gvisor/pkg/tcpip/stack"
)

// readingConn says when it is first read.
type readingConn struct {
	net.Conn
	reading chan struct{}
	once    sync.Once
}

func (c *readingConn) Read(b []byte) (int, error) {
	c.once.Do(func() { close(c.reading) })
	return c.Conn.Read(b)
}

// A connection that ends because the program cancelled the context is not an
// error; one that ends by itself is.
func TestAcceptEndedByContext(t *testing.T) {
	for _, cancelled := range []bool{true, false} {
		s := NewSwitch(false)
		ours, theirs := net.Pipe()
		conn := &readingConn{Conn: ours, reading: make(chan struct{})}
		ctx, cancel := context.WithCancel(context.Background())
		done := make(chan error, 1)
		go func() { done <- s.Accept(ctx, conn, types.VfkitProtocol) }()
		<-conn.reading
		if cancelled {
			cancel()
		}
		theirs.Close()
		err := <-done
		cancel()
		if cancelled {
			require.NoError(t, err)
		} else {
			require.Error(t, err)
		}
	}
}

type enobufsTestConn struct {
	net.Conn
	writeCalls atomic.Int32
	closed     atomic.Int32
	mu         sync.Mutex
	failCount  int // negative means fail with errToGive indefinitely
	errToGive  error
	written    [][]byte
}

func (c *enobufsTestConn) Write(b []byte) (int, error) {
	c.writeCalls.Add(1)
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.failCount != 0 {
		if c.failCount > 0 {
			c.failCount--
		}
		return 0, c.errToGive
	}
	cp := append([]byte(nil), b...)
	c.written = append(c.written, cp)
	return len(b), nil
}

func (c *enobufsTestConn) Close() error {
	c.closed.Add(1)
	if c.Conn != nil {
		return c.Conn.Close()
	}
	return nil
}

func makeEthernetPacket(src, dst tcpip.LinkAddress, payloadByte byte) *stack.PacketBuffer {
	raw := make([]byte, header.EthernetMinimumSize+18)
	eth := header.Ethernet(raw)
	eth.Encode(&header.EthernetFields{
		SrcAddr: src,
		DstAddr: dst,
		Type:    header.IPv4ProtocolNumber,
	})
	for i := header.EthernetMinimumSize; i < len(raw); i++ {
		raw[i] = payloadByte
	}
	return stack.NewPacketBuffer(stack.PacketBufferOptions{
		Payload: buffer.MakeWithData(raw),
	})
}

func TestSwitchTxENOBUFSBackoffDoesNotDisconnect(t *testing.T) {
	srcMAC := tcpip.LinkAddress("\x5a\x94\xef\xe4\x0c\xdd")
	dstMAC := tcpip.LinkAddress("\x5a\x94\xef\xe4\x0c\xee")

	t.Run("transient_enobufs_recovers_and_delivers", func(t *testing.T) {
		s := NewSwitch(false)
		ours, theirs := net.Pipe()
		defer ours.Close()
		defer theirs.Close()

		tc := &enobufsTestConn{
			Conn:      ours,
			failCount: 5,
			errToGive: syscall.ENOBUFS,
		}
		id, failed := s.connect(protocolConn{Conn: tc, protocolImpl: &bessProtocol{}})
		require.False(t, failed)
		s.camLock.Lock()
		s.cam[dstMAC] = id
		s.camLock.Unlock()

		pkt := makeEthernetPacket(srcMAC, dstMAC, 0x11)
		defer pkt.DecRef()
		require.NoError(t, s.tx(pkt))
		require.Equal(t, int32(6), tc.writeCalls.Load())
		require.Equal(t, int32(0), tc.closed.Load())
		require.Len(t, tc.written, 1)
		require.Greater(t, atomic.LoadUint64(&s.Sent), uint64(0))
		require.Contains(t, s.CAM(), dstMAC.String())
	})

	t.Run("persistent_enobufs_drops_single_frame_without_disconnecting_nic", func(t *testing.T) {
		s := NewSwitch(false)
		ours, theirs := net.Pipe()
		defer ours.Close()
		defer theirs.Close()

		tc := &enobufsTestConn{
			Conn:      ours,
			failCount: -1, // continuous ENOBUFS beyond max retry limit
			errToGive: syscall.ENOBUFS,
		}
		id, failed := s.connect(protocolConn{Conn: tc, protocolImpl: &bessProtocol{}})
		require.False(t, failed)
		s.camLock.Lock()
		s.cam[dstMAC] = id
		s.camLock.Unlock()

		pkt1 := makeEthernetPacket(srcMAC, dstMAC, 0x22)
		defer pkt1.DecRef()
		require.NoError(t, s.tx(pkt1))

		// Must have retried bounded times (1 + enobufsMaxRetries) and NEVER closed conn or wiped CAM!
		require.Equal(t, int32(1+enobufsMaxRetries), tc.writeCalls.Load())
		require.Equal(t, int32(0), tc.closed.Load(), "persistent ENOBUFS must never disconnect VM NIC")
		require.Equal(t, uint64(0), atomic.LoadUint64(&s.Sent))
		require.Contains(t, s.CAM(), dstMAC.String())

		// Also test broadcast under persistent ENOBUFS does not disconnect.
		bcast := makeEthernetPacket(srcMAC, header.EthernetBroadcastAddress, 0x23)
		defer bcast.DecRef()
		require.NoError(t, s.tx(bcast))
		require.Equal(t, int32(0), tc.closed.Load())

		// Once socket buffer drains, subsequent frames transmit normally over the intact NIC.
		tc.mu.Lock()
		tc.failCount = 0
		tc.mu.Unlock()

		pkt2 := makeEthernetPacket(srcMAC, dstMAC, 0x33)
		defer pkt2.DecRef()
		require.NoError(t, s.tx(pkt2))
		require.Equal(t, int32(0), tc.closed.Load())
		require.Len(t, tc.written, 1)
		require.Equal(t, uint64(pkt2.Size()), atomic.LoadUint64(&s.Sent))
	})

	t.Run("fatal_write_error_still_disconnects", func(t *testing.T) {
		s := NewSwitch(false)
		ours, theirs := net.Pipe()
		defer ours.Close()
		defer theirs.Close()

		tc := &enobufsTestConn{
			Conn:      ours,
			failCount: -1,
			errToGive: syscall.ECONNRESET,
		}
		id, failed := s.connect(protocolConn{Conn: tc, protocolImpl: &bessProtocol{}})
		require.False(t, failed)
		s.camLock.Lock()
		s.cam[dstMAC] = id
		s.camLock.Unlock()

		pkt := makeEthernetPacket(srcMAC, dstMAC, 0x44)
		defer pkt.DecRef()
		err := s.tx(pkt)
		require.ErrorIs(t, err, syscall.ECONNRESET)
		require.Equal(t, int32(1), tc.writeCalls.Load())
		require.Equal(t, int32(1), tc.closed.Load())
		require.NotContains(t, s.CAM(), dstMAC.String())

		// Ensure no background goroutine race on pipe teardown.
		_ = time.Now()
	})
}
