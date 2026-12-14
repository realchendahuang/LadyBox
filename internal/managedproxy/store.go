// Package managedproxy owns Cage's private proxy sources and generated core configuration.
package managedproxy

import (
	"bytes"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"maps"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/sylvinus/agent-vm/internal/exitpolicy"
	"github.com/sylvinus/agent-vm/internal/host"
	"go.yaml.in/yaml/v3"
)

const Group = "CAGE"
const MaxImport = 8 << 20
const maxStoreSize = 32 << 20

type Node struct {
	ID     string         `json:"id"`
	Name   string         `json:"name"`
	Type   string         `json:"type"`
	Config map[string]any `json:"config"`
}
type Source struct {
	ID        string      `json:"id"`
	Name      string      `json:"name"`
	URL       string      `json:"url,omitempty"`
	Interval  int         `json:"interval_hours"`
	Updated   time.Time   `json:"updated_at"`
	Attempted time.Time   `json:"attempted_at"`
	Error     string      `json:"error,omitempty"`
	Usage     string      `json:"usage,omitempty"`
	Nodes     []Node      `json:"nodes"`
	Skipped   []NodeIssue `json:"skipped,omitempty"`
}
type Store struct {
	Version      int                          `json:"version"`
	Port         int                          `json:"port"`
	Auth         string                       `json:"auth"`
	Revision     string                       `json:"revision"`
	Selected     string                       `json:"selected"`
	Chain        []string                     `json:"chain,omitempty"`
	Sources      []Source                     `json:"sources"`
	ExitPolicies map[string]exitpolicy.Policy `json:"exit_policies,omitempty"`
	Listeners    []DedicatedListener          `json:"listeners,omitempty"`
}

func Token() string {
	b := make([]byte, 24)
	if _, err := rand.Read(b); err != nil {
		panic(err)
	}
	return hex.EncodeToString(b)
}
func Dir(profile string) string { return filepath.Join(profile, "proxy") }

func defaultEmptyStore() Store {
	return Store{Version: 1, Port: 17896, Auth: Token(), Sources: []Source{}}
}

var storeQuarantineMu sync.Mutex

func isCorruptStoreJSON(err error) bool {
	if err == nil {
		return false
	}
	if errors.Is(err, io.EOF) || errors.Is(err, io.ErrUnexpectedEOF) {
		return true
	}
	var syntaxErr *json.SyntaxError
	return errors.As(err, &syntaxErr)
}

func quarantineCorruptJSON(path string, expected os.FileInfo) (backup string, replaced bool, err error) {
	storeQuarantineMu.Lock()
	defer storeQuarantineMu.Unlock()

	st, err := os.Lstat(path)
	if errors.Is(err, os.ErrNotExist) {
		return "", false, nil
	}
	if err != nil {
		return "", false, err
	}
	if st.Mode()&os.ModeSymlink != 0 {
		return "", false, fmt.Errorf("refusing to quarantine symbolic link %s", filepath.Base(path))
	}
	if !st.Mode().IsRegular() {
		return "", false, fmt.Errorf("refusing to quarantine non-regular file %s", filepath.Base(path))
	}
	if expected != nil && !os.SameFile(expected, st) {
		return "", true, nil
	}
	ts := time.Now().UTC().Format("20060102T150405.000000000Z")
	base := fmt.Sprintf("%s.corrupt.%s", path, ts)
	target := ""
	for i := 0; i <= 100; i++ {
		candidate := base
		if i > 0 {
			candidate = fmt.Sprintf("%s.%d", base, i)
		}
		if _, statErr := os.Lstat(candidate); errors.Is(statErr, os.ErrNotExist) {
			target = candidate
			break
		}
	}
	if target == "" {
		return "", false, fmt.Errorf("exhausted corrupt backup names for %s", filepath.Base(path))
	}
	if err := os.Rename(path, target); err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return "", false, nil
		}
		return "", false, err
	}
	_ = host.ProtectFile(target)
	return target, false, nil
}

func Load(profile string) (Store, error) {
	path := filepath.Join(Dir(profile), "sources.json")
	for attempt := 0; attempt < 2; attempt++ {
		var s Store
		lstatInfo, err := os.Lstat(path)
		if errors.Is(err, os.ErrNotExist) {
			return defaultEmptyStore(), nil
		}
		if err != nil {
			return s, err
		}
		if err := host.CheckPrivateFile(path); err != nil {
			return s, err
		}
		f, err := os.Open(path)
		if errors.Is(err, os.ErrNotExist) {
			return defaultEmptyStore(), nil
		}
		if err != nil {
			return s, err
		}
		openInfo, statErr := f.Stat()
		if statErr != nil || !openInfo.Mode().IsRegular() || !os.SameFile(lstatInfo, openInfo) {
			_ = f.Close()
			if attempt == 0 {
				continue
			}
			return s, errors.New("LadyBox 代理配置无效，请恢复私有配置备份")
		}
		b, readErr := io.ReadAll(io.LimitReader(f, maxStoreSize+1))
		_ = f.Close()
		if readErr != nil {
			return s, readErr
		}
		if len(b) > maxStoreSize {
			return s, errors.New("LadyBox 代理配置无效，请恢复私有配置备份")
		}
		empty := len(bytes.TrimSpace(b)) == 0
		var unmarshalErr error
		if !empty {
			unmarshalErr = json.Unmarshal(b, &s)
		}
		if empty || (unmarshalErr != nil && isCorruptStoreJSON(unmarshalErr)) {
			backup, replaced, qErr := quarantineCorruptJSON(path, openInfo)
			if qErr != nil && !errors.Is(qErr, os.ErrNotExist) {
				return s, errors.New("LadyBox 代理配置无效，请恢复私有配置备份")
			}
			if replaced && attempt == 0 {
				continue
			}
			if backup != "" {
				slog.Warn("quarantined corrupt proxy sources.json, falling back to empty store",
					slog.String("backup", filepath.Base(backup)))
			}
			return defaultEmptyStore(), nil
		}
		if unmarshalErr != nil {
			return s, errors.New("LadyBox 代理配置无效，请恢复私有配置备份")
		}
		if s.Version != 1 || s.Port < 1024 || s.Port > 65535 || len(s.Auth) != 48 {
			return s, errors.New("LadyBox 代理配置无效，请恢复私有配置备份")
		}
		if s.Sources == nil {
			s.Sources = []Source{}
		}
		return s, nil
	}
	return Store{}, errors.New("LadyBox 代理配置无效，请恢复私有配置备份")
}
func Write(path string, data []byte) error {
	if err := host.EnsurePrivateDir(filepath.Dir(path)); err != nil {
		return err
	}
	f, err := os.CreateTemp(filepath.Dir(path), ".proxy-*")
	if err != nil {
		return err
	}
	defer os.Remove(f.Name())
	if err = host.ProtectFile(f.Name()); err == nil {
		_, err = f.Write(data)
	}
	if err == nil {
		err = f.Sync()
	}
	if e := f.Close(); err == nil {
		err = e
	}
	if err != nil {
		return err
	}
	return os.Rename(f.Name(), path)
}
func (s Store) Save(profile string) error {
	b, err := json.MarshalIndent(s, "", "  ")
	if err != nil {
		return err
	}
	if len(b) > maxStoreSize {
		return errors.New("代理来源配置总大小超过 32 MiB，请减少来源或节点；原配置已保留")
	}
	return Write(filepath.Join(Dir(profile), "sources.json"), b)
}
func (s Store) Endpoint() string { return fmt.Sprintf("socks5://cage:%s@127.0.0.1:%d", s.Auth, s.Port) }
func (s Store) Find(id string) (Node, bool) {
	for _, src := range s.Sources {
		for _, n := range src.Nodes {
			if n.ID == id {
				return n, true
			}
		}
	}
	return Node{}, false
}
func (s Store) FindByIDOrName(ref string) (Node, bool) {
	ref = strings.TrimSpace(ref)
	if ref == "" {
		return Node{}, false
	}
	if n, ok := s.Find(ref); ok {
		return n, true
	}
	for _, src := range s.Sources {
		for _, n := range src.Nodes {
			if strings.EqualFold(strings.TrimSpace(n.Name), ref) {
				return n, true
			}
		}
	}
	return Node{}, false
}
func (s Store) Count() int {
	n := 0
	for _, src := range s.Sources {
		n += len(src.Nodes)
	}
	return n
}

// ImportOptions controls how subscription refreshes handle missing active references.
type ImportOptions struct {
	// AllowDropMissing permits a refresh to complete when the active exit, chain
	// hop, or dedicated listener node disappeared and could not be uniquely matched
	// by endpoint and credential/transport fingerprint. Invalidated route references
	// are cleared (Selected="", Chain=nil) and orphaned listeners are removed so
	// single-subscription users are never deadlocked.
	AllowDropMissing bool
}

func nodeOptionString(m map[string]any, key string) string {
	raw, ok := lookupOptionValue(m, key)
	if !ok || raw == nil {
		return ""
	}
	v, ok := scalarToString(raw)
	if !ok {
		return ""
	}
	return strings.TrimSpace(v)
}

func asStringMap(raw any) map[string]any {
	switch m := raw.(type) {
	case map[string]any:
		return m
	case map[any]any:
		out := make(map[string]any, len(m))
		for k, v := range m {
			if ks, ok := scalarToString(k); ok {
				out[ks] = v
			}
		}
		return out
	default:
		return nil
	}
}

func headerHostValue(raw any) string {
	hdrMap := asStringMap(raw)
	if hdrMap == nil {
		return ""
	}
	for k, v := range hdrMap {
		if strings.EqualFold(strings.TrimSpace(k), "host") {
			if s, ok := scalarToString(v); ok {
				return strings.ToLower(strings.TrimSpace(s))
			}
			break
		}
	}
	return ""
}

func nodeEndpointKey(n Node) string {
	typ := strings.ToLower(strings.TrimSpace(n.Type))
	server, _ := scalarToString(n.Config["server"])
	server = strings.ToLower(strings.TrimSpace(server))
	if typ == "" || server == "" {
		return ""
	}
	portKey := ""
	if port, ok := parsePortValue(n.Config["port"]); ok {
		portKey = strconv.Itoa(port)
	} else if ports, ok := scalarToString(n.Config["ports"]); ok && strings.TrimSpace(ports) != "" {
		portKey = "ports:" + strings.TrimSpace(ports)
	} else if pr, ok := scalarToString(n.Config["port-range"]); ok && strings.TrimSpace(pr) != "" {
		portKey = "range:" + strings.TrimSpace(pr)
	}
	if portKey == "" {
		return ""
	}

	// Include canonical credential and transport-routing fields so multi-region
	// nodes sharing a relay server:port (distinguished by uuid, password, SNI,
	// servername, WebSocket path/Host, or gRPC service name) never cross-match.
	uuidVal := strings.ToLower(nodeOptionString(n.Config, "uuid"))
	passwordVal := nodeOptionString(n.Config, "password")
	sniVal := strings.ToLower(nodeOptionString(n.Config, "sni"))
	serverNameVal := strings.ToLower(nodeOptionString(n.Config, "servername"))

	var wsPath, wsHost string
	if wsRaw, ok := lookupOptionValue(n.Config, "ws-opts"); ok {
		if wsMap := asStringMap(wsRaw); wsMap != nil {
			wsPath = nodeOptionString(wsMap, "path")
			if hdrRaw, ok := lookupOptionValue(wsMap, "headers"); ok {
				wsHost = headerHostValue(hdrRaw)
			}
		}
	}
	if wsPath == "" {
		wsPath = nodeOptionString(n.Config, "ws-path")
	}
	if wsHost == "" {
		if hdrRaw, ok := lookupOptionValue(n.Config, "ws-headers"); ok {
			wsHost = headerHostValue(hdrRaw)
		}
	}

	grpcServiceName := ""
	if grpcRaw, ok := lookupOptionValue(n.Config, "grpc-opts"); ok {
		if grpcMap := asStringMap(grpcRaw); grpcMap != nil {
			grpcServiceName = nodeOptionString(grpcMap, "grpc-service-name")
		}
	}
	if grpcServiceName == "" {
		grpcServiceName = nodeOptionString(n.Config, "grpc-service-name")
	}

	fpInput := strings.Join([]string{
		uuidVal,
		passwordVal,
		sniVal,
		serverNameVal,
		wsPath,
		wsHost,
		grpcServiceName,
	}, "\x00")
	fpSum := sha256.Sum256([]byte(fpInput))
	return typ + "\x00" + server + "\x00" + portKey + "\x00" + hex.EncodeToString(fpSum[:16])
}

func (s *Store) Import(name, rawURL string, data []byte, id string, interval int, usage string) error {
	return s.ImportWithOptions(name, rawURL, data, id, interval, usage, ImportOptions{})
}

func (s *Store) ImportWithOptions(name, rawURL string, data []byte, id string, interval int, usage string, opts ImportOptions) error {
	name = strings.TrimSpace(name)
	if name == "" || len(name) > 100 {
		return errors.New("请填写 1–100 字节的来源名称")
	}
	if interval < 0 || interval > 168 {
		return errors.New("更新间隔应为 0–168 小时，0 表示手动更新")
	}
	if id == "" {
		id = Token()[:16]
	}
	nodes, skipped, err := parseNodes(data, id)
	if err != nil {
		return err
	}
	src := Source{ID: id, Name: name, URL: rawURL, Interval: interval, Updated: time.Now(), Attempted: time.Now(), Nodes: nodes, Usage: usage, Skipped: skipped}
	for i := range s.Sources {
		if s.Sources[i].ID == id {
			// Refresh must retain every hop of the saved route, including legacy
			// node-level dialers. A partial import cannot shorten a working chain
			// unless the caller explicitly requests safe degradation.
			route, routeErr := s.Route()
			if s.Selected != "" && routeErr != nil && !opts.AllowDropMissing {
				return routeErr
			}
			available := make(map[string]bool, len(nodes))
			newByKey := make(map[string][]Node, len(nodes))
			for _, n := range nodes {
				available[n.ID] = true
				if k := nodeEndpointKey(n); k != "" {
					newByKey[k] = append(newByKey[k], n)
				}
			}
			oldNodes := s.Sources[i].Nodes
			oldIDs := make(map[string]bool, len(oldNodes))
			missingOldByKey := make(map[string]int, len(oldNodes))
			for _, old := range oldNodes {
				oldIDs[old.ID] = true
				if !available[old.ID] {
					if k := nodeEndpointKey(old); k != "" {
						missingOldByKey[k]++
					}
				}
			}
			isSelected := map[string]bool{}
			if s.Selected != "" {
				isSelected[s.Selected] = true
			}
			isTransit := map[string]bool{}
			for _, hop := range route {
				if hop != s.Selected {
					isTransit[hop] = true
				}
			}
			for _, hop := range s.Chain {
				if hop != s.Selected {
					isTransit[hop] = true
				}
			}
			listenersByNode := map[string][]DedicatedListener{}
			for _, l := range s.Listeners {
				listenersByNode[l.NodeID] = append(listenersByNode[l.NodeID], l)
			}

			remap := map[string]string{}
			dropped := map[string]bool{}
			for _, old := range oldNodes {
				ls := listenersByNode[old.ID]
				if !isSelected[old.ID] && !isTransit[old.ID] && len(ls) == 0 {
					continue
				}
				if available[old.ID] {
					continue
				}
				if key := nodeEndpointKey(old); key != "" && missingOldByKey[key] == 1 && len(newByKey[key]) == 1 && !oldIDs[newByKey[key][0].ID] {
					remap[old.ID] = newByKey[key][0].ID
					continue
				}
				if opts.AllowDropMissing {
					dropped[old.ID] = true
					continue
				}
				reason := "节点未包含在更新中"
				for _, issue := range skipped {
					if issue.Name == old.Name {
						reason = issue.Reason
						break
					}
				}
				var listenerDesc string
				if len(ls) > 0 {
					labels := make([]string, 0, len(ls))
					for _, l := range ls {
						if l.Label != "" {
							labels = append(labels, fmt.Sprintf("%s（%s）", l.Label, l.ID))
						} else {
							labels = append(labels, l.ID)
						}
					}
					listenerDesc = strings.Join(labels, "、")
				}
				switch {
				case isSelected[old.ID]:
					if listenerDesc != "" {
						return fmt.Errorf("订阅更新移除或跳过了当前出口节点 %q（同时被独立出口监听器 %s 绑定）：%s；原配置已保留，请先切换其他节点或使用降级刷新重新选择出口", old.Name, listenerDesc, reason)
					}
					return fmt.Errorf("订阅更新移除或跳过了当前出口节点 %q：%s；原配置已保留，请先切换其他节点或使用降级刷新重新选择出口", old.Name, reason)
				case isTransit[old.ID]:
					if listenerDesc != "" {
						return fmt.Errorf("订阅更新移除或跳过了前置中转节点 %q（同时被独立出口监听器 %s 绑定）：%s；原配置已保留，请先调整代理链再更新", old.Name, listenerDesc, reason)
					}
					return fmt.Errorf("订阅更新移除或跳过了前置中转节点 %q：%s；原配置已保留，请先调整代理链再更新", old.Name, reason)
				default:
					return fmt.Errorf("订阅更新移除或跳过了独立出口监听器 %s 绑定的节点 %q：%s；原配置已保留，请先调整或移除对应监听器再更新", listenerDesc, old.Name, reason)
				}
			}

			next := *s
			next.Sources = append([]Source(nil), s.Sources...)
			next.Sources[i] = src
			if len(s.Chain) > 0 {
				next.Chain = append([]string(nil), s.Chain...)
			}
			if len(s.Listeners) > 0 {
				next.Listeners = append([]DedicatedListener(nil), s.Listeners...)
			}
			if len(s.ExitPolicies) > 0 {
				next.ExitPolicies = maps.Clone(s.ExitPolicies)
			}

			if len(remap) > 0 {
				if newID, ok := remap[next.Selected]; ok {
					next.Selected = newID
				}
				for idx, hop := range next.Chain {
					if newID, ok := remap[hop]; ok {
						next.Chain[idx] = newID
					}
				}
				for idx, l := range next.Listeners {
					if newID, ok := remap[l.NodeID]; ok {
						next.Listeners[idx].NodeID = newID
					}
				}
				if len(next.ExitPolicies) > 0 {
					for oldID, newID := range remap {
						if pol, ok := next.ExitPolicies[oldID]; ok {
							if _, exists := next.ExitPolicies[newID]; !exists {
								next.ExitPolicies[newID] = pol
							}
							delete(next.ExitPolicies, oldID)
						}
					}
				}
			}

			if len(dropped) > 0 {
				routeBroken := dropped[next.Selected]
				if !routeBroken {
					for _, hop := range next.Chain {
						if dropped[hop] {
							routeBroken = true
							break
						}
					}
				}
				if routeBroken {
					next.Selected = ""
					next.Chain = nil
				}
				if len(next.Listeners) > 0 {
					kept := make([]DedicatedListener, 0, len(next.Listeners))
					for _, l := range next.Listeners {
						if !dropped[l.NodeID] {
							if _, ok := next.Find(l.NodeID); ok {
								kept = append(kept, l)
							}
						}
					}
					next.Listeners = kept
				}
			}

			if next.Selected != "" {
				if _, err := next.Route(); err != nil {
					if opts.AllowDropMissing {
						next.Selected = ""
						next.Chain = nil
					} else {
						return err
					}
				}
			}
			*s = next
			return nil
		}
	}
	s.Sources = append(s.Sources, src)
	return nil
}

func unsafeOption(v any) bool {
	switch x := v.(type) {
	case map[string]any:
		for k, v := range x {
			if unsafeField(k, v) {
				return true
			}
		}
	case map[any]any:
		// YAML maps with a non-string key can still contain core option keys.
		for k, v := range x {
			key, _ := k.(string)
			if unsafeField(key, v) {
				return true
			}
		}
	case []any:
		for _, v := range x {
			if unsafeOption(v) {
				return true
			}
		}
	}
	return false
}

func unsafeURLPathValue(v any) bool {
	switch x := v.(type) {
	case nil:
		return false
	case string:
		if strings.ContainsAny(x, "\x00\\") {
			return true
		}
		if strings.HasPrefix(strings.ToLower(strings.TrimSpace(x)), "file:") {
			return true
		}
		pathPart, _, _ := strings.Cut(x, "?")
		for _, seg := range strings.Split(pathPart, "/") {
			if seg == ".." {
				return true
			}
		}
		return false
	case []any:
		for _, item := range x {
			if unsafeURLPathValue(item) {
				return true
			}
		}
		return false
	default:
		return true
	}
}

func unsafeHeaderField(key string, value any) bool {
	key = optionKey(key)
	switch key {
	case "ca", "ca-str", "certificate", "certificate-str",
		"private-key", "private-key-str",
		"interface-name", "routing-mark",
		"plugin", "plugin-opts", "dialer-proxy",
		"ca-path", "cert-path", "certificate-path", "key-path", "private-key-path",
		"file-path", "config-path", "plugin-path", "unix-socket", "sock-path":
		return true
	}
	if strings.HasPrefix(key, "plugin-") {
		return true
	}
	return unsafeOption(value)
}

func unsafeHeadersMap(value any) bool {
	switch x := value.(type) {
	case map[string]any:
		for k, v := range x {
			if unsafeHeaderField(k, v) {
				return true
			}
		}
		return false
	case map[any]any:
		for k, v := range x {
			key, _ := k.(string)
			if unsafeHeaderField(key, v) {
				return true
			}
		}
		return false
	default:
		return unsafeOption(value)
	}
}

func unsafeField(key string, value any) bool {
	key = optionKey(key)
	// Allow ws-opts/h2-opts headers map to carry legitimate HTTP header names
	// (including custom headers containing "path") while still rejecting TLS/file keys.
	if key == "headers" || key == "ws-headers" {
		return unsafeHeadersMap(value)
	}
	// Whitelisted URL path fields (ws-opts.path, xhttp-opts.path, h2-opts.path, legacy ws-path).
	if key == "path" || key == "ws-path" {
		return unsafeURLPathValue(value)
	}
	switch key {
	case "ca", "ca-str", "certificate", "certificate-str",
		"private-key", "private-key-str",
		"interface-name", "routing-mark",
		"plugin", "plugin-opts", "dialer-proxy":
		return true
	}
	if strings.HasPrefix(key, "plugin-") {
		return true
	}
	for _, needle := range []string{"path", "file", "sock", "unix"} {
		if strings.Contains(key, needle) {
			return true
		}
	}
	return unsafeOption(value)
}

// Route returns the actual hops from entry to exit. Explicit UI chains override
// dialers at runtime without modifying subscription nodes or their credentials.
func (s Store) Route() ([]string, error) {
	if _, ok := s.Find(s.Selected); !ok {
		return nil, errors.New("请先选择有效的最终出口")
	}
	if len(s.Chain) > 0 {
		if s.Chain[len(s.Chain)-1] != s.Selected {
			return nil, errors.New("代理链与最终出口不一致，请重新配置代理")
		}
		seen := map[string]bool{}
		for _, id := range s.Chain {
			if _, ok := s.Find(id); !ok {
				return nil, errors.New("代理链中的节点已被移除，请重新选择；原配置已保留")
			}
			if seen[id] {
				return nil, errors.New("代理链不能重复使用同一个节点")
			}
			seen[id] = true
		}
		return append([]string(nil), s.Chain...), nil
	}
	var reversed []string
	seen := map[string]bool{}
	for id := s.Selected; id != ""; {
		n, ok := s.Find(id)
		if !ok || seen[id] {
			return nil, errors.New("导入的代理链存在循环或缺失节点，请检查来源配置")
		}
		seen[id] = true
		reversed = append(reversed, id)
		id, _ = n.Config["dialer-proxy"].(string)
	}
	for i, j := 0, len(reversed)-1; i < j; i, j = i+1, j-1 {
		reversed[i], reversed[j] = reversed[j], reversed[i]
	}
	return reversed, nil
}

// reservedIPv4CIDRs and reservedIPv6CIDRs align Mihomo's REJECT rule layer
// with internal/netguard/netguard.go (unspecified, loopback, RFC1918 private,
// link-local/cloud-metadata, CGNAT, IETF protocol/documentation/benchmarking,
// multicast, class E/broadcast, IPv4-compatible/mapped, NAT64, discard, Teredo,
// 6to4, unique-local, and deprecated site-local ranges).
var reservedIPv4CIDRs = []string{
	"0.0.0.0/8",
	"10.0.0.0/8",
	"100.64.0.0/10",
	"127.0.0.0/8",
	"169.254.0.0/16",
	"172.16.0.0/12",
	"192.0.0.0/24",
	"192.0.2.0/24",
	"192.168.0.0/16",
	"198.18.0.0/15",
	"198.51.100.0/24",
	"203.0.113.0/24",
	"224.0.0.0/4",
	"240.0.0.0/4",
}

var reservedIPv6CIDRs = []string{
	"::/128",
	"::1/128",
	"::/96",
	"::ffff:0:0/96",
	"64:ff9b::/96",
	"64:ff9b:1::/48",
	"100::/64",
	"2001::/32",
	"2001:db8::/32",
	"2002::/16",
	"fc00::/7",
	"fe80::/10",
	"fec0::/10",
	"ff00::/8",
}

func appendReservedCIDRRules(rules []string, noResolve bool) []string {
	suffix := ",REJECT"
	if noResolve {
		suffix = ",REJECT,no-resolve"
	}
	for _, cidr := range reservedIPv4CIDRs {
		rules = append(rules, "IP-CIDR,"+cidr+suffix)
	}
	for _, cidr := range reservedIPv6CIDRs {
		rules = append(rules, "IP-CIDR6,"+cidr+suffix)
	}
	return rules
}

// runtimeRulesFor blocks all netguard-reserved IPv4/IPv6 ranges at the Mihomo rule layer.
// When dedicated per-account listeners are present:
//  1. no-resolve IP-CIDR/IP-CIDR6 REJECT rules run first to immediately block literal
//     private/reserved IP targets on ALL listeners without triggering #CAGE DoH.
//  2. Independent account IN-NAME rules run BEFORE resolving IP-CIDR rules so domain
//     requests from dedicated accounts are forwarded directly to their bound node
//     and never resolved via the primary CAGE group's DoH transport.
//  3. Resolving IP-CIDR/IP-CIDR6 REJECT rules run before MATCH,CAGE so primary-group
//     domain requests resolved via #CAGE DoH still fail closed on DNS rebinding.
func runtimeRulesFor(listeners []DedicatedListener) []string {
	cidrCount := len(reservedIPv4CIDRs) + len(reservedIPv6CIDRs)
	if len(listeners) == 0 {
		rules := make([]string, 0, cidrCount+1)
		rules = appendReservedCIDRRules(rules, false)
		rules = append(rules, "MATCH,"+Group)
		return rules
	}
	rules := make([]string, 0, cidrCount*2+len(listeners)+1)
	rules = appendReservedCIDRRules(rules, true)
	for _, l := range listeners {
		rules = append(rules, fmt.Sprintf("IN-NAME,cage-dedicated-%s,%s", l.ID, l.NodeID))
	}
	rules = appendReservedCIDRRules(rules, false)
	rules = append(rules, "MATCH,"+Group)
	return rules
}

func (s Store) Runtime(profile string) ([]byte, error) {
	if _, err := s.Route(); err != nil {
		return nil, err
	}
	dialers := map[string]string{}
	for i, id := range s.Chain {
		dialers[id] = ""
		if i > 0 {
			dialers[id] = s.Chain[i-1]
		}
	}
	proxies := []map[string]any{}
	for _, src := range s.Sources {
		for _, n := range src.Nodes {
			config := make(map[string]any, len(n.Config)+2)
			for key, value := range n.Config {
				config[key] = value
			}
			config["udp"] = false
			config["ip-version"] = "ipv4"
			// Older stores may contain legacy headers accepted before normalization.
			if err := normalizeWebSocket(config); err != nil {
				return nil, fmt.Errorf("节点 %q：%w", n.Name, err)
			}
			if via, overridden := dialers[n.ID]; overridden {
				delete(config, "dialer-proxy")
				if via != "" {
					config["dialer-proxy"] = via
				}
			}
			proxies = append(proxies, config)
		}
	}
	// Infrastructure DNS bootstraps only the core's proxy server domains.
	// default-nameserver stays on primary international numeric DoH, while
	// proxy-server-nameserver includes China-reachable encrypted DoH fallbacks
	// so mainland hosts can still resolve domain-based proxy servers directly.
	// Guest business DNS remains strictly behind Cage Egress (#CAGE).
	proxyServerNameservers := append(append([]string(nil), BootstrapDNSURLs()...), FallbackBootstrapDNSURLs()...)
	dns := map[string]any{
		"enable":                  true,
		"ipv6":                    false,
		"use-hosts":               false,
		"use-system-hosts":        false,
		"default-nameserver":      BootstrapDNSURLs(),
		"proxy-server-nameserver": proxyServerNameservers,
		"nameserver":              []string{"https://1.1.1.1/dns-query#" + Group},
		"fallback":                []string{"https://8.8.8.8/dns-query#" + Group},
		"fallback-filter":         map[string]any{"geoip": false},
	}
	sniffer := map[string]any{
		"enable":               true,
		"force-dns-mapping":    true,
		"parse-pure-ip":        true,
		"override-destination": true,
		"sniff": map[string]any{
			"HTTP": map[string]any{"ports": []int{80, 8080}, "override-destination": true},
			"TLS":  map[string]any{"ports": []int{443, 8443}},
		},
	}
	listeners, err := s.runtimeListeners()
	if err != nil {
		return nil, err
	}
	sock, err := readControlSocketRecord(profile)
	if err != nil {
		if !errors.Is(err, os.ErrNotExist) {
			return nil, err
		}
		sock = filepath.Join(Dir(profile), controlSocketFileName)
	}
	config := map[string]any{"mixed-port": s.Port, "bind-address": "127.0.0.1", "allow-lan": false, "authentication": []string{"cage:" + s.Auth}, "skip-auth-prefixes": []string{}, "mode": "rule", "ipv6": false, "log-level": "warning", "find-process-mode": "off", "external-controller-unix": sock, "secret": s.Auth, "sniffer": sniffer, "tun": map[string]any{"enable": false}, "dns": dns, "geo-auto-update": false, "profile": map[string]any{"store-selected": false}, "proxies": proxies, "proxy-groups": []any{map[string]any{"name": Group, "type": "select", "proxies": []string{s.Selected}}}, "rules": runtimeRulesFor(s.Listeners)}
	if len(listeners) > 0 {
		config["listeners"] = listeners
	}
	// Measure a request on the established connection rather than folding
	// protocol and TLS setup into the node's displayed HTTP latency.
	config["unified-delay"] = true
	return yaml.Marshal(config)
}
