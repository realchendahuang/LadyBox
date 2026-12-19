package safety

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"time"

	"github.com/gin-gonic/gin"

	"github.com/sylvinus/agent-vm/internal/cage"
	"github.com/sylvinus/agent-vm/internal/exitpolicy"
	"github.com/sylvinus/agent-vm/internal/gitguard"
	"github.com/sylvinus/agent-vm/internal/managedproxy"
	"github.com/sylvinus/agent-vm/internal/workbench/core"
)

const gitGuardScanCacheTTL = 3 * time.Minute

// ArmorModule represents one Layer A (base) or Layer B (upgradeable) armor score card.
type ArmorModule struct {
	ID            string `json:"id"`
	Layer         string `json:"layer"` // "base" | "upgrade"
	Title         string `json:"title"`
	Description   string `json:"description"`
	EarnedPoints  int    `json:"earned_points"`
	MaxPoints     int    `json:"max_points"`
	Status        string `json:"status"` // "active" | "partial" | "available" | "warning" | "fault" | "platform_limit" | "not_applicable"
	NotApplicable bool   `json:"not_applicable,omitempty"`
	Evidence      string `json:"evidence"`
	ActionRoute   string `json:"action_route,omitempty"` // "proxy" | "settings" | "accounts" | "projects" | "safety"
	ApplyAction   string `json:"apply_action,omitempty"` // one-click POST /api/safety/armor/apply action id
	ApplyLabel    string `json:"apply_label,omitempty"`
}

// ArmorAlert represents an actionable anti-ban pitfall surfaced only when real risk exists.
type ArmorAlert struct {
	Code        string `json:"code"`
	Severity    string `json:"severity"` // "high" | "warning" | "info"
	Title       string `json:"title"`
	Detail      string `json:"detail"`
	ActionRoute string `json:"action_route,omitempty"`
	ApplyAction string `json:"apply_action,omitempty"`
	ApplyLabel  string `json:"apply_label,omitempty"`
}

// ArmorReport is returned by GET /api/safety/armor and powers the TopBar capsule & Armor Center.
type ArmorReport struct {
	TotalScore             int           `json:"total_score"`
	MaxAchievableScore     int           `json:"max_achievable_score"`
	BaseScore              int           `json:"base_score"`
	BaseMaxScore           int           `json:"base_max_score"`
	UpgradeScore           int           `json:"upgrade_score"`
	UpgradeMaxScore        int           `json:"upgrade_max_score"`
	ScoringMode            string        `json:"scoring_mode,omitempty"` // "online" | "offline" | "local_provider"
	ModeLabel              string        `json:"mode_label,omitempty"`
	Tier                   string        `json:"tier"` // "hardened" | "solid" | "ready" | "degraded"
	SummaryTag             string        `json:"summary_tag"`
	PlatformNote           string        `json:"platform_note,omitempty"`
	ExitIP                 string        `json:"exit_ip,omitempty"`
	ExitCountry            string        `json:"exit_country,omitempty"`
	ExitRIRCountry         string        `json:"exit_rir_country,omitempty"`
	ExitNativeIP           *bool         `json:"exit_native_ip,omitempty"`
	ExitRiskScore          *int          `json:"exit_risk_score,omitempty"`
	ExitIsProxy            bool          `json:"exit_is_proxy,omitempty"`
	ExitIsVPN              bool          `json:"exit_is_vpn,omitempty"`
	ExitIntelSource        string        `json:"exit_intel_source,omitempty"`
	ExitASN                string        `json:"exit_asn,omitempty"`
	ExitClass              string        `json:"exit_class,omitempty"` // "residential" | "clean" | "hosting" | "high_risk" | "unknown"
	BlockHostingASN        bool          `json:"block_hosting_asn,omitempty"`
	LockStandardResolution bool          `json:"lock_standard_resolution,omitempty"`
	HostNativeBrowser      bool          `json:"host_native_browser,omitempty"`
	Timezone               string        `json:"timezone,omitempty"`
	BrowserLanguage        string        `json:"browser_language,omitempty"`
	ConcurrentSessions     int           `json:"concurrent_sessions"`
	GeneratedAt            time.Time     `json:"generated_at"`
	BaseModules            []ArmorModule `json:"base_modules"`
	UpgradeModules         []ArmorModule `json:"upgrade_modules"`
	ActiveAlerts           []ArmorAlert  `json:"active_alerts"`
}

// ArmorApplyRequest triggers a safe one-click armor upgrade from the Armor Center UI.
type ArmorApplyRequest struct {
	Action string `json:"action"`
	Enable *bool  `json:"enable,omitempty"`
}

// ArmorApplyResponse returns the refreshed armor score after applying an upgrade.
type ArmorApplyResponse struct {
	Applied bool        `json:"applied"`
	Message string      `json:"message"`
	Report  ArmorReport `json:"report"`
}

var (
	mainlandRiskTimezones = map[string]bool{
		"Asia/Shanghai":  true,
		"Asia/Urumqi":    true,
		"Asia/Chongqing": true,
		"Asia/Harbin":    true,
		"Asia/Kashgar":   true,
		"PRC":            true,
	}
	residentialISPHints = []string{
		"comcast", "xfinity", "at&t", "verizon", "charter", "spectrum", "cox", "t-mobile", "frontier",
		"ntt", "kddi", "softbank", "sony network", "ocn", "nifty", "biglobe", "rakuten",
		"singtel", "starhub", "m1 limited", "myrepublic", "viewqwest",
		"chunghwa", "hinet", "taiwan mobile", "far eastone", "kbro",
		"bt ", "british telecom", "virgin media", "sky uk", "vodafone", "talktalk",
		"deutsche telekom", "orange", "free sas", "sfr", "bouygues", "swisscom", "kpn",
		"rogers", "bell canada", "telus", "shaw", "telstra", "optus", "tpg", "spark nz",
		"sk broadband", "kt corp", "lg uplus", "residential", "broadband", "telecom", "fiber", "cable",
	}
)

func classifyExitClass(asn string) string {
	trimmed := strings.TrimSpace(asn)
	if trimmed == "" {
		return "unknown"
	}
	if _, ok := exitpolicy.ClassifyHostingASN(trimmed); ok {
		return "hosting"
	}
	if _, ok := exitpolicy.ClassifyHostingOrg(trimmed); ok {
		return "hosting"
	}
	lower := strings.ToLower(trimmed)
	for _, kw := range residentialISPHints {
		if strings.Contains(lower, kw) {
			return "residential"
		}
	}
	return "clean"
}

func primaryLangCode(tag string) string {
	tag = strings.TrimSpace(strings.Split(tag, ",")[0])
	if tag == "" {
		return ""
	}
	parts := strings.FieldsFunc(tag, func(r rune) bool { return r == '-' || r == '_' })
	if len(parts) == 0 {
		return ""
	}
	return strings.ToLower(parts[0])
}

func browserHasSecurityFault(evidence string) bool {
	for _, marker := range []string{
		"WebRTC",
		"QUIC",
		"本地防泄露代理",
		"本地 DNS",
		"Electron",
		"自动化标记",
		"bare_baseline",
		"代理端口与受控代理端口不匹配",
	} {
		if strings.Contains(evidence, marker) {
			return true
		}
	}
	return false
}

func isUnsupportedRegionEvidence(evidence string) bool {
	for _, marker := range []string{
		"中国大陆",
		"大陆出口",
		"不支持地区",
		"暂不支持",
		"不受支持",
		"受限地区",
	} {
		if strings.Contains(evidence, marker) {
			return true
		}
	}
	return false
}

func isHostingBlockEvidence(evidence string) bool {
	for _, marker := range []string{
		"数据中心",
		"云厂商",
		"云服务器",
		"云主机",
		"机房",
		"拦截机房",
	} {
		if strings.Contains(evidence, marker) {
			return true
		}
	}
	return false
}

func (s *Service) countActiveClaudeSessions() int {
	if s.deps.Terminal == nil {
		return 0
	}
	count := 0
	for _, snap := range s.deps.Terminal.TerminalSnapshots() {
		if closed, _ := snap["closed"].(bool); closed {
			continue
		}
		kind, _ := snap["kind"].(string)
		if kind == "claude" || kind == "claude-login" || snap["claude_account_id"] != "" {
			count++
		}
	}
	return count
}

func isAnthropicOfficialURL(rawURL string) bool {
	u, err := url.Parse(strings.TrimSpace(rawURL))
	if err != nil {
		return false
	}
	host := strings.ToLower(strings.TrimSpace(u.Hostname()))
	return host == "api.anthropic.com" || strings.HasSuffix(host, ".anthropic.com")
}

func (s *Service) activeManagedProvider() (name, baseURL, targetKind, networkMode string, active bool) {
	prof := s.profile()
	if prof == "" {
		return "", "", "", "", false
	}
	raw, err := os.ReadFile(filepath.Join(prof, "claude-providers.json"))
	if err != nil {
		return "", "", "", "", false
	}
	var rec struct {
		ActiveMode       string `json:"active_mode"`
		ActiveProviderID string `json:"active_provider_id"`
		Providers        []struct {
			ID          string `json:"id"`
			Name        string `json:"name"`
			BaseURL     string `json:"base_url"`
			TargetKind  string `json:"target_kind"`
			NetworkMode string `json:"network_mode"`
		} `json:"providers"`
	}
	if json.Unmarshal(raw, &rec) != nil {
		return "", "", "", "", false
	}
	if rec.ActiveMode != "provider" || strings.TrimSpace(rec.ActiveProviderID) == "" {
		return "", "", "", "", false
	}
	for _, p := range rec.Providers {
		if p.ID == rec.ActiveProviderID {
			n := strings.TrimSpace(p.Name)
			if n == "" {
				n = p.ID
			}
			return n, strings.TrimSpace(p.BaseURL), strings.TrimSpace(p.TargetKind), strings.TrimSpace(p.NetworkMode), true
		}
	}
	return "", "", "", "", false
}

func (s *Service) checkGuestAnthropicBaseURL(ctx context.Context) (customURL string) {
	if s.deps.Guest == nil || !s.vmRunning() {
		return ""
	}
	qCtx, cancel := context.WithTimeout(ctx, 2*time.Second)
	defer cancel()
	out, err := s.deps.Guest.GuestQuick(qCtx, `printf '%s' "${ANTHROPIC_BASE_URL:-}"`)
	if err != nil {
		return ""
	}
	val := strings.TrimSpace(string(out))
	if val == "" || strings.HasPrefix(val, "https://api.anthropic.com") {
		return ""
	}
	return val
}

func (s *Service) hasVirtualGitOverride() bool {
	prof := s.profile()
	if prof == "" {
		return false
	}
	raw, err := os.ReadFile(filepath.Join(prof, "git-identity-override.json"))
	if err != nil {
		return false
	}
	var rec struct {
		Name  string `json:"name"`
		Email string `json:"email"`
	}
	if json.Unmarshal(raw, &rec) != nil {
		return false
	}
	return strings.TrimSpace(rec.Name) != "" && strings.Contains(strings.TrimSpace(rec.Email), "@")
}

func (s *Service) invalidateGitGuardCache() {
	s.mu.Lock()
	s.gitGuardCacheAt = time.Time{}
	s.gitGuardCacheKey = ""
	s.mu.Unlock()
}

// InvalidateGitGuardCache clears the cached git-guard project scan so changes
// to authorized projects or repository settings are reflected immediately.
func (s *Service) InvalidateGitGuardCache() {
	s.invalidateGitGuardCache()
}

// InvalidateArmorCaches clears the git-guard project scan cache so subsequent
// armor evaluations reflect changes immediately.
func (s *Service) InvalidateArmorCaches() {
	s.mu.Lock()
	s.gitGuardCacheAt = time.Time{}
	s.gitGuardCacheKey = ""
	s.mu.Unlock()
}

func (s *Service) scanAuthorizedProjectsGitGuard(ctx context.Context) (totalProjects, secretFindings, identityFindings int) {
	if s.deps.Projects == nil {
		return 0, 0, 0
	}
	paths, err := s.deps.Projects.ProjectPaths()
	if err != nil || len(paths) == 0 {
		s.invalidateGitGuardCache()
		return 0, 0, 0
	}
	sortedPaths := append([]string(nil), paths...)
	sort.Strings(sortedPaths)
	cacheKey := strings.Join(sortedPaths, "\x00")
	now := time.Now()
	s.mu.Lock()
	if s.gitGuardCacheKey == cacheKey && !s.gitGuardCacheAt.IsZero() && now.Sub(s.gitGuardCacheAt) < gitGuardScanCacheTTL {
		tp, sf, idf := s.gitGuardCacheProjects, s.gitGuardCacheSecrets, s.gitGuardCacheIdentity
		s.mu.Unlock()
		return tp, sf, idf
	}
	s.mu.Unlock()

	totalProjects = len(sortedPaths)
	for _, p := range sortedPaths {
		for _, leak := range gitguard.ScanIdentityLeaks(ctx, p) {
			switch leak.Kind {
			case "remote_credentials", "url_rewrite_credentials", "http_extraheader", "env_secret", "signing_key":
				secretFindings++
			default:
				identityFindings++
			}
		}
	}
	s.mu.Lock()
	s.gitGuardCacheAt = time.Now()
	s.gitGuardCacheKey = cacheKey
	s.gitGuardCacheProjects = totalProjects
	s.gitGuardCacheSecrets = secretFindings
	s.gitGuardCacheIdentity = identityFindings
	s.mu.Unlock()
	return totalProjects, secretFindings, identityFindings
}

func findReportCheck(report *cage.SafetyReport, id string) (cage.SafetyCheck, bool) {
	if report == nil {
		return cage.SafetyCheck{}, false
	}
	for _, c := range report.Checks {
		if c.ID == id {
			return c, true
		}
	}
	return cage.SafetyCheck{}, false
}

// BuildArmorReport computes the real-time 0~100 Positive Anti-Ban Armor Score.
func (s *Service) BuildArmorReport(ctx context.Context) ArmorReport {
	now := time.Now()
	cfg, _ := core.LoadConfig(s.configPath())
	var prefs core.Preferences
	if s.deps.Prefs != nil {
		prefs = s.deps.Prefs.GetPreferences()
	}

	s.mu.Lock()
	var report *cage.SafetyReport
	if s.report != nil {
		cp := *s.report
		cp.Checks = append([]cage.SafetyCheck(nil), s.report.Checks...)
		report = &cp
	}
	var gate *cage.GateStatus
	if s.gate != nil {
		cp := *s.gate
		gate = &cp
	}
	exitIP := s.exitIP
	var loc *core.Location
	if s.location != nil {
		cp := *s.location
		loc = &cp
	}
	paused := s.networkPaused
	lastGuestProbeAt := s.lastGuestProbeAt
	var lastGuestClockSkewMs *int64
	if s.lastGuestClockSkewMs != nil {
		v := *s.lastGuestClockSkewMs
		lastGuestClockSkewMs = &v
	}
	lastLeakedEnvVars := append([]string(nil), s.lastLeakedEnvVars...)
	var lastLocaltimeIsSymlink *bool
	if s.lastLocaltimeIsSymlink != nil {
		v := *s.lastLocaltimeIsSymlink
		lastLocaltimeIsSymlink = &v
	}
	lastBrowserBareBaselineFailed := s.lastBrowserBareBaselineFailed
	lastBrowserLeakDetail := s.lastBrowserLeakDetail
	lastGlobalIPDrifted := s.lastGlobalIPDrifted
	lastGlobalDriftDetail := s.lastGlobalDriftDetail
	lastCountryFlipped := s.lastCountryFlipped
	lastCountryFlipDetail := s.lastCountryFlipDetail
	wakeRecheckFailed := s.wakeRecheckFailed
	wakeRecheckDetail := s.wakeRecheckDetail
	dedicatedExits := make([]DedicatedExitHealth, 0, len(s.dedicatedExits))
	for _, de := range s.dedicatedExits {
		dedicatedExits = append(dedicatedExits, de)
	}
	sort.Slice(dedicatedExits, func(i, j int) bool {
		return dedicatedExits[i].AccountID < dedicatedExits[j].AccountID
	})
	s.mu.Unlock()

	if exitIP == "" && loc != nil {
		exitIP = loc.IP
	}
	exitCountry := ""
	exitRIRCountry := ""
	var exitNativeIP *bool
	var exitRiskScore *int
	exitIsProxy := false
	exitIsVPN := false
	exitIntelSource := ""
	exitASN := ""
	exitTZ := ""
	suggestedLang := ""
	suggestedLocale := ""
	var exitIntel exitpolicy.IPIntel
	if loc != nil {
		exitCountry = strings.ToUpper(strings.TrimSpace(loc.CountryCode))
		exitRIRCountry = strings.ToUpper(strings.TrimSpace(loc.RIRCountry))
		exitNativeIP = loc.NativeIP
		exitRiskScore = loc.RiskScore
		exitIsProxy = loc.IsProxy
		exitIsVPN = loc.IsVPN
		exitIntelSource = strings.TrimSpace(loc.IntelSource)
		exitASN = strings.TrimSpace(loc.ASN)
		exitTZ = strings.TrimSpace(loc.Timezone)
		suggestedLang = strings.TrimSpace(loc.SuggestedBrowserLanguage)
		suggestedLocale = strings.TrimSpace(loc.SuggestedLocale)
		exitIntel = exitpolicy.IPIntel{
			IP:           exitIP,
			CountryCode:  exitCountry,
			RIRCountry:   exitRIRCountry,
			NativeIP:     exitNativeIP,
			ASN:          exitASN,
			IsDatacenter: loc.IsDatacenter,
			IsProxy:      exitIsProxy,
			IsVPN:        exitIsVPN,
			IsMobile:     loc.IsMobile,
			RiskScore:    exitRiskScore,
			Source:       exitIntelSource,
		}
	}
	exitClass, _ := exitpolicy.ClassifyExitClass(exitIntel, exitASN)
	if exitClass == "unknown" && exitASN != "" {
		exitClass = classifyExitClass(exitASN)
	}
	vmRunning := s.vmRunning()

	var alerts []ArmorAlert
	offlineNoProxy := s.profile() != "" && cfg.RequireManagedProxy(s.profile()) != nil && report == nil && exitIP == ""
	managedProviderName, managedProviderBaseURL, managedProviderTarget, managedProviderNetwork, managedProviderActive := s.activeManagedProvider()
	managedProviderIsCloud := managedProviderActive && managedProviderTarget == "cloud"
	managedProviderCloudDirect := managedProviderIsCloud && managedProviderNetwork != "proxy"
	managedProviderAnthropicDirect := managedProviderIsCloud && isAnthropicOfficialURL(managedProviderBaseURL) &&
		(managedProviderNetwork == "direct" || (offlineNoProxy && managedProviderNetwork != "proxy"))

	var acctSummaries []core.AccountIsolationSummary
	if s.deps.Accounts != nil {
		acctSummaries, _ = s.deps.Accounts.LoadClaudeAccountsForDeviceCheck()
	}
	activeAccts := 0
	boundAccts := 0
	for _, a := range acctSummaries {
		if !a.Enabled || a.Banned || a.Archived || a.Status != "ready" {
			continue
		}
		activeAccts++
		if strings.TrimSpace(a.BoundExitNode) != "" {
			boundAccts++
		}
	}
	offlineLocalMode := offlineNoProxy && activeAccts == 0
	scoringMode := "online"
	modeLabel := "在线代理模式"
	if offlineLocalMode {
		if managedProviderActive {
			scoringMode = "local_provider"
			if managedProviderIsCloud {
				if managedProviderNetwork == "proxy" {
					modeLabel = "自定义供应商待配代理模式"
				} else {
					modeLabel = "云端供应商直连模式"
				}
			} else {
				modeLabel = "本机自定义供应商模式"
			}
		} else {
			scoringMode = "offline"
			modeLabel = "离线隔离模式"
		}
	}
	if managedProviderAnthropicDirect {
		alerts = append(alerts, ArmorAlert{
			Code:        "anthropic_api_direct_host_ip",
			Severity:    "high",
			Title:       "官方接口未走代理",
			Detail:      "当前供应商（" + managedProviderName + "）直连 Anthropic 官方域名，建议改为经代理出站",
			ActionRoute: "providers",
		})
	}

	// --- Layer A: Base Modules (60 pts max) ---
	baseModules := make([]ArmorModule, 0, 5)

	// A1: Proxy & Protocol Isolation (+18)
	a1Earned := 18
	a1Status := "active"
	a1Evidence := "强制代理转发，UDP 与 IPv6 链路实测阻断"
	var failedProto []string
	var unknownProto []string
	for _, cid := range []string{"proxy_transport", "udp_policy", "ipv6_policy", "fail_closed", "egress_policy"} {
		if chk, ok := findReportCheck(report, cid); ok {
			switch chk.State {
			case cage.CheckFailed:
				failedProto = append(failedProto, chk.Title)
			case cage.CheckUnknown:
				unknownProto = append(unknownProto, chk.Title)
			}
		}
	}
	if len(failedProto) > 0 {
		a1Earned = 0
		a1Status = "fault"
		a1Evidence = "实测未通过：" + strings.Join(failedProto, "、")
		alerts = append(alerts, ArmorAlert{
			Code:        "protocol_isolation_fault",
			Severity:    "high",
			Title:       "协议隔离自检未通过",
			Detail:      a1Evidence,
			ActionRoute: "safety",
		})
	} else if len(unknownProto) > 0 {
		a1Earned = 10
		a1Status = "partial"
		a1Evidence = "部分协议隔离项尚未完成实测：" + strings.Join(unknownProto, "、") + "，请重新检测"
	} else if paused {
		a1Earned = 18
		a1Status = "active"
		a1Evidence = "外网已按指令关闭，仅保留离线工作"
	} else if offlineNoProxy && gate != nil && gate.Mode == cage.GateClosed {
		a1Earned = 18
		a1Status = "active"
		a1Evidence = "当前未配置代理，隔离环境处于离线隔离状态（无宿主机直连，外网已全部阻断）"
	} else if !offlineNoProxy && gate != nil && gate.Mode == cage.GateClosed && report == nil {
		a1Earned = 12
		a1Status = "partial"
		a1Evidence = "已配置代理但外网当前处于关闭状态，请完成安全检测后放行"
	} else if gate == nil && report == nil {
		a1Earned = 14
		a1Status = "partial"
		a1Evidence = "隔离环境尚未启动，启动后将自动完成外网与协议隔离校验"
	}
	baseModules = append(baseModules, ArmorModule{
		ID:           "airlock_protocol",
		Layer:        "base",
		Title:        "代理与协议隔离",
		Description:  "禁止宿主机直连，强制流量经代理转发，并实测阻断 UDP、IPv6 与非受控 DNS",
		EarnedPoints: a1Earned,
		MaxPoints:    18,
		Status:       a1Status,
		Evidence:     a1Evidence,
		ActionRoute:  "safety",
	})

	// A2: DNS Zero Leak (+10)
	a2Earned := 10
	a2Status := "active"
	a2Evidence := "代理内加密 DNS 已生效，已屏蔽宿主机搜索域、本地组播与浏览器独立 DNS"
	if chk, ok := findReportCheck(report, "dns_transport"); ok {
		switch chk.State {
		case cage.CheckFailed:
			a2Earned = 0
			a2Status = "fault"
			a2Evidence = chk.Title + "：" + chk.Evidence
			alerts = append(alerts, ArmorAlert{
				Code:        "dns_leak_fault",
				Severity:    "high",
				Title:       "DNS 隔离检测异常",
				Detail:      a2Evidence,
				ActionRoute: "safety",
			})
		case cage.CheckUnknown:
			a2Earned = 5
			a2Status = "partial"
			a2Evidence = "DNS 隔离检测尚未完成：" + chk.Evidence
		}
	}
	if a2Status == "active" {
		switch {
		case paused:
			a2Evidence = "外网已按指令暂停，所有外网 DNS 解析已阻断"
		case offlineNoProxy && gate != nil && gate.Mode == cage.GateClosed:
			a2Evidence = "当前处于离线隔离状态，所有外网 DNS 解析已阻断；配置代理后将自动走加密 DNS"
		case !offlineNoProxy && gate != nil && gate.Mode == cage.GateClosed && report == nil:
			a2Earned = 6
			a2Status = "partial"
			a2Evidence = "外网当前关闭且尚未完成加密 DNS 实测，请完成安全检测"
		case gate == nil && report == nil:
			a2Earned = 6
			a2Status = "partial"
			a2Evidence = "隔离环境尚未启动，启动后将验证代理内加密 DNS 防泄露策略"
		}
	}
	baseModules = append(baseModules, ArmorModule{
		ID:           "dns_zero_leak",
		Layer:        "base",
		Title:        "DNS 防泄露",
		Description:  "全部域名解析经代理加密 DNS 完成，无宿主机搜索域与本地组播泄露",
		EarnedPoints: a2Earned,
		MaxPoints:    10,
		Status:       a2Status,
		Evidence:     a2Evidence,
		ActionRoute:  "safety",
	})

	// A3: Per-Account Container Isolation (+12)
	a3Earned := 12
	a3Status := "active"
	a3Evidence := "已为默认账号及多账号启用独立浏览器配置与隔离目录"
	if chk, ok := findReportCheck(report, "filesystem_boundary"); ok {
		switch chk.State {
		case cage.CheckFailed:
			a3Earned = 0
			a3Status = "fault"
			a3Evidence = "文件系统隔离自检未通过：" + chk.Evidence
			alerts = append(alerts, ArmorAlert{
				Code:        "filesystem_boundary_fault",
				Severity:    "high",
				Title:       "文件与目录隔离校验未通过",
				Detail:      a3Evidence,
				ActionRoute: "safety",
			})
		case cage.CheckUnknown:
			a3Earned = 8
			a3Status = "partial"
			a3Evidence = "文件与目录隔离尚未完成实测：" + chk.Evidence
		}
	} else if gate == nil && report == nil && !vmRunning {
		a3Earned = 10
		a3Status = "partial"
		a3Evidence = "独立账号与浏览器隔离目录配置已就绪，启动环境后自动校验"
	}
	baseModules = append(baseModules, ArmorModule{
		ID:           "account_container",
		Layer:        "base",
		Title:        "账号独立隔离",
		Description:  "独立浏览器资料与隔离目录，互不共享缓存与凭据",
		EarnedPoints: a3Earned,
		MaxPoints:    12,
		Status:       a3Status,
		Evidence:     a3Evidence,
		ActionRoute:  "accounts",
	})

	// A4: Host & Environment Sanitization (+12)
	a4Earned := 12
	a4Status := "active"
	a4Evidence := "工作区路径已脱敏为 ~/Workspace，设备标识独立，未发现宿主痕迹"
	a4Action := ""
	a4ActionLabel := ""
	guestProbed := report != nil || !lastGuestProbeAt.IsZero()
	if managedProviderActive {
		a4Evidence = "工作区已脱敏为 ~/Workspace；当前通过本机桥接使用「" + managedProviderName + "」，密钥不进入隔离环境"
	} else if !guestProbed && !offlineLocalMode && !paused && !(offlineNoProxy && gate != nil && gate.Mode == cage.GateClosed) {
		a4Earned = 8
		a4Status = "partial"
		a4Evidence = "尚未完成隔离环境探针检测，启动并运行安全检测后将核验路径脱敏、环境变量与系统时钟"
	} else if customBase := s.checkGuestAnthropicBaseURL(ctx); customBase != "" {
		a4Earned = 4
		a4Status = "warning"
		a4Evidence = "检测到环境内配置了非官方 ANTHROPIC_BASE_URL"
		alerts = append(alerts, ArmorAlert{
			Code:        "custom_anthropic_base_url",
			Severity:    "high",
			Title:       "检测到自定义 API 地址",
			Detail:      "隔离环境内配置了非官方 ANTHROPIC_BASE_URL，建议保持直连官方服务",
			ActionRoute: "safety",
		})
	}
	if len(lastLeakedEnvVars) > 0 {
		if a4Earned > 4 {
			a4Earned = 4
		}
		a4Status = "fault"
		a4Evidence = "隔离环境检测到未清洗的环境变量（" + strings.Join(lastLeakedEnvVars, ", ") + "），可能绕过受控代理或暴露宿主套接字"
		alerts = append(alerts, ArmorAlert{
			Code:        "guest_env_leaked",
			Severity:    "high",
			Title:       "隔离环境存在敏感环境变量泄露",
			Detail:      a4Evidence,
			ActionRoute: "safety",
		})
	}
	if lastGuestClockSkewMs != nil {
		absSkew := *lastGuestClockSkewMs
		if absSkew < 0 {
			absSkew = -absSkew
		}
		if absSkew > guestClockMaxSlewDeltaMs {
			if a4Earned >= 4 {
				a4Earned -= 4
			} else {
				a4Earned = 0
			}
			if a4Status != "fault" {
				a4Status = "warning"
			}
			a4Action = "sync_guest_clock"
			a4ActionLabel = "立即校准时钟"
			a4Evidence += "；系统时钟与标准时间偏差超过 2 秒"
			alerts = append(alerts, ArmorAlert{
				Code:        "vm_clock_skew",
				Severity:    "warning",
				Title:       "隔离环境系统时钟存在偏差",
				Detail:      "当前隔离环境时钟与宿主机标准时间偏差超过 2 秒，建议立即校准时钟",
				ActionRoute: "safety",
				ApplyAction: "sync_guest_clock",
				ApplyLabel:  "立即校准时钟",
			})
		}
	}
	if lastLocaltimeIsSymlink != nil && !*lastLocaltimeIsSymlink {
		a4Evidence += "；/etc/localtime 为静态文件而非符号链接"
		alerts = append(alerts, ArmorAlert{
			Code:        "localtime_is_symlink",
			Severity:    "warning",
			Title:       "系统时区链接配置异常",
			Detail:      "/etc/localtime 当前为静态文件而非指向 zoneinfo 的符号链接，可能导致时区同步不一致",
			ActionRoute: "settings",
		})
	}
	baseModules = append(baseModules, ArmorModule{
		ID:           "host_sanitization",
		Layer:        "base",
		Title:        "宿主信息脱敏",
		Description:  "隐藏宿主机真实路径，校验官方 API 连接、环境变量与时钟一致性",
		EarnedPoints: a4Earned,
		MaxPoints:    12,
		Status:       a4Status,
		Evidence:     a4Evidence,
		ActionRoute:  "safety",
		ApplyAction:  a4Action,
		ApplyLabel:   a4ActionLabel,
	})

	// A5: Browser Baseline Stealth (+8)
	hostNativeBrowser := s.isHostBrowserMode()
	a5Earned := 8
	a5Status := "active"
	a5Evidence := "独立 Linux 渲染环境、多语种字体与标准音频已就绪"
	if hostNativeBrowser {
		a5Evidence = "宿主机原生隔离浏览器已就绪（Metal GPU、完整系统字体、独立分区）"
	}
	if chk, ok := findReportCheck(report, "browser_settings"); ok {
		switch chk.State {
		case cage.CheckFailed:
			if browserHasSecurityFault(chk.Evidence) {
				a5Earned = 0
				a5Status = "fault"
				a5Evidence = "浏览器防泄露自检未通过：" + chk.Evidence
				alerts = append(alerts, ArmorAlert{
					Code:        "browser_leak_or_automation",
					Severity:    "high",
					Title:       "浏览器隔离自检异常",
					Detail:      a5Evidence,
					ActionRoute: "safety",
				})
				if lastBrowserBareBaselineFailed || strings.Contains(chk.Evidence, "bare_baseline") || strings.Contains(chk.Evidence, "WebRTC ICE") {
					alerts = append(alerts, ArmorAlert{
						Code:        "browser_bare_baseline_leak",
						Severity:    "high",
						Title:       "浏览器基础指纹基线或 WebRTC ICE 存在泄露",
						Detail:      firstNonEmpty(lastBrowserLeakDetail, a5Evidence),
						ActionRoute: "safety",
					})
				}
			} else {
				a5Earned = 2
				a5Status = "warning"
				a5Evidence = "浏览器时区或语言不一致：" + chk.Evidence
				alerts = append(alerts, ArmorAlert{
					Code:        "browser_settings_mismatch",
					Severity:    "warning",
					Title:       "浏览器时区或语言不一致",
					Detail:      a5Evidence,
					ActionRoute: "settings",
				})
			}
		case cage.CheckUnknown:
			a5Earned = 5
			a5Status = "partial"
			a5Evidence = "浏览器环境尚未完成实测：" + chk.Evidence
		}
	} else if gate == nil && report == nil && !vmRunning {
		a5Earned = 6
		a5Status = "partial"
		a5Evidence = "启动环境后将自动核验浏览器时区与语言"
	}
	baseModules = append(baseModules, ArmorModule{
		ID:           "browser_stealth",
		Layer:        "base",
		Title:        "浏览器原生环境",
		Description:  "标准窗口模式，关闭自动化标记，完整字体与音频环境",
		EarnedPoints: a5Earned,
		MaxPoints:    8,
		Status:       a5Status,
		Evidence:     a5Evidence,
		ActionRoute:  "settings",
	})

	// --- Layer B: Upgradeable Modules (mode-aware) ---
	upgradeModules := make([]ArmorModule, 0, 5)

	// B1: Exit IP Purity (+12 online, N/A in offline/local-provider mode)
	b1Max := 12
	b1Earned := 0
	b1Status := "available"
	b1NotApplicable := false
	b1Action := ""
	b1ActionLabel := ""
	b1Evidence := "尚未探测到有效出口 IP，启动并连接代理后自动评分"
	if offlineLocalMode {
		b1Max = 0
		b1Earned = 0
		b1Status = "not_applicable"
		b1NotApplicable = true
		if managedProviderActive {
			if managedProviderCloudDirect {
				b1Evidence = "当前云端供应商（" + managedProviderName + "）由宿主机直连上游接口（未使用托管代理）；隔离环境本身仍无直接外网出口暴露，如需隐藏宿主机出口 IP 可前往「设置 → 网络与代理」配置节点，并在「设置 → 模型供应商」将出站方式改为「经代理」"
			} else if managedProviderIsCloud && managedProviderNetwork == "proxy" {
				b1Evidence = "当前云端供应商已设置为强制经托管代理访问，但尚未配置代理节点，所有上游请求均已安全拦截；前往「设置 → 网络与代理」配置节点后即可连通"
			} else {
				b1Evidence = "当前使用本机自定义供应商桥接且尚未配置代理节点，隔离环境无外网出口暴露，本项不参与扣分；如需登录官方订阅可前往「设置 → 网络与代理」配置节点"
			}
		} else {
			b1Evidence = "尚未配置代理节点（当前离线隔离模式），隔离环境无外网出口暴露，本项不参与扣分；如需登录官方订阅可前往「设置 → 网络与代理」配置并应用节点"
		}
	} else {
		if offlineNoProxy {
			b1Evidence = "尚未配置代理节点（当前离线隔离模式）；前往「设置 → 网络与代理」配置并应用节点后自动评分"
		}
		exitChk, hasExitChk := findReportCheck(report, "exit_consistency")
		exitChkFailed := hasExitChk && exitChk.State == cage.CheckFailed
		exitChkIsHostingBlock := exitChkFailed && isHostingBlockEvidence(exitChk.Evidence)
		// If the cached exit_consistency check only failed because of a previously enabled
		// BlockHostingASN rule that has since been turned off, ignore that stale failure.
		if exitChkIsHostingBlock && !prefs.BlockHostingASN {
			exitChkFailed = false
		}
		repChk, hasRepChk := findReportCheck(report, "third_party_reputation")
		repChkCriticalFail := hasRepChk && repChk.Critical && repChk.State == cage.CheckFailed

		exitRegionUnsupported := false
		if exitCountry != "" {
			if _, unsupported := exitpolicy.UnsupportedCountryReason(exitCountry); unsupported {
				exitRegionUnsupported = true
			}
		}
		if exitChkFailed && isUnsupportedRegionEvidence(exitChk.Evidence) {
			exitRegionUnsupported = true
		}

		hostingBlockedByPolicy := prefs.BlockHostingASN && (exitClass == "hosting" || exitChkIsHostingBlock || (repChkCriticalFail && exitClass != "high_risk"))

		if wakeRecheckFailed {
			alerts = append(alerts, ArmorAlert{
				Code:        "wake_recheck_failed",
				Severity:    "high",
				Title:       "休眠唤醒复检未通过",
				Detail:      firstNonEmpty(wakeRecheckDetail, "系统休眠唤醒后的安全复检未通过，外网保持关闭"),
				ActionRoute: "safety",
				ApplyAction: "flush_dns_and_conns",
				ApplyLabel:  "刷新连接与 DNS",
			})
		}
		if lastCountryFlipped {
			alerts = append(alerts, ArmorAlert{
				Code:        "exit_country_flipped",
				Severity:    "high",
				Title:       "运行中出口国家发生跳变",
				Detail:      firstNonEmpty(lastCountryFlipDetail, "运行期间检测到出口国家发生变化，请核对节点稳定性"),
				ActionRoute: "proxy",
				ApplyAction: "flush_dns_and_conns",
				ApplyLabel:  "刷新连接与 DNS",
			})
		} else if lastGlobalIPDrifted {
			alerts = append(alerts, ArmorAlert{
				Code:        "exit_ip_drifted",
				Severity:    "warning",
				Title:       "运行中出口 IP 发生漂移",
				Detail:      firstNonEmpty(lastGlobalDriftDetail, "运行期间检测到出口 IP 变化，已自动刷新连接与 DNS 缓存"),
				ActionRoute: "proxy",
				ApplyAction: "flush_dns_and_conns",
				ApplyLabel:  "刷新连接与 DNS",
			})
		}
		if exitRegionUnsupported {
			b1Earned = 0
			b1Status = "warning"
			if exitCountry != "" {
				b1Evidence = "当前出口位于 Claude 暂不支持的地区（" + exitCountry + "），请切换至美、日、新、英等地区"
			} else if strings.TrimSpace(exitChk.Evidence) != "" {
				b1Evidence = strings.TrimSpace(exitChk.Evidence)
			} else {
				b1Evidence = "当前出口位于 Claude 暂不支持的地区，请切换至美、日、新、英等地区"
			}
			alerts = append(alerts, ArmorAlert{
				Code:        "unsupported_exit_region",
				Severity:    "high",
				Title:       "出口地区暂不支持",
				Detail:      b1Evidence,
				ActionRoute: "proxy",
			})
		} else if hostingBlockedByPolicy {
			b1Earned = 0
			b1Status = "warning"
			b1Action = "disable_hosting_shield"
			b1ActionLabel = "关闭机房拦截"
			hostParts := make([]string, 0, 2)
			if exitCountry != "" {
				hostParts = append(hostParts, exitCountry+" 机房")
			} else {
				hostParts = append(hostParts, "机房出口")
			}
			if exitASN != "" {
				hostParts = append(hostParts, exitASN)
			}
			hostDesc := strings.Join(hostParts, " · ")
			b1Evidence = "外网已暂停（" + hostDesc + "），可切换原生或住宅节点，或关闭机房拦截"
			alerts = append(alerts, ArmorAlert{
				Code:        "hosting_exit_blocked",
				Severity:    "high",
				Title:       "机房出口已拦截",
				Detail:      b1Evidence,
				ActionRoute: "proxy",
				ApplyAction: "disable_hosting_shield",
				ApplyLabel:  "关闭机房拦截",
			})
		} else if exitChkFailed {
			b1Earned = 0
			b1Status = "warning"
			b1Evidence = strings.TrimSpace(exitChk.Evidence)
			if b1Evidence == "" {
				b1Evidence = "当前出口未通过规则校验，请核对节点与出口策略"
			}
			alerts = append(alerts, ArmorAlert{
				Code:        "exit_policy_mismatch",
				Severity:    "high",
				Title:       "出口校验未通过",
				Detail:      b1Evidence,
				ActionRoute: "proxy",
			})
		} else if exitIP != "" {
			isBroadcast := exitNativeIP != nil && !*exitNativeIP
			nativeTag := ""
			if exitNativeIP != nil {
				if *exitNativeIP {
					nativeTag = "原生 IP（RDAP=" + exitRIRCountry + "）"
				} else {
					nativeTag = "广播 IP（RDAP=" + exitRIRCountry + "→" + exitCountry + "）"
				}
			}
			riskTag := ""
			if exitRiskScore != nil {
				riskTag = "，风险分 " + itoa(*exitRiskScore)
			}
			switch exitClass {
			case "high_risk":
				b1Earned = 0
				b1Status = "fault"
				b1Evidence = "命中高风险共享代理特征（" + exitASN + riskTag + "），建议立即更换纯净节点"
				highRiskAlert := ArmorAlert{
					Code:        "high_risk_exit_ip",
					Severity:    "high",
					Title:       "高风险共享出口",
					Detail:      b1Evidence,
					ActionRoute: "proxy",
				}
				if prefs.BlockHostingASN {
					b1Action = "disable_hosting_shield"
					b1ActionLabel = "关闭机房拦截"
					highRiskAlert.ApplyAction = "disable_hosting_shield"
					highRiskAlert.ApplyLabel = "关闭机房拦截"
				}
				alerts = append(alerts, highRiskAlert)
			case "residential":
				if isBroadcast {
					b1Earned = 10
					b1Status = "partial"
					b1Evidence = exitCountry + " · " + nativeTag + "住宅出口（" + exitASN + riskTag + "）"
				} else {
					b1Earned = 12
					b1Status = "active"
					b1Evidence = exitCountry + " · " + nativeTag + "住宅出口（" + exitASN + riskTag + "）"
				}
			case "clean":
				if isBroadcast {
					b1Earned = 6
					b1Status = "partial"
					b1Evidence = exitCountry + " · " + nativeTag + "非机房出口（" + exitASN + riskTag + "）"
				} else {
					b1Earned = 8
					b1Status = "partial"
					b1Evidence = exitCountry + " · 非机房原生出口（" + exitASN + riskTag + "）"
				}
			case "hosting":
				b1Earned = 4
				b1Status = "partial"
				b1Evidence = exitCountry + " 机房出口（" + exitASN + riskTag + "），稳定性弱于原生或住宅节点"
				alerts = append(alerts, ArmorAlert{
					Code:        "hosting_exit_ip",
					Severity:    "warning",
					Title:       "当前为机房出口",
					Detail:      "可正常使用，稳定性弱于原生或住宅节点",
					ActionRoute: "proxy",
				})
			default:
				b1Earned = 4
				b1Status = "partial"
				b1Evidence = "出口已连通（" + exitIP + "），可运行纯净度检测确认属性"
			}
		}
	}
	upgradeModules = append(upgradeModules, ArmorModule{
		ID:            "exit_purity",
		Layer:         "upgrade",
		Title:         "出口 IP 纯净度",
		Description:   "支持地区且三路出口一致（+4 分）→ 非机房原生出口（+4 分）→ 住宅家宽出口（+4 分）",
		EarnedPoints:  b1Earned,
		MaxPoints:     b1Max,
		Status:        b1Status,
		NotApplicable: b1NotApplicable,
		Evidence:      b1Evidence,
		ActionRoute:   "proxy",
		ApplyAction:   b1Action,
		ApplyLabel:    b1ActionLabel,
	})

	// B2: Timezone & Locale Alignment (+8 online; +4 in offline/local-provider mode)
	b2Max := 8
	b2Earned := 0
	var b2Status string
	b2Evidence := ""
	b2Action := ""
	b2ActionLabel := ""
	b2Desc := "避开受限地区时区（或开启「自动时区」跟随出口），并使「网页语言」与出口地区一致"
	tz := strings.TrimSpace(cfg.Timezone)
	if offlineLocalMode {
		b2Max = 4
		b2Desc = "离线或本机桥接模式下只需避开受限地区时区；配置外网代理后可自动对齐出口时区与网页语言"
		switch {
		case tz == "":
			b2Earned = 0
			b2Status = "warning"
			b2Action = "safe_east_eight"
			b2ActionLabel = "切换至安全东八区"
			b2Evidence = "尚未设置隔离环境时区，一键切换为同样 UTC+8 的 Asia/Singapore 即可避开受限地区特征"
			alerts = append(alerts, ArmorAlert{
				Code:        "missing_timezone",
				Severity:    "warning",
				Title:       "未设置环境时区",
				Detail:      "建议切换至同为东八区的 Asia/Singapore",
				ActionRoute: "settings",
				ApplyAction: "safe_east_eight",
				ApplyLabel:  "切至安全东八区",
			})
		case mainlandRiskTimezones[tz]:
			b2Earned = 0
			b2Status = "warning"
			b2Action = "safe_east_eight"
			b2ActionLabel = "切至安全东八区"
			b2Evidence = "当前时区为 " + tz + "，建议切换至同为东八区的 Asia/Singapore"
			alerts = append(alerts, ArmorAlert{
				Code:        "mainland_timezone",
				Severity:    "warning",
				Title:       "时区位于受限地区（" + tz + "）",
				Detail:      "建议切换至同为东八区的 Asia/Singapore",
				ActionRoute: "settings",
				ApplyAction: "safe_east_eight",
				ApplyLabel:  "切至安全东八区",
			})
		default:
			b2Earned = 4
			b2Status = "active"
			if prefs.AutoTimezone {
				b2Evidence = "当前时区 " + tz + " 已避开受限地区；已开启「自动时区」，配置代理后将自动跟随出口时区"
			} else {
				b2Evidence = "当前时区 " + tz + " 已避开受限地区；当前无外网出口，无需对齐出口地区语言"
			}
		}
	} else {
		tzPts := 0
		if tz != "" && !mainlandRiskTimezones[tz] {
			if exitTZ != "" && tz == exitTZ {
				tzPts = 6
			} else {
				tzPts = 4
			}
		}
		langPts := 0
		localeMismatch := suggestedLocale != "" && cfg.Locale != "" && primaryLangCode(cfg.Locale) != primaryLangCode(suggestedLocale)
		if suggestedLang != "" && primaryLangCode(cfg.BrowserLanguage) == primaryLangCode(suggestedLang) && !localeMismatch {
			langPts = 2
		}
		b2Earned = tzPts + langPts
		switch {
		case tz == "":
			b2Status = "warning"
			b2Action = "safe_east_eight"
			b2ActionLabel = "切至安全东八区"
			b2Evidence = "尚未设置环境时区，可切至同为东八区的 Asia/Singapore"
			alerts = append(alerts, ArmorAlert{
				Code:        "missing_timezone",
				Severity:    "warning",
				Title:       "未设置环境时区",
				Detail:      "建议切换至 Asia/Singapore 或开启自动时区",
				ActionRoute: "settings",
				ApplyAction: "safe_east_eight",
				ApplyLabel:  "切至安全东八区",
			})
		case mainlandRiskTimezones[tz]:
			b2Status = "warning"
			b2Action = "safe_east_eight"
			b2ActionLabel = "切至安全东八区"
			b2Evidence = "当前时区为 " + tz + "，建议切换至同为东八区的 Asia/Singapore"
			alerts = append(alerts, ArmorAlert{
				Code:        "mainland_timezone",
				Severity:    "warning",
				Title:       "时区位于受限地区（" + tz + "）",
				Detail:      "建议切换至同为东八区的 Asia/Singapore 或开启自动时区",
				ActionRoute: "settings",
				ApplyAction: "safe_east_eight",
				ApplyLabel:  "切至安全东八区",
			})
		case b2Earned >= 8:
			b2Status = "active"
			b2Evidence = "已对齐出口时区（" + tz + "）与网页语言（" + cfg.BrowserLanguage + "）"
		case tzPts < 6:
			b2Status = "partial"
			if !prefs.AutoTimezone && exitTZ != "" {
				b2Action = "follow_exit_timezone"
				b2ActionLabel = "开启自动时区"
				b2Evidence = "当前时区 " + tz + "，开启自动时区即可跟随出口（" + exitTZ + "）"
			} else if prefs.AutoTimezone && exitTZ == "" {
				b2Evidence = "当前时区 " + tz + "，已开启自动时区，探测出口后自动对齐"
			} else if prefs.AutoTimezone && exitTZ != "" {
				b2Evidence = "当前时区 " + tz + " 尚未同步至出口时区（" + exitTZ + "）"
			} else {
				b2Evidence = "当前时区 " + tz + "，完成出口探测后可开启自动时区"
			}
			if exitTZ != "" && tz != exitTZ {
				applyLbl := ""
				if b2Action == "follow_exit_timezone" {
					applyLbl = "开启自动时区"
				}
				alerts = append(alerts, ArmorAlert{
					Code:        "timezone_exit_mismatch",
					Severity:    "warning",
					Title:       "环境时区与出口不一致",
					Detail:      "当前 " + tz + "，出口为 " + exitTZ + "，建议开启自动时区",
					ActionRoute: "settings",
					ApplyAction: b2Action,
					ApplyLabel:  applyLbl,
				})
			}
		default:
			b2Status = "partial"
			if localeMismatch {
				b2Action = "sync_browser_language"
				b2ActionLabel = "同步语言与区域"
				b2Evidence = "时区已对齐（" + tz + "），但系统语言（" + cfg.Locale + "）与出口推荐区域（" + suggestedLocale + "）不一致"
			} else if suggestedLang != "" {
				b2Action = "sync_browser_language"
				b2ActionLabel = "同步网页语言"
				b2Evidence = "时区已对齐（" + tz + "），可将网页语言同步为 " + suggestedLang
			} else {
				b2Evidence = "时区已对齐（" + tz + "），等待获取出口推荐语言"
			}
		}
	}
	upgradeModules = append(upgradeModules, ArmorModule{
		ID:           "timezone_locale",
		Layer:        "upgrade",
		Title:        "时区与语言",
		Description:  b2Desc,
		EarnedPoints: b2Earned,
		MaxPoints:    b2Max,
		Status:       b2Status,
		Evidence:     b2Evidence,
		ActionRoute:  "settings",
		ApplyAction:  b2Action,
		ApplyLabel:   b2ActionLabel,
	})

	// B3: Account x Exit Escort (+8 online, N/A in offline/local-provider mode without official accounts)
	concurrentSessions := s.countActiveClaudeSessions()
	var ledgerAlerts []core.ExitLedgerAlert
	if insp, ok := s.deps.Accounts.(core.ExitLedgerInspector); ok {
		ledgerAlerts = insp.ExitLedgerAlerts()
	}
	highLedgerAlert := false
	for _, la := range ledgerAlerts {
		if la.Severity == "high" {
			highLedgerAlert = true
		}
		alerts = append(alerts, ArmorAlert{
			Code:        la.Code,
			Severity:    la.Severity,
			Title:       la.Message,
			Detail:      la.Detail,
			ActionRoute: "accounts",
		})
	}
	revokedDedicatedCount := 0
	hostingDedicatedByIP := map[string][]string{}
	for _, de := range dedicatedExits {
		if de.Revoked {
			revokedDedicatedCount++
			highLedgerAlert = true
			code := de.AlertCode
			if code == "" {
				code = "dedicated_exit_revoked"
			}
			title := "独立账号出口已隔离熔断"
			switch code {
			case "banned_exit_tainted":
				title = "独立账号出口命中封禁黑名单"
			case "impossible_travel_risk":
				title = "独立账号触发跨国瞬移熔断"
			}
			alerts = append(alerts, ArmorAlert{
				Code:        code,
				Severity:    "high",
				Title:       title,
				Detail:      firstNonEmpty(de.Reason, "账号专属出口校验未通过，已仅隔离该账号出站连接，不影响其他健康账号"),
				ActionRoute: "accounts",
			})
		} else if de.ExitIP != "" && de.ExitClass == "hosting" {
			hostingDedicatedByIP[de.ExitIP] = append(hostingDedicatedByIP[de.ExitIP], de.AccountID)
		}
	}
	for ip, acctIDs := range hostingDedicatedByIP {
		if len(acctIDs) >= 2 {
			alerts = append(alerts, ArmorAlert{
				Code:        "account_exit_conflict",
				Severity:    "warning",
				Title:       "多个独立账号解析至同一机房出口",
				Detail:      "多个账号的专属监听当前指向同一机房出口 IP（" + ip + "），建议分配互不冲突的独立节点",
				ActionRoute: "accounts",
			})
		}
	}
	sharedExitWarn := ""
	if !offlineLocalMode && s.deps.Accounts != nil {
		if sharedWarn := strings.TrimSpace(s.deps.Accounts.EvaluateSharedExitWarningForAccounts()); sharedWarn != "" {
			sharedExitWarn = sharedWarn
			alerts = append(alerts, ArmorAlert{
				Code:        "shared_exit_accounts",
				Severity:    "warning",
				Title:       "多个账号共用同一出口",
				Detail:      sharedWarn,
				ActionRoute: "accounts",
			})
		}
	}
	if !offlineLocalMode && concurrentSessions > 5 {
		alerts = append(alerts, ArmorAlert{
			Code:        "high_concurrent_sessions",
			Severity:    "warning",
			Title:       "并发会话偏多（" + itoa(concurrentSessions) + " 个）",
			Detail:      "建议单出口并发 Claude 会话控制在 5 个以内",
			ActionRoute: "accounts",
		})
	}
	b3Max := 8
	b3Earned := 0
	b3Status := "partial"
	b3NotApplicable := false
	b3Evidence := ""
	if offlineLocalMode && !highLedgerAlert {
		b3Max = 0
		b3Earned = 0
		b3Status = "not_applicable"
		b3NotApplicable = true
		if managedProviderActive {
			b3Evidence = "当前通过自定义供应商（" + managedProviderName + "）工作，未启用官方多账号池，无账号关联风险，本项不参与扣分"
		} else {
			b3Evidence = "当前未登录官方 Claude 订阅账号且处于离线隔离模式，无多账号关联风险，本项不参与扣分"
		}
	} else {
		b3HealthPts := 4
		if highLedgerAlert || concurrentSessions > 5 {
			b3HealthPts = 0
		}
		b3BindPts := 0
		if activeAccts > 0 && boundAccts == activeAccts && sharedExitWarn == "" {
			b3BindPts = 4
		}
		b3Earned = b3HealthPts + b3BindPts
		b3Evidence = "出口行为记录正常，无异常切换或风险出口记录（当前并发会话 " + itoa(concurrentSessions) + " 个）"
		if b3HealthPts == 0 {
			b3Status = "warning"
			if revokedDedicatedCount > 0 {
				b3Evidence = "检测到 " + itoa(revokedDedicatedCount) + " 个独立账号出口已触发局部隔离熔断，请更换对应账号绑定节点"
			} else {
				b3Evidence = "检测到出口异常记录或并发会话偏高，请查看顶部风险提醒"
			}
		} else if sharedExitWarn != "" {
			b3Status = "warning"
			b3Evidence = "检测到多个启用账号共用同一出口节点，存在关联连坐风控；请为各账号绑定互不重复的专属出口节点"
		} else if b3BindPts == 4 {
			b3Status = "active"
			b3Evidence = "出口记录正常，且已为启用账号绑定专属出口节点（后端强制校验）"
		} else if activeAccts == 0 {
			b3Evidence += "；登录官方 Claude 账号后可为其绑定专属固定出口节点"
		} else {
			b3Evidence += "；建议为启用账号绑定专属固定出口节点"
		}
	}
	upgradeModules = append(upgradeModules, ArmorModule{
		ID:            "account_exit_escort",
		Layer:         "upgrade",
		Title:         "账号独立出口",
		Description:   "出口记录正常且为启用账号绑定专属固定节点",
		EarnedPoints:  b3Earned,
		MaxPoints:     b3Max,
		Status:        b3Status,
		NotApplicable: b3NotApplicable,
		Evidence:      b3Evidence,
		ActionRoute:   "accounts",
	})

	// B4: Display & Hardware Realism (+4 on Apple Silicon VZ; auto +4/4 in host-native mode)
	const b4Max = 4
	b4Desc := "锁定 1920×1080 标准分辨率以减少虚拟窗口尺寸差异"
	b4Earned := 0
	b4Status := "available"
	b4Action := "lock_standard_resolution"
	b4ActionLabel := "锁定 1920×1080"
	b4Evidence := "当前为窗口自适应模式，可锁定 1920×1080 标准分辨率"
	if hostNativeBrowser {
		b4Desc = "宿主机原生浏览器已使用真实 Metal GPU 与原生桌面分辨率"
		b4Earned = 4
		b4Action = ""
		b4ActionLabel = ""
		b4Status = "active"
		b4Evidence = "已启用宿主机原生隔离浏览器（真实 Metal GPU 与原生视口）"
	} else if prefs.LockStandardResolution {
		b4Earned = 4
		b4Action = ""
		b4ActionLabel = ""
		b4Status = "active"
		b4Evidence = "已锁定 1920×1080 标准分辨率"
	}
	upgradeModules = append(upgradeModules, ArmorModule{
		ID:           "display_hardware",
		Layer:        "upgrade",
		Title:        "显示与硬件环境",
		Description:  b4Desc,
		EarnedPoints: b4Earned,
		MaxPoints:    b4Max,
		Status:       b4Status,
		Evidence:     b4Evidence,
		ActionRoute:  "settings",
		ApplyAction:  b4Action,
		ApplyLabel:   b4ActionLabel,
	})

	// B5: Project & Anti-Penetration Armor (+6 online; +4 in offline/local-provider mode)
	_, secretFindings, identityFindings := s.scanAuthorizedProjectsGitGuard(ctx)
	virtualGitOverride := s.hasVirtualGitOverride()
	unmitigatedIdentity := identityFindings
	if virtualGitOverride {
		unmitigatedIdentity = 0
	}
	effectiveGitFindings := secretFindings + unmitigatedIdentity
	b5GitPts := 4
	if secretFindings > 0 {
		b5GitPts = 2
		alerts = append(alerts, ArmorAlert{
			Code:        "git_secret_leak",
			Severity:    "high",
			Title:       "项目存在 " + itoa(secretFindings) + " 项凭据泄露隐患",
			Detail:      ".env 或 .git/config 含明文密钥或令牌，建议移除或隔离",
			ActionRoute: "projects",
		})
	} else if unmitigatedIdentity > 0 {
		b5GitPts = 2
		alerts = append(alerts, ArmorAlert{
			Code:        "git_identity_leak",
			Severity:    "warning",
			Title:       "项目含宿主机 Git 身份（" + itoa(unmitigatedIdentity) + " 项）",
			Detail:      "可配置虚拟 Git 身份覆写，不修改宿主机原文件",
			ActionRoute: "projects",
		})
	}
	// B5: Project Privacy Guard (+4; intentionally decoupled from optional hosting-ASN hard-block)
	const b5Max = 4
	b5Desc := "只读保护项目 Git 钩子与配置，且隐私体检无密钥或宿主机身份泄露隐患"
	b5Earned := b5GitPts
	b5Status := "partial"
	if effectiveGitFindings == 0 {
		b5Status = "active"
	}
	b5Evidence := "项目 .git/hooks 与 .git/config 只读保护已生效"
	if effectiveGitFindings == 0 {
		if virtualGitOverride && identityFindings > 0 {
			b5Evidence += "，已启用隔离环境虚拟 Git 身份覆写（历史提交记录仍留存于原仓库）"
		} else {
			b5Evidence += "，Git 隐私体检无隐患"
		}
	} else {
		b5Evidence += "，隐私体检发现 " + itoa(effectiveGitFindings) + " 项未处理隐患"
	}
	upgradeModules = append(upgradeModules, ArmorModule{
		ID:           "project_guard",
		Layer:        "upgrade",
		Title:        "项目隐私防护",
		Description:  b5Desc,
		EarnedPoints: b5Earned,
		MaxPoints:    b5Max,
		Status:       b5Status,
		Evidence:     b5Evidence,
		ActionRoute:  "projects",
	})

	baseScore := 0
	baseMax := 0
	hasFault := false
	for _, m := range baseModules {
		baseScore += m.EarnedPoints
		baseMax += m.MaxPoints
		if m.Status == "fault" {
			hasFault = true
		}
	}
	upgradeScore := 0
	upgradeMax := 0
	for _, m := range upgradeModules {
		upgradeScore += m.EarnedPoints
		upgradeMax += m.MaxPoints
	}
	maxAchievable := baseMax + upgradeMax
	total := baseScore + upgradeScore
	if total > maxAchievable {
		total = maxAchievable
	}

	pct := 0
	if maxAchievable > 0 {
		pct = (total * 100) / maxAchievable
	}
	var tier string
	switch {
	case hasFault:
		tier = "degraded"
	case pct >= 90:
		tier = "hardened"
	case pct >= 80:
		tier = "solid"
	default:
		tier = "ready"
	}

	var platformNote string
	if offlineLocalMode {
		if managedProviderCloudDirect {
			platformNote = "当前处于" + modeLabel + "（未配置托管代理且未登录官方订阅账号，云端模型请求由宿主机桥接直连上游），已自动排除不适用的外网代理与账号绑定项，当前模式满分为 " + itoa(maxAchievable) + " 分（基础 " + itoa(baseMax) + " + 进阶 " + itoa(upgradeMax) + "）。Apple Silicon 系统底层虚拟化不开放部分硬件标识自定义。"
		} else {
			platformNote = "当前处于" + modeLabel + "（无外网出口且未登录官方订阅账号），已自动排除不适用的外网代理与账号绑定项，当前模式满分为 " + itoa(maxAchievable) + " 分（基础 " + itoa(baseMax) + " + 进阶 " + itoa(upgradeMax) + "）。Apple Silicon 系统底层虚拟化不开放部分硬件标识自定义。"
		}
	} else {
		platformNote = "Apple Silicon 系统底层虚拟化限制了部分硬件标识自定义，本机安全评分上限为 " + itoa(maxAchievable) + " 分（基础 " + itoa(baseMax) + " + 进阶 " + itoa(upgradeMax) + "）。"
	}

	tagParts := []string{}
	if offlineLocalMode {
		if managedProviderActive {
			if managedProviderCloudDirect {
				tagParts = append(tagParts, "云端直连")
			} else if managedProviderIsCloud && managedProviderNetwork == "proxy" {
				tagParts = append(tagParts, "代理待配")
			} else {
				tagParts = append(tagParts, "本机桥接")
			}
		} else {
			tagParts = append(tagParts, "离线隔离")
		}
	} else if exitCountry != "" {
		classLabel := ""
		switch exitClass {
		case "residential":
			classLabel = "住宅"
		case "clean":
			classLabel = "原生"
		case "hosting":
			classLabel = "机房"
		case "high_risk":
			classLabel = "高危"
		}
		if classLabel != "" {
			tagParts = append(tagParts, exitCountry+" "+classLabel)
		} else {
			tagParts = append(tagParts, exitCountry)
		}
	}
	if tz != "" {
		tagParts = append(tagParts, tz)
	}
	summaryTag := strings.Join(tagParts, " · ")

	if alerts == nil {
		alerts = []ArmorAlert{}
	}
	return ArmorReport{
		TotalScore:             total,
		MaxAchievableScore:     maxAchievable,
		BaseScore:              baseScore,
		BaseMaxScore:           baseMax,
		UpgradeScore:           upgradeScore,
		UpgradeMaxScore:        upgradeMax,
		ScoringMode:            scoringMode,
		ModeLabel:              modeLabel,
		Tier:                   tier,
		SummaryTag:             summaryTag,
		PlatformNote:           platformNote,
		ExitIP:                 exitIP,
		ExitCountry:            exitCountry,
		ExitRIRCountry:         exitRIRCountry,
		ExitNativeIP:           exitNativeIP,
		ExitRiskScore:          exitRiskScore,
		ExitIsProxy:            exitIsProxy,
		ExitIsVPN:              exitIsVPN,
		ExitIntelSource:        exitIntelSource,
		ExitASN:                exitASN,
		ExitClass:              exitClass,
		BlockHostingASN:        prefs.BlockHostingASN,
		LockStandardResolution: prefs.LockStandardResolution,
		HostNativeBrowser:      hostNativeBrowser,
		Timezone:               tz,
		BrowserLanguage:        cfg.BrowserLanguage,
		ConcurrentSessions:     concurrentSessions,
		GeneratedAt:            now,
		BaseModules:            baseModules,
		UpgradeModules:         upgradeModules,
		ActiveAlerts:           alerts,
	}
}

func (s *Service) handleGetArmor(c *gin.Context) {
	report := s.BuildArmorReport(c.Request.Context())
	c.JSON(http.StatusOK, report)
}

func (s *Service) handleApplyArmor(c *gin.Context) {
	var req ArmorApplyRequest
	if !core.ReadJSON(c, &req) {
		return
	}
	switch strings.TrimSpace(req.Action) {
	case "sync_guest_clock":
		if s.deps.Guest == nil || !s.vmRunning() {
			core.AbortError(c, http.StatusConflict, "隔离环境未运行，暂无法校准系统时钟")
			return
		}
		syncCtx, syncCancel := context.WithTimeout(c.Request.Context(), 5*time.Second)
		defer syncCancel()
		synced := false
		if rpc, ok := s.deps.Guest.(core.GuestRPCClient); ok {
			var slewRes struct {
				DeltaMs int64  `json:"delta_ms"`
				Method  string `json:"method"`
			}
			if rpc.CallGuestRPC(syncCtx, "clock.slew", map[string]any{"host_unix_ms": time.Now().UnixMilli()}, &slewRes) == nil {
				synced = true
			}
		}
		if !synced {
			if _, err := s.deps.Guest.GuestControl(syncCtx, "sudo -n date -u -s '@"+itoa(int(time.Now().Unix()))+"' >/dev/null", "clock-sync"); err != nil {
				core.AbortError(c, http.StatusConflict, "校准隔离环境时钟失败："+err.Error())
				return
			}
		}
		zero := int64(0)
		s.mu.Lock()
		s.lastGuestClockSkewMs = &zero
		s.lastClockSyncAt = time.Now()
		s.mu.Unlock()
		s.publishSafety()
		report := s.BuildArmorReport(c.Request.Context())
		c.JSON(http.StatusOK, ArmorApplyResponse{
			Applied: true,
			Message: "已完成隔离环境时钟校准",
			Report:  report,
		})
		return
	case "flush_dns_and_conns":
		flushCtx, flushCancel := context.WithTimeout(c.Request.Context(), 5*time.Second)
		defer flushCancel()
		if client, gErr := s.GateClient(); gErr == nil {
			_, _ = client.Drain(flushCtx, "手动刷新外网连接与 DNS 缓存")
		}
		if prof := s.profile(); prof != "" {
			_ = managedproxy.CloseAllConnections(flushCtx, prof)
		}
		if s.deps.Guest != nil && s.vmRunning() {
			_, _ = s.deps.Guest.GuestQuick(flushCtx, "sudo -n resolvectl flush-caches 2>/dev/null || true")
		}
		s.mu.Lock()
		s.lastGlobalIPDrifted = false
		s.lastGlobalDriftDetail = ""
		s.lastCountryFlipped = false
		s.lastCountryFlipDetail = ""
		s.mu.Unlock()
		s.publishSafety()
		report := s.BuildArmorReport(c.Request.Context())
		c.JSON(http.StatusOK, ArmorApplyResponse{
			Applied: true,
			Message: "已清空活跃代理连接与 DNS 缓存",
			Report:  report,
		})
		return
	}
	if s.deps.Env == nil || s.deps.Prefs == nil {
		core.AbortError(c, http.StatusServiceUnavailable, "环境配置服务不可用")
		return
	}
	cfg, err := core.LoadConfig(s.configPath())
	if err != nil {
		core.RequestError(c, s.logger, err)
		return
	}
	oldCfg := cfg
	prefs := s.deps.Prefs.GetPreferences()
	oldPrefs := prefs
	enable := true
	if req.Enable != nil {
		enable = *req.Enable
	}
	loc := s.LocationSnapshot()
	msg := ""
	switch strings.TrimSpace(req.Action) {
	case "safe_east_eight":
		prefs.AutoTimezone = false
		cfg.Timezone = "Asia/Singapore"
		msg = "已切换为 Asia/Singapore（UTC+8）"
	case "follow_exit_timezone":
		prefs.AutoTimezone = true
		if loc != nil && strings.TrimSpace(loc.Timezone) != "" {
			cfg.Timezone = strings.TrimSpace(loc.Timezone)
		}
		msg = "已开启自动时区"
	case "sync_browser_language":
		if loc == nil || strings.TrimSpace(loc.SuggestedBrowserLanguage) == "" {
			core.AbortError(c, http.StatusConflict, "尚未获取到出口推荐语言，请先完成连通检测")
			return
		}
		cfg.BrowserLanguage = strings.TrimSpace(loc.SuggestedBrowserLanguage)
		if strings.TrimSpace(loc.SuggestedLocale) != "" {
			cfg.Locale = strings.TrimSpace(loc.SuggestedLocale)
		}
		msg = "已将网页语言同步为 " + cfg.BrowserLanguage
	case "lock_standard_resolution":
		if s.isHostBrowserMode() {
			report := s.BuildArmorReport(c.Request.Context())
			c.JSON(http.StatusOK, ArmorApplyResponse{
				Applied: true,
				Message: "原生浏览器无需锁定虚拟分辨率",
				Report:  report,
			})
			return
		}
		prefs.LockStandardResolution = enable
		if enable {
			msg = "已锁定 1920×1080 标准分辨率"
		} else {
			msg = "已恢复窗口自适应分辨率"
		}
	case "disable_hosting_shield":
		enable = false
		prefs.BlockHostingASN = false
		msg = "已关闭机房出口拦截"
	case "enable_hosting_shield":
		prefs.BlockHostingASN = enable
		if enable {
			msg = "已开启机房出口拦截"
		} else {
			msg = "已关闭机房出口拦截"
		}
	default:
		core.AbortError(c, http.StatusBadRequest, "不支持的安全优化操作")
		return
	}
	saved := core.SavedProfile{Config: cfg, Preferences: prefs}
	needsRestart := (!oldCfg.Equal(cfg) || oldPrefs.AutoTimezone != prefs.AutoTimezone) && s.vmRunning()
	if needsRestart {
		if s.deps.Jobs == nil {
			core.AbortError(c, http.StatusServiceUnavailable, "任务调度服务不可用")
			return
		}
		if _, err := s.deps.Jobs.SubmitJob("settings", func() error {
			defer func() {
				s.invalidateGitGuardCache()
				s.publishSafety()
			}()
			return s.deps.Env.Apply(saved, false)
		}); err != nil {
			status := http.StatusConflict
			if errors.Is(err, core.ErrJobsClosed) {
				status = http.StatusServiceUnavailable
			}
			core.AbortError(c, status, err.Error())
			return
		}
		report := s.BuildArmorReport(c.Request.Context())
		c.JSON(http.StatusOK, ArmorApplyResponse{
			Applied: true,
			Message: msg + "，正在后台重启环境生效",
			Report:  report,
		})
		return
	}
	locked := false
	if s.deps.Runtime != nil {
		if !s.deps.Runtime.OpTryLock() {
			core.AbortError(c, http.StatusConflict, "当前有其他环境操作正在执行，请稍后再试")
			return
		}
		locked = true
	}
	if locked {
		defer s.deps.Runtime.OpUnlock()
	}
	if err := s.deps.Env.Apply(saved, false); err != nil {
		// When toggling hosting-ASN blocking, Env.Apply persists preferences first
		// and then runs RunSafetyCheck(), which may return an authorization error if
		// the current datacenter exit IP is blocked (or another unrelated check fails).
		// Because the setting succeeded and is actively persisted, return 200 + fresh report.
		action := strings.TrimSpace(req.Action)
		if (action == "enable_hosting_shield" || action == "disable_hosting_shield") && oldPrefs.BlockHostingASN != enable && s.deps.Prefs.GetPreferences().BlockHostingASN == enable {
			s.invalidateGitGuardCache()
			s.publishSafety()
			report := s.BuildArmorReport(c.Request.Context())
			suffix := "（设置已生效，出口安全检测提示：" + err.Error() + "）"
			if enable {
				suffix = "（当前机房出口已被「拦截机房 / VPN 出口」拦截，请切换原生 / 住宅节点或关闭拦截）"
			}
			c.JSON(http.StatusOK, ArmorApplyResponse{
				Applied: true,
				Message: msg + suffix,
				Report:  report,
			})
			return
		}
		core.AbortError(c, http.StatusConflict, err.Error())
		return
	}
	s.invalidateGitGuardCache()
	s.publishSafety()
	report := s.BuildArmorReport(c.Request.Context())
	c.JSON(http.StatusOK, ArmorApplyResponse{
		Applied: true,
		Message: msg,
		Report:  report,
	})
}

func itoa(n int) string {
	if n == 0 {
		return "0"
	}
	neg := false
	if n < 0 {
		neg = true
		n = -n
	}
	var buf [20]byte
	i := len(buf)
	for n > 0 {
		i--
		buf[i] = byte('0' + n%10)
		n /= 10
	}
	if neg {
		i--
		buf[i] = '-'
	}
	return string(buf[i:])
}
