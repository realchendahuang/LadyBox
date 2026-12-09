package managedproxy

import (
	"errors"
	"fmt"
	"regexp"
	"strings"
)

const (
	dedicatedPortMin = 17900
	dedicatedPortMax = 17999
)

var (
	validListenerID    = regexp.MustCompile(`^[a-zA-Z0-9_-]{1,48}$`)
	checkPortAvailable = checkSinglePortAvailable
)

// DedicatedListener binds a dedicated loopback mixed (SOCKS5/HTTP) port inside
// the single managed Mihomo core and routes its traffic through IN-NAME rules
// placed after no-resolve reserved-CIDR REJECT rules and before resolving
// IP-CIDR REJECT rules, so literal private IPs are blocked while dedicated-account
// domain requests never trigger DoH via the primary CAGE group.
type DedicatedListener struct {
	ID     string `json:"id"`
	Label  string `json:"label,omitempty"`
	NodeID string `json:"node_id"`
	Port   int    `json:"port"`
	Auth   string `json:"auth"`
}

// Endpoint returns the authenticated loopback SOCKS5 URL for this listener.
func (l DedicatedListener) Endpoint() string {
	return fmt.Sprintf("socks5://cage:%s@127.0.0.1:%d", l.Auth, l.Port)
}

// EnsureDedicatedListener creates or updates a dedicated per-account/per-profile
// listener bound to nodeID on the single Mihomo core. When preferredPort is 0,
// an unused port is allocated automatically in [17900, 17999].
func (s *Store) EnsureDedicatedListener(id, label, nodeID string, preferredPort int) (DedicatedListener, error) {
	id = strings.TrimSpace(id)
	label = strings.TrimSpace(label)
	nodeID = strings.TrimSpace(nodeID)
	if !validListenerID.MatchString(id) {
		return DedicatedListener{}, errors.New("独立出口监听标识无效（仅允许 1–48 位字母、数字、下划线或连字符）")
	}
	if _, ok := s.Find(nodeID); !ok {
		return DedicatedListener{}, errors.New("独立出口所绑定的节点不存在")
	}
	if preferredPort != 0 && (preferredPort < 1024 || preferredPort > 65535) {
		return DedicatedListener{}, errors.New("独立出口端口应为 1024–65535")
	}

	usedPorts := map[int]string{s.Port: "__main__"}
	existingIdx := -1
	for i, l := range s.Listeners {
		if l.ID == id {
			existingIdx = i
			continue
		}
		usedPorts[l.Port] = l.ID
	}

	var existing DedicatedListener
	if existingIdx >= 0 {
		existing = s.Listeners[existingIdx]
	}

	port := preferredPort
	if port == 0 {
		if existing.Port >= 1024 && existing.Port <= 65535 && usedPorts[existing.Port] == "" {
			port = existing.Port
		} else {
			for candidate := dedicatedPortMin; candidate <= dedicatedPortMax; candidate++ {
				if usedPorts[candidate] == "" && checkPortAvailable(candidate) {
					port = candidate
					break
				}
			}
		}
	}
	if port == 0 {
		return DedicatedListener{}, errors.New("没有可用的独立出口本地端口（17900–17999 已满或均被占用）")
	}
	if owner := usedPorts[port]; owner != "" {
		return DedicatedListener{}, fmt.Errorf("端口 %d 已被占用", port)
	}
	if port != existing.Port && !checkPortAvailable(port) {
		return DedicatedListener{}, fmt.Errorf("端口 %d 已被宿主机其他进程占用，请更换独立端口", port)
	}

	auth := existing.Auth
	if len(auth) != 48 {
		auth = Token()
	}
	entry := DedicatedListener{
		ID:     id,
		Label:  label,
		NodeID: nodeID,
		Port:   port,
		Auth:   auth,
	}
	if existingIdx >= 0 {
		s.Listeners[existingIdx] = entry
	} else {
		s.Listeners = append(s.Listeners, entry)
	}
	return entry, nil
}

// RemoveDedicatedListener deletes a dedicated listener by ID.
func (s *Store) RemoveDedicatedListener(id string) bool {
	for i, l := range s.Listeners {
		if l.ID == id {
			s.Listeners = append(s.Listeners[:i], s.Listeners[i+1:]...)
			return true
		}
	}
	return false
}

// FindDedicatedListener looks up a dedicated listener by ID.
func (s Store) FindDedicatedListener(id string) (DedicatedListener, bool) {
	for _, l := range s.Listeners {
		if l.ID == id {
			return l, true
		}
	}
	return DedicatedListener{}, false
}

func (s Store) runtimeListeners() ([]map[string]any, error) {
	if len(s.Listeners) == 0 {
		return nil, nil
	}
	seenID := map[string]bool{}
	seenPort := map[int]bool{s.Port: true}
	out := make([]map[string]any, 0, len(s.Listeners))
	for _, l := range s.Listeners {
		if !validListenerID.MatchString(l.ID) || seenID[l.ID] {
			return nil, fmt.Errorf("独立出口监听标识无效或重复：%q", l.ID)
		}
		if l.Port < 1024 || l.Port > 65535 || seenPort[l.Port] {
			return nil, fmt.Errorf("独立出口监听端口冲突：%d", l.Port)
		}
		if len(l.Auth) != 48 {
			return nil, fmt.Errorf("独立出口监听 %q 鉴权凭据无效", l.ID)
		}
		if _, ok := s.Find(l.NodeID); !ok {
			return nil, fmt.Errorf("独立出口监听 %q 绑定的节点已不存在", l.ID)
		}
		seenID[l.ID] = true
		seenPort[l.Port] = true
		out = append(out, map[string]any{
			"name":   "cage-dedicated-" + l.ID,
			"type":   "mixed",
			"port":   l.Port,
			"listen": "127.0.0.1",
			"udp":    false,
			"users": []map[string]string{
				{"username": "cage", "password": l.Auth},
			},
		})
	}
	return out, nil
}
