package managedproxy

import (
	"os"
	"path/filepath"
	"testing"
)

func TestLinuxPhysicalRouteSkipsTUNAndUsesLowestMetric(t *testing.T) {
	const routes = `Iface Destination Gateway Flags RefCnt Use Metric Mask MTU Window IRTT
tun0 00000000 00000000 0001 0 0 0 00000000 0 0 0
ens5 00000000 0100000A 0003 0 0 100 00000000 0 0 0
eth1 00000000 0100000A 0003 0 0 20 00000000 0 0 0
eth2 00000000 0100000A 0203 0 0 1 00000000 0 0 0
eth3 00000000 0100000A 0002 0 0 1 00000000 0 0 0
eth4 00000000 0100000A 0003 0 0 1 0000FFFF 0 0 0
`
	for _, tc := range []struct {
		name   string
		usable map[string]bool
		want   string
	}{
		{"physical metric", map[string]bool{"ens5": true, "eth1": true, "eth2": true, "eth3": true, "eth4": true}, "eth1"},
		{"cloud virtio", map[string]bool{"ens5": true}, "ens5"},
		{"disconnected physical interfaces", map[string]bool{}, ""},
		{"reject and inactive routes", map[string]bool{"eth2": true, "eth3": true, "eth4": true}, ""},
	} {
		t.Run(tc.name, func(t *testing.T) {
			got, err := selectLinuxPhysicalInterface(routes, tc.usable)
			if got != tc.want || (err != nil) != (tc.want == "") {
				t.Fatalf("got %q, %v; want %q", got, err, tc.want)
			}
		})
	}
}

func TestLinuxPhysicalBackedInterfaceAllowsBridgeBondVLANAndRejectsVirtual(t *testing.T) {
	sysNet := t.TempDir()
	mk := func(rel string) {
		t.Helper()
		if err := os.MkdirAll(filepath.Join(sysNet, rel), 0o755); err != nil {
			t.Fatal(err)
		}
	}
	touch := func(rel string) {
		t.Helper()
		p := filepath.Join(sysNet, rel)
		if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(p, nil, 0o600); err != nil {
			t.Fatal(err)
		}
	}
	// Physical NIC eth0
	mk("eth0/device")
	// VLAN eth0.100 -> lower_eth0
	mk("eth0.100/lower_eth0")
	// Bond bond0 -> lower_eth0
	mk("bond0/lower_eth0")
	// Host bridge br0 -> brif/bond0 (nested bridge over bond over physical NIC)
	mk("br0/brif/bond0")
	// Pure virtual Docker bridge docker0 -> brif/veth123 (no device)
	mk("veth123")
	mk("docker0/brif/veth123")
	// TUN / WireGuard interfaces
	touch("tun0/tun_flags")
	mk("wg0")

	for iface, want := range map[string]bool{
		"eth0":     true,
		"eth0.100": true,
		"bond0":    true,
		"br0":      true,
		"docker0":  false,
		"veth123":  false,
		"tun0":     false,
		"wg0":      false,
	} {
		got := isLinuxPhysicalBackedInterface(sysNet, iface, 0, map[string]bool{})
		if got != want {
			t.Errorf("isLinuxPhysicalBackedInterface(%q) = %v, want %v", iface, got, want)
		}
	}
}
