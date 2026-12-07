package tap

import (
	"bufio"
	"context"
	"errors"
	"fmt"
	"io"
	"net"
	"sync"
	"sync/atomic"
	"syscall"
	"time"

	"github.com/containers/gvisor-tap-vsock/pkg/notification"
	"github.com/containers/gvisor-tap-vsock/pkg/types"
	"github.com/google/gopacket"
	"github.com/google/gopacket/layers"
	log "github.com/sirupsen/logrus"
	"golang.org/x/sys/unix"
	"gvisor.dev/gvisor/pkg/buffer"
	"gvisor.dev/gvisor/pkg/tcpip"
	"gvisor.dev/gvisor/pkg/tcpip/header"
	"gvisor.dev/gvisor/pkg/tcpip/stack"
)

type VirtualDevice interface {
	DeliverNetworkPacket(protocol tcpip.NetworkProtocolNumber, pkt *stack.PacketBuffer)
	LinkAddress() tcpip.LinkAddress
	IP() string
}

type NetworkSwitch interface {
	DeliverNetworkPacket(protocol tcpip.NetworkProtocolNumber, pkt *stack.PacketBuffer)
}

type Switch struct {
	droppedIPv6 func([]byte)

	Sent     uint64
	Received uint64

	debug bool

	nextConnID int
	conns      map[int]protocolConn
	connLock   sync.Mutex

	cam     map[tcpip.LinkAddress]int
	camLock sync.RWMutex

	writeLock sync.Mutex
	txScratch [4 + 65536]byte

	gateway VirtualDevice

	notificationSender *notification.NotificationSender
}

func NewSwitch(debug bool) *Switch {
	return &Switch{
		debug: debug,
		conns: make(map[int]protocolConn),
		cam:   make(map[tcpip.LinkAddress]int),
	}
}

// SetDroppedIPv6 is configured before Accept, only for an IPv4-only stack.
func (e *Switch) SetDroppedIPv6(observe func([]byte)) { e.droppedIPv6 = observe }

func (e *Switch) CAM() map[string]int {
	e.camLock.RLock()
	defer e.camLock.RUnlock()
	ret := make(map[string]int)
	for address, port := range e.cam {
		ret[address.String()] = port
	}
	return ret
}

func (e *Switch) Connect(ep VirtualDevice) {
	e.gateway = ep
}

func (e *Switch) DeliverNetworkPacket(_ tcpip.NetworkProtocolNumber, pkt *stack.PacketBuffer) {
	if err := e.tx(pkt); err != nil {
		log.Error(err)
	}
}

func (e *Switch) Accept(ctx context.Context, rawConn net.Conn, protocol types.Protocol) error {
	conn := protocolConn{Conn: rawConn, protocolImpl: protocolImplementation(protocol)}
	log.Debugf("new connection from %s to %s", conn.RemoteAddr().String(), conn.LocalAddr().String())
	id, failed := e.connect(conn)
	if failed {
		log.Error("connection failed")
		return conn.Close()

	}

	defer func() {
		e.connLock.Lock()
		defer e.connLock.Unlock()
		e.disconnect(id, conn)
	}()
	if err := e.rx(ctx, id, conn); err != nil {
		if ctx.Err() != nil {
			// Closing the connection is how a program ends the switch.
			return nil
		}
		err := fmt.Errorf("cannot receive packets from %s, disconnecting: %w", conn.RemoteAddr().String(), err)
		log.Error(err)
		return err
	}
	return nil
}

func (e *Switch) connect(conn protocolConn) (int, bool) {
	e.connLock.Lock()
	defer e.connLock.Unlock()

	id := e.nextConnID
	e.nextConnID++

	e.conns[id] = conn
	return id, false
}

func (e *Switch) tx(pkt *stack.PacketBuffer) error {
	return e.txPkt(pkt)
}

const (
	enobufsMaxRetries    = 10
	enobufsPollTimeoutMs = 1
	enobufsRetryBackoff  = 50 * time.Microsecond
	txScratchHeaderSlack = 4
)

func waitConnWritable(raw net.Conn) {
	if sc, ok := raw.(syscall.Conn); ok {
		if rc, err := sc.SyscallConn(); err == nil && rc != nil {
			polled := false
			_ = rc.Control(func(fd uintptr) {
				polled = true
				fds := [1]unix.PollFd{{Fd: int32(fd), Events: unix.POLLOUT}}
				_, _ = unix.Poll(fds[:], enobufsPollTimeoutMs)
			})
			if polled {
				return
			}
		}
	}
	time.Sleep(enobufsRetryBackoff)
}

func (e *Switch) txPkt(pkt *stack.PacketBuffer) error {
	e.writeLock.Lock()
	defer e.writeLock.Unlock()

	e.connLock.Lock()
	defer e.connLock.Unlock()

	size := pkt.Size()
	if size < 0 {
		return fmt.Errorf("packet size out of range")
	}

	var buf []byte
	var framedInScratch bool
	if size <= len(e.txScratch)-txScratchHeaderSlack {
		vl, skip := pkt.AsViewList()
		off := txScratchHeaderSlack
		for v := vl.Front(); v != nil; v = v.Next() {
			s := v.AsSlice()
			if skip > 0 {
				if skip >= len(s) {
					skip -= len(s)
					continue
				}
				s = s[skip:]
				skip = 0
			}
			off += copy(e.txScratch[off:], s)
		}
		buf = e.txScratch[txScratchHeaderSlack:off]
		framedInScratch = true
	} else {
		buf = pkt.ToView().AsSlice()
	}
	if len(buf) < header.EthernetMinimumSize {
		return nil
	}

	dstRaw := buf[:header.EthernetAddressSize]
	srcRaw := buf[header.EthernetAddressSize : 2*header.EthernetAddressSize]

	if tcpip.LinkAddress(dstRaw) == header.EthernetBroadcastAddress {
		e.camLock.RLock()
		srcID, ok := e.cam[tcpip.LinkAddress(srcRaw)]
		if !ok {
			srcID = -1
		}
		e.camLock.RUnlock()
		for id, conn := range e.conns {
			if id == srcID {
				continue
			}

			sent, err := e.txBuf(id, conn, buf, framedInScratch)
			if err != nil {
				return err
			}
			if sent {
				atomic.AddUint64(&e.Sent, uint64(size))
			}
		}
	} else {
		e.camLock.RLock()
		id, ok := e.cam[tcpip.LinkAddress(dstRaw)]
		if !ok {
			e.camLock.RUnlock()
			return nil
		}
		e.camLock.RUnlock()
		conn, ok := e.conns[id]
		if !ok {
			return nil
		}
		sent, err := e.txBuf(id, conn, buf, framedInScratch)
		if err != nil {
			return err
		}
		if sent {
			atomic.AddUint64(&e.Sent, uint64(size))
		}
	}
	return nil
}

func (e *Switch) txBuf(id int, conn protocolConn, buf []byte, framedInScratch bool) (bool, error) {
	out := buf
	if conn.protocolImpl.Stream() {
		sp := conn.protocolImpl.(streamProtocol)
		size := sp.Buf()
		sp.Write(size, len(buf))
		if framedInScratch && len(size) <= txScratchHeaderSlack {
			start := txScratchHeaderSlack - len(size)
			copy(e.txScratch[start:txScratchHeaderSlack], size)
			out = e.txScratch[start : txScratchHeaderSlack+len(buf)]
		} else {
			out = append(size, buf...)
		}
	}
	maxRetries := enobufsMaxRetries
	if r, ok := conn.Conn.(interface{ RetriesENOBUFS() bool }); ok && r.RetriesENOBUFS() {
		maxRetries = 0
	}
	for attempt := 0; ; attempt++ {
		n, err := conn.Write(out)
		if err != nil {
			if n == 0 && errors.Is(err, syscall.ENOBUFS) {
				if attempt < maxRetries {
					waitConnWritable(conn.Conn)
					continue
				}
				// Transient socket buffer exhaustion: drop this single Ethernet frame
				// rather than calling disconnect(), so TCP can retransmit without
				// permanently severing the VM virtual NIC.
				log.Debugf("dropping ethernet frame on connection %d after %d ENOBUFS retries", id, attempt)
				return false, nil
			}
			e.disconnect(id, conn)
			return false, err
		}
		return true, nil
	}
}

func (e *Switch) disconnect(id int, conn net.Conn) {
	e.camLock.Lock()
	defer e.camLock.Unlock()

	for address, targetConn := range e.cam {
		if targetConn == id {
			if e.notificationSender != nil {
				e.notificationSender.Send(types.NotificationMessage{
					NotificationType: types.ConnectionClosed,
					MacAddress:       address.String(),
				})
			}
			delete(e.cam, address)
		}
	}
	_ = conn.Close()
	delete(e.conns, id)
}

func (e *Switch) rx(ctx context.Context, id int, conn protocolConn) error {
	if conn.protocolImpl.Stream() {
		return e.rxStream(ctx, id, conn, conn.protocolImpl.(streamProtocol))
	}
	return e.rxNonStream(ctx, id, conn)
}

func (e *Switch) rxNonStream(ctx context.Context, id int, conn net.Conn) error {
	bufSize := 1024 * 128
	buf := make([]byte, bufSize)
loop:
	for {
		select {
		case <-ctx.Done():
			break loop
		default:
			// passthrough
		}
		n, err := conn.Read(buf)
		if err != nil {
			return fmt.Errorf("cannot read size from socket: %w", err)
		}
		e.rxBuf(ctx, id, buf[:n])
	}
	return nil
}

func (e *Switch) rxStream(ctx context.Context, id int, conn net.Conn, sProtocol streamProtocol) error {
	reader := bufio.NewReader(conn)
	sizeBuf := sProtocol.Buf()
loop:
	for {
		select {
		case <-ctx.Done():
			break loop
		default:
			// passthrough
		}
		_, err := io.ReadFull(reader, sizeBuf)
		if err != nil {
			return fmt.Errorf("cannot read size from socket: %w", err)
		}
		size := sProtocol.Read(sizeBuf)

		buf := make([]byte, size)
		_, err = io.ReadFull(reader, buf)
		if err != nil {
			return fmt.Errorf("cannot read packet from socket: %w", err)
		}
		e.rxBuf(ctx, id, buf)
	}
	return nil
}

func (e *Switch) rxBuf(_ context.Context, id int, buf []byte) {
	if e.debug {
		packet := gopacket.NewPacket(buf, layers.LayerTypeEthernet, gopacket.Default)
		log.Info(packet.String())
	}

	if len(buf) < header.EthernetMinimumSize {
		return
	}
	eth := header.Ethernet(buf)
	if e.droppedIPv6 != nil && eth.Type() == header.IPv6ProtocolNumber {
		e.droppedIPv6(buf[header.EthernetMinimumSize:])
		atomic.AddUint64(&e.Received, uint64(len(buf)))
		return
	}

	srcAddr := eth.SourceAddress()
	e.camLock.RLock()
	curID, exists := e.cam[srcAddr]
	e.camLock.RUnlock()
	if !exists || curID != id {
		e.camLock.Lock()
		_, exists = e.cam[srcAddr]
		e.cam[srcAddr] = id
		e.camLock.Unlock()
	}

	if !exists && e.notificationSender != nil {
		e.notificationSender.Send(types.NotificationMessage{
			NotificationType: types.ConnectionEstablished,
			MacAddress:       srcAddr.String(),
		})
	}

	if eth.DestinationAddress() != e.gateway.LinkAddress() {
		pkt := stack.NewPacketBuffer(stack.PacketBufferOptions{
			Payload: buffer.MakeWithData(buf),
		})
		if err := e.tx(pkt); err != nil {
			log.Error(err)
		}
		pkt.DecRef()
	}
	if eth.DestinationAddress() == e.gateway.LinkAddress() || eth.DestinationAddress() == header.EthernetBroadcastAddress {
		data := buffer.MakeWithData(buf)
		data.TrimFront(header.EthernetMinimumSize)
		pkt := stack.NewPacketBuffer(stack.PacketBufferOptions{
			Payload: data,
		})
		e.gateway.DeliverNetworkPacket(eth.Type(), pkt)
		pkt.DecRef()
	}

	atomic.AddUint64(&e.Received, uint64(len(buf)))
}

func protocolImplementation(protocol types.Protocol) protocol {
	switch protocol {
	case types.QemuProtocol:
		return &qemuProtocol{}
	case types.BessProtocol:
		return &bessProtocol{}
	case types.VfkitProtocol:
		return &vfkitProtocol{}
	default:
		return &hyperkitProtocol{}
	}
}

func (e *Switch) SetNotificationSender(notificationSender *notification.NotificationSender) {
	e.notificationSender = notificationSender
}
