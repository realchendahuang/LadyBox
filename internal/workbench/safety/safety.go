package safety

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"net"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"time"

	"al.essio.dev/pkg/shellescape"
	"github.com/gin-gonic/gin"
	"golang.org/x/sync/errgroup"

	"github.com/sylvinus/agent-vm/internal/cage"
	"github.com/sylvinus/agent-vm/internal/containerenv"
	"github.com/sylvinus/agent-vm/internal/diagnostics"
	"github.com/sylvinus/agent-vm/internal/exitpolicy"
	"github.com/sylvinus/agent-vm/internal/guestos"
	"github.com/sylvinus/agent-vm/internal/usererror"
	"github.com/sylvinus/agent-vm/internal/workbench/controlws"
	"github.com/sylvinus/agent-vm/internal/workbench/core"
	"github.com/sylvinus/agent-vm/internal/workbench/openapi"
)

const (
	networkMonitorInterval       = 5 * time.Second
	maxGuestClockSkew            = 30 * time.Second
	browserRetryDelay            = time.Second
	controlWSSafetyTopic         = string(controlws.EventSafety)
	safetyExportScopeDescription = "采样与运行时策略检查；不代表平台账号资格或完整隔离审计"
)

// Deps supplies narrow cross-domain interfaces required by the safety domain service.
type Deps struct {
	Runtime  core.RuntimeContext
	Jobs     core.JobLauncher
	Prefs    core.PreferencesProvider
	Guest    core.GuestExecutor
	GuestAPI core.GuestAPIExecutor
	Env      core.EnvLifecycle
	Proxy    core.ProxyGateController
	Browser  core.BrowserController
	Projects core.ProjectResolver
	Desktop  core.DesktopController
	Accounts core.AccountInspector
	Terminal core.TerminalInspector
	Tailnet  core.TailnetController
	Auth     core.AuthProvider
	Events   core.EventPublisher
	Assets   core.EmbeddedAssets
	Logger   *slog.Logger
}

// Service owns network safety checks, gate publishing, network recovery,
// exit/location evidence, monitor timing, and device isolation verification.
type Service struct {
	deps   Deps
	logger *slog.Logger

	bgCtx    context.Context
	bgCancel context.CancelFunc
	bgGroup  errgroup.Group

	mu                   sync.Mutex
	networkPaused        bool
	pauseVersion         uint64
	proxyNetworkLost     bool
	networkIntentError   string
	exitProbeError       string
	locationError        string
	safetyError          string
	monitorError         string
	gate                 *cage.GateStatus
	report               *cage.SafetyReport
	exitIP               string
	verifiedAt           time.Time
	lastTraceVerifiedAt  time.Time
	lastTraceVerifiedIP  string
	lastTraceConfig      string
	location             *core.Location
	locations            map[string]core.Location
	terminalExit         map[string]core.NetworkObservation
	browserExit          map[string]core.NetworkObservation
	macOSExitCandidate   *core.MacOSExitCandidate
	recovery             networkRecoveryState
	consecutiveLockSkips int
	checkCancel          context.CancelFunc
	monitorCancel        context.CancelFunc
	windowsNetwork       *windowsHostNetwork
}

var _ core.SafetyController = (*Service)(nil)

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
	Remote                 *windowsRemoteEvidence `json:"remote,omitempty"`
	IPv6UnscopedAbsent     bool                   `json:"ipv6_unscoped_absent,omitempty"`
	IPv6Unbound            core.MacIPv6Probe      `json:"ipv6_unbound,omitempty"`
	IPv6Scoped             []core.MacIPv6Probe    `json:"ipv6_scoped,omitempty"`
	IPv6LinkSent           bool                   `json:"ipv6_link_sent,omitempty"`
	IPv6LinkInterfaceValid bool                   `json:"ipv6_link_interface_valid,omitempty"`

	ProcessLocale       string                  `json:"process_locale,omitempty"`
	SystemLocale        string                  `json:"system_locale,omitempty"`
	SystemLanguage      string                  `json:"system_language,omitempty"`
	TZ                  string                  `json:"tz"`
	Lang                string                  `json:"lang"`
	LCAll               string                  `json:"lc_all"`
	SystemTimezone      string                  `json:"system_timezone"`
	LocaleValid         bool                    `json:"locale_valid"`
	LocaltimeTarget     string                  `json:"localtime_target,omitempty"`
	UnixTimeMs          *int64                  `json:"unix_time_ms,omitempty"`
	UTCOffsetExpected   *int                    `json:"utc_offset_expected,omitempty"`
	UTCOffsetActual     *int                    `json:"utc_offset_actual,omitempty"`
	UTCOffsetSystem     *int                    `json:"utc_offset_system,omitempty"`
	PublicConnected     bool                    `json:"public_connected"`
	ManagementConnected bool                    `json:"management_connected"`
	IPv6Connected       bool                    `json:"ipv6_connected"`
	IPv6DefaultRoutes   int                     `json:"ipv6_default_routes"`
	UDPAttempted        bool                    `json:"udp_attempted"`
	PublicDNSAnswered   bool                    `json:"public_dns_answered"`
	PrivateFile         string                  `json:"private_file"`
	SharedFile          bool                    `json:"shared_file"`
	Egress              core.NetworkObservation `json:"egress"`
	DNS                 core.NetworkObservation `json:"dns"`

	LinkLocalConnected     *bool               `json:"link_local_connected,omitempty"`
	ProxyEndpointConnected *bool               `json:"proxy_endpoint_connected,omitempty"`
	DNSUDPAttempted        bool                `json:"dns_udp_attempted,omitempty"`
	DNSTCPConnected        *bool               `json:"dns_tcp_connected,omitempty"`
	DoTConnected           *bool               `json:"dot_connected,omitempty"`
	Resolvers              resolverObservation `json:"resolvers,omitempty"`
	IPv6GlobalAddresses    *int                `json:"ipv6_global_addresses,omitempty"`
}

type resolverObservation struct {
	Count    *int  `json:"count"`
	Confined *bool `json:"confined"`
}

type browserObservation struct {
	Device           *DeviceObservation      `json:"device,omitempty"`
	Timezone         string                  `json:"timezone"`
	ExpectedTimezone string                  `json:"expected_timezone"`
	Language         string                  `json:"language"`
	Platform         string                  `json:"platform"`
	Network          core.NetworkObservation `json:"network"`
}

func (g guestObservation) toMacOS() core.MacOSGuestObservation {
	scoped := append([]core.MacIPv6Probe(nil), g.IPv6Scoped...)
	return core.MacOSGuestObservation{
		IPv6UnscopedAbsent:     g.IPv6UnscopedAbsent,
		IPv6Unbound:            g.IPv6Unbound,
		IPv6Scoped:             scoped,
		IPv6LinkSent:           g.IPv6LinkSent,
		IPv6LinkInterfaceValid: g.IPv6LinkInterfaceValid,
		ProcessLocale:          g.ProcessLocale,
		SystemLocale:           g.SystemLocale,
		SystemLanguage:         g.SystemLanguage,
		TZ:                     g.TZ,
		Lang:                   g.Lang,
		LCAll:                  g.LCAll,
		SystemTimezone:         g.SystemTimezone,
		LocaleValid:            g.LocaleValid,
		LocaltimeTarget:        g.LocaltimeTarget,
		UnixTimeMs:             g.UnixTimeMs,
		UTCOffsetExpected:      g.UTCOffsetExpected,
		UTCOffsetActual:        g.UTCOffsetActual,
		UTCOffsetSystem:        g.UTCOffsetSystem,
		PublicConnected:        g.PublicConnected,
		ManagementConnected:    g.ManagementConnected,
		IPv6Connected:          g.IPv6Connected,
		IPv6DefaultRoutes:      g.IPv6DefaultRoutes,
		UDPAttempted:           g.UDPAttempted,
		PublicDNSAnswered:      g.PublicDNSAnswered,
		PrivateFile:            g.PrivateFile,
		SharedFile:             g.SharedFile,
		Egress:                 g.Egress,
		DNS:                    g.DNS,
	}
}

func guestObservationFromMacOS(v core.MacOSGuestObservation) guestObservation {
	scoped := append([]core.MacIPv6Probe(nil), v.IPv6Scoped...)
	return guestObservation{
		IPv6UnscopedAbsent:     v.IPv6UnscopedAbsent,
		IPv6Unbound:            v.IPv6Unbound,
		IPv6Scoped:             scoped,
		IPv6LinkSent:           v.IPv6LinkSent,
		IPv6LinkInterfaceValid: v.IPv6LinkInterfaceValid,
		ProcessLocale:          v.ProcessLocale,
		SystemLocale:           v.SystemLocale,
		SystemLanguage:         v.SystemLanguage,
		TZ:                     v.TZ,
		Lang:                   v.Lang,
		LCAll:                  v.LCAll,
		SystemTimezone:         v.SystemTimezone,
		LocaleValid:            v.LocaleValid,
		LocaltimeTarget:        v.LocaltimeTarget,
		UnixTimeMs:             v.UnixTimeMs,
		UTCOffsetExpected:      v.UTCOffsetExpected,
		UTCOffsetActual:        v.UTCOffsetActual,
		UTCOffsetSystem:        v.UTCOffsetSystem,
		PublicConnected:        v.PublicConnected,
		ManagementConnected:    v.ManagementConnected,
		IPv6Connected:          v.IPv6Connected,
		IPv6DefaultRoutes:      v.IPv6DefaultRoutes,
		UDPAttempted:           v.UDPAttempted,
		PublicDNSAnswered:      v.PublicDNSAnswered,
		PrivateFile:            v.PrivateFile,
		SharedFile:             v.SharedFile,
		Egress:                 v.Egress,
		DNS:                    v.DNS,
	}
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
		deps:         deps,
		logger:       logger,
		bgCtx:        bgCtx,
		bgCancel:     bgCancel,
		locations:    make(map[string]core.Location),
		terminalExit: make(map[string]core.NetworkObservation),
		browserExit:  make(map[string]core.NetworkObservation),
	}
}

// Close cancels safety monitors, stops any Windows packet helper, and waits for background workers.
func (s *Service) Close() error {
	s.CancelMonitor()
	s.bgCancel()
	s.CloseWindowsNetwork()
	return s.bgGroup.Wait()
}

// RegisterRoutes mounts safety, device-check, and macOS exit-policy endpoints on reg.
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

	reg.POST("/api/environment/device-check", openapi.Operation{
		OperationID: "runDeviceCheck",
		Summary:     "Inspect guest device fingerprint and host isolation properties",
		Tags:        []string{"safety"},
		Request:     DeviceCheckRequest{},
		Response:    DeviceCheckReport{},
		Errors:      []int{http.StatusBadRequest, http.StatusForbidden, http.StatusConflict, http.StatusUnsupportedMediaType},
	}, s.deviceCheck)

	reg.POST("/api/macos/exit-policy", openapi.Operation{
		OperationID: "bindMacOSExitPolicy",
		Summary:     "Bind the measured macOS exit IP as a static exit policy",
		Tags:        []string{"safety"},
		Request:     BindMacOSExitRequest{},
		Response:    core.Job{},
		Errors:      []int{http.StatusBadRequest, http.StatusNotFound, http.StatusConflict, http.StatusUnsupportedMediaType, http.StatusServiceUnavailable},
	}, s.bindMacOSExit)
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

func (s *Service) controlContext() (context.Context, context.CancelFunc) {
	if s.deps.Runtime != nil {
		return s.deps.Runtime.ControlContext()
	}
	return context.WithTimeout(s.lifetimeContext(), 5*time.Second)
}

func (s *Service) macOSProfile() *guestos.MacOSProfile {
	if s.deps.Runtime != nil {
		return s.deps.Runtime.MacOSProfile()
	}
	return nil
}

func (s *Service) windowsProfile() *guestos.WindowsProfile {
	if s.deps.Runtime != nil {
		return s.deps.Runtime.WindowsProfile()
	}
	return nil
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
	if s.macOSProfile() != nil {
		s.deps.Jobs.Launch(c, "safety", s.CheckMacOSNetwork)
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

func (s *Service) safetyExport(c *gin.Context) {
	s.mu.Lock()
	report := s.report
	s.mu.Unlock()
	if report == nil {
		core.AbortErrorCode(c, http.StatusNotFound, "report_not_found", "尚无检测报告")
		return
	}
	checks := append([]cage.SafetyCheck(nil), report.Checks...)
	c.JSON(http.StatusOK, SafetyExportResponse{
		Policy:    report.Policy,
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

// ClearExitObservations resets cached exit geolocation and per-IP probe traces.
func (s *Service) ClearExitObservations() {
	s.mu.Lock()
	s.locations = make(map[string]core.Location)
	s.terminalExit = make(map[string]core.NetworkObservation)
	s.browserExit = make(map[string]core.NetworkObservation)
	s.location = nil
	s.macOSExitCandidate = nil
	s.lastTraceVerifiedAt = time.Time{}
	s.lastTraceVerifiedIP = ""
	s.lastTraceConfig = ""
	s.mu.Unlock()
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
		Error:                 s.safetyError,
		ExitIP:                s.exitIP,
		VerifiedAt:            s.verifiedAt,
		WindowsNetworkRunning: s.windowsNetwork != nil,
	}
	if s.macOSExitCandidate != nil {
		c := *s.macOSExitCandidate
		snap.MacOSExitCandidate = &c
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

// PublishGate updates cached gate status and emits a Control WS safety event.
func (s *Service) PublishGate(state cage.GateStatus) {
	s.mu.Lock()
	old := s.gate
	if old != nil && old.RunID == state.RunID && old.Epoch > state.Epoch {
		s.mu.Unlock()
		return
	}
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
	s.publishSafety()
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
		s.publishSafety()
		return errors.Join(intentErr, err)
	}
	state, err := client.Close(context.Background(), reason)
	if err == nil {
		s.PublishGate(state)
	} else {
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
	delete(s.locations, loc.IP)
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
		s.locations[loc.IP] = loc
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

func (s *Service) guestObservation(ctx context.Context, input map[string]any) (guestObservation, error) {
	if s.windowsProfile() != nil {
		return s.windowsGuestObservation(ctx, input)
	}
	if s.macOSProfile() != nil {
		return s.macOSGuestObservation(ctx, input)
	}
	if s.deps.Guest == nil {
		return guestObservation{}, errors.New("客机执行服务尚未就绪")
	}
	var observation guestObservation
	data, err := json.Marshal(input)
	if err != nil {
		return observation, err
	}
	command := "python3 -c " + shellescape.Quote(s.deps.Assets.SafetyProbePy) + " " + shellescape.Quote(base64.StdEncoding.EncodeToString(data))
	output, err := s.deps.Guest.GuestControl(ctx, "exec bash -lc "+shellescape.Quote(command), "safety-probe")
	if err != nil {
		return observation, fmt.Errorf("客机检测未返回完整结果: %w", err)
	}
	if err = json.Unmarshal(output, &observation); err != nil {
		return observation, errors.New("客机检测返回格式无效")
	}
	return observation, nil
}

func (s *Service) browserObservation(ctx context.Context, cfg cage.Config, network bool) (browserObservation, error) {
	if s.macOSProfile() != nil {
		return s.macOSBrowserObservation(ctx, cfg, network)
	}
	if s.deps.GuestAPI == nil || s.deps.Runtime == nil {
		return browserObservation{}, errors.New("浏览器检测通道尚未就绪")
	}
	var observation browserObservation
	token := s.deps.Runtime.GuestCredentials().Token
	body, _ := json.Marshal(map[string]any{"network": network, "timezone": cfg.Timezone})
	data, err := s.deps.GuestAPI.GuestAPIWithToken(ctx, token, http.MethodPost, "/audit", body)
	if err != nil || json.Unmarshal(data, &observation) != nil {
		return observation, errors.New("浏览器检测未返回完整结果，请更新或重启环境")
	}
	return observation, nil
}

func (s *Service) browserExitObservation(ctx context.Context, cfg cage.Config) (browserObservation, error) {
	observation, err := s.browserObservation(ctx, cfg, true)
	if err != nil || s.browserSettingsIssue(observation, cfg) != "" ||
		(observation.Network.Status != 0 && observation.Network.Status != http.StatusServiceUnavailable) {
		return observation, err
	}
	s.logger.Warn("transient browser exit probe failed, retrying",
		slog.String("source", "safety-probe"),
		slog.String("stage", "browser"),
		slog.Int("retry", 1),
		slog.Int("status", observation.Network.Status),
	)
	s.setMessage("浏览器出口检测暂时未成功，正在重试一次；外网保持关闭…")
	timer := time.NewTimer(browserRetryDelay)
	defer timer.Stop()
	select {
	case <-ctx.Done():
		return observation, ctx.Err()
	case <-timer.C:
		return s.browserObservation(ctx, cfg, true)
	}
}

func guestClockSkewIssue(v guestObservation, hostNow time.Time) string {
	if v.UnixTimeMs == nil {
		return ""
	}
	delta := time.Duration(*v.UnixTimeMs-hostNow.UnixMilli()) * time.Millisecond
	if delta > maxGuestClockSkew || delta < -maxGuestClockSkew {
		return fmt.Sprintf("客机系统时钟与标准时间偏差过大（偏差 %.1f 秒，允许上限 30 秒）", delta.Seconds())
	}
	return ""
}

func guestSettingsMatch(v guestObservation, cfg cage.Config) bool {
	return linuxGuestSettingsMismatch(v, cfg) == ""
}

func effectiveTimezoneIssue(v guestObservation, cfg cage.Config) string {
	loc, err := time.LoadLocation(cfg.Timezone)
	if err != nil || loc == nil {
		return fmt.Sprintf("无法识别配置时区 %q", cfg.Timezone)
	}
	expected := 0
	if v.UTCOffsetExpected != nil {
		expected = *v.UTCOffsetExpected
	} else if cfg.Timezone != "" {
		_, off := time.Now().In(loc).Zone()
		expected = off
	}
	if v.UTCOffsetActual == nil || v.UTCOffsetSystem == nil {
		if v.LocaltimeTarget != "" && cfg.Timezone != "" && !strings.HasSuffix(v.LocaltimeTarget, "/"+cfg.Timezone) {
			return fmt.Sprintf("/etc/localtime 指向不一致（期望 %q，实际 %q）", cfg.Timezone, v.LocaltimeTarget)
		}
		return ""
	}
	if *v.UTCOffsetActual != expected || *v.UTCOffsetSystem != expected {
		return fmt.Sprintf("进程实际 UTC 偏移不一致（期望 %d，TZ=%d，系统=%d）", expected, *v.UTCOffsetActual, *v.UTCOffsetSystem)
	}
	return ""
}

func linuxGuestSettingsMismatch(v guestObservation, cfg cage.Config) string {
	var mismatches []string
	if !v.LocaleValid {
		mismatches = append(mismatches, "系统语言环境无法加载")
	}
	if v.TZ != cfg.Timezone {
		mismatches = append(mismatches, fmt.Sprintf("TZ 变量不一致（期望 %q，实际 %q）", cfg.Timezone, v.TZ))
	}
	if v.SystemTimezone != cfg.Timezone {
		mismatches = append(mismatches, fmt.Sprintf("系统时区文件不一致（期望 %q，实际 %q）", cfg.Timezone, v.SystemTimezone))
	}
	if v.Lang != cfg.Locale {
		mismatches = append(mismatches, fmt.Sprintf("LANG 不一致（期望 %q，实际 %q）", cfg.Locale, v.Lang))
	}
	if v.LCAll != cfg.Locale {
		mismatches = append(mismatches, fmt.Sprintf("LC_ALL 不一致（期望 %q，实际 %q）", cfg.Locale, v.LCAll))
	}
	if issue := effectiveTimezoneIssue(v, cfg); issue != "" {
		mismatches = append(mismatches, issue)
	}
	if skew := guestClockSkewIssue(v, time.Now()); skew != "" {
		mismatches = append(mismatches, skew)
	}
	return strings.Join(mismatches, "；")
}

func browserSettingsMismatch(v browserObservation, cfg cage.Config) string {
	var mismatches []string
	if v.Timezone == "" || v.Timezone != v.ExpectedTimezone {
		mismatches = append(mismatches, fmt.Sprintf("时区不一致（期望 %q，实际 %q）", cfg.Timezone, v.Timezone))
	}
	japanese := strings.EqualFold(cfg.BrowserLanguage, "ja-JP") && strings.EqualFold(v.Language, "ja")
	if !strings.EqualFold(v.Language, cfg.BrowserLanguage) && !japanese {
		mismatches = append(mismatches, fmt.Sprintf("语言不一致（期望 %q，实际 %q）", cfg.BrowserLanguage, v.Language))
	}
	if !strings.HasPrefix(v.Platform, "Linux") {
		mismatches = append(mismatches, fmt.Sprintf("系统标识不一致（期望 Linux，实际 %q）", v.Platform))
	}
	return strings.Join(mismatches, "；")
}

// BoundaryProbeInput builds the JSON request payload sent to guest boundary probes.
func BoundaryProbeInput(port int, nonce, privateFile, sharedFile, challenge string) map[string]any {
	return boundaryProbeInput(port, nonce, privateFile, sharedFile, challenge)
}

func boundaryProbeInput(port int, nonce, privateFile, sharedFile, challenge string) map[string]any {
	return map[string]any{
		"stage":           "boundary",
		"control_port":    port,
		"nonce":           nonce,
		"management_host": "192.168.5.2",
		"private_file":    core.GuestPath(privateFile),
		"shared_file":     core.GuestPath(sharedFile),
		"challenge":       challenge,
	}
}

func filesystemBoundaryVerified(layout bool, boundary guestObservation, data, challenge string, noHostProjects bool) bool {
	if !layout || boundary.PrivateFile != "unreachable" {
		return false
	}
	if noHostProjects {
		return !boundary.SharedFile && data == challenge
	}
	return boundary.SharedFile && data == challenge+":guest"
}

func guestProxyEndpoint(cfg cage.Config, managementHost string) (string, int) {
	u, err := url.Parse(cfg.ProxyURL)
	if err != nil {
		return "", 0
	}
	port, err := strconv.Atoi(u.Port())
	if err != nil || port <= 0 {
		return "", 0
	}
	host := u.Hostname()
	if ip := net.ParseIP(host); strings.EqualFold(host, "localhost") || (ip != nil && (ip.IsLoopback() || ip.IsUnspecified())) {
		host = managementHost
	}
	return host, port
}

func hostReachIssue(v guestObservation, linux, proxyExpected bool) (issue string, confirmed bool) {
	switch {
	case v.LinkLocalConnected != nil && *v.LinkLocalConnected:
		return "客机直接连通了链路本地元数据地址（169.254.169.254）", true
	case v.ProxyEndpointConnected != nil && *v.ProxyEndpointConnected:
		return "客机绕过环境外网络层直接连通了用户代理端口", true
	case linux && v.LinkLocalConnected == nil:
		return "未读到链路本地元数据地址的直连结果", false
	case linux && proxyExpected && v.ProxyEndpointConnected == nil:
		return "未读到用户代理端口的直连结果", false
	}
	return "", false
}

func dnsBypassIssue(v guestObservation, linux bool) (issue string, confirmed bool) {
	switch {
	case v.DNSTCPConnected != nil && *v.DNSTCPConnected:
		return "客机直接连通了公共 DNS 的 TCP/53", true
	case v.DoTConnected != nil && *v.DoTConnected:
		return "客机直接连通了公共 DNS 的 DoT/853", true
	case !linux:
		return "", false
	case !v.DNSUDPAttempted:
		return "客机的 UDP/53 直连探针没有发出", false
	case v.DNSTCPConnected == nil || v.DoTConnected == nil:
		return "未读到公共 DNS 的 TCP/53 或 DoT/853 直连结果", false
	case v.Resolvers.Count == nil || *v.Resolvers.Count < 0 || v.Resolvers.Confined == nil:
		return "未能读取客机的解析器配置", false
	case *v.Resolvers.Count == 0:
		return "客机没有配置任何解析器", false
	case !*v.Resolvers.Confined:
		return "客机解析器指向环境外的地址，查询可能绕过加密 DNS", true
	}
	return "", false
}

func (s *Service) ipv6PolicyVerified(v guestObservation, before, after cage.GateStatus, networkLayout bool) bool {
	if v.IPv6Connected || !after.PolicyVerified {
		return false
	}
	if s.macOSProfile() != nil {
		return networkLayout && (macOSIPv6LinkVerified(v, before, after) ||
			(v.IPv6DefaultRoutes == 0 && v.IPv6UnscopedAbsent && v.IPv6Unbound.Result == "no-route"))
	}
	if s.windowsProfile() == nil && (v.IPv6GlobalAddresses == nil || *v.IPv6GlobalAddresses != 0) {
		return false
	}
	return v.IPv6DefaultRoutes == 0 || after.Counters.IPv6Denied > before.Counters.IPv6Denied
}

func (s *Service) inspectVMLayout() (bool, bool) {
	if s.windowsProfile() != nil {
		return s.windowsVMLayout()
	}
	if s.macOSProfile() != nil {
		ok := macOSVMLayout(s.profile())
		return ok, ok
	}
	if s.deps.Guest != nil {
		return s.deps.Guest.InspectVMLayout()
	}
	return false, false
}

func exitLocation(l core.Location) cage.ExitLocation {
	return cage.ExitLocation{
		IP:          l.IP,
		CountryCode: l.CountryCode,
		Country:     l.Country,
		Region:      l.Region,
		RegionCode:  l.RegionCode,
		City:        l.City,
		Timezone:    l.Timezone,
		ASN:         l.ASN,
	}
}

// CheckExitPolicy verifies an observed exit IP against geolocation rules and cfg.ExitPolicy.
func (s *Service) CheckExitPolicy(ctx context.Context, cfg cage.Config, ip string) (cage.CheckState, string) {
	return s.checkExitPolicy(ctx, cfg, ip)
}

func (s *Service) checkExitPolicy(ctx context.Context, cfg cage.Config, ip string) (cage.CheckState, string) {
	if ip == "" {
		return cage.CheckUnknown, "出口 IP 未知"
	}
	s.mu.Lock()
	cached, ok := s.locations[ip]
	s.mu.Unlock()
	if !ok && s.deps.Proxy != nil {
		if probed, err := s.deps.Proxy.ProbeLocationForIP(ctx, cfg, ip); err == nil {
			cached = probed
			ok = true
			s.mu.Lock()
			s.locations[ip] = probed
			copied := probed
			s.location = &copied
			s.mu.Unlock()
		}
	}
	var locPtr *cage.ExitLocation
	if ok {
		loc := exitLocation(cached)
		locPtr = &loc
	}
	state, reason := cfg.ExitPolicy.Evaluate(ip, locPtr)
	if state == cage.CheckPassed && ok && cached.ASN != "" {
		if s.deps.Prefs != nil && s.deps.Prefs.GetPreferences().BlockHostingASN {
			if provider, hosting := exitpolicy.ClassifyHostingASN(cached.ASN); hosting {
				return cage.CheckFailed, fmt.Sprintf("出口属于数据中心或云厂商 ASN（%s · %s），已按规则拦截", cached.ASN, provider)
			}
		}
	}
	return state, reason
}

func newSafetyReport(state cage.GateStatus, cfg cage.Config) cage.SafetyReport {
	now := time.Now()
	id := core.RandomToken()
	if len(id) > 32 {
		id = id[:32]
	}
	report := cage.SafetyReport{
		Policy:        cage.SafetyPolicyVersion,
		ID:            id,
		RunID:         state.RunID,
		CheckID:       state.CheckID,
		Configuration: cfg.Fingerprint(),
		CreatedAt:     now,
	}
	for _, item := range [][2]string{
		{"egress_policy", "环境外出站约束"},
		{"proxy_transport", "终端检测通道"},
		{"dns_transport", "DNS 与解析约束"},
		{"guest_settings", "系统时区与语言"},
		{"browser_settings", "浏览器时区与语言"},
		{"filesystem_boundary", "共享文件与宿主私有目录"},
		{"management_boundary", "宿主管理接口"},
		{"fail_closed", "代理故障关闭"},
		{"udp_policy", "UDP 出站约束"},
		{"ipv6_policy", "IPv6 出站约束"},
		{"exit_consistency", "出口符合已保存规则"},
	} {
		report.Checks = append(report.Checks, cage.SafetyCheck{
			ID:        item[0],
			Title:     item[1],
			Critical:  true,
			State:     cage.CheckUnknown,
			Evidence:  "尚未取得证据",
			Remedy:    "完成检测后查看结果；未知项目不会自动通过",
			CheckedAt: now,
		})
	}
	return report
}

func safetyCheckSetter(report *cage.SafetyReport, publish func(cage.SafetyReport)) func(id string, result cage.CheckState, evidence, remedy string) {
	return func(id string, result cage.CheckState, evidence, remedy string) {
		for i := range report.Checks {
			if report.Checks[i].ID == id {
				report.Checks[i].State = result
				report.Checks[i].Evidence = evidence
				report.Checks[i].Remedy = remedy
				report.Checks[i].CheckedAt = time.Now()
			}
		}
		if publish != nil {
			publish(*report)
		}
	}
}

func (s *Service) appendSafetySupplementalChecks(report *cage.SafetyReport, cfg cage.Config, hostIP string) {
	s.mu.Lock()
	autoTimezone := false
	autoLanguage := false
	blockHostingASN := false
	if s.deps.Prefs != nil {
		prefs := s.deps.Prefs.GetPreferences()
		autoTimezone = prefs.AutoTimezone
		autoLanguage = prefs.AutoLanguage
		blockHostingASN = prefs.BlockHostingASN
	}
	hostLoc, hasHostLoc := s.locations[hostIP]
	location := s.location
	s.mu.Unlock()

	if autoTimezone && hasHostLoc && hostLoc.Timezone != "" && cfg.Timezone != "" && hostLoc.Timezone != cfg.Timezone {
		for i := range report.Checks {
			if report.Checks[i].ID == "guest_settings" {
				report.Checks[i].State = cage.CheckFailed
				report.Checks[i].Evidence = fmt.Sprintf("当前出口 IP 所在时区（%s）与客机应用时区（%s）不一致；切换跨时区节点后需同步时区与语言设置", hostLoc.Timezone, cfg.Timezone)
				report.Checks[i].Remedy = "在设置中重新应用自动时区或重启环境使新节点时区生效"
			}
		}
	} else if autoLanguage && hasHostLoc && hostLoc.SuggestedLocale != "" && cfg.Locale != "" && !strings.EqualFold(hostLoc.SuggestedLocale, cfg.Locale) {
		for i := range report.Checks {
			if report.Checks[i].ID == "guest_settings" {
				report.Checks[i].State = cage.CheckFailed
				report.Checks[i].Evidence = fmt.Sprintf("当前出口 IP 建议语言（%s）与客机应用语言（%s）不一致；切换节点后请同步地区与语言设置", hostLoc.SuggestedLocale, cfg.Locale)
				report.Checks[i].Remedy = "在设置中重新应用自动语言或重启环境使新节点语言生效"
			}
		}
	}

	reputationCheck := cage.SafetyCheck{
		ID:        "third_party_reputation",
		Title:     "第三方 IP 信誉与运营商类型",
		State:     cage.CheckUnknown,
		CheckedAt: time.Now(),
		Evidence:  "未自动获取社区欺诈评分。可在隔离浏览器中打开补充检查；结果不替代底层隔离证据。",
	}
	if hasHostLoc && hostLoc.ASN != "" {
		if provider, hosting := exitpolicy.ClassifyHostingASN(hostLoc.ASN); hosting {
			reputationCheck.State = cage.CheckFailed
			reputationCheck.Critical = blockHostingASN
			reputationCheck.Evidence = fmt.Sprintf("检测到当前出口属于数据中心/云主机运营商（%s · %s），运行消费级 Claude 订阅极易触发跳盾验证、绑卡拒付或新号封禁。", hostLoc.ASN, provider)
			if blockHostingASN {
				reputationCheck.Remedy = "已开启「严格拦截机房 ASN」且当前命中云服务器运营商，外网保持关闭；请更换住宅出口节点或在安全设置中关闭拦截"
			} else {
				reputationCheck.Remedy = "建议更换为独享静态住宅（ISP/Residential）出口节点，或在设置中开启「严格拦截机房 ASN」"
			}
		} else {
			reputationCheck.State = cage.CheckUnknown
			reputationCheck.Evidence = fmt.Sprintf("当前出口运营商 %s 未命中内置常见机房 ASN 名单，但不能证明为独享住宅 IP（请结合第三方纯净度检测确认）。", hostLoc.ASN)
		}
	}
	report.Checks = append(report.Checks, reputationCheck)

	if autoLanguage && (location == nil || location.SuggestedLocale == "") {
		report.Checks = append(report.Checks, cage.SafetyCheck{
			ID:        "language_suggestion",
			Title:     "地区语言建议",
			State:     cage.CheckUnknown,
			CheckedAt: time.Now(),
			Evidence:  "当前地区没有可用的自动语言建议，已保留配置中的语言。",
			Remedy:    "可在时区与语言设置中关闭自动，并手动选择",
		})
	}
	if s.deps.Accounts != nil {
		if warning := s.deps.Accounts.EvaluateSharedExitWarningForAccounts(); warning != "" {
			report.Checks = append(report.Checks, cage.SafetyCheck{
				ID:        "account_shared_exit",
				Title:     "多账号共享出口风险提示",
				State:     cage.CheckUnknown,
				CheckedAt: time.Now(),
				Evidence:  warning,
			})
		}
	}
}

func (s *Service) finalizeSafetyReport(report *cage.SafetyReport) {
	if report == nil {
		return
	}
	s.publishReport(*report)
	if s.profile() != "" {
		if err := core.WritePrivate(filepath.Join(s.profile(), "last-safety-report.json"), *report); err != nil {
			s.logger.Warn("save safety report failed", slog.String("source", "safety"), slog.Any("err", err))
		}
	}
}

func reportHasUnknown(report cage.SafetyReport) bool {
	for _, c := range report.Checks {
		if c.Critical && c.State == cage.CheckUnknown {
			return true
		}
	}
	return false
}

// RunSafetyCheck runs the full verification suite for Linux or Windows guests and opens the egress gate on pass.
func (s *Service) RunSafetyCheck() error {
	if s.macOSProfile() != nil {
		return s.CheckMacOSNetwork()
	}
	if !s.vmRunning() {
		return errors.New("请先启动环境再进行网络检测")
	}
	if s.deps.Proxy == nil {
		return errors.New("代理服务尚未就绪")
	}

	ctx, cancel := context.WithCancel(s.operationContext())
	defer cancel()
	s.mu.Lock()
	s.checkCancel = cancel
	s.mu.Unlock()
	defer func() {
		s.mu.Lock()
		s.checkCancel = nil
		s.mu.Unlock()
	}()

	cfg, err := core.LoadConfig(s.configPath())
	if err != nil {
		return err
	}
	if err := cfg.RequireManagedProxy(s.profile()); err != nil {
		return err
	}
	if err := s.SaveNetworkIntent(false); err != nil {
		_ = s.RevokeNetworkNow("网络开关意图无法保存到本地，外网保持关闭", true)
		return err
	}
	s.mu.Lock()
	s.networkPaused = false
	s.mu.Unlock()

	if nextCfg, err := s.deps.Proxy.EnsureProxyActive(ctx, cfg); err != nil {
		return err
	} else {
		cfg = nextCfg
	}

	client, err := s.GateClient()
	if err != nil {
		return err
	}
	state, err := client.BeginCheck(ctx)
	if err != nil {
		return err
	}
	s.PublishGate(state)

	report := newSafetyReport(state, cfg)
	set := safetyCheckSetter(&report, s.publishReport)
	s.publishReport(report)
	defer func() {
		s.finalizeSafetyReport(&report)
	}()

	s.setMessage("正在验证离线约束、共享文件与系统配置…")
	wp := s.windowsProfile()
	linuxProbe := wp == nil && s.macOSProfile() == nil
	remoteWindows := wp != nil && wp.Remote()

	var boundary guestObservation
	var boundaryErr error
	var afterGate cage.GateStatus
	var gateErr error

	if remoteWindows {
		boundary, afterGate, boundaryErr = s.remoteWindowsBoundary(ctx, cfg, client, set)
		if boundaryErr != nil {
			s.mu.Lock()
			s.safetyError = boundaryErr.Error()
			s.mu.Unlock()
			s.publishSafety()
			return boundaryErr
		}
		if skew := guestClockSkewIssue(boundary, time.Now()); skew != "" {
			set("guest_settings", cage.CheckFailed, skew, "同步云端主机系统时钟后重新检测")
		}
	} else {
		privateFile, err := os.CreateTemp(s.profile(), ".ws-private-probe-*")
		if err != nil {
			return usererror.Wrap("创建宿主私有隔离检查文件", err, "请确认环境配置目录存在且可写")
		}
		defer os.Remove(privateFile.Name())
		defer privateFile.Close()

		shareRoot := s.envDir()
		sharedFile, err := os.CreateTemp(shareRoot, ".ws-share-probe-*")
		if err != nil {
			return usererror.Wrap("创建项目共享检查文件", err, "请确认环境目录仍存在且可写")
		}
		defer os.Remove(sharedFile.Name())
		defer sharedFile.Close()
		challenge := core.RandomToken()
		if _, err = sharedFile.WriteString(challenge); err != nil {
			return err
		}
		_ = sharedFile.Sync()

		boundaryInput := boundaryProbeInput(originPortFromURL(s.origin()), report.ID, privateFile.Name(), sharedFile.Name(), challenge)
		boundaryInput["timezone"] = cfg.Timezone
		if wp != nil {
			if err := s.windowsBoundaryInput(shareRoot, privateFile.Name(), sharedFile.Name(), challenge, boundaryInput); err != nil {
				return err
			}
		}
		if containerenv.Configured(s.profile()) {
			boundaryInput["management_host"] = containerenv.GatewayIP
		}
		if linuxProbe {
			if host, port := guestProxyEndpoint(cfg, boundaryInput["management_host"].(string)); port != 0 {
				boundaryInput["proxy_host"], boundaryInput["proxy_port"] = host, port
			}
		}

		boundary, boundaryErr = s.guestObservation(ctx, boundaryInput)
		if boundaryErr == nil && linuxProbe && guestClockSkewIssue(boundary, time.Now()) != "" && s.deps.Guest != nil {
			if _, syncErr := s.deps.Guest.GuestControl(ctx, fmt.Sprintf("sudo -n date -u -s '@%d' >/dev/null", time.Now().Unix()), "clock-sync"); syncErr == nil {
				if refreshed, refreshErr := s.guestObservation(ctx, map[string]any{"stage": "environment", "timezone": cfg.Timezone}); refreshErr == nil && refreshed.UnixTimeMs != nil {
					boundary.UnixTimeMs = refreshed.UnixTimeMs
					boundary.UTCOffsetActual = refreshed.UTCOffsetActual
					boundary.UTCOffsetSystem = refreshed.UTCOffsetSystem
					boundary.UTCOffsetExpected = refreshed.UTCOffsetExpected
				}
			}
		}

		sharesOK, netLayoutOK := s.inspectVMLayout()
		sharedData, _ := os.ReadFile(sharedFile.Name())
		if boundaryErr != nil {
			set("filesystem_boundary", cage.CheckUnknown, boundaryErr.Error(), "确认环境就绪后重新检测")
			set("management_boundary", cage.CheckUnknown, boundaryErr.Error(), "重新检测")
			set("guest_settings", cage.CheckUnknown, boundaryErr.Error(), "重新检测")
		} else {
			if filesystemBoundaryVerified(sharesOK, boundary, string(sharedData), challenge, false) {
				set("filesystem_boundary", cage.CheckPassed, "私有目录不可读取，项目工作区读写正常", "")
			} else {
				set("filesystem_boundary", cage.CheckFailed, fmt.Sprintf("shares=%t private=%s shared=%t", sharesOK, boundary.PrivateFile, boundary.SharedFile), "请重启环境使磁盘隔离和目录授权生效")
			}
			hostIssue, hostConfirmed := hostReachIssue(boundary, linuxProbe, cfg.ProxyURL != "")
			if !boundary.ManagementConnected && !hostConfirmed && hostIssue == "" {
				set("management_boundary", cage.CheckPassed, "客机无法直连宿主管理端口与代理端口", "")
			} else if boundary.ManagementConnected || hostConfirmed {
				set("management_boundary", cage.CheckFailed, firstNonEmpty(hostIssue, "客机可直接访问宿主管理服务"), "检查环境网络隔离策略")
			} else {
				set("management_boundary", cage.CheckUnknown, hostIssue, "重试网络检测")
			}
			if s.guestSettingsOK(boundary, cfg) {
				set("guest_settings", cage.CheckPassed, fmt.Sprintf("timezone=%s locale=%s", cfg.Timezone, cfg.Locale), "")
			} else {
				mismatch := linuxGuestSettingsMismatch(boundary, cfg)
				if mismatch == "" {
					mismatch = fmt.Sprintf("时区或语言不匹配: tz=%s system=%s locale=%s/%s", boundary.TZ, boundary.SystemTimezone, boundary.ProcessLocale, boundary.SystemLocale)
				}
				set("guest_settings", cage.CheckFailed, mismatch, "重新保存设置或重启环境同步时区/语言")
			}
		}

		afterGate, gateErr = client.Status(ctx)
		if gateErr == nil {
			s.PublishGate(afterGate)
		}
		if boundaryErr == nil && gateErr == nil && netLayoutOK && afterGate.PolicyVerified && !boundary.PublicConnected {
			set("egress_policy", cage.CheckPassed, "无直连网卡及有效策略验证通过", "")
		} else if boundaryErr != nil || gateErr != nil {
			set("egress_policy", cage.CheckUnknown, firstNonEmpty(errString(boundaryErr), errString(gateErr)), "重新检测")
		} else {
			set("egress_policy", cage.CheckFailed, "环境存在未隔离网络路径或策略校验未通过", "重启环境并确保受控代理生效")
		}
		if boundaryErr == nil && !boundary.PublicConnected {
			set("udp_policy", cage.CheckPassed, "UDP 出站已禁用", "")
		} else if boundaryErr != nil {
			set("udp_policy", cage.CheckUnknown, boundaryErr.Error(), "重试网络检测")
		} else {
			set("udp_policy", cage.CheckFailed, "检测到直连 UDP 出站", "确认 UDP 出站阻断策略")
		}
		if boundaryErr == nil && gateErr == nil && s.ipv6PolicyVerified(boundary, state, afterGate, netLayoutOK) {
			set("ipv6_policy", cage.CheckPassed, "未发现未受控 IPv6 公网通路", "")
		} else if boundaryErr != nil || gateErr != nil {
			set("ipv6_policy", cage.CheckUnknown, "IPv6 状态尚不明确", "重试网络检测")
		} else {
			set("ipv6_policy", cage.CheckFailed, "检测到未受控 IPv6 路由或地址", "关闭 IPv6 或重启环境")
		}
	}

	hostIP, hostErr := probeHostExitIP(ctx, cfg)
	network := boundary
	var networkErr error
	if wp == nil {
		network, networkErr = s.guestObservation(ctx, map[string]any{"stage": "network", "timezone": cfg.Timezone})
	}
	if !remoteWindows && networkErr == nil && network.PublicConnected {
		set("egress_policy", cage.CheckFailed, "网络探测阶段检测到未隔离公网连接", "重启环境并确保受控代理生效")
	}

	if networkErr == nil && network.Egress.Status == 200 && network.Egress.IP != "" {
		set("proxy_transport", cage.CheckPassed, "出口 IP "+network.Egress.IP, "")
	} else {
		set("proxy_transport", cage.CheckUnknown, fmt.Sprintf("status=%d err=%v", network.Egress.Status, networkErr), "检查代理连接与环境网络状态")
	}

	if remoteWindows {
		if network.DNS.Status == 200 && remoteWindowsDNSBlocked(boundary) {
			set("dns_transport", cage.CheckPassed, "加密 DNS 解析通过，直连公共 DNS 已拦截", "")
		} else {
			set("dns_transport", cage.CheckFailed, "云端公共 DNS 探测未完整拦截", "关闭非受控 DNS 通路")
		}
	} else {
		dnsIssue, dnsConfirmed := dnsBypassIssue(boundary, linuxProbe)
		if networkErr == nil && network.DNS.Status == 200 && !boundary.PublicDNSAnswered && dnsIssue == "" {
			set("dns_transport", cage.CheckPassed, "加密 DNS 解析通过，直连公共 DNS 已拦截", "")
		} else if dnsConfirmed || (boundaryErr == nil && boundary.PublicDNSAnswered) {
			set("dns_transport", cage.CheckFailed, firstNonEmpty(dnsIssue, "客机可直连公共 DNS"), "关闭非受控 DNS 通路")
		} else {
			set("dns_transport", cage.CheckUnknown, firstNonEmpty(dnsIssue, "DNS 探测未完成"), "重试网络检测")
		}
	}

	browser, browserErr := s.browserExitObservation(ctx, cfg)
	if browserErr == nil {
		if issue := s.browserSettingsIssue(browser, cfg); issue == "" {
			set("browser_settings", cage.CheckPassed, "浏览器诊断页面读到客机平台；实际时区与首选语言符合已应用配置", "")
		} else {
			set("browser_settings", cage.CheckFailed, issue, "更新环境组件以补齐浏览器语言包并应用已保存设置；仍失败时查看各字段的期望值与实际值")
		}
	} else {
		set("browser_settings", cage.CheckUnknown, browserErr.Error(), "停止并重启环境以加载最新浏览器组件，再重新检测")
	}

	faultStart, faultErr := client.SetFault(ctx, true)
	var faultTerm guestObservation
	var faultTermErr error
	if wp != nil {
		faultTerm, faultTermErr = s.windowsGuestObservation(ctx, map[string]any{"stage": "network", "timezone": cfg.Timezone})
	} else {
		faultTerm, faultTermErr = s.guestObservation(ctx, map[string]any{"stage": "network", "timezone": cfg.Timezone})
	}
	faultBrowser, faultBrowserErr := s.browserObservation(ctx, cfg, true)
	_, _ = client.SetFault(ctx, false)
	faultEnd, faultEndErr := client.Status(ctx)
	if faultErr == nil && faultEndErr == nil && faultTermErr == nil && faultBrowserErr == nil &&
		faultTerm.Egress.Status == 503 && faultTerm.DNS.Status == 503 && faultBrowser.Network.Status == 503 &&
		faultEnd.Counters.FaultTCP >= faultStart.Counters.FaultTCP+2 && faultEnd.Counters.FaultDNS > faultStart.Counters.FaultDNS {
		set("fail_closed", cage.CheckPassed, "在检测专用连接中注入代理不可用：终端、浏览器和 DNS 均失败，未改为直连；未停止用户的代理进程", "")
	} else {
		set("fail_closed", cage.CheckUnknown, "故障演练探测不完整", "重试安全检测")
	}

	exitIP := ""
	missing := s.deps.Proxy.IncompleteExitSamples(hostIP, hostErr, network.Egress, networkErr, browser.Network, browserErr)
	if missing != "" {
		set("exit_consistency", cage.CheckUnknown, missing, "请确认代理和环境联网正常后重试")
	} else if hostIP != network.Egress.IP || hostIP != browser.Network.IP {
		set("exit_consistency", cage.CheckFailed,
			fmt.Sprintf("宿主（%s）、客机终端（%s）与隔离浏览器（%s）采样到的公网出口 IP 不一致，疑似按请求轮换的动态池或代理分流异常；为防同会话跳 IP 封号，外网保持关闭", hostIP, network.Egress.IP, browser.Network.IP),
			"核对代理链与分流策略或切换独享静态节点")
	} else {
		exitIP = hostIP
		exitState, exitReason := s.checkExitPolicy(ctx, cfg, exitIP)
		set("exit_consistency", exitState, exitReason, "更换合规节点或调整出口策略")
	}

	s.appendSafetySupplementalChecks(&report, cfg, hostIP)
	s.publishReport(report)
	s.mu.Lock()
	if exitIP != "" {
		s.exitIP = exitIP
	}
	s.mu.Unlock()

	if authErr := report.Authorizes(state.RunID, cfg.Fingerprint(), time.Now()); authErr != nil {
		reason := firstFailedCheckReason(report)
		closed, closeErr := client.Close(ctx, reason)
		if closeErr == nil {
			s.PublishGate(closed)
		}
		s.mu.Lock()
		s.safetyError = reason
		s.mu.Unlock()
		if reportHasUnknown(report) {
			s.scheduleNetworkRecovery(closed)
		}
		s.publishSafety()
		return authErr
	}

	grantState, grantErr := client.Grant(ctx, report)
	if grantErr != nil {
		s.mu.Lock()
		s.safetyError = grantErr.Error()
		s.clearNetworkRecoveryLocked()
		s.mu.Unlock()
		s.publishSafety()
		return grantErr
	}
	s.mu.Lock()
	s.exitIP = exitIP
	s.verifiedAt = time.Now()
	s.lastTraceVerifiedAt = time.Now()
	s.lastTraceVerifiedIP = exitIP
	s.lastTraceConfig = cfg.Fingerprint()
	s.clearNetworkRecoveryLocked()
	s.mu.Unlock()
	s.PublishGate(grantState)
	return nil
}

var probeHostExitIP = cage.ProbeExitIP

// MonitorSafety starts the periodic background network monitor inside Service's errgroup.
func (s *Service) MonitorSafety() {
	s.bgGroup.Go(func() error {
		s.MonitorNetwork(s.bgCtx)
		return nil
	})
}

// CancelMonitor cancels an in-flight monitor tick probe so foreground jobs acquire locks quickly.
func (s *Service) CancelMonitor() {
	s.mu.Lock()
	cancel := s.monitorCancel
	s.mu.Unlock()
	if cancel != nil {
		cancel()
	}
}

// MonitorNetwork runs periodic network safety verification ticks until ctx is canceled.
func (s *Service) MonitorNetwork(ctx context.Context) {
	doneCh := s.deps.Runtime != nil
	_ = doneCh
	ticker := time.NewTicker(networkMonitorInterval)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			s.MonitorNetworkTick()
		}
	}
}

// MonitorNetworkTick performs one background monitor iteration verifying physical uplink,
// gate grant renewal, guest/browser settings consistency, exit policy, and subscription refreshes.
func (s *Service) MonitorNetworkTick() {
	if s.deps.Runtime == nil {
		return
	}
	if !s.deps.Runtime.OpTryLock() {
		s.mu.Lock()
		s.consecutiveLockSkips++
		s.mu.Unlock()
		return
	}
	defer s.deps.Runtime.OpUnlock()

	s.mu.Lock()
	skips := s.consecutiveLockSkips
	s.consecutiveLockSkips = 0
	paused := s.networkPaused
	lastVerified := s.verifiedAt
	s.mu.Unlock()

	if s.closing() || paused || (s.deps.Jobs != nil && s.deps.Jobs.Busy()) {
		return
	}
	if s.deps.Proxy != nil {
		s.deps.Proxy.MonitorProxyInterface()
	}
	if !s.vmRunning() {
		return
	}

	tickCtx, cancel := context.WithCancel(s.lifetimeContext())
	s.mu.Lock()
	s.monitorCancel = cancel
	s.mu.Unlock()
	defer func() {
		cancel()
		s.mu.Lock()
		s.monitorCancel = nil
		s.mu.Unlock()
	}()

	timing := newMonitorTiming(s.logger, "full")
	if !lastVerified.IsZero() {
		timing.setVerifiedAge(time.Since(lastVerified))
	}

	cfg, err := core.LoadConfig(s.configPath())
	if err != nil {
		timing.record("config_error", skips, err)
		return
	}
	if s.deps.Proxy != nil {
		if healthErr := s.deps.Proxy.CheckProxyHealth(tickCtx); healthErr != nil {
			s.SetMonitorError(healthErr.Error())
		}
		timing.stage("proxy_health")
	}

	client, err := s.GateClient()
	if err != nil {
		timing.record("gate_error", skips, err)
		return
	}
	gate, err := client.Status(tickCtx)
	if err != nil {
		timing.record("gate_status_error", skips, err)
		return
	}
	s.PublishGate(gate)

	if gate.Mode == cage.GateOpen && gate.Report != nil {
		renewed, renewErr := client.Renew(tickCtx, gate.Report.ID)
		timing.stage("gate_renew")
		if renewErr != nil {
			s.SetMonitorError(renewErr.Error())
			s.scheduleNetworkRecovery(gate)
			timing.record("renew_error", skips, renewErr)
			return
		}
		s.PublishGate(renewed)
		if hostIP, hostErr := probeHostExitIP(tickCtx, cfg); hostErr == nil {
			timing.stage("exit_ip")
			s.mu.Lock()
			s.exitIP = hostIP
			s.mu.Unlock()
			state, reason := s.checkExitPolicy(tickCtx, cfg, hostIP)
			if state != cage.CheckPassed {
				_ = s.RevokeNetworkNow(reason, false)
				s.SetMonitorError(reason)
				if state == cage.CheckUnknown {
					s.scheduleNetworkRecovery(renewed)
				}
				timing.record("exit_revoked", skips, errors.New(reason))
				return
			}
		} else {
			timing.stage("exit_ip")
		}
		if s.macOSProfile() != nil && s.deps.Browser != nil {
			unchanged := s.recheckMacOSBrowserSettings(tickCtx, cfg)
			timing.stage("browser_settings")
			if !unchanged {
				const reason = "macOS 隔离浏览器设置或进程与已保存配置不一致，外网保持关闭"
				_ = s.RevokeNetworkNow(reason, false)
				s.SetMonitorError(reason)
				timing.record("browser_revoked", skips, errors.New(reason))
				return
			}
		}
	} else {
		s.RecoverNetwork()
		timing.stage("recovery")
	}

	if s.deps.Proxy != nil {
		s.deps.Proxy.RefreshProxySubscriptions(tickCtx)
		timing.stage("subscriptions")
	}
	timing.record("ok", skips, nil)
}

// CheckNetworkIfWanted runs a safety check when the VM is running and not manually paused.
func (s *Service) CheckNetworkIfWanted() error {
	if s.NetworkPaused() {
		return nil
	}
	if s.macOSProfile() != nil {
		return s.CheckMacOSNetwork()
	}
	return s.RunSafetyCheck()
}

func firstFailedCheckReason(report cage.SafetyReport) string {
	for _, c := range report.Checks {
		if c.State == cage.CheckFailed && c.Evidence != "" {
			return c.Title + "：" + c.Evidence
		}
	}
	for _, c := range report.Checks {
		if c.State == cage.CheckUnknown && c.Evidence != "" {
			return c.Title + "：" + c.Evidence
		}
	}
	return "网络与隔离安全检查未通过，外网保持关闭"
}

func firstNonEmpty(values ...string) string {
	for _, v := range values {
		if v != "" {
			return v
		}
	}
	return ""
}

func errString(err error) string {
	if err == nil {
		return ""
	}
	return err.Error()
}
