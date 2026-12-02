//go:build darwin

package vzengine

import (
	"bytes"
	"syscall"
	"testing"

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
