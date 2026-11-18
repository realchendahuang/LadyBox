// SPDX-License-Identifier: Apache-2.0

// Package guestidentity creates public, per-environment machine identifiers.
// These identifiers are not credentials and must never be used for authentication.
package guestidentity

import (
	"bytes"
	"crypto/rand"
	"errors"
	"fmt"
	"io"
	"net"
	"regexp"
	"strings"
)

type Identity struct {
	Hostname          string `json:"hostname" yaml:"hostname"`
	UUID              string `json:"uuid" yaml:"uuid"`
	MACAddress        string `json:"macAddress" yaml:"macAddress"`
	GatewayMACAddress string `json:"gatewayMacAddress" yaml:"gatewayMacAddress"`
}

// Public IEEE-assigned hardware NIC OUIs (all globally administered unicast:
// byte[0] & 0x03 == 0, never QEMU/Lima/Hyper-V/VirtualBox/VMware virtual OUIs).
var pcGuestOUIs = [][3]byte{
	{0xa4, 0xbb, 0x6d}, // Intel
	{0x8c, 0x8c, 0xaa}, // Intel
	{0x3c, 0x7c, 0x3f}, // ASUSTek / Intel
	{0x00, 0xe0, 0x4c}, // Realtek
	{0xb0, 0x6e, 0xbf}, // ASUSTek
	{0xf8, 0xbc, 0x12}, // Dell
	{0x00, 0x0e, 0xc6}, // ASIX USB Ethernet
	{0xdc, 0xa6, 0x32}, // Broadcom / Workstation
}

var appleGuestOUIs = [][3]byte{
	{0xf0, 0x18, 0x98}, // Apple, Inc.
	{0x3c, 0x22, 0xfb}, // Apple, Inc.
	{0xa4, 0x83, 0xe7}, // Apple, Inc.
	{0xbc, 0xd0, 0x74}, // Apple, Inc.
	{0xe0, 0xb5, 0x5f}, // Apple, Inc.
}

var gatewayOUIs = [][3]byte{
	{0x00, 0x1e, 0xbd}, // Cisco
	{0xc0, 0x25, 0xe9}, // TP-Link
	{0xb0, 0xbe, 0x76}, // TP-Link
	{0x04, 0xd9, 0xf5}, // ASUSTek Router
}

// New uses independent random bytes for the hostname, UUID and both MACs.
// Persist its result at creation; reconnecting must reuse the saved identity.
func New() (*Identity, error) { return generateForOS(rand.Reader, "") }

// NewForOS generates an OS-matched hostname and vendor-OUI MAC pair ("darwin",
// "linux", or "windows") without setting the virtual-NIC locally-administered bit.
func NewForOS(osName string) (*Identity, error) { return generateForOS(rand.Reader, osName) }

func generate(random io.Reader) (*Identity, error) { return generateForOS(random, "") }

func generateForOS(random io.Reader, osName string) (*Identity, error) {
	hostname, err := generateHostnameForOS(random, osName)
	if err != nil {
		return nil, fmt.Errorf("generate guest hostname: %w", err)
	}
	var b [28]byte
	if _, err := io.ReadFull(random, b[:]); err != nil {
		return nil, err
	}
	b[6] = b[6]&0x0f | 0x40
	b[8] = b[8]&0x3f | 0x80

	ouis := pcGuestOUIs[:]
	if strings.EqualFold(osName, "darwin") || strings.EqualFold(osName, "macos") {
		ouis = appleGuestOUIs[:]
	}
	guestOUI := ouis[int(b[16])%len(ouis)]
	gwOUI := gatewayOUIs[int(b[22])%len(gatewayOUIs)]
	guestBytes := []byte{guestOUI[0], guestOUI[1], guestOUI[2], b[19], b[20], b[21]}
	gatewayBytes := []byte{gwOUI[0], gwOUI[1], gwOUI[2], b[25], b[26], b[27]}
	if bytes.Equal(guestBytes[3:], []byte{0, 0, 0}) {
		guestBytes[5] = 1
	}
	if bytes.Equal(gatewayBytes[3:], []byte{0, 0, 0}) {
		gatewayBytes[5] = 2
	}
	guest := net.HardwareAddr(guestBytes).String()
	gateway := net.HardwareAddr(gatewayBytes).String()
	if guest == gateway {
		gatewayBytes[5] ^= 1
		gateway = net.HardwareAddr(gatewayBytes).String()
	}
	return &Identity{
		Hostname:   hostname,
		UUID:       fmt.Sprintf("%x-%x-%x-%x-%x", b[:4], b[4:6], b[6:8], b[8:10], b[10:16]),
		MACAddress: guest, GatewayMACAddress: gateway,
	}, nil
}

var hostnamePattern = regexp.MustCompile(`^[A-Za-z](?:[A-Za-z0-9-]{0,13}[A-Za-z0-9])?$`)
var uuidPattern = regexp.MustCompile(`^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$`)

func (i *Identity) Validate() error {
	if i == nil || !hostnamePattern.MatchString(i.Hostname) || !uuidPattern.MatchString(i.UUID) {
		return errors.New("invalid guest hostname or UUID")
	}
	for _, text := range []string{i.MACAddress, i.GatewayMACAddress} {
		mac, err := net.ParseMAC(text)
		if err != nil || len(mac) != 6 || mac.String() != text || mac[0]&1 != 0 || bytes.Equal(mac, make([]byte, 6)) {
			return errors.New("guest MAC must be a canonical unicast non-zero address")
		}
	}
	if i.MACAddress == i.GatewayMACAddress {
		return errors.New("guest and gateway MAC must differ")
	}
	return nil
}

// MachineID is the systemd/D-Bus representation of the environment UUID.
func (i *Identity) MachineID() string { return strings.ReplaceAll(i.UUID, "-", "") }
