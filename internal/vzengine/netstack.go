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

	"github.com/sylvinus/agent-vm/internal/cage"
)

// Netstack runs an in-process gvisor-tap-vsock virtual network directly coupled
// to Apple Virtualization's VZFileHandleNetworkDeviceAttachment via an
// AF_UNIX SOCK_DGRAM socketpair (zero external usernet daemon or SCM_RIGHTS).
type Netstack struct {
	vn         *virtualnetwork.VirtualNetwork
	vzFile     *os.File
	dgramConn  net.Conn
	sshLn      net.Listener
	sshPort    int
	cancel     context.CancelFunc
	router     *cage.AccountEgressRouter
	logger     *slog.Logger
}

// NetstackOptions configures the isolated IPv4-only virtual network stack.
type NetstackOptions struct {
	GuestMAC      string
	GatewayMAC    string
	SSHLocalPort  int
	Outbound      types.Outbound
	DialContext   types.DialContext
	DNSExchange   func(context.Context, *dns.Msg) (*dns.Msg, error)
	DroppedIPv6   func([]byte)
	DNSNames      func(string) bool
	DNSAnswered   func(string, []net.IP)
	AccountRouter *cage.AccountEgressRouter
	Logger        *slog.Logger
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

	cfg := &types.Configuration{
		Debug:             false,
		MTU:               DefaultMTU,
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
		return nil, fmt.Errorf("create vz network socketpair: %w", err)
	}
	rawConn, err := net.FileConn(serverFile)
	_ = serverFile.Close()
	if err != nil {
		_ = vzFile.Close()
		return nil, fmt.Errorf("wrap netstack socketpair: %w", err)
	}

	ctx, cancel := context.WithCancel(parent)
	dgram := &dgramRetryConn{Conn: rawConn}

	ns := &Netstack{
		vn:        vn,
		vzFile:    vzFile,
		dgramConn: dgram,
		cancel:    cancel,
		router:    opts.AccountRouter,
		logger:    opts.Logger,
	}

	go func() {
		<-ctx.Done()
		_ = dgram.Close()
	}()
	go func() {
		if err := vn.AcceptBess(ctx, dgram); err != nil && ctx.Err() == nil && opts.Logger != nil {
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
	if n.router != nil {
		n.router.Close()
	}
}

func (n *Netstack) serveSSHForwarder(ctx context.Context, ln net.Listener) {
	go func() {
		<-ctx.Done()
		_ = ln.Close()
	}()
	target := net.JoinHostPort(DefaultGuestIP, "22")
	for {
		conn, err := ln.Accept()
		if err != nil {
			if errors.Is(err, net.ErrClosed) || ctx.Err() != nil {
				return
			}
			continue
		}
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

func createDgramSocketPair() (server, client *os.File, err error) {
	fds, err := syscall.Socketpair(syscall.AF_UNIX, syscall.SOCK_DGRAM, 0)
	if err != nil {
		return nil, nil, err
	}
	// Large socket buffers eliminate datagram drops under burst VNC/IDE traffic.
	const (
		sendBuf = 1 << 20
		recvBuf = 4 << 20
	)
	for _, fd := range fds {
		_ = syscall.SetsockoptInt(fd, syscall.SOL_SOCKET, syscall.SO_SNDBUF, sendBuf)
		_ = syscall.SetsockoptInt(fd, syscall.SOL_SOCKET, syscall.SO_RCVBUF, recvBuf)
		syscall.CloseOnExec(fd)
	}
	return os.NewFile(uintptr(fds[0]), "vz-net-host"), os.NewFile(uintptr(fds[1]), "vz-net-guest"), nil
}

// dgramRetryConn retries ENOBUFS briefly on macOS unixgram sockets and treats
// closed connections cleanly for gvisor-tap-vsock's AcceptBess loop.
type dgramRetryConn struct {
	net.Conn
}

func (c *dgramRetryConn) Read(b []byte) (int, error) {
	if err := c.Conn.SetReadDeadline(time.Time{}); err != nil && errors.Is(err, net.ErrClosed) {
		return 0, errors.New("dgramRetryConn closed")
	}
	return c.Conn.Read(b)
}

func (c *dgramRetryConn) Write(b []byte) (int, error) {
	for attempt := 0; attempt < 200; attempt++ {
		n, err := c.Conn.Write(b)
		if n == 0 && err != nil && errors.Is(err, syscall.ENOBUFS) {
			time.Sleep(100 * time.Microsecond)
			continue
		}
		return n, err
	}
	return c.Conn.Write(b)
}
