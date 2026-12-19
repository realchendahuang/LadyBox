package safety

import (
	"context"
	"errors"
	"log/slog"
	"net/http"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/gin-gonic/gin"
	"golang.org/x/sync/errgroup"

	"github.com/sylvinus/agent-vm/internal/cage"
	"github.com/sylvinus/agent-vm/internal/diagnostics"
	"github.com/sylvinus/agent-vm/internal/exitpolicy"
	"github.com/sylvinus/agent-vm/internal/workbench/controlws"
	"github.com/sylvinus/agent-vm/internal/workbench/core"
	"github.com/sylvinus/agent-vm/internal/workbench/openapi"
)

const (
	controlWSSafetyTopic         = string(controlws.EventSafety)
	safetyExportScopeDescription = "采样与运行时策略检查；不代表平台账号资格或完整隔离审计"
	maxCachedLocations           = 256
)

// Deps supplies narrow cross-domain interfaces required by the safety domain service.
type Deps struct {
	Runtime         core.RuntimeContext
	Jobs            core.JobLauncher
	Prefs           core.PreferencesProvider
	Guest           core.GuestExecutor
	GuestAPI        core.GuestAPIExecutor
	Env             core.EnvLifecycle
	Proxy           core.ProxyGateController
	Browser         core.BrowserController
	Projects        core.ProjectResolver
	Accounts        core.AccountInspector
	Terminal        core.TerminalInspector
	Auth            core.AuthProvider
	Events          core.EventPublisher
	Assets          core.EmbeddedAssets
	Logger          *slog.Logger
	OnGatePublished func(cage.GateStatus)
}

// DedicatedExitHealth captures the latest live verification and isolation
// status for a single account's dedicated concurrent Mihomo listener (17900-17999).
type DedicatedExitHealth struct {
	AccountID   string    `json:"account_id"`
	ListenerID  string    `json:"listener_id,omitempty"`
	Port        int       `json:"port,omitempty"`
	ExitIP      string    `json:"exit_ip,omitempty"`
	CountryCode string    `json:"country_code,omitempty"`
	ExitClass   string    `json:"exit_class,omitempty"`
	Revoked     bool      `json:"revoked"`
	AlertCode   string    `json:"alert_code,omitempty"`
	Reason      string    `json:"reason,omitempty"`
	CheckedAt   time.Time `json:"checked_at,omitempty"`
}

// Service owns network safety checks, gate publishing, network recovery,
// exit/location evidence, monitor timing, and device isolation verification.
type Service struct {
	deps   Deps
	logger *slog.Logger

	bgCtx    context.Context
	bgCancel context.CancelFunc
	bgGroup  errgroup.Group

	mu                            sync.Mutex
	networkPaused                 bool
	pauseVersion                  uint64
	proxyNetworkLost              bool
	hardRevoked                   bool
	hardRevokeReason              string
	networkIntentError            string
	exitProbeError                string
	locationError                 string
	safetyError                   string
	monitorError                  string
	gate                          *cage.GateStatus
	report                        *cage.SafetyReport
	exitIP                        string
	verifiedAt                    time.Time
	lastExitProbeAt               time.Time
	nextExitProbeDelay            time.Duration
	lastTraceVerifiedAt           time.Time
	nextTraceVerifyDelay          time.Duration
	lastTraceVerifiedIP           string
	lastTraceConfig               string
	consecutiveExitProbeFailures  int
	lastClockSyncAt               time.Time
	lastGuestProbeAt              time.Time
	lastGuestClockSkewMs          *int64
	lastLeakedEnvVars             []string
	lastLocaltimeIsSymlink        *bool
	lastBrowserBareBaselineFailed bool
	lastBrowserLeakDetail         string
	lastGlobalIPDrifted           bool
	lastGlobalDriftDetail         string
	lastCountryFlipped            bool
	lastCountryFlipDetail         string
	wakeRecheckFailed             bool
	wakeRecheckDetail             string
	dedicatedExits                map[string]DedicatedExitHealth
	lastDedicatedProbeAt          time.Time
	dedicatedProbeCursor          int
	location                      *core.Location
	locations                     map[string]core.Location
	locationAccess                map[string]uint64
	locationSeq                   uint64
	terminalExit                  map[string]core.NetworkObservation
	browserExit                   map[string]core.NetworkObservation
	recovery                      networkRecoveryState
	consecutiveLockSkips          int
	checkCancel                   context.CancelFunc
	monitorCancel                 context.CancelFunc
	monitorInFlight               atomic.Bool
	gitGuardCacheAt               time.Time
	gitGuardCacheKey              string
	gitGuardCacheProjects         int
	gitGuardCacheSecrets          int
	gitGuardCacheIdentity         int
	lastMonitorState              map[string]string
}

var (
	_ core.SafetyController     = (*Service)(nil)
	_ core.HardRevokeController = (*Service)(nil)
)

// SafetyPauseResponse is returned by POST /api/safety/close.
type SafetyPauseResponse struct {
	Paused bool `json:"paused"`
}

// SafetyExportResponse is returned by GET /api/safety/report.
type SafetyExportResponse struct {
	Policy    string             `json:"policy"`
	CreatedAt time.Time          `json:"created_at"`
	Checks    []cage.SafetyCheck `json:"checks"`
	Scope     string             `json:"scope"`
}

type guestObservation struct {
	ProcessLocale          string                  `json:"process_locale,omitempty"`
	SystemLocale           string                  `json:"system_locale,omitempty"`
	SystemLanguage         string                  `json:"system_language,omitempty"`
	TZ                     string                  `json:"tz"`
	Lang                   string                  `json:"lang"`
	LCAll                  string                  `json:"lc_all"`
	SystemTimezone         string                  `json:"system_timezone"`
	LocaleValid            bool                    `json:"locale_valid"`
	LocaltimeTarget        string                  `json:"localtime_target,omitempty"`
	LocaltimeIsSymlink     *bool                   `json:"localtime_is_symlink,omitempty"`
	LeakedEnvVars          []string                `json:"leaked_env_vars,omitempty"`
	UnixTimeMs             *int64                  `json:"unix_time_ms,omitempty"`
	UTCOffsetExpected      *int                    `json:"utc_offset_expected,omitempty"`
	UTCOffsetActual        *int                    `json:"utc_offset_actual,omitempty"`
	UTCOffsetSystem        *int                    `json:"utc_offset_system,omitempty"`
	PublicConnected        bool                    `json:"public_connected"`
	ManagementConnected    bool                    `json:"management_connected"`
	IPv6Connected          bool                    `json:"ipv6_connected"`
	IPv6DefaultRoutes      int                     `json:"ipv6_default_routes"`
	IPv6LinkProbeAttempted bool                    `json:"ipv6_link_probe_attempted,omitempty"`
	UDPAttempted           bool                    `json:"udp_attempted"`
	PublicDNSAnswered      bool                    `json:"public_dns_answered"`
	PrivateFile            string                  `json:"private_file"`
	SharedFile             bool                    `json:"shared_file"`
	Egress                 core.NetworkObservation `json:"egress"`
	DNS                    core.NetworkObservation `json:"dns"`

	LinkLocalConnected     *bool               `json:"link_local_connected,omitempty"`
	ProxyEndpointConnected *bool               `json:"proxy_endpoint_connected,omitempty"`
	DNSUDPAttempted        bool                `json:"dns_udp_attempted,omitempty"`
	DNSTCPConnected        *bool               `json:"dns_tcp_connected,omitempty"`
	DoTConnected           *bool               `json:"dot_connected,omitempty"`
	Resolvers              resolverObservation `json:"resolvers,omitempty"`
	IPv6GlobalAddresses    *int                `json:"ipv6_global_addresses,omitempty"`
}

type resolverObservation struct {
	Count      *int     `json:"count"`
	Confined   *bool    `json:"confined"`
	Unconfined []string `json:"unconfined,omitempty"`
}

type browserObservation struct {
	Mode                string             `json:"mode,omitempty"`
	Device              *DeviceObservation `json:"device,omitempty"`
	Timezone            string             `json:"timezone"`
	ExpectedTimezone    string             `json:"expected_timezone"`
	Language            string             `json:"language"`
	Platform            string             `json:"platform"`
	WebDriver           *bool              `json:"webdriver,omitempty"`
	ProxyEnforced       *bool              `json:"proxy_enforced,omitempty"`
	DNSLocalBlocked     *bool              `json:"dns_local_blocked,omitempty"`
	WebRTCPolicy        string             `json:"webrtc_policy,omitempty"`
	QUICDisabled        *bool              `json:"quic_disabled,omitempty"`
	UserAgentDataBrands []string           `json:"user_agent_data_brands,omitempty"`
	BareBaseline        *struct {
		Passed         bool `json:"passed"`
		WebDriverClean bool `json:"webdriver_clean"`
		BrandsClean    bool `json:"brands_clean"`
	} `json:"bare_baseline,omitempty"`
	WebRTCICELeak *struct {
		Checked    bool     `json:"checked"`
		Leaked     bool     `json:"leaked"`
		Candidates []string `json:"candidates,omitempty"`
	} `json:"webrtc_ice_leak,omitempty"`
	RuntimeHardening *struct {
		ProxyPortMatched bool `json:"proxy_port_matched"`
	} `json:"runtime_hardening,omitempty"`
	Network core.NetworkObservation `json:"network"`
}

// New constructs a safety Service with a structured domain logger and background errgroup.
func New(deps Deps) *Service {
	logger := deps.Logger
	if logger == nil {
		var store *diagnostics.Store
		if deps.Runtime != nil && deps.Runtime.Profile() != "" {
			store = diagnostics.New(deps.Runtime.Profile())
		}
		logger = core.NewDomainLogger(store, "safety")
	}
	baseCtx := context.Background()
	if deps.Runtime != nil && deps.Runtime.LifetimeContext() != nil {
		baseCtx = deps.Runtime.LifetimeContext()
	}
	bgCtx, bgCancel := context.WithCancel(baseCtx)
	return &Service{
		deps:           deps,
		logger:         logger,
		bgCtx:          bgCtx,
		bgCancel:       bgCancel,
		locations:      make(map[string]core.Location),
		locationAccess: make(map[string]uint64),
		terminalExit:   make(map[string]core.NetworkObservation),
		browserExit:    make(map[string]core.NetworkObservation),
		dedicatedExits: make(map[string]DedicatedExitHealth),
	}
}

// Close cancels safety monitors and waits for background workers.
func (s *Service) Close() error {
	s.CancelMonitor()
	s.bgCancel()
	return s.bgGroup.Wait()
}

// RegisterRoutes mounts safety and device-check endpoints on reg.
func (s *Service) RegisterRoutes(reg *openapi.Registry) {
	reg.POST("/api/safety/check", openapi.Operation{
		OperationID: "runSafetyCheck",
		Summary:     "Start asynchronous guest network and isolation safety verification",
		Tags:        []string{"safety"},
		Response:    core.Job{},
		Errors:      []int{http.StatusConflict, http.StatusServiceUnavailable},
	}, s.safetyCheck)

	reg.POST("/api/safety/close", openapi.Operation{
		OperationID: "pauseSafetyNetwork",
		Summary:     "Immediately pause guest outbound networking and save paused intent",
		Tags:        []string{"safety"},
		Response:    SafetyPauseResponse{},
		Errors:      []int{http.StatusBadRequest, http.StatusInternalServerError},
	}, s.pauseNetwork)

	reg.GET("/api/safety/report", openapi.Operation{
		OperationID: "getSafetyReport",
		Summary:     "Export the latest redacted safety verification report",
		Tags:        []string{"safety"},
		Response:    SafetyExportResponse{},
		Errors:      []int{http.StatusNotFound},
	}, s.safetyExport)

	reg.GET("/api/safety/armor", openapi.Operation{
		OperationID: "getArmorReport",
		Summary:     "Compute the positive 0-100 anti-ban armor score and actionable upgrade modules",
		Tags:        []string{"safety"},
		Response:    ArmorReport{},
	}, s.handleGetArmor)

	reg.POST("/api/safety/armor/apply", openapi.Operation{
		OperationID: "applyArmorUpgrade",
		Summary:     "Apply a one-click anti-ban armor upgrade and recalculate score",
		Tags:        []string{"safety"},
		Request:     ArmorApplyRequest{},
		Response:    ArmorApplyResponse{},
		Errors:      []int{http.StatusBadRequest, http.StatusConflict, http.StatusServiceUnavailable},
	}, s.handleApplyArmor)

	reg.POST("/api/environment/device-check", openapi.Operation{
		OperationID: "runDeviceCheck",
		Summary:     "Inspect guest device fingerprint and host isolation properties",
		Tags:        []string{"safety"},
		Request:     DeviceCheckRequest{},
		Response:    DeviceCheckReport{},
		Errors:      []int{http.StatusBadRequest, http.StatusForbidden, http.StatusConflict, http.StatusUnsupportedMediaType},
	}, s.deviceCheck)
}

func (s *Service) profile() string {
	if s.deps.Runtime != nil {
		return s.deps.Runtime.Profile()
	}
	return ""
}

func (s *Service) configPath() string {
	if s.deps.Runtime != nil {
		return s.deps.Runtime.ConfigPath()
	}
	return ""
}

func (s *Service) origin() string {
	if s.deps.Runtime != nil {
		return s.deps.Runtime.Origin()
	}
	return ""
}

func (s *Service) vmRunning() bool {
	return s.deps.Runtime != nil && s.deps.Runtime.IsVMRunning()
}

func (s *Service) closing() bool {
	return s.deps.Runtime != nil && s.deps.Runtime.IsClosing()
}

func (s *Service) lifetimeContext() context.Context {
	if s.deps.Runtime != nil && s.deps.Runtime.LifetimeContext() != nil {
		return s.deps.Runtime.LifetimeContext()
	}
	return context.Background()
}

func (s *Service) operationContext() context.Context {
	if s.deps.Jobs != nil && s.deps.Jobs.OperationContext() != nil {
		return s.deps.Jobs.OperationContext()
	}
	return s.lifetimeContext()
}

func (s *Service) envDir() string {
	if s.deps.Guest != nil {
		return s.deps.Guest.EnvironmentDir()
	}
	return ""
}

func (s *Service) instanceDir() string {
	if s.deps.Guest != nil {
		return s.deps.Guest.InstanceDir()
	}
	return ""
}

func (s *Service) workspace() string {
	if s.deps.Guest != nil {
		return s.deps.Guest.Workspace()
	}
	return ""
}

func (s *Service) setMessage(msg string) {
	if s.deps.Jobs != nil {
		s.deps.Jobs.SetMessage(msg)
	}
}

func (s *Service) safetyLock() sync.Locker {
	if s.deps.Runtime != nil && s.deps.Runtime.SafetyLocker() != nil {
		return s.deps.Runtime.SafetyLocker()
	}
	return &sync.Mutex{}
}

func (s *Service) safetyCheck(c *gin.Context) {
	if s.deps.Jobs == nil {
		core.AbortErrorCode(c, http.StatusServiceUnavailable, "jobs_unavailable", "任务调度服务尚未就绪")
		return
	}
	s.deps.Jobs.Launch(c, "safety", s.RunSafetyCheck)
}

func (s *Service) pauseNetwork(c *gin.Context) {
	if err := s.PauseNetworkNow("已手动暂停外网；离线终端和文件仍可使用"); err != nil {
		core.RequestError(c, s.logger, err)
		return
	}
	c.JSON(http.StatusOK, SafetyPauseResponse{Paused: true})
}

func redactSafetyCheckForExport(chk cage.SafetyCheck) cage.SafetyCheck {
	chk.ID = diagnostics.Redact(chk.ID)
	chk.Title = diagnostics.Redact(chk.Title)
	chk.Evidence = diagnostics.Redact(chk.Evidence)
	chk.Remedy = diagnostics.Redact(chk.Remedy)
	if chk.ID == "third_party_reputation" && strings.Contains(chk.Evidence, "[asn]") {
		// Strip trailing ISP/carrier org names that follow the redacted ASN token.
		if chk.State == cage.CheckFailed {
			chk.Evidence = "检测到当前出口属于数据中心/云主机运营商（[asn]），运行消费级 Claude 订阅极易触发跳盾验证、绑卡拒付或新号封禁。"
		} else {
			chk.Evidence = "当前出口运营商 [asn] 未命中内置常见机房 ASN 名单，但不能证明为独享住宅 IP（请结合第三方纯净度检测确认）。"
		}
	}
	return chk
}

func (s *Service) safetyExport(c *gin.Context) {
	s.mu.Lock()
	report := s.report
	s.mu.Unlock()
	if report == nil {
		core.AbortErrorCode(c, http.StatusNotFound, "report_not_found", "尚无检测报告")
		return
	}
	checks := make([]cage.SafetyCheck, len(report.Checks))
	for i, chk := range report.Checks {
		checks[i] = redactSafetyCheckForExport(chk)
	}
	c.JSON(http.StatusOK, SafetyExportResponse{
		Policy:    diagnostics.Redact(report.Policy),
		CreatedAt: report.CreatedAt,
		Checks:    checks,
		Scope:     safetyExportScopeDescription,
	})
}

// CurrentExitIP returns the latest observed proxy exit IP string.
func (s *Service) CurrentExitIP() string {
	s.mu.Lock()
	defer s.mu.Unlock()
	return strings.TrimSpace(s.exitIP)
}

// LocationSnapshot returns a shallow copy of the latest probed exit location, or nil.
func (s *Service) LocationSnapshot() *core.Location {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.location == nil {
		return nil
	}
	copyLoc := *s.location
	return &copyLoc
}

// NetworkPaused reports whether outbound guest network access is manually paused.
func (s *Service) NetworkPaused() bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.networkPaused
}

// ProxyNetworkLost reports whether host uplink connectivity loss was detected.
func (s *Service) ProxyNetworkLost() bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.proxyNetworkLost
}

// SetProxyNetworkLost records host uplink loss status on the safety service.
func (s *Service) SetProxyNetworkLost(lost bool) {
	s.mu.Lock()
	s.proxyNetworkLost = lost
	s.mu.Unlock()
}

// PauseVersion returns the monotonically increasing manual pause counter.
func (s *Service) PauseVersion() uint64 {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.pauseVersion
}

// CurrentNetworkError returns the active network error combined with recovery countdown.
func (s *Service) CurrentNetworkError() string {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.currentNetworkErrorLocked()
}

func (s *Service) currentNetworkErrorLocked() string {
	reason := s.networkErrorLocked()
	if recovery := s.networkRecoveryMessageLocked(time.Now()); recovery != "" {
		if reason == "" {
			return recovery
		}
		return reason + "；" + recovery
	}
	return reason
}

func (s *Service) networkErrorLocked() string {
	if s.networkIntentError != "" {
		return s.networkIntentError
	}
	if s.monitorError != "" {
		return s.monitorError
	}
	if s.exitProbeError != "" {
		return s.exitProbeError
	}
	return s.locationError
}

// ClearExitObservations resets cached exit geolocation, report, and per-IP probe traces.
func (s *Service) ClearExitObservations() {
	s.mu.Lock()
	s.locations = make(map[string]core.Location)
	s.locationAccess = make(map[string]uint64)
	s.locationSeq = 0
	s.terminalExit = make(map[string]core.NetworkObservation)
	s.browserExit = make(map[string]core.NetworkObservation)
	s.location = nil
	s.exitIP = ""
	s.report = nil
	s.verifiedAt = time.Time{}
	s.safetyError = ""
	s.exitProbeError = ""
	s.locationError = ""
	s.lastExitProbeAt = time.Time{}
	s.nextExitProbeDelay = 0
	s.lastTraceVerifiedAt = time.Time{}
	s.nextTraceVerifyDelay = 0
	s.lastTraceVerifiedIP = ""
	s.lastTraceConfig = ""
	s.consecutiveExitProbeFailures = 0
	s.hardRevoked = false
	s.hardRevokeReason = ""
	s.lastGlobalIPDrifted = false
	s.lastGlobalDriftDetail = ""
	s.lastCountryFlipped = false
	s.lastCountryFlipDetail = ""
	s.wakeRecheckFailed = false
	s.wakeRecheckDetail = ""
	s.dedicatedExits = make(map[string]DedicatedExitHealth)
	s.mu.Unlock()
	s.publishSafety()
}

// ClearHardRevoke lifts policy hard-revoke suppression so controlled network
// recovery can resume after a proxy/node switch, Mihomo crash, or uplink change.
func (s *Service) ClearHardRevoke() {
	s.mu.Lock()
	s.hardRevoked = false
	s.hardRevokeReason = ""
	s.mu.Unlock()
}

// HardRevoked reports whether the gate is currently closed due to a hard
// policy/reputation/banned-IP failure that must not auto-retry every 60s.
func (s *Service) HardRevoked() bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.hardRevoked
}

// SetMonitorError sets the latest background network monitor diagnostic message.
func (s *Service) SetMonitorError(err string) {
	s.mu.Lock()
	s.monitorError = err
	s.mu.Unlock()
	s.publishSafety()
}

// SetNetworkIntentError records a network intent persistence error and publishes updated state.
func (s *Service) SetNetworkIntentError(err string) {
	s.mu.Lock()
	s.networkIntentError = err
	s.mu.Unlock()
	s.publishSafety()
}

// SetExitIP sets the observed exit IP in tests.
func (s *Service) SetExitIP(ip string) {
	s.mu.Lock()
	s.exitIP = ip
	s.mu.Unlock()
}

// SetLastTraceState seeds cached Claude trace verification state in integration tests.
func (s *Service) SetLastTraceState(ip, config string, at time.Time) {
	s.mu.Lock()
	s.lastTraceVerifiedIP = ip
	s.lastTraceConfig = config
	s.lastTraceVerifiedAt = at
	s.mu.Unlock()
}

// LastTraceConfig returns the cached Claude trace configuration fingerprint.
func (s *Service) LastTraceConfig() string {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.lastTraceConfig
}

// SafetySnapshot returns a copy of the public safety state snapshot.
func (s *Service) SafetySnapshot() core.SafetySnapshot {
	s.mu.Lock()
	defer s.mu.Unlock()
	snap := core.SafetySnapshot{
		Error:      s.safetyError,
		ExitIP:     s.exitIP,
		VerifiedAt: s.verifiedAt,
	}
	if s.gate != nil {
		g := *s.gate
		if g.Report != nil {
			r := *g.Report
			r.Checks = append([]cage.SafetyCheck(nil), g.Report.Checks...)
			g.Report = &r
		}
		snap.Gate = &g
	}
	if s.report != nil {
		r := *s.report
		r.Checks = append([]cage.SafetyCheck(nil), s.report.Checks...)
		snap.Report = &r
	}
	return snap
}

func (s *Service) publishSafety() {
	if s.deps.Events == nil {
		return
	}
	s.mu.Lock()
	var payload controlws.SafetyPayload
	payload.ExitIP = s.exitIP
	payload.Error = s.safetyError
	payload.NetworkError = s.currentNetworkErrorLocked()
	if !s.verifiedAt.IsZero() {
		verified := s.verifiedAt
		payload.VerifiedAt = &verified
	}
	if s.gate != nil {
		g := *s.gate
		if g.Report != nil {
			r := *g.Report
			r.Checks = append([]cage.SafetyCheck(nil), g.Report.Checks...)
			g.Report = &r
		}
		payload.Gate = &g
	}
	if s.report != nil {
		r := *s.report
		r.Checks = append([]cage.SafetyCheck(nil), s.report.Checks...)
		payload.Report = &r
	}
	s.mu.Unlock()
	s.deps.Events.Publish(controlWSSafetyTopic, payload)
}

func (s *Service) publishReport(report cage.SafetyReport) {
	copied := report
	copied.Checks = append([]cage.SafetyCheck(nil), report.Checks...)
	s.mu.Lock()
	s.report = &copied
	s.mu.Unlock()
}

// GateClient opens the active guest egress gate control client.
func (s *Service) GateClient() (*cage.GateClient, error) {
	return cage.OpenGateClient(s.instanceDir())
}

func (s *Service) isHostBrowserMode() bool {
	if s == nil || s.deps.Browser == nil {
		return false
	}
	hb, ok := s.deps.Browser.(core.HostBrowserProvider)
	return ok && hb.IsHostBrowserMode()
}

// PublishGate updates cached gate status and emits a Control WS safety event.
func (s *Service) PublishGate(state cage.GateStatus) {
	s.mu.Lock()
	old := s.gate
	if old != nil && old.RunID == state.RunID && old.Epoch > state.Epoch {
		s.mu.Unlock()
		return
	}
	modeChanged := old == nil || old.Mode != state.Mode || old.RunID != state.RunID
	copied := state
	if state.Report != nil {
		r := *state.Report
		r.Checks = append([]cage.SafetyCheck(nil), state.Report.Checks...)
		copied.Report = &r
	}
	s.gate = &copied
	if state.Mode == cage.GateOpen && state.Report != nil {
		r := *state.Report
		r.Checks = append([]cage.SafetyCheck(nil), state.Report.Checks...)
		s.report = &r
		if old == nil || old.RunID != state.RunID || old.Epoch != state.Epoch {
			s.safetyError = ""
			s.monitorError = ""
			s.exitProbeError = ""
		}
	}
	s.mu.Unlock()
	if modeChanged && s.deps.OnGatePublished != nil {
		s.deps.OnGatePublished(copied)
	}
	s.publishSafety()
}

func (s *Service) getLocationLocked(ip string) (core.Location, bool) {
	loc, ok := s.locations[ip]
	if ok {
		s.locationSeq++
		if s.locationAccess == nil {
			s.locationAccess = make(map[string]uint64)
		}
		s.locationAccess[ip] = s.locationSeq
	}
	return loc, ok
}

func (s *Service) deleteLocationLocked(ip string) {
	delete(s.locations, ip)
	delete(s.locationAccess, ip)
}

func (s *Service) putLocationLocked(ip string, loc core.Location) {
	if ip == "" {
		return
	}
	if s.locations == nil {
		s.locations = make(map[string]core.Location)
	}
	if s.locationAccess == nil {
		s.locationAccess = make(map[string]uint64)
	}
	if _, exists := s.locations[ip]; !exists && len(s.locations) >= maxCachedLocations {
		for len(s.locations) >= maxCachedLocations {
			evictKey := ""
			var evictSeq uint64
			for k := range s.locations {
				seq := s.locationAccess[k]
				if evictKey == "" || seq < evictSeq || (seq == evictSeq && k < evictKey) {
					evictKey = k
					evictSeq = seq
				}
			}
			if evictKey == "" {
				break
			}
			delete(s.locations, evictKey)
			delete(s.locationAccess, evictKey)
		}
	}
	s.locationSeq++
	s.locations[ip] = loc
	s.locationAccess[ip] = s.locationSeq
}

func (s *Service) recordLocationProbeLocked(loc core.Location, err error) {
	if err != nil && loc.IP == "" {
		s.exitProbeError = err.Error()
		return
	}
	s.exitProbeError = ""
	if err != nil {
		s.locationError = err.Error()
		return
	}
	copied := loc
	s.location = &copied
	if loc.CountryCode != "" {
		s.locationError = ""
	}
}

// PauseNetworkNow pauses outbound guest network access immediately and saves paused intent.
func (s *Service) PauseNetworkNow(reason string) error {
	return s.RevokeNetworkNow(reason, true)
}

// invalidateCachedOpenGate immediately marks any cached non-closed gate status
// as closed locally and notifies subscribers so host-side consumers (HostBridge,
// host browser) fail closed even when the gate control socket cannot be reached.
func (s *Service) invalidateCachedOpenGate(reason string) {
	var closedCopy *cage.GateStatus
	s.mu.Lock()
	if s.gate != nil && s.gate.Mode != cage.GateClosed {
		copied := *s.gate
		copied.Mode = cage.GateClosed
		copied.Reason = reason
		copied.Until = time.Time{}
		s.gate = &copied
		cp := copied
		closedCopy = &cp
	}
	s.mu.Unlock()
	if closedCopy != nil && s.deps.OnGatePublished != nil {
		s.deps.OnGatePublished(*closedCopy)
	}
}

// RevokeNetworkNow cancels active checks/monitors and closes the egress gate immediately.
func (s *Service) RevokeNetworkNow(reason string, pause bool) error {
	var intentErr error
	s.mu.Lock()
	if pause {
		s.recovery = networkRecoveryState{}
		s.networkPaused = true
		s.pauseVersion++
		intentErr = s.saveNetworkIntentLocked(true)
	}
	if s.checkCancel != nil {
		s.checkCancel()
	}
	if s.monitorCancel != nil {
		s.monitorCancel()
	}
	s.mu.Unlock()

	lock := s.safetyLock()
	lock.Lock()
	defer lock.Unlock()
	client, err := s.GateClient()
	if err != nil {
		s.invalidateCachedOpenGate(reason)
		s.publishSafety()
		return errors.Join(intentErr, err)
	}
	state, err := client.Close(context.Background(), reason)
	if err == nil {
		s.PublishGate(state)
	} else {
		s.invalidateCachedOpenGate(reason)
		s.publishSafety()
	}
	return errors.Join(intentErr, err)
}

// FinishLocationProbe applies geolocation/country policy results bound to cfg's proxy generation.
func (s *Service) FinishLocationProbe(cfg cage.Config, loc core.Location, probeErr error) error {
	lock := s.safetyLock()
	lock.Lock()
	defer lock.Unlock()

	current, err := core.LoadConfig(s.configPath())
	if err != nil {
		return err
	}
	if current.ProxyURL != cfg.ProxyURL || current.ProxyRevision != cfg.ProxyRevision || current.DNSURL != cfg.DNSURL {
		return nil
	}
	observed := exitLocation(loc)
	state, reason := exitpolicy.CheckExitCountry(loc.IP, &observed)
	if probeErr != nil && reason == "" {
		reason = probeErr.Error()
	}

	s.mu.Lock()
	s.deleteLocationLocked(loc.IP)
	if probeErr != nil && s.location != nil && s.location.IP == loc.IP {
		s.location = nil
	}
	s.recordLocationProbeLocked(loc, probeErr)
	s.exitIP = loc.IP
	unsafe := probeErr != nil || state != cage.CheckPassed
	if unsafe {
		if s.checkCancel != nil {
			s.checkCancel()
		}
		if s.monitorCancel != nil {
			s.monitorCancel()
		}
		s.safetyError, s.monitorError = reason, reason
	} else if loc.IP != "" {
		s.putLocationLocked(loc.IP, loc)
	}
	s.mu.Unlock()

	if !unsafe || !s.vmRunning() {
		s.publishSafety()
		return nil
	}
	client, err := s.GateClient()
	if err != nil {
		return err
	}
	closed, err := client.Close(context.Background(), reason)
	if err != nil {
		return err
	}
	s.PublishGate(closed)
	if state == cage.CheckUnknown {
		s.scheduleNetworkRecovery(closed)
	}
	s.publishSafety()
	return nil
}
