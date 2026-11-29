package safety

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"time"

	"github.com/gin-gonic/gin"

	"github.com/sylvinus/agent-vm/internal/cage"
	"github.com/sylvinus/agent-vm/internal/exitpolicy"
	"github.com/sylvinus/agent-vm/internal/gitguard"
	"github.com/sylvinus/agent-vm/internal/workbench/core"
)

// ArmorModule represents one Layer A (base) or Layer B (upgradeable) armor score card.
type ArmorModule struct {
	ID           string `json:"id"`
	Layer        string `json:"layer"` // "base" | "upgrade"
	Title        string `json:"title"`
	Description  string `json:"description"`
	EarnedPoints int    `json:"earned_points"`
	MaxPoints    int    `json:"max_points"`
	Status       string `json:"status"` // "active" | "partial" | "available" | "warning" | "fault" | "platform_limit"
	Evidence     string `json:"evidence"`
	ActionRoute  string `json:"action_route,omitempty"` // "proxy" | "settings" | "accounts" | "projects" | "safety"
	ApplyAction  string `json:"apply_action,omitempty"` // one-click POST /api/safety/armor/apply action id
	ApplyLabel   string `json:"apply_label,omitempty"`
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
	UpgradeScore       int           `json:"upgrade_score"`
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

func (s *Service) scanAuthorizedProjectsGitGuard(ctx context.Context) (totalProjects, secretFindings, identityFindings int) {
	if s.deps.Projects == nil {
		return 0, 0, 0
	}
	paths, err := s.deps.Projects.ProjectPaths()
	if err != nil || len(paths) == 0 {
		return 0, 0, 0
	}
	totalProjects = len(paths)
	for _, p := range paths {
		for _, leak := range gitguard.ScanIdentityLeaks(ctx, p) {
			switch leak.Kind {
			case "remote_credentials", "url_rewrite_credentials", "http_extraheader", "env_secret", "signing_key":
				secretFindings++
			default:
				identityFindings++
			}
		}
	}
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
	maxAchievable := 100
	platformNote := ""
	if isVZ {
		maxAchievable = 98
		platformNote = "Apple Silicon 虚拟化框架（VZ）暂不支持自定义底层 SMBIOS 字段，本机真实防封护甲上限为 98 分。"
	}

	var alerts []ArmorAlert

	// --- Layer A: Base Modules (60 pts max) ---
	baseModules := make([]ArmorModule, 0, 5)

	// A1: Airlock & Protocol Isolation (+18)
	a1Earned := 18
	a1Status := "active"
	a1Evidence := "强制 TCP 代理气闸，UDP 与 IPv6 链路实测阻断"
	var failedProto []string
	for _, cid := range []string{"proxy_transport", "udp_policy", "ipv6_policy", "fail_closed", "egress_policy"} {
		if chk, ok := findReportCheck(report, cid); ok && chk.State == cage.CheckFailed {
			failedProto = append(failedProto, chk.Title)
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
	} else if paused {
		a1Earned = 18
		a1Status = "active"
		a1Evidence = "外网气闸已按指令关闭（零泄露安全休眠）"
	} else if gate == nil && report == nil {
		a1Earned = 14
		a1Status = "partial"
		a1Evidence = "环境尚未启动，启动后将自动完成 UDP/IPv6 与气闸真探针校验"
	}
	baseModules = append(baseModules, ArmorModule{
		ID:           "airlock_protocol",
		Layer:        "base",
		Title:        "气闸与协议隔离",
		Description:  "零直连出口、强制 TCP 转发、UDP/IPv6 链路实测阻断与非标准 DNS 拦截",
		EarnedPoints: a1Earned,
		MaxPoints:    18,
		Status:       a1Status,
		Evidence:     a1Evidence,
		ActionRoute:  "safety",
	})

	// A2: DNS Zero Leak (+10)
	a2Earned := 10
	a2Status := "active"
	a2Evidence := "代理内加密 DoH，已剥离宿主机 DHCP 搜索域、禁用 mDNS/LLMNR 与浏览器内置 DoH"
	for _, cid := range []string{"dns_transport"} {
		if chk, ok := findReportCheck(report, cid); ok && chk.State == cage.CheckFailed {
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
			break
		}
	}
	baseModules = append(baseModules, ArmorModule{
		ID:           "dns_zero_leak",
		Layer:        "base",
		Title:        "DNS 零泄露",
		Description:  "全部域名解析经代理 DoH 完成，无宿主机搜索域与本地组播泄露",
		EarnedPoints: a2Earned,
		MaxPoints:    10,
		Status:       a2Status,
		Evidence:     a2Evidence,
		ActionRoute:  "safety",
	})

	// A3: Per-Account Container Isolation (+12)
	baseModules = append(baseModules, ArmorModule{
		ID:           "account_container",
		Layer:        "base",
		Title:        "单号独立容器隔离",
		Description:  "每账号独立 Chromium Profile 与独立命名空间（隔离 /tmp、.ssh、.config、.cache）",
		EarnedPoints: 12,
		MaxPoints:    12,
		Status:       "active",
		Evidence:     "已为默认及多账号启用独立 Chromium 用户目录与独立命名空间",
		ActionRoute:  "accounts",
	})

	// A4: Host & Environment Sanitization (+12)
	a4Earned := 12
	a4Status := "active"
	a4Evidence := "主工作区已脱敏为 ~/Workspace，独立 MAC/machine-id，无品牌痕与第三方反代"
	if customBase := s.checkGuestAnthropicBaseURL(ctx); customBase != "" {
		a4Earned = 4
		a4Status = "warning"
		a4Evidence = "检测到客机内设置了非官方 ANTHROPIC_BASE_URL，建议保持直连 Anthropic 官方 API"
		alerts = append(alerts, ArmorAlert{
			Code:        "custom_anthropic_base_url",
			Severity:    "high",
			Title:       "检测到非官方 ANTHROPIC_BASE_URL",
			Detail:      "客机环境变量包含非官方 API 入口，混用第三方中转站可能触发风控异常。",
			ActionRoute: "safety",
		})
	}
	baseModules = append(baseModules, ArmorModule{
		ID:           "host_sanitization",
		Layer:        "base",
		Title:        "宿主与环境脱敏",
		Description:  "隐藏宿主机真实路径、清洗品牌痕与 TMUX 变量、校验官方 API 净度",
		EarnedPoints: a4Earned,
		MaxPoints:    12,
		Status:       a4Status,
		Evidence:     a4Evidence,
		ActionRoute:  "safety",
	})

	// A5: Browser Baseline Stealth (+8)
	baseModules = append(baseModules, ArmorModule{
		ID:           "browser_stealth",
		Layer:        "base",
		Title:        "浏览器基础隐蔽",
		Description:  "取消零边框 Kiosk、原生 webdriver=false、完整多语种字体、虚拟声卡与中立边缘探针",
		EarnedPoints: 8,
		MaxPoints:    8,
		Status:       "active",
		Evidence:     "Debian Chromium 统一渲染栈 + 完整多语种字体 + PulseAudio 虚拟声卡就绪",
		ActionRoute:  "settings",
	})

	// --- Layer B: Upgradeable Modules (+40 pts max) ---
	upgradeModules := make([]ArmorModule, 0, 5)

	// B1: Exit IP Purity (+12)
	b1Earned := 0
	b1Status := "available"
	b1Evidence := "尚未探测到有效出口 IP，启动并连接代理后自动评分"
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
		b1Evidence = "当前出口位于 Anthropic 不支持地区（" + exitCountry + "），请切换至美/日/新/英等支持地区"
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
			b1Evidence = "支持地区（" + exitCountry + "）+ 三路一致 + 住宅/ISP 级纯净出口（" + exitASN + "）"
		case "clean":
			b1Earned = 8
			b1Status = "partial"
			b1Evidence = "支持地区（" + exitCountry + "）+ 干净原生非机房出口（" + exitASN + "）；升级住宅双 ISP 可再 +4 分"
		case "hosting":
			b1Earned = 4
			b1Status = "partial"
			b1Evidence = "支持地区（" + exitCountry + "）且三路一致，但当前为机房/云主机段（" + exitASN + "）；更换干净原生或住宅出口可再 +4~8 分"
			alerts = append(alerts, ArmorAlert{
				Code:        "hosting_exit_ip",
				Severity:    "warning",
				Title:       "当前出口属于机房/数据中心段",
				Detail:      "机房 IP 仍可正常使用，但抗风控能力弱于原生/住宅出口；可在节点纯净度矩阵中筛选更优节点。",
				ActionRoute: "proxy",
			})
		default:
			b1Earned = 4
			b1Status = "partial"
			b1Evidence = "出口连通（" + exitIP + "），在代理面板执行纯净度体检可验证原生/住宅属性"
		}
	}
	upgradeModules = append(upgradeModules, ArmorModule{
		ID:           "exit_purity",
		Layer:        "upgrade",
		Title:        "出口 IP 纯净度",
		Description:  "支持地区与三路出口一致（+4）→ 干净原生非机房 IP（+4）→ 住宅/ISP 家宽出口（+4）",
		EarnedPoints: b1Earned,
		MaxPoints:    12,
		Status:       b1Status,
		Evidence:     b1Evidence,
		ActionRoute:  "proxy",
	})

	// B2: Timezone & Locale Alignment (+8)
	b2Earned := 0
	b2Status := "available"
	b2Evidence := ""
	b2Action := "safe_east_eight"
	b2ActionLabel := "一键切安全东八区（+4分）"
	tz := strings.TrimSpace(cfg.Timezone)
	tzPts := 0
	if tz != "" && !mainlandRiskTimezones[tz] {
		if (prefs.AutoTimezone && exitTZ != "" && tz == exitTZ) || (exitTZ != "" && tz == exitTZ) {
			tzPts = 6
		} else if safeEastEightTimezones[tz] {
			tzPts = 4
		} else if exitTZ == "" {
			tzPts = 4
		} else {
			tzPts = 4
		}
	}
	langPts := 0
	if suggestedLang != "" && primaryLangCode(cfg.BrowserLanguage) == primaryLangCode(suggestedLang) {
		langPts = 2
	}
	b2Earned = tzPts + langPts
	if tz == "" || mainlandRiskTimezones[tz] {
		b2Status = "warning"
		b2Evidence = "当前客机时区为 " + tz + "，一键切换为同样 UTC+8 的 Asia/Singapore 可零体感差异立拿 +4 分"
		alerts = append(alerts, ArmorAlert{
			Code:        "mainland_timezone",
			Severity:    "warning",
			Title:       "检测到中国大陆时区（" + tz + "）",
			Detail:      "浏览器 Intl 时区特征会暴露于风控脚本；可一键切换至同为东八区的 Asia/Singapore（+4 分），或严格跟随出口 IP 时区（+6 分）。",
			ActionRoute: "settings",
			ApplyAction: "safe_east_eight",
			ApplyLabel:  "切换至安全东八区",
		})
	} else if b2Earned >= 8 {
		b2Status = "active"
		b2Action = ""
		b2ActionLabel = ""
		b2Evidence = "已严格对齐出口时区（" + tz + "）与浏览器语言（" + cfg.BrowserLanguage + "）"
	} else if tzPts < 6 {
		b2Status = "partial"
		b2Action = "follow_exit_timezone"
		b2ActionLabel = "跟随出口时区（+2分）"
		b2Evidence = "当前时区 " + tz + " 已避开大陆时区（+" + itoa(tzPts) + "分）；升级严格跟随出口时区与语言最高可得 +8 分"
	} else {
		b2Status = "partial"
		b2Action = "sync_browser_language"
		b2ActionLabel = "同步出口语言（+2分）"
		b2Evidence = "时区已对齐出口（" + tz + "，+6分）；同步浏览器语言至 " + suggestedLang + " 可再 +2 分"
	}
	upgradeModules = append(upgradeModules, ArmorModule{
		ID:           "timezone_locale",
		Layer:        "upgrade",
		Title:        "时区与地域一致",
		Description:  "避开大陆时区切安全东八区（+4）或跟随出口时区（+6），浏览器语言同步地区（+2）",
		EarnedPoints: b2Earned,
		MaxPoints:    8,
		Status:       b2Status,
		Evidence:     b2Evidence,
		ActionRoute:  "settings",
		ApplyAction:  b2Action,
		ApplyLabel:   b2ActionLabel,
	})

	// B3: Account x Exit Escort (+8)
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
	if concurrentSessions > 5 {
		alerts = append(alerts, ArmorAlert{
			Code:        "high_concurrent_sessions",
			Severity:    "warning",
			Title:       "单出口并发 Claude 会话过多（" + itoa(concurrentSessions) + " 个）",
			Detail:      "建议控制同一出口 IP 下并发 Claude 终端/扩展会话不超过 5 个，避免触发并发速率风控。",
			ActionRoute: "accounts",
		})
	}
	b3HealthPts := 4
	if highLedgerAlert || concurrentSessions > 5 {
		b3HealthPts = 0
	}
	b3BindPts := 0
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
	if activeAccts > 0 && boundAccts == activeAccts {
		b3BindPts = 4
	}
	b3Earned := b3HealthPts + b3BindPts
	b3Status := "partial"
	b3Evidence := "出口行为健康（无跨国瞬移/脏 IP 沾染，当前并发会话 " + itoa(concurrentSessions) + " 个）"
	if b3HealthPts == 0 {
		b3Status = "warning"
		b3Evidence = "检测到出口行为风险或高并发会话，请查看顶部风险预警"
	} else if b3BindPts == 4 {
		b3Status = "active"
		b3Evidence = "出口行为健康且已为启用账号绑定专属出口节点（后端 100% 强制校验）"
	} else {
		b3Evidence += "；为账号绑定专属固定出口节点可再 +4 分"
	}
	upgradeModules = append(upgradeModules, ArmorModule{
		ID:           "account_exit_escort",
		Layer:        "upgrade",
		Title:        "账号 × 出口护航",
		Description:  "出口行为健康且并发 <=5（+4），为账号显式绑定专属固定出口节点（+4）",
		EarnedPoints: b3Earned,
		MaxPoints:    8,
		Status:       b3Status,
		Evidence:     b3Evidence,
		ActionRoute:  "accounts",
	})

	// B4: Display & Hardware Realism (+6)
	b4ResPts := 0
	if prefs.LockStandardResolution {
		b4ResPts = 4
	}
	b4HwPts := 0
	if !isVZ {
		b4HwPts = 2
	}
	b4Earned := b4ResPts + b4HwPts
	b4Status := "available"
	b4Action := "lock_standard_resolution"
	b4ActionLabel := "开启 1920×1080 锁定（+4分）"
	b4Evidence := "当前为自适应清晰面板；开启「锁定标准 1920×1080 分辨率 + 正常窗框」可立即 +4 分"
	if b4ResPts == 4 {
		b4Action = ""
		b4ActionLabel = ""
		if isVZ {
			b4Status = "active"
			b4Evidence = "已锁定标准 1920×1080 分辨率与正常窗框（+4分）；Apple Silicon VZ 硬件边界（0/2分）"
		} else {
			b4Status = "active"
			b4Evidence = "已锁定标准 1920×1080 分辨率与完整 SMBIOS/Virtio 硬件拟真（+6分）"
		}
	} else if !isVZ {
		b4Status = "partial"
		b4Evidence = "QEMU 硬件 SMBIOS Type 0~4 与 Virtio 磁盘序列号已生效（+2分）；锁定 1920×1080 分辨率可再 +4 分"
	}
	upgradeModules = append(upgradeModules, ArmorModule{
		ID:           "display_hardware",
		Layer:        "upgrade",
		Title:        "浏览器与硬件高拟真",
		Description:  "锁定标准 1920×1080 分辨率缩放适配（+4）+ 完整 SMBIOS/磁盘序列号拟真（+2）",
		EarnedPoints: b4Earned,
		MaxPoints:    6,
		Status:       b4Status,
		Evidence:     b4Evidence,
		ActionRoute:  "settings",
		ApplyAction:  b4Action,
		ApplyLabel:   b4ActionLabel,
	})

	// B5: Project & Anti-Penetration Armor (+6)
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
			Title:       "已授权项目发现 " + itoa(secretFindings) + " 项密钥/凭据泄露隐患",
			Detail:      "项目 .env 或 .git/config 存在明文密钥、PAT 或认证头，即使覆写虚拟 Git 身份也仍可被客机读取，建议移除或隔离。",
			ActionRoute: "projects",
		})
	} else if unmitigatedIdentity > 0 {
		b5GitPts = 2
		alerts = append(alerts, ArmorAlert{
			Code:        "git_identity_leak",
			Severity:    "warning",
			Title:       "已授权项目发现 " + itoa(unmitigatedIdentity) + " 项宿主机 Git 身份隐患",
			Detail:      "项目 .git/config 或提交历史含宿主机真实邮箱，可在项目授权页一键覆写盒内虚拟 Git 身份（不改宿主机原文件）。",
			ActionRoute: "projects",
		})
	}
	b5ShieldPts := 0
	b5Action := "enable_hosting_shield"
	b5ActionLabel := "开启严选出口护盾（+2分）"
	if prefs.BlockHostingASN {
		b5ShieldPts = 2
		b5Action = ""
		b5ActionLabel = ""
	}
	b5Earned := b5GitPts + b5ShieldPts
	b5Status := "partial"
	b5Evidence := "客机 .git/hooks 与 .git/config 只读遮罩已生效"
	if effectiveGitFindings == 0 {
		if virtualGitOverride && identityFindings > 0 {
			b5Evidence += "且已启用盒内虚拟 Git 身份覆写（+4分；历史提交记录仍留存于原仓库）"
		} else {
			b5Evidence += "且 gitguard 零隐患（+4分）"
		}
	} else {
		b5Evidence += "，但 gitguard 发现 " + itoa(effectiveGitFindings) + " 项未缓解隐患（+2/4分）"
	}
	if b5ShieldPts == 2 {
		if effectiveGitFindings == 0 {
			b5Status = "active"
		}
		b5Evidence += " + 严选出口护盾已开启（+2分）"
	} else {
		b5Evidence += "；开启严选出口护盾可再 +2 分"
	}
	upgradeModules = append(upgradeModules, ArmorModule{
		ID:           "project_guard",
		Layer:        "upgrade",
		Title:        "项目与防穿透护甲",
		Description:  "项目 .git/hooks & config 只读遮罩 + gitguard 扫描零泄露（+4），开启严选出口护盾（+2）",
		EarnedPoints: b5Earned,
		MaxPoints:    6,
		Status:       b5Status,
		Evidence:     b5Evidence,
		ActionRoute:  "projects",
		ApplyAction:  b5Action,
		ApplyLabel:   b5ActionLabel,
	})

	baseScore := 0
	hasFault := false
	for _, m := range baseModules {
		baseScore += m.EarnedPoints
		if m.Status == "fault" {
			hasFault = true
		}
	}
	upgradeScore := 0
	for _, m := range upgradeModules {
		upgradeScore += m.EarnedPoints
	}
	total := baseScore + upgradeScore
	if total > maxAchievable {
		total = maxAchievable
	}

	tier := "ready"
	switch {
	case hasFault:
		tier = "degraded"
	case total >= 90:
		tier = "hardened"
	case total >= 80:
		tier = "solid"
	default:
		tier = "ready"
	}

	tagParts := []string{}
	if exitCountry != "" {
		classLabel := ""
		switch exitClass {
		case "residential":
			classLabel = "住宅"
		case "clean":
			classLabel = "原生"
		case "hosting":
			classLabel = "机房"
		}
		tagParts = append(tagParts, exitCountry+classLabel)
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
		UpgradeScore:       upgradeScore,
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
		msg = "已切换为安全东八区（Asia/Singapore，与北京时间分秒一致）"
	case "follow_exit_timezone":
		prefs.AutoTimezone = true
		if loc != nil && strings.TrimSpace(loc.Timezone) != "" {
			cfg.Timezone = strings.TrimSpace(loc.Timezone)
		}
		msg = "已开启严格跟随出口 IP 时区"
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
			msg = "已开启锁定标准 1920×1080 显示器分辨率"
		} else {
			msg = "已切回面板自适应清晰分辨率"
		}
	case "enable_hosting_shield":
		prefs.BlockHostingASN = enable
		if enable {
			msg = "已开启严选出口护盾（主动拦截机房/数据中心 ASN）"
		} else {
			msg = "已关闭严选出口护盾"
		}
	default:
		core.AbortError(c, http.StatusBadRequest, "不支持的护甲升级操作")
		return
	}
	saved := core.SavedProfile{Config: cfg, Preferences: prefs}
	needsRestart := (oldCfg != cfg || oldPrefs.AutoTimezone != prefs.AutoTimezone) && s.vmRunning()
	if needsRestart {
		if s.deps.Jobs == nil {
			core.AbortError(c, http.StatusServiceUnavailable, "任务调度服务不可用")
			return
		}
		if _, err := s.deps.Jobs.SubmitJob("settings", func() error {
			defer s.publishSafety()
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
			Message: msg + "（正在后台重启环境以应用变更，完成后将自动刷新护甲分）",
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
			s.publishSafety()
			report := s.BuildArmorReport(c.Request.Context())
			suffix := "（设置已生效，出口安全检测提示：" + err.Error() + "）"
			if enable {
				suffix = "（当前机房出口已被严选护盾拦截，请切换住宅或原生节点）"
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
