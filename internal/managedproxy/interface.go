package managedproxy

import (
	"context"
	"errors"
	"net"
	"os"
	"os/exec"
	"regexp"
	"strings"
	"time"

	"go.yaml.in/yaml/v3"
)

// UplinkSnapshot fingerprints the active physical IPv4 uplink so callers can
// detect Wi-Fi/hotspot/router switches even when the BSD device name (e.g. en0) stays unchanged.
type UplinkSnapshot struct {
	Name    string `json:"name"`
	IPv4    string `json:"ipv4"`
	Gateway string `json:"gateway"`
}

// Equal reports whether two uplink snapshots represent the exact same physical interface, IPv4, and gateway.
func (u UplinkSnapshot) Equal(other UplinkSnapshot) bool {
	return u.Name == other.Name && u.IPv4 == other.IPv4 && u.Gateway == other.Gateway
}

// Fingerprint returns a canonical non-empty key for comparing uplink transitions.
func (u UplinkSnapshot) Fingerprint() string {
	if u.Name == "" && u.IPv4 == "" && u.Gateway == "" {
		return ""
	}
	return u.Name + "|" + u.IPv4 + "|" + u.Gateway
}

// PhysicalUplink resolves the system's preferred reachable IPv4 hardware uplink
// together with its current local IPv4 address and IPv4 gateway.
func PhysicalUplink(ctx context.Context) (UplinkSnapshot, error) {
	ctx, cancel := context.WithTimeout(ctx, 4*time.Second)
	defer cancel()
	hardware, err := exec.CommandContext(ctx, "/usr/sbin/networksetup", "-listallhardwareports").Output()
	if err != nil {
		return UplinkSnapshot{}, errors.New("无法读取物理网卡，请检查主机网络后重试")
	}
	route, _ := exec.CommandContext(ctx, "/sbin/route", "-n", "get", "default").Output()
	nwi, _ := exec.CommandContext(ctx, "/usr/sbin/scutil", "--nwi").Output()
	usableIPs := map[string]string{}
	interfaces, err := net.Interfaces()
	if err != nil {
		return UplinkSnapshot{}, err
	}
	for _, iface := range interfaces {
		if iface.Flags&net.FlagUp == 0 || iface.Flags&net.FlagLoopback != 0 {
			continue
		}
		addresses, _ := iface.Addrs()
		for _, address := range addresses {
			ip, _, err := net.ParseCIDR(address.String())
			if err == nil && ip.To4() != nil && !ip.IsLinkLocalUnicast() && !ip.IsUnspecified() {
				if _, exists := usableIPs[iface.Name]; !exists {
					usableIPs[iface.Name] = ip.To4().String()
				}
			}
		}
	}
	snap, err := selectPhysicalUplink(string(route), string(hardware), string(nwi), usableIPs)
	if err != nil {
		return UplinkSnapshot{}, err
	}
	// If the global default route currently points to a host VPN tunnel (utun*),
	// query the scoped physical route so Wi-Fi/router switches on en0 still change Gateway.
	if snap.Gateway == "" && snap.Name != "" {
		if scopedRoute, scopedErr := exec.CommandContext(ctx, "/sbin/route", "-n", "get", "-ifscope", snap.Name, "default").Output(); scopedErr == nil {
			if scopedIface, scopedGW := parseDefaultRoute(string(scopedRoute)); scopedGW != "" && (scopedIface == "" || scopedIface == snap.Name) {
				snap.Gateway = scopedGW
			}
		}
	}
	return snap, nil
}

// PhysicalInterface uses the system's preferred reachable IPv4 hardware port.
// A route through utun is not a physical uplink, even when it is the default.
func PhysicalInterface(ctx context.Context) (string, error) {
	snap, err := PhysicalUplink(ctx)
	if err != nil {
		return "", err
	}
	return snap.Name, nil
}

func parseDefaultRoute(route string) (iface string, gateway string) {
	for _, line := range strings.Split(route, "\n") {
		fields := strings.Fields(line)
		if len(fields) < 2 {
			continue
		}
		switch fields[0] {
		case "interface:":
			iface = fields[1]
		case "gateway:":
			if ip := net.ParseIP(fields[1]); ip != nil && ip.To4() != nil {
				gateway = ip.To4().String()
			}
		}
	}
	return iface, gateway
}

func selectPhysicalUplink(route, hardware, nwi string, usableIPs map[string]string) (UplinkSnapshot, error) {
	usable := make(map[string]bool, len(usableIPs))
	for name, ip := range usableIPs {
		if strings.TrimSpace(ip) != "" {
			usable[name] = true
		}
	}
	name, err := selectPhysicalInterface(route, hardware, nwi, usable)
	if err != nil {
		return UplinkSnapshot{}, err
	}
	routeIface, routeGW := parseDefaultRoute(route)
	gw := ""
	if routeIface == name {
		gw = routeGW
	}
	return UplinkSnapshot{
		Name:    name,
		IPv4:    strings.TrimSpace(usableIPs[name]),
		Gateway: gw,
	}, nil
}

// macOS also exposes packet tunnels, bridges, VM links, AWDL and other
// service interfaces through network tools. They can carry an IPv4 address,
// but they are not a physical uplink and must not become the proxy's binding.
var macVirtualInterface = regexp.MustCompile(`(?i)^(?:utun|bridge|vmen|vmenet|vmnet|tap|lima|awdl|llw|p2p|gif|stf|anpi|ap)[0-9]+$`)

func isVirtualMACInterface(name string) bool {
	return macVirtualInterface.MatchString(name)
}

func selectPhysicalInterface(route, hardware, nwi string, usable map[string]bool) (string, error) {
	physical := map[string]bool{}
	for _, line := range strings.Split(hardware, "\n") {
		fields := strings.Fields(line)
		if len(fields) == 2 && fields[0] == "Device:" && usable[fields[1]] && !isVirtualMACInterface(fields[1]) {
			physical[fields[1]] = true
		}
	}
	// scutil lists interfaces in network priority order. Only its reachable
	// IPv4 section is relevant to the proxy's IPv4 infrastructure transport.
	inIPv4, candidate := false, ""
	reachable := []string{}
	for _, line := range strings.Split(nwi, "\n") {
		line = strings.TrimSpace(line)
		if strings.HasPrefix(line, "IPv4 network interface information") {
			inIPv4 = true
		} else if strings.HasPrefix(line, "IPv6 network interface information") {
			break
		}
		if !inIPv4 {
			continue
		}
		fields := strings.Fields(line)
		if len(fields) >= 3 && fields[1] == ":" && fields[2] == "flags" {
			candidate = fields[0]
		}
		if strings.HasPrefix(line, "reach") && strings.Contains(line, "(Reachable)") && physical[candidate] {
			reachable = append(reachable, candidate)
		}
	}
	for _, line := range strings.Split(route, "\n") {
		fields := strings.Fields(line)
		if len(fields) == 2 && fields[0] == "interface:" {
			for _, name := range reachable {
				if fields[1] == name {
					return name, nil
				}
			}
		}
	}
	if len(reachable) > 0 {
		return reachable[0], nil
	}
	return "", errors.New("未找到可用的物理 IPv4 网卡；LadyBox 外网保持关闭，请连接网络后重试")
}

// BindInterface changes only the core's host transport. MATCH routing and
// proxy credentials remain intact; this does not create a guest direct route.
func BindInterface(data []byte, name string) ([]byte, error) {
	if name == "" {
		return nil, errors.New("缺少物理网卡，不能启动代理")
	}
	var config map[string]any
	if err := yaml.Unmarshal(data, &config); err != nil || config == nil {
		return nil, errors.New("代理运行配置无效")
	}
	config["interface-name"] = name
	// Older imports may carry a node-level binding, which overrides the global.
	if nodes, ok := config["proxies"].([]any); ok {
		for _, item := range nodes {
			if node, ok := item.(map[string]any); ok {
				if _, bound := node["interface-name"]; bound {
					node["interface-name"] = name
				}
			}
		}
	}
	return yaml.Marshal(config)
}

func BoundInterface(path string) (string, error) {
	data, err := os.ReadFile(path)
	if err != nil {
		return "", err
	}
	var config struct {
		Interface string `yaml:"interface-name"`
	}
	if err := yaml.Unmarshal(data, &config); err != nil {
		return "", err
	}
	return config.Interface, nil
}
