package virtualnetwork

import (
	"errors"
	"net"
	"net/http"
	"strings"
	"sync"

	"github.com/containers/gvisor-tap-vsock/pkg/services/dhcp"
	"github.com/containers/gvisor-tap-vsock/pkg/services/dns"
	"github.com/containers/gvisor-tap-vsock/pkg/services/forwarder"
	"github.com/containers/gvisor-tap-vsock/pkg/tap"
	"github.com/containers/gvisor-tap-vsock/pkg/types"
	log "github.com/sirupsen/logrus"
	"gvisor.dev/gvisor/pkg/tcpip"
	"gvisor.dev/gvisor/pkg/tcpip/adapters/gonet"
	"gvisor.dev/gvisor/pkg/tcpip/network/ipv4"
	"gvisor.dev/gvisor/pkg/tcpip/stack"
	"gvisor.dev/gvisor/pkg/tcpip/transport/tcp"
	"gvisor.dev/gvisor/pkg/tcpip/transport/udp"
)

func isExpectedClosedErr(err error) bool {
	if err == nil {
		return true
	}
	if errors.Is(err, net.ErrClosed) {
		return true
	}
	msg := err.Error()
	return strings.Contains(msg, "use of closed network connection") ||
		strings.Contains(msg, "endpoint is closed") ||
		strings.Contains(msg, "operation aborted")
}

func addServices(configuration *types.Configuration, s *stack.Stack, ipPool *tap.IPPool) (http.Handler, func(), error) {
	var natLock sync.Mutex
	translation := parseNATTable(configuration)

	tcpForwarder := forwarder.TCP(s, translation, &natLock, configuration.Ec2MetadataAccess, configuration.Outbound, configuration.DialContext)
	s.SetTransportProtocolHandler(tcp.ProtocolNumber, tcpForwarder.HandlePacket)
	udpForwarder := forwarder.UDP(s, translation, &natLock, configuration.Ec2MetadataAccess, configuration.Outbound)
	s.SetTransportProtocolHandler(udp.ProtocolNumber, udpForwarder.HandlePacket)

	dnsMux, closeDNS, err := dnsServer(configuration, s)
	if err != nil {
		return nil, nil, err
	}

	dhcpMux, closeDHCP, err := dhcpServer(configuration, s, ipPool)
	if err != nil {
		closeDNS()
		return nil, nil, err
	}

	forwarderMux, closeFwd, err := forwardHostVM(configuration, s)
	if err != nil {
		closeDHCP()
		closeDNS()
		return nil, nil, err
	}
	mux := http.NewServeMux()
	mux.Handle("/forwarder/", http.StripPrefix("/forwarder", forwarderMux))
	mux.Handle("/dhcp/", http.StripPrefix("/dhcp", dhcpMux))
	mux.Handle("/dns/", http.StripPrefix("/dns", dnsMux))
	cleanup := func() {
		closeFwd()
		closeDHCP()
		closeDNS()
	}
	return mux, cleanup, nil
}

func parseNATTable(configuration *types.Configuration) map[tcpip.Address]tcpip.Address {
	translation := make(map[tcpip.Address]tcpip.Address)
	for source, destination := range configuration.NAT {
		translation[tcpip.AddrFrom4Slice(net.ParseIP(source).To4())] = tcpip.AddrFrom4Slice(net.ParseIP(destination).To4())
	}
	return translation
}

func dnsServer(configuration *types.Configuration, s *stack.Stack) (http.Handler, func(), error) {
	udpConn, err := gonet.DialUDP(s, &tcpip.FullAddress{
		NIC:  1,
		Addr: tcpip.AddrFrom4Slice(net.ParseIP(configuration.GatewayIP).To4()),
		Port: uint16(53),
	}, nil, ipv4.ProtocolNumber)
	if err != nil {
		return nil, nil, err
	}

	tcpLn, err := gonet.ListenTCP(s, tcpip.FullAddress{
		NIC:  1,
		Addr: tcpip.AddrFrom4Slice(net.ParseIP(configuration.GatewayIP).To4()),
		Port: uint16(53),
	}, ipv4.ProtocolNumber)
	if err != nil {
		_ = udpConn.Close()
		return nil, nil, err
	}

	server, err := dns.New(udpConn, tcpLn, configuration.DNS)
	if err != nil {
		_ = tcpLn.Close()
		_ = udpConn.Close()
		return nil, nil, err
	}

	server.SetPolicy(configuration.DNSNames, configuration.DNSAnswered)
	server.SetExchange(configuration.DNSExchange)

	go func() {
		if err := server.Serve(); !isExpectedClosedErr(err) {
			log.Error(err)
		}
	}()
	go func() {
		if err := server.ServeTCP(); !isExpectedClosedErr(err) {
			log.Error(err)
		}
	}()
	return server.Mux(), func() { _ = server.Close() }, nil
}

func dhcpServer(configuration *types.Configuration, s *stack.Stack, ipPool *tap.IPPool) (http.Handler, func(), error) {
	server, err := dhcp.New(configuration, s, ipPool)
	if err != nil {
		return nil, nil, err
	}
	go func() {
		if err := server.Serve(); !isExpectedClosedErr(err) {
			log.Error(err)
		}
	}()
	return server.Mux(), func() { _ = server.Close() }, nil
}

func forwardHostVM(configuration *types.Configuration, s *stack.Stack) (http.Handler, func(), error) {
	fw := forwarder.NewPortsForwarder(s)
	for local, remote := range configuration.Forwards {
		if strings.HasPrefix(local, "udp:") {
			if err := fw.Expose(types.UDP, strings.TrimPrefix(local, "udp:"), remote); err != nil {
				_ = fw.Close()
				return nil, nil, err
			}
		} else {
			if err := fw.Expose(types.TCP, local, remote); err != nil {
				_ = fw.Close()
				return nil, nil, err
			}
		}
	}
	return fw.Mux(), func() { _ = fw.Close() }, nil
}
