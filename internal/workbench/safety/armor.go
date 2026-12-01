package safety

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"os"
	"path/filepath"
	"runtime"
	"sort"
	"strings"
	"time"

	"github.com/gin-gonic/gin"

	"github.com/sylvinus/agent-vm/internal/cage"
	"github.com/sylvinus/agent-vm/internal/exitpolicy"
	"github.com/sylvinus/agent-vm/internal/gitguard"
	"github.com/sylvinus/agent-vm/internal/workbench/core"
)

const (
	gitGuardScanCacheTTL    = 3 * time.Minute
	hardwareRealismCacheTTL = 3 * time.Minute
)

type hardwareRealismCacheEntry struct {
	checkedAt time.Time
	verified  bool
	leaked    bool
}

func hasQEMUDMILeak(leaks []string) bool {
	for _, item := range leaks {
		if strings.EqualFold(strings.TrimSpace(item), "dmi:QEMU") {
			return true
		}
	}
	return false
}

// checkNonVZHardwareRealism verifies real guest device.system evidence on non-VZ
// platforms before awarding hardware realism points. Returns (verified, leaked):
// verified is true only when device.system succeeded and reported no dmi:QEMU leak.
func (s *Service) checkNonVZHardwareRealism(ctx context.Context, vmRunning bool) (verified bool, leaked bool) {
	if !vmRunning || s.deps.Guest == nil {
		return false, false
	}
	s.mu.Lock()
	entry := s.nonVZHardwareCache
	s.mu.Unlock()
	if !entry.checkedAt.IsZero() && time.Since(entry.checkedAt) < hardwareRealismCacheTTL {
		return entry.verified, entry.leaked
	}
	probeCtx, cancel := context.WithTimeout(ctx, 2*time.Second)
	defer cancel()
	var machine DeviceSystemObservation
	observed := false
	if rpc, ok := s.deps.Guest.(core.GuestRPCClient); ok {
		if err := rpc.CallGuestRPC(probeCtx, "device.system", nil, &machine); err == nil {
			observed = true
		}
	}
	if !observed {
		if data, err := s.deps.Guest.Guest(probeCtx, deviceSystemProbe); err == nil && json.Unmarshal(data, &machine) == nil {
			observed = true
		}
	}
	if !observed {
		return false, false
	}
	leaked = hasQEMUDMILeak(machine.SandboxLeaks)
	verified = !leaked
	s.mu.Lock()
	s.nonVZHardwareCache = hardwareRealismCacheEntry{
		checkedAt: time.Now(),
		verified:  verified,
		leaked:    leaked,
	}
	s.mu.Unlock()
	return verified, leaked
}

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
	TotalScore         int           `json:"total_score"`
	MaxAchievableScore int           `json:"max_achievable_score"`
	BaseScore          int           `json:"base_score"`
	BaseMaxScore       int           `json:"base_max_score"`
	UpgradeScore       int           `json:"upgrade_score"`
	UpgradeMaxScore    int           `json:"upgrade_max_score"`
	ScoringMode        string        `json:"scoring_mode,omitempty"` // "online" | "offline" | "local_provider"
	ModeLabel          string        `json:"mode_label,omitempty"`
	Tier               string        `json:"tier"` // "hardened" | "solid" | "ready" | "degraded"
	SummaryTag         string        `json:"summary_tag"`
	PlatformNote       string        `json:"platform_note,omitempty"`
	ExitIP             string        `json:"exit_ip,omitempty"`
	ExitCountry        string        `json:"exit_country,omitempty"`
	ExitASN            string        `json:"exit_asn,omitempty"`
	ExitClass          string        `json:"exit_class,omitempty"` // "residential" | "clean" | "hosting" | "unknown"
	Timezone           string        `json:"timezone,omitempty"`
	BrowserLanguage    string        `json:"browser_language,omitempty"`
	ConcurrentSessions int           `json:"concurrent_sessions"`
	GeneratedAt        time.Time     `json:"generated_at"`
	BaseModules        []ArmorModule `json:"base_modules"`
	UpgradeModules     []ArmorModule `json:"upgrade_modules"`
	ActiveAlerts       []ArmorAlert  `json:"active_alerts"`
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
	safeEastEightTimezones = map[string]bool{
		"Asia/Singapore":    true,
		"Asia/Taipei":       true,
		"Asia/Kuala_Lumpur": true,
		"Asia/Manila":       true,
		"Asia/Makassar":     true,
		"Asia/Brunei":       true,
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

func (s *Service) detectVZPlatform() bool {
	if dir := s.instanceDir(); dir != "" {
		if _, err := os.Stat(filepath.Join(dir, "vz.json")); err == nil {
			return true
		}
		if raw, err := os.ReadFile(filepath.Join(dir, "lima.yaml")); err == nil {
			text := string(raw)
			if strings.Contains(text, "vmType: qemu") {
				return false
			}
			if strings.Contains(text, "vmType: vz") {
				return true
			}
		}
	}
	return runtime.GOOS == "darwin" && runtime.GOARCH == "arm64"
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

func (s *Service) activeManagedProvider() (name, targetKind, networkMode string, active bool) {
	prof := s.profile()
	if prof == "" {
		return "", "", "", false
	}
	raw, err := os.ReadFile(filepath.Join(prof, "claude-providers.json"))
	if err != nil {
		return "", "", "", false
	}
	var rec struct {
		ActiveMode       string `json:"active_mode"`
		ActiveProviderID string `json:"active_provider_id"`
		Providers        []struct {
			ID          string `json:"id"`
			Name        string `json:"name"`
			TargetKind  string `json:"target_kind"`
			NetworkMode string `json:"network_mode"`
		} `json:"providers"`
	}
	if json.Unmarshal(raw, &rec) != nil {
		return "", "", "", false
	}
	if rec.ActiveMode != "provider" || strings.TrimSpace(rec.ActiveProviderID) == "" {
		return "", "", "", false
	}
	for _, p := range rec.Providers {
		if p.ID == rec.ActiveProviderID {
			n := strings.TrimSpace(p.Name)
			if n == "" {
				n = p.ID
			}
			return n, strings.TrimSpace(p.TargetKind), strings.TrimSpace(p.NetworkMode), true
		}
	}
	return "", "", "", false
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

// InvalidateArmorCaches clears both git-guard project scan and non-VZ hardware
// realism caches so subsequent armor evaluations reflect changes immediately.
func (s *Service) InvalidateArmorCaches() {
	s.mu.Lock()
	s.gitGuardCacheAt = time.Time{}
	s.gitGuardCacheKey = ""
	s.nonVZHardwareCache = hardwareRealismCacheEntry{}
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
	s.mu.Unlock()

	if exitIP == "" && loc != nil {
		exitIP = loc.IP
	}
	exitCountry := ""
	exitASN := ""
	exitTZ := ""
	suggestedLang := ""
	if loc != nil {
		exitCountry = strings.ToUpper(strings.TrimSpace(loc.CountryCode))
		exitASN = strings.TrimSpace(loc.ASN)
		exitTZ = strings.TrimSpace(loc.Timezone)
		suggestedLang = strings.TrimSpace(loc.SuggestedBrowserLanguage)
	}
	exitClass := classifyExitClass(exitASN)
	isVZ := s.detectVZPlatform()
	vmRunning := s.vmRunning()

	var alerts []ArmorAlert
	offlineNoProxy := s.profile() != "" && cfg.RequireManagedProxy(s.profile()) != nil && report == nil && exitIP == ""
	managedProviderName, managedProviderTarget, _, managedProviderActive := s.activeManagedProvider()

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
			if managedProviderTarget == "host_loopback" {
				modeLabel = "本机自定义供应商模式"
			} else {
				modeLabel = "自定义供应商离线模式"
			}
		} else {
			scoringMode = "offline"
			modeLabel = "离线隔离模式"
		}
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
		Title:        "账号独立环境隔离",
		Description:  "每个账号拥有独立浏览器资料目录与独立隔离目录，互不共享缓存与凭据",
		EarnedPoints: a3Earned,
		MaxPoints:    12,
		Status:       a3Status,
		Evidence:     a3Evidence,
		ActionRoute:  "accounts",
	})

	// A4: Host & Environment Sanitization (+12)
	a4Earned := 12
	a4Status := "active"
	a4Evidence := "主工作区已脱敏为 ~/Workspace，设备标识独立，未发现宿主痕迹或第三方中转"
	if managedProviderActive {
		a4Evidence = "主工作区已脱敏为 ~/Workspace，设备标识独立；当前通过宿主机单源安全桥接使用自定义供应商（" + managedProviderName + "），密钥不进入隔离环境"
	} else if customBase := s.checkGuestAnthropicBaseURL(ctx); customBase != "" {
		a4Earned = 4
		a4Status = "warning"
		a4Evidence = "检测到隔离环境内设置了非官方 API 地址，建议保持直连 Anthropic 官方服务"
		alerts = append(alerts, ArmorAlert{
			Code:        "custom_anthropic_base_url",
			Severity:    "high",
			Title:       "检测到非官方 API 入口地址",
			Detail:      "隔离环境内配置了自定义 ANTHROPIC_BASE_URL，混用第三方中转可能触发账号风控。",
			ActionRoute: "safety",
		})
	}
	baseModules = append(baseModules, ArmorModule{
		ID:           "host_sanitization",
		Layer:        "base",
		Title:        "宿主与环境脱敏",
		Description:  "隐藏宿主机真实路径、清除宿主痕迹，并校验官方 API 连接纯净度",
		EarnedPoints: a4Earned,
		MaxPoints:    12,
		Status:       a4Status,
		Evidence:     a4Evidence,
		ActionRoute:  "safety",
	})

	// A5: Browser Baseline Stealth (+8)
	a5Earned := 8
	a5Status := "active"
	a5Evidence := "独立 Linux 浏览器渲染环境、完整多语种字体与标准音频设备已就绪"
	if chk, ok := findReportCheck(report, "browser_settings"); ok {
		switch chk.State {
		case cage.CheckFailed:
			a5Earned = 2
			a5Status = "warning"
			a5Evidence = "浏览器环境一致性检测未通过：" + chk.Evidence
			alerts = append(alerts, ArmorAlert{
				Code:        "browser_settings_mismatch",
				Severity:    "warning",
				Title:       "浏览器时区或语言与系统设置不一致",
				Detail:      a5Evidence,
				ActionRoute: "settings",
			})
		case cage.CheckUnknown:
			a5Earned = 5
			a5Status = "partial"
			a5Evidence = "浏览器环境一致性尚未完成实测：" + chk.Evidence
		}
	} else if gate == nil && report == nil && !vmRunning {
		a5Earned = 6
		a5Status = "partial"
		a5Evidence = "隔离环境尚未启动，启动后将校验浏览器时区、语言与系统一致性"
	}
	baseModules = append(baseModules, ArmorModule{
		ID:           "browser_stealth",
		Layer:        "base",
		Title:        "浏览器原生环境一致性",
		Description:  "标准桌面窗口模式、关闭自动化特征标记、完整多语种字体与标准音频环境",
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
	b1Evidence := "尚未探测到有效出口 IP，启动并连接代理后自动评分"
	if offlineLocalMode {
		b1Max = 0
		b1Earned = 0
		b1Status = "not_applicable"
		b1NotApplicable = true
		if managedProviderActive {
			b1Evidence = "当前使用自定义供应商桥接且尚未配置代理节点，隔离环境无外网出口暴露，本项不参与扣分；如需登录官方订阅可前往「设置 → 网络与代理」配置节点"
		} else {
			b1Evidence = "尚未配置代理节点（当前离线隔离模式），隔离环境无外网出口暴露，本项不参与扣分；如需登录官方订阅可前往「设置 → 网络与代理」配置并应用节点"
		}
	} else {
		if offlineNoProxy {
			b1Evidence = "尚未配置代理节点（当前离线隔离模式）；前往「设置 → 网络与代理」配置并应用节点后自动评分"
		}
		exitRestricted := false
		if exitCountry != "" {
			if _, unsupported := exitpolicy.UnsupportedCountryReason(exitCountry); unsupported {
				exitRestricted = true
			}
		}
		if chk, ok := findReportCheck(report, "exit_consistency"); ok && chk.State == cage.CheckFailed {
			exitRestricted = true
		}
		if exitRestricted {
			b1Earned = 0
			b1Status = "warning"
			b1Evidence = "当前出口位于 Claude 暂不支持的地区（" + exitCountry + "），请切换至美 / 日 / 新 / 英等支持地区"
			alerts = append(alerts, ArmorAlert{
				Code:        "unsupported_exit_region",
				Severity:    "high",
				Title:       "当前出口地区不受 Claude 支持",
				Detail:      b1Evidence,
				ActionRoute: "proxy",
			})
		} else if exitIP != "" {
			b1Earned = 4 // Supported region + non-Tor + consistent
			switch exitClass {
			case "residential":
				b1Earned = 12
				b1Status = "active"
				b1Evidence = "支持地区（" + exitCountry + "），出口路径一致，住宅 / ISP 纯净出口（" + exitASN + "）"
			case "clean":
				b1Earned = 8
				b1Status = "partial"
				b1Evidence = "支持地区（" + exitCountry + "），非机房原生出口（" + exitASN + "）；切换住宅出口可再 +4 分"
			case "hosting":
				b1Earned = 4
				b1Status = "partial"
				b1Evidence = "支持地区（" + exitCountry + "）且出口一致，当前为机房 / 云主机段（" + exitASN + "）；更换原生或住宅出口可再 +4 至 8 分"
				alerts = append(alerts, ArmorAlert{
					Code:        "hosting_exit_ip",
					Severity:    "warning",
					Title:       "当前出口属于机房 / 数据中心段",
					Detail:      "机房出口仍可正常使用，但抗风控稳定性弱于原生或住宅出口；可在代理面板中筛选更优节点。",
					ActionRoute: "proxy",
				})
			default:
				b1Earned = 4
				b1Status = "partial"
				b1Evidence = "出口已连通（" + exitIP + "），在代理面板完成纯净度体检即可验证原生 / 住宅属性"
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
	})

	// B2: Timezone & Locale Alignment (+8 online; +4 in offline/local-provider mode)
	b2Max := 8
	b2Earned := 0
	b2Status := "available"
	b2Evidence := ""
	b2Action := ""
	b2ActionLabel := ""
	b2Desc := "避开受限地区时区切安全东八区（+4 分）或跟随出口时区（+6 分），浏览器语言同步地区（+2 分）"
	tz := strings.TrimSpace(cfg.Timezone)
	if offlineLocalMode {
		b2Max = 4
		b2Desc = "离线或本机桥接模式下只需避开受限地区时区即可满分（+4 分）；配置外网代理后可自动对齐出口时区与语言"
		switch {
		case tz == "":
			b2Earned = 0
			b2Status = "warning"
			b2Action = "safe_east_eight"
			b2ActionLabel = "一键切安全东八区（+4 分）"
			b2Evidence = "尚未设置隔离环境时区，一键切换为同样 UTC+8 的 Asia/Singapore 可立即获得 +4 分"
			alerts = append(alerts, ArmorAlert{
				Code:        "missing_timezone",
				Severity:    "warning",
				Title:       "尚未设置隔离环境时区",
				Detail:      "建议设置明确的 IANA 时区，可一键切换至同为东八区的 Asia/Singapore（+4 分）。",
				ActionRoute: "settings",
				ApplyAction: "safe_east_eight",
				ApplyLabel:  "切换至安全东八区",
			})
		case mainlandRiskTimezones[tz]:
			b2Earned = 0
			b2Status = "warning"
			b2Action = "safe_east_eight"
			b2ActionLabel = "一键切安全东八区（+4 分）"
			b2Evidence = "当前环境时区为 " + tz + "，切换为同样 UTC+8 的 Asia/Singapore 可零体感差异获得 +4 分"
			alerts = append(alerts, ArmorAlert{
				Code:        "mainland_timezone",
				Severity:    "warning",
				Title:       "检测到中国大陆时区（" + tz + "）",
				Detail:      "浏览器时区特征会随页面脚本暴露；可一键切换至同为东八区的 Asia/Singapore（+4 分）。",
				ActionRoute: "settings",
				ApplyAction: "safe_east_eight",
				ApplyLabel:  "切换至安全东八区",
			})
		default:
			b2Earned = 4
			b2Status = "active"
			if prefs.AutoTimezone {
				b2Evidence = "当前时区 " + tz + " 已避开受限地区（+4 分）；已开启自动时区，配置代理后将自动跟随出口时区与语言"
			} else {
				b2Evidence = "当前时区 " + tz + " 已避开受限地区（+4 分）；当前无外网出口，无需对齐出口地区语言"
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
		if suggestedLang != "" && primaryLangCode(cfg.BrowserLanguage) == primaryLangCode(suggestedLang) {
			langPts = 2
		}
		b2Earned = tzPts + langPts
		switch {
		case tz == "":
			b2Status = "warning"
			b2Action = "safe_east_eight"
			b2ActionLabel = "一键切安全东八区（+4 分）"
			b2Evidence = "尚未设置隔离环境时区，切换为同样 UTC+8 的 Asia/Singapore 可立即获得 +4 分"
			alerts = append(alerts, ArmorAlert{
				Code:        "missing_timezone",
				Severity:    "warning",
				Title:       "尚未设置隔离环境时区",
				Detail:      "建议设置明确的 IANA 时区，可一键切换至同为东八区的 Asia/Singapore（+4 分），或配置代理后跟随出口 IP 时区。",
				ActionRoute: "settings",
				ApplyAction: "safe_east_eight",
				ApplyLabel:  "切换至安全东八区",
			})
		case mainlandRiskTimezones[tz]:
			b2Status = "warning"
			b2Action = "safe_east_eight"
			b2ActionLabel = "一键切安全东八区（+4 分）"
			b2Evidence = "当前环境时区为 " + tz + "，切换为同样 UTC+8 的 Asia/Singapore 可零体感差异获得 +4 分"
			alerts = append(alerts, ArmorAlert{
				Code:        "mainland_timezone",
				Severity:    "warning",
				Title:       "检测到中国大陆时区（" + tz + "）",
				Detail:      "浏览器时区特征会随页面脚本暴露；可一键切换至同为东八区的 Asia/Singapore（+4 分），或跟随出口 IP 时区（+6 分）。",
				ActionRoute: "settings",
				ApplyAction: "safe_east_eight",
				ApplyLabel:  "切换至安全东八区",
			})
		case b2Earned >= 8:
			b2Status = "active"
			b2Evidence = "已严格对齐出口时区（" + tz + "）与浏览器语言（" + cfg.BrowserLanguage + "）"
		case tzPts < 6:
			b2Status = "partial"
			if !prefs.AutoTimezone && exitTZ != "" {
				b2Action = "follow_exit_timezone"
				b2ActionLabel = "跟随出口时区（+2 分）"
				b2Evidence = "当前时区 " + tz + " 已避开受限地区（+" + itoa(tzPts) + " 分）；升级跟随出口时区（" + exitTZ + "）与语言最高可得 +8 分"
			} else if prefs.AutoTimezone && exitTZ == "" {
				b2Evidence = "当前时区 " + tz + " 已避开受限地区（+" + itoa(tzPts) + " 分）；已开启自动时区，完成代理出口探测后自动对齐"
			} else if prefs.AutoTimezone && exitTZ != "" {
				b2Evidence = "当前时区 " + tz + " 尚未同步至新出口时区（" + exitTZ + "）；请在「设置 → 语言与时区」重新应用或重启环境生效"
			} else {
				b2Evidence = "当前时区 " + tz + " 已避开受限地区（+" + itoa(tzPts) + " 分）；完成代理出口探测后可升级跟随出口时区与语言"
			}
		default:
			b2Status = "partial"
			if suggestedLang != "" {
				b2Action = "sync_browser_language"
				b2ActionLabel = "同步出口语言（+2 分）"
				b2Evidence = "时区已对齐出口（" + tz + "，+6 分）；同步浏览器语言至 " + suggestedLang + " 可再 +2 分"
			} else {
				b2Evidence = "时区已对齐出口（" + tz + "，+6 分）；暂未获取到出口地区推荐语言，完成连通检测后可同步"
			}
		}
	}
	upgradeModules = append(upgradeModules, ArmorModule{
		ID:           "timezone_locale",
		Layer:        "upgrade",
		Title:        "时区与地域一致",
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
	if !offlineLocalMode && concurrentSessions > 5 {
		alerts = append(alerts, ArmorAlert{
			Code:        "high_concurrent_sessions",
			Severity:    "warning",
			Title:       "单出口并发 Claude 会话过多（" + itoa(concurrentSessions) + " 个）",
			Detail:      "建议控制同一出口 IP 下并发 Claude 终端 / 扩展会话不超过 5 个，避免触发并发速率风控。",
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
		if activeAccts > 0 && boundAccts == activeAccts {
			b3BindPts = 4
		}
		b3Earned = b3HealthPts + b3BindPts
		b3Evidence = "出口行为记录正常，无异常切换或风险出口记录（当前并发会话 " + itoa(concurrentSessions) + " 个）"
		if b3HealthPts == 0 {
			b3Status = "warning"
			b3Evidence = "检测到出口异常记录或并发会话偏高，请查看顶部风险提醒"
		} else if b3BindPts == 4 {
			b3Status = "active"
			b3Evidence = "出口记录正常，且已为启用账号绑定专属出口节点（后端强制校验）"
		} else if activeAccts == 0 {
			b3Evidence += "；登录官方 Claude 账号后可为其绑定专属固定出口节点（+4 分）"
		} else {
			b3Evidence += "；为账号绑定专属固定出口节点可再 +4 分"
		}
	}
	upgradeModules = append(upgradeModules, ArmorModule{
		ID:            "account_exit_escort",
		Layer:         "upgrade",
		Title:         "账号与出口协同防护",
		Description:   "出口记录正常且并发不超过 5 个会话（+4 分），为账号绑定专属固定出口节点（+4 分）",
		EarnedPoints:  b3Earned,
		MaxPoints:     b3Max,
		Status:        b3Status,
		NotApplicable: b3NotApplicable,
		Evidence:      b3Evidence,
		ActionRoute:   "accounts",
	})

	// B4: Display & Hardware Realism (+4 on Apple Silicon VZ, +6 on QEMU/Linux/Windows)
	b4Max := 6
	b4Desc := "锁定标准 1920×1080 窗口分辨率（+4 分），启用标准桌面硬件标识（+2 分）"
	if isVZ {
		b4Max = 4
		b4Desc = "锁定标准 1920×1080 窗口分辨率（+4 分；Apple Silicon 底层虚拟化不开放硬件标识自定义）"
	}
	b4ResPts := 0
	if prefs.LockStandardResolution {
		b4ResPts = 4
	}
	b4HwPts := 0
	b4HwVerified := false
	b4HwLeaked := false
	if !isVZ {
		b4HwVerified, b4HwLeaked = s.checkNonVZHardwareRealism(ctx, vmRunning)
		if b4HwVerified {
			b4HwPts = 2
		}
	}
	b4Earned := b4ResPts + b4HwPts
	b4Status := "available"
	b4Action := "lock_standard_resolution"
	b4ActionLabel := "开启 1920×1080 锁定（+4 分）"
	b4Evidence := "当前为窗口自适应清晰模式；开启「锁定标准 1920×1080 分辨率」可立即 +4 分"
	if b4ResPts == 4 {
		b4Action = ""
		b4ActionLabel = ""
		if isVZ {
			b4Status = "active"
			b4Evidence = "已锁定标准 1920×1080 分辨率与标准窗口边框（+4 / 4 分）；Apple Silicon 底层虚拟化不计硬件标识分"
		} else if b4HwVerified {
			b4Status = "active"
			b4Evidence = "已锁定标准 1920×1080 分辨率，且实测标准桌面硬件标识已生效（+6 / 6 分）"
		} else if b4HwLeaked {
			b4Status = "warning"
			b4Evidence = "已锁定标准 1920×1080 分辨率（+4 分），但实测仍暴露默认虚拟化硬件标识，硬件标识项未计分"
		} else {
			b4Status = "partial"
			b4Evidence = "已锁定标准 1920×1080 分辨率（+4 分）；启动隔离环境并完成硬件标识核验后可再 +2 分"
		}
	} else if !isVZ {
		if b4HwVerified {
			b4Status = "partial"
			b4Evidence = "实测标准桌面硬件标识已生效（+2 分）；锁定 1920×1080 分辨率可再 +4 分"
		} else if b4HwLeaked {
			b4Status = "warning"
			b4Evidence = "实测仍暴露默认虚拟化硬件标识（硬件标识项未计分）；开启「锁定标准 1920×1080 分辨率」可先 +4 分"
		} else {
			b4Evidence = "开启「锁定标准 1920×1080 分辨率」可 +4 分；启动隔离环境并核验标准硬件标识后可再 +2 分"
		}
	}
	upgradeModules = append(upgradeModules, ArmorModule{
		ID:           "display_hardware",
		Layer:        "upgrade",
		Title:        "显示与硬件环境拟真",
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
			Title:       "已授权项目发现 " + itoa(secretFindings) + " 项密钥 / 凭据泄露隐患",
			Detail:      "项目 .env 或 .git/config 存在明文密钥、令牌或认证头，即使覆写虚拟 Git 身份仍可被隔离环境读取，建议移除或隔离。",
			ActionRoute: "projects",
		})
	} else if unmitigatedIdentity > 0 {
		b5GitPts = 2
		alerts = append(alerts, ArmorAlert{
			Code:        "git_identity_leak",
			Severity:    "warning",
			Title:       "已授权项目发现 " + itoa(unmitigatedIdentity) + " 项宿主机 Git 身份隐患",
			Detail:      "项目 .git/config 或提交历史含宿主机真实邮箱，可在项目设置中一键覆写隔离环境 Git 身份（不改宿主机原文件）。",
			ActionRoute: "projects",
		})
	}
	b5Max := 6
	b5ShieldPts := 0
	b5Action := "enable_hosting_shield"
	b5ActionLabel := "开启严选出口过滤（+2 分）"
	b5Desc := "只读保护项目 Git 钩子与配置且隐私体检无泄露隐患（+4 分），开启严选出口过滤（+2 分）"
	if offlineLocalMode {
		b5Max = 4
		b5Action = ""
		b5ActionLabel = ""
		b5Desc = "只读保护项目 Git 钩子与配置且隐私体检无泄露隐患（+4 分）；当前无外网出口，暂不计机房出口过滤分"
	} else if prefs.BlockHostingASN {
		b5ShieldPts = 2
		b5Action = ""
		b5ActionLabel = ""
	}
	b5Earned := b5GitPts + b5ShieldPts
	b5Status := "partial"
	b5Evidence := "项目 .git/hooks 与 .git/config 只读保护已生效"
	if effectiveGitFindings == 0 {
		if virtualGitOverride && identityFindings > 0 {
			b5Evidence += "，已启用隔离环境 Git 身份覆写（+4 分；历史提交记录仍留存于原仓库）"
		} else {
			b5Evidence += "，Git 隐私体检无隐患（+4 分）"
		}
	} else {
		b5Evidence += "，隐私体检发现 " + itoa(effectiveGitFindings) + " 项未处理隐患（+2 / 4 分）"
	}
	if offlineLocalMode {
		if effectiveGitFindings == 0 {
			b5Status = "active"
		}
		if prefs.BlockHostingASN {
			b5Evidence += "；已预启用严选出口过滤，配置代理后自动生效"
		}
	} else if b5ShieldPts == 2 {
		if effectiveGitFindings == 0 {
			b5Status = "active"
		}
		b5Evidence += "，严选出口过滤已开启（+2 分）"
	} else {
		b5Evidence += "；开启严选出口过滤可再 +2 分"
	}
	upgradeModules = append(upgradeModules, ArmorModule{
		ID:           "project_guard",
		Layer:        "upgrade",
		Title:        "项目隐私与出口防护",
		Description:  b5Desc,
		EarnedPoints: b5Earned,
		MaxPoints:    b5Max,
		Status:       b5Status,
		Evidence:     b5Evidence,
		ActionRoute:  "projects",
		ApplyAction:  b5Action,
		ApplyLabel:   b5ActionLabel,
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
	tier := "ready"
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

	platformNote := ""
	if offlineLocalMode {
		platformNote = "当前处于" + modeLabel + "（无外网出口且未登录官方订阅账号），已自动排除不适用的外网代理与账号绑定项，当前模式满分为 " + itoa(maxAchievable) + " 分（基础 " + itoa(baseMax) + " + 进阶 " + itoa(upgradeMax) + "）。"
		if isVZ {
			platformNote += "Apple Silicon 系统底层虚拟化不开放部分硬件标识自定义。"
		}
	} else if isVZ {
		platformNote = "Apple Silicon 系统底层虚拟化限制了部分硬件标识自定义，本机安全评分上限为 " + itoa(maxAchievable) + " 分（基础 " + itoa(baseMax) + " + 进阶 " + itoa(upgradeMax) + "）。"
	}

	tagParts := []string{}
	if offlineLocalMode {
		if managedProviderActive {
			tagParts = append(tagParts, "本机桥接")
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
		TotalScore:         total,
		MaxAchievableScore: maxAchievable,
		BaseScore:          baseScore,
		BaseMaxScore:       baseMax,
		UpgradeScore:       upgradeScore,
		UpgradeMaxScore:    upgradeMax,
		ScoringMode:        scoringMode,
		ModeLabel:          modeLabel,
		Tier:               tier,
		SummaryTag:         summaryTag,
		PlatformNote:       platformNote,
		ExitIP:             exitIP,
		ExitCountry:        exitCountry,
		ExitASN:            exitASN,
		ExitClass:          exitClass,
		Timezone:           tz,
		BrowserLanguage:    cfg.BrowserLanguage,
		ConcurrentSessions: concurrentSessions,
		GeneratedAt:        now,
		BaseModules:        baseModules,
		UpgradeModules:     upgradeModules,
		ActiveAlerts:       alerts,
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
		msg = "已切换为安全东八区（Asia/Singapore，与北京时间一致）"
	case "follow_exit_timezone":
		prefs.AutoTimezone = true
		if loc != nil && strings.TrimSpace(loc.Timezone) != "" {
			cfg.Timezone = strings.TrimSpace(loc.Timezone)
		}
		msg = "已开启跟随出口 IP 时区"
	case "sync_browser_language":
		if loc == nil || strings.TrimSpace(loc.SuggestedBrowserLanguage) == "" {
			core.AbortError(c, http.StatusConflict, "尚未探测到出口地区推荐语言，请先完成代理连通检测")
			return
		}
		cfg.BrowserLanguage = strings.TrimSpace(loc.SuggestedBrowserLanguage)
		if strings.TrimSpace(loc.SuggestedLocale) != "" {
			cfg.Locale = strings.TrimSpace(loc.SuggestedLocale)
		}
		msg = "已同步浏览器语言为 " + cfg.BrowserLanguage
	case "lock_standard_resolution":
		prefs.LockStandardResolution = enable
		if enable {
			msg = "已开启锁定标准 1920×1080 窗口分辨率"
		} else {
			msg = "已切回窗口自适应清晰分辨率"
		}
	case "enable_hosting_shield":
		prefs.BlockHostingASN = enable
		if enable {
			msg = "已开启严选出口过滤（主动拦截机房 / 数据中心出口）"
		} else {
			msg = "已关闭严选出口过滤"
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
			Message: msg + "（正在后台重启隔离环境以应用变更，完成后将自动刷新安全评分）",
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
		// When toggling enable_hosting_shield, Env.Apply persists preferences first
		// and then runs RunSafetyCheck(), which returns an authorization error if the
		// current datacenter exit IP is immediately blocked by the newly enabled shield.
		// Because the setting succeeded and is actively enforcing, return 200 + fresh report.
		if strings.TrimSpace(req.Action) == "enable_hosting_shield" && oldPrefs.BlockHostingASN != enable && s.deps.Prefs.GetPreferences().BlockHostingASN == enable {
			s.invalidateGitGuardCache()
			s.publishSafety()
			report := s.BuildArmorReport(c.Request.Context())
			suffix := "（设置已生效，出口安全检测提示：" + err.Error() + "）"
			if enable {
				suffix = "（当前机房出口已被严选出口过滤拦截，请切换住宅或原生节点）"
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
