package providers

import (
	"errors"
	"fmt"
	"net"
	"net/netip"
	"net/url"
	"regexp"
	"strconv"
	"strings"
)

const (
	// ModeSubscription uses the user's official Claude.ai subscription account.
	ModeSubscription = "subscription"
	// ModeProvider routes Claude Code through a host-bridged custom provider.
	ModeProvider = "provider"

	// AuthModeToken authenticates upstream with Authorization: Bearer <key>
	// and configures guest ANTHROPIC_AUTH_TOKEN.
	AuthModeToken = "auth_token"
	// AuthModeAPIKey authenticates upstream with x-api-key: <key>
	// and configures guest ANTHROPIC_API_KEY.
	AuthModeAPIKey = "api_key"

	// NetworkModeAuto routes cloud upstreams through the managed proxy when active,
	// or directly to the single configured upstream host when no proxy is configured.
	NetworkModeAuto = "auto"
	// NetworkModeDirect routes cloud upstreams directly from host to the single configured host.
	NetworkModeDirect = "direct"
	// NetworkModeProxy forces cloud upstreams through the managed proxy (fail-closed).
	NetworkModeProxy = "proxy"

	// TargetKindLoopback identifies a host-local gateway (127.0.0.1 / localhost / ::1).
	TargetKindLoopback = "host_loopback"
	// TargetKindCloud identifies a remote HTTPS API endpoint.
	TargetKindCloud = "cloud"

	// GuestBridgePort is the guest loopback port exposed via managed SSH reverse forwarding.
	GuestBridgePort = 18970
	// GuestBridgeBaseURL is the single-origin loopback URL written into the isolated guest config.
	GuestBridgeBaseURL = "http://127.0.0.1:18970"

	storeFileName      = "claude-providers.json"
	storeSchemaVersion = 1
	maxProviders       = 64
	maxExtraEnvEntries = 16
	maxExtraEnvValLen  = 256
)

var (
	providerIDPattern = regexp.MustCompile(`^[a-z0-9][a-z0-9_-]{1,47}$`)

	reservedProviderIDs = map[string]bool{
		"default":    true,
		"deactivate": true,
		"test":       true,
		"all":        true,
	}

	// allowedExtraEnvKeys defines the strict allowlist of safe Claude Code runtime
	// tuning variables that users may attach to a custom provider profile.
	allowedExtraEnvKeys = map[string]bool{
		"API_TIMEOUT_MS":                         true,
		"CLAUDE_CODE_MAX_OUTPUT_TOKENS":          true,
		"MAX_THINKING_TOKENS":                    true,
		"CLAUDE_CODE_EFFORT_LEVEL":               true,
		"CLAUDE_CODE_SUBAGENT_MODEL":             true,
		"CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS": true,
		"CLAUDE_CODE_DISABLE_BACKGROUND_TASKS":   true,
		"CLAUDE_CODE_DISABLE_COST_WARNINGS":      true,
		"CLAUDE_CODE_ATTRIBUTION_HEADER":         true,
		"DISABLE_TELEMETRY":                      true,
		"DISABLE_ERROR_REPORTING":                true,
		"DISABLE_AUTOUPDATER":                    true,
		"DISABLE_BUG_COMMAND":                    true,
	}

	reservedIPv4Prefixes = []netip.Prefix{
		netip.MustParsePrefix("0.0.0.0/8"),       // "This" network (RFC 1122)
		netip.MustParsePrefix("100.64.0.0/10"),   // CGNAT (RFC 6598)
		netip.MustParsePrefix("192.0.0.0/24"),    // IETF protocol assignments (RFC 6890)
		netip.MustParsePrefix("192.0.2.0/24"),    // TEST-NET-1 (RFC 5737)
		netip.MustParsePrefix("198.18.0.0/15"),   // Benchmarking (RFC 2544)
		netip.MustParsePrefix("198.51.100.0/24"), // TEST-NET-2 (RFC 5737)
		netip.MustParsePrefix("203.0.113.0/24"),  // TEST-NET-3 (RFC 5737)
		netip.MustParsePrefix("240.0.0.0/4"),     // Reserved / Class E & broadcast (RFC 1112)
	}

	reservedIPv6Prefixes = []netip.Prefix{
		netip.MustParsePrefix("::/96"),           // Deprecated IPv4-compatible IPv6
		netip.MustParsePrefix("64:ff9b::/96"),    // NAT64 well-known prefix (RFC 6052)
		netip.MustParsePrefix("64:ff9b:1::/48"),  // NAT64 local-use prefix (RFC 8215)
		netip.MustParsePrefix("100::/64"),        // Discard-Only (RFC 6666)
		netip.MustParsePrefix("2001::/32"),       // Teredo (RFC 4380)
		netip.MustParsePrefix("2001:2::/48"),     // BMWG benchmarking (RFC 5180)
		netip.MustParsePrefix("2001:db8::/32"),   // Documentation (RFC 3849)
		netip.MustParsePrefix("2002::/16"),       // 6to4 (RFC 3056)
		netip.MustParsePrefix("fec0::/10"),       // Deprecated site-local
	}
)

type httpError struct {
	status  int
	message string
}

func (e httpError) Error() string   { return e.message }
func (e httpError) HTTPStatus() int { return e.status }

// PresetDefaultModels describes recommended model mappings for a provider preset.
type PresetDefaultModels struct {
	DefaultModel   string `json:"default_model,omitempty"`
	OpusModel      string `json:"opus_model,omitempty"`
	SonnetModel    string `json:"sonnet_model,omitempty"`
	HaikuModel     string `json:"haiku_model,omitempty"`
	SmallFastModel string `json:"small_fast_model,omitempty"`
}

// ProviderPreset defines a built-in one-click template for a common provider or local gateway.
type ProviderPreset struct {
	ID                 string              `json:"id"`
	Name               string              `json:"name"`
	Category           string              `json:"category" enum:"local,cn,global,custom"`
	Description        string              `json:"description"`
	DefaultBaseURL     string              `json:"default_base_url"`
	AuthMode           string              `json:"auth_mode" enum:"auth_token,api_key"`
	DefaultNetworkMode string              `json:"default_network_mode,omitempty" enum:",auto,direct,proxy"`
	DefaultModels      PresetDefaultModels `json:"default_models"`
	DefaultExtraEnv    map[string]string   `json:"default_extra_env,omitempty"`
	SuggestedModels    []string            `json:"suggested_models"`
	Accent             string              `json:"accent"`
	IconKey            string              `json:"icon_key"`
	RequiresAPIKey     bool                `json:"requires_api_key"`
}

// ProviderView is the redacted public representation returned to the UI.
// It structurally omits the raw APIKey so secrets can never leak in API responses.
type ProviderView struct {
	ID                         string            `json:"id"`
	PresetID                   string            `json:"preset_id,omitempty"`
	IconKey                    string            `json:"icon_key,omitempty"`
	Name                       string            `json:"name"`
	BaseURL                    string            `json:"base_url"`
	AuthMode                   string            `json:"auth_mode" enum:"auth_token,api_key"`
	NetworkMode                string            `json:"network_mode" enum:"auto,direct,proxy"`
	TargetKind                 string            `json:"target_kind" enum:"host_loopback,cloud"`
	DefaultModel               string            `json:"default_model,omitempty"`
	OpusModel                  string            `json:"opus_model,omitempty"`
	SonnetModel                string            `json:"sonnet_model,omitempty"`
	HaikuModel                 string            `json:"haiku_model,omitempty"`
	SmallFastModel             string            `json:"small_fast_model,omitempty"`
	DisableNonessentialTraffic bool              `json:"disable_nonessential_traffic"`
	ExtraEnv                   map[string]string `json:"extra_env,omitempty"`
	CachedModels               []string          `json:"cached_models,omitempty"`
	HasAPIKey                  bool              `json:"has_api_key"`
	APIKeyPreview              string            `json:"api_key_preview,omitempty"`
	LastTestOK                 *bool             `json:"last_test_ok,omitempty"`
	LastTestLatencyMs          int64             `json:"last_test_latency_ms,omitempty"`
	LastTestMessage            string            `json:"last_test_message,omitempty"`
	LastTestedAt               string            `json:"last_tested_at,omitempty"`
	CreatedAt                  string            `json:"created_at,omitempty"`
	UpdatedAt                  string            `json:"updated_at,omitempty"`
}

// ProvidersListResponse is returned by GET /api/providers.
type ProvidersListResponse struct {
	ActiveMode       string           `json:"active_mode" enum:"subscription,provider"`
	ActiveProviderID string           `json:"active_provider_id,omitempty"`
	BridgeRunning    bool             `json:"bridge_running"`
	BridgeError      string           `json:"bridge_error,omitempty"`
	Providers        []ProviderView   `json:"providers"`
	Presets          []ProviderPreset `json:"presets"`
}

// ProviderUpsertRequest is accepted by POST /api/providers and PUT /api/providers/:id.
type ProviderUpsertRequest struct {
	PresetID                   string            `json:"preset_id,omitempty"`
	IconKey                    string            `json:"icon_key,omitempty"`
	Name                       string            `json:"name" binding:"required"`
	BaseURL                    string            `json:"base_url" binding:"required"`
	APIKey                     string            `json:"api_key,omitempty"`
	ClearAPIKey                bool              `json:"clear_api_key,omitempty"`
	AuthMode                   string            `json:"auth_mode,omitempty" enum:",auth_token,api_key"`
	NetworkMode                string            `json:"network_mode,omitempty" enum:",auto,direct,proxy"`
	DefaultModel               string            `json:"default_model,omitempty"`
	OpusModel                  string            `json:"opus_model,omitempty"`
	SonnetModel                string            `json:"sonnet_model,omitempty"`
	HaikuModel                 string            `json:"haiku_model,omitempty"`
	SmallFastModel             string            `json:"small_fast_model,omitempty"`
	DisableNonessentialTraffic *bool             `json:"disable_nonessential_traffic,omitempty"`
	ExtraEnv                   map[string]string `json:"extra_env,omitempty"`
	CachedModels               []string          `json:"cached_models,omitempty"`
}

// SwitchProviderModelRequest is accepted by POST /api/providers/:id/model for zero-restart model hot-switching.
type SwitchProviderModelRequest struct {
	Model string `json:"model" binding:"required"`
}

// SwitchProviderModelResponse is returned by POST /api/providers/:id/model.
type SwitchProviderModelResponse struct {
	OK               bool         `json:"ok"`
	ActiveMode       string       `json:"active_mode" enum:"subscription,provider"`
	ActiveProviderID string       `json:"active_provider_id,omitempty"`
	Model            string       `json:"model"`
	HotSwapped       bool         `json:"hot_swapped"`
	Provider         ProviderView `json:"provider"`
}

// ProviderMutationResponse is returned by POST /api/providers and PUT /api/providers/:id.
type ProviderMutationResponse struct {
	Provider         ProviderView `json:"provider"`
	ActiveMode       string       `json:"active_mode" enum:"subscription,provider"`
	ActiveProviderID string       `json:"active_provider_id,omitempty"`
	BridgeRestarted  bool         `json:"bridge_restarted,omitempty"`
}

// ProviderDeleteResponse is returned by DELETE /api/providers/:id.
type ProviderDeleteResponse struct {
	OK               bool   `json:"ok"`
	Deactivated      bool   `json:"deactivated,omitempty"`
	ActiveMode       string `json:"active_mode" enum:"subscription,provider"`
	ActiveProviderID string `json:"active_provider_id,omitempty"`
}

// ProviderActivateResponse is returned by POST /api/providers/:id/activate.
type ProviderActivateResponse struct {
	OK               bool         `json:"ok"`
	ActiveMode       string       `json:"active_mode" enum:"subscription,provider"`
	ActiveProviderID string       `json:"active_provider_id"`
	BridgeRunning    bool         `json:"bridge_running"`
	IDERestarted     bool         `json:"ide_restarted"`
	ProxyOffline     bool         `json:"proxy_offline,omitempty"`
	Warning          string       `json:"warning,omitempty"`
	Provider         ProviderView `json:"provider"`
}

// ProviderDeactivateResponse is returned by POST /api/providers/deactivate.
type ProviderDeactivateResponse struct {
	OK              bool   `json:"ok"`
	ActiveMode      string `json:"active_mode" enum:"subscription,provider"`
	ActiveAccountID string `json:"active_account_id,omitempty"`
	IDERestarted    bool   `json:"ide_restarted"`
}

// ProviderTestRequest is accepted by POST /api/providers/test (pre-save draft probe)
// and optionally by POST /api/providers/:id/test.
type ProviderTestRequest struct {
	ProviderID  string `json:"provider_id,omitempty"`
	BaseURL     string `json:"base_url,omitempty"`
	APIKey      string `json:"api_key,omitempty"`
	ClearAPIKey bool   `json:"clear_api_key,omitempty"`
	AuthMode    string `json:"auth_mode,omitempty" enum:",auth_token,api_key"`
	NetworkMode string `json:"network_mode,omitempty" enum:",auto,direct,proxy"`
	Model       string `json:"model,omitempty"`
}

// ProviderTestResponse is returned by POST /api/providers/test and POST /api/providers/:id/test.
type ProviderTestResponse struct {
	OK             bool     `json:"ok"`
	LatencyMs      int64    `json:"latency_ms"`
	StatusCode     int      `json:"status_code,omitempty"`
	Models         []string `json:"models"`
	Message        string   `json:"message"`
	EffectiveRoute string   `json:"effective_route,omitempty" enum:",host_loopback,proxy,direct"`
}

// ValidProviderID reports whether id is a safe slug suitable for host state and guest paths.
func ValidProviderID(id string) bool {
	return providerIDPattern.MatchString(id) && !reservedProviderIDs[id]
}

// MaskAPIKey returns a safe redacted preview of an API key, never exposing the full secret.
func MaskAPIKey(raw string) string {
	s := strings.TrimSpace(raw)
	if s == "" {
		return ""
	}
	if len(s) <= 8 {
		return "••••"
	}
	tail := s[len(s)-4:]
	switch {
	case strings.HasPrefix(s, "sk-ant-") && len(s) >= 15:
		return "sk-ant-…" + tail
	case strings.HasPrefix(s, "sk-") && len(s) >= 11:
		return "sk-…" + tail
	default:
		return "••••" + tail
	}
}

// NormalizeAuthMode validates and canonicalizes auth_mode.
func NormalizeAuthMode(raw string) (string, error) {
	switch strings.TrimSpace(raw) {
	case "", AuthModeToken:
		return AuthModeToken, nil
	case AuthModeAPIKey:
		return AuthModeAPIKey, nil
	default:
		return "", errors.New("认证方式无效，仅支持 auth_token 或 api_key")
	}
}

// NormalizeNetworkMode validates and canonicalizes network_mode.
func NormalizeNetworkMode(raw string) (string, error) {
	switch strings.TrimSpace(raw) {
	case "", NetworkModeAuto:
		return NetworkModeAuto, nil
	case NetworkModeDirect:
		return NetworkModeDirect, nil
	case NetworkModeProxy:
		return NetworkModeProxy, nil
	default:
		return "", errors.New("网络路由策略无效，仅支持 auto、direct 或 proxy")
	}
}

// ValidateExtraEnv enforces the strict allowlist and value bounds for extra_env.
func ValidateExtraEnv(in map[string]string) (map[string]string, error) {
	if len(in) == 0 {
		return nil, nil
	}
	if len(in) > maxExtraEnvEntries {
		return nil, fmt.Errorf("自定义环境变量数量不能超过 %d 项", maxExtraEnvEntries)
	}
	out := make(map[string]string, len(in))
	for rawKey, rawVal := range in {
		k := strings.TrimSpace(rawKey)
		if !allowedExtraEnvKeys[k] {
			return nil, fmt.Errorf("不允许配置环境变量 %q（仅允许白名单内的 Claude Code 运行参数）", k)
		}
		v := strings.TrimSpace(rawVal)
		if len(v) > maxExtraEnvValLen {
			return nil, fmt.Errorf("环境变量 %s 的取值过长", k)
		}
		if strings.ContainsAny(v, "\r\n\x00'") {
			return nil, fmt.Errorf("环境变量 %s 的取值包含非法字符", k)
		}
		if v != "" {
			out[k] = v
		}
	}
	if len(out) == 0 {
		return nil, nil
	}
	return out, nil
}

// ValidateModelField verifies a model identifier does not contain control characters or shell quotes.
func ValidateModelField(label, val string) (string, error) {
	v := strings.TrimSpace(val)
	if v == "" {
		return "", nil
	}
	if len(v) > 160 {
		return "", fmt.Errorf("%s 名称过长", label)
	}
	if strings.ContainsAny(v, "\r\n\x00'\"") {
		return "", fmt.Errorf("%s 包含非法字符", label)
	}
	return v, nil
}

// ParsedTarget holds the validated normalized URL and target classification.
type ParsedTarget struct {
	NormalizedURL string
	URL           *url.URL
	Kind          string // TargetKindLoopback | TargetKindCloud
	Port          int
}

// IsLoopbackHost reports whether host is an explicit host loopback identifier.
func IsLoopbackHost(host string) bool {
	h := strings.ToLower(strings.TrimSpace(host))
	return h == "localhost" || h == "127.0.0.1" || h == "::1"
}

// IsPublicIP reports whether addr is a globally routable public unicast IP (rejecting all
// private, loopback, link-local, CGNAT, multicast, unspecified, NAT64, 6to4, Teredo, TEST-NET,
// Class E reserved, and IPv4-mapped/compatible private ranges).
func IsPublicIP(addr netip.Addr) bool {
	if !addr.IsValid() || addr.Zone() != "" {
		return false
	}
	addr = addr.Unmap()
	if !addr.IsGlobalUnicast() || addr.IsPrivate() || addr.IsLoopback() ||
		addr.IsLinkLocalUnicast() || addr.IsLinkLocalMulticast() ||
		addr.IsMulticast() || addr.IsUnspecified() || addr.IsInterfaceLocalMulticast() {
		return false
	}
	if addr.Is4() {
		for _, pfx := range reservedIPv4Prefixes {
			if pfx.Contains(addr) {
				return false
			}
		}
		return true
	}
	for _, pfx := range reservedIPv6Prefixes {
		if pfx.Contains(addr) {
			return false
		}
	}
	return true
}

func isAllASCIIUnsignedDigits(s string) bool {
	if s == "" {
		return false
	}
	for i := 0; i < len(s); i++ {
		if s[i] < '0' || s[i] > '9' {
			return false
		}
	}
	return true
}

func isNumericIPComponent(s string) bool {
	if isAllASCIIUnsignedDigits(s) {
		return true
	}
	if len(s) > 2 && s[0] == '0' && (s[1] == 'x' || s[1] == 'X') {
		for i := 2; i < len(s); i++ {
			c := s[i]
			if !((c >= '0' && c <= '9') || (c >= 'a' && c <= 'f') || (c >= 'A' && c <= 'F')) {
				return false
			}
		}
		return true
	}
	return false
}

// isAmbiguousNumericHost rejects non-standard numeric IPv4 shorthands (such as
// 127.1, 127.0.1, 0177.0.0.1, 0x7f.1) that netip.ParseAddr rejects as IPs but OS
// resolvers / proxies may still interpret as loopback/private IPv4 addresses.
func isAmbiguousNumericHost(host string) bool {
	h := strings.TrimSuffix(strings.ToLower(strings.TrimSpace(host)), ".")
	if h == "" {
		return true
	}
	labels := strings.Split(h, ".")
	last := labels[len(labels)-1]
	if last == "" || isAllASCIIUnsignedDigits(last) {
		return true
	}
	allNumeric := true
	for _, lbl := range labels {
		if !isNumericIPComponent(lbl) {
			allNumeric = false
			break
		}
	}
	return allNumeric
}

func isBlockedLocalCloudDomain(host string) bool {
	h := strings.ToLower(strings.TrimSuffix(strings.TrimSpace(host), "."))
	if h == "" || !strings.Contains(h, ".") {
		return true
	}
	return h == "localhost" ||
		strings.HasSuffix(h, ".localhost") ||
		strings.HasSuffix(h, ".local") ||
		strings.HasSuffix(h, ".internal") ||
		strings.HasSuffix(h, ".home.arpa") ||
		strings.HasSuffix(h, ".lan") ||
		strings.HasSuffix(h, ".arpa")
}

// ParseAndValidateBaseURL validates a provider Base URL and classifies it as
// either host_loopback (explicit loopback + port) or cloud (strict HTTPS + public host).
func ParseAndValidateBaseURL(raw string, forbiddenLoopbackPorts ...int) (ParsedTarget, error) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return ParsedTarget{}, errors.New("请填写供应商接口地址（Base URL）")
	}
	if strings.ContainsAny(trimmed, "\r\n\x00 \t") {
		return ParsedTarget{}, errors.New("接口地址不能包含空格或控制字符")
	}
	u, err := url.Parse(trimmed)
	if err != nil || u.Scheme == "" || u.Host == "" {
		return ParsedTarget{}, errors.New("接口地址格式无效，请以 http:// 或 https:// 开头")
	}
	u.Scheme = strings.ToLower(u.Scheme)
	if u.User != nil {
		return ParsedTarget{}, errors.New("接口地址中不能包含用户名或密码")
	}
	if u.RawQuery != "" || u.Fragment != "" {
		return ParsedTarget{}, errors.New("接口地址不能包含查询参数或锚点")
	}

	host := strings.ToLower(strings.TrimSpace(u.Hostname()))
	if host == "" {
		return ParsedTarget{}, errors.New("接口地址缺少有效主机名")
	}
	u.Path = strings.TrimRight(u.Path, "/")
	u.RawPath = ""

	if IsLoopbackHost(host) {
		if u.Scheme != "http" && u.Scheme != "https" {
			return ParsedTarget{}, errors.New("本机网关地址仅支持 http:// 或 https://")
		}
		portStr := u.Port()
		if portStr == "" {
			return ParsedTarget{}, errors.New("本机网关地址必须明确指定端口号，例如 http://127.0.0.1:3425")
		}
		port, err := strconv.Atoi(portStr)
		if err != nil || port < 1 || port > 65535 {
			return ParsedTarget{}, errors.New("本机网关端口号无效")
		}
		if port == GuestBridgePort {
			return ParsedTarget{}, fmt.Errorf("不能将本机网关端口指向保留桥接端口 %d", GuestBridgePort)
		}
		for _, forbidden := range forbiddenLoopbackPorts {
			if forbidden > 0 && port == forbidden {
				return ParsedTarget{}, errors.New("接口地址不能指向 LadyBox 自身控制端口")
			}
		}
		return ParsedTarget{
			NormalizedURL: strings.TrimRight(u.String(), "/"),
			URL:           u,
			Kind:          TargetKindLoopback,
			Port:          port,
		}, nil
	}

	// Cloud provider strict validation.
	if u.Scheme != "https" {
		return ParsedTarget{}, errors.New("云端接口地址必须使用 https:// 协议以保护密钥传输安全")
	}
	port := 443
	if portStr := u.Port(); portStr != "" {
		p, err := strconv.Atoi(portStr)
		if err != nil || p < 1 || p > 65535 {
			return ParsedTarget{}, errors.New("接口端口号无效")
		}
		port = p
	}
	if ip, err := netip.ParseAddr(host); err == nil {
		if !IsPublicIP(ip) {
			return ParsedTarget{}, errors.New("云端供应商禁止指向局域网、回环或保留 IP 地址")
		}
	} else if isBlockedLocalCloudDomain(host) || isAmbiguousNumericHost(host) {
		return ParsedTarget{}, errors.New("云端供应商必须使用有效的公网域名（本机网关请使用 127.0.0.1:<端口>）")
	}

	return ParsedTarget{
		NormalizedURL: strings.TrimRight(u.String(), "/"),
		URL:           u,
		Kind:          TargetKindCloud,
		Port:          port,
	}, nil
}

// IsAnthropicOfficialHost reports whether rawURL targets Anthropic's official API domain.
func IsAnthropicOfficialHost(rawURL string) bool {
	u, err := url.Parse(strings.TrimSpace(rawURL))
	if err != nil {
		return false
	}
	host := strings.ToLower(strings.TrimSpace(u.Hostname()))
	return host == "api.anthropic.com" || strings.HasSuffix(host, ".anthropic.com")
}

// SameOrigin reports whether two URLs share identical scheme, lowercase host, and effective port,
// and rejects URLs containing userinfo credentials.
func SameOrigin(a, b string) bool {
	ua, errA := url.Parse(strings.TrimSpace(a))
	ub, errB := url.Parse(strings.TrimSpace(b))
	if errA != nil || errB != nil || ua.Scheme == "" || ub.Scheme == "" || ua.Host == "" || ub.Host == "" || ua.User != nil || ub.User != nil {
		return false
	}
	sa, sb := strings.ToLower(ua.Scheme), strings.ToLower(ub.Scheme)
	if sa != sb {
		return false
	}
	ha, hb := strings.ToLower(ua.Hostname()), strings.ToLower(ub.Hostname())
	if ha != hb {
		return false
	}
	return effectivePort(ua) == effectivePort(ub)
}

func effectivePort(u *url.URL) string {
	if p := u.Port(); p != "" {
		return p
	}
	if strings.EqualFold(u.Scheme, "https") {
		return "443"
	}
	if strings.EqualFold(u.Scheme, "http") {
		return "80"
	}
	return ""
}

func parseOriginPort(origin string) int {
	u, err := url.Parse(strings.TrimSpace(origin))
	if err != nil || u.Port() == "" {
		return 0
	}
	p, err := strconv.Atoi(u.Port())
	if err != nil || p <= 0 || p > 65535 {
		return 0
	}
	return p
}

// scrubSecret replaces any occurrence of secret in text with a placeholder so keys never leak into errors/logs.
func scrubSecret(text, secret string) string {
	if text == "" || secret == "" {
		return text
	}
	return strings.ReplaceAll(text, secret, "[redacted]")
}

// targetHostPort returns host:port with explicit port for dialing.
func targetHostPort(u *url.URL) string {
	return net.JoinHostPort(u.Hostname(), effectivePort(u))
}
