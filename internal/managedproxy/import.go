package managedproxy

import (
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"maps"
	"net/http"
	"net/netip"
	"strconv"
	"strings"
	"unicode/utf8"

	"go.yaml.in/yaml/v3"
	"golang.org/x/net/http/httpguts"
)

// NodeIssue contains display metadata only, never node credentials or field values.
type NodeIssue struct {
	Index  int    `json:"index"`
	Name   string `json:"name,omitempty"`
	Type   string `json:"type,omitempty"`
	Reason string `json:"reason"`
}

// Parse enforces Cage's import boundaries. Call Validate before committing a
// candidate source; protocol parameters are interpreted by the bundled core.
// Store.Import also retains skipped-node details.
func Parse(data []byte, sourceID string) ([]Node, error) {
	nodes, _, err := parseNodes(data, sourceID)
	return nodes, err
}

// Node-only import keeps remote files from changing listeners, routes, or file paths.
func parseNodes(data []byte, sourceID string) ([]Node, []NodeIssue, error) {
	if len(data) == 0 || len(data) > MaxImport {
		return nil, nil, errors.New("配置为空或超过 8 MiB")
	}
	var input struct {
		Proxies []map[string]any `yaml:"proxies"`
		Payload []map[string]any `yaml:"payload"`
	}
	if yaml.Unmarshal(data, &input) != nil {
		if looksLikeHTMLResponse("", data) {
			return nil, nil, errors.New("内容为 HTML 网页而非 Clash/Mihomo 节点配置，请检查订阅链接是否返回了验证页或错误页")
		}
		return nil, nil, errors.New("无法读取 YAML，请导入 Clash/Mihomo 节点订阅或配置；暂不支持 Base64 列表或分享链接")
	}
	proxies := input.Proxies
	if len(proxies) == 0 {
		proxies = input.Payload
	}
	if len(proxies) == 0 || len(proxies) > 3000 {
		if looksLikeHTMLResponse("", data) {
			return nil, nil, errors.New("内容为 HTML 网页而非 Clash/Mihomo 节点配置，请检查订阅链接是否返回了验证页或错误页")
		}
		return nil, nil, errors.New("配置需要包含 1–3000 个 proxies 节点；仅含远程 provider 的配置请改为导入节点订阅链接")
	}
	types := map[string]bool{}
	for _, k := range strings.Fields("http socks5 ss ssr vmess vless trojan hysteria hysteria2 tuic anytls mieru ssh") {
		types[k] = true
	}
	rawNames := make([]string, len(proxies))
	existingRaw := map[string]bool{}
	keyErrors := make([]error, len(proxies))
	for i, p := range proxies {
		// Canonicalize only fields Cage reads or rewrites. Protocol parameters
		// and opaque maps such as HTTP headers belong to the bundled core.
		keyErrors[i] = normalizeImportKeys(p, "name", "type", "server", "port", "udp", "ip-version", "dialer-proxy")
		if name, ok := scalarToString(p["name"]); ok {
			rawNames[i] = name
			if strings.TrimSpace(name) != "" && len(name) <= 240 {
				existingRaw[name] = true
			}
		}
	}
	issues := make([]NodeIssue, len(proxies))
	names := map[string]string{}
	indexes := map[string]int{}
	usedNames := map[string]bool{}
	nextSuffix := map[string]int{}
	validRawCounts := map[string]int{}
	candidates := make([]Node, 0, len(proxies))
	for i, p := range proxies {
		rawName := rawNames[i]
		typRaw, _ := p["type"].(string)
		typ := strings.ToLower(strings.TrimSpace(typRaw))
		server, _ := p["server"].(string)
		issue := NodeIssue{Index: i + 1}
		if len(rawName) <= 240 {
			issue.Name = rawName
		}
		if types[typ] {
			p["type"] = typ
			issue.Type = typ
		}
		switch {
		case keyErrors[i] != nil:
			issue.Reason = keyErrors[i].Error()
		case strings.TrimSpace(rawName) == "" || len(rawName) > 240:
			issue.Reason = "节点名称为空或过长"
		case !types[typ]:
			issue.Reason = "节点协议暂不支持"
		case strings.TrimSpace(server) == "" || len(server) > 253:
			issue.Reason = "节点服务器缺失或过长"
		case isIPv6LiteralServer(server):
			issue.Reason = "节点服务器为纯 IPv6 地址，LadyBox 已强制仅走 IPv4 出口，不支持纯 IPv6 节点"
		default:
			if err := normalizeWebSocket(p); err != nil {
				issue.Reason = err.Error()
			} else if typ == "ssh" && sshPrivateKeyPath(p) {
				issue.Reason = "SSH 节点的 private-key 必须直接填写私钥内容，不能引用本机文件"
			} else if unsafeOption(withoutAllowedTopLevelFields(p)) {
				issue.Reason = "节点不能引用本机文件、插件、网络接口或额外路由"
			} else if typ == "hysteria2" {
				if err := normalizeHysteria2(p); err != nil {
					issue.Reason = err.Error()
				}
			}
			if issue.Reason == "" {
				if err := validateNodePort(p, typ); err != nil {
					issue.Reason = err.Error()
				} else if err := validateProtocolRequiredFields(p, typ); err != nil {
					issue.Reason = err.Error()
				}
			}
		}
		issues[i] = issue
		if issue.Reason != "" {
			continue
		}
		validRawCounts[rawName]++
		name := dedupeNodeName(rawName, usedNames, existingRaw, nextSuffix)
		issues[i].Name = name
		h := sha256.Sum256([]byte(sourceID + "\x00" + name))
		id := hex.EncodeToString(h[:12])
		names[name], indexes[id] = id, i
		candidates = append(candidates, Node{ID: id, Name: name, Type: typ, Config: p})
	}
	byID := map[string]Node{}
	for _, n := range candidates {
		p := n.Config
		p["name"], p["udp"], p["ip-version"] = n.ID, false, "ipv4"
		if v, exists := p["dialer-proxy"]; exists {
			target, ok := scalarToString(v)
			if ok && strings.TrimSpace(target) == "" {
				delete(p, "dialer-proxy")
			} else if !ok {
				issues[indexes[n.ID]].Reason = "代理链必须引用同一来源中成功导入的具体节点，不能引用 DIRECT 或选择分组"
			} else if validRawCounts[target] > 1 {
				issues[indexes[n.ID]].Reason = "代理链引用的中转节点名称存在重复，无法唯一确定"
			} else if names[target] == "" {
				issues[indexes[n.ID]].Reason = "代理链必须引用同一来源中成功导入的具体节点，不能引用 DIRECT 或选择分组"
			} else {
				p["dialer-proxy"] = names[target]
			}
		}
		byID[n.ID] = n
	}
	// Resolve every dependency before retaining nodes. Dropping a failed dialer
	// would silently remove a transit hop; its dependents must be skipped too.
	state := map[string]int{}
	var usable func(string) bool
	usable = func(id string) bool {
		i := indexes[id]
		if issues[i].Reason != "" {
			return false
		}
		if state[id] == 2 {
			return true
		}
		if state[id] == 1 {
			issues[i].Reason = "代理链存在循环"
			return false
		}
		state[id] = 1
		if target, _ := byID[id].Config["dialer-proxy"].(string); target != "" && !usable(target) {
			if issues[i].Reason == "" {
				issues[i].Reason = "代理链依赖的中转节点不可用或存在循环"
			}
			return false
		}
		state[id] = 2
		return true
	}
	out := make([]Node, 0, len(candidates))
	for _, n := range candidates {
		if usable(n.ID) {
			out = append(out, n)
		}
	}
	skipped := []NodeIssue{}
	for _, issue := range issues {
		if issue.Reason != "" {
			skipped = append(skipped, issue)
		}
	}
	if len(out) == 0 {
		var details []string
		for _, issue := range skipped[:min(3, len(skipped))] {
			details = append(details, fmt.Sprintf("第 %d 个节点 %q：%s", issue.Index, issue.Name, issue.Reason))
		}
		return nil, skipped, fmt.Errorf("没有可导入的节点，已跳过 %d 个；%s", len(skipped), strings.Join(details, "；"))
	}
	return out, skipped, nil
}

// Mihomo's decoder matches keys case-insensitively and treats '_' as '-'.
func optionKey(key string) string {
	return strings.ToLower(strings.ReplaceAll(key, "_", "-"))
}

func normalizeImportKeys(p map[string]any, keys ...string) error {
	for _, canonical := range keys {
		found := ""
		for key := range p {
			if optionKey(key) != optionKey(canonical) {
				continue
			}
			if found != "" {
				return fmt.Errorf("节点字段 %s 存在重复写法，请仅保留一种", canonical)
			}
			found = key
		}
		if found != "" && found != canonical {
			p[canonical] = p[found]
			delete(p, found)
		}
	}
	return nil
}

// The core reads private-key as a file path unless the value contains
// "PRIVATE KEY". Only inline key content keeps imports away from local files.
func sshPrivateKeyPath(p map[string]any) bool {
	if normalizeImportKeys(p, "private-key") != nil {
		return true
	}
	raw, exists := p["private-key"]
	if !exists {
		return false
	}
	key, ok := raw.(string)
	return !ok || !strings.Contains(key, "PRIVATE KEY")
}

// withoutAllowedTopLevelFields exempts only top-level fields that parseNodes
// validates and rewrites under Cage's own trust boundary:
//  1. An SSH node's verified inline top-level private-key (sshPrivateKeyPath).
//  2. A top-level scalar dialer-proxy reference (validated against same-source
//     imported nodes and rewritten to an internal node ID in parseNodes).
//
// Nested options and every other protocol keep the full unsafeField checks.
func withoutAllowedTopLevelFields(p map[string]any) map[string]any {
	exemptSSHKey := p["type"] == "ssh"
	if exemptSSHKey {
		_, exemptSSHKey = p["private-key"]
	}
	exemptDialer := false
	if rawDialer, exists := p["dialer-proxy"]; exists {
		if rawDialer == nil {
			exemptDialer = true
		} else if _, ok := scalarToString(rawDialer); ok {
			exemptDialer = true
		}
	}
	if !exemptSSHKey && !exemptDialer {
		return p
	}
	clone := maps.Clone(p)
	if exemptSSHKey {
		delete(clone, "private-key")
	}
	if exemptDialer {
		delete(clone, "dialer-proxy")
	}
	return clone
}

func scalarToString(raw any) (string, bool) {
	switch v := raw.(type) {
	case string:
		return v, true
	case int:
		return strconv.Itoa(v), true
	case int64:
		return strconv.FormatInt(v, 10), true
	case uint64:
		return strconv.FormatUint(v, 10), true
	case float64:
		return strconv.FormatFloat(v, 'f', -1, 64), true
	case bool:
		return strconv.FormatBool(v), true
	default:
		return "", false
	}
}

func appendNameSuffix(base, suffix string, maxBytes int) string {
	if len(base)+len(suffix) <= maxBytes {
		return base + suffix
	}
	limit := maxBytes - len(suffix)
	if limit <= 0 {
		return suffix
	}
	trimmed := base
	for len(trimmed) > limit {
		_, size := utf8.DecodeLastRuneInString(trimmed)
		if size <= 0 {
			break
		}
		trimmed = trimmed[:len(trimmed)-size]
	}
	return trimmed + suffix
}

func dedupeNodeName(rawName string, used, existingRaw map[string]bool, nextSuffix map[string]int) string {
	if !used[rawName] {
		used[rawName] = true
		return rawName
	}
	n := nextSuffix[rawName]
	if n < 2 {
		n = 2
	}
	for {
		cand := appendNameSuffix(rawName, fmt.Sprintf(" #%d", n), 240)
		n++
		if !used[cand] && !existingRaw[cand] {
			used[cand] = true
			nextSuffix[rawName] = n
			return cand
		}
	}
}

func isIPv6LiteralServer(server string) bool {
	trimmed := strings.TrimSpace(server)
	trimmed = strings.TrimPrefix(trimmed, "[")
	trimmed = strings.TrimSuffix(trimmed, "]")
	addr, err := netip.ParseAddr(trimmed)
	return err == nil && addr.Is6()
}

func isEmptyWSPath(raw any) bool {
	if raw == nil {
		return true
	}
	s, ok := raw.(string)
	return ok && strings.TrimSpace(s) == ""
}

func isEmptyWSHeaders(raw any) bool {
	if raw == nil {
		return true
	}
	switch m := raw.(type) {
	case map[string]any:
		return len(m) == 0
	case map[any]any:
		return len(m) == 0
	default:
		return false
	}
}

func normalizeHysteria2(p map[string]any) error {
	if err := normalizeImportKeys(p, "mport", "ports", "pinSHA256", "fingerprint"); err != nil {
		return err
	}
	for _, alias := range []struct {
		from, to  string
		normalize func(any) (string, error)
	}{
		{"mport", "ports", hysteria2Ports},
		{"pinSHA256", "fingerprint", hysteria2Pin},
	} {
		raw, exists := p[alias.from]
		if !exists {
			continue
		}
		value, err := alias.normalize(raw)
		if err != nil {
			return fmt.Errorf("Hysteria2 字段 %s 无效，未忽略该字段", alias.from)
		}
		if current, exists := p[alias.to]; exists {
			canonical, err := alias.normalize(current)
			if err != nil || canonical != value {
				return fmt.Errorf("Hysteria2 字段 %s 与 %s 冲突", alias.from, alias.to)
			}
		}
		p[alias.to] = value
		delete(p, alias.from)
	}
	if rawPorts, exists := p["ports"]; exists {
		if rawPorts == nil {
			delete(p, "ports")
		} else if s, ok := rawPorts.(string); ok && strings.TrimSpace(s) == "" {
			delete(p, "ports")
		} else {
			value, err := hysteria2Ports(rawPorts)
			if err != nil {
				return errors.New("Hysteria2 字段 ports 无效，未忽略该字段")
			}
			p["ports"] = value
		}
	}
	return nil
}

// Legacy WebSocket fields are accepted by the core but ignored by its transport.
// Normalize only nodes carrying aliases, leaving other protocol options alone.
func normalizeWebSocket(p map[string]any) error {
	legacy := false
	for key := range p {
		if optionKey(key) == "ws-path" || optionKey(key) == "ws-headers" {
			legacy = true
		}
	}
	if !legacy {
		return nil
	}
	if err := normalizeImportKeys(p, "ws-path", "ws-headers", "ws-opts", "network"); err != nil {
		return err
	}
	isWSTransport := (p["type"] == "vmess" || p["type"] == "vless" || p["type"] == "trojan") && p["network"] == "ws"
	if !isWSTransport {
		wsPath, hasPath := p["ws-path"]
		wsHeaders, hasHeaders := p["ws-headers"]
		if (!hasPath || isEmptyWSPath(wsPath)) && (!hasHeaders || isEmptyWSHeaders(wsHeaders)) {
			delete(p, "ws-path")
			delete(p, "ws-headers")
			return nil
		}
		if p["type"] != "vmess" && p["type"] != "vless" && p["type"] != "trojan" {
			return errors.New("旧 WebSocket 字段仅适用于 VMess、VLESS 或 Trojan 节点")
		}
		return errors.New("旧 WebSocket 字段需要显式设置 network: ws，请核对节点传输方式")
	}
	opts := map[string]any{}
	if raw, exists := p["ws-opts"]; exists {
		current, ok := raw.(map[string]any)
		if !ok {
			return errors.New("WebSocket 字段 ws-opts 无效，未忽略旧字段")
		}
		opts = maps.Clone(current)
	}
	if err := normalizeImportKeys(opts, "path", "headers"); err != nil {
		return err
	}
	if raw, exists := p["ws-path"]; exists {
		path, ok := raw.(string)
		if !ok {
			return errors.New("WebSocket 字段 ws-path 无效，未忽略该字段")
		}
		if current, exists := opts["path"]; exists && current != path {
			return errors.New("WebSocket 字段 ws-path 与 ws-opts.path 冲突")
		}
		opts["path"] = path
		delete(p, "ws-path")
	}
	if raw, exists := p["ws-headers"]; exists {
		headers, err := webSocketHeaders(raw)
		if err != nil {
			return err
		}
		if current, exists := opts["headers"]; exists {
			modern, err := webSocketHeaders(current)
			if err != nil {
				return err
			}
			for key, value := range modern {
				if previous, exists := headers[key]; exists && previous != value {
					return errors.New("WebSocket 字段 ws-headers 与 ws-opts.headers 冲突")
				}
				headers[key] = value
			}
		}
		opts["headers"] = headers
		delete(p, "ws-headers")
	}
	p["ws-opts"] = opts
	return nil
}

func webSocketHeaders(raw any) (map[string]any, error) {
	input, ok := raw.(map[string]any)
	if !ok {
		return nil, errors.New("WebSocket 请求头必须为字符串映射，未忽略该字段")
	}
	headers := make(map[string]any, len(input))
	for key, rawValue := range input {
		value, ok := rawValue.(string)
		if !ok || !httpguts.ValidHeaderFieldName(key) || !httpguts.ValidHeaderFieldValue(value) {
			return nil, errors.New("WebSocket 请求头无效，未忽略该字段")
		}
		key = http.CanonicalHeaderKey(key)
		if previous, exists := headers[key]; exists && previous != value {
			return nil, errors.New("WebSocket 请求头存在大小写不同的冲突写法")
		}
		headers[key] = value
	}
	return headers, nil
}

func hysteria2Ports(raw any) (string, error) {
	var ports string
	switch v := raw.(type) {
	case string:
		ports = strings.TrimSpace(v)
	case int:
		ports = strconv.Itoa(v)
	case int64:
		ports = strconv.FormatInt(v, 10)
	case uint64:
		ports = strconv.FormatUint(v, 10)
	case float64:
		n := int(v)
		if float64(n) == v {
			ports = strconv.Itoa(n)
		}
	}
	parts := strings.Split(strings.ReplaceAll(ports, "/", ","), ",")
	if ports == "" || len(parts) > 28 {
		return "", errors.New("invalid ports")
	}
	for i, part := range parts {
		rangeParts := strings.Split(strings.TrimSpace(part), "-")
		if len(rangeParts) > 2 {
			return "", errors.New("invalid port range")
		}
		for j, port := range rangeParts {
			n, err := strconv.Atoi(strings.TrimSpace(port))
			if err != nil || n < 1 || n > 65535 {
				return "", errors.New("invalid port")
			}
			rangeParts[j] = strconv.Itoa(n)
		}
		parts[i] = strings.Join(rangeParts, "-")
	}
	return strings.Join(parts, ","), nil
}

func hysteria2Pin(raw any) (string, error) {
	value, ok := raw.(string)
	if !ok {
		return "", errors.New("invalid pin")
	}
	value = strings.TrimSpace(strings.ReplaceAll(value, ":", ""))
	pin, err := hex.DecodeString(value)
	if err != nil || len(pin) != sha256.Size {
		return "", errors.New("invalid pin")
	}
	return hex.EncodeToString(pin), nil
}

func lookupOptionValue(p map[string]any, canonical string) (any, bool) {
	want := optionKey(canonical)
	for k, v := range p {
		if optionKey(k) == want {
			return v, true
		}
	}
	return nil, false
}

func hasNonEmptyScalarOption(p map[string]any, canonical string) bool {
	raw, ok := lookupOptionValue(p, canonical)
	if !ok || raw == nil {
		return false
	}
	switch v := raw.(type) {
	case string:
		return strings.TrimSpace(v) != ""
	case int, int64, uint64, float64:
		return true
	default:
		return false
	}
}

func parsePortValue(raw any) (int, bool) {
	switch v := raw.(type) {
	case int:
		return v, v >= 1 && v <= 65535
	case int64:
		return int(v), v >= 1 && v <= 65535
	case uint64:
		return int(v), v >= 1 && v <= 65535
	case float64:
		n := int(v)
		return n, float64(n) == v && n >= 1 && n <= 65535
	case string:
		n, err := strconv.Atoi(strings.TrimSpace(v))
		return n, err == nil && n >= 1 && n <= 65535
	default:
		return 0, false
	}
}

func validateNodePort(p map[string]any, typ string) error {
	raw, exists := p["port"]
	if !exists || raw == nil || (func() bool { s, ok := raw.(string); return ok && strings.TrimSpace(s) == "" }()) {
		if (typ == "hysteria" || typ == "hysteria2") && (hasNonEmptyScalarOption(p, "ports") || hasNonEmptyScalarOption(p, "mport")) {
			return nil
		}
		if typ == "mieru" && hasNonEmptyScalarOption(p, "port-range") {
			return nil
		}
		return errors.New("节点端口缺失，必须为 1–65535 整数")
	}
	port, ok := parsePortValue(raw)
	if !ok {
		return errors.New("节点端口无效，必须为 1–65535 整数")
	}
	p["port"] = port
	return nil
}

func validateProtocolRequiredFields(p map[string]any, typ string) error {
	switch typ {
	case "vmess":
		if !hasNonEmptyScalarOption(p, "uuid") {
			return errors.New("VMess 节点缺少必填字段 uuid")
		}
		if raw, exists := lookupOptionValue(p, "alterId"); exists && raw != nil {
			switch v := raw.(type) {
			case int:
				if v < 0 {
					return errors.New("VMess 节点 alterId 无效")
				}
			case int64:
				if v < 0 {
					return errors.New("VMess 节点 alterId 无效")
				}
			case uint64:
			case float64:
				if float64(int(v)) != v || v < 0 {
					return errors.New("VMess 节点 alterId 无效")
				}
			case string:
				if n, err := strconv.Atoi(strings.TrimSpace(v)); err != nil || n < 0 {
					return errors.New("VMess 节点 alterId 无效")
				}
			default:
				return errors.New("VMess 节点 alterId 无效")
			}
		}
	case "vless":
		if !hasNonEmptyScalarOption(p, "uuid") {
			return errors.New("VLESS 节点缺少必填字段 uuid")
		}
	case "trojan":
		if !hasNonEmptyScalarOption(p, "password") {
			return errors.New("Trojan 节点缺少必填字段 password")
		}
	case "hysteria2":
		if !hasNonEmptyScalarOption(p, "password") {
			return errors.New("Hysteria2 节点缺少必填字段 password")
		}
	case "ss":
		if !hasNonEmptyScalarOption(p, "cipher") || !hasNonEmptyScalarOption(p, "password") {
			return errors.New("Shadowsocks 节点缺少必填字段 cipher 或 password")
		}
	case "ssr":
		for _, field := range []string{"cipher", "password", "protocol", "obfs"} {
			if !hasNonEmptyScalarOption(p, field) {
				return fmt.Errorf("ShadowsocksR 节点缺少必填字段 %s", field)
			}
		}
	case "tuic":
		hasToken := hasNonEmptyScalarOption(p, "token")
		hasV5 := hasNonEmptyScalarOption(p, "uuid") && hasNonEmptyScalarOption(p, "password")
		if !hasToken && !hasV5 {
			return errors.New("TUIC 节点缺少必填字段 token 或 uuid/password")
		}
	case "anytls":
		if !hasNonEmptyScalarOption(p, "password") {
			return errors.New("AnyTLS 节点缺少必填字段 password")
		}
	case "ssh":
		if !hasNonEmptyScalarOption(p, "username") {
			return errors.New("SSH 节点缺少必填字段 username")
		}
		if !hasNonEmptyScalarOption(p, "password") && !hasNonEmptyScalarOption(p, "private-key") {
			return errors.New("SSH 节点缺少必填字段 password 或 private-key")
		}
	}
	return nil
}
