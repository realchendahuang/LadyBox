package vzengine

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"net"
	"net/netip"
	"os"
	"syscall"
	"time"

	"github.com/containers/gvisor-tap-vsock/pkg/types"
	"github.com/containers/gvisor-tap-vsock/pkg/virtualnetwork"
	"github.com/inetaf/tcpproxy"
	"github.com/miekg/dns"
	"golang.org/x/sys/unix"

	"github.com/sylvinus/agent-vm/internal/cage"
)

const (
	// highMTUFrameHeadroom leaves generous Ethernet header + VLAN + FCS + kernel slack
	// when probing PreferredHighMTU (4000 + 160 = 4160 bytes).
	highMTUFrameHeadroom = 160
	// fallbackMediumMTU is an intermediate MTU safe even on 2048-byte maxdgram sockets
	// (1900 + 64 = 1964 <= 2048, well above Ethernet+VLAN+FCS overhead).
	fallbackMediumMTU      = 1900
	mediumMTUFrameHeadroom = 64
	// ethernetFrameOverhead covers 14B Ethernet header + 4B VLAN tag + 4B FCS.
	ethernetFrameOverhead = 22
)

// Netstack runs an in-process gvisor-tap-vsock virtual network directly coupled
// to Apple Virtualization's VZFileHandleNetworkDeviceAttachment via an
// AF_UNIX SOCK_DGRAM socketpair (zero external usernet daemon or SCM_RIGHTS).
type Netstack struct {
	vn        *virtualnetwork.VirtualNetwork
	vzFile    *os.File
	dgramConn net.Conn
	sshLn     net.Listener
	sshPort   int
	mtu       int
	cancel    context.CancelFunc
	router    *cage.AccountEgressRouter
	logger    *slog.Logger
}

// NetstackOptions configures the isolated IPv4-only virtual network stack.
type NetstackOptions struct {
	GuestMAC      string
	GatewayMAC    string
	SSHLocalPort  int
	MTU           int
	Outbound      types.Outbound
	DialContext   types.DialContext
	DNSExchange   func(context.Context, *dns.Msg) (*dns.Msg, error)
	DroppedIPv6   func([]byte)
	DNSNames      func(string) bool
	DNSAnswered   func(string, []net.IP)
	AccountRouter *cage.AccountEgressRouter
	Logger        *slog.Logger
}

// ResolveSafeMTU probes the host AF_UNIX SOCK_DGRAM transport (reading
// net.local.dgram.maxdgram, applying the production SO_SNDBUF/SO_RCVBUF tuning,
// verifying VZFileHandleNetworkDeviceAttachment MTU support, and transmitting
// full-size Ethernet frames bidirectionally) to choose the highest MTU with zero
// EMSGSIZE packet loss.
func ResolveSafeMTU() int {
	sysctlMax := readLocalDgramMaxDgram()
	serverFile, vzFile, err := createDgramSocketPair()
	if err != nil {
		return selectSafeMTU(sysctlMax, nil)
	}
	defer serverFile.Close()
	defer vzFile.Close()

	// Verify effective kernel socket buffer limits after setsockopt.
	sndA, _ := syscall.GetsockoptInt(int(serverFile.Fd()), syscall.SOL_SOCKET, syscall.SO_SNDBUF)
	sndB, _ := syscall.GetsockoptInt(int(vzFile.Fd()), syscall.SOL_SOCKET, syscall.SO_SNDBUF)
	rcvA, _ := syscall.GetsockoptInt(int(serverFile.Fd()), syscall.SOL_SOCKET, syscall.SO_RCVBUF)
	rcvB, _ := syscall.GetsockoptInt(int(vzFile.Fd()), syscall.SOL_SOCKET, syscall.SO_RCVBUF)
	minSnd := min(sndA, sndB)
	minRcv := min(rcvA, rcvB)

	probe := func(mtu, frameBytes int) bool {
		if minSnd > 0 && minSnd < frameBytes {
			return false
		}
		if minRcv > 0 && minRcv < frameBytes*2 {
			return false
		}
		if !probeVZAttachmentMTU(vzFile, mtu) {
			return false
		}
		return probeDgramRoundTrip(serverFile, vzFile, frameBytes)
	}
	return selectSafeMTU(sysctlMax, probe)
}

func readLocalDgramMaxDgram() int {
	v, err := unix.SysctlUint32("net.local.dgram.maxdgram")
	if err != nil {
		return 0
	}
	return int(v)
}

func selectSafeMTU(sysctlMaxDgram int, probe func(mtu, frameBytes int) bool) int {
	type candidate struct {
		mtu        int
		frameBytes int
	}
	candidates := []candidate{
		{mtu: PreferredHighMTU, frameBytes: PreferredHighMTU + highMTUFrameHeadroom},
		{mtu: fallbackMediumMTU, frameBytes: fallbackMediumMTU + mediumMTUFrameHeadroom},
	}
	for _, c := range candidates {
		if probe != nil {
			if probe(c.mtu, c.frameBytes) {
				return c.mtu
			}
			continue
		}
		if sysctlMaxDgram >= c.frameBytes {
			return c.mtu
		}
	}
	return DefaultMTU
}

func probeDgramRoundTrip(a, b *os.File, frameBytes int) bool {
	if a == nil || b == nil || frameBytes <= 0 {
		return false
	}
	if !probeDgramOneWay(int(a.Fd()), int(b.Fd()), frameBytes) {
		return false
	}
	return probeDgramOneWay(int(b.Fd()), int(a.Fd()), frameBytes)
}

func probeDgramOneWay(sendFD, recvFD, frameBytes int) bool {
	tv := syscall.Timeval{Sec: 1, Usec: 0}
	_ = syscall.SetsockoptTimeval(recvFD, syscall.SOL_SOCKET, syscall.SO_RCVTIMEO, &tv)
	_ = syscall.SetsockoptTimeval(sendFD, syscall.SOL_SOCKET, syscall.SO_SNDTIMEO, &tv)

	payload := make([]byte, frameBytes)
	payload[0] = 0x5a
	payload[frameBytes-1] = 0xa5
	n, err := syscall.Write(sendFD, payload)
	if err != nil || n != frameBytes {
		return false
	}
	recvBuf := make([]byte, frameBytes+64)
	m, err := syscall.Read(recvFD, recvBuf)
	if err != nil || m != frameBytes {
		return false
	}
	return recvBuf[0] == 0x5a && recvBuf[frameBytes-1] == 0xa5
}

// StartNetstack initializes the in-process gvisor-tap-vsock network stack,
// creates the VZ datagram socketpair, and opens a loopback SSH forwarder into
// DefaultGuestIP:22 for compatibility with ssh.config and guestconn.
func StartNetstack(parent context.Context, opts NetstackOptions) (*Netstack, error) {
	gatewayMAC := opts.GatewayMAC
	if gatewayMAC == "" {
		gatewayMAC = "5a:94:ef:e4:0c:dd"
	}
	leases := map[string]string{
		DefaultGatewayIP: gatewayMAC,
	}
	if opts.GuestMAC != "" {
		leases[DefaultGuestIP] = opts.GuestMAC
	}

	outbound := opts.Outbound
	dialCtx := opts.DialContext
	dnsEx := opts.DNSExchange
	if opts.AccountRouter != nil {
		outbound = opts.AccountRouter.Allows
		dialCtx = opts.AccountRouter.DialContext
		dnsEx = opts.AccountRouter.ExchangeDNS
	}

	mtu := opts.MTU
	if mtu <= 0 {
		mtu = ResolveSafeMTU()
	}
	if opts.Logger != nil {
		opts.Logger.Info("resolved virtual network MTU",
			"mtu", mtu,
			"sysctl_maxdgram", readLocalDgramMaxDgram(),
		)
	}

	cfg := &types.Configuration{
		Debug:             false,
		MTU:               mtu,
		Subnet:            DefaultSubnet,
		GatewayIP:         DefaultGatewayIP,
		GatewayMacAddress: gatewayMAC,
		DHCPStaticLeases:  leases,
		Forwards:          map[string]string{},
		DNS:               []types.Zone{},
		DNSSearchDomains:  nil,
		NAT: map[string]string{
			DefaultGatewayIP: "127.0.0.1",
		},
		GatewayVirtualIPs: []string{DefaultGatewayIP},
		Outbound:          outbound,
		DroppedIPv6:       opts.DroppedIPv6,
		DialContext:       dialCtx,
		DNSExchange:       dnsEx,
		DNSNames:          opts.DNSNames,
		DNSAnswered:       opts.DNSAnswered,
	}

	vn, err := virtualnetwork.New(cfg)
	if err != nil {
		return nil, fmt.Errorf("create virtualnetwork: %w", err)
	}

	serverFile, vzFile, err := createDgramSocketPair()
	if err != nil {
		_ = vn.Close()
		return nil, fmt.Errorf("create vz network socketpair: %w", err)
	}
	rawConn, err := net.FileConn(serverFile)
	_ = serverFile.Close()
	if err != nil {
		_ = vzFile.Close()
		_ = vn.Close()
		return nil, fmt.Errorf("wrap netstack socketpair: %w", err)
	}

	ctx, cancel := context.WithCancel(parent)
	dgram := newDgramRetryConn(rawConn)

	ns := &Netstack{
		vn:        vn,
		vzFile:    vzFile,
		dgramConn: dgram,
		mtu:       mtu,
		cancel:    cancel,
		router:    opts.AccountRouter,
		logger:    opts.Logger,
	}

	go func() {
		<-ctx.Done()
		_ = dgram.Close()
	}()
	go func() {
		if err := vn.AcceptBess(ctx, dgram); err != nil && ctx.Err() == nil && !errors.Is(err, net.ErrClosed) && opts.Logger != nil {
			opts.Logger.Warn("netstack datagram loop exited", "err", err)
		}
	}()

	// Bind local loopback TCP forwarder -> guest 192.168.105.2:22 (SSH compat).
	sshAddr := fmt.Sprintf("127.0.0.1:%d", opts.SSHLocalPort)
	ln, err := net.Listen("tcp", sshAddr)
	if err != nil && opts.SSHLocalPort != 0 {
		// Fall back to ephemeral loopback port if preferred port is occupied.
		ln, err = net.Listen("tcp", "127.0.0.1:0")
	}
	if err != nil {
		cancel()
		_ = vzFile.Close()
		_ = vn.Close()
		return nil, fmt.Errorf("listen ssh forwarder: %w", err)
	}
	ns.sshLn = ln
	ns.sshPort = ln.Addr().(*net.TCPAddr).Port

	go ns.serveSSHForwarder(ctx, ln)
	return ns, nil
}

// VZFile returns the host file descriptor attached to VZFileHandleNetworkDeviceAttachment.
func (n *Netstack) VZFile() *os.File { return n.vzFile }

// SSHLocalPort returns the active loopback TCP port forwarding to guest:22.
func (n *Netstack) SSHLocalPort() int { return n.sshPort }

// MTU returns the active virtual subnet MTU negotiated for this netstack.
func (n *Netstack) MTU() int {
	if n == nil || n.mtu <= 0 {
		return DefaultMTU
	}
	return n.mtu
}

// DialGuestTCP opens a TCP stream directly into the guest IPv4 stack via gvisor.
func (n *Netstack) DialGuestTCP(ctx context.Context, guestAddr string) (net.Conn, error) {
	if n == nil || n.vn == nil {
		return nil, errors.New("netstack not running")
	}
	return n.vn.DialContextTCP(ctx, guestAddr)
}

// AccountRouter returns the live per-account egress router if configured.
func (n *Netstack) AccountRouter() *cage.AccountEgressRouter {
	if n == nil {
		return nil
	}
	return n.router
}

// Close shuts down the SSH forwarder and datagram netstack cleanly.
func (n *Netstack) Close() {
	if n == nil {
		return
	}
	if n.cancel != nil {
		n.cancel()
	}
	if n.sshLn != nil {
		_ = n.sshLn.Close()
	}
	if n.dgramConn != nil {
		_ = n.dgramConn.Close()
	}
	if n.vzFile != nil {
		_ = n.vzFile.Close()
	}
	if n.vn != nil {
		_ = n.vn.Close()
	}
	if n.router != nil {
		n.router.Close()
	}
}

const (
	sshForwarderAcceptInitialBackoff = 5 * time.Millisecond
	sshForwarderAcceptMaxBackoff     = 100 * time.Millisecond
)

func (n *Netstack) serveSSHForwarder(ctx context.Context, ln net.Listener) {
	stop := context.AfterFunc(ctx, func() {
		_ = ln.Close()
	})
	defer stop()
	target := net.JoinHostPort(DefaultGuestIP, "22")
	var backoff time.Duration
	for {
		conn, err := ln.Accept()
		if err != nil {
			if errors.Is(err, net.ErrClosed) || ctx.Err() != nil {
				return
			}
			if backoff == 0 {
				backoff = sshForwarderAcceptInitialBackoff
			} else {
				backoff *= 2
				if backoff > sshForwarderAcceptMaxBackoff {
					backoff = sshForwarderAcceptMaxBackoff
				}
			}
			timer := time.NewTimer(backoff)
			select {
			case <-ctx.Done():
				timer.Stop()
				return
			case <-timer.C:
			}
			continue
		}
		backoff = 0
		p := tcpproxy.DialProxy{
			DialContext: func(dialCtx context.Context, _, _ string) (net.Conn, error) {
				return n.vn.DialContextTCP(dialCtx, target)
			},
		}
		go p.HandleConn(conn)
	}
}

// AccountGuestIP computes a deterministic private IPv4 inside DefaultSubnet
// (192.168.105.100 .. 192.168.105.249) for slot index 0..149.
func AccountGuestIP(slot int) (netip.Addr, error) {
	if slot < 0 || slot > 149 {
		return netip.Addr{}, fmt.Errorf("account network slot %d out of range [0, 149]", slot)
	}
	return netip.AddrFrom4([4]byte{192, 168, 105, byte(AccountNamespaceIPBase + slot)}), nil
}

var (
	dgramRcvBufTiers = []int{8 << 20, 6 << 20, 4 << 20, 2 << 20, 1 << 20}
	dgramSndBufTiers = []int{4 << 20, 2 << 20, 1 << 20}
)

func setSocketBufTiered(setOpt func(size int) error, tiers []int) (int, error) {
	var lastErr error
	for _, sz := range tiers {
		if err := setOpt(sz); err == nil {
			return sz, nil
		} else {
			lastErr = err
		}
	}
	if lastErr == nil {
		lastErr = errors.New("empty socket buffer tier list")
	}
	return 0, lastErr
}

func configureDgramSocketBuffers(fd int, rcvTiers, sndTiers []int) (rcvChosen, sndChosen int, err error) {
	rcvChosen, err = setSocketBufTiered(func(sz int) error {
		return syscall.SetsockoptInt(fd, syscall.SOL_SOCKET, syscall.SO_RCVBUF, sz)
	}, rcvTiers)
	if err != nil {
		return 0, 0, fmt.Errorf("setsockopt SO_RCVBUF: %w", err)
	}
	sndChosen, err = setSocketBufTiered(func(sz int) error {
		return syscall.SetsockoptInt(fd, syscall.SOL_SOCKET, syscall.SO_SNDBUF, sz)
	}, sndTiers)
	if err != nil {
		return 0, 0, fmt.Errorf("setsockopt SO_SNDBUF: %w", err)
	}
	return rcvChosen, sndChosen, nil
}

func createDgramSocketPair() (server, client *os.File, err error) {
	fds, err := syscall.Socketpair(syscall.AF_UNIX, syscall.SOCK_DGRAM, 0)
	if err != nil {
		return nil, nil, err
	}
	// Tiered large socket buffers absorb 4 MiB TCP window bursts without ENOBUFS,
	// and never swallow setsockopt errors into the tiny 2KB/4KB macOS defaults.
	for _, fd := range fds {
		syscall.CloseOnExec(fd)
		if _, _, optErr := configureDgramSocketBuffers(fd, dgramRcvBufTiers, dgramSndBufTiers); optErr != nil {
			_ = syscall.Close(fds[0])
			_ = syscall.Close(fds[1])
			return nil, nil, optErr
		}
	}
	return os.NewFile(uintptr(fds[0]), "vz-net-host"), os.NewFile(uintptr(fds[1]), "vz-net-guest"), nil
}

const (
	dgramENOBUFSMaxRetries    = 10
	dgramENOBUFSPollTimeoutMs = 1
	dgramENOBUFSRetryBackoff  = 50 * time.Microsecond
)

// dgramRetryConn retries ENOBUFS briefly on macOS unixgram sockets using
// unix.Poll(POLLOUT, 1ms) and treats closed connections cleanly for
// gvisor-tap-vsock's AcceptBess loop without per-packet deadline syscalls.
type dgramRetryConn struct {
	net.Conn
	raw syscall.RawConn
}

func newDgramRetryConn(conn net.Conn) *dgramRetryConn {
	var raw syscall.RawConn
	if conn != nil {
		_ = conn.SetReadDeadline(time.Time{})
		if sc, ok := conn.(syscall.Conn); ok {
			raw, _ = sc.SyscallConn()
		}
	}
	return &dgramRetryConn{Conn: conn, raw: raw}
}

// RetriesENOBUFS tells gvisor-tap-vsock's Switch.txBuf that ENOBUFS backoff
// has already been performed by dgramRetryConn.Write, avoiding retry
// amplification while allowing Switch to drop a single congested frame without
// disconnecting the virtual NIC.
func (c *dgramRetryConn) RetriesENOBUFS() bool { return true }

func (c *dgramRetryConn) Read(b []byte) (int, error) {
	n, err := c.Conn.Read(b)
	if err != nil && errors.Is(err, net.ErrClosed) {
		return n, fmt.Errorf("dgramRetryConn closed: %w", err)
	}
	return n, err
}

func (c *dgramRetryConn) waitWritable() {
	if c.raw != nil {
		polled := false
		_ = c.raw.Control(func(fd uintptr) {
			polled = true
			fds := [1]unix.PollFd{{Fd: int32(fd), Events: unix.POLLOUT}}
			_, _ = unix.Poll(fds[:], dgramENOBUFSPollTimeoutMs)
		})
		if polled {
			return
		}
	}
	time.Sleep(dgramENOBUFSRetryBackoff)
}

func (c *dgramRetryConn) Write(b []byte) (int, error) {
	for attempt := 0; attempt < dgramENOBUFSMaxRetries; attempt++ {
		n, err := c.Conn.Write(b)
		if n == 0 && err != nil && errors.Is(err, syscall.ENOBUFS) {
			c.waitWritable()
			continue
		}
		return n, err
	}
	return c.Conn.Write(b)
}
