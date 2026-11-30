package managedproxy

import (
	"context"
	"errors"
	"net"
	"os"
	"path/filepath"
	"strconv"
	"strings"
)

// isLinuxPhysicalBackedInterface reports whether ifaceName under sysClassNet is
// a physical/cloud hardware NIC (has a `device` sysfs entry) or a host-level
// composite interface (bridge `br0`, bond `bond0`, VLAN `eth0.100`, team, etc.)
// whose lower_/brif/ members trace back to at least one physical/cloud NIC.
// Pure virtual interfaces (TUN, WireGuard, veth, container bridges without a
// physical uplink) have no physical backing device and are rejected.
func isLinuxPhysicalBackedInterface(sysClassNet, ifaceName string, depth int, visited map[string]bool) bool {
	if ifaceName == "" || depth > 8 || visited[ifaceName] {
		return false
	}
	visited[ifaceName] = true
	dir := filepath.Join(sysClassNet, ifaceName)
	// Reject TUN/TAP explicitly even if somehow stacked.
	if _, err := os.Stat(filepath.Join(dir, "tun_flags")); err == nil {
		return false
	}
	if _, err := os.Stat(filepath.Join(dir, "device")); err == nil {
		return true
	}
	// Check Linux sysfs lower_<ifname> links (VLAN, bond, bridge, macvlan, team).
	if entries, err := os.ReadDir(dir); err == nil {
		for _, entry := range entries {
			name := entry.Name()
			if !strings.HasPrefix(name, "lower_") {
				continue
			}
			lowerName := strings.TrimPrefix(name, "lower_")
			if isLinuxPhysicalBackedInterface(sysClassNet, lowerName, depth+1, visited) {
				return true
			}
		}
	}
	// Also inspect bridge slave directory brif/<member> for older kernels/setups.
	if slaves, err := os.ReadDir(filepath.Join(dir, "brif")); err == nil {
		for _, slave := range slaves {
			if isLinuxPhysicalBackedInterface(sysClassNet, slave.Name(), depth+1, visited) {
				return true
			}
		}
	}
	return false
}

func linuxPhysicalInterface(ctx context.Context) (string, error) {
	if err := ctx.Err(); err != nil {
		return "", err
	}
	routes, err := os.ReadFile("/proc/net/route")
	if err != nil {
		return "", errors.New("无法读取 Linux IPv4 路由，请检查主机网络后重试")
	}
	interfaces, err := net.Interfaces()
	if err != nil {
		return "", err
	}
	usable := map[string]bool{}
	for _, iface := range interfaces {
		if iface.Flags&net.FlagUp == 0 || iface.Flags&net.FlagLoopback != 0 {
			continue
		}
		if !isLinuxPhysicalBackedInterface("/sys/class/net", iface.Name, 0, map[string]bool{}) {
			continue
		}
		addresses, _ := iface.Addrs()
		for _, address := range addresses {
			ip, _, err := net.ParseCIDR(address.String())
			if err == nil && ip.To4() != nil && !ip.IsLinkLocalUnicast() && !ip.IsUnspecified() {
				usable[iface.Name] = true
			}
		}
	}
	return selectLinuxPhysicalInterface(string(routes), usable)
}

func selectLinuxPhysicalInterface(routes string, usable map[string]bool) (string, error) {
	selected := ""
	var best uint64
	for _, line := range strings.Split(routes, "\n") {
		fields := strings.Fields(line)
		if len(fields) < 8 || !usable[fields[0]] || fields[1] != "00000000" || fields[7] != "00000000" {
			continue
		}
		flags, flagErr := strconv.ParseUint(fields[3], 16, 32)
		metric, metricErr := strconv.ParseUint(fields[6], 10, 64)
		// Require an active default route; reject unreachable routes.
		if flagErr != nil || metricErr != nil || flags&1 == 0 || flags&0x200 != 0 {
			continue
		}
		if selected == "" || metric < best || metric == best && fields[0] < selected {
			selected, best = fields[0], metric
		}
	}
	if selected == "" {
		return "", errors.New("未找到带 IPv4 默认路由的物理或云主机网卡；LadyBox 外网保持关闭，请连接网络后重试")
	}
	return selected, nil
}
