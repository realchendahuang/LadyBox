package env

import (
	"context"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/gin-gonic/gin"
	"golang.org/x/sync/errgroup"

	"github.com/sylvinus/agent-vm/internal/cage"
	"github.com/sylvinus/agent-vm/internal/diagnostics"
	"github.com/sylvinus/agent-vm/internal/managedproxy"
	"github.com/sylvinus/agent-vm/internal/workbench/controlws"
	"github.com/sylvinus/agent-vm/internal/workbench/core"
	"github.com/sylvinus/agent-vm/internal/workbench/openapi"
)

func init() {
	gin.SetMode(gin.TestMode)
}

type publishedEvent struct {
	Type    string
	Payload any
}

type fakeEvents struct {
	mu     sync.Mutex
	events []publishedEvent
	seq    uint64
}

func (f *fakeEvents) Publish(eventType string, payload any) uint64 {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.seq++
	f.events = append(f.events, publishedEvent{Type: eventType, Payload: payload})
	return f.seq
}

func (f *fakeEvents) count(eventType string) int {
	f.mu.Lock()
	defer f.mu.Unlock()
	n := 0
	for _, ev := range f.events {
		if ev.Type == eventType {
			n++
		}
	}
	return n
}

func (f *fakeEvents) all() []publishedEvent {
	f.mu.Lock()
	defer f.mu.Unlock()
	return append([]publishedEvent(nil), f.events...)
}

type fakeAuth struct {
	origin      string
	token       string
	session     string
	trustedView bool
	remoteView  bool
}

func (f *fakeAuth) CookieName() string     { return core.SessionCookieName(f.origin) }
func (f *fakeAuth) SessionToken() string   { return f.session }
func (f *fakeAuth) LauncherToken() string  { return f.token }
func (f *fakeAuth) IssueTicket() string    { return core.RandomToken() }
func (f *fakeAuth) ConsumeTicket(string) bool { return false }
func (f *fakeAuth) HasTrustedView(c *gin.Context) bool {
	if c == nil || c.Request == nil {
		return f.trustedView
	}
	return core.HasTrustedView(c.Request, f.origin, f.token)
}
func (f *fakeAuth) HasRemoteWindowsView(c *gin.Context) bool {
	if c == nil || c.Request == nil {
		return f.remoteView
	}
	return core.HasRemoteWindowsView(c.Request, f.origin, f.token)
}

type fakeSafety struct {
	mu               sync.Mutex
	snapshot         core.SafetySnapshot
	location         *core.Location
	networkError     string
	paused           bool
	proxyLost        bool
	pauseVersion     uint64
	gateClient       *cage.GateClient
	gateErr          error
	checkErr         error
	macCheckErr      error
	macObs           core.MacOSGuestObservation
	macObsErr        error
	guestOK          bool
	monitorCalls     int
	cancelCalls      int
	winStartCalls    int
	winCloseCalls    int
	winSettingsCalls int
	revokeCalls      int
	pauseCalls       int
	saveIntentCalls  int
	saveIntentErr    error
	checkWantedCalls int
}

func (f *fakeSafety) RunSafetyCheck() error {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.checkErr
}
func (f *fakeSafety) CheckMacOSNetwork() error {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.macCheckErr
}
func (f *fakeSafety) MacOSGuestObservation(_ context.Context, _ map[string]any) (core.MacOSGuestObservation, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.macObs, f.macObsErr
}
func (f *fakeSafety) GuestSettingsOK(_ core.MacOSGuestObservation, _ cage.Config) bool {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.guestOK
}
func (f *fakeSafety) MonitorSafety() {
	f.mu.Lock()
	f.monitorCalls++
	f.mu.Unlock()
}
func (f *fakeSafety) CancelMonitor() {
	f.mu.Lock()
	f.cancelCalls++
	f.mu.Unlock()
}
func (f *fakeSafety) MonitorNetwork(context.Context) {}
func (f *fakeSafety) MonitorNetworkTick()          { f.MonitorSafety() }
func (f *fakeSafety) CheckNetworkIfWanted() error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.checkWantedCalls++
	if f.paused {
		return nil
	}
	if f.checkErr != nil {
		return core.NetworkCheckError{Err: f.checkErr}
	}
	return nil
}
func (f *fakeSafety) CurrentExitIP() string {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.snapshot.ExitIP
}
func (f *fakeSafety) LocationSnapshot() *core.Location {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.location
}
func (f *fakeSafety) NetworkPaused() bool {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.paused
}
func (f *fakeSafety) ProxyNetworkLost() bool {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.proxyLost
}
func (f *fakeSafety) PauseVersion() uint64 {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.pauseVersion
}
func (f *fakeSafety) CurrentNetworkError() string {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.networkError
}
func (f *fakeSafety) ClearExitObservations() {
	f.mu.Lock()
	f.snapshot = core.SafetySnapshot{}
	f.mu.Unlock()
}
func (f *fakeSafety) SetMonitorError(err string) {
	f.mu.Lock()
	f.snapshot.Error = err
	f.mu.Unlock()
}
func (f *fakeSafety) PauseNetworkNow(string) error {
	f.mu.Lock()
	f.paused = true
	f.pauseCalls++
	f.pauseVersion++
	f.mu.Unlock()
	return nil
}
func (f *fakeSafety) RevokeNetworkNow(_ string, pause bool) error {
	f.mu.Lock()
	if pause {
		f.paused = true
	}
	f.revokeCalls++
	f.mu.Unlock()
	return nil
}
func (f *fakeSafety) FinishLocationProbe(_ cage.Config, loc core.Location, _ error) error {
	f.mu.Lock()
	f.location = &loc
	f.mu.Unlock()
	return nil
}
func (f *fakeSafety) GateClient() (*cage.GateClient, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.gateClient == nil && f.gateErr == nil {
		return nil, errors.New("no gate client configured")
	}
	return f.gateClient, f.gateErr
}
func (f *fakeSafety) PublishGate(state cage.GateStatus) {
	f.mu.Lock()
	s := state
	f.snapshot.Gate = &s
	f.mu.Unlock()
}
func (f *fakeSafety) RecoverNetwork() {}
func (f *fakeSafety) SaveNetworkIntent(paused bool) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.saveIntentCalls++
	if f.saveIntentErr != nil {
		return f.saveIntentErr
	}
	f.paused = paused
	return nil
}
func (f *fakeSafety) ResumeNetworkIntentAt(uint64) error { return nil }
func (f *fakeSafety) RestoreNetworkIntent() error        { return nil }
func (f *fakeSafety) StartWindowsNetwork() error {
	f.mu.Lock()
	f.winStartCalls++
	f.snapshot.WindowsNetworkRunning = true
	f.mu.Unlock()
	return nil
}
func (f *fakeSafety) CloseWindowsNetwork() {
	f.mu.Lock()
	f.winCloseCalls++
	f.snapshot.WindowsNetworkRunning = false
	f.mu.Unlock()
}
func (f *fakeSafety) SafetySnapshot() core.SafetySnapshot {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.snapshot
}
func (f *fakeSafety) ApplyWindowsGuestSettings(context.Context, cage.Config) error {
	f.mu.Lock()
	f.winSettingsCalls++
	f.mu.Unlock()
	return nil
}

type fakeProxy struct {
	mu           sync.Mutex
	closedGates  []string
	probeLoc     core.Location
	probeErr     error
	savedConfigs []cage.Config
	physIface    string
	physErr      error
}

func (f *fakeProxy) CloseProxyGate(reason string) error {
	f.mu.Lock()
	f.closedGates = append(f.closedGates, reason)
	f.mu.Unlock()
	return nil
}
func (f *fakeProxy) RebindProxyInterface()                    {}
func (f *fakeProxy) MonitorProxyInterface()                   {}
func (f *fakeProxy) EnsureProxyActive(_ context.Context, cfg cage.Config) (cage.Config, error) {
	return cfg, nil
}
func (f *fakeProxy) ActivateProxy(managedproxy.Store, cage.Config) error { return nil }
func (f *fakeProxy) CheckProxyHealth(context.Context) error              { return nil }
func (f *fakeProxy) RefreshProxySubscriptions(context.Context)           {}
func (f *fakeProxy) SaveExitPolicyConfig(cfg cage.Config) error {
	f.mu.Lock()
	f.savedConfigs = append(f.savedConfigs, cfg)
	f.mu.Unlock()
	return nil
}
func (f *fakeProxy) PhysicalProxyInterface(context.Context) (string, error) {
	return f.physIface, f.physErr
}
func (f *fakeProxy) AutoRegionSettings(cfg cage.Config, _ core.Preferences, _ core.Location) cage.Config {
	return cfg
}
func (f *fakeProxy) ProbeLocation(context.Context, cage.Config) (core.Location, error) {
	return f.probeLoc, f.probeErr
}
func (f *fakeProxy) ProbeLocationForIP(context.Context, cage.Config, string) (core.Location, error) {
	return f.probeLoc, f.probeErr
}
func (f *fakeProxy) IncompleteExitSamples(string, error, core.NetworkObservation, error, core.NetworkObservation, error) string {
	return ""
}

type fakeProjects struct {
	mu           sync.Mutex
	paths        []string
	groups       []core.ProjectGroup
	errors       []core.ProjectShareError
	clientWS     string
	clientLive   bool
	macSetupErr  error
	ensureErr    error
	closedShares int
	restored     int
}

func (f *fakeProjects) ProjectPaths() ([]string, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	return append([]string{}, f.paths...), nil
}
func (f *fakeProjects) ProjectWorkspace(path string) (string, error) { return path, nil }
func (f *fakeProjects) ProjectGroups() ([]core.ProjectGroup, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.groups == nil {
		return []core.ProjectGroup{}, nil
	}
	return append([]core.ProjectGroup{}, f.groups...), nil
}
func (f *fakeProjects) ProjectFolders(string) ([]string, error)               { return nil, nil }
func (f *fakeProjects) ProjectAdditionalDirectories(string) ([]string, error) { return nil, nil }
func (f *fakeProjects) ProjectErrors() []core.ProjectShareError {
	f.mu.Lock()
	defer f.mu.Unlock()
	return append([]core.ProjectShareError{}, f.errors...)
}
func (f *fakeProjects) ProjectShareCount() int                     { return len(f.paths) }
func (f *fakeProjects) ClientWorkspace() string                    { return f.clientWS }
func (f *fakeProjects) CLIWorkspace(raw string) string             { return raw }
func (f *fakeProjects) WindowsProjectHistory() map[string]string   { return nil }
func (f *fakeProjects) ConnectProject(ws string, _ bool) (string, error) { return ws, nil }
func (f *fakeProjects) EnsureProjectShare(string) error            { return f.ensureErr }
func (f *fakeProjects) RestoreProjectShares()                      { f.mu.Lock(); f.restored++; f.mu.Unlock() }
func (f *fakeProjects) CloseProjectShares()                        { f.mu.Lock(); f.closedShares++; f.mu.Unlock() }
func (f *fakeProjects) RetryMacOSProjectShares()                   {}
func (f *fakeProjects) CheckMacOSSetupProjects(context.Context) error {
	return f.macSetupErr
}
func (f *fakeProjects) IsMacOSProjectApproved(string) bool                  { return false }
func (f *fakeProjects) WindowsVMLayoutProjectSharesValid(string, []string) bool { return true }
func (f *fakeProjects) RecoverClientMounts(context.Context) error           { return nil }
func (f *fakeProjects) RequireCurrentLinuxTransferMount() error             { return nil }
func (f *fakeProjects) WindowsProjectForHost(string) (string, string, string, error) {
	return "", "", "", nil
}
func (f *fakeProjects) WindowsProjectForGuest(string) (string, string, string, error) {
	return "", "", "", nil
}
func (f *fakeProjects) MacOSProjectPath(string, string) string       { return "" }
func (f *fakeProjects) MacOSLegacyProjectPath(string, string) string { return "" }
func (f *fakeProjects) IsClientMountPath(string) bool                { return false }
func (f *fakeProjects) IsClientMountLive(string) bool                { return f.clientLive }

type fakeDesktop struct {
	mu          sync.Mutex
	winCalls    []string
	macCalls    []core.MacOSWindowRequest
	macCallFn   func(context.Context, core.MacOSWindowRequest) ([]byte, error)
	macRPCFn    func(*gin.Context, core.MacOSWindowRequest)
	invalidated int
}

func (f *fakeDesktop) WindowsDesktopRequest(_ context.Context, action string, _ any, _ any) error {
	f.mu.Lock()
	f.winCalls = append(f.winCalls, action)
	f.mu.Unlock()
	return nil
}
func (f *fakeDesktop) WindowsDesktopQuick(ctx context.Context, action string, in any, out any) error {
	return f.WindowsDesktopRequest(ctx, action, in, out)
}
func (f *fakeDesktop) MacOSWindowCall(ctx context.Context, input core.MacOSWindowRequest) ([]byte, error) {
	f.mu.Lock()
	f.macCalls = append(f.macCalls, input)
	fn := f.macCallFn
	f.mu.Unlock()
	if fn != nil {
		return fn(ctx, input)
	}
	return []byte(`{}`), nil
}
func (f *fakeDesktop) MacOSWindowQuick(ctx context.Context, input core.MacOSWindowRequest) ([]byte, error) {
	return f.MacOSWindowCall(ctx, input)
}
func (f *fakeDesktop) MacOSDesktopFileCall(context.Context, core.MacOSWindowRequest) (map[string]any, error) {
	return nil, nil
}
func (f *fakeDesktop) InvalidateDesktopStatus() {
	f.mu.Lock()
	f.invalidated++
	f.mu.Unlock()
}
func (f *fakeDesktop) StartClaudeDesktop() error { return nil }
func (f *fakeDesktop) DeviceDesktopState(context.Context) (*core.DesktopStatusSummary, error) {
	return &core.DesktopStatusSummary{}, nil
}
func (f *fakeDesktop) WindowsWindowConnection(context.Context) (core.NativeWindowConnection, error) {
	return nil, errors.New("not configured")
}
func (f *fakeDesktop) StartWindowConnection(*exec.Cmd, context.CancelFunc) (core.NativeWindowConnection, error) {
	return nil, errors.New("not configured")
}
func (f *fakeDesktop) ServeWindowRFB(io.ReadWriter, core.WindowsWindowFrame, func(map[string]any, any) error) error {
	return nil
}
func (f *fakeDesktop) WindowsGuestKeysym(uint32, string) uint32 { return 0 }
func (f *fakeDesktop) TransientWindowFrame(string) bool         { return false }
func (f *fakeDesktop) MacOSWindowRPC(c *gin.Context, input core.MacOSWindowRequest) {
	if f.macRPCFn != nil {
		f.macRPCFn(c, input)
		return
	}
	c.JSON(http.StatusOK, map[string]bool{"ok": true})
}
func (f *fakeDesktop) MacOSPasteDesktopImage(context.Context, []byte, core.MacOSWindowRequest) (map[string]any, error) {
	return nil, nil
}
func (f *fakeDesktop) ValidMacOSAttachmentPath(string, string) bool { return false }
func (f *fakeDesktop) WindowsSaveAttachment(context.Context, string, io.Reader) (map[string]any, error) {
	return nil, nil
}
func (f *fakeDesktop) GuestDesktopDownloads(context.Context, string, string) ([]core.BrowserDownloadInfo, error) {
	return nil, nil
}

// Re-verify ServeWindowRFB/WindowsSaveAttachment exact signature against core.DesktopController!
// Wait: let's declare fakeTerminals, fakeMobile, fakeBrowser, fakeDisplay, fakeTailnet in testHarness,
// making sure unused fakeDesktop methods only satisfy core.DesktopController!
type fakeTerminals struct {
	live   bool
	closed int
}

func (f *fakeTerminals) HasLiveTerminals() bool                     { return f.live }
func (f *fakeTerminals) TerminalSnapshots() []map[string]any        { return nil }
func (f *fakeTerminals) CanStart() error                            { return nil }
func (f *fakeTerminals) IsTerminalReady(string) bool                { return false }
func (f *fakeTerminals) GetTerminal(string) core.TerminalHandle     { return nil }
func (f *fakeTerminals) TerminalForConversation(string) core.TerminalHandle { return nil }
func (f *fakeTerminals) ExistingClaudeLogin(string, bool) (core.TerminalHandle, error) {
	return nil, nil
}
func (f *fakeTerminals) CreateTerminal(core.TerminalRequest) (core.TerminalHandle, error) {
	return nil, nil
}
func (f *fakeTerminals) CreateTerminalLocked(core.TerminalRequest) (core.TerminalHandle, error) {
	return nil, nil
}
func (f *fakeTerminals) StartSessionWithPTY(*exec.Cmd, string, string, core.ClaudeSelection, func(), func() (core.TerminalPTY, error)) (core.TerminalHandle, error) {
	return nil, nil
}
func (f *fakeTerminals) StartWindowsGuestTerminalRequest(*exec.Cmd, any) (core.TerminalPTY, error) {
	return nil, nil
}
func (f *fakeTerminals) ReadClaudeGuestSnapshot(context.Context, string) (core.ClaudeGuestSnapshot, error) {
	return core.ClaudeGuestSnapshot{}, nil
}
func (f *fakeTerminals) ReadClaudeGuestUsage(context.Context, string, string) (core.ClaudeGuestSnapshot, error) {
	return core.ClaudeGuestSnapshot{}, nil
}
func (f *fakeTerminals) Remove(string) {}
func (f *fakeTerminals) CloseAll()     { f.closed++ }
func (f *fakeTerminals) Close() error  { f.closed++; return nil }

type fakeMobile struct {
	activeTurns  bool
	activeCounts map[string]int
	stopped      int
}

func (f *fakeMobile) HasActiveTurns() bool { return f.activeTurns }
func (f *fakeMobile) HasActiveAccountTurn(string) bool {
	return f.activeTurns
}
func (f *fakeMobile) StopAllTurns()                        { f.stopped++ }
func (f *fakeMobile) PairedPhoneRoom(*gin.Context) context.Context { return context.Background() }
func (f *fakeMobile) RestorePhone() error                  { return nil }
func (f *fakeMobile) StopPhone()                           {}
func (f *fakeMobile) PhoneStatusMessage() string           { return "" }
func (f *fakeMobile) MobileAuthorized(context.Context) bool { return false }
func (f *fakeMobile) AuthorizedMobileSession(*gin.Context) (core.MobileSession, bool) {
	return core.MobileSession{}, false
}
func (f *fakeMobile) AuthorizedMobileSessionRecord(*gin.Context) (core.MobileSession, bool, bool) {
	return core.MobileSession{}, false, false
}
func (f *fakeMobile) MobileRecord(string) (*core.MobileRecord, error) { return nil, nil }
func (f *fakeMobile) SaveMobileRecordTerminalID(string, string) error { return nil }
func (f *fakeMobile) MacOSLegacyWorkspace(*core.MobileRecord) string  { return "" }
func (f *fakeMobile) CreateWindowsCLITerminal(core.TerminalRequest) (core.TerminalHandle, error) {
	return nil, nil
}
func (f *fakeMobile) CheckFoldersIdle(context.Context, []string, []string, bool) error { return nil }
func (f *fakeMobile) PrepareCLIConnection(core.TerminalHandle, string)                 {}
func (f *fakeMobile) TerminalConversationView(context.Context, string) (core.MobileSession, error) {
	return core.MobileSession{}, nil
}
func (f *fakeMobile) TerminalConversationAction(context.Context, string, map[string]any) (core.MobileSession, error) {
	return core.MobileSession{}, nil
}
func (f *fakeMobile) PrepareTerminalConversation(string, core.ClaudeSelection, string) (string, *core.MobileRecord, error) {
	return "", nil, nil
}
func (f *fakeMobile) StopTerminalConversation(context.Context, core.MobileSession, string) (core.MobileSession, error) {
	return core.MobileSession{}, nil
}
func (f *fakeMobile) SetSessionArchived(string, bool, context.Context) error { return nil }
func (f *fakeMobile) TerminalSummaries() []map[string]any                    { return nil }
func (f *fakeMobile) AccountActiveCounts() map[string]int                    { return f.activeCounts }
func (f *fakeMobile) ConversationLocker() sync.Locker                        { return &sync.Mutex{} }
func (f *fakeMobile) RunCLIChannel(context.Context, string, any, any) error  { return nil }
func (f *fakeMobile) WindowsConversationInput(*core.MobileRecord, map[string]any) error {
	return nil
}
func (f *fakeMobile) SaveMobileRecordSwitch(*core.MobileRecord) error { return nil }
func (f *fakeMobile) SetMobileSwitchPolicy(string, string) error      { return nil }
func (f *fakeMobile) WindowsCLIRequest(context.Context, map[string]any, any) error {
	return nil
}

type fakeBrowser struct {
	auditErr     error
	setHomeErr   error
	setHomeURL   string
	setHomeCalls int
	syncErr      error
	closedWin    int
	closedAll    int
}

func (f *fakeBrowser) Audit(context.Context) ([]byte, error) { return []byte(`{}`), f.auditErr }
func (f *fakeBrowser) AuditNativeBrowser(context.Context, string, any) ([]byte, error) {
	return nil, nil
}
func (f *fakeBrowser) BrowserAction(context.Context, string, any) ([]byte, error) { return nil, nil }
func (f *fakeBrowser) SetBrowserHome(_ context.Context, home string) error {
	f.setHomeCalls++
	f.setHomeURL = home
	return f.setHomeErr
}
func (f *fakeBrowser) SyncNativeProfile(context.Context) error                    { return f.syncErr }
func (f *fakeBrowser) NoteNativeBrowserUse()                                      {}
func (f *fakeBrowser) NewWindowsPhoneBrowser(context.Context) (core.NativeBrowserClient, error) {
	return nil, nil
}
func (f *fakeBrowser) NewMacOSPhoneBrowser(context.Context, func(context.Context) (*exec.Cmd, error)) core.NativeBrowserClient {
	return nil
}
func (f *fakeBrowser) Close()               { f.closedAll++ }
func (f *fakeBrowser) CloseWindowsBrowser() { f.closedWin++ }
func (f *fakeBrowser) BrowserStateForHost(b []byte) ([]byte, error) { return b, nil }
func (f *fakeBrowser) ReadFavorites() (core.Favorites, error)       { return core.Favorites{}, nil }
func (f *fakeBrowser) ChangeFavorites(*core.FavoriteChange) (core.Favorites, error) {
	return core.Favorites{}, nil
}
func (f *fakeBrowser) PhoneGuestRequest(context.Context, string, string, []byte, int64) ([]byte, int, error) {
	return nil, 0, nil
}

type fakeDisplay struct{}

func (f *fakeDisplay) AcquireDesktopView() (func(), error) { return func() {}, nil }
func (f *fakeDisplay) AcquireBrowserView() (func(), error) { return func() {}, nil }
func (f *fakeDisplay) ResetDesktopViews()                  {}
func (f *fakeDisplay) ResetBrowserViews()                  {}
func (f *fakeDisplay) BackgroundDesktopViews()             {}
func (f *fakeDisplay) BackgroundBrowserViews()             {}
func (f *fakeDisplay) StreamVNC(*gin.Context, io.Reader, io.Writer, func()) {}

type fakeTailnet struct{}

func (f *fakeTailnet) RefreshInstalledTailnet() error { return nil }

func loadTestAssets(t *testing.T) core.EmbeddedAssets {
	t.Helper()
	read := func(name string) string {
		b, err := os.ReadFile(filepath.Join("..", name))
		if err != nil {
			t.Fatalf("read test asset %s: %v", name, err)
		}
		return string(b)
	}
	return core.EmbeddedAssets{
		MacOSDiagnosticsPy:     read("macos_diagnostics.py"),
		MacOSResourcesPy:       read("macos_resources.py"),
		NativeComponentProbePy: read("native_component_probe.py"),
		GuestSessionPy:         read("guest-session.py"),
		MacOSLocaleSH:          read("macos-locale.sh"),
		CacheMaintenancePy:     read("cache_maintenance.py"),
	}
}

type testHarness struct {
	svc       *Service
	router    *gin.Engine
	reg       *openapi.Registry
	events    *fakeEvents
	safety    *fakeSafety
	proxy     *fakeProxy
	projects  *fakeProjects
	desktop   *fakeDesktop
	terminals *fakeTerminals
	mobile    *fakeMobile
	browser   *fakeBrowser
	auth      *fakeAuth
}

func newTestHarness(t *testing.T, customize ...func(*Deps)) *testHarness {
	t.Helper()
	profile := t.TempDir()
	cfgPath := filepath.Join(profile, "config.json")
	c := cage.DefaultConfig()
	p, _ := managedproxy.Load(profile)
	p.Auth = strings.Repeat("secret", 8)
	if err := p.Import("test", "", []byte(`proxies: [{name: qa, type: socks5, server: 127.0.0.1, port: 1}]`), "source", 0, ""); err != nil {
		t.Fatal(err)
	}
	p.Selected = p.Sources[0].Nodes[0].ID
	p.Revision = "test-revision"
	if err := p.Save(profile); err != nil {
		t.Fatal(err)
	}
	c.ProxyURL = p.Endpoint()
	c.ProxyRevision = p.Revision
	if err := core.WritePrivate(cfgPath, c); err != nil {
		t.Fatal(err)
	}

	origin := "http://localhost:17777"
	token := strings.Repeat("a", 64)
	session := strings.Repeat("b", 64)
	store := diagnostics.New(profile)
	events := &fakeEvents{}
	safety := &fakeSafety{}
	proxy := &fakeProxy{}
	projects := &fakeProjects{}
	desktop := &fakeDesktop{}
	terminals := &fakeTerminals{}
	mobile := &fakeMobile{}
	browser := &fakeBrowser{}
	auth := &fakeAuth{origin: origin, token: token, session: session}

	deps := Deps{
		Profile:    profile,
		ConfigPath: cfgPath,
		Origin:     origin,
		InstanceID: "test-instance",
		Token:      token,
		Identity:   core.ControllerIdentity{Version: "test", Build: strings.Repeat("0", 64), Protocol: 1, PID: os.Getpid()},
		Store:      store,
		Logger:     core.NewDomainLogger(store, "workbench.env"),
		Assets:     loadTestAssets(t),
		Events:     events,
		Safety:     safety,
		Proxy:      proxy,
		Tailnet:    &fakeTailnet{},
		Browser:    browser,
		Display:    &fakeDisplay{},
		Desktop:    desktop,
		Projects:   projects,
		Terminals:  terminals,
		Mobile:     mobile,
		Auth:       auth,
	}
	for _, fn := range customize {
		fn(&deps)
	}
	svc := New(deps)
	reg := openapi.NewRegistry("LadyBox Test", "0.0.0")
	svc.RegisterRoutes(reg)

	router := gin.New()
	router.Use(
		core.HostCheck(origin),
		core.SecurityHeaders(origin),
		core.OriginCheck(origin),
		core.SessionAuth(auth.CookieName(), session),
	)
	reg.Mount(router)

	t.Cleanup(func() { _ = svc.Close() })

	return &testHarness{
		svc:       svc,
		router:    router,
		reg:       reg,
		events:    events,
		safety:    safety,
		proxy:     proxy,
		projects:  projects,
		desktop:   desktop,
		terminals: terminals,
		mobile:    mobile,
		browser:   browser,
		auth:      auth,
	}
}

func (h *testHarness) req(method, path, origin, body string, auth, trusted bool) *httptest.ResponseRecorder {
	r := httptest.NewRequest(method, h.svc.origin+path, strings.NewReader(body))
	if origin != "" {
		r.Header.Set("Origin", origin)
	}
	r.Header.Set("Content-Type", "application/json")
	if auth {
		r.AddCookie(&http.Cookie{Name: h.auth.CookieName(), Value: h.auth.session})
	}
	if trusted {
		r.AddCookie(&http.Cookie{Name: h.auth.CookieName() + "-desktop", Value: core.TrustedViewProof(h.auth.token)})
	}
	w := httptest.NewRecorder()
	h.router.ServeHTTP(w, r)
	return w
}

func (h *testHarness) setJobForTest(job Job) {
	h.svc.jobs.mu.Lock()
	defer h.svc.jobs.mu.Unlock()
	h.svc.jobs.state = job
}

func awaitJobSignal(t *testing.T, signal <-chan struct{}) {
	t.Helper()
	select {
	case <-signal:
	case <-time.After(3 * time.Second):
		t.Fatal("job did not reach expected state")
	}
}

func awaitJobIdle(t *testing.T, manager *jobManager) Job {
	t.Helper()
	deadline := time.After(3 * time.Second)
	tick := time.NewTicker(time.Millisecond)
	defer tick.Stop()
	for {
		state := manager.snapshot()
		if !state.Running {
			return state
		}
		select {
		case <-deadline:
			t.Fatal("job remained running")
		case <-tick.C:
		}
	}
}

func TestCloseBackgroundCancelsControlAndSafetyChecks(t *testing.T) {
	h := newTestHarness(t)
	control, cancelControl := h.svc.ControlContext()
	defer cancelControl()
	if deadline, ok := control.Deadline(); !ok || time.Until(deadline) > 5*time.Second {
		t.Fatal("guest control has no bounded deadline")
	}
	h.svc.CloseBackground()
	if control.Err() != context.Canceled {
		t.Fatalf("control survived controller shutdown: %v", control.Err())
	}
	if h.safety.cancelCalls == 0 {
		t.Fatal("BeginClose did not cancel safety monitor")
	}
	late, cancelLate := h.svc.ControlContext()
	defer cancelLate()
	if late.Err() != context.Canceled {
		t.Fatal("new control request survived controller shutdown")
	}
}

func TestClosingControllerCannotStartMonitors(t *testing.T) {
	s := New(Deps{})
	s.closing = true
	var g errgroup.Group
	for range 8 {
		g.Go(func() error {
			s.StartMonitors()
			if s.LifetimeContext().Err() != context.Canceled {
				t.Error("closing service created a live context")
			}
			return nil
		})
	}
	s.CloseBackground()
	if err := g.Wait(); err != nil {
		t.Fatal(err)
	}
	s.CloseBackground()
}

func TestCloseBackgroundDrainsStartedMonitorLoops(t *testing.T) {
	s := New(Deps{Profile: t.TempDir()})
	s.op.Lock()
	defer s.op.Unlock()
	s.StartMonitors()
	done := make(chan struct{})
	go func() { s.CloseBackground(); close(done) }()
	select {
	case <-done:
	case <-time.After(time.Second):
		t.Fatal("started monitor loops survived shutdown")
	}
}

func TestCloseBackgroundWaitsForJobAndRejectsNewWork(t *testing.T) {
	s := New(Deps{})
	started := make(chan struct{})
	cancelled := make(chan struct{})
	release := make(chan struct{})
	done := make(chan struct{})
	var releaseOnce sync.Once
	finishJob := func() { releaseOnce.Do(func() { close(release) }) }
	defer finishJob()
	_, err := s.jobs.submit(&s.op, "start", 0, nil, nil, func() error {
		ctx := s.jobs.execution().ctx
		close(started)
		<-ctx.Done()
		close(cancelled)
		<-release
		return ctx.Err()
	})
	if err != nil {
		t.Fatal(err)
	}
	select {
	case <-started:
	case <-time.After(time.Second):
		t.Fatal("job did not start")
	}
	go func() {
		s.CloseBackground()
		close(done)
	}()
	select {
	case <-cancelled:
	case <-time.After(time.Second):
		t.Fatal("shutdown did not cancel the job")
	}
	select {
	case <-done:
		t.Fatal("shutdown returned before the job released its resources")
	default:
	}
	if _, err := s.jobs.submit(&s.op, "stop", 0, nil, nil, func() error {
		t.Error("shutdown admitted a new job")
		return nil
	}); !errors.Is(err, errJobsClosed) {
		t.Fatalf("new submission after shutdown: %v", err)
	}
	finishJob()
	select {
	case <-done:
	case <-time.After(time.Second):
		t.Fatal("shutdown did not finish after the job returned")
	}
	if job := s.jobs.snapshot(); job.Running || job.Message != "已取消" {
		t.Fatalf("shutdown left a running job: %+v", job)
	}
}

func TestOpenAPISpecAndControlWSEvents(t *testing.T) {
	h := newTestHarness(t)
	spec := h.reg.Spec()
	if spec.OpenAPI == "" || len(spec.Paths) == 0 {
		t.Fatal("expected populated OpenAPI 3.1 spec")
	}
	for _, requiredPath := range []string{
		"/api/status", "/api/settings", "/api/settings/probe", "/api/start", "/api/stop", "/api/restore",
		"/api/client/about", "/api/appearance", "/api/appearance/codex",
		"/api/diagnostics", "/api/diagnostics/events", "/api/diagnostics/export",
		"/api/environment/initialization", "/api/environment/versions", "/api/environment/update", "/api/environment/tools",
		"/api/environment/guest-profile", "/api/environment/guest-profile/preview",
		"/api/environment/cache/inventory", "/api/environment/cache/clean", "/api/environment/cache/restore",
		"/api/environment/guest-systems", "/api/environment/guest-systems/clone", "/api/environment/guest-systems/activate",
		"/api/environment/storage", "/api/environment/storage/recover",
		"/api/environment/resources", "/api/environment/macos-screen-sharing", "/api/macos/install-recovery",
	} {
		if _, ok := spec.Paths[requiredPath]; !ok {
			t.Fatalf("OpenAPI spec missing %s", requiredPath)
		}
	}

	h.svc.SetReady(true)
	if h.events.count(string(controlws.EventStatus)) == 0 {
		t.Fatal("SetReady did not emit controlws status event")
	}
	before := h.events.count(string(controlws.EventDiagnostics))
	w := h.req(http.MethodPost, "/api/diagnostics/events", h.svc.origin, `{"source":"frontend","level":"warn","message":"token=abc ui warn"}`, true, false)
	if w.Code != http.StatusOK {
		t.Fatalf("diagnostics event failed: %d %s", w.Code, w.Body.String())
	}
	if h.events.count(string(controlws.EventDiagnostics)) != before+1 {
		t.Fatal("diagnostics event endpoint did not publish controlws diagnostics event")
	}
	all := h.events.all()
	last := all[len(all)-1]
	payload, ok := last.Payload.(controlws.DiagnosticsPayload)
	if !ok || payload.Source != "frontend" || payload.Level != "warn" {
		t.Fatalf("unexpected diagnostics payload: %#v", last)
	}
	_ = slices.Contains([]string{}, "")
}
